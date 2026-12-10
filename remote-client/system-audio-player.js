const sampleRate = 48000;
const channels = 2;
const frameSize = 960;
const bufferLimit = 0.5;
const frameDuration = 0.02;
const frameUs = 20000;
const scheduleLead = 0.012;
const opusHeadroom = 10 ** (-1 / 20);
let context;
let gain;
let decoder;
let failure;
let nextTime = 0;
let expectedTimestamp;
let running = false;
let underruns = 0;
let queuedDuration = 0;
let drift = 1;
let codec;
let baseTarget = 0.1;
let targetBuffer = baseTarget;
let stableSince = 0;
let decoded = 0;
let overflows = 0;
let decoderErrors = 0;
let concealed = 0;
let discontinuities = 0;
let scheduleDelayMs = 0;
let averageBufferMs = 0;
let inFlight = 0;
const queue = [];

function buffered(now) {
  return Math.max(0, nextTime - now) + queuedDuration;
}

function pump() {
  const now = context.currentTime;
  if (running && nextTime <= now) {
    running = false;
    underruns++;
    drift = 1;
    targetBuffer = Math.min(0.2, targetBuffer + frameDuration);
  }
  if (!running && queuedDuration + 0.000001 < targetBuffer) return;

  const restarting = !running;
  if (restarting) {
    nextTime = now + scheduleLead;
    running = true;
    stableSince = now;
  } else if (targetBuffer > baseTarget && now - stableSince >= 30) {
    targetBuffer = Math.max(baseTarget, targetBuffer - frameDuration);
    stableSince = now;
  }
  const depth = nextTime - now + queuedDuration;
  // Small corrections counter clock drift only when the buffer leaves its normal range.
  const desired = restarting ? 1 : depth > targetBuffer + 0.04 ? 1.003 : depth < targetBuffer - 0.025 ? 0.997 : 1;
  drift += (desired - drift) * 0.05;
  let fadeIn = restarting;
  for (const { buffer, fadeAfterGap } of queue) {
    const source = context.createBufferSource();
    source.buffer = buffer;
    source.playbackRate.value = drift;
    if (fadeIn || fadeAfterGap) {
      const fade = context.createGain();
      fade.gain.setValueAtTime(0, nextTime);
      fade.gain.linearRampToValueAtTime(1, nextTime + 0.005);
      source.connect(fade).connect(gain);
      source.onended = () => { source.disconnect(); fade.disconnect(); };
      fadeIn = false;
    } else {
      source.connect(gain);
      source.onended = () => source.disconnect();
    }
    scheduleDelayMs = Math.round((nextTime - now) * 1000);
    source.start(nextTime);
    nextTime += buffer.duration / drift;
  }
  queue.length = 0;
  queuedDuration = 0;
  averageBufferMs += (buffered(now) * 1000 - averageBufferMs) * 0.025;
}

function enqueue(buffer, timestamp) {
  const missing = expectedTimestamp === undefined ? 0 : Math.round((timestamp - expectedTimestamp) / frameUs);
  expectedTimestamp = timestamp + frameUs;
  const gapDuration = missing * frameDuration;
  const shortGap = missing > 0 && missing <= 5 && buffered(context.currentTime) + gapDuration + buffer.duration <= bufferLimit;
  if (shortGap) {
    const silence = context.createBuffer(channels, missing * frameSize, sampleRate);
    queue.push({ buffer: silence });
    queuedDuration += silence.duration;
    concealed += missing;
  } else if (missing > 0) {
    discontinuities++;
  }
  queue.push({ buffer, fadeAfterGap: missing > 0 });
  queuedDuration += buffer.duration;
  decoded++;
  pump();
}

function decodePCM(bytes) {
  if (bytes.byteLength !== frameSize * channels * 2) throw new Error("Invalid stereo PCM frame.");
  const buffer = context.createBuffer(channels, frameSize, sampleRate);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (let channel = 0; channel < channels; channel++) {
    const samples = buffer.getChannelData(channel);
    for (let i = 0; i < samples.length; i++) {
      samples[i] = view.getInt16((i * channels + channel) * 2, true) / 32768;
    }
  }
  return buffer;
}

window.startLiveAudio = async (format, volume, target = 100) => {
  codec = format;
  context = new AudioContext({ sampleRate, latencyHint: "interactive" });
  gain = context.createGain();
  gain.connect(context.destination);
  window.setLiveBufferTarget(target);
  gain.gain.value = (Math.max(0, Math.min(100, volume)) / 100) * (codec === "opus" ? opusHeadroom : 1);
  if (codec === "opus") {
    decoder = new AudioDecoder({
      output(audio) {
        try {
          inFlight = Math.max(0, inFlight - 1);
          if (failure) return;
          if (audio.sampleRate !== sampleRate || audio.numberOfChannels !== channels)
            throw new Error("Unexpected Opus output format.");
          const buffer = context.createBuffer(channels, audio.numberOfFrames, audio.sampleRate);
          for (let channel = 0; channel < channels; channel++) {
            audio.copyTo(buffer.getChannelData(channel), { planeIndex: channel, format: "f32-planar" });
          }
          enqueue(buffer, audio.timestamp);
        } catch (error) {
          decoderErrors++;
          failure = error;
        } finally { audio.close(); }
      },
      error(error) { decoderErrors++; failure = error; },
    });
    decoder.configure({ codec: "opus", sampleRate, numberOfChannels: channels });
  }
  await context.resume();
};

window.setLiveVolume = volume => {
  if (gain && Number.isFinite(volume)) {
    const attenuation = codec === "opus" ? opusHeadroom : 1;
    gain.gain.setTargetAtTime((Math.max(0, Math.min(100, volume)) / 100) * attenuation, context.currentTime, 0.01);
  }
};

window.setLiveBufferTarget = value => {
  if ([80, 100, 120].includes(value)) {
    const next = value / 1000;
    targetBuffer = Math.max(next, Math.min(0.2, targetBuffer + next - baseTarget));
    baseTarget = next;
  }
};

window.liveAudioStats = () => {
  const scheduled = Math.max(0, nextTime - context.currentTime);
  return {
    playing: running && scheduled > 0, sampleRate: context.sampleRate, channels, underruns,
    bufferMs: Math.round((scheduled + queuedDuration) * 1000),
    targetMs: Math.round(targetBuffer * 1000), averageBufferMs: Math.round(averageBufferMs),
    decoded, decoderErrors, overflows, concealed, discontinuities, scheduleDelayMs,
    failure: failure?.message ?? null,
    outputLatencyMs: Number.isFinite(context.outputLatency) ? Math.round(context.outputLatency * 1000) : null,
  };
};

window.playLivePackets = async packets => {
  for (const { data, timestamp } of packets) {
    if (failure) break;
    const isFull = () => inFlight >= 6 ||
      buffered(context.currentTime) + (inFlight + 1) * frameDuration > bufferLimit;
    if (isFull()) {
      overflows++;
      const deadline = performance.now() + 4000;
      while (!failure && isFull() && performance.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      if (!failure && isFull()) failure = new Error("Live audio playback stopped advancing while the queue was full.");
      if (failure) break;
    }
    try {
      const bytes = Uint8Array.fromBase64(data);
      if (decoder) {
        decoder.decode(new EncodedAudioChunk({ type: "key", timestamp, duration: frameUs, data: bytes }));
        inFlight++;
      } else enqueue(decodePCM(bytes), timestamp);
    } catch (error) {
      decoderErrors++;
      failure = error;
    }
  }
  return window.liveAudioStats();
};
