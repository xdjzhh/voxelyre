class RealtimeTalkCapture extends AudioWorkletProcessor {
  constructor() {
    super();
    this.targetRate = 16000;
    this.ratio = sampleRate / this.targetRate;
    this.input = [];
    this.readIndex = 0;
    this.output = [];
    this.chunkSize = 320; // 20 ms at 16 kHz
  }

  process(inputs) {
    const input = inputs[0] && inputs[0][0];
    if (!input || input.length === 0) return true;
    for (let i = 0; i < input.length; i++) this.input.push(input[i]);

    while (this.input.length - this.readIndex >= 2) {
      const index = Math.floor(this.readIndex);
      const fraction = this.readIndex - index;
      const sample = this.input[index] * (1 - fraction) + this.input[index + 1] * fraction;
      this.output.push(sample);
      this.readIndex += this.ratio;

      if (this.output.length >= this.chunkSize) {
        const pcm = new Int16Array(this.chunkSize);
        for (let i = 0; i < this.chunkSize; i++) {
          const value = Math.max(-1, Math.min(1, this.output[i]));
          pcm[i] = value < 0 ? value * 32768 : value * 32767;
        }
        this.output.splice(0, this.chunkSize);
        this.port.postMessage(pcm.buffer, [pcm.buffer]);
      }
    }

    const consumed = Math.floor(this.readIndex);
    if (consumed > 0) {
      this.input.splice(0, consumed);
      this.readIndex -= consumed;
    }
    return true;
  }
}

registerProcessor("realtime-talk-capture", RealtimeTalkCapture);
