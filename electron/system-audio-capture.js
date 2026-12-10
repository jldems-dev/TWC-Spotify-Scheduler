const sampleRate = 48000;
const frameSize = 960;
const bitrate = 192000;
const queueLimit = 25;
const queue = [];
let failure;
let encoder;
let codec = "pcm";
let timestamp = 0;
let dropped = 0;
let encodingError = null;
let encodingMs = null;
let captureRate = null;
let captureChannels = null;
let trackFormatChanges = 0;
let trackMutes = 0;
let trackMuted = null;
let defaultOutput = null;
let defaultOutputChanges = 0;
let maxCallbackIntervalMs = null;
let callbackIntervalPeak = 0;
let lastCallbackAt;
let lastObservationAt = 0;
let lastFormat;
let level = null;
let levelSamples = 0;
let leftPower = 0;
let rightPower = 0;
let peak = 0;
let fullScaleSamples = 0;
let captured = 0;
let encoded = 0;
let captureGaps = 0;
let encoderDrops = 0;
let queueDrops = 0;
let wake;
const pending = [];

function enqueue(data, timing) {
  if (queue.length >= queueLimit) {
    queue.shift();
    dropped++;
    queueDrops++;
  }
  queue.push({ data, ...timing });
  wake?.();
}

window.drainSystemAudio = () => {
  if (failure) throw new Error(failure);
  return { codec, captureQueue: queue.length, packets: queue.splice(0), dropped, encodingError,
    captureRate, captureChannels, captured, encoded, captureGaps, encoderDrops, queueDrops,
    trackFormatChanges, trackMutes, trackMuted, defaultOutput, defaultOutputChanges,
    maxCallbackIntervalMs, level, encodingMs };
};

window.waitForSystemAudio = async () => {
  if (!queue.length && !failure) {
    await new Promise(resolve => {
      const timer = setTimeout(() => wake(), 100);
      wake = () => { clearTimeout(timer); wake = undefined; resolve(); };
    });
  }
  return window.drainSystemAudio();
};

function fallbackToPCM(error) {
  encodingError = error?.message || "Opus encoding is unavailable.";
  encoderDrops += pending.length;
  queueDrops += queue.length;
  dropped += queue.length + pending.length;
  pending.length = 0;
  if (encoder?.state === "configured") encoder.close();
  encoder = undefined;
  codec = "pcm";
  queue.length = 0;
}

window.startSystemAudio = async () => {
  const opus = { codec: "opus", sampleRate, numberOfChannels: 2, bitrate,
    opus: { frameDuration: 20000, application: "audio", signal: "music", usedtx: false } };
  try {
    if ((await AudioEncoder.isConfigSupported(opus)).supported) {
      encoder = new AudioEncoder({
        output(chunk) {
          if (codec !== "opus") return;
          const timing = pending.shift();
          if (!timing || (chunk.duration != null && chunk.duration !== 20000)) {
            if (timing) { dropped++; encoderDrops++; }
            fallbackToPCM(new Error("Unexpected Opus packet timing."));
            return;
          }
          const packet = new Uint8Array(chunk.byteLength);
          chunk.copyTo(packet);
          encoded++;
          const delay = Math.max(0, Date.now() - timing.capturedAt);
          encodingMs = encodingMs === null ? delay : encodingMs + (delay - encodingMs) * 0.05;
          enqueue(packet, timing);
        },
        error: fallbackToPCM,
      });
      encoder.configure(opus);
      codec = "opus";
    } else fallbackToPCM();
  } catch (error) {
    fallbackToPCM(error);
  }

  // getDisplayMedia requires a video track. The stream sends only audio.
  const stream = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: {
    sampleRate: { ideal: sampleRate }, channelCount: { ideal: 2 },
    echoCancellation: false, noiseSuppression: false, autoGainControl: false,
  } });
  const [track] = stream.getAudioTracks();
  if (!track) throw new Error("Windows did not provide a system audio track.");
  function observeTrack() {
    const settings = track.getSettings();
    captureRate = settings.sampleRate ?? null;
    captureChannels = settings.channelCount ?? null;
    const format = [captureRate, captureChannels, settings.deviceId].join(":");
    if (lastFormat !== undefined && lastFormat !== format) trackFormatChanges++;
    lastFormat = format;
  }
  observeTrack();
  trackMuted = track.muted ?? null;
  track.onmute = () => { trackMuted = true; trackMutes++; };
  track.onunmute = () => { trackMuted = false; observeTrack(); };
  const devices = navigator.mediaDevices;
  let lastOutput;
  let outputRequest = 0;
  async function observeDefaultOutput() {
    const request = ++outputRequest;
    try {
      const outputs = (await devices.enumerateDevices()).filter(device => device.kind === "audiooutput");
      if (request !== outputRequest) return;
      const output = outputs.find(item => item.deviceId === "default");
      if (!output?.label && !output?.groupId) return;
      const identity = [output.label, output.groupId].join(":");
      if (lastOutput !== undefined && lastOutput !== identity) defaultOutputChanges++;
      lastOutput = identity;
      defaultOutput = output.label || null;
    } catch {
      // Chromium may withhold output names in the isolated capture window.
    }
  }
  void observeDefaultOutput();
  devices.addEventListener?.("devicechange", () => { observeTrack(); void observeDefaultOutput(); });
  for (const video of stream.getVideoTracks()) video.stop();
  track.onended = () => { failure = "Windows system audio capture ended."; wake?.(); };

  const context = new AudioContext({ sampleRate, latencyHint: "interactive" });
  await context.audioWorklet.addModule(new URL("system-audio-worklet.js", location.href));
  const source = context.createMediaStreamSource(new MediaStream([track]));
  const processor = new AudioWorkletNode(context, "twc-loopback-capture", {
    numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [2], channelCount: 2,
    channelCountMode: "explicit",
  });
  let expectedSample;
  processor.port.onmessage = ({ data }) => {
    processor.port.postMessage({ type: "credit", count: 1 });
    const { sampleIndex, samples } = data;
    const now = performance.now();
    if (lastCallbackAt !== undefined) callbackIntervalPeak = Math.max(callbackIntervalPeak, now - lastCallbackAt);
    lastCallbackAt = now;
    if (expectedSample !== undefined && sampleIndex > expectedSample) {
      const lost = Math.round((sampleIndex - expectedSample) / frameSize);
      captureGaps += lost;
      dropped += lost;
    }
    timestamp = Math.round(sampleIndex / sampleRate * 1_000_000);
    expectedSample = sampleIndex + frameSize;
    captured++;
    for (let i = 0; i < frameSize; i++) {
      const l = samples[i * 2];
      const r = samples[i * 2 + 1];
      leftPower += l * l;
      rightPower += r * r;
      const absL = Math.abs(l);
      const absR = Math.abs(r);
      peak = Math.max(peak, absL, absR);
      fullScaleSamples += Number(absL >= 1) + Number(absR >= 1);
    }
    const timing = { timestamp, sequence: (timestamp / 20000) >>> 0, capturedAt: Date.now() };
    if (encoder) {
      if (encoder.state === "configured" && pending.length < queueLimit) {
        const audio = new AudioData({ format: "f32", sampleRate, numberOfChannels: 2,
          numberOfFrames: frameSize, timestamp, data: samples });
        pending.push(timing);
        try { encoder.encode(audio); } catch (error) { fallbackToPCM(error); } finally { audio.close(); }
      } else { dropped++; encoderDrops++; }
    } else {
      const pcm = new Uint8Array(samples.length * 2);
      const view = new DataView(pcm.buffer);
      for (let j = 0; j < samples.length; j++) {
        view.setInt16(j * 2, Math.max(-32768, Math.min(32767, Math.round(samples[j] * 32768))), true);
      }
      enqueue(pcm, timing);
    }
    levelSamples += frameSize;
    if (levelSamples >= sampleRate) {
      level = { leftRms: Math.sqrt(leftPower / levelSamples), rightRms: Math.sqrt(rightPower / levelSamples),
        peak, fullScaleSamples };
      maxCallbackIntervalMs = callbackIntervalPeak || null;
      callbackIntervalPeak = 0;
      levelSamples = leftPower = rightPower = peak = fullScaleSamples = 0;
    }
    if (now - lastObservationAt >= 1000) {
      lastObservationAt = now;
      observeTrack();
    }
  };
  processor.port.postMessage({ type: "credit", count: 4 });
  source.connect(processor);
  // The worklet leaves its output silent so it cannot feed back into loopback.
  processor.connect(context.destination);
  await context.resume();
  return codec;
};
