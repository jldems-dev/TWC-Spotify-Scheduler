import { createHash, randomUUID } from "node:crypto";
import { readFile, writeFile, rename } from "node:fs/promises";
import { activeQuietSchedules, type ScheduledEntry } from "./scheduler";
import { announcementEventsAt } from "./announcement-service";
import { audioId, type AudioKind } from "./client-audio";
import { defaultPlaylistSettings } from "./scheduled-playback";

type Store = {
  settings: Record<string, unknown>; schedules: unknown[]; exceptions: unknown[]; playlists: unknown[];
  announcements: any[]; advertisements: any[]; announcementSchedules: any[]; advertisementSchedules: any[];
};
export type Assignment = { announcements: string[]; advertisements: string[] };
export type SyncAsset = { id: string; kind: AudioKind; sha256: string; size: number; mime: string };
type Execution = { id: string; at: number; kind: AudioKind; asset: string; volume: number };
type Payload = ReturnType<typeof clientConfig> & { assignment: Assignment; assets: SyncAsset[]; plan: Execution[]; blocked: [number, number][]; validUntil: number; timeZone: string };
export const contentHash = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
const emptyAssignment = (): Assignment => ({ announcements: [], advertisements: [] });
const readFields = (value: any, keys: string) => Object.fromEntries(keys.split(" ").filter(key => value[key] !== undefined).map(key => [key, value[key]]));
export const synchronizedPlaylists = (playlists: Store["playlists"]) =>
  playlists.map(item => readFields(item, "id uri name description tracks"));

export function schedulerTimeZone(settings: Store["settings"]) {
  if (typeof settings.timezone === "string" && settings.timezone) {
    try { return new Intl.DateTimeFormat("en", { timeZone: settings.timezone }).resolvedOptions().timeZone; }
    catch { /* Older settings can contain an unavailable timezone. */ }
  }
  return Intl.DateTimeFormat().resolvedOptions().timeZone;
}

export function synchronizedExceptions(exceptions: Store["exceptions"], playlists: Store["playlists"]) {
  const catalog = new Map(synchronizedPlaylists(playlists).map(playlist => [playlist.id, playlist]));
  return exceptions.map(item => {
    const exception = readFields(item, "date type playlistId playlistName label scheduleId");
    if (exception.type !== "replace" || typeof exception.playlistId !== "string") return exception;
    const playlist = catalog.get(exception.playlistId);
    const canonical = defaultPlaylistSettings(exception.playlistId, playlist?.uri).defaultPlaylistUri;
    return {
      ...exception,
      ...(playlist?.name ? { playlistName: playlist.name } : {}),
      ...(canonical ? { playlistUri: canonical } : {}),
    };
  });
}

export function clientConfig(store: Store) {
  return {
    settings: readFields(store.settings, "pharmacyName schedulerEnabled missedSchedulePolicy defaultPlaylist defaultPlaylistUri"),
    schedules: store.schedules.map(item => readFields(item, "id name days dates date repeat start end playlistId playlistName enabled quiet")),
    exceptions: synchronizedExceptions(store.exceptions, store.playlists),
    playlists: synchronizedPlaylists(store.playlists),
    announcements: store.announcements.map(item => readFields(item, "id name enabled volume")),
    advertisements: store.advertisements.map(item => readFields(item, "id name description enabled volume")),
    announcementSchedules: store.announcementSchedules.map(item => readFields(item, "id name enabled date repeat time announcementId days start end firstAnnouncementId secondAnnouncementId")),
    advertisementSchedules: store.advertisementSchedules.map(item => readFields(item, "id name enabled type days start end times advertisementIds minIntervalMinutes maxIntervalMinutes repeatIntervalMinutes rotate")),
  };
}

const weekdays = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const clockMinutes = (value: string) => Number(value.slice(0, 2)) * 60 + Number(value.slice(3));
const shortHash = (value: string) => parseInt(contentHash(value).slice(0, 8), 16);
const dayKey = (date: Date) => [date.getFullYear(), String(date.getMonth() + 1).padStart(2, "0"), String(date.getDate()).padStart(2, "0")].join("-");
const minuteMs = 60_000;

export function clientBlocked(store: Store, from: number, until: number) {
  const quiet = (store.schedules as ScheduledEntry[]).filter(s => s.enabled && s.quiet);
  const holidays = new Set((store.exceptions as any[]).filter(x => x.type === "skip" && !x.scheduleId).map(x => x.date));
  const ranges: [number, number][] = [];
  for (let at = from; at < until; at += minuteMs) {
    const now = new Date(at);
    if (!holidays.has(dayKey(now)) && !activeQuietSchedules(quiet, now).length) continue;
    const last = ranges.at(-1);
    if (last && last[1] === at) last[1] += minuteMs;
    else ranges.push([at, at + minuteMs]);
  }
  return ranges;
}

export function clientPlan(store: Store, assignment: Assignment, from: number, until: number, blocked = clientBlocked(store, from, until)): Execution[] {
  if (store.settings.schedulerEnabled !== true) return [];
  const announcementSchedules = store.announcementSchedules.filter(s => s.enabled && assignment.announcements.includes(s.id));
  const advertisementSchedules = store.advertisementSchedules.filter(s => s.enabled && assignment.advertisements.includes(s.id));
  const libraries = {
    announcements: new Map(store.announcements.filter(item => item.enabled && audioId(item.id)).map(item => [item.id, item])),
    advertisements: new Map(store.advertisements.filter(item => item.enabled && audioId(item.id)).map(item => [item.id, item])),
  };
  const plan: Execution[] = [];
  const random = new Map<string, Set<number>>();
  const occurrenceIds = new Set<string>();
  const add = (id: string, at: number, kind: AudioKind, asset: string) => {
    const audio = libraries[kind].get(asset);
    if (!audio) return;
    const occurrence = contentHash(kind + ":" + id);
    if (occurrenceIds.has(occurrence)) return;
    if (plan.length >= 50_000) throw new Error("Assigned execution plan is too large to synchronize.");
    occurrenceIds.add(occurrence);
    plan.push({ id: occurrence, at, kind, asset, volume: audio.volume ?? 100 });
  };

  for (let at = from; at < until; at += minuteMs) {
    const now = new Date(at);
    const date = dayKey(now);
    if (blocked.some(([start, end]) => at >= start && at < end)) continue;
    for (const event of announcementEventsAt(announcementSchedules, now))
      add(event.key, at, "announcements", event.audioId);
    const minute = now.getHours() * 60 + now.getMinutes();
    for (const schedule of advertisementSchedules) {
      if (!schedule.days.includes(weekdays[now.getDay()])) continue;
      const start = clockMinutes(schedule.start);
      const end = clockMinutes(schedule.end);
      if (minute < start || minute >= end) continue;
      let due = false;
      let rotationIndex = 0;
      if (schedule.type === "weekly") {
        rotationIndex = schedule.times.findIndex((time: string) => clockMinutes(time) === minute);
        due = rotationIndex >= 0;
      }
      if (schedule.type === "repeat") {
        rotationIndex = (minute - start) / schedule.repeatIntervalMinutes;
        due = Number.isInteger(rotationIndex);
      }
      if (schedule.type === "random") {
        const key = schedule.id + ":" + date;
        let times = random.get(key);
        if (!times) {
          times = new Set<number>();
          const range = schedule.maxIntervalMinutes - schedule.minIntervalMinutes + 1;
          let offset = start;
          for (let step = 0; offset < end; step++) {
            offset += schedule.minIntervalMinutes + shortHash(key + ":" + step) % range;
            if (offset < end) times.add(offset);
          }
          random.set(key, times);
        }
        due = times.has(minute);
        if (due && schedule.rotate) rotationIndex = [...times].indexOf(minute);
      }
      if (!due) continue;
      const key = schedule.id + ":" + date + ":" + minute;
      const ids = schedule.advertisementIds.filter((id: string) => libraries.advertisements.has(id));
      if (ids.length) add(key, at, "advertisements", ids[schedule.rotate ? rotationIndex % ids.length : 0]);
    }
  }
  return plan;
}

export class ClientSync {
  private reportIds = new Map<string, number>();
  private pending = new Map<string, { key: string; value: Promise<Payload & { version: string }> }>();
  private writes = Promise.resolve();
  private change = 0;
  private instance = randomUUID();
  private library = new Map<string, { key: string; info: SyncAsset }>();
  private configurationHash = "";
  constructor(private deps: {
    assignmentFile: () => string;
    readStore: () => Promise<Store>;
    statAudio: (kind: AudioKind, id: string) => Promise<string>;
    readAudio: (kind: AudioKind, id: string) => Promise<{ bytes: Buffer; mime: string }>;
    schedulerDispatch?: boolean;
    coordinate?: (device: string, id: string, phase: string, kind: AudioKind) => Promise<void>;
    report: (device: string, report: { id: string; phase: string; at: number; kind: AudioKind }) => Promise<void>;
    now?: () => number;
  }) {}

  changed(store: Store) {
    const hash = contentHash(JSON.stringify([clientConfig(store), store.settings.timezone]));
    if (hash !== this.configurationHash) {
      this.configurationHash = hash;
      this.change++;
      this.pending.clear();
    }
  }
  notice() { return this.instance + ":" + this.change; }
  private async assignments(): Promise<Record<string, Assignment>> {
    try { return JSON.parse(await readFile(this.deps.assignmentFile(), "utf8")); }
    catch (error: any) { if (error?.code === "ENOENT") return {}; throw error; }
  }
  async assignment(device: string) { return (await this.assignments())[device] ?? emptyAssignment(); }
  setAssignment(device: string, value: Assignment) {
    const task = this.writes.then(async () => {
      const assignments = await this.assignments();
      assignments[device] = value;
      const file = this.deps.assignmentFile();
      await writeFile(file + ".tmp", JSON.stringify(assignments), { mode: 0o600 });
      await rename(file + ".tmp", file);
      this.change++;
      this.pending.delete(device);
    });
    this.writes = task.catch(() => {});
    return task;
  }
  async targets(kind: AudioKind) {
    const targets = new Map<string, string[]>();
    for (const [device, assignment] of Object.entries(await this.assignments())) {
      for (const scheduleId of new Set(assignment[kind])) {
        const devices = targets.get(scheduleId) ?? [];
        devices.push(device);
        targets.set(scheduleId, devices);
      }
    }
    return targets;
  }
  async asset(kind: AudioKind, id: string): Promise<SyncAsset> {
    const key = await this.deps.statAudio(kind, id);
    const name = kind + ":" + id;
    const saved = this.library.get(name);
    if (saved?.key === key) return saved.info;
    const { bytes, mime } = await this.deps.readAudio(kind, id);
    const info = { id, kind, sha256: contentHash(bytes), size: bytes.length, mime };
    this.library.set(name, { key, info });
    return info;
  }
  manifest(token: string) {
    return this.manifestForDevice(contentHash(token));
  }
  manifestForDevice(device: string) {
    const now = this.deps.now?.() ?? Date.now();
    const hour = Math.floor(now / 3_600_000) * 3_600_000;
    const key = this.change + ":" + Math.floor(now / minuteMs);
    const cached = this.pending.get(device);
    if (cached?.key === key) return cached.value;
    const value = this.build(device, hour);
    this.pending.set(device, { key, value });
    void value.catch(() => { if (this.pending.get(device)?.value === value) this.pending.delete(device); });
    return value;
  }
  private async build(device: string, hour: number) {
    const store = await this.deps.readStore();
    const assignment = await this.assignment(device);
    const validUntil = hour + 48 * 3_600_000;
    const from = hour - 5 * minuteMs;
    const blocked = clientBlocked(store, from, validUntil);
    const plan = this.deps.schedulerDispatch ? [] : clientPlan(store, assignment, from, validUntil, blocked);
    const wanted = new Map<string, { id: string; kind: AudioKind }>();
    for (const schedule of store.announcementSchedules.filter(s => s.enabled && assignment.announcements.includes(s.id)))
      for (const id of [schedule.announcementId, schedule.firstAnnouncementId, schedule.secondAnnouncementId])
        if (audioId(id)) wanted.set("announcements:" + id, { id, kind: "announcements" });
    for (const schedule of store.advertisementSchedules.filter(s => s.enabled && assignment.advertisements.includes(s.id)))
      for (const id of schedule.advertisementIds) wanted.set("advertisements:" + id, { id, kind: "advertisements" });
    const assets: SyncAsset[] = [];
    for (const { id, kind } of wanted.values()) {
      if (store[kind].some(item => item.id === id && item.enabled)) assets.push(await this.asset(kind, id));
    }
    const payload = { ...clientConfig(store), assignment, assets, plan, blocked, validUntil, timeZone: schedulerTimeZone(store.settings) };
    const encoded = JSON.stringify(payload);
    if (Buffer.byteLength(encoded) > 10 * 1024 * 1024 - 100) throw new Error("Client configuration is too large to synchronize.");
    return { ...payload, version: contentHash(encoded) };
  }
  async file(token: string, hash: string) {
    return this.fileForDevice(contentHash(token), hash);
  }
  async fileForDevice(device: string, hash: string) {
    const manifest = await this.manifestForDevice(device);
    const asset = manifest.assets.find(item => item.sha256 === hash);
    if (!asset) return null;
    const source = await this.deps.readAudio(asset.kind, asset.id);
    return contentHash(source.bytes) === hash ? source : null;
  }
  async report(token: string, id: string, phase: string, at: number, kind: AudioKind) {
    return this.reportForDevice(contentHash(token), id, phase, at, kind);
  }
  async reportForDevice(device: string, id: string, phase: string, at: number, kind: AudioKind) {
    if (phase === "Starting" && this.deps.schedulerDispatch) throw new Error("This Client must update to receive Scheduler playback commands.");
    if (phase === "Starting") {
      const manifest = await this.manifestForDevice(device);
      const event = manifest.plan.find(item => item.id === id && item.at === at && item.kind === kind);
      const now = this.deps.now?.() ?? Date.now();
      const limit = manifest.settings.missedSchedulePolicy === "latest-within-5-minutes" ? 300_000 : 60_000;
      if (!event || at > now || now - at >= limit || manifest.blocked.some(([start, end]) => now >= start && now < end)) throw new Error("Occurrence is not currently assigned to this Client.");
    }
    await this.deps.coordinate?.(device, id, phase, kind);
    if (phase === "Playing") return;
    const key = device + ":" + id + ":" + phase;
    if (this.reportIds.has(key)) return;
    this.reportIds.set(key, Date.now());
    if (this.reportIds.size > 4000) this.reportIds.delete(this.reportIds.keys().next().value!);
    try { await this.deps.report(device, { id, phase, at, kind }); }
    catch (error) { this.reportIds.delete(key); throw error; }
  }
}
