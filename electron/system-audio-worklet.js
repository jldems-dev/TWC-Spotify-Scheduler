const frameSize = 960;
const frameSamples = frameSize * 2;

class LoopbackCaptureProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.frame = new Float32Array(frameSamples);
    this.position = 0;
    this.frameStart = 0;
    this.sampleCursor = 0;
    this.credits = 0;
    this.port.onmessage = ({ data }) => {
      if (data?.type === "credit" && Number.isInteger(data.count) && data.count > 0)
        this.credits = Math.min(8, this.credits + data.count);
    };
  }

  process(inputs, outputs) {
    const input = inputs[0];
    const output = outputs[0];
    if (output) for (const channel of output) channel.fill(0);
    const left = input?.[0];
    const right = input?.[1] || left;
    if (left && right) {
      for (let i = 0; i < left.length; i++) {
        if (this.position === 0) this.frameStart = this.sampleCursor + i;
        this.frame[this.position++] = left[i];
        this.frame[this.position++] = right[i];
        if (this.position === frameSamples) {
          if (this.credits > 0) {
            const samples = this.frame;
            this.frame = new Float32Array(frameSamples);
            this.credits--;
            this.port.postMessage({ sampleIndex: this.frameStart, samples }, [samples.buffer]);
          }
          this.position = 0;
        }
      }
    }
    this.sampleCursor += left?.length || 128;
    return true;
  }
}

registerProcessor("twc-loopback-capture", LoopbackCaptureProcessor);
