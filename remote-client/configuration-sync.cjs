const fs = require("node:fs/promises");
const path = require("node:path");
const { createHash, randomUUID } = require("node:crypto");

const hash = value => createHash("sha256").update(value).digest("hex");
const digest = value => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const audioKind = kind => kind === "announcements" || kind === "advertisements";
const maxBytes = 100 * 1024 * 1024;
const categories = ["schedules", "exceptions", "playlists", "announcements", "advertisements", "announcementSchedules", "advertisementSchedules"];

async function jsonFile(file, fallback) {
  try { return JSON.parse(await fs.readFile(file, "utf8")); }
  catch (error) { if (error.code === "ENOENT") return fallback; throw error; }
}
async function writeAtomic(file, value) {
  const temp = file + "." + randomUUID() + ".tmp";
  try {
    await fs.writeFile(temp, value, { flag: "wx", mode: 0o600 });
    await fs.rename(temp, file);
  } finally { await fs.rm(temp, { force: true }).catch(() => {}); }
}

function validManifest(manifest) {
  if (!manifest || typeof manifest !== "object") return false;
  const { version, ...content } = manifest;
  return digest(version) && hash(JSON.stringify(content)) === version &&
    manifest.settings && typeof manifest.settings === "object" && categories.every(key => Array.isArray(manifest[key])) &&
    Array.isArray(manifest.assignment?.announcements) && Array.isArray(manifest.assignment?.advertisements) &&
    Number.isSafeInteger(manifest.validUntil) && typeof manifest.timeZone === "string" &&
    Array.isArray(manifest.assets) && manifest.assets.every(item => item &&
      digest(item.sha256) && typeof item.id === "string" && audioKind(item.kind) &&
      Number.isInteger(item.size) && item.size > 0 && item.size <= maxBytes && ["audio/wav", "audio/mpeg"].includes(item.mime)) &&
    Array.isArray(manifest.blocked) && manifest.blocked.every(range => Array.isArray(range) && range.length === 2 &&
      range.every(Number.isSafeInteger) && range[0] < range[1]) &&
    Array.isArray(manifest.plan) && manifest.plan.every(item => item &&
      digest(item.id) && audioKind(item.kind) && typeof item.asset === "string" &&
      Number.isSafeInteger(item.at) && item.at < manifest.validUntil &&
      Number.isInteger(item.volume) && item.volume >= 0 && item.volume <= 100);
}

async function boundedBody(response, limit) {
  if (!response.body) throw new Error("Missing response body.");
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > limit) throw new Error("Response exceeds its expected size.");
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks, size);
}

function createConfigurationSync({ storage, request = fetch, createPlayer, now = Date.now, canPlay = () => true }) {
  let context;
  let running;
  let syncing;
  let queued = false;

  const send = (ctx, endpoint, method = "GET", timeout = 10_000) => request(ctx.origin + "/api/client-audio." + endpoint, {
    method, headers: { Authorization: "Pairing " + ctx.token }, redirect: "error",
    signal: AbortSignal.any([ctx.abort.signal, AbortSignal.timeout(timeout)]),
  });
  const snapshot = () => {
    const records = Object.values(context?.journal ?? {});
    const last = records.filter(record => record.phase !== "Claimed").at(-1);
    return { connected: !!context?.online, sync: context?.status ?? "Unpaired",
      lastSync: context?.lastSync ?? null, manifest: context?.manifest ?? null,
      lastExecution: last ? { phase: last.phase, at: last.at, kind: last.kind } : null,
      pendingReports: records.filter(record => !record.reported && record.phase !== "Starting").length };
  };

  function connect(origin, token) {
    if ((context?.origin ?? "") === origin && (context?.token ?? "") === token) return;
    if (context) {
      context.abort.abort();
      if (running?.ctx === context) running.player?.stop();
    }
    context = undefined;
    if (!origin || !token) return;
    const directory = path.join(storage(), hash(origin + "|" + token));
    const ctx = {
      origin, token, directory, manifest: null, journal: {}, online: false, lastSync: null, revision: undefined,
      status: "Loading saved configuration", abort: new AbortController(), writes: Promise.resolve(),
    };
    context = ctx;
    ctx.ready = (async () => {
      await fs.mkdir(directory, { recursive: true });
      const saved = await jsonFile(path.join(directory, "configuration.json"), null);
      if (validManifest(saved)) ctx.manifest = saved;
      ctx.journal = await jsonFile(path.join(directory, "execution.json"), {});
      if (!ctx.journal || Array.isArray(ctx.journal) || typeof ctx.journal !== "object" ||
          Object.entries(ctx.journal).some(([id, record]) => !digest(id) || record?.id !== id || !audioKind(record.kind)))
        throw new Error("Invalid execution history.");
      for (const record of Object.values(ctx.journal)) {
        if (record.phase === "Starting") Object.assign(record, { phase: "Interrupted", reported: false });
      }
      await writeAtomic(path.join(directory, "execution.json"), JSON.stringify(ctx.journal));
      ctx.status = ctx.manifest ? "Using saved configuration" : "Waiting for initial sync";
    })().catch(() => { ctx.status = "Could not read saved configuration or execution history"; ctx.blocked = true; });
  }

  function sync() {
    if (!context) return Promise.resolve();
    if (syncing) { queued = true; return syncing.then(() => syncing); }
    const ctx = context;
    syncing = (async () => {
      await ctx.ready;
      try {
        const prior = ctx.manifest;
        const revision = ctx.revision;
        ctx.status = "Checking configuration";
        const response = await send(ctx, "sync" + (prior && !ctx.force ? "?version=" + prior.version : ""));
        if (response.status === 401) { connect("", ""); return; }
        if (response.status !== 304) {
          if (!response.ok) throw new Error("Scheduler unavailable.");
          const next = JSON.parse((await boundedBody(response, 10 * 1024 * 1024)).toString("utf8"));
          if (!validManifest(next)) throw new Error("Configuration integrity check failed.");
          const wanted = new Set(next.assets.map(asset => asset.sha256));
          const unique = [...new Map(next.assets.map(asset => [asset.sha256, asset])).values()];
          for (const [index, asset] of unique.entries()) {
            if (ctx.abort.signal.aborted) return;
            ctx.status = `Checking media ${index + 1} of ${unique.length}`;
            const file = path.join(ctx.directory, asset.sha256);
            let cached;
            try { cached = await fs.readFile(file); } catch (error) { if (error.code !== "ENOENT") throw error; }
            if (cached && cached.length === asset.size && hash(cached) === asset.sha256) continue;
            ctx.status = `Downloading media ${index + 1} of ${unique.length}`;
            const result = await send(ctx, "sync-file?hash=" + asset.sha256, "GET", 30_000);
            if (!result.ok || result.headers.get("content-type") !== asset.mime)
              throw new Error("Assigned media is unavailable.");
            const bytes = await boundedBody(result, asset.size);
            if (bytes.length !== asset.size || hash(bytes) !== asset.sha256) throw new Error("Audio integrity check failed.");
            await writeAtomic(file, bytes);
          }
          if (context !== ctx || ctx.revision !== revision) return;
          await writeAtomic(path.join(ctx.directory, "configuration.json"), JSON.stringify(next));
          ctx.manifest = next;
          for (const file of await fs.readdir(ctx.directory)) {
            if (digest(file) && !wanted.has(file)) await fs.rm(path.join(ctx.directory, file), { force: true }).catch(() => {});
          }
        }
        if (ctx.revision !== revision) return;
        ctx.force = false;
        ctx.reconciling = false;
        ctx.lastSync = now();
        ctx.status = "Synchronized";
      } catch (error) {
        if (!ctx.abort.signal.aborted) ctx.status = "Sync failed: " + String(error.message || error);
      }
    })().finally(() => {
      syncing = undefined;
      if (queued) { queued = false; void sync(); }
    });
    return syncing;
  }

  function contact(online, revision) {
    if (!context) return;
    const connected = context.online;
    context.online = online;
    if (online && typeof revision === "string" && (!connected || context.revision !== revision)) {
      context.revision = revision;
      context.reconciling = true;
      void sync();
    }
  }

  function update(ctx, task) {
    const work = ctx.writes.then(async () => {
      const draft = structuredClone(ctx.journal);
      const result = task(draft);
      if (!result) return false;
      await writeAtomic(path.join(ctx.directory, "execution.json"), JSON.stringify(draft));
      ctx.journal = draft;
      return true;
    });
    ctx.writes = work.catch(() => {});
    return work;
  }

  async function flush(ctx, record) {
    if (!ctx.online || ctx.abort.signal.aborted) return false;
    if (record.reported) return true;
    try {
      const query = new URLSearchParams({ id: record.id, at: String(record.at), phase: record.phase, kind: record.kind });
      const response = await send(ctx, "report?" + query, "POST", record.phase === "Starting" ? 12_000 : 3500);
      if (response.status === 401 && context === ctx) connect("", "");
      if (!response.ok) return false;
      if (record.phase === "Playing") return true;
      await update(ctx, journal => {
        if (journal[record.id]?.phase !== record.phase) return false;
        journal[record.id].reported = true;
        return true;
      });
      return true;
    } catch { return false; }
  }

  async function execute(ctx, event, asset) {
    let player;
    const record = { ...event, phase: "Starting", reported: false };
    running = { ctx, record, heartbeat: 0 };
    let phase = "Failed";
    try {
      if (ctx.online && !await flush(ctx, record) && ctx.online) throw new Error("Could not coordinate scheduled playback.");
      if (context !== ctx) throw new Error("Pairing changed.");
      let bytes;
      try {
        bytes = await fs.readFile(path.join(ctx.directory, asset.sha256));
        if (bytes.length !== asset.size || hash(bytes) !== asset.sha256) throw new Error("Cached audio integrity check failed.");
      } catch (error) {
        ctx.force = true;
        throw error;
      }
      if (context !== ctx) throw new Error("Pairing changed.");
      player = createPlayer();
      running.player = player;
      await player.play("data:" + asset.mime + ";base64," + bytes.toString("base64"), event.volume, () => { running.started = true; });
      phase = "Completed";
    } catch { if (context !== ctx || ctx.abort.signal.aborted) phase = "Interrupted"; }
    finally {
      player?.stop();
      running = undefined;
      const result = { ...record, phase };
      await update(ctx, journal => { journal[event.id] = result; return true; });
      await flush(ctx, result);
    }
  }

  let ticking = false;
  async function tick() {
    if (!context || ticking) return;
    const ctx = context;
    ticking = true;
    try {
      await ctx.ready;
      if (context !== ctx || ctx.blocked) return;
      const stamp = now();
      const manifest = ctx.manifest;
      if (manifest?.validUntil > stamp && !running && canPlay() && !(ctx.online && ctx.reconciling) &&
          !manifest.blocked.some(([start, end]) => stamp >= start && stamp < end)) {
        const waiting = manifest.plan.filter(event => event.at <= stamp && stamp - event.at < 300_000 && !ctx.journal[event.id]);
        const missed = waiting.filter(event => stamp - event.at >= 60_000);
        const due = waiting.find(event => stamp - event.at < 60_000) ??
          (manifest.settings.missedSchedulePolicy === "latest-within-5-minutes" ? missed.at(-1) : undefined);
        if (due) {
          const asset = manifest.assets.find(item => item.kind === due.kind && item.id === due.asset);
          const phase = asset ? "Starting" : "Failed";
          if (await update(ctx, journal => {
            for (const [key, entry] of Object.entries(journal))
              if (entry.reported && stamp - entry.at > 7 * 86400_000 && entry.phase !== "Starting") delete journal[key];
            if (journal[due.id]) return false;
            for (const event of missed) if (event.id !== due.id && !journal[event.id])
              journal[event.id] = { ...event, phase: "Skipped", reported: false };
            journal[due.id] = { ...due, phase, reported: false };
            return true;
          }) && asset && context === ctx) void execute(ctx, due, asset).catch(() => { ctx.status = "Could not record playback result"; });
        }
      }
      if (running?.ctx === ctx && running.started && stamp - running.heartbeat >= 5000) {
        running.heartbeat = stamp;
        void flush(ctx, { ...running.record, phase: "Playing" });
      }
      const outbox = Object.values(ctx.journal).filter(record => !record.reported && record.phase !== "Starting");
      if (outbox.length) await flush(ctx, outbox[0]);
    } catch { ctx.status = "Could not execute or record scheduled playback"; }
    finally { ticking = false; }
  }

  async function cachedAudio(asset) {
    const ctx = context;
    if (!ctx) throw new Error("Client is not paired.");
    await ctx.ready;
    if (!digest(asset.sha256) || !ctx.manifest?.assets.some(item => item.kind === asset.kind &&
        item.id === asset.id && item.sha256 === asset.sha256 && item.size === asset.size && item.mime === asset.mime))
      throw new Error("Assigned audio has not synchronized.");
    const bytes = await fs.readFile(path.join(ctx.directory, asset.sha256));
    if (context !== ctx || bytes.length !== asset.size || hash(bytes) !== asset.sha256) {
      ctx.force = true;
      throw new Error("Cached audio integrity check failed.");
    }
    return "data:" + asset.mime + ";base64," + bytes.toString("base64");
  }

  async function claimCachedSession(session, kind) {
    const ctx = context;
    if (!ctx) return false;
    await ctx.ready;
    if (ctx !== context || ctx.blocked) return false;
    const id = hash("scheduled-session:" + session);
    return update(ctx, journal => {
      if (journal[id]) return false;
      const at = now();
      for (const [key, record] of Object.entries(journal))
        if (record.reported && at - record.at > 7 * 86400_000) delete journal[key];
      journal[id] = { id, at, kind, phase: "Claimed", reported: true };
      return true;
    });
  }

  return { cachedAudio, claimCachedSession, connect, contact, sync, tick, snapshot, playing: () => !!running };
}

module.exports = { createConfigurationSync, validManifest };
