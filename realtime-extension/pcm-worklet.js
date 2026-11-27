class RealtimePcmCaptureProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.targetSampleRate = 16000;
    this.step = sampleRate / this.targetSampleRate;
    this.sourceBuffer = [];
    this.sourcePosition = 0;
    this.outputBuffer = [];
    this.outputChunkSize = Math.round(this.targetSampleRate * 0.1);
    this.outputStartFrame = 0;
  }

  process(inputs) {
    const channel = inputs[0]?.[0];
    if (!channel || channel.length === 0) return true;

    for (let i = 0; i < channel.length; i += 1) this.sourceBuffer.push(channel[i]);

    // Linear interpolation with one-sample lookahead. Consume source samples
    // after each pass so historical audio is never processed again.
    while (this.sourcePosition + 1 < this.sourceBuffer.length) {
      const left = Math.floor(this.sourcePosition);
      const fraction = this.sourcePosition - left;
      const sample = this.sourceBuffer[left] * (1 - fraction)
        + this.sourceBuffer[left + 1] * fraction;
      this.outputBuffer.push(sample);
      this.sourcePosition += this.step;
    }

    const consumed = Math.floor(this.sourcePosition);
    if (consumed >= this.sourceBuffer.length) {
      this.sourcePosition -= this.sourceBuffer.length;
      this.sourceBuffer = [];
    } else if (consumed > 0) {
      this.sourceBuffer.splice(0, consumed);
      this.sourcePosition -= consumed;
    }

    while (this.outputBuffer.length >= this.outputChunkSize) {
      const chunk = new Float32Array(this.outputBuffer.splice(0, this.outputChunkSize));
      this.port.postMessage({
        samples: chunk,
        startFrame: this.outputStartFrame,
        startTime: this.outputStartFrame / this.targetSampleRate,
        sampleRate: this.targetSampleRate,
      }, [chunk.buffer]);
      this.outputStartFrame += this.outputChunkSize;
    }
    return true;
  }
}

registerProcessor("realtime-pcm-capture", RealtimePcmCaptureProcessor);
