const { app, BrowserWindow, WebContentsView, ipcMain, safeStorage, session, shell } = require("electron");
const { randomBytes } = require("node:crypto");
const { hostname } = require("node:os");
const { discoverSchedulers } = require("./discovery.cjs");
const fs = require("node:fs/promises");
const { mkdirSync, watch } = require("node:fs");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { serverOrigin, permitsDashboardRequest, connectionError } = require("./server-address.cjs");
const { isPairingToken, savePairing, loadPairing, isPairingRequest } = require("./pairing-storage.cjs");

const { localSpotifyStatus } = require("./local-spotify.cjs");
const { productName } = require("./package.json");
const { createClientAudio, createElectronPlayer } = require("./audio-service.cjs");
const { createConfigurationSync } = require("./configuration-sync.cjs");
const { formatCalendarDate, formatClockTime, formatLocalDateTime, formatSpecialHoursName } = require("./date-format.mjs");
const { createClientUpdates } = require("./client-updater.cjs");
const updateCheckInterval = 4 * 60 * 60 * 1000;
const installingUpdate = () => updates?.status().phase === "installing";
const audioPlayer = () => createElectronPlayer(BrowserWindow);
const configurationSync = createConfigurationSync({
  storage: () => path.join(app.getPath("userData"), "synchronized"),
  canPlay: () => !installingUpdate(),
});
const clientAudio = createClientAudio({
  createPlayer: audioPlayer,
  canPlay: () => !installingUpdate(),
  contact: configurationSync.contact,
  cachedAudio: configurationSync.cachedAudio,
  claimCachedSession: configurationSync.claimCachedSession,
});

app.setName(productName);
// Keep the existing profile so renaming the app preserves saved pairings and the single-instance lock.
if (!app.commandLine.hasSwitch("user-data-dir")) {
  const profile = path.join(app.getPath("appData"), "TWC Spotify Remote");
  mkdirSync(profile, { recursive: true });
  app.setPath("userData", profile);
}
app.setAppUserModelId("com.twcstafford.spotifyremote");
const settingsPage = path.join(__dirname, "connection.html");
const settingsURL = pathToFileURL(settingsPage).href;
let window;
let settingsView;
let dashboard;
let dashboardURL;
let dashboardReady = false;
let settingsOpen = false;
let headerHeight = 126;
let spotifyStatusRequest;

function trustedDashboard(event) {
  if (event.sender !== dashboard?.webContents || event.senderFrame !== event.sender.mainFrame ||
      event.senderFrame?.url !== dashboardURL) throw new Error("Invalid local Spotify request.");
}

ipcMain.handle("remote:local-spotify-status", event => {
  trustedDashboard(event);
  spotifyStatusRequest ??= localSpotifyStatus().finally(() => { spotifyStatusRequest = undefined; });
  return spotifyStatusRequest;
});
ipcMain.handle("remote:open-local-spotify", async event => {
  trustedDashboard(event);
  await shell.openExternal("spotify:");
});
ipcMain.handle("remote:open-connection-settings", event => {
  trustedDashboard(event);
  openConnectionSettings();
});

function openConnectionSettings() {
  if (settingsOpen) return;
  settingsOpen = true;
  layoutDashboard();
  showState(state, detail);
  settingsView.webContents.focus();
}
let retry;
let connectDeadline;
let address = "";
let pairToken = "";
let state = "Connecting";
let detail = "Checking for a saved pairing?";
let storageUnavailable = false;
let savedPairingInvalid = false;
let stateRevision = 0;
let saving = false;
let updates;
let connectionLogWrite = Promise.resolve();
let syncWindow;
const syncPage = path.join(__dirname, "sync.html");

ipcMain.handle("remote:open-sync", event => {
  trustedSettings(event);
  if (syncWindow && !syncWindow.isDestroyed()) { syncWindow.focus(); return; }
  const view = new BrowserWindow({ parent: window, width: 720, height: 680, title: "Synchronized configuration", autoHideMenuBar: true,
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, preload: path.join(__dirname, "preload.cjs") } });
  syncWindow = view;
  view.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  view.webContents.on("will-navigate", detail => detail.preventDefault());
  view.on("closed", () => { if (syncWindow === view) syncWindow = undefined; });
  void view.loadFile(syncPage).catch(() => view.destroy());
});
function trustedSync(event) {
  if (event.sender !== syncWindow?.webContents || event.senderFrame !== event.sender.mainFrame ||
      event.senderFrame.url !== pathToFileURL(syncPage).href) throw new Error("Invalid sync request.");
}
ipcMain.handle("remote:sync-status", event => {
  trustedSync(event);
  const snapshot = configurationSync.snapshot();
  const { manifest, lastSync } = snapshot;
  const displayLabels = new Map();
  for (const item of [...(manifest?.schedules ?? []), ...(manifest?.announcementSchedules ?? []),
    ...(manifest?.advertisementSchedules ?? []), ...(manifest?.exceptions ?? [])]) {
    if (typeof item?.date === "string") displayLabels.set(item.date, formatCalendarDate(item.date));
    if (Array.isArray(item?.dates)) {
      for (const date of item.dates) displayLabels.set(date, formatCalendarDate(date));
    }
    for (const time of [item?.start, item?.end, item?.time, ...(Array.isArray(item?.times) ? item.times : [])]) {
      if (typeof time === "string") displayLabels.set(time, formatClockTime(time));
    }
    if (typeof item?.name === "string") {
      const label = formatSpecialHoursName(item.name);
      if (label !== item.name) displayLabels.set(item.name, label);
    }
  }
  const phase = clientAudio.status();
  return {
    ...snapshot,
    displayLabels: Object.fromEntries(displayLabels),
    lastSyncLabel: lastSync ? formatLocalDateTime(lastSync, { seconds: true }) : "",
    lastExecution: phase === "Idle" ? snapshot.lastExecution : { phase },
  };
});
ipcMain.handle("remote:sync-now", event => { trustedSync(event); return configurationSync.sync(); });

ipcMain.handle("remote:update-status", event => {
  trustedSettings(event);
  return updates?.status() ?? { phase: "disabled", version: app.isPackaged ? app.getVersion() : require("./package.json").version,
    message: "Updates are available in the installed Windows Client." };
});

ipcMain.handle("remote:update-action", (event, action) => {
  trustedSettings(event);
  if (action === "check") return updates?.check();
  if (action === "download") return updates?.download();
  if (action === "install") return updates?.install();
  if (action === "cancel") return updates?.cancelQueuedInstall();
});

function preferencesPath() {
  return path.join(app.getPath("userData"), "remote-server.json");
}

function snapshot() {
  return { address, state, detail, paired: !!pairToken, storageUnavailable, revision: stateRevision, settingsOpen, dashboardReady };
}

function showState(next, message = "") {
  state = next;
  detail = message;
  stateRevision++;
  if (settingsView && !settingsView.webContents.isDestroyed()) settingsView.webContents.send("remote:state", snapshot());
}

function connectionLog(origin, message) {
  const line = `[Scheduler connection] ${origin} ${message}`;
  console.info(line);
  connectionLogWrite = connectionLogWrite.then(async () => {
    const file = path.join(app.getPath("userData"), "scheduler-connection.log");
    const size = (await fs.stat(file).catch(() => null))?.size ?? 0;
    const entry = `${new Date().toISOString()} ${line}\n`;
    if (size > 256 * 1024) await fs.writeFile(file, entry);
    else await fs.appendFile(file, entry);
  }).catch(() => {});
}

function trustedSettings(event) {
  if (event.sender !== settingsView?.webContents || event.senderFrame !== event.sender.mainFrame ||
      event.senderFrame?.url !== settingsURL) throw new Error("Invalid settings request.");
}

ipcMain.handle("remote:status", event => {
  trustedSettings(event);
  return snapshot();
});

ipcMain.handle("remote:show-connection-settings", event => {
  trustedSettings(event);
  openConnectionSettings();
});

ipcMain.handle("remote:header-height", (event, height) => {
  trustedSettings(event);
  if (!Number.isFinite(height) || height < 1 || height > 600) return;
  headerHeight = Math.ceil(height);
  layoutDashboard();
});

ipcMain.handle("remote:close-connection-settings", event => {
  trustedSettings(event);
  if (!settingsOpen) return;
  settingsOpen = false;
  layoutDashboard();
  showState(state, detail);
  if (dashboardReady) dashboard.webContents.focus();
});

let pairingRequestInProgress;
let discovery;
ipcMain.handle("remote:discover", event => {
  trustedSettings(event);
  discovery ??= discoverSchedulers().finally(() => { discovery = undefined; });
  return discovery;
});

ipcMain.handle("remote:connect", async (event, value) => {
  trustedSettings(event);
  if (saving) return { error: "A connection is already being configured." };
  pairingRequestInProgress = undefined;
  saving = true;
  try {
    let next;
    try { next = serverOrigin(value); } catch (error) { return { error: error.message }; }
    if (next === address && pairToken) {
      connectDashboard(address, pairToken);
      return snapshot();
    }
    if (!await safeStorage.isAsyncEncryptionAvailable()) return { error: "Windows secure storage is unavailable. Saved pairing retained." };
    const key = randomBytes(32).toString("base64url");
    const name = hostname().replace(/[^ -~]/g, "").trim().slice(0, 64) || productName;
    let response;
    try {
      response = await schedulerRequest(next, "/api/pairing.request", "POST", "Request " + key, 5000, { "X-TWC-Client": name });
    } catch {
      return { error: "Scheduler unreachable. Check its address and LAN Remote settings." };
    }
    if (response.status === 404) return { error: "This Scheduler version does not support approval-based pairing." };
    if (response.status !== 201) return { error: connectionError(next, response.status) };
    const { code } = await response.json().catch(() => ({}));
    if (typeof code !== "string" || !/^\d{6}$/.test(code)) return { error: "Scheduler returned an invalid pairing code." };
    pairingRequestInProgress = { next, key, deadline: Date.now() + 120_000 };
    return { pairing: "pending", code };
  } catch (error) {
    return { error: "Could not start secure pairing on this Client." };
  } finally {
    saving = false;
  }
});

ipcMain.handle("remote:pairing-status", async event => {
  trustedSettings(event);
  const request = pairingRequestInProgress;
  if (!request) return { error: "No pairing request is active. Start a new request." };
  if (saving) return { pairing: "pending" };
  if (Date.now() >= request.deadline) {
    pairingRequestInProgress = undefined;
    return { error: "Pairing code expired. Start a new pairing request." };
  }
  saving = true;
  try {
    const { next, key } = request;
    let result;
    try {
      const response = await pairingRequest(next, "claim", "Request " + key);
      if (response.status === 429) return { pairing: "pending" };
      result = response.ok ? await response.json() : { status: "authentication-failed" };
    } catch {
      return { pairing: "pending", message: "Scheduler unreachable. Waiting for it to come back online." };
    }
    if (result.status === "pending") return { pairing: "pending" };
    pairingRequestInProgress = undefined;
    if (result.status === "expired") return { error: "Pairing code expired. Start a new pairing request." };
    if (result.status === "rejected") return { error: "Pairing rejected by the Scheduler Admin." };
    if (result.status === "limit") return { error: "Scheduler has reached its pairing limit." };
    const { token } = result;
    if (result.status !== "approved" || !isPairingToken(token)) return { error: "Pairing authentication failed." };
    try {
      await savePairing(preferencesPath(), next, token, safeStorage);
    } catch {
      revokePairing(next, token);
      return { error: "Could not save the pairing in Windows secure storage." };
    }
    revokePairing(address, pairToken);
    address = next;
    pairToken = token;
    storageUnavailable = false;
    if (window && !window.isDestroyed()) connectDashboard(next, token);
    return { ...snapshot(), pairing: "approved" };
  } finally {
    saving = false;
  }
});

async function schedulerRequest(origin, endpoint, method, authorization, timeout, headers = {}) {
  connectionLog(origin, `${method} ${endpoint} (timeout ${timeout} ms)`);
  try {
    const response = await fetch(origin + endpoint, {
      method, headers: { ...headers, Authorization: authorization }, redirect: "error", signal: AbortSignal.timeout(timeout),
    });
    connectionLog(origin, `${method} ${endpoint} HTTP ${response.status}`);
    return response;
  } catch (error) {
    connectionLog(origin, `${method} ${endpoint} failed. ${connectionError(origin, error)}`);
    throw error;
  }
}

function pairingRequest(origin, action, authorization) {
  return schedulerRequest(origin, "/api/pairing." + action, "POST", authorization, 5000);
}

function revokePairing(origin, token) {
  if (origin && token) void pairingRequest(origin, "revoke", "Pairing " + token).catch(() => {});
}

ipcMain.handle("remote:forget", async event => {
  trustedSettings(event);
  if (saving) return { error: "Wait for the connection to finish being configured." };
  saving = true;
  try {
    await fs.rm(preferencesPath(), { force: true });
    pairingRequestInProgress = undefined;
    const previous = { address, token: pairToken };
    closeDashboard();
    address = "";
    pairToken = "";
    storageUnavailable = false;
    clientAudio.connect("", "");
    configurationSync.connect("", "");
    revokePairing(previous.address, previous.token);
    showState("Disconnected", "Scheduler forgotten. Select a Scheduler to pair again.");
    return snapshot();
  } catch {
    return { error: "Could not remove the saved pairing." };
  } finally {
    saving = false;
  }
});

function layoutDashboard() {
  if (!window || window.isDestroyed() || !settingsView) return;
  const [width, height] = window.getContentSize();
  settingsView.setBounds({ x: 0, y: 0, width, height });
  if (!dashboard) return;
  const top = Math.min(headerHeight, height);
  dashboard.setBounds({ x: 0, y: top, width, height: height - top });
  dashboard.setVisible(dashboardReady);
  // Keep the trusted local dialog above the separate LAN dashboard view while it is open.
  window.contentView.addChildView(settingsOpen ? settingsView : dashboard);
}

function closeDashboard() {
  clearTimeout(retry);
  clearTimeout(connectDeadline);
  dashboardReady = false;
  if (!dashboard) return;
  const closing = dashboard;
  dashboard = undefined;
  dashboardURL = undefined;
  if (window && !window.isDestroyed()) window.contentView.removeChildView(closing);
  if (!closing.webContents.isDestroyed()) closing.webContents.close();
}

function connectDashboard(origin, token, attempt = 0) {
  closeDashboard();
  connectionLog(origin, `Connection attempt ${attempt + 1} using saved pairing`);
  clientAudio.connect(origin, token);
  configurationSync.connect(origin, token);
  void clientAudio.poll();
  if (!attempt) showState("Connecting", "Contacting the Scheduler.");
  const isolated = session.fromPartition("twc-remote-dashboard", { cache: false });
  isolated.setPermissionRequestHandler((_contents, _permission, respond) => respond(false));
  isolated.setPermissionCheckHandler(() => false);
  isolated.removeAllListeners("will-download");
  isolated.on("will-download", event => event.preventDefault());
  isolated.webRequest.onBeforeRequest((request, respond) => respond({ cancel: !permitsDashboardRequest(origin, request) }));

  const view = new WebContentsView({
    webPreferences: {
      session: isolated,
      preload: path.join(__dirname, "dashboard-preload.cjs"),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      webviewTag: false,
      backgroundThrottling: false,
      devTools: false,
    },
  });
  dashboard = view;
  dashboardURL = new URL("/controller", origin).href;
  view.setVisible(false);
  window.contentView.addChildView(view);
  layoutDashboard();
  const contents = view.webContents;
  const statusPath = "/api/playback.getStatus";
  const isStatusRequest = request => dashboard === view && request.webContentsId === contents.id &&
    pairToken === token && request.url === origin + statusPath && isPairingRequest(origin, request);
  isolated.webRequest.onBeforeSendHeaders((request, respond) => {
    const headers = request.requestHeaders;
    for (const key of Object.keys(headers)) {
      if (key.toLowerCase() === "authorization") delete headers[key];
    }
    if (dashboard === view && request.webContentsId === contents.id && isPairingRequest(origin, request)) {
      headers.Authorization = "Pairing " + token;
      if (isStatusRequest(request)) connectionLog(origin, `GET ${statusPath} from dashboard with pairing authentication`);
    }
    respond({ requestHeaders: headers });
  });
  let checkingPairing = false;
  isolated.webRequest.onErrorOccurred(request => {
    if (isStatusRequest(request)) retryConnection(connectionError(origin, request.error));
  });
  isolated.webRequest.onCompleted(request => {
    if (dashboard === view && request.webContentsId === contents.id &&
        request.url === dashboardURL && request.resourceType === "mainFrame") {
      connectionLog(origin, `GET /controller HTTP ${request.statusCode}`);
      if (request.statusCode >= 400) retryConnection(connectionError(origin, request.statusCode), retryDelay(request));
      return;
    }
    if (!isStatusRequest(request)) return;
    connectionLog(origin, `GET ${statusPath} from dashboard HTTP ${request.statusCode}`);
    if (request.statusCode === 200) {
      clearTimeout(connectDeadline);
      attempt = 0;
      if (!dashboardReady) {
        dashboardReady = true;
        layoutDashboard();
      }
      if (state !== "Connected") {
        connectionLog(origin, "Pairing accepted. Dashboard connected.");
        showState("Connected");
      }
      return;
    }
    if (request.statusCode !== 401) {
      retryConnection(connectionError(origin, request.statusCode), retryDelay(request));
      return;
    }
    void confirmPairing("Scheduler accepted the saved pairing, but the dashboard could not authenticate.");
  });

  function retryDelay(request) {
    const retryAfter = request.responseHeaders?.["Retry-After"] ?? request.responseHeaders?.["retry-after"];
    return Number(retryAfter?.[0]);
  }

  async function confirmPairing(acceptedReason) {
    if (checkingPairing) return;
    checkingPairing = true;
    clearTimeout(connectDeadline);
    try {
      const response = await schedulerRequest(origin, statusPath, "GET", "Pairing " + token, 8000);
      const failure = response.status === 401 ? await response.json().catch(() => null) : null;
      if (response.status !== 401) void response.body?.cancel().catch(() => {});
      if (dashboard !== view || pairToken !== token || state === "Connected" && acceptedReason === timeoutReason) return;
      if (response.status !== 401) {
        retryConnection(response.ok ? acceptedReason
          : connectionError(origin, response.status), Number(response.headers.get("retry-after")));
        return;
      }
      pairToken = "";
      clientAudio.connect("", "");
      configurationSync.connect("", "");
      closeDashboard();
      connectionLog(origin, "Pairing rejected (HTTP 401). Saved encrypted pairing retained.");
      showState("Disconnected", failure?.revoked ? "Pairing revoked by the Scheduler Admin. Pair again in Connection Settings."
        : "Scheduler authentication failed. Pair again in Connection Settings.");
    } catch (error) {
      retryConnection(connectionError(origin, error));
    } finally {
      checkingPairing = false;
    }
  }
  const settingsAction = new URL("/controller/connection-settings", origin).href;
  contents.setWindowOpenHandler(({ url }) => {
    if (dashboard === view && contents.mainFrame.url === dashboardURL && url === settingsAction) {
      openConnectionSettings();
    }
    return { action: "deny" };
  });
  for (const event of ["will-frame-navigate", "will-redirect", "will-attach-webview"]) {
    contents.on(event, details => details.preventDefault());
  }
  contents.on("render-process-gone", () => retryConnection("The Client dashboard process stopped."));

  function retryConnection(reason, retryAfter) {
    if (dashboard !== view || contents.isDestroyed() || pairToken !== token) return;
    closeDashboard();
    const backoff = Math.min(30, 5 * 2 ** attempt);
    const seconds = Number.isFinite(retryAfter) ? Math.max(backoff, Math.min(60, retryAfter)) : backoff;
    const message = `${reason} Retrying in ${seconds} seconds.`;
    connectionLog(origin, message);
    showState("Reconnecting", message);
    retry = setTimeout(() => {
      if (pairToken === token && address === origin && window && !window.isDestroyed()) connectDashboard(origin, token, attempt + 1);
    }, seconds * 1000);
  }

  const timeoutReason = `Scheduler accepted the saved pairing at ${origin}. The dashboard did not complete GET ${statusPath} within 10 seconds.`;
  connectDeadline = setTimeout(() => {
    connectionLog(origin, `Dashboard GET ${statusPath} did not complete within 10000 ms. Checking pairing directly.`);
    void confirmPairing(timeoutReason);
  }, 10_000);
  connectionLog(origin, "GET /controller");
  void contents.loadURL(dashboardURL).catch(error => retryConnection(connectionError(origin, error)));
}

async function restoreSavedPairing() {
  const saved = await loadPairing(preferencesPath(), safeStorage);
  address = saved.address;
  pairToken = saved.token;
  storageUnavailable = !!saved.unavailable;
  savedPairingInvalid = !!saved.invalid;
}

function watchClientPages() {
  const pending = new Set();
  let reload;
  const watcher = watch(__dirname, { persistent: false }, (_event, file) => {
    if (["connection.html", "connection.css", "connection.js"].includes(file)) pending.add(settingsView);
    if (["sync.html", "connection.css", "sync.js"].includes(file) && syncWindow) pending.add(syncWindow);
    if (!pending.size) return;
    clearTimeout(reload);
    reload = setTimeout(() => {
      for (const view of pending) {
        if (!view.webContents.isDestroyed()) view.webContents.reload();
      }
      pending.clear();
    }, 100);
  });
  watcher.on("error", error => console.warn("Client UI watcher stopped:", error.message));
  window.once("closed", () => {
    clearTimeout(reload);
    watcher.close();
  });
}

async function start() {
  await restoreSavedPairing().catch(() => {});
  if (storageUnavailable) showState("Reconnecting", "Windows secure storage is unavailable. Saved pairing retained.");
  else if (!pairToken) showState("Disconnected", savedPairingInvalid
    ? "Windows secure storage could not read the saved pairing. Pair again or use Forget Scheduler." : "");
  window = new BrowserWindow({
    title: productName,
    width: 1000,
    height: 820,
    minWidth: 410,
    minHeight: 500,
    backgroundColor: "#f6f8fc",
    autoHideMenuBar: true,
  });
  settingsView = new WebContentsView({
    webPreferences: {
      preload: path.join(__dirname, "preload.cjs"),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      devTools: false,
    },
  });
  settingsView.setBackgroundColor("#00000000");
  window.contentView.addChildView(settingsView);
  window.removeMenu();
  settingsView.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  settingsView.webContents.on("will-frame-navigate", event => event.preventDefault());
  settingsView.webContents.on("will-redirect", event => event.preventDefault());
  window.on("resize", layoutDashboard);
  layoutDashboard();
  let audioTimer;
  let audioClosed = false;
  async function pollAudio() {
    const watching = await clientAudio.poll();
    if (!audioClosed) audioTimer = setTimeout(pollAudio, watching ? 0 : 3000);
  }
  void pollAudio();
  const syncTimer = setInterval(() => void configurationSync.sync(), 60_000);
  let updateTimer;
  let queuedInstallTimer;
  const storageTimer = setInterval(async () => {
    if (!storageUnavailable || saving) return;
    saving = true;
    try {
      const saved = await loadPairing(preferencesPath(), safeStorage);
      if (saved.unavailable || !window || window.isDestroyed()) return;
      storageUnavailable = false;
      pairToken = saved.token;
      if (pairToken) connectDashboard(address, pairToken, 1);
      else showState("Disconnected", "Saved pairing is invalid. Pair again in Connection Settings.");
    } catch {
      // Keep the setup collapsed while Windows secure storage is temporarily unavailable.
    } finally { saving = false; }
  }, 5000);
  window.on("close", () => {
    audioClosed = true;
    clearTimeout(audioTimer);
    clearInterval(syncTimer);
    clearInterval(storageTimer);
    clearInterval(updateTimer);
    clearInterval(queuedInstallTimer);
    configurationSync.connect("", "");
    clientAudio.connect("", "");
    closeDashboard();
    settingsView.webContents.close();
  });
  if (app.isPackaged && process.platform === "win32") {
    const { autoUpdater } = require("electron-updater");
    updates = createClientUpdates(autoUpdater, app.getVersion(), status => {
      if (!settingsView.webContents.isDestroyed()) settingsView.webContents.send("remote:update-state", status);
    }, fetch, () => !saving && !configurationSync.playing() &&
      !["Downloading", "Ready", "Playing"].includes(clientAudio.status()));
  }
  await settingsView.webContents.loadFile(settingsPage);
  if (!app.isPackaged && app.commandLine.hasSwitch("watch-client")) {
    try { watchClientPages(); }
    catch (error) { console.warn("Could not watch Client UI files:", error.message); }
  }
  if (address && pairToken && window && !window.isDestroyed()) connectDashboard(address, pairToken);
  if (updates && window && !window.isDestroyed()) {
    void updates.check();
    updateTimer = setInterval(() => void updates.check(), updateCheckInterval);
    queuedInstallTimer = setInterval(() => updates.retryQueuedInstall(), 1000);
  }
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on("second-instance", () => {
    if (!window || window.isDestroyed()) return;
    if (window.isMinimized()) window.restore();
    window.focus();
  });
  app.on("window-all-closed", () => app.quit());
  void app.whenReady().then(start).catch(() => app.quit());
}
