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
const button = document.getElementById("connect");
const schedulers = document.getElementById("schedulers");
const scan = document.getElementById("scan");
const discoveryStatus = document.getElementById("discovery-status");
const code = document.getElementById("pairing-code");
const pairing = document.getElementById("pairing");
const forget = document.getElementById("forget");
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
      const option = new Option(`${item.name} (${item.address.slice(7)}) ? ${item.online ? "Available" : "Unavailable"}`, item.address);
      option.disabled = !item.online;
      schedulers.add(option);
    }
    schedulers.value = addresses.has(address.value) ? address.value : "";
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
  dashboardConnectionStatus.textContent = online ? "Online" : "Disconnected";
  dashboardConnectionCard.dataset.online = String(online);
  const message = state.error || saved?.detail || "";
  detail.dataset.error = String(!!state.error);
  detail.textContent = message;
  detail.hidden = !message;
  updateFields();
  document.documentElement.classList.toggle("dashboard-behind-settings", !!(saved?.settingsOpen && saved.dashboardReady));
  if (saved?.settingsOpen && !dialog.open) {
    dialog.append(panel);
    dialog.showModal();
  } else if (!saved?.settingsOpen && dialog.open) {
    dialog.close();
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
  button.textContent = hasPairing && sameServer ? "Reconnect" : "Request Pairing";
  button.disabled = busy || waiting || (saved?.storageUnavailable && sameServer);
  schedulers.disabled = busy || waiting;
  address.disabled = busy || waiting;
  forget.hidden = !saved?.address;
  forget.disabled = busy || waiting;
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
  if (schedulers.value) address.value = schedulers.value;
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
  if (busy || waiting) return;
  busy = true;
  updateFields();
  try {
    const state = await window.connection.connect(address.value);
    if (state.pairing === "pending") {
      waiting = true;
      code.textContent = state.code;
      detail.hidden = true;
      setTimeout(checkPairing, 3000);
      return;
    }
    if (!state.error && state.address) address.value = state.address;
    showState(state);
    if (!state.error && state.paired) expanded = false;
  } catch {
    showState({ error: "Could not configure the connection." });
  } finally {
    busy = false;
    updateFields();
  }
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
  document.getElementById("update-release").hidden = !update.notes;
  document.getElementById("update-notes").textContent = update.notes ?? "";
  updateStatus.textContent = update.phase === "downloading" ? `${update.message} ${update.progress ?? 0}%` : update.message ?? "";
  updateProgress.hidden = update.phase !== "downloading";
  updateProgress.value = update.progress ?? 0;
  updateCheck.disabled = !["idle", "current", "available", "error"].includes(update.phase);
  const action = updateActions[update.phase];
  updateButton.hidden = !action;
  updateButton.textContent = action?.[0] ?? "";
  updateButton.dataset.action = action?.[1] ?? "";
}
window.connection.onUpdate(renderUpdate);
void window.connection.updateStatus().then(renderUpdate).catch(() => {});
function requestUpdateAction(action) {
  void window.connection.updateAction(action).catch(() => {
    updateStatus.textContent = "Could not complete the update action. Try again.";
  });
}
updateButton.addEventListener("click", () => requestUpdateAction(updateButton.dataset.action));
updateCheck.addEventListener("click", () => requestUpdateAction("check"));
