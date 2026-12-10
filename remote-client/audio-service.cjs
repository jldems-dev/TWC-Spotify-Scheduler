const maxBytes = 100 * 1024 * 1024;
const sessionId = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const active = phase => phase === "Downloading" || phase === "Ready" || phase === "Playing";

function createClientAudio({ createPlayer, request = fetch, now = Date.now, contact = () => {}, canPlay = () => true, cachedAudio, claimCachedSession = async () => true }) {
  let current;
  let seen = new Set();
  let origin;
  let authorization;
  let lastContact;
  let polling = false;
  let version;
  let clock;
  const prepared = new Map();
  const serverNow = () => Math.round(now() + (clock?.offset ?? 0));
  const keyFor = (session, asset) => session + ":" + asset.sha256;

  function warm(session, asset, volume) {
    const key = keyFor(session, asset);
    if (!prepared.has(key)) {
      const entry = { receivedAt: serverNow() };
      entry.ready = (async () => {
        const source = await cachedAudio(asset);
        if (prepared.get(key) !== entry) throw new Error("Preparation cancelled.");
        const player = entry.player = createPlayer();
        await player.prepare(source, volume);
        return { player, readyAt: serverNow() };
      })();
      prepared.set(key, entry);
      void entry.ready.catch(() => { if (prepared.get(key) === entry) { prepared.delete(key); entry.player?.stop(); } });
    }
    return prepared.get(key);
  }

  function updatePreparations(hints) {
    if (!cachedAudio || !Array.isArray(hints)) return;
    const wanted = new Set();
    for (const hint of hints.slice(0, 8)) {
      wanted.add(keyFor(hint.session, hint.asset));
      if (hint.session !== current?.id) warm(hint.session, hint.asset, hint.volume);
    }
    for (const [key, entry] of prepared) {
      if (wanted.has(key) || entry === current?.preparation) continue;
      entry.player?.stop();
      prepared.delete(key);
    }
  }

  function finish(record, phase) {
    if (record !== current || !active(record.phase)) return;
    record.phase = phase;
    if (record.cached) record.timing.completedAt = serverNow();
    record.abort.abort();
    clearTimeout(record.timer);
    record.source = undefined;
    record.player?.stop();
    record.preparation?.player?.stop();
  }

  function connect(nextOrigin, token) {
    const nextAuthorization = token ? "Pairing " + token : "";
    if (origin === nextOrigin && authorization === nextAuthorization) return;
    if (current) finish(current, "Interrupted");
    current = undefined;
    updatePreparations([]);
    version = undefined;
    clock = undefined;
    seen = new Set();
    origin = nextOrigin;
    authorization = nextAuthorization;
    lastContact = now();
  }

  async function play(record, base, auth) {
    let failure = "Interrupted";
    try {
      const response = await request(base + "/api/client-audio.file?id=" + record.id, {
        headers: { Authorization: auth }, redirect: "error",
        signal: AbortSignal.any([record.abort.signal, AbortSignal.timeout(30_000)]),
      });
      const mime = response.headers.get("content-type");
      const size = Number(response.headers.get("content-length"));
      failure = "Failed";
      if (!response.ok || !["audio/wav", "audio/mpeg"].includes(mime) ||
          !Number.isSafeInteger(size) || size < 1 || size > maxBytes || !response.body)
        throw new Error("Audio unavailable.");
      failure = "Interrupted";
      const chunks = [];
      let received = 0;
      for await (const chunk of response.body) {
        received += chunk.length;
        if (received > size) throw new Error("Unexpected audio length.");
        chunks.push(Buffer.from(chunk));
      }
      if (received !== size) throw new Error("Incomplete audio download.");
      if (current !== record || !active(record.phase)) return;
      failure = "Failed";
      record.player = createPlayer();
      const source = "data:" + mime + ";base64," + Buffer.concat(chunks, received).toString("base64");
      await record.player.play(source, record.volume, () => {
        if (current === record && active(record.phase)) {
          record.started = true;
          record.phase = "Playing";
        }
      });
      finish(record, "Completed");
    } catch {
      finish(record, failure);
    }
  }

  async function prepare(record, asset) {
    try {
      const key = keyFor(record.id, asset);
      if (record.scheduledAt !== undefined) {
        const entry = warm(record.id, asset, record.volume);
        record.preparation = entry;
        record.timing.preparationReceivedAt = entry.receivedAt;
        const { player, readyAt } = await entry.ready;
        prepared.delete(key);
        if (record !== current || !active(record.phase)) { player.stop(); return; }
        record.player = player;
        record.timing.readyAt = readyAt;
        if (!await claimCachedSession(record.id, record.kind)) { finish(record, "Interrupted"); return; }
      } else {
        record.source = await cachedAudio(asset);
        record.timing.readyAt = serverNow();
      }
      if (record !== current || !active(record.phase)) return;
      record.phase = "Ready";
      arm(record);
    } catch { finish(record, "Failed"); }
  }

  async function playCached(record) {
    if (record !== current || record.phase !== "Ready") return;
    if (Number.isFinite(record.startBy) && serverNow() >= record.startBy) {
      finish(record, "Failed");
      return;
    }
    try {
      if (!record.player && !await claimCachedSession(record.id, record.kind)) {
        finish(record, "Interrupted");
        return;
      }
      if (record !== current || record.phase !== "Ready") return;
      const started = (stamp = now()) => {
        if (record === current && active(record.phase)) {
          record.started = true;
          record.timing.startedAt = Math.round(stamp + (clock?.offset ?? 0));
          record.phase = "Playing";
        }
      };
      if (record.player) await record.player.start(record.volume, started);
      else {
        record.player = createPlayer();
        await record.player.play(record.source, record.volume, started);
      }
      finish(record, "Completed");
    } catch { finish(record, "Failed"); }
  }

  function arm(record) {
    if (record.phase !== "Ready" || record.timer) return;
    const remaining = Number.isFinite(record.startAt) ? record.startAt - serverNow() : record.delay;
    if (!Number.isFinite(remaining)) return;
    const expired = Number.isFinite(record.startBy)
      ? serverNow() >= record.startBy
      : record.scheduledAt !== undefined && remaining < -Math.max(100, clock?.rtt ?? 0);
    if (expired) {
      finish(record, "Failed");
      return;
    }
    record.timer = setTimeout(() => void playCached(record), Math.max(0, remaining));
  }

  function accept(command, base, auth) {
    if (current && active(current.phase) && (!command || command.id !== current.id || command.stop))
      finish(current, "Interrupted");
    if (!command || typeof command.id !== "string" || !sessionId.test(command.id) ||
        !Number.isInteger(command.volume) || command.volume < 0 || command.volume > 100) return;
    if (current?.id === command.id) {
      if (active(current.phase) && current.volume !== command.volume) {
        current.volume = command.volume;
        current.player?.setVolume(command.volume);
      }
      if (!command.stop && command.cached) {
        current.startAt = command.startAt;
        current.startBy = command.startBy;
        current.delay = Number.isFinite(command.delay) ? command.delay : undefined;
        arm(current);
      }
      return;
    }
    if (seen.has(command.id)) return;
    seen.add(command.id);
    if (seen.size > 256) seen.delete(seen.values().next().value);
    const phase = command.stop ? "Interrupted" : canPlay() ? "Downloading" : "Failed";
    current = { id: command.id, volume: command.volume, phase, cached: !!command.cached, kind: command.cached?.kind,
      scheduledAt: command.scheduledAt, startAt: command.startAt, startBy: command.startBy, timing: { receivedAt: serverNow() }, abort: new AbortController() };
    if (phase === "Downloading") {
      if (command.cached) void prepare(current, command.cached);
      else void play(current, base, auth);
    }
  }

  async function poll() {
    if (!origin || !authorization || polling) return;
    polling = true;
    const base = origin;
    const auth = authorization;
    const query = new URLSearchParams();
    if (current) {
      query.set("id", current.id);
      query.set("phase", current.phase);
      if (current.started && current.cached) query.set("started", "1");
      if (current.cached) for (const [name, value] of Object.entries(current.timing)) query.set(name, String(value));
    }
    if (Number.isInteger(version)) query.set("version", String(version));
    if (clock) query.set("rtt", String(Math.round(clock.rtt)));
    const sent = now();
    try {
      const response = await request(base + "/api/client-audio.poll?" + query, {
        method: "POST", headers: { Authorization: auth }, redirect: "error", signal: AbortSignal.timeout(5500),
      });
      if (base !== origin || auth !== authorization) return;
      if (response.status === 401) {
        contact(false);
        if (current) finish(current, "Interrupted");
        return;
      }
      if (!response.ok) throw new Error("Scheduler unavailable.");
      const { command, revision, receivedAt, serverTime, preparations, version: nextVersion } = await response.json();
      if (base !== origin || auth !== authorization) return;
      lastContact = now();
      if (Number.isFinite(receivedAt) && Number.isFinite(serverTime)) {
        const rtt = Math.max(0, lastContact - sent - (serverTime - receivedAt));
        const offset = (receivedAt - sent + serverTime - lastContact) / 2;
        if (!clock || rtt <= clock.rtt + 5 || lastContact - clock.at > 30_000) clock = { offset, rtt, at: lastContact };
      }
      version = nextVersion;
      contact(true, revision);
      accept(command, base, auth);
      updatePreparations(preparations);
      return Number.isInteger(version);
    } catch {
      if (base === origin && auth === authorization) contact(false);
      if (base === origin && auth === authorization && current && now() - lastContact >= 15_000)
        finish(current, "Interrupted");
    } finally {
      polling = false;
    }
  }

  return { connect, poll, status: () => current?.phase ?? "Idle" };
}

function createAudioWindow(BrowserWindow) {
  const player = new BrowserWindow({ show: false, webPreferences: {
    sandbox: true, contextIsolation: true, nodeIntegration: false,
    backgroundThrottling: false, autoplayPolicy: "no-user-gesture-required",
  } });
  player.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  player.webContents.on("will-navigate", event => event.preventDefault());
  return player;
}

function createElectronPlayer(BrowserWindow) {
  const player = createAudioWindow(BrowserWindow);
  let level = 100;
  return {
    async prepare(source, volume) {
      level = volume;
      await player.loadURL("about:blank");
      await player.webContents.executeJavaScript(`(async () => {
        const audio = new Audio();
        audio.preload = "auto";
        audio.volume = ${level / 100};
        window.playbackAudio = audio;
        window.playbackFinished = new Promise(resolve => {
          audio.onended = () => resolve(true);
          audio.onerror = () => resolve(false);
        });
        await new Promise((resolve, reject) => {
          audio.addEventListener("canplay", resolve, { once: true });
          audio.addEventListener("error", () => reject(new Error("Audio could not load.")), { once: true });
          audio.src = ${JSON.stringify(source)};
        });
      })()`);
    },
    async start(volume, started) {
      const stamp = await player.webContents.executeJavaScript(`(async () => {
        const audio = window.playbackAudio;
        audio.volume = ${volume / 100};
        const playing = new Promise(resolve => audio.addEventListener("playing", () => resolve(Date.now()), { once: true }));
        await audio.play();
        return playing;
      })()`);
      started(stamp);
      if (!await player.webContents.executeJavaScript("window.playbackFinished"))
        throw new Error("Client audio could not be played.");
    },
    async play(source, volume, started) {
      await this.prepare(source, volume);
      await this.start(volume, started);
    },
    setVolume(volume) {
      level = volume;
      if (!player.isDestroyed())
        void player.webContents.executeJavaScript(`if (window.playbackAudio) window.playbackAudio.volume = ${level / 100}`).catch(() => {});
    },
    stop() { if (!player.isDestroyed()) player.destroy(); },
  };
}

module.exports = { createClientAudio, createElectronPlayer, createAudioWindow };
