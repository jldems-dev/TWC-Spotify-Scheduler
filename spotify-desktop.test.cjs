const assert = require("node:assert/strict");
const { test } = require("node:test");
const { setImmediate: flush } = require("node:timers/promises");
const { SpotifyDesktop, validateSpotifyInstallation, spotifyDesktopRequired } = require("./dist-electron/spotify-desktop.js");
const { startsInTray, startupTrayArgument } = require("./dist-electron/startup-window.js");

const installation = { executable: "C:\\Program Files\\Spotify\\Spotify.exe" };
const connected = { ready: true, message: "Connected" };

function fixture(t, overrides = {}) {
  const calls = { launch: 0, missing: 0, absent: 0, readiness: 0, errors: [], delays: [], logs: [] };
  const state = { pids: [], crashed: false, canRecover: true };
  const desktop = new SpotifyDesktop({
    detect: async () => installation,
    processes: async () => state.pids,
    initialized: async () => true,
    launch: async found => {
      assert.deepEqual(found, installation);
      calls.launch++;
      state.pids = [42];
    },
    crashed: async () => state.crashed,
    readiness: async () => { calls.readiness++; return connected; },
    canRecover: async () => state.canRecover,
    onAbsent: () => calls.absent++,
    missing: () => calls.missing++,
    failed: reason => calls.errors.push(reason),
    log: (_level, message) => calls.logs.push(message),
    wait: async ms => { calls.delays.push(ms); },
    ...overrides,
  });
  t.after(() => desktop.stop());
  return { calls, state, desktop };
}

test("installation candidates must be accessible Spotify Desktop executables", async () => {
  const inaccessible = { executable: "C:\\Users\\Example\\Spotify.exe" };
  const checked = [];
  const inspect = async file => {
    checked.push(file);
    if (file === inaccessible.executable) throw Object.assign(new Error("Denied"), { code: "EACCES" });
    return file === installation.executable;
  };
  assert.equal(await validateSpotifyInstallation([
    { executable: "Spotify.exe" }, { executable: "C:\\Browser\\chrome.exe" },
    inaccessible, { executable: "C:\\Missing\\Spotify.exe" }, installation,
  ], inspect), installation);
  assert.deepEqual(checked, [inaccessible.executable, "C:\\Missing\\Spotify.exe", installation.executable]);
  assert.equal(await validateSpotifyInstallation([inaccessible], inspect), undefined);
});

test("missing Desktop blocks startup and playback without launching", async t => {
  const { desktop, calls } = fixture(t, { detect: async () => undefined });
  await assert.rejects(desktop.open(), { message: spotifyDesktopRequired });
  await assert.rejects(desktop.requireRunning(), { message: spotifyDesktopRequired });
  assert.equal(calls.launch, 0);
  assert.equal(calls.missing, 1);
});

test("uses an existing process without issuing playback or launching", async t => {
  const { desktop, state, calls } = fixture(t);
  state.pids = [42];
  assert.deepEqual(await desktop.open(), { alreadyOpen: true });
  await desktop.requireRunning(true);
  assert.equal(calls.launch, 0);
  assert.equal(calls.readiness, 1);
});

test("starts once and waits for a slow process and a controllable device", async t => {
  let probes = 0;
  let readiness = 0;
  let initialization = 0;
  let launches = 0;
  const { desktop, calls } = fixture(t, {
    processes: async () => ++probes >= 3 ? [42] : [],
    initialized: async () => ++initialization >= 2,
    launch: async () => { launches++; },
    readiness: async () => ++readiness === 1 ? { ready: false, message: "Device unavailable" } : connected,
  });
  const opening = desktop.open();
  assert.equal(desktop.open(), opening);
  assert.deepEqual(await opening, { alreadyOpen: false });
  await desktop.requireRunning(true);
  assert.equal(launches, 1);
  assert.equal(readiness, 2);
  assert.equal(initialization, 2);
  assert.deepEqual(calls.delays, [1500, 3000, 5000]);
});

test("readiness retries are limited and report the final failure", async t => {
  const { desktop, calls } = fixture(t, {
    readiness: async () => ({ ready: false, message: "Device unavailable" }),
  });
  await desktop.open();
  await assert.rejects(desktop.requireRunning(true), /Device unavailable/);
  assert.equal(calls.delays.length, 5);
  assert.match(calls.errors[0], /startup failed.*Device unavailable/);
  assert.equal(calls.launch, 1);
});

test("authentication failure stops retries and surfaces the sign-in message", async t => {
  const { desktop, calls } = fixture(t, {
    readiness: async () => ({ ready: false, terminal: true, message: "Reconnect Spotify in Settings." }),
  });
  await desktop.open();
  await assert.rejects(desktop.requireRunning(true), /Reconnect Spotify in Settings/);
  assert.deepEqual(calls.delays, []);
  assert.match(calls.errors[0], /Reconnect Spotify in Settings/);
});

test("a launch failure is reported without retrying the launch", async t => {
  const { desktop, calls } = fixture(t, { launch: async () => { throw new Error("Access denied"); } });
  await assert.rejects(desktop.open(), /Access denied/);
  await flush();
  assert.match(calls.errors[0], /startup failed.*Access denied/);
  assert.equal(calls.readiness, 0);
});

test("a confirmed crash gets one controlled restart and reconnect", async t => {
  const { desktop, calls, state } = fixture(t);
  state.pids = [41];
  await desktop.open();
  await desktop.requireRunning(true);
  state.pids = [];
  state.crashed = true;
  await desktop.tick();
  assert.equal(calls.absent, 1);
  assert.equal(calls.launch, 1);
  assert.equal(calls.readiness, 2);
  state.pids = [];
  await desktop.tick();
  assert.equal(calls.launch, 1);
  assert.match(calls.errors[0], /closed again after automatic recovery/);
});

test("a clean exit stays closed and a crash during blocked recovery stays closed", async t => {
  const { desktop, calls, state } = fixture(t);
  state.pids = [41];
  await desktop.open();
  await desktop.requireRunning(true);
  state.pids = [];
  await desktop.tick();
  assert.equal(calls.launch, 0);
  assert.deepEqual(calls.errors, []);
  state.pids = [43];
  await desktop.tick();
  state.pids = [];
  state.crashed = true;
  state.canRecover = false;
  await desktop.tick();
  assert.equal(calls.launch, 0);
  assert.match(calls.errors[0], /crashed/);
});

test("an intentional exit cancels startup readiness checks", async t => {
  let probes = 0;
  let attempts = 0;
  const { desktop, calls } = fixture(t, {
    processes: async () => ++probes < 3 ? [42] : [],
    readiness: async () => { attempts++; return { ready: false, message: "Starting" }; },
  });
  await desktop.open();
  await assert.rejects(desktop.requireRunning(true), /closed while it was starting/);
  await desktop.tick();
  assert.equal(attempts, 1);
  assert.equal(calls.launch, 0);
  assert.deepEqual(calls.errors, []);
});

for (const recovering of [false, true]) {
  test(`shutdown cancels ${recovering ? "recovery" : "startup"} backoff`, async t => {
    let entered;
    const waiting = new Promise(resolve => { entered = resolve; });
    const { desktop, calls, state } = fixture(t, {
      readiness: async () => recovering ? connected : { ready: false, message: "Waiting" },
      wait: (_ms, signal) => new Promise((_, reject) => {
        entered();
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      }),
    });
    await desktop.open();
    if (recovering) {
      await desktop.requireRunning(true);
      state.pids = [];
      state.crashed = true;
      const recovery = desktop.tick();
      await waiting;
      desktop.stop();
      await recovery;
      assert.equal(calls.launch, 1);
    } else {
      await waiting;
      desktop.stop();
    }
    await flush();
    assert.deepEqual(calls.errors, []);
  });
}

test("shutdown cancels readiness checks after the recovery launch", async t => {
  let signal;
  let notify;
  const polling = new Promise(resolve => { notify = resolve; });
  let attempts = 0;
  const { desktop, calls, state } = fixture(t, {
    readiness: async currentSignal => {
      if (++attempts === 1) return connected;
      signal = currentSignal;
      return new Promise((_, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        notify();
      });
    },
  });
  await desktop.open();
  await desktop.requireRunning(true);
  state.pids = [];
  state.crashed = true;
  const recovery = desktop.tick();
  await polling;
  desktop.stop();
  await recovery;
  assert.equal(signal.aborted, true);
  assert.equal(calls.launch, 2);
  assert.deepEqual(calls.errors, []);
});

test("Windows login keeps the Scheduler in the tray only when configured and available", () => {
  const loginArgs = ["Scheduler.exe", startupTrayArgument];
  assert.equal(startsInTray("win32", true, loginArgs, true, true), true);
  assert.equal(startsInTray("win32", true, ["Scheduler.exe"], true, true), false);
  assert.equal(startsInTray("win32", false, loginArgs, true, true), false);
  assert.equal(startsInTray("win32", true, loginArgs, false, true), false);
  assert.equal(startsInTray("win32", true, loginArgs, true, false), false);
});
