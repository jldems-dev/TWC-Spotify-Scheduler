import {
  app,
  BrowserWindow,
  clipboard,
  ipcMain,
  dialog,
  Menu,
  Tray,
  nativeImage,
  safeStorage,
  shell,
  powerMonitor,
  session,
  type MenuItemConstructorOptions,
} from "electron";
import { autoUpdater, type ProgressInfo, type UpdateInfo } from "electron-updater";
import { formatCalendarDate } from "../remote-client/date-format.mjs";
import { authorizeSpotify } from "./spotify-oauth";
import { readSystemAudioPreference, SystemAudio } from "./system-audio";
import path from "node:path";
import fs from "node:fs/promises";
import http from "node:http";
import crypto from "node:crypto";
import os from "node:os";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { appendFileSync, existsSync, mkdirSync } from "node:fs";
import { activeQuietSchedules, boundariesAt, scheduleExceptionFor, ScheduleCoordinator, type Boundary } from "./scheduler";
import { announcementEventsAt, AnnouncementService, type AnnouncementServiceStatus } from "./announcement-service";
import { BackupService, type BackupStatus } from "./backup-service";
import { advertisementInWindow, fixedAdvertisementDue, normalizeAdvertisementSchedule } from "./advertisement-schedule";
import { RendererAudioActivity } from "./active-audio";
import { findLanNetwork, LanRemote, type SchedulerSpotifyStatus } from "./lan-remote";
import { LanPairings } from "./lan-pairing";
import { DeviceIdentityMigration } from "./device-identity-migration";
import { BootstrapEnrollments, LanBootstrapListener } from "./lan-bootstrap";
import { BootstrapActivation, canAwaitBootstrapRegistration } from "./bootstrap-activation";
import { DeviceRevocationJournal, deviceRevocationApplies, hasRestorationBlocker, type RestorationEligibility } from "./device-revocation";
import { SchedulerCertificateLifecycle, certificateFingerprint } from "./certificate-lifecycle";
import { ClientSpotifyCoordination } from "./client-spotify-coordination";
import { clientBlocked, ClientSync, synchronizedPlaylists, type Assignment } from "./client-sync";
import { audioId, audioLimit, ClientAudioQueue, type AudioPreparation, type AudioKind } from "./client-audio";
import { clientUpcomingActions, remotePlaybackBlock, remoteScheduleSummary } from "./lan-remote-dashboard";
import { captureQuietPlayback, quietRestorePlan } from "./quiet-state";
import {
  playbackCommand,
  pauseSpotifyPlayback,
  isSpotifyConnectionError,
  playlistPlaybackCommand,
  transferPlaybackCommand,
  usableDevice,
  activePlaybackDeviceName,
  shouldLaunchSpotifyDesktop,
} from "./spotify-playback";
import { parseSecureToken } from "./spotify-token";
import { normalizePlaylists, spotifyImageSources } from "./spotify-playlists";
import { playbackPlaylistId } from "./playback-display";
import { classifySpotifyHealth, shouldRecoverUnexpectedStop, type SpotifyMonitorSnapshot } from "./spotify-monitor";
import { findSpotifyInstallation, findSpotifyProcesses, launchSpotifyInstallation, SpotifyDesktop, spotifyCrashRecorded, spotifyDesktopInitialized, spotifyDesktopRequired } from "./spotify-desktop";
import { startsInTray, startupTrayArgument } from "./startup-window";
import { findRemoteInstaller, type RemoteInstaller } from "./remote-release";
import { isApprovedExternalUrl, isTrustedIpcRequest, redactSecrets } from "./security-utils";
import { googleApiError } from "./google-api-utils";
import { createGoogleCodeChallenge, exchangeGoogleAuthorizationCode, validateGoogleOAuthCallback } from "./google-oauth";
import { defaultPlaylistSettings, missingPlaybackScopes, NoActiveSpotifyDeviceError, sanitizeSpotifyDevices, scheduledPlaylistUri, spotifyPlaylistUri, startScheduledPlayback, startSpotifyPlayback } from "./scheduled-playback";
import {
  readSpotifyResponse,
  requestSpotifyApi,
} from "./spotify-utils";

type Store = {
  settings: Record<string, unknown>;
  schedules: unknown[];
  exceptions: unknown[];
  playlists: unknown[];
  logs: { time: string; level: string; message: string }[];
  announcements: any[];
  announcementSchedules: any[];
  advertisements: any[];
  advertisementSchedules: any[];
};
const isRecord = (value: unknown): value is Record<string, any> =>
  !!value && typeof value === "object" && !Array.isArray(value);
const validLocalDateKey = (value: unknown) => {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [year, month, day] = value.split("-").map(Number);
  const date = new Date(year, month - 1, day);
  return date.getFullYear() === year && date.getMonth() === month - 1 && date.getDate() === day;
};
const validAnnouncementSchedule = (item: any, validDays: string[]) => {
  if (!isRecord(item) || typeof item.id !== "string" || typeof item.name !== "string" || item.name.length > 80 || typeof item.enabled !== "boolean") return false;
  if (item.date !== undefined) return validLocalDateKey(item.date) && /^([01]\d|2[0-3]):[0-5]\d$/.test(item.time) && typeof item.announcementId === "string" && ["never", "yearly"].includes(item.repeat || "never");
  return Array.isArray(item.days) && item.days.length > 0 && item.days.length <= 7 && item.days.every((day: string) => validDays.includes(day)) && /^([01]\d|2[0-3]):[0-5]\d$/.test(item.start) && /^([01]\d|2[0-3]):[0-5]\d$/.test(item.end) && item.end > item.start && typeof item.firstAnnouncementId === "string" && typeof item.secondAnnouncementId === "string";
};
const empty: Store = {
  settings: {
    spotifyClientId: "",
    googleClientId: "",
    defaultPlaylist: "",
    defaultPlaylistUri: "",
    schedulerEnabled: true,
    systemAudioEnabled: true,
    systemAudioTargets: [],
    startWithWindows: false,
    startMinimizedToTray: false,
    missedSchedulePolicy: "skip",
    pharmacyName: "TWC Stafford",
    pharmacyLogo: "",
    pharmacyIcon: "",
  },
  schedules: [],
  exceptions: [],
  playlists: [],
  logs: [],
  announcements: [],
  announcementSchedules: [],
  advertisements: [],
  advertisementSchedules: [],
};
const dataFile = () =>
  path.join(app.getPath("userData"), "scheduler-data.json");
const backupDirectory = () => path.join(app.getPath("userData"), "backups");
const backupSettingsFile = () => path.join(app.getPath("userData"), "backup-settings.json");
const lanRemotePreference = () => path.join(app.getPath("userData"), "lan-remote-enabled");
let deviceRevocations: DeviceRevocationJournal;
const lanPairings = new LanPairings(() => path.join(app.getPath("userData"), "lan-remote-pairings.json"), Date.now, undefined,
  deviceId => deviceRevocations ? deviceRevocations.isRevoked(deviceId) : Promise.resolve(false));
const bootstrapEnrollments: BootstrapEnrollments = new BootstrapEnrollments(path.join(app.getPath("userData"), "bootstrap-enrollment-requests.json"), {
  deviceExists: id => lanPairings.hasDevice(id),
  resetExpiredActivation: (requestId, id) => bootstrapActivation.resetExpiredActivation(requestId, id),
  deviceRevoked: id => deviceRevocations.isRevoked(id),
  restorationFor: async (id, csrPem, requestId) => {
    const pending = await deviceRevocations.pendingRestoration(id, requestId);
    return pending && await schedulerCertificates.restorationCsrMatchesRevokedCertificate(id, csrPem, pending.fingerprint)
      ? pending.operationId : null;
  },
  legacyRestorationFor: async (id, hash, requestId) => {
    if (!schedulerCertificates.status().ready) return null;
    const operationId = await deviceRevocations.legacyEnrollmentRevocation(id, requestId);
    if (!operationId || schedulerCertificates.certificateMetadata(id).some(cert =>
      cert.enrollmentRequestId !== requestId || !requestId || cert.status !== "pending")) return null;
    return await lanPairings.isRevokedLegacyAuthorization(id, hash) ? operationId : null;
  },
  migrationStatus: async (id, hash) => {
    const operations = (await deviceRevocations.snapshot()).records.filter(item => item.deviceId === id);
    if (operations.some(item => item.kind === "client-forget" && item.state === "committed")) return "forgotten";
    if (operations.some(item => item.state === "pending")) return "revocation-pending";
    if (operations.some(item => item.disposition === "compromised")) return "compromised";
    if (operations.some(item => item.disposition === "decommissioned")) return "decommissioned";
    if (operations.length) return await lanPairings.hasDevice(id) ? "admin-revoked" : "decommissioned";
    const pairing = await lanPairings.legacyMigrationStatus(id, hash);
    if (pairing === "active" && schedulerCertificates.certificateMetadata(id).length) return "secured";
    return pairing;
  },
  renewalAllowed: async (id, csrPem) => !(deviceRevocations && await deviceRevocations.isRevoked(id)) && schedulerCertificates.renewalCsrMatchesActiveCertificate(id, csrPem),
});
const schedulerCertificates = new SchedulerCertificateLifecycle(
  path.join(app.getPath("userData"), "scheduler-certificates.json"),
  path.join(app.getPath("userData"), "scheduler-certificates.initialized"),
  safeStorage,
  { secureStorageAvailable },
);
const bootstrapActivation = new BootstrapActivation(path.join(app.getPath("userData"), "bootstrap-activation.json"),
  bootstrapEnrollments, schedulerCertificates, lanPairings, Date.now,
  deviceId => deviceRevocations ? deviceRevocations.isRevoked(deviceId) : Promise.resolve(false), {
    pendingRestoration: (...args) => deviceRevocations.pendingRestoration(...args),
    legacyEnrollmentRevocation: (...args) => deviceRevocations.legacyEnrollmentRevocation(...args),
    stageLegacyEnrollment: (...args) => deviceRevocations.stageLegacyEnrollment(...args),
    completeRestoration: (...args) => deviceRevocations.completeRestoration(...args),
  });
const bootstrapListener = new LanBootstrapListener(bootstrapEnrollments, 38945, Date.now, bootstrapActivation);
let deviceIdentityMigrationReady = false;
const brandingDir = () => path.join(app.getPath("userData"), "branding");
const brandingDefaults = { pharmacyName: "TWC Stafford", pharmacyLogo: "", pharmacyIcon: "" };
const brandingFile = (name: string) => {
  if (!name || path.basename(name) !== name || !/^[a-f0-9-]+\.(png|jpe?g|webp)$/i.test(name)) return null;
  return path.join(brandingDir(), name);
};
async function brandingData() {
  const { settings } = await readStore();
  const result: any = { ...brandingDefaults, version: app.getVersion() };
  result.pharmacyName = typeof settings.pharmacyName === "string" && settings.pharmacyName.trim() ? settings.pharmacyName : brandingDefaults.pharmacyName;
  for (const key of ["pharmacyLogo", "pharmacyIcon"] as const) {
    const file = brandingFile(String(settings[key] || ""));
    if (file) {
      try {
        const bytes = await fs.readFile(file);
        const ext = path.extname(file).slice(1).toLowerCase().replace("jpg", "jpeg");
        result[key] = path.basename(file);
        result[`${key}Preview`] = `data:image/${ext};base64,${bytes.toString("base64")}`;
        if (key === "pharmacyIcon") {
          const base = path.basename(file).replace(/-256\.png$/i, "");
          result.pharmacyIconSizes = {};
          for (const size of [128, 64, 32]) {
            try { result.pharmacyIconSizes[size] = `data:image/png;base64,${(await fs.readFile(path.join(brandingDir(), `${base}-${size}.png`))).toString("base64")}`; }
            catch { result.pharmacyIconSizes[size] = result[`${key}Preview`]; }
          }
        }
      } catch { result[key] = ""; result[`${key}Preview`] = ""; }
    } else { result[key] = ""; result[`${key}Preview`] = ""; }
  }
  return result;
}
async function updateWindowTitle() {
  const brand = await brandingData();
  const title = `${brand.pharmacyName} Music Scheduler`;
  for (const window of BrowserWindow.getAllWindows()) window.setTitle(title);
}
const tokenFile = () => path.join(app.getPath("userData"), "spotify-token.bin");
const googleTokenFile = () => path.join(app.getPath("userData"), "google-business-token.bin");
const googleClientCredentialFile = () => path.join(app.getPath("userData"), "google-desktop-client.bin");
const contentSecurityPolicy = () =>
  `default-src 'self'; script-src 'self'${app.isPackaged ? "" : " 'unsafe-inline'"}; style-src 'self'${app.isPackaged ? "" : " 'unsafe-inline'"}; img-src 'self' data: ${spotifyImageSources}; media-src 'self' data:; font-src 'self' data:; connect-src 'self' https://api.spotify.com https://accounts.spotify.com${app.isPackaged ? "" : " ws://localhost:5173 ws://127.0.0.1:5173"}; object-src 'none'; base-uri 'self'; form-action 'self'; frame-src 'none'; frame-ancestors 'none'`;
const execFileAsync = promisify(execFile);
async function spotifyDesktopRunning(): Promise<boolean | null> {
  try {
    if (process.platform === "win32") {
      const { stdout } = await execFileAsync(
        "tasklist.exe",
        ["/FO", "CSV", "/NH"],
        { timeout: 5000, windowsHide: true },
      );
      const processes = stdout.split(/\r?\n/).filter(line => /^"[^"]+","\d+"/.test(line));
      return processes.length ? processes.some(line => /^"Spotify\.exe",/i.test(line)) : null;
    }
    const command = process.platform === "darwin" ? "pgrep" : "pgrep";
    const { stdout } = await execFileAsync(
      command,
      ["-f", process.platform === "darwin" ? "/Spotify\.app/" : "spotify"],
      { timeout: 5000 },
    );
    return stdout.trim().length > 0;
  } catch (error: any) {
    if (process.platform !== "win32" && error?.code === 1) return false;
    return null;
  }
}
async function playbackDeviceInfo() {
  try {
    return {
      computerName: os.hostname() || null,
      spotifyRunning: await spotifyDesktopRunning(),
    };
  } catch {
    return { computerName: null, spotifyRunning: null };
  }
}
async function openSpotifyDesktop(): Promise<{ alreadyOpen: boolean }> {
  if (desktop) return desktop.open();
  const running = await spotifyDesktopRunning();
  if (!shouldLaunchSpotifyDesktop(running)) {
    if (running === true) return { alreadyOpen: true };
    throw new Error("Could not verify whether Spotify is already running. Check its status, then try Open Spotify again.");
  }
  try {
    // Fixed Spotify protocol URI: never accept a URL or command from the renderer.
    await shell.openExternal("spotify:");
    return { alreadyOpen: false };
  } catch {
    throw new Error(
      "Could not open Spotify. Make sure the Spotify desktop app is installed, then try again.",
    );
  }
}
function startupLog(message: string) {
  message = redactSecrets(message);
  console.error(message);
  try {
    const dir = app.getPath("userData");
    mkdirSync(dir, { recursive: true });
    appendFileSync(
      path.join(dir, "startup.log"),
      `${new Date().toISOString()} ${message}\n`,
    );
  } catch {
    /* Diagnostics must not stop startup. */
  }
}
async function preserveInvalidStore() {
  const preserved = `${dataFile()}.invalid-${Date.now()}-${crypto.randomBytes(4).toString("hex")}`;
  await fs.rename(dataFile(), preserved);
  startupLog(
    `[storage] invalid settings data was preserved at ${path.basename(preserved)}; defaults are being used until repaired.`,
  );
}
async function readStore(): Promise<Store> {
  let raw: string;
  try {
    const stat = await fs.stat(dataFile());
    if (stat.size > 10 * 1024 * 1024) {
      await preserveInvalidStore();
      return structuredClone(empty);
    }
    raw = await fs.readFile(dataFile(), "utf8");
  } catch (error: any) {
    if (error?.code === "ENOENT") return structuredClone(empty);
    throw new Error(
      "Application settings could not be read. The original file was left untouched.",
    );
  }
  let parsed: any;
  try {
    parsed = JSON.parse(raw);
  } catch {
    await preserveInvalidStore();
    return structuredClone(empty);
  }
  const validTopLevel =
    parsed &&
    typeof parsed === "object" &&
    !Array.isArray(parsed) &&
    (parsed.settings === undefined || isRecord(parsed.settings)) &&
    ["schedules", "exceptions", "playlists", "logs", "announcements", "announcementSchedules", "advertisements", "advertisementSchedules"].every(
      (key) => parsed[key] === undefined || Array.isArray(parsed[key]),
    );
  if (!validTopLevel) {
    await preserveInvalidStore();
    return structuredClone(empty);
  }
  const sourceSettings = parsed.settings || {};
  const sourceSchedules = parsed.schedules || [];
  const sourceExceptions = (parsed.exceptions || []).map((item: any) =>
    item && !item.type && typeof item.date === "string"
      ? { ...item, type: "skip" }
      : item,
  );
  const sourcePlaylists = parsed.playlists || [];
  const sourceLogs = parsed.logs || [];
  const validDays = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
  const validData =
    (sourceSettings.schedulerEnabled === undefined || typeof sourceSettings.schedulerEnabled === "boolean") &&
    (sourceSettings.startWithWindows === undefined || typeof sourceSettings.startWithWindows === "boolean") &&
    (sourceSettings.startMinimizedToTray === undefined || typeof sourceSettings.startMinimizedToTray === "boolean") &&
    (sourceSettings.missedSchedulePolicy === undefined || ["skip", "latest-within-5-minutes"].includes(sourceSettings.missedSchedulePolicy)) &&
    (sourceSettings.spotifyClientId === undefined || (typeof sourceSettings.spotifyClientId === "string" && sourceSettings.spotifyClientId.length <= 200)) &&
    (sourceSettings.googleClientId === undefined || (typeof sourceSettings.googleClientId === "string" && sourceSettings.googleClientId.length <= 300)) &&
    (sourceSettings.defaultPlaylist === undefined || (typeof sourceSettings.defaultPlaylist === "string" && sourceSettings.defaultPlaylist.length <= 256)) &&
    (sourceSettings.timezone === undefined || (typeof sourceSettings.timezone === "string" && sourceSettings.timezone.length <= 128)) &&
    sourceSchedules.length <= 500 && sourceSchedules.every((item: any) =>
      isRecord(item) && typeof item.id === "string" && item.id.length > 0 && item.id.length <= 128 &&
      typeof item.name === "string" && item.name.length <= 80 && Array.isArray(item.days) && item.days.length <= 7 &&
      (item.date === undefined || validLocalDateKey(item.date)) &&
      (item.repeat === undefined || ["never", "daily", "weekly", "monthly", "yearly"].includes(item.repeat)) &&
      (item.dates === undefined || (Array.isArray(item.dates) && item.dates.length <= 100 && item.dates.every((d: any) => /^\d{4}-\d{2}-\d{2}$/.test(d)))) &&
      item.days.every((day: unknown) => validDays.includes(String(day))) &&
      typeof item.start === "string" && /^([01]\d|2[0-3]):[0-5]\d$/.test(item.start) &&
      typeof item.end === "string" && /^([01]\d|2[0-3]):[0-5]\d$/.test(item.end) &&
      typeof item.enabled === "boolean" && typeof item.quiet === "boolean" &&
      (item.playlistId === undefined || (typeof item.playlistId === "string" && item.playlistId.length <= 256)) &&
      (item.playlistName === undefined || (typeof item.playlistName === "string" && item.playlistName.length <= 300)) && (item.googleSourceId === undefined || (typeof item.googleSourceId === "string" && item.googleSourceId.length <= 256))) &&
    sourceExceptions.length <= 1000 && sourceExceptions.every((item: any) =>
      isRecord(item) && typeof item.date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(item.date) &&
      ["skip", "replace"].includes(item.type) &&
      (item.playlistId === undefined || (typeof item.playlistId === "string" && item.playlistId.length <= 256)) &&
      (item.playlistName === undefined || (typeof item.playlistName === "string" && item.playlistName.length <= 300)) &&
      (item.label === undefined || (typeof item.label === "string" && item.label.length <= 200)) && (item.scheduleId === undefined || (typeof item.scheduleId === "string" && item.scheduleId.length <= 128)) && (item.googleSourceId === undefined || (typeof item.googleSourceId === "string" && item.googleSourceId.length <= 256))) &&
    sourceLogs.length <= 1000 && sourceLogs.every((item: any) =>
      isRecord(item) && typeof item.time === "string" && item.time.length <= 64 &&
      ["info", "warn", "error"].includes(item.level) && typeof item.message === "string" && item.message.length <= 500);
  if (!validData) {
    await preserveInvalidStore();
    return structuredClone(empty);
  }
  const audioPreference = readSystemAudioPreference(sourceSettings);
  const playlists = normalizePlaylists(sourcePlaylists, "disk");
  if (JSON.stringify(playlists) !== JSON.stringify(sourcePlaylists)) {
    const digest = crypto.createHash("sha256").update(raw).digest("hex");
    const backup = `${dataFile()}.playlists-${digest}.bak`;
    try {
      await fs.writeFile(backup, raw, { flag: "wx", mode: 0o600 });
      startupLog(`[storage] Playlist data was backed up to ${path.basename(backup)} before normalization.`);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  }
  return {
    settings: {
      schedulerEnabled: sourceSettings.schedulerEnabled ?? empty.settings.schedulerEnabled,
      systemAudioEnabled: audioPreference.enabled,
      systemAudioTargets: audioPreference.targets,
      startWithWindows: sourceSettings.startWithWindows ?? false,
      startMinimizedToTray: sourceSettings.startMinimizedToTray ?? false,
      missedSchedulePolicy: sourceSettings.missedSchedulePolicy ?? "skip",
      spotifyClientId: sourceSettings.spotifyClientId ?? empty.settings.spotifyClientId,
      googleClientId: sourceSettings.googleClientId ?? "",
      ...(typeof sourceSettings.googleLocation === "string" ? { googleLocation: sourceSettings.googleLocation } : {}),
      ...(typeof sourceSettings.googleLocationTitle === "string" ? { googleLocationTitle: sourceSettings.googleLocationTitle } : {}),
      ...(typeof sourceSettings.googleLastSync === "string" ? { googleLastSync: sourceSettings.googleLastSync } : {}),
      ...(Number.isInteger(sourceSettings.googleSyncMinutes) ? { googleSyncMinutes: sourceSettings.googleSyncMinutes } : {}),
      ...defaultPlaylistSettings(sourceSettings.defaultPlaylist ?? "", sourceSettings.defaultPlaylistUri),
      ...(sourceSettings.timezone !== undefined ? { timezone: sourceSettings.timezone } : {}),
      pharmacyName: typeof sourceSettings.pharmacyName === "string" ? sourceSettings.pharmacyName : "TWC Stafford",
      pharmacyLogo: typeof sourceSettings.pharmacyLogo === "string" ? sourceSettings.pharmacyLogo : "",
      pharmacyIcon: typeof sourceSettings.pharmacyIcon === "string" ? sourceSettings.pharmacyIcon : "",
    },
    schedules: sourceSchedules.map(({ id, name, days, dates, date, repeat, googleSourceId, start, end, playlistId, playlistName, enabled, quiet }: any) =>
      ({ id, name, days, ...(dates ? { dates } : {}), ...(date ? { date } : {}), ...(repeat ? { repeat } : {}), ...(googleSourceId ? { googleSourceId } : {}), start, end, ...(playlistId !== undefined ? { playlistId } : {}), ...(playlistName !== undefined ? { playlistName } : {}), enabled, quiet })),
    exceptions: sourceExceptions.map(({ date, type, playlistId, playlistName, label, scheduleId, googleSourceId }: any) =>
      ({ date, type, ...(playlistId !== undefined ? { playlistId } : {}), ...(playlistName !== undefined ? { playlistName } : {}), ...(label !== undefined ? { label } : {}), ...(scheduleId ? { scheduleId } : {}), ...(googleSourceId ? { googleSourceId } : {}) })),
    playlists,
    logs: sourceLogs.map(({ time, level, message }: any) =>
      ({ time, level, message: redactSecrets(message) })),
    announcements: Array.isArray(parsed.announcements) ? parsed.announcements.filter((a: any) => a && typeof a.id === "string" && typeof a.name === "string" && typeof a.enabled === "boolean" && typeof a.file === "string").map((a: any) => ({ id: a.id, name: a.name, file: a.file, enabled: a.enabled, ...(Number.isInteger(a.volume) && a.volume >= 0 && a.volume <= 100 ? { volume: a.volume } : {}) })) : [],
    announcementSchedules: Array.isArray(parsed.announcementSchedules) ? parsed.announcementSchedules.filter((s: any) => validAnnouncementSchedule(s, validDays)) : [],
    advertisements: Array.isArray(parsed.advertisements) ? parsed.advertisements.filter((a: any) => a && typeof a.id === "string" && typeof a.name === "string" && typeof a.enabled === "boolean" && typeof a.file === "string").map((a: any) => ({ id: a.id, name: a.name.slice(0, 500), ...(typeof a.description === "string" ? { description: a.description.slice(0, 2000) } : {}), file: a.file, enabled: a.enabled, ...(Number.isInteger(a.volume) && a.volume >= 0 && a.volume <= 100 ? { volume: a.volume } : {}) })) : [],
    advertisementSchedules: Array.isArray(parsed.advertisementSchedules) ? parsed.advertisementSchedules.map(normalizeAdvertisementSchedule).filter(Boolean) : [],
  };
}
async function writeStore(data: Store) {
  const target = dataFile();
  const dir = app.getPath("userData");
  await fs.mkdir(dir, { recursive: true });
  const temp = `${target}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`;
  try {
    await fs.writeFile(temp, JSON.stringify(data, null, 2), {
      encoding: "utf8",
      mode: 0o600,
      flag: "wx",
    });
    try {
      await fs.copyFile(target, `${target}.bak`);
    } catch (error: any) {
      if (error?.code !== "ENOENT") throw error;
    }
    await fs.rename(temp, target);
    clientSync.changed(data);
  } catch (error) {
    try {
      await fs.unlink(temp);
    } catch {
      /* Best-effort temp cleanup. */
    }
    throw error;
  }
}
let storeMutation = Promise.resolve();
function withStoreMutation<T>(work: () => Promise<T>): Promise<T> {
  const task = storeMutation.then(work, work);
  storeMutation = task.then(
    () => undefined,
    () => undefined,
  );
  return task;
}
async function addLog(level: string, message: string) {
  await withStoreMutation(async () => {
    const s = await readStore();
    s.logs.unshift({
      time: new Date().toISOString(),
      level,
      message: redactSecrets(message).slice(0, 500),
    });
    s.logs = s.logs.slice(0, 1000);
    await writeStore(s);
  });
}
function secureStorageAvailable() {
  if (!safeStorage.isEncryptionAvailable()) return false;
  if (
    process.platform === "linux" &&
    safeStorage.getSelectedStorageBackend() === "basic_text"
  )
    return false;
  return true;
}
async function readToken(): Promise<any | null> {
  try {
    if (!secureStorageAvailable()) return null;
    return parseSecureToken(
      safeStorage.decryptString(await fs.readFile(tokenFile())),
    );
  } catch (error: any) {
    if (error?.code !== "ENOENT")
      startupLog(`[spotify] secure token read failed: credential storage error (${error?.code || "unknown"}).`);
    return null;
  }
}
async function writeToken(token: unknown) {
  if (!secureStorageAvailable())
    throw new Error("Secure system credential storage is unavailable. Set up the operating system keychain or credential store, then reconnect Spotify.");
  const target = tokenFile();
  const temp = `${target}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`;
  try {
    await fs.writeFile(temp, safeStorage.encryptString(JSON.stringify(token)), {
      mode: 0o600,
      flag: "wx",
    });
    await fs.rename(temp, target);
  } catch (error) {
    try {
      await fs.unlink(temp);
    } catch {
      /* Best-effort temp cleanup. */
    }
    throw error;
  }
}
async function deleteToken() {
  try {
    await fs.unlink(tokenFile());
  } catch (e: any) {
    if (e?.code !== "ENOENT") throw e;
  }
}
async function googleToken(): Promise<any | null> {
  try { if (!secureStorageAvailable()) return null; return JSON.parse(safeStorage.decryptString(await fs.readFile(googleTokenFile()))); } catch { return null; }
}
async function googleDesktopClientSecret(clientId: string): Promise<string | undefined> {
  try {
    if (!secureStorageAvailable()) return undefined;
    const stored = JSON.parse(safeStorage.decryptString(await fs.readFile(googleClientCredentialFile())));
    return stored?.client_id === clientId && typeof stored.client_secret === "string" ? stored.client_secret : undefined;
  } catch { return undefined; }
}
async function googleAccess(): Promise<string> {
  const token = await googleToken();
  if (!token?.refresh_token) throw new Error("Connect Google in Settings first. Google OAuth credentials or Business Profile API approval may also be required.");
  if (token.expires_at > Date.now() + 60000) return token.access_token;
  const response = await fetch("https://oauth2.googleapis.com/token", { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ client_id: token.client_id, grant_type: "refresh_token", refresh_token: token.refresh_token }), signal: AbortSignal.timeout(15000) });
  const data: any = await response.json();
  if (!response.ok) { if (data.error === "invalid_grant") await fs.unlink(googleTokenFile()).catch(() => undefined); throw new Error(data.error === "invalid_grant" ? "Google access was revoked or expired. Reconnect the account." : `Google token refresh failed (${response.status}): ${data.error_description || data.error || "request failed"}`); }
  const updated = { ...token, ...data, refresh_token: data.refresh_token || token.refresh_token, expires_at: Date.now() + data.expires_in * 1000 };
  await fs.writeFile(googleTokenFile(), safeStorage.encryptString(JSON.stringify(updated)), { mode: 0o600 });
  return updated.access_token;
}
let spotifyCredentialRevision = 0;
async function validAccessToken(forceRefresh = false): Promise<string> {
  if (spotifyRefreshInFlight) return spotifyRefreshInFlight;
  const refresh = async (): Promise<string> => {
  const revision = spotifyCredentialRevision;
  const token = await readToken();
  if (!token?.access_token)
    throw new Error("Connect Spotify in Settings first.");
  if (!forceRefresh && Date.now() < token.expires_at - 60000)
    return token.access_token;
  if (!token.refresh_token) {
    publishSpotifyHealth(classifySpotifyHealth({ authenticated: true, error: "Spotify authorization expired." }));
    throw new Error("Spotify authorization expired. Reconnect in Settings.");
  }
  const { settings } = await readStore();
  let response: Response;
  try {
    response = await fetch("https://accounts.spotify.com/api/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: token.refresh_token,
        client_id: String(token.client_id || settings.spotifyClientId || ""),
      }),
      signal: AbortSignal.timeout(15000),
    });
  } catch (error: any) {
    throw new Error(
      error?.name === "TimeoutError" || error?.name === "AbortError"
        ? "Spotify token refresh timed out. Check your network and try again."
        : `Spotify token refresh network error: ${redactSecrets(error?.message || error)}`,
    );
  }
  let fresh: any;
  try {
    fresh = await readSpotifyResponse(response);
  } catch (error) {
    if (response.status === 400 && /invalid_grant/i.test(String(error))) {
      if (revision === spotifyCredentialRevision) {
        await deleteToken();
        publishSpotifyHealth(classifySpotifyHealth({ authenticated: true, error: "Spotify authorization expired." }));
      }
      throw new Error(
        "Spotify authorization expired or was revoked. Reconnect Spotify.",
      );
    }
    throw new Error(redactSecrets(error));
  }
  if (
    !fresh ||
    typeof fresh.access_token !== "string" ||
    !fresh.access_token ||
    fresh.access_token.length > 8192 ||
    !Number.isFinite(fresh.expires_in) ||
    fresh.expires_in <= 0 ||
    (fresh.refresh_token !== undefined && (typeof fresh.refresh_token !== "string" || !fresh.refresh_token || fresh.refresh_token.length > 8192))
  )
    throw new Error(
      "Spotify returned an invalid token refresh response. Reconnect Spotify.",
    );
  const updated = {
    ...token,
    ...fresh,
    client_id: token.client_id || settings.spotifyClientId,
    refresh_token: fresh.refresh_token || token.refresh_token,
    expires_at: Date.now() + fresh.expires_in * 1000,
  };
  if (revision !== spotifyCredentialRevision) throw new Error("Spotify credentials changed while refreshing. Try again.");
  await writeToken(updated);
  await addLog("info", "Spotify access token refreshed successfully.");
  return updated.access_token;
  };
  spotifyRefreshInFlight = refresh().catch(async error => {
    const message = redactSecrets(error).replace(/^Error: /, "");
    await addLog("warn", `Spotify token refresh failed: ${message}`);
    throw error;
  }).finally(() => { spotifyRefreshInFlight = null; });
  return spotifyRefreshInFlight;
}
let spotifyRefreshInFlight: Promise<string> | null = null;
function spotifyProfile(me: unknown) {
  if (!isRecord(me)) throw new Error("Spotify did not return an account profile.");
  const name = [me.display_name, me.id].find(value => typeof value === "string" && value.trim());
  return { connected: true as const, name: typeof name === "string" ? name.trim().slice(0, 200) : undefined, message: "Connected" };
}
async function spotifyStatus() {
  try {
    return spotifyProfile(await spotifyRequest("GET", "/me", undefined, AbortSignal.timeout(15_000)));
  } catch (e) {
    const message = redactSecrets(e).replace(/^Error: /, "");
    return { connected: false as const, message, expired: /authorization.*(?:expired|revoked)|\(401\)/i.test(message) };
  }
}
let win: BrowserWindow;
let releaseNotes: {
  view(): Promise<unknown>;
  displayed(): Promise<void>;
} | undefined;

function schedulerReleaseNotes() {
  return releaseNotes ??= require("../remote-client/release-notes.cjs").createReleaseNotes({
    application: "scheduler", version: app.getVersion(), directory: app.getPath("userData"),
  });
}

ipcMain.handle("release-notes:view", event => {
  if (!app.isPackaged || event.sender !== win?.webContents || event.senderFrame !== win.webContents.mainFrame) return null;
  return schedulerReleaseNotes().view();
});
ipcMain.handle("release-notes:displayed", event => {
  if (app.isPackaged && event.sender === win?.webContents && event.senderFrame === win.webContents.mainFrame &&
      win.isVisible() && !win.isMinimized()) return schedulerReleaseNotes().displayed();
});
let tray: Tray | null = null;
let scheduleCoordinator: ScheduleCoordinator | undefined;
let announcementService: AnnouncementService | undefined;
const rendererAudio = new RendererAudioActivity();
const randomAdvertisementTimes = new Map<string, number>();
const nextAdvertisementIds = new Map<string, string>();
let audioResumePending = false;
let quietResumePending = false;
let cachedRemoteSchedule: { key: string; summary: ReturnType<typeof remoteScheduleSummary> } | undefined;
let remoteSpotifyProcess: { expires: number; status: Promise<SchedulerSpotifyStatus> } | undefined;

function schedulerSpotifyStatus(): Promise<SchedulerSpotifyStatus> {
  if (remoteSpotifyProcess && remoteSpotifyProcess.expires > performance.now()) return remoteSpotifyProcess.status;
  const probe = {
    expires: Infinity,
    status: spotifyDesktopRunning().then(running => {
      const updatedAt = Date.now();
      probe.expires = performance.now() + 5000;
      return { computerName: os.hostname(), running, updatedAt };
    }),
  };
  remoteSpotifyProcess = probe;
  return probe.status;
}
const clientAudio = new ClientAudioQueue();
async function pauseScheduledSpotify(): Promise<{ device: string; context?: string; track?: string } | undefined> {
  // Let a playlist write already sent to Spotify settle before taking the pause snapshot.
  await clientPlaylistWrite?.catch(() => {});
  if (!(await spotifyStatus()).connected) return;
  const state = await currentPlayback();
  if (!state?.is_playing || !state.device?.id) return;
  const device: string = state.device.id;
  if (await pauseIfPlaying(3, device)) return { device, context: state.context?.uri, track: state.item?.uri };
}
async function scheduledAudioQueued(now: number, idleSince: number) {
  const minuteMs = 60_000;
  // Adjacent schedule minutes form a sequence. An unclaimed occurrence expires with its minute.
  const firstMinute = Math.floor(now / minuteMs) * minuteMs;
  const lastMinute = Math.floor(idleSince / minuteMs) * minuteMs + minuteMs;
  if (firstMinute > lastMinute) return false;
  const store = await readStore();
  const announcements = new Set(store.announcements.filter(item => item.enabled).map(item => item.id));
  const advertisements = new Set(store.advertisements.filter(item => item.enabled).map(item => item.id));
  for (let at = firstMinute; at <= lastMinute; at += minuteMs) {
    const date = new Date(at);
    if (announcementService && announcementEventsAt(store.announcementSchedules, date)
        .some(event => announcements.has(event.audioId) && !announcementService?.hasRun(event.key))) return true;
    if (store.settings.schedulerEnabled !== true || clientBlocked(store, at, at + minuteMs).length) continue;
    if (store.advertisementSchedules.some(schedule => {
      if (!advertisementInWindow(schedule, date) || !schedule.advertisementIds.some((id: string) => advertisements.has(id)) ||
          claimedAdvertisements.has(schedule.id + ":" + at)) return false;
      if (schedule.type !== "random") return fixedAdvertisementDue(schedule, date);
      const planned = randomAdvertisementTimes.get(schedule.id);
      return planned !== undefined && planned > Math.max(now, at) - minuteMs && planned < at + minuteMs;
    })) return true;
  }
  return false;
}

const clientSpotify = new ClientSpotifyCoordination({
  queued: scheduledAudioQueued,
  pause: pauseScheduledSpotify,
  resume: async snapshot => {
    const state = await currentPlayback();
    if (!state || state.is_playing || state.device?.id !== snapshot.device || state.context?.uri !== snapshot.context || (snapshot.track && state.item?.uri !== snapshot.track)) return;
    const command = playbackCommand("play", snapshot.device);
    await spotifyRequest(command.method, command.endpoint);
  },
  blocked: async () => {
    if (shutdownLogging || rendererAudio.status(announcementService?.status()).blocked) return true;
    const store = await readStore();
    return store.settings.schedulerEnabled === true && activeQuietSchedules(store.schedules as any, new Date()).length > 0;
  },
  status: publishAudioActivity,
});
const clientSync = new ClientSync({
  schedulerDispatch: true,
  assignmentFile: () => path.join(app.getPath("userData"), "client-assignments.json"),
  readStore,
  statAudio: async (kind, id) => {
    const item = await findClientAudio(kind, id);
    const file = await clientAudioPath(kind, item.file);
    const stat = await fs.stat(file);
    return [stat.size, stat.mtimeMs, stat.ctimeMs, stat.ino].join(":");
  },
  readAudio: readClientAudio,
  report: async (device, report) => {
    await addLog("info", `Client ${device.slice(0, 6)} ${report.kind} occurrence ${report.id.slice(0, 12)} ${report.phase} at ${new Date(report.at).toISOString()}.`);
  },
});
type ScheduledPlayer = {
  prepare: (source: string, volume: number) => Promise<void>;
  start: (volume: number, started: (at: number) => void) => Promise<void>;
  stop: () => void;
};
const { createElectronPlayer }: { createElectronPlayer: (window: typeof BrowserWindow) => ScheduledPlayer } =
  require("../remote-client/audio-service.cjs");
type PreparedClients = { revision: string; targets: string[]; asset: AudioPreparation["asset"] };
const preparations = new Map<string, ReturnType<typeof prepareLocal>>();
const preparationKey = (kind: AudioKind, scheduleId: string, id: string, at: number) =>
  [kind, scheduleId, id, Math.floor(at / 60_000)].join(":");

function prepareLocal(kind: AudioKind, id: string, volume: number, at: number) {
  const player = createElectronPlayer(BrowserWindow);
  const ready = readAudioFile(kind, id).then(source => player.prepare(source, volume)).then(Date.now);
  void ready.catch(() => player.stop());
  return { session: crypto.randomUUID(), at, player, ready, clients: undefined as PreparedClients | undefined };
}

let primingAudio = false;
async function primeScheduledAudio() {
  if (primingAudio || shutdownLogging || !announcementService) return;
  primingAudio = true;
  try {
    const now = Date.now();
    const current = Math.floor(now / 60_000) * 60_000;
    const at = current + 60_000;
    const date = new Date(at);
    const store = await readStore();
    const planned: { kind: AudioKind; schedule: string; id: string; volume: number }[] = [];
    const announcement = announcementEventsAt(store.announcementSchedules, date)[0];
    const item = announcement && store.announcements.find(audio => audio.enabled && audio.id === announcement.audioId);
    if (item) planned.push({ kind: "announcements", schedule: announcement.schedule.id, id: item.id, volume: item.volume ?? 100 });
    const allowed = store.settings.schedulerEnabled === true && !clientBlocked(store, at, at + 60_000).length;
    if (allowed) for (const schedule of store.advertisementSchedules) {
      if (!advertisementInWindow(schedule, date)) continue;
      const randomAt = randomAdvertisementTimes.get(schedule.id);
      if (!(schedule.type === "random" ? randomAt !== undefined && randomAt >= at && randomAt < at + 60_000 : fixedAdvertisementDue(schedule, date))) continue;
      const items = schedule.advertisementIds.map((id: string) => store.advertisements.find(audio => audio.id === id && audio.enabled)).filter(Boolean);
      const audio = items.find((item: Store["advertisements"][number]) => item.id === nextAdvertisementIds.get(schedule.id)) ?? items[0];
      if (audio) planned.push({ kind: "advertisements", schedule: schedule.id, id: audio.id, volume: audio.volume ?? 100 });
    }
    const wanted = new Set(planned.slice(0, 4).map(item => preparationKey(item.kind, item.schedule, item.id, at)));
    for (const [key, entry] of preparations) {
      if (entry.at === current || wanted.has(key)) continue;
      preparations.delete(key);
      entry.player.stop();
    }
    const revision = clientSync.notice();
    const [announcements, advertisements] = allowed
      ? await Promise.all([clientSync.targets("announcements"), clientSync.targets("advertisements")])
      : [new Map<string, string[]>(), new Map<string, string[]>()];
    const hints = new Map<string, AudioPreparation[]>();
    for (const entry of planned.slice(0, 4)) {
      const { kind, schedule, id, volume } = entry;
      const key = preparationKey(kind, schedule, id, at);
      let local = preparations.get(key);
      if (!local) {
        local = prepareLocal(kind, id, volume, at);
        preparations.set(key, local);
        const preparing = local;
        void local.ready.catch(() => { if (preparations.get(key) === preparing) preparations.delete(key); });
      }
      const targets = (kind === "announcements" ? announcements : advertisements).get(schedule);
      local.clients = undefined;
      if (!targets?.length) continue;
      const asset = await clientSync.asset(kind, id).catch(() => null);
      if (!asset) continue;
      local.clients = { revision, targets, asset };
      for (const target of targets) {
        const list = hints.get(target) ?? [];
        list.push({ session: local.session, scheduledAt: at, asset, volume });
        hints.set(target, list);
      }
    }
    // Keep the current minute's preparations available until its normal schedule trigger claims them.
    clientAudio.setPreparations(hints, current);
  } finally {
    primingAudio = false;
  }
}

async function playAssignedAudio(kind: AudioKind, scheduleId: string, id: string, volume: number, at: number,
  session: string, committed: Promise<number | null>, prepared?: PreparedClients) {
  if (shutdownLogging || Date.now() - at >= 60_000) return;
  let assignment = prepared;
  if (!assignment || assignment.revision !== clientSync.notice()) {
    const targets = (await clientSync.targets(kind)).get(scheduleId);
    if (!targets?.length) {
      if (kind === "advertisements") await addLog("info", `Scheduled advertisement ${scheduleId} has no Client assignments.`);
      return;
    }
    const store = await readStore();
    if (store.settings.schedulerEnabled !== true || clientBlocked(store, at, at + 60_000).length) return;
    assignment = { revision: clientSync.notice(), targets, asset: await clientSync.asset(kind, id) };
  }
  const jobs = assignment.targets.map(target => ({ target, job: clientAudio.prepare(target, kind, id, volume, session, assignment.asset, at) }));
  const startAt = await committed;
  // Assignment or cache metadata may resolve after local playback has started.
  // Clients can still join this authorized session within its start window.
  if (startAt !== null) clientAudio.release(session, startAt);
  else for (const { target } of jobs) clientAudio.settle(target, session, "Failed");
  const terminal = (phase: string) => ["Completed", "Failed", "Interrupted"].includes(phase);
  const active = () => { clientAudio.list(); return jobs.some(({ job }) => job && !terminal(job.phase)); };
  while (active()) await new Promise(resolve => setTimeout(resolve, 250));
  for (const { target, job } of jobs) {
    await addLog(job?.phase === "Completed" ? "info" : "warn",
      `Scheduled ${kind} timing ${JSON.stringify({ session, device: target.slice(0, 10), phase: job?.phase ?? "Missed",
        scheduledAt: at, startAt, sentAt: job?.sentAt, ...job?.timing, recordedAt: Date.now() })}`);
  }
}

function playScheduledAudio(kind: AudioKind, scheduleId: string, id: string, volume: number, at: number) {
  at = Math.floor(at / 60_000) * 60_000;
  const key = preparationKey(kind, scheduleId, id, at);
  const local = preparations.get(key) ?? prepareLocal(kind, id, volume, at);
  preparations.delete(key);
  const { session, player } = local;
  let release!: (startAt: number | null) => void;
  const committed = new Promise<number | null>(resolve => { release = resolve; });
  const clients = playAssignedAudio(kind, scheduleId, id, volume, at, session, committed, local.clients).catch(error =>
    addLog("warn", `Scheduled Client ${kind} session ${session}: ${String(error)}`).catch(() => {}));
  return clientSpotify.play(kind, session, async () => {
    const timing: { readyAt?: number; startedAt?: number; completedAt?: number; startAt?: number } = {};
    try {
      let readyError: unknown;
      try { timing.readyAt = await local.ready; } catch (error) { readyError = error; }
      timing.startAt = Math.max(at, Date.now() + clientAudio.deliveryLead(session));
      // Publish the timestamp before arming the local player so Clients can use the same deadline.
      clientAudio.release(session, timing.startAt);
      release(timing.startAt);
      if (readyError) throw readyError;
      const remaining = timing.startAt - Date.now();
      if (remaining > 0) await new Promise(resolve => setTimeout(resolve, remaining));
      await player.start(volume, stamp => { timing.startedAt = stamp; });
    } finally {
      timing.completedAt = Date.now();
      player.stop();
      await addLog("info", `Scheduled ${kind} timing ${JSON.stringify({ session, device: "scheduler", scheduledAt: at, ...timing })}`).catch(() => {});
    }
  }, () => clients, error => void addLog("error", `Spotify restoration failed after scheduled ${kind}: ${String(error)}`).catch(() => {}))
    .catch(error => { release(null); player.stop(); throw error; });
}

const systemAudio = new SystemAudio();
let systemAudioReady = false;
let systemAudioStartupError: string | null = null;

function systemAudioStatus() {
  return { ...systemAudio.status(), ready: systemAudioReady, startupError: systemAudioStartupError };
}

async function pairedSystemAudioTargets(targets: string[]) {
  const { clients } = await lanPairings.management(false);
  const paired = new Set(clients.map(client => client.id));
  return [...new Set(targets.filter(id => paired.has(id)))];
}

async function restoreSystemAudioPreference() {
  const { settings } = await readStore();
  const preference = readSystemAudioPreference(settings);
  const targets = await pairedSystemAudioTargets(preference.targets);
  if (shutdownLogging) return;
  systemAudio.configure(preference.enabled, targets);
  systemAudioReady = true;
}

async function saveSystemAudioPreference(enabled: boolean, targets: string[]) {
  const store = await readStore();
  store.settings.systemAudioEnabled = enabled;
  store.settings.systemAudioTargets = targets;
  await writeStore(store);
  if (!shutdownLogging) systemAudio.configure(enabled, targets);
}

function remoteErrorText(error: unknown) {
  const message = error instanceof Error ? error.message : "Unexpected failure.";
  return redactSecrets(message).replace(/[\r\n\t]+/g, " ").slice(0, 240);
}

function assertRemoteListenersReady(status: ReturnType<typeof lanRemote.status>) {
  startupLog(`[remote-access] mTLS listener port 38944: ${status.secureOnline ? "ready" : `failed: ${remoteErrorText(status.secureError || "Listener did not start.")}`}`);
  startupLog(`[remote-access] HTTPS bootstrap listener port 38945: ${status.bootstrapOnline ? "ready" : `failed: ${remoteErrorText(status.bootstrapError || "Listener did not start.")}`}`);
  startupLog(`[remote-access] legacy HTTP listener port 38942: ${status.online ? "ready" : `failed: ${remoteErrorText(status.error || "Listener did not start.")}`}`);
  if (!status.online) throw new Error(`Legacy HTTP listener (port 38942) failed: ${status.error || "Listener did not start."}`);
  if (!status.secureOnline) throw new Error(`mTLS listener (port 38944) failed: ${status.secureError || "Listener did not start."}`);
  if (!status.bootstrapOnline) throw new Error(`HTTPS bootstrap listener (port 38945) failed: ${status.bootstrapError || "Listener did not start."}`);
}

function scheduleSystemAudioLanRetry() {
  if (shutdownLogging || !deviceIdentityMigrationReady) return;
  setTimeout(() => {
    const needsLan = () => {
      if (shutdownLogging || !systemAudioReady) return false;
      const lan = lanRemote.status();
      if (!lan.enabled || lan.online) return false;
      const audio = systemAudio.status();
      return audio.enabled && audio.targets.length > 0;
    };
    if (!needsLan()) {
      scheduleSystemAudioLanRetry();
      return;
    }
    void withStoreMutation(async () => {
      if (needsLan() && deviceIdentityMigrationReady) await lanRemote.configure(true);
    }).catch(error => startupLog(`Could not retry LAN remote access: ${String(error)}`))
      .finally(scheduleSystemAudioLanRetry);
  }, 5000).unref();
}

const lanRemote = new LanRemote({
  systemAudio,
  certificates: schedulerCertificates,
  discoveryName: `TWC Spotify Scheduler · ${os.hostname().slice(0, 65)}`,
  pairings: lanPairings,
  bootstrap: bootstrapListener,
  revocations: {
    forget: (operationId, deviceId, retrySecret) => deviceRevocations.forget(operationId, deviceId, retrySecret),
    isRevoked: deviceId => deviceRevocations.isRevoked(deviceId),
  },
  clientAudio: { queue: clientAudio, read: readClientAudio },
  clientSync,
  theme: {
    stylesheet: path.join(app.getAppPath(), app.isPackaged ? "dist/dashboard-theme.css" : "src/style.css"),
    assetDirectory: path.join(app.getAppPath(), app.isPackaged ? "dist" : "assets"),
  },
  brandLogo: async () => {
    const { settings } = await readStore();
    const file = brandingFile(String(settings.pharmacyLogo || ""));
    if (!file) return null;
    try {
      const stat = await fs.stat(file);
      if (!stat.isFile() || stat.size > 5 * 1024 * 1024) return null;
      const format = path.extname(file).slice(1).toLowerCase().replace("jpg", "jpeg");
      return { bytes: await fs.readFile(file), mime: `image/${format}` };
    } catch {
      return null;
    }
  },
  playback: async () => {
    const playback = observedPlayback && Date.now() - observedPlayback.at < 8000
      ? observedPlayback.value : await currentPlayback();
    return playbackWithPlaylist(playback);
  },
  control: async (action, value) => playbackWithPlaylist(await controlSpotifyPlayback(action, value)),
  changePlaylist: changeClientPlaylist,
  blocked: async () => {
    const { settings, schedules } = await readStore();
    return remotePlaybackBlock(audioActivity(), settings.schedulerEnabled === true && activeQuietSchedules(schedules as any, new Date()).length > 0);
  },
  dashboard: async deviceId => {
    const store = await readStore();
    const { settings, schedules, exceptions, playlists } = store;
    const dashboardStore = { ...store, schedules: schedules as any, exceptions: exceptions as any, playlists: playlists as any };
    const now = new Date();
    const randomTimes = [...randomAdvertisementTimes.entries()].sort(([a], [b]) => a.localeCompare(b));
    const key = JSON.stringify([Math.floor(now.getTime() / 60_000), now.getTimezoneOffset(), settings.schedulerEnabled,
      settings.defaultPlaylist, settings.timezone, schedules, exceptions, playlists, store.announcements, store.advertisements,
      store.announcementSchedules, store.advertisementSchedules, randomTimes]);
    const previousAction = cachedRemoteSchedule?.summary.nextAction;
    if (cachedRemoteSchedule?.key !== key || (previousAction?.at && Date.parse(previousAction.at) <= now.getTime())) {
      cachedRemoteSchedule = { key, summary: remoteScheduleSummary(dashboardStore, now, randomAdvertisementTimes) };
    }
    const schedule = cachedRemoteSchedule.summary;
    const schedulerSpotify = await schedulerSpotifyStatus();
    const activity = audioActivity();
    const spotify = observedPlayback && Date.now() - observedPlayback.at < 12_000 && spotifyHealth.state === "disconnected"
      ? "connected" : spotifyHealth.state;
    return {
      ...schedule,
      ...(deviceId ? {
        playlists: synchronizedPlaylists(playlists).flatMap(({ id, name }) =>
          typeof id === "string" && /^[A-Za-z0-9]{22}$/.test(id) && typeof name === "string" && name.trim()
            ? [{ id, name: name.slice(0, 200) }] : []),
        upcomingActions: clientUpcomingActions(dashboardStore,
          await clientSync.assignment(deviceId), randomAdvertisementTimes, now),
      } : {}),
      spotify,
      ...(deviceId ? { schedulerSpotify } : { spotifyRunning: schedulerSpotify.running }),
      brandName: typeof settings.pharmacyName === "string" && settings.pharmacyName.trim() ? settings.pharmacyName : brandingDefaults.pharmacyName,
      brandLogoRevision: settings.pharmacyLogo
        ? crypto.createHash("sha256").update(String(settings.pharmacyLogo)).digest("hex").slice(0, 16) : undefined,
      announcement: activity.announcement,
      advertisement: activity.advertisement,
      blocked: remotePlaybackBlock(activity, schedule.quiet),
    };
  },
});
deviceRevocations = new DeviceRevocationJournal(path.join(app.getPath("userData"), "device-revocation-journal.json"), async deviceId => {
  const certificates = schedulerCertificates.certificateMetadata(deviceId);
  for (const certificate of certificates) lanRemote.disconnectCertificate(certificate.fingerprint);
  for (const certificate of certificates) if (certificate.status !== "revoked")
    await schedulerCertificates.revokeClientCertificate(deviceId, certificate.fingerprint);
  await lanPairings.revokeId(deviceId);
  systemAudio.remove(deviceId);
  clientAudio.revokeId(deviceId);
  // Keep assignment and system-audio target references attached to the revoked
  // identity for explicit administrator review; never transfer or erase them.
});
let observedPlayback: { at: number; value: unknown } | null = null;
let spotifyMonitorTimer: NodeJS.Timeout | null = null;
let spotifyHealth: SpotifyMonitorSnapshot = { state: "disconnected", message: "Connect Spotify in Settings.", connected: false };
let spotifyHealthInFlight: Promise<void> | null = null;
let spotifyCommandInFlight: Promise<unknown> | null = null;
let clientPlaylistWrite: Promise<unknown> | null = null;
let monitorPreviouslyPlaying: boolean | null = null;
let spotifyManuallyPaused = false;
const claimedAdvertisements = new Map<string, number>();
let backupService: BackupService | undefined;
let shutdownLogging = false;
let pendingRestore = false;
let trayFallbackNoticeShown = false;
type UpdateStatus = { status: "unsupported" | "idle" | "checking" | "current" | "available" | "downloading" | "downloaded" | "installing" | "error"; currentVersion: string; version?: string; percent?: number; message: string };
let remoteInstaller: RemoteInstaller | null = null;
let updaterStatus: UpdateStatus = { status: "idle", currentVersion: app.getVersion(), message: "Updates have not been checked yet." };
let updaterCheckPromise: Promise<void> | null = null;
let updaterInstallRequested = false;
function publishUpdaterStatus(next: UpdateStatus, log?: { level: "info" | "warn" | "error"; message: string }) {
  updaterStatus = { ...next, currentVersion: app.getVersion() };
  for (const window of BrowserWindow.getAllWindows()) {
    if (!window.isDestroyed() && !window.webContents.isDestroyed()) window.webContents.send("updater:status", updaterStatus);
  }
  if (log) void addLog(log.level, `[updater] ${log.message}`).catch((error) => startupLog(`[updater] Could not write updater log: ${String(error)}`));
}
function publishBackupStatus(status: BackupStatus) {
  for (const window of BrowserWindow.getAllWindows()) if (!window.isDestroyed() && !window.webContents.isDestroyed()) window.webContents.send("backup:status", status);
}
function validateBackupSnapshot(bytes: Buffer, includedPaths: string[]) {
  let store: any; try { store = JSON.parse(bytes.toString("utf8")); } catch { throw new Error("Backup application settings are invalid."); }
  if (!isRecord(store)) throw new Error("Backup application settings are invalid.");
  const paths = new Set(includedPaths);
  const announcements = Array.isArray(store.announcements) ? store.announcements : [];
  const advertisements = Array.isArray(store.advertisements) ? store.advertisements : [];
  for (const [category, items] of [["announcements", announcements], ["advertisements", advertisements]] as const) for (const item of items) {
    if (!isRecord(item) || typeof item.id !== "string" || !/^[\w-]{36}$/.test(item.id) || typeof item.file !== "string" || !/^[\w-]{36}\.(mp3|wav)$/.test(item.file)) throw new Error(`Backup contains an invalid ${category} audio reference.`);
    if (!paths.has(`${category}/${item.file}`)) throw new Error(`A referenced ${category} audio file is missing; backup was not marked complete.`);
  }
  const announcementById = new Set(announcements.map((item: any) => item.id));
  for (const schedule of Array.isArray(store.announcementSchedules) ? store.announcementSchedules : []) {
    const ids = schedule?.date ? [schedule.announcementId] : [schedule?.firstAnnouncementId, schedule?.secondAnnouncementId];
    for (const id of ids) if (!announcementById.has(id)) throw new Error("An announcement schedule references audio that is missing from application data.");
  }
  const advertisementById = new Set(advertisements.map((item: any) => item.id));
  for (const schedule of Array.isArray(store.advertisementSchedules) ? store.advertisementSchedules : []) for (const id of Array.isArray(schedule?.advertisementIds) ? schedule.advertisementIds : []) if (!advertisementById.has(id)) throw new Error("An advertisement schedule references audio that is missing from application data.");
  for (const key of ["pharmacyLogo", "pharmacyIcon"]) {
    const name = store.settings?.[key];
    if (name && (!brandingFile(name) || !paths.has(`branding/${name}`))) throw new Error(`Configured ${key === "pharmacyLogo" ? "logo" : "icon"} file is missing from application data.`);
  }
}
function createBackupService() {
  return new BackupService({
    userData: app.getPath("userData"), defaultDirectory: backupDirectory(), configFile: backupSettingsFile(), appVersion: app.getVersion(),
    protectKey: key => { if (!secureStorageAvailable()) throw new Error("Windows secure storage is unavailable; encrypted backups cannot be created."); return safeStorage.encryptString(key.toString("base64")); },
    unprotectKey: wrapped => { if (!secureStorageAvailable()) throw new Error("Windows secure storage is unavailable; this backup cannot be decrypted."); return Buffer.from(safeStorage.decryptString(wrapped), "base64"); },
    getOverrides: async () => {
      let source: any;
      try {
        const text = await fs.readFile(dataFile(), "utf8");
        if (Buffer.byteLength(text, "utf8") > 10 * 1024 * 1024) throw new Error("Application settings exceed the supported backup size.");
        source = JSON.parse(text);
      } catch (error: any) {
        if (error?.code === "ENOENT") source = structuredClone(empty);
        else throw new Error(`Application settings could not be safely prepared for backup: ${String(error)}`);
      }
      if (!isRecord(source) || (source.settings !== undefined && !isRecord(source.settings)) ||
        ["schedules", "exceptions", "playlists", "logs", "announcements", "announcementSchedules", "advertisements", "advertisementSchedules"].some(key => source[key] !== undefined && !Array.isArray(source[key]))) {
        throw new Error("Application settings are invalid; backup stopped without substituting defaults.");
      }
      return { "scheduler-data.json": Buffer.from(JSON.stringify({ ...source, logs: [] }, null, 2), "utf8") };
    },
    validateStore: bytes => {
      let value: any; try { value = JSON.parse(bytes.toString("utf8")); } catch { throw new Error("The backup settings file is not valid JSON."); }
      if (!isRecord(value) || (value.settings !== undefined && !isRecord(value.settings)) || ["schedules", "exceptions", "playlists", "logs", "announcements", "announcementSchedules", "advertisements", "advertisementSchedules"].some(key => value[key] !== undefined && !Array.isArray(value[key]))) throw new Error("The backup settings file is incomplete or unsupported.");
    },
    validateSnapshot: validateBackupSnapshot,
    validateSecurityState: files => {
      let pairings: any = [];
      let certificates: any = null;
      let assignments: any = {};
      try { if (files["lan-remote-pairings.json"]) pairings = JSON.parse(files["lan-remote-pairings.json"].toString("utf8")); } catch { throw new Error("Backup pairing state is invalid JSON."); }
      try { if (files["scheduler-certificates.json"]) certificates = JSON.parse(files["scheduler-certificates.json"].toString("utf8")); } catch { throw new Error("Backup certificate state is invalid JSON."); }
      try { if (files["client-assignments.json"]) assignments = JSON.parse(files["client-assignments.json"].toString("utf8")); } catch { throw new Error("Backup Client assignments are invalid JSON."); }
      let deviceIds: Set<string>;
      if (Array.isArray(pairings)) {
        if (pairings.some(item => !isRecord(item) || typeof item.hash !== "string" || !/^[a-f0-9]{64}$/.test(item.hash) || !Number.isSafeInteger(item.expires) || (item.revoked !== undefined && typeof item.revoked !== "boolean")) ||
            new Set(pairings.map((item: any) => item.hash)).size !== pairings.length) throw new Error("Backup pairing records are inconsistent or unsupported.");
        deviceIds = new Set(pairings.map((item: any) => item.hash));
      } else if (pairings?.schemaVersion === 2 && Array.isArray(pairings.devices) && Array.isArray(pairings.authorizations)) {
        deviceIds = new Set<string>();
        for (const device of pairings.devices) {
          if (!isRecord(device) || typeof device.deviceId !== "string" || !/^[a-f0-9]{64}$/.test(device.deviceId) || deviceIds.has(device.deviceId)) throw new Error("Backup stable Device IDs are invalid or duplicated.");
          deviceIds.add(device.deviceId);
        }
        const authHashes = new Set<string>();
        const enrollmentIds = new Set<string>();
        for (const auth of pairings.authorizations) {
          if (!isRecord(auth) || typeof auth.tokenHash !== "string" || !/^[a-f0-9]{64}$/.test(auth.tokenHash) || authHashes.has(auth.tokenHash) ||
              typeof auth.deviceId !== "string" || !deviceIds.has(auth.deviceId) || !Number.isSafeInteger(auth.expires) || typeof auth.revoked !== "boolean")
            throw new Error("Backup pairing authorization has an invalid hash or Device ID reference.");
          if (auth.enrollmentRequestId !== undefined && (typeof auth.enrollmentRequestId !== "string" || !/^[a-f0-9]{32}$/.test(auth.enrollmentRequestId) || enrollmentIds.has(auth.enrollmentRequestId)))
            throw new Error("Backup pairing authorization has an invalid or duplicate enrollment reference.");
          if (auth.enrollmentRequestId) enrollmentIds.add(auth.enrollmentRequestId);
          authHashes.add(auth.tokenHash);
        }
      } else throw new Error("Backup pairing records are inconsistent or unsupported.");
      let revocations: any = null;
      if (files["device-revocation-journal.json"]) {
        try { revocations = DeviceRevocationJournal.validateSnapshot(JSON.parse(files["device-revocation-journal.json"].toString("utf8"))); }
        catch { throw new Error("Backup device revocation journal is inconsistent or unsupported."); }
        for (const operation of revocations.records) {
          if (!deviceIds.has(operation.deviceId) && operation.disposition !== "decommissioned")
            throw new Error("A revocation record refers to a device missing from backup pairing state.");
          const latest = revocations.records.filter((record: any) => record.deviceId === operation.deviceId).at(-1);
          if (latest === operation && operation.state === "committed" && deviceRevocationApplies(revocations, operation.deviceId)) {
            const stagedId = hasRestorationBlocker(revocations, operation.deviceId) ? null : operation.restoration?.requestId;
            const activeAuthorization = Array.isArray(pairings) ? pairings.some((item: any) => item.hash === operation.deviceId && item.revoked !== true && item.expires > Date.now())
              : pairings.authorizations.some((item: any) => item.deviceId === operation.deviceId && item.revoked !== true &&
                item.expires > Date.now() && (!stagedId || item.enrollmentRequestId !== stagedId));
            if (activeAuthorization || certificates?.clients.some((item: any) => item.deviceId === operation.deviceId &&
                item.status === "active" && (!stagedId || item.enrollmentRequestId !== stagedId)))
              throw new Error("A committed device revocation conflicts with active pairing or certificate state.");
          }
        }
      }
      if (certificates !== null && (certificates.schemaVersion !== 1 || !Array.isArray(certificates.clients) || certificates.clients.some((item: any) => !isRecord(item) || !/^[a-f0-9]{64}$/.test(String(item.deviceId)) || !/^[a-f0-9]{64}$/.test(String(item.fingerprint)) || !["pending", "active", "revoked", "superseded"].includes(item.status) || (item.enrollmentRequestId !== undefined && !/^[a-f0-9]{32}$/.test(item.enrollmentRequestId)) || (item.csrFingerprint !== undefined && !/^[a-f0-9]{64}$/.test(item.csrFingerprint)))))
        throw new Error("Backup Scheduler certificate records are inconsistent or unsupported.");
      if (!isRecord(assignments)) throw new Error("Backup Client assignments are invalid.");
      if (!!files["scheduler-certificates.json"] !== !!files["scheduler-certificates.initialized"])
        throw new Error("Scheduler certificate store and initialization marker are incomplete or from different states.");
      for (const id of Object.keys(assignments)) if (!/^[a-f0-9]{64}$/.test(id) || !deviceIds.has(id)) throw new Error("A Client assignment refers to a device missing from backup pairing state.");
      if (files["scheduler-data.json"]) {
        let store: any;
        try { store = JSON.parse(files["scheduler-data.json"].toString("utf8")); } catch { throw new Error("Scheduler data is invalid JSON."); }
        const targets = store?.settings?.systemAudioTargets;
        if (targets !== undefined && (!Array.isArray(targets) || targets.some((id: unknown) => typeof id !== "string" || !deviceIds.has(id))))
          throw new Error("A system-audio target refers to a device missing from pairing state.");
      }
      let bootstrap: any;
      let activation: any;
      if (files["bootstrap-enrollment-requests.json"]) {
        try { bootstrap = JSON.parse(files["bootstrap-enrollment-requests.json"].toString("utf8")); }
        catch { throw new Error("Bootstrap enrollment state is invalid JSON."); }
        if (bootstrap?.schemaVersion !== 1 || !Array.isArray(bootstrap.requests) || bootstrap.requests.length > 500)
          throw new Error("Bootstrap enrollment state is incomplete or unsupported.");
        const requestIds = new Set<string>(), deviceIdsSeen = new Set<string>(), nonces = new Set<string>();
        for (const item of bootstrap.requests) {
          const reserved = isRecord(item) && item.activated !== true && (item.state === "approved" || item.state === "pending" && Number.isSafeInteger(item.expiresAt) && item.expiresAt > Date.now());
          if (!isRecord(item) || typeof item.id !== "string" || !/^[a-f0-9]{32}$/.test(item.id) || requestIds.has(item.id) ||
              typeof item.deviceId !== "string" || !/^[a-f0-9]{64}$/.test(item.deviceId) || (reserved && deviceIdsSeen.has(item.deviceId)) ||
              typeof item.csrPem !== "string" || !item.csrPem.length || item.csrPem.length > 64 * 1024 ||
              typeof item.csrFingerprint !== "string" || !/^[a-f0-9]{64}$/.test(item.csrFingerprint) || typeof item.code !== "string" || !/^\d{6}$/.test(item.code) ||
              !Number.isSafeInteger(item.createdAt) || !Number.isSafeInteger(item.expiresAt) || !["pending", "approved", "rejected", "expired"].includes(item.state) ||
              (item.renewal !== undefined && typeof item.renewal !== "boolean") || (item.recoverAuthorization !== undefined && typeof item.recoverAuthorization !== "boolean") || (item.activated !== undefined && typeof item.activated !== "boolean") ||
              typeof item.pollingSecretHash !== "string" || !/^[a-f0-9]{64}$/.test(item.pollingSecretHash) || typeof item.nonce !== "string" || !/^[a-f0-9]{32}$/.test(item.nonce) || nonces.has(item.nonce))
            throw new Error("Bootstrap enrollment requests are inconsistent.");
          requestIds.add(item.id); if (reserved) deviceIdsSeen.add(item.deviceId); nonces.add(item.nonce);
        }
      }
      if (files["bootstrap-activation.json"]) {
        try { activation = JSON.parse(files["bootstrap-activation.json"].toString("utf8")); }
        catch { throw new Error("Bootstrap activation journal is invalid JSON."); }
        if (activation?.schemaVersion !== 1 || !Array.isArray(activation.operations) || activation.operations.length > 500)
          throw new Error("Bootstrap activation journal is incomplete or unsupported.");
        const requests = new Map<string, any>((bootstrap?.requests || []).map((item: any) => [item.id, item]));
        const operations = new Set<string>();
        for (const operation of activation.operations) {
          const request = requests.get(operation?.requestId);
          const certificate = certificates?.clients.find((item: any) => item.enrollmentRequestId === operation?.requestId);
          const authorization = !Array.isArray(pairings) ? pairings.authorizations.find((item: any) => item.enrollmentRequestId === operation?.requestId) : null;
          if (!isRecord(operation) || !/^[a-f0-9]{32}$/.test(operation.requestId) || operations.has(operation.requestId) ||
              !request || request.deviceId !== operation.deviceId || operation.restorationId !== request.restorationId ||
              !(["approved", "expired"].includes(request.state) || request.state === "rejected" && certificate?.status === "revoked" ||
                request.state === "pending" && operation.state === "issued" && certificate?.status === "pending" &&
                !deviceIds.has(operation.deviceId) && canAwaitBootstrapRegistration(certificate, certificates?.ca?.certificatePem,
                  bootstrap, activation, revocations ?? undefined)) ||
              !certificate || certificate.deviceId !== operation.deviceId || certificate.fingerprint !== operation.certificateFingerprint ||
              certificate.csrFingerprint !== operation.csrFingerprint || !["pending", "active", "revoked", "superseded"].includes(certificate.status) ||
              operation.state !== "active" && !["pending", "active", "revoked"].includes(certificate.status) ||
              !["issued", "challenged", "committing", "active"].includes(operation.state) ||
              typeof operation.preserveAuthorization !== "boolean" || typeof operation.peerAddress !== "string" ||
              !(operation.pairingTokenHash === null || typeof operation.pairingTokenHash === "string" && /^[a-f0-9]{64}$/.test(operation.pairingTokenHash)) ||
              operation.state === "committing" && !operation.preserveAuthorization && !operation.pairingTokenHash ||
              operation.state === "active" && !operation.preserveAuthorization && (!authorization || authorization.deviceId !== operation.deviceId))
            throw new Error("Bootstrap activation journal has inconsistent certificate, request, or pairing references.");
          operations.add(operation.requestId);
        }
      }
      const unregistered = new Set<string>();
      for (const client of certificates?.clients ?? []) if (!deviceIds.has(client.deviceId)) {
        if (unregistered.has(client.deviceId) || !canAwaitBootstrapRegistration(client, certificates?.ca?.certificatePem,
            bootstrap, activation, revocations ?? undefined))
          throw new Error("A certificate refers to a device missing from backup pairing state.");
        unregistered.add(client.deviceId);
      }
    },
    validateCurrentSecurityState: files => {
      const status = schedulerCertificates.status();
      if (!status.ready || status.recoveryRequired) throw new Error("Current Scheduler certificate state is not verified; legacy restore is disabled.");
      const raw = files["scheduler-certificates.json"];
      if (!raw) throw new Error("Current Scheduler certificate state is missing; legacy restore is disabled.");
      let saved: any;
      try { saved = JSON.parse(raw.toString("utf8")); } catch { throw new Error("Current Scheduler certificate state is invalid; legacy restore is disabled."); }
      if (saved.ca?.certificatePem !== status.caCertificatePem || !Array.isArray(saved.clients) || saved.clients.length !== status.clients.length)
        throw new Error("Current Scheduler CA or certificate history differs from the validated in-memory state; legacy restore is disabled.");
      for (const client of saved.clients) if (!status.clients.some(item => item.deviceId === client.deviceId && item.fingerprint === client.fingerprint && item.status === client.status))
        throw new Error("Current Scheduler certificate history differs from the validated in-memory state; legacy restore is disabled.");
    },
    log: addLog,
    onStatus: publishBackupStatus,
  });
}
function initializeUpdater() {
  if (!app.isPackaged) {
    publishUpdaterStatus({ status: "unsupported", currentVersion: app.getVersion(), message: "Updates are available in installed builds only." });
    return;
  }
  autoUpdater.autoDownload = true;
  autoUpdater.autoInstallOnAppQuit = false;
  autoUpdater.allowPrerelease = false;
  autoUpdater.on("checking-for-update", () => publishUpdaterStatus({ status: "checking", currentVersion: app.getVersion(), message: "Checking GitHub Releases for updates…" }, { level: "info", message: "Checking GitHub Releases." }));
  autoUpdater.on("update-available", (info: UpdateInfo) => publishUpdaterStatus({ status: "available", currentVersion: app.getVersion(), version: info.version, percent: 0, message: `Version ${info.version} is available. Downloading in the background…` }, { level: "info", message: `Version ${info.version} is available; background download started.` }));
  autoUpdater.on("update-not-available", (info: UpdateInfo) => publishUpdaterStatus({ status: "current", currentVersion: app.getVersion(), version: info.version, message: `You are up to date. Installed version: ${app.getVersion()}.` }, { level: "info", message: `No newer release found (latest: ${info.version}).` }));
  autoUpdater.on("download-progress", (progress: ProgressInfo) => {
    const percent = Math.max(0, Math.min(100, Math.round(progress.percent)));
    publishUpdaterStatus({ status: "downloading", currentVersion: app.getVersion(), version: updaterStatus.version, percent, message: `Downloading update${updaterStatus.version ? ` ${updaterStatus.version}` : ""}… ${percent}%` });
    if (percent === 0 || percent === 100 || percent % 10 === 0) void addLog("info", `[updater] Download progress: ${percent}%.`).catch(() => undefined);
  });
  autoUpdater.on("update-downloaded", (info: UpdateInfo) => publishUpdaterStatus({ status: "downloaded", currentVersion: app.getVersion(), version: info.version, percent: 100, message: `Version ${info.version} is downloaded and ready to install.` }, { level: "info", message: `Version ${info.version} downloaded and ready to install.` }));
  autoUpdater.on("error", (error: Error) => {
    const message = redactSecrets(error?.message || String(error)).slice(0, 500);
    publishUpdaterStatus({ status: "error", currentVersion: app.getVersion(), version: updaterStatus.version, message: `Update check failed: ${message}` }, { level: "error", message: `Update check or download failed: ${message}` });
  });
}
async function checkForUpdates() {
  if (!app.isPackaged) return updaterStatus;
  if (updaterStatus.status === "downloading" || updaterStatus.status === "downloaded") return updaterStatus;
  if (updaterCheckPromise) { await updaterCheckPromise; return updaterStatus; }
  updaterCheckPromise = autoUpdater.checkForUpdates().then(() => undefined).catch((error: any) => {
    if (updaterStatus.status !== "error") {
      const message = redactSecrets(error?.message || String(error)).slice(0, 500);
      publishUpdaterStatus({ status: "error", currentVersion: app.getVersion(), message: `Update check failed: ${message}` }, { level: "error", message: `Update check failed: ${message}` });
    }
  }).finally(() => { updaterCheckPromise = null; });
  await updaterCheckPromise;
  return updaterStatus;
}
const hasSingleInstance = app.requestSingleInstanceLock();
if (!hasSingleInstance) app.quit();
app.on("second-instance", () => {
  if (typeof win === "undefined") pendingRestore = true;
  else restoreMainWindow();
});
function assertTrustedSender(event: Electron.IpcMainInvokeEvent) {
  if (!isTrustedIpcRequest({
    senderIsApplicationWindow: !!win && event.sender === win.webContents,
    senderIsTopFrame: !!event.senderFrame && event.senderFrame === event.sender.mainFrame,
    urlIsTrusted: !!event.senderFrame && isTrustedAppUrl(event.senderFrame.url),
  })) throw new Error("Untrusted IPC sender or frame.");
}
function syncWindowsLoginItem(enabled: boolean) {
  if (process.platform !== "win32" || !app.isPackaged) return;
  app.setLoginItemSettings({ openAtLogin: enabled, args: [startupTrayArgument] });
}
function isTrustedAppUrl(raw: string) {
  try {
    const url = new URL(raw);
    if (
      !app.isPackaged &&
      url.pathname === "/" &&
      !url.username &&
      !url.password &&
      (url.origin === "http://localhost:5173" ||
        url.origin === "http://127.0.0.1:5173")
    )
      return true;
    return (
      url.protocol === "file:" &&
      path.resolve(fileURLToPath(url)) ===
        path.resolve(app.getAppPath(), "dist", "index.html")
    );
  } catch {
    return false;
  }
}
function restoreMainWindow() {
  if (!win || win.isDestroyed()) {
    createWindow(true);
    return;
  }
  win.setSkipTaskbar(false);
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}
function createTray() {
  if (tray && !tray.isDestroyed()) return true;
  tray = null;
  const iconPath = app.isPackaged
    ? path.join(process.resourcesPath, "app-icon.ico")
    : path.join(app.getAppPath(), "assets/icons/app-icon.ico");
  const icon = nativeImage.createFromPath(iconPath);
  if (icon.isEmpty()) {
    startupLog("Could not create startup tray icon because the application icon is unavailable.");
    return false;
  }
  let createdTray: Tray | null = null;
  try {
    createdTray = new Tray(icon);
    tray = createdTray;
    createdTray.setToolTip("TWC Stafford Music Scheduler");
    createdTray.setContextMenu(Menu.buildFromTemplate([
      { label: "Open TWC Scheduler", click: restoreMainWindow },
      { type: "separator" },
      { label: "Quit TWC Scheduler", click: () => app.quit() },
    ]));
    createdTray.on("click", restoreMainWindow);
    createdTray.on("double-click", restoreMainWindow);
    return true;
  } catch (error) {
    createdTray?.destroy();
    tray = null;
    startupLog(`Could not create the system tray icon: ${String(error)}`);
    return false;
  }
}
function createWindow(showWindow = true) {
  const iconPath = app.isPackaged
    ? path.join(process.resourcesPath, "app-icon.ico")
    : path.join(app.getAppPath(), "assets/icons/app-icon.ico");
  const productionIndex = path.join(app.getAppPath(), "dist", "index.html");
  win = new BrowserWindow({
  width: 1536,
  height: 1024,
  minWidth: 800,
  minHeight: 600,
  title: "TWC Stafford Music Scheduler",
  backgroundColor: "#f7f9fc",
  show: false,
  skipTaskbar: !showWindow,
  autoHideMenuBar: true,
  frame: false,
  ...(existsSync(iconPath) ? { icon: iconPath } : {}),
  webPreferences: {
    preload: path.join(__dirname, "preload.js"),
    contextIsolation: true,
    nodeIntegration: false,
    sandbox: true,
    webSecurity: true,
    allowRunningInsecureContent: false,
    spellcheck: true,
    // Keep UI clock and status updates responsive while the app is minimized.
    backgroundThrottling: false,
  },
});
  win.once("ready-to-show", () => {
    if (showWindow) win.show();
  });
  win.on("close", (event) => {
    if (shutdownLogging) return;
    if (createTray()) {
      event.preventDefault();
      win.hide();
      win.setSkipTaskbar(true);
      return;
    }
    // Keep the app and its scheduler alive, but leave the window reachable from
    // the taskbar if Windows cannot provide a tray icon.
    event.preventDefault();
    win.setSkipTaskbar(false);
    win.minimize();
    if (!trayFallbackNoticeShown) {
      trayFallbackNoticeShown = true;
      void dialog.showMessageBox(win, {
        type: "warning",
        title: "System tray unavailable",
        message: "The scheduler could not be minimized to the system tray.",
        detail: "The app has been minimized to the taskbar so it remains accessible.",
      });
    }
  });
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (isApprovedExternalUrl(url) || url === remoteInstaller?.url) void shell.openExternal(url).catch(() =>
      startupLog("[external] Could not open the approved link."),
    );
    return { action: "deny" };
  });
  win.webContents.on("context-menu", (event, params) => {
    if (!params.misspelledWord) return;
    event.preventDefault();
    const suggestions = params.dictionarySuggestions.slice(0, 8);
    const menuItems: MenuItemConstructorOptions[] = suggestions.length
      ? suggestions.map(suggestion => ({ label: suggestion, click: () => win?.webContents.replaceMisspelling(suggestion) }))
      : [{ label: "No spelling suggestions", enabled: false }];
    menuItems.push({ type: "separator" }, { role: "cut" }, { role: "copy" }, { role: "paste" }, { role: "selectAll" });
    Menu.buildFromTemplate(menuItems).popup({ window: win });
  });
  win.webContents.on("will-attach-webview", (event) => event.preventDefault());
  win.webContents.on("will-navigate", (event, url) => {
    if (!isTrustedAppUrl(url)) event.preventDefault();
  });
  let fallbackStarted = false;
  const loadProductionFallback = () => {
    if (fallbackStarted || !existsSync(productionIndex)) return;
    fallbackStarted = true;
    void win
      .loadFile(productionIndex)
      .catch((error) =>
        startupLog(`[renderer] production fallback failed: ${String(error)}`),
      );
  };
  win.webContents.on("did-finish-load", () =>
    startupLog(`[renderer] page loaded: ${win.webContents.getURL()}`),
  );
  win.webContents.on(
    "did-fail-load",
    (_event, code, description, url, isMainFrame) => {
      startupLog(`[renderer] load failed (${code}) ${description}: ${url}`);
      if (isMainFrame && !app.isPackaged) loadProductionFallback();
    },
  );
  win.webContents.on("render-process-gone", (_event, details) =>
    startupLog(`[renderer] process exited: ${JSON.stringify(details)}`),
  );
  const clearRendererAudio = () => {
    randomAdvertisementTimes.clear();
    nextAdvertisementIds.clear();
    if (rendererAudio.clear() && !shutdownLogging) audioResumePending = true;
    publishAudioActivity();
  };
  win.webContents.on("did-start-navigation", details => {
    if (details.isMainFrame && !details.isSameDocument) clearRendererAudio();
  });
  win.webContents.on("render-process-gone", clearRendererAudio);
  win.webContents.on("destroyed", clearRendererAudio);
  win.webContents.on(
    "console-message",
    (_event, level, message, line, sourceId) => {
      if (level >= 2) startupLog(`[renderer] ${message} (${sourceId}:${line})`);
    },
  );

  const devUrl = !app.isPackaged ? "http://localhost:5173" : undefined;
  const start = devUrl ? win.loadURL(devUrl) : win.loadFile(productionIndex);
  void start.catch(async (error) => {
    startupLog(`[renderer] initial load failed: ${String(error)}`);
    if (devUrl) loadProductionFallback();
  });
}
app
  .whenReady()
  .then(async () => {
    if (!hasSingleInstance) return;
    setInterval(() => void clientSpotify.sweep().catch(() => {}), 5000).unref();
    session.defaultSession.setPermissionRequestHandler(
      (_contents, _permission, callback) => callback(false),
    );
    session.defaultSession.setPermissionCheckHandler(() => false);
    const spellLanguages = session.defaultSession.availableSpellCheckerLanguages;
    if (spellLanguages.includes("en-AU")) {
      session.defaultSession.setSpellCheckerLanguages(["en-AU"]);
      session.defaultSession.setSpellCheckerEnabled(true);
      startupLog("Native spell-check enabled with en-AU.");
    } else {
      session.defaultSession.setSpellCheckerEnabled(true);
      startupLog(`Australian English spell-check is unavailable in this Electron build (available: ${spellLanguages.join(", ")}).`);
    }
    session.defaultSession.on("spellcheck-dictionary-download-begin", (_event, languageCode) => {
      if (languageCode === "en-AU") startupLog("Downloading the en-AU spell-check dictionary.");
    });
    session.defaultSession.on("spellcheck-dictionary-initialized", (_event, languageCode) => {
      if (languageCode === "en-AU") startupLog("The en-AU spell-check dictionary is ready.");
    });
    session.defaultSession.on("spellcheck-dictionary-download-failure", (_event, languageCode) => {
      if (languageCode === "en-AU") startupLog("The en-AU spell-check dictionary download failed.");
    });
    session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
      if (details.resourceType !== "mainFrame") {
        callback({});
        return;
      }
      const responseHeaders = { ...details.responseHeaders };
      delete responseHeaders["Content-Security-Policy"];
      delete responseHeaders["content-security-policy"];
      responseHeaders["Content-Security-Policy"] = [contentSecurityPolicy()];
      callback({ responseHeaders });
    });
    startupLog(
      `Electron ready; packaged=${app.isPackaged}; appPath=${app.getAppPath()}; localTimeZone=${Intl.DateTimeFormat().resolvedOptions().timeZone}`,
    );
    const lanAddress = findLanNetwork()?.address;
    try {
      const certificateStatus = await schedulerCertificates.initialize([lanAddress, os.hostname(), "localhost"].filter((value): value is string => !!value));
      startupLog(`[certificates] Lifecycle ready; Scheduler identities: ${certificateStatus.serverIdentities.join(", ")}.`);
    } catch (error: any) {
      startupLog(`[certificates] ${error?.message || "Certificate lifecycle requires recovery."}`);
    }
    try { backupService = createBackupService(); await backupService.initialize(); }
    catch (error) { startupLog(`Automatic backup service could not start: ${String(error)}`); backupService = undefined; }
    try {
      if (!schedulerCertificates.status().ready)
        throw new Error("Scheduler certificate state requires recovery before LAN services can start.");
      await bootstrapEnrollments.validateStoredRequests();
      await bootstrapActivation.validateStoredOperations();
      await deviceRevocations.snapshot();
      const userData = app.getPath("userData");
      const migration = new DeviceIdentityMigration({ userData,
        pairings: path.join(userData, "lan-remote-pairings.json"),
        certificates: path.join(userData, "scheduler-certificates.json"),
        assignments: path.join(userData, "client-assignments.json"),
        schedulerData: dataFile(),
      });
      const migrated = await migration.migrate(async () => {
        if (!backupService) throw new Error("A verified security-state backup is required before Device ID migration.");
        const backup = await backupService.createBackup("device-identity-pre-migration", { force: true });
        if (!backup) throw new Error("The required pre-migration backup was not created.");
      });
      await deviceRevocations.reconcile();
      await bootstrapActivation.initialize();
      await deviceRevocations.reconcile();
      deviceIdentityMigrationReady = true;
      startupLog(`[device-identity] Migration inventory ready; format=${migrated.format}; devices=${migrated.deviceCount}; authorizations=${migrated.authorizationCount}.`);
    } catch (error) {
      deviceIdentityMigrationReady = false;
      startupLog(`[device-identity] LAN authorization disabled: ${String(error)}`);
    }
    const storeAtStartup = await readStore();
    try { syncWindowsLoginItem(storeAtStartup.settings.startWithWindows === true); }
    catch (error) { startupLog(`Could not synchronize Windows startup registration: ${String(error)}`); }
    const trayAvailable = createTray();
    const startMinimized = startsInTray(process.platform, app.isPackaged, process.argv,
      storeAtStartup.settings.startMinimizedToTray === true, trayAvailable);
    createWindow(!startMinimized);
    desktop?.start();
    if (pendingRestore) {
      pendingRestore = false;
      restoreMainWindow();
    }
    initializeUpdater();
    void updateWindowTitle().catch(() => undefined);
    app.on("activate", () => {
      if (!BrowserWindow.getAllWindows().length) createWindow();
    });
    scheduleCoordinator = new ScheduleCoordinator({
      stateFile: path.join(app.getPath("userData"), "scheduler-runs.json"),
      getSchedules: async () => {
        const data = await readStore();
        return {
          settings: data.settings,
          schedules: data.schedules as any,
          exceptions: data.exceptions as any,
        };
      },
      execute: executeScheduleBoundary,
      recoverQuiet: async () => {
        if (!await readQuietSnapshot()) await saveQuietSnapshot(await currentPlayback());
        await pauseIfPlaying();
      },
      enforceQuiet: async () => pauseIfPlaying(),
      log: addLog,
    });
    const quietAtStartup = await readStore();
    if (!activeQuietSchedules(quietAtStartup.schedules as any, new Date()).length) {
      try { await fs.unlink(quietSnapshotFile()); } catch (error: any) { if (error?.code !== "ENOENT") await addLog("warn", `Could not clear an expired quiet-hours playback snapshot: ${String(error)}`); }
    }
    scheduleCoordinator.start();
    powerMonitor.on("resume", () => void scheduleCoordinator?.tick("wake"));
    announcementService = new AnnouncementService({
      stateFile: path.join(app.getPath("userData"), "announcement-runs.json"),
      getStore: async () => {
        const data = await readStore();
        return { schedules: data.announcementSchedules, announcements: data.announcements };
      },
      playback: currentPlayback,
      pause: pauseScheduledSpotify,
      resume: async snapshot => { if (snapshot) await clientSpotify.restore(snapshot); },
      execute: (event, audio, options) => playScheduledAudio("announcements", event.schedule.id, event.audioId,
        audio.volume ?? 100, options.at ?? Date.now()),
      log: addLog,
      onStatus: publishAnnouncementStatus,
    });
    announcementService.start();
    void primeScheduledAudio().catch(() => {});
    setInterval(() => void primeScheduledAudio().catch(() => {}), 5000).unref();
    void withStoreMutation(async () => {
      if (shutdownLogging) return;
      try {
        await restoreSystemAudioPreference();
      } catch (error) {
        systemAudioStartupError = "Could not restore System Audio settings.";
        startupLog(`Could not restore System Audio settings: ${String(error)}`);
      }
      let enabled = "";
      try { enabled = await fs.readFile(lanRemotePreference(), "utf8"); startupLog("[remote-access] preference read: success."); }
      catch (error: any) {
        if (error?.code === "ENOENT") startupLog("[remote-access] preference read: no saved preference; defaulting to disabled.");
        else { startupLog(`[remote-access] preference read: failed: ${remoteErrorText(error)}`); throw new Error(`Remote Access preference read failed: ${remoteErrorText(error)}`); }
      }
      if (!shutdownLogging && deviceIdentityMigrationReady && enabled === "enabled") {
        try {
          await lanRemote.configure(true);
          assertRemoteListenersReady(lanRemote.status());
          startupLog("[remote-access] overall initialization: ready.");
        } catch (error) {
          await lanRemote.configure(false);
          startupLog(`[remote-access] overall initialization: failed: ${remoteErrorText(error)}; listeners closed and preference reset to disabled.`);
          await fs.writeFile(lanRemotePreference(), "disabled").catch(writeError => startupLog(`[remote-access] preference rollback failed: ${remoteErrorText(writeError)}`));
        }
      } else {
        await lanRemote.configure(false);
        startupLog(`[remote-access] overall initialization: disabled${enabled === "enabled" ? " (identity migration is not ready)" : ""}.`);
      }
    }).catch(error => startupLog(`[remote-access] overall initialization failed: ${remoteErrorText(error)}`));
    scheduleSystemAudioLanRetry();
    void spotifyMonitorTick();
    spotifyMonitorTimer = setInterval(() => { void spotifyMonitorTick(); }, 30_000);
    powerMonitor.on("resume", () => void announcementService?.tick("resume"));
    void addLog(
      "info",
      `Application started; local time zone ${Intl.DateTimeFormat().resolvedOptions().timeZone}.`,
    ).catch((error) => startupLog(`Could not write startup activity log: ${String(error)}`));
    if (app.isPackaged) setTimeout(() => { void checkForUpdates(); }, 2500);
  })
  .catch((error) => startupLog(`Electron startup failed: ${String(error)}`));
app.on("before-quit", (event) => {
  if (shutdownLogging) return;
  event.preventDefault();
  shutdownLogging = true;
  desktop?.stop();
  if (spotifyMonitorTimer) clearInterval(spotifyMonitorTimer);
  spotifyAuthorization?.abort();
  startupLog("Application shutting down; scheduler stopped.");
  void Promise.all([scheduleCoordinator?.stop(), announcementService?.stop(), backupService?.stop(), lanRemote.close()])
    .then(() => addLog("info", "Application stopped; scheduler stopped."))
    .catch((error) =>
      startupLog(`Could not save shutdown log: ${String(error)}`),
    )
    .finally(() => app.quit());
});
process.on("uncaughtException", (error) => {
  startupLog(
    `Uncaught main-process exception: ${error.stack || error.message}`,
  );
  void addLog("error", `Uncaught main-process exception: ${error.message}`);
});
process.on("unhandledRejection", (reason) => {
  startupLog(`Unhandled main-process rejection: ${String(reason)}`);
  void addLog("error", `Unhandled main-process rejection: ${String(reason)}`);
});
app.on("window-all-closed", () => {
  // The app remains active in the tray; quitting is available from its menu.
});
app.on("will-quit", () => {
  if (spotifyMonitorTimer) clearInterval(spotifyMonitorTimer);
  spotifyMonitorTimer = null;
  tray?.destroy();
  tray = null;
});
ipcMain.handle("data:load", (event) => {
  assertTrustedSender(event);
  return readStore();
});
ipcMain.handle("spotify:set-default-playlist", (event, playlistId: unknown) => {
  assertTrustedSender(event);
  if (typeof playlistId !== "string" || !/^[A-Za-z0-9]{22}$/.test(playlistId))
    throw new Error("Select a valid Spotify playlist.");
  const selection = defaultPlaylistSettings(playlistId);
  return withStoreMutation(async () => {
    const store = await readStore();
    await writeStore({ ...store, settings: { ...store.settings, ...selection } });
    return selection;
  });
});
ipcMain.handle("branding:load", async (event) => {
  assertTrustedSender(event);
  return brandingData();
});
ipcMain.handle("branding:save", async (event, input) => {
  assertTrustedSender(event);
  if (!isRecord(input) || typeof input.pharmacyName !== "string" || input.pharmacyName.trim().length < 1 || input.pharmacyName.trim().length > 100 || typeof input.pharmacyLogo !== "string" || typeof input.pharmacyIcon !== "string") throw new Error("Enter a pharmacy name up to 100 characters.");
  for (const name of [input.pharmacyLogo, input.pharmacyIcon]) if (name && !brandingFile(name)) throw new Error("Invalid branding image reference.");
  await withStoreMutation(async () => {
    const store = await readStore();
    store.settings = { ...store.settings, pharmacyName: input.pharmacyName.trim(), pharmacyLogo: input.pharmacyLogo, pharmacyIcon: input.pharmacyIcon };
    await writeStore(store);
  });
  await updateWindowTitle();
  return brandingData();
});
ipcMain.handle("branding:upload", async (event, kind: string) => {
  assertTrustedSender(event);
  if (kind !== "logo" && kind !== "icon") throw new Error("Invalid branding image type.");
  const selected = await dialog.showOpenDialog(win, { title: kind === "logo" ? "Choose pharmacy logo" : "Choose application icon", properties: ["openFile"], filters: [{ name: "Images", extensions: ["png", "jpg", "jpeg", "webp"] }] });
  if (selected.canceled || !selected.filePaths[0]) return null;
  const source = selected.filePaths[0];
  const stat = await fs.stat(source);
  if (!stat.isFile() || stat.size > 5 * 1024 * 1024) throw new Error("Choose an image smaller than 5 MB.");
  const bytes = await fs.readFile(source);
  const ext = path.extname(source).slice(1).toLowerCase();
  const png = bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10]));
  const jpeg = bytes.length >= 3 && bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255;
  const webp = bytes.length >= 12 && bytes.toString("ascii", 0, 4) === "RIFF" && bytes.toString("ascii", 8, 12) === "WEBP";
  if (!((ext === "png" && png) || ((ext === "jpg" || ext === "jpeg") && jpeg) || (ext === "webp" && webp))) throw new Error("The selected file is not a supported PNG, JPG, or WebP image.");
  if (kind === "icon") return { sourceDataUrl: `data:image/${ext === "jpg" ? "jpeg" : ext};base64,${bytes.toString("base64")}` };
  await fs.mkdir(brandingDir(), { recursive: true });
  const name = `${crypto.randomUUID()}.${ext}`;
  await fs.copyFile(source, path.join(brandingDir(), name), 0);
  return { name, dataUrl: `data:image/${ext === "jpg" ? "jpeg" : ext};base64,${bytes.toString("base64")}` };
});
ipcMain.handle("branding:store-icon", async (event, variants) => {
  assertTrustedSender(event);
  const sizes = [256, 128, 64, 32];
  if (!isRecord(variants) || sizes.some((size) => typeof variants[size] !== "string" || variants[size].length > 2 * 1024 * 1024)) throw new Error("Could not process the application icon.");
  const base = crypto.randomUUID();
  await fs.mkdir(brandingDir(), { recursive: true });
  for (const size of sizes) {
    const encoded = variants[size] as string;
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) throw new Error("Invalid processed icon image.");
    const bytes = Buffer.from(encoded, "base64");
    if (bytes.length < 24 || !bytes.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10])) || bytes.readUInt32BE(16) !== size || bytes.readUInt32BE(20) !== size) throw new Error("Processed icon must be a square PNG at each required size.");
    await fs.writeFile(path.join(brandingDir(), `${base}-${size}.png`), bytes, { flag: "wx", mode: 0o600 });
  }
  return { name: `${base}-256.png`, previews: Object.fromEntries(sizes.map((size) => [size, `data:image/png;base64,${variants[size]}`])) };
});
ipcMain.handle("branding:reset", async (event) => {
  assertTrustedSender(event);
  await withStoreMutation(async () => {
    const store = await readStore();
    store.settings = { ...store.settings, ...brandingDefaults };
    await writeStore(store);
  });
  await updateWindowTitle();
  return brandingData();
});
ipcMain.handle("updater:status", (event) => {
  assertTrustedSender(event);
  return { ...updaterStatus, currentVersion: app.getVersion() };
});
ipcMain.handle("backup:status", (event) => { assertTrustedSender(event); return backupService?.status() || null; });
ipcMain.handle("backup:update-settings", async (event, patch) => {
  assertTrustedSender(event);
  if (!isRecord(patch) || Object.keys(patch).some(key => !["enabled", "frequency", "dailyTime", "retention"].includes(key))) throw new Error("Invalid backup settings.");
  if (!backupService) throw new Error("Backup service is unavailable.");
  return backupService.updateSettings(patch);
});
ipcMain.handle("backup:choose-destination", async (event) => {
  assertTrustedSender(event);
  if (!backupService) throw new Error("Backup service is unavailable.");
  const result = await dialog.showOpenDialog(win, { title: "Choose Backup Folder", properties: ["openDirectory", "createDirectory"] });
  if (result.canceled || !result.filePaths[0]) return null;
  return backupService.setDestination(result.filePaths[0]);
});
ipcMain.handle("backup:create", async (event) => {
  assertTrustedSender(event);
  if (!backupService) throw new Error("Backup service is unavailable.");
  return backupService.createBackup("manual", { force: true });
});
ipcMain.handle("backup:delete", async (event, file: string) => {
  assertTrustedSender(event);
  if (!backupService) throw new Error("Backup service is unavailable.");
  if (typeof file !== "string" || !file) throw new Error("Select a backup to delete.");
  const choice = await dialog.showMessageBox(win, {
    type: "warning",
    title: "Delete Backup",
    message: "Permanently delete this backup?",
    detail: path.basename(file),
    buttons: ["Cancel", "Delete"],
    defaultId: 0,
    cancelId: 0,
  });
  if (choice.response !== 1) return null;
  return backupService.deleteBackup(file);
});
ipcMain.handle("backup:select-restore", async (event) => {
  assertTrustedSender(event);
  if (!backupService) throw new Error("Backup service is unavailable.");
  return backupService.selectRestoreFile(async () => {
    const result = await dialog.showOpenDialog(win, { title: "Select a TWC Scheduler Backup", properties: ["openFile"], filters: [{ name: "TWC Encrypted Backup", extensions: ["twcbak"] }] });
    return result.canceled ? null : result.filePaths[0] || null;
  });
});
ipcMain.handle("backup:restore", async (event, token: string) => {
  assertTrustedSender(event);
  if (!backupService) throw new Error("Backup service is unavailable.");
  const restoreKind = backupService.selectedRestoreKind(token);
  if (!restoreKind) throw new Error("The backup selection expired. Select and verify the archive again.");
  const legacy = restoreKind === "legacy-application-data";
  const confirmation = await dialog.showMessageBox(win, {
    type: "warning",
    title: legacy ? "Restore Legacy Application Data" : "Restore Complete Scheduler Backup",
    message: legacy ? "This older backup contains application data but no Scheduler security state." : "This backup contains application data and Scheduler security state.",
    detail: legacy
      ? "Current Scheduler certificates, CA state, pairings, assignments, and system-audio targets will be validated and preserved. Other current application data will be replaced after a safety backup. The Scheduler will restart."
      : "The current application data and security state will be replaced after a safety backup. The Scheduler will restart.",
    buttons: ["Cancel", "Restore and Restart"], defaultId: 0, cancelId: 0,
  });
  if (confirmation.response !== 1) return { cancelled: true };
  let result: any;
  let preparing = false;
  try {
    result = await backupService.restore(token, async () => {
      preparing = true;
      await Promise.all([scheduleCoordinator?.stop(), announcementService?.stop()]);
    });
  } catch (error) {
    if (preparing) { scheduleCoordinator?.start(); announcementService?.start(); }
    throw error;
  }
  setTimeout(() => { app.relaunch(); app.quit(); }, 1200);
  return result;
});
ipcMain.handle("updater:check", async (event) => {
  assertTrustedSender(event);
  return checkForUpdates();
});
ipcMain.handle("updater:install", async (event) => {
  assertTrustedSender(event);
  if (!app.isPackaged || updaterStatus.status !== "downloaded" || updaterInstallRequested) return false;
  updaterInstallRequested = true;
  try { await backupService?.createBackup("pre-update", { force: true }); }
  catch (primaryError) {
    try { await backupService?.createBackup("pre-update", { force: true, destination: backupDirectory() }); }
    catch (fallbackError) { await addLog("warn", `Pre-update backup could not be created; continuing the user-approved update. ${String(fallbackError || primaryError)}`).catch(() => undefined); }
  }
  void addLog("info", `[updater] User confirmed restart and installation of version ${updaterStatus.version || "new"}.`).catch(() => undefined);
  publishUpdaterStatus({ status: "installing", currentVersion: app.getVersion(), version: updaterStatus.version, percent: 100, message: `Closing the application to silently install version ${updaterStatus.version || "new"}…` });
  // The user approved by clicking the renderer's install button. Keep NSIS
  // first-install behavior unchanged; electron-updater uses its silent update path here.
  autoUpdater.quitAndInstall(true, true);
  return true;
});
ipcMain.handle("data:save", async (_e, input, validateOnly = false, replaceDefaultPlaylist = false) => {
  assertTrustedSender(_e);
  const playlistDiagnostic = {
    source: "Main Scheduler",
    operation: validateOnly === true ? "data:save (validate import)" : "data:save",
  };
  const describe = (value: unknown) =>
    value === undefined ? { type: "undefined", missing: true } :
    value === null ? { type: "null" } :
    Array.isArray(value) || typeof value === "string"
      ? { type: Array.isArray(value) ? "array" : "string", length: value.length }
      : { type: typeof value };
  const rejectPlaylists = (message: string, details: object): never => {
    const error = new Error(message);
    console.error("[playlist] Validation failed", JSON.stringify({ ...playlistDiagnostic, ...details }), redactSecrets(error.stack ?? error.message));
    throw error;
  };
  const validDays = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
  let serializedSize: number;
  try {
    serializedSize = Buffer.byteLength(JSON.stringify(input), "utf8");
  } catch {
    throw new Error("Invalid application data.");
  }
  if (
    !input ||
    typeof input !== "object" ||
    Array.isArray(input) ||
    serializedSize > 10 * 1024 * 1024 ||
    !input.settings ||
    typeof input.settings !== "object" ||
    Array.isArray(input.settings) ||
    !Array.isArray(input.schedules) ||
    input.schedules.length > 500 ||
    !Array.isArray(input.exceptions) ||
    input.exceptions.length > 1000 ||
    !Array.isArray(input.playlists) ||
    input.playlists.length > 5000
  ) {
    if (!Array.isArray(input?.playlists) || input.playlists.length > 5000)
      rejectPlaylists("Invalid application data.", {
        issues: [{ field: "playlists", expected: "array with at most 5000 entries", actual: describe(input?.playlists) }],
      });
    throw new Error("Invalid application data.");
  }
  const ids = new Set<string>();
  for (const s of input.schedules) {
    if (
      !s ||
      typeof s.id !== "string" ||
      !s.id || s.id.length > 128 ||
      ids.has(s.id) ||
      typeof s.name !== "string" ||
      s.name.length > 80 ||
      (s.playlistName !== undefined && (typeof s.playlistName !== "string" || s.playlistName.length > 300)) ||
      (s.googleSourceId !== undefined && (typeof s.googleSourceId !== "string" || s.googleSourceId.length > 256)) ||
      (s.dates !== undefined && (!Array.isArray(s.dates) || s.dates.length > 100 || s.dates.some((d: any) => !/^\d{4}-\d{2}-\d{2}$/.test(d)))) ||
      (s.date !== undefined && !validLocalDateKey(s.date)) ||
      (s.repeat !== undefined && !["never", "daily", "weekly", "monthly", "yearly"].includes(s.repeat)) ||
      !Array.isArray(s.days) ||
      s.days.length > 7 ||
      new Set(s.days).size !== s.days.length ||
      s.days.some((d: unknown) => !validDays.includes(String(d))) ||
      !/^([01]\d|2[0-3]):[0-5]\d$/.test(s.start) ||
      !/^([01]\d|2[0-3]):[0-5]\d$/.test(s.end) ||
      s.start === s.end ||
      typeof s.enabled !== "boolean" ||
      typeof s.quiet !== "boolean" ||
      (s.playlistId !== undefined && (typeof s.playlistId !== "string" || s.playlistId.length > 256)) ||
      (s.enabled && !s.quiet && (typeof s.playlistId !== "string" || !s.playlistId))
    )
      throw new Error("Invalid schedule data.");
    ids.add(s.id);
  }
  const dayIndex: Record<string, number> = {
    Mon: 0,
    Tue: 1,
    Wed: 2,
    Thu: 3,
    Fri: 4,
    Sat: 5,
    Sun: 6,
  };
  const minutes = (t: string) => {
    const [h, m] = t.split(":").map(Number);
    return h * 60 + m;
  };
  const weekMinutes = 7 * 1440;
  for (let i = 0; i < input.schedules.length; i++)
    for (let j = i + 1; j < input.schedules.length; j++) {
      const a = input.schedules[i],
        b = input.schedules[j];
      if (!a.enabled || !b.enabled || a.date || b.date || a.quiet || b.quiet) continue;
      for (const aDay of a.days)
        for (const bDay of b.days) {
          const aStart = dayIndex[aDay] * 1440 + minutes(a.start);
          let aEnd = dayIndex[aDay] * 1440 + minutes(a.end);
          if (aEnd <= aStart) aEnd += 1440;
          const bStart = dayIndex[bDay] * 1440 + minutes(b.start);
          let bEnd = dayIndex[bDay] * 1440 + minutes(b.end);
          if (bEnd <= bStart) bEnd += 1440;
          for (const shift of [-weekMinutes, 0, weekMinutes])
            if (aStart < bEnd + shift && bStart + shift < aEnd)
              throw new Error(
                `Schedule “${a.name}” conflicts with “${b.name}”.`,
              );
        }
    }
  const exceptionDates = new Set<string>();
  for (const e of input.exceptions) {
    const date =
      typeof e?.date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(e.date)
        ? new Date(`${e.date}T00:00:00`)
        : null;
    const validDate =
      !!date &&
      !Number.isNaN(date.getTime()) &&
      `${date!.getFullYear()}-${String(date!.getMonth() + 1).padStart(2, "0")}-${String(date!.getDate()).padStart(2, "0")}` ===
        e.date;
    if (
      !e ||
      !validDate ||
      !["skip", "replace"].includes(e.type) ||
      (e.playlistName !== undefined && (typeof e.playlistName !== "string" || e.playlistName.length > 300)) ||
      (e.label !== undefined &&
        (typeof e.label !== "string" || e.label.length > 200)) ||
      (e.scheduleId !== undefined && (typeof e.scheduleId !== "string" || e.scheduleId.length > 128)) ||
      (e.googleSourceId !== undefined && (typeof e.googleSourceId !== "string" || e.googleSourceId.length > 256)) ||
      (e.type === "replace" &&
        (typeof e.playlistId !== "string" || !e.playlistId || e.playlistId.length > 256))
    )
      throw new Error(
        "Invalid date exception. Choose a valid date and either skip playback or select a replacement playlist.",
      );
    const exceptionKey = `${e.date}:${e.scheduleId || "*"}`;
    if (exceptionDates.has(exceptionKey))
      throw new Error(
        `Only one date exception may be configured for ${formatCalendarDate(e.date)}.`,
      );
    exceptionDates.add(exceptionKey);
  }
  let playlists: ReturnType<typeof normalizePlaylists>;
  try {
    playlists = normalizePlaylists(input.playlists, "save");
  } catch (error) {
    return rejectPlaylists(error instanceof Error ? error.message : "Invalid Spotify playlist data.", { playlistCount: input.playlists.length });
  }
  const settingKeys = new Set(["schedulerEnabled", "systemAudioEnabled", "systemAudioTargets", "startWithWindows", "startMinimizedToTray", "missedSchedulePolicy", "spotifyClientId", "googleClientId", "googleLocation", "googleLocationTitle", "googleLastSync", "googleSyncMinutes", "defaultPlaylist", "defaultPlaylistUri", "timezone", "pharmacyName", "pharmacyLogo", "pharmacyIcon"]);
  if (
    Object.keys(input.settings).some((key) => !settingKeys.has(key)) ||
    typeof input.settings.schedulerEnabled !== "boolean" ||
    (input.settings.startWithWindows !== undefined && typeof input.settings.startWithWindows !== "boolean") ||
    (input.settings.startMinimizedToTray !== undefined && typeof input.settings.startMinimizedToTray !== "boolean") ||
    (input.settings.missedSchedulePolicy !== undefined && !["skip", "latest-within-5-minutes"].includes(input.settings.missedSchedulePolicy)) ||
    typeof input.settings.spotifyClientId !== "string" ||
    input.settings.spotifyClientId.length > 200 ||
    (input.settings.googleClientId !== undefined && (typeof input.settings.googleClientId !== "string" || input.settings.googleClientId.length > 300)) ||
    typeof input.settings.defaultPlaylist !== "string" ||
    input.settings.defaultPlaylist.length > 256 ||
    (input.settings.defaultPlaylistUri !== undefined &&
      (typeof input.settings.defaultPlaylistUri !== "string" || input.settings.defaultPlaylistUri.length > 512)) ||
    (input.settings.timezone !== undefined &&
      (typeof input.settings.timezone !== "string" || input.settings.timezone.length > 128))
  )
    throw new Error("Invalid settings data.");
  if (validateOnly === true) return true;
  await withStoreMutation(async () => {
    const current = await readStore();
    await writeStore({
      settings: {
        schedulerEnabled: input.settings.schedulerEnabled,
        systemAudioEnabled: current.settings.systemAudioEnabled,
        systemAudioTargets: current.settings.systemAudioTargets,
        startWithWindows: input.settings.startWithWindows === true,
        startMinimizedToTray: input.settings.startMinimizedToTray === true,
        missedSchedulePolicy: input.settings.missedSchedulePolicy === "latest-within-5-minutes" ? "latest-within-5-minutes" : "skip",
        spotifyClientId: input.settings.spotifyClientId,
        googleClientId: input.settings.googleClientId || "",
        ...(typeof input.settings.googleLocation === "string" ? { googleLocation: input.settings.googleLocation } : {}),
        ...(typeof input.settings.googleLocationTitle === "string" ? { googleLocationTitle: input.settings.googleLocationTitle } : {}),
        ...(typeof input.settings.googleLastSync === "string" ? { googleLastSync: input.settings.googleLastSync } : {}),
        ...(Number.isInteger(input.settings.googleSyncMinutes) ? { googleSyncMinutes: input.settings.googleSyncMinutes } : {}),
        ...(replaceDefaultPlaylist === true
          ? defaultPlaylistSettings(input.settings.defaultPlaylist, input.settings.defaultPlaylistUri)
          : { defaultPlaylist: current.settings.defaultPlaylist, defaultPlaylistUri: current.settings.defaultPlaylistUri }),
        ...(input.settings.timezone !== undefined ? { timezone: input.settings.timezone } : {}),
        pharmacyName: current.settings.pharmacyName || "TWC Stafford",
        pharmacyLogo: current.settings.pharmacyLogo || "",
        pharmacyIcon: current.settings.pharmacyIcon || "",
      },
      schedules: input.schedules.map(({ id, name, days, dates, date, repeat, googleSourceId, start, end, playlistId, playlistName, enabled, quiet }: any) =>
        ({ id, name, days, ...(dates ? { dates } : {}), ...(date ? { date } : {}), ...(repeat ? { repeat } : {}), ...(googleSourceId ? { googleSourceId } : {}), start, end, ...(playlistId !== undefined ? { playlistId } : {}), ...(playlistName !== undefined ? { playlistName } : {}), enabled, quiet })),
      exceptions: input.exceptions.map(({ date, type, playlistId, playlistName, label, scheduleId, googleSourceId }: any) =>
        ({ date, type, ...(playlistId !== undefined ? { playlistId } : {}), ...(playlistName !== undefined ? { playlistName } : {}), ...(label !== undefined ? { label } : {}), ...(scheduleId ? { scheduleId } : {}), ...(googleSourceId ? { googleSourceId } : {}) })),
      playlists,
      logs: current.logs,
      announcements: Array.isArray(input.announcements) ? input.announcements.filter((a: any) => a && typeof a.id === "string" && typeof a.name === "string" && a.name.length <= 500 && typeof a.file === "string" && typeof a.enabled === "boolean").map((a: any) => ({ id: a.id, name: a.name, file: a.file, enabled: a.enabled, ...(Number.isInteger(a.volume) && a.volume >= 0 && a.volume <= 100 ? { volume: a.volume } : {}) })) : current.announcements,
      announcementSchedules: Array.isArray(input.announcementSchedules) ? input.announcementSchedules.filter((s: any) => validAnnouncementSchedule(s, ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"])) : current.announcementSchedules,
      advertisements: Array.isArray(input.advertisements) ? input.advertisements.filter((a: any) => a && typeof a.id === "string" && /^[\w-]{36}$/.test(a.id) && typeof a.name === "string" && a.name.trim().length > 0 && a.name.length <= 500 && (a.description === undefined || (typeof a.description === "string" && a.description.length <= 2000)) && /^[\w-]{36}\.(mp3|wav)$/.test(a.file) && typeof a.enabled === "boolean").map((a: any) => ({ id: a.id, name: a.name.trim(), ...(typeof a.description === "string" ? { description: a.description } : {}), file: a.file, enabled: a.enabled, ...(Number.isInteger(a.volume) && a.volume >= 0 && a.volume <= 100 ? { volume: a.volume } : {}) })) : current.advertisements,
      advertisementSchedules: Array.isArray(input.advertisementSchedules) ? input.advertisementSchedules.map(normalizeAdvertisementSchedule).filter(Boolean) : current.advertisementSchedules,
    });
  });
  try {
    syncWindowsLoginItem(input.settings.startWithWindows === true);
  } catch (error) {
    void addLog("warn", `Could not update Windows startup registration: ${String(error)}`).catch(() => undefined);
  }
  void scheduleCoordinator?.tick("poll");
  return true;
});
const audioDirectory = (kind: "announcements" | "advertisements") => path.join(app.getPath("userData"), kind);
async function importAudioFiles(kind: "announcements" | "advertisements") {
  const pick = await dialog.showOpenDialog(win, { properties: ["openFile", "multiSelections"], filters: [{ name: "Audio", extensions: ["mp3", "wav"] }] });
  if (pick.canceled) return [];
  await fs.mkdir(audioDirectory(kind), { recursive: true });
  const added = [];
  for (const source of pick.filePaths) {
    const ext = path.extname(source).toLowerCase();
    if (![".mp3", ".wav"].includes(ext)) continue;
    const stat = await fs.stat(source);
    if (!stat.isFile() || stat.size > 100 * 1024 * 1024) continue;
    const id = crypto.randomUUID();
    const filename = `${id}${ext}`;
    await fs.copyFile(source, path.join(audioDirectory(kind), filename), fs.constants.COPYFILE_EXCL);
    added.push({ id, name: path.basename(source), ...(kind === "advertisements" ? { description: "" } : {}), file: filename, enabled: true });
  }
  return added;
}
async function clientAudioPath(kind: AudioKind, filename: string) {
  const directory = path.join(await fs.realpath(app.getPath("userData")), kind);
  if (await fs.realpath(directory) !== directory) throw new Error("Invalid audio directory.");
  const file = path.join(directory, filename);
  if (await fs.realpath(file) !== file) throw new Error("Invalid audio file location.");
  return file;
}
async function readClientAudio(kind: AudioKind, id: string) {
  const item = await findClientAudio(kind, id);
  const file = await clientAudioPath(kind, item.file);
  const handle = await fs.open(file, "r");
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size < 1 || info.size > audioLimit) throw new Error("Invalid audio file.");
    const bytes = Buffer.alloc(info.size);
    let received = 0;
    while (received < bytes.length) {
      const { bytesRead } = await handle.read(bytes, received, bytes.length - received, received);
      if (!bytesRead) throw new Error("Audio file changed while reading.");
      received += bytesRead;
    }
    return { bytes, mime: item.file.endsWith(".wav") ? "audio/wav" : "audio/mpeg" };
  } finally {
    await handle.close();
  }
}
async function findClientAudio(kind: AudioKind, id: string) {
  const store = await readStore();
  const item = store[kind].find((audio: any) => audio.id === id && audio.enabled === true);
  if (!item || typeof item.file !== "string" || !/^[\w-]{36}\.(?:mp3|wav)$/.test(item.file))
    throw new Error("Select an enabled announcement or advertisement.");
  return item;
}

ipcMain.handle("client-sync:assignment", (event, target: unknown) => {
  assertTrustedSender(event);
  if (typeof target !== "string" || !/^[a-f0-9]{64}$/.test(target)) throw new Error("Invalid Client.");
  return clientSync.assignment(target);
});
ipcMain.handle("client-sync:assign", async (event, target: unknown, input: unknown) => {
  assertTrustedSender(event);
  if (typeof target !== "string" || !clientAudio.list().some(device => device.id === target) || !isRecord(input))
    throw new Error("Select a registered Client.");
  const store = await readStore();
  const valid = (ids: unknown, schedules: any[]): ids is string[] =>
    Array.isArray(ids) && ids.length <= 500 && ids.every(id => typeof id === "string" && schedules.some(item => item.id === id));
  if (!valid(input.announcements, store.announcementSchedules) || !valid(input.advertisements, store.advertisementSchedules))
    throw new Error("Assignments contain an unknown schedule.");
  const assignment: Assignment = { announcements: [...new Set(input.announcements)], advertisements: [...new Set(input.advertisements)] };
  await clientSync.setAssignment(target, assignment);
  return assignment;
});

ipcMain.handle("client-audio:list", event => {
  assertTrustedSender(event);
  return clientAudio.list();
});
async function readAudioFile(kind: "announcements" | "advertisements", id: string) {
  const diagnostic = async (level: "info" | "warn" | "error", message: string) => {
    if (kind === "advertisements") await addLog(level, `Advertisement audio: ${message}`).catch(() => undefined);
  };
  try {
    if (typeof id !== "string" || !/^[\w-]{36}$/.test(id)) throw new Error("Invalid advertisement ID.");
    const store = await readStore();
    const item = store[kind].find((a: any) => a.id === id);
    if (!item) throw new Error(kind === "advertisements" ? "Advertisement record was not found." : "Announcement record was not found.");
    if (!/^[\w-]{36}\.(mp3|wav)$/.test(item.file)) throw new Error("Audio filename is missing or invalid.");
    const filePath = path.join(audioDirectory(kind), item.file);
    const stat = await fs.stat(filePath);
    if (!stat.isFile() || stat.size === 0 || stat.size > 100 * 1024 * 1024) throw new Error("Audio file is empty, oversized, or not a regular file.");
    const data = await fs.readFile(filePath);
    await diagnostic("info", `file resolved; category=${kind}; filename=${item.file}; exists=true; bytes=${data.length}`);
    return `data:${item.file.endsWith(".wav") ? "audio/wav" : "audio/mpeg"};base64,${data.toString("base64")}`;
  } catch (error) {
    await diagnostic("error", `load failed; category=${kind}; ${String(error)}`);
    throw error;
  }
}
function publishAnnouncementStatus(status: AnnouncementServiceStatus) {
  if (win && !win.isDestroyed()) win.webContents.send("announcements:status", status);
  publishAudioActivity();
}
function audioActivity() {
  const local = rendererAudio.status(announcementService?.status());
  const remote = clientSpotify.activity();
  return { announcement: local.announcement || remote.announcement, advertisement: local.advertisement || remote.advertisement,
    blocked: local.blocked || remote.blocked };
}
function assertSpotifyControlsAvailable() {
  if (audioActivity().blocked || announcementService?.status().busy)
    throw new Error("Spotify controls are temporarily disabled while an announcement or advertisement is playing.");
}
function publishAudioActivity() {
  const status = audioActivity();
  if (win && !win.isDestroyed() && !win.webContents.isDestroyed())
    win.webContents.send("audio:activity", status);
  if (!shutdownLogging && quietResumePending && !status.blocked && !announcementService?.status().busy) {
    quietResumePending = false;
    audioResumePending = false;
    void restoreQuietSnapshot().catch(() => {});
  } else if (!shutdownLogging && audioResumePending && !clientSpotify.ownsResume() && !status.blocked && !announcementService?.status().busy) {
    audioResumePending = false;
    void resumeSpotifyForAnnouncement().catch(error =>
      addLog("error", `Spotify could not resume after audio playback: ${redactSecrets(error)}`),
    );
  }
}
ipcMain.handle("audio:activity", event => {
  assertTrustedSender(event);
  return audioActivity();
});
ipcMain.handle("lan-remote:installer", async event => {
  assertTrustedSender(event);
  remoteInstaller = await findRemoteInstaller();
  return remoteInstaller;
});
ipcMain.handle("lan-remote:status", event => {
  assertTrustedSender(event);
  return lanRemote.status();
});
ipcMain.handle("system-audio:status", event => {
  assertTrustedSender(event);
  return systemAudioStatus();
});
ipcMain.handle("system-audio:open-volume-mixer", async event => {
  assertTrustedSender(event);
  if (process.platform !== "win32") return false;
  await shell.openExternal("ms-settings:apps-volume");
  return true;
});
ipcMain.handle("system-audio:configure", async (event, enabled: unknown, targets: unknown) => {
  assertTrustedSender(event);
  if (typeof enabled !== "boolean" || !Array.isArray(targets) || targets.length > 64 ||
      !targets.every(id => typeof id === "string" && /^[a-f0-9]{64}$/.test(id)))
    throw new Error("Invalid system audio settings.");
  return withStoreMutation(async () => {
    if (shutdownLogging || !systemAudioReady) throw new Error("System Audio settings are unavailable.");
    await saveSystemAudioPreference(enabled, await pairedSystemAudioTargets(targets));
    return systemAudioStatus();
  });
});
ipcMain.handle("lan-remote:copy-address", event => {
  assertTrustedSender(event);
  const { url } = lanRemote.status();
  if (!url) return false;
  clipboard.writeText(url);
  return true;
});
ipcMain.handle("lan-remote:rotate-access-code", event => {
  assertTrustedSender(event);
  lanRemote.rotateAccessCode();
  return lanRemote.status();
});
async function restorationEligibility(deviceId: string): Promise<RestorationEligibility | null> {
  if (!schedulerCertificates.status().ready || await lanPairings.enrolledDevice(deviceId)) return null;
  const certificates = schedulerCertificates.certificateMetadata(deviceId);
  if (!certificates.length) return await lanPairings.hasRevokedLegacyPairing(deviceId) ? { kind: "legacy" } : null;
  if (certificates.some(item => item.status === "active")) return null;
  const fingerprint = await bootstrapActivation.lastActivatedFingerprint(deviceId);
  if (!fingerprint || !certificates.some(item => item.fingerprint === fingerprint && item.status === "revoked")) return null;
  for (const item of certificates) {
    if (item.enrollmentRequestId && await lanPairings.hasEnrollmentAuthorizationRecord(item.enrollmentRequestId, deviceId)) return { kind: "secure", fingerprint };
  }
  return null;
}

ipcMain.handle("lan-remote:clients", async event => {
  assertTrustedSender(event);
  const management = await lanPairings.management(lanRemote.status().online);
  const journal = await deviceRevocations.snapshot();
  return { ...management, clients: management.clients.map(client => ({ ...client,
    certificate: schedulerCertificates.certificateMetadata(client.id).at(-1) || null })),
    enrollmentRequests: await bootstrapEnrollments.pending(),
    revocations: await Promise.all(journal.records.map(async ({ operationId, deviceId, kind, state, createdAt, committedAt, restoration }) => ({
      operationId, deviceId, kind, state, createdAt, committedAt,
      canRestore: deviceRevocations.canRestore(journal, operationId) && !!await restorationEligibility(deviceId),
      restoration: restoration ? { requestedAt: restoration.requestedAt, completedAt: restoration.completedAt,
        superseded: journal.records.filter(item => item.deviceId === deviceId).at(-1)?.operationId !== operationId } : null,
    }))) };
});
ipcMain.handle("lan-bootstrap:decide", async (event, id, approve) => {
  assertTrustedSender(event);
  if (typeof id !== "string" || !/^[a-f0-9]{32}$/.test(id) || typeof approve !== "boolean") return false;
  return bootstrapEnrollments.decide(id, approve);
});
ipcMain.handle("cert-enrollment:export-trust", async event => {
  assertTrustedSender(event);
  const status = schedulerCertificates.status();
  if (!status.ready || !status.caCertificatePem) throw new Error("Scheduler certificate identity is unavailable.");
  const remote = lanRemote.status();
  const data = { format: "twc-scheduler-trust", version: 1, address: remote.url, caCertificatePem: status.caCertificatePem,
    fingerprint: certificateFingerprint(status.caCertificatePem) };
  const result = await dialog.showSaveDialog(win, { title: "Export Scheduler trust information", defaultPath: "twc-scheduler-trust.json", filters: [{ name: "TWC trust information", extensions: ["json"] }] });
  if (result.canceled || !result.filePath) return false;
  await fs.writeFile(result.filePath, JSON.stringify(data, null, 2), { flag: "wx", mode: 0o600 });
  return true;
});
ipcMain.handle("cert-enrollment:status", event => {
  assertTrustedSender(event);
  const status = schedulerCertificates.status();
  return { ready: status.ready, recoveryRequired: status.recoveryRequired, fingerprint: status.caCertificatePem ? certificateFingerprint(status.caCertificatePem) : null };
});
ipcMain.handle("cert-enrollment:import-csr", async event => {
  assertTrustedSender(event);
  const selected = await dialog.showOpenDialog(win, { title: "Import Client certificate request", properties: ["openFile"], filters: [{ name: "TWC Client request", extensions: ["json"] }] });
  if (selected.canceled || !selected.filePaths[0]) return { cancelled: true };
  const raw = await fs.readFile(selected.filePaths[0]);
  if (raw.length > 96 * 1024) throw new Error("The certificate request file is too large.");
  let input: any;
  try { input = JSON.parse(raw.toString("utf8")); } catch { throw new Error("The certificate request file is invalid."); }
  const schedulerCa = schedulerCertificates.status().caCertificatePem;
  if (!schedulerCa || input?.format !== "twc-client-csr" || input.version !== 1 || input.schedulerFingerprint !== certificateFingerprint(schedulerCa) || typeof input.deviceId !== "string" || !/^[a-f0-9]{64}$/.test(input.deviceId) ||
      typeof input.csrPem !== "string" || input.csrPem.length > 64 * 1024 || typeof input.clientName !== "string") throw new Error("The certificate request file has an unsupported format.");
  const paired = await lanPairings.enrolledDevice(input.deviceId);
  if (!paired) throw new Error("This device is not an active paired Client. Existing pairing records are preserved.");
  if (schedulerCertificates.certificateMetadata(input.deviceId).some(item => ["pending", "active"].includes(item.status))) throw new Error("This device already has a pending or active certificate.");
  const approval = await dialog.showMessageBox(win, { type: "question", buttons: ["Approve and Issue", "Cancel"], defaultId: 1, cancelId: 1,
    title: "Approve Client certificate", message: `Issue a certificate for ${paired.name}?`, detail: `Paired device ID: ${paired.id}\nCSR label: ${input.clientName}\n\nContinue only after confirming the Client identity with the administrator.` });
  if (approval.response !== 0) return { cancelled: true };
  const result = await dialog.showSaveDialog(win, { title: "Export issued Client certificate", defaultPath: `${paired.name.replace(/[^A-Za-z0-9_-]/g, "_")}-certificate.json`, filters: [{ name: "TWC Client certificate", extensions: ["json"] }] });
  if (result.canceled || !result.filePath) return { cancelled: true };
  const issued = await schedulerCertificates.issueClientCertificate(input.deviceId, input.csrPem);
  const status = schedulerCertificates.status();
  const output = { format: "twc-client-certificate", version: 1, deviceId: input.deviceId, certificatePem: issued.certificatePem,
    caCertificatePem: status.caCertificatePem, fingerprint: issued.fingerprint };
  await fs.writeFile(result.filePath, JSON.stringify(output, null, 2), { flag: "wx", mode: 0o600 });
  await schedulerCertificates.activateClientCertificate(input.deviceId, issued.fingerprint);
  return { cancelled: false, name: paired.name, fingerprint: issued.fingerprint, status: "active" };
});
ipcMain.handle("lan-remote:decide-pairing", (event, id, approve) => {
  assertTrustedSender(event);
  if (typeof id !== "string" || !/^[a-f0-9]{32}$/.test(id) || typeof approve !== "boolean") return false;
  return lanPairings.decide(id, approve);
});
ipcMain.handle("lan-remote:revoke-client", async (event, id) => {
  assertTrustedSender(event);
  if (typeof id !== "string" || !/^[a-f0-9]{64}$/.test(id)) throw new Error("Invalid Client.");
  const { clients } = await lanPairings.management(lanRemote.status().online);
  const client = clients.find(item => item.id === id);
  const known = !!client || await lanPairings.hasDevice(id);
  const certificates = schedulerCertificates.certificateMetadata(id);
  const assignment = await clientSync.assignment(id);
  const store = await readStore();
  const audioTargets = systemAudio.status().targets.includes(id) ? "System audio: selected target" : "System audio: not selected";
  const announcements = assignment.announcements.map(key => store.announcementSchedules.find(item => item.id === key)?.name || key).join(", ") || "None";
  const advertisements = assignment.advertisements.map(key => store.advertisementSchedules.find(item => item.id === key)?.name || key).join(", ") || "None";
  const answer = await dialog.showMessageBox(win, { type: "warning", buttons: [known ? "Revoke Client" : "Decommission Device ID", "Cancel"], defaultId: 1, cancelId: 1,
    title: "Review Client identity", message: client ? `Revoke ${client.name}?` : known ? "Durably revoke this inactive Client?" : "Decommission this unknown Device ID on this Scheduler?",
    detail: `${known ? "" : "This Device ID is absent from the pairing registry. Confirm that this is the original Scheduler and verify any other Scheduler that could still authorize this identity. This confirmation only blocks the ID on this Scheduler.\n\n"}Device ID: ${id}\nCertificates: ${certificates.length ? certificates.map(item => item.status).join(", ") : "None"}\nPairing authorization: ${client ? "Active" : "Inactive"}\nLast connection: ${client?.lastSeen ? new Date(client.lastSeen).toLocaleString() : "Unknown"}\n${audioTargets}\nAnnouncement assignments: ${announcements}\nAdvertisement assignments: ${advertisements}\n\nThe Scheduler will durably revoke all credentials and disconnect this Client. Existing assignments remain attached for review.` });
  if (answer.response !== 0) return { cancelled: true };
  return withStoreMutation(() => deviceRevocations.revokeByAdmin(id, known ? undefined : "decommissioned"));
});
ipcMain.handle("lan-remote:unrevoke-client", async (event, operationId) => {
  assertTrustedSender(event);
  if (typeof operationId !== "string" || !/^[a-f0-9]{32}$/.test(operationId)) throw new Error("Invalid revocation record.");
  const journal = await deviceRevocations.snapshot();
  const record = journal.records.find(item => item.operationId === operationId);
  if (!record || !deviceRevocations.canRestore(journal, operationId) || !await restorationEligibility(record.deviceId))
    throw new Error("This revocation is not eligible for restoration.");
  const answer = await dialog.showMessageBox(win, {
    type: "warning", buttons: ["Authorize Secure Restoration", "Cancel"], defaultId: 1, cancelId: 1,
    title: "Unrevoke Client", message: "Authorize secure restoration for this Client?",
    detail: `Device ID: ${record.deviceId}\n\nConfirm only if the prior revocation was reversible and the original Client and private key are still trusted. Keep compromised or permanently decommissioned devices revoked.\n\nThis confirmation authorizes the original Client to recover secure credentials. Access stays blocked until the Client activates its new certificate and pairing token.`,
  });
  if (answer.response !== 0) return { cancelled: true };
  return withStoreMutation(async () => {
    await deviceRevocations.authorizeRestoration(operationId, restorationEligibility);
    return { cancelled: false };
  });
});
ipcMain.handle("lan-remote:revoke-pairings", async event => {
  assertTrustedSender(event);
  await withStoreMutation(async () => {
    lanRemote.rotateAccessCode();
    const { clients } = await lanPairings.management(false);
    for (const client of clients) await deviceRevocations.revokeByAdmin(client.id);
    await lanPairings.revokeAll();
  });
});
ipcMain.handle("advertisements:dispatch", async (event, scheduleId: string, id: string, at: number) => {
  assertTrustedSender(event);
  if (!audioId(scheduleId) || !audioId(id) || !Number.isSafeInteger(at) || at % 60_000 !== 0 || at > Date.now() || Date.now() - at >= 60_000)
    throw new Error("Invalid scheduled advertisement occurrence.");
  const store = await readStore();
  if (!store.advertisementSchedules.some(schedule => schedule.id === scheduleId && schedule.enabled && schedule.advertisementIds.includes(id)))
    throw new Error("The scheduled advertisement is no longer enabled.");
  if (shutdownLogging || store.settings.schedulerEnabled !== true || clientBlocked(store, at, at + 60_000).length) return;
  const audio = await findClientAudio("advertisements", id);
  for (const [key, claimedAt] of claimedAdvertisements) if (Date.now() - claimedAt >= 60_000) claimedAdvertisements.delete(key);
  const key = scheduleId + ":" + at;
  if (claimedAdvertisements.has(key) || Date.now() - at >= 60_000) return;
  claimedAdvertisements.set(key, at);
  await playScheduledAudio("advertisements", scheduleId, id, audio.volume ?? 100, at);
  await addLog("info", `Scheduled advertisement completed locally: ${audio.name || id} (${key}).`);
});
ipcMain.handle("lan-remote:random-advertisement-times", (event, entries) => {
  assertTrustedSender(event);
  if (!Array.isArray(entries) || entries.length > 1000) return;
  randomAdvertisementTimes.clear();
  nextAdvertisementIds.clear();
  for (const entry of entries) {
    if (!Array.isArray(entry) || !audioId(entry[0])) continue;
    if (Number.isSafeInteger(entry[1]) && entry[1] > 0) randomAdvertisementTimes.set(entry[0], entry[1]);
    if (audioId(entry[2])) nextAdvertisementIds.set(entry[0], entry[2]);
  }
});
ipcMain.handle("lan-remote:configure", async (event, enabled) => {
  assertTrustedSender(event);
  if (enabled && !deviceIdentityMigrationReady) throw new Error("LAN access is disabled because Client identity records need migration review.");
  if (typeof enabled !== "boolean") throw new Error("Invalid LAN remote access preference.");
  return withStoreMutation(async () => {
    if (shutdownLogging) throw new Error("The application is shutting down.");
    const preference = lanRemotePreference();
    let previous = "disabled";
    try { previous = (await fs.readFile(preference, "utf8")) === "enabled" ? "enabled" : "disabled"; startupLog("[remote-access] preference read: success."); }
    catch (error: any) {
      if (error?.code !== "ENOENT") { startupLog(`[remote-access] preference read: failed: ${remoteErrorText(error)}`); throw new Error(`Remote Access preference read failed: ${remoteErrorText(error)}`); }
      startupLog("[remote-access] preference read: no saved preference; defaulting to disabled.");
    }
    try {
      await fs.mkdir(path.dirname(preference), { recursive: true });
      await fs.writeFile(preference + ".tmp", enabled ? "enabled" : "disabled");
      await fs.rename(preference + ".tmp", preference);
      startupLog(`[remote-access] preference write: success (${enabled ? "enabled" : "disabled"}).`);
    } catch (error) {
      startupLog(`[remote-access] preference write: failed: ${remoteErrorText(error)}`);
      await fs.unlink(preference + ".tmp").catch(() => undefined);
      throw new Error(`Remote Access preference write failed: ${remoteErrorText(error)}`);
    }
    try {
      const verified = await fs.readFile(preference, "utf8");
      startupLog(`[remote-access] preference verification: ${verified === (enabled ? "enabled" : "disabled") ? "success" : "failed"}.`);
      if (verified !== (enabled ? "enabled" : "disabled")) throw new Error("Saved preference did not match the requested value.");
    } catch (error) {
      startupLog(`[remote-access] preference verification: failed: ${remoteErrorText(error)}`);
      await fs.writeFile(preference, previous).catch(() => undefined);
      throw new Error(`Remote Access preference verification failed: ${remoteErrorText(error)}`);
    }
    try {
      await lanRemote.configure(enabled);
      if (enabled) assertRemoteListenersReady(lanRemote.status());
      else startupLog("[remote-access] listeners stopped: ports 38945, 38944, 38942.");
      startupLog(`[remote-access] overall initialization: ${enabled ? "ready" : "disabled"}.`);
      return lanRemote.status();
    } catch (error) {
      const failure = `Remote Access listener startup failed: ${remoteErrorText(error)}`;
      startupLog(`[remote-access] overall initialization: failed: ${remoteErrorText(error)}; restoring ${previous} state.`);
      await lanRemote.configure(previous === "enabled").catch(restoreError => startupLog(`[remote-access] listener rollback failed: ${remoteErrorText(restoreError)}`));
      await fs.writeFile(preference, previous).catch(restoreError => startupLog(`[remote-access] preference rollback failed: ${remoteErrorText(restoreError)}`));
      throw new Error(failure);
    }
  });
});
ipcMain.handle("audio:renderer-activity", (event, kind, generation, active, resumeOnExit) => {
  assertTrustedSender(event);
  if ((kind !== "announcement" && kind !== "advertisement") || !Number.isSafeInteger(generation) || generation < 1 || typeof active !== "boolean" || typeof resumeOnExit !== "boolean")
    throw new Error("Invalid audio activity.");
  if (active) {
    if (spotifyCommandInFlight) throw new Error("Wait for the Spotify playback command to finish before starting audio.");
    rendererAudio.start(kind, generation, resumeOnExit);
  } else {
    rendererAudio.finish(kind, generation);
  }
  publishAudioActivity();
});
ipcMain.handle("audio:resume-spotify", async event => {
  assertTrustedSender(event);
  if (audioActivity().blocked || announcementService?.status().busy) {
    audioResumePending = true;
    return;
  }
  await resumeSpotifyForAnnouncement();
});
async function deleteAudioFile(kind: "announcements" | "advertisements", id: string) {
  if (typeof id !== "string" || !/^[\w-]{36}$/.test(id)) throw new Error("Invalid announcement.");
  const store = await readStore(); const item = store[kind].find((a: any) => a.id === id);
  if (item && /^[\w-]{36}\.(mp3|wav)$/.test(item.file)) await fs.unlink(path.join(audioDirectory(kind), item.file)).catch((e: any) => { if (e.code !== "ENOENT") throw e; });
  return true;
}
ipcMain.handle("announcements:import", async (event) => { assertTrustedSender(event); return importAudioFiles("announcements"); });
ipcMain.handle("announcements:status", (event) => { assertTrustedSender(event); return announcementService?.status() || { running: false, busy: false, active: null, last: null, error: null }; });
ipcMain.handle("announcements:audio", async (event, id: string) => { assertTrustedSender(event); return readAudioFile("announcements", id); });
ipcMain.handle("announcements:delete-file", async (event, id: string) => { assertTrustedSender(event); return deleteAudioFile("announcements", id); });
ipcMain.handle("advertisements:import", async (event) => { assertTrustedSender(event); return importAudioFiles("advertisements"); });
ipcMain.handle("advertisements:audio", async (event, id: string) => { assertTrustedSender(event); return readAudioFile("advertisements", id); });
ipcMain.handle("advertisements:delete-file", async (event, id: string) => { assertTrustedSender(event); return deleteAudioFile("advertisements", id); });
ipcMain.handle("log:add", async (event, input) => {
  assertTrustedSender(event);
  if (
    !input ||
    typeof input.message !== "string" ||
    input.message.length > 500 ||
    !["info", "warn", "error"].includes(input.level)
  )
    throw new Error("Invalid log entry.");
  await addLog(input.level, input.message);
  return true;
});
ipcMain.handle("logs:load", (event) => {
  assertTrustedSender(event);
  return readStore().then((s) => s.logs);
});
ipcMain.handle("logs:clear", async (event) => {
  assertTrustedSender(event);
  await withStoreMutation(async () => {
    const s = await readStore();
    s.logs = [];
    await writeStore(s);
  });
  return true;
});
ipcMain.handle("scheduler:status", async (event) => {
  assertTrustedSender(event);
  const data = await readStore();
  return {
    quiet:
      data.settings.schedulerEnabled === true &&
      activeQuietSchedules(data.schedules as any, new Date()).length > 0,
    localTimeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
  };
});
ipcMain.handle("scheduler:today-playlist", async event => {
  assertTrustedSender(event);
  await storeMutation;
  const store = await readStore();
  return remoteScheduleSummary({
    settings: store.settings,
    schedules: store.schedules as Parameters<typeof remoteScheduleSummary>[0]["schedules"],
    exceptions: store.exceptions as Parameters<typeof remoteScheduleSummary>[0]["exceptions"],
    playlists: store.playlists as Parameters<typeof remoteScheduleSummary>[0]["playlists"],
  }).todayPlaylist;
});
ipcMain.handle("device:info", (event) => {
  assertTrustedSender(event);
  return playbackDeviceInfo();
});
ipcMain.handle("spotify:open-desktop", async (event) => {
  assertTrustedSender(event);
  assertSpotifyControlsAvailable();
  return openSpotifyDesktop();
});
ipcMain.handle("window:action", (event, action) => {
  assertTrustedSender(event);
  if (!["minimize", "maximize", "close"].includes(action))
    throw new Error("Invalid window action.");
  const target = BrowserWindow.fromWebContents(event.sender);
  if (!target) return;
  if (action === "minimize") target.minimize();
  else if (action === "maximize")
    target.isMaximized() ? target.unmaximize() : target.maximize();
  else target.close();
});
ipcMain.handle("spotify:status", async (event) => {
  assertTrustedSender(event);
  const profile = await spotifyStatus();
  const health = spotifyHealth;
  if (profile.connected) {
    return { ...profile, state: health.connected ? health.state : "connected", recoveryMessage: health.connected ? health.message : undefined };
  }
  if (profile.expired) return { ...profile, state: "authentication-required" };
  if ((await readToken())?.access_token) {
    if (health.connected) return { ...profile, connected: true, state: health.state, recoveryMessage: health.message };
    const failure = classifySpotifyHealth({ authenticated: true, error: profile.message });
    return { ...profile, state: failure.state, recoveryMessage: failure.message };
  }
  return { ...profile, state: health.connected ? "disconnected" : health.state, recoveryMessage: health.connected ? undefined : health.message };
});
ipcMain.handle("spotify:disconnect", async (event) => {
  assertTrustedSender(event);
  if (spotifyAuthorization) throw new Error("Finish or cancel Spotify authorization first.");
  spotifyCredentialRevision++;
  await spotifyRefreshInFlight?.catch(() => {});
  await deleteToken();
  observedPlayback = null;
  publishSpotifyHealth(classifySpotifyHealth({ authenticated: false }));
  await addLog("info", "Spotify disconnected.");
  return { connected: false, message: "Spotify disconnected." };
});
let spotifyAuthorization: AbortController | undefined;
ipcMain.handle("spotify:cancel-connect", event => {
  assertTrustedSender(event);
  spotifyAuthorization?.abort();
});
ipcMain.handle("spotify:connect", async (event, configuredClientId?: unknown) => {
  assertTrustedSender(event);
  if (spotifyAuthorization) throw new Error("Spotify authorization is already in progress.");
  if (!secureStorageAvailable()) throw new Error("Windows secure storage is unavailable. Spotify credentials cannot be saved.");
  const authorization = new AbortController();
  spotifyAuthorization = authorization;
  try {
    const clientId = typeof configuredClientId === "string" ? configuredClientId.trim() : String((await readStore()).settings.spotifyClientId || "").trim();
    const stage = (value: string) => { if (!event.sender.isDestroyed()) event.sender.send("spotify:authorization-stage", value); };
    const token = await authorizeSpotify({ clientId, openBrowser: url => shell.openExternal(url), signal: authorization.signal, onStage: stage, fetcher: fetch });
    const response = await fetch("https://api.spotify.com/v1/me", {
      headers: { Authorization: "Bearer " + token.access_token },
      signal: AbortSignal.any([authorization.signal, AbortSignal.timeout(15_000)]),
    });
    const profile = spotifyProfile(await readSpotifyResponse(response));
    await spotifyRefreshInFlight?.catch(() => {});
    authorization.signal.throwIfAborted();
    spotifyCredentialRevision++;
    await writeToken({ ...token, scope: typeof token.scope === "string" ? token.scope : "",
      client_id: clientId, authorized_at: Date.now(), expires_at: Date.now() + token.expires_in * 1000 });
    observedPlayback = null;
    await addLog("info", "Spotify authorization verified.").catch(() => {});
    void spotifyMonitorTick();
    return profile;
  } catch (error) {
    const message = authorization.signal.aborted ? "Spotify authorization canceled. Try again when ready." : redactSecrets(error).replace(/^Error: /, "");
    await addLog("warn", "Spotify authorization did not complete: " + message).catch(() => {});
    throw new Error(message);
  } finally {
    spotifyAuthorization = undefined;
  }
});
ipcMain.handle("google:status", (event) => { assertTrustedSender(event); return googleToken().then(t => ({ connected: !!t?.refresh_token, message: t ? "Google account connected." : "Not connected. Configure an OAuth client ID and Google Business Profile API access." })); });
ipcMain.handle("google:disconnect", async (event) => { assertTrustedSender(event); await fs.unlink(googleTokenFile()).catch(() => undefined); return { connected: false, message: "Google account disconnected." }; });
ipcMain.handle("google:import-desktop-client", async (event) => {
  assertTrustedSender(event);
  if (!secureStorageAvailable()) throw new Error("Secure system credential storage is unavailable. The OAuth client file cannot be stored safely.");
  const picked = await dialog.showOpenDialog(win, { properties: ["openFile"], filters: [{ name: "Google OAuth client JSON", extensions: ["json"] }] });
  if (picked.canceled || !picked.filePaths[0]) return { imported: false };
  const raw = await fs.readFile(picked.filePaths[0], "utf8");
  if (raw.length > 65536) throw new Error("Google OAuth client JSON file is too large.");
  let parsed: any;
  try { parsed = JSON.parse(raw); } catch { throw new Error("The selected Google OAuth client file is not valid JSON."); }
  const desktop = parsed?.installed;
  if (!desktop || typeof desktop.client_id !== "string" || typeof desktop.client_secret !== "string" || !desktop.client_secret)
    throw new Error("Select the downloaded OAuth client JSON for a Desktop app (the file should contain an installed client). Web client files are not accepted.");
  const { settings } = await readStore();
  if (desktop.client_id !== String(settings.googleClientId || "").trim()) throw new Error("The selected Desktop OAuth file does not match the Client ID currently configured in Settings.");
  const encrypted = safeStorage.encryptString(JSON.stringify({ client_id: desktop.client_id, client_secret: desktop.client_secret }));
  const target = googleClientCredentialFile(), temp = `${target}.${process.pid}.tmp`;
  await fs.writeFile(temp, encrypted, { mode: 0o600, flag: "w" }); await fs.rename(temp, target);
  return { imported: true };
});
ipcMain.handle("google:connect", async (event) => {
  assertTrustedSender(event);
  const { settings } = await readStore(); const clientId = String(settings.googleClientId || "").trim();
  if (!clientId) throw new Error("Add a Google OAuth Client ID in Settings first. Use an OAuth client for a Desktop app; no client secret is used.");
  if (!secureStorageAvailable()) throw new Error("Secure system credential storage is unavailable. Google tokens cannot be stored safely on this system.");
  const state = crypto.randomBytes(24).toString("hex"), verifier = crypto.randomBytes(48).toString("base64url"), challenge = createGoogleCodeChallenge(verifier), server = http.createServer();
  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  const address = server.address(); if (!address || typeof address === "string") throw new Error("Could not start Google OAuth callback.");
  // Google Desktop OAuth uses the loopback IP and ephemeral port as the entire
  // redirect URI. Keep this exact value for both authorization and token exchange.
  const redirect = `http://127.0.0.1:${address.port}`;
  let authorizationTimeout: NodeJS.Timeout | undefined;
  const callback = new Promise<string>((resolve, reject) => {
    authorizationTimeout = setTimeout(() => { server.close(); reject(new Error("Google authorization timed out.")); }, 180000);
    let handled = false;
    server.on("request", (req, res) => {
      if (handled) { res.writeHead(409).end("This Google authorization response was already handled."); return; }
      if (req.method !== "GET" || req.headers.host !== `127.0.0.1:${address.port}`) { res.writeHead(400).end("Invalid local OAuth callback."); return; }
      try {
        const result = validateGoogleOAuthCallback(new URL(req.url || "/", redirect).toString(), redirect, state);
        handled = true;
        res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8", "Content-Security-Policy": "default-src 'none'" }).end("Google authorization received. You may close this tab and return to the app.");
        if (authorizationTimeout) clearTimeout(authorizationTimeout); server.close(); resolve(result.code);
      } catch (error) {
        // A valid OAuth denial is terminal too; invalid local requests do not
        // consume the authorization attempt.
        if (/authorization was canceled|authorization failed/.test(String(error))) {
          handled = true; res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8", "Content-Security-Policy": "default-src 'none'" }).end("Google authorization was not granted. Return to the app.");
          if (authorizationTimeout) clearTimeout(authorizationTimeout); server.close(); reject(error); return;
        }
        res.writeHead(400).end("Google authorization failed. Return to the app for details.");
      }
    });
  });
  try {
    const auth = new URL("https://accounts.google.com/o/oauth2/v2/auth"); Object.entries({ client_id: clientId, redirect_uri: redirect, response_type: "code", scope: "https://www.googleapis.com/auth/business.manage", access_type: "offline", prompt: "consent", state, code_challenge: challenge, code_challenge_method: "S256" }).forEach(([k, v]) => auth.searchParams.set(k, v));
    await shell.openExternal(auth.toString()); const code = await callback;
    const data = await exchangeGoogleAuthorizationCode({ clientId, code, redirectUri: redirect, codeVerifier: verifier, clientSecret: await googleDesktopClientSecret(clientId) });
    const token = { ...data, client_id: clientId, expires_at: Date.now() + data.expires_in * 1000 }; await fs.writeFile(googleTokenFile(), safeStorage.encryptString(JSON.stringify(token)), { mode: 0o600 }); return { connected: true, message: "Google account connected." };
  } catch (error) { if (authorizationTimeout) clearTimeout(authorizationTimeout); server.close(); throw new Error(redactSecrets(error)); }
});
async function googleApi(url: string): Promise<any> { const access = await googleAccess(); const response = await fetch(url, { headers: { Authorization: `Bearer ${access}` }, signal: AbortSignal.timeout(15000) }); const data: any = await response.json().catch(() => ({})); if (!response.ok) throw googleApiError(response.status, data.error?.message || ""); return data; }
let googleLocationsInFlight: Promise<any[]> | null = null;
ipcMain.handle("google:locations", async (event) => {
  assertTrustedSender(event);
  if (googleLocationsInFlight) return googleLocationsInFlight;
  googleLocationsInFlight = (async () => {
    const result: any[] = []; let accountPage = "";
    do {
      const accountUrl = new URL("https://mybusinessaccountmanagement.googleapis.com/v1/accounts");
      if (accountPage) accountUrl.searchParams.set("pageToken", accountPage);
      const accounts = await googleApi(accountUrl.toString());
      for (const account of accounts.accounts || []) {
        let pageToken = "";
        do {
          const url = new URL(`https://mybusinessbusinessinformation.googleapis.com/v1/${account.name}/locations`);
          url.searchParams.set("readMask", "name,title,storefrontAddress,regularHours,specialHours");
          if (pageToken) url.searchParams.set("pageToken", pageToken);
          const body = await googleApi(url.toString());
          result.push(...(body.locations || []).map((location: any) => ({ ...location, accountName: account.name })));
          pageToken = body.nextPageToken || "";
        } while (pageToken);
      }
      accountPage = accounts.nextPageToken || "";
    } while (accountPage);
    return result;
  })();
  try { return await googleLocationsInFlight; }
  finally { googleLocationsInFlight = null; }
});
ipcMain.handle("google:hours", async (event, name: string) => { assertTrustedSender(event); if (typeof name !== "string" || !/^locations\/[^/]+$/.test(name)) throw new Error("Invalid Google Business Profile location."); return googleApi(`https://mybusinessbusinessinformation.googleapis.com/v1/${name}?readMask=name,title,regularHours,specialHours`); });
ipcMain.handle("spotify:playlists", async (event) => {
  assertTrustedSender(event);
  const all: any[] = [];
  let offset = 0;
  while (offset <= 100000) {
    const body = await spotifyRequest("GET", `/me/playlists?limit=50&offset=${offset}`, undefined, AbortSignal.timeout(15_000));
    if (!Array.isArray(body?.items)) throw new Error("Spotify did not return a playlist list.");
    all.push(...body.items);
    offset += body.limit || 50;
    if (!body.next || !body.items?.length) break;
  }
  return normalizePlaylists(all, "spotify");
});
async function spotifyRequest(
  method: string,
  endpoint: string,
  body?: unknown,
  signal?: AbortSignal,
  beforeSend?: () => void,
): Promise<any | null> {
  try {
    // Existing Quiet Hours and scheduled audio must still be able to silence an active device.
    if (method !== "GET" && /^\/me\/player(?:\/|\?|$)/.test(endpoint) && !/^\/me\/player\/pause(?:\?|$)/.test(endpoint))
      await desktop?.requireRunning();
    const response = await requestSpotifyApi({
      method,
      endpoint,
      body,
      signal,
      beforeSend,
      getAccessToken: () => validAccessToken(),
      refreshAccessToken: () => validAccessToken(true),
      onRetry: (attempt, status, retryAfter) => addLog("warn", `Spotify request retry ${attempt}/2${status ? ` after HTTP ${status}` : " after a temporary network failure"}${retryAfter ? `; Retry-After ${retryAfter}s` : ""}.`),
    });
    if (method === "PUT" && /^\/me\/player\/play(?:\?|$)/.test(endpoint)) spotifyManuallyPaused = false;
    return response;
  } catch (error) {
    throw new Error(redactSecrets(error));
  }
}
async function freshSpotifyDevices(signal?: AbortSignal): Promise<any[]> {
  const response = await spotifyRequest("GET", "/me/player/devices", undefined, signal);
  if (!Array.isArray(response?.devices)) throw new Error("Spotify did not return a fresh device list.");
  return response.devices;
}
async function changeClientPlaylist(playlistId: string) {
  const audioBlocked = () => audioActivity().blocked || announcementService?.status().busy || clientSpotify.startingAudio();
  const blocked = { status: 409, error: "Wait for the announcement or advertisement to finish before changing playlists." } as const;
  if (audioBlocked()) return blocked;
  if (spotifyCommandInFlight) return { status: 409, error: "A Spotify playback command is already running." } as const;
  spotifyCommandInFlight = Promise.resolve();
  try {
    const { playlists } = await readStore();
    if (!playlists.some(item => isRecord(item) && item.id === playlistId))
      return { status: 404, error: "That playlist is no longer available in the Scheduler. Choose another playlist." } as const;
    await desktop?.requireRunning(true);
    if (audioBlocked()) return blocked;
    await verifyScheduledPlaybackScopes();
    const playlistUri = spotifyPlaylistUri(playlistId);
    const signal = AbortSignal.timeout(14_000);
    let state: any;
    let devices: any[] = [];
    await startSpotifyPlayback({
      playlistUri,
      activeDeviceOnly: true,
      getPlayback: async () => state = await spotifyRequest("GET", "/me/player", undefined, signal),
      getDevices: async () => devices = await freshSpotifyDevices(signal),
      transfer: async () => { throw new NoActiveSpotifyDeviceError(); },
      play: async deviceId => {
        const command = playlistPlaybackCommand(playlistUri, deviceId);
        clientPlaylistWrite = spotifyRequest(command.method, command.endpoint, command.body, signal, () => {
          if (audioBlocked()) throw new Error(blocked.error);
        });
        try { await clientPlaylistWrite; }
        finally { clientPlaylistWrite = null; }
      },
    });
    if (audioBlocked()) return blocked;
    return { playback: await playbackWithPlaylist(observePlayback(state, devices)) };
  } catch (error) {
    if (audioBlocked() || (error instanceof Error && error.message.includes(blocked.error))) return blocked;
    if (error instanceof Error && error.message === spotifyDesktopRequired)
      return { status: 409, error: spotifyDesktopRequired } as const;
    if (error instanceof NoActiveSpotifyDeviceError)
      return { status: 409, error: "No controllable Spotify device is active. Start Spotify playback on a device and try again.", cause: error } as const;
    await addLog("warn", "Client playlist change failed. See the Main Scheduler console for diagnostics.").catch(() => {});
    return { status: 502, error: "Spotify could not confirm playback of the selected playlist. Check the Scheduler’s Spotify connection and try again.", cause: error } as const;
  } finally {
    spotifyCommandInFlight = null;
  }
}
async function logSpotifyDeviceSnapshot(devices: any[], stage: string, source: string) {
  await addLog("info", `Spotify ${source} device response (${stage}): ${JSON.stringify(sanitizeSpotifyDevices(devices))}`);
}
ipcMain.handle("spotify:playback", async (event, includeDisplay = false) => {
  assertTrustedSender(event);
  const playback = await currentPlayback();
  return includeDisplay === true ? playbackWithPlaylist(playback) : playback;
});
ipcMain.handle(
  "spotify:control",
  async (event, action: string, value?: number) => {
    assertTrustedSender(event);
    return playbackWithPlaylist(await controlSpotifyPlayback(action, value, stage => event.sender.send("spotify:playback-stage", { stage })));
  },
);
async function controlSpotifyPlayback(action: string, value?: number, onStage?: (stage: string) => void) {
    assertSpotifyControlsAvailable();
    if (spotifyCommandInFlight) throw new Error("A Spotify playback command is already running. Wait for it to finish before sending another command.");
    spotifyCommandInFlight = Promise.resolve();
    try {
    if (
      !["play", "pause", "previous", "next", "volume"].includes(action)
    )
      throw new Error("Invalid Spotify playback operation.");
    if (
      action === "volume" &&
      (!Number.isInteger(value) || value! < 0 || value! > 100)
    )
      throw new Error("Invalid Spotify volume. Choose a value from 0 to 100.");
      if (action !== "pause") await desktop?.requireRunning(action === "play");
      assertSpotifyControlsAvailable();
      if (action === "play") {
        await verifyScheduledPlaybackScopes();
        const started = await startSpotifyPlayback({
          getPlayback: async () => await spotifyRequest("GET", "/me/player"),
          getDevices: freshSpotifyDevices,
          transfer: async deviceId => {
            assertSpotifyControlsAvailable();
            const command = transferPlaybackCommand(deviceId);
            await spotifyRequest(command.method, command.endpoint, command.body);
          },
          play: async deviceId => {
            assertSpotifyControlsAvailable();
            const command = playbackCommand("play", deviceId);
            await spotifyRequest(command.method, command.endpoint);
          },
          onDevices: (devices, stage) => logSpotifyDeviceSnapshot(devices, stage, "manual playback start"),
          onStage,
        });
        await addLog("info", `Manual playback start accepted on an active Spotify device (device ID present: yes; transferred: ${started.transferred}).`);
        const confirmed = await currentPlayback();
        await addLog("info", `Spotify playback verification result: play ${confirmed?.is_playing ? "confirmed" : "not confirmed"}.`);
        if (!confirmed?.is_playing) throw new Error("Spotify accepted Play, but playback could not be confirmed.");
        return confirmed;
      }
      if (action === "pause") {
        let state;
        let device;
        try {
          state = await spotifyRequest("GET", "/me/player");
          // The player response identifies the device associated with is_playing.
          device = state?.device
            ? usableDevice(state)
            : state?.is_playing ? null : usableDevice(state, await freshSpotifyDevices());
        } catch (error) {
          if (isSpotifyConnectionError(error))
            throw new Error(`Spotify connection lost before Pause could be sent. ${String(error)}`);
          throw error;
        }
        if (!device) throw new Error("No usable Spotify playback device is available to pause.");
        assertSpotifyControlsAvailable();
        const confirmed = await pauseSpotifyPlayback(device.id, {
          pause: id => {
            const command = playbackCommand("pause", id);
            return spotifyRequest(command.method, command.endpoint);
          },
          getPlayback: signal => spotifyRequest("GET", "/me/player", undefined, signal),
          getDevices: freshSpotifyDevices,
          onAccepted: () => {
            void addLog("info", "Spotify accepted Pause. Waiting for the selected device to confirm playback has paused.");
          },
        });
        await addLog("info", "Spotify playback verification result: pause confirmed.");
        monitorPreviouslyPlaying = false;
        spotifyManuallyPaused = true;
        return observePlayback(confirmed, []);
      }
      const playback = await currentPlayback();
      const deviceId =
        playback?.device?.is_usable && typeof playback.device.id === "string"
          ? playback.device.id
          : null;
      if (!deviceId)
        throw new Error(
          "Spotify is connected, but no usable playback device is available. Open Spotify, wait for it to appear in Available Devices, then try again.",
        );
      assertSpotifyControlsAvailable();
      if (
        action === "volume" &&
        Number.isInteger(value) &&
        value! >= 0 &&
        value! <= 100
      ) {
        if (playback.device.supports_volume === false)
          throw new Error(
            "Spotify volume control is not supported on this device.",
          );
        await spotifyRequest(
          "PUT",
          `/me/player/volume?volume_percent=${value}&device_id=${encodeURIComponent(deviceId)}`,
        );
      } else if (
        action === "previous" ||
        action === "next"
      ) {
        const command = playbackCommand(action, deviceId);
        await spotifyRequest(command.method, command.endpoint);
      } else throw new Error("Invalid Spotify playback operation.");
      await addLog(
        "info",
        `Spotify playback command completed: ${action}${action === "volume" ? ` ${value}%` : ""}.`,
      );
      const confirmed = await currentPlayback();
      await addLog("info", `Spotify playback verification result: ${action} state refreshed.`);
      return confirmed;
    } catch (e) {
      if (action === "play") onStage?.("playback-failed");
      await addLog(
        "error",
        `Spotify playback command failed (${action}): ${String(e)}`,
      );
      throw new Error(redactSecrets(e));
    } finally {
      spotifyCommandInFlight = null;
    }
}
async function currentPlayback() {
  const state = await spotifyRequest("GET", "/me/player");
  let devices: any[] = [];
  try {
    const available = (await spotifyRequest(
      "GET",
      "/me/player/devices",
    )) as any;
    devices = Array.isArray(available?.devices) ? available.devices : [];
  } catch (error) {
    // A current active state is still useful if refreshing the device list fails.
    if (!state) throw error;
  }
  return observePlayback(state, devices);
}
function observePlayback(state: any, devices: any[]) {
  const value = playbackSnapshot(state, devices);
  observedPlayback = { at: Date.now(), value };
  return value;
}
const playlistNames = new Map<string, { expires: number; name: Promise<string | null> }>();

async function playbackWithPlaylist(value: any) {
  if (!value) {
    if (observedPlayback?.value === null) lanRemote.updatePlayback(null);
    return null;
  }
  const id = playbackPlaylistId(value.context?.uri);
  let playlistName: string | null = null;
  if (id && (value.is_playing === true || value.playlistPaused === true)) {
    const store = await readStore().catch(() => null);
    const saved = store?.playlists.find(item => isRecord(item) && item.id === id);
    if (isRecord(saved) && typeof saved.name === "string") playlistName = saved.name.trim().slice(0, 200) || null;
    if (!playlistName) {
      let entry = playlistNames.get(id);
      if (!entry || entry.expires <= Date.now()) {
        if (playlistNames.size >= 32) playlistNames.delete(playlistNames.keys().next().value!);
        entry = {
          expires: Date.now() + 60_000,
          name: spotifyRequest("GET", `/playlists/${id}?fields=name`, undefined, AbortSignal.timeout(2000))
            .then(playlist => typeof playlist?.name === "string" ? playlist.name.trim().slice(0, 200) || null : null, () => null),
        };
        playlistNames.set(id, entry);
      }
      playlistName = await entry.name;
    }
  }
  const result = { ...value, playlistName };
  if (observedPlayback?.value === value) lanRemote.updatePlayback(result);
  return result;
}
function playbackSnapshot(state: any, devices: any[]) {
  const selected = usableDevice(state, devices);
  if (!state && !selected) return null;
  const activeDeviceName = activePlaybackDeviceName(state, devices);
  const stateDeviceId = state?.device?.id;
  const sameActiveDevice =
    !!selected && selected.id === stateDeviceId && !!state?.device?.is_active;
  const device = selected
    ? { ...selected, is_usable: true }
    : state?.device
      ? { ...state.device, is_usable: false }
      : null;
  if (!state)
    return {
      is_playing: false,
      device,
      activeDeviceName,
      item: null,
      actions: { disallows: {} },
    };
  const playlistPaused = state.is_playing === false && state.device?.is_active === true &&
    !!playbackPlaylistId(state.context?.uri);
  // Preserve Spotify's reported playing state even if the device endpoint is briefly stale.
  if (!sameActiveDevice) return { ...state, device, activeDeviceName, playlistPaused };
  return { ...state, device, activeDeviceName, playlistPaused, actions: state.actions };
}
function publishSpotifyHealth(next: SpotifyMonitorSnapshot) {
  const changed = next.state !== spotifyHealth.state || next.deviceKey !== spotifyHealth.deviceKey;
  const previous = spotifyHealth;
  spotifyHealth = next;
  if (!changed) return;
  const { deviceKey: _previousDevice, ...safePrevious } = previous;
  const { deviceKey: _nextDevice, ...safeNext } = next;
  void addLog("info", `Spotify connection state changed: ${safePrevious.state} -> ${safeNext.state}${next.deviceName ? `; device ${next.deviceName}` : ""}.`).catch(() => {});
  for (const window of BrowserWindow.getAllWindows()) if (!window.isDestroyed() && !window.webContents.isDestroyed()) window.webContents.send("spotify:health", safeNext);
}

const logDesktop = (level: string, message: string) => {
  void addLog(level, message).catch(() => startupLog(message));
};
const desktop = process.platform === "win32" ? new SpotifyDesktop({
  detect: findSpotifyInstallation,
  processes: findSpotifyProcesses,
  initialized: spotifyDesktopInitialized,
  launch: launchSpotifyInstallation,
  crashed: spotifyCrashRecorded,
  async canRecover() {
    const { settings, schedules } = await readStore();
    return settings.schedulerEnabled === true && !spotifyManuallyPaused && !audioActivity().blocked &&
      !activeQuietSchedules(schedules as any, new Date()).length && !announcementService?.status().busy &&
      !clientSpotify.startingAudio() && !spotifyCommandInFlight;
  },
  onAbsent() {
    monitorPreviouslyPlaying = false;
    publishSpotifyHealth({ state: "reconnecting", connected: false, message: "Spotify Desktop closed. Open Spotify to reconnect playback." });
  },
  missing() {
    if (shutdownLogging) return;
    logDesktop("warn", spotifyDesktopRequired);
    publishSpotifyHealth({ state: "playback-error", connected: false, message: spotifyDesktopRequired });
    void dialog.showMessageBox({
      type: "warning",
      title: "Spotify Desktop required",
      message: spotifyDesktopRequired,
      buttons: ["Download Spotify", "Close"],
      defaultId: 0,
      cancelId: 1,
    }).then(result => {
      if (result.response === 0 && !shutdownLogging) return shell.openExternal("https://www.spotify.com/download/windows/");
    }).catch(() => logDesktop("warn", "Could not display the Spotify Desktop installation prompt or open the download page."));
  },
  failed(message) {
    logDesktop("warn", message);
    publishSpotifyHealth({ state: "playback-error", connected: false, message });
  },
  log: logDesktop,
  async readiness(signal) {
    let next: SpotifyMonitorSnapshot;
    try {
      next = (await readToken())?.access_token
        ? classifySpotifyHealth({ authenticated: true, devices: (await freshSpotifyDevices(signal))
          .filter(device => typeof device?.id === "string" && device.id.length > 0) })
        : classifySpotifyHealth({ authenticated: false });
    } catch (error) {
      next = classifySpotifyHealth({ authenticated: true, error });
    }
    if (!shutdownLogging) publishSpotifyHealth(next);
    return {
      ready: next.state === "connected",
      terminal: next.state === "disconnected" || next.state === "authentication-required",
      message: next.state === "no-playback-device"
        ? "No available controllable playback device. Sign in to Spotify Desktop with the authorized account and check Available Devices."
        : next.message,
    };
  },
}) : undefined;

async function spotifyMonitorTick() {
  if (shutdownLogging || desktop?.connecting) return;
  if (spotifyHealthInFlight) return spotifyHealthInFlight;
  spotifyHealthInFlight = (async () => {
    if (desktop && !await desktop.running().catch(() => false)) return;
    const token = await readToken();
    if (!token?.access_token) {
      if (spotifyHealth.state !== "authentication-required") publishSpotifyHealth(classifySpotifyHealth({ authenticated: false }));
      return;
    }
    try {
      await validAccessToken();
      const response = await spotifyRequest("GET", "/me/player/devices");
      const devices = Array.isArray(response?.devices) ? response.devices : [];
      const playback = await spotifyRequest("GET", "/me/player");
      observePlayback(playback, devices);
      const next = classifySpotifyHealth({ authenticated: true, devices });
      publishSpotifyHealth(next);
      if (next.state === "no-playback-device") await addLog("warn", "Spotify has no available controllable playback device.");
      if (!spotifyCommandInFlight && monitorPreviouslyPlaying === true && playback?.is_playing !== true) await recoverUnexpectedPlaybackStop();
      monitorPreviouslyPlaying = playback?.is_playing === true;
    } catch (error) {
      const next = classifySpotifyHealth({ authenticated: true, error });
      publishSpotifyHealth(next);
      if (next.state === "authentication-required") await addLog("error", "Spotify authentication is required; reconnect the account in Settings.");
    }
  })().finally(() => { spotifyHealthInFlight = null; });
  return spotifyHealthInFlight;
}
async function recoverUnexpectedPlaybackStop() {
  if (spotifyManuallyPaused) return;
  const now = new Date(), day = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"][now.getDay()];
  const store = await readStore();
  const announcement = announcementService?.status();
  if (audioActivity().blocked) return;
  const minute = now.getHours() * 60 + now.getMinutes();
  const schedule = (store.schedules as any[]).find(item => !item.quiet && item.enabled !== false && item.days?.includes(day) && /^\d{2}:\d{2}$/.test(item.start) && /^\d{2}:\d{2}$/.test(item.end) && minute >= Number(item.start.slice(0, 2)) * 60 + Number(item.start.slice(3)) && minute < Number(item.end.slice(0, 2)) * 60 + Number(item.end.slice(3)) && typeof item.playlistId === "string");
  if (!shouldRecoverUnexpectedStop({ previouslyPlaying: monitorPreviouslyPlaying === true, currentlyPlaying: false, schedulerEnabled: store.settings.schedulerEnabled === true, quiet: activeQuietSchedules(store.schedules as any, now).length > 0, announcementBusy: !!(announcement?.busy || announcement?.active), announcementWindowActive: !!announcement?.windowActive, activeMusicSchedule: !!schedule })) return;
  try {
    const [hour, minutes] = schedule.start.split(":").map(Number);
    const start = new Date(now);
    start.setHours(hour, minutes, 0, 0);
    const event = boundariesAt([schedule], start).find(item => item.boundary === "start");
    if (!event) return;
    const exception = scheduleExceptionFor(event, store.exceptions as any);
    if (exception?.type === "skip") return;
    const playlistUri = scheduledPlaylistUri(store.settings, schedule.playlistId, exception?.type === "replace" ? exception.playlistId : undefined);
    await verifyScheduledPlaybackScopes();
    await startScheduledPlayback({ playlistId: playlistUri, getPlayback: async () => await spotifyRequest("GET", "/me/player"), getDevices: freshSpotifyDevices, transfer: async deviceId => { const command = transferPlaybackCommand(deviceId); await spotifyRequest(command.method, command.endpoint, command.body); }, play: async (deviceId, playlistUri) => { const command = playlistPlaybackCommand(playlistUri!, deviceId); await spotifyRequest(command.method, command.endpoint, command.body); }, onDevices: (devices, stage) => logSpotifyDeviceSnapshot(devices, stage, "monitor recovery"), onStage: () => undefined });
    scheduleCoordinator?.recordRecoveredPlaylist(event.key, playlistUri);
    await addLog("info", `Spotify playback recovered for the active scheduled playlist "${String(schedule.name || "Music schedule").slice(0, 100)}" after an unexpected stop.`);
  } catch (error) { await addLog("error", `Spotify playback recovery failed: ${redactSecrets(error)}`); }
}
async function verifyScheduledPlaybackScopes() {
  const token = await readToken();
  const missing = missingPlaybackScopes(token?.scope);
  if (missing.length)
    throw new Error(`Spotify authorization is missing or does not report required permission(s): ${missing.join(", ")}. Reconnect Spotify and approve playback state and control access.`);
}
async function pauseIfPlaying(maxAttempts = 3, device?: string) {
  let lastError: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const state = await currentPlayback();
      if (!state?.is_playing) return false;
      if (device && state.device?.id !== device) throw new Error("Spotify changed devices before scheduled playback could pause it.");
      const endpoint = device ? playbackCommand("pause", device).endpoint : "/me/player/pause";
      await spotifyRequest("PUT", endpoint);
      await new Promise(resolve => setTimeout(resolve, 500));
      const confirmed = await currentPlayback();
      if (!confirmed?.is_playing) return true;
      lastError = new Error("Spotify pause command did not confirm; playback was still active.");
    } catch (error) {
      lastError = error;
      if (!/network request failed|request timed out|\(429\)|\(5\d\d\)/i.test(String(error))) throw error;
    }
    if (attempt < maxAttempts) await new Promise(resolve => setTimeout(resolve, attempt * 750));
  }
  throw lastError instanceof Error ? lastError : new Error(`Spotify pause command failed after ${maxAttempts} verification attempt${maxAttempts === 1 ? "" : "s"}.`);
}
async function resumeSpotifyForAnnouncement() {
  if (rendererAudio.status().blocked || clientSpotify.activity().blocked) {
    audioResumePending = true;
    return;
  }
  const state = await currentPlayback();
  if (state?.is_playing) return;
  await verifyScheduledPlaybackScopes();
  await startSpotifyPlayback({
    getPlayback: async () => await spotifyRequest("GET", "/me/player"),
    getDevices: freshSpotifyDevices,
    transfer: async deviceId => { const command = transferPlaybackCommand(deviceId); await spotifyRequest(command.method, command.endpoint, command.body); },
    play: async deviceId => { const command = playbackCommand("play", deviceId); await spotifyRequest(command.method, command.endpoint); },
    onDevices: (devices, stage) => logSpotifyDeviceSnapshot(devices, stage, "announcement recovery"),
    onStage: () => undefined,
  });
}
const quietSnapshotFile = () =>
  path.join(app.getPath("userData"), "quiet-playback-state.json");
async function readQuietSnapshot(): Promise<any | null> {
  try {
    return JSON.parse(await fs.readFile(quietSnapshotFile(), "utf8"));
  } catch {
    return null;
  }
}
async function saveQuietSnapshot(state: any) {
  const snapshot = {
    ...captureQuietPlayback(state),
    savedAt: Date.now(),
    deviceId: state?.device?.id || null,
  };
  const target = quietSnapshotFile(),
    temp = `${target}.${process.pid}.tmp`;
  await fs.writeFile(temp, JSON.stringify(snapshot), "utf8");
  await fs.rename(temp, target);
}
async function restoreQuietSnapshot() {
  const snapshot = await readQuietSnapshot();
  if (!snapshot) {
    await addLog(
      "warn",
      "Quiet hours ended without a saved playback snapshot; nothing was resumed.",
    );
    return;
  }
  let restored = false;
  try {
    const plan = quietRestorePlan(snapshot);
    if (!plan) {
      await addLog(
        "info",
        "Quiet hours ended; playback was not resumed because it had been paused or lacked a saved context.",
      );
      try {
        await fs.unlink(quietSnapshotFile());
      } catch {
        /* Cleanup is best effort. */
      }
      return;
    }
    const current = await currentPlayback();
    if (current?.is_playing && current.context?.uri === plan.context_uri) {
      restored = true;
      return;
    }
    const { positionMs, ...body } = plan;
    await spotifyRequest("PUT", "/me/player/play", body);
    if (positionMs > 0)
      await spotifyRequest("PUT", `/me/player/seek?position_ms=${positionMs}`);
    const confirmed = await currentPlayback();
    if (!confirmed?.is_playing || confirmed.context?.uri !== plan.context_uri)
      throw new Error("Spotify did not confirm restored playback after Quiet Hours.");
    restored = true;
    await addLog(
      "info",
      "Restored the pre-quiet-hours Spotify context and playback state.",
    );
  } catch (error) {
    await addLog(
      "error",
      `Could not restore playback after quiet hours: ${String(error)}`,
    );
    throw error;
  } finally {
    if (restored) {
      try {
        await fs.unlink(quietSnapshotFile());
      } catch {
        /* Snapshot cleanup is best effort. */
      }
    }
  }
}
async function executeScheduleBoundary(event: Boundary): Promise<void | { skipped: string } | { playlistUri: string }> {
  const { schedule, boundary } = event;
  if (schedule.quiet) {
    if (boundary === "start") {
      if (await readQuietSnapshot()) { await pauseIfPlaying(1); return; }
      const state = await currentPlayback();
      await saveQuietSnapshot(state);
      if (state?.is_playing) await pauseIfPlaying(1);
      return;
    }
    const current = await readStore();
    if (activeQuietSchedules(current.schedules as any, new Date()).length)
      return { skipped: "Another Quiet Hours schedule remains active." };
    if (audioActivity().blocked || announcementService?.status().busy) {
      quietResumePending = true;
      return;
    }
    await restoreQuietSnapshot();
    return;
  }
  const announcementState = announcementService?.status();
  if (boundary === "start" && (announcementState?.busy || audioActivity().blocked)) {
    await addLog("info", `Skipped scheduled playback for ${schedule.name} because an announcement or advertisement is active.`);
    return { skipped: "An announcement or advertisement is active." };
  }
  if (boundary === "start") {
    await desktop?.requireRunning(true);
    if (audioActivity().blocked || announcementService?.status().busy)
      return { skipped: "An announcement or advertisement is active." };
    const store = await readStore();
    if (activeQuietSchedules(store.schedules as any, new Date()).length) {
      await addLog("info", `Skipped scheduled playback for ${schedule.name} because a No Playback schedule is active.`);
      return { skipped: "An active Quiet Hours schedule blocked playback." };
    }
    const playlistUri = scheduledPlaylistUri(store.settings, schedule.playlistId, event.overridePlaylistId);
    await verifyScheduledPlaybackScopes();
    const result = await startScheduledPlayback({
      playlistId: playlistUri,
      getPlayback: async () => await spotifyRequest("GET", "/me/player"),
      getDevices: freshSpotifyDevices,
      transfer: async deviceId => {
        const command = transferPlaybackCommand(deviceId);
        await spotifyRequest(command.method, command.endpoint, command.body);
      },
      onDevices: (devices, stage) => logSpotifyDeviceSnapshot(devices, stage, "scheduled start"),
      play: async (deviceId, playlistUri) => {
        const command = playlistPlaybackCommand(playlistUri, deviceId);
        try {
          await spotifyRequest(command.method, command.endpoint, command.body);
        } catch (error) {
          if (/\((403|404)\)/.test(String(error))) {
            throw new Error(`Spotify could not start the selected playlist. Check that the connected account can play it. ${String(error)}`);
          }
          throw error;
        }
      },
    });
    await addLog("info", `Scheduled playback started and was confirmed on an active Spotify device (device ID present: yes; transferred: ${result.transferred}).`);
    return { playlistUri };
  }
  const state = await currentPlayback();
  const expected = event.startedPlaylistUri || (schedule.playlistId && spotifyPlaylistUri(schedule.playlistId));
  if (state?.is_playing && state.context?.uri === expected)
    await pauseIfPlaying(1);
}
