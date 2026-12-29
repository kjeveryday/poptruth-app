// Turns the shared tab's sound into quarter-second blocks of 16-bit mono samples.
class Capture extends AudioWorkletProcessor {
  constructor() {
    super();
    this.block = new Int16Array(4000);
    this.at = 0;
  }
  process(inputs) {
    const channels = inputs[0];
    const n = channels.length ? channels[0].length : 128;
    for (let i = 0; i < n; i++) {
      let sum = 0;
      for (const c of channels) sum += c[i];
      const v = channels.length ? Math.max(-1, Math.min(1, sum / channels.length)) : 0;
      this.block[this.at++] = v * 32767;
      if (this.at === this.block.length) {
        this.port.postMessage(this.block.buffer, [this.block.buffer]);
        this.block = new Int16Array(4000);
        this.at = 0;
      }
    }
    return true;
  }
}
registerProcessor('capture', Capture);
