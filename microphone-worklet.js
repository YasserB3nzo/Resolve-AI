class MicrophoneCapture extends AudioWorkletProcessor {
  constructor() {
    super();
    this.packet = new Int16Array(1600);
    this.inputPerSample = sampleRate / 16000;
    this.reset();
    this.port.onmessage = () => this.reset();
  }

  reset() {
    this.offset = 0;
    this.inputWeight = 0;
    this.inputSum = 0;
  }

  process(inputs) {
    const channel = inputs[0]?.[0];
    if (!channel) return true;

    for (const sample of channel) {
      let remaining = 1;
      while (remaining > 1e-8) {
        const weight = Math.min(remaining, this.inputPerSample - this.inputWeight);
        this.inputWeight += weight;
        this.inputSum += sample * weight;
        remaining -= weight;
        if (this.inputWeight >= this.inputPerSample - 1e-8) {
          this.writeSample(this.inputSum / this.inputPerSample);
          this.inputWeight = this.inputSum = 0;
        }
      }
    }
    return true;
  }

  writeSample(sample) {
    const clipped = Math.max(-1, Math.min(1, sample));
    this.packet[this.offset++] = Math.round(clipped * (clipped < 0 ? 32768 : 32767));
    if (this.offset === this.packet.length) {
      this.port.postMessage(this.packet.buffer, [this.packet.buffer]);
      this.packet = new Int16Array(1600);
      this.offset = 0;
    }
  }
}

registerProcessor("resolve-microphone", MicrophoneCapture);
