const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { EventEmitter } = require("node:events");
const { createRequire } = require("node:module");
const { runInNewContext } = require("node:vm");
const { createCipheriv, createDecipheriv, randomBytes } = require("node:crypto");
const { serverOrigin, permitsDashboardRequest } = require("./remote-client/server-address.cjs");
const config = require("./remote-client/builder.cjs");
const { savePairing, loadPairing, isPairingRequest } = require("./remote-client/pairing-storage.cjs");
const desktop = require("./package.json").build;
const clientPackage = require("./remote-client/package.json");
const { createClientUpdates, releaseBase } = require("./remote-client/client-updater.cjs");

it("collects multiple Scheduler discovery replies and ignores duplicates and out-of-subnet addresses", async () => {
  const filename = path.join(__dirname, "remote-client", "discovery.cjs");
  const source = await fs.readFile(filename, "utf8");
  const localRequire = createRequire(filename);
  const module = { exports: {} };
  let finish;
  class Socket extends EventEmitter {
    bind(_port, _address, ready) { ready(); }
    setBroadcast() {}
    close() {}
    send(request, port, address) {
      assert.equal(port, 38943);
      assert.equal(address, "192.168.1.255");
      const probe = request.toString().slice("twc-discover:".length);
      const reply = (name, ip, nonce = probe) => this.emit("message",
        Buffer.from(JSON.stringify({ name, address: ip, port: 38942, probe: nonce })), { address: ip, port });
      reply("Office", "192.168.1.12");
      reply("Office", "192.168.1.12");
      reply("Shop", "192.168.1.24");
      reply("Wrong subnet", "192.168.2.20");
      reply("Wrong probe", "192.168.1.30", "wrong");
    }
  }
  runInNewContext(source, {
    module, Buffer, clearTimeout() {},
    setTimeout(callback, delay) { if (delay === 1500) finish = callback; },
    require(name) {
      if (name === "node:dgram") return { createSocket: () => new Socket() };
      if (name === "node:os") return { networkInterfaces: () => ({
        Ethernet: [{ family: "IPv4", address: "192.168.1.40", netmask: "255.255.255.0" }],
      }) };
      return localRequire(name);
    },
  });
  const result = module.exports.discoverSchedulers();
  finish();
  assert.deepEqual(JSON.parse(JSON.stringify(await result)), [
    { name: "Office", address: "http://192.168.1.12:38942" },
    { name: "Shop", address: "http://192.168.1.24:38942" },
  ]);
});

describe("TWC Spotify Client for Windows", () => {
  it("renders synchronized configuration without redeclaring the preload bridge or initializing twice", async () => {
    const vm = require("node:vm");
    const source = await fs.readFile(path.join(__dirname, "remote-client", "sync.js"), "utf8");
    const html = await fs.readFile(path.join(__dirname, "remote-client", "sync.html"), "utf8");
    assert.equal((html.match(/src="sync\.js"/g) || []).length, 1);
    const makeNode = () => ({
      dataset: {}, children: [], append(...items) { this.children.push(...items); },
      replaceChildren() { this.children = []; }, querySelectorAll() { return []; },
      addEventListener(event, callback) { this[event] = callback; },
    });
    const nodes = new Map();
    const node = id => {
      if (!nodes.has(id)) nodes.set(id, makeNode());
      return nodes.get(id);
    };
    const timers = [];
    let syncCalls = 0;
    const bridge = Object.freeze({
      syncStatus: async () => ({
        connected: true, sync: "Synchronized", displayLabels: { "17:30": "5:30 PM" },
        manifest: { version: String(syncCalls), settings: {}, timeZone: "UTC", assignment: { announcements: [], advertisements: [] },
          schedules: [{ name: syncCalls ? "Updated schedule" : "Initial schedule", start: "17:30" }],
          exceptions: [], playlists: [], announcements: [], announcementSchedules: [], advertisements: [], advertisementSchedules: [] },
      }),
      syncNow: async () => { syncCalls++; },
    });
    const context = vm.createContext(vm.constants.DONT_CONTEXTIFY);
    Object.defineProperty(context, "connection", { value: bridge, configurable: false, writable: false });
    Object.assign(context, { window: context, document: { getElementById: node, createElement: makeNode }, setInterval: callback => timers.push(callback) });
    vm.runInContext(source, context);
    vm.runInContext(source, context);
    await new Promise(resolve => setImmediate(resolve));
    const rendered = item => [item.textContent, ...item.children.map(rendered)].join(" ");
    assert.equal(timers.length, 1);
    assert.equal(node("sync-connection").textContent, "Connected");
    assert.match(rendered(node("configuration")), /Initial schedule.*5:30 PM/);
    await node("sync").click();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(syncCalls, 1);
    assert.match(rendered(node("configuration")), /Updated schedule/);
    assert.equal(context.connection, bridge);
  });
  it("launches the Client entry through the Electron CLI with UI watching and forwarded switches, including in Electron-hosted terminals", async () => {
    const script = require("./package.json").scripts["dev:client"];
    assert.equal(script, "node remote-client/dev.cjs");
    const directory = path.join(__dirname, "remote-client");
    const source = await fs.readFile(path.join(directory, "dev.cjs"), "utf8");
    const process = { env: { ELECTRON_RUN_AS_NODE: "1" }, argv: ["node", "dev.cjs", "--user-data-dir=isolated"] };
    const modules = [];
    runInNewContext(source, { __dirname: directory, process, require: name => modules.push(name) });
    assert.deepEqual(modules, ["electron/cli.js"]);
    assert.deepEqual(process.argv.slice(2), [directory, "--watch-client", "--user-data-dir=isolated"]);
    assert.equal(process.env.ELECTRON_RUN_AS_NODE, undefined);
    assert.equal(clientPackage.main, "main.cjs");
    assert.ok(!config.files.includes("dev.cjs"));
  });
  it("packages the shared formatter and renders local day-first sync timestamps", () => {
    const { formatCalendarDate, formatLocalDateTime } = require("./remote-client/date-format.mjs");
    const timestamp = new Date(2027, 0, 5, 17, 8, 9).getTime();
    assert.equal(formatLocalDateTime(timestamp, { seconds: true }), "05/01/2027 · 5:08:09 PM");
    assert.equal(formatCalendarDate("2026-11-27"), "27/11/2026");
    assert.ok(config.files.includes("date-format.mjs"));
    assert.ok(desktop.files.includes("remote-client/date-format.mjs"));
  });
  it("normalizes private Client addresses and ports for saved connections", () => {
    assert.equal(serverOrigin("192.168.1.20"), "http://192.168.1.20:38942");
    assert.equal(serverOrigin(" http://10.1.2.3:34567/ "), "http://10.1.2.3:34567");
    assert.equal(serverOrigin("172.31.2.4:80"), "http://172.31.2.4");
  });

  it("rejects public and ambiguous addresses, credentials, paths, and malformed ports", () => {
    for (const value of [
      null, "spotify.com", "8.8.8.8", "172.32.2.4", "127.0.0.1", "localhost", "[::1]",
      "192.168.001.2", "192.168.1.2:65536", "192.168.1.2:0", "https://192.168.1.2",
      "http://secret@192.168.1.2", "192.168.1.2/api", "192.168.1.2?code=test", "192.168.1.2#section",
    ]) assert.throws(() => serverOrigin(value));
  });

  it("only permits dashboard requests at the configured origin and same-origin branding images", () => {
    const origin = serverOrigin("192.168.1.20");
    const permit = (url, resourceType = "xhr") => permitsDashboardRequest(origin, { url, resourceType });
    assert.equal(permit(origin + "/", "mainFrame"), true);
    assert.equal(permit(origin + "/api/playback.getStatus"), true);
    assert.equal(permit("blob:" + origin + "/logo", "image"), true);
    assert.equal(permit("blob:" + origin + "/script", "script"), false);
    assert.equal(permit(origin + "/", "subFrame"), false);
    for (const url of [
      "file:///C:/Windows/win.ini", "https://example.com", "http://192.168.1.20:5555/",
      "http://192.168.1.200:38942/", "ws://192.168.1.20:38942/",
    ]) assert.equal(permit(url), false);
  });

  it("uses independent Client version, product and update metadata", () => {
    assert.notEqual(config.appId, desktop.appId);
    assert.notEqual(config.productName, desktop.productName);
    assert.equal(config.productName, "TWC Spotify Client");
    assert.equal(config.nsis.shortcutName, config.productName);
    assert.notEqual(config.directories.output, desktop.directories.output);
    assert.equal(config.directories.app, "remote-client");
    assert.equal(config.win.artifactName, "TWC Spotify Client Setup.exe");
    assert.equal(config.publish.provider, "generic");
    assert.equal(config.publish.channel, "client");
    assert.equal(config.publish.url, releaseBase(`client-v${clientPackage.version}`));
    assert.equal(config.extraMetadata, undefined);
    assert.equal(clientPackage.dependencies["electron-updater"], require("./package.json").dependencies["electron-updater"]);
    assert.ok(config.files.every(file => !file.includes("*") && !file.includes("dist")));
  });

  it("keeps the existing pairing profile and Windows app ID after rebranding", async t => {
    const appData = await fs.mkdtemp(path.join(os.tmpdir(), "twc-client-profile-"));
    t.after(() => fs.rm(appData, { recursive: true, force: true }));
    const profile = path.join(appData, "TWC Spotify Remote");
    const filename = require.resolve("./remote-client/main.cjs");
    const requireClient = createRequire(filename);
    const source = await fs.readFile(filename, "utf8");
    const electron = {
      app: {
        commandLine: { hasSwitch: () => false },
        getPath: key => { assert.equal(key, "appData"); return appData; },
        setPath: (key, value) => { assert.equal(key, "userData"); assert.equal(value, profile); },
        setName: value => assert.equal(value, "TWC Spotify Client"),
        setAppUserModelId: value => assert.equal(value, config.appId),
        requestSingleInstanceLock: () => false,
        quit() {},
      },
      ipcMain: { handle() {} },
    };
    runInNewContext(source, {
      __dirname: path.dirname(filename),
      require: name => name === "electron" ? electron : requireClient(name),
    });
    assert.equal((await fs.stat(profile)).isDirectory(), true);
  });

  it("offers the latest published Client installer from the scheduler release repository", async () => {
    const { findRemoteInstaller, remoteReleaseRepository } = require("./dist-electron/remote-release.js");
    const { owner, repo } = desktop.publish.find(entry => entry.provider === "github");
    assert.deepEqual(remoteReleaseRepository, { owner, repo });
    const file = "TWC-Spotify-Client-Setup.exe";
    const sha256 = "a".repeat(64);
    const release = version => ({
      tag_name: `client-v${version}`, draft: false, prerelease: false,
      assets: [{
        name: file, state: "uploaded", size: 1024, digest: `sha256:${sha256}`,
        browser_download_url: `https://github.com/${owner}/${repo}/releases/download/client-v${version}/${file}`,
      }],
    });
    const old = release("1.0.9");
    const current = release("1.0.10");
    const tampered = release("1.0.12");
    tampered.assets[0].browser_download_url = tampered.assets[0].browser_download_url.replace("github.com", "example.com");
    const incomplete = release("1.0.13");
    incomplete.assets[0].digest = null;
    const mock = async (url, options) => {
      assert.equal(url, `https://api.github.com/repos/${owner}/${repo}/releases?per_page=100`);
      assert.equal(options.redirect, "error");
      return { ok: true, json: async () => [old, tampered, incomplete, { ...release("2.0.0"), prerelease: true }, current] };
    };
    assert.deepEqual(await findRemoteInstaller(mock), {
      version: "1.0.10", url: current.assets[0].browser_download_url, sha256,
    });
    assert.equal(await findRemoteInstaller(async () => ({ ok: true, json: async () => [tampered, incomplete] })), null);
    await assert.rejects(findRemoteInstaller(async () => ({ ok: false })), /Could not check GitHub/);
  });

  it("restores the encrypted pairing from disk and retains it while secure storage is unavailable", async t => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "twc-pairing-client-"));
    t.after(() => fs.rm(dir, { recursive: true, force: true }));
    const file = path.join(dir, "remote-server.json");
    const address = serverOrigin("192.168.1.20");
    const token = randomBytes(32).toString("base64url");
    const key = randomBytes(32);
    const iv = randomBytes(16);
    const storage = {
      isAsyncEncryptionAvailable: async () => true,
      encryptStringAsync: async value => {
        const cipher = createCipheriv("aes-256-ctr", key, iv);
        return Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
      },
      decryptStringAsync: async encrypted => {
        const decipher = createDecipheriv("aes-256-ctr", key, iv);
        return { result: Buffer.concat([decipher.update(encrypted), decipher.final()]).toString() };
      },
    };
    await fs.writeFile(file, JSON.stringify({ address }));
    assert.deepEqual(await loadPairing(file, storage), { address, token: "" });
    await savePairing(file, address, token, storage);
    const persisted = await fs.readFile(file, "utf8");
    assert.equal(persisted.includes(token), false);
    const unavailable = { isAsyncEncryptionAvailable: async () => false };
    assert.deepEqual(await loadPairing(file, unavailable), { address, token: "", unavailable: true });
    const unreadable = { ...storage, decryptStringAsync: async () => { throw new Error("Cannot decrypt"); } };
    assert.deepEqual(await loadPairing(file, unreadable), { address, token: "", invalid: true });
    assert.equal(await fs.readFile(file, "utf8"), persisted);
    assert.deepEqual(await loadPairing(file, storage), { address, token });
    await savePairing(file, address, "", storage);
    assert.deepEqual(await loadPairing(file, storage), { address, token: "" });
  });

  it("limits token injection to the configured origin and authorized playback requests", () => {
    const address = serverOrigin("192.168.1.20");
    const request = (url, method = "GET", resourceType = "xhr") => isPairingRequest(address, { url, method, resourceType });
    assert.equal(request(address + "/api/playback.getStatus"), true);
    assert.equal(request(address + "/api/playback.volume?percent=30", "POST"), true);
    assert.equal(request(address + "/api/playback.playlist?id=" + "A".repeat(22), "POST"), true);
    assert.equal(request(address + "/api/playback.playlist?id=invalid", "POST"), false);
    assert.equal(request(address + "/brand-logo"), true);
    assert.equal(request(address + "/api/playback.previous", "POST"), false);
    assert.equal(request(address + "/api/pairing.create", "POST"), false);
    assert.equal(request(address + "/api/playback.volume?percent=101", "POST"), false);
    assert.equal(request(address + "/api/playback.getStatus", "GET", "mainFrame"), false);
    assert.equal(request("http://192.168.1.21:38942/api/playback.getStatus"), false);
  });
});
const installerAsset = "TWC-Spotify-Client-Setup.exe";
const validChecksum = Buffer.alloc(64).toString("base64");
function releaseFixture(version, tag = `client-v${version}`) {
  return {
    tag_name: tag,
    draft: false,
    prerelease: false,
    assets: [installerAsset, "client.yml"].map(name => ({
      name, state: "uploaded", size: 100, browser_download_url: releaseBase(tag) + name,
    })),
  };
}

describe("independent Client updates", () => {
  const version = "1.0.11";
  const newer = "1.0.12";
  const release = releaseFixture(newer);
  const info = { version: newer, files: [{ url: installerAsset, size: 100, sha512: validChecksum }] };
  const officialReleases = (...releases) => async url => {
    assert.equal(url, "https://api.github.com/repos/jldems-dev/TWC-Spotify-Scheduler/releases?per_page=100");
    return { ok: true, json: async () => releases };
  };

  it("ignores Scheduler releases, incomplete Client releases and non-upgrades", async () => {
    const incomplete = releaseFixture("3.0.0");
    incomplete.assets.pop();
    const updater = new EventEmitter();
    updater.setFeedURL = () => assert.fail("No official Client upgrade should be checked");
    const flow = createClientUpdates(updater, version, () => {},
      officialReleases(releaseFixture("5.0.0", "v5.0.0"), releaseFixture(version), incomplete, { ...release, draft: true }));
    await flow.check();
    assert.equal(flow.status().phase, "current");
  });

  it("shows release notes and progress, then waits for confirmation and the end of playback", async () => {
    const updater = new EventEmitter();
    const states = [];
    let installs = 0;
    let playing = true;
    updater.setFeedURL = feed => assert.deepEqual(feed, {
      provider: "generic", channel: "client", url: releaseBase(`client-v${newer}`),
    });
    updater.checkForUpdates = async () => ({ isUpdateAvailable: true, updateInfo: info });
    updater.downloadUpdate = async () => {
      updater.emit("download-progress", { percent: 42.3 });
      return ["verified-client-installer.exe"];
    };
    updater.quitAndInstall = (...args) => { assert.deepEqual(args, [true, true]); installs++; };
    const flow = createClientUpdates(updater, version, state => states.push(state),
      officialReleases({ ...release, body: "Client release notes" }), () => !playing);
    assert.equal(updater.autoDownload, false);
    assert.equal(updater.autoInstallOnAppQuit, false);
    await flow.check();
    assert.equal(flow.status().availableVersion, newer);
    assert.equal(flow.status().notes, "Client release notes");
    await flow.download();
    assert.ok(states.some(state => state.phase === "downloading" && state.progress === 42));
    assert.equal(flow.status().phase, "ready");
    flow.retryQueuedInstall();
    assert.equal(installs, 0);
    flow.install();
    assert.equal(flow.status().phase, "waiting");
    flow.retryQueuedInstall();
    assert.equal(installs, 0);
    flow.cancelQueuedInstall();
    assert.equal(flow.status().phase, "ready");
    flow.install();
    playing = false;
    flow.retryQueuedInstall();
    assert.equal(flow.status().phase, "installing");
    assert.equal(installs, 1);
  });

  it("coalesces overlapping update checks and can check again afterward", async () => {
    const updater = new EventEmitter();
    let requests = 0;
    let respond;
    const flow = createClientUpdates(updater, version, () => {}, () => {
      requests++;
      return new Promise(resolve => { respond = resolve; });
    });
    const startup = flow.check();
    await flow.check();
    assert.equal(requests, 1);
    respond({ ok: true, json: async () => [releaseFixture(version)] });
    await startup;
    assert.equal(flow.status().availableVersion, version);
    const next = flow.check();
    assert.equal(requests, 2);
    respond({ ok: true, json: async () => [releaseFixture(version)] });
    await next;
    assert.equal(flow.status().phase, "current");
  });

  it("discovers Client releases beyond the first page of Scheduler releases", async () => {
    const updater = new EventEmitter();
    updater.setFeedURL = feed => assert.equal(feed.url, releaseBase(`client-v${newer}`));
    updater.checkForUpdates = async () => ({ isUpdateAvailable: true, updateInfo: info });
    const flow = createClientUpdates(updater, version, () => {}, async url => {
      if (url.endsWith("&page=2")) return { ok: true, json: async () => [release] };
      return {
        ok: true, headers: new Headers({ link: '<ignored>; rel="next"' }),
        json: async () => [releaseFixture("5.0.0", "v5.0.0")],
      };
    });
    await flow.check();
    assert.equal(flow.status().availableVersion, newer);
  });

  it("handles offline checks, off-origin metadata and corrupt downloads without installing", async () => {
    const updater = new EventEmitter();
    updater.setFeedURL = () => {};
    updater.quitAndInstall = () => assert.fail("No verified Client update");
    const offline = createClientUpdates(updater, version, () => {}, async () => { throw new Error("offline"); });
    await offline.check();
    assert.equal(offline.status().phase, "error");

    updater.checkForUpdates = async () => ({
      isUpdateAvailable: true, updateInfo: { ...info, files: [{ ...info.files[0], url: "https://example.com/setup.exe" }] },
    });
    const flow = createClientUpdates(updater, version, () => {}, officialReleases(release));
    await flow.check();
    await flow.download();
    assert.equal(flow.status().phase, "error");

    updater.checkForUpdates = async () => ({ isUpdateAvailable: true, updateInfo: info });
    updater.downloadUpdate = async () => { throw new Error("SHA-512 checksum mismatch"); };
    await flow.check();
    await flow.download();
    assert.match(flow.status().message, /could not be verified/);
    flow.install();
  });
});
const { ClientAudioQueue } = require("./dist-electron/client-audio.js");
const { createClientAudio } = require("./remote-client/audio-service.cjs");

describe("paired Client audio", () => {
  const assetId = "00000000-0000-4000-8000-000000000001";
  const base = "http://192.168.1.10:38942";
  const token = "test-device-pairing";

  it("plays both media types, reports completion, adjusts volume and stops without replay", async () => {
    const queue = new ClientAudioQueue();
    let downloadCount = 0;
    let completes;
    let stopped = 0;
    const levels = [];
    const sources = [];
    let overrideCommand;
    const client = createClientAudio({
      createPlayer: () => ({
        async play(source, volume, started) {
          sources.push(source);
          levels.push(volume);
          started();
          return new Promise(resolve => { completes = resolve; });
        },
        stop() { stopped++; },
        setVolume(value) { levels.push(value); },
      }),
      request: async (url, options) => {
        const parsed = new URL(url);
        assert.equal(parsed.origin, base);
        assert.equal(options.headers.Authorization, "Pairing " + token);
        assert.equal(options.redirect, "error");
        const id = parsed.searchParams.get("id");
        if (parsed.pathname.endsWith(".poll")) {
          const result = queue.poll(token, "192.168.1.20", id, parsed.searchParams.get("phase"));
          return Response.json(overrideCommand ? { command: overrideCommand } : result);
        }
        downloadCount++;
        assert.equal(queue.claim("different-pairing", id), null);
        const job = queue.claim(token, id);
        assert.ok(job);
        assert.equal(queue.claim(token, id), null);
        return new Response(Buffer.from([1, 2, 3]), {
          headers: { "Content-Type": job.kind === "announcements" ? "audio/wav" : "audio/mpeg", "Content-Length": "3" },
        });
      },
    });
    const settle = () => new Promise(resolve => setImmediate(resolve));
    client.connect(base, token);
    await client.poll();
    const [{ id }] = queue.list();
    const announcement = queue.play(id, "announcements", assetId, 80);
    await client.poll();
    await settle();
    await client.poll();
    assert.equal(queue.list()[0].phase, "Playing");
    assert.equal(queue.control(id, announcement, "volume", 25), true);
    await client.poll();
    assert.deepEqual(levels, [80, 25]);
    completes();
    await settle();
    await client.poll();
    assert.equal(queue.list()[0].phase, "Completed");
    overrideCommand = { id: announcement, volume: 100, stop: false };
    await client.poll();
    assert.equal(downloadCount, 1);
    overrideCommand = undefined;

    const advertisement = queue.play(id, "advertisements", assetId, 60);
    await client.poll();
    await settle();
    assert.equal(queue.control(id, announcement, "stop"), false);
    assert.equal(queue.control(id, advertisement, "stop"), true);
    await client.poll();
    await client.poll();
    assert.equal(queue.list()[0].phase, "Interrupted");
    assert.equal(stopped, 2);
    assert.deepEqual(sources, ["data:audio/wav;base64,AQID", "data:audio/mpeg;base64,AQID"]);
    assert.equal(downloadCount, 2);
  });

  it("reports unavailable and unsupported files and interrupts playing audio after network loss", async () => {
    let clock = 0;
    let offline = false;
    let stopped = 0;
    let type = "missing";
    let id = assetId;
    const client = createClientAudio({
      now: () => clock,
      createPlayer: () => ({
        async play(_source, _volume, started) { started(); await new Promise(() => {}); },
        stop() { stopped++; },
      }),
      request: async url => {
        if (offline) throw new Error("Connection lost");
        if (url.includes(".poll")) return Response.json({ command: { id, volume: 100, stop: false } });
        if (type === "missing") return new Response(null, { status: 404 });
        return new Response(Buffer.from([1, 2, 3]), { headers: { "Content-Type": type, "Content-Length": "3" } });
      },
    });
    client.connect(base, token);
    const settle = () => new Promise(resolve => setImmediate(resolve));
    await client.poll();
    await settle();
    assert.equal(client.status(), "Failed");
    id = "00000000-0000-4000-8000-000000000002";
    type = "text/html";
    await client.poll();
    await settle();
    assert.equal(client.status(), "Failed");
    id = "00000000-0000-4000-8000-000000000003";
    type = "audio/wav";
    await client.poll();
    await settle();
    assert.equal(client.status(), "Playing");
    offline = true;
    clock = 16_000;
    await client.poll();
    assert.equal(client.status(), "Interrupted");
    assert.equal(stopped, 1);
    offline = false;
    await client.poll();
    assert.equal(client.status(), "Interrupted");
  });

  it("expires abandoned sessions and rejects a download from a second paired Client", () => {
    let clock = 0;
    const queue = new ClientAudioQueue(() => clock);
    queue.poll(token, "192.168.1.20", null, null);
    queue.poll("another", "192.168.1.21", null, null);
    const [device] = queue.list();
    const id = queue.play(device.id, "announcements", assetId, 10);
    assert.equal(queue.claim("another", id), null);
    assert.ok(queue.claim(token, id));
    clock = 15_000;
    assert.equal(queue.list()[0].phase, "Interrupted");
    assert.equal(queue.claim(token, id), null);
  });
});

it("serves Client audio only to the pairing assigned to that one-time session", async t => {
  const { findLanNetwork, LanRemote } = require("./dist-electron/lan-remote.js");
  const { LanPairings } = require("./dist-electron/lan-pairing.js");
  if (!findLanNetwork()) return t.skip("No private IPv4 interface available");
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "twc-audio-auth-"));
  const pairings = new LanPairings(() => path.join(dir, "pairings.json"));
  const queue = new ClientAudioQueue();
  const asset = "00000000-0000-4000-8000-000000000001";
  const remote = new LanRemote({
    pairings, clientAudio: { queue, read: async (kind, id) => {
      assert.equal(kind, "announcements");
      assert.equal(id, asset);
      return { bytes: Buffer.from("audio data"), mime: "audio/wav" };
    } },
  }, 0);
  t.after(async () => { await remote.close(); await fs.rm(dir, { recursive: true, force: true }); });
  await remote.configure(true);
  const status = remote.status();
  assert.ok(status.online, status.error);
  const first = await pairings.issue();
  const second = await pairings.issue();
  const request = (route, auth, method = "GET") => fetch(status.url + route, { method, headers: { Authorization: auth } });
  const poll = "/api/client-audio.poll";
  assert.equal((await request(poll, "Bearer " + status.accessCode, "POST")).status, 401);
  assert.equal((await request(poll, "Pairing " + first, "POST")).status, 200);
  const [device] = queue.list();
  const id = queue.play(device.id, "announcements", asset, 100);
  const file = "/api/client-audio.file?id=" + id;
  assert.equal((await request(file, "Pairing " + second)).status, 404);
  assert.equal((await request("/api/client-audio.file?id=..%2Fsecret.wav", "Pairing " + first)).status, 404);
  assert.equal((await request(file, "Bearer " + status.accessCode)).status, 401);
  const source = await request(file, "Pairing " + first);
  assert.equal(source.status, 200);
  assert.equal(source.headers.get("Content-Type"), "audio/wav");
  assert.equal(await source.text(), "audio data");
  assert.equal((await request(file, "Pairing " + first)).status, 404);
  await pairings.revoke(first);
  assert.equal((await request(poll, "Pairing " + first, "POST")).status, 401);
});

describe("Scheduler-managed Client configuration", () => {
  const { ClientSync, clientConfig, clientPlan, contentHash } = require("./dist-electron/client-sync.js");
  const { createConfigurationSync } = require("./remote-client/configuration-sync.cjs");
  const { ClientSpotifyCoordination } = require("./dist-electron/client-spotify-coordination.js");
  const asset = "00000000-0000-4000-8000-000000000001";
  const ad = "00000000-0000-4000-8000-000000000002";
  const date = new Date(2026, 10, 26, 9, 0).getTime();
  const fixture = () => ({
    settings: { pharmacyName: "Test", schedulerEnabled: true, missedSchedulePolicy: "skip", defaultPlaylist: "list",
      defaultPlaylistUri: "spotify:playlist:list", spotifyClientId: "secret", spotifyAccessToken: "secret",
      googleClientId: "secret", startWithWindows: true, googleLocation: "local-account" },
    schedules: [{ id: "quiet", days: ["Thu"], start: "10:00", end: "11:00", enabled: true, quiet: true, googleSourceId: "secret" }],
    exceptions: [{ date: "2026-11-27", type: "skip", label: "Holiday" }],
    playlists: [{ id: "list", name: "Main playlist", uri: "spotify:playlist:list", tracks: 4, image: "local-path" }],
    announcements: [{ id: asset, name: "Opening", enabled: true, volume: 65, file: "private-path" }],
    advertisements: [{ id: ad, name: "Ad", enabled: true, volume: 45, file: "private-path" }],
    announcementSchedules: [{ id: "opening", name: "Opening", enabled: true, days: ["Thu"], start: "09:00", end: "10:30", firstAnnouncementId: asset, secondAnnouncementId: asset }],
    advertisementSchedules: [{ id: "ad", name: "Ad schedule", enabled: true, type: "repeat", days: ["Thu", "Fri"], start: "09:00", end: "12:00", repeatIntervalMinutes: 60, advertisementIds: [ad], rotate: false }],
  });

  it("projects the supported categories and excludes credentials, private paths and machine preferences", () => {
    const store = fixture();
    const data = clientConfig(store);
    assert.deepEqual(data.settings, {
      pharmacyName: "Test", schedulerEnabled: true, missedSchedulePolicy: "skip",
      defaultPlaylist: "list", defaultPlaylistUri: "spotify:playlist:list",
    });
    for (const key of ["schedules","exceptions","playlists","announcements","advertisements","announcementSchedules","advertisementSchedules"])
      assert.equal(data[key].length, 1);
    assert.equal(data.schedules[0].quiet, true);
    assert.equal(data.exceptions[0].label, "Holiday");
    assert.equal(data.playlists[0].tracks, 4);
    assert.equal(data.announcements[0].volume, 65);
    assert.equal(data.advertisements[0].volume, 45);
    assert.equal(data.advertisementSchedules[0].repeatIntervalMinutes, 60);
    assert.doesNotMatch(JSON.stringify(data), /secret|private-path|local-path|local-account|startWithWindows/);
    const plan = clientPlan(store, { announcements: ["opening"], advertisements: ["ad"] }, date, date + 48 * 3_600_000);
    assert.deepEqual(plan.map(event => [event.kind, new Date(event.at).getHours()]), [
      ["announcements", 9], ["advertisements", 9], ["advertisements", 11],
    ]);
  });

  it("automatically syncs date exception creation, edits and deletion, with the last configuration available after restart", async t => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "twc-date-exception-sync-"));
    t.after(() => fs.rm(dir, { recursive: true, force: true }));
    const store = { ...fixture(), exceptions: [] };
    const [original, edited] = ["A".repeat(22), "B".repeat(22)];
    store.playlists = [
      { id: original, uri: "spotify:playlist:" + original, name: "Jzl" },
      { id: edited, uri: "spotify:playlist:" + edited, name: "Revised playlist" },
    ];
    const server = new ClientSync({ assignmentFile: () => path.join(dir, "assignments.json"), readStore: async () => store, now: () => date });
    const origin = "http://192.168.1.10:38942";
    const token = "paired-exception-test";
    const makeClient = () => createConfigurationSync({
      storage: () => dir, now: () => date,
      request: async (url, options) => {
        assert.equal(options.headers.Authorization, "Pairing " + token);
        assert.equal(new URL(url).pathname, "/api/client-audio.sync");
        const manifest = await server.manifest(token);
        return new URL(url).searchParams.get("version") === manifest.version
          ? new Response(null, { status: 304 }) : Response.json(manifest);
      },
    });
    const waitFor = async (client, predicate) => {
      for (let i = 0; i < 150; i++) {
        const manifest = client.snapshot().manifest;
        if (manifest && predicate(manifest)) return manifest;
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      assert.fail("Date exception update did not reach the Client");
    };
    const notify = client => { server.changed(store); client.contact(true, server.notice()); };
    const client = makeClient();
    client.connect(origin, token);
    notify(client);
    await waitFor(client, value => value.exceptions.length === 0);

    const replacement = { date: "2026-11-27", type: "replace", playlistId: original, playlistName: "Old title" };
    store.exceptions = [replacement];
    notify(client);
    const created = await waitFor(client, value => value.exceptions[0]?.playlistId === original);
    assert.deepEqual(created.exceptions[0], { ...replacement, playlistName: "Jzl", playlistUri: "spotify:playlist:" + original });
    store.exceptions = [{ ...replacement, playlistId: edited }];
    notify(client);
    await waitFor(client, value => value.exceptions[0]?.playlistId === edited);

    client.connect("", "");
    const restarted = makeClient();
    restarted.connect(origin, token);
    const saved = await waitFor(restarted, value => value.exceptions[0]?.playlistId === edited);
    assert.equal(saved.exceptions[0].playlistName, "Revised playlist");
    assert.equal(saved.exceptions[0].playlistUri, "spotify:playlist:" + edited);
    assert.equal(saved.settings.defaultPlaylist, "list");

    store.exceptions = [];
    notify(restarted);
    await waitFor(restarted, value => value.exceptions.length === 0);
  });

  it("synchronizes changes and deletions incrementally, isolates assignments, and recovers offline reports without replay", async t => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "twc-client-sync-"));
    t.after(() => fs.rm(dir, { recursive: true, force: true }));
    let clock = date - 60_000;
    let store = fixture();
    let media = Buffer.from("initial wav");
    let corrupt = false;
    let offline = false;
    let downloads = 0;
    const reports = [];
    const token = "paired-test-client";
    const server = new ClientSync({
      assignmentFile: () => path.join(dir, "assignments.json"), now: () => clock, readStore: async () => store,
      statAudio: async (_kind, id) => id === ad ? "ad" : contentHash(media),
      readAudio: async (_kind, id) => id === ad ? { bytes: Buffer.from("mp3"), mime: "audio/mpeg" } : { bytes: media, mime: "audio/wav" },
      report: async (_device, result) => { reports.push(result); },
    });
    await server.setAssignment(contentHash(token), { announcements: ["opening"], advertisements: [] });
    assert.equal((await server.manifest("other-client")).assets.length, 0);
    let plays = 0;
    const makeClient = () => createConfigurationSync({
      storage: () => path.join(dir, "cache"), now: () => clock,
      createPlayer: () => ({ async play(source, volume, started) {
        assert.equal(source, "data:audio/wav;base64," + media.toString("base64"));
        assert.equal(volume, 65);
        started(); plays++;
      }, stop() {} }),
      request: async url => {
        if (offline) throw new Error("offline");
        const parsed = new URL(url);
        if (parsed.pathname.endsWith(".sync")) {
          const data = await server.manifest(token);
          return parsed.searchParams.get("version") === data.version ? new Response(null, { status: 304 }) : Response.json(data);
        }
        if (parsed.pathname.endsWith(".report")) {
          const { id, phase, at, kind } = Object.fromEntries(parsed.searchParams);
          await server.report(token, id, phase, Number(at), kind);
          return new Response(null, { status: 204 });
        }
        downloads++;
        const file = await server.file(token, parsed.searchParams.get("hash"));
        return new Response(corrupt ? Buffer.alloc(file.bytes.length) : file.bytes, { headers: { "Content-Type": file.mime } });
      },
    });
    let client = makeClient();
    client.connect("http://192.168.1.10:38942", token);
    await client.sync();
    const initial = client.snapshot().manifest.version;
    assert.equal(downloads, 1);
    await client.sync();
    assert.equal(downloads, 1);
    store = { ...store, settings: { ...store.settings, pharmacyName: "Updated" }, playlists: [] };
    server.changed(store);
    await client.sync();
    assert.notEqual(client.snapshot().manifest.version, initial);
    assert.equal(client.snapshot().manifest.settings.pharmacyName, "Updated");
    assert.deepEqual(client.snapshot().manifest.playlists, []);
    assert.equal(downloads, 1);

    media = Buffer.from("updated wav");
    clock += 60_000;
    corrupt = true;
    const previous = client.snapshot().manifest.version;
    await client.sync();
    assert.equal(client.snapshot().manifest.version, previous);
    assert.match(client.snapshot().sync, /integrity/);
    corrupt = false;
    await client.sync();
    assert.notEqual(client.snapshot().manifest.version, previous);

    offline = true;
    await client.tick();
    const cache = path.join(dir, "cache", contentHash("http://192.168.1.10:38942|" + token), "execution.json");
    for (let attempt = 0; attempt < 30; attempt++) {
      const journal = JSON.parse(await fs.readFile(cache, "utf8"));
      if (Object.values(journal).some(record => record.phase === "Completed")) break;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.equal(plays, 1);
    client = makeClient();
    client.connect("http://192.168.1.10:38942", token);
    await client.tick();
    assert.equal(plays, 1);
    offline = false;
    client.contact(true, server.notice());
    await client.sync();
    await client.tick();
    assert.equal(reports.filter(report => report.phase === "Completed").length, 1);
    await server.setAssignment(contentHash(token), { announcements: [], advertisements: ["ad"] });
    await client.sync();
    assert.deepEqual(client.snapshot().manifest.assignment.advertisements, ["ad"]);
    assert.deepEqual(client.snapshot().manifest.assets.map(item => item.id), [ad]);
    assert.equal(await client.cachedAudio(client.snapshot().manifest.assets[0]), "data:audio/mpeg;base64,bXAz");
    const scheduledSession = "00000000-0000-4000-8000-000000000010";
    assert.equal(await client.claimCachedSession(scheduledSession, "advertisements"), true);
    const restarted = makeClient();
    restarted.connect("http://192.168.1.10:38942", token);
    assert.equal(await restarted.claimCachedSession(scheduledSession, "advertisements"), false);

  });

  it("keeps Spotify paused for overlapping Client sessions and never resumes an initially paused device", async () => {
    let now = 0;
    let playing = true;
    let paused = 0;
    let resumed = 0;
    const control = new ClientSpotifyCoordination({
      now: () => now,
      pause: async () => { if (playing) { paused++; playing = false; return "original-device"; } },
      resume: async device => { assert.equal(device, "original-device"); resumed++; playing = true; },
      blocked: async () => false,
      status() {},
    });
    await Promise.all([control.handle("one", "job", "Starting", "announcements"), control.handle("two", "job", "Starting", "advertisements")]);
    assert.equal(paused, 1);
    await control.handle("one", "job", "Completed", "announcements");
    assert.equal(resumed, 0);
    now = 25_000;
    await control.sweep();
    assert.equal(resumed, 1);
    playing = false;
    await control.handle("one", "next", "Starting", "announcements");
    await control.handle("one", "next", "Completed", "announcements");
    assert.equal(resumed, 1);
  });
});

it("restricts configuration, assigned media and execution reports to paired Clients over LAN", async t => {
  const { findLanNetwork, LanRemote } = require("./dist-electron/lan-remote.js");
  const { LanPairings } = require("./dist-electron/lan-pairing.js");
  const { ClientSync, contentHash } = require("./dist-electron/client-sync.js");
  if (!findLanNetwork()) return t.skip("No private IPv4 LAN interface");
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "twc-sync-lan-"));
  const pairings = new LanPairings(() => path.join(dir, "pairings.json"));
  const asset = "00000000-0000-4000-8000-000000000001";
  const media = Buffer.from("assigned WAV");
  const queue = new ClientAudioQueue();
  const store = {
    settings: { schedulerEnabled: true, spotifyClientId: "excluded value" },
    schedules: [], exceptions: [], playlists: [], advertisements: [], advertisementSchedules: [],
    announcements: [{ id: asset, enabled: true, file: "private.wav" }],
    announcementSchedules: [{ id: "announcement", enabled: true, days: ["Thu"], start: "09:00", end: "15:00", firstAnnouncementId: asset, secondAnnouncementId: asset }],
  };
  const sync = new ClientSync({
    assignmentFile: () => path.join(dir, "assignments.json"),
    readStore: async () => store, statAudio: async () => "1",
    readAudio: async () => ({ bytes: media, mime: "audio/wav" }),
    report: async () => assert.fail("Unassigned start must not reach the coordinator"),
  });
  const { clientUpcomingActions, remoteScheduleSummary } = require("./dist-electron/lan-remote-dashboard.js");
  const now = new Date(2026, 10, 26, 8);
  const remote = new LanRemote({
    pairings, clientSync: sync, clientAudio: { queue, read: async () => { throw new Error("unused"); } },
    playback: async () => null,
    dashboard: async token => ({
      ...remoteScheduleSummary(store, now), spotify: "disconnected",
      ...(token ? { upcomingActions: clientUpcomingActions(store, await sync.assignment(contentHash(token)), new Map(), now) } : {}),
    }),
  }, 0);
  t.after(async () => { await remote.close(); await fs.rm(dir, { recursive: true, force: true }); });
  await remote.configure(true);
  const { online, url, accessCode, error } = remote.status();
  assert.ok(online, error);
  const assigned = await pairings.issue();
  const second = await pairings.issue();
  await sync.setAssignment(contentHash(assigned), { announcements: ["announcement"], advertisements: [] });
  const request = (endpoint, auth, method = "GET") => fetch(url + "/api/client-audio." + endpoint, { method, headers: { Authorization: auth } });
  assert.equal((await request("sync", "Bearer " + accessCode)).status, 401);
  const response = await request("sync", "Pairing " + assigned);
  assert.equal(response.status, 200);
  const config = await response.json();
  assert.equal(config.assets.length, 1);
  assert.equal(config.settings.spotifyClientId, undefined);
  assert.equal((await request("sync?version=" + config.version, "Pairing " + assigned)).status, 304);
  assert.equal((await (await request("sync", "Pairing " + second)).json()).assets.length, 0);
  const status = async authorization => (await (await fetch(url + "/api/playback.getStatus", {
    headers: { Authorization: authorization },
  })).json()).status;
  assert.equal((await status("Pairing " + assigned)).upcomingActions.length, 1);
  assert.deepEqual((await status("Pairing " + second)).upcomingActions, []);
  assert.equal((await status("Bearer " + accessCode)).upcomingActions, undefined);
  await sync.setAssignment(contentHash(second), { announcements: ["announcement"], advertisements: [] });
  assert.equal((await status("Pairing " + second)).upcomingActions.length, 1);
  await sync.setAssignment(contentHash(second), { announcements: [], advertisements: [] });
  const endpoint = "sync-file?hash=" + contentHash(media);
  assert.equal((await request(endpoint, "Pairing " + second)).status, 404);
  const file = await request(endpoint, "Pairing " + assigned);
  assert.equal(file.status, 200);
  assert.equal(await file.text(), media.toString());
  const invalid = await request("report?id=" + "a".repeat(64) + "&at=" + Date.now() + "&kind=announcements&phase=Starting", "Pairing " + second, "POST");
  assert.equal(invalid.ok, false);
  await pairings.revoke(assigned);
  assert.equal((await request("sync", "Pairing " + assigned)).status, 401);
});

it("recovers only the newest recent missed occurrence under the Scheduler recovery policy", async t => {
  const { createConfigurationSync } = require("./remote-client/configuration-sync.cjs");
  const { contentHash } = require("./dist-electron/client-sync.js");
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "twc-sync-missed-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const now = new Date(2026, 10, 26, 9, 0).getTime();
  const audio = Buffer.from("local media");
  const assetId = "00000000-0000-4000-8000-000000000001";
  const content = {
    settings: { missedSchedulePolicy: "latest-within-5-minutes" }, timeZone: "Asia/Manila",
    validUntil: now + 60_000, blocked: [], assignment: { announcements: [], advertisements: [] },
    schedules: [], exceptions: [], playlists: [], announcements: [], advertisements: [], announcementSchedules: [], advertisementSchedules: [],
    assets: [{ id: assetId, kind: "announcements", sha256: contentHash(audio), size: audio.length, mime: "audio/wav" }],
    plan: [360_000, 240_000, 120_000].map(age => ({
      id: contentHash(String(age)), at: now - age, kind: "announcements", asset: assetId, volume: 50,
    })),
  };
  const document = { ...content, version: contentHash(JSON.stringify(content)) };
  let plays = 0;
  const client = createConfigurationSync({
    storage: () => dir, now: () => now,
    request: async url => url.includes(".sync-file") ? new Response(audio, { headers: { "Content-Type": "audio/wav" } }) : Response.json(document),
    createPlayer: () => ({ async play() { plays++; }, stop() {} }),
  });
  client.connect("http://192.168.1.10:38942", "test");
  await client.sync();
  await client.tick();
  for (let i = 0; i < 30 && client.snapshot().lastExecution?.phase !== "Completed"; i++)
    await new Promise(resolve => setTimeout(resolve, 10));
  await client.tick();
  assert.equal(plays, 1);
  assert.equal(client.snapshot().lastExecution.at, now - 120_000);
  assert.equal(client.snapshot().pendingReports, 2);
});

it("releases verified cached audio together, only on assigned paired Clients, and does not replay", async () => {
  const { contentHash } = require("./dist-electron/client-sync.js");
  const queue = new ClientAudioQueue();
  const session = "00000000-0000-4000-8000-000000000010";
  const asset = "00000000-0000-4000-8000-000000000011";
  const expected = { sha256: contentHash("audio"), size: 5, mime: "audio/wav" };
  const events = [];
  const client = (token, missing = false) => {
    const audio = createClientAudio({
      cachedAudio: async metadata => {
        assert.deepEqual(metadata, { ...expected, id: asset, kind: "advertisements" });
        if (missing) throw new Error("cache missing");
        return "data:audio/wav;base64,YXVkaW8=";
      },
      createPlayer: () => ({
        async play(source, volume, started) {
          assert.equal(source, "data:audio/wav;base64,YXVkaW8=");
          assert.equal(volume, 45);
          events.push(token);
          started();
        },
        stop() {},
      }),
      request: async (url, options) => {
        assert.equal(options.headers.Authorization, "Pairing " + token);
        const poll = new URL(url);
        assert.equal(poll.pathname, "/api/client-audio.poll");
        return Response.json(queue.poll(token, "192.168.1.3", poll.searchParams.get("id"), poll.searchParams.get("phase")));
      },
    });
    audio.connect("http://192.168.1.1", token);
    return audio;
  };
  const clients = [client("first"), client("second"), client("unassigned"), client("missing", true)];
  const poll = () => Promise.all(clients.map(audio => audio.poll()));
  await poll();
  const first = queue.prepare(contentHash("first"), "advertisements", asset, 45, session, expected);
  const second = queue.prepare(contentHash("second"), "advertisements", asset, 45, session, expected);
  const missing = queue.prepare(contentHash("missing"), "advertisements", asset, 45, session, expected);
  assert.equal(queue.prepare(contentHash("offline"), "advertisements", asset, 45, session, expected), undefined);
  await poll();
  await poll();
  assert.deepEqual([first.phase, second.phase, missing.phase], ["Ready", "Ready", "Failed"]);
  assert.deepEqual(events, []);
  assert.equal(queue.claim("first", session), null);
  queue.release(session, Date.now());
  await poll();
  await new Promise(resolve => setTimeout(resolve, 15));
  await poll();
  await poll();
  assert.deepEqual([first.phase, second.phase, missing.phase], ["Completed", "Completed", "Failed"]);
  assert.deepEqual(events.sort(), ["first", "second"]);
});

it("starts Scheduler audio for announcements and advertisements while Client playback is pending", async () => {
  const { ClientSpotifyCoordination } = require("./dist-electron/client-spotify-coordination.js");
  const events = [];
  let finishAnnouncementClients, finishAdvertisementClients;
  let playing = true;
  const paused = new ClientSpotifyCoordination({
    pause: async () => {
      if (!playing) return;
      playing = false;
      events.push("pause");
      return "original device";
    },
    resume: async device => { assert.equal(device, "original device"); events.push("resume"); },
    blocked: async () => false,
    status() {},
  });
  const onReleaseError = error => assert.fail(error);
  await paused.play("announcements", "one", async () => {
    events.push("local announcement");
  }, () => new Promise(resolve => { finishAnnouncementClients = resolve; }), onReleaseError);
  await paused.play("advertisements", "two", async () => {
    events.push("local advertisement");
  }, () => new Promise((_resolve, reject) => { finishAdvertisementClients = reject; }), onReleaseError);
  assert.deepEqual(events, ["pause", "local announcement", "local advertisement"]);
  assert.deepEqual(paused.activity(), { announcement: true, advertisement: true, blocked: true });

  finishAdvertisementClients(new Error("Client disconnected"));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(paused.activity().blocked, true);
  assert.equal(events.includes("resume"), false);

  finishAnnouncementClients();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(paused.activity().blocked, false);
  assert.deepEqual(events, ["pause", "local announcement", "local advertisement", "resume"]);

  await paused.play("advertisements", "three", async () => {
    events.push("local advertisement with Spotify already paused");
  }, async () => {}, onReleaseError);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(events.filter(event => event === "resume").length, 1);
});

describe("consecutive scheduled audio Spotify interruption", () => {
  const { ClientSpotifyCoordination } = require("./dist-electron/client-spotify-coordination.js");
  const setup = (sequence, playing = true) => {
    let now = 0;
    let snapshots = 0;
    const resumed = [];
    const waiting = new Set(sequence.map((_, index) => index * 60_000));
    const spotify = new ClientSpotifyCoordination({
      now: () => now,
      pause: async () => { snapshots++; return playing ? "previously playing device" : undefined; },
      resume: async device => { resumed.push(device); },
      blocked: async () => false,
      queued: async (_now, idleSince) => [...waiting].some(at =>
        at >= Math.floor(now / 60_000) * 60_000 && at <= Math.floor(idleSince / 60_000) * 60_000 + 60_000),
      status() {},
    });
    return {
      spotify, resumed, waiting, advance: time => { now = time; }, snapshots: () => snapshots,
      async start(index) {
        now = index * 60_000;
        waiting.delete(now);
        await spotify.handle("scheduler", String(index), "Starting", sequence[index]);
      },
      async finish(index, phase = "Completed") {
        await spotify.handle("scheduler", String(index), phase, sequence[index]);
      },
    };
  };

  for (const sequence of [
    ["announcements"], ["announcements", "announcements"],
    ["announcements", "announcements", "announcements"], ["announcements", "advertisements"],
    ["advertisements", "announcements"],
  ]) {
    it("resumes only after " + sequence.join(" then "), async () => {
      const run = setup(sequence);
      for (let index = 0; index < sequence.length; index++) {
        await run.start(index);
        await run.finish(index, index === 0 && sequence.length === 3 ? "Failed" : "Completed");
        if (index < sequence.length - 1) {
          await run.spotify.sweep();
          assert.deepEqual(run.resumed, []);
          assert.equal(run.spotify.activity().blocked, true);
        }
      }
      await run.finish(sequence.length - 1);
      await run.spotify.sweep();
      assert.deepEqual(run.resumed, ["previously playing device"]);
      assert.equal(run.snapshots(), 1);
    });
  }

  it("keeps an initially paused device paused even across a queued gap", async () => {
    const run = setup(["announcements", "announcements"], false);
    await run.start(0);
    await run.finish(0, "Interrupted");
    await run.start(1);
    await run.finish(1);
    assert.deepEqual(run.resumed, []);
    assert.equal(run.snapshots(), 1);
  });

  it("releases after cancellation, expiry, or a lost playback heartbeat", async () => {
    for (const mode of ["cancelled", "expired", "disconnected"]) {
      const run = setup(["announcements", "advertisements"]);
      await run.start(0);
      if (mode === "disconnected") {
        run.advance(25_000);
        await run.spotify.sweep();
      } else {
        await run.finish(0);
      }
      assert.deepEqual(run.resumed, []);
      if (mode === "cancelled") run.waiting.clear();
      else run.advance(120_000);
      await run.spotify.sweep();
      assert.deepEqual(run.resumed, ["previously playing device"]);
    }
  });
});

it("preloads cached media and uses one Scheduler timestamp on Clients with different clocks and LAN latency", async t => {
  const { contentHash } = require("./dist-electron/client-sync.js");
  const queue = new ClientAudioQueue();
  const session = "00000000-0000-4000-8000-000000000020";
  const asset = { kind: "announcements", id: "00000000-0000-4000-8000-000000000021", sha256: contentHash("sample"), size: 6, mime: "audio/wav" };
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
  const clients = ["first", "second"].map((token, index) => {
    const offset = index === 0 ? 6000 : -8500;
    const latency = index === 0 ? 4 : 18;
    const events = {};
    const client = createClientAudio({
      now: () => Date.now() + offset,
      cachedAudio: async () => "cached audio",
      claimCachedSession: async () => true,
      createPlayer: () => ({
        async prepare(source) {
          assert.equal(source, "cached audio");
          events.ready = Date.now();
        },
        async start(_volume, started) {
          events.started = Date.now();
          started(events.started + offset);
        },
        stop() {},
      }),
      request: async url => {
        await sleep(latency);
        const receivedAt = Date.now();
        const query = new URL(url).searchParams;
        const timings = Object.fromEntries(["receivedAt", "readyAt", "startedAt", "completedAt"]
          .filter(key => query.has(key)).map(key => [key, Number(query.get(key))]));
        const state = queue.poll(token, "192.168.1.3", query.get("id"), query.get("phase"), false, timings,
          query.has("rtt") ? Number(query.get("rtt")) : undefined);
        const body = { ...state, receivedAt, serverTime: Date.now() };
        await sleep(latency);
        return Response.json(body);
      },
    });
    client.connect("http://192.168.1.1", token);
    return { key: contentHash(token), client, events };
  });
  const poll = () => Promise.all(clients.map(({ client }) => client.poll()));
  await poll();
  const at = Date.now() + 240;
  queue.setPreparations(new Map(clients.map(({ key }) => [key, [{ session, scheduledAt: at, asset, volume: 75 }]])), at - 60_000);
  await poll();
  assert.ok(clients.every(({ events }) => events.ready && events.ready < at && !events.started));
  const jobs = clients.map(({ key }) => queue.prepare(key, asset.kind, asset.id, 75, session, asset, at));
  await poll();
  assert.ok(jobs.every(job => job.startAt === undefined));
  queue.release(session, at);
  const localStart = sleep(Math.max(0, at - Date.now())).then(Date.now);
  await poll();
  await sleep(Math.max(0, at - Date.now()) + 15);
  const schedulerStarted = await localStart;
  await poll();
  for (const [index, job] of jobs.entries()) {
    assert.equal(job.phase, "Completed");
    assert.ok(Math.abs(clients[index].events.started - at) < 50);
    assert.ok(Math.abs(job.timing.startedAt - at) < 50);
  }
  const skew = Math.abs(clients[0].events.started - clients[1].events.started);
  const schedulerSkew = Math.max(...clients.map(({ events }) => Math.abs(events.started - schedulerStarted)));
  t.diagnostic(`Simulated maximum Scheduler-to-Client skew: ${schedulerSkew} ms. Client-to-Client skew: ${skew} ms.`);
  assert.ok(skew < 50 && schedulerSkew < 50);
  const started = clients.map(({ events }) => events.started);
  clients[0].client.connect("", "");
  clients[0].client.connect("http://192.168.1.1", "first");
  await poll();
  assert.deepEqual(clients.map(({ events }) => events.started), started);
});

it("wakes an authenticated waiting Client as soon as its playback command changes", async () => {
  const { contentHash } = require("./dist-electron/client-sync.js");
  const queue = new ClientAudioQueue();
  const token = "paired";
  const { version } = queue.poll(token, "192.168.1.3", null, null);
  const waiting = queue.wait(token, version, AbortSignal.timeout(300));
  queue.play(contentHash(token), "announcements", "asset", 50);
  await waiting;
  const next = queue.poll(token, "192.168.1.3", null, null);
  assert.notEqual(next.version, version);
  assert.ok(next.command);
});

it("plays a cached advertisement when its assigned Client receives authorization after the local start", async () => {
  const { contentHash } = require("./dist-electron/client-sync.js");
  let now = Date.now();
  const queue = new ClientAudioQueue(() => now);
  const asset = { kind: "advertisements", id: "00000000-0000-4000-8000-000000000041",
    sha256: contentHash("advertisement"), size: 13, mime: "audio/mpeg" };
  const token = "assigned";
  const device = contentHash(token);
  const starts = [];
  const client = createClientAudio({
    now: () => now,
    cachedAudio: async media => {
      assert.deepEqual(media, asset);
      return "cached advertisement";
    },
    createPlayer: () => ({
      async prepare(source) { assert.equal(source, "cached advertisement"); },
      async start(volume, started) { starts.push(volume); started(); },
      stop() {},
    }),
    request: async url => {
      assert.equal(new URL(url).pathname, "/api/client-audio.poll");
      const query = new URL(url).searchParams;
      return Response.json({ ...queue.poll(token, "192.168.1.4", query.get("id"), query.get("phase")),
        receivedAt: now, serverTime: now });
    },
  });
  client.connect("http://192.168.1.1", token);
  await client.poll();

  const scheduledAt = now;
  const late = "00000000-0000-4000-8000-000000000042";
  now += 450;
  const job = queue.prepare(device, asset.kind, asset.id, 55, late, asset, scheduledAt);
  queue.release(late, scheduledAt);
  assert.equal(queue.poll("unassigned", "192.168.1.5", null, null).command, null);
  await client.poll();
  await new Promise(resolve => setTimeout(resolve, 15));
  await client.poll();
  assert.deepEqual(starts, [55]);
  assert.equal(job.phase, "Completed");

  const stale = "00000000-0000-4000-8000-000000000043";
  const staleJob = queue.prepare(device, asset.kind, asset.id, 55, stale, asset, scheduledAt);
  queue.release(stale, scheduledAt);
  now += 8000;
  await client.poll();
  assert.deepEqual(starts, [55]);
  assert.equal(staleJob.phase, "Interrupted");
});

it("detects the Client's Windows Spotify process and local media playback independently", async () => {
  const { localSpotifyStatus } = require("./remote-client/local-spotify.cjs");
  const check = async (processState, playbackState) => {
    const calls = [];
    const status = await localSpotifyStatus({
      platform: "win32", computerName: "MSI",
      run: async (command, args, options) => {
        assert.match(command, /WindowsPowerShell.*powershell\.exe$/i);
        assert.equal(options.windowsHide, true);
        const script = args.at(-1);
        calls.push(script);
        const output = calls.length === 1 ? processState : playbackState;
        if (output instanceof Error) throw output;
        return { stdout: output + "\r\n" };
      },
    });
    assert.match(calls[0], /Get-Process -Name Spotify/);
    if (processState === "Open") assert.match(calls[1], /SourceAppUserModelId/);
    else assert.equal(calls.length, 1);
    return status;
  };
  assert.deepEqual(await check("Closed"), { computerName: "MSI", running: false, playback: "Stopped" });
  for (const state of ["Playing", "Paused", "Stopped"]) {
    assert.deepEqual(await check("Open", state), { computerName: "MSI", running: true, playback: state });
  }
  assert.deepEqual(await check("Open", new Error("Media service unavailable")), { computerName: "MSI", running: true, playback: "Unknown" });
  assert.deepEqual(await check(new Error("Process probe failed")), { computerName: "MSI", running: null, playback: "Unknown" });
});

it("keeps the Client connection setup collapsed across startup, offline recovery, and restored credentials", async () => {
  const source = await fs.readFile(path.join(__dirname, "remote-client", "connection.js"), "utf8");
  const nodes = new Map();
  const node = id => {
    if (!nodes.has(id)) nodes.set(id, {
      dataset: {}, value: "", hidden: id === "server-form", replaceChildren() {}, add() {}, addEventListener(event, callback) { this[event] = callback; }, setAttribute() {},
      getBoundingClientRect: () => ({ height: 152 }),
    });
    return nodes.get(id);
  };
  const address = "http://192.168.1.4:38942";
  const parent = { append() {} };
  node("connection-panel").parentElement = parent;
  Object.assign(node("connection-dialog"), {
    open: false, append() {}, showModal() { this.open = true; }, close() { this.open = false; },
  });
  let publish;
  let opened = 0;
  let reportedHeight;
  const calls = [];
  let returned = 0;
  let pollPairing;
  let connections = 0;
  const submit = () => node("server-form").submit({ preventDefault() {} });
  const drawn = () => new Promise(resolve => setImmediate(resolve));
  runInNewContext(source, {
    URL, Option: class { constructor(text, value) { Object.assign(this, { text, value }); } },
    setInterval() {}, clearInterval() {}, setTimeout(callback) { pollPairing = callback; }, document: { getElementById: node, documentElement: { classList: { toggle() {} } } },
    ResizeObserver: class { constructor(callback) { this.callback = callback; } observe() { this.callback(); } },
    window: { connection: {
      onStatus: callback => { publish = callback; },
      closeSettings: async () => { returned++; },
      showSettings: async () => { opened++; },
      reportHeaderHeight: async height => { reportedHeight = height; },
      status: async () => ({ address: "", state: "Disconnected", paired: false, revision: 0 }),
      discover: async () => [{ name: "Stafford", address }],
      connect: async target => {
        calls.push({ target });
        return connections++ ? { address, state: "Connecting", paired: true, revision: 3, settingsOpen: true }
          : { pairing: "pending", code: "123456" };
      },
      pairingStatus: async () => ({ pairing: "approved", address, state: "Connecting", paired: true, revision: 1 }),
      forget: async () => ({ address: "", state: "Disconnected", paired: false, revision: 6 }),
      openSync: async () => { calls.push("sync"); },
      onUpdate() {}, updateStatus: async () => ({ phase: "idle" }),
      updateAction: async action => { calls.push(action); },
    } },
  });
  await drawn();
  node("update-check").click();
  assert.equal(calls.pop(), "check");
  assert.equal(reportedHeight, 152);
  assert.equal(node("dashboard-connection-card").dataset.online, "false");
  assert.equal(node("dashboard-connection-status").textContent, "Disconnected");
  assert.equal(node("server-form").hidden, false);
  assert.equal(node("pairing").hidden, true);
  node("schedulers").value = address;
  node("schedulers").change();
  await submit();
  assert.equal(calls[0].target, address);
  assert.equal(node("pairing-code").textContent, "123456");
  assert.equal(node("pairing").hidden, false);
  await pollPairing();
  assert.equal(node("server-form").hidden, true);

  publish({ address, state: "Reconnecting", paired: true, revision: 2 });
  assert.equal(node("dashboard-connection-status").textContent, "Disconnected");
  assert.equal(node("pairing").hidden, true);
  publish({ address, state: "Connected", paired: true, revision: 3 });
  publish({ address, state: "Connecting", paired: true, revision: 1 });
  assert.equal(node("dashboard-connection-status").textContent, "Online");
  assert.equal(node("dashboard-connection-card").dataset.online, "true");
  publish({ address, state: "Connected", paired: true, revision: 3, settingsOpen: true, dashboardReady: true });
  assert.equal(node("server-form").hidden, false);
  const modal = node("connection-dialog");
  assert.equal(modal.open, true);
  assert.equal(node("close-settings").hidden, false);
  assert.notEqual(node("toggle-settings").hidden, true);
  modal.click({ target: node("server") });
  assert.equal(returned, 0);
  node("close-settings").click();
  assert.equal(returned, 1);
  publish({ address, state: "Connected", paired: true, revision: 3, settingsOpen: false, dashboardReady: true });
  assert.equal(node("server-form").hidden, true);
  assert.equal(modal.open, false);
  assert.equal(node("server").value, address);

  node("toggle-settings").click();
  assert.equal(opened, 1);
  publish({ address, state: "Connected", paired: true, revision: 3, settingsOpen: true, dashboardReady: true });
  node("server").value = "192.168.1.4";
  node("server").input();
  assert.equal(node("pairing").hidden, true);
  assert.equal(node("connect").textContent, "Reconnect");
  node("open-sync").click();
  assert.equal(calls.at(-1), "sync");
  await submit();
  assert.equal(calls.at(-1).target, "192.168.1.4");
  modal.cancel({ preventDefault() {} });
  modal.click({ target: modal });
  assert.equal(returned, 3);
  node("server").value = "192.168.1.44";
  node("server").input();
  assert.equal(node("connect").textContent, "Request Pairing");

  publish({ address, state: "Disconnected", paired: false, revision: 4 });
  assert.equal(node("server-form").hidden, false);
  assert.equal(node("pairing").hidden, true);
  publish({ address, state: "Reconnecting", paired: false, storageUnavailable: true, revision: 5 });
  assert.equal(node("server-form").hidden, true);
  node("toggle-settings").click();
  assert.equal(opened, 2);
  await node("forget").click();
  assert.equal(node("server").value, "");
  assert.equal(node("dashboard-connection-status").textContent, "Disconnected");
  assert.equal(node("pairing").hidden, true);
});

it("restores the desktop Client pairing at startup and retains it on rejection until Forget Server", async () => {
  const { EventEmitter } = require("node:events");
  const { createRequire } = require("node:module");
  const { pathToFileURL } = require("node:url");
  const filename = path.join(__dirname, "remote-client", "main.cjs");
  const source = await fs.readFile(filename, "utf8");
  const origin = "http://192.168.1.4:38942";
  const token = "a".repeat(43);
  let saved;
  let pairingRequests = 0;
  async function boot() {
    const handlers = new Map();
    const web = {};
    let dashboard, settings;
    let confirmationStatus = 401;
    let changeUI;
    let reloads = 0;
    const timers = new Map();
    let timerId = 0;
    class Contents extends EventEmitter {
      id = 1;
      mainFrame = {};
      setWindowOpenHandler(handler) { this.openWindow = handler; }
      isDestroyed() { return false; }
      async loadURL(url) { this.mainFrame.url = url; }
      async loadFile(file) { this.mainFrame.url = pathToFileURL(file).href; }
      close() {}
      focus() {}
      send() {}
      reload() { reloads++; }
    }
    class Dashboard {
      webContents = new Contents();
      constructor(options) {
        if (options.webPreferences.session) dashboard = this;
        else settings = this;
      }
      setBounds(bounds) { this.bounds = bounds; }
      setVisible(visible) { this.visible = visible; }
      setBackgroundColor() {}
    }
    class Settings extends EventEmitter {
      contentView = {
        addChildView(view) { this.top = view; },
        removeChildView() {},
      };
      constructor() { super(); topView = () => this.contentView.top; }
      getContentSize() { return [900, 600]; }
      removeMenu() {}
      isDestroyed() { return false; }
    }
    let topView;
    const partition = Object.assign(new EventEmitter(), {
      setPermissionRequestHandler() {}, setPermissionCheckHandler() {},
      webRequest: Object.fromEntries(["onBeforeRequest", "onBeforeSendHeaders", "onCompleted", "onErrorOccurred"]
        .map(name => [name, callback => { web[name] = callback; }])),
    });
    const electron = {
      app: {
        commandLine: { hasSwitch: name => ["user-data-dir", "watch-client"].includes(name) }, setName() {}, setAppUserModelId() {},
        getPath: () => __dirname, requestSingleInstanceLock: () => true, on() {},
        whenReady: () => new Promise(() => {}),
      },
      BrowserWindow: Settings, WebContentsView: Dashboard, safeStorage: { isAsyncEncryptionAvailable: async () => true },
      ipcMain: { handle: (name, handler) => handlers.set(name, handler) },
      session: { fromPartition: () => partition },
    };
    const localRequire = createRequire(filename);
    const { start, snapshot } = runInNewContext(source + "\n({ start, snapshot });", {
      require(name) {
        if (name === "electron") return electron;
        if (name === "node:fs/promises") return { rm: async () => { saved = undefined; } };
        if (name === "node:fs") return { ...localRequire(name), watch: (_directory, _options, callback) => {
          changeUI = callback;
          return { on() {}, close() {} };
        } };
        if (name === "./pairing-storage.cjs") return { ...localRequire(name),
          loadPairing: async () => saved || { address: "", token: "" },
          savePairing: async (_file, address, token) => { saved = { address, token }; },
        };
        if (name === "./audio-service.cjs") return { createClientAudio: () => ({ connect() {}, poll: async () => false }) };
        if (name === "./configuration-sync.cjs") return { createConfigurationSync: () => ({ connect() {}, sync: async () => {} }) };
        return localRequire(name);
      },
      __dirname: path.dirname(filename), URL, AbortSignal,
      setTimeout(callback, delay) { timers.set(++timerId, { callback, delay }); return timerId; },
      clearTimeout(id) { timers.delete(id); },
      setInterval() {}, clearInterval() {},
      fetch: async (url, options) => {
        if (url.endsWith(".revoke")) return new Response(null, { status: 204 });
        if (url.endsWith(".getStatus")) {
          assert.equal(options.headers.Authorization, "Pairing " + token);
          assert.equal(options.redirect, "error");
          return Response.json({ revoked: confirmationStatus === 401 }, { status: confirmationStatus });
        }
        assert.match(options.headers.Authorization, /^Request [A-Za-z0-9_-]{43}$/);
        if (url.endsWith(".request")) {
          pairingRequests++;
          return Response.json({ code: "123456" }, { status: 201 });
        }
        assert.ok(url.endsWith(".claim"));
        return Response.json({ status: "approved", token });
      },
    });
    await start();
    const statusRequest = () => ({ url: origin + "/api/playback.getStatus", method: "GET", resourceType: "xhr", webContentsId: 1 });
    return {
      snapshot, visible: () => dashboard?.visible, bounds: () => dashboard?.bounds,
      settingsOnTop: () => topView() === settings,
      editUI: file => changeUI("change", file), reloads: () => reloads,
      openSettings: () => handlers.get("remote:open-connection-settings")({
        sender: dashboard.webContents, senderFrame: dashboard.webContents.mainFrame,
      }),
      openWindow: url => dashboard.webContents.openWindow({ url }),
      complete: statusCode => web.onCompleted({ ...statusRequest(), statusCode }),
      offline: () => web.onErrorOccurred({ ...statusRequest(), error: "net::ERR_CONNECTION_REFUSED" }),
      recheck: status => { confirmationStatus = status; },
      retryAfter: delay => {
        const entry = [...timers].find(([, timer]) => timer.delay === delay);
        assert.ok(entry, `Expected retry after ${delay} ms`);
        timers.delete(entry[0]);
        entry[1].callback();
      },
      invoke: (channel, ...args) => handlers.get(channel)({ sender: settings.webContents, senderFrame: settings.webContents.mainFrame }, ...args),
    };
  }

  const first = await boot();
  assert.equal(first.snapshot().state, "Disconnected");
  first.invoke("remote:show-connection-settings");
  assert.equal(first.snapshot().settingsOpen, true);
  first.invoke("remote:close-connection-settings");
  assert.equal(first.snapshot().settingsOpen, false);
  first.invoke("remote:header-height", 152);
  const pending = await first.invoke("remote:connect", origin);
  assert.equal(pending.code, "123456");
  assert.equal(first.snapshot().paired, false);
  const paired = await first.invoke("remote:pairing-status");
  assert.equal(paired.state, "Connecting");
  assert.equal(JSON.stringify(paired).includes(token), false);
  assert.equal(first.visible(), false);
  first.complete(200);
  assert.equal(first.snapshot().state, "Connected");
  assert.equal(first.visible(), true);
  assert.deepEqual({ ...first.bounds() }, { x: 0, y: 152, width: 900, height: 448 });
  assert.throws(() => first.invoke("remote:open-connection-settings"), /Invalid/);
  first.openSettings();
  assert.equal(first.snapshot().settingsOpen, true);
  assert.equal(first.visible(), true);
  assert.equal(first.settingsOnTop(), true);
  first.complete(200);
  assert.equal(first.visible(), true);
  first.invoke("remote:close-connection-settings");
  assert.equal(first.snapshot().settingsOpen, false);
  assert.equal(first.settingsOnTop(), false);
  assert.equal(first.visible(), true);
  assert.equal(first.snapshot().paired, true);
  first.editUI("connection.html");
  first.editUI("connection.css");
  first.retryAfter(100);
  assert.equal(first.reloads(), 1);
  assert.equal(first.snapshot().state, "Connected");
  assert.equal(first.visible(), true);
  assert.equal(first.openWindow(origin + "/controller/connection-settings?extra=1").action, "deny");
  assert.equal(first.snapshot().settingsOpen, false);
  assert.equal(first.openWindow(origin + "/controller/connection-settings").action, "deny");
  assert.equal(first.snapshot().settingsOpen, true);
  first.invoke("remote:close-connection-settings");

  const restarted = await boot();
  assert.equal(restarted.snapshot().paired, true);
  assert.equal(restarted.snapshot().state, "Connecting");
  restarted.offline();
  assert.equal(restarted.snapshot().state, "Reconnecting");
  assert.equal(restarted.snapshot().paired, true);
  assert.match(restarted.snapshot().detail, /ERR_CONNECTION_REFUSED.*192\.168\.1\.4:38942/);
  restarted.retryAfter(5000);
  restarted.complete(503);
  assert.match(restarted.snapshot().detail, /HTTP 503/);
  restarted.retryAfter(10000);
  restarted.complete(200);
  assert.equal(restarted.snapshot().state, "Connected");
  assert.equal(pairingRequests, 1);
  await restarted.invoke("remote:connect", origin, "");
  restarted.recheck(200);
  restarted.retryAfter(10000);
  await new Promise(resolve => setImmediate(resolve));
  assert.match(restarted.snapshot().detail, /dashboard did not complete GET \/api\/playback\.getStatus/);
  assert.equal(saved.token, token);
  restarted.retryAfter(5000);
  restarted.complete(200);
  restarted.recheck(200);
  restarted.complete(401);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(restarted.snapshot().paired, true);
  assert.match(restarted.snapshot().detail, /accepted the saved pairing/);
  restarted.retryAfter(5000);
  restarted.recheck(401);
  restarted.complete(401);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(restarted.snapshot().paired, false);
  assert.equal(restarted.snapshot().state, "Disconnected");
  assert.equal(saved.token, token);
  assert.match(restarted.snapshot().detail, /Pairing revoked/);
  await new Promise(resolve => setImmediate(resolve));
  await restarted.invoke("remote:connect", origin);
  const forgotten = await restarted.invoke("remote:forget");
  assert.equal(forgotten.address, "");
  assert.equal(forgotten.paired, false);
  assert.equal(saved, undefined);
});
