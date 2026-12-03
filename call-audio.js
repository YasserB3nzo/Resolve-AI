"use strict";

class CallAudio {
  constructor(orderId, onEvent, onError) {
    this.orderId = orderId;
    this.onEvent = onEvent;
    this.onError = onError;
    this.stopped = false;
    this.confirmed = false;
    this.capturing = false;
    this.listening = false;
    this.queue = [];
    this.playing = null;
    this.kinds = new Map();
    this.pendingResponseId = null;
  }

  async start() {
    try {
      if (!navigator.mediaDevices?.getUserMedia || !window.AudioContext) {
        throw new Error("Microphone indisponible dans ce navigateur.");
      }
      const stream = await navigator.mediaDevices.getUserMedia({
        // Auto gain control stays on: with it off the browser's echo canceller
        // and noise suppression drove the captured signal to digital silence.
        audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      });
      if (this.stopped) {
        for (const track of stream.getTracks()) track.stop();
        return;
      }
      this.stream = stream;
      const context = this.context = new AudioContext();
      await context.audioWorklet.addModule("/microphone-worklet.js?v=4");
      if (this.stopped) return;
      await context.resume();
      if (this.stopped) return;

      const url = new URL(`/api/voice/${encodeURIComponent(this.orderId)}`, location.href);
      url.protocol = location.protocol === "https:" ? "wss:" : "ws:";
      const socket = this.socket = new WebSocket(url);
      socket.binaryType = "arraybuffer";
      this.timeout = setTimeout(() => this.fail("Le service vocal ne répond pas."), 15000);
      socket.addEventListener("message", (message) => this.receive(message));
      socket.addEventListener("close", () => this.fail("La connexion audio a été interrompue."));
    } catch (error) {
      this.fail(error.name === "NotAllowedError"
        ? "Autorisez le microphone pour continuer."
        : "Impossible de démarrer le microphone.");
    }
  }

  async receive({ data }) {
    if (this.stopped) return;
    try {
      if (data instanceof ArrayBuffer) {
        await this.enqueueAudio(data);
        return;
      }
      const event = JSON.parse(data);
      switch (event.type) {
        case "audio.error":
          this.fail(event.message);
          return;
        case "audio.ready":
          clearTimeout(this.timeout);
          this.capture();
          this.setListening(true);
          break;
        case "audio.begin":
          this.pendingResponseId = event.responseId;
          return;
        case "agent.thinking":
          // The agent has the floor until it hands it back.
          this.setListening(false);
          clearTimeout(this.timeout);
          this.timeout = setTimeout(() => this.fail("Le service de réponse ne répond pas."), 40000);
          break;
        case "agent.reply":
          this.setListening(false);
          clearTimeout(this.timeout);
          this.kinds.set(event.responseId, event.kind);
          this.timeout = setTimeout(() => this.fail("La réponse audio ne répond pas."), 25000);
          break;
        case "agent.listening":
          clearTimeout(this.timeout);
          this.setListening(true);
          break;
        case "audio.speech_started":
          clearTimeout(this.speechTimer);
          break;
        case "audio.no_transcript":
        case "audio.busy":
          this.watchForSpeech();
          break;
        case "order.confirmed":
          this.confirmed = true;
          break;
      }
      this.onEvent(event);
    } catch {
      this.fail("Impossible de traiter le flux audio.");
    }
  }

  async enqueueAudio(data) {
    clearTimeout(this.timeout);
    const responseId = this.pendingResponseId;
    this.pendingResponseId = null;
    if (responseId === null) return;
    const buffer = await this.context.decodeAudioData(data);
    if (this.stopped) return;
    this.queue.push({ responseId, buffer });
    this.play();
  }

  play() {
    if (this.playing || this.stopped) return;
    const next = this.queue.shift();
    if (!next) return;
    const source = this.context.createBufferSource();
    source.buffer = next.buffer;
    source.connect(this.context.destination);
    this.playing = { responseId: next.responseId, source };
    source.onended = () => {
      if (this.playing?.source !== source) return;
      this.playing = null;
      this.send({ type: "playback.finished", responseId: next.responseId });
      this.play();
    };
    this.onEvent({ type: "agent.speaking", kind: this.kinds.get(next.responseId) || "answer" });
    source.start();
  }

  stopPlayback() {
    this.queue.length = 0;
    const playing = this.playing;
    this.playing = null;
    if (!playing) return;
    playing.source.onended = null;
    try {
      playing.source.stop();
    } catch {
      // Already finished.
    }
  }

  capture() {
    if (this.capturing) return;
    this.capturing = true;
    this.source = this.context.createMediaStreamSource(this.stream);
    const capture = this.captureNode = new AudioWorkletNode(this.context, "resolve-microphone", { channelCount: 1 });
    const silence = this.context.createGain();
    silence.gain.value = 0;
    capture.connect(silence).connect(this.context.destination);
    capture.port.onmessage = ({ data }) => {
      if (this.stopped || !this.listening || this.socket.readyState !== WebSocket.OPEN) return;
      if (this.socket.bufferedAmount > 64 * 1024) this.fail("La connexion audio est trop lente.");
      else this.socket.send(data);
    };
  }

  /** The microphone is only connected while it is the caller's turn, so the
   *  agent cannot hear itself and the echo canceller has nothing to fight. */
  setListening(listening) {
    if (!this.capturing || this.listening === listening) return;
    this.listening = listening;
    if (listening) {
      this.source.connect(this.captureNode);
      this.watchForSpeech();
    } else {
      this.source.disconnect(this.captureNode);
      this.captureNode.port.postMessage("reset");
      clearTimeout(this.speechTimer);
    }
  }

  send(message) {
    if (this.stopped || this.socket.readyState !== WebSocket.OPEN) return;
    this.socket.send(JSON.stringify(message));
  }

  watchForSpeech() {
    clearTimeout(this.speechTimer);
    this.speechTimer = setTimeout(() => this.onEvent({ type: "audio.waiting" }), 8000);
  }

  fail(message) {
    if (this.stopped) return;
    this.stop();
    this.onError(message, this.confirmed);
  }

  stop() {
    if (this.stopped) return;
    this.stopped = true;
    clearTimeout(this.timeout);
    clearTimeout(this.speechTimer);
    this.stopPlayback();
    this.socket?.close();
    for (const track of this.stream?.getTracks() ?? []) track.stop();
    if (this.context && this.context.state !== "closed") this.context.close().catch(() => {});
  }
}
