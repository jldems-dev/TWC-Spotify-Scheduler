import type { AudioKind } from "./client-audio";

export class ClientSpotifyCoordination<T> {
  private sessions = new Map<string, { kind: AudioKind; until: number }>();
  private retired = new Set<string>();
  private snapshot: T | undefined;
  private sequenceOpen = false;
  private idleSince: number | undefined;
  private pendingStarts = 0;
  private preparing = false;
  private queue = Promise.resolve();
  constructor(private deps: {
    pause: () => Promise<T | undefined>;
    resume: (snapshot: T) => Promise<void>;
    blocked: () => Promise<boolean>;
    queued?: (now: number, idleSince: number) => Promise<boolean>;
    status: () => void;
    now?: () => number;
  }) {}

  ownsResume() { return this.snapshot !== undefined; }
  startingAudio() { return this.pendingStarts > 0 || this.preparing; }

  activity() {
    return { announcement: [...this.sessions.values()].some(x => x.kind === "announcements"),
      advertisement: [...this.sessions.values()].some(x => x.kind === "advertisements"),
      blocked: this.sequenceOpen };
  }

  private enqueue(operation: () => Promise<void>) {
    const work = this.queue.then(operation);
    this.queue = work.catch(() => {});
    return work;
  }

  handle(device: string, id: string, phase: string, kind: AudioKind) {
    const starting = phase === "Starting";
    if (starting) this.pendingStarts++;
    return this.enqueue(async () => {
      if (starting) this.pendingStarts--;
      const key = device + ":" + id;
      const until = (this.deps.now?.() ?? Date.now()) + 25_000;
      const active = this.sessions.get(key);
      if (phase === "Starting" && !active && !this.retired.has(key)) {
        if (!this.sequenceOpen) {
          this.preparing = true;
          try {
            this.snapshot = await this.deps.pause();
            this.sequenceOpen = true;
          } finally { this.preparing = false; }
        }
        this.idleSince = undefined;
        this.sessions.set(key, { kind, until });
        this.deps.status();
      } else if (phase === "Playing" && active) {
        active.until = until;
      } else if (!["Starting", "Playing"].includes(phase) && active) {
        this.retire(key);
        this.deps.status();
        await this.resume();
      }
    });
  }

  async play(kind: AudioKind, session: string, local: () => Promise<void>, clients: () => Promise<void>, onReleaseError: (error: unknown) => void) {
    await this.handle("scheduler", session, "Starting", kind);
    const heartbeat = setInterval(() => void this.handle("scheduler", session, "Playing", kind), 5000);
    heartbeat.unref();
    const localPlayback = Promise.resolve().then(local);
    const clientPlayback = Promise.resolve().then(clients);
    void Promise.allSettled([localPlayback, clientPlayback]).then(() => {
      clearInterval(heartbeat);
      return this.handle("scheduler", session, "Completed", kind);
    }).catch(onReleaseError);
    return localPlayback;
  }

  private retire(key: string) {
    this.sessions.delete(key);
    if (!this.sessions.size) this.idleSince = this.deps.now?.() ?? Date.now();
    this.retired.add(key);
    if (this.retired.size > 4000) this.retired.delete(this.retired.values().next().value!);
  }

  private async resume() {
    if (!this.sequenceOpen || this.sessions.size || this.pendingStarts || await this.deps.blocked()) return;
    const now = this.deps.now?.() ?? Date.now();
    if (this.idleSince !== undefined && await this.deps.queued?.(now, this.idleSince)) return;
    if (this.pendingStarts) return;
    if (this.snapshot !== undefined) await this.deps.resume(this.snapshot);
    this.snapshot = undefined;
    this.idleSince = undefined;
    this.sequenceOpen = false;
    this.deps.status();
  }

  restore(snapshot: T) {
    return this.enqueue(async () => {
      if (!this.sequenceOpen) {
        this.sequenceOpen = true;
        this.idleSince = this.deps.now?.() ?? Date.now();
      }
      this.snapshot ??= snapshot;
      await this.resume();
    });
  }

  sweep() {
    return this.enqueue(async () => {
      const before = this.sessions.size;
      const now = this.deps.now?.() ?? Date.now();
      for (const [key, session] of this.sessions) if (session.until <= now) this.retire(key);
      if (before !== this.sessions.size) this.deps.status();
      await this.resume();
    });
  }
}
