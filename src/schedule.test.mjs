import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { access, mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import crypto from 'node:crypto';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { constants, createContext, runInContext, runInNewContext } from 'node:vm';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import { schedulesConflict, validateSchedule, formatLocalDateTime, nextScheduledAction, scheduleBoundariesAt, activeQuietSchedules } from './schedule.mjs';
import { formatCalendarDate, formatClockTime, formatLogDateTimes, parseCalendarDate, parseClockTime } from '../remote-client/date-format.mjs';
import { ScheduleCoordinator, boundariesAt as schedulerBoundariesAt, boundariesBetween as schedulerBoundariesBetween, activeQuietSchedules as schedulerQuietSchedules } from '../dist-electron/scheduler.js';
import { validateOAuthCallback, spotifyHttpError, readSpotifyResponse, requestSpotifyApi } from '../dist-electron/spotify-utils.js';
import { authorizeSpotify, spotifyRedirectUri } from '../dist-electron/spotify-oauth.js';
import { captureQuietPlayback, quietRestorePlan } from '../dist-electron/quiet-state.js';
import { activeDeviceId, activePlaybackDeviceName, pauseSpotifyPlayback, playbackCommand, playlistPlaybackCommand, transferPlaybackCommand, shouldLaunchSpotifyDesktop } from '../dist-electron/spotify-playback.js';
import { RendererAudioActivity } from '../dist-electron/active-audio.js';
import { playbackLabel } from '../dist-electron/playback-display.js';
import { findLanNetwork, isLanPeer, LanRemote } from '../dist-electron/lan-remote.js';
import { LanPairings } from '../dist-electron/lan-pairing.js';
import { clientUpcomingActions, remotePlaybackBlock, remoteScheduleSummary } from '../dist-electron/lan-remote-dashboard.js';
import { remotePage, remoteScript, remoteStyles } from '../dist-electron/lan-remote-page.js';
import { defaultPlaylistSettings, missingPlaybackScopes, NoActiveSpotifyDeviceError, sanitizeSpotifyDevices, scheduledPlaylistUri, startScheduledPlayback, startSpotifyPlayback } from '../dist-electron/scheduled-playback.js';

describe('Spotify loopback authorization', () => {
  const clientId = 'a'.repeat(32);
  const callback = (authorizationUrl, parameters) => {
    const auth = new URL(authorizationUrl);
    const target = new URL(spotifyRedirectUri);
    target.search = new URLSearchParams({ state: auth.searchParams.get('state'), ...parameters }).toString();
    return fetch(target, { signal: AbortSignal.timeout(2000) });
  };
  const expectedToken = { access_token: 'issued-access', refresh_token: 'issued-refresh', expires_in: 3600 };
  const options = overrides => ({
    clientId, signal: new AbortController().signal, onStage() {}, timeoutMs: 2000,
    openBrowser: async url => { await callback(url, { code: 'fixture-code' }); },
    fetcher: async () => Response.json(expectedToken),
    ...overrides,
  });

  it('uses the exact registered redirect and validates state and the PKCE challenge before exchanging a code', async () => {
    let challenge;
    const stages = [];
    const token = await authorizeSpotify(options({
      openBrowser: async url => {
        const auth = new URL(url);
        assert.equal(auth.origin, 'https://accounts.spotify.com');
        assert.equal(auth.searchParams.get('redirect_uri'), 'http://127.0.0.1:8888/callback');
        assert.equal(auth.searchParams.get('client_id'), clientId);
        assert.equal(auth.searchParams.get('code_challenge_method'), 'S256');
        challenge = auth.searchParams.get('code_challenge');
        assert.equal((await callback(url, { code: 'wrong', state: 'stale' })).status, 400);
        assert.equal((await callback(url, { code: 'fixture-code' })).status, 200);
      },
      onStage: stage => stages.push(stage),
      fetcher: async (url, request) => {
        assert.equal(url, 'https://accounts.spotify.com/api/token');
        assert.equal(request.body.get('redirect_uri'), spotifyRedirectUri);
        assert.equal(request.body.get('grant_type'), 'authorization_code');
        assert.equal(request.body.get('code'), 'fixture-code');
        assert.equal(crypto.createHash('sha256').update(request.body.get('code_verifier')).digest('base64url'), challenge);
        return Response.json(expectedToken);
      },
    }));
    assert.deepEqual(token, expectedToken);
    assert.deepEqual(stages, ['waiting', 'connecting']);
  });

  it('fails cleanly after denial, malformed callbacks, user cancellation, timeout, browser failure, and bad token responses', async () => {
    await assert.rejects(authorizeSpotify(options({ clientId: 'invalid' })), /valid Spotify Client ID/);
    await assert.rejects(authorizeSpotify(options({ openBrowser: async url => { await callback(url, { error: 'access_denied' }); } })), /canceled or denied/);
    await assert.rejects(authorizeSpotify(options({ openBrowser: async url => { await callback(url, {}); } })), /invalid authorization callback/);
    const controller = new AbortController();
    await assert.rejects(authorizeSpotify(options({ signal: controller.signal, openBrowser: async () => controller.abort() })), /authorization canceled/);
    await assert.rejects(authorizeSpotify(options({ timeoutMs: 40, openBrowser: async () => {} })), /timed out/);
    await assert.rejects(authorizeSpotify(options({ openBrowser: async () => { throw new Error('browser failure'); } })), /Could not open/);
    await assert.rejects(authorizeSpotify(options({ fetcher: async () => Response.json({ error: 'invalid_grant' }, { status: 400 }) })), /invalid_grant/);
    assert.deepEqual(await authorizeSpotify(options()), expectedToken);
  });

  it('explains a port conflict without opening the browser or choosing another port', async () => {
    const occupied = createServer();
    await new Promise((resolve, reject) => { occupied.once('error', reject); occupied.listen(8888, '127.0.0.1', resolve); });
    try {
      await assert.rejects(authorizeSpotify(options({ openBrowser: async () => assert.fail('Browser must not open') })), /Port 8888 is already in use/);
    } finally { await new Promise(resolve => occupied.close(resolve)); }
    assert.deepEqual(await authorizeSpotify(options()), expectedToken);
  });
});

it('restores saved Spotify credentials, refreshes them, and keeps authorization separate from playback availability', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'twc-spotify-ipc-'));
  const tokenFile = path.join(dir, 'spotify-token.bin');
  const mainUrl = new URL('../dist-electron/main.js', import.meta.url);
  const require = createRequire(mainUrl);
  const source = await readFile(mainUrl, 'utf8');
  const clientId = 'b'.repeat(32);
  let clock = Date.now(), refreshMode = 'good', refreshes = 0, browserHolds = false, profileValid = true;
  let devices = [], playing = false;
  let activePlaylist = 'A'.repeat(22);
  const commands = [];
  const key = crypto.randomBytes(32);
  const safeStorage = {
    isEncryptionAvailable: () => true, getSelectedStorageBackend: () => 'fixture',
    encryptString(text) {
      const iv = crypto.randomBytes(12);
      const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
      const body = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()]);
      return Buffer.concat([iv, cipher.getAuthTag(), body]);
    },
    decryptString(bytes) {
      const decipher = crypto.createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12));
      decipher.setAuthTag(bytes.subarray(12, 28));
      return Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString();
    },
  };
  const fetcher = async (url, request) => {
    const endpoint = new URL(url).pathname;
    if (endpoint === '/api/token') {
      const fresh = request.body.get('grant_type') === 'refresh_token';
      if (fresh) {
        refreshes++;
        assert.equal(request.body.get('refresh_token'), 'fixture-refresh');
        if (refreshMode === 'offline') throw new Error('offline');
        if (refreshMode === 'revoked') return Response.json({ error: 'invalid_grant' }, { status: 400 });
      }
      return Response.json({ access_token: fresh ? 'fixture-refreshed' : 'fixture-access',
        ...(fresh ? {} : { refresh_token: 'fixture-refresh' }), expires_in: 3600,
        scope: 'user-read-playback-state user-modify-playback-state' });
    }
    if (endpoint === '/v1/me') return Response.json(profileValid ? { id: 'test-user', display_name: 'Test listener' } : null);
    if (endpoint === '/v1/me/player/devices') return Response.json({ devices });
    if (endpoint === '/v1/me/playlists') return Response.json({ items: [{ id: 'A'.repeat(22), name: 'Fixture playlist' }] });
    if (endpoint === '/v1/playlists/' + 'B'.repeat(22)) return Response.json({ name: 'External playlist' });
    if (endpoint === '/v1/me/player') return devices.length ? Response.json({
      is_playing: playing, device: devices[0], item: { name: 'Test track' },
      context: { uri: 'spotify:playlist:' + activePlaylist },
    }) : new Response(null, { status: 204 });
    assert.notEqual(request.method, 'GET');
    commands.push(endpoint);
    if (endpoint.endsWith('/play')) playing = true;
    if (endpoint.endsWith('/pause')) playing = false;
    return new Response(null, { status: 204 });
  };
  const drains = [];
  const startMain = () => {
    const handlers = new Map();
    const electron = {
      app: { getPath: () => dir, getAppPath: () => dir, getVersion: () => '1.0.0',
        requestSingleInstanceLock: () => true, whenReady: () => new Promise(() => {}), on() {} },
      ipcMain: { handle: (name, handler) => handlers.set(name, handler) },
      safeStorage, BrowserWindow: { getAllWindows: () => [] },
      shell: { openExternal: async raw => {
        if (browserHolds) return;
        const auth = new URL(raw);
        const target = new URL(spotifyRedirectUri);
        target.search = new URLSearchParams({ code: 'fixture-code', state: auth.searchParams.get('state') });
        await fetch(target, { signal: AbortSignal.timeout(2000) });
      } },
    };
    const { tick, drain } = runInNewContext(source + '\n({tick: spotifyMonitorTick, drain: async () => { await spotifyHealthInFlight; await storeMutation; }});', {
      exports: {}, Buffer, process, structuredClone, fetch: fetcher, URL, URLSearchParams, AbortController, AbortSignal,
      setTimeout, clearTimeout, Date: class extends Date { static now() { return clock; } },
      require: name => {
        if (name === 'electron') return electron;
        if (name === './security-utils') return { ...require(name), isTrustedIpcRequest: () => true };
        if (name === './spotify-utils') return { ...require(name), requestSpotifyApi: options => requestSpotifyApi({ ...options, fetcher }) };
        return require(name);
      },
    });
    drains.push(drain);
    const sender = { isDestroyed: () => false, send() {} };
    return { invoke: (name, ...args) => handlers.get(name)({ sender }, ...args), tick };
  };
  try {
    const first = startMain();
    assert.equal((await first.invoke('spotify:status')).connected, false);
    const pending = first.invoke('spotify:connect', clientId);
    await assert.rejects(first.invoke('spotify:connect', clientId), /already in progress/);
    const authorized = await pending;
    assert.equal(authorized.name, 'Test listener');
    assert.equal(JSON.stringify(authorized).includes('fixture-access'), false);
    await first.tick();
    assert.equal((await first.invoke('spotify:status')).state, 'no-playback-device');
    const saved = await readFile(tokenFile);
    assert.equal(saved.includes(Buffer.from('fixture-access')), false);

    const restarted = startMain();
    assert.equal((await restarted.invoke('spotify:status')).name, 'Test listener');
    assert.equal(refreshes, 0);
    clock += 3_601_000;
    refreshMode = 'offline';
    assert.equal((await restarted.invoke('spotify:status')).connected, false);
    assert.deepEqual(await readFile(tokenFile), saved);
    refreshMode = 'good';
    assert.equal((await restarted.invoke('spotify:status')).connected, true);
    assert.equal(JSON.parse(safeStorage.decryptString(await readFile(tokenFile))).refresh_token, 'fixture-refresh');

    devices = [{ id: 'fixture-device', name: 'Fixture device', is_active: true }];
    await restarted.tick();
    assert.equal((await restarted.invoke('spotify:playback')).device.name, 'Fixture device');
    const playlists = await restarted.invoke('spotify:playlists');
    assert.equal(playlists[0].name, 'Fixture playlist');
    await restarted.invoke('data:save', { ...await restarted.invoke('data:load'), playlists });
    const started = await restarted.invoke('spotify:control', 'play');
    assert.equal(playbackLabel(started.is_playing, started.playlistPaused, started.playlistName), 'Now playing: Fixture playlist');
    activePlaylist = 'B'.repeat(22);
    const switched = await restarted.invoke('spotify:playback', true);
    assert.equal(playbackLabel(switched.is_playing, switched.playlistPaused, switched.playlistName), 'Now playing: External playlist');
    await restarted.invoke('spotify:control', 'next');
    const paused = await restarted.invoke('spotify:control', 'pause');
    assert.equal(playbackLabel(paused.is_playing, paused.playlistPaused, paused.playlistName), 'Paused: External playlist');
    devices = [];
    assert.equal(await restarted.invoke('spotify:playback', true), null);
    assert.deepEqual(commands, ['/v1/me/player/play', '/v1/me/player/next', '/v1/me/player/pause']);

    browserHolds = true;
    const canceled = restarted.invoke('spotify:connect', clientId);
    restarted.invoke('spotify:cancel-connect');
    await assert.rejects(canceled, /authorization canceled/);
    assert.equal((await restarted.invoke('spotify:status')).name, 'Test listener');
    browserHolds = false;
    profileValid = false;
    const prior = await readFile(tokenFile);
    await assert.rejects(restarted.invoke('spotify:connect', clientId), /account profile/);
    assert.deepEqual(await readFile(tokenFile), prior);
    profileValid = true;

    clock += 3_601_000;
    refreshMode = 'revoked';
    assert.equal((await restarted.invoke('spotify:status')).state, 'authentication-required');
    await assert.rejects(access(tokenFile), { code: 'ENOENT' });
    refreshMode = 'good';
    await restarted.invoke('spotify:connect', clientId);
    await restarted.tick();
    await restarted.invoke('spotify:disconnect');
    assert.equal((await restarted.invoke('spotify:status')).connected, false);
    await restarted.invoke('spotify:connect', clientId);
    await restarted.tick();
    assert.equal((await restarted.invoke('spotify:status')).name, 'Test listener');
  } finally {
    await Promise.allSettled(drains.map(drain => drain()));
    await rm(dir, { recursive: true, force: true });
  }
});

it('preserves settings, schedules and Spotify playlists in the packaged Scheduler store across restarts', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'twc-default-playlist-ipc-'));
  const mainUrl = new URL('../dist-electron/main.js', import.meta.url);
  const require = createRequire(mainUrl);
  const mainSource = await readFile(mainUrl, 'utf8');
  const [playlistA, playlistB, playlistC] = ['A', 'B', 'C'].map(letter => letter.repeat(22));
  const uri = id => `spotify:playlist:${id}`;
  let playback = { is_playing: true, context: { uri: uri(playlistA) } };
  const commands = [];
  const cover = 'https://seed-mix-image.spotifycdn.com/v6/img/artist/fixture';
  let playlistTitle = 'Daily mix';
  const mockSpotifyRequest = async (method, endpoint, body) => {
    if (method === 'GET' && endpoint.startsWith('/me/playlists?')) return {
      items: [
        { id: playlistA, name: playlistTitle, description: null, images: [{ url: cover }], items: { total: 25 }, owner: { id: 'fixture' }, public: null },
        { id: playlistA, name: 'Duplicate item' },
        { id: playlistB, name: 'Optional fields missing' },
        { id: playlistC, name: 'Nullable optional fields', uri: null, tracks: null, images: null },
      ],
    };
    if (method === 'GET' && endpoint === '/me/player') return playback;
    if (method === 'GET' && endpoint === '/me/player/devices') return { devices: [{ id: 'desktop', is_active: true }] };
    assert.equal(method, 'PUT');
    assert.equal(endpoint, '/me/player/play?device_id=desktop');
    commands.push(body.context_uri);
    playback = { is_playing: true, context: { uri: body.context_uri } };
  };
  const startMain = (profile = dir) => {
    const handlers = new Map();
    const electron = {
      app: {
        isPackaged: true,
        getPath: () => profile,
        getAppPath: () => profile,
        getVersion: () => '1.0.0',
        requestSingleInstanceLock: () => true,
        whenReady: () => new Promise(() => {}),
        on() {},
      },
      ipcMain: { handle: (name, handler) => handlers.set(name, handler) },
    };
    const operations = runInNewContext(`${mainSource}
      spotifyRequest = mockSpotifyRequest;
      verifyScheduledPlaybackScopes = async () => {};
      ({ start: executeScheduleBoundary, restoreAudio: restoreSystemAudioPreference });
    `, {
      exports: {},
      require: name => {
        if (name === 'electron') return electron;
        if (name === './security-utils') return { ...require(name), isTrustedIpcRequest: () => true };
        return require(name);
      },
      AbortSignal, Buffer, Error, process, structuredClone, mockSpotifyRequest,
    });
    return { invoke: (name, ...args) => handlers.get(name)({}, ...args), ...operations };
  };
  const event = {
    schedule: { name: 'Music schedule', playlistId: playlistA },
    boundary: 'start',
    overridePlaylistId: playlistA,
  };
  try {
    const { invoke, start, restoreAudio } = startMain();
    const { LanPairings } = require('./lan-pairing');
    const pairings = new LanPairings(() => path.join(dir, 'lan-remote-pairings.json'));
    const pairing = await pairings.issue('Audio Client');
    const target = crypto.createHash('sha256').update(pairing).digest('hex');
    await restoreAudio();
    const initial = await invoke('data:load');
    assert.equal(invoke('system-audio:status').enabled, true);
    await invoke('system-audio:configure', true, [target, 'f'.repeat(64)]);
    const audioRestart = startMain();
    await audioRestart.restoreAudio();
    assert.equal(audioRestart.invoke('system-audio:status').enabled, true);
    assert.deepEqual([...audioRestart.invoke('system-audio:status').targets], [target]);
    await invoke('system-audio:configure', false, [target]);
    initial.settings.schedulerEnabled = false;
    const fresh = await invoke('spotify:playlists');
    assert.equal(fresh.length, 3);
    assert.equal(fresh[0].image, cover);
    assert.equal(fresh[0].tracks, 25);
    assert.equal(fresh[1].uri, uri(playlistB));
    assert.equal(fresh[1].tracks, 0);
    assert.equal(fresh[2].description, '');
    assert.equal(fresh[2].image, null);
    initial.playlists = fresh;
    initial.schedules = [{ id: 'persisted-music', name: 'Morning music', days: ['Mon'], start: '09:00',
      end: '10:00', enabled: true, quiet: false, playlistId: playlistA }];
    await invoke('data:save', initial);
    await assert.rejects(invoke('data:save', {
      ...initial, playlists: [{ ...fresh[0], image: 'https://scdn.co.untrusted.example/cover' }],
    }), /entry 1 \(image\)/);
    await assert.rejects(invoke('data:save', {
      ...initial, playlists: [{ ...fresh[0], tracks: -1 }],
    }), /entry 1 \(tracks\)/);
    await assert.rejects(
      invoke('data:save', { ...initial, settings: { ...initial.settings, defaultPlaylist: playlistB, defaultPlaylistUri: null } }),
      /Invalid settings data/,
    );
    const selection = await invoke('spotify:set-default-playlist', playlistB);
    assert.equal(selection.defaultPlaylistUri, uri(playlistB));
    await invoke('data:save', initial); // An ordinary save still carries the pre-selection snapshot.
    assert.equal(playback.context.uri, uri(playlistA));
    assert.deepEqual(commands, []);
    await start(event);
    assert.deepEqual(commands, [uri(playlistB)]);
    assert.equal(playback.context.uri, uri(playlistB));

    const restarted = startMain();
    await restarted.restoreAudio();
    assert.equal(restarted.invoke('system-audio:status').enabled, false);
    assert.deepEqual([...restarted.invoke('system-audio:status').targets], [target]);
    const loaded = await restarted.invoke('data:load');
    assert.equal(loaded.schedules[0].name, 'Morning music');
    assert.equal(loaded.playlists[0].image, cover);
    playlistTitle = 'Reloaded daily mix';
    const refreshed = await restarted.invoke('spotify:playlists');
    await restarted.invoke('data:save', { ...loaded, playlists: refreshed,
      schedules: [{ ...loaded.schedules[0], name: 'Updated morning music' }] });
    const rerun = await startMain().invoke('data:load');
    assert.equal(rerun.playlists[0].name, playlistTitle);
    assert.equal(rerun.schedules[0].name, 'Updated morning music');
    assert.equal(loaded.settings.defaultPlaylist, playlistB);
    assert.equal(loaded.settings.defaultPlaylistUri, uri(playlistB));
    assert.equal(loaded.settings.schedulerEnabled, false);
    await restarted.invoke('spotify:set-default-playlist', playlistC);
    assert.equal(playback.is_playing, true);
    assert.equal(playback.context.uri, uri(playlistB));
    assert.deepEqual(commands, [uri(playlistB)]);
    await restarted.start(event);
    assert.deepEqual(commands, [uri(playlistB), uri(playlistC)]);
    assert.equal(playback.context.uri, uri(playlistC));

    playback.is_playing = false;
    await restarted.invoke('spotify:set-default-playlist', playlistA);
    assert.equal(playback.is_playing, false);
    assert.deepEqual(commands, [uri(playlistB), uri(playlistC)]);

    await restarted.invoke('data:save', initial, false, true);
    assert.equal((await restarted.invoke('data:load')).settings.defaultPlaylist, '');
    const legacyProfile = path.join(dir, 'legacy');
    await mkdir(legacyProfile);
    const storage = path.join(legacyProfile, 'scheduler-data.json');
    const legacy = await restarted.invoke('data:load');
    legacy.playlists = [
      { id: playlistA, name: 'Legacy playlist', uri: `spotify:user:owner:playlist:${playlistA}`, tracks: { total: 7 }, images: [{ url: cover }] },
      { id: null, name: 'Broken record' },
      { id: playlistB, name: 'Legacy playlist without optional fields' },
    ];
    const original = JSON.stringify(legacy);
    await writeFile(storage, original);
    const migration = startMain(legacyProfile);
    const migrated = await migration.invoke('data:load');
    assert.equal(migrated.schedules[0].id, 'persisted-music');
    assert.equal(migrated.playlists.length, 2);
    assert.equal(migrated.playlists[0].uri, uri(playlistA));
    assert.equal(migrated.playlists[0].tracks, 7);
    const backup = (await readdir(legacyProfile)).find(name => /^scheduler-data\.json\.playlists-.*\.bak$/.test(name));
    assert.equal(await readFile(path.join(legacyProfile, backup), 'utf8'), original);
    await migration.invoke('data:save', migrated);
    const recovered = await startMain(legacyProfile).invoke('data:load');
    assert.equal(recovered.schedules.length, 1);
    assert.equal(recovered.playlists.length, 2);
    assert.throws(() => invoke('spotify:set-default-playlist', 'Display name'), /Select a valid Spotify playlist/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

describe('LAN Spotify remote', () => {
  it('loads the desktop dashboard without an access code and retries after going offline', async () => {
    const nodes = new Map();
    const element = id => {
      if (!nodes.has(id)) nodes.set(id, { dataset: {}, addEventListener(event, callback) { this[event] = callback; }, setAttribute() {} });
      return nodes.get(id);
    };
    let refresh;
    let available = true;
    let requests = 0;
    let settingsOpened = 0;
    runInNewContext(remoteScript, {
      location: { pathname: '/controller' },
      clientSettings: {
        secureMtl: true,
        open: async () => { settingsOpened++; },
        playback: async () => {
          requests++;
          return available ? { status: 200, body: { status: { spotify: 'connected' } } }
            : { status: 503, body: { error: 'Offline' } };
        },
      },
      document: { getElementById: element },
      AbortSignal,
      fetch: async () => { throw new Error('Desktop dashboard must not request Scheduler APIs directly.'); },
      setInterval: callback => { refresh = callback; },
    });
    const drawn = () => new Promise(resolve => setImmediate(resolve));
    await drawn();
    assert.equal(element('dashboard').hidden, false);
    assert.equal(element('pair').hidden, true);
    assert.equal(element('disconnect').hidden, true);
    assert.equal(element('connection-settings').hidden, false);
    assert.equal(element('brand-name').hidden, false);
    assert.notEqual(element('header-spotify-mark').hidden, true);
    assert.match(remotePage, /id="connection-settings"[^>]+aria-label="Connection settings" title="Connection settings"/);
    element('connection-settings').click();
    assert.equal(settingsOpened, 1);
    available = false;
    refresh();
    await drawn();
    assert.equal(element('connection').textContent, 'Reconnecting');
    assert.equal(element('dashboard').hidden, false);
    available = true;
    refresh();
    await drawn();
    assert.equal(element('connection').textContent, 'Online');
    assert.equal(element('dashboard').hidden, false);
    assert.equal(element('pair').hidden, true);
    assert.equal(requests, 3);
  });

  it('restores pairing after Client restarts, retains it offline, and rejects revoked or expired credentials', async t => {
    if (!findLanNetwork()) return t.skip('No private IPv4 interface available');
    const folder = await mkdtemp(path.join(os.tmpdir(), 'twc-lan-pairing-'));
    const file = path.join(folder, 'pairings.json');
    let now = Date.now();
    let blocked = null;
    let dashboardUnavailable = false;
    let remote;
    const playlistId = 'A'.repeat(22);
    const playlistChanges = [];
    const schedulerSpotify = { computerName: 'SCHEDULER-PC', running: true, updatedAt: Date.now() };
    t.after(async () => { await remote?.close(); await rm(folder, { recursive: true, force: true }); });
    async function start(pairings, port = 0) {
      remote = new LanRemote({
        pairings,
        playback: async () => null,
        blocked: () => blocked,
        dashboard: async token => {
          if (dashboardUnavailable) throw new Error("Temporary storage failure");
          return { spotify: 'connected', blocked, defaultPlaylist: 'Saved default', schedulerSpotify,
            ...(token ? { playlists: [{ id: playlistId, name: 'Selected music' }] } : {}) };
        },
        control: async () => null,
        changePlaylist: async id => {
          playlistChanges.push(id);
          return id === playlistId
            ? { playback: { is_playing: true, item: { name: 'New track' }, context: { uri: 'spotify:playlist:' + id } } }
            : { status: 404, error: 'Playlist is no longer available.' };
        },
      }, port);
      await remote.configure(true);
      assert.equal(remote.status().online, true, remote.status().error);
    }
    const call = (route, auth, method = 'GET') => fetch(remote.status().url + '/api/' + route, {
      method, headers: { Authorization: auth },
    });
    let pairings = new LanPairings(() => file, () => now);
    await start(pairings);
    const access = 'Bearer ' + remote.status().accessCode;
    assert.equal((await call('pairing.create', 'Bearer wrong', 'POST')).status, 401);
    const response = await call('pairing.create', access, 'POST');
    assert.equal(response.status, 201);
    const { token } = await response.json();
    const paired = 'Pairing ' + token;
    assert.equal(token.length, 43);
    assert.equal((await readFile(file, 'utf8')).includes(token), false);
    assert.equal((await call('pairing.create', paired, 'POST')).status, 401);
    assert.equal((await call('pairing.revoke', access, 'POST')).status, 401);
    const pairedStatus = await call('playback.getStatus', paired);
    assert.equal(pairedStatus.status, 200);
    const { ageMs, ...spotifySample } = (await pairedStatus.json()).status.schedulerSpotify;
    assert.deepEqual(spotifySample, schedulerSpotify);
    assert.ok(ageMs >= 0);
    const browserStatus = await call('playback.getStatus', access);
    assert.equal(browserStatus.status, 200);
    assert.equal((await browserStatus.json()).status.schedulerSpotify, undefined);
    const playlistRoute = 'playback.playlist?id=' + playlistId;
    assert.equal((await call(playlistRoute, access, 'POST')).status, 401);
    assert.equal((await call('playback.playlist?id=invalid', paired, 'POST')).status, 400);
    assert.equal((await call(playlistRoute, paired)).status, 404);
    for (const kind of ['Announcement', 'Advertisement']) {
      blocked = kind + ' playing';
      assert.equal((await call(playlistRoute, paired, 'POST')).status, 409);
    }
    assert.deepEqual(playlistChanges, []);
    blocked = null;
    assert.equal((await call('playback.playlist?id=' + 'B'.repeat(22), paired, 'POST')).status, 404);
    const changed = await call(playlistRoute, paired, 'POST');
    assert.equal(changed.status, 200);
    const playback = (await changed.json()).status;
    assert.equal(playback.playing, true);
    assert.equal(playback.currentPlaylist, 'Selected music');
    assert.equal(playback.playbackLabel, playbackLabel(true, false, 'Selected music'));
    assert.equal(playback.track, 'New track');
    assert.equal(playback.defaultPlaylist, 'Saved default');
    const snapshot = async () => (await (await call('playback.getStatus', paired)).json()).status;
    const other = { context: { uri: 'spotify:playlist:' + 'B'.repeat(22) }, playlistName: 'Afternoon mix',
      device: { is_active: true } };
    remote.updatePlayback({ ...other, is_playing: true });
    assert.equal((await snapshot()).playbackLabel, 'Now playing: Afternoon mix');
    remote.updatePlayback({ ...other, is_playing: false });
    assert.equal((await snapshot()).playbackLabel, 'Paused: Afternoon mix');
    remote.updatePlayback({ ...other, is_playing: true });
    assert.equal((await snapshot()).playbackLabel, 'Now playing: Afternoon mix');
    remote.updatePlayback({ ...other, device: { is_active: false }, is_playing: false });
    assert.equal((await snapshot()).playbackLabel, 'No playlist playing');
    assert.equal((await snapshot()).currentPlaylist, null);
    remote.updatePlayback(null);
    assert.equal((await snapshot()).playbackLabel, 'No playlist playing');
    dashboardUnavailable = true;
    const unavailable = await call('playback.getStatus', paired);
    assert.equal(unavailable.status, 503);
    assert.equal((await unavailable.json()).error, "Scheduler dashboard is temporarily unavailable.");
    dashboardUnavailable = false;
    assert.equal((await call('playback.previous', paired, 'POST')).status, 404);
    blocked = 'Advertisement playing';
    assert.equal((await call('playback.volume?percent=40', paired, 'POST')).status, 409);
    const previousURL = remote.status().url;
    await remote.close();
    await assert.rejects(fetch(previousURL + '/api/playback.getStatus', { headers: { Authorization: paired } }));
    pairings = new LanPairings(() => file, () => now);
    await start(pairings, Number(new URL(previousURL).port));
    assert.equal((await call('playback.getStatus', paired)).status, 200);
    assert.equal((await call('playback.getStatus', access)).status, 401);

    const beforeRevocation = 'Bearer ' + remote.status().accessCode;
    remote.rotateAccessCode();
    await pairings.revokeAll();
    assert.equal((await call('playback.getStatus', paired)).status, 401);
    assert.equal((await call('pairing.create', beforeRevocation, 'POST')).status, 401);
    const authorized = 'Pairing ' + await pairings.issue();
    assert.equal((await call('pairing.revoke', authorized, 'POST')).status, 204);
    assert.equal((await call('playback.getStatus', authorized)).status, 401);
    const expiring = 'Pairing ' + await pairings.issue();
    now += 91 * 24 * 60 * 60 * 1000;
    assert.equal((await call('playback.getStatus', expiring)).status, 401);
  });

  it('approves, rejects and expires one-time Client requests over the existing LAN API', async t => {
    if (!findLanNetwork()) return t.skip('No private IPv4 interface available');
    const folder = await mkdtemp(path.join(os.tmpdir(), 'twc-client-approval-'));
    let now = Date.now();
    const pairings = new LanPairings(() => path.join(folder, 'pairings.json'), () => now);
    const remote = new LanRemote({
      pairings, playback: async () => null, blocked: () => null, dashboard: async () => ({ spotify: 'connected' }),
      control: async () => null,
    }, 0);
    t.after(async () => { await remote.close(); await rm(folder, { recursive: true, force: true }); });
    await remote.configure(true);
    const origin = remote.status().url;
    assert.ok(origin, remote.status().error);
    const post = (route, key) => fetch(origin + '/api/pairing.' + route, {
      method: 'POST', headers: { Authorization: 'Request ' + key, 'X-TWC-Client': 'Front desk' },
    });
    const key = () => crypto.randomBytes(32).toString('base64url');
    const claim = async value => (await post('claim', value)).json();
    const start = async value => {
      const response = await post('request', value);
      assert.equal(response.status, 201);
      const code = await response.json();
      const { requests } = await pairings.management(true);
      assert.equal(requests.length, 1);
      assert.match(code.code, /^\d{6}$/);
      assert.equal(requests[0].code, code.code);
      assert.equal(code.expires, now + 120_000);
      return requests[0].id;
    };
    const approved = key();
    const id = await start(approved);
    assert.equal((await claim(approved)).status, 'pending');
    assert.equal(pairings.decide(id, true), true);
    assert.equal(pairings.decide(id, true), false);
    const claims = await Promise.all([claim(approved), claim(approved)]);
    assert.deepEqual(claims.map(item => item.status).sort(), ['approved', 'expired']);
    const { token } = claims.find(item => item.status === 'approved');
    const other = await pairings.issue();
    const status = credential => fetch(origin + '/api/playback.getStatus', { headers: { Authorization: 'Pairing ' + credential } });
    assert.equal((await status(token)).status, 200);
    const { clients } = await pairings.management(true);
    const client = clients.find(item => item.name === 'Front desk');
    assert.equal(client.online, true);
    assert.equal(client.address, new URL(origin).hostname);
    assert.equal(client.lastSeen, now);
    await pairings.revokeId(client.id);
    const revoked = await status(token);
    assert.equal(revoked.status, 401);
    assert.equal((await revoked.json()).revoked, true);
    assert.equal((await status(other)).status, 200);

    const rejected = key();
    assert.equal(pairings.decide(await start(rejected), false), true);
    assert.equal((await claim(rejected)).status, 'rejected');
    const expired = key();
    const expiredId = await start(expired);
    now += 120_001;
    assert.equal(pairings.decide(expiredId, true), false);
    assert.equal((await claim(expired)).status, 'expired');
  });

  it('uses the desktop icon-button classes and leaves Previous track unavailable remotely', async () => {
    const desktop = await readFile(new URL('./App.tsx', import.meta.url), 'utf8');
    const controls = [...remotePage.matchAll(/id="(remote-(?:previous|play-toggle|next))" class="([^"]+)"/g)];
    assert.deepEqual(controls.map(([, action, style]) => [action, style]), [
      ['remote-previous', 'icon-btn'], ['remote-play-toggle', 'play-toggle'], ['remote-next', 'icon-btn'],
    ]);
    assert.match(desktop, /className="icon-btn"\s+aria-label="Previous track"[\s\S]+?className="play-toggle"[\s\S]+?className="icon-btn"\s+aria-label="Next track"/);
    for (const icon of ['lucide-skip-back', 'lucide-play', 'lucide-pause', 'lucide-skip-forward'])
      assert.ok(remotePage.includes(icon));
    assert.match(remotePage, /id="remote-previous"[^>]+disabled>/);
    assert.doesNotMatch(remotePage, /<(?:span|button)[^>]*>\s*(?:Play|Pause|Previous track|Next track)\s*</i);
    assert.match(remotePage, /class="volume-control"[\s\S]+?lucide-volume2[\s\S]+?type="range" min="0" max="100"/);
    assert.doesNotMatch(remoteStyles, /[.]remote-playback[^}]*grid-template-columns/);
    assert.match(desktop, /<DashboardStatusUnit label="NEXT SCHEDULED ACTION"/);
    assert.match(remotePage, /<div class="status-unit"><label>NEXT SCHEDULED ACTION/);
    assert.equal((remotePage.match(/class="status-line"><span class="round-icon"/g) || []).length, 3);
    const badge = label => remotePage.split('<label>' + label + '</label>')[1].split('</svg>')[0];
    assert.match(badge('CURRENT STATUS'), /<span class="round-icon"><svg\b[^>]*fill="#F1F4FB"/);
    for (const label of ['PLAYBACK DEVICE', 'NEXT SCHEDULED ACTION']) {
      assert.match(badge(label), /<span class="round-icon" style="background-color:#F1F4FB"><svg\b[^>]*fill="none"/);
      assert.doesNotMatch(badge(label), /<svg\b[^>]*fill="#F1F4FB"/);
    }
  });

  it('renders authenticated remote data and locks browser controls during active audio', async () => {
    const nodes = new Map();
    const node = id => {
      if (!nodes.has(id)) nodes.set(id, {
        dataset: {},
        setAttribute(name, value) { this[name] = value; },
        addEventListener(event, callback) { this[event] = callback; },
      });
      return nodes.get(id);
    };
    const toggle = node('remote-play-toggle');
    const next = node('remote-next');
    const commands = [];
    let refresh;
    const status = {
      spotify: 'connected', available: true, playing: true, track: 'Track', device: 'PC 2', deviceActive: true,
      schedulerEnabled: true, defaultPlaylist: 'Default music', defaultPlaylistTracks: 42,
      todayPlaylist: { title: 'Today music', detail: 'No exception set' }, supportsVolume: true, volume: 45,
      timeZone: 'Asia/Manila', nextAction: { title: 'TUE 24/11/2026 @ 8:00 AM', description: 'Morning  |  end', name: 'Morning', at: '2026-11-24T00:00:00.000Z' },
    };
    runInNewContext(remoteScript, {
      document: { getElementById: node },
      AbortSignal,
      fetch: async (url, options) => {
        if (options.method === 'POST') {
          const [action, query] = url.split('.').at(-1).split('?');
          commands.push(action);
          if (action === 'volume') status.volume = Number(new URLSearchParams(query).get('percent'));
          else if (action !== 'next') status.playing = action === 'play';
        }
        return { ok: true, json: async () => ({ status }) };
      },
      setInterval: callback => { refresh = callback; },
    });
    const drawn = () => new Promise(resolve => setImmediate(resolve));
    assert.equal(node('dashboard').hidden, true);
    node('code').value = 'access code';
    node('pair').submit({ preventDefault() {} });
    await drawn();
    assert.equal(node('dashboard').hidden, false);
    assert.equal(node('device').textContent, 'PC 2');
    assert.equal(node('default-playlist').textContent, 'Default music');
    assert.equal(node('today-playlist').textContent, 'Today music');
    assert.equal(node('today-playlist-detail').textContent, 'No exception set');
    status.todayPlaylist = { title: 'Jzl', detail: 'Date exception · Replacement playlist' };
    refresh();
    await drawn();
    assert.equal(node('today-playlist').textContent, 'Jzl');
    assert.match(node('today-playlist-detail').textContent, /Date exception/);
    status.todayPlaylist = { title: 'Today music', detail: 'No exception set' };
    refresh();
    await drawn();
    assert.equal(node('today-playlist').textContent, 'Today music');
    assert.equal(node('today-playlist-detail').textContent, 'No exception set');
    assert.equal(node('default-playlist-detail').textContent, '42 tracks');
    assert.equal(node('schedule-action').textContent, status.nextAction.title);
    assert.equal(node('schedule-time').textContent, status.nextAction.description);
    status.upcomingActions = [
      { title: 'TUE 24/11/2026 @ 8:00 AM', description: 'Opening  |  Play announcement', recurrence: 'Tue' },
      { title: 'TUE 24/11/2026 @ 9:00 AM', description: 'Offers  |  Play advertisement', recurrence: 'Tue, Thu' },
    ];
    refresh();
    await drawn();
    assert.equal(node('schedule-time').textContent, status.upcomingActions[0].description);
    assert.equal(node('schedule-details').textContent, 'Tue  |  Asia/Manila');
    assert.equal(nodes.has('schedule-action-2'), false);
    status.upcomingActions = [];
    refresh();
    await drawn();
    assert.equal(node('schedule-action').textContent, 'No upcoming scheduled action');
    assert.equal(node('schedule-details').hidden, true);
    assert.equal(toggle.disabled, false);
    assert.equal(toggle['aria-label'], 'Pause');
    assert.equal(node('remote-pause-icon').hidden, false);
    status.advertisement = true;
    status.blocked = 'Advertisement playing. Spotify controls are temporarily disabled.';
    refresh();
    await drawn();
    assert.equal(node('playback-lock').textContent, status.blocked);
    assert.equal(node('playback-lock').hidden, false);
    assert.ok(toggle.disabled && next.disabled);
    assert.equal(node('spotify-volume').disabled, true);
    status.advertisement = false;
    status.announcement = true;
    status.blocked = 'Announcement playing. Spotify controls are temporarily disabled.';
    refresh();
    await drawn();
    assert.ok(toggle.disabled && next.disabled);
    status.announcement = false;
    status.blocked = null;
    refresh();
    await drawn();
    assert.equal(node('playback-lock').hidden, true);
    for (const [button, label] of [[toggle, 'Pause'], [toggle, 'Play'], [next, undefined]]) {
      assert.equal(button.disabled, false);
      if (label) assert.equal(toggle['aria-label'], label);
      button.click();
      await drawn();
    }
    assert.equal(node('remote-previous').click, undefined);
    assert.deepEqual(commands, ['pause', 'play', 'next']);
    const slider = node('spotify-volume');
    assert.equal(slider.disabled, false);
    assert.equal(slider.value, '45');
    for (const [value, event] of [['70', 'pointerup'], ['25', 'keyup']]) {
      slider.value = value;
      slider.input();
      slider[event]();
      await drawn();
      assert.equal(node('spotify-volume-value').textContent, value + '%');
    }
    assert.deepEqual(commands.slice(-2), ['volume', 'volume']);
    status.volume = 0;
    refresh();
    await drawn();
    assert.equal(slider.value, '0');
    assert.equal(node('spotify-volume-value').textContent, '0%');
    node('disconnect').click();
    assert.equal(node('dashboard').hidden, true);
  });

  it('projects scheduled boundaries and playlist exceptions in Client local time', () => {
    const now = new Date(2026, 10, 24, 10, 0);
    const store = {
      settings: { schedulerEnabled: true, defaultPlaylist: 'default' },
      schedules: [
        { id: 'start', name: 'Morning music', enabled: true, days: ['Tue'], start: '09:00', end: '11:00', playlistId: 'default' },
        { id: 'skip', name: 'Afternoon music', enabled: true, days: ['Tue'], start: '13:00', end: '15:00', playlistId: 'skip' },
      ],
      exceptions: [
        { date: '2026-11-24', scheduleId: 'start', type: 'replace', playlistId: 'replacement' },
        { date: '2026-11-24', scheduleId: 'skip', type: 'skip' },
      ],
      playlists: [{ id: 'default', name: 'Default music' }, { id: 'replacement', name: 'Special music' }, { id: 'skip', name: 'Skipped music' }],
      announcements: [{ id: 'announcement', enabled: true }],
      announcementSchedules: [
        { name: 'Store announcement', enabled: true, date: '2026-11-24', time: '10:15', announcementId: 'announcement' },
      ],
      advertisements: [{ id: 'advertisement', enabled: true }],
      advertisementSchedules: [
        { id: 'random', type: 'random', name: 'Store advertisement', enabled: true, days: ['Tue'], start: '09:00', end: '11:00', advertisementIds: ['advertisement'] },
      ],
    };
    const summary = remoteScheduleSummary(store, now);
    assert.deepEqual(summary.nextAction, {
      title: 'TUE 24/11/2026 @ 10:15 AM', description: 'Store announcement  |  Play announcement',
      name: 'Store announcement', at: new Date(2026, 10, 24, 10, 15).toISOString(),
      recurrence: 'Specific date', timeZone: 'Asia/Singapore',
    });
    assert.equal(summary.defaultPlaylist, 'Default music');
    assert.deepEqual(summary.todayPlaylists, ['Default music']);
    assert.deepEqual(remoteScheduleSummary({ ...store, settings: { schedulerEnabled: true } }, now).todayPlaylists, ['Special music']);
    store.settings.defaultPlaylist = 'replacement';
    store.exceptions = [];
    const changed = remoteScheduleSummary(store, now);
    assert.equal(changed.defaultPlaylist, 'Special music');
    assert.deepEqual(changed.todayPlaylists, ['Special music']);
    assert.match(remotePlaybackBlock({ announcement: true, advertisement: true, blocked: true }, false), /Announcement and advertisement/);
  });

  it('matches saved exceptions at midnight in the Scheduler timezone independently of the default playlist', () => {
    const store = {
      settings: { timezone: 'Asia/Manila', defaultPlaylist: 'default' },
      schedules: [],
      exceptions: [{ date: '2026-11-27', type: 'replace', playlistId: 'replacement', playlistName: 'Old title' }],
      playlists: [{ id: 'default', name: 'Punk rock' }, { id: 'replacement', name: 'Jzl' }],
    };
    const summaryAt = timestamp => remoteScheduleSummary(store, new Date(timestamp));
    assert.deepEqual(summaryAt('2026-11-26T15:59:59Z').todayExceptions, []);
    const midnight = summaryAt('2026-11-26T16:00:00Z');
    assert.equal(midnight.timeZone, 'Asia/Manila');
    assert.deepEqual(midnight.todayExceptions, [{ type: 'replace', playlistName: 'Jzl', label: '' }]);
    assert.equal(midnight.defaultPlaylist, 'Punk rock');
    assert.deepEqual(midnight.todayPlaylist, { title: 'Jzl', detail: 'Date exception · Replacement playlist' });
    assert.deepEqual(summaryAt('2026-11-27T16:00:00Z').todayExceptions, []);
  });

  it('uses the Scheduler display for starts, ends, recurring dates and no action in the host timezone', () => {
    const cases = [
      { now: [2026, 10, 26, 8], title: 'THU 26/11/2026 @ 9:00 AM', description: 'Opening  |  Start Spotify' },
      { now: [2026, 10, 26, 16], title: 'THU 26/11/2026 @ 5:00 PM', description: 'Opening  |  Pause Spotify' },
      { now: [2026, 10, 27, 0], title: 'FRI 27/11/2026 @ 1:00 AM', description: 'Overnight  |  Pause Spotify' },
      { now: [2026, 10, 27, 2], title: 'FRI 27/11/2026 @ 9:00 AM', description: 'Opening  |  Start Spotify' },
    ];
    const schedules = [
      { id: 'overnight', name: 'Overnight', days: ['Thu'], start: '22:00', end: '01:00', enabled: true },
      { id: 'opening', name: 'Opening', days: [], date: '2026-11-26', repeat: 'daily', start: '09:00', end: '17:00', enabled: true },
    ];
    const script = `
      import assert from 'node:assert/strict';
      import { dashboardNextAction } from ${JSON.stringify(new URL('./schedule.mjs', import.meta.url).href)};
      import { remoteScheduleSummary } from ${JSON.stringify(new URL('../dist-electron/lan-remote-dashboard.js', import.meta.url).href)};
      const schedules = ${JSON.stringify(schedules)};
      const store = { settings: { schedulerEnabled: true }, schedules, exceptions: [], playlists: [] };
      for (const { now, title, description } of ${JSON.stringify(cases)}) {
        const local = new Date(...now);
        const summary = remoteScheduleSummary(store, local);
        assert.equal(summary.timeZone, process.env.TZ);
        assert.deepEqual(summary.nextAction, dashboardNextAction(store.settings, schedules, [], local));
        assert.equal(summary.nextAction.title, title);
        assert.equal(summary.nextAction.description, description);
      }
      assert.equal(remoteScheduleSummary({ ...store, schedules: [] }).nextAction.title, 'No upcoming scheduled action');
      assert.equal(remoteScheduleSummary({ ...store, settings: { schedulerEnabled: false } }).nextAction.title, 'Scheduler disabled');
    `;
    for (const TZ of ['Asia/Manila', 'America/Los_Angeles'])
      execFileSync(process.execPath, ['--input-type=module', '--eval', script], { env: { ...process.env, TZ } });
  });

  it('only allows private peers on the listening interface subnet', () => {
    const network = { address: '192.168.1.10', netmask: '255.255.255.0' };
    assert.equal(isLanPeer('192.168.1.20', network), true);
    assert.equal(isLanPeer('192.168.2.20', network), false);
    assert.equal(isLanPeer('127.0.0.1', network), false);
    assert.equal(isLanPeer('8.8.8.8', network), false);
  });

  it('prefers Ethernet on a multihomed server and accepts Wi-Fi clients on its subnet', () => {
    const ipv4 = (address, internal = false) => ({ address, internal, family: 'IPv4', netmask: '255.255.255.0' });
    const wired = ipv4('192.168.1.10');
    const network = findLanNetwork({
      'vEthernet (Default Switch)': [ipv4('172.16.1.4')],
      'Wi-Fi': [ipv4('192.168.2.5')],
      Ethernet: [wired],
      Loopback: [ipv4('127.0.0.1', true)],
    });
    assert.equal(network, wired);
    assert.equal(isLanPeer('192.168.1.42', network), true);
  });

  it('serves the restricted browser remote and revokes access when disabled', async t => {
    if (!findLanNetwork()) return t.skip('No private IPv4 interface available');
    const commands = [];
    let blocked = null;
    let playing = false;
    let volume = 45;
    let playbackReads = 0;
    const dashboard = {
      spotify: 'connected', announcement: false, advertisement: false, schedulerEnabled: true, quiet: false,
      timeZone: 'Asia/Manila', nextAction: { title: 'TUE 24/11/2026 @ 8:00 AM', description: 'Morning  |  start', name: 'Morning', at: '2026-11-24T00:00:00.000Z' },
      defaultPlaylist: 'Default music', defaultPlaylistTracks: 42, todayPlaylists: ['Special music'],
    };
    const playback = () => ({
      is_playing: playing,
      activeDeviceName: 'PC 2',
      device: { is_usable: true, supports_volume: true, volume_percent: volume, name: 'PC 2', id: 'private-device-id' },
      item: { name: 'Track', artists: [{ name: 'Artist' }] },
      refresh_token: 'private-test-value',
    });
    const remote = new LanRemote({
      theme: { stylesheet: path.resolve('src/style.css'), assetDirectory: path.resolve('assets') },
      brandLogo: async () => ({ bytes: Buffer.from('test logo bytes'), mime: 'image/png' }),
      playback: async () => { playbackReads++; return playback(); },
      blocked: () => blocked,
      dashboard: async () => ({ ...dashboard, blocked, privateSetting: 'not public' }),
      control: async (action, value) => {
        commands.push(action);
        if (action === 'volume') volume = value;
        else if (action !== 'next') playing = action === 'play';
        return playback();
      },
    }, 0);
    t.after(() => remote.close());
    assert.equal(remote.status().enabled, false);
    await remote.configure(true);
    const { online, url, accessCode } = remote.status();
    assert.equal(online, true, remote.status().error);
    assert.equal(accessCode.length, 43);
    const request = (route, options = {}) => fetch(url + route, options);
    const headers = { Authorization: 'Bearer ' + accessCode };
    const getStatus = () => request('/api/playback.getStatus', { headers });
    const command = (action, opts = {}) => request('/api/playback.' + action, { method: 'POST', headers, ...opts });

    const page = await request('/');
    assert.equal(page.status, 200);
    const html = await page.text();
    for (const heading of ['CURRENT STATUS', 'PLAYBACK DEVICE', 'NEXT SCHEDULED ACTION', 'DEFAULT PLAYLIST', 'TODAY&#x27;S PLAYLIST / EXCEPTION'])
      assert.ok(html.includes(heading));
    assert.match(page.headers.get('content-security-policy'), /frame-ancestors 'none'/);
    assert.match(html, /class="status-card"/);
    assert.match(html, /class="playlist-row"/);
    const theme = await request('/dashboard-theme.css');
    assert.equal(theme.status, 200);
    assert.match(await theme.text(), /url\("\/fonts\/Poppins-Regular\.ttf"\)/);
    assert.equal((await request('/fonts/Poppins-Regular.ttf')).headers.get('content-type'), 'font/ttf');
    assert.equal((await request('/client-modal.css')).headers.get('content-type'), 'text/css; charset=utf-8');
    assert.equal((await request('/branding/twc-stafford-logo.png')).status, 200);
    assert.equal((await request('/brand-logo')).status, 401);
    assert.equal((await request('/brand-logo', { headers })).headers.get('content-type'), 'image/png');
    assert.equal((await request('/index.html')).status, 404);
    assert.equal((await request('/remote.js')).status, 200);
    assert.equal((await request('/api/playback.getStatus')).status, 401);
    assert.equal((await command('play', { headers: { Authorization: 'Bearer invalid' } })).status, 401);
    assert.equal((await command('play', { headers: { ...headers, Origin: 'http://example.com' } })).status, 403);
    assert.equal((await command('play', { headers: { ...headers, 'X-Forwarded-For': '8.8.8.8' } })).status, 403);
    assert.equal((await command('play', { body: 'unexpected' })).status, 400);
    assert.equal((await command('previous')).status, 404);
    assert.equal((await request('/api/settings', { headers })).status, 404);
    assert.equal((await request('/api/schedules', { method: 'POST', headers })).status, 404);
    assert.equal((await request('/api/playlists', { method: 'POST', headers })).status, 404);
    assert.deepEqual(await (await getStatus()).json(), { status: { ...dashboard, available: true, playing: false, playbackLabel: 'No playlist playing', track: 'Track  |  Artist', device: 'PC 2', deviceActive: true, volume: 45, supportsVolume: true, blocked: null } });
    dashboard.todayPlaylists = ['Updated playlist'];
    dashboard.nextAction.description = 'Morning  |  end';
    const updated = (await (await getStatus()).json()).status;
    assert.deepEqual(updated.todayPlaylists, ['Updated playlist']);
    assert.equal(updated.nextAction.description, 'Morning  |  end');
    assert.equal(playbackReads, 1);
    assert.deepEqual(commands, []);

    assert.equal((await command('play')).status, 200);
    assert.equal((await command('next')).status, 200);
    for (const reason of ['Announcement playing', 'Advertisement playing', 'Quiet Hours']) {
      blocked = reason;
      dashboard.announcement = reason === 'Announcement playing';
      dashboard.advertisement = reason === 'Advertisement playing';
      const status = (await (await getStatus()).json()).status;
      assert.equal(status.blocked, reason);
      assert.equal(status.announcement, dashboard.announcement);
      assert.equal(status.advertisement, dashboard.advertisement);
      assert.equal((await command('pause')).status, 409);
      assert.equal((await command('volume?percent=40')).status, 409);
    }
    blocked = null;
    assert.equal((await command('pause')).status, 200);
    assert.deepEqual(commands, ['play', 'next', 'pause']);
    assert.equal((await command('volume?percent=101')).status, 400);
    assert.equal((await command('volume?percent=8.5')).status, 400);
    assert.equal((await command('volume?percent=40', { headers: {} })).status, 401);
    for (const percent of [100, 0]) {
      const response = await command('volume?percent=' + percent);
      assert.equal(response.status, 200);
      assert.equal((await response.json()).status.volume, percent);
      assert.equal(volume, percent);
    }
    volume = 30;
    remote.updatePlayback(playback());
    assert.equal((await (await getStatus()).json()).status.volume, 30);

    let limited = false;
    for (let count = 0; count < 65 && !limited; count++)
      limited = (await request('/api/playback.getStatus')).status === 429;
    assert.equal(limited, true);
    await remote.configure(false);
    assert.equal(remote.status().online, false);
    await assert.rejects(request('/'));
    await remote.configure(true);
    assert.equal(remote.status().online, true);
    assert.notEqual(remote.status().accessCode, accessCode);
    const revoked = await fetch(remote.status().url + '/api/playback.getStatus', { headers });
    assert.equal(revoked.status, 401);
    assert.deepEqual(commands, ['play', 'next', 'pause', 'volume', 'volume']);
  });
});
import { announcementEventsAt, unexpiredAnnouncementEvents, announcementWindowActive, validateAnnouncementSchedule, saveAnnouncementSchedule, removeAnnouncementSchedule, setAnnouncementScheduleEnabled, upcomingAnnouncementOccurrences } from './announcement-scheduler.mjs';
import { validateAdvertisementSchedule, normalizeAdvertisementSchedule, saveAdvertisementSchedule, removeAdvertisementSchedule, setAdvertisementScheduleEnabled } from '../dist-electron/advertisement-schedule.js';
import { AnnouncementService } from '../dist-electron/announcement-service.js';
import { BackupService } from '../dist-electron/backup-service.js';
import { classifySpotifyHealth, shouldRecoverUnexpectedStop } from '../dist-electron/spotify-monitor.js';
import { isApprovedExternalUrl, isTrustedIpcRequest, redactSecrets } from '../dist-electron/security-utils.js';

describe('encrypted application backups', () => {
  const audioId = '11111111-1111-4111-8111-111111111111';
  const setup = async (availableSpace = undefined) => {
    const base = await mkdtemp(path.join(os.tmpdir(), 'twc-backup-test-'));
    const userData = path.join(base, 'user-data'), destination = path.join(base, 'backups');
    await mkdir(userData, { recursive: true }); await mkdir(destination, { recursive: true });
    const saved = { settings: { pharmacyName: 'TWC Test', spotifyClientId: 'public-client-id' }, schedules: [{ id: 'schedule-1' }], exceptions: [], playlists: [], logs: [{ message: 'should not enter the backup' }], announcements: [{ id: audioId, file: `${audioId}.mp3`, enabled: true }], announcementSchedules: [{ id: 'announcement-schedule' }], advertisements: [], advertisementSchedules: [] };
    await writeFile(path.join(userData, 'scheduler-data.json'), JSON.stringify(saved));
    await writeFile(path.join(userData, 'scheduler-runs.json'), JSON.stringify({ events: { occurrence: { status: 'completed' } } }));
    await writeFile(path.join(userData, 'announcement-runs.json'), JSON.stringify({ runs: [{ status: 'completed' }] }));
    await mkdir(path.join(userData, 'announcements')); await writeFile(path.join(userData, 'announcements', `${audioId}.mp3`), Buffer.from('announcement audio sample'));
    await mkdir(path.join(userData, 'branding')); await writeFile(path.join(userData, 'branding', `${audioId}.png`), Buffer.from('branding image sample'));
    await writeFile(path.join(userData, 'spotify-token.bin'), Buffer.from('encrypted-token-fixture'));
    const master = Buffer.alloc(32, 0x5a);
    const protectKey = key => { const iv = crypto.randomBytes(12), cipher = crypto.createCipheriv('aes-256-gcm', master, iv), ciphertext = Buffer.concat([cipher.update(key), cipher.final()]); return Buffer.concat([iv, cipher.getAuthTag(), ciphertext]); };
    const unprotectKey = wrapped => { const decipher = crypto.createDecipheriv('aes-256-gcm', master, wrapped.subarray(0, 12)); decipher.setAuthTag(wrapped.subarray(12, 28)); return Buffer.concat([decipher.update(wrapped.subarray(28)), decipher.final()]); };
    const encodeArchive = plain => { const key = crypto.randomBytes(32), wrapped = protectKey(key), iv = crypto.randomBytes(12), cipher = crypto.createCipheriv('aes-256-gcm', key, iv), encrypted = Buffer.concat([cipher.update(plain), cipher.final()]), header = Buffer.concat([Buffer.from('TWCSBKP1'), Buffer.alloc(4), wrapped, iv, cipher.getAuthTag()]); header.writeUInt32BE(wrapped.length, 8); return Buffer.concat([header, encrypted]); };
    const createService = () => new BackupService({ userData, defaultDirectory: destination, configFile: path.join(userData, 'backup-settings.json'), appVersion: 'test-1.0', protectKey, unprotectKey,
      ...(availableSpace === undefined ? {} : { availableSpace: async () => availableSpace }),
      getOverrides: async () => { const value = JSON.parse(await readFile(path.join(userData, 'scheduler-data.json'), 'utf8')); return { 'scheduler-data.json': Buffer.from(JSON.stringify({ ...value, logs: [] })) }; },
      validateSnapshot: (bytes, paths) => { const value = JSON.parse(bytes.toString()); for (const item of value.announcements || []) if (!paths.includes(`announcements/${item.file}`)) throw new Error('A referenced announcement audio file is missing.'); },
      validateSecurityState: files => {
        const pairings = files['lan-remote-pairings.json'] ? JSON.parse(files['lan-remote-pairings.json']) : [];
        const certs = files['scheduler-certificates.json'] ? JSON.parse(files['scheduler-certificates.json']) : null;
        const assignments = files['client-assignments.json'] ? JSON.parse(files['client-assignments.json']) : {};
        assert.equal(!!files['scheduler-certificates.initialized'], !!certs);
        const ids = new Set(Array.isArray(pairings) ? pairings.map(entry => entry.hash) : (pairings.devices || []).map(entry => entry.deviceId));
        for (const cert of certs?.clients || []) assert.ok(ids.has(cert.deviceId), 'certificate must reference a backed up pairing');
        for (const id of Object.keys(assignments)) assert.ok(ids.has(id), 'assignment must reference a backed up pairing');
        const store = files['scheduler-data.json'] ? JSON.parse(files['scheduler-data.json']) : null;
        for (const id of store?.settings?.systemAudioTargets || []) assert.ok(ids.has(id), 'system audio target must reference a backed up pairing');
      },
      validateCurrentSecurityState: files => {
        assert.ok(files['scheduler-data.json'], 'current settings must be available');
        assert.ok(files['scheduler-certificates.json'], 'current certificate state must be available');
        assert.ok(files['scheduler-certificates.initialized'], 'current CA recovery marker must be available');
      },
      validateStore: bytes => { const parsed = JSON.parse(bytes.toString()); assert.ok(Array.isArray(parsed.schedules)); }, log: async () => {} });
    return { base, userData, destination, saved, service: createService(), createService, encodeArchive };
  };
  const makeArchive = async (ctx, version, entries, name = `fixture-v${version}.twcbak`) => {
    const files = Object.entries(entries).map(([filePath, value]) => ({ path: filePath, present: value !== null, size: value?.length || 0,
      sha256: value === null ? null : crypto.createHash('sha256').update(value).digest('hex') }));
    const manifest = Buffer.from(JSON.stringify({ formatVersion: version, appVersion: `fixture-${version}`, createdAt: new Date().toISOString(), files }));
    const length = Buffer.alloc(4); length.writeUInt32BE(manifest.length);
    const plain = Buffer.concat([length, manifest, ...Object.values(entries).filter(Boolean)]);
    const archive = path.join(ctx.base, name); await writeFile(archive, ctx.encodeArchive(plain)); return archive;
  };
  const legacyArchive = async (ctx, data = ctx.saved, extra = {}) => {
    const oldSingletons = ['scheduler-data.json', 'scheduler-runs.json', 'announcement-runs.json', 'quiet-playback-state.json', 'spotify-token.bin', 'google-business-token.bin', 'google-desktop-client.bin'];
    const entries = {};
    for (const name of oldSingletons) {
      if (name === 'scheduler-data.json') entries[name] = Buffer.from(JSON.stringify(data));
      else if (extra[name] !== undefined) entries[name] = extra[name];
      else {
        try { entries[name] = await readFile(path.join(ctx.userData, name)); } catch (error) { if (error.code !== 'ENOENT') throw error; entries[name] = null; }
      }
    }
    for (const directory of ['announcements', 'advertisements', 'branding']) {
      let names = []; try { names = await readdir(path.join(ctx.userData, directory)); } catch {}
      for (const name of names) entries[`${directory}/${name}`] = await readFile(path.join(ctx.userData, directory, name));
    }
    return makeArchive(ctx, 1, { ...entries, ...extra });
  };
  const setSecurityState = async (ctx, deviceId, name = 'Current') => {
    const pairing = [{ hash: deviceId, expires: Date.now() + 86_400_000, name }];
    const certificates = { schemaVersion: 1, ca: { certificatePem: 'CA CERTIFICATE', encryptedPrivateKey: 'encrypted' }, server: { certificatePem: 'SERVER CERTIFICATE', encryptedPrivateKey: 'encrypted', identities: [], createdAt: new Date().toISOString() }, clients: [{ deviceId, fingerprint: 'a'.repeat(64), certificatePem: 'CLIENT CERTIFICATE', serialNumber: '1', notBefore: new Date().toISOString(), notAfter: new Date(Date.now() + 86_400_000).toISOString(), status: 'active', createdAt: new Date().toISOString(), lastRenewalAt: null, revokedAt: null }] };
    await writeFile(path.join(ctx.userData, 'lan-remote-pairings.json'), JSON.stringify(pairing));
    await writeFile(path.join(ctx.userData, 'scheduler-certificates.json'), JSON.stringify(certificates));
    await writeFile(path.join(ctx.userData, 'scheduler-certificates.initialized'), 'initialized');
    await writeFile(path.join(ctx.userData, 'client-assignments.json'), JSON.stringify({ [deviceId]: { announcements: [], advertisements: [] } }));
    return { pairing, certificates };
  };
  it('creates a unique encrypted backup with settings, ledgers, audio, and branding but excludes application logs', async () => {
    const ctx = await setup();
    try {
      const result = await ctx.service.createBackup('manual', { force: true });
      const archive = await readFile(result.file);
      assert.match(result.file, /TWC-Scheduler-backup-.*\.twcbak$/);
      assert.equal(archive.subarray(0, 8).toString(), 'TWCSBKP1');
      assert.equal(archive.includes(Buffer.from('should not enter the backup')), false);
      assert.equal(archive.includes(Buffer.from('announcement audio sample')), false);
      assert.equal(archive.includes(Buffer.from('encrypted-token-fixture')), false);
      const preview = await ctx.service.selectRestoreFile(async () => result.file);
      assert.equal(preview.appVersion, 'test-1.0');
      assert.ok(preview.categories.includes('Announcement audio'));
      assert.ok(preview.categories.includes('Scheduler and announcement history'));
    } finally { await ctx.service.stop(); await rm(ctx.base, { recursive: true, force: true }); }
  });
  it('backs up encrypted Scheduler certificate state together with its recovery marker', async () => {
    const ctx = await setup();
    try {
      const before = await ctx.service.createBackup('manual', { force: true });
      const beforePreview = await ctx.service.selectRestoreFile(async () => before.file);
      await writeFile(path.join(ctx.userData, 'scheduler-certificates.json'), JSON.stringify({ encryptedKey: 'safeStorage ciphertext only' }));
      await writeFile(path.join(ctx.userData, 'scheduler-certificates.initialized'), 'initialized');
      const after = await ctx.service.createBackup('manual', { force: true });
      const afterPreview = await ctx.service.selectRestoreFile(async () => after.file);
      assert.equal(afterPreview.fileCount, beforePreview.fileCount + 2);
    } finally { await ctx.service.stop(); await rm(ctx.base, { recursive: true, force: true }); }
  });
  it('restores a complete format-2 archive as one security-state snapshot', async () => {
    const ctx = await setup(), oldId = 'a'.repeat(64), newId = 'b'.repeat(64);
    try {
      await setSecurityState(ctx, oldId, 'Backup device');
      const current = JSON.parse(await readFile(path.join(ctx.userData, 'scheduler-data.json'), 'utf8'));
      current.settings.systemAudioTargets = [oldId];
      await writeFile(path.join(ctx.userData, 'scheduler-data.json'), JSON.stringify(current));
      const backup = await ctx.service.createBackup('manual', { force: true });
      await setSecurityState(ctx, newId, 'Replacement device');
      const changed = JSON.parse(await readFile(path.join(ctx.userData, 'scheduler-data.json'), 'utf8'));
      changed.settings.pharmacyName = 'Changed'; changed.settings.systemAudioTargets = [newId];
      await writeFile(path.join(ctx.userData, 'scheduler-data.json'), JSON.stringify(changed));
      const selected = await ctx.service.selectRestoreFile(async () => backup.file);
      assert.equal(selected.restoreKind, 'complete');
      await ctx.service.restore(selected.token);
      assert.deepEqual(JSON.parse(await readFile(path.join(ctx.userData, 'lan-remote-pairings.json'), 'utf8')).map(item => item.hash), [oldId]);
      assert.deepEqual(Object.keys(JSON.parse(await readFile(path.join(ctx.userData, 'client-assignments.json'), 'utf8'))), [oldId]);
      assert.deepEqual(JSON.parse(await readFile(path.join(ctx.userData, 'scheduler-data.json'), 'utf8')).settings.systemAudioTargets, [oldId]);
    } finally { await ctx.service.stop(); await rm(ctx.base, { recursive: true, force: true }); }
  });
  it('keeps later device revocations monotonic when restoring an older complete backup', async () => {
    const ctx = await setup(), deviceId = 'e'.repeat(64);
    try {
      await setSecurityState(ctx, deviceId, 'Revoked after backup');
      const backup = await ctx.service.createBackup('manual', { force: true });
      const pairing = JSON.parse(await readFile(path.join(ctx.userData, 'lan-remote-pairings.json'), 'utf8'));
      pairing[0].revoked = true;
      await writeFile(path.join(ctx.userData, 'lan-remote-pairings.json'), JSON.stringify(pairing));
      const certificates = JSON.parse(await readFile(path.join(ctx.userData, 'scheduler-certificates.json'), 'utf8'));
      certificates.clients[0].status = 'revoked'; certificates.clients[0].revokedAt = new Date().toISOString();
      await writeFile(path.join(ctx.userData, 'scheduler-certificates.json'), JSON.stringify(certificates));
      const journal = { schemaVersion: 1, records: [{ operationId: crypto.randomBytes(16).toString('hex'), deviceId,
        kind: 'admin-revocation', retrySecretHash: null, state: 'committed', createdAt: Date.now(), committedAt: Date.now() }] };
      await writeFile(path.join(ctx.userData, 'device-revocation-journal.json'), JSON.stringify(journal));
      const selected = await ctx.service.selectRestoreFile(async () => backup.file);
      await ctx.service.restore(selected.token);
      assert.equal(JSON.parse(await readFile(path.join(ctx.userData, 'lan-remote-pairings.json'), 'utf8'))[0].revoked, true);
      assert.equal(JSON.parse(await readFile(path.join(ctx.userData, 'scheduler-certificates.json'), 'utf8')).clients[0].status, 'revoked');
      assert.deepEqual(JSON.parse(await readFile(path.join(ctx.userData, 'device-revocation-journal.json'), 'utf8')), journal);
      assert.deepEqual(Object.keys(JSON.parse(await readFile(path.join(ctx.userData, 'client-assignments.json'), 'utf8'))), [deviceId]);
    } finally { await ctx.service.stop(); await rm(ctx.base, { recursive: true, force: true }); }
  });
  it('creates and restores a complete backup with migrated stable Device IDs and separate authorization hashes', async () => {
    const ctx = await setup(), oldId = 'a'.repeat(64), newId = 'b'.repeat(64), tokenHash = 'c'.repeat(64);
    try {
      await setSecurityState(ctx, oldId, 'Stable Client');
      const savedData = JSON.parse(await readFile(path.join(ctx.userData, 'scheduler-data.json'), 'utf8'));
      savedData.settings.systemAudioTargets = [oldId];
      await writeFile(path.join(ctx.userData, 'scheduler-data.json'), JSON.stringify(savedData));
      await writeFile(path.join(ctx.userData, 'lan-remote-pairings.json'), JSON.stringify({ schemaVersion: 2,
        devices: [{ deviceId: oldId, name: 'Stable Client' }],
        authorizations: [{ tokenHash, deviceId: oldId, expires: Date.now() + 100_000, revoked: false }] }));
      const backup = await ctx.service.createBackup('manual', { force: true });
      await setSecurityState(ctx, newId, 'Other Client');
      await writeFile(path.join(ctx.userData, 'lan-remote-pairings.json'), JSON.stringify({ schemaVersion: 2,
        devices: [{ deviceId: newId, name: 'Other Client' }],
        authorizations: [{ tokenHash: 'd'.repeat(64), deviceId: newId, expires: Date.now() + 100_000, revoked: false }] }));
      const changedData = JSON.parse(await readFile(path.join(ctx.userData, 'scheduler-data.json'), 'utf8'));
      changedData.settings.systemAudioTargets = [newId];
      await writeFile(path.join(ctx.userData, 'scheduler-data.json'), JSON.stringify(changedData));
      const selected = await ctx.service.selectRestoreFile(async () => backup.file);
      assert.equal(selected.restoreKind, 'complete');
      await ctx.service.restore(selected.token);
      const restored = JSON.parse(await readFile(path.join(ctx.userData, 'lan-remote-pairings.json'), 'utf8'));
      assert.deepEqual(restored.devices.map(item => item.deviceId), [oldId]);
      assert.deepEqual(restored.authorizations.map(item => [item.tokenHash, item.deviceId]), [[tokenHash, oldId]]);
      assert.deepEqual(Object.keys(JSON.parse(await readFile(path.join(ctx.userData, 'client-assignments.json'), 'utf8'))), [oldId]);
      assert.deepEqual(JSON.parse(await readFile(path.join(ctx.userData, 'scheduler-data.json'), 'utf8')).settings.systemAudioTargets, [oldId]);
    } finally { await ctx.service.stop(); await rm(ctx.base, { recursive: true, force: true }); }
  });
  it('restores a v1 legacy archive while preserving validated current security and system-audio targets', async () => {
    const ctx = await setup(), deviceId = 'c'.repeat(64);
    try {
      await setSecurityState(ctx, deviceId);
      const current = JSON.parse(await readFile(path.join(ctx.userData, 'scheduler-data.json'), 'utf8'));
      current.settings.systemAudioEnabled = true; current.settings.systemAudioTargets = [deviceId];
      await writeFile(path.join(ctx.userData, 'scheduler-data.json'), JSON.stringify(current));
      const archiveData = { ...ctx.saved, settings: { pharmacyName: 'Legacy restore', systemAudioEnabled: false, systemAudioTargets: [] } };
      const archive = await legacyArchive(ctx, archiveData);
      const selected = await ctx.service.selectRestoreFile(async () => archive);
      assert.equal(selected.restoreKind, 'legacy-application-data');
      const result = await ctx.service.restore(selected.token);
      assert.equal(result.restoreKind, 'legacy-application-data');
      const restored = JSON.parse(await readFile(path.join(ctx.userData, 'scheduler-data.json'), 'utf8'));
      assert.equal(restored.settings.pharmacyName, 'Legacy restore');
      assert.equal(restored.settings.systemAudioEnabled, true);
      assert.deepEqual(restored.settings.systemAudioTargets, [deviceId]);
      assert.equal(JSON.parse(await readFile(path.join(ctx.userData, 'lan-remote-pairings.json'), 'utf8'))[0].hash, deviceId);
      assert.equal(JSON.parse(await readFile(path.join(ctx.userData, 'lan-remote-pairings.json'), 'utf8'))[0].name, 'Current');
      assert.equal(JSON.parse(await readFile(path.join(ctx.userData, 'scheduler-certificates.json'), 'utf8')).clients[0].deviceId, deviceId);
      assert.ok(JSON.parse(await readFile(path.join(ctx.userData, 'client-assignments.json'), 'utf8'))[deviceId]);
    } finally { await ctx.service.stop(); await rm(ctx.base, { recursive: true, force: true }); }
  });
  it('rejects v1 archives carrying only certificate state as mixed-generation', async () => {
    const ctx = await setup();
    try {
      const archive = await legacyArchive(ctx, ctx.saved, { 'scheduler-certificates.json': Buffer.from('{"schemaVersion":1,"clients":[]}') });
      await assert.rejects(ctx.service.selectRestoreFile(async () => archive), /mixes legacy application data with security-state/i);
    } finally { await ctx.service.stop(); await rm(ctx.base, { recursive: true, force: true }); }
  });
  it('rejects v2 archives missing pairing or assignment manifest entries', async () => {
    const ctx = await setup();
    try {
      const entries = { 'scheduler-data.json': Buffer.from(JSON.stringify(ctx.saved)), 'scheduler-certificates.json': null,
        'scheduler-certificates.initialized': null, 'lan-remote-pairings.json': null, 'lan-remote-enabled': null };
      const archive = await makeArchive(ctx, 2, entries);
      await assert.rejects(ctx.service.selectRestoreFile(async () => archive), /incomplete|security state/i);
    } finally { await ctx.service.stop(); await rm(ctx.base, { recursive: true, force: true }); }
  });
  it('rejects inconsistent v2 certificate and pairing references without changing current security files', async () => {
    const ctx = await setup(), currentId = 'd'.repeat(64), absentId = 'e'.repeat(64);
    try {
      await setSecurityState(ctx, currentId);
      const before = await Promise.all(['scheduler-certificates.json', 'scheduler-certificates.initialized', 'lan-remote-pairings.json', 'client-assignments.json'].map(name => readFile(path.join(ctx.userData, name))));
      const badCerts = { schemaVersion: 1, ca: {}, server: {}, clients: [{ deviceId: absentId, fingerprint: 'f'.repeat(64), status: 'active' }] };
      const entries = { 'scheduler-data.json': Buffer.from(JSON.stringify(ctx.saved)), 'scheduler-certificates.json': Buffer.from(JSON.stringify(badCerts)),
        'scheduler-certificates.initialized': Buffer.from('initialized'), 'lan-remote-pairings.json': Buffer.from(JSON.stringify([{ hash: currentId, expires: Date.now() + 1000 }])),
        'client-assignments.json': Buffer.from('{}'), 'lan-remote-enabled': null,
        [`announcements/${audioId}.mp3`]: await readFile(path.join(ctx.userData, 'announcements', `${audioId}.mp3`)),
        [`branding/${audioId}.png`]: await readFile(path.join(ctx.userData, 'branding', `${audioId}.png`)) };
      const archive = await makeArchive(ctx, 2, entries);
      await assert.rejects(ctx.service.selectRestoreFile(async () => archive), /certificate.*pairing/i);
      const after = await Promise.all(['scheduler-certificates.json', 'scheduler-certificates.initialized', 'lan-remote-pairings.json', 'client-assignments.json'].map(name => readFile(path.join(ctx.userData, name))));
      for (let i = 0; i < before.length; i++) assert.deepEqual(after[i], before[i]);
    } finally { await ctx.service.stop(); await rm(ctx.base, { recursive: true, force: true }); }
  });
  it('validates, safety-backs up, and restores settings and referenced audio', async () => {
    const ctx = await setup();
    try {
      const backup = await ctx.service.createBackup('manual', { force: true });
      const changed = { ...ctx.saved, settings: { pharmacyName: 'Changed' }, schedules: [] };
      await writeFile(path.join(ctx.userData, 'scheduler-data.json'), JSON.stringify(changed));
      await writeFile(path.join(ctx.userData, 'announcements', `${audioId}.mp3`), Buffer.from('changed audio'));
      ctx.service.deps.appVersion = 'current-2.0';
      const selected = await ctx.service.selectRestoreFile(async () => backup.file);
      const restored = await ctx.service.restore(selected.token);
      assert.equal(restored.appVersion, 'test-1.0');
      const data = JSON.parse(await readFile(path.join(ctx.userData, 'scheduler-data.json'), 'utf8'));
      assert.equal(data.settings.pharmacyName, 'TWC Test');
      assert.equal(data.schedules[0].id, 'schedule-1');
      assert.deepEqual(data.logs, []);
      assert.equal((await readFile(path.join(ctx.userData, 'announcements', `${audioId}.mp3`))).toString(), 'announcement audio sample');
      assert.equal(ctx.service.status().settings.history.filter(item => item.reasonType === 'pre-restore').length, 1);
    } finally { await ctx.service.stop(); await rm(ctx.base, { recursive: true, force: true }); }
  });
  it('rejects corrupted and unsupported archives before creating a restore selection', async () => {
    const ctx = await setup();
    try {
      const backup = await ctx.service.createBackup('manual', { force: true });
      const bytes = await readFile(backup.file); bytes[bytes.length - 1] ^= 0x80;
      const corrupt = path.join(ctx.base, 'corrupt.twcbak'); await writeFile(corrupt, bytes);
      await assert.rejects(ctx.service.selectRestoreFile(async () => corrupt), /authenticate|integrity|backup/i);
      const invalid = path.join(ctx.base, 'invalid.twcbak'); await writeFile(invalid, 'not a TWC backup');
      await assert.rejects(ctx.service.selectRestoreFile(async () => invalid), /backup archive|format/i);
    } finally { await ctx.service.stop(); await rm(ctx.base, { recursive: true, force: true }); }
  });
  it('does not restore a different archive substituted after preview confirmation', async () => {
    const ctx = await setup(), deviceId = '9'.repeat(64);
    try {
      await setSecurityState(ctx, deviceId);
      const backup = await ctx.service.createBackup('manual', { force: true });
      const selected = await ctx.service.selectRestoreFile(async () => backup.file);
      const before = await Promise.all(['scheduler-certificates.json', 'scheduler-certificates.initialized', 'lan-remote-pairings.json', 'client-assignments.json'].map(name => readFile(path.join(ctx.userData, name))));
      const alternate = await legacyArchive(ctx, { ...ctx.saved, settings: { pharmacyName: 'Substituted' } });
      await writeFile(backup.file, await readFile(alternate));
      await assert.rejects(ctx.service.restore(selected.token), /changed after confirmation/i);
      const after = await Promise.all(['scheduler-certificates.json', 'scheduler-certificates.initialized', 'lan-remote-pairings.json', 'client-assignments.json'].map(name => readFile(path.join(ctx.userData, name))));
      for (let i = 0; i < before.length; i++) assert.deepEqual(after[i], before[i]);
    } finally { await ctx.service.stop(); await rm(ctx.base, { recursive: true, force: true }); }
  });
  it('rejects authenticated archives with invalid manifest paths', async () => {
    const ctx = await setup();
    try {
      const settings = Buffer.from('{}');
      const manifest = Buffer.from(JSON.stringify({ formatVersion: 1, appVersion: 'test', createdAt: new Date().toISOString(), files: [
        { path: 'scheduler-data.json', present: true, size: settings.length, sha256: crypto.createHash('sha256').update(settings).digest('hex') },
        { path: '../outside.exe', present: false, size: 0, sha256: null },
      ] }));
      const length = Buffer.alloc(4); length.writeUInt32BE(manifest.length);
      const malicious = Buffer.concat([length, manifest, settings]);
      const file = path.join(ctx.base, 'invalid-manifest.twcbak'); await writeFile(file, ctx.encodeArchive(malicious));
      await assert.rejects(ctx.service.selectRestoreFile(async () => file), /invalid file entry|manifest/i);
      assert.equal(await access(path.join(ctx.base, 'outside.exe')).then(() => true, () => false), false);
    } finally { await ctx.service.stop(); await rm(ctx.base, { recursive: true, force: true }); }
  });
  it('rolls back an interrupted restore transaction during service initialization', async () => {
    const ctx = await setup();
    try {
      const tx = path.join(ctx.userData, '.twc-restore-interrupted');
      await mkdir(path.join(tx, 'rollback'), { recursive: true });
      await writeFile(path.join(tx, 'rollback', 'scheduler-data.json'), JSON.stringify(ctx.saved));
      await writeFile(path.join(tx, 'journal.json'), JSON.stringify({ version: 1, state: 'applying', entries: [{ relative: 'scheduler-data.json', existed: true }] }));
      await writeFile(path.join(ctx.userData, 'scheduler-data.json'), '{"settings":{"pharmacyName":"partial"}}');
      await ctx.service.initialize();
      const restored = JSON.parse(await readFile(path.join(ctx.userData, 'scheduler-data.json'), 'utf8'));
      assert.equal(restored.settings.pharmacyName, 'TWC Test');
    } finally { await ctx.service.stop(); await rm(ctx.base, { recursive: true, force: true }); }
  });
  it('keeps only the configured number of recent verified backups', async () => {
    const ctx = await setup();
    try {
      await ctx.service.updateSettings({ retention: 2 });
      const first = await ctx.service.createBackup('manual', { force: true });
      await new Promise(resolve => setTimeout(resolve, 5));
      await writeFile(path.join(ctx.userData, 'scheduler-data.json'), JSON.stringify({ ...ctx.saved, settings: { pharmacyName: 'second' } }));
      const second = await ctx.service.createBackup('manual', { force: true });
      await new Promise(resolve => setTimeout(resolve, 5));
      await writeFile(path.join(ctx.userData, 'scheduler-data.json'), JSON.stringify({ ...ctx.saved, settings: { pharmacyName: 'third' } }));
      const third = await ctx.service.createBackup('manual', { force: true });
      assert.equal(await access(first.file).then(() => true, () => false), false);
      assert.equal(await access(second.file).then(() => true, () => false), true);
      assert.equal(await access(third.file).then(() => true, () => false), true);
    } finally { await ctx.service.stop(); await rm(ctx.base, { recursive: true, force: true }); }
  });
  it('preserves the weekly automatic backup interval', async () => {
    const ctx = await setup();
    try {
      await ctx.service.initialize();
      const now = Date.now();
      ctx.service.settings.enabled = true;
      ctx.service.settings.frequency = 'weekly';
      ctx.service.settings.lastSuccessfulAt = new Date(now - 6 * 24 * 60 * 60 * 1000).toISOString();
      await ctx.service.checkAutomaticSchedule(now);
      assert.equal(ctx.service.status().settings.history.length, 0);
      ctx.service.settings.lastSuccessfulAt = new Date(now - 7 * 24 * 60 * 60 * 1000).toISOString();
      await ctx.service.checkAutomaticSchedule(now);
      assert.equal(ctx.service.status().settings.history.filter(item => item.reasonType === 'automatic' && item.status === 'complete').length, 1);
    } finally { await ctx.service.stop(); await rm(ctx.base, { recursive: true, force: true }); }
  });
  it('persists the local daily backup time and runs at most once per date across restarts', async () => {
    const ctx = await setup();
    const restarted = ctx.createService();
    try {
      assert.equal(ctx.service.status().settings.dailyTime, '02:00');
      await assert.rejects(ctx.service.updateSettings({ dailyTime: '24:00' }), /valid daily backup time/);
      await ctx.service.updateSettings({ dailyTime: '14:37' });
      const year = new Date().getFullYear() + 1;
      const due = new Date(year, 0, 10, 14, 37);
      ctx.service.settings.enabled = true;
      await ctx.service.checkAutomaticSchedule(+due - 1);
      assert.equal(ctx.service.status().settings.history.length, 0);
      await Promise.all([ctx.service.checkAutomaticSchedule(+due), ctx.service.checkAutomaticSchedule(+due)]);
      assert.equal(ctx.service.status().settings.history.length, 1);
      await ctx.service.stop();

      await restarted.initialize();
      assert.equal(restarted.status().settings.dailyTime, '14:37');
      await restarted.checkAutomaticSchedule(+new Date(year, 0, 10, 23));
      assert.equal(restarted.status().settings.history.length, 1);
      await restarted.checkAutomaticSchedule(+new Date(year, 0, 11, 14, 37));
      assert.deepEqual(restarted.status().settings.history.map(item => item.reasonType), ['automatic', 'automatic']);
    } finally { await restarted.stop(); await ctx.service.stop(); await rm(ctx.base, { recursive: true, force: true }); }
  });
  it('records a failed daily occurrence without retrying it later the same day', async () => {
    const ctx = await setup(1);
    try {
      ctx.service.settings.enabled = true;
      const year = new Date().getFullYear() + 1;
      const due = new Date(year, 0, 10, 2);
      await ctx.service.checkAutomaticSchedule(+due);
      await ctx.service.checkAutomaticSchedule(+new Date(year, 0, 10, 12));
      assert.equal(ctx.service.status().settings.lastAttemptAt, due.toISOString());
      const history = ctx.service.status().settings.history;
      assert.equal(history.length, 1);
      assert.equal(history[0].status, 'failed');
    } finally { await ctx.service.stop(); await rm(ctx.base, { recursive: true, force: true }); }
  });
  it('deletes only the selected archive, reconciles missing files, and still applies retention', async () => {
    const ctx = await setup();
    try {
      await ctx.service.updateSettings({ retention: 2 });
      const first = await ctx.service.createBackup();
      const second = await ctx.service.createBackup();
      await assert.rejects(ctx.service.deleteBackup(path.join(ctx.destination, 'untracked.twcbak')), /no longer in Backup History/);
      assert.equal(await ctx.service.deleteBackup(first.file), true);
      await assert.rejects(access(first.file), { code: 'ENOENT' });
      await access(second.file);
      assert.deepEqual(ctx.service.status().settings.history.map(item => item.file), [second.file]);
      await rm(second.file);
      assert.equal(await ctx.service.deleteBackup(second.file), false);
      const oldest = await ctx.service.createBackup();
      const latest = await ctx.service.createBackup();
      const update = await ctx.service.createBackup('pre-update', { force: true });
      assert.equal(update.reasonType, 'pre-update');
      await assert.rejects(access(oldest.file), { code: 'ENOENT' });
      assert.deepEqual(ctx.service.status().settings.history.map(item => item.file), [latest.file, update.file]);
    } finally { await ctx.service.stop(); await rm(ctx.base, { recursive: true, force: true }); }
  });
  it('blocks deletion during backup and restore and rejects files outside the current folder or non-files', async () => {
    const ctx = await setup();
    try {
      const original = await ctx.service.createBackup();
      const pending = ctx.service.createBackup('pre-update', { force: true });
      await assert.rejects(ctx.service.deleteBackup(original.file), /current backup operation/);
      const update = await pending;
      const selected = await ctx.service.selectRestoreFile(async () => original.file);
      const restore = ctx.service.restore(selected.token, async () => {
        await assert.rejects(ctx.service.deleteBackup(update.file), /current backup operation/);
      });
      await restore;
      await access(update.file);
      await ctx.service.setDestination(path.join(ctx.base, 'new-backups'));
      await assert.rejects(ctx.service.deleteBackup(original.file), /configured backup folder/);
      await access(original.file);
      const backup = await ctx.service.createBackup();
      await rm(backup.file);
      await mkdir(backup.file);
      await assert.rejects(ctx.service.deleteBackup(backup.file), /not a regular file/);
      assert.ok(ctx.service.status().settings.history.some(item => item.file === backup.file));
    } finally { await ctx.service.stop(); await rm(ctx.base, { recursive: true, force: true }); }
  });
  it('reports insufficient destination space and does not publish a valid backup', async () => {
    const ctx = await setup(1024);
    try {
      await assert.rejects(ctx.service.createBackup('manual', { force: true }), /not have enough free disk space/);
      assert.match(ctx.service.status().lastError, /not have enough free disk space/);
      assert.equal(ctx.service.status().settings.history.at(-1).status, 'failed');
      assert.equal((await readdir(ctx.destination)).some(name => name.endsWith('.twcbak')), false);
    } finally { await ctx.service.stop(); await rm(ctx.base, { recursive: true, force: true }); }
  });
  it('does not mark a snapshot complete when configured announcement audio is missing', async () => {
    const ctx = await setup();
    try {
      await rm(path.join(ctx.userData, 'announcements', `${audioId}.mp3`));
      await assert.rejects(ctx.service.createBackup('manual', { force: true }), /audio file is missing/);
      assert.equal(ctx.service.status().settings.history.at(-1).status, 'failed');
    } finally { await ctx.service.stop(); await rm(ctx.base, { recursive: true, force: true }); }
  });
  it('cleans incomplete backup and plaintext verification temporary files after restart', async () => {
    const ctx = await setup();
    try {
      const plaintextTemp = path.join(ctx.userData, '.twc-backup-verify-interrupted.tmp');
      const archiveTemp = path.join(ctx.destination, 'unfinished.twcbak.tmp');
      await writeFile(plaintextTemp, 'temporary decrypted verification bytes');
      await writeFile(archiveTemp, 'unfinished encrypted archive');
      await ctx.service.initialize();
      assert.equal(await access(plaintextTemp).then(() => true, () => false), false);
      assert.equal(await access(archiveTemp).then(() => true, () => false), false);
    } finally { await ctx.service.stop(); await rm(ctx.base, { recursive: true, force: true }); }
  });
});

describe('diagnostic credential redaction', () => {
  it('redacts bearer tokens, OAuth codes, API keys, passwords, and common provider tokens', () => {
    const raw = 'Authorization: Bearer spotify-access-token https://localhost/callback?code=oauth-code client_secret="google-secret" {"refresh_token":"spotify-refresh","api_key":"api-secret","password":"pw"} ghp_123456789012345678901234567890';
    const cleaned = redactSecrets(raw);
    for (const secret of ['spotify-access-token', 'oauth-code', 'google-secret', 'spotify-refresh', 'api-secret', 'pw', 'ghp_123456789012345678901234567890']) assert.equal(cleaned.includes(secret), false);
    assert.match(cleaned, /Bearer \[REDACTED\]/);
    assert.match(cleaned, /\[REDACTED\]/);
    assert.doesNotMatch(redactSecrets('Could not read C:\\Users\\Jldems\\private\\settings.json'), /Jldems/);
  });
  it('allows only HTTPS links to approved Spotify help hosts', () => {
    assert.equal(isApprovedExternalUrl('https://developer.spotify.com/policy'), true);
    assert.equal(isApprovedExternalUrl('https://support.spotify.com/'), true);
    for (const url of ['http://developer.spotify.com/', 'https://developer.spotify.com.evil.test/', 'https://user@developer.spotify.com/', 'https://developer.spotify.com:8443/', 'javascript:alert(1)']) assert.equal(isApprovedExternalUrl(url), false);
  });
  it('rejects IPC unless the sender is the app window, top frame, and trusted page', () => {
    const valid = { senderIsApplicationWindow: true, senderIsTopFrame: true, urlIsTrusted: true };
    assert.equal(isTrustedIpcRequest(valid), true);
    for (const change of [{ senderIsApplicationWindow: false }, { senderIsTopFrame: false }, { urlIsTrusted: false }]) assert.equal(isTrustedIpcRequest({ ...valid, ...change }), false);
  });
});

describe('main-process announcement service', () => {
  const at = new Date(2026, 10, 18, 9, 0, 0);
  const schedule = (id = 'schedule-1', start = '09:00') => ({ id, name: id, enabled: true, days: [['Sun','Mon','Tue','Wed','Thu','Fri','Sat'][at.getDay()]], start, end: '10:00', firstAnnouncementId: 'audio-1', secondAnnouncementId: 'audio-2' });
  const setup = async (schedules = [schedule()], announcements = [{ id: 'audio-1', enabled: true }, { id: 'audio-2', enabled: true }], execute = async () => {}, playback = async () => ({ is_playing: false })) => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'twc-announcement-service-'));
    const calls = { executed: [], paused: 0, resumed: 0, logs: [] };
    const service = new AnnouncementService({
      stateFile: path.join(dir, 'runs.json'), getStore: async () => ({ schedules, announcements }),
      playback, pause: async () => { calls.paused++; return true; }, resume: async () => { calls.resumed++; },
      execute: async (event, audio, options) => { calls.executed.push({ event, audio, options }); await execute(event, audio, options); },
      log: async (level, message) => calls.logs.push({ level, message }),
    });
    return { dir, calls, service };
  };
  it('runs an exact occurrence once across duplicate timer triggers and persists completion', async () => {
    const { dir, calls, service } = await setup();
    try {
      await Promise.all([service.tick('startup', at), service.tick('timer', at)]);
      await service.tick('timer', at);
      assert.equal(calls.executed.length, 1);
      assert.equal(service.status().last.status, 'completed');
      const saved = JSON.parse(await readFile(path.join(dir, 'runs.json'), 'utf8'));
      assert.equal(saved.runs[0].status, 'completed');
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
  it('skips colliding events and does not catch up after the scheduled minute', async () => {
    const { dir, calls, service } = await setup([schedule(), schedule('schedule-2')]);
    try {
      await service.tick('timer', at);
      assert.equal(calls.executed.length, 1);
      assert.equal(service.status().last.status, 'skipped');
      await service.tick('resume', new Date(at.getTime() + 60_000));
      assert.equal(calls.executed.length, 1);
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
  it('marks an interrupted persisted occurrence failed and never replays it', async () => {
    const { dir, calls, service } = await setup();
    try {
      const event = announcementEventsAt([schedule()], at)[0];
      await writeFile(path.join(dir, 'runs.json'), JSON.stringify({ version: 1, windowWasPlaying: false, windowActive: false, runs: [{ key: event.key, scheduleId: event.schedule.id, scheduleName: event.schedule.name, audioId: event.audioId, boundary: event.boundary, status: 'running', attempts: 1, updatedAt: at.toISOString() }] }));
      await service.tick('startup', at);
      assert.equal(calls.executed.length, 0);
      assert.equal(service.status().last.status, 'failed');
      assert.match(service.status().last.reason, /not replayed/);
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
  it('records missing audio as a failure without attempting playback', async () => {
    const { dir, calls, service } = await setup([schedule()], []);
    try {
      await service.tick('timer', at);
      assert.equal(calls.executed.length, 0);
      assert.equal(service.status().last.status, 'failed');
      assert.match(service.status().last.reason, /missing or disabled/);
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
  it('waits for an active announcement to finish before clean shutdown', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'twc-announcement-stop-'));
    let release, started, stopped = false;
    const began = new Promise(resolve => { started = resolve; });
    const { calls, service } = await setup([schedule()], undefined, async () => { started(); await new Promise(resolve => { release = resolve; }); });
    try {
      const tick = service.tick('startup', at);
      await began;
      const stop = service.stop().then(() => { stopped = true; });
      await new Promise(resolve => setTimeout(resolve, 0));
      assert.equal(stopped, false);
      release();
      await Promise.all([tick, stop]);
      assert.equal(stopped, true);
      assert.equal(calls.executed.length, 1);
      assert.equal(service.status().last.status, 'completed');
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
  it('pauses Spotify across a weekly announcement window and resumes after its end event', async () => {
    const item = { ...schedule(), end: '09:01' };
    const { dir, calls, service } = await setup([item], undefined, undefined, async () => ({ is_playing: true }));
    try {
      await service.tick('timer', at);
      await service.tick('timer', new Date(at.getTime() + 60_000));
      assert.equal(calls.paused, 1);
      assert.equal(calls.resumed, 1);
      assert.equal(calls.executed.length, 2);
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
});

describe('advertisement schedule configuration', () => {
  const weekly = { id: '12345678-1234-4123-8123-123456789012', name: 'Weekday rotation', type: 'weekly', days: ['Mon', 'Tue'], start: '09:00', end: '17:00', times: ['10:00', '15:00'], advertisementIds: ['87654321-4321-4123-8123-210987654321'], rotate: false, enabled: true };
  it('validates weekly times inside selected operating hours', () => {
    assert.equal(validateAdvertisementSchedule(weekly), null);
    assert.match(validateAdvertisementSchedule({ ...weekly, times: ['08:00'] }), /inside the operating window/);
    assert.match(validateAdvertisementSchedule({ ...weekly, days: [] }), /weekday/);
  });
  it('validates random interval ranges and repeat intervals', () => {
    assert.equal(validateAdvertisementSchedule({ ...weekly, type: 'random', times: [], minIntervalMinutes: 30, maxIntervalMinutes: 60 }), null);
    assert.match(validateAdvertisementSchedule({ ...weekly, type: 'random', times: [], minIntervalMinutes: 70, maxIntervalMinutes: 60 }), /random interval range/);
    assert.equal(validateAdvertisementSchedule({ ...weekly, type: 'repeat', times: [], repeatIntervalMinutes: 15 }), null);
    assert.match(validateAdvertisementSchedule({ ...weekly, type: 'repeat', times: [], repeatIntervalMinutes: 0 }), /repeat interval/);
  });
  it('normalizes schedules, edits without duplicating, toggles, and deletes them', () => {
    const normalized = normalizeAdvertisementSchedule({ ...weekly, advertisementIds: [weekly.advertisementIds[0], weekly.advertisementIds[0]] });
    assert.deepEqual(normalized.advertisementIds, [weekly.advertisementIds[0]]);
    assert.deepEqual(normalizeAdvertisementSchedule(JSON.parse(JSON.stringify(normalized))), normalized);
    const saved = saveAdvertisementSchedule([], normalized);
    const edited = saveAdvertisementSchedule(saved, { ...normalized, name: 'Edited' });
    assert.equal(edited.length, 1);
    assert.equal(setAdvertisementScheduleEnabled(edited, normalized.id, false)[0].enabled, false);
    assert.deepEqual(removeAdvertisementSchedule(edited, normalized.id), []);
  });
});

describe('recurring announcement schedules', () => {
  const item = { id: 'a', name: 'Workday', days: ['Mon', 'Tue'], start: '08:00', end: '17:00', firstAnnouncementId: 'opening', secondAnnouncementId: 'closing', enabled: true };
  it('generates first and second events on selected weekdays only', () => {
    assert.equal(announcementEventsAt([item], new Date(2026, 9, 26, 8, 0))[0].boundary, 'start');
    assert.equal(announcementEventsAt([item], new Date(2026, 9, 27, 17, 0))[0].boundary, 'end');
    assert.equal(announcementEventsAt([item], new Date(2026, 9, 28, 8, 0)).length, 0);
  });
  it('skips disabled schedules and detects active windows for pause recovery', () => {
    assert.equal(announcementEventsAt([{ ...item, enabled: false }], new Date(2026, 9, 26, 8, 0)).length, 0);
    assert.equal(announcementWindowActive([item], new Date(2026, 9, 26, 12, 0)), true);
    assert.equal(announcementWindowActive([item], new Date(2026, 9, 26, 17, 0)), false);
  });
  it('validates end-after-start and preserves both audio choices as required fields', () => {
    assert.equal(validateAnnouncementSchedule(item), null);
    assert.match(validateAnnouncementSchedule({ ...item, end: '07:00' }), /after start/);
    assert.match(validateAnnouncementSchedule({ ...item, secondAnnouncementId: '' }), /both announcement/);
  });
  it('uses a stable unique key for one occurrence across repeated polling and restart storage', () => {
    const now = new Date(2026, 9, 26, 8, 0), first = announcementEventsAt([item], now)[0], again = announcementEventsAt([item], now)[0];
    assert.equal(first.key, 'a:start:2026-10-26:08:00');
    assert.equal(again.key, first.key);
  });
  it('creates exactly one parent schedule and generates two upcoming child occurrences', () => {
    const saved = saveAnnouncementSchedule([], item);
    const upcoming = upcomingAnnouncementOccurrences(saved, [{ id: 'opening', name: 'Opening' }, { id: 'closing', name: 'Closing' }], new Date(2026, 9, 26, 7, 0), 0);
    assert.equal(saved.length, 1);
    assert.deepEqual(upcoming.map(event => [event.scheduleId, event.boundary, event.audioName]), [['a', 'start', 'Opening'], ['a', 'end', 'Closing']]);
  });
  it('edits one parent while retaining its audio pairing and weekdays', () => {
    const edited = saveAnnouncementSchedule([item], { ...item, start: '08:30', days: ['Tue'] });
    assert.equal(edited.length, 1);
    assert.equal(edited[0].firstAnnouncementId, 'opening');
    assert.equal(edited[0].secondAnnouncementId, 'closing');
    assert.deepEqual(edited[0].days, ['Tue']);
  });
  it('does not generate events for deleted or disabled parent schedules', () => {
    const disabled = setAnnouncementScheduleEnabled([item], 'a', false);
    assert.equal(upcomingAnnouncementOccurrences(disabled, [], new Date(2026, 9, 26, 7, 0), 0).length, 0);
    assert.deepEqual(removeAnnouncementSchedule([item], 'a'), []);
    assert.equal(upcomingAnnouncementOccurrences(removeAnnouncementSchedule([item], 'a'), [], new Date(2026, 9, 26, 7, 0), 0).length, 0);
  });
  it('marks unavailable audio references without inventing a separate schedule', () => {
    const upcoming = upcomingAnnouncementOccurrences([item], [{ id: 'opening', name: 'Opening' }], new Date(2026, 9, 26, 7, 0), 0);
    assert.equal(upcoming.length, 2);
    assert.equal(upcoming[0].audioName, 'Opening');
    assert.equal(upcoming[1].audioName, null);
    assert.equal(upcoming[1].scheduleId, 'a');
  });
  it('runs a custom announcement once at its selected local date and minute', () => {
    const custom = { id: 'remembrance', name: 'Remembrance Day', date: '2026-11-11', time: '10:58', repeat: 'never', announcementId: 'audio', enabled: true };
    const now = new Date(2026, 10, 11, 10, 58);
    const first = announcementEventsAt([custom], now)[0];
    assert.equal(first.audioId, 'audio');
    assert.equal(first.custom, true);
    assert.equal(first.key, 'remembrance:start:2026-11-11:10:58');
    assert.equal(announcementEventsAt([custom], new Date(2027, 10, 11, 10, 58)).length, 0);
    assert.equal(validateAnnouncementSchedule(custom), null);
  });
  it('repeats custom announcements yearly, skips invalid leap days, and lists the next occurrence', () => {
    const annual = { id: 'annual', name: 'Remembrance Day', date: '2026-11-11', time: '10:58', repeat: 'yearly', announcementId: 'audio', enabled: true };
    assert.equal(announcementEventsAt([annual], new Date(2027, 10, 11, 10, 58))[0].audioId, 'audio');
    const next = upcomingAnnouncementOccurrences([annual], [{ id: 'audio', name: 'Remembrance' }], new Date(2026, 10, 12, 0, 0));
    assert.equal(next[0].date, '2027-11-11');
    const leap = { ...annual, date: '2024-02-29' };
    assert.equal(announcementEventsAt([leap], new Date(2025, 1, 28, 10, 58)).length, 0);
    assert.equal(announcementEventsAt([leap], new Date(2028, 1, 29, 10, 58)).length, 1);
  });
  it('only returns announcement events in the current minute, so sleep gaps do not replay expired audio', () => {
    const schedule = { id: 'minute-only', name: 'Opening', days: ['Fri'], start: '12:00', end: '13:00', firstAnnouncementId: 'first', secondAnnouncementId: 'second', enabled: true };
    assert.equal(unexpiredAnnouncementEvents([schedule], new Date(2026, 9, 23, 12, 0, 50)).length, 1);
    assert.equal(unexpiredAnnouncementEvents([schedule], new Date(2026, 9, 23, 12, 1, 0)).length, 0);
  });
});
import { parseSecureToken } from '../dist-electron/spotify-token.js';
import { googleApiError } from '../dist-electron/google-api-utils.js';
import { createGoogleCodeChallenge, exchangeGoogleAuthorizationCode, googleTokenRequestBody, validateGoogleOAuthCallback } from '../dist-electron/google-oauth.js';
import { parseBusinessHours, importHoursAsSchedules, resolveGoogleImportPlan, demoBusinessHours } from './google-hours.mjs';
import { normalizeBusinessTime } from './google-hours.mjs';
import { parseBusinessHoursCsv, businessHoursCsvTemplates } from './business-hours-csv.mjs';
const s = (id, days, start, end) => ({ id, days, start, end, enabled: true });
it('round-trips stored clock times through 12-hour display, including midnight and noon', () => {
  assert.equal(formatClockTime('00:00'), '12:00 AM');
  assert.equal(formatClockTime('12:00'), '12:00 PM');
  assert.equal(formatClockTime('09:00'), '9:00 AM');
  assert.equal(formatClockTime('23:59'), '11:59 PM');
  for (let hour = 0; hour < 24; hour++) for (let minute = 0; minute < 60; minute++) {
    const stored = [hour, minute].map(value => String(value).padStart(2, '0')).join(':');
    assert.equal(parseClockTime(formatClockTime(stored)), stored);
  }
  assert.equal(parseClockTime('13:00 PM'), null);
  assert.equal(parseClockTime('09:60 AM'), null);
  assert.equal(formatLogDateTimes('Scheduled local 2026-11-27 00:00; window 09:00-17:30; already 12:00 PM.'),
    'Scheduled local 27/11/2026 12:00 AM; window 9:00 AM – 5:30 PM; already 12:00 PM.');
});
describe('Google Business Profile hours import', () => {
  it('parses day-first dates without swapping month and day or accepting impossible dates', () => {
    assert.equal(parseCalendarDate('05/01/2027'), '2027-01-05');
    assert.equal(parseCalendarDate('29/02/2028'), '2028-02-29');
    assert.equal(parseCalendarDate('29/02/2027'), null);
    assert.equal(parseCalendarDate('01/27/2026'), null);
    assert.equal(parseCalendarDate('2027-01-05'), null);
    assert.equal(formatCalendarDate('2027-01-05'), '05/01/2027');
  });
  it('provides weekly and holiday CSV templates that parse into valid hours', () => {
    assert.match(businessHoursCsvTemplates.weekly, /^day,open_time,close_time,status\r?\nMonday,8:00 AM,6:00 PM,open/m);
    assert.match(businessHoursCsvTemplates.holidays, /^date,name,open_time,close_time,status\r?\n24\/12\/2026,Christmas Eve,8:00 AM,6:00 PM,open/m);
    const weekly = parseBusinessHoursCsv(businessHoursCsvTemplates.weekly);
    assert.equal(weekly.regular.length, 7);
    assert.deepEqual(weekly.regular.find(row => row.day === 'Thu'), { day: 'Thu', start: '08:00', end: '21:00', overnight: false });
    const holidays = parseBusinessHoursCsv(businessHoursCsvTemplates.holidays);
    assert.equal(holidays.special.length, 3);
    assert.equal(holidays.special[1].closed, true);
    assert.equal(holidays.special[1].date, '2026-12-25');
    assert.equal(parseBusinessHoursCsv('date,name,open_time,close_time,status\n2027-01-05,Holiday,,,closed').special[0].date, '2027-01-05');
  });
  it('explains missing and unsupported CSV columns with a fix', () => {
    assert.throws(() => parseBusinessHoursCsv('day,open_time,status\nMonday,08:00,open'), /missing: close_time/);
    assert.throws(() => parseBusinessHoursCsv('day,open_time,close_time,status,notes\nMonday,08:00,18:00,open,x'), /unsupported: notes.*keep its header row/);
  });
  it('maps normal hours, closed days, overnight periods and holiday closure', () => {
    const hours = parseBusinessHours({ regularHours: { periods: [{ openDay: 'FRIDAY', openTime: { hours: 20, minutes: 30 }, closeDay: 'SATURDAY', closeTime: { hours: 1 } }] }, specialHours: { specialHourPeriods: [{ startDate: { year: 2026, month: 12, day: 25 }, closed: true }] } });
    assert.deepEqual(hours.regular[0], { day: 'Fri', start: '20:30', end: '01:00', overnight: true });
    assert.deepEqual(hours.closedDays, ['Mon', 'Tue', 'Wed', 'Thu', 'Sat', 'Sun']);
    assert.equal(hours.special[0].closed, true);
    assert.equal(parseBusinessHours(demoBusinessHours).regular.length, 6);
    const imported = importHoursAsSchedules(hours, { playlistId: 'p', playlistName: 'Music' });
    assert.equal(imported.exceptions[0].scheduleId, imported.schedules[0].id);
    assert.equal(imported.exceptions[0].date, '2026-12-25');
  });
  it('does not duplicate a previously imported schedule and requires a playlist', () => {
    const hours = parseBusinessHours(demoBusinessHours);
    const first = importHoursAsSchedules(hours, { playlistId: 'playlist', playlistName: 'Music', existing: [] });
    const again = importHoursAsSchedules(hours, { playlistId: 'playlist', playlistName: 'Music', existing: first.schedules, existingExceptions: first.exceptions });
    assert.equal(first.schedules.length, 2);
    assert.equal(again.schedules.length, 0);
    assert.equal(again.duplicates, 3);
    assert.throws(() => importHoursAsSchedules(hours, { playlistId: '', existing: [] }), /playlist/);
  });
  it('updates a legacy Google-managed period when business hours change instead of adding an overlap', () => {
    const hours = parseBusinessHours(demoBusinessHours);
    const previous = { id: 'old-google-mon', googleSourceId: 'google:Mon:09:00:17:00:0', name: 'Demo Stafford Music Venue · Mon', days: ['Mon'], start: '09:00', end: '17:00', playlistId: 'p', enabled: true, quiet: false };
    const updatedHours = { ...hours, regular: hours.regular.map(period => period.day === 'Mon' ? { ...period, start: '10:00', end: '18:00' } : period) };
    const result = importHoursAsSchedules(updatedHours, { playlistId: 'p', playlistName: 'Music', existing: [previous], locationName: 'Demo Stafford Music Venue', locationId: 'demo' });
    const monday = result.schedules.find(item => item.days[0] === 'Mon');
    assert.equal(monday.id, previous.id);
    assert.equal(monday.start, '10:00');
    assert.deepEqual(result.replacements, [previous.id]);
  });
  it('groups matching business hours into one schedule with the selected weekdays', () => {
    const hours = { regular: [
      { day: 'Mon', start: '08:00', end: '18:00' }, { day: 'Tue', start: '08:00', end: '18:00' },
      { day: 'Wed', start: '08:00', end: '18:00' }, { day: 'Fri', start: '08:00', end: '18:00' },
      { day: 'Thu', start: '08:00', end: '21:00' }, { day: 'Sat', start: '08:30', end: '16:30' },
      { day: 'Sun', start: '09:30', end: '16:00' },
    ], special: [], closedDays: [] };
    const result = importHoursAsSchedules(hours, { playlistId: 'p', playlistName: 'Music' });
    assert.equal(result.schedules.length, 4);
    assert.deepEqual(result.schedules.find(item => item.start === '08:00' && item.end === '18:00').days, ['Mon', 'Tue', 'Wed', 'Fri']);
    assert.deepEqual(result.schedules.find(item => item.start === '08:00' && item.end === '21:00').days, ['Thu']);
    assert.equal(result.schedules.some(item => item.days.includes('Sun') && item.start === '08:00'), false);
  });
  it('resolves a conflict for one weekday without dropping the other weekdays in a grouped period', () => {
    const imported = { id: 'grouped', googleSourceId: 'csv:hours:weekly:Mon-Tue-Wed:08:00:18:00', name: 'CSV · Mon, Tue, Wed', days: ['Mon', 'Tue', 'Wed'], start: '08:00', end: '18:00', playlistId: 'p', enabled: true };
    const manual = { id: 'manual-tuesday', name: 'Manual Tuesday', days: ['Tue'], start: '10:00', end: '12:00', playlistId: 'p', enabled: true };
    const conflict = { id: 'conflict-tue', sourceId: imported.googleSourceId, existingId: manual.id, day: 'Tue' };
    const plan = { schedules: [imported], exceptions: [], replacements: [] };
    const result = resolveGoogleImportPlan(plan, [manual], [], [conflict], { [conflict.id]: 'keep' });
    assert.deepEqual(result.schedules.find(item => item.id === imported.id).days, ['Mon', 'Wed']);
    assert.equal(result.schedules.some(item => item.id === manual.id), true);
  });
  it('requires explicit conflict decisions and applies keep or replace without losing unrelated schedules', () => {
    const imported = { id: 'google-mon', googleSourceId: 'google:demo:Mon:0', days: ['Mon'], start: '09:00', end: '17:00', enabled: true };
    const existing = [
      { id: 'manual', name: 'Manual schedule', days: ['Mon'], start: '08:00', end: '10:00', enabled: true },
      { id: 'unrelated', name: 'Announcement music', days: ['Tue'], start: '08:00', end: '10:00', enabled: true },
    ];
    const conflict = { id: 'google-mon|manual|Mon', sourceId: imported.googleSourceId, existingId: 'manual', day: 'Mon' };
    const plan = { schedules: [imported], exceptions: [], replacements: [] };
    assert.throws(() => resolveGoogleImportPlan(plan, existing, [], [conflict], {}), /Resolve every schedule conflict/);
    const resolvedKeep = resolveGoogleImportPlan(plan, existing, [], [conflict], { [conflict.id]: 'keep' });
    assert.equal(resolvedKeep.schedules.some(item => item.id === imported.id), false);
    assert.equal(resolvedKeep.schedules.some(item => item.id === 'manual'), true);
    const resolvedReplace = resolveGoogleImportPlan(plan, existing, [], [conflict], { [conflict.id]: 'replace' });
    assert.equal(resolvedReplace.schedules.some(item => item.id === 'manual'), false);
    assert.equal(resolvedReplace.schedules.some(item => item.id === imported.id), true);
    assert.equal(resolvedReplace.schedules.some(item => item.id === 'unrelated'), true);
  });
  it('keeps holiday overrides date-specific and skips a holiday already imported', () => {
    const hours = parseBusinessHours({ regularHours: { periods: [{ openDay: 'FRIDAY', openTime: { hours: 9 }, closeDay: 'FRIDAY', closeTime: { hours: 17 } }] }, specialHours: { specialHourPeriods: [{ startDate: { year: 2026, month: 12, day: 25 }, closed: true }] } });
    const first = importHoursAsSchedules(hours, { playlistId: 'p', playlistName: 'Music', locationId: 'store' });
    assert.equal(first.exceptions.length, 1);
    assert.equal(first.exceptions[0].date, '2026-12-25');
    const again = importHoursAsSchedules(hours, { playlistId: 'p', playlistName: 'Music', locationId: 'store', existing: first.schedules, existingExceptions: first.exceptions });
    assert.equal(again.exceptions.length, 0);
    assert.equal(again.schedules.length, 0);
    assert.equal(again.duplicates, 2);
  });
  it('updates a holiday exception when Google changes a closure into open special hours', () => {
    const closedHours = parseBusinessHours({ regularHours: { periods: [{ openDay: 'FRIDAY', openTime: { hours: 9 }, closeDay: 'FRIDAY', closeTime: { hours: 17 } }] }, specialHours: { specialHourPeriods: [{ startDate: { year: 2026, month: 12, day: 25 }, closed: true }] } });
    const first = importHoursAsSchedules(closedHours, { playlistId: 'p', playlistName: 'Music', locationId: 'store' });
    const openHours = { ...closedHours, special: [{ date: '2026-12-25', closed: false, start: '11:00', end: '15:00', label: 'Special hours' }] };
    const changed = importHoursAsSchedules(openHours, { playlistId: 'p', playlistName: 'Music', locationId: 'store', existing: first.schedules, existingExceptions: first.exceptions });
    assert.equal(changed.schedules.some(item => item.dates?.[0] === '2026-12-25'), true);
    assert.equal(changed.special.length, 1);
  });
  it('reports failed Google API requests with approval, permission, unavailable-hours and revoked-access guidance', () => {
    assert.match(googleApiError(403, 'API has not been used in project').message, /not approved or.*not enabled/i);
    assert.match(googleApiError(403, 'insufficient permission').message, /permission denied/i);
    assert.match(googleApiError(404, '').message, /hours are unavailable/i);
    assert.match(googleApiError(401, '').message, /revoked or expired/i);
    assert.throws(() => parseBusinessHours({ title: 'No hours' }), /did not provide regular business hours/i);
  });
  it('creates a dated one-off music period for open holiday hours', () => {
    const hours = parseBusinessHours({ regularHours: { periods: [{ openDay: 'FRIDAY', openTime: { hours: 9 }, closeDay: 'FRIDAY', closeTime: { hours: 17 } }] }, specialHours: { specialHourPeriods: [{ startDate: { year: 2026, month: 12, day: 25 }, openTime: { hours: 11 }, closeTime: { hours: 15 } }] } });
    const imported = importHoursAsSchedules(hours, { playlistId: 'p', playlistName: 'Music' });
    const special = imported.schedules.find(x => x.dates);
    assert.equal(special.start, '11:00');
    assert.deepEqual(special.dates, ['2026-12-25']);
    assert.equal(imported.exceptions[0].scheduleId, imported.schedules.find(x => !x.dates).id);
  });
});
describe('Business hours CSV import', () => {
  const weeklyCsv = `day,open_time,close_time,status
Monday,08:00,18:00,open
Tuesday,08:00:00,18:00,open
Wednesday,8:00 AM,18:00,open
Friday,08:00,18:00,open
Thursday,08:00,21:00,open
Saturday,08:30,16:30,open
Sunday,,,closed`;
  const exceptionCsv = `date,name,open_time,close_time,status
2026-12-25,Christmas,11:00,15:00,open
2026-12-26,Boxing Day,,,closed`;
  it('normalizes equivalent 12-hour, 24-hour, and seconds time values', () => {
    assert.equal(normalizeBusinessTime('8:00 AM'), '08:00');
    assert.equal(normalizeBusinessTime('08:00'), '08:00');
    assert.equal(normalizeBusinessTime('08:00:00'), '08:00');
    assert.equal(normalizeBusinessTime('6:00 PM'), '18:00');
  });
  it('parses weekly hours, groups matching days, and keeps explicit closed days without inferring closures', () => {
    const hours = parseBusinessHoursCsv(weeklyCsv);
    assert.equal(hours.regular.length, 6);
    assert.deepEqual(hours.closedDays, ['Sun']);
    assert.equal(hours.closedDays.includes('Mon'), false);
    const grouped = importHoursAsSchedules(hours, { playlistId: 'p', playlistName: 'Music', locationId: 'hours', sourceType: 'csv' });
    assert.deepEqual(grouped.schedules.find(item => item.start === '08:00' && item.end === '18:00').days, ['Mon', 'Tue', 'Wed', 'Fri']);
    assert.equal(grouped.schedules.some(item => item.days.includes('Sun')), false);
    assert.equal(grouped.schedules.some(item => item.days.includes('Thu') && item.end === '21:00'), true);
    assert.equal(grouped.schedules.some(item => item.days.includes('Mon') && item.days.includes('Thu')), false);
  });
  it('parses named date-specific open and closed exceptions separately from weekly hours', () => {
    const hours = parseBusinessHoursCsv(exceptionCsv);
    assert.deepEqual(hours.special.map(item => [item.date, item.name, item.closed, item.start, item.end]), [
      ['2026-12-25', 'Christmas', false, '11:00', '15:00'], ['2026-12-26', 'Boxing Day', true, null, null],
    ]);
    const weekly = parseBusinessHoursCsv(weeklyCsv);
    const grouped = importHoursAsSchedules({ ...weekly, special: hours.special }, { playlistId: 'p', playlistName: 'Music', locationId: 'hours', sourceType: 'csv' });
    assert.equal(grouped.schedules.some(item => item.dates?.[0] === '2026-12-25'), true);
    assert.equal(grouped.exceptions.some(item => item.date === '2026-12-26'), true);
    assert.equal(grouped.schedules.some(item => item.dates?.[0] === '2026-12-26'), false);
  });
  it('deduplicates repeated rows and repeated file imports', () => {
    const duplicateCsv = 'day,open_time,close_time,status\nMonday,8:00 AM,6:00 PM,open\nMonday,08:00:00,18:00,open';
    const hours = parseBusinessHoursCsv(duplicateCsv);
    assert.equal(hours.duplicates, 1);
    const first = importHoursAsSchedules(hours, { playlistId: 'p', playlistName: 'Music', sourceType: 'csv', locationId: 'shop' });
    const again = importHoursAsSchedules(hours, { playlistId: 'p', playlistName: 'Music', sourceType: 'csv', locationId: 'shop', existing: first.schedules });
    assert.equal(first.schedules.length, 1);
    assert.equal(again.schedules.length, 0);
    assert.equal(again.duplicates, 2);
  });
  it('validates exact required headers, dates, times, and status-specific empty fields', () => {
    assert.throws(() => parseBusinessHoursCsv('day,open_time,close_time\nMonday,08:00,17:00'), /missing: status.*Use these columns/);
    assert.throws(() => parseBusinessHoursCsv('day,open_time,close_time,status\nMonday,25:00,17:00,open'), /Invalid time/);
    assert.throws(() => parseBusinessHoursCsv('date,name,open_time,close_time,status\n2026-02-30,Holiday,08:00,17:00,open'), /invalid calendar date/);
    assert.throws(() => parseBusinessHoursCsv('day,open_time,close_time,status\nMonday,08:00,,open'), /both times/);
    assert.throws(() => parseBusinessHoursCsv('date,name,open_time,close_time,status\n2026-12-25,,08:00,17:00,open'), /exception name is required/);
    assert.throws(() => parseBusinessHoursCsv('day,open_time,close_time,status\nSunday,09:00,,closed'), /closed rows must leave/);
    assert.throws(() => parseBusinessHoursCsv('date,name,open_time,close_time,status\n2026-12-25,Holiday,,,open'), /open exceptions need both times/);
    assert.throws(() => parseBusinessHoursCsv('day,open_time,close_time,status\nMonday,08:00,17:00,maybe'), /status must be open or closed/);
    assert.throws(() => parseBusinessHoursCsv('day,open_time,close_time,status\nMonday,08:00,12:00,open\nMonday,11:00,17:00,open'), /overlapping opening hours/);
    assert.throws(() => parseBusinessHoursCsv('day,open_time,close_time,status\nMonday,08:00,17:00,open\nMonday,,,closed'), /both open and closed/);
  });
});
describe('Google Desktop OAuth code exchange', () => {
  const verifier = 'a'.repeat(64);
  const redirectUri = 'http://127.0.0.1:43127';
  it('exchanges one valid authorization code using PKCE and the matching loopback URI without requiring a secret', async () => {
    let calls = 0;
    const result = await exchangeGoogleAuthorizationCode({
      clientId: 'desktop-client-id.apps.googleusercontent.com', code: 'single-use-code', redirectUri, codeVerifier: verifier,
      fetcher: async (url, init) => {
        calls++;
        assert.equal(url, 'https://oauth2.googleapis.com/token');
        assert.equal(init.method, 'POST');
        const body = new URLSearchParams(init.body);
        assert.equal(body.get('client_id'), 'desktop-client-id.apps.googleusercontent.com');
        assert.equal(body.get('redirect_uri'), redirectUri);
        assert.equal(body.get('code_verifier'), verifier);
        assert.equal(body.get('grant_type'), 'authorization_code');
        assert.equal(body.has('client_secret'), false);
        return new Response(JSON.stringify({ access_token: 'access', refresh_token: 'refresh', expires_in: 3600 }), { status: 200 });
      },
    });
    assert.equal(calls, 1);
    assert.equal(result.access_token, 'access');
    assert.equal(result.refresh_token, 'refresh');
    assert.equal(createGoogleCodeChallenge(verifier).length, 43);
  });
  it('accepts an optional secret when supplied without making it required', () => {
    const body = googleTokenRequestBody({ clientId: 'client', code: 'code', redirectUri, codeVerifier: verifier, clientSecret: 'optional-test-secret' });
    assert.equal(body.get('client_secret'), 'optional-test-secret');
  });
  it('rejects missing or invalid code-exchange parameters before making a request', async () => {
    let calls = 0;
    const fetcher = async () => { calls++; return new Response('{}', { status: 200 }); };
    await assert.rejects(exchangeGoogleAuthorizationCode({ clientId: '', code: 'c', redirectUri, codeVerifier: verifier, fetcher }), /client ID/);
    await assert.rejects(exchangeGoogleAuthorizationCode({ clientId: 'client', code: '', redirectUri, codeVerifier: verifier, fetcher }), /authorization code/);
    await assert.rejects(exchangeGoogleAuthorizationCode({ clientId: 'client', code: 'c', redirectUri: 'https://example.com/callback', codeVerifier: verifier, fetcher }), /loopback redirect URI/);
    await assert.rejects(exchangeGoogleAuthorizationCode({ clientId: 'client', code: 'c', redirectUri, codeVerifier: 'short', fetcher }), /code verifier/);
    assert.equal(calls, 0);
  });
  it('validates the exact loopback origin, redirect path, state, and a single code result', () => {
    assert.deepEqual(validateGoogleOAuthCallback(`${redirectUri}/?code=abc&state=nonce`, redirectUri, 'nonce'), { code: 'abc' });
    assert.throws(() => validateGoogleOAuthCallback(`${redirectUri}/?code=abc&state=wrong`, redirectUri, 'nonce'), /state did not match/);
    assert.throws(() => validateGoogleOAuthCallback(`http://127.0.0.1:43128/?code=abc&state=nonce`, redirectUri, 'nonce'), /loopback redirect URI/);
    assert.throws(() => validateGoogleOAuthCallback(`${redirectUri}/callback?code=abc&state=nonce`, redirectUri, 'nonce'), /callback did not match/);
    assert.throws(() => validateGoogleOAuthCallback(`${redirectUri}/?code=abc&code=def&state=nonce`, redirectUri, 'nonce'), /exactly one authorization code/);
  });
  it('rejects unsuccessful or incomplete token responses without treating authorization as connected', async () => {
    await assert.rejects(exchangeGoogleAuthorizationCode({ clientId: 'client', code: 'c', redirectUri, codeVerifier: verifier, fetcher: async () => new Response(JSON.stringify({ error: 'invalid_grant', error_description: 'Bad verifier' }), { status: 400 }) }), /Google token exchange failed \(400\): Bad verifier/);
    await assert.rejects(exchangeGoogleAuthorizationCode({ clientId: 'client', code: 'c', redirectUri, codeVerifier: verifier, fetcher: async () => new Response(JSON.stringify({ access_token: 'access', expires_in: 3600 }), { status: 200 }) }), /incomplete token response/);
  });
});
describe('weekly schedule validation', () => {
  it('rejects missing days and equal endpoints', () => { assert.match(validateSchedule(s('a', [], '09:00', '10:00')), /day/); assert.match(validateSchedule(s('a', ['Mon'], '09:00', '09:00')), /same/); });
  it('detects a shared weekday overlap', () => assert.equal(schedulesConflict(s('a', ['Mon'], '09:00', '12:00'), s('b', ['Mon'], '11:30', '13:00')), true));
  it('detects midnight crossing overlap with the next day', () => assert.equal(schedulesConflict(s('a', ['Mon'], '23:00', '01:00'), s('b', ['Tue'], '00:30', '02:00')), true));
  it('handles Sunday wrapping into Monday', () => assert.equal(schedulesConflict(s('a', ['Sun'], '23:30', '01:00'), s('b', ['Mon'], '00:30', '02:00')), true));
  it('allows back-to-back schedules', () => assert.equal(schedulesConflict(s('a', ['Tue'], '09:00', '10:00'), s('b', ['Tue'], '10:00', '11:00')), false));
});
describe('specific date and recurring schedules', () => {
  const dated = (id, date, repeat, start = '10:59', end = '11:02') => ({ id, name: id, date, repeat, days: [], start, end, enabled: true, quiet: true });
  it('runs one-time schedules only on their selected local date', () => {
    const item = dated('once', '2026-11-11', 'never');
    assert.equal(schedulerBoundariesAt([item], new Date(2026, 10, 11, 10, 59))[0].boundary, 'start');
    assert.equal(schedulerBoundariesAt([item], new Date(2027, 10, 11, 10, 59)).length, 0);
  });
  it('repeats yearly, daily, weekly, and monthly from the selected calendar date', () => {
    assert.equal(schedulerBoundariesAt([dated('year', '2026-11-11', 'yearly')], new Date(2027, 10, 11, 10, 59)).length, 1);
    assert.equal(schedulerBoundariesAt([dated('day', '2026-11-11', 'daily')], new Date(2026, 10, 12, 10, 59)).length, 1);
    assert.equal(schedulerBoundariesAt([dated('week', '2026-11-11', 'weekly')], new Date(2026, 10, 18, 10, 59)).length, 1);
    const monthly = dated('month', '2026-01-31', 'monthly');
    assert.equal(schedulerBoundariesAt([monthly], new Date(2026, 1, 28, 10, 59)).length, 0);
    assert.equal(schedulerBoundariesAt([monthly], new Date(2026, 2, 31, 10, 59)).length, 1);
  });
  it('keeps yearly leap-day schedules safe and recognizes quiet windows', () => {
    const leap = dated('leap', '2024-02-29', 'yearly');
    assert.equal(schedulerBoundariesAt([leap], new Date(2025, 1, 28, 10, 59)).length, 0);
    assert.equal(schedulerBoundariesAt([leap], new Date(2028, 1, 29, 10, 59)).length, 1);
    const quiet = dated('quiet', '2026-11-11', 'yearly');
    assert.equal(schedulerQuietSchedules([quiet], new Date(2027, 10, 11, 11, 0)).length, 1);
    assert.equal(schedulerQuietSchedules([quiet], new Date(2027, 10, 11, 11, 2)).length, 0);
  });
});
describe('local scheduled action display', () => {
  it('formats dates from local date fields in the required format', () => {
    assert.equal(formatLocalDateTime(new Date(2026, 9, 23, 12, 0)), 'FRI 23/10/2026 @ 12:00 PM');
  });
  it('selects the nearest enabled recurring start in local time', () => {
    const now = new Date(2026, 9, 23, 11, 30);
    const result = nextScheduledAction([
      { ...s('later', ['Fri'], '13:00', '14:00'), name: 'Later' },
      { ...s('next', ['Fri'], '12:00', '13:00'), name: 'Next' },
      { ...s('off', ['Fri'], '11:45', '12:30'), enabled: false },
    ], now);
    assert.equal(result.schedule.name, 'Next');
    assert.equal(result.at.getHours(), 12);
    assert.equal(result.at.getDate(), 23);
  });
  it('returns no action when there are no enabled schedules', () => {
    assert.equal(nextScheduledAction([], new Date(2026, 9, 23)), null);
  });
  it('skips an exception date and substitutes the selected playlist on replacement dates', () => {
    const schedules = [{ ...s('weekday', ['Fri'], '12:00', '13:00'), name: 'Lunch', playlistId: 'original' }];
    const now = new Date(2026, 9, 23, 11, 0);
    assert.equal(nextScheduledAction(schedules, now, [{ date: '2026-10-23', type: 'skip' }]).boundary, 'end');
    const replaced = nextScheduledAction(schedules, now, [{ date: '2026-10-23', type: 'replace', playlistId: 'special', playlistName: 'Special' }]);
    assert.equal(replaced.schedule.playlistId, 'special');
    assert.equal(replaced.schedule.playlistName, 'Special');
  });
  it('reports the end boundary of an overnight schedule on the following local day', () => {
    const quietSchedule = { ...s('quiet', ['Fri'], '23:00', '01:00'), quiet: true };
    const result = scheduleBoundariesAt([quietSchedule], new Date(2026, 9, 24, 1, 0));
    assert.equal(result[0].boundary, 'end');
    assert.match(result[0].key, /2026-10-24:01:00$/);
    assert.equal(schedulerBoundariesAt([quietSchedule], new Date(2026, 9, 24, 1, 0))[0].boundary, 'end');
  });
  it('reports quiet-hour start and end boundaries once at their local clock minutes', () => {
    const quiet = { ...s('quiet-transition', ['Fri'], '22:00', '23:00'), quiet: true };
    assert.equal(schedulerBoundariesAt([quiet], new Date(2026, 9, 23, 22, 0))[0].boundary, 'start');
    assert.equal(schedulerBoundariesAt([quiet], new Date(2026, 9, 23, 23, 0))[0].boundary, 'end');
  });
  it('recognizes a quiet interval crossing midnight using its start weekday', () => {
    const quietSchedule = { ...s('quiet', ['Fri'], '23:00', '01:00'), quiet: true };
    assert.equal(activeQuietSchedules([quietSchedule], new Date(2026, 9, 24, 0, 30)).length, 1);
    assert.equal(activeQuietSchedules([quietSchedule], new Date(2026, 9, 24, 1, 0)).length, 0);
  });
  it('resolves DST gaps and repeated local minutes using the host time-zone rules', () => {
    const previousZone = process.env.TZ;
    process.env.TZ = 'America/New_York';
    try {
      const gapSchedule = { ...s('gap', ['Sun'], '02:30', '04:00'), quiet: true };
      const gapMinute = new Date(2026, 2, 8, 3, 30);
      assert.equal(scheduleBoundariesAt([gapSchedule], gapMinute)[0].boundary, 'start');
      assert.equal(schedulerBoundariesAt([gapSchedule], gapMinute)[0].boundary, 'start');
      const quiet = { ...s('quiet', ['Sun'], '01:30', '02:30'), quiet: true };
      assert.equal(activeQuietSchedules([quiet], new Date(2026, 2, 8, 3, 15)).length, 1);
      assert.equal(schedulerQuietSchedules([quiet], new Date(2026, 2, 8, 3, 15)).length, 1);
      const foldSchedule = { ...s('fold', ['Sun'], '01:30', '02:00'), quiet: false };
      const first = new Date(2026, 10, 1, 1, 30);
      const second = new Date(first.getTime() + 60 * 60 * 1000);
      assert.equal(scheduleBoundariesAt([foldSchedule], first)[0].key, scheduleBoundariesAt([foldSchedule], second)[0].key);
    } finally {
      if (previousZone === undefined) delete process.env.TZ;
      else process.env.TZ = previousZone;
    }
  });
  it('persists at-most-once event claims across scheduler restarts', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'twc-scheduler-'));
    const opts = { stateFile: path.join(dir, 'runs.json'), getSchedules: async () => ({ settings: { schedulerEnabled: true }, schedules: [] }), execute: async () => {}, recoverQuiet: async () => {}, log: async () => {} };
    try {
      const first = new ScheduleCoordinator(opts);
      assert.equal(await first.claim('schedule:start:2026-10-23:12:00'), true);
      const restarted = new ScheduleCoordinator(opts);
      assert.equal(await restarted.claim('schedule:start:2026-10-23:12:00'), false);
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
  it('initializes, executes a due schedule with its date replacement, and records success once', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'twc-due-'));
    const now = new Date(2026, 9, 23, 12, 0);
    const schedule = { ...s('due-id', ['Fri'], '12:00', '13:00'), name: 'Lunch', playlistId: 'default' };
    const executed = [], logs = [];
    const opts = { stateFile: path.join(dir, 'runs.json'), now: () => now, getSchedules: async () => ({ settings: { schedulerEnabled: true }, schedules: [schedule], exceptions: [{ date: '2026-10-23', type: 'replace', playlistId: 'special' }] }), execute: async event => executed.push(event.schedule.playlistId), recoverQuiet: async () => {}, enforceQuiet: async () => false, log: async (_level, message) => logs.push(message) };
    try {
      const coordinator = new ScheduleCoordinator(opts);
      coordinator.start();
      for (let i = 0; i < 50 && !executed.length; i++) await new Promise(resolve => setTimeout(resolve, 2));
      await new Promise(resolve => setTimeout(resolve, 10));
      coordinator.stop();
      await coordinator.tick('wake');
      assert.deepEqual(executed, ['special']);
      assert.ok(logs.some(message => message.includes('completed') && message.includes('special')));
      const ledger = JSON.parse(await (await import('node:fs/promises')).readFile(opts.stateFile, 'utf8'));
      assert.equal(Object.values(ledger.events)[0].status, 'completed');
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
  it('records a failed execution without reporting success or replaying it on restart', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'twc-failed-'));
    const now = new Date(2026, 9, 23, 12, 0), schedule = { ...s('failed-id', ['Fri'], '12:00', '13:00'), name: 'Lunch', playlistId: 'playlist' };
    const logs = []; let attempts = 0;
    const opts = { stateFile: path.join(dir, 'runs.json'), now: () => now, getSchedules: async () => ({ settings: { schedulerEnabled: true }, schedules: [schedule] }), execute: async () => { attempts++; throw new Error('No active Spotify device'); }, recoverQuiet: async () => {}, enforceQuiet: async () => false, log: async (_level, message) => logs.push(message) };
    try {
      await new ScheduleCoordinator(opts).tick();
      await new ScheduleCoordinator(opts).tick('wake');
      const ledger = JSON.parse(await (await import('node:fs/promises')).readFile(opts.stateFile, 'utf8'));
      assert.equal(attempts, 1);
      assert.equal(Object.values(ledger.events)[0].status, 'failed');
      assert.ok(logs.some(message => message.includes('failed') && message.includes('No active Spotify device')));
      assert.ok(!logs.some(message => message.includes('succeeded')));
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
  it('fails a scheduled playback after Spotify 403 and does not retry or record success', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'twc-scheduled-403-'));
    const now = new Date(2026, 9, 23, 12, 0), playlistId = 'ABCDEFGHIJKLMNOPQRSTUV', schedule = { ...s('spotify-403', ['Fri'], '12:00', '13:00'), name: 'Lunch', playlistId };
    const logs = []; let playRequests = 0;
    const options = { stateFile: path.join(dir, 'runs.json'), now: () => now, getSchedules: async () => ({ settings: { schedulerEnabled: true }, schedules: [schedule] }), recoverQuiet: async () => {}, enforceQuiet: async () => false, log: async (_level, message) => logs.push(message), execute: async (event) => startScheduledPlayback({ playlistId: event.schedule.playlistId, getPlayback: async () => ({ actions: { disallows: {} } }), getDevices: async () => [{ id: 'fresh-device', is_active: true, is_restricted: false }], transfer: async () => {}, play: async (deviceId, playlistUri) => { playRequests++; assert.equal(playlistUri, `spotify:playlist:${playlistId}`); await requestSpotifyApi({ method: 'PUT', endpoint: `/me/player/play?device_id=${deviceId}`, body: { context_uri: playlistUri }, getAccessToken: async () => 'token', refreshAccessToken: async () => 'unused', fetcher: async () => new Response(JSON.stringify({ error: { status: 403, message: 'Restriction violated', reason: 'PREMIUM_REQUIRED' } }), { status: 403 }) }); } }) };
    try {
      const coordinator = new ScheduleCoordinator(options);
      await coordinator.tick();
      await coordinator.tick('wake');
      const ledger = JSON.parse(await (await import('node:fs/promises')).readFile(options.stateFile, 'utf8'));
      assert.equal(playRequests, 1);
      assert.equal(Object.values(ledger.events)[0].status, 'failed');
      assert.ok(Object.values(ledger.events)[0].error.includes('PREMIUM_REQUIRED'));
      assert.ok(logs.some(message => message.includes('PREMIUM_REQUIRED')));
      assert.ok(!logs.some(message => message.includes('succeeded')));
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
  it('preserves and quarantines malformed scheduler ledger data instead of aborting on token-like text', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'twc-ledger-'));
    const file = path.join(dir, 'runs.json');
    try {
      await (await import('node:fs/promises')).writeFile(file, 'mPnZCqyW4');
      const logs = [];
      const coordinator = new ScheduleCoordinator({ stateFile: file, getSchedules: async () => ({ settings: { schedulerEnabled: true }, schedules: [] }), execute: async () => {}, recoverQuiet: async () => {}, enforceQuiet: async () => false, log: async (_level, message) => logs.push(message) });
      assert.equal(await coordinator.claim('once'), true);
      const files = await (await import('node:fs/promises')).readdir(dir);
      assert.ok(files.some(name => name.startsWith('runs.json.invalid-')));
      assert.ok(logs.some(message => message.includes('original data preserved')));
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
});
describe('scheduler missed-event and crash recovery', () => {
  const at = (hour, minute, second = 0) => new Date(2026, 9, 23, hour, minute, second);
  const optsFor = (dir, now, schedules, extras = {}) => ({
    stateFile: path.join(dir, 'runs.json'),
    now: () => now,
    getSchedules: async () => ({ settings: { schedulerEnabled: true, missedSchedulePolicy: 'skip' }, schedules, ...extras }),
    execute: async () => {}, recoverQuiet: async () => {}, enforceQuiet: async () => false, log: async () => {}, wait: async () => {},
  });
  it('loads the saved default after restart and uses a newly saved URI at the next scheduled start', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'twc-default-playlist-'));
    const settingsFile = path.join(dir, 'settings.json');
    const [playlistA, playlistB, override] = ['A', 'B', 'C'].map(letter => letter.repeat(22));
    const uri = id => `spotify:playlist:${id}`;
    const save = id => writeFile(settingsFile, JSON.stringify(defaultPlaylistSettings(id, uri(id))));
    const load = async () => JSON.parse(await readFile(settingsFile, 'utf8'));
    const schedules = [
      { ...s('first', ['Fri'], '12:00', '12:01'), playlistId: playlistA },
      { ...s('next', ['Fri'], '12:02', '13:00'), playlistId: playlistA },
    ];
    const commands = [];
    let playing = null;
    let ended;
    const coordinator = now => new ScheduleCoordinator({
      ...optsFor(dir, now, schedules),
      execute: async event => {
        if (event.boundary === 'end') {
          ended = event.startedPlaylistUri;
          return;
        }
        const playlistUri = scheduledPlaylistUri(await load(), event.schedule.playlistId, event.overridePlaylistId);
        await startScheduledPlayback({
          playlistId: playlistUri,
          getPlayback: async () => playing,
          getDevices: async () => [{ id: 'desktop', is_active: true }],
          transfer: async () => assert.fail('Active device should be reused'),
          play: async (deviceId, context) => {
            const command = playlistPlaybackCommand(context, deviceId);
            commands.push(command.body.context_uri);
            playing = { is_playing: true, context: { uri: command.body.context_uri } };
          },
        });
        return { playlistUri };
      },
    });
    try {
      await save(playlistA);
      assert.deepEqual(await load(), { defaultPlaylist: playlistA, defaultPlaylistUri: uri(playlistA) });
      await coordinator(at(12, 0)).tick('startup');
      await save(playlistB);
      assert.deepEqual(commands, [uri(playlistA)]);
      await coordinator(at(12, 1)).tick('startup');
      assert.equal(ended, uri(playlistA));
      await coordinator(at(12, 2)).tick('startup');
      assert.deepEqual(commands, [uri(playlistA), uri(playlistB)]);
      assert.equal(scheduledPlaylistUri(await load(), playlistA, override), uri(playlistB));
      assert.equal(scheduledPlaylistUri({}, playlistA, override), uri(override));
      assert.equal(scheduledPlaylistUri({ defaultPlaylist: playlistA }, playlistB), uri(playlistA));
      assert.equal(scheduledPlaylistUri({}, playlistA), uri(playlistA));
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
  it('enumerates missed local-time boundaries including overnight ends', () => {
    const overnight = { ...s('overnight-recovery', ['Fri'], '23:00', '01:00'), quiet: true };
    const events = schedulerBoundariesBetween([overnight], at(23, 59), new Date(2026, 9, 24, 1, 1));
    assert.deepEqual(events.map(event => event.boundary), ['end']);
    assert.match(events[0].key, /2026-10-24:01:00$/);
  });
  it('recovers only the latest recent missed music start when configured and skips its older overlap', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'twc-missed-latest-'));
    const schedules = [
      { ...s('older', ['Fri'], '12:00', '13:00'), name: 'Older', playlistId: 'older-playlist' },
      { ...s('latest', ['Fri'], '12:01', '13:01'), name: 'Latest', playlistId: 'latest-playlist' },
    ];
    const executed = [];
    const opts = { ...optsFor(dir, at(12, 2, 30), schedules), getSchedules: async () => ({ settings: { schedulerEnabled: true, missedSchedulePolicy: 'latest-within-5-minutes' }, schedules }) };
    opts.execute = async event => executed.push(event.schedule.id);
    try {
      await new ScheduleCoordinator(opts).tick('startup');
      const ledger = JSON.parse(await readFile(opts.stateFile, 'utf8'));
      assert.deepEqual(executed, ['latest']);
      assert.equal(ledger.events['latest:start:2026-10-23:12:01'].status, 'completed');
      assert.equal(ledger.events['older:start:2026-10-23:12:00'].status, 'skipped');
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
  it('skips recent missed starts under the default recovery policy', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'twc-missed-default-'));
    const schedule = { ...s('default-skip', ['Fri'], '12:01', '13:01'), playlistId: 'playlist' };
    let attempts = 0;
    try {
      await new ScheduleCoordinator(optsFor(dir, at(12, 2), [schedule])).tick('wake');
      const ledger = JSON.parse(await readFile(path.join(dir, 'runs.json'), 'utf8'));
      assert.equal(attempts, 0);
      assert.equal(ledger.events['default-skip:start:2026-10-23:12:01'].status, 'skipped');
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
  it('skips an expired missed start even when latest-within-five-minutes is selected', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'twc-missed-expired-'));
    const schedule = { ...s('expired', ['Fri'], '11:56', '12:30'), name: 'Expired', playlistId: 'playlist' };
    const executed = [];
    const opts = { ...optsFor(dir, at(12, 2), [schedule]), getSchedules: async () => ({ settings: { schedulerEnabled: true, missedSchedulePolicy: 'latest-within-5-minutes' }, schedules: [schedule] }) };
    opts.execute = async event => executed.push(event.schedule.id);
    try {
      await writeFile(opts.stateFile, JSON.stringify({ version: 3, meta: { lastObservedAt: at(11, 50).toISOString() }, events: {} }));
      await new ScheduleCoordinator(opts).tick('startup');
      const ledger = JSON.parse(await readFile(opts.stateFile, 'utf8'));
      assert.deepEqual(executed, []);
      assert.equal(ledger.events['expired:start:2026-10-23:11:56'].status, 'skipped');
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
  it('retries a transient Spotify failure a bounded number of times and records completion', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'twc-scheduler-retry-'));
    const schedule = { ...s('retry', ['Fri'], '12:00', '13:00'), name: 'Retry', playlistId: 'playlist' };
    let attempts = 0;
    const opts = optsFor(dir, at(12, 0), [schedule]);
    opts.execute = async () => { attempts++; if (attempts < 2) throw new Error('Spotify network request failed (PUT /me/player/play): offline'); };
    try {
      await new ScheduleCoordinator(opts).tick();
      const ledger = JSON.parse(await readFile(opts.stateFile, 'utf8'));
      assert.equal(attempts, 2);
      assert.equal(ledger.events['retry:start:2026-10-23:12:00'].status, 'completed');
      assert.equal(ledger.events['retry:start:2026-10-23:12:00'].attempts, 2);
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
  it('retries a temporarily missing Spotify device but keeps the retry count bounded', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'twc-scheduler-device-retry-'));
    const schedule = { ...s('device-retry', ['Fri'], '12:00', '13:00'), playlistId: 'playlist' };
    let attempts = 0;
    const opts = optsFor(dir, at(12, 0), [schedule]);
    opts.execute = async () => { attempts++; if (attempts === 1) throw new Error('Spotify returned no available controllable playback device.'); };
    try {
      await new ScheduleCoordinator(opts).tick();
      const ledger = JSON.parse(await readFile(opts.stateFile, 'utf8'));
      assert.equal(attempts, 2);
      assert.equal(ledger.events['device-retry:start:2026-10-23:12:00'].status, 'completed');
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
  it('records an intentional skip separately from a completed Spotify operation', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'twc-scheduler-skipped-'));
    const schedule = { ...s('intentional-skip', ['Fri'], '12:00', '13:00'), playlistId: 'playlist' };
    const opts = optsFor(dir, at(12, 0), [schedule]);
    opts.execute = async () => ({ skipped: 'Quiet Hours are still active.' });
    try {
      await new ScheduleCoordinator(opts).tick();
      const ledger = JSON.parse(await readFile(opts.stateFile, 'utf8'));
      assert.equal(ledger.events['intentional-skip:start:2026-10-23:12:00'].status, 'skipped');
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
  it('stops retrying after three transient failures and does not retry on later wake ticks', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'twc-scheduler-retry-limit-'));
    const schedule = { ...s('retry-limit', ['Fri'], '12:00', '13:00'), playlistId: 'playlist' };
    let attempts = 0;
    const opts = optsFor(dir, at(12, 0), [schedule]);
    opts.execute = async () => { attempts++; throw new Error('Spotify request failed (503)'); };
    try {
      const coordinator = new ScheduleCoordinator(opts);
      await coordinator.tick();
      await coordinator.tick('wake');
      const ledger = JSON.parse(await readFile(opts.stateFile, 'utf8'));
      assert.equal(attempts, 3);
      assert.equal(ledger.events['retry-limit:start:2026-10-23:12:00'].status, 'failed');
      assert.equal(ledger.events['retry-limit:start:2026-10-23:12:00'].attempts, 3);
      assert.equal(ledger.events['retry-limit:start:2026-10-23:12:00'].retryable, false);
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
  it('recovers a persisted running event after a simulated crash', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'twc-scheduler-crash-'));
    const schedule = { ...s('crashed', ['Fri'], '12:00', '13:00'), name: 'Crashed', playlistId: 'playlist' };
    let attempts = 0;
    const opts = optsFor(dir, at(12, 1, 30), [schedule]);
    opts.execute = async () => { attempts++; };
    try {
      await writeFile(opts.stateFile, JSON.stringify({ version: 3, meta: { lastObservedAt: at(11, 59).toISOString() }, events: { 'crashed:start:2026-10-23:12:00': { status: 'running', attempts: 1, updatedAt: at(12, 0).toISOString() } } }));
      await new ScheduleCoordinator(opts).tick('startup');
      const ledger = JSON.parse(await readFile(opts.stateFile, 'utf8'));
      assert.equal(attempts, 1);
      assert.equal(ledger.events['crashed:start:2026-10-23:12:00'].status, 'completed');
      assert.equal(ledger.events['crashed:start:2026-10-23:12:00'].attempts, 2);
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
  it('queues overlapping wake triggers and executes an occurrence only once', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'twc-scheduler-overlap-'));
    const schedule = { ...s('overlap', ['Fri'], '12:00', '13:00'), name: 'Overlap', playlistId: 'playlist' };
    const opts = optsFor(dir, at(12, 0), [schedule]);
    let attempts = 0, release, started;
    const isStarted = new Promise(resolve => { started = resolve; });
    opts.execute = async () => { attempts++; started(); await new Promise(resolve => { release = resolve; }); };
    try {
      const coordinator = new ScheduleCoordinator(opts);
      const first = coordinator.tick('startup');
      await isStarted;
      const wake = coordinator.tick('wake');
      release();
      await Promise.all([first, wake]);
      assert.equal(attempts, 1);
      const ledger = JSON.parse(await readFile(opts.stateFile, 'utf8'));
      assert.equal(ledger.events['overlap:start:2026-10-23:12:00'].status, 'completed');
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
  it('waits for an in-flight operation during clean shutdown and records its outcome', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'twc-scheduler-shutdown-'));
    const schedule = { ...s('shutdown', ['Fri'], '12:00', '13:00'), playlistId: 'playlist' };
    const opts = optsFor(dir, at(12, 0), [schedule]);
    let release, started, stopped = false;
    const isStarted = new Promise(resolve => { started = resolve; });
    opts.execute = async () => { started(); await new Promise(resolve => { release = resolve; }); };
    try {
      const coordinator = new ScheduleCoordinator(opts);
      const ticking = coordinator.tick();
      await isStarted;
      const stopping = coordinator.stop().then(() => { stopped = true; });
      await new Promise(resolve => setTimeout(resolve, 0));
      assert.equal(stopped, false);
      release();
      await Promise.all([ticking, stopping]);
      const ledger = JSON.parse(await readFile(opts.stateFile, 'utf8'));
      assert.equal(stopped, true);
      assert.equal(ledger.events['shutdown:start:2026-10-23:12:00'].status, 'completed');
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
  it('re-applies active Quiet Hours once after wake without replaying its missed music start', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'twc-quiet-wake-'));
    const schedule = { ...s('quiet-wake', ['Fri'], '10:00', '13:00'), quiet: true };
    let recovered = 0, executed = 0;
    const opts = optsFor(dir, at(11, 0), [schedule]);
    opts.execute = async () => { executed++; };
    opts.recoverQuiet = async () => { recovered++; };
    try {
      const coordinator = new ScheduleCoordinator(opts);
      await coordinator.tick('wake');
      await coordinator.tick('wake');
      assert.equal(executed, 0);
      assert.equal(recovered, 1);
      const ledger = JSON.parse(await readFile(opts.stateFile, 'utf8'));
      assert.equal(ledger.events['quiet-wake:quiet-recovery:2026-10-23'].status, 'completed');
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
});
describe('quiet-hour playback restoration', () => {
  it('captures active playback context and seeks back to the prior track position', () => {
    const saved = captureQuietPlayback({ is_playing: true, context: { uri: 'spotify:playlist:p' }, item: { uri: 'spotify:track:t' }, progress_ms: 12345 });
    assert.deepEqual(quietRestorePlan(saved), { context_uri: 'spotify:playlist:p', offset: { uri: 'spotify:track:t' }, positionMs: 12345 });
  });
  it('does not resume playback that was already paused before quiet hours', () => {
    assert.equal(quietRestorePlan(captureQuietPlayback({ is_playing: false, context: { uri: 'spotify:playlist:p' } })), null);
  });
  it('does not resume when no playback device or context was available', () => {
    assert.equal(quietRestorePlan(captureQuietPlayback(null)), null);
  });
  it('retains a persisted snapshot across restart and allows the end boundary to restore it', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'twc-quiet-'));
    const file = path.join(dir, 'quiet.json');
    try {
      const beforeRestart = captureQuietPlayback({ is_playing: true, context: { uri: 'spotify:playlist:restart' }, progress_ms: 8000 });
      await (await import('node:fs/promises')).writeFile(file, JSON.stringify(beforeRestart));
      const afterRestart = JSON.parse(await (await import('node:fs/promises')).readFile(file, 'utf8'));
      assert.equal(quietRestorePlan(afterRestart).context_uri, 'spotify:playlist:restart');
      assert.equal(quietRestorePlan(afterRestart).positionMs, 8000);
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
});
describe('Spotify Pause verification', () => {
  const playback = (id, is_playing) => ({ device: { id }, is_playing });
  const verify = (id, states, overrides = {}) => {
    const events = [];
    let index = 0;
    const result = pauseSpotifyPlayback(id, {
      pause: async target => { events.push(['pause', target]); return null; },
      onAccepted: () => events.push('accepted'),
      getPlayback: async () => {
        events.push('read');
        return states[Math.min(index++, states.length - 1)];
      },
      getDevices: async () => { events.push('devices'); return [{ id }]; },
      intervalMs: 5,
      timeoutMs: 150,
      ...overrides,
    });
    return { result, events };
  };

  it('confirms a local pause after Spotify accepts it with an empty response', async () => {
    const paused = playback('local', false);
    const { result, events } = verify('local', [paused]);
    assert.equal(await result, paused);
    assert.deepEqual(events, [['pause', 'local'], 'accepted', 'read']);
  });

  it('waits for a delayed remote pause and ignores a paused state from Client', async () => {
    const paused = playback('remote', false);
    const { result, events } = verify('remote', [playback('remote', true), playback('local', false), playback('remote', true), paused]);
    assert.equal(await result, paused);
    assert.deepEqual(events, [['pause', 'remote'], 'accepted', 'read', 'read', 'read', 'read']);
  });

  it('checks availability once when the selected device disappears', async () => {
    let deviceReads = 0;
    const { result } = verify('remote', [null], {
      getDevices: async () => { deviceReads++; return [{ id: 'local' }]; },
    });
    await assert.rejects(result, /selected playback device became unavailable/);
    assert.equal(deviceReads, 1);
  });

  it('reports a device switch when playback stays on another device', async () => {
    await assert.rejects(verify('remote', [playback('local', false)]).result, /playback moved to another device/);
  });

  it('reports playback still active after polling without a device-list request', async () => {
    const { result, events } = verify('remote', [playback('remote', true)]);
    await assert.rejects(result, /still active.*timed out/);
    assert.ok(events.filter(event => event === 'read').length > 1);
    assert.equal(events.includes('devices'), false);
  });

  it('distinguishes command rejection, an unavailable target, and connection loss', async () => {
    for (const [error, expected] of [
      ['Spotify denied the operation (403)', /Spotify rejected Pause/],
      ['Spotify could not find the device (404)', /device is unavailable/],
    ]) {
      const { result, events } = verify('remote', [], { pause: async () => { throw new Error(error); } });
      await assert.rejects(result, expected);
      assert.deepEqual(events, []);
    }
    const { result } = verify('remote', [], {
      getPlayback: async () => { throw new Error('Spotify network request failed'); },
    });
    await assert.rejects(result, /accepted Pause.*connection was lost/);
  });
});

describe('Spotify authorization and API errors', () => {
  it('classifies authentication, network, missing device, and playback failures separately', () => {
    assert.equal(classifySpotifyHealth({ authenticated: false }).state, 'disconnected');
    assert.equal(classifySpotifyHealth({ authenticated: true, error: new Error('Spotify authorization expired. Reconnect Spotify.') }).state, 'authentication-required');
    assert.equal(classifySpotifyHealth({ authenticated: true, error: new Error('Spotify network request failed: offline') }).state, 'reconnecting');
    assert.equal(classifySpotifyHealth({ authenticated: true, error: new Error('Spotify request failed (403)') }).state, 'playback-error');
    assert.equal(classifySpotifyHealth({ authenticated: true, devices: [] }).state, 'no-playback-device');
    assert.equal(classifySpotifyHealth({ authenticated: true, devices: [{ id: 'secret-id', name: 'Desktop', is_active: true }] }).deviceKey, 'secret-id');
  });
  it('only recovers a confirmed unexpected stop inside an active scheduled music window', () => {
    const base = { previouslyPlaying: true, currentlyPlaying: false, schedulerEnabled: true, quiet: false, announcementBusy: false, announcementWindowActive: false, activeMusicSchedule: true };
    assert.equal(shouldRecoverUnexpectedStop(base), true);
    for (const change of [{ previouslyPlaying: false }, { currentlyPlaying: true }, { schedulerEnabled: false }, { quiet: true }, { announcementBusy: true }, { announcementWindowActive: true }, { activeMusicSchedule: false }]) assert.equal(shouldRecoverUnexpectedStop({ ...base, ...change }), false);
  });
  it('retries safe temporary failures with bounded backoff and honors Retry-After', async () => {
    let attempts = 0; const waits = [];
    const response = await requestSpotifyApi({ method: 'PUT', endpoint: '/me/player/pause', getAccessToken: async () => 'x', refreshAccessToken: async () => 'y', wait: async ms => waits.push(ms), fetcher: async () => ++attempts === 1 ? new Response('slow down', { status: 429, headers: { 'Retry-After': '2' } }) : new Response(null, { status: 204 }) });
    assert.equal(response, null); assert.equal(attempts, 2); assert.deepEqual(waits, [2000]);
    attempts = 0; waits.length = 0;
    await assert.rejects(requestSpotifyApi({ method: 'POST', endpoint: '/me/player/next', getAccessToken: async () => 'x', refreshAccessToken: async () => 'y', wait: async ms => waits.push(ms), fetcher: async () => { attempts++; return new Response('unavailable', { status: 503 }); } }), /503/);
    assert.equal(attempts, 1); assert.equal(waits.length, 0);
  });
  it('polls device activation after transfer instead of failing on the first inactive response', async () => {
    const playlistId = 'ABCDEFGHIJKLMNOPQRSTUV'; let deviceReads = 0; let stateReads = 0; let plays = 0;
    const result = await startScheduledPlayback({
      playlistId, transitionTimeoutMs: 500, pollIntervalMs: 1, wait: async () => {},
      getPlayback: async () => { stateReads++; return plays > 0 ? { is_playing: true, context: { uri: `spotify:playlist:${playlistId}` } } : { is_playing: false }; },
      getDevices: async () => [{ id: 'desktop', is_active: ++deviceReads > 2, is_restricted: false }],
      transfer: async () => {}, play: async () => { plays++; },
    });
    assert.equal(result.transferred, true);
    assert.ok(deviceReads > 2);
    assert.equal(plays, 1);
  });
  it('does not send another Play when the requested playlist starts during transfer', async () => {
    const playlistId = 'ABCDEFGHIJKLMNOPQRSTUV'; let reads = 0; let plays = 0;
    const result = await startScheduledPlayback({
      playlistId,
      getPlayback: async () => ++reads === 1 ? { is_playing: false } : { is_playing: true, context: { uri: `spotify:playlist:${playlistId}` } },
      getDevices: async () => [{ id: 'desktop', is_active: false, is_restricted: false }],
      transfer: async () => {}, play: async () => { plays++; },
    });
    assert.equal(result.transferred, true);
    assert.equal(plays, 0);
  });
  it('does not duplicate Play when the playlist is already playing', async () => {
    const playlistId = 'ABCDEFGHIJKLMNOPQRSTUV'; let transfers = 0; let plays = 0;
    const result = await startScheduledPlayback({
      playlistId,
      getPlayback: async () => ({ is_playing: true, context: { uri: `spotify:playlist:${playlistId}` } }),
      getDevices: async () => [{ id: 'desktop', is_active: true, is_restricted: false }],
      transfer: async () => { transfers++; }, play: async () => { plays++; },
    });
    assert.equal(result.transferred, false);
    assert.equal(transfers + plays, 0);
  });
  it('times out when Spotify never activates the transferred device', async () => {
    await assert.rejects(startScheduledPlayback({
      playlistId: 'ABCDEFGHIJKLMNOPQRSTUV', transitionTimeoutMs: 0,
      getPlayback: async () => ({ is_playing: false }), getDevices: async () => [{ id: 'desktop', is_active: false, is_restricted: false }],
      transfer: async () => {}, play: async () => assert.fail('Play must wait for activation'),
    }), /confirmation timeout/);
  });
  it('only launches Spotify when the explicit launch check confirms it is closed', () => {
    assert.equal(shouldLaunchSpotifyDesktop(true), false);
    assert.equal(shouldLaunchSpotifyDesktop(null), false);
    assert.equal(shouldLaunchSpotifyDesktop(false), true);
  });
  it('ignores a stale playback-state device ID and uses the fresh active device list', async () => {
    const playlistId = 'ABCDEFGHIJKLMNOPQRSTUV'; const calls = []; let stateReads = 0;
    const result = await startScheduledPlayback({
      playlistId,
      getPlayback: async () => ++stateReads === 1
        ? ({ device: { id: 'stale-id', is_active: true }, actions: { disallows: {} } })
        : stateReads === 2 ? ({ is_playing: false, actions: { disallows: {} } })
          : ({ is_playing: true, context: { uri: `spotify:playlist:${playlistId}` }, actions: { disallows: {} } }),
      getDevices: async () => [{ id: 'new-current-id', name: 'Desktop', type: 'computer', is_active: true, is_restricted: false }],
      transfer: async () => assert.fail('An already active device must not be transferred.'),
      play: async (deviceId, playlistUri) => calls.push({ deviceId, playlistUri }),
    });
    assert.deepEqual(result, { deviceId: 'new-current-id', transferred: false });
    assert.deepEqual(calls, [{ deviceId: 'new-current-id', playlistUri: `spotify:playlist:${playlistId}` }]);
    assert.equal(stateReads, 3);
  });
  it('transfers to an available inactive desktop, refreshes state, and starts a paused playlist once', async () => {
    const playlistId = '0123456789012345678901'; const stages = []; const calls = []; let deviceReads = 0; let playbackReads = 0;
    const result = await startScheduledPlayback({
      playlistId,
      getPlayback: async () => {
        playbackReads++;
        if (playbackReads === 1) return { is_playing: false, device: { id: 'desktop', is_active: false }, actions: { disallows: {} } };
        if (playbackReads === 2) return { is_playing: false, device: { id: 'desktop', is_active: true }, actions: { disallows: {} } };
        if (playbackReads === 3) return { is_playing: false, context: { uri: `spotify:playlist:${playlistId}` } };
        return { is_playing: true, context: { uri: `spotify:playlist:${playlistId}` } };
      },
      getDevices: async () => {
        deviceReads++;
        return [{ id: 'desktop', name: 'Spotify Desktop', type: 'computer', is_active: deviceReads > 1, is_restricted: false, is_private_session: false }];
      },
      transfer: async id => calls.push({ type: 'transfer', id }),
      onDevices: (_devices, stage) => stages.push(stage),
      play: async (id, uri) => calls.push({ type: 'play', id, uri }),
    });
    assert.deepEqual(result, { deviceId: 'desktop', transferred: true });
    assert.deepEqual(stages, ['initial', 'after-transfer']);
    assert.deepEqual(calls, [
      { type: 'transfer', id: 'desktop' },
      { type: 'play', id: 'desktop', uri: `spotify:playlist:${playlistId}` },
    ]);
    assert.equal(deviceReads, 2);
    assert.equal(playbackReads, 4);
  });
  it('does not start the playlist when transfer fails or the device remains inactive', async () => {
    const playlistId = 'ABCDEFGHIJKLMNOPQRSTUV'; let starts = 0; let refreshes = 0;
    const common = { playlistId, transitionTimeoutMs: 0, getPlayback: async () => ({ actions: { disallows: {} } }), getDevices: async () => [{ id: 'desktop', is_active: refreshes++ > 0, is_restricted: false }], play: async () => { starts++; } };
    await assert.rejects(startScheduledPlayback({ ...common, transfer: async () => { throw new Error('Spotify denied transfer (403).'); } }), /denied transfer/);
    refreshes = 0;
    await assert.rejects(startScheduledPlayback({ ...common, getDevices: async () => [{ id: 'desktop', is_active: false, is_restricted: false }], transfer: async () => {} }), /confirmation timeout/);
    assert.equal(starts, 0);
  });
  it('does not report scheduled success when Spotify accepted play but playback is not confirmed', async () => {
    const playlistId = 'ABCDEFGHIJKLMNOPQRSTUV'; let reads = 0; let starts = 0;
    await assert.rejects(startScheduledPlayback({
      playlistId,
      getPlayback: async () => ++reads === 1 ? ({ actions: { disallows: {} } }) : ({ is_playing: false, context: { uri: `spotify:playlist:${playlistId}` } }),
      getDevices: async () => [{ id: 'active-device', is_active: true, is_restricted: false }],
      transfer: async () => {},
      play: async () => { starts++; },
      transitionTimeoutMs: 0,
    }), /playback could not be confirmed as started/);
    assert.equal(starts, 1);
    assert.equal(reads, 2);
  });
  it('logs all requested device diagnostics without exposing raw device IDs', () => {
    const sanitized = sanitizeSpotifyDevices([{ id: 'private-device-id', name: 'Desktop\nPlayer', type: 'computer', is_active: false, is_restricted: false, is_private_session: true }]);
    assert.deepEqual(sanitized, [{ device_id_present: true, name: 'Desktop Player', type: 'computer', is_active: false, is_restricted: false, is_private_session: true }]);
    assert.equal(JSON.stringify(sanitized).includes('private-device-id'), false);
  });
  it('rejects invalid playlist IDs before device transfer or start', async () => {
    let requests = 0;
    await assert.rejects(startScheduledPlayback({ playlistId: 'not-a-spotify-id', getPlayback: async () => { requests++; return null; }, getDevices: async () => [], transfer: async () => { requests++; }, play: async () => { requests++; } }), /invalid Spotify playlist ID/);
    assert.equal(requests, 0);
  });
  it('does not attempt playback on a restricted active device or when playback disallows it', async () => {
    let attempts = 0;
    const common = { playlistId: 'ABCDEFGHIJKLMNOPQRSTUV', getPlayback: async () => ({ actions: { disallows: {} } }), transfer: async () => {}, play: async () => { attempts++; } };
    await assert.rejects(startScheduledPlayback({ ...common, getDevices: async () => [{ id: 'restricted', is_active: true, is_restricted: true, name: 'TV' }] }), /restricted/);
    await assert.rejects(startScheduledPlayback({ ...common, getPlayback: async () => ({ actions: { disallows: { interrupting_playback: true } } }), getDevices: async () => [{ id: 'active', is_active: true, is_restricted: false }] }), /does not allow/);
    assert.equal(attempts, 0);
  });
  it('reports missing playback authorization scopes', () => {
    assert.deepEqual(missingPlaybackScopes('user-read-playback-state'), ['user-modify-playback-state']);
    assert.deepEqual(missingPlaybackScopes('user-read-playback-state user-modify-playback-state'), []);
  });
  it('handles Spotify 204 and empty success responses without JSON parsing', async () => {
    assert.equal(await readSpotifyResponse(new Response(null, { status: 204 })), null);
    assert.equal(await readSpotifyResponse(new Response('', { status: 200 })), null);
  });
  it('parses valid Spotify JSON responses', async () => {
    assert.deepEqual(await readSpotifyResponse(new Response('{"is_playing":true}', { status: 200, headers: { 'content-type': 'application/json' } })), { is_playing: true });
  });
  it('preserves plain-text details and HTTP status for common Spotify errors', async () => {
    for (const [status, detail] of [[401, 'expired'], [403, 'restricted'], [404, 'missing device'], [429, 'slow down']]) {
      const response = new Response(detail, { status, headers: { 'retry-after': '19' } });
      await assert.rejects(readSpotifyResponse(response), error => error.message.includes(String(status)) && error.message.includes(detail));
    }
    await assert.rejects(readSpotifyResponse(new Response('slow down', { status: 429, headers: { 'retry-after': '19' } })), /19 seconds/);
  });
  it('refreshes once after 401, accepts a 204 playback command, and does not retry repeatedly', async () => {
    let attempts = 0, refreshes = 0;
    const ok = await requestSpotifyApi({ method: 'POST', endpoint: '/me/player/next?device_id=d', getAccessToken: async () => 'old', refreshAccessToken: async () => { refreshes++; return 'fresh'; }, fetcher: async () => { attempts++; return attempts === 1 ? new Response('expired', { status: 401 }) : new Response(null, { status: 204 }); } });
    assert.equal(ok, null);
    assert.equal(attempts, 2);
    assert.equal(refreshes, 1);
    attempts = 0;
    await assert.rejects(requestSpotifyApi({ method: 'PUT', endpoint: '/me/player/play', getAccessToken: async () => 'old', refreshAccessToken: async () => { refreshes++; return 'fresh'; }, fetcher: async () => { attempts++; return new Response('still unauthorized', { status: 401 }); } }), /401/);
    assert.equal(attempts, 2);
  });
  it('reports network failures and timeout errors clearly', async () => {
    await assert.rejects(requestSpotifyApi({ method: 'PUT', endpoint: '/me/player/pause', getAccessToken: async () => 'x', refreshAccessToken: async () => 'y', fetcher: async () => { throw new TypeError('offline'); } }), /network request failed.*offline/);
    await assert.rejects(requestSpotifyApi({ method: 'PUT', endpoint: '/me/player/pause', getAccessToken: async () => 'x', refreshAccessToken: async () => 'y', fetcher: async () => { const error = new Error('timed out'); error.name = 'TimeoutError'; throw error; } }), /request timed out/);
  });
  it('sends real playback controls and reports a rejected command', async () => {
    const command = playbackCommand('previous', 'd');
    assert.equal(await requestSpotifyApi({ ...command, getAccessToken: async () => 'x', refreshAccessToken: async () => 'y', fetcher: async (_url, init) => { assert.equal(init.method, 'POST'); return new Response(null, { status: 204 }); } }), null);
    await assert.rejects(requestSpotifyApi({ ...playbackCommand('play', 'd'), getAccessToken: async () => 'x', refreshAccessToken: async () => 'y', fetcher: async () => new Response('{"error":{"message":"device is restricted"}}', { status: 403 }) }), /403.*device is restricted/);
  });
  it('parses a valid secure token and reports malformed JSON without exposing credential text', () => {
    assert.deepEqual(parseSecureToken('{"access_token":"test-access"}'), { access_token: 'test-access' });
    assert.throws(() => parseSecureToken('mPnZCqyW4'), /not valid token JSON/);
    assert.throws(() => parseSecureToken('mPnZCqyW4'), error => !error.message.includes('mPnZCqyW4'));
  });
  it('uses Spotify playback endpoints and methods with the active device id', () => {
    assert.deepEqual(playbackCommand('play', 'device 1'), { method: 'PUT', endpoint: '/me/player/play?device_id=device%201' });
    assert.deepEqual(playbackCommand('pause', 'd'), { method: 'PUT', endpoint: '/me/player/pause?device_id=d' });
    assert.deepEqual(playbackCommand('previous', 'd'), { method: 'POST', endpoint: '/me/player/previous?device_id=d' });
    assert.deepEqual(playbackCommand('next', 'd'), { method: 'POST', endpoint: '/me/player/next?device_id=d' });
    assert.deepEqual(transferPlaybackCommand('device 1'), { method: 'PUT', endpoint: '/me/player', body: { device_ids: ['device 1'], play: false } });
    assert.deepEqual(playlistPlaybackCommand('spotify:playlist:ABCDEFGHIJKLMNOPQRSTUV', 'device 1'), { method: 'PUT', endpoint: '/me/player/play?device_id=device%201', body: { context_uri: 'spotify:playlist:ABCDEFGHIJKLMNOPQRSTUV' } });
    assert.throws(() => playlistPlaybackCommand('spotify:playlist:bad', 'device'), /Invalid Spotify playlist URI/);
    assert.equal(activeDeviceId(null, [{ id: 'inactive', is_active: false }]), null);
    assert.equal(activeDeviceId(null, [{ id: 'active', is_active: true }]), 'active');
    assert.equal(activeDeviceId(null, [{ id: 'restricted', is_active: true, is_restricted: true }]), null);
  });

  it('displays the active Spotify device independently of the controllable device', () => {
    const remote = { name: 'STA-OTC-001', is_active: true, is_restricted: true };
    const inactive = { name: 'Another Spotify device', is_active: false };
    assert.equal(activePlaybackDeviceName({ device: remote, is_playing: true }, [inactive]), remote.name);
    assert.equal(activePlaybackDeviceName(null, [inactive, remote]), remote.name);
    assert.equal(activePlaybackDeviceName(null, [inactive]), null);
  });

  it('keeps controls blocked until both audio types finish, in either order', () => {
    for (const [first, second] of [['announcement', 'advertisement'], ['advertisement', 'announcement']]) {
      const audio = new RendererAudioActivity();
      assert.deepEqual(audio.status(), { announcement: false, advertisement: false, blocked: false });
      audio.start(first, 1);
      assert.equal(audio.status()[first], true);
      assert.equal(audio.status().blocked, true);
      audio.start(second, 1);
      assert.deepEqual(audio.status(), { announcement: true, advertisement: true, blocked: true });
      audio.finish(first, 1);
      assert.equal(audio.status()[first], false);
      assert.equal(audio.status()[second], true);
      assert.equal(audio.status().blocked, true);
      audio.finish(second, 1);
      assert.equal(audio.status().blocked, false);
    }
  });

  it('ignores stale cancellations and preserves scheduled announcement status across renderer reloads', () => {
    const audio = new RendererAudioActivity();
    const scheduled = { active: 'scheduled-announcement', windowActive: false };
    audio.start('advertisement', 1);
    audio.start('advertisement', 2, true);
    audio.finish('advertisement', 1);
    assert.deepEqual(audio.status(scheduled), { announcement: true, advertisement: true, blocked: true });
    assert.equal(audio.clear(), true);
    assert.deepEqual(audio.status(scheduled), { announcement: true, advertisement: false, blocked: true });
    assert.equal(audio.status().blocked, false);
    assert.deepEqual(audio.status({ active: null, windowActive: true }), { announcement: false, advertisement: false, blocked: true });
  });
  it('accepts a one-time local callback with the matching state', () => {
    assert.deepEqual(validateOAuthCallback('http://127.0.0.1:43821/callback?code=abc&state=xyz', 'http://127.0.0.1:43821/callback', 'xyz'), { code: 'abc' });
  });
  it('rejects a mismatched state and a callback from another origin', () => {
    assert.throws(() => validateOAuthCallback('http://127.0.0.1:43821/callback?code=abc&state=bad', 'http://127.0.0.1:43821/callback', 'xyz'), /state did not match/);
    assert.throws(() => validateOAuthCallback('http://127.0.0.2:43821/callback?code=abc&state=xyz', 'http://127.0.0.1:43821/callback', 'xyz'), /expected local redirect/);
  });
  it('explains Spotify rate limits using Retry-After', () => assert.match(spotifyHttpError(429, '17'), /17 seconds/));
});

it('projects configured announcements and advertisements regardless of Client playback assignments', () => {
  const now = new Date(2026, 10, 26, 8);
  const store = {
    settings: { schedulerEnabled: true },
    schedules: [
      { id: 'music', name: 'Morning music', days: ['Thu'], start: '07:00', end: '10:00', enabled: true },
      { id: 'quiet', name: 'Quiet Hours', days: ['Thu'], start: '07:30', end: '08:30', enabled: true, quiet: true },
    ],
    exceptions: [{ date: '2026-11-27', type: 'skip' }],
    playlists: [],
    announcements: [{ id: 'announcement', enabled: true }],
    advertisements: [{ id: 'ad', enabled: true }],
    announcementSchedules: [
      { id: 'unassigned', name: 'Other Client', days: ['Thu'], start: '08:35', end: '09:00', firstAnnouncementId: 'announcement', enabled: true },
      { id: 'holiday', name: 'Holiday announcement', date: '2026-11-27', time: '08:45', announcementId: 'announcement', enabled: true },
      { id: 'assigned', name: 'Opening announcement', date: '2026-11-26', repeat: 'yearly', time: '09:15', announcementId: 'announcement', enabled: true },
    ],
    advertisementSchedules: [
      { id: 'repeat', name: 'Offers', days: ['Thu'], type: 'repeat', start: '08:00', end: '10:00', repeatIntervalMinutes: 15, advertisementIds: ['ad'], enabled: true },
      { id: 'random', name: 'Random offers', days: ['Thu'], type: 'random', start: '08:00', end: '11:00', advertisementIds: ['ad'], enabled: true },
    ],
  };
  const assignment = { announcements: [], advertisements: [] };
  const randomTimes = new Map([['random', new Date(2026, 10, 26, 8, 45).getTime()]]);
  assert.deepEqual(clientUpcomingActions(store, assignment, randomTimes, now).map(action => [action.title, action.description, action.recurrence]), [
    ['THU 26/11/2026 @ 8:30 AM', 'Quiet Hours  |  Quiet Hours end', 'Thu'],
  ]);
  const changed = clientUpcomingActions(store, assignment, randomTimes, new Date(2026, 10, 26, 8, 40));
  assert.deepEqual(changed.map(action => action.description), ['Offers  |  Play advertisement']);
  assert.equal(changed[0].recurrence, 'Thu  ·  Every 15 minutes');
  const afterAd = new Date(2026, 10, 26, 8, 46);
  const clientAction = clientUpcomingActions(store, assignment, randomTimes, afterAd)[0];
  assert.equal(clientAction.description, 'Offers  |  Play advertisement');
  const mainAction = remoteScheduleSummary(store, afterAd, randomTimes).nextAction;
  assert.deepEqual(clientAction, {
    title: mainAction.title, description: mainAction.description, at: mainAction.at, recurrence: mainAction.recurrence,
  });
  const assignedAction = clientUpcomingActions(store, { announcements: ['assigned'], advertisements: ['repeat'] }, randomTimes, afterAd)[0];
  assert.deepEqual(assignedAction, clientAction);
  assert.deepEqual(clientUpcomingActions({ ...store, schedules: [] }, assignment, randomTimes, now)
    .map(action => action.description), ['Offers  |  Play advertisement']);
});

it('selects the same earliest configured action for Main and Client dashboards', () => {
  const now = new Date(2026, 10, 26, 8);
  const store = {
    settings: { schedulerEnabled: true },
    schedules: [{ id: 'music', name: 'Morning music', days: ['Thu'], start: '09:00', end: '10:00', enabled: true }],
    exceptions: [], playlists: [],
    announcements: [{ id: 'announcement', enabled: true }],
    announcementSchedules: [{ id: 'unassigned-announcement', name: 'Opening announcement', date: '2026-11-26', time: '08:15', announcementId: 'announcement', enabled: true }],
    advertisements: [{ id: 'advertisement', enabled: true }],
    advertisementSchedules: [{ id: 'unassigned-ad', name: 'Offers', type: 'weekly', days: ['Thu'], start: '08:00', end: '09:00', times: ['08:20'], advertisementIds: ['advertisement'], enabled: true }],
  };
  const assignment = { announcements: [], advertisements: [] };
  const randomTimes = new Map();
  const compare = (at, description) => {
    const main = remoteScheduleSummary(store, at, randomTimes).nextAction;
    const client = clientUpcomingActions(store, assignment, randomTimes, at)[0];
    assert.equal(main.description, description);
    assert.deepEqual(client, { title: main.title, description: main.description, at: main.at, recurrence: main.recurrence });
  };

  compare(now, 'Opening announcement  |  Play announcement');
  store.announcementSchedules[0].time = '08:45';
  compare(now, 'Offers  |  Play advertisement');
  store.advertisementSchedules[0].enabled = false;
  store.announcementSchedules[0].time = '09:15';
  compare(now, 'Morning music  |  Start Spotify');
  store.schedules = [{ id: 'quiet', name: 'Quiet Hours', days: ['Thu'], start: '08:01', end: '08:45', enabled: true, quiet: true }];
  compare(now, 'Quiet Hours  |  Quiet Hours begin – Pause Spotify');
  store.announcementSchedules[0].time = '08:00';
  compare(now, 'Quiet Hours  |  Quiet Hours begin – Pause Spotify');
});

it('requires confirmation before changing playlists and keeps the saved Default Playlist', async () => {
  assert.equal((remotePage.match(/id="change-playlist"/g) || []).length, 1);
  assert.match(remotePage, /<section class="info-card">(?:(?!<\/section>).)*id="default-playlist"(?:(?!<\/section>).)*id="change-playlist"[^>]*title="Change Playlist"[^>]*aria-label="Change Playlist"/s);
  const nodes = new Map();
  const element = id => {
    if (!nodes.has(id)) nodes.set(id, {
      dataset: {}, value: '', options: [], setAttribute() {},
      addEventListener(event, callback) { this[event] = callback; },
      replaceChildren(...options) { this.options = options; this.value = options[0].value; },
      add(option) { this.options.push(option); },
      showModal() { this.open = true; },
      close() { this.open = false; },
    });
    return nodes.get(id);
  };
  const id = 'A'.repeat(22);
  const status = { spotify: 'connected', available: true, playing: true, deviceActive: true, device: 'Connect',
    playbackLabel: 'Now playing: Previous playlist',
    playlists: [{ id, name: 'Lunch music' }], defaultPlaylist: 'Saved default' };
  let refresh;
  let error;
  const commands = [];
  runInNewContext(remoteScript, {
    location: { pathname: '/controller' }, document: { getElementById: element }, AbortSignal,
    Option: class { constructor(text, value) { this.text = text; this.value = value; } },
    setInterval: callback => { refresh = callback; },
    fetch: async (url, options) => {
      if (options.method === 'POST') {
        commands.push(url);
        if (error) return { ok: false, status: 502, json: async () => ({ error }) };
        return { ok: true, json: async () => ({ status: { ...status, playbackLabel: 'Now playing: Lunch music' } }) };
      }
      return { ok: true, json: async () => ({ status }) };
    },
  });
  const drawn = () => new Promise(resolve => setImmediate(resolve));
  await drawn();
  const choose = () => {
    element('change-playlist').click();
    assert.equal(element('playlist-choice').options[1].text, 'Lunch music');
    element('playlist-choice').value = id;
    element('playlist-choice').change();
  };
  const submit = () => element('playlist-form').submit({ preventDefault() {} });
  choose();
  assert.match(element('playlist-confirmation').textContent, /Lunch music/);
  assert.deepEqual(commands, []);
  element('playlist-cancel').click();
  submit();
  assert.deepEqual(commands, []);
  choose();
  status.deviceActive = false;
  refresh();
  await drawn();
  assert.match(element('playlist-unavailable').textContent, /Activate a controllable Spotify/);
  submit();
  assert.deepEqual(commands, []);
  status.deviceActive = true;
  status.blocked = 'Advertisement playing';
  refresh();
  await drawn();
  submit();
  assert.deepEqual(commands, []);
  status.blocked = null;
  refresh();
  await drawn();
  submit();
  await drawn();
  assert.deepEqual(commands, ['/api/playback.playlist?id=' + id]);
  assert.equal(element('default-playlist').textContent, 'Saved default');
  assert.equal(element('playback-summary').textContent, 'Now playing: Lunch music');
  assert.equal(element('playback').textContent, 'Playing');
  assert.equal(element('playlist-feedback').textContent, '');
  const controls = remotePage.split('<section class="playback-controls remote-playback"')[1].split('</section>')[0];
  assert.ok(controls.includes('id="playback-summary"'));
  assert.doesNotMatch(remotePage, /id="current-playlist"/);
  choose();
  error = 'Spotify could not confirm playback.';
  submit();
  await drawn();
  assert.equal(element('playlist-feedback').textContent, error);
  assert.equal(element('playback-summary').textContent, 'Now playing: Lunch music');
});

it('starts a Client-selected playlist on the active device and confirms the requested Spotify context', async () => {
  const playlistUri = 'spotify:playlist:' + 'A'.repeat(22);
  let state = { is_playing: true, context: { uri: 'spotify:playlist:' + 'B'.repeat(22) }, device: { id: 'active' } };
  const plays = [];
  const options = {
    playlistUri, activeDeviceOnly: true, getPlayback: async () => state,
    getDevices: async () => [{ id: 'inactive', is_active: false }, { id: 'active', is_active: true }],
    transfer: async () => assert.fail('Client playlist playback must not transfer to another device'),
    play: async (device, uri) => { plays.push([device, uri]); state = { ...state, context: { uri } }; },
  };
  await assert.rejects(startSpotifyPlayback({ ...options, getDevices: async () => [{ id: 'inactive' }] }), NoActiveSpotifyDeviceError);
  assert.deepEqual(plays, []);
  assert.deepEqual(await startSpotifyPlayback(options), { deviceId: 'active', transferred: false });
  assert.deepEqual(plays, [['active', playlistUri]]);
});

it('checks the Spotify write guard again after refreshing authorization', async () => {
  let requests = 0;
  let audioStarted = false;
  await assert.rejects(requestSpotifyApi({
    method: 'PUT', endpoint: '/me/player/play',
    getAccessToken: async () => 'old',
    refreshAccessToken: async () => { audioStarted = true; return 'fresh'; },
    beforeSend: () => { if (audioStarted) throw new Error('Scheduled audio is active'); },
    fetcher: async () => { requests++; return new Response('expired', { status: 401 }); },
  }), /Scheduled audio is active/);
  assert.equal(requests, 1);
});

it('shows Scheduler Spotify status and clears the indicator when the sample is stale or disconnected', async () => {
  const nodes = new Map();
  const element = id => {
    if (!nodes.has(id)) nodes.set(id, { dataset: {}, setAttribute() {}, addEventListener(event, callback) { this[event] = callback; } });
    return nodes.get(id);
  };
  const timers = [];
  const settingsActions = [];
  const scheduler = { spotify: 'connected', spotifyRunning: false, playing: false, device: 'Scheduler device', deviceActive: true, track: 'Fixture track',
    schedulerSpotify: { computerName: 'SCHEDULER-PC', running: true, updatedAt: Date.now() - 3_600_000, ageMs: 0 },
    playbackLabel: 'Paused: Morning mix' };
  let online = true;
  const context = createContext(constants.DONT_CONTEXTIFY);
  Object.assign(context, {
    location: { pathname: '/controller' }, document: { getElementById: element }, AbortSignal,
    open: (...args) => settingsActions.push(args),
    fetch: async (url, options) => {
      assert.equal(url, '/api/playback.getStatus');
      assert.equal(options.method, 'GET');
      if (!online) throw new Error('Offline');
      return { ok: true, json: async () => ({ status: scheduler }) };
    },
    setInterval(callback) { timers.push(callback); },
  });
  runInContext(remoteScript, context);
  const drawn = () => new Promise(resolve => setImmediate(resolve));
  await drawn();
  assert.equal(element('connection').textContent, 'Online');
  assert.equal(element('connection-settings').hidden, false);
  assert.notEqual(element('header-spotify-mark').hidden, true);
  element('connection-settings').click();
  assert.deepEqual(settingsActions, [['/controller/connection-settings', '_blank']]);
  assert.equal(element('device').textContent, 'SCHEDULER-PC');
  assert.equal(element('playback').textContent, 'Paused');
  assert.equal(element('track').textContent, 'Fixture track');
  assert.equal(element('spotify-process-dot').className, 'spotify-status-dot is-open');
  assert.doesNotMatch(remotePage, /id="(?:open-local-spotify|local-spotify-playback)"/);
  assert.equal(element('playback-summary').textContent, 'Paused: Morning mix');
  scheduler.playbackLabel = 'Now playing: Evening mix';
  scheduler.playing = true;
  for (const callback of timers) callback();
  await drawn();
  assert.equal(element('playback').textContent, 'Playing');
  assert.equal(element('playback-summary').textContent, 'Now playing: Evening mix');

  scheduler.schedulerSpotify.running = false;
  scheduler.spotifyRunning = true;
  for (const callback of timers) callback();
  await drawn();
  assert.equal(element('device-status').textContent, 'Spotify is Closed');
  assert.equal(element('spotify-process-dot').className, 'spotify-status-dot is-closed');
  assert.equal(element('playback-summary').textContent, 'Now playing: Evening mix');
  scheduler.schedulerSpotify.running = true;
  scheduler.schedulerSpotify.ageMs = 30_000;
  timers[0]();
  await drawn();
  assert.equal(element('device-status').textContent, 'Spotify status unavailable.');
  assert.equal(element('spotify-process-dot').hidden, true);
  online = false;
  timers[0]();
  await drawn();
  assert.match(element('playback-summary').textContent, /Last confirmed status; reconnecting/);
  assert.equal(element('spotify-process-dot').hidden, true);
  online = true;
  scheduler.playbackLabel = 'No playlist playing';
  scheduler.playing = false;
  delete scheduler.schedulerSpotify;
  timers[0]();
  await drawn();
  assert.equal(element('playback-summary').textContent, 'No playlist playing');
  assert.equal(element('device-status').textContent, 'Spotify status unavailable.');
  scheduler.schedulerSpotify = { computerName: 'SCHEDULER-PC', running: true, updatedAt: Date.now(), ageMs: 0 };
  timers[0]();
  await drawn();
  assert.equal(element('device').textContent, 'SCHEDULER-PC');
  assert.equal(element('device-status').textContent, 'Spotify is Open');
});
