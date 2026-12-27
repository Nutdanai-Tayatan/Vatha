class VathaPcm extends AudioWorkletProcessor {
  constructor() {
    super();
    this.batch = new Int16Array(1600);
    this.length = 0;
  }

  process(inputs) {
    const channels = inputs[0];
    if (!channels?.length) return true;
    for (let i=0; i<channels[0].length; i++) {
      let value = 0;
      for (const channel of channels) value += channel[i];
      value = Math.max(-1, Math.min(1, value / channels.length));
      this.batch[this.length++] = Math.round(value * 32767);
      if (this.length === this.batch.length) {
        const bytes = this.batch.buffer;
        this.port.postMessage(bytes, [bytes]);
        this.batch = new Int16Array(1600);
        this.length = 0;
      }
    }
    return true;
  }
}
registerProcessor('vatha-pcm', VathaPcm);
