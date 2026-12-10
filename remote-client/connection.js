const form = document.getElementById("server-form");
const address = document.getElementById("server");
const dashboardConnectionCard = document.getElementById("dashboard-connection-card");
const dashboardConnectionStatus = document.getElementById("dashboard-connection-status");
const detail = document.getElementById("connection-detail");
const toggle = document.getElementById("toggle-settings");
const close = document.getElementById("close-settings");
const dialog = document.getElementById("connection-dialog");
const panel = document.getElementById("connection-panel");
const content = panel.parentElement;
const settingsTabs = document.getElementById("client-settings-tabs");
const settingsSections = Array.from(settingsTabs.querySelectorAll('[role="tab"]'), tab => ({
  tab, panel: document.getElementById(tab.getAttribute("aria-controls")),
}));
let activeSettingsTab = 0;

function selectSettingsTab(index) {
  activeSettingsTab = index;
  settingsSections.forEach(({ tab, panel }, position) => {
    const selected = position === index;
    tab.setAttribute("aria-selected", String(selected));
    tab.tabIndex = selected ? 0 : -1;
    panel.hidden = !selected;
  });
}

settingsSections.forEach(({ tab }, index) => tab.addEventListener("click", () => selectSettingsTab(index)));
settingsTabs.addEventListener("keydown", event => {
  const count = settingsSections.length;
  const next = event.key === "Home" ? 0 : event.key === "End" ? count - 1
    : event.key === "ArrowLeft" ? (activeSettingsTab + count - 1) % count
    : event.key === "ArrowRight" ? (activeSettingsTab + 1) % count : -1;
  if (next < 0) return;
  event.preventDefault();
  selectSettingsTab(next);
  settingsSections[next].tab.focus();
});

const button = document.getElementById("connect");
const legacyButton = document.getElementById("legacy-connect");
const bootstrapAddress = document.getElementById("bootstrap-address");
const schedulers = document.getElementById("schedulers");
const scan = document.getElementById("scan");
const discoveryStatus = document.getElementById("discovery-status");
const code = document.getElementById("pairing-code");
const pairing = document.getElementById("pairing");
const forget = document.getElementById("forget");
const liveAudioStatus = document.getElementById("live-audio-status");
const liveAudioVolume = document.getElementById("live-audio-volume");
const liveAudioFormat = document.getElementById("live-audio-format");
const liveAudioBuffer = document.getElementById("live-audio-buffer");
const liveAudioTarget = document.getElementById("live-audio-target");
const liveAudioFrames = document.getElementById("live-audio-frames");
const liveAudioRecovery = document.getElementById("live-audio-recovery");
const liveAudioError = document.getElementById("live-audio-error");
const certificateState = document.getElementById("certificate-state");
const certificateFingerprint = document.getElementById("certificate-fingerprint");
const certificateError = document.getElementById("certificate-error");
const bootstrapState = document.getElementById("certificate-bootstrap-state");
let bootstrapTimer;
let bootstrapPolling = false;
const trustVerificationDialog = document.getElementById("trust-verification-dialog");
const trustVerificationForm = document.getElementById("trust-verification-form");
const trustFingerprintInput = document.getElementById("trust-independent-fingerprint");
const trustVerificationError = document.getElementById("trust-verification-error");
let certificateStatusSnapshot = {};
function renderCertificateStatus(status) {
  certificateStatusSnapshot = status || {};
  certificateState.textContent = status.recoveryRequired ? "Recovery Required" : status.fingerprint ? `Certificate Ready · expires ${status.notAfter}` : "Not Enrolled";
  certificateFingerprint.textContent = status.trustFingerprint ? `Verified Scheduler fingerprint: ${status.trustFingerprint}` : "Scheduler identity has not been verified.";
  const diagnostics = status.diagnostics;
  if (diagnostics) {
    document.getElementById("enrollment-diagnostics").textContent = [
      `Device ID: ${diagnostics.deviceId || "Unavailable"}`,
      ...(diagnostics.certificateDeviceId && diagnostics.certificateDeviceId !== diagnostics.deviceId
        ? [`Certificate Device ID: ${diagnostics.certificateDeviceId}`] : []),
      `Pairing: ${diagnostics.pairing === "paired" ? "Present and decryptable" : diagnostics.pairing}`,
      `Certificate: ${diagnostics.certificate ? "Present" : "Absent"}`,
      `Certificate history: ${diagnostics.certificateHistory ? "Present" : "None recorded"}`,
      `Forget: ${diagnostics.forget}`,
      `Enrollment: ${diagnostics.bootstrap}`,
      `Storage or identity recovery required: ${diagnostics.recoveryRequired ? "Yes" : "No"}`,
    ].join(" ? ");
    document.getElementById("enrollment-next-action").textContent = diagnostics.blocker ||
      (["submitting", "pending", "approved"].includes(diagnostics.bootstrap)
        ? "Select the original Scheduler and request secure enrollment to resume the saved request." : "");
  }
  const renewalButton = document.getElementById("certificate-bootstrap");
  if (renewalButton) renewalButton.hidden = !status.secureEnrollment && !status.fingerprint;
  if (renewalButton && status.fingerprint) renewalButton.textContent = status.renewalDue ? "Renew Client certificate" : "Secure enrollment status";
  if (renewalButton && status.freshIdentityEnrollment) renewalButton.textContent = "Request Secure Enrollment";
  else if (renewalButton && status.secureEnrollment && status.trustFingerprint && (!status.fingerprint || !status.pairingAuthorization)) renewalButton.textContent = "Recover Client credentials";
  const identityRecovery = document.getElementById("recover-new-identity");
  if (identityRecovery) identityRecovery.hidden = !status.secureEnrollment || !status.trustFingerprint;
  updateFields();
}
document.getElementById("certificate-trust").addEventListener("click", async () => {
  certificateError.hidden = true;
  trustVerificationError.hidden = true;
  try {
    const result = await window.connection.certificateImportTrust();
    if (!result || result.cancelled) return;
    document.getElementById("trust-calculated-fingerprint").textContent = result.fingerprint;
    trustFingerprintInput.value = "";
    trustVerificationDialog.showModal();
    trustFingerprintInput.focus();
  } catch (error) {
    certificateError.textContent = error?.message || "Could not read the Scheduler trust file.";
    certificateError.hidden = false;
  }
});
async function cancelTrustVerification() {
  trustVerificationDialog.close();
  trustVerificationError.hidden = true;
  await window.connection.certificateCancelTrust().catch(() => {});
}
document.getElementById("trust-cancel").addEventListener("click", () => void cancelTrustVerification());
trustVerificationDialog.addEventListener("cancel", event => { event.preventDefault(); void cancelTrustVerification(); });
trustVerificationForm.addEventListener("submit", async event => {
  event.preventDefault();
  trustVerificationError.hidden = true;
  try {
    await window.connection.certificateConfirmTrust(trustFingerprintInput.value);
    trustVerificationDialog.close();
    if (typeof window.connection.certificateStatus === "function") await window.connection.certificateStatus().then(renderCertificateStatus);
    certificateState.textContent = "Scheduler identity independently verified.";
  } catch (error) {
    trustVerificationError.textContent = error?.message || "The entered fingerprint did not match.";
    trustVerificationError.hidden = false;
    trustFingerprintInput.focus();
  }
});
async function pollBootstrapStatus() {
  if (bootstrapPolling) return;
  bootstrapPolling = true;
  try {
    const result = await window.connection.certificateBootstrapStatus();
    if (["pending", "approved", "rejected", "expired", "active", "mismatch", "unavailable"].includes(result.state)) bootstrapState.hidden = false;
    if (result.unavailable && result.message) {
      bootstrapState.textContent = result.message;
      if (!bootstrapTimer) bootstrapTimer = setInterval(() => void pollBootstrapStatus(), 5000);
    } else if (result.state === "pending") {
      const codeText = result.code ? ` Verify comparison code ${result.code} in Scheduler settings.` : "";
      bootstrapState.textContent = `Secure enrollment is pending Admin approval.${codeText} Expires ${new Date(result.expiresAt).toLocaleString()}.`;
      if (!bootstrapTimer) bootstrapTimer = setInterval(() => void pollBootstrapStatus(), 5000);
    } else if (result.state === "approved") {
      bootstrapState.textContent = "Enrollment approved. The Client is receiving and activating its certificate over the pinned Scheduler connection.";
      if (!bootstrapTimer) bootstrapTimer = setInterval(() => void pollBootstrapStatus(), 5000);
    } else if (result.state === "active") {
      bootstrapState.textContent = "Secure enrollment completed. The Client certificate and pairing authorization are saved. The Client connects using mutual TLS.";
      clearInterval(bootstrapTimer); bootstrapTimer = undefined;
      await window.connection.certificateStatus().then(renderCertificateStatus).catch(() => {});
    } else if (result.state === "rejected" || result.state === "expired") {
      bootstrapState.textContent = result.state === "rejected" ? result.message || "Enrollment was rejected by the Scheduler Admin." : "Enrollment request expired. Start a new request.";
      clearInterval(bootstrapTimer); bootstrapTimer = undefined;
    } else if (result.state === "mismatch" || result.state === "unavailable") {
      bootstrapState.textContent = result.message || "Saved secure enrollment cannot be resumed. No new request was created.";
      clearInterval(bootstrapTimer); bootstrapTimer = undefined;
    } else if (result.state === "none") {
      bootstrapState.hidden = true;
      clearInterval(bootstrapTimer); bootstrapTimer = undefined;
    }
  } catch { /* Keep the pending request during brief LAN interruptions. */ }
  finally { bootstrapPolling = false; }
}
document.getElementById("certificate-bootstrap").addEventListener("click", async () => {
  certificateError.hidden = true; bootstrapState.hidden = false;
  try {
    const certificate = await window.connection.certificateStatus();
    const result = certificate?.secureEnrollment && !certificate.freshIdentityEnrollment && (!certificate.fingerprint || !certificate.pairingAuthorization)
      ? await window.connection.certificateBootstrapRecovery()
      : certificate?.renewalDue
        ? await window.connection.certificateBootstrapRenewal()
        : await window.connection.certificateBootstrapRequest();
    bootstrapState.hidden = false;
    if (result.state === "rejected" || result.state === "expired") bootstrapState.textContent = result.state === "rejected" ? result.message || "Enrollment was rejected by the Scheduler Admin." : "Enrollment request expired. Start a new request.";
    else if (result.state === "mismatch" || result.state === "unavailable") bootstrapState.textContent = result.message || "Saved secure enrollment cannot be resumed.";
    else if (result.state === "approved") {
      bootstrapState.textContent = "Enrollment approved. The Client is receiving and activating its certificate over the pinned Scheduler connection.";
      if (!bootstrapTimer) bootstrapTimer = setInterval(() => void pollBootstrapStatus(), 5000);
      void pollBootstrapStatus();
    }
    else if (result.state === "active") bootstrapState.textContent = "Secure enrollment completed. The Client certificate and pairing authorization are saved. The Client connects using mutual TLS.";
    else {
      bootstrapState.textContent = `Pending Admin approval. Verify comparison code ${result.code} in Scheduler settings. Expires ${new Date(result.expiresAt).toLocaleString()}.`;
      if (!bootstrapTimer) bootstrapTimer = setInterval(() => void pollBootstrapStatus(), 5000);
      void pollBootstrapStatus();
    }
  } catch (error) {
    certificateError.textContent = error?.message || "Could not request secure enrollment.";
    certificateError.hidden = false;
  }
});
document.getElementById("recover-new-identity").addEventListener("click", async event => {
  const button = event.currentTarget;
  button.disabled = true;
  certificateError.hidden = true;
  try {
    const result = await window.connection.recoverNewIdentity();
    if (!result?.cancelled) {
      bootstrapState.hidden = false;
      bootstrapState.textContent = result?.detail || "The previous identity is being revoked before a new Admin-approved enrollment.";
    }
  } catch (error) {
    certificateError.textContent = error?.message || "Could not start secure Client recovery.";
    certificateError.hidden = false;
  } finally { button.disabled = false; }
});
void pollBootstrapStatus();
if (typeof window.connection.certificateStatus === "function") void window.connection.certificateStatus().then(renderCertificateStatus).catch(() => { certificateState.textContent = "Recovery Required"; });
function renderLiveAudio(state) {
  liveAudioStatus.textContent = state.status;
  if (liveAudioVolume !== document.activeElement) liveAudioVolume.value = state.volume;
  if (liveAudioTarget !== document.activeElement) liveAudioTarget.value = String(state.bufferTarget ?? 100);
  const audio = state.diagnostics;
  liveAudioFormat.textContent = audio
    ? `${audio.codec.toUpperCase()} · ${audio.sampleRate / 1000} kHz · ${audio.channels} channels · ${audio.payloadKbps} kbps received${audio.bitrate ? ` · ${audio.bitrate / 1000} kbps target` : ""}`
    : "Waiting for stream statistics";
  liveAudioBuffer.textContent = audio?.bufferMs !== undefined
    ? `${audio.bufferMs} ms buffered · ${audio.averageBufferMs} ms average · ${audio.targetMs} ms target · ${audio.scheduleDelayMs} ms scheduling delay`
    : "";
  liveAudioFrames.textContent = audio
    ? `${audio.received} received · ${audio.decoded ?? 0} decoded · ${audio.missing ?? "Unknown"} missing · ${audio.duplicates} duplicates · ${audio.late} late/out of order · ${audio.timestampGaps} timestamp gaps · ${audio.invalid} invalid`
    : "";
  liveAudioRecovery.textContent = audio?.bufferMs !== undefined
    ? `${audio.underruns} underruns · ${audio.overflows} queue waits · ${audio.decoderErrors} decode errors · ${audio.concealed} frames filled with silence · ${audio.discontinuities} larger gaps`
    : "";
  liveAudioError.hidden = !state.error;
  liveAudioError.textContent = state.error || "";
}
window.connection.onSystemAudio(renderLiveAudio);
void window.connection.systemAudioStatus().then(renderLiveAudio).catch(() => {});
liveAudioVolume.addEventListener("input", () => {
  void window.connection.setSystemAudioVolume(liveAudioVolume.valueAsNumber).catch(() => {});
});
liveAudioTarget.addEventListener("change", () => {
  void window.connection.setSystemAudioBuffer(Number(liveAudioTarget.value)).then(renderLiveAudio).catch(() => {});
});
let saved;
let expanded = false;
let busy = false;
let waiting = false;
let scanning = false;
let scanTimer;
let discovered = [];

async function refreshSchedulers() {
  if (scanning || form.hidden) return;
  scanning = true;
  scan.disabled = true;
  discoveryStatus.textContent = "Looking for Schedulers...";
  try {
    const online = await window.connection.discover();
    const addresses = new Set(online.map(item => item.address));
    discovered = [...online.map(item => ({ ...item, online: true })),
      ...discovered.filter(item => !addresses.has(item.address)).map(item => ({ ...item, online: false }))].slice(0, 32);
    schedulers.replaceChildren(new Option("Select a Scheduler", ""));
    for (const item of discovered) {
      const host = new URL(item.address).hostname;
      const option = new Option(`${item.name} (${host}) · ${item.online ? "Available" : "Unavailable"}`, item.address);
      option.disabled = !item.online;
      schedulers.add(option);
    }
    let currentHost = "";
    try { currentHost = new URL(/^[a-z]+:\/\//i.test(address.value) ? address.value : `http://${address.value}`).hostname; } catch {}
    schedulers.value = online.find(item => new URL(item.address).hostname === currentHost)?.address || "";
    discoveryStatus.textContent = online.length ? "" : "No Scheduler found. You can enter its address manually.";
  } catch {
    discoveryStatus.textContent = "Discovery is unavailable. You can enter the Scheduler address manually.";
  } finally {
    scanning = false;
    scan.disabled = false;
  }
}

async function checkPairing() {
  if (!waiting) return;
  try {
    const result = await window.connection.pairingStatus();
    if (result.pairing === "pending") {
      if (result.message) {
        detail.textContent = result.message;
        detail.hidden = false;
      } else if (detail.textContent === "Scheduler unreachable. Waiting for it to come back online.") {
        detail.hidden = true;
      }
      setTimeout(checkPairing, 3000);
      return;
    }
    waiting = false;
    if (result.pairing === "approved") {
      address.value = result.address;
      showState(result);
      detail.textContent = "Pairing approved. Connecting to the Scheduler.";
      detail.hidden = false;
    } else {
      showState(result);
    }
  } catch {
    waiting = false;
    showState({ error: "Could not check the pairing request." });
  } finally {
    updateFields();
  }
}

function showState(state) {
  if (!state.error) {
    if (state.revision < (saved?.revision ?? 0)) return;
    const hadPairing = !!(saved?.paired || saved?.storageUnavailable);
    const hasPairing = !!(state.paired || state.storageUnavailable);
    if (!saved || hasPairing !== hadPairing) expanded = !hasPairing;
    if (!saved || !(expanded || saved.settingsOpen) || address.value === saved.address) address.value = state.address;
    saved = state;
  }
  const online = saved?.state === "Connected";
  const offlineScreen = document.getElementById("scheduler-offline");
  const restoring = saved?.state === "Restoring";
  const offline = !!saved?.showOfflineScreen;
  offlineScreen.hidden = !offline;
  if (offline) {
    document.getElementById("scheduler-offline-progress").textContent = restoring ? "Restoring secure session..." : "Reconnecting...";
    const lastContact = document.getElementById("scheduler-last-contact");
    const timestamp = saved.lastSuccessfulConnection;
    lastContact.hidden = !timestamp;
    if (timestamp) lastContact.textContent = "Last successful connection: " +
      new Date(timestamp).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "medium" });
  }
  dashboardConnectionStatus.textContent = saved?.state === "Forget pending" ? "Forget pending"
    : saved?.state === "Recovery required" || saved?.state === "Forget recovery required" ? "Recovery required"
      : online ? "Online" : restoring ? "Restoring" : saved?.paired && saved.state === "Reconnecting" ? "Reconnecting" : "Main Scheduler offline";
  dashboardConnectionCard.dataset.online = String(online);
  const message = state.error || ((!offline || saved?.settingsOpen) && saved?.detail) || "";
  detail.dataset.error = String(!!state.error);
  detail.textContent = message;
  detail.hidden = !message;
  updateFields();
  document.documentElement.classList.toggle("dashboard-behind-settings", !!(saved?.settingsOpen && saved.dashboardReady));
  if (saved?.settingsOpen && !dialog.open) {
    dialog.append(panel);
    settingsSections.forEach(({ tab, panel }) => {
      panel.setAttribute("role", "tabpanel");
      panel.setAttribute("aria-labelledby", tab.id);
    });
    selectSettingsTab(activeSettingsTab);
    dialog.showModal();
    if (typeof window.connection.certificateStatus === "function")
      void window.connection.certificateStatus().then(renderCertificateStatus).catch(() => {});
  } else if (!saved?.settingsOpen && dialog.open) {
    dialog.close();
    settingsSections.forEach(({ panel }) => {
      panel.hidden = false;
      panel.removeAttribute("role");
      panel.removeAttribute("aria-labelledby");
    });
    content.append(panel);
  }
}

function matchesSavedAddress() {
  if (!saved?.address) return false;
  const value = /^(?:http:\/\/)?([\d.]+)(?::(\d+))?\/?$/i.exec(address.value.trim());
  if (!value) return false;
  const url = new URL(saved.address);
  return value[1] === url.hostname && Number(value[2] ?? 38942) === Number(url.port || 80);
}

function updateFields() {
  const known = !!saved;
  const hasPairing = !!(saved?.paired || saved?.storageUnavailable);
  const sameServer = matchesSavedAddress();
  close.hidden = !saved?.settingsOpen;
  document.getElementById("client-update").hidden = !saved?.settingsOpen;
  const wasHidden = form.hidden;
  form.hidden = !known || !(expanded || saved.settingsOpen);
  if (form.hidden) {
    clearInterval(scanTimer);
    scanTimer = undefined;
  } else if (wasHidden) {
    void refreshSchedulers();
    scanTimer = setInterval(refreshSchedulers, 15000);
  }
  toggle.setAttribute("aria-expanded", String(!form.hidden));
  pairing.hidden = !waiting;
  const legacyBlocked = !!(certificateStatusSnapshot.fingerprint ||
    certificateStatusSnapshot.hasCertificateHistory || certificateStatusSnapshot.secureEnrollment ||
    saved?.connectionMode === "Secure mTLS");
  const secureAlreadyConnected = hasPairing && sameServer && saved?.connectionMode === "Secure mTLS";
  const blocked = busy || waiting || !!saved?.storageUnavailable || saved?.forgetStatus?.state === "pending";
  button.disabled = blocked || secureAlreadyConnected;
  legacyButton.disabled = blocked || legacyBlocked;
  document.getElementById("legacy-pairing-warning").textContent = legacyBlocked
    ? "Legacy Pairing is unavailable for this Client because it has secure enrollment or Scheduler trust history."
    : "Legacy Pairing uses unencrypted HTTP on port 38942 for older Scheduler installations.";
  schedulers.disabled = busy || waiting;
  address.disabled = busy || waiting;
  forget.hidden = !saved?.address;
  if (saved?.forgetStatus?.state === "pending") forget.textContent = "Retry Forget";
  else if (saved?.forgetStatus?.state === "confirmed") { forget.hidden = true; forget.textContent = "Forget Scheduler"; }
  else forget.textContent = "Forget Scheduler";
  forget.disabled = busy || waiting;
  const entered = address.value.trim();
  const ipv4 = /^(?:http:\/\/)?(\d{1,3}(?:\.\d{1,3}){3})(?::\d{1,5})?\/?$/.exec(entered);
  bootstrapAddress.textContent = ipv4
    ? `Secure enrollment endpoint: https://${ipv4[1]}:38945 (pinned HTTPS) · enrolled connection: mTLS port 38944`
    : "Secure enrollment endpoint: select a Scheduler or enter its private IPv4 address.";
  const mode = saved?.connectionMode || "Not connected";
  const port = saved?.connectionPort ? ` · Port ${saved.connectionPort}` : "";
  document.getElementById("connection-mode").textContent = `${mode}${port}`;
}

toggle.addEventListener("click", () => {
  const action = saved?.settingsOpen ? window.connection.closeSettings : window.connection.showSettings;
  void action().catch(() => showState({ error: "Could not open connection settings." }));
});
const header = document.getElementById("client-header");
const headerObserver = new ResizeObserver(() => {
  void window.connection.reportHeaderHeight(header.getBoundingClientRect().height).catch(() => {});
});
headerObserver.observe(header);
address.addEventListener("input", () => {
  schedulers.value = address.value;
  updateFields();
});
schedulers.addEventListener("change", () => {
  if (schedulers.value) address.value = new URL(schedulers.value).hostname;
  updateFields();
});
scan.addEventListener("click", () => void refreshSchedulers());
window.connection.onStatus(showState);
void window.connection.status().then(showState).catch(() =>
  showState({ error: "Could not read the saved connection settings." }));

function closeSettings() {
  void window.connection.closeSettings().catch(() => showState({ error: "Could not close connection settings." }));
}

close.addEventListener("click", closeSettings);
dialog.addEventListener("cancel", event => {
  event.preventDefault();
  closeSettings();
});
dialog.addEventListener("click", event => {
  if (event.target === dialog) closeSettings();
});

form.addEventListener("submit", async event => {
  event.preventDefault();
  if (button.disabled) return;
  busy = true;
  updateFields();
  try {
    const result = await window.connection.certificateBootstrapStart(address.value);
    const secureTarget = result.bootstrapAddress || bootstrapAddress.textContent.replace(/^Secure enrollment endpoint: /, "").split(" ")[0];
    bootstrapState.hidden = false;
    if (result.state === "pending" || result.state === "approved") {
      bootstrapState.textContent = result.state === "pending"
        ? `Secure enrollment pending Admin approval at ${secureTarget}. Verify comparison code ${result.code} in Scheduler settings. Expires ${new Date(result.expiresAt).toLocaleString()}.`
        : "Enrollment approved. The Client is receiving and activating its certificate over pinned HTTPS.";
      if (!bootstrapTimer) bootstrapTimer = setInterval(() => void pollBootstrapStatus(), 5000);
      void pollBootstrapStatus();
    } else if (result.state === "active") bootstrapState.textContent = "Certificate activated. Normal Scheduler operations use mTLS port 38944.";
    else if (result.state === "rejected") bootstrapState.textContent = result.message || "Enrollment was rejected by the Scheduler Admin.";
    else if (result.state === "expired") bootstrapState.textContent = "Enrollment request expired. Start a new request.";
    else if (result.state === "mismatch" || result.state === "unavailable")
      throw new Error(result.message || "Saved secure enrollment cannot be resumed.");
  } catch (error) {
    const message = error?.message?.replace(/^Error invoking remote method '[^']+': Error: /, "");
    showState({ error: message || "Secure enrollment failed. Check the Scheduler and its bootstrap listener on port 38945." });
    document.getElementById("enrollment-diagnostics").closest("details").open = true;
    await window.connection.certificateStatus().then(renderCertificateStatus).catch(() => {});
  } finally {
    busy = false;
    updateFields();
  }
});

legacyButton.addEventListener("click", async () => {
  if (legacyButton.disabled || !address.reportValidity()) return;
  busy = true; updateFields();
  try {
    const state = await window.connection.connect(address.value);
    if (state.pairing === "pending") {
      waiting = true; code.textContent = state.code; detail.hidden = true; setTimeout(checkPairing, 3000); return;
    }
    if (!state.error && state.address) address.value = state.address;
    showState(state);
  } catch (error) { showState({ error: error?.message || "Legacy pairing failed." }); }
  finally { busy = false; updateFields(); }
});

forget.addEventListener("click", async () => {
  if (busy || waiting) return;
  busy = true;
  updateFields();
  try {
    const state = await window.connection.forget();
    if (!state.error) {
      address.value = "";
      schedulers.value = "";
    }
    showState(state);
  } catch {
    showState({ error: "Could not forget the server." });
  } finally {
    busy = false;
    updateFields();
  }
});

document.getElementById("open-sync").addEventListener("click", () => {
  void window.connection.openSync().catch(() => showState({ error: "Could not open synchronization status." }));
});

const updateStatus = document.getElementById("update-status");
const updateProgress = document.getElementById("update-progress");
const updateButton = document.getElementById("update-action");
const updateCheck = document.getElementById("update-check");
const updateActions = {
  available: ["Download and Install", "download"],
  ready: ["Install and Restart", "install"],
  waiting: ["Cancel Installation", "cancel"],
};
function renderUpdate(update) {
  document.getElementById("update-installed").textContent = update.version ?? "Unknown";
  document.getElementById("update-latest").textContent = update.availableVersion ?? "Not reported";
  updateStatus.textContent = update.phase === "downloading" ? `${update.message} ${update.progress ?? 0}%` : update.message ?? "";
  updateProgress.hidden = update.phase !== "downloading";
  updateProgress.value = update.progress ?? 0;
  updateCheck.disabled = !["idle", "current", "available", "error"].includes(update.phase);
  const action = updateActions[update.phase];
  const actionReady = Array.isArray(action) && typeof action[0] === "string" && action[0].trim() !== "" &&
    ["download", "install", "cancel"].includes(action[1]);
  if (actionReady) {
    updateButton.textContent = action[0];
    updateButton.dataset.action = action[1];
    updateButton.setAttribute("aria-label", action[0]);
  } else {
    updateButton.textContent = "";
    delete updateButton.dataset.action;
    updateButton.removeAttribute("aria-label");
  }
  updateButton.hidden = !actionReady;
}
window.connection.onUpdate(renderUpdate);
void window.connection.updateStatus().then(renderUpdate).catch(() => {});
function requestUpdateAction(action) {
  void window.connection.updateAction(action).catch(() => {
    updateStatus.textContent = "Could not complete the update action. Try again.";
  });
}
updateButton.addEventListener("click", () => {
  if (["download", "install", "cancel"].includes(updateButton.dataset.action) && updateButton.textContent.trim())
    requestUpdateAction(updateButton.dataset.action);
});
updateCheck.addEventListener("click", () => requestUpdateAction("check"));

if (typeof window.connection.releaseNotes === "function") {
  const releaseDialog = document.getElementById("release-notes-dialog");
  const releaseChoice = document.getElementById("release-notes-choice");
  const releaseVersion = document.getElementById("release-notes-version");
  const releaseStatus = document.getElementById("release-notes-status");
  const releaseContent = document.getElementById("release-notes-content");
  let notes;
  let opening;
  let acknowledge = false;

  function addText(parent, tag, text) {
    const element = document.createElement(tag);
    element.textContent = text;
    parent.append(element);
    return element;
  }

  function renderRelease() {
    releaseContent.replaceChildren();
    const release = notes?.releases.find(item => item.version === releaseVersion.value);
    releaseStatus.hidden = !!release;
    if (!release) {
      releaseStatus.textContent = notes?.unavailable
        ? "Release notes are unavailable. Cached notes appear here when available."
        : "No release notes are available for this version.";
      return;
    }
    addText(releaseContent, "h3", `Version ${release.version}`);
    const date = new Date(release.date).toLocaleDateString(undefined, { dateStyle: "long" });
    addText(releaseContent, "p", `Released ${date}`);
    for (const section of release.sections) {
      const container = document.createElement("section");
      releaseContent.append(container);
      if (section.title) addText(container, "h4", section.title);
      let list;
      for (const line of section.lines) {
        if (line.bullet) {
          list ??= addText(container, "ul", "");
          addText(list, "li", line.text);
        } else {
          list = undefined;
          addText(container, "p", line.text);
        }
      }
    }
  }

  function confirmDisplay() {
    if (releaseDialog.open && acknowledge && document.visibilityState === "visible")
      void window.connection.releaseNotesDisplayed().catch(() => {});
  }

  async function openReleaseNotes(manual) {
    if (opening) {
      await opening;
      if (!manual || releaseDialog.open) return;
    }
    opening = (async () => {
      if (manual && !releaseDialog.open) {
        await window.connection.releaseNotesLayer(true);
        releaseStatus.hidden = false;
        releaseStatus.textContent = "Loading release notes…";
        releaseDialog.showModal();
      }
      notes = await window.connection.releaseNotes().catch(() => null);
      if (!manual && !notes?.automatic) return;
      if (!releaseDialog.open && manual) return;
      document.getElementById("release-notes-app").textContent = notes
        ? `TWC Spotify Client · Installed version ${notes.installedVersion}` : "TWC Spotify Client";
      releaseVersion.replaceChildren();
      releaseChoice.hidden = !notes?.releases.length;
      if (notes) {
        addText(releaseVersion, "option", `${notes.installedVersion} (installed)`).value = notes.installedVersion;
        for (const item of notes.releases.filter(item => item.version !== notes.installedVersion))
          addText(releaseVersion, "option", item.version).value = item.version;
        releaseVersion.value = notes.installedVersion;
      }
      renderRelease();
      if (!releaseDialog.open) {
        await window.connection.releaseNotesLayer(true);
        releaseDialog.showModal();
      }
      acknowledge = !!notes?.automatic;
      confirmDisplay();
    })().finally(() => { opening = undefined; });
    return opening;
  }

  releaseVersion.addEventListener("change", renderRelease);
  document.getElementById("close-release-notes").addEventListener("click", () => releaseDialog.close());
  releaseDialog.addEventListener("close", () => {
    acknowledge = false;
    void window.connection.releaseNotesLayer(false).catch(() => {});
  });
  document.addEventListener("visibilitychange", confirmDisplay);
  document.getElementById("open-release-notes").addEventListener("click", () => void openReleaseNotes(true).catch(() => {}));
  void openReleaseNotes(false).catch(() => {});
}
