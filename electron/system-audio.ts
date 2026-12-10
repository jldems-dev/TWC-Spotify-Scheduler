import { app, BrowserWindow, desktopCapturer, session } from "electron";
import { createHash, randomUUID } from "node:crypto";
import type { ServerResponse } from "node:http";
import path from "node:path";

type Codec = "opus" | "pcm";
const pairingId = (token: string) => createHash("sha256").update(token).digest("hex");
const frameLimit = 3840;
const bitrate = 192000;
const heartbeats = { 2: Buffer.alloc(6), 3: Buffer.alloc(14) };
type WireVersion = 1 | 2 | 3;
type CapturePacket = { data: Uint8Array; sequence: number; timestamp: number; capturedAt: number };
type CaptureBatch = {
  codec: Codec;
  packets: CapturePacket[];
  dropped: number;
  encodingError: string | null;
  captureRate: number | null;
  captureChannels: number | null;
  captured: number;
  encoded: number;
  captureGaps: number;
  encoderDrops: number;
  queueDrops: number;
  captureQueue: number;
  trackFormatChanges: number;
  trackMutes: number;
  trackMuted: boolean | null;
  defaultOutput: string | null;
  defaultOutputChanges: number;
  maxCallbackIntervalMs: number | null;
  level: { leftRms: number; rightRms: number; peak: number; fullScaleSamples: number } | null;
  encodingMs: number | null;
};
type Subscriber = { response: ServerResponse; version: WireVersion; blockedAt: number | null };
export function readSystemAudioPreference(settings: Record<string, unknown>) {
  const targets = Array.isArray(settings.systemAudioTargets) ? settings.systemAudioTargets : [];
  return {
    enabled: settings.systemAudioEnabled !== false,
    targets: [...new Set(targets.filter((id): id is string => typeof id === "string" && /^[a-f0-9]{64}$/.test(id)))].slice(0, 64),
  };
}

const captureDiagnostics = () => ({
  captureRate: null as number | null, captureChannels: null as number | null,
  dropped: 0, encodingError: null as string | null,
  captured: 0, encoded: 0, captureGaps: 0, encoderDrops: 0, queueDrops: 0, captureQueue: 0,
  trackFormatChanges: 0, trackMutes: 0, trackMuted: null as boolean | null,
  defaultOutput: null as string | null, defaultOutputChanges: 0, maxCallbackIntervalMs: null as number | null,
  level: null as CaptureBatch["level"],
  encodingMs: null as number | null,
});

export class SystemAudio {
  private enabled = true;
  private capture?: BrowserWindow;
  private codec?: Codec;
  private error: string | null = null;
  private retryAt = 0;
  private targets = new Set<string>();
  private listeners = new Map<string, Subscriber>();
  private diagnostics = captureDiagnostics();
  private slowDisconnects = 0;
  private payloadBytes = 0;
  private sentFrames = 0;
  private transmitted = 0;
  private sendFailures = 0;
  private invalidFrames = 0;
  private captureToSendMs: number | null = null;
  private lastFrameAt: number | null = null;

  status() {
    const contents = this.capture?.webContents;
    const pid = contents && !contents.isDestroyed() ? contents.getOSProcessId() : 0;
    const process = pid ? app.getAppMetrics().find(item => item.pid === pid) : undefined;
    const connectedTargets = [...this.listeners].filter(([, item]) => !item.response.destroyed).map(([id]) => id);
    return {
      enabled: this.enabled, starting: !!this.capture && !this.codec,
      codec: this.codec ?? null, error: this.error, targets: [...this.targets],
      connectedTargets,
      diagnostics: {
        ...this.diagnostics, sampleRate: 48000, channels: 2, bitrate: this.codec === "opus" ? bitrate : null,
        payloadKbps: this.sentFrames ? Math.round(this.payloadBytes * 8 / (this.sentFrames * 20)) : null,
        connected: connectedTargets.length,
        slowDisconnects: this.slowDisconnects,
        lastFrameAt: this.lastFrameAt,
        transmitted: this.transmitted, sendFailures: this.sendFailures, invalidFrames: this.invalidFrames,
        captureToSendMs: this.captureToSendMs,
        captureCpu: process?.cpu.percentCPUUsage ?? null,
        captureWorkingSetMiB: process?.memory ? process.memory.workingSetSize / 1024 : null,
        transmitQueueBytes: [...this.listeners.values()].reduce((sum, { response }) => sum + response.writableLength, 0),
      },
    };
  }

  configure(enabled: boolean, targets: string[]) {
    this.enabled = enabled;
    this.targets = new Set(targets);
    for (const [id, { response }] of this.listeners) {
      if (!this.targets.has(id)) response.destroy();
    }
    if (!enabled || !this.targets.size) this.stop();
    return this.status();
  }

  remove(id: string) {
    this.targets.delete(id);
    this.listeners.get(id)?.response.destroy();
    if (!this.targets.size) this.stop();
  }

  clear() {
    this.targets.clear();
    this.stop();
  }

  stop() {
    this.error = null;
    this.retryAt = 0;
    const capture = this.capture;
    this.capture = undefined;
    this.codec = undefined;
    for (const { response } of this.listeners.values()) response.destroy();
    this.listeners.clear();
    if (capture && !capture.isDestroyed()) capture.destroy();
  }

  subscribe(token: string, response: ServerResponse, allows: () => Promise<boolean>, version: WireVersion = 1) {
    return this.subscribeForDevice(pairingId(token), response, allows, version);
  }

  subscribeForDevice(id: string, response: ServerResponse, allows: () => Promise<boolean>, version: WireVersion = 1) {
    if (!this.enabled || !this.targets.has(id)) {
      response.writeHead(204).end();
      return;
    }
    if (!this.codec) {
      if (!this.capture && Date.now() >= this.retryAt) {
        try { this.start(); }
        catch (error) { this.captureFailed(error); }
      }
      response.writeHead(204).end();
      return;
    }
    if (this.listeners.get(id)?.response.destroyed === false) {
      response.writeHead(409).end();
      return;
    }
    const listener = { response, version, blockedAt: null };
    this.listeners.set(id, listener);
    response.on("drain", () => {
      const current = this.listeners.get(id);
      if (current === listener) current.blockedAt = null;
    });
    const check = setInterval(() => {
      void allows().then(valid => { if (!valid) response.destroy(); }).catch(() => response.destroy());
    }, 10_000);
    response.once("close", () => {
      clearInterval(check);
      if (this.listeners.get(id) === listener) this.listeners.delete(id);
    });
    response.once("error", () => { this.sendFailures++; response.destroy(); });
    response.socket?.setNoDelay(true);
    response.writeHead(200, {
      "Content-Type": "application/octet-stream",
      "X-TWC-Audio-Codec": this.codec,
      ...(version > 1 ? { "X-TWC-Audio-Version": String(version) } : {}),
      ...(version === 3 ? {
        "X-TWC-Audio-Stream": randomUUID(), "X-TWC-Audio-Rate": "48000", "X-TWC-Audio-Channels": "2",
        "X-TWC-Audio-Frame-Us": "20000",
      } : {}),
      ...(this.codec === "opus" ? { "X-TWC-Audio-Bitrate": String(bitrate) } : {}),
    });
    response.flushHeaders();
  }

  revoke(token: string) { this.remove(pairingId(token)); }

  private captureFailed(error: unknown) {
    this.stop();
    this.error = error instanceof Error ? error.message : String(error);
    this.retryAt = Date.now() + 5000;
  }

  private checkBackpressure(listener: Subscriber, now: number) {
    const { response, blockedAt } = listener;
    if (response.destroyed) return false;
    // Bound queued bytes and time independently so a stalled client cannot accumulate delay.
    if (response.writableLength >= 48 * 1024 || (blockedAt !== null && now - blockedAt >= 300)) {
      this.slowDisconnects++;
      this.sendFailures++;
      response.destroy();
      return false;
    }
    return true;
  }

  private send(listener: Subscriber, frame: Buffer, now: number) {
    if (!this.checkBackpressure(listener, now)) return false;
    if (!listener.response.write(frame)) listener.blockedAt ??= now;
    return true;
  }

  private publishPacket(packet: CapturePacket, now: number) {
    const { data, sequence, timestamp, capturedAt } = packet;
    if (!data.byteLength || data.byteLength > frameLimit || (this.codec === "pcm" && data.byteLength !== frameLimit)) {
      this.invalidFrames++;
      return;
    }
    this.payloadBytes += data.byteLength;
    this.sentFrames++;
    this.lastFrameAt = now;
    const frames = new Map<WireVersion, Buffer>();
    for (const listener of this.listeners.values()) {
      const version = listener.version;
      let frame = frames.get(version);
      if (!frame) {
        const header = version === 3 ? 14 : version === 2 ? 6 : 2;
        frame = Buffer.allocUnsafe(header + data.byteLength);
        frame.writeUInt16BE(data.byteLength);
        if (version > 1) frame.writeUInt32BE(sequence, 2);
        if (version === 3) frame.writeBigUInt64BE(BigInt(timestamp), 6);
        frame.set(data, header);
        frames.set(version, frame);
      }
      if (this.send(listener, frame, now)) {
        this.transmitted++;
        const delay = Math.max(0, now - capturedAt);
        this.captureToSendMs = this.captureToSendMs === null ? delay : 0.95 * this.captureToSendMs + 0.05 * delay;
      }
    }
  }

  private start() {
    if (process.platform !== "win32") {
      this.error = "System audio capture requires Windows.";
      this.retryAt = Infinity;
      return;
    }
    const isolated = session.fromPartition("twc-system-audio");
    const capture = new BrowserWindow({ show: false, webPreferences: {
      session: isolated, sandbox: true, contextIsolation: true, nodeIntegration: false,
      backgroundThrottling: false, autoplayPolicy: "no-user-gesture-required",
    } });
    this.capture = capture;
    this.error = null;
    this.diagnostics = captureDiagnostics();
    this.slowDisconnects = this.payloadBytes = this.sentFrames = 0;
    this.transmitted = this.sendFailures = this.invalidFrames = 0;
    this.captureToSendMs = null;
    this.lastFrameAt = null;
    const fail = (error: unknown) => {
      if (this.capture !== capture) return;
      this.captureFailed(error);
    };
    capture.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    capture.webContents.on("will-navigate", event => event.preventDefault());
    capture.webContents.on("render-process-gone", () => fail("The audio capture process exited."));
    capture.on("unresponsive", () => fail("The audio capture process stopped responding."));
    capture.on("closed", () => {
      if (this.capture === capture) fail("The audio capture window closed.");
      if (!this.capture) isolated.setDisplayMediaRequestHandler(null);
    });
    isolated.setDisplayMediaRequestHandler((request, callback) => {
      if (this.capture !== capture || request.frame !== capture.webContents.mainFrame || !request.audioRequested) {
        callback(null);
        return;
      }
      void desktopCapturer.getSources({ types: ["screen"], thumbnailSize: { width: 0, height: 0 } })
        .then(sources => callback(this.capture === capture && sources[0] ? { video: sources[0], audio: "loopback" } : null),
          () => callback(null));
    });
    const startup = setTimeout(() => {
      if (!this.codec) fail("Windows system audio capture could not start in time.");
    }, 12_000);
    capture.once("closed", () => clearTimeout(startup));
    void this.runCapture(capture).catch(fail);
  }

  private async runCapture(capture: BrowserWindow) {
    await capture.loadFile(path.join(__dirname, "../electron/system-audio-capture.html"));
    if (this.capture !== capture) return;
    const codec: unknown = await capture.webContents.executeJavaScript("window.startSystemAudio()", true);
    if (this.capture !== capture) return;
    if (codec !== "opus" && codec !== "pcm") throw new Error("Could not initialize system audio capture.");
    this.codec = codec;
    let lastWrite = Date.now();
    while (this.capture === capture) {
      const batch: CaptureBatch =
        await capture.webContents.executeJavaScript("window.waitForSystemAudio()");
      if (this.capture !== capture) return;
      const now = Date.now();
      const { packets, codec, ...diagnostics } = batch;
      this.diagnostics = diagnostics;
      if (this.codec !== batch.codec) {
        for (const { response } of this.listeners.values()) response.destroy();
        this.codec = codec;
        this.payloadBytes = this.sentFrames = 0;
      }
      for (const listener of this.listeners.values()) this.checkBackpressure(listener, now);
      for (const packet of packets) this.publishPacket(packet, now);
      if (packets.length) lastWrite = now;
      if (now - lastWrite >= 2000) {
        for (const listener of this.listeners.values()) {
          if (listener.version !== 1) this.send(listener, heartbeats[listener.version], now);
        }
        lastWrite = now;
      }
    }
  }
}
