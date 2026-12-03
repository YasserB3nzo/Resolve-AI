"use strict";

// Ring tones are synthesised rather than shipped as audio files: no assets to
// load, nothing to fail at the moment the call arrives.
const patterns = {
  // Bright arpeggio that repeats, in the spirit of a messaging app ring.
  incoming: {
    period: 2.4,
    level: 0.16,
    wave: "triangle",
    notes: [
      { at: 0.00, hz: 987.77, hold: 0.18 },
      { at: 0.15, hz: 1318.51, hold: 0.18 },
      { at: 0.30, hz: 1567.98, hold: 0.32 },
      { at: 0.64, hz: 1318.51, hold: 0.18 },
      { at: 0.79, hz: 1567.98, hold: 0.42 },
    ],
  },
  // The tone you hear while the other end rings: two sine waves together.
  dialing: {
    period: 2.4,
    level: 0.09,
    wave: "sine",
    notes: [
      { at: 0, hz: 440, hold: 1.1 },
      { at: 0, hz: 480, hold: 1.1 },
    ],
  },
};

class Ringtone {
  constructor() {
    this.voices = new Set();
  }

  /** Browsers only allow audio that a gesture started, so open the context on a
   *  click and keep it for the ring that follows seconds later. */
  prime() {
    if (!window.AudioContext) return;
    this.context ||= new AudioContext();
    if (this.context.state === "suspended") this.context.resume().catch(() => {});
  }

  start(kind) {
    this.stop();
    this.prime();
    const pattern = patterns[kind];
    if (!this.context || !pattern) return;
    const play = () => {
      const start = this.context.currentTime + 0.02;
      for (const note of pattern.notes) this.tone(pattern, note, start + note.at);
    };
    play();
    this.timer = setInterval(play, pattern.period * 1000);
  }

  tone(pattern, note, at) {
    const oscillator = this.context.createOscillator();
    const envelope = this.context.createGain();
    oscillator.type = pattern.wave;
    oscillator.frequency.value = note.hz;
    envelope.gain.setValueAtTime(0, at);
    envelope.gain.linearRampToValueAtTime(pattern.level, at + 0.012);
    envelope.gain.setTargetAtTime(0, at + note.hold * 0.6, note.hold * 0.25);
    oscillator.connect(envelope).connect(this.context.destination);
    oscillator.start(at);
    oscillator.stop(at + note.hold + 0.4);
    this.voices.add(oscillator);
    oscillator.onended = () => this.voices.delete(oscillator);
  }

  stop() {
    clearInterval(this.timer);
    this.timer = undefined;
    for (const voice of this.voices) {
      try {
        voice.stop();
      } catch {
        // Already finished.
      }
    }
    this.voices.clear();
  }
}

const ringtone = new Ringtone();
