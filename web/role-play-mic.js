/* The session runs at 48 kHz and sends mono 16 kHz PCM in 40 ms chunks. */
class PracticeMicrophone extends AudioWorkletProcessor {
  constructor() {
    super();
    this.packet = new Int16Array(640);
    this.offset = 0;
    this.samples = 0;
    this.sum = 0;
  }

  process(inputs) {
    const input = inputs[0][0];
    if (!input) return true;
    for (const sample of input) {
      this.sum += sample;
      if (++this.samples < 3) continue;
      const value = Math.max(-1, Math.min(1, this.sum / 3));
      this.packet[this.offset++] = Math.round(value * (value < 0 ? 32768 : 32767));
      this.sum = 0;
      this.samples = 0;
      if (this.offset === this.packet.length) {
        this.port.postMessage(this.packet.buffer, [this.packet.buffer]);
        this.packet = new Int16Array(640);
        this.offset = 0;
      }
    }
    return true;
  }
}

registerProcessor("practice-microphone", PracticeMicrophone);
