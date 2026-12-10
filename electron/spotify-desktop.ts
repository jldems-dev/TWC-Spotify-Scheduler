import { execFile, spawn } from "node:child_process";
import { constants } from "node:fs";
import { access, stat } from "node:fs/promises";
import path from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { promisify } from "node:util";

export const spotifyDesktopRequired = "Spotify Desktop must be installed on the Main Scheduler PC.";
type Installation = { executable: string; appId?: string };
const run = promisify(execFile);
const windows = process.env.SystemRoot || "C:\\Windows";
const system = path.join(windows, "System32");

async function powershell(script: string, signal: AbortSignal) {
  try {
    const { stdout } = await run(path.join(system, "WindowsPowerShell", "v1.0", "powershell.exe"),
      ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(
        "[Console]::OutputEncoding = [Text.Encoding]::UTF8; " + script, "utf16le").toString("base64")],
      { signal, timeout: 8000, windowsHide: true, encoding: "utf8" });
    return stdout.trim();
  } catch {
    signal.throwIfAborted();
    throw new Error("Windows could not verify Spotify Desktop.");
  }
}

export async function validateSpotifyInstallation(candidates: Installation[], inspect = async (file: string) => {
  await access(file, constants.R_OK);
  return (await stat(file)).isFile();
}): Promise<Installation | undefined> {
  for (const candidate of candidates) {
    const file = candidate.executable;
    if (!path.win32.isAbsolute(file) || path.win32.basename(file).toLowerCase() !== "spotify.exe") continue;
    if (await inspect(file).catch(() => false)) return candidate;
  }
}

export async function findSpotifyInstallation(signal: AbortSignal): Promise<Installation | undefined> {
  const candidates: Installation[] = [];
  for (const root of [process.env.APPDATA, process.env.LOCALAPPDATA, process.env.ProgramFiles,
    process.env["ProgramFiles(x86)"], process.env.ProgramW6432]) {
    if (root) candidates.push({ executable: path.join(root, "Spotify", "Spotify.exe") });
  }
  if (process.env.LOCALAPPDATA)
    candidates.push({ executable: path.join(process.env.LOCALAPPDATA, "Programs", "Spotify", "Spotify.exe") });
  const common = await validateSpotifyInstallation(candidates);
  signal.throwIfAborted();
  if (common) return common;

  const output = await powershell(String.raw`
    $results = @(
      foreach ($root in @('HKCU:', 'HKLM:')) {
        foreach ($key in @('SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths\Spotify.exe',
                          'SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\App Paths\Spotify.exe')) {
          $value = (Get-ItemProperty -LiteralPath "$root\$key" -ErrorAction SilentlyContinue).'(default)'
          if ($value) { @{ executable = [Environment]::ExpandEnvironmentVariables($value.Trim('"')) } }
        }
      }
      $session = (Get-Process -Id $PID).SessionId
      Get-Process -Name Spotify -ErrorAction SilentlyContinue | Where-Object SessionId -eq $session | ForEach-Object {
        if ($_.Path -and $_.Path -notlike '*\WindowsApps\*') { @{ executable = $_.Path } }
      }
      Get-AppxPackage -Name SpotifyAB.SpotifyMusic | ForEach-Object {
        if ($_.InstallLocation) {
          $manifest = Get-AppxPackageManifest -Package $_.PackageFullName
          foreach ($entry in $manifest.Package.Applications.Application) {
            if ($entry.Executable -like '*Spotify.exe') {
              @{ executable = (Join-Path $_.InstallLocation $entry.Executable); appId = "$($_.PackageFamilyName)!$($entry.Id)" }
            }
          }
        }
      }
    )
    ConvertTo-Json -InputObject $results -Compress
  `, signal);
  return validateSpotifyInstallation(JSON.parse(output || "[]"));
}

export async function findSpotifyProcesses(signal: AbortSignal): Promise<number[]> {
  // Scope detection to the Scheduler's Windows session.
  const output = await powershell(
    `$session = (Get-Process -Id $PID -ErrorAction Stop).SessionId
    Get-Process -Name Spotify -ErrorAction SilentlyContinue | Where-Object SessionId -eq $session | Select-Object -ExpandProperty Id
    exit 0`,
    signal);
  return output.split(/\s+/).map(Number).filter(pid => Number.isInteger(pid) && pid > 0);
}

export async function spotifyDesktopInitialized(pids: number[], signal: AbortSignal): Promise<boolean> {
  const ids = pids.filter(pid => Number.isSafeInteger(pid) && pid > 0).join(",");
  if (!ids) return false;
  const output = await powershell(`
    foreach ($process in (Get-Process -Id ${ids} -ErrorAction SilentlyContinue)) {
      if ($process.ProcessName -ine 'Spotify') { continue }
      try {
        if (($process.MainWindowHandle -ne 0 -and $process.Responding) -or $process.WaitForInputIdle(300)) {
          'initialized'
          break
        }
      } catch { }
    }
  `, signal);
  return output === "initialized";
}

export async function spotifyCrashRecorded(pids: number[], since: number, signal: AbortSignal): Promise<boolean> {
  if (!pids.length) return false;
  const ids = pids.filter(pid => Number.isSafeInteger(pid) && pid > 0).join(",");
  if (!ids) return false;
  const output = await powershell(`
    $ids = @(${ids})
    $start = [DateTimeOffset]::FromUnixTimeMilliseconds(${Math.trunc(since)}).LocalDateTime
    try {
      $events = Get-WinEvent -FilterHashtable @{ LogName = 'Application'; ProviderName = 'Application Error'; Id = 1000; StartTime = $start } -ErrorAction Stop
    } catch {
      if ($_.FullyQualifiedErrorId -notlike 'NoMatchingEventsFound*') { throw }
      $events = @()
    }
    foreach ($event in $events) {
      $data = ([xml]$event.ToXml()).Event.EventData.Data
      $name = ($data | Where-Object Name -eq 'AppName').'#text'
      $processIdText = ($data | Where-Object Name -eq 'ProcessId').'#text'
      if ($name -ieq 'Spotify.exe' -and $processIdText -match '^0x[0-9a-f]+$' -and $ids -contains [Convert]::ToInt32($processIdText.Substring(2),16)) { 'crash' }
    }
    exit 0
  `, signal);
  return output.split(/\s+/).includes("crash");
}

export async function launchSpotifyInstallation(installation: Installation, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  const command = installation.appId ? path.join(windows, "explorer.exe") : installation.executable;
  const args = installation.appId ? [`shell:AppsFolder\\${installation.appId}`] : [];
  await new Promise<void>((resolve, reject) => {
    const child = spawn(command, args, { detached: true, stdio: "ignore", shell: false });
    child.once("error", reject);
    child.once("spawn", () => {
      child.unref();
      resolve();
    });
  });
}

type Readiness = { ready: boolean; terminal?: boolean; message: string };
type Dependencies = {
  detect: (signal: AbortSignal) => Promise<Installation | undefined>;
  processes: (signal: AbortSignal) => Promise<number[]>;
  initialized: (pids: number[], signal: AbortSignal) => Promise<boolean>;
  launch: (installation: Installation, signal: AbortSignal) => Promise<void>;
  crashed: (pids: number[], since: number, signal: AbortSignal) => Promise<boolean>;
  readiness: (signal: AbortSignal) => Promise<Readiness>;
  canRecover: () => Promise<boolean>;
  onAbsent: () => void;
  missing: () => void;
  failed: (message: string) => void;
  log: (level: string, message: string) => void;
  wait?: (ms: number, signal: AbortSignal) => Promise<void>;
};

export class SpotifyDesktop {
  private readonly shutdown = new AbortController();
  private readonly delay: NonNullable<Dependencies["wait"]>;
  private connection?: { opened: Promise<{ alreadyOpen: boolean }>; done: Promise<string | undefined> };
  private detection?: Promise<Installation | undefined>;
  private installation?: Installation;
  private missingReported = false;
  private processProbe?: Promise<number[]>;
  private monitoring = false;
  private current: number[] = [];
  private lastSeen = 0;
  private restartUsed = false;
  private launchUntil = 0;
  private timer?: ReturnType<typeof setInterval>;

  constructor(private readonly deps: Dependencies) {
    this.delay = deps.wait ?? ((ms, signal) => wait(ms, undefined, { signal }));
  }

  start() {
    void this.open().catch(() => {});
    this.timer = setInterval(() => void this.tick(), 5000);
    this.timer.unref();
  }

  stop() {
    this.shutdown.abort();
    clearInterval(this.timer);
  }

  private async requireInstallation() {
    this.shutdown.signal.throwIfAborted();
    this.detection ??= (async () => {
      if (this.installation && await validateSpotifyInstallation([this.installation])) return this.installation;
      const installation = await this.deps.detect(this.shutdown.signal);
      this.shutdown.signal.throwIfAborted();
      if (installation && this.installation?.executable !== installation.executable)
        this.deps.log("info", `Spotify Desktop detected at ${installation.executable}.`);
      this.installation = installation;
      return installation;
    })().finally(() => { this.detection = undefined; });
    const installation = await this.detection;
    if (!installation) {
      if (!this.missingReported) {
        this.missingReported = true;
        this.deps.missing();
      }
      throw new Error(spotifyDesktopRequired);
    }
    this.missingReported = false;
    return installation;
  }

  private processes() {
    this.processProbe ??= this.deps.processes(this.shutdown.signal).finally(() => { this.processProbe = undefined; });
    return this.processProbe;
  }

  private observe(pids: number[]) {
    this.current = pids;
    if (pids.length) this.lastSeen = Date.now();
  }

  get connecting() { return !!this.connection; }

  async running() {
    return (await this.processes()).length > 0;
  }

  async requireRunning(waitForStartup = false) {
    const pending = waitForStartup ? this.connection?.done : undefined;
    await this.requireInstallation();
    const failure = await pending;
    this.shutdown.signal.throwIfAborted();
    if (failure) throw new Error(failure);
    if (!await this.running()) throw new Error("Spotify Desktop is closed. Open Spotify and try again.");
  }

  open(): Promise<{ alreadyOpen: boolean }> {
    return this.begin(false).opened;
  }

  private begin(recovery: boolean) {
    if (this.connection) return this.connection;
    if (!recovery) this.restartUsed = false;
    const signal = this.shutdown.signal;
    const opened = (async () => {
      const installation = await this.requireInstallation();
      const pids = await this.processes();
      signal.throwIfAborted();
      this.observe(pids);
      const alreadyOpen = pids.length > 0;
      this.deps.log("info", alreadyOpen ? "Spotify Desktop is already running." : "Spotify Desktop is not running.");
      if (!alreadyOpen) {
        if (Date.now() < this.launchUntil) throw new Error("A Spotify Desktop launch is still pending. Try again shortly.");
        if (recovery && !await this.deps.canRecover()) throw new Error("Playback or Scheduler state changed before Spotify could restart.");
        signal.throwIfAborted();
        this.deps.log("info", `Launching Spotify Desktop${recovery ? " after a crash" : ""}.`);
        await this.deps.launch(installation, signal);
        this.launchUntil = Date.now() + 45_000;
        this.deps.log("info", "Windows accepted the Spotify Desktop launch.");
      }
      return { alreadyOpen };
    })();
    const done = opened.then(() => this.connect(signal)).catch(error => {
      if (signal.aborted) return;
      const reason = error instanceof Error ? error.message : "Windows could not verify Spotify Desktop.";
      if (reason !== spotifyDesktopRequired)
        this.deps.failed(`Spotify Desktop ${recovery ? "recovery" : "startup"} failed. ${reason}`);
      return reason;
    }).finally(() => { this.connection = undefined; });
    return this.connection = { opened, done };
  }

  private async connect(signal: AbortSignal) {
    let processSeen = this.current.length > 0;
    let initialized = false;
    let reason = "The Spotify Desktop process did not start.";
    // Windows process visibility and Spotify Connect registration are separate steps.
    for (const [attempt, delay] of [0, 1500, 3000, 5000, 7500, 10_000].entries()) {
      if (delay) await this.delay(delay, signal);
      signal.throwIfAborted();
      const pids = await this.processes();
      if (pids.length) {
        this.observe(pids);
        processSeen = true;
        if (!initialized && await this.deps.initialized(pids, signal)) {
          initialized = true;
          this.deps.log("info", "Spotify Desktop has initialized. Checking the Spotify playback integration.");
        }
        if (initialized) {
          const result = await this.deps.readiness(AbortSignal.any([signal, AbortSignal.timeout(6000)]));
          signal.throwIfAborted();
          if (result.ready) {
            this.deps.log("info", "Spotify Desktop is running and the Spotify playback integration reports a controllable device.");
            return;
          }
          reason = result.message;
          if (result.terminal) throw new Error(reason);
        } else {
          reason = "The Spotify Desktop process is running and is still initializing.";
        }
      } else if (processSeen) {
        // Retain the last process IDs so the monitor can classify the exit.
        this.deps.log("info", "Spotify Desktop exited during readiness checks.");
        return "Spotify Desktop closed while it was starting.";
      }
      this.deps.log("info", `Spotify Desktop readiness check ${attempt + 1}/6. ${reason}`);
    }
    throw new Error(reason);
  }

  async tick() {
    const signal = this.shutdown.signal;
    if (signal.aborted || this.monitoring || this.connection) return;
    this.monitoring = true;
    try {
      const pids = await this.processes();
      signal.throwIfAborted();
      if (pids.length) {
        this.observe(pids);
        return;
      }
      if (!this.current.length) return;
      const previous = this.current;
      const since = this.lastSeen;
      this.observe([]);
      this.launchUntil = 0;
      this.deps.onAbsent();
      this.deps.log("info", "Spotify Desktop exited. Checking for a Windows crash report.");
      await this.delay(2500, signal);
      if (this.connection || (await this.processes()).length) return;
      if (!await this.deps.crashed(previous, since - 5000, signal)) {
        this.deps.log("info", "No Spotify crash was confirmed. Spotify Desktop will stay closed.");
        return;
      }
      this.deps.log("warn", "Windows reported an unexpected Spotify Desktop termination.");
      const allowed = await this.deps.canRecover();
      signal.throwIfAborted();
      if (this.connection) return;
      if (!allowed || this.restartUsed) {
        this.deps.failed(this.restartUsed ? "Spotify Desktop closed again after automatic recovery."
          : "Spotify Desktop crashed. Open Spotify after the Scheduler and audio playback are ready.");
        return;
      }
      this.restartUsed = true;
      this.launchUntil = 0;
      await this.begin(true).done;
    } catch {
      if (!signal.aborted) this.deps.log("warn", "Could not verify Spotify Desktop process status or crash information.");
    } finally {
      this.monitoring = false;
    }
  }
}
