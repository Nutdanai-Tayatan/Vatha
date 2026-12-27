class VathaPcm extends AudioWorkletProcessor {
  constructor() {
    super();
    this.buffer = new Int16Array(Math.round(sampleRate * 0.08));
    this.length = 0;
    this.port.onmessage = ({ data }) => {
      if (data !== "finish") return;
      this.finished = true;
      this.send();
      this.port.postMessage("finished");
    };
  }

  send() {
    if (!this.length) return;
    const packet = this.buffer.slice(0, this.length).buffer;
    this.port.postMessage(packet, [packet]);
    this.length = 0;
  }

  process(inputs) {
    if (this.finished) return false;
    for (const sample of inputs[0][0] ?? []) {
      const gain = sample < 0 ? 32768 : 32767;
      this.buffer[this.length++] = Math.round(Math.max(-1, Math.min(1, sample)) * gain);
      if (this.length === this.buffer.length) this.send();
    }
    return true;
  }
}

registerProcessor("vatha-mobile-pcm", VathaPcm);
