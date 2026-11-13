class RealtimePcmCaptureProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.buffer = [];
    this.chunkSize = Math.max(128, Math.round(sampleRate * 0.1));
    this.bufferStartFrame = 0;
    this.totalFrames = 0;
  }

  process(inputs) {
    const channel = inputs[0]?.[0];
    if (!channel || channel.length === 0) return true;

    if (this.buffer.length === 0) this.bufferStartFrame = this.totalFrames;
    for (let i = 0; i < channel.length; i += 1) this.buffer.push(channel[i]);
    this.totalFrames += channel.length;
    while (this.buffer.length >= this.chunkSize) {
      const chunk = new Float32Array(this.buffer.splice(0, this.chunkSize));
      this.port.postMessage({
        samples: chunk,
        startFrame: this.bufferStartFrame,
        startTime: this.bufferStartFrame / sampleRate,
        sampleRate,
      }, [chunk.buffer]);
      this.bufferStartFrame += this.chunkSize;
    }
    return true;
  }
}

registerProcessor("realtime-pcm-capture", RealtimePcmCaptureProcessor);
