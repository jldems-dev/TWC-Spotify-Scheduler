const { execFile } = require("node:child_process");
const { hostname } = require("node:os");
const path = require("node:path");
const { promisify } = require("node:util");

const execute = promisify(execFile);
const system32 = path.win32.join(process.env.SystemRoot || "C:\\Windows", "System32");
const powershell = path.win32.join(system32, "WindowsPowerShell", "v1.0", "powershell.exe");
const processQuery = "if (Get-Process -Name Spotify -ErrorAction SilentlyContinue) { 'Open' } else { 'Closed' }";

// Query Spotify's Windows media sessions independently of the Scheduler's Spotify account.
const playbackQuery = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Runtime.WindowsRuntime
$type = [Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager, Windows.Media.Control, ContentType=WindowsRuntime]
$asTask = [System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
    $_.Name -eq 'AsTask' -and $_.IsGenericMethod -and $_.GetParameters().Count -eq 1 -and
    $_.GetParameters()[0].ParameterType.Name -like 'IAsyncOperation?1'
} | Select-Object -First 1
$task = $asTask.MakeGenericMethod($type).Invoke($null, @($type::RequestAsync()))
$manager = $task.GetAwaiter().GetResult()
foreach ($session in $manager.GetSessions()) {
    if ($session.SourceAppUserModelId -match '(^|[\\/])Spotify(\.exe)?$|^SpotifyAB\.SpotifyMusic_[^!]+!') {
        try { $session.GetPlaybackInfo().PlaybackStatus.ToString() } catch {}
    }
}
`;

async function localSpotifyStatus({ platform = process.platform, run = execute, computerName = hostname() } = {}) {
  const unknown = { computerName, running: null, playback: "Unknown" };
  if (platform !== "win32") return unknown;
  const options = { timeout: 5000, windowsHide: true };
  let running;
  try {
    const { stdout } = await run(powershell, ["-NoProfile", "-NonInteractive", "-Command", processQuery], options);
    const state = stdout.trim();
    if (state !== "Open" && state !== "Closed") return unknown;
    running = state === "Open";
  } catch { return unknown; }
  if (!running) return { computerName, running, playback: "Stopped" };

  try {
    const { stdout } = await run(powershell,
      ["-NoProfile", "-NonInteractive", "-Command", playbackQuery], options);
    const states = stdout.trim().split(/\s+/);
    const playback = ["Playing", "Paused", "Stopped"].find(state => states.includes(state)) || "Unknown";
    return { computerName, running, playback };
  } catch { return { computerName, running, playback: "Unknown" }; }
}

module.exports = { localSpotifyStatus };
