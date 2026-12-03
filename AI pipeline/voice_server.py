import asyncio
import json
import logging
import os
import queue
import wave
from collections import deque
from contextlib import asynccontextmanager, contextmanager, suppress
from io import BytesIO
from pathlib import Path
from threading import Event, Lock, Thread
from typing import NamedTuple
from urllib.error import HTTPError, URLError
from urllib.parse import quote
from urllib.request import Request, urlopen

import numpy as np
from dotenv import load_dotenv
from fastapi import FastAPI, WebSocket
from faster_whisper import WhisperModel
from piper import PiperVoice
from pydantic import BaseModel, Field
from starlette.websockets import WebSocketDisconnect

from policy_index import PolicyIndex
from speech_detector import SPEECH_THRESHOLD, EnergyDetector, SileroDetector, load_silero

SAMPLE_RATE = 16000
TRANSCRIPT_LANGUAGE = "en"
FRAME_SAMPLES = 512  # 32 ms, the window Silero expects
FRAME_BYTES = FRAME_SAMPLES * 2
FRAME_MS = 1000 * FRAME_SAMPLES // SAMPLE_RATE


def frames_for(milliseconds):
    """Timings are written in milliseconds so changing the frame size cannot
    silently change how long a pause or a turn is."""
    return max(1, round(milliseconds / FRAME_MS))


SILENCE_FRAMES = frames_for(600)  # quiet for this long ends the caller's turn
MIN_SPEECH_FRAMES = frames_for(140)  # shortest turn worth transcribing, e.g. "yes"
MAX_TURN_FRAMES = frames_for(12000)

# Barge-in is decided in two steps. Speech for PAUSE_MS quiets the agent without
# throwing anything away; only speech that keeps going commits to the
# interruption, and speech that stops turns out to have been a noise and the
# agent picks up where it left off.
PAUSE_FRAMES = frames_for(192)
MAX_PACKET_BYTES = 6400
# How often the VAD worker reports what it is actually hearing. Set
# VOICE_DEBUG_AUDIO=0 to silence it once the microphone is known good.
DEBUG_EVERY_FRAMES = frames_for(2000)
MAX_REPLY_CHARS = 1200

# Bounded handoffs between the workers. A slow stage applies backpressure to the
# stage before it instead of letting work pile up without limit.
PACKET_QUEUE = 32
FRAME_QUEUE = 250
TURN_QUEUE = 2
SPEECH_QUEUE = 4

WORKER_POLL = 0.2
VOICE_LOCK = Lock()
LOGGER = logging.getLogger("uvicorn.error")


class FrameResult(NamedTuple):
    """What one frame told the voice activity detector."""

    turn: tuple | None  # (turn_id, audio) once a complete spoken turn has ended
    started: bool  # this frame is where the caller's speech became audible


class SpeechTurns:
    """Segment frames into complete spoken turns.

    The caller only has the floor while the agent is quiet, so there is no
    interruption to detect: a turn runs from the first speech to the silence
    that ends it. The detector decides what counts as speech; everything below
    is the same whichever detector is in use.
    """

    def __init__(self, detector):
        self.detector = detector
        self.lead_in = deque(maxlen=8)
        self.frames = []
        self.voiced = 0
        self.silent = 0
        self.turn_id = 0

    def reset(self):
        """Forget a partial turn, e.g. when the agent takes the floor."""
        self.lead_in.clear()
        self.frames.clear()
        self.voiced = self.silent = 0
        if hasattr(self.detector, "reset"):
            self.detector.reset()

    def append(self, frame):
        voiced = self.detector(frame) >= SPEECH_THRESHOLD

        if not self.frames and not voiced:
            self.lead_in.append(frame)
            return FrameResult(None, False)

        if not self.frames:
            self.frames.extend(self.lead_in)
            self.lead_in.clear()

        was_speaking = self.voiced >= MIN_SPEECH_FRAMES
        self.frames.append(frame)
        self.voiced += int(voiced)
        self.silent = 0 if voiced else self.silent + 1
        started = not was_speaking and self.voiced >= MIN_SPEECH_FRAMES
        if self.silent < SILENCE_FRAMES and len(self.frames) < MAX_TURN_FRAMES:
            return FrameResult(None, started)

        utterance = b"".join(self.frames) if self.voiced >= MIN_SPEECH_FRAMES else None
        self.frames.clear()
        self.silent = self.voiced = 0
        if utterance is None:
            return FrameResult(None, started)
        self.turn_id += 1
        return FrameResult((self.turn_id, utterance), started)


def piper_speech(voice, text):
    audio = BytesIO()
    with VOICE_LOCK, wave.open(audio, "wb") as output:
        voice.synthesize_wav(text, output)
    return audio.getvalue()


def elevenlabs_speech(api_key, voice_id, text):
    endpoint = f"https://api.elevenlabs.io/v1/text-to-speech/{quote(voice_id, safe='')}?output_format=mp3_44100_128"
    request = Request(
        endpoint,
        data=json.dumps({"text": text, "model_id": "eleven_multilingual_v2"}).encode(),
        headers={"xi-api-key": api_key, "Content-Type": "application/json", "Accept": "audio/mpeg"},
        method="POST",
    )
    limit = 4 * 1024 * 1024
    with urlopen(request, timeout=10) as response:
        audio = response.read(limit + 1)
        if response.headers.get_content_type() != "audio/mpeg" or not 0 < len(audio) <= limit:
            raise ValueError("Invalid speech audio")
    return audio


def synthesize(state, text):
    """Speak with ElevenLabs, falling back to local Piper when it is unavailable."""
    if state.elevenlabs_key:
        try:
            return elevenlabs_speech(state.elevenlabs_key, state.elevenlabs_voice, text)
        except (OSError, ValueError) as error:
            if isinstance(error, HTTPError):
                LOGGER.warning("ElevenLabs returned HTTP %s", error.code)
                error.close()
            elif isinstance(error, URLError):
                LOGGER.warning("Could not reach ElevenLabs for speech synthesis")
            if state.voice is None:
                raise
            LOGGER.warning("Falling back to the local Piper voice")
    return piper_speech(state.voice, text)


def speech_error_message(error):
    if isinstance(error, HTTPError):
        if error.code in (401, 403):
            return "ElevenLabs a refusé la clé ou l’accès à cette voix."
        if error.code in (402, 429):
            return "Le quota vocal ElevenLabs est indisponible."
    return "Impossible de générer la réponse audio."


class ModelPool:
    """A few transcription models so concurrent calls do not queue behind one.

    A single shared model had to be serialized, which made every extra call wait
    for the one before it. Each worker borrows a model for the length of one turn.
    """

    def __init__(self, models):
        self.models = queue.Queue()
        for model in models:
            self.models.put(model)

    @contextmanager
    def borrow(self):
        model = self.models.get()
        try:
            yield model
        finally:
            self.models.put(model)


def transcribe_turn(pool, audio_bytes):
    audio = np.frombuffer(audio_bytes, dtype="<i2").astype(np.float32) / 32768
    peak = np.max(np.abs(audio))
    if 0 < peak < 0.3:
        audio *= min(0.3 / peak, 24)
    with pool.borrow() as model:
        segments, _ = model.transcribe(
            audio, language=TRANSCRIPT_LANGUAGE, beam_size=3, condition_on_previous_text=False
        )
        return " ".join(segment.text.strip() for segment in segments).strip()


class CallSession:
    """One call. Every pipeline stage owns a thread and a bounded input queue.

    socket -> packets -> [capture] -> frames -> [vad] -> turns -> [stt] -> outbox
                                                                             ^
                                   speech -> [tts] --------------------------+

    The reader and writer coroutines own the websocket; the worker threads only
    ever touch the queues and the outbox, so no stage can block the event loop.
    """

    def __init__(self, order_id, loop, socket, state):
        self.order_id = order_id
        self.loop = loop
        self.socket = socket
        self.state = state
        self.closing = Event()
        self.packets = queue.Queue(maxsize=PACKET_QUEUE)
        self.frames = queue.Queue(maxsize=FRAME_QUEUE)
        self.turns = queue.Queue(maxsize=TURN_QUEUE)
        self.speech = queue.Queue(maxsize=SPEECH_QUEUE)
        self.outbox = asyncio.Queue()
        self.lock = Lock()
        self.active_response = None
        self.threads = []

    # --- outbox, safe to call from any worker thread -------------------------

    def emit(self, payload):
        self.loop.call_soon_threadsafe(self._enqueue, ("json", payload))

    def emit_audio(self, audio):
        self.loop.call_soon_threadsafe(self._enqueue, ("bytes", audio))

    def _enqueue(self, item):
        with suppress(RuntimeError):
            self.outbox.put_nowait(item)

    # --- response lifecycle --------------------------------------------------

    def begin_response(self, response_id):
        with self.lock:
            self.active_response = response_id

    def end_response(self, response_id):
        with self.lock:
            if self.active_response == response_id:
                self.active_response = None

    # --- worker plumbing -----------------------------------------------------

    def take(self, work_queue):
        """Block for the next item, or return None once the call is closing."""
        while not self.closing.is_set():
            try:
                return work_queue.get(timeout=WORKER_POLL)
            except queue.Empty:
                continue
        return None

    def start_workers(self):
        for worker in (self.capture_worker, self.vad_worker, self.stt_worker, self.tts_worker):
            thread = Thread(
                target=self.run_worker,
                args=(worker,),
                name=f"{worker.__name__}-{self.order_id}",
                daemon=True,
            )
            thread.start()
            self.threads.append(thread)

    def run_worker(self, worker):
        try:
            worker()
        except Exception:
            LOGGER.exception("Voice worker %s failed", worker.__name__)
            self.emit({"type": "audio.error", "message": "Le service vocal a rencontré une erreur."})

    def close(self):
        self.closing.set()
        for thread in self.threads:
            thread.join(timeout=2)

    # --- the workers ---------------------------------------------------------

    def capture_worker(self):
        """Re-cut browser packets into the fixed frames the detector expects.

        A 100 ms packet is not a whole number of frames, so the remainder carries
        over to the next packet instead of being dropped.
        """
        pending = bytearray()
        while (packet := self.take(self.packets)) is not None:
            pending += packet
            while len(pending) >= FRAME_BYTES:
                frame = bytes(pending[:FRAME_BYTES])
                del pending[:FRAME_BYTES]
                with suppress(queue.Full):
                    self.frames.put_nowait(frame)

    def vad_worker(self):
        """Segment frames into complete spoken turns."""
        detector = self.state.make_detector()
        speech = SpeechTurns(detector)
        seen = voiced_frames = 0
        loudest = best = 0.0
        while (frame := self.take(self.frames)) is not None:
            result = speech.append(frame)

            if self.state.debug_audio:
                seen += 1
                samples = np.frombuffer(frame, dtype="<i2").astype(np.float32)
                loudest = max(loudest, float(np.sqrt(np.mean(samples * samples))))
                probability = getattr(detector, "last_probability", 0.0)
                best = max(best, probability)
                voiced_frames += int(probability >= SPEECH_THRESHOLD)
                if seen >= DEBUG_EVERY_FRAMES:
                    LOGGER.info(
                        "mic: %d frames in %.1fs, loudest rms %.0f, best speech score %.2f, %d speech frames%s",
                        seen, seen * FRAME_MS / 1000, loudest, best, voiced_frames,
                        "" if voiced_frames else "  <- nothing recognised as speech",
                    )
                    seen = voiced_frames = 0
                    loudest = best = 0.0
            if result.started:
                self.emit({"type": "audio.speech_started"})
            if result.turn:
                try:
                    self.turns.put_nowait(result.turn)
                    self.emit({"type": "audio.transcribing"})
                except queue.Full:
                    # Transcription is still busy. Drop the turn rather than the call.
                    self.emit({"type": "audio.busy"})

    def stt_worker(self):
        while (item := self.take(self.turns)) is not None:
            turn_id, audio = item
            try:
                text = transcribe_turn(self.state.models, audio)
            except Exception:
                LOGGER.exception("Transcription failed")
                self.emit({"type": "audio.no_transcript"})
                continue
            if not text:
                self.emit({"type": "audio.no_transcript"})
                continue
            self.emit({
                "type": "transcript.final",
                "orderId": self.order_id,
                "turnId": turn_id,
                "language": TRANSCRIPT_LANGUAGE,
                "text": text,
            })

    def tts_worker(self):
        while (item := self.take(self.speech)) is not None:
            response_id, text = item
            try:
                audio = synthesize(self.state, text)
            except (OSError, ValueError) as error:
                LOGGER.warning("Speech synthesis failed: %s", error)
                self.emit({"type": "audio.error", "message": speech_error_message(error)})
                self.end_response(response_id)
                continue
            # The header lets the browser bind the audio that follows to a response,
            # so it can discard anything belonging to a cancelled one.
            self.emit({"type": "audio.begin", "responseId": response_id})
            self.emit_audio(audio)

    # --- control messages from the gateway -----------------------------------

    def handle_command(self, command):
        if not isinstance(command, dict):
            return False
        response_id = command.get("responseId")
        if not isinstance(response_id, int) or isinstance(response_id, bool) or not 0 <= response_id < 1_000_000:
            return False
        if command.get("type") == "agent.reply":
            text = command.get("text")
            if not isinstance(text, str) or not 0 < len(text) <= MAX_REPLY_CHARS:
                return False
            self.begin_response(response_id)
            try:
                self.speech.put_nowait((response_id, text))
            except queue.Full:
                self.end_response(response_id)
                self.emit({"type": "audio.error", "message": "Le service vocal est saturé."})
            return True
        if command.get("type") == "playback.finished":
            self.end_response(response_id)
            return True
        return False


@asynccontextmanager
async def lifespan(app):
    load_dotenv(Path(__file__).with_name(".env"))
    app.state.elevenlabs_key = os.getenv("ELEVENLABS_API_KEY", "").strip()
    app.state.elevenlabs_voice = os.getenv("ELEVENLABS_VOICE_ID", "JBFqnCBsd6RMkjVDRZzb")
    # Silero decides whether a frame is speech; the energy gate only knows how
    # loud it is, which is why breath and bumps used to interrupt the agent.
    # VOICE_VAD=energy restores the old behaviour if ever needed.
    session = None if os.getenv("VOICE_VAD", "silero").lower() == "energy" else await asyncio.to_thread(
        load_silero, SAMPLE_RATE
    )
    if session is None and os.getenv("VOICE_VAD", "silero").lower() != "energy":
        LOGGER.warning("Silero model not found, falling back to the energy gate")
    app.state.make_detector = (
        (lambda: SileroDetector(session, SAMPLE_RATE)) if session is not None else (lambda: EnergyDetector())
    )
    app.state.debug_audio = os.getenv("VOICE_DEBUG_AUDIO", "1") != "0"
    LOGGER.info("Voice activity detection: %s", "silero" if session is not None else "energy")

    # Piper is loaded whenever its voice is present, so a mid-call ElevenLabs
    # failure can fall back to it instead of ending the call.
    default_voice = Path(__file__).with_name("voices") / "en_US-lessac-medium.onnx"
    voice_path = Path(os.getenv("VOICE_PIPER_MODEL") or default_voice)
    app.state.voice = await asyncio.to_thread(PiperVoice.load, str(voice_path)) if voice_path.exists() else None
    if app.state.voice is None and not app.state.elevenlabs_key:
        raise RuntimeError(f"Set ELEVENLABS_API_KEY or download a Piper voice to {voice_path}")
    if app.state.voice is None:
        LOGGER.warning("No local Piper voice at %s, ElevenLabs has no fallback", voice_path)

    # One model per concurrent transcription slot. Split the CPU between them so
    # the pool does not oversubscribe the machine.
    workers = max(1, min(4, int(os.getenv("VOICE_WHISPER_WORKERS", "2"))))
    model_name = os.getenv("VOICE_WHISPER_MODEL", "base")
    cpu_threads = max(1, (os.cpu_count() or 2) // workers)
    app.state.models = ModelPool([
        await asyncio.to_thread(
            WhisperModel, model_name, device="cpu", compute_type="int8", cpu_threads=cpu_threads
        )
        for _ in range(workers)
    ])
    app.state.policies = await asyncio.to_thread(PolicyIndex, Path(__file__).with_name("docs"))
    yield


app = FastAPI(lifespan=lifespan)


class PolicyQuery(BaseModel):
    query: str = Field(min_length=1, max_length=1200)


@app.post("/policies/search")
async def search_policies(body: PolicyQuery):
    return {"passages": await asyncio.to_thread(app.state.policies.search, body.query)}


async def read_socket(session):
    """Own the receiving half of the websocket and feed the capture queue."""
    while True:
        message = await session.socket.receive()
        if message["type"] == "websocket.disconnect":
            return
        if message.get("text") is not None:
            try:
                command = json.loads(message["text"])
            except ValueError:
                command = None
            if not session.handle_command(command):
                await session.socket.close(code=1003)
                return
            continue
        packet = message.get("bytes")
        if not packet or len(packet) > MAX_PACKET_BYTES or len(packet) % 2:
            await session.socket.close(code=1003)
            return
        with suppress(queue.Full):
            session.packets.put_nowait(packet)


async def write_outbox(session):
    """Own the sending half of the websocket and drop anything already cancelled."""
    while True:
        kind, payload = await session.outbox.get()
        if kind == "json":
            await session.socket.send_json(payload)
        else:
            await session.socket.send_bytes(payload)


@app.websocket("/audio/{order_id}")
async def audio_endpoint(socket: WebSocket, order_id: str):
    await socket.accept()
    session = CallSession(order_id, asyncio.get_running_loop(), socket, app.state)
    try:
        opening = await asyncio.wait_for(socket.receive_json(), timeout=5)
    except WebSocketDisconnect:
        return
    except (TimeoutError, ValueError, KeyError):
        await socket.close(code=1008)
        return
    if not session.handle_command(opening):
        await socket.close(code=1008)
        return

    session.start_workers()
    # The microphone opens now, while the greeting is still being synthesized,
    # so the caller can talk over it.
    await socket.send_json({"type": "audio.ready", "sampleRate": SAMPLE_RATE})
    tasks = [
        asyncio.create_task(read_socket(session)),
        asyncio.create_task(write_outbox(session)),
    ]
    try:
        done, _ = await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
        for task in done:
            task.result()
    except WebSocketDisconnect:
        pass
    finally:
        for task in tasks:
            task.cancel()
        for task in tasks:
            with suppress(asyncio.CancelledError, WebSocketDisconnect):
                await task
        await asyncio.to_thread(session.close)
