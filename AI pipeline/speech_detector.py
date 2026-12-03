"""Per-frame speech detection for the VAD worker.

Silero answers "is this speech". An energy gate can only answer "is this loud",
and breath, mic bumps and keyboard noise are loud — which is why the energy gate
interrupted the agent on almost any sound. The detector is the only thing that
changes between the two; turn segmentation is identical either way.
"""

import os
from importlib.util import find_spec
from pathlib import Path

import numpy as np

SPEECH_THRESHOLD = 0.5
SILERO_STATE_SHAPE = (2, 1, 128)
# The model is fed 64 samples of the previous frame ahead of each new 512-sample
# frame. Without that context it reports ~0.03 for everything, speech included.
SILERO_CONTEXT_SAMPLES = 64


def silero_model_path():
    """Locate the bundled Silero ONNX model without importing the package.

    `import silero_vad` pulls in torch, which this service does not need or want,
    so the data file is read straight out of the installed package directory.
    """
    override = os.getenv("VOICE_SILERO_MODEL")
    if override:
        return Path(override)
    spec = find_spec("silero_vad")
    origin = getattr(spec, "origin", None)
    return Path(origin).parent / "data" / "silero_vad.onnx" if origin else None


def load_silero(sample_rate):
    """Return a shared inference session, or None when the model is unavailable."""
    path = silero_model_path()
    if not path or not path.exists():
        return None
    import onnxruntime as ort

    options = ort.SessionOptions()
    # One frame at a time is tiny; extra threads only add scheduling overhead and
    # would compete with the transcription pool.
    options.intra_op_num_threads = 1
    options.inter_op_num_threads = 1
    options.log_severity_level = 3
    session = ort.InferenceSession(str(path), options, providers=["CPUExecutionProvider"])
    # Fail here rather than mid-call if the model signature ever changes.
    expected = {"input", "state", "sr"}
    missing = expected - {node.name for node in session.get_inputs()}
    if missing:
        raise ValueError(f"Unexpected Silero model inputs, missing {sorted(missing)}")
    return session


class SileroDetector:
    """One per call. The model is recurrent, so its state must not be shared."""

    def __init__(self, session, sample_rate):
        self.session = session
        self.sample_rate = np.array(sample_rate, dtype=np.int64)
        self.reset()

    def reset(self):
        self.state = np.zeros(SILERO_STATE_SHAPE, dtype=np.float32)
        self.context = np.zeros((1, SILERO_CONTEXT_SAMPLES), dtype=np.float32)
        self.last_probability = 0.0

    def __call__(self, frame):
        samples = np.frombuffer(frame, dtype="<i2").astype(np.float32) / 32768.0
        padded = np.concatenate([self.context, samples[None, :]], axis=1)
        probability, self.state = self.session.run(
            None, {"input": padded, "state": self.state, "sr": self.sample_rate}
        )
        self.context = padded[:, -SILERO_CONTEXT_SAMPLES:]
        self.last_probability = float(probability[0][0])
        return self.last_probability


class EnergyDetector:
    """The previous loudness gate, kept as a fallback via VOICE_VAD=energy."""

    def __init__(self, min_rms=45.0):
        self.min_rms = min_rms
        self.reset()

    def reset(self):
        self.noise_floor = 15.0
        self.last_probability = 0.0

    def __call__(self, frame):
        samples = np.frombuffer(frame, dtype="<i2").astype(np.float32)
        rms = float(np.sqrt(np.mean(samples * samples)))
        if rms < max(self.min_rms, self.noise_floor * 3):
            self.noise_floor = 0.92 * self.noise_floor + 0.08 * rms
            self.last_probability = 0.0
            return 0.0
        self.last_probability = 1.0
        return 1.0
