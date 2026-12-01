import { CalendarDays, ListMusic, Monitor, Music2, Pause, Play, Settings, SkipBack, SkipForward, Volume2 } from "lucide-react";
import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { DashboardPlaylistCard, DashboardStatusUnit } from "./dashboard-cards";

const play = renderToStaticMarkup(createElement(Play, { fill: "currentColor", "aria-hidden": true }));
const pause = renderToStaticMarkup(createElement(Pause, { fill: "currentColor", "aria-hidden": true }));
const previous = renderToStaticMarkup(createElement(SkipBack, { "aria-hidden": true }));
const next = renderToStaticMarkup(createElement(SkipForward, { "aria-hidden": true }));
const volume = renderToStaticMarkup(createElement(Volume2, { size: 20, "aria-hidden": true }));
const settings = renderToStaticMarkup(createElement(Settings, { size: 20, "aria-hidden": true }));
const slot = (tag: string, id: string) => createElement(tag, { id, key: id });
const statusUnit = (label: string, icon: typeof Play, iconClass: string, children: ReactNode[], size?: number, fill?: string) =>
  renderToStaticMarkup(createElement(DashboardStatusUnit, { label, icon, iconClass, children, size, fill }));
const playlistCard = (icon: typeof Music2, label: string, titleId: string, detail: string, detailId?: string, action?: ReactNode) =>
  renderToStaticMarkup(createElement(DashboardPlaylistCard, { icon, label, title: "", titleId, detail, detailId, action }));
const changePlaylistButton = createElement("button", {
  type: "button", id: "change-playlist", className: "icon-btn", title: "Change Playlist", "aria-label": "Change Playlist", hidden: true, disabled: true,
}, createElement(ListMusic, { size: 20, "aria-hidden": true }));

export const remotePage = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>TWC Spotify Client</title>
  <link rel="stylesheet" href="/dashboard-theme.css">
  <link rel="stylesheet" href="/remote.css">
  <script src="/remote.js" defer></script>
</head>
<body class="remote-body">
  <main class="content remote-content">
    <header class="welcome remote-welcome" id="remote-header">
      <div class="remote-brand">
        <img id="brand-logo" class="brand-image" src="/branding/twc-stafford-logo.png" alt="TWC Stafford">
        <div class="remote-brand-text">
          <h1 id="brand-name" hidden>TWC Stafford</h1>
          <p>TWC Spotify Client</p>
        </div>
      </div>
      <div class="connection remote-connection" id="connection-card">
        <i class="remote-connection-dot" aria-hidden="true"></i>
        <div><b id="connection" role="status">Disconnected</b><span>LAN remote</span></div>
        <img class="spotify-mark" id="header-spotify-mark" src="/spotify.png" alt="" width="40" height="40">
        <button type="button" id="connection-settings" class="icon-btn" aria-label="Connection settings" title="Connection settings" hidden>${settings}</button>
      </div>
    </header>
    <form id="pair" class="panel remote-pair">
      <label for="code">Access code from Admin Settings</label>
      <input id="code" type="password" autocomplete="off" required maxlength="43">
      <button class="primary" type="submit">Connect</button>
    </form>
    <div id="player" hidden>
      <div id="dashboard" hidden>
        <section class="status-card">
          ${statusUnit("CURRENT STATUS", Play, "round-icon", [slot("b", "playback"), slot("span", "track")], undefined, "currentColor")}
          ${statusUnit("PLAYBACK DEVICE", Monitor, "square-icon", [
            slot("b", "device"),
            createElement("div", { className: "spotify-container", key: "process" },
              createElement("span", { className: "spotify-process-status" },
                createElement("i", { id: "spotify-process-dot", "aria-hidden": true, hidden: true }),
                slot("span", "device-status"),
              ),
              createElement("button", { id: "open-local-spotify", className: "spotify-open-button", type: "button", hidden: true }, "Open Spotify"),
            ),
            createElement("span", { id: "local-spotify-playback", hidden: true }),
            createElement("span", { id: "local-spotify-error", className: "spotify-open-error", role: "status", hidden: true }),
          ], 29)}
          ${statusUnit("NEXT SCHEDULED ACTION", CalendarDays, "square-icon blue-icon", [slot("b", "schedule-action"), slot("span", "schedule-time"),
            createElement("span", { id: "schedule-details", key: "details", hidden: true })], 28)}
        </section>
        <section class="playback-controls remote-playback" aria-label="Spotify playback controls">
          <div class="playback-buttons">
            <button type="button" id="remote-previous" class="icon-btn" aria-label="Previous track (unavailable on remote)" title="Previous track is unavailable in TWC Spotify Client" disabled>${previous}</button>
            <button type="button" id="remote-play-toggle" class="play-toggle" aria-label="Play" title="Play" aria-describedby="playback-lock" disabled>
              <span id="remote-play-icon">${play}</span>
              <span id="remote-pause-icon" hidden>${pause}</span>
            </button>
            <button type="button" id="remote-next" class="icon-btn" aria-label="Next track" title="Next track" aria-describedby="playback-lock" disabled>${next}</button>
          </div>
          <div class="volume-control">
            ${volume}
            <input id="spotify-volume" aria-label="Spotify volume" aria-describedby="playback-lock" type="range" min="0" max="100" value="0" disabled>
            <b id="spotify-volume-value">-%</b>
          </div>
          <span class="playback-note" id="playback-lock" role="status" hidden></span>
          <span class="playback-note" id="playback-summary"></span>
          <span class="playback-note" id="current-playlist" hidden></span>
          <span class="playback-note" id="playlist-feedback" role="status"></span>
        </section>
        <section class="playlist-row">
          ${playlistCard(Music2, "DEFAULT PLAYLIST", "default-playlist", "", "default-playlist-detail", changePlaylistButton)}
          ${playlistCard(ListMusic, "TODAY'S PLAYLIST / EXCEPTION", "today-playlist", "No exception set", "today-playlist-detail")}
        </section>
      </div>
      <button type="button" class="outline subtle remote-disconnect" id="disconnect">Disconnect</button>
    </div>
    <p class="remote-message" id="message" role="status"></p>
    <dialog id="playlist-dialog" class="dialog remote-playlist-dialog" aria-labelledby="playlist-dialog-title">
      <form id="playlist-form">
        <h2 id="playlist-dialog-title">Change Playlist</h2>
        <label for="playlist-choice">Spotify playlist</label>
        <select id="playlist-choice" required></select>
        <div class="remote-playlist-actions">
          <button type="submit" id="playlist-confirm" class="primary" disabled>Confirm &amp; Play</button>
          <button type="button" id="playlist-cancel" class="subtle">Cancel</button>
        </div>
        <p id="playlist-confirmation" aria-live="polite"></p>
        <p id="playlist-unavailable" role="status"></p>
      </form>
    </dialog>
  </main>
</body>
</html>`;

export const remoteStyles = `
@import url("/client-modal.css");
.remote-body { height: auto; min-height: 100vh; overflow: auto; background: radial-gradient(ellipse at 53% 3%, #fff, #fbfcfe 50%, #f6f8fc); }
.remote-body [hidden] { display: none !important; }
.remote-content { min-width: 0; }
#device-status { margin: 0; font: inherit; color: inherit; }
.remote-welcome { min-height: 0; align-items: center; margin-bottom: clamp(18px, 4vw, 32px); }
.remote-brand, .remote-brand h1 { min-width: 0; overflow-wrap: anywhere; }
.remote-brand .brand-image { width: min(100%, 180px); max-height: 60px; margin-bottom: 8px; }
.remote-welcome[data-desktop="true"] { align-items: flex-start; }
.remote-welcome[data-desktop="true"] .remote-brand { display: flex; align-items: center; gap: 16px; }
.remote-welcome[data-desktop="true"] .brand-image { flex: 0 1 180px; min-width: 0; margin-bottom: 0; }
.remote-brand-text { min-width: 0; }
.remote-brand h1 { font-size: clamp(27px, 4.5vw, 44px); }
.remote-brand p { font-size: clamp(16px, 2vw, 20px); color: #52647f; }
.remote-connection { margin-top: 0; min-height: 72px; }
.remote-welcome[data-desktop="true"] .remote-connection { flex: 0 0 auto; width: min(320px, 46%); gap: 10px; }
.remote-welcome[data-desktop="true"] .spotify-mark { flex: 0 0 40px; }
.remote-connection > div span { color: #52647f; }
.remote-connection-dot { flex: 0 0 12px; height: 12px; border-radius: 50%; background: #dc4c4c; }
.remote-connection[data-online="true"] .remote-connection-dot { background: #22a06b; }
#connection-settings { flex: 0 0 40px; width: 40px; height: 40px; }
.remote-pair { display: grid; gap: 10px; max-width: 420px; }
.remote-pair label { font-size: 14px; font-weight: 600; }
.remote-pair input { width: 100%; min-width: 0; min-height: 44px; padding: 8px 12px; border: 1px solid #8190a8; border-radius: 9px; background: #fff; }
.remote-pair button, .remote-disconnect { justify-self: start; min-height: 44px; }
.status-line > .round-icon, .status-line > .square-icon { flex: 0 0 auto; }
.remote-playback .icon-btn:disabled:hover { color: #7789a4; background: transparent; }
.remote-disconnect { margin-top: 18px; }
.remote-content :focus-visible { outline: 3px solid #251d51; outline-offset: 3px; }
.remote-message { color: #9c3c2a; overflow-wrap: anywhere; font-size: 14px; }
.remote-message:empty { display: none; }
.remote-content .info-card:has(> #change-playlist:not([hidden])) { grid-template-columns: 52px minmax(0, 1fr) auto; }
#change-playlist { align-self: center; width: 42px; height: 42px; }
.remote-playlist-actions { display: flex; justify-content: flex-start; gap: 8px; }
.remote-playlist-dialog h2, .remote-playlist-dialog p { margin: 0; overflow-wrap: anywhere; }
.remote-playlist-dialog p:empty, #playlist-feedback:empty { display: none; }
#playlist-feedback[data-error="true"] { color: #9c3c2a; }
@media (max-width: 700px) {
  .remote-welcome { align-items: stretch; }
  .remote-welcome[data-desktop="true"] .remote-connection { align-self: flex-end; width: min(100%, 320px); }
}
`;

export const remoteScript = `
const element = id => document.getElementById(id);
const playToggle = element("remote-play-toggle");
const nextTrack = element("remote-next");
const slider = element("spotify-volume");
const desktop = globalThis.location?.pathname === "/controller";
const spotifyBridge = desktop ? globalThis.localSpotify : undefined;
const settingsBridge = desktop ? globalThis.clientSettings : undefined;
const connectionSettings = element("connection-settings");
element("remote-header").dataset.desktop = String(desktop);
connectionSettings.hidden = !desktop;
const changePlaylist = element("change-playlist");
const playlistDialog = element("playlist-dialog");
const playlistChoice = element("playlist-choice");
const playlistFeedback = element("playlist-feedback");
let localDevice;
let readingLocalSpotify = false;
let openingLocalSpotify = false;
let code = "";
let status = null;
let online = false;
let busy = false;
let commandBusy = false;
let volumeDraft = null;
let pendingVolume = null;
let generation = 0;
let logoRevision = "";
let logoUrl = "";

function updateLogo() {
  const revision = status?.brandLogoRevision || "";
  if (revision === logoRevision) return;
  logoRevision = revision;
  if (logoUrl) URL.revokeObjectURL(logoUrl);
  logoUrl = "";
  element("brand-logo").src = "/branding/twc-stafford-logo.png";
  element("brand-logo").alt = "TWC Stafford";
  if (!revision) return;
  const version = generation;
  void fetch("/brand-logo", {
    headers: desktop ? {} : { Authorization: "Bearer " + code },
    cache: "no-store",
    signal: AbortSignal.timeout(10000),
  }).then(async response => {
    if (!response.ok) return;
    const image = await response.blob();
    if (version !== generation || logoRevision !== revision) return;
    logoUrl = URL.createObjectURL(image);
    element("brand-logo").src = logoUrl;
    element("brand-logo").alt = status.brandName || "TWC Stafford";
  }).catch(() => {});
}

function drawDevice() {
  element("device").textContent = desktop ? localDevice?.computerName || "This computer"
    : status?.deviceActive ? status.device : "No active Spotify device";
  const running = desktop ? localDevice?.running : status?.spotifyRunning;
  const processDot = element("spotify-process-dot");
  processDot.hidden = typeof running !== "boolean";
  processDot.className = "spotify-status-dot " + (running ? "is-open" : "is-closed");
  element("device-status").textContent = typeof running === "boolean"
    ? "Spotify is " + (running ? "Open" : "Closed") : "Local Spotify status unavailable.";
  const playback = element("local-spotify-playback");
  playback.hidden = !desktop;
  playback.textContent = "Local playback: " + (localDevice?.playback || "Unknown");
  const open = element("open-local-spotify");
  open.hidden = !spotifyBridge || running !== false;
  open.disabled = openingLocalSpotify || !!status?.blocked;
  open.textContent = openingLocalSpotify ? "Opening..." : "Open Spotify";
}

async function refreshLocalSpotify() {
  if (!spotifyBridge || readingLocalSpotify) return;
  readingLocalSpotify = true;
  try {
    localDevice = await spotifyBridge.status();
  } catch {
    localDevice = { computerName: localDevice?.computerName, running: null, playback: "Unknown" };
  } finally {
    readingLocalSpotify = false;
    drawDevice();
  }
}

function draw() {
  element("pair").hidden = desktop || !!code;
  element("player").hidden = !desktop && !code;
  element("disconnect").hidden = desktop;
  element("dashboard").hidden = !online || !status;
  element("connection").textContent = online ? "Online" : "Disconnected";
  element("connection-card").dataset.online = String(online);
  element("brand-name").textContent = status?.brandName || "TWC Stafford";
  element("brand-name").hidden = !desktop && !status;
  updateLogo();
  const spotifyConnected = status && !["disconnected", "authentication-required"].includes(status.spotify);
  const deviceReady = status?.available && status.device;
  const waitingForDevice = spotifyConnected
    ? "Waiting for an available Spotify playback device" : "Connect Spotify to control playback";
  element("playback").textContent = status?.playing ? "Playing"
    : status?.deviceActive ? "Paused" : deviceReady ? "Ready" : spotifyConnected ? "Unavailable" : "Disconnected";
  element("track").textContent = status?.track || (deviceReady ? "Ready on " + status.device : waitingForDevice);
  drawDevice();
  const actions = status?.upcomingActions;
  const action = actions ? actions[0] : status?.nextAction;
  element("schedule-action").textContent = action?.title ||
    (status?.schedulerEnabled === false ? "Scheduler disabled" : "No upcoming scheduled action");
  element("schedule-time").textContent = action?.description ||
    (actions && status.schedulerEnabled !== false ? "No upcoming Spotify actions or assigned audio" : "");
  const details = element("schedule-details");
  details.textContent = actions && action ? [action.recurrence, status.timeZone].filter(Boolean).join("  |  ") : "";
  details.hidden = !details.textContent;
  element("default-playlist").textContent = status?.defaultPlaylist || "No playlist selected";
  element("default-playlist-detail").textContent = status?.defaultPlaylist ? (status.defaultPlaylistTracks ?? 0) + " tracks" : "Choose in Settings";
  element("today-playlist").textContent = status?.todayPlaylist?.title || "No playlist assigned";
  element("today-playlist-detail").textContent = status?.todayPlaylist?.detail || "";
  element("playback-summary").textContent = deviceReady
    ? status.deviceActive ? "Playback " + (status.playing ? "playing" : "paused") + "  |  " + status.device : "Ready to play on " + status.device
    : waitingForDevice;
  const lock = element("playback-lock");
  lock.hidden = !status?.blocked;
  lock.textContent = status?.blocked || "";
  slider.disabled = commandBusy || !status?.supportsVolume || !!status.blocked;
  if (slider.disabled) volumeDraft = null;
  slider.value = String(volumeDraft ?? status?.volume ?? 0);
  element("spotify-volume-value").textContent = (status?.volume ?? "-") + "%";
  const playing = status?.playing === true;
  const toggleLabel = playing ? "Pause" : "Play";
  playToggle.setAttribute("aria-label", toggleLabel);
  playToggle.title = toggleLabel;
  element("remote-play-icon").hidden = playing;
  element("remote-pause-icon").hidden = !playing;
  playToggle.disabled = busy || !status?.available || !!status.blocked;
  nextTrack.disabled = playToggle.disabled || !playing;
  const currentPlaylist = element("current-playlist");
  currentPlaylist.hidden = !desktop || !status?.currentPlaylist;
  currentPlaylist.textContent = status?.currentPlaylist ? "Current playlist: " + status.currentPlaylist : "";
  changePlaylist.hidden = !desktop;
  changePlaylist.disabled = busy || !online || !status?.playlists?.length || !!status.blocked;
  if (playlistDialog.open) drawPlaylistConfirmation();
}

function drawPlaylistConfirmation() {
  const selected = status?.playlists?.find(item => item.id === playlistChoice.value);
  element("playlist-confirmation").textContent = selected ? "Play “" + selected.name + "” on the active Spotify device?" : "";
  const unavailable = !online ? "Connection to the Scheduler is unavailable."
    : status?.blocked || (!status?.available || !status.deviceActive ? "Activate a controllable Spotify playback device to continue." : "");
  element("playlist-unavailable").textContent = unavailable;
  element("playlist-confirm").disabled = busy || !selected || !!unavailable;
  return selected;
}

function playlistMessage(message, error) {
  playlistFeedback.textContent = message;
  playlistFeedback.dataset.error = String(error);
}

async function request(action, value) {
  if ((!desktop && !code) || busy) return;
  const version = generation;
  busy = true;
  commandBusy = action !== "getStatus";
  draw();
  try {
    const query = action === "volume" ? "?percent=" + value : action === "playlist" ? "?id=" + encodeURIComponent(value.id) : "";
    const response = await fetch("/api/playback." + action + query, {
      method: action === "getStatus" ? "GET" : "POST",
      headers: desktop ? {} : { Authorization: "Bearer " + code },
      cache: "no-store",
      signal: AbortSignal.timeout(20000),
    });
    const data = await response.json();
    if (version !== generation) return;
    if (response.status === 401) {
      code = "";
      status = null;
      online = false;
    } else if (response.ok || (response.status === 409 && data.status)) {
      status = data.status;
      online = true;
    } else if (response.status === 502 && action !== "playlist") {
      status = null;
      online = true;
    } else if (action === "getStatus") {
      status = null;
    }
    if (action === "playlist") {
      playlistMessage(response.ok ? "Now playing “" + value.name + "”." : data.error || "Playlist playback could not be confirmed.", !response.ok);
    } else {
      element("message").textContent = data.error === status?.blocked ? "" : data.error || "";
    }
  } catch {
    if (version !== generation) return;
    status = null;
    online = false;
    element("message").textContent = "Connection to Admin is unavailable. Retrying.";
    if (action === "playlist") playlistMessage("The Scheduler connection was lost before playback could be confirmed.", true);
  } finally {
    if (version === generation) {
      busy = false;
      commandBusy = false;
      draw();
      const queuedVolume = pendingVolume;
      pendingVolume = null;
      if (queuedVolume !== null && !slider.disabled && queuedVolume !== status?.volume)
        void request("volume", queuedVolume);
    }
  }
}

element("pair").addEventListener("submit", event => {
  event.preventDefault();
  code = element("code").value.trim();
  element("code").value = "";
  void request("getStatus");
});
element("disconnect").addEventListener("click", () => {
  generation++;
  code = "";
  status = null;
  online = false;
  busy = false;
  commandBusy = false;
  pendingVolume = null;
  volumeDraft = null;
  element("message").textContent = "";
  draw();
});
playToggle.addEventListener("click", () => void request(status?.playing ? "pause" : "play"));
nextTrack.addEventListener("click", () => void request("next"));
changePlaylist.addEventListener("click", () => {
  if (changePlaylist.disabled || !desktop) return;
  playlistChoice.replaceChildren(new Option("Select a playlist", ""));
  for (const item of status.playlists) playlistChoice.add(new Option(item.name, item.id));
  playlistMessage("", false);
  playlistDialog.showModal();
  drawPlaylistConfirmation();
});
playlistChoice.addEventListener("change", drawPlaylistConfirmation);
element("playlist-cancel").addEventListener("click", () => playlistDialog.close());
element("playlist-form").addEventListener("submit", event => {
  event.preventDefault();
  if (!desktop || !playlistDialog.open) return;
  const selected = drawPlaylistConfirmation();
  if (element("playlist-confirm").disabled) return;
  playlistDialog.close();
  playlistMessage("Starting playlist on Spotify…", false);
  void request("playlist", selected);
});
slider.addEventListener("input", () => { volumeDraft = Number(slider.value); });
function commitVolume() {
  if (volumeDraft === null || slider.disabled) return;
  const value = volumeDraft;
  volumeDraft = null;
  if (value === status?.volume) return;
  if (busy) pendingVolume = value;
  else void request("volume", value);
}
slider.addEventListener("pointerup", commitVolume);
slider.addEventListener("keyup", commitVolume);
for (const event of ["pointercancel", "blur"]) {
  slider.addEventListener(event, () => { volumeDraft = null; draw(); });
}
setInterval(() => void request("getStatus"), 5000);
draw();
if (spotifyBridge) {
  element("open-local-spotify").addEventListener("click", async () => {
    if (openingLocalSpotify || localDevice?.running !== false) return;
    openingLocalSpotify = true;
    const error = element("local-spotify-error");
    error.hidden = true;
    drawDevice();
    try { await spotifyBridge.open(); }
    catch {
      error.textContent = "Could not open Spotify.";
      error.hidden = false;
    } finally {
      openingLocalSpotify = false;
      drawDevice();
      void refreshLocalSpotify();
    }
  });
  setInterval(refreshLocalSpotify, 5000);
  void refreshLocalSpotify();
}
if (desktop) {
  connectionSettings.addEventListener("click", () => {
    if (typeof settingsBridge?.open === "function") {
      void settingsBridge.open().catch(() => {
        element("message").textContent = "Could not open connection settings.";
      });
    } else {
      globalThis.open("/controller/connection-settings", "_blank");
    }
  });
}
if (desktop) void request("getStatus");
`;

