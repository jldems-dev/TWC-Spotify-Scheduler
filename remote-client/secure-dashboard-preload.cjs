const { contextBridge, ipcRenderer, webFrame } = require("electron");

// The Client owns its persistent header. The Scheduler also serves this page to browsers.
webFrame.insertCSS(
  `
    .remote-content > .remote-welcome { display: none !important; }
    .remote-body .remote-content { padding-top: 0 !important; }
    .remote-playback #current-playlist { display: none !important; }
    #open-local-spotify, #local-spotify-playback, #local-spotify-error { display: none !important; }
    .status-card > .status-unit > .status-line > :is(.round-icon, .square-icon):not([style*="background-color:"]) {
      background-color: #F1F4FB !important;
    }
  `,
);

// Older Scheduler dashboards still render the playlist and playback state in separate elements.
function initializePlaybackSummary() {
  const playlist = document.getElementById("current-playlist");
  const summary = document.getElementById("playback-summary");
  const playback = document.getElementById("playback");
  const connection = document.getElementById("connection");
  if (!playlist || !summary || !playback || !connection) return;
  const feedback = document.getElementById("playlist-feedback");

  const update = () => {
    const name = playlist.textContent.replace(/^Current playlist:/, "").trim();
    const state = playback.textContent.trim();
    let label = "No playlist playing";
    if (connection.textContent.trim() !== "Online") label = "Client disconnected";
    else if (state === "Playing") label = name ? `Now playing: ${name}` : "Playback active · Playlist unavailable";
    else if (state === "Paused" && name) label = `Paused: ${name}`;
    if (summary.textContent !== label) summary.textContent = label;
    if (feedback?.dataset.error === "false" && feedback.textContent.startsWith("Now playing")) {
      feedback.textContent = "";
    }
  };

  summary.setAttribute("role", "status");
  const observer = new MutationObserver(update);
  for (const element of [playlist, summary, playback, connection, feedback]) {
    if (!element) continue;
    observer.observe(element, { childList: true, characterData: true, subtree: true });
  }
  update();
}

function initializeChangePlaylistIcon() {
  const button = document.getElementById("change-playlist");
  const previousIcon = button?.querySelector("svg");
  if (!previousIcon) return;

  const icon = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  for (const [name, value] of Object.entries({
    xmlns: "http://www.w3.org/2000/svg",
    width: "20",
    height: "20",
    viewBox: "0 0 24 24",
    fill: "none",
    stroke: "currentColor",
    "stroke-width": "2",
    "stroke-linecap": "round",
    "stroke-linejoin": "round",
    class: "lucide lucide-arrow-left-right",
    "aria-hidden": "true",
  })) icon.setAttribute(name, value);
  for (const d of ["M8 3 4 7l4 4", "M4 7h16", "m16 21 4-4-4-4", "M20 17H4"]) {
    const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
    path.setAttribute("d", d);
    icon.appendChild(path);
  }
  previousIcon.replaceWith(icon);
}

function initializeDashboard() {
  initializeChangePlaylistIcon();
  initializePlaybackSummary();
}

if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", initializeDashboard, { once: true });
} else {
  initializeDashboard();
}

contextBridge.exposeInMainWorld("clientSettings", {
  secureMtl: true,
  open: () => ipcRenderer.invoke("remote:open-connection-settings"),
  playback: (action, value) => ipcRenderer.invoke("dashboard:playback", action, value),
  brandLogo: () => ipcRenderer.invoke("dashboard:brand-logo"),
});
