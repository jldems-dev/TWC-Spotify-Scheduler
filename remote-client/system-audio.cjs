const path = require("node:path");
const { createAudioWindow } = require("./audio-service.cjs");

function createPacketReader(codec, version) {
  const sequenced = version >= 2;
  const header = version === 3 ? 14 : sequenced ? 6 : 2;
  let pending = Buffer.alloc(0);
  let expected;
  let lastTimestamp;
  let timestamp = 0;
  const recent = new Set();
  const counters = { bytes: 0, received: 0, missing: sequenced ? 0 : null, duplicates: 0,
    reordered: 0, late: 0, timestampGaps: 0, invalid: 0 };
  return {
    read(chunk) {
      const input = pending.length ? Buffer.concat([pending, chunk]) : Buffer.from(chunk);
      const packets = [];
      let offset = 0;
      while (input.length - offset >= header) {
        const length = input.readUInt16BE(offset);
        if (sequenced && length === 0) {
          offset += header;
          continue;
        }
        if (!length || length > 3840 || (codec === "pcm" && length !== 3840)) {
          counters.invalid++;
          throw new Error("Invalid live audio frame length.");
        }
        if (input.length - offset < length + header) break;
        const payload = offset + header;
        const sequence = sequenced ? input.readUInt32BE(offset + 2) : null;
        const wireTimestamp = version === 3 ? Number(input.readBigUInt64BE(offset + 6)) : null;
        offset = payload + length;
        counters.received++;
        let gap = 0;
        if (sequenced) {
          if (expected !== undefined) {
            gap = (sequence - expected) >>> 0;
            if (gap >= 0x80000000) {
              if (recent.has(sequence)) counters.duplicates++;
              else { counters.reordered++; counters.late++; }
              continue;
            }
            counters.missing += gap;
          }
          if (wireTimestamp !== null &&
              (!Number.isSafeInteger(wireTimestamp) || (lastTimestamp !== undefined &&
               wireTimestamp - lastTimestamp !== (gap + 1) * 20000))) {
            counters.timestampGaps++;
          }
          if (Number.isSafeInteger(wireTimestamp)) {
            if (lastTimestamp === undefined) timestamp = wireTimestamp;
            lastTimestamp = wireTimestamp;
          }
          expected = (sequence + 1) >>> 0;
          recent.add(sequence);
          if (recent.size > 256) recent.delete(recent.values().next().value);
        }
        // Continue the sequence clock if a sender's timestamp jumps unexpectedly.
        timestamp += gap * 20000;
        packets.push({ data: input.toString("base64", payload, offset), timestamp });
        timestamp += 20000;
        counters.bytes += length;
      }
      pending = input.subarray(offset);
      return packets;
    },
    stats: () => ({ ...counters }),
    end() {
      if (pending.length) { counters.invalid++; throw new Error("Truncated live audio frame."); }
    },
  };
}

function createSystemAudio(BrowserWindow, publish, request = fetch) {
  let connection;
  let volume = 100;
  let bufferTarget = 100;
  let status = "Idle";
  let diagnostics = null;
  let error = null;
  const snapshot = () => ({ status, volume, bufferTarget, diagnostics, error });
  function update(next) {
    status = next;
    publish(snapshot());
  }

  function connect(origin, token) {
    if (connection && connection.origin === origin && connection.token === token) return;
    if (connection) {
      connection.abort.abort();
      clearTimeout(connection.retry);
      if (connection.player && !connection.player.isDestroyed()) connection.player.destroy();
      connection = undefined;
    }
    diagnostics = error = null;
    update("Idle");
    if (!origin || !token) return;
    connection = { origin, token, abort: new AbortController() };
    void receive(connection);
  }

  async function receive(current) {
    const attempt = new AbortController();
    let timeout;
    let retryAfter = 5000;
    let reader;
    let format;
    let playerStats;
    let startedAt;
    let lastReport = -Infinity;
    const refresh = () => {
      if (!reader) return;
      const { bytes, ...counts } = reader.stats();
      diagnostics = { ...playerStats, ...counts, ...format, payloadKbps: Math.round(bytes * 8 / Math.max(1000, Date.now() - startedAt)) };
    };
    const watch = () => {
      clearTimeout(timeout);
      timeout = setTimeout(() => attempt.abort(new Error("Live audio connection timed out.")), 8000);
    };
    const signal = AbortSignal.any([current.abort.signal, attempt.signal]);
    const run = (script) => current.player.webContents.executeJavaScript(script);
    try {
      watch();
      const response = await request(current.origin + "/api/system-audio", {
        headers: { Authorization: "Pairing " + current.token, "X-TWC-Audio-Version": "3" }, redirect: "error", signal,
      });
      if (response.status === 429) {
        retryAfter = Math.max(retryAfter, (Number(response.headers.get("retry-after")) || 0) * 1000);
        return;
      }
      if (response.status !== 200 || !response.body) {
        if (current === connection && status !== "Idle" && response.status === 204) update("Idle");
        if (response.status !== 204) throw new Error(`Live stream request returned HTTP ${response.status}.`);
        return;
      }
      const codec = response.headers.get("x-twc-audio-codec");
      if (codec !== "opus" && codec !== "pcm") throw new Error("Unsupported live audio format.");
      const version = Number(response.headers.get("x-twc-audio-version")) || 1;
      const streamId = response.headers.get("x-twc-audio-stream");
      if (version === 3 && (!streamId || response.headers.get("x-twc-audio-rate") !== "48000" ||
          response.headers.get("x-twc-audio-channels") !== "2" || response.headers.get("x-twc-audio-frame-us") !== "20000"))
        throw new Error("Invalid live audio stream format.");
      if (![1, 2, 3].includes(version)) throw new Error("Unsupported live audio stream version.");
      const bitrate = Number(response.headers.get("x-twc-audio-bitrate")) || null;
      reader = createPacketReader(codec, version);
      format = { codec, bitrate, streamId, sampleRate: 48000, channels: 2 };
      startedAt = Date.now();
      signal.throwIfAborted();
      current.player = createAudioWindow(BrowserWindow);
      signal.addEventListener("abort", () => {
        if (current.player && !current.player.isDestroyed()) current.player.destroy();
      }, { once: true });
      await current.player.loadFile(path.join(__dirname, "system-audio-player.html"));
      await run(`window.startLiveAudio(${JSON.stringify(codec)}, ${volume}, ${bufferTarget})`);
      await run(`window.setLiveVolume(${volume})`);
      await run(`window.setLiveBufferTarget(${bufferTarget})`);
      refresh();
      update("Buffering live audio");
      for await (const chunk of response.body) {
        watch();
        const packets = reader.read(chunk);
        for (let offset = 0; offset < packets.length; offset += 16) {
          playerStats = await run(`window.playLivePackets(${JSON.stringify(packets.slice(offset, offset + 16))})`);
          if (playerStats?.failure) throw new Error(playerStats.failure);
        }
        if (current !== connection) return;
        const now = Date.now();
        const next = playerStats?.playing ? "Live Music Streaming" : "Buffering live audio";
        if (now - lastReport >= 1000 || status !== next) {
          if (!packets.length) playerStats = await run("window.liveAudioStats()");
          if (current !== connection) return;
          if (playerStats?.failure) throw new Error(playerStats.failure);
          refresh();
          error = null;
          lastReport = now;
          update(playerStats?.playing ? "Live Music Streaming" : "Buffering live audio");
        }
      }
      reader.end();
    } catch (failure) {
      if (connection === current) {
        refresh();
        error = attempt.signal.reason?.message || failure.message;
        retryAfter = reader ? 1000 : retryAfter;
        update("Reconnecting");
      }
    } finally {
      attempt.abort();
      clearTimeout(timeout);
      current.player = undefined;
      if (connection === current) {
        if (status === "Live Music Streaming" || status === "Buffering live audio") update("Idle");
        current.retry = setTimeout(() => void receive(current), retryAfter);
        current.retry.unref();
      }
    }
  }

  function setVolume(value) {
    if (!Number.isFinite(value) || value < 0 || value > 100) return snapshot();
    volume = value;
    const player = connection?.player;
    if (player && !player.isDestroyed()) {
      void player.webContents.executeJavaScript(`window.setLiveVolume?.(${volume})`).catch(() => {});
    }
    return snapshot();
  }

  function setBufferTarget(value) {
    if (![80, 100, 120].includes(value)) return snapshot();
    bufferTarget = value;
    const player = connection?.player;
    if (player && !player.isDestroyed()) {
      void player.webContents.executeJavaScript(`window.setLiveBufferTarget?.(${value})`).catch(() => {});
    }
    return snapshot();
  }

  return { connect, snapshot, setVolume, setBufferTarget };
}

module.exports = { createSystemAudio, createPacketReader };
