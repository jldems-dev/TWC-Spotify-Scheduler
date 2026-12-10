import { createHash, randomUUID } from "node:crypto";

export const audioLimit = 100 * 1024 * 1024;
export const audioId = (value: unknown): value is string =>
  typeof value === "string" && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(value);
export const audioKind = (value: unknown): value is AudioKind => value === "announcements" || value === "advertisements";
export const audioVolume = (value: unknown): value is number =>
  typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 100;
export type AudioKind = "announcements" | "advertisements";
export type AudioPhase = "Idle" | "Ready" | "Downloading" | "Playing" | "Completed" | "Failed" | "Interrupted";
export type AudioTiming = { preparationReceivedAt?: number; receivedAt?: number; readyAt?: number; startedAt?: number; completedAt?: number };
type CachedAudio = { sha256: string; size: number; mime: string };
export type AudioPreparation = { session: string; scheduledAt: number; asset: CachedAudio & { kind: AudioKind; id: string }; volume: number };
type Job = { id: string; kind: AudioKind; audioId: string; volume: number; stop: boolean; claimed: boolean; phase: AudioPhase; cached?: CachedAudio; scheduledAt?: number; sentAt?: number; timing?: AudioTiming; startAt?: number; deadline?: number; started?: boolean };
type Device = { seen: number; address: string; job?: Job; version: number; rtt?: number; hints?: AudioPreparation[]; wake?: () => void };
const terminal = (phase: AudioPhase) => ["Completed", "Failed", "Interrupted"].includes(phase);
const lease = 15_000;
const scheduledStartGrace = 7000;
const startDeadline = (job: Job) => Math.min((job.startAt ?? Infinity) + scheduledStartGrace, job.deadline ?? Infinity);
const deviceId = (token: string) => createHash("sha256").update(token).digest("hex");

export class ClientAudioQueue {
  private devices = new Map<string, Device>();

  private changed(device: Device) {
    device.version++;
    device.wake?.();
  }

  setPreparations(hints: Map<string, AudioPreparation[]>, currentMinute: number) {
    for (const [id, device] of this.devices) {
      const next = [...(device.hints ?? []).filter(hint => hint.scheduledAt === currentMinute), ...(hints.get(id) ?? [])].slice(0, 8);
      if (JSON.stringify(next) === JSON.stringify(device.hints ?? [])) continue;
      device.hints = next;
      this.changed(device);
    }
  }

  wait(token: string, version: number, signal: AbortSignal) {
    return this.waitForDevice(deviceId(token), version, signal);
  }

  waitForDevice(id: string, version: number, signal: AbortSignal) {
    const device = this.devices.get(id);
    if (!device || device.version !== version || device.wake || signal.aborted) return Promise.resolve();
    return new Promise<void>(resolve => {
      const done = () => {
        clearTimeout(timer);
        signal.removeEventListener("abort", done);
        device.wake = undefined;
        resolve();
      };
      const timer = setTimeout(done, 3000);
      device.wake = done;
      signal.addEventListener("abort", done, { once: true });
    });
  }

  markSent(token: string, session: string, at: number) {
    return this.markSentForDevice(deviceId(token), session, at);
  }

  markSentForDevice(id: string, session: string, at: number) {
    const job = this.devices.get(id)?.job;
    if (job?.id === session) job.sentAt ??= at;
  }

  deliveryLead(session: string) {
    return Math.max(0, ...[...this.devices.values()].filter(device =>
      device.job?.id === session && !terminal(device.job.phase) && device.rtt !== undefined)
      .map(device => Math.min(250, 2 * (device.rtt ?? 0))));
  }
  constructor(private now = Date.now) {}

  private expire(device: Device) {
    if (device.job && !terminal(device.job.phase) && (this.now() - device.seen >= lease || this.now() >= (device.job.deadline ?? Infinity) ||
        (device.job.phase !== "Playing" && this.now() >= startDeadline(device.job))))
      device.job.phase = "Interrupted";
  }

  list() {
    return [...this.devices.entries()].map(([id, device]) => {
      this.expire(device);
      const job = device.job;
      return { id, address: device.address, online: this.now() - device.seen < lease,
        sessionId: job?.id ?? null, phase: job?.phase ?? "Idle", volume: job?.volume ?? 100 };
    });
  }

  poll(token: string, address: string, reportId: string | null, phase: string | null, started = false, timing?: AudioTiming, rtt?: number) {
    return this.pollForDevice(deviceId(token), address, reportId, phase, started, timing, rtt);
  }

  pollForDevice(key: string, address: string, reportId: string | null, phase: string | null, started = false, timing?: AudioTiming, rtt?: number) {
    let device = this.devices.get(key);
    if (!device) {
      if (this.devices.size >= 32) {
        const stale = [...this.devices].find(([, entry]) => this.now() - entry.seen >= lease);
        if (!stale) return { command: null };
        this.expire(stale[1]);
        this.devices.delete(stale[0]);
      }
      device = { seen: this.now(), address, version: 0 };
      this.devices.set(key, device);
    }
    this.expire(device);
    device.seen = this.now();
    device.address = address;
    if (rtt !== undefined) device.rtt = rtt;
    const job = device.job;
    if (job && job.id === reportId && !terminal(job.phase)) {
      if (timing) job.timing = { ...job.timing, ...timing };
      if (job.startAt !== undefined && (started || phase === "Playing" || phase === "Completed")) job.started = true;
      if (phase === "Interrupted" || phase === "Failed" ||
          ((job.claimed || job.startAt !== undefined) && (phase === "Playing" || phase === "Completed")) ||
          (job.cached && job.phase === "Idle" && phase === "Ready") ||
          (phase === "Downloading" && job.phase === "Idle")) job.phase = phase;
    }
    return { version: device.version, preparations: device.hints ?? [],
      command: job && !terminal(job.phase) ? { id: job.id, volume: job.volume, stop: job.stop, ...(job.cached ? {
        cached: { ...job.cached, id: job.audioId, kind: job.kind }, startAt: job.startAt ?? null,
        startBy: job.startAt === undefined ? null : startDeadline(job),
        scheduledAt: job.scheduledAt, sentAt: job.sentAt,
        delay: job.startAt === undefined ? null : Math.max(0, job.startAt - this.now()),
      } : {}) } : null };
  }

  play(id: string, kind: AudioKind, asset: string, volume: number) {
    const device = this.devices.get(id);
    if (device) this.expire(device);
    if (!device || this.now() - device.seen >= lease) throw new Error("This Client is offline.");
    if (device.job && !terminal(device.job.phase)) throw new Error("This Client already has an audio session.");
    const session = randomUUID();
    device.job = { id: session, kind, audioId: asset, volume, stop: false, claimed: false, phase: "Idle" };
    this.changed(device);
    return session;
  }

  prepare(id: string, kind: AudioKind, asset: string, volume: number, session: string, cached: CachedAudio, scheduledAt?: number) {
    const device = this.devices.get(id);
    if (device) this.expire(device);
    if (!device || this.now() - device.seen >= lease || (device.job && !terminal(device.job.phase))) return;
    device.job = { id: session, kind, audioId: asset, volume, cached, scheduledAt, stop: false, claimed: false, phase: "Idle",
      deadline: this.now() + 180_000 };
    this.changed(device);
    return device.job;
  }

  release(session: string, startAt: number) {
    for (const device of this.devices.values()) {
      const job = device.job;
      if (job?.id === session && job.startAt === undefined && !terminal(job.phase) && !job.stop) {
        job.startAt = startAt;
        this.changed(device);
      }
    }
  }

  settle(id: string, session: string, phase: "Failed" | "Interrupted") {
    const device = this.devices.get(id);
    const job = device?.job;
    if (device && job?.id === session && !terminal(job.phase)) {
      job.phase = phase;
      this.changed(device);
    }
  }

  control(id: string, session: string, action: "stop" | "volume", volume?: number) {
    const device = this.devices.get(id);
    if (device) this.expire(device);
    const job = device?.job;
    if (!job || job.id !== session || terminal(job.phase)) return false;
    if (action === "stop") job.stop = true;
    if (action === "volume" && audioVolume(volume)) job.volume = volume;
    if (device) this.changed(device);
    return true;
  }

  claim(token: string, session: string) {
    return this.claimForDevice(deviceId(token), session);
  }

  claimForDevice(id: string, session: string) {
    const device = this.devices.get(id);
    if (!device) return null;
    this.expire(device);
    const job = device.job;
    if (!job || job.id !== session || terminal(job.phase) || job.stop || job.claimed || job.cached) return null;
    job.claimed = true;
    job.phase = "Downloading";
    return job;
  }

  clear() {
    for (const [id, device] of this.devices) {
      if (device.job) this.settle(id, device.job.id, "Interrupted");
    }
    this.devices.clear();
  }

  revoke(token: string) {
    return this.revokeId(deviceId(token));
  }

  revokeId(id: string) {
    const job = this.devices.get(id)?.job;
    if (job) this.settle(id, job.id, "Interrupted");
    this.devices.delete(id);
  }
}
