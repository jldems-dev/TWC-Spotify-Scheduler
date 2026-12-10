const { app, BrowserWindow, WebContentsView, ipcMain, safeStorage, session, dialog } = require("electron");
const { randomBytes, createHash } = require("node:crypto");
const { hostname } = require("node:os");
const { discoverSchedulers } = require("./discovery.cjs");
const fs = require("node:fs/promises");
const { mkdirSync, watch } = require("node:fs");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { serverOrigin, permitsDashboardRequest, connectionError } = require("./server-address.cjs");
const { isPairingToken, isDeviceId, savePairing, loadPairing, inspectPairing, enrollmentBlocker, isPairingRequest } = require("./pairing-storage.cjs");
const { ClientCertificateLifecycle } = require("./certificate-lifecycle.cjs");
const { TrustEnrollment } = require("./trust-enrollment.cjs");
const { requestBootstrapHttps } = require("./bootstrap-transport.cjs");
const { BootstrapEnrollment, BootstrapEnrollmentStore, BOOTSTRAP_PORT, validateActivationChallenge } = require("./bootstrap-enrollment.cjs");

const { productName } = require("./package.json");
const { createClientAudio, createElectronPlayer } = require("./audio-service.cjs");
const { createSystemAudio } = require("./system-audio.cjs");
const { createConfigurationSync } = require("./configuration-sync.cjs");
const { createMtlTransport, secureOrigin } = require("./mtls-transport.cjs");
const { ForgetOperationStore } = require("./forget-operation.cjs");
const { formatCalendarDate, formatClockTime, formatLocalDateTime, formatSpecialHoursName } = require("./date-format.mjs");
const { createClientUpdates } = require("./client-updater.cjs");
const updateCheckInterval = 4 * 60 * 60 * 1000;
const installingUpdate = () => updates?.status().phase === "installing";
const audioPlayer = () => createElectronPlayer(BrowserWindow);
let address = "";
let pairToken = "";
let deviceIdentity = "";
let secureEnrollmentComplete = false;
let freshIdentityEnrollment = false;
let forgetStore;
let forgetOperation;
let forgetPending = false;
let forgetRetryTimer;
let forgetRetryAttempt = 0;
let clientCertificates;
let mtlsTransport;
let mtlsBlocked = false;
function blockMtlClient() {
  mtlsBlocked = true;
  closeDashboard();
  clientAudio?.connect("", "");
  systemAudio?.connect("", "");
  configurationSync?.connect("", "");
  showState("Disconnected", "Secure Scheduler authentication failed. Verify certificate status and re-enroll if required.");
}
const schedulerFetch = async (url, options) => {
  if (forgetPending) throw Object.assign(new Error("Scheduler Forget is pending; normal Client operations are disabled."), { code: "TWC_FORGET_PENDING", permanent: true });
  if (!secureEnrollmentComplete) return fetch(url, options);
  try {
    const response = await mtlsTransport.request(url, options);
    if (response.status === 401 || response.status === 403) blockMtlClient();
    return response;
  } catch (error) {
    if (error?.permanent) blockMtlClient();
    throw error;
  }
};
const configurationSync = createConfigurationSync({
  storage: () => path.join(app.getPath("userData"), "synchronized"),
  canPlay: () => !installingUpdate(),
  request: schedulerFetch,
});
const clientAudio = createClientAudio({
  createPlayer: audioPlayer,
  request: schedulerFetch,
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
let trustEnrollment;
const settingsPage = path.join(__dirname, "connection.html");
const settingsURL = pathToFileURL(settingsPage).href;
let window;
let settingsView;
const systemAudio = createSystemAudio(BrowserWindow, state => {
  const contents = settingsView?.webContents;
  if (contents && !contents.isDestroyed()) contents.send("remote:system-audio-state", state);
}, schedulerFetch);
let dashboard;
let dashboardURL;
let secureDashboardFile;
let dashboardReady = false;
let releaseNotesOpen = false;
let releaseNotes;
let showOfflineScreen = false;
let dashboardGeneration = 0;
let secureStatusResult;
let lastSchedulerContact;
let settingsOpen = false;
let headerHeight = 126;

function trustedDashboard(event) {
  if (event.sender !== dashboard?.webContents || event.senderFrame !== event.sender.mainFrame ||
      event.senderFrame?.url !== dashboardURL) throw new Error("Invalid dashboard request.");
}

async function dashboardMtlRequest(route, method = "GET", binary = false) {
  if (!secureEnrollmentComplete || !mtlsTransport || !address || !isPairingToken(pairToken))
    return { status: 495, body: { error: "Secure Scheduler credentials are unavailable. Re-enrollment is required." } };
  if (mtlsBlocked) return { status: 495, body: { error: "The Scheduler rejected this certificate or pairing. Re-enrollment is required." } };
  const generation = dashboardGeneration;
  const statusCheck = route === "/api/playback.getStatus";
  try {
    const result = await mtlsTransport.request(secureOrigin(address) + route, { method, headers: { Authorization: "Pairing " + pairToken }, signal: AbortSignal.timeout(statusCheck ? 8000 : 20_000) });
    const body = binary && result.status === 200
      ? { dataUrl: `data:${result.headers.get("content-type") || "image/png"};base64,${Buffer.from(await result.arrayBuffer()).toString("base64")}` }
      : statusCheck && result.status === 200 ? await result.json() : await result.json().catch(() => ({}));
    if (generation === dashboardGeneration) {
      if (result.status === 401 || result.status === 403) blockMtlClient();
      else if (statusCheck) secureStatusResult?.(result.status === 200 && typeof body?.status?.available === "boolean",
        result.status === 200 ? "Scheduler returned incomplete playback status." : connectionError(secureOrigin(address), result.status));
    }
    return { status: result.status, body };
  } catch (error) {
    if (generation === dashboardGeneration) {
      if (error?.permanent || ["TWC_CERT_UNAVAILABLE", "TWC_AUTH_UNAVAILABLE"].includes(error?.code)) blockMtlClient();
      else if (statusCheck) secureStatusResult?.(false, connectionError(secureOrigin(address), error));
    }
    return { status: mtlsBlocked ? 495 : 503, body: { error: mtlsBlocked ? "Secure Scheduler authentication failed." : "Scheduler connection interrupted." } };
  }
}

ipcMain.handle("dashboard:playback", async (event, action, value) => {
  trustedDashboard(event);
  if (!(["getStatus", "play", "pause", "next", "volume", "playlist"].includes(action))) throw new Error("Dashboard operation is not permitted.");
  let route = `/api/playback.${action}`;
  let method = action === "getStatus" ? "GET" : "POST";
  if (action === "volume") {
    if (!Number.isInteger(value) || value < 0 || value > 100) throw new Error("Volume must be from 0 to 100.");
    route += `?percent=${value}`;
  } else if (action === "playlist") {
    if (typeof value !== "string" || !/^[A-Za-z0-9]{22}$/.test(value)) throw new Error("Playlist selection is invalid.");
    route += `?id=${value}`;
  } else if (value !== undefined && value !== null) throw new Error("This dashboard operation does not accept a value.");
  return dashboardMtlRequest(route, method);
});

ipcMain.handle("dashboard:brand-logo", async event => {
  trustedDashboard(event);
  const result = await dashboardMtlRequest("/brand-logo", "GET", true);
  return { status: result.status, dataUrl: result.body.dataUrl || null };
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
let bootstrapEnrollment;
let bootstrapRecoveryRequested = false;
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

ipcMain.handle("remote:release-notes", event => {
  trustedSettings(event);
  if (!app.isPackaged) return null;
  releaseNotes ??= require("./release-notes.cjs").createReleaseNotes({
    application: "client", version: app.getVersion(), directory: app.getPath("userData"),
  });
  return releaseNotes.view();
});

ipcMain.handle("remote:release-notes-layer", (event, open) => {
  trustedSettings(event);
  releaseNotesOpen = open === true;
  layoutDashboard();
});

ipcMain.handle("remote:release-notes-displayed", event => {
  trustedSettings(event);
  if (releaseNotesOpen && window.isVisible() && !window.isMinimized()) return releaseNotes?.displayed();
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
  const secure = secureEnrollmentComplete;
  const legacy = !!pairToken && !secure;
  return { address, state, detail, paired: !!pairToken, connectionMode: secure ? "Secure mTLS" : legacy ? "Legacy HTTP" : "Not connected",
    connectionPort: secure ? 38944 : legacy ? 38942 : null, storageUnavailable, revision: stateRevision, settingsOpen, dashboardReady, showOfflineScreen,
    lastSuccessfulConnection: lastSchedulerContact?.address === address && lastSchedulerContact.deviceId === deviceIdentity
      ? lastSchedulerContact.at : null,
    forgetStatus: forgetOperation ? { operationId: forgetOperation.operationId, state: forgetOperation.state } : null };
}

function recordSchedulerContact() {
  lastSchedulerContact = { address, deviceId: deviceIdentity, at: new Date().toISOString() };
}

function showState(next, message = "") {
  if (next !== "Restoring") showOfflineScreen = next === "Offline";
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

async function pinnedBootstrapCa() {
  const status = clientCertificates?.status();
  if (!status?.trustFingerprint) throw new Error("Independently verify the Scheduler CA fingerprint before secure enrollment.");
  const ca = clientCertificates.trustCertificateForConnection();
  if (require("./certificate-lifecycle.cjs").certificateFingerprint(ca) !== status.trustFingerprint)
    throw new Error("Pinned Scheduler trust does not match the saved fingerprint.");
  return ca;
}

ipcMain.handle("cert-enrollment:bootstrap-request", async event => {
  trustedSettings(event);
  if (forgetPending) throw new Error("Forget is pending; secure enrollment is disabled until the Scheduler confirms revocation.");
  if (!bootstrapEnrollment) throw new Error("Secure enrollment state is unavailable.");
  if (!secureEnrollmentComplete) {
    const diagnostics = await enrollmentDiagnostics();
    if (diagnostics.blocker) throw new Error(diagnostics.blocker);
  }
  return bootstrapEnrollment.request();
});

async function enrollmentIdentity() {
  const certificate = clientCertificates?.status();
  if (certificate?.recoveryRequired) throw new Error(certificate.message);
  if (!await safeStorage.isAsyncEncryptionAvailable().catch(() => false))
    throw new Error("Windows protected certificate storage is unavailable.");
  const pairing = await inspectPairing(preferencesPath(), safeStorage);
  if (["invalid", "unreadable", "unavailable"].includes(pairing.state))
    throw new Error(enrollmentBlocker(pairing, {}));
  const id = certificate?.deviceId || pairing.deviceId;
  if (!certificate?.ready || !isDeviceId(id))
    throw new Error("Stable Client identity is unavailable. Reopen the Client or repair its protected identity storage.");
  if ((pairing.deviceId && pairing.deviceId !== id) || (deviceIdentity && deviceIdentity !== id))
    throw new Error("The pairing and certificate Device IDs differ. Contact the Scheduler administrator. Both records were retained.");
  if (!certificate.deviceId) await clientCertificates.ensureDeviceId(id);
  deviceIdentity = id;
  return id;
}

async function enrollmentDiagnostics() {
  const pairing = await inspectPairing(preferencesPath(), safeStorage);
  const status = clientCertificates?.status();
  let bootstrap = "none";
  try {
    bootstrap = (await bootstrapEnrollment?.store.load())?.state || "none";
  } catch {
    bootstrap = "recovery";
  }
  const forget = forgetPending ? (forgetOperation?.deviceId === deviceIdentity ? forgetOperation.state : "recovery") : "none";
  const lifecycle = {
    forget,
    secureEnrollment: secureEnrollmentComplete,
    certificate: !!status?.fingerprint,
    enrollmentPending: ["submitting", "pending", "approved"].includes(bootstrap),
    identityMismatch: !!(pairing.deviceId && status?.deviceId && pairing.deviceId !== status.deviceId),
    recoveryRequired: !!status?.recoveryRequired || bootstrap === "recovery",
  };
  return {
    pairing: pairing.state,
    legacyMigration: pairing.state === "paired" && !lifecycle.secureEnrollment && !lifecycle.identityMismatch &&
      !lifecycle.recoveryRequired && !forgetPending,
    deviceId: pairing.deviceId || status?.deviceId || null,
    certificateDeviceId: status?.deviceId || null,
    certificate: lifecycle.certificate,
    certificateHistory: !!status?.hasCertificateHistory || secureEnrollmentComplete,
    forget,
    bootstrap,
    recoveryRequired: lifecycle.recoveryRequired || lifecycle.identityMismatch || forget === "recovery" ||
      ["invalid", "unreadable", "unavailable"].includes(pairing.state),
    blocker: enrollmentBlocker(pairing, lifecycle),
  };
}

ipcMain.handle("cert-enrollment:bootstrap-start", async (event, value) => {
  trustedSettings(event);
  if (forgetPending) throw new Error((await enrollmentDiagnostics()).blocker);
  if (!bootstrapEnrollment || !clientCertificates) throw new Error("Secure enrollment is unavailable; Client certificate storage needs attention.");
  if (saving) throw new Error("A connection or enrollment operation is already in progress.");
  let selected;
  try { selected = new URL(serverOrigin(value)); }
  catch (error) { throw new Error(error.message || "Enter the Scheduler's private IPv4 address."); }
  const next = `http://${selected.hostname}:38942`;
  saving = true;
  try {
    const identity = await enrollmentIdentity();
    const diagnostics = await enrollmentDiagnostics();
    const existingLegacyPairing = diagnostics.legacyMigration;
    if (diagnostics.blocker && !existingLegacyPairing) throw new Error(diagnostics.blocker);
    const certificate = clientCertificates.status();
    if (!certificate?.trustFingerprint)
      throw new Error("Trust verification required: import the Scheduler trust file and independently confirm its CA fingerprint first.");
    if (!await clientCertificates.validateSaved())
      throw new Error("Stored Client certificate material is damaged or cannot be decrypted. Existing data was preserved.");
    const savedEnrollment = await bootstrapEnrollment.store.load();
    const resuming = savedEnrollment && ["submitting", "pending", "approved"].includes(savedEnrollment.state);
    if (resuming && (savedEnrollment.schedulerAddress !== next || savedEnrollment.deviceId !== identity ||
        savedEnrollment.caFingerprint !== certificate.trustFingerprint || !!savedEnrollment.migration !== existingLegacyPairing))
      throw new Error("Resume the saved enrollment with the original Scheduler, verified trust and Client identity.");
    if (existingLegacyPairing) {
      if (certificate.hasCertificateHistory && !resuming)
        throw new Error("The existing Client identity or certificate history requires recovery.");
      await legacyEnrollmentCredential(next, identity);
    } else {
      if (pairToken || storageUnavailable || savedPairingInvalid)
        throw new Error("Pairing state changed or could not be verified. Reopen the Client before enrolling.");
      if (address !== next)
        await savePairing(preferencesPath(), next, "", safeStorage, identity,
          { ...(freshIdentityEnrollment ? { freshEnrollment: true } : {}) });
    }
    address = next;
    const bootstrapAddress = `https://${selected.hostname}:${BOOTSTRAP_PORT}`;
    connectionLog(bootstrapAddress, "Starting pinned HTTPS secure enrollment.");
    try {
      // Keep the saved legacy token until secure activation returns a fresh authorization.
      const result = await bootstrapEnrollment.request(false, { migration: existingLegacyPairing });
      connectionLog(bootstrapAddress, `Secure enrollment result: ${result.state}.`);
      return { ...result, bootstrapAddress };
    } catch (error) {
      const message = error?.message || "Secure enrollment failed.";
      const detail = /CERT|TLS|fingerprint|certificate/i.test(message)
        ? `Bootstrap trust verification failed at ${bootstrapAddress}: ${message}`
        : /ECONNREFUSED|EHOSTUNREACH|ENETUNREACH|ETIMEDOUT|timed out|unreachable/i.test(message)
          ? `Scheduler bootstrap listener unavailable at ${bootstrapAddress}. Check that Remote Access is enabled and port 38945 is reachable.`
          : message;
      connectionLog(bootstrapAddress, `Secure enrollment failed: ${detail.slice(0, 240)}`);
      throw new Error(detail);
    }
  } finally { saving = false; }
});

async function legacyEnrollmentCredential(target, id) {
  let saved;
  try { saved = await loadPairing(preferencesPath(), safeStorage, { readOnly: true }); }
  catch { throw new Error("The saved pairing could not be read. Open Enrollment diagnostics for recovery."); }
  if (saved.secureEnrollment || !isPairingToken(saved.token) || saved.deviceId !== id || saved.address !== target)
    throw new Error("The saved legacy credentials do not match the original Scheduler and Device ID. The profile was retained.");
  return saved.token;
}

ipcMain.handle("cert-enrollment:legacy-migrate", async event => {
  trustedSettings(event);
  if (saving || forgetPending) throw new Error("Finish the current Client operation before migration.");
  if (!bootstrapEnrollment || secureEnrollmentComplete || !isDeviceId(deviceIdentity) || !address)
    throw new Error("A saved legacy pairing with a stable Device ID is required.");
  saving = true;
  try {
    const status = clientCertificates?.status();
    const saved = await bootstrapEnrollment.store.load();
    const resuming = saved?.migration && ["submitting", "pending", "approved"].includes(saved.state);
    if (!status?.ready || status.deviceId !== deviceIdentity || (status.hasCertificateHistory && !resuming))
      throw new Error("The existing Client identity or certificate history requires recovery.");
    await pinnedBootstrapCa();
    await legacyEnrollmentCredential(address, deviceIdentity);
    return await bootstrapEnrollment.request(false, { migration: true });
  } finally {
    saving = false;
  }
});

ipcMain.handle("cert-enrollment:bootstrap-renewal", async event => {
  trustedSettings(event);
  if (forgetPending) throw new Error("Forget is pending; secure enrollment is disabled until the Scheduler confirms revocation.");
  if (!bootstrapEnrollment || !clientCertificates || !await clientCertificates.renewalDue())
    throw new Error("Certificate renewal is available only when the enrolled certificate is within 30 days of expiration.");
  return bootstrapEnrollment.request(true);
});

ipcMain.handle("cert-enrollment:bootstrap-recovery", async event => {
  trustedSettings(event);
  if (forgetPending) throw new Error("Forget is pending; recovery is disabled until the Scheduler confirms revocation.");
  const status = clientCertificates?.status();
  if (!bootstrapEnrollment || !secureEnrollmentComplete || !status?.trustFingerprint || !isDeviceId(deviceIdentity) ||
      (status.fingerprint && pairToken && !mtlsBlocked))
    throw new Error("Recovery can continue only when the pinned Scheduler identity is intact and the local certificate or pairing authorization is missing.");
  // The Scheduler accepts this only when its active certificate proves the
  // same public key and an administrator approves the replacement.
  bootstrapRecoveryRequested = true;
  try { return await bootstrapEnrollment.request(true, { recovery: true }); }
  finally { bootstrapRecoveryRequested = false; }
});

ipcMain.handle("cert-enrollment:bootstrap-status", async event => {
  trustedSettings(event);
  if (forgetPending) return { state: "unavailable", message: "Forget is pending; enrollment polling is paused." };
  return bootstrapEnrollment ? bootstrapEnrollment.status() : { state: "unavailable", message: "Secure enrollment state is unavailable." };
});

ipcMain.handle("remote:status", event => {
  trustedSettings(event);
  return snapshot();
});
ipcMain.handle("cert-enrollment:status", async event => { trustedSettings(event); return { ...(clientCertificates?.status() || { ready: false }),
  diagnostics: await enrollmentDiagnostics(),
  secureEnrollment: secureEnrollmentComplete, pairingAuthorization: !!pairToken && !mtlsBlocked, freshIdentityEnrollment, forgetPending }; });
ipcMain.handle("cert-enrollment:import-trust", async event => {
  trustedSettings(event);
  trustEnrollment.cancel();
  const pick = await dialog.showOpenDialog(window, { properties: ["openFile"], filters: [{ name: "Scheduler trust file", extensions: ["json"] }] });
  if (pick.canceled || !pick.filePaths[0]) return { cancelled: true };
  const raw = await fs.readFile(pick.filePaths[0]);
  if (raw.length > 96 * 1024) throw new Error("Trust file is too large.");
  const value = JSON.parse(raw.toString("utf8"));
  const pending = trustEnrollment.stage(value);
  return { cancelled: false, fingerprint: pending.fingerprint };
});
ipcMain.handle("cert-enrollment:confirm-trust", async (event, enteredFingerprint) => {
  trustedSettings(event);
  if (typeof enteredFingerprint !== "string") throw new Error("Enter the Scheduler fingerprint shown on its screen.");
  const status = await trustEnrollment.confirm(enteredFingerprint);
  return { fingerprint: status.trustFingerprint };
});
ipcMain.handle("cert-enrollment:cancel-trust", event => {
  trustedSettings(event);
  trustEnrollment?.cancel();
  return true;
});
ipcMain.handle("cert-enrollment:export-csr", async event => {
  trustedSettings(event);
  if (!deviceIdentity) throw new Error("Stable Client identity is unavailable.");
  const status = clientCertificates.status();
  if (!status.trustFingerprint) throw new Error("Import and verify Scheduler trust information first.");
  const chosen = await dialog.showSaveDialog(window, { defaultPath: "twc-client-certificate-request.json", filters: [{ name: "TWC certificate request", extensions: ["json"] }] });
  if (chosen.canceled || !chosen.filePath) return false;
  const deviceId = deviceIdentity;
  const csrPem = await clientCertificates.createCsr(hostname());
  await fs.writeFile(chosen.filePath, JSON.stringify({ format: "twc-client-csr", version: 1, schedulerFingerprint: status.trustFingerprint, deviceId, clientName: hostname(), csrPem }, null, 2), { flag: "wx", mode: 0o600 });
  return true;
});
ipcMain.handle("cert-enrollment:import-certificate", async event => {
  trustedSettings(event);
  if (!pairToken || !deviceIdentity) throw new Error("The existing Client pairing is unavailable.");
  const pick = await dialog.showOpenDialog(window, { properties: ["openFile"], filters: [{ name: "TWC Client certificate", extensions: ["json"] }] });
  if (pick.canceled || !pick.filePaths[0]) return { cancelled: true };
  const raw = await fs.readFile(pick.filePaths[0]);
  if (raw.length > 96 * 1024) throw new Error("Certificate file is too large.");
  const value = JSON.parse(raw.toString("utf8"));
  const deviceId = deviceIdentity;
  if (value?.format !== "twc-client-certificate" || value.version !== 1 || value.deviceId !== deviceId || typeof value.certificatePem !== "string" || typeof value.caCertificatePem !== "string") throw new Error("Certificate does not match this paired Client.");
  const status = await clientCertificates.installCertificate(value.certificatePem, value.caCertificatePem, deviceId);
  mtlsBlocked = false;
  return { cancelled: false, fingerprint: status.fingerprint, notAfter: status.notAfter };
});
ipcMain.handle("remote:system-audio-status", event => {
  trustedSettings(event);
  return systemAudio.snapshot();
});
ipcMain.handle("remote:system-audio-volume", (event, volume) => {
  trustedSettings(event);
  return systemAudio.setVolume(volume);
});
ipcMain.handle("remote:system-audio-buffer", (event, target) => {
  trustedSettings(event);
  return systemAudio.setBufferTarget(target);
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

async function legacyPairingBlocker() {
  if (forgetPending) return "Forget is pending or requires recovery. Normal Client operations remain disabled.";
  if (secureEnrollmentComplete) return "This Client is already securely enrolled. Its Scheduler connection uses mutual TLS.";
  const diagnostics = await enrollmentDiagnostics();
  if (diagnostics.certificate || diagnostics.certificateHistory || diagnostics.bootstrap === "active")
    return "This Client has Scheduler certificate history. HTTP port 38942 is blocked; continue through pinned HTTPS secure enrollment or recovery.";
  if (diagnostics.recoveryRequired) return diagnostics.blocker || "Saved Client identity requires recovery. Pairing was retained.";
  if (["submitting", "pending", "approved"].includes(diagnostics.bootstrap))
    return "This Device ID has a secure enrollment request awaiting completion.";
  return "";
}

ipcMain.handle("remote:connect", async (event, value) => {
  trustedSettings(event);
  if (saving) return { error: "A connection is already being configured." };
  pairingRequestInProgress = undefined;
  saving = true;
  try {
    const blocker = await legacyPairingBlocker();
    if (blocker) return { error: blocker };
    let next;
    try { next = serverOrigin(value); } catch (error) { return { error: error.message }; }
    if (next === address && pairToken) {
      connectDashboard(address, pairToken);
      return snapshot();
    }
    if (!await safeStorage.isAsyncEncryptionAvailable()) return { error: "Windows secure storage is unavailable. Saved pairing retained." };
    if (!isDeviceId(deviceIdentity)) return { error: "Stable Client identity is unavailable. Reopen the Client or repair its protected identity storage." };
    const key = randomBytes(32).toString("base64url");
    const name = hostname().replace(/[^ -~]/g, "").trim().slice(0, 64) || productName;
    let response;
    try {
      response = await schedulerRequest(next, "/api/pairing.request", "POST", "Request " + key, 5000, { "X-TWC-Client": name, "X-TWC-Device-ID": deviceIdentity });
    } catch {
      return { error: "Scheduler unreachable. Check its address and LAN Remote settings." };
    }
    if (response.status === 404) return { error: "This Scheduler version does not support approval-based pairing." };
    if (response.status !== 201) {
      const body = await response.json().catch(() => ({}));
      const serverError = typeof body?.error === "string" ? body.error.replace(/[\r\n\t]+/g, " ").slice(0, 240) : "";
      if (serverError) connectionLog(next, `Legacy pairing rejected (HTTP ${response.status}): ${serverError}`);
      return { error: serverError || connectionError(next, response.status) };
    }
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
  if (forgetPending) return { error: "Forget is pending; pairing changes are disabled." };
  const request = pairingRequestInProgress;
  if (!request) return { error: "No pairing request is active. Start a new request." };
  if (saving) return { pairing: "pending" };
  if (Date.now() >= request.deadline) {
    pairingRequestInProgress = undefined;
    return { error: "Pairing code expired. Start a new pairing request." };
  }
  saving = true;
  try {
    const blocker = await legacyPairingBlocker();
    if (blocker) {
      pairingRequestInProgress = undefined;
      return { error: blocker };
    }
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
    if (result.status === "blocked" && typeof result.error === "string")
      return { error: result.error.replace(/[\r\n\t]+/g, " ").slice(0, 240) };
    const { token } = result;
    if (result.status !== "approved" || !isPairingToken(token) || result.deviceId !== deviceIdentity) return { error: "Pairing authentication failed or Scheduler Device ID did not match." };
    try {
      await savePairing(preferencesPath(), next, token, safeStorage, deviceIdentity);
    } catch {
      return { error: "Could not save the pairing in Windows secure storage." };
    }
    if (pairToken && address && address !== next) revokePairing(address, pairToken);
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

async function startForget(replacementDeviceId = null) {
  if (saving) return { error: "Wait for the connection to finish being configured." };
  if (forgetPending) {
    if (forgetOperation?.state === "confirmed") await finishConfirmedForget();
    else void attemptForget();
    return { ...snapshot(), state: forgetOperation?.state === "confirmed" ? "Forget confirmed" : "Forget pending",
      detail: "The saved Forget operation is being resumed." };
  }
  if (!secureEnrollmentComplete || !clientCertificates?.status()?.fingerprint || !address || !isDeviceId(deviceIdentity))
    return { ...snapshot(), error: "Forget cannot be confirmed securely because this Client has no active mTLS enrollment. Credentials were retained; ask the Scheduler administrator to revoke this Client." };
  saving = true;
  try {
    const pinned = clientCertificates.status().trustFingerprint;
    const caCertificatePem = clientCertificates.trustCertificateForConnection();
    if (!pinned || !forgetStore || (replacementDeviceId !== null && !isDeviceId(replacementDeviceId))) throw new Error("Protected Forget storage is unavailable.");
    // Verify the retained key and certificate are locally usable before
    // creating an offline operation that could not be submitted over mTLS.
    await clientCertificates.transportCredentials(new URL(secureOrigin(address)).hostname);
    const next = { schemaVersion: 1, operationId: randomBytes(16).toString("hex"), deviceId: deviceIdentity,
      schedulerAddress: address, caFingerprint: pinned, caCertificatePem, replacementDeviceId, createdAt: Date.now(), state: "pending",
      retrySecret: randomBytes(32).toString("base64url") };
    await forgetStore.save(next);
    forgetOperation = next;
    forgetPending = true;
    pairingRequestInProgress = undefined;
    closeDashboard();
    clientAudio.connect("", "");
    systemAudio.connect("", "");
    configurationSync.connect("", "");
    showState("Forget pending", "Normal Client operations are disabled until the Scheduler durably confirms Forget.");
    await attemptForget();
    return snapshot();
  } catch (error) {
    return { error: error?.message || "Could not securely save the Forget request. Existing credentials were retained." };
  } finally {
    saving = false;
  }
}

ipcMain.handle("remote:forget", async event => { trustedSettings(event); return startForget(); });
ipcMain.handle("remote:recover-new-identity", async event => {
  trustedSettings(event);
  if (!secureEnrollmentComplete || !clientCertificates?.status()?.fingerprint || !clientCertificates?.status()?.trustFingerprint)
    throw new Error("A trusted, working Client certificate is required to revoke the old Device ID before recovery.");
  const oldId = deviceIdentity;
  const replacementId = randomBytes(32).toString("hex");
  const answer = await dialog.showMessageBox(window, { type: "warning", buttons: ["Revoke and Create New Identity", "Cancel"], defaultId: 1, cancelId: 1,
    title: "Recover Client identity", message: "Revoke this Client and create a new Device ID?",
    detail: `Current Device ID: ${oldId}\nNew Device ID: ${replacementId}\nThe current certificate and pairing will be durably revoked first. Existing assignments and system-audio targets remain attached to the old ID and will not be transferred. The new enrollment requires Scheduler Admin approval.` });
  if (answer.response !== 0) return { cancelled: true };
  return startForget(replacementId);
});

async function finishConfirmedForget() {
  if (!forgetOperation || forgetOperation.state !== "confirmed") return;
  if (forgetOperation.replacementDeviceId) {
    const current = clientCertificates?.status();
    if (current?.deviceId !== forgetOperation.replacementDeviceId || current?.trustFingerprint !== forgetOperation.caFingerprint)
      await clientCertificates?.createNewDeviceIdentityRetainingTrust(forgetOperation.caCertificatePem, forgetOperation.caFingerprint, forgetOperation.replacementDeviceId);
  } else {
    await clientCertificates?.clearCredentialsForConfirmedForget();
  }
  await bootstrapEnrollment?.store?.clearForConfirmedForget();
  const identity = forgetOperation.replacementDeviceId || forgetOperation.deviceId;
  await savePairing(preferencesPath(), forgetOperation.schedulerAddress, "", safeStorage, identity,
    forgetOperation.replacementDeviceId ? { secureEnrollment: true, freshEnrollment: true } : {});
  address = forgetOperation.schedulerAddress; pairToken = ""; deviceIdentity = identity;
  secureEnrollmentComplete = !!forgetOperation.replacementDeviceId; mtlsBlocked = false;
  freshIdentityEnrollment = !!forgetOperation.replacementDeviceId;
  clientAudio.connect("", ""); systemAudio.connect("", ""); configurationSync.connect("", "");
  closeDashboard();
  forgetPending = false;
  showState(forgetOperation.replacementDeviceId ? "Recovery required" : "Forget confirmed", forgetOperation.replacementDeviceId
    ? "The previous Device ID was durably revoked. A new identity is ready for secure enrollment and Scheduler Admin approval; assignments remain on the old identity."
    : "The Scheduler durably revoked this Client. Pairing and certificate credentials were removed.");
}

async function retryConfirmedForgetCleanup() {
  try { await finishConfirmedForget(); }
  catch {
    forgetRetryTimer = setTimeout(() => { forgetRetryTimer = undefined; void retryConfirmedForgetCleanup(); }, 5000);
    forgetRetryTimer.unref?.();
  }
}

async function attemptForget() {
  if (!forgetOperation || forgetOperation.state !== "pending" || forgetRetryTimer) return;
  const operation = forgetOperation;
  if (!secureEnrollmentComplete || address !== operation.schedulerAddress || deviceIdentity !== operation.deviceId ||
      clientCertificates?.status()?.trustFingerprint !== operation.caFingerprint) {
    showState("Forget pending", "Saved Scheduler address or pinned CA changed. Credentials are retained; restore the original connection to retry.");
    return;
  }
  try {
    const url = secureOrigin(operation.schedulerAddress) + "/api/client-forget";
    const response = await mtlsTransport.request(url, { method: "POST", headers: { Authorization: `Forget ${operation.operationId} ${operation.retrySecret}` }, signal: AbortSignal.timeout(10_000) });
    const result = await response.json().catch(() => null);
    if (response.status === 200 && result?.operationId === operation.operationId && result.state === "committed") {
      forgetOperation = { ...operation, state: "confirmed", retrySecret: null };
      await forgetStore.save(forgetOperation);
      await finishConfirmedForget();
      return;
    }
    if ([400, 401, 403, 409].includes(response.status)) throw Object.assign(new Error("Scheduler rejected the saved Forget operation."), { permanent: true });
    throw new Error("Scheduler has not confirmed Forget yet.");
  } catch (error) {
    if (forgetOperation?.state === "confirmed") {
      showState("Forget recovery required", "The Scheduler confirmed revocation, but local credential cleanup is incomplete. Normal Client operations remain disabled while cleanup retries.");
      forgetRetryTimer = setTimeout(() => { forgetRetryTimer = undefined; void retryConfirmedForgetCleanup(); }, 5000);
      forgetRetryTimer.unref?.();
      return;
    }
    const message = error?.permanent
      ? "Forget remains pending because secure authorization needs attention. Credentials are retained and normal operations remain disabled."
      : "Forget pending. Scheduler is unreachable; the same request will retry automatically.";
    showState("Forget pending", message);
    const seconds = Math.min(60, 5 * 2 ** Math.min(forgetRetryAttempt++, 4));
    forgetRetryTimer = setTimeout(() => { forgetRetryTimer = undefined; void attemptForget(); }, seconds * 1000);
    forgetRetryTimer.unref?.();
  }
}

function layoutDashboard() {
  if (!window || window.isDestroyed() || !settingsView) return;
  const [width, height] = window.getContentSize();
  settingsView.setBounds({ x: 0, y: 0, width, height });
  if (!dashboard) return;
  const top = Math.min(headerHeight, height);
  dashboard.setBounds({ x: 0, y: top, width, height: height - top });
  dashboard.setVisible(dashboardReady);
  // Keep the trusted local dialog above the separate LAN dashboard view while it is open.
  window.contentView.addChildView(settingsOpen || releaseNotesOpen ? settingsView : dashboard);
}

function closeDashboard() {
  dashboardGeneration++;
  secureStatusResult = undefined;
  clearTimeout(retry);
  clearTimeout(connectDeadline);
  dashboardReady = false;
  if (!dashboard) return;
  const closing = dashboard;
  const oldSecureDashboardFile = secureDashboardFile;
  secureDashboardFile = undefined;
  dashboard = undefined;
  dashboardURL = undefined;
  if (oldSecureDashboardFile) void fs.rm(oldSecureDashboardFile, { force: true }).catch(() => {});
  if (window && !window.isDestroyed()) window.contentView.removeChildView(closing);
  if (!closing.webContents.isDestroyed()) closing.webContents.close();
}

function connectDashboard(origin, token, attempt = 0) {
  if (forgetPending) {
    clientAudio.connect("", ""); systemAudio.connect("", ""); configurationSync.connect("", "");
    showState("Forget pending", "Normal Client operations remain disabled until durable Scheduler confirmation.");
    return;
  }
  if (secureEnrollmentComplete) {
    if (!mtlsTransport || mtlsBlocked) {
      showState("Disconnected", "Secure Scheduler credentials need attention. Verify the Client certificate and pinned Scheduler trust.");
      return;
    }
    const secure = secureOrigin(origin);
    clientAudio.connect(secure, token);
    systemAudio.connect(secure, token);
    configurationSync.connect(secure, token);
    void clientAudio.poll();
    void connectSecureDashboard(attempt);
    return;
  }
  if (clientCertificates?.status()?.hasCertificateHistory) {
    closeDashboard();
    clientAudio.connect("", "");
    systemAudio.connect("", "");
    configurationSync.connect("", "");
    showState("Secure enrollment", "Resume secure enrollment to finish saving the Client credentials.");
    return;
  }
  closeDashboard();
  connectionLog(origin, `Connection attempt ${attempt + 1} using saved pairing`);
  clientAudio.connect(origin, token);
  systemAudio.connect(origin, token);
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
      recordSchedulerContact();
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
      systemAudio.connect("", "");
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
    if (!attempt) connectionLog(origin, `Connection lost. ${reason}`);
    else if (attempt === 1) connectionLog(origin, "Entered Offline state.");
    showState(attempt ? "Offline" : "Reconnecting", message);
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

async function connectSecureDashboard(attempt = 0) {
  closeDashboard();
  const origin = address;
  const token = pairToken;
  if (!secureEnrollmentComplete || !origin || !isPairingToken(token)) return;
  const generation = dashboardGeneration;
  const isCurrent = () => generation === dashboardGeneration && address === origin && pairToken === token &&
    !forgetPending && !mtlsBlocked && window && !window.isDestroyed();
  const secure = secureOrigin(origin);
  let failures = 0;
  let wasConnected = false;
  if (!attempt) showState("Connecting", "Connecting to the Scheduler with the enrolled Client certificate.");
  connectionLog(secure, attempt ? `Reconnection attempt ${attempt}.` : "Starting secure connection.");
  const controller = new AbortController();
  const authorization = "Pairing " + token;
  const get = async (route, binary = false) => {
    const response = await mtlsTransport.request(secure + route, { headers: { Authorization: authorization },
      signal: AbortSignal.any([controller.signal, AbortSignal.timeout(8000)]) });
    if (!response.ok) {
      const error = Object.assign(new Error(`Scheduler dashboard resource failed (HTTP ${response.status}).`), { code: `HTTP_${response.status}`, permanent: response.status === 401 || response.status === 403 });
      throw error;
    }
    return binary ? Buffer.from(await response.arrayBuffer()) : response.text();
  };
  try {
    const htmlValue = await get("/controller");
    if (!isCurrent()) return;
    const [remoteCss, themeCss, modalCss, script, regularFont, mediumFont, semiBoldFont, boldFont, logo, spotify] = await Promise.all([
      get("/remote.css"), get("/dashboard-theme.css"), get("/client-modal.css"), get("/remote.js"),
      get("/fonts/Poppins-Regular.ttf", true), get("/fonts/Poppins-Medium.ttf", true), get("/fonts/Poppins-SemiBold.ttf", true),
      get("/fonts/Poppins-Bold.ttf", true), get("/branding/twc-stafford-logo.png", true), get("/spotify.png", true),
    ]);
    if (!isCurrent()) return;
    const fonts = new Map([
      ["Poppins-Regular.ttf", regularFont], ["Poppins-Medium.ttf", mediumFont],
      ["Poppins-SemiBold.ttf", semiBoldFont], ["Poppins-Bold.ttf", boldFont],
    ]);
    const inlineCss = (themeCss + "\n" + modalCss + "\n" + remoteCss.replace(/@import\s+url\([\"']?\/client-modal\.css[\"']?\);?/g, ""))
      .replace(/url\([\"']?(?:\.\.\/assets\/fonts\/|\/fonts\/)(Poppins-(?:Regular|Medium|SemiBold|Bold)\.ttf)[\"']?\)/g,
        (_match, name) => `url(data:font/ttf;base64,${fonts.get(name).toString("base64")})`);
    let document = htmlValue
      .replace(/<link rel="stylesheet" href="\/dashboard-theme\.css">/, `<style>${inlineCss}</style>`)
      .replace(/\s*<link rel="stylesheet" href="\/remote\.css">/, "")
      .replace(/\s*<script src="\/remote\.js" defer><\/script>/, "")
      .replace("src=\"/branding/twc-stafford-logo.png\"", `src="data:image/png;base64,${logo.toString("base64")}"`)
      .replace("src=\"/spotify.png\"", `src="data:image/png;base64,${spotify.toString("base64")}"`)
      .replace("</body>", `<script>${script.replace(/<\/script/gi, "<\\/script")}</script></body>`)
      .replace("<head>", `<head><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline' data:; font-src data:; img-src data: blob:; connect-src 'none'; form-action 'none'; frame-ancestors 'none'; base-uri 'none'">`);
    if (!document.includes("clientSettings") && !document.includes("remote-play-toggle")) throw new Error("Scheduler dashboard document is incomplete.");
    if (!isCurrent()) return;
    const dashboardFile = path.join(app.getPath("userData"), `secure-dashboard-${randomBytes(12).toString("hex")}.html`);
    await fs.writeFile(dashboardFile, document, { flag: "wx", mode: 0o600 });
    if (!isCurrent()) { await fs.rm(dashboardFile, { force: true }); return; }
    const isolated = session.fromPartition("twc-secure-dashboard-" + randomBytes(8).toString("hex"), { cache: false });
    isolated.setPermissionRequestHandler((_contents, _permission, respond) => respond(false));
    isolated.setPermissionCheckHandler(() => false);
    const view = new WebContentsView({ webPreferences: { session: isolated, preload: path.join(__dirname, "secure-dashboard-preload.cjs"),
      sandbox: true, contextIsolation: true, nodeIntegration: false, webviewTag: false, backgroundThrottling: false, devTools: false } });
    dashboard = view;
    secureDashboardFile = dashboardFile;
    dashboardURL = pathToFileURL(dashboardFile).href;
    view.setVisible(false);
    window.contentView.addChildView(view);
    layoutDashboard();
    view.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    view.webContents.on("will-navigate", event => event.preventDefault());
    view.webContents.on("will-redirect", event => event.preventDefault());
    view.webContents.on("render-process-gone", () => retrySecure("The Client dashboard process stopped."));
    secureStatusResult = (success, reason) => {
      if (!isCurrent()) return;
      clearTimeout(connectDeadline);
      if (!success) {
        if (wasConnected && ++failures === 1) {
          connectionLog(secure, `Connection lost. ${reason} Retrying status on the next heartbeat.`);
          dashboardReady = false;
          layoutDashboard();
          showState("Reconnecting", "Secure Scheduler connection interrupted. Retrying.");
          connectDeadline = setTimeout(() => retrySecure("Scheduler status heartbeat timed out."), 30_000);
        } else {
          retrySecure(reason);
        }
        return;
      }
      recordSchedulerContact();
      if (!dashboardReady) {
        if (attempt || failures) connectionLog(secure, "Reconnection succeeded. Secure session restored.");
        dashboardReady = true;
        wasConnected = true;
        attempt = 0;
        failures = 0;
        layoutDashboard();
        connectionLog(secure, "Entered Connected state.");
        showState("Connected");
      }
    };
    connectionLog(secure, "Restoring secure dashboard session.");
    showState("Restoring", "Restoring the secure Scheduler session.");
    connectDeadline = setTimeout(() => retrySecure("Scheduler status was not restored in time."), 30_000);
    await view.webContents.loadFile(dashboardFile);
    if (dashboard === view && address === origin && pairToken === token) {
      connectionLog(secure, "Loaded locally isolated dashboard after authenticated Scheduler TLS retrieval.");
    }
  } catch (error) {
    controller.abort();
    if (!isCurrent()) return;
    if (error?.permanent || ["TWC_CERT_UNAVAILABLE", "TWC_AUTH_UNAVAILABLE"].includes(error?.code)) {
      blockMtlClient();
      return;
    }
    retrySecure(connectionError(secure, error));
  }

  function retrySecure(reason) {
    if (!isCurrent()) return;
    if (wasConnected && !failures) connectionLog(secure, `Connection lost. ${reason}`);
    connectionLog(secure, `Reconnection failed. ${reason}`);
    if (!attempt) connectionLog(secure, "Entered Offline state.");
    closeDashboard();
    const seconds = Math.min(30, 5 * 2 ** attempt);
    showState("Offline", `${reason} Retrying in ${seconds} seconds.`);
    retry = setTimeout(() => {
      if (!forgetPending && !mtlsBlocked && address === origin && pairToken === token && window && !window.isDestroyed())
        void connectSecureDashboard(attempt + 1);
    }, seconds * 1000);
  }
}

async function readSavedPairing() {
  return loadPairing(preferencesPath(), safeStorage, { readOnly: true }).catch(error => {
    if (error?.code !== "ENOENT") throw error;
    return { address: "", token: "" };
  });
}

async function restoreSavedPairing(saved) {
  const certificate = clientCertificates?.status();
  const identity = saved.deviceId || certificate?.deviceId || "";
  if (saved.token && !isDeviceId(identity)) throw new Error("Saved pairing has no valid stable Device ID.");
  if (identity && certificate?.ready && !saved.invalid && !saved.unavailable) await clientCertificates.ensureDeviceId(identity);
  address = saved.address;
  pairToken = saved.token;
  deviceIdentity = identity;
  secureEnrollmentComplete = saved.secureEnrollment === true;
  freshIdentityEnrollment = saved.freshEnrollment === true;
  storageUnavailable = !!saved.unavailable;
  savedPairingInvalid = !!saved.invalid;
  if (secureEnrollmentComplete) showState("Reconnecting", "Secure enrollment completed. The Client connects using mutual TLS.");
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
  let savedAtStartup;
  try { savedAtStartup = await readSavedPairing(); }
  catch { console.warn("Saved Client pairing could not be read; the record was retained."); }
  const forgetPath = path.join(app.getPath("userData"), "client-forget.bin");
  const bootstrapPath = path.join(app.getPath("userData"), "bootstrap-enrollment.bin");
  let allowCreate = !!savedAtStartup && !savedAtStartup.invalid && !savedAtStartup.unavailable && !savedAtStartup.secureEnrollment;
  if (allowCreate) {
    for (const file of [forgetPath, bootstrapPath]) {
      try { await fs.access(file); allowCreate = false; }
      catch (error) { if (error?.code !== "ENOENT") allowCreate = false; }
    }
  }
  clientCertificates = new ClientCertificateLifecycle(
    path.join(app.getPath("userData"), "client-certificates.json"), safeStorage,
  );
  try {
    await clientCertificates.initialize(savedAtStartup?.deviceId || null, { allowCreate });
    trustEnrollment = new TrustEnrollment(clientCertificates);
    if (savedAtStartup) await restoreSavedPairing(savedAtStartup);
  } catch (error) {
    console.warn("Client identity requires recovery:", error?.code || "unknown");
  }
  mtlsTransport = createMtlTransport({ getAddress: () => address,
    getCredentials: host => clientCertificates.transportCredentials(host) });
  forgetStore = new ForgetOperationStore(forgetPath, safeStorage);
  try {
    forgetOperation = await forgetStore.load();
    if (forgetOperation?.state === "pending") {
      if (forgetOperation.deviceId !== deviceIdentity) throw new Error("Forget operation belongs to a different saved Client identity.");
      forgetPending = true;
      closeDashboard(); clientAudio.connect("", ""); systemAudio.connect("", ""); configurationSync.connect("", "");
      showState("Forget pending", "Normal Client operations are disabled. Retrying the same Scheduler Forget operation.");
    } else if (forgetOperation?.state === "confirmed") await finishConfirmedForget();
  } catch {
    forgetPending = true;
    closeDashboard(); clientAudio.connect("", ""); systemAudio.connect("", ""); configurationSync.connect("", "");
    showState("Forget recovery required", "Protected Forget state could not be verified. Normal operations are disabled and saved credentials were retained.");
    if (forgetOperation?.state === "confirmed") void retryConfirmedForgetCleanup();
  }
  const bootstrapStore = new BootstrapEnrollmentStore(bootstrapPath, safeStorage);
  bootstrapEnrollment = new BootstrapEnrollment({
    store: bootstrapStore,
    context: async () => {
      if (!address) throw new Error("Set the Scheduler address and create a stable Client identity first.");
      const identity = await enrollmentIdentity();
      const status = clientCertificates?.status();
      if (!status?.trustFingerprint) throw new Error("Independently verify the Scheduler CA fingerprint before secure enrollment.");
      return { deviceId: identity, schedulerAddress: address, port: BOOTSTRAP_PORT, caFingerprint: status.trustFingerprint,
        ...(bootstrapRecoveryRequested ? { recoverAuthorization: true } : {}) };
    },
    prepare: async context => {
      const ca = await pinnedBootstrapCa();
      if (clientCertificates.status().trustFingerprint !== context.caFingerprint) throw new Error("Pinned Scheduler trust changed during enrollment.");
      const csrPem = await clientCertificates.createCsr(hostname());
      const pollingSecret = randomBytes(32).toString("base64url");
      const nonce = randomBytes(16).toString("hex");
      const csrFingerprint = createHash("sha256").update(csrPem).digest("hex");
      const pollingSecretHash = createHash("sha256").update(pollingSecret).digest("hex");
      const legacyToken = context.migration ? await legacyEnrollmentCredential(context.schedulerAddress, context.deviceId) : null;
      const statement = `${context.deviceId}\n${csrFingerprint}\n${pollingSecretHash}\n${nonce}` +
        (legacyToken ? `\nTWC legacy migration v1\n${createHash("sha256").update(legacyToken).digest("hex")}` : "");
      const proof = await clientCertificates.signEnrollmentProof(statement);
      return { pollingSecret, payload: { deviceId: context.deviceId, csrPem, proof, pollingSecret, nonce,
        ...(context.recoverAuthorization ? { recoverAuthorization: true } : {}), ...(context.migration ? { migration: true } : {}) } };
    },
    post: async (target, fingerprint, payload) => {
      const ca = await pinnedBootstrapCa();
      if (clientCertificates.status().trustFingerprint !== fingerprint) throw new Error("Pinned Scheduler trust changed during enrollment.");
      const legacyToken = payload.migration ? await legacyEnrollmentCredential(target, payload.deviceId) : undefined;
      return requestBootstrapHttps(target, ca, "/bootstrap/v1/requests", "POST", payload, undefined, BOOTSTRAP_PORT, legacyToken);
    },
    poll: async (target, fingerprint, id, secret) => {
      const ca = await pinnedBootstrapCa();
      if (clientCertificates.status().trustFingerprint !== fingerprint) throw new Error("Pinned Scheduler trust changed during enrollment.");
      return requestBootstrapHttps(target, ca, `/bootstrap/v1/requests/${id}`, "GET", null, secret);
    },
    complete: async (saved, issued) => {
      if (issued.requestId !== saved.requestId || issued.deviceId !== saved.deviceId ||
          !/^[a-f0-9]{64}$/.test(issued.fingerprint) || typeof issued.certificatePem !== "string" ||
          typeof issued.caCertificatePem !== "string")
        throw new Error("Scheduler returned certificate metadata for a different enrollment.");
      await clientCertificates.prepareEnrollmentCertificate(issued.certificatePem, issued.caCertificatePem,
        saved.deviceId, saved.requestId, issued.fingerprint);
      if (saved.migration) {
        closeDashboard();
        clientAudio.connect("", "");
        systemAudio.connect("", "");
        configurationSync.connect("", "");
      }
      let activation = issued;
      if (issued.state !== "active") {
        const ca = await pinnedBootstrapCa();
        const challengeResponse = await requestBootstrapHttps(saved.schedulerAddress, ca,
          `/bootstrap/v1/requests/${saved.requestId}/activation-challenge`, "POST", null, saved.pollingSecret);
        if (challengeResponse.status !== 200)
          throw new Error(`Scheduler refused the certificate activation challenge (HTTP ${challengeResponse.status}).`);
        const challenge = challengeResponse.body;
        if (challenge?.state === "active") {
          activation = challenge;
        } else {
          validateActivationChallenge(challenge, saved, issued.fingerprint);
          const statement = `TWC bootstrap activation v1\n${saved.requestId}\n${saved.deviceId}\n${issued.fingerprint}\n${challenge.challenge}`;
          const signature = await clientCertificates.signEnrollmentProof(statement);
          const activationResponse = await requestBootstrapHttps(saved.schedulerAddress, ca,
            `/bootstrap/v1/requests/${saved.requestId}/activate`, "POST",
            { challengeId: challenge.challengeId, signature }, saved.pollingSecret);
          if (activationResponse.status !== 200)
            throw new Error(`Scheduler did not confirm certificate activation (HTTP ${activationResponse.status}).`);
          activation = activationResponse.body;
        }
      }
      if (activation?.state !== "active" || activation.requestId !== saved.requestId || activation.deviceId !== saved.deviceId ||
          activation.certificateFingerprint !== issued.fingerprint ||
          (activation.pairingToken !== undefined && !isPairingToken(activation.pairingToken)))
        throw new Error("Scheduler did not confirm certificate activation.");
      await clientCertificates.activateEnrollmentCertificate(saved.requestId, issued.fingerprint, saved.deviceId);
      const token = saved.migration ? activation.pairingToken : activation.pairingToken || pairToken;
      if (!isPairingToken(token)) throw new Error("Scheduler committed the certificate without a recoverable pairing authorization.");
      await savePairing(preferencesPath(), saved.schedulerAddress, token, safeStorage, saved.deviceId, { secureEnrollment: true });
      address = saved.schedulerAddress;
      deviceIdentity = saved.deviceId;
      pairToken = token;
      secureEnrollmentComplete = true;
      freshIdentityEnrollment = false;
      mtlsBlocked = false;
      closeDashboard();
      clientAudio.connect("", "");
      systemAudio.connect("", "");
      configurationSync.connect("", "");
      if (window && !window.isDestroyed()) connectDashboard(address, pairToken);
      else showState("Reconnecting", "Secure enrollment completed. Connecting over mutual TLS.");
    },
  });
  if (storageUnavailable) showState("Reconnecting", "Windows secure storage is unavailable. Saved pairing retained.");
  else if (!pairToken) showState("Disconnected", savedPairingInvalid
    ? "The saved pairing could not be verified. See Enrollment diagnostics in Client settings." : "");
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
      const saved = await readSavedPairing();
      if (saved.unavailable || saved.invalid || !clientCertificates?.status().ready || !window || window.isDestroyed()) return;
      await restoreSavedPairing(saved);
      if (pairToken) connectDashboard(address, pairToken, secureEnrollmentComplete ? 0 : 1);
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
    systemAudio.connect("", "");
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
  if (forgetOperation?.state === "pending") void attemptForget();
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
