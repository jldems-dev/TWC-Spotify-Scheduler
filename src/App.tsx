import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ReleaseNotes } from "./ReleaseNotes";
import {
  Music2,
  House,
  CalendarDays,
  ListMusic,
  Settings as SettingsIcon,
  ScrollText,
  Info,
  Circle,
  ChevronRight,
  Play,
  Pause,
  SkipBack,
  SkipForward,
  Monitor,
  Moon,
  Volume2,
  Plus,
  Trash2,
  Pencil,
  X,
  Check,
  RefreshCw,
  FileUp,
  ExternalLink,
  Menu,
  Megaphone,
  Minus,
  Square,
} from "lucide-react";
import {
  schedulesConflict,
  validateSchedule,
  dashboardNextAction,
} from "./schedule.mjs";
import { DashboardPlaylistCard, DashboardStatusUnit } from "../electron/dashboard-cards";
import { playbackLabel } from "../electron/playback-display";
import { DateField } from "./DateField";
import { TimeField } from "./TimeField";
import { formatCalendarDate, formatClockTime, formatLocalDateTime, formatLogDateTimes, formatSpecialHoursName } from "../remote-client/date-format.mjs";
import {
  parseBusinessHours,
  importHoursAsSchedules,
  resolveGoogleImportPlan,
  demoBusinessHours,
} from "./google-hours.mjs";
import {
  parseBusinessHoursCsv,
  downloadBusinessHoursCsvTemplate,
} from "./business-hours-csv.mjs";
import {
  announcementWindowActive,
  validateAnnouncementSchedule,
  saveAnnouncementSchedule,
  removeAnnouncementSchedule,
  setAnnouncementScheduleEnabled,
  upcomingAnnouncementOccurrences,
} from "./announcement-scheduler.mjs";
import {
  validateAdvertisementSchedule,
  saveAdvertisementSchedule,
  removeAdvertisementSchedule,
  setAdvertisementScheduleEnabled,
  advertisementInWindow, fixedAdvertisementDue,
} from "../electron/advertisement-schedule";
type Page =
  | "Home"
  | "Schedule"
  | "Audio Manager"
  | "Playlists"
  | "Settings"
  | "Logs"
  | "About";
type Schedule = {
  id: string;
  name: string;
  days: string[];
  dates?: string[];
  date?: string;
  repeat?: "never" | "daily" | "weekly" | "monthly" | "yearly";
  start: string;
  end: string;
  playlistId: string;
  playlistName: string;
  enabled: boolean;
  quiet: boolean;
};
const days = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
const newAdvertisementScheduleForm = () => ({
  id: "",
  name: "",
  type: "weekly" as "weekly" | "random" | "repeat",
  days: [] as string[],
  start: "09:00",
  end: "17:00",
  times: [] as string[],
  timeDraft: "10:00",
  advertisementIds: [] as string[],
  minIntervalMinutes: 30,
  maxIntervalMinutes: 60,
  repeatIntervalMinutes: 15,
  rotate: true,
  enabled: true,
});
const seed = {
  settings: {
    spotifyClientId: "",
    defaultPlaylist: "",
    defaultPlaylistUri: "",
    schedulerEnabled: true,
    startWithWindows: false,
    startMinimizedToTray: false,
    missedSchedulePolicy: "skip",
  },
  schedules: [] as Schedule[],
  exceptions: [] as any[],
  playlists: [] as any[],
  logs: [] as any[],
  announcements: [] as any[],
  announcementSchedules: [] as any[],
  advertisements: [] as any[],
  advertisementSchedules: [] as any[],
};
const nav: { name: Page; icon: any }[] = [
  { name: "Home", icon: House },
  { name: "Schedule", icon: CalendarDays },
  { name: "Audio Manager", icon: Megaphone },
  { name: "Playlists", icon: ListMusic },
  { name: "Settings", icon: SettingsIcon },
  { name: "Logs", icon: ScrollText },
  { name: "About", icon: Info },
];
const settingsTabs = [
  ["general", "General"], ["updates", "Updates"], ["spotify", "Spotify"], ["google", "Google Business"],
  ["scheduler", "Scheduler"], ["audio", "Audio"], ["remote", "LAN Remote"],
];

function SettingsCard({ title, description, action, children }: {
  title: string; description: string; action?: ReactNode; children: ReactNode;
}) {
  return <section className="panel form-panel">
    {action ? <header className="card-heading">
      <div><h3>{title}</h3><p>{description}</p></div>
      {action}
    </header> : <><h3>{title}</h3><p>{description}</p></>}
    {children}
  </section>;
}

function SettingsStatus({ children, tone = "neutral", live = false }: {
  children: ReactNode; tone?: "neutral" | "success" | "pending" | "error"; live?: boolean;
}) {
  return <span className="settings-status" data-tone={tone} role={live ? "status" : undefined}>{children}</span>;
}

type AudioEdit = { kind: "announcement" | "advertisement"; id: string; name: string; description?: string };

function AudioEditDialog({ item, onClose, onSave }: {
  item: AudioEdit; onClose: () => void; onSave: (item: AudioEdit) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [name, setName] = useState(item.name);
  const [description, setDescription] = useState(item.description ?? "");
  useEffect(() => {
    const element = dialog.current;
    element?.showModal();
    return () => element?.close();
  }, []);
  return <dialog ref={dialog} className="dialog form-surface audio-edit-dialog" aria-labelledby="audio-edit-title"
    onCancel={event => { event.preventDefault(); onClose(); }}>
    <form onSubmit={event => {
      event.preventDefault();
      if (!name.trim()) return;
      onSave({ ...item, name: name.trim(), description: description.trim() });
    }}>
      <div className="dialog-head">
        <div><h2 id="audio-edit-title">Edit {item.kind}</h2><span>Update how this file appears in the audio library.</span></div>
        <button type="button" className="subtle icon-btn" aria-label="Close editor" onClick={onClose}><X size={18} /></button>
      </div>
      <label className="settings-field">Name<input autoFocus required value={name} onChange={event => setName(event.target.value)} /></label>
      {item.kind === "advertisement" && (
        <label className="settings-field">Description<input value={description} onChange={event => setDescription(event.target.value)} /></label>
      )}
      <div className="dialog-actions">
        <button type="button" className="subtle" onClick={onClose}>Cancel</button>
        <button type="submit" className="primary" disabled={!name.trim()}>Save Changes</button>
      </div>
    </form>
  </dialog>;
}

const formatAudioLevel = (amplitude: number) => amplitude > 0
  ? `${(20 * Math.log10(amplitude)).toFixed(1)} dBFS`
  : "silent";

function LanRemoteSettings() {
  const [status, setStatus] = useState<Awaited<ReturnType<typeof window.twc.lanRemoteStatus>> | null>(null);
  const [devices, setDevices] = useState<Awaited<ReturnType<typeof window.twc.lanRemoteClients>>>({ requests: [], enrollmentRequests: [], clients: [], revocations: [] });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [showCode, setShowCode] = useState(false);
  const [stream, setStream] = useState<Awaited<ReturnType<typeof window.twc.systemAudioStatus>> | null>(null);
  const [streamError, setStreamError] = useState("");
  const [certificateNotice, setCertificateNotice] = useState("");
  const [certificateError, setCertificateError] = useState("");
  const [certificateStatus, setCertificateStatus] = useState<{ ready: boolean; recoveryRequired: boolean; fingerprint: string | null } | null>(null);
  useEffect(() => {
    if (busy) return;
    let active = true;
    const refresh = () => {
      void Promise.all([window.twc.lanRemoteStatus(), window.twc.lanRemoteClients(), window.twc.systemAudioStatus()]).then(([value, devices, live]) => {
        if (active) { setStatus(value); setDevices(devices); setStream(live); }
      }).catch(() => {
        if (active) setError("Could not check LAN remote access.");
      });
    };
    refresh();
    const timer = window.setInterval(refresh, 3000);
    return () => { active = false; window.clearInterval(timer); };
  }, [busy]);
  useEffect(() => { void window.twc.certificateStatus().then(setCertificateStatus).catch(() => setCertificateStatus({ ready: false, recoveryRequired: true, fingerprint: null })); }, []);

  async function configureStream(enabled: boolean, targets: string[]) {
    setBusy(true);
    setStreamError("");
    try {
      setStream(await window.twc.configureSystemAudio(enabled, targets));
    } catch {
      setStreamError("Could not save System Audio settings.");
    } finally {
      setBusy(false);
    }
  }

  async function configure(enabled: boolean) {
    if (!enabled && !window.confirm("Disable LAN remote access? Clients will go offline until it is enabled again.")) return;
    setNotice("");
    setBusy(true);
    setError("");
    try {
      setStatus(await window.twc.configureLanRemote(enabled));
      if (!enabled) setShowCode(false);
    } catch (error) {
      setError(error instanceof Error ? error.message : "Remote Access configuration failed.");
    } finally {
      setBusy(false);
    }
  }

  async function revokePairings() {
    if (!window.confirm("Revoke all Client pairings? Every Client will need to pair again, and the browser access code will change.")) return;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      await window.twc.revokeLanPairings();
      setShowCode(false);
      setNotice("Controller pairings revoked.");
    } catch {
      setError("Could not revoke controller pairings.");
    } finally {
      setBusy(false);
    }
  }

  async function rotateCode() {
    if (!window.confirm("Regenerate the browser access code? Browser controllers will need the new code.")) return;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const next = await window.twc.rotateLanRemoteAccessCode();
      setStatus(next);
      if (next.accessCode) setNotice("Browser access code regenerated.");
    } catch {
      setError("Could not regenerate the browser access code.");
    } finally {
      setBusy(false);
    }
  }

  async function manageClient(action: () => Promise<any>, message: string) {
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const result = await action();
      if (result === false) setError("This pairing request has expired or was already handled.");
      else if (!result?.cancelled) setNotice(message);
      setDevices(await window.twc.lanRemoteClients());
    } catch {
      setError("Could not update the Client pairing.");
    } finally {
      setBusy(false);
    }
  }

  const streamState = stream?.startupError ? "Settings unavailable"
    : !stream?.ready ? "Loading settings"
    : !stream.enabled ? "Disabled"
    : !stream.targets.length ? "Select stream recipients"
    : !status?.enabled ? "Waiting for LAN Remote Access"
    : !status.online ? "Reconnecting to LAN"
    : stream.error ? "Capture unavailable"
    : stream.starting ? "Starting audio capture"
    : stream.codec && stream.connectedTargets.length ? `Streaming to ${stream.connectedTargets.length} ${stream.connectedTargets.length === 1 ? "Client" : "Clients"}`
    : "Waiting for selected Clients";

  return (
    <>
      <SettingsCard title="Remote Access" description="Allow Clients and browser controllers on the local network to connect to this Scheduler.">
        <div className="settings-actions">
          <SettingsStatus live tone={status?.online ? "success" : status?.enabled ? "pending" : "neutral"}>
            {status ? (status.online ? "Online" : status.enabled ? "Offline" : "Disabled") : "Checking connection"}
          </SettingsStatus>
          <span>LAN IP {status?.address || "unavailable"}</span>
        </div>
        {status?.url && <div className="settings-detail-row">
          <div><strong>Scheduler address</strong><code>{status.url}</code></div>
          <button className="subtle" type="button" onClick={() => {
            setError("");
            setNotice("");
            void window.twc.copyLanRemoteAddress().then(copied => {
              if (copied) setNotice("Scheduler address copied.");
              else setError("The Scheduler address is no longer available.");
            }).catch(() => setError("Could not copy the Scheduler address."));
          }}>Copy Address</button>
        </div>}
        {status?.accessCode && (
          <details className="settings-advanced" onToggle={event => { if (!event.currentTarget.open) setShowCode(false); }}>
            <summary>Browser access code</summary>
            <label className="settings-field">Access code<input type={showCode ? "text" : "password"} readOnly value={status.accessCode} onFocus={event => { if (showCode) event.currentTarget.select(); }} /></label>
            <div className="settings-actions">
              <button className="subtle" type="button" onClick={() => setShowCode(visible => !visible)}>{showCode ? "Hide Code" : "Show Code"}</button>
              <button className="subtle" type="button" disabled={busy} onClick={() => void rotateCode()}>Regenerate Code</button>
            </div>
          </details>
        )}
        <small>HTTP is unencrypted. Anyone monitoring the network can read or replay credentials and observe traffic. Use a trusted private network and keep this service off the public internet.</small>
        <div className="settings-actions">
          <button className={status?.online ? "subtle" : "primary"} type="button" disabled={busy || !status} onClick={() => void configure(!status?.online)}>
            {status?.online ? "Disable Remote Access" : status?.enabled ? "Retry Remote Access" : "Enable Remote Access"}
          </button>
          {status?.enabled && !status.online && <button className="subtle" type="button" disabled={busy} onClick={() => void configure(false)}>Disable Remote Access</button>}
        </div>
        {notice && <SettingsStatus live tone="success">{notice}</SettingsStatus>}
        {(error || status?.error) && <p className="settings-error" role="alert">{error || status?.error}</p>}
      </SettingsCard>
      <SettingsCard title="Client Certificate Enrollment" description="Exchange public certificate files with paired Clients to prepare them for the upcoming secure connection migration.">
        <p>Restricted bootstrap HTTPS: {status?.bootstrapOnline ? `Online at ${status.bootstrapAddress}:38945` : "Unavailable"}</p>
        {status?.bootstrapError && <p className="settings-error" role="alert">{status.bootstrapError}</p>}
        <small>Bootstrap accepts only signed enrollment requests and private polling checks. It does not expose playback, dashboard, configuration, or audio APIs.</small>
        <p>Scheduler identity fingerprint: <code className="certificate-enrollment-fingerprint">{certificateStatus?.fingerprint || (certificateStatus?.recoveryRequired ? "Recovery Required" : "Loading")}</code></p>
        {certificateStatus?.ready && <SettingsStatus tone="success">Scheduler identity ready</SettingsStatus>}
        <div className="settings-actions">
          <button className="subtle" type="button" disabled={busy} onClick={() => { setCertificateError(""); setCertificateNotice(""); void window.twc.certificateExportTrust().then(ok => { if (ok) setCertificateNotice("Public Scheduler trust information exported."); }).catch(error => setCertificateError(error?.message || "Could not export Scheduler trust information.")); }}>Export Scheduler Trust File</button>
          <button className="primary" type="button" disabled={busy} onClick={() => { setCertificateError(""); setCertificateNotice(""); void window.twc.certificateImportCsr().then(result => { if (!result.cancelled) setCertificateNotice(`Certificate issued for ${result.name || "Client"} (${result.status || "pending"}). Fingerprint: ${result.fingerprint || "unknown"}`); }).catch(error => setCertificateError(error?.message || "Could not process the Client request.")); }}>Import CSR and Review</button>
        </div>
        <small>Only an existing paired Client can enroll. Issued certificates remain pending until later transport activation. Private keys never leave either computer.</small>
        {certificateNotice && <SettingsStatus live tone="success">{certificateNotice}</SettingsStatus>}
        {certificateError && <p className="settings-error" role="alert">{certificateError}</p>}
        <div className="settings-detail-row">
          {devices.clients.map(({ id, name, certificate }) => (
            <span className="certificate-enrollment-client" key={id}>
              <strong>{name}</strong>
              <SettingsStatus tone={certificate?.status === "active" ? "success" : certificate?.status === "pending" ? "pending"
                : certificate?.status === "revoked" ? "error" : "neutral"}>
                {certificate?.status === "active" ? "Active" : certificate?.status === "pending" ? "Certificate Ready"
                  : certificate?.status ?? "Not Enrolled"}
              </SettingsStatus>
              {certificate && <span className="certificate-enrollment-expiration">expires {certificate.notAfter}</span>}
            </span>
          ))}
        </div>
      </SettingsCard>
      <SettingsCard title="System Audio" description="Share the Windows output mix, including Spotify and other sounds playing on this PC.">
        <div className="settings-detail-row system-audio-control">
          <div>
            <label className="toggle-label system-audio-toggle">
              <input type="checkbox" role="switch" checked={stream?.enabled ?? false}
                disabled={busy || !stream?.ready} aria-describedby="system-audio-description"
                onChange={event => { if (stream) void configureStream(event.target.checked, stream.targets); }} />
              <strong>Stream system audio to Clients</strong>
            </label>
            <small id="system-audio-description">Automatically share this PC’s Windows audio output with selected connected Clients.</small>
          </div>
          <SettingsStatus live tone={stream?.connectedTargets.length && status?.online ? "success" : stream?.enabled && stream.ready ? "pending" : "neutral"}>
            {streamState}
          </SettingsStatus>
        </div>
        <div className="settings-detail-row system-audio-mixer">
          <button className="subtle" type="button" onClick={() => {
            setStreamError("");
            void window.twc.openSystemAudioVolumeMixer().then(opened => {
              if (!opened) setStreamError("Windows Volume Mixer is unavailable.");
            }).catch(() => setStreamError("Could not open Windows Volume Mixer."));
          }}>Open Windows Volume Mixer</button>
          <small>To keep another app out of the stream, mute it in Volume Mixer or route it to a different output from Spotify.</small>
        </div>
        {(streamError || stream?.startupError || stream?.error) && <p className="settings-error" role="alert">{streamError || stream?.startupError || stream?.error}</p>}
        <fieldset className="system-audio-recipients" disabled={busy || !stream?.ready}>
          <legend>Stream recipients</legend>
          {!devices.clients.length && <p>Pair a Client to select it here.</p>}
          {devices.clients.map(client => {
            const selected = stream?.targets.includes(client.id) ?? false;
            const receiving = stream?.connectedTargets.includes(client.id) ?? false;
            return <label key={client.id} className={`settings-detail-row system-audio-recipient${selected ? " selected" : ""}`}>
              <input type="checkbox" checked={selected}
                onChange={event => {
                  if (!stream) return;
                  const targets = event.target.checked ? [...stream.targets, client.id] : stream.targets.filter(id => id !== client.id);
                  void configureStream(stream.enabled, targets);
                }} />
              <span className="system-audio-client"><strong>{client.name}</strong><small>{client.address || "IP unavailable"}</small></span>
              <SettingsStatus tone={receiving || client.online ? "success" : "neutral"}>
                {receiving ? "Receiving audio" : client.online ? "Online" : "Offline"}
              </SettingsStatus>
            </label>;
          })}
        </fieldset>
        {stream?.ready && <details className="settings-advanced system-audio-diagnostics">
          <summary>Stream diagnostics <ChevronRight size={16} aria-hidden="true" /></summary>
          <div className="system-audio-diagnostic-groups">
            <section>
              <h4>Capture and encoding</h4>
              <div>Stream {stream.diagnostics.sampleRate / 1000} kHz · {stream.diagnostics.channels} channels
                {stream.codec && ` · ${stream.codec === "opus" ? "Opus" : "PCM"}`}
                {stream.diagnostics.bitrate && ` · ${stream.diagnostics.bitrate / 1000} kbps target`}</div>
              <div>Capture track {stream.diagnostics.captureRate ? `${stream.diagnostics.captureRate / 1000} kHz` : "rate unavailable"}
                {stream.diagnostics.captureChannels ? ` · ${stream.diagnostics.captureChannels} channels` : ""}</div>
              <div>Reported default output {stream.diagnostics.defaultOutput ?? "unavailable"} · {stream.diagnostics.defaultOutputChanges} observed changes</div>
              <div>{stream.diagnostics.trackFormatChanges} capture track changes · {stream.diagnostics.trackMutes} capture mutes
                {stream.diagnostics.trackMuted && " · Capture currently muted"}</div>
              <div>{stream.diagnostics.captured} captured · {stream.diagnostics.encoded} Opus encoded</div>
              <div>{stream.diagnostics.dropped} dropped · {stream.diagnostics.captureGaps} capture gaps · {stream.diagnostics.encoderDrops} encoder drops · {stream.diagnostics.queueDrops} queue evictions</div>
              {stream.diagnostics.level && <div>
                Capture level over one second · Left RMS {formatAudioLevel(stream.diagnostics.level.leftRms)} · Right RMS {formatAudioLevel(stream.diagnostics.level.rightRms)}
                {" · "}Peak {formatAudioLevel(stream.diagnostics.level.peak)} · {stream.diagnostics.level.fullScaleSamples} samples at or above full scale
              </div>}
              {stream.diagnostics.maxCallbackIntervalMs !== null && <div>Longest capture callback interval in the last measurement {Math.round(stream.diagnostics.maxCallbackIntervalMs)} ms</div>}
              {stream.diagnostics.encodingMs !== null && stream.codec === "opus" && <div>Average encoder turnaround {Math.round(stream.diagnostics.encodingMs)} ms</div>}
              {stream.diagnostics.captureCpu !== null && <div>Capture renderer CPU {stream.diagnostics.captureCpu.toFixed(1)}%
                {stream.diagnostics.captureWorkingSetMiB !== null && ` · ${Math.round(stream.diagnostics.captureWorkingSetMiB)} MiB memory`}</div>}
              {stream.diagnostics.encodingError && <div>{stream.diagnostics.encodingError}</div>}
            </section>
            <section>
              <h4>Delivery</h4>
              <div>Payload {stream.diagnostics.payloadKbps ?? "—"} kbps · {stream.diagnostics.connected} connected Clients</div>
              <div>{stream.diagnostics.transmitted} writes across Clients · {stream.diagnostics.invalidFrames} invalid frames</div>
              <div>{stream.diagnostics.captureQueue} frames at last drain · {stream.diagnostics.transmitQueueBytes} bytes queued for transmission
                {stream.diagnostics.captureToSendMs !== null && ` · ${Math.round(stream.diagnostics.captureToSendMs)} ms average capture-to-write`}</div>
              <div>{stream.diagnostics.sendFailures} send failures · {stream.diagnostics.slowDisconnects} slow connections closed</div>
              {stream.diagnostics.lastFrameAt && <div>Last audio frame {formatLocalDateTime(stream.diagnostics.lastFrameAt, { seconds: true })}</div>}
            </section>
          </div>
        </details>}
      </SettingsCard>
      <SettingsCard title="Pairing Requests" description="Match the code shown in TWC Spotify Client before approving a request.">
        {!devices.requests.length && <p>No pending requests.</p>}
        {devices.requests.map(request => (
          <div className="settings-detail-row" key={request.id}>
            <div><strong>{request.name}</strong><span>{request.address} ? Code <code>{request.code}</code></span><SettingsStatus tone="pending">Pending approval</SettingsStatus></div>
            <div className="settings-actions">
              <button className="primary" type="button" disabled={busy} onClick={() => void manageClient(() => window.twc.decideLanPairing(request.id, true), "Pairing approved.")}>Approve</button>
              <button className="subtle" type="button" disabled={busy} onClick={() => void manageClient(() => window.twc.decideLanPairing(request.id, false), "Pairing rejected.")}>Reject</button>
            </div>
          </div>
        ))}
      </SettingsCard>
      <SettingsCard title="Secure Enrollment Requests" description="Verify the Client comparison code before approving certificate enrollment.">
        {!devices.enrollmentRequests?.length && <p>No pending secure enrollment requests.</p>}
        {devices.enrollmentRequests?.map(request => <div className="settings-detail-row" key={request.id}>
          <div><strong>{request.migration ? "Legacy migration" : "Secure enrollment"} ? Device {request.deviceId}</strong><span>Comparison code <code>{request.code}</code></span>
            <span>Created {formatLocalDateTime(request.createdAt, { seconds: true })} · expires {formatLocalDateTime(request.expiresAt, { seconds: true })}</span>
          </div>
          <div className="settings-actions">
            <button className="primary" type="button" disabled={busy} onClick={() => void manageClient(() => window.twc.decideLanBootstrapRequest(request.id, true), "Secure enrollment approved for certificate issuance.")}>Approve</button>
            <button className="subtle" type="button" disabled={busy} onClick={() => void manageClient(() => window.twc.decideLanBootstrapRequest(request.id, false), "Secure enrollment rejected.")}>Reject</button>
          </div>
        </div>)}
      </SettingsCard>
      <SettingsCard title="Paired Clients" description="Review recent connections and revoke access for Clients you no longer use.">
        {!devices.clients.length && <p>No paired Clients.</p>}
        {devices.clients.map(client => (
          <div className="settings-detail-row" key={client.id}>
            <div><strong>{client.name}</strong>
              <span>{client.address || "IP unavailable"} ? Paired</span>
              <span>Last connected {client.lastSeen ? formatLocalDateTime(client.lastSeen, { seconds: true }) : "Unknown"}</span>
              <SettingsStatus tone={client.online ? "success" : "neutral"}>{client.online ? "Online" : "Offline"}</SettingsStatus>
            </div>
            <button className="danger" type="button" disabled={busy} onClick={() => void manageClient(() => window.twc.revokeLanClient(client.id), "Client revocation durably committed.")}>Revoke Client</button>
          </div>
        ))}
        {!!devices.revocations.length && <details><summary>Revocation history</summary>
          {devices.revocations.slice().reverse().map(operation => <div className="settings-detail-row" key={operation.operationId}>
            <div><strong>{operation.kind === "client-forget" ? "Client initiated Forget" : "Administrator revocation"}</strong>
              <span>Device {operation.deviceId} · {formatLocalDateTime(operation.committedAt || operation.createdAt, { seconds: true })}</span>
              <SettingsStatus tone={operation.state === "committed" ? "success" : "pending"}>{operation.state === "committed" ? "Revoked" : "Revocation pending"}</SettingsStatus>
              {operation.restoration && <span>
                {operation.restoration.completedAt !== null
                  ? `Restoration completed ${formatLocalDateTime(operation.restoration.completedAt, { seconds: true })}`
                  : operation.restoration.superseded ? "Restoration superseded" : "Awaiting secure enrollment"}
                {` ? Admin authorized ${formatLocalDateTime(operation.restoration.requestedAt, { seconds: true })}`}
              </span>}
            </div>
            {operation.state === "committed" && <button className="subtle" type="button" disabled={busy || !operation.canRestore}
              title={operation.canRestore ? undefined : "This revocation is not eligible for secure restoration."}
              onClick={() => void manageClient(() => window.twc.unrevokeLanClient(operation.operationId),
                "Restoration authorized. On the Client, select Recover Client credentials to finish secure activation.")}>
              Unrevoke
            </button>}
          </div>)}
        </details>}
        <div className="settings-actions">
          <button className="danger" type="button" disabled={busy} onClick={() => void revokePairings()}>Revoke All Client Pairings</button>
        </div>
      </SettingsCard>
    </>
  );
}

function ClientAssignments({ announcementSchedules, advertisementSchedules }: {
  announcementSchedules: { id: string; name: string; date?: string; enabled?: boolean }[];
  advertisementSchedules: { id: string; name: string; type?: "weekly" | "random" | "repeat"; enabled?: boolean }[];
}) {
  const [clients, setClients] = useState<Awaited<ReturnType<typeof window.twc.clientAudioList>>>([]);
  const [device, setDevice] = useState("");
  const [assignment, setAssignment] = useState<{ announcements: string[]; advertisements: string[] } | null>(null);
  const [notice, setNotice] = useState<{ kind: "success" | "error"; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const selectedClient = clients.find(client => client.id === device);
  const selected = {
    announcements: announcementSchedules.filter(schedule => assignment?.announcements.includes(schedule.id)).length,
    advertisements: advertisementSchedules.filter(schedule => assignment?.advertisements.includes(schedule.id)).length,
  };
  const groups = [
    {
      kind: "announcements", title: "Announcement schedules", icon: Megaphone, empty: "No announcement schedules available.",
      schedules: announcementSchedules.map(schedule => ({
        ...schedule, description: schedule.date ? "Specific date announcement" : "Weekly announcement",
      })),
    },
    {
      kind: "advertisements", title: "Advertisement schedules", icon: ListMusic, empty: "No advertisement schedules available.",
      schedules: advertisementSchedules.map(schedule => ({
        ...schedule, description: schedule.type === "random" ? "Random intervals" : schedule.type === "repeat" ? "Fixed repeat interval" : "Weekly playback times",
      })),
    },
  ] as const;

  useEffect(() => {
    let active = true;
    const refresh = () => void window.twc.clientAudioList().then(items => { if (active) setClients(items); }).catch(() => {});
    refresh();
    const timer = window.setInterval(refresh, 3000);
    return () => { active = false; window.clearInterval(timer); };
  }, []);

  useEffect(() => {
    let active = true;
    if (device) void window.twc.clientSyncAssignment(device)
      .then(value => { if (active) setAssignment(value); })
      .catch(() => { if (active) setNotice({ kind: "error", text: "Could not load Client assignments." }); });
    return () => { active = false; };
  }, [device]);

  async function save() {
    if (!assignment || busy) return;
    setBusy(true);
    setNotice(null);
    try {
      const saved = await window.twc.clientSyncAssign(device, {
        announcements: assignment.announcements.filter(id => announcementSchedules.some(item => item.id === id)),
        advertisements: assignment.advertisements.filter(id => advertisementSchedules.some(item => item.id === id)),
      });
      setAssignment(saved);
      setNotice({ kind: "success", text: "Client assignments saved." });
    } catch (error) {
      setNotice({ kind: "error", text: `Could not save assignments. ${error instanceof Error ? error.message : String(error)}` });
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="panel form-panel client-assignments" aria-labelledby="client-assignments-title">
      <header>
        <h3 id="client-assignments-title">Client Schedule Assignments</h3>
        <p>Choose which announcement and advertisement schedules play on this Client.</p>
      </header>
      <div className="client-assignment-device">
        <label className="client-assignment-picker">
          <span>Connected Client</span>
          <select value={device} disabled={busy} onChange={event => {
            setAssignment(null);
            setNotice(null);
            setDevice(event.target.value);
          }}>
            <option value="">Select a Client</option>
            {clients.map(client => <option key={client.id} value={client.id}>
              {client.address} ({client.id.slice(0, 6)}) ? {client.online ? "Online" : "Offline"}
            </option>)}
            {device && !selectedClient && <option value={device}>Unavailable Client ({device.slice(0, 6)})</option>}
          </select>
        </label>
        {device && (
          <div className="client-assignment-identity">
            <span className="client-assignment-address">
              <Monitor size={16} aria-hidden="true" />
              <b>{selectedClient?.address || "IP address unavailable"}</b>
              <span className="client-assignment-connection">
                <i className={selectedClient?.online ? "connected-dot" : "disconnected-dot"} aria-hidden="true" />
                {selectedClient?.online ? "Online" : "Offline"}
              </span>
            </span>
            <span className="client-assignment-id">Device ID <code>{device}</code></span>
          </div>
        )}
      </div>
      {device && !assignment && !notice && <p className="client-assignment-feedback" role="status">Loading assignments?</p>}
      {assignment && <>
        <div className="client-assignment-groups">
          {groups.map(({ kind, title, icon: Icon, empty, schedules }) => (
            <section className="client-assignment-card" aria-labelledby={`client-assignments-${kind}`} key={kind}>
              <div className="client-assignment-card-heading">
                <span className="client-assignment-icon"><Icon size={19} aria-hidden="true" /></span>
                <h4 id={`client-assignments-${kind}`}>{title}</h4>
                <span className="client-assignment-count">{selected[kind]} selected</span>
              </div>
              {schedules.length === 0 ? <p className="client-assignment-empty">{empty}</p> : (
                <div className="client-assignment-rows">
                  {schedules.map(schedule => {
                    const checked = assignment[kind].includes(schedule.id);
                    return (
                      <label className="client-assignment-row" data-selected={checked} key={schedule.id}>
                        <input type="checkbox" checked={checked} disabled={busy} onChange={event => {
                          const checked = event.target.checked;
                          setNotice(null);
                          setAssignment(current => current && ({ ...current, [kind]: checked
                            ? [...current[kind], schedule.id] : current[kind].filter(id => id !== schedule.id) }));
                        }} />
                        <Icon size={16} aria-hidden="true" />
                        <span className="client-assignment-row-copy">
                          <b>{schedule.name}</b>
                          <span>{schedule.description}{schedule.enabled === false ? " ? Disabled" : ""}</span>
                        </span>
                      </label>
                    );
                  })}
                </div>
              )}
            </section>
          ))}
        </div>
        <div className="client-assignment-footer">
          <p aria-live="polite"><b>{selected.announcements + selected.advertisements}</b> total selected</p>
          <button type="button" className="primary" disabled={busy} onClick={() => void save()}>
            {busy ? "Saving?" : "Save Assignments"}
          </button>
        </div>
      </>}
      {notice && (
        <p className="client-assignment-feedback" data-kind={notice.kind} role={notice.kind === "error" ? "alert" : "status"}>
          {notice.kind === "success" && <Check size={16} aria-hidden="true" />}
          {notice.text}
        </p>
      )}
    </section>
  );
}

function RemoteControllerDownload() {
  const [installer, setInstaller] = useState<Awaited<ReturnType<typeof window.twc.remoteInstaller>>>();
  const [error, setError] = useState(false);
  useEffect(() => {
    let active = true;
    void window.twc.remoteInstaller().then(value => {
      if (active) setInstaller(value);
    }).catch(() => {
      if (active) setError(true);
    });
    return () => { active = false; };
  }, []);

  return (
    <section className="panel form-panel client-download-panel">
      <h3>TWC Spotify Client</h3>
      {installer ? (
        <>
          <div className="setting-readonly"><strong>Latest version</strong><span>{installer.version}</span></div>
          <p><a href={installer.url} target="_blank" rel="noreferrer">Download Windows installer</a></p>
          <details className="settings-advanced"><summary>Installer SHA-256</summary><code style={{ overflowWrap: "anywhere" }}>{installer.sha256}</code></details>
        </>
      ) : (
        <p role="status">{error ? "Could not check GitHub for the installer. Reopen LAN Remote to retry." : installer === null ? "The Windows installer is not available in a published release yet." : "Checking for the latest version…"}</p>
      )}
      <h4>Client installation and secure connection</h4>
      <ol>
        <li>Enable LAN Remote Access on the Main Scheduler PC and keep the Scheduler running.</li>
        <li>Download and install TWC Spotify Client on the other Windows computer.</li>
        <li>Open TWC Spotify Client and select the Main Scheduler from the available Scheduler list, or enter its LAN IP address.</li>
        <li>Verify the Scheduler identity by independently comparing its CA fingerprint with the fingerprint displayed by the Main Scheduler.</li>
        <li>Once the Scheduler identity is verified, click <strong>Request Secure Enrollment</strong> on the Client.</li>
        <li>On the Main Scheduler PC, open Settings and locate <strong>Secure Enrollment Requests</strong>.</li>
        <li>Verify the Client comparison code and approve the enrollment request.</li>
        <li>Wait for the Client to retrieve its certificate and complete secure activation.</li>
        <li>Confirm that the Client displays <strong>Online — Secure mTLS · Port 38944</strong>.</li>
      </ol>
      <h4>Important note</h4>
      <ul>
        <li>Keep the Main Scheduler running during enrollment and connection.</li>
        <li>Secure enrollment requires Admin approval.</li>
        <li>Do not use Legacy Pairing for a new Secure Enrollment setup.</li>
        <li>Once enrolled, the Client should reconnect securely when the Scheduler becomes available again.</li>
      </ul>
    </section>
  );
}

export default function App() {
  const [page, setPage] = useState<Page>("Home"),
    [settingsTab, setSettingsTab] = useState("general"),
    [data, setData] = useState<any>(seed),
    [branding, setBranding] = useState<any>({ pharmacyName: "TWC Stafford", pharmacyLogo: "", pharmacyIcon: "", version: "" }),
    [updateStatus, setUpdateStatus] = useState<any>({ status: "idle", currentVersion: "…", message: "Loading update status…" }),
    [releaseNotesRequest, setReleaseNotesRequest] = useState(0),
    [backupStatus, setBackupStatus] = useState<any>(null),
    [restoreBackupPreview, setRestoreBackupPreview] = useState<any>(null),
    [spotify, setSpotify] = useState<any>({
      connected: false,
      message: "Checking...",
    }),
    [playback, setPlayback] = useState<any>(null),
    [deviceInfo, setDeviceInfo] = useState<{
      computerName: string | null;
      spotifyRunning: boolean | null;
    }>({ computerName: null, spotifyRunning: null }),
    [openingSpotify, setOpeningSpotify] = useState(false),
    [spotifyOpenError, setSpotifyOpenError] = useState(""),
    [playbackError, setPlaybackError] = useState(""),
    [playbackPending, setPlaybackPending] = useState(false),
    [playbackStage, setPlaybackStage] = useState(""),
    [volumeDraft, setVolumeDraft] = useState<number | null>(null),
    [localNow, setLocalNow] = useState(() => new Date()),
    [todayPlaylist, setTodayPlaylist] = useState({ title: "Loading today’s playlist…", detail: "" }),
    [toast, setToast] = useState(""),
    [modal, setModal] = useState<Schedule | null | false>(false),
    [exceptionModal, setExceptionModal] = useState<"new" | number | null>(null),
    [spotifyAuthorizationStage, setSpotifyAuthorizationStage] = useState<"starting" | "waiting" | "connecting" | null>(null),
    [spotifyAuthorizationError, setSpotifyAuthorizationError] = useState(""),
    [drawerOpen, setDrawerOpen] = useState(false);
  const [announcementBusy, setAnnouncementBusy] = useState(false),
    [announcementAudio, setAnnouncementAudio] =
      useState<HTMLAudioElement | null>(null),
    [announcementScheduleForm, setAnnouncementScheduleForm] = useState<any>({
      id: "",
      name: "",
      days: [] as string[],
      start: "09:00",
      end: "17:00",
      firstAnnouncementId: "",
      secondAnnouncementId: "",
      enabled: true,
    }),
    [announcementDurations, setAnnouncementDurations] = useState<
      Record<string, number>
    >({});
  const announcementPlayback = useRef<{ wasPlaying: boolean; active: boolean }>(
    {
      wasPlaying:
        localStorage.getItem("twc-announcement-window-was-playing") === "1",
      active: false,
    },
  );
  useEffect(() => {
    const editableTextSelector = [
      'input:not([type])',
      'input[type="text"]',
      'input[type="search"]',
      'input[type="email"]',
      'input[type="url"]',
      'input[type="tel"]',
      "textarea",
      '[contenteditable]:not([contenteditable="false"])',
    ].join(",");
    const applyAustralianSpellcheck = (root: ParentNode) => {
      if (root instanceof Element && root.matches(editableTextSelector)) {
        root.setAttribute("spellcheck", "true");
        root.setAttribute("lang", "en-AU");
      }
      root.querySelectorAll(editableTextSelector).forEach((field) => {
        field.setAttribute("spellcheck", "true");
        field.setAttribute("lang", "en-AU");
      });
    };

    document.documentElement.lang = "en-AU";
    applyAustralianSpellcheck(document.body);
    const observer = new MutationObserver((records) => {
      for (const record of records) {
        record.addedNodes.forEach((node) => {
          if (node instanceof Element) applyAustralianSpellcheck(node);
        });
      }
    });
    observer.observe(document.body, { childList: true, subtree: true });
    return () => observer.disconnect();
  }, []);
  const [audioActivity, setAudioActivity] = useState<Awaited<ReturnType<typeof window.twc.audioActivity>> | null>(null);
  const spotifyControlsBlocked = !audioActivity || audioActivity.blocked;
  useEffect(() => {
    let initial = true;
    const unsubscribe = window.twc.onAudioActivity((status) => {
      initial = false;
      setAudioActivity(status);
    });
    void window.twc.audioActivity().then((status) => {
      if (initial) setAudioActivity(status);
    }).catch(() => undefined);
    return () => { initial = false; unsubscribe(); };
  }, []);
  const [announcementServiceStatus, setAnnouncementServiceStatus] = useState<any>({ running: false, busy: false, active: null, last: null, error: null });
  useEffect(() => {
    let live = true;
    const apply = (status: any) => { if (live) setAnnouncementServiceStatus(status); };
    void window.twc.announcementsStatus().then(apply).catch((error) => apply({ running: false, busy: false, active: null, last: null, error: String(error) }));
    const unsubscribe = window.twc.onAnnouncementsStatus(apply);
    return () => { live = false; unsubscribe(); };
  }, []);
  const [googleLocations, setGoogleLocations] = useState<any[]>([]),
    [googleHours, setGoogleHours] = useState<any>(null),
    [googleHoursSource, setGoogleHoursSource] = useState<any>(null),
    [googleBusy, setGoogleBusy] = useState(false),
    [googleImporting, setGoogleImporting] = useState(false),
    [googleResolutions, setGoogleResolutions] = useState<
      Record<string, string>
    >({}),
    [googleError, setGoogleError] = useState(""),
    [googlePreview, setGooglePreview] = useState<any>(null),
    [googleDemo, setGoogleDemoMode] = useState(false),
    [googleConnected, setGoogleConnected] = useState(false);
  const [announcementVolumeDrafts, setAnnouncementVolumeDrafts] = useState<
    Record<string, number>
  >({});
  const [activeTestAnnouncementId, setActiveTestAnnouncementId] = useState<
    string | null
  >(null);
  const [audioManagerSection, setAudioManagerSection] = useState<
    "announcements" | "advertisements"
  >("announcements");
  const [advertisementBusy, setAdvertisementBusy] = useState(false);
  const [audioEdit, setAudioEdit] = useState<AudioEdit | null>(null);
  const [advertisementVolumeDrafts, setAdvertisementVolumeDrafts] = useState<
    Record<string, number>
  >({});
  const [advertisementDurations, setAdvertisementDurations] = useState<
    Record<string, number>
  >({});
  const [activeTestAdvertisementId, setActiveTestAdvertisementId] = useState<
    string | null
  >(null);
  const [advertisementScheduleForm, setAdvertisementScheduleForm] =
    useState<any>(newAdvertisementScheduleForm);
  const advertisementAudioRef = useRef<HTMLAudioElement | null>(null);
  const advertisementTestGeneration = useRef(0);
  const advertisementTestBusy = useRef(false);
  const advertisementPlaybackWasPlaying = useRef(false);
  const advertisementLastTick = useRef<Date | null>(null);
  const advertisementClaimed = useRef(new Set<string>());
  const googleImportLock = useRef(false);
  const announcementActionLock = useRef(false);
  const activeAnnouncementAudioRef = useRef<HTMLAudioElement | null>(null);
  const activeAnnouncementIdRef = useRef<string | null>(null);
  const activeAnnouncementModeRef = useRef<"test" | "scheduled" | null>(null);
  const announcementGeneration = useRef(0);
  const announcementPlaybackStateCaptured = useRef(
    localStorage.getItem("twc-announcement-window-was-playing") === "1",
  );
  const canceledTestStartup = useRef(false);
  const spotifyRestorePromise = useRef<Promise<void> | null>(null);
  const playbackSyncVersion = useRef(0);
  const playbackRequestInFlight = useRef(false);
  const playbackActionLock = useRef(false);
  const spotifyAuthorizationPending = useRef(false);
  const weeklyCsvInput = useRef<HTMLInputElement>(null);
  const holidayCsvInput = useRef<HTMLInputElement>(null);
  const [playlistRefreshBusy, setPlaylistRefreshBusy] = useState(false);
  const [pendingDefaultPlaylist, setPendingDefaultPlaylist] = useState<string | null>(null);
  const currentDefaultPlaylist = pendingDefaultPlaylist ?? data.settings.defaultPlaylist;
  async function setDefaultPlaylist(playlistId: string) {
    setPendingDefaultPlaylist(playlistId);
    try {
      const selection = await window.twc.setDefaultPlaylist(playlistId);
      setData((current: any) => ({ ...current, settings: { ...current.settings, ...selection } }));
    } catch (error) {
      notify(`Could not save the default playlist: ${String(error)}`);
    } finally {
      setPendingDefaultPlaylist(null);
    }
  }
  const saveQueue = useRef(Promise.resolve());
  const persist = (next: any, replaceDefaultPlaylist = false) => {
    const changes = Object.fromEntries(Object.entries(next).filter(([key, value]) =>
      key !== "settings" && key !== "logs" && value !== data[key]));
    const settings = Object.fromEntries(Object.entries(next.settings).filter(([key, value]) =>
      value !== data.settings[key]));
    const save = saveQueue.current.then(async () => {
      try {
        const latest = await window.twc.load();
        const merged = { ...latest, ...changes, settings: { ...latest.settings, ...settings } };
        await window.twc.save(merged, replaceDefaultPlaylist);
        setData((current: any) => ({
          ...current,
          ...changes,
          settings: {
            ...current.settings,
            ...settings,
            ...(replaceDefaultPlaylist ? {} : {
              defaultPlaylist: current.settings.defaultPlaylist,
              defaultPlaylistUri: current.settings.defaultPlaylistUri,
            }),
          },
        }));
        return true;
      } catch (error) {
        const message = `Could not save application settings: ${String(error).replace(/^Error: .*?Error: |^Error: /, "")}`;
        notify(message);
        void window.twc.log("error", message).catch(() => undefined);
        return false;
      }
    });
    saveQueue.current = save.then(() => undefined);
    return save;
  };
  const stopTestAdvertisement = () => {
    const generation = advertisementTestGeneration.current++;
    advertisementTestBusy.current = false;
    const audio = advertisementAudioRef.current;
    if (audio) {
      audio.onended = null;
      audio.onerror = null;
      audio.pause();
      audio.currentTime = 0;
    }
    advertisementAudioRef.current = null;
    setActiveTestAdvertisementId(null);
    restoreSpotifyAfterAdvertisement(finishRendererAudio("advertisement", generation));
  };
  const logAdvertisementTest = (level: string, message: string) => {
    void window.twc.log(level, `Advertisement: ${message}`).catch(() => undefined);
  };
  async function pauseSpotifyForAudio() {
    let lastError: unknown;
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        const before = await window.twc.spotifyPlayback();
        if (!before?.is_playing) return;
        await window.twc.spotifyControl("pause");
        await new Promise((resolve) => window.setTimeout(resolve, 500));
        const after = await window.twc.spotifyPlayback();
        if (!after?.is_playing) return;
        lastError = new Error(`Spotify did not confirm the pause command.`);
      } catch (error) {
        lastError = error;
        if (!/network request failed|request timed out|\(429\)|\(5\d\d\)|did not confirm/i.test(String(error))) throw error;
      }
      if (attempt < 3) await new Promise((resolve) => window.setTimeout(resolve, attempt * 750));
    }
    throw lastError instanceof Error ? lastError : new Error(String(lastError || `Spotify pause command failed.`));
  }
  function finishRendererAudio(
    kind: "announcement" | "advertisement",
    generation: number,
  ): Promise<void> {
    if (generation < 1) return Promise.resolve();
    return window.twc.setRendererAudioActivity(kind, generation, false)
      .catch((error) => notify(String(error)));
  }
  function restoreSpotifyAfterAdvertisement(released = Promise.resolve()) {
    const shouldResume = advertisementPlaybackWasPlaying.current;
    advertisementPlaybackWasPlaying.current = false;
    if (!shouldResume) return;
    void released.then(() => window.twc.resumeSpotifyAfterAudio()).catch((error: any) => {
      notify(`Advertisement finished, but Spotify could not be resumed: ${String(error).replace(/^Error: /, "")}`);
    });
  }
  const testAdvertisement = async (id: string) => {
    if (activeTestAdvertisementId === id) {
      logAdvertisementTest("info", "test stopped by user");
      stopTestAdvertisement();
      return false;
    }
    if (advertisementAudioRef.current || advertisementTestBusy.current) {
      stopTestAdvertisement();
    }
    const generation = ++advertisementTestGeneration.current;
    const isCurrent = () => generation === advertisementTestGeneration.current;
    advertisementTestBusy.current = true;
    try {
      if (typeof id !== "string" || !/^[\w-]{36}$/.test(id)) throw new Error("The advertisement ID is invalid.");
      if (announcementPlayback.current.active || announcementWindowActive(data.announcementSchedules || [], new Date())) {
        notify("Advertisement preview is unavailable during a scheduled announcement.");
        return false;
      }
      const scheduler = await window.twc.schedulerStatus();
      if (!isCurrent()) return false;
      if (scheduler.quiet) {
        notify("Advertisement preview is blocked during Quiet Hours.");
        return false;
      }
      const item = (data.advertisements || []).find((entry: any) => entry.id === id);
      if (!item || !item.enabled) throw new Error("The advertisement is missing or disabled.");
      const src = await window.twc.advertisementsAudio(id);
      if (!isCurrent()) return false;
      if (typeof src !== "string" || !/^data:audio\/(mpeg|wav);base64,/.test(src)) throw new Error("The advertisement audio file is empty or has an unsupported format.");
      if (spotify.connected) {
        const state = await window.twc.spotifyPlayback();
        if (!isCurrent()) return false;
        advertisementPlaybackWasPlaying.current = state?.is_playing === true;
        if (state?.is_playing) await pauseSpotifyForAudio();
      }
      if (!isCurrent()) {
        restoreSpotifyAfterAdvertisement();
        return false;
      }
      const audio = new Audio(src);
      audio.volume = Math.max(0, Math.min(100, Number(advertisementVolumeDrafts[id] ?? item.volume ?? 100))) / 100;
      advertisementAudioRef.current = audio;
      setActiveTestAdvertisementId(id);
      const finish = (success: boolean) => {
        if (!isCurrent()) return;
        advertisementAudioRef.current = null;
        setActiveTestAdvertisementId(null);
        advertisementTestBusy.current = false;
        logAdvertisementTest(success ? "info" : "error", `test playback ${success ? "completed" : "failed"}; advertisement ID ${id}`);
        restoreSpotifyAfterAdvertisement(finishRendererAudio("advertisement", generation));
        if (!success) notify("The advertisement preview could not be played. Check that the audio file is valid.");
      };
      audio.onended = () => finish(true);
      audio.onerror = () => finish(false);
      await window.twc.setRendererAudioActivity("advertisement", generation, true, advertisementPlaybackWasPlaying.current);
      if (!isCurrent()) { finishRendererAudio("advertisement", generation); return false; }
      await audio.play();
      if (!isCurrent()) return false;
      if (audio.paused) throw new Error("The audio player did not enter the playing state.");
      logAdvertisementTest("info", `test playback started; advertisement ID ${id}; Spotify paused`);
      return true;
    } catch (error) {
      if (!isCurrent()) return false;
      advertisementAudioRef.current = null;
      setActiveTestAdvertisementId(null);
      advertisementTestBusy.current = false;
      logAdvertisementTest("error", `test playback failed; ${String(error)}`);
      restoreSpotifyAfterAdvertisement(finishRendererAudio("advertisement", generation));
      notify(`Advertisement preview failed: ${String(error).replace(/^Error: /, "")}`);
      return false;
    } finally {
      if (isCurrent()) advertisementTestBusy.current = false;
    }
  };
  useEffect(() => {
    if (!activeTestAdvertisementId) return;
    let checkInFlight = false;
    const guardQuietHours = () => {
      if (checkInFlight) return;
      checkInFlight = true;
      void window.twc
        .schedulerStatus()
        .then((status) => {
          if (status.quiet && advertisementAudioRef.current) {
            logAdvertisementTest("warn", "preview stopped because Quiet Hours became active");
            stopTestAdvertisement();
            notify("Advertisement preview stopped because Quiet Hours became active.");
          }
        })
        .catch((error) => {
          if (!advertisementAudioRef.current) return;
          logAdvertisementTest("error", `could not verify Quiet Hours; preview stopped fail-safe; ${String(error)}`);
          stopTestAdvertisement();
          notify("Advertisement preview stopped because Quiet Hours could not be verified.");
        })
        .finally(() => { checkInFlight = false; });
    };
    guardQuietHours();
    const timer = window.setInterval(guardQuietHours, 1000);
    return () => window.clearInterval(timer);
  }, [activeTestAdvertisementId]);
  const updateAdvertisement = async (
    id: string,
    patch: Record<string, unknown>,
  ) => {
    const advertisements = (data.advertisements || []).map((item: any) =>
      item.id === id ? { ...item, ...patch } : item,
    );
    await persist({ ...data, advertisements });
  };
  const saveAdSchedule = () => {
    const schedule = {
      ...advertisementScheduleForm,
      id: advertisementScheduleForm.id || crypto.randomUUID(),
      name: advertisementScheduleForm.name.trim(),
    };
    const issue = validateAdvertisementSchedule(schedule);
    if (issue) {
      notify(issue);
      return;
    }
    const availableIds = new Set(
      (data.advertisements || [])
        .filter((item: any) => item.enabled)
        .map((item: any) => item.id),
    );
    if (schedule.advertisementIds.some((id: string) => !availableIds.has(id))) {
      notify("Choose only enabled advertisements from the library.");
      return;
    }
    void persist({
      ...data,
      advertisementSchedules: saveAdvertisementSchedule(
        data.advertisementSchedules || [],
        schedule,
      ),
    });
    setAdvertisementScheduleForm(newAdvertisementScheduleForm());
  };
  useEffect(
    () => () => {
      const audio = advertisementAudioRef.current;
      if (audio) {
        audio.pause();
        audio.src = "";
      }
    },
    [],
  );
  const notify = (s: string) => {
    setToast(s);
    window.setTimeout(() => setToast(""), 4500);
  };
  useEffect(() => {
    if (announcementServiceStatus.error) notify(announcementServiceStatus.error);
  }, [announcementServiceStatus.error]);
  function restoreSpotifyAfterAnnouncement(released = Promise.resolve()) {
    const shouldResume = announcementPlayback.current.wasPlaying;
    canceledTestStartup.current = false;
    if (!shouldResume) {
      announcementPlaybackStateCaptured.current = false;
      localStorage.removeItem("twc-announcement-window-was-playing");
      return;
    }
    const generation = announcementGeneration.current;
    let pending: Promise<void>;
    pending = released.then(() => window.twc.resumeSpotifyAfterAudio())
      .then(() => {
        if (announcementGeneration.current === generation) {
          announcementPlayback.current.wasPlaying = false;
          announcementPlaybackStateCaptured.current = false;
          localStorage.removeItem("twc-announcement-window-was-playing");
        }
      })
      .catch(() =>
        notify("Announcement finished, but Spotify could not be resumed."),
      )
      .finally(() => {
        if (spotifyRestorePromise.current === pending)
          spotifyRestorePromise.current = null;
      });
    spotifyRestorePromise.current = pending;
  }
  function stopTestAnnouncement() {
    if (activeAnnouncementModeRef.current !== "test") return;
    const generation = announcementGeneration.current++;
    const audio = activeAnnouncementAudioRef.current;
    if (audio) {
      audio.onended = null;
      audio.onerror = null;
      audio.pause();
      audio.currentTime = 0;
    }
    activeAnnouncementAudioRef.current = null;
    activeAnnouncementIdRef.current = null;
    activeAnnouncementModeRef.current = null;
    setAnnouncementAudio(null);
    setActiveTestAnnouncementId(null);
    announcementPlayback.current.active = false;
    canceledTestStartup.current = announcementActionLock.current;
    const released = finishRendererAudio("announcement", generation);
    if (!announcementActionLock.current) restoreSpotifyAfterAnnouncement(released);
  }
  async function playAnnouncement(
    id: string,
    resumeAfter = true,
    preservePrevious = false,
    mode: "test" | "scheduled" = "test",
  ) {
    const previousMode = activeAnnouncementModeRef.current;
    if (
      previousMode === "scheduled" ||
      (mode === "test" &&
        announcementWindowActive(data.announcementSchedules || [], new Date()))
    ) {
      notify(
        previousMode === "scheduled"
          ? "A scheduled announcement is playing."
          : "Testing is unavailable during a scheduled announcement window.",
      );
      return false;
    }
    if (advertisementAudioRef.current) stopTestAdvertisement();
    const pendingRestore = spotifyRestorePromise.current;
    const replacingTest =
      previousMode === "test" ||
      canceledTestStartup.current ||
      !!pendingRestore;
    canceledTestStartup.current = false;
    if (replacingTest && activeAnnouncementAudioRef.current) {
      const previousAudio = activeAnnouncementAudioRef.current;
      previousAudio.onended = null;
      previousAudio.onerror = null;
      previousAudio.pause();
      previousAudio.currentTime = 0;
      finishRendererAudio("announcement", announcementGeneration.current);
    }
    const generation = ++announcementGeneration.current;
    announcementActionLock.current = true;
    activeAnnouncementModeRef.current = mode;
    activeAnnouncementAudioRef.current = null;
    activeAnnouncementIdRef.current = id;
    setAnnouncementAudio(null);
    setActiveTestAnnouncementId(mode === "test" ? id : null);
    announcementPlayback.current.active = true;
    const restoreCanceledTest = () => {
      if (
        generation !== announcementGeneration.current &&
        activeAnnouncementModeRef.current === null &&
        !activeAnnouncementAudioRef.current
      ) {
        announcementActionLock.current = false;
        announcementPlayback.current.active = false;
        restoreSpotifyAfterAnnouncement();
      }
    };
    try {
      if (pendingRestore) await pendingRestore;
      if (generation !== announcementGeneration.current) {
        restoreCanceledTest();
        return false;
      }
      if (spotify.connected) {
        const state = await window.twc.spotifyPlayback();
        if (generation !== announcementGeneration.current) {
          restoreCanceledTest();
          return false;
        }
        if (
          !preservePrevious &&
          (!replacingTest || !announcementPlaybackStateCaptured.current)
        ) {
          announcementPlayback.current.wasPlaying = !!state?.is_playing;
          announcementPlaybackStateCaptured.current = true;
          if (announcementPlayback.current.wasPlaying)
            localStorage.setItem("twc-announcement-window-was-playing", "1");
        }
        if (state?.is_playing) await pauseSpotifyForAudio();
      }
      if (generation !== announcementGeneration.current) {
        restoreCanceledTest();
        return false;
      }
      const src = await window.twc.announcementsAudio(id);
      if (generation !== announcementGeneration.current) {
        restoreCanceledTest();
        return false;
      }
      const item = (data.announcements || []).find(
        (announcement: any) => announcement.id === id,
      );
      const configuredVolume =
        announcementVolumeDrafts[id] ?? item?.volume ?? 100;
      const audio = new Audio(src);
      audio.volume = Math.max(0, Math.min(100, Number(configuredVolume))) / 100;
      activeAnnouncementAudioRef.current = audio;
      setAnnouncementAudio(audio);
      const finish = (success: boolean) => {
        if (generation !== announcementGeneration.current) return;
        activeAnnouncementAudioRef.current = null;
        activeAnnouncementIdRef.current = null;
        activeAnnouncementModeRef.current = null;
        setAnnouncementAudio(null);
        setActiveTestAnnouncementId(null);
        announcementPlayback.current.active = false;
        announcementActionLock.current = false;
        const released = finishRendererAudio("announcement", generation);
        if (resumeAfter) restoreSpotifyAfterAnnouncement(released);
        if (!success)
          void window.twc.log(
            "error",
            "Announcement audio failed to play; Spotify remains paused until the scheduled end event.",
          );
      };
      audio.onended = () => finish(true);
      audio.onerror = () => {
        finish(false);
        notify(
          "The announcement could not be played. Check that the audio file is valid.",
        );
      };
      await window.twc.setRendererAudioActivity("announcement", generation, true, resumeAfter && announcementPlayback.current.wasPlaying);
      if (generation !== announcementGeneration.current) {
        finishRendererAudio("announcement", generation);
        restoreCanceledTest();
        return false;
      }
      await audio.play();
      if (generation === announcementGeneration.current)
        announcementActionLock.current = false;
      return generation === announcementGeneration.current;
    } catch (error) {
      if (generation !== announcementGeneration.current) {
        restoreCanceledTest();
        return false;
      }
      activeAnnouncementAudioRef.current = null;
      activeAnnouncementIdRef.current = null;
      activeAnnouncementModeRef.current = null;
      setAnnouncementAudio(null);
      setActiveTestAnnouncementId(null);
      announcementPlayback.current.active = false;
      announcementActionLock.current = false;
      const released = finishRendererAudio("announcement", generation);
      if (resumeAfter) restoreSpotifyAfterAnnouncement(released);
      void window.twc.log(
        "error",
        `Announcement playback failed: ${String(error)}`,
      );
      notify(
        `Announcement playback failed: ${String(error).replace(/^Error: /, "")}`,
      );
      return false;
    }
  }
  async function updateAnnouncement(
    id: string,
    patch: Record<string, unknown>,
  ) {
    const next = {
      ...data,
      announcements: (data.announcements || []).map((item: any) =>
        item.id === id ? { ...item, ...patch } : item,
      ),
    };
    await persist(next);
  }
  useEffect(() => {
    const randomKey = (scheduleId: string) => `twc-advertisement-random-next:${scheduleId}`;
    const randomMinutes = (schedule: any) => Math.floor(Math.random() * (schedule.maxIntervalMinutes - schedule.minIntervalMinutes + 1)) + schedule.minIntervalMinutes;
    const chooseAdvertisement = (schedule: any, advance = true) => {
      const ids = (schedule.advertisementIds || []).filter((id: string) => (data.advertisements || []).some((item: any) => item.id === id && item.enabled));
      if (!ids.length) return null;
      if (!schedule.rotate || ids.length === 1) return ids[0];
      const countKey = `twc-advertisement-rotation:${schedule.id}`;
      const count = Number(localStorage.getItem(countKey) || 0);
      if (advance) localStorage.setItem(countKey, String(count + 1));
      return ids[count % ids.length];
    };
    const tick = () => {
      const now = new Date();
      const minute = new Date(now.getFullYear(), now.getMonth(), now.getDate(), now.getHours(), now.getMinutes());
      if (advertisementLastTick.current?.getTime() === minute.getTime()) return;
      advertisementLastTick.current = minute;
      for (const schedule of data.advertisementSchedules || []) {
        if (!advertisementInWindow(schedule, now)) continue;
        let due = fixedAdvertisementDue(schedule, now);
        let occurrenceKey = `${schedule.id}:${minute.getTime()}`;
        if (schedule.type === "random") {
          const storageKey = randomKey(schedule.id);
          let nextAt = Number(localStorage.getItem(storageKey) || 0);
          if (!nextAt) {
            nextAt = now.getTime() + randomMinutes(schedule) * 60_000;
            localStorage.setItem(storageKey, String(nextAt));
          }
          due = now.getTime() >= nextAt;
          if (due) {
            if (now.getTime() - nextAt > 60_000) {
              const next = now.getTime() + randomMinutes(schedule) * 60_000;
              localStorage.setItem(storageKey, String(next));
              void window.twc.log("warn", `Skipped an expired random advertisement occurrence for "${schedule.name}" after a clock gap or sleep; the next occurrence is scheduled normally.`);
              continue;
            }
            occurrenceKey = `${schedule.id}:${Math.floor(nextAt / 60_000)}`;
            localStorage.setItem(storageKey, String(now.getTime() + randomMinutes(schedule) * 60_000));
          }
        }
        if (!due) continue;
        const claimKey = `twc-advertisement:${occurrenceKey}`;
        if (advertisementClaimed.current.has(claimKey) || localStorage.getItem(claimKey)) continue;
        advertisementClaimed.current.add(claimKey);
        localStorage.setItem(claimKey, "1");
        const id = chooseAdvertisement(schedule);
        if (!id) {
          void window.twc.log("error", `Scheduled advertisement audio is missing or disabled for "${schedule.name}".`);
          continue;
        }
        void window.twc.dispatchScheduledAdvertisement(schedule.id, id, minute.getTime()).catch(error => window.twc.log("error", `Scheduled advertisement dispatch failed: ${String(error)}`));
      }
      const upcoming: [string, number, string | null][] = (data.advertisementSchedules || [])
        .filter((schedule: any) => schedule.enabled)
        .map((schedule: any) => [schedule.id, schedule.type === "random" ? Number(localStorage.getItem(randomKey(schedule.id)) || 0) : 0,
          chooseAdvertisement(schedule, false)]);
      void window.twc.reportRandomAdvertisementTimes(upcoming).catch(() => undefined);
    };
    tick();
    const timer = window.setInterval(tick, 1000);
    return () => window.clearInterval(timer);
  }, [data.advertisementSchedules, data.advertisements, data.announcementSchedules, spotify.connected]);
  useEffect(() => {
    for (const item of data.announcements || [])
      void window.twc
        .announcementsAudio(item.id)
        .then((src) => {
          const audio = new Audio();
          audio.src = src;
          audio.onloadedmetadata = () =>
            setAnnouncementDurations((prev) => ({
              ...prev,
              [item.id]: audio.duration,
            }));
        })
        .catch(() => undefined);
  }, [data.announcements]);
  useEffect(() => {
    for (const item of data.advertisements || [])
      void window.twc
        .advertisementsAudio(item.id)
        .then((src) => {
          const audio = new Audio();
          audio.src = src;
          audio.onloadedmetadata = () =>
            setAdvertisementDurations((prev) => ({
              ...prev,
              [item.id]: audio.duration,
            }));
        })
        .catch(() => undefined);
  }, [data.advertisements]);
  const openSpotifyDesktop = async () => {
    setOpeningSpotify(true);
    setSpotifyOpenError("");
    try {
      await window.twc.openSpotifyDesktop();
      await new Promise((resolve) => window.setTimeout(resolve, 1200));
      const info = await window.twc.deviceInfo();
      setDeviceInfo(info);
      if (info.spotifyRunning === false)
        setSpotifyOpenError(
          "Spotify did not start. Check that the desktop app is installed and try again.",
        );
      else if (info.spotifyRunning === null)
        setSpotifyOpenError(
          "Spotify was opened, but its status could not be checked.",
        );
      if (spotify.connected) {
        try {
          const state = await window.twc.spotifyPlayback(true);
          setPlayback(state);
          setPlaybackError("");
        } catch (error) {
          setPlayback(null);
          setPlaybackError(String(error).replace(/^Error: /, ""));
        }
      }
    } catch (error) {
      setSpotifyOpenError(String(error).replace(/^Error: /, ""));
    } finally {
      setOpeningSpotify(false);
    }
  };
  useEffect(() => {
    window.twc
      .load()
      .then((d) =>
        setData({
          ...seed,
          ...d,
          settings: { ...seed.settings, ...d.settings },
        }),
      )
      .catch((e) => notify(String(e)));
    window.twc.brandingLoad().then(setBranding).catch(() => undefined);
    window.twc
      .spotifyStatus()
      .then(applySpotifyStatus)
      .catch((e) => setSpotify({ connected: false, message: String(e) }));
    void (window.twc as any)
      .googleStatus()
      .then(async (status: any) => {
        setGoogleConnected(!!status.connected);
        if (status.connected) {
          try {
            setGoogleLocations(await (window.twc as any).googleLocations());
          } catch (e) {
            setGoogleError(String(e).replace(/^Error: /, ""));
          }
        }
      })
      .catch(() => undefined);
    const reportRendererError = (event: ErrorEvent) =>
      void window.twc.log("error", `Renderer error: ${event.message}`);
    const reportRejectedPromise = (event: PromiseRejectionEvent) =>
      void window.twc.log(
        "error",
        `Renderer promise failed: ${String(event.reason)}`,
      );
    window.addEventListener("error", reportRendererError);
    window.addEventListener("unhandledrejection", reportRejectedPromise);
    return () => {
      window.removeEventListener("error", reportRendererError);
      window.removeEventListener("unhandledrejection", reportRejectedPromise);
    };
  }, []);
  useEffect(() => window.twc.onSpotifyHealth((status: any) => {
    setSpotify((current: any) => ({
      ...current,
      ...status,
      recoveryMessage: status.message,
      name: status.state === "disconnected" || status.state === "authentication-required" ? undefined : current.name,
    }));
    if (status.state === "authentication-required" || status.state === "no-playback-device") setPlaybackError(status.message);
  }), []);
  useEffect(() => window.twc.onSpotifyAuthorizationStage(stage => {
    if (spotifyAuthorizationPending.current) setSpotifyAuthorizationStage(stage);
  }), []);
  useEffect(() => window.twc.onSpotifyPlaybackStage(setPlaybackStage), []);
  useEffect(() => {
    const unsubscribe = window.twc.onUpdaterStatus(setUpdateStatus);
    void window.twc.updaterStatus().then(setUpdateStatus).catch(() => undefined);
    return unsubscribe;
  }, []);
  useEffect(() => {
    const unsubscribe = window.twc.onBackupStatus(setBackupStatus);
    void window.twc.backupStatus().then((status) => { if (status) setBackupStatus(status); else notify("Backup service is unavailable."); }).catch((error) => notify(`Backup service unavailable: ${String(error).replace(/^Error: /, "")}`));
    return unsubscribe;
  }, []);
  useEffect(() => { if (backupStatus?.lastError) notify(`Backup issue: ${backupStatus.lastError}`); }, [backupStatus?.lastError]);
  useEffect(() => {
    if (["checking", "current", "available", "downloaded", "error"].includes(updateStatus.status)) notify(updateStatus.message);
    else if (updateStatus.status === "downloading" && updateStatus.percent > 0 && updateStatus.percent % 10 === 0) notify(updateStatus.message);
  }, [updateStatus.status, updateStatus.percent]);
  useEffect(() => {
    let active = true;
    const refreshDeviceInfo = () => {
      void window.twc
        .deviceInfo()
        .then((info) => {
          if (active) setDeviceInfo(info);
        })
        .catch(() => {
          if (active)
            setDeviceInfo({ computerName: null, spotifyRunning: null });
        });
    };
    refreshDeviceInfo();
    const timer = window.setInterval(refreshDeviceInfo, 5000);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, []);
  useEffect(() => {
    if (page === "Logs")
      void window.twc
        .logsLoad()
        .then((logs) => setData((current: any) => ({ ...current, logs })))
        .catch((e) => notify(String(e)));
  }, [page]);
  const playlists = data.playlists || [];
  const defaultList = playlists.find(
    (p: any) => p.id === currentDefaultPlaylist,
  );
  useEffect(() => {
    const interval = Number(data.settings.googleSyncMinutes || 0);
    if (
      !googleConnected ||
      googleDemo ||
      !interval ||
      !data.settings.googleLocation
    )
      return;
    const timer = window.setInterval(() => {
      const last = Date.parse(data.settings.googleLastSync || "");
      if (!Number.isFinite(last) || Date.now() - last >= interval * 60000)
        void googleRefresh();
    }, 60000);
    return () => window.clearInterval(timer);
  }, [
    googleConnected,
    googleDemo,
    data.settings.googleLocation,
    data.settings.googleLastSync,
    data.settings.googleSyncMinutes,
  ]);
  const nextSchedule = useMemo(
    () => dashboardNextAction(data.settings, data.schedules, data.exceptions || [], localNow, {
      announcementSchedules: data.announcementSchedules || [],
      advertisementSchedules: data.advertisementSchedules || [],
      announcements: data.announcements || [],
      advertisements: data.advertisements || [],
      randomTimes: new Map((data.advertisementSchedules || []).filter((schedule: any) => schedule.type === "random")
        .map((schedule: any) => [schedule.id, Number(localStorage.getItem(`twc-advertisement-random-next:${schedule.id}`) || 0)])),
      timeZone: typeof data.settings.timezone === "string" && data.settings.timezone
        ? data.settings.timezone : Intl.DateTimeFormat().resolvedOptions().timeZone,
    }),
    [data.settings, data.schedules, data.exceptions, data.announcementSchedules, data.advertisementSchedules,
      data.announcements, data.advertisements, localNow],
  );
  const dashboardMinute = Math.floor(localNow.getTime() / 60_000);
  useEffect(() => {
    if (page !== "Home") return;
    if (typeof window.twc.todayPlaylist !== "function") {
      setTodayPlaylist({ title: "Today’s playlist unavailable", detail: "Restart the Scheduler to update this card." });
      return;
    }
    let active = true;
    void window.twc.todayPlaylist().then(playlist => {
      if (active) setTodayPlaylist(playlist);
    }).catch(() => {
      if (active) setTodayPlaylist({ title: "Today’s playlist unavailable", detail: "" });
    });
    return () => { active = false; };
  }, [page, dashboardMinute, data.schedules, data.exceptions, data.playlists, data.settings.schedulerEnabled,
    data.settings.defaultPlaylist, data.settings.timezone]);
  useEffect(() => {
    let active = true;
    let lastStatusCheck = 0;
    const refresh = async () => {
      setLocalNow(new Date());
      if (!spotify.connected) {
        setPlayback(null);
        return;
      }
      if (Date.now() - lastStatusCheck >= 60000) {
        lastStatusCheck = Date.now();
        void window.twc
          .spotifyStatus()
          .then((status) => {
            if (active) applySpotifyStatus(status);
          })
          .catch(() => undefined);
      }
      if (playbackRequestInFlight.current) return;
      playbackRequestInFlight.current = true;
      const version = playbackSyncVersion.current;
      try {
        const state = await window.twc.spotifyPlayback(true);
        if (active && version === playbackSyncVersion.current) {
          setPlayback(state);
          setPlaybackError("");
        }
      } catch (e) {
        if (active && version === playbackSyncVersion.current) {
          setPlayback(null);
          setPlaybackError(String(e).replace(/^Error: /, ""));
        }
      } finally {
        playbackRequestInFlight.current = false;
      }
    };
    void refresh();
    let timer: number | undefined;
    const scheduleRefresh = () => {
      timer = window.setTimeout(
        async () => {
          await refresh();
          if (active) scheduleRefresh();
        },
        playbackPending ||
          (playbackStage &&
            !["playing", "paused", "playback-failed"].includes(playbackStage))
          ? 1000
          : 10000,
      );
    };
    scheduleRefresh();
    window.addEventListener("focus", refresh);
    return () => {
      active = false;
      if (timer !== undefined) window.clearTimeout(timer);
      window.removeEventListener("focus", refresh);
    };
  }, [spotify.connected, data.schedules, playbackPending, playbackStage]);
  async function playbackControl(action: string, value?: number) {
    if (playbackActionLock.current || spotifyControlsBlocked) return;
    playbackActionLock.current = true;
    const version = ++playbackSyncVersion.current;
    setPlaybackPending(true);
    try {
      if (action === "play") {
        setPlaybackError("Playback starting...");
        setPlaybackStage("playback-starting");
      }
      const state = await window.twc.spotifyControl(action, value);
      if (version === playbackSyncVersion.current) {
        setPlayback(state);
        setPlaybackError("");
        setPlaybackStage(state?.is_playing ? "playing" : "paused");
      }
    } catch (e) {
      const message = String(e).replace(/^Error: /, "");
      if (version === playbackSyncVersion.current) setPlaybackError(message);
      notify(message);
      if (/authorization|reconnect/i.test(message))
        void window.twc
          .spotifyStatus()
          .then(applySpotifyStatus)
          .catch(() => setSpotify({ connected: false, message }));
    } finally {
      playbackActionLock.current = false;
      setPlaybackPending(false);
    }
  }
  async function commitVolume() {
    if (volumeDraft === null) return;
    const value = volumeDraft;
    setVolumeDraft(null);
    await playbackControl("volume", value);
  }
  function applySpotifyStatus(status: Awaited<ReturnType<typeof window.twc.spotifyStatus>>) {
    setSpotify((current: any) => ({ ...status, name: status.name || (status.connected ? current.name : undefined) }));
  }
  async function connect() {
    if (spotifyAuthorizationPending.current) return;
    spotifyAuthorizationPending.current = true;
    setSpotifyAuthorizationStage("starting");
    setSpotifyAuthorizationError("");
    try {
      const status = await window.twc.spotifyConnect(data.settings.spotifyClientId || "");
      setSpotify(status);
    } catch (e) {
      setSpotifyAuthorizationError(String(e).replace(/^Error: .*?Error: |^Error: /, ""));
      return;
    } finally {
      spotifyAuthorizationPending.current = false;
      setSpotifyAuthorizationStage(null);
    }
    try {
      const playlists = await window.twc.playlists();
      if (await persist({ ...data, playlists })) notify("Spotify account verified and playlists loaded.");
    } catch (error) {
      notify(`Spotify connected. Playlist loading failed: ${String(error).replace(/^Error: /, "")}`);
    }
  }
  async function disconnect() {
    try {
      const status = await window.twc.spotifyDisconnect();
      setSpotify(status);
      setSpotifyAuthorizationError("");
      setPlayback(null);
      setPlaybackError("");
      notify(status.message);
    } catch (e) {
      notify(String(e));
    }
  }
  async function refreshPlaylists() {
    try {
      const ps = await window.twc.playlists();
      const next = { ...data, playlists: ps };
      if (await persist(next)) notify(`Loaded ${ps.length} playlists from Spotify.`);
    } catch (e) {
      notify(String(e));
      void window.twc.log("error", `Playlist refresh failed: ${String(e)}`);
    }
  }
  async function refreshPlaylistLibrary() {
    setPlaylistRefreshBusy(true);
    try { await refreshPlaylists(); }
    finally { setPlaylistRefreshBusy(false); }
  }
  async function audioTest() {
    try {
      const scheduler = await window.twc.schedulerStatus();
      if (scheduler.quiet) {
        notify("Audio test blocked during an active quiet-hours schedule.");
        return;
      }
      if (spotify.connected) {
        const current = await window.twc.spotifyPlayback();
        if (current?.is_playing) {
          notify(
            "Pause Spotify playback before running the audio output test.",
          );
          return;
        }
      }
      const context = new AudioContext();
      await context.resume();
      const oscillator = context.createOscillator();
      const gain = context.createGain();
      oscillator.frequency.value = 440;
      gain.gain.value = 0.08;
      oscillator.connect(gain);
      gain.connect(context.destination);
      oscillator.start();
      oscillator.stop(context.currentTime + 0.65);
      await new Promise((resolve) => (oscillator.onended = resolve));
      await context.close();
      notify(
        "Test tone was sent to the Windows default audio output. Confirm that you can hear it.",
      );
      void window.twc.log(
        "info",
        "Audio test tone sent to the default audio output.",
      );
    } catch (e) {
      const message = `Audio test failed: ${String(e).replace(/^Error: /, "")}`;
      notify(message);
      void window.twc.log("error", message);
    }
  }
  async function googleConnect() {
    setGoogleBusy(true);
    setGoogleError("");
    setGoogleDemoMode(false);
    setGoogleHoursSource(null);
    setGoogleHours(null);
    setGooglePreview(null);
    try {
      await (window.twc as any).googleConnect();
      setGoogleConnected(true);
      const locations = await (window.twc as any).googleLocations();
      setGoogleLocations(locations);
      notify(`Loaded ${locations.length} Business Profile locations.`);
    } catch (e) {
      setGoogleError(String(e).replace(/^Error: /, ""));
    } finally {
      setGoogleBusy(false);
    }
  }
  async function googleImportDesktopClient() {
    setGoogleBusy(true);
    setGoogleError("");
    try {
      const result = await (window.twc as any).googleImportDesktopClient();
      if (result.imported)
        notify(
          "Optional Desktop OAuth client credentials were encrypted in system storage. Connect Google again to retry authorization.",
        );
    } catch (e) {
      setGoogleError(String(e).replace(/^Error: /, ""));
    } finally {
      setGoogleBusy(false);
    }
  }
  async function googleRefresh() {
    setGoogleBusy(true);
    setGoogleError("");
    try {
      const location = googleLocations.find(
        (x) => x.name === data.settings.googleLocation,
      );
      if (!location)
        throw new Error("Select a Business Profile location first.");
      const fetched = await (window.twc as any).googleHours(location.name);
      setGoogleHours(parseBusinessHours(fetched));
      setGoogleHoursSource(null);
      setGoogleDemoMode(false);
      const next = {
        ...data,
        settings: {
          ...data.settings,
          googleLastSync: new Date().toISOString(),
          googleLocationTitle: fetched.title || location.title,
        },
      };
      await persist(next);
    } catch (e) {
      setGoogleError(String(e).replace(/^Error: /, ""));
    } finally {
      setGoogleBusy(false);
    }
  }
  function setGoogleDemo() {
    setGoogleDemoMode(true);
    setGoogleConnected(false);
    setGoogleHoursSource({
      id: "demo",
      title: demoBusinessHours.name,
      kind: "demo",
    });
    setGoogleLocations([{ name: "demo", title: demoBusinessHours.name }]);
    setGoogleHours(parseBusinessHours(demoBusinessHours));
    setGooglePreview(null);
    setGoogleError("");
  }
  async function importBusinessHoursCsv(
    event: any,
    expectedKind: "weekly" | "holidays",
  ) {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    try {
      if (file.size > 5 * 1024 * 1024)
        throw new Error("CSV file must be smaller than 5 MB.");
      const hours = parseBusinessHoursCsv(await file.text());
      if (expectedKind === "weekly" && hours.special.length)
        throw new Error(
          "This file contains holiday exception rows. Choose Upload Holiday Exceptions CSV instead.",
        );
      if (expectedKind === "holidays" && !hours.special.length)
        throw new Error(
          "No holiday exception rows were found. Choose Upload Weekly Hours CSV for recurring hours.",
        );
      const title = file.name.replace(/\.csv$/i, "") || "Business hours CSV";
      const id =
        title
          .toLowerCase()
          .normalize("NFKD")
          .replace(/[^a-z0-9]+/g, "-")
          .replace(/^-|-$/g, "")
          .slice(0, 80) || "hours-file";
      setGoogleHours(hours);
      setGoogleHoursSource({ id, title: `CSV  |  ${title}`, kind: "csv" });
      setGoogleDemoMode(false);
      setGooglePreview(null);
      setGoogleError("");
      notify(
        `Loaded ${file.name}. Review the business hours and import preview.`,
      );
    } catch (e) {
      setGoogleError(String(e).replace(/^Error: /, ""));
    }
  }
  function previewGoogleImport() {
    try {
      const location = googleHoursSource
        ? { name: googleHoursSource.id, title: googleHoursSource.title }
        : googleLocations.find(
            (x) => x.name === data.settings.googleLocation,
          ) || googleLocations[0];
      const result = importHoursAsSchedules(googleHours, {
        playlistId: data.settings.defaultPlaylist,
        playlistName:
          playlists.find((p: any) => p.id === data.settings.defaultPlaylist)
            ?.name || "",
        existing: data.schedules,
        existingExceptions: data.exceptions,
        locationName: location?.title,
        locationId: location?.name || "demo",
        sourceType: googleHoursSource?.kind === "csv" ? "csv" : "google",
      });
      const replaceIds = new Set(result.replacements);
      result.conflicts = result.schedules.flatMap((candidate: any) =>
        data.schedules.flatMap((existing: any) => {
          if (replaceIds.has(existing.id)) return [];
          if (!candidate.dates) {
            if (existing.dates) return [];
            return candidate.days
              .filter(
                (day: string) =>
                  existing.days?.includes(day) &&
                  schedulesConflict(
                    { ...candidate, days: [day] },
                    { ...existing, days: [day] },
                  ),
              )
              .map((day: string) => ({
                id: `${candidate.googleSourceId}|${existing.id}|${day}`,
                sourceId: candidate.googleSourceId,
                existingId: existing.id,
                location: location?.title || "Business Profile",
                day,
                candidate,
                existing,
              }));
          }
          return candidate.dates.flatMap((date: string) => {
            if (existing.dates && !existing.dates.includes(date)) return [];
            const atNoon = new Date(`${date}T12:00:00`);
            const weekday = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"][
              atNoon.getDay()
            ];
            return existing.days?.includes(weekday) &&
              schedulesConflict(
                { ...candidate, days: [weekday] },
                { ...existing, days: [weekday] },
              )
              ? [
                  {
                    id: `${candidate.googleSourceId}|${existing.id}|${date}`,
                    sourceId: candidate.googleSourceId,
                    existingId: existing.id,
                    location: location?.title || "Business Profile",
                    day: date,
                    candidate,
                    existing,
                  },
                ]
              : [];
          });
        }),
      );
      setGoogleResolutions({});
      setGooglePreview(result);
    } catch (e) {
      setGoogleError(String(e).replace(/^Error: /, ""));
    }
  }
  async function applyGoogleImport() {
    if (
      !googlePreview ||
      googleImportLock.current ||
      googlePreview.conflicts.some((x: any) => !googleResolutions[x.id])
    )
      return;
    googleImportLock.current = true;
    setGoogleImporting(true);
    setGoogleError("");
    try {
      const resolved = resolveGoogleImportPlan(
        googlePreview,
        data.schedules,
        data.exceptions,
        googlePreview.conflicts,
        googleResolutions,
      );
      const next = {
        ...data,
        schedules: resolved.schedules,
        exceptions: resolved.exceptions,
      };
      await window.twc.save(next);
      setData((current: any) => ({ ...current, schedules: next.schedules, exceptions: next.exceptions }));
      setGooglePreview(null);
      notify(
        `Applied ${resolved.acceptedCount} music periods and ${resolved.exceptionCount} holiday overrides. ${resolved.skippedCount} periods kept existing schedules.`,
      );
    } catch (e) {
      setGoogleError(
        `Could not apply schedule changes: ${String(e).replace(/^Error: /, "")}`,
      );
    } finally {
      googleImportLock.current = false;
      setGoogleImporting(false);
    }
  }
  function updateSetting(key: string, value: any) {
    persist({ ...data, settings: { ...data.settings, [key]: value } });
  }
  async function uploadBrandAsset(kind: "logo" | "icon") {
    try {
      const picked = await window.twc.brandingUpload(kind);
      if (!picked) return;
      if (kind === "logo" && picked.name && picked.dataUrl) {
        setBranding((current: any) => ({ ...current, pharmacyLogo: picked.name, pharmacyLogoPreview: picked.dataUrl }));
        return;
      }
      if (kind === "icon" && picked.sourceDataUrl) {
        const image = new Image();
        image.src = picked.sourceDataUrl;
        await image.decode();
        if (image.naturalWidth > 12000 || image.naturalHeight > 12000 || image.naturalWidth * image.naturalHeight > 40000000) throw new Error("This image is too large to process safely. Choose an image under 40 megapixels.");
        const variants: Record<number, string> = {};
        for (const size of [256, 128, 64, 32]) {
          const canvas = document.createElement("canvas");
          canvas.width = size;
          canvas.height = size;
          const context = canvas.getContext("2d");
          if (!context) throw new Error("Icon image processing is unavailable.");
          context.clearRect(0, 0, size, size);
          context.imageSmoothingEnabled = true;
          context.imageSmoothingQuality = "high";
          const scale = Math.min(size / image.naturalWidth, size / image.naturalHeight);
          const width = image.naturalWidth * scale;
          const height = image.naturalHeight * scale;
          context.drawImage(image, (size - width) / 2, (size - height) / 2, width, height);
          variants[size] = canvas.toDataURL("image/png").split(",")[1];
        }
        const saved = await window.twc.brandingStoreIcon(variants);
        setBranding((current: any) => ({ ...current, pharmacyIcon: saved.name, pharmacyIconPreview: saved.previews[256], pharmacyIconSizes: { 128: saved.previews[128], 64: saved.previews[64], 32: saved.previews[32] } }));
      }
    } catch (error) { notify(String(error).replace(/^Error: /, "")); }
  }
  async function saveSchedule(s: Schedule) {
    const arr = [...data.schedules];
    const i = arr.findIndex((x: Schedule) => x.id === s.id);
    if (i >= 0) arr[i] = s;
    else arr.push(s);
    if (!await persist({ ...data, schedules: arr })) return;
    void window.twc.log(
      "info",
      `${i >= 0 ? "Updated" : "Created"} schedule ${s.name}`,
    );
    setModal(false);
  }
  async function removeSchedule(s: Schedule) {
    if (window.confirm(`Delete "${s.name}"?`)) {
      if (!await persist({
        ...data,
        schedules: data.schedules.filter((x: Schedule) => x.id !== s.id),
      })) return;
      void window.twc.log("info", `Deleted schedule ${s.name}`);
    }
  }
  const actions = [
    {
      label: "Manage Schedule",
      sub: "Edit playback times, playlists and Quiet Hour actions",
      icon: CalendarDays,
      color: "blue",
      go: () => setPage("Schedule"),
    },
    {
      label: "Test Spotify",
      sub: spotify.connected
        ? "Refresh your Spotify account"
        : "Connect or verify your Spotify account",
      icon: Music2,
      color: "green",
      go: () => (spotify.connected ? refreshPlaylists() : connect()),
    },
    {
      label: "Test Audio",
      sub: "Check your audio output",
      icon: Volume2,
      color: "purple",
      go: audioTest,
    },
    {
      label: "Settings",
      sub: "Adjust app settings",
      icon: SettingsIcon,
      color: "gray",
      go: () => setPage("Settings"),
    },
  ];
  return (
    <div className="window">
      <ReleaseNotes requested={releaseNotesRequest} />
      <header className="titlebar">
        <button
          className="title-menu icon-wrapper"
          aria-label="Open navigation"
          onClick={() => setDrawerOpen(!drawerOpen)}
        >
          <Menu />
        </button>

        <img
          alt={`${branding.pharmacyName} application icon`}
          className="app-title-icon"
          src={branding.pharmacyIconSizes?.[32] || branding.pharmacyIconPreview || "./icons/app-icon.ico"}
        />

        <span className="title-text">{branding.pharmacyName} Music Scheduler</span>

        <div className="window-controls">
          <button
            aria-label="Minimize"
            onClick={() => window.twc.windowAction("minimize")}
          >
            <Minus size={15} aria-hidden="true" />
          </button>

          <button
            aria-label="Maximize"
            onClick={() => window.twc.windowAction("maximize")}
          >
            <Square size={13} aria-hidden="true" />
          </button>

          <button
            aria-label="Close"
            onClick={() => window.twc.windowAction("close")}
          >
            <X size={15} aria-hidden="true" />
          </button>
        </div>
      </header>
      {drawerOpen && (
        <button
          className="drawer-scrim"
          aria-label="Close navigation"
          onClick={() => setDrawerOpen(false)}
        />
      )}
      <aside className={`sidebar ${drawerOpen ? "drawer-open" : ""}`}>
        <div className="brand">
          {branding.pharmacyLogoPreview ? <img className="brand-image" src={branding.pharmacyLogoPreview} alt={`${branding.pharmacyName} logo`} /> : <BrandAsset variant="logo" />}
        </div>
        <nav>
          {nav.map(({ name, icon: Icon }) => (
            <button
              key={name}
              onClick={() => {
                setPage(name);
                setDrawerOpen(false);
              }}
              className={`nav-item ${page === name ? "active" : ""}`}
            >
              <span className="nav-icon icon-wrapper">
                <Icon />
              </span>
              <span>{name}</span>
            </button>
          ))}
        </nav>
        <div className="side-bottom">
          <div className="wave" aria-hidden="true">
            <img src="./wave.png" alt="" />
          </div>
          <span>Music for a better space.</span>
        </div>
      </aside>
      <main className="main" lang="en-AU" spellCheck={true}>
        <div className={page === "Audio Manager" ? "content audio-manager-page" : "content"}>
          {page === "Home" && (
            <>
              <section className="welcome">
                <div>
                  <div className="eyebrow">Welcome to</div>
                  {branding.pharmacyLogoPreview && <img className="welcome-brand-image" src={branding.pharmacyLogoPreview} alt={`${branding.pharmacyName} logo`} />}
                  <h1>{branding.pharmacyName}</h1>
                  <p>Music scheduler</p>
                </div>
                <button
                  className="connection"
                  onClick={() => setPage("Settings")}
                >
                  <Circle
                    size={18}
                    fill={spotify.connected ? "#13bd57" : "#ef4444"}
                    color={spotify.connected ? "#13bd57" : "#ef4444"}
                  />
                  <div>
                    <b>{({ connected: "Connected", disconnected: "Disconnected", reconnecting: "Reconnecting", "authentication-required": "Authentication Required", "no-playback-device": "No Playback Device", "playback-error": "Playback Error" } as any)[spotify.state] || (spotify.connected ? "Connected" : "Disconnected")}</b>
                    <span>
                      {spotify.connected
                        ? spotify.name || (spotify.state === "no-playback-device" ? spotify.recoveryMessage : "Spotify profile unavailable")
                        : spotify.recoveryMessage || spotify.message}
                    </span>
                  </div>
                  <img
                    src="./spotify.png"
                    alt="Spotify"
                    className="spotify-mark"
                  />
                  <ChevronRight color="#8190a8" />
                </button>
              </section>
              <section className="status-card">
                <DashboardStatusUnit label="CURRENT STATUS" icon={Play} iconFill="#F1F4FB">
                  <b>
                    {playback?.is_playing
                      ? "Playing"
                      : playbackPending
                        ? (
                            {
                              "transfer-requested": "Transfer requested",
                              "device-switching": "Device switching",
                              "playback-starting": "Playback starting",
                            } as any
                          )[playbackStage] || "Playback starting"
                        : playbackStage === "playback-failed"
                          ? "Playback failed"
                          : playback?.device?.is_active
                            ? "Paused"
                            : playback?.device?.is_usable
                              ? "Ready"
                              : spotify.connected
                                ? "Unavailable"
                                : "Disconnected"}
                  </b>
                  <span>
                    {playback?.item
                      ? `${playback.item.name}  |  ${playback.item.artists?.map((a: any) => a.name).join(", ")}`
                      : playbackError ||
                        (playback?.device?.is_usable
                          ? `Ready on ${playback.device.name}`
                          : spotify.connected
                            ? "Waiting for an available Spotify playback device"
                            : "Connect Spotify to control playback")}
                  </span>
                </DashboardStatusUnit>
                <DashboardStatusUnit label="PLAYBACK DEVICE" icon={Monitor} iconFill="#F1F4FB">
                  <b>
                    {playback?.activeDeviceName || "No active Spotify device"}
                  </b>
                  <div className="spotify-container">
                    <span className="spotify-process-status">
                      {deviceInfo.spotifyRunning === null ? (
                        "Local Spotify status unavailable."
                      ) : (
                        <>
                          <i
                            className={
                              deviceInfo.spotifyRunning
                                ? "spotify-status-dot is-open"
                                : "spotify-status-dot is-closed"
                            }
                            aria-hidden="true"
                          />
                          Spotify is{" "}
                          {deviceInfo.spotifyRunning ? "Open" : "Closed"}
                        </>
                      )}
                    </span>
                    {deviceInfo.spotifyRunning === false && (
                      <button
                        type="button"
                        className="spotify-open-button"
                        onClick={() => void openSpotifyDesktop()}
                        disabled={openingSpotify || spotifyControlsBlocked}
                      >
                        {openingSpotify ? "Opening..." : "Open Spotify"}
                      </button>
                    )}
                  </div>
                  {spotifyOpenError && (
                    <span className="spotify-open-error" role="status">
                      {spotifyOpenError}
                    </span>
                  )}
                </DashboardStatusUnit>
                <DashboardStatusUnit label="NEXT SCHEDULED ACTION" icon={CalendarDays} iconFill="#F1F4FB">
                  <b>{nextSchedule.title}</b>
                  <span>{nextSchedule.description}</span>
                  <span>{[nextSchedule.recurrence, nextSchedule.timeZone].filter(Boolean).join("  |  ")}</span>
                </DashboardStatusUnit>
              </section>
              <section
                className="playback-controls"
                aria-label="Spotify playback controls"
              >
                <div className="playback-buttons">
                  <button
                    className="icon-btn"
                    aria-label="Previous track"
                    title="Previous track"
                    disabled={
                      spotifyControlsBlocked ||
                      !playback?.device?.is_usable ||
                      playback?.device?.is_restricted ||
                      !!playback?.actions?.disallows?.skipping_prev ||
                      playback?.actions?.skipping_prev === false
                    }
                    onClick={() => void playbackControl("previous")}
                  >
                    <SkipBack />
                  </button>
                  <button
                    className="play-toggle"
                    aria-label={playback?.is_playing ? "Pause" : "Play"}
                    disabled={
                      spotifyControlsBlocked ||
                      playbackPending ||
                      !playback?.device?.is_usable ||
                      playback?.device?.is_restricted ||
                      !!playback?.actions?.disallows?.[
                        playback?.is_playing ? "pausing" : "resuming"
                      ] ||
                      playback?.actions?.[
                        playback?.is_playing ? "pausing" : "resuming"
                      ] === false
                    }
                    onClick={() =>
                      void playbackControl(
                        playback?.is_playing ? "pause" : "play",
                      )
                    }
                  >
                    {playback?.is_playing ? (
                      <Pause fill="currentColor" />
                    ) : (
                      <Play fill="currentColor" />
                    )}
                  </button>
                  <button
                    className="icon-btn"
                    aria-label="Next track"
                    title="Next track"
                    disabled={
                      spotifyControlsBlocked ||
                      !playback?.device?.is_usable ||
                      playback?.device?.is_restricted ||
                      !!playback?.actions?.disallows?.skipping_next ||
                      playback?.actions?.skipping_next === false
                    }
                    onClick={() => void playbackControl("next")}
                  >
                    <SkipForward />
                  </button>
                </div>
                <div className="volume-control">
                  <Volume2 size={20} />
                  <input
                    aria-label="Spotify volume"
                    type="range"
                    min="0"
                    max="100"
                    value={volumeDraft ?? playback?.device?.volume_percent ?? 0}
                    disabled={
                      spotifyControlsBlocked ||
                      !playback?.device?.is_usable ||
                      !playback?.device?.supports_volume
                    }
                    onChange={(e) => setVolumeDraft(Number(e.target.value))}
                    onPointerUp={() => void commitVolume()}
                    onKeyUp={() => void commitVolume()}
                  />
                  <b>{playback?.device?.volume_percent ?? "-"}%</b>
                </div>
                {(audioActivity?.announcement || audioActivity?.advertisement) && (
                  <span className="playback-note" role="status">
                    {audioActivity.announcement && <><strong>Announcement Playing</strong><br /></>}
                    {audioActivity.advertisement && <><strong>Advertisement Playing</strong><br /></>}
                    Spotify controls are temporarily disabled while an announcement or advertisement is playing.
                  </span>
                )}
                <span className="playback-note" role="status">
                  {spotify.state === "reconnecting" || spotify.state === "playback-error" || (!playback && spotify.connected && playbackError)
                    ? "Playback unavailable"
                    : !spotify.connected ? "Spotify disconnected"
                    : playbackLabel(playback?.is_playing === true, playback?.playlistPaused === true, playback?.playlistName)}
                  {playback?.device?.supports_volume === false &&
                    " · Volume control unavailable on this device"}
                </span>
              </section>
              <section className="playlist-row">
                <DashboardPlaylistCard
                  icon={Music2}
                  label="DEFAULT PLAYLIST"
                  title={defaultList?.name || "No playlist selected"}
                  detail={
                    defaultList
                      ? `${defaultList.tracks} tracks`
                      : "Choose in Settings"
                  }
                  onClick={() => setPage("Playlists")}
                />
                <DashboardPlaylistCard
                  icon={ListMusic}
                  label="TODAY'S PLAYLIST / EXCEPTION"
                  title={todayPlaylist.title}
                  detail={todayPlaylist.detail}
                  onClick={() => setPage("Schedule")}
                />
              </section>
              <section className="actions">
                {actions.map((a) => (
                  <button
                    className={`action ${a.color}`}
                    key={a.label}
                    onClick={a.go}
                  >
                    <span className="action-icon icon-wrapper">
                      <a.icon
                        fill={a.color === "green" ? "currentColor" : "none"}
                      />
                    </span>
                    <span className="action-copy">
                      <b>{a.label}</b>
                      <span>{a.sub}</span>
                    </span>
                    <ChevronRight className="action-chevron" />
                  </button>
                ))}
              </section>
              {/* <section className="secondary-actions">
                <button className="outline" onClick={() => setPage("Schedule")}>
                  <Moon size={22} />
                  Test Full Quiet Hour
                </button>
                <button className="log-link" onClick={() => setPage("Logs")}>
                  <ScrollText size={20} />
                  View logs
                </button>
              </section> */}
            </>
          )}
          {page === "Schedule" && (
            <div className="form-surface standard-page schedule-page">
              <PageHeading
                title="Schedule"
                sub="Set recurring music times, quiet hours and date exceptions."
                action={
                  <button className="primary" onClick={() => setModal(null)}>
                    <Plus size={19} />
                    Add schedule
                  </button>
                }
              />
              <SettingsCard title="Scheduled Actions"
                description="Schedules follow this computer's local time while the app is running and a Spotify device is available."
                action={
                  <label className="toggle-label">
                    <input
                      type="checkbox"
                      checked={!!data.settings.schedulerEnabled}
                      onChange={(e) =>
                        updateSetting("schedulerEnabled", e.target.checked)
                      }
                    />{" "}
                    Scheduler enabled
                  </label>
                }>
                {data.schedules.length === 0 ? (
                  <Empty
                    title="No schedules yet"
                    text="Add a schedule to define when music or quiet hours should run."
                  />
                ) : (
                  <div className="schedule-list">
                    {data.schedules.map((s: Schedule) => (
                      <div className="schedule-row schedule-entry" key={s.id}>
                        <div className="schedule-name">
                          <b>{formatSpecialHoursName(s.name)}</b>
                          <span>
                            {s.quiet
                              ? "Quiet hours"
                              : data.settings.defaultPlaylist
                                ? defaultList?.name || "Default playlist unavailable"
                                : s.playlistName || "No playlist assigned"}
                          </span>
                          {!s.enabled && <SettingsStatus>Paused</SettingsStatus>}
                        </div>
                        <div className="schedule-when">
                          <b>
                            {formatClockTime(s.start)} – {formatClockTime(s.end)}
                          </b>
                          <span>
                            {s.date
                              ? `${formatCalendarDate(s.date)}  |  ${(s.repeat || "never").replace(/^./, (x) => x.toUpperCase())}`
                              : s.dates?.length
                                ? s.dates.map(formatCalendarDate).join("  |  ")
                                : s.days.join("  |  ") || "No days selected"}
                          </span>
                        </div>
                        <div className="settings-actions">
                          <button
                            className="subtle icon-btn"
                            aria-label={`Edit schedule ${s.name}`}
                            title="Edit schedule"
                            onClick={() => setModal(s)}
                          >
                            <Pencil size={18} />
                          </button>
                          <button
                            className="icon-btn danger"
                            aria-label={`Delete schedule ${s.name}`}
                            title="Delete schedule"
                            onClick={() => removeSchedule(s)}
                          >
                            <Trash2 size={18} />
                          </button>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </SettingsCard>
              <SettingsCard title="Date Exceptions" description="Override regular playback on a specific date." action={
                  <button
                    className="subtle"
                    onClick={() => setExceptionModal("new")}
                  >
                    <Plus size={17} />
                    Add exception
                  </button>
                }>
                {data.exceptions?.length ? (
                  <div className="schedule-list">
                    {data.exceptions.map((x: any, i: number) => (
                      <div className="schedule-row schedule-entry exception-entry" key={i}>
                        <div className="schedule-name">
                          <b>{formatCalendarDate(x.date)}</b>
                          <span>
                            {x.type === "replace"
                              ? `Replace with ${x.playlistName || playlists.find((p: any) => p.id === x.playlistId)?.name || "selected playlist"}`
                              : "Skip scheduled playback"}
                            {x.label ? `  |  ${x.label}` : ""}
                          </span>
                        </div>
                        <div className="settings-actions">
                          <button type="button" className="subtle icon-btn" aria-label="Edit date exception" title="Edit date exception" onClick={() => setExceptionModal(i)}>
                            <Pencil size={18} />
                          </button>
                          <button
                            className="icon-btn danger"
                            aria-label="Delete date exception"
                            title="Delete date exception"
                            onClick={() => {
                              if (confirm("Delete this exception?"))
                                persist({
                                  ...data,
                                  exceptions: data.exceptions.filter(
                                    (_: any, j: number) => i !== j,
                                  ),
                                });
                            }}
                          >
                            <Trash2 size={18} />
                          </button>
                        </div>
                      </div>
                    ))}
                  </div>
                ) : (
                  <Empty
                    title="No exceptions"
                    text="Special dates can use a different playlist or pause scheduled music."
                  />
                )}
              </SettingsCard>
            </div>
          )}
          {page === "Playlists" && (
            <div className="form-surface standard-page playlists-page">
              <PageHeading
                title="Playlists"
                sub="Playlists are read from your authorized Spotify account."
                action={
                  <button className="primary" disabled={playlistRefreshBusy} aria-busy={playlistRefreshBusy} onClick={refreshPlaylistLibrary}>
                    <RefreshCw size={18} />
                    {playlistRefreshBusy ? "Refreshing playlists..." : "Refresh Playlists"}
                  </button>
                }
              />
              {!spotify.connected ? (
                <SettingsCard title="Spotify Is Disconnected" description="Connect your account in Settings to load your playlists.">
                  <button
                    className="subtle"
                    onClick={() => setPage("Settings")}
                  >
                    Open Settings
                  </button>
                </SettingsCard>
              ) : playlists.length === 0 ? (
                <SettingsCard title="No Playlists Loaded" description="Load playlists from your connected Spotify account.">
                  <button
                    className="subtle"
                    disabled={playlistRefreshBusy}
                    aria-busy={playlistRefreshBusy}
                    onClick={refreshPlaylistLibrary}
                  >
                    {playlistRefreshBusy ? "Loading playlists..." : "Load Playlists"}
                  </button>
                </SettingsCard>
              ) : (
                <div className="playlist-grid">
                  {playlists.map((p: any) => (
                    <div className="panel playlist-card" key={p.id}>
                      {p.image ? (
                        <img
                          className="playlist-art"
                          src={p.image}
                          alt=""
                          onError={(e) => {
                            e.currentTarget.classList.add(
                              "playlist-art-failed",
                            );
                          }}
                        />
                      ) : null}

                      <span className="playlist-art-fallback">
                        <Music2 size={24} />
                      </span>

                      <div className="grow">
                        <b>{p.name}</b>
                        <span>{Number.isFinite(p.tracks) ? `${p.tracks.toLocaleString()} ${p.tracks === 1 ? "track" : "tracks"}` : "Track count unavailable"}</span>
                      </div>

                      <button
                        className="subtle"
                        aria-pressed={currentDefaultPlaylist === p.id}
                        disabled={pendingDefaultPlaylist !== null || currentDefaultPlaylist === p.id}
                        onClick={() => void setDefaultPlaylist(p.id)}
                      >
                        {currentDefaultPlaylist === p.id
                          ? "Default Playlist"
                          : "Set Default"}
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
          {page === "Audio Manager" && (
            <>
              <PageHeading
                title="Audio Manager"
                sub="Manage scheduled announcements and advertisement audio."
              />
              <div
                className="settings-tabs"
                role="tablist"
                aria-label="Audio Manager sections"
                onKeyDown={event => {
                  if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
                  event.preventDefault();
                  const next = event.key === "Home" ? "announcements" : event.key === "End" ? "advertisements"
                    : audioManagerSection === "announcements" ? "advertisements" : "announcements";
                  setAudioManagerSection(next);
                  document.getElementById("audio-tab-" + next)?.focus();
                }}
              >
                <button
                  type="button"
                  role="tab"
                  id="audio-tab-announcements"
                  aria-controls="audio-panel-announcements"
                  aria-selected={audioManagerSection === "announcements"}
                  tabIndex={audioManagerSection === "announcements" ? 0 : -1}
                  onClick={() => setAudioManagerSection("announcements")}
                >
                  Announcements
                </button>
                <button
                  type="button"
                  role="tab"
                  id="audio-tab-advertisements"
                  aria-controls="audio-panel-advertisements"
                  aria-selected={audioManagerSection === "advertisements"}
                  tabIndex={audioManagerSection === "advertisements" ? 0 : -1}
                  onClick={() => setAudioManagerSection("advertisements")}
                >
                  Advertisements
                </button>
              </div>
              {audioManagerSection === "announcements" && (
                <div className="form-surface audio-manager-panel" id="audio-panel-announcements" role="tabpanel" aria-labelledby="audio-tab-announcements">
                  <SettingsCard title="Announcement Library" description="Import audio files and test how announcements will sound on this computer."
                    action={
                      <button
                        className="primary"
                        disabled={announcementBusy}
                        aria-busy={announcementBusy}
                        onClick={async () => {
                          setAnnouncementBusy(true);
                          try {
                            const added =
                              await window.twc.announcementsImport();
                            if (added.length)
                              await persist({
                                ...data,
                                announcements: [
                                  ...(data.announcements || []),
                                  ...added,
                                ],
                              });
                          } catch (e) {
                            notify(String(e));
                          } finally {
                            setAnnouncementBusy(false);
                          }
                        }}
                      >
                        <Plus size={18} />
                        {announcementBusy ? "Importing audio..." : "Import Audio"}
                      </button>
                    }
                  >
                    {announcementBusy && <SettingsStatus live tone="pending">Audio import in progress</SettingsStatus>}
                    {(data.announcements || []).length ? (
                      <div className="schedule-list">
                        {data.announcements.map((a: any) => (
                          <div className="audio-library-item" key={a.id}>
                            <div className="audio-file-info">
                              <b>{a.name}</b>
                              <span>
                                {announcementDurations[a.id]
                                  ? `${Math.floor(announcementDurations[a.id] / 60)}:${String(Math.floor(announcementDurations[a.id] % 60)).padStart(2, "0")}`
                                  : "Duration unavailable"}
                              </span>
                              {activeTestAnnouncementId === a.id && (
                                <SettingsStatus live tone={announcementAudio ? "success" : "pending"}>{announcementAudio ? "Test active" : "Preparing test..."}</SettingsStatus>
                              )}
                            </div>
                            <label className="audio-volume">
                              <span>Volume{" "}
                              {announcementVolumeDrafts[a.id] ??
                                a.volume ??
                                100}
                              %</span>
                              <input
                                aria-label={`${a.name} announcement volume`}
                                type="range"
                                min="0"
                                max="100"
                                value={
                                  announcementVolumeDrafts[a.id] ??
                                  a.volume ??
                                  100
                                }
                                onChange={(e) => {
                                  const volume = Number(e.target.value);
                                  setAnnouncementVolumeDrafts((current) => ({
                                    ...current,
                                    [a.id]: volume,
                                  }));
                                  if (
                                    activeAnnouncementModeRef.current ===
                                      "test" &&
                                    activeAnnouncementIdRef.current ===
                                      a.id &&
                                    activeAnnouncementAudioRef.current
                                  )
                                    activeAnnouncementAudioRef.current.volume =
                                      volume / 100;
                                }}
                                onPointerUp={(e) =>
                                  void updateAnnouncement(a.id, {
                                    volume: Number(e.currentTarget.value),
                                  })
                                }
                                onKeyUp={(e) =>
                                  void updateAnnouncement(a.id, {
                                    volume: Number(e.currentTarget.value),
                                  })
                                }
                              />
                            </label>
                            <div className="settings-actions audio-row-actions">
                              <label className="toggle-label">
                                <input
                                  type="checkbox"
                                  aria-label={`Enable ${a.name}`}
                                  checked={a.enabled}
                                  onChange={(e) =>
                                    void updateAnnouncement(a.id, {
                                      enabled: e.target.checked,
                                    })
                                  }
                                />
                                Enabled
                              </label>
                              <button
                                className="subtle icon-btn"
                                aria-label="Edit announcement"
                                title="Edit announcement"
                                onClick={() => setAudioEdit({ kind: "announcement", id: a.id, name: a.name })}
                              >
                                <Pencil size={17} />
                              </button>
                              {activeTestAnnouncementId === a.id ? (
                                <button
                                  className="subtle"
                                  onClick={stopTestAnnouncement}
                                >
                                  Stop Test
                                </button>
                              ) : (
                                <button
                                  className="subtle"
                                  onClick={() => void playAnnouncement(a.id)}
                                >
                                  <Play size={16} />
                                  Test Announcement
                                </button>
                              )}
                              <button
                                className="danger icon-btn"
                                title="Delete audio file"
                                aria-label="Delete announcement"
                                onClick={async () => {
                                  if (!confirm(`Delete ${a.name}?`)) return;
                                  try {
                                    await window.twc.announcementsDeleteFile(
                                      a.id,
                                    );
                                    await persist({
                                      ...data,
                                      announcements: data.announcements.filter(
                                        (x: any) => x.id !== a.id,
                                      ),
                                      announcementSchedules:
                                        data.announcementSchedules,
                                    });
                                  } catch (e) {
                                    notify(String(e));
                                  }
                                }}
                              >
                                <Trash2 />
                              </button>
                            </div>
                          </div>
                        ))}
                      </div>
                    ) : (
                      <Empty
                        title="No announcements imported"
                        text="Import MP3 or WAV audio to get started."
                      />
                    )}
                  </SettingsCard>
                  <SettingsCard title={announcementScheduleForm.id ? "Edit announcement schedule" : "Create announcement schedule"}
                    description="Choose audio and set weekly playback times or a specific date.">
                    <label>
                      Schedule name
                      <input
                        value={announcementScheduleForm.name}
                        onChange={(e) =>
                          setAnnouncementScheduleForm({
                            ...announcementScheduleForm,
                            name: e.target.value,
                          })
                        }
                        placeholder="Remembrance Day"
                        maxLength={80}
                      />
                    </label>
                    <label>
                      Schedule type
                      <select
                        value={
                          announcementScheduleForm.date !== undefined ? "date" : "weekly"
                        }
                        onChange={(e) => {
                          if (e.target.value === "date") {
                            const today = new Date();
                            setAnnouncementScheduleForm({
                              ...announcementScheduleForm,
                              days: [],
                              date: `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, "0")}-${String(today.getDate()).padStart(2, "0")}`,
                              time: "10:58",
                              repeat: "never",
                              announcementId: "",
                            });
                          } else
                            setAnnouncementScheduleForm({
                              ...announcementScheduleForm,
                              date: undefined,
                              time: undefined,
                              repeat: undefined,
                              announcementId: undefined,
                              days: [],
                            });
                        }}
                      >
                        <option value="weekly">Weekly schedule</option>
                        <option value="date">Specific date announcement</option>
                      </select>
                    </label>
                    {announcementScheduleForm.date !== undefined ? (
                      <div className="two-fields">
                        <DateField
                          key={announcementScheduleForm.id}
                          label="Date"
                          value={announcementScheduleForm.date}
                          onChange={(date) => setAnnouncementScheduleForm({ ...announcementScheduleForm, date })}
                        />
                        <TimeField label="Time" value={announcementScheduleForm.time || "10:58"} onChange={time => setAnnouncementScheduleForm({ ...announcementScheduleForm, time })} />
                        <label>
                          Repeat
                          <select
                            value={announcementScheduleForm.repeat || "never"}
                            onChange={(e) =>
                              setAnnouncementScheduleForm({
                                ...announcementScheduleForm,
                                repeat: e.target.value,
                              })
                            }
                          >
                            <option value="never">Never</option>
                            <option value="yearly">Yearly</option>
                          </select>
                        </label>
                        <label>
                          Announcement audio
                          <select
                            value={
                              announcementScheduleForm.announcementId || ""
                            }
                            onChange={(e) =>
                              setAnnouncementScheduleForm({
                                ...announcementScheduleForm,
                                announcementId: e.target.value,
                              })
                            }
                          >
                            <option value="">Select audio</option>
                            {(data.announcements || []).map((a: any) => (
                              <option key={a.id} value={a.id}>
                                {a.name}
                              </option>
                            ))}
                          </select>
                        </label>
                      </div>
                    ) : (
                      <>
                        <div className="days">
                          <span>Weekdays</span>
                          {days.map((d) => (
                            <button
                              type="button"
                              className={
                                announcementScheduleForm.days?.includes(d)
                                  ? "day active"
                                  : "day"
                              }
                              key={d}
                              onClick={() =>
                                setAnnouncementScheduleForm({
                                  ...announcementScheduleForm,
                                  days: announcementScheduleForm.days?.includes(
                                    d,
                                  )
                                    ? announcementScheduleForm.days.filter(
                                        (x: string) => x !== d,
                                      )
                                    : [
                                        ...(announcementScheduleForm.days ||
                                          []),
                                        d,
                                      ],
                                })
                              }
                            >
                              {d}
                            </button>
                          ))}
                        </div>
                        <div className="two-fields">
                          <TimeField label="Start time" value={announcementScheduleForm.start} onChange={start => setAnnouncementScheduleForm({ ...announcementScheduleForm, start })} />
                          <label>
                            First announcement
                            <select
                              value={
                                announcementScheduleForm.firstAnnouncementId
                              }
                              onChange={(e) =>
                                setAnnouncementScheduleForm({
                                  ...announcementScheduleForm,
                                  firstAnnouncementId: e.target.value,
                                })
                              }
                            >
                              <option value="">Select audio</option>
                              {(data.announcements || []).map((a: any) => (
                                <option key={a.id} value={a.id}>
                                  {a.name}
                                </option>
                              ))}
                            </select>
                            <button
                              className="subtle"
                              type="button"
                              disabled={
                                !announcementScheduleForm.firstAnnouncementId
                              }
                              onClick={() =>
                                void playAnnouncement(
                                  announcementScheduleForm.firstAnnouncementId,
                                )
                              }
                            >
                              Test first
                            </button>
                          </label>
                        </div>
                        <div className="two-fields">
                          <TimeField label="End time" value={announcementScheduleForm.end} onChange={end => setAnnouncementScheduleForm({ ...announcementScheduleForm, end })} />
                          <label>
                            Second announcement
                            <select
                              value={
                                announcementScheduleForm.secondAnnouncementId
                              }
                              onChange={(e) =>
                                setAnnouncementScheduleForm({
                                  ...announcementScheduleForm,
                                  secondAnnouncementId: e.target.value,
                                })
                              }
                            >
                              <option value="">Select audio</option>
                              {(data.announcements || []).map((a: any) => (
                                <option key={a.id} value={a.id}>
                                  {a.name}
                                </option>
                              ))}
                            </select>
                            <button
                              className="subtle"
                              type="button"
                              disabled={
                                !announcementScheduleForm.secondAnnouncementId
                              }
                              onClick={() =>
                                void playAnnouncement(
                                  announcementScheduleForm.secondAnnouncementId,
                                )
                              }
                            >
                              Test second
                            </button>
                          </label>
                        </div>
                      </>
                    )}
                    <label className="toggle-label">
                      <input
                        type="checkbox"
                        checked={announcementScheduleForm.enabled}
                        onChange={(e) =>
                          setAnnouncementScheduleForm({
                            ...announcementScheduleForm,
                            enabled: e.target.checked,
                          })
                        }
                      />
                      Enabled
                    </label>
                    <div className="settings-actions">
                      <button
                        className="primary"
                        onClick={() => {
                          const issue = announcementScheduleForm.date === ""
                            ? "Enter a valid announcement date as DD/MM/YYYY."
                            : validateAnnouncementSchedule(announcementScheduleForm);
                          if (issue) {
                            notify(issue);
                            return;
                          }
                          const conflict =
                            !announcementScheduleForm.date &&
                            (data.announcementSchedules || []).find(
                              (x: any) =>
                                !x.date &&
                                x.id !== announcementScheduleForm.id &&
                                x.enabled &&
                                announcementScheduleForm.enabled &&
                                schedulesConflict(x, announcementScheduleForm),
                            );
                          if (conflict) {
                            notify(
                              `This overlaps "${conflict.name}". Announcement schedules cannot overlap.`,
                            );
                            return;
                          }
                          const value = {
                            ...announcementScheduleForm,
                            id:
                              announcementScheduleForm.id || crypto.randomUUID(),
                            name: announcementScheduleForm.name.trim(),
                          };
                          void persist({
                            ...data,
                            announcementSchedules: saveAnnouncementSchedule(
                              data.announcementSchedules || [],
                              value,
                            ),
                          });
                          setAnnouncementScheduleForm({
                            id: "",
                            name: "",
                            days: [],
                            start: "09:00",
                            end: "17:00",
                            firstAnnouncementId: "",
                            secondAnnouncementId: "",
                            enabled: true,
                          });
                        }}
                      >
                        {announcementScheduleForm.id
                          ? "Save changes"
                          : "Create schedule"}
                      </button>
                      {announcementScheduleForm.id && (
                        <button
                          className="subtle"
                          onClick={() =>
                            setAnnouncementScheduleForm({
                              id: "",
                              name: "",
                              days: [],
                              start: "09:00",
                              end: "17:00",
                              firstAnnouncementId: "",
                              secondAnnouncementId: "",
                              enabled: true,
                            })
                          }
                        >
                          Cancel edit
                        </button>
                      )}
                    </div>
                  </SettingsCard>
                  <SettingsCard title="Announcement schedules" description="Enable, edit, or delete saved announcement schedules.">
                    <SettingsStatus live tone={announcementServiceStatus.error ? "error" : announcementServiceStatus.active || announcementServiceStatus.running ? "success" : "pending"}>
                      {announcementServiceStatus.error
                        ? `Announcement service issue: ${announcementServiceStatus.error}`
                        : announcementServiceStatus.active
                          ? `Playing scheduled announcement (${announcementServiceStatus.active}).`
                          : announcementServiceStatus.last
                            ? `Last announcement: ${announcementServiceStatus.last.status}${announcementServiceStatus.last.reason ? ` — ${announcementServiceStatus.last.reason}` : ""}`
                            : announcementServiceStatus.running
                              ? "Announcement service is running."
                              : "Announcement service is starting."}
                    </SettingsStatus>
                    {(data.announcementSchedules || []).map((s: any) => {
                      const first = (data.announcements || []).find(
                        (a: any) =>
                          a.id === (s.announcementId || s.firstAnnouncementId),
                      );
                      const second = (data.announcements || []).find(
                        (a: any) => a.id === s.secondAnnouncementId,
                      );
                      return (
                        <div className="schedule-row audio-schedule-row" key={s.id}>
                          <div className="schedule-name">
                            <b>{s.name}</b>
                            <span>
                              {s.date
                                ? `${formatCalendarDate(s.date)} | ${formatClockTime(s.time)} | ${s.repeat === "yearly" ? "Yearly" : "One time"} | ${first?.name || "Missing audio"}`
                                : `${(s.days || []).join(", ")} | ${formatClockTime(s.start)} - ${first?.name || "Missing first audio"} | ${formatClockTime(s.end)} - ${second?.name || "Missing second audio"}`}
                            </span>
                          </div>
                          <label className="toggle-label">
                            <input
                              type="checkbox"
                              checked={s.enabled}
                              onChange={(e) =>
                                void persist({
                                  ...data,
                                  announcementSchedules:
                                    setAnnouncementScheduleEnabled(
                                      data.announcementSchedules,
                                      s.id,
                                      e.target.checked,
                                    ),
                                })
                              }
                            />
                            {s.enabled ? "Enabled" : "Disabled"}
                          </label>
                          <button
                            className="subtle icon-btn"
                            aria-label="Edit schedule"
                            onClick={() =>
                              setAnnouncementScheduleForm({
                                ...s,
                                days: [...(s.days || [])],
                              })
                            }
                          >
                            <Pencil />
                          </button>
                          <button
                            className="danger icon-btn"
                            aria-label="Delete schedule"
                            onClick={() => {
                              if (!window.confirm(`Delete ${s.name}?`)) return;
                              void persist({
                                ...data,
                                announcementSchedules:
                                  removeAnnouncementSchedule(
                                    data.announcementSchedules,
                                    s.id,
                                  ),
                              });
                            }}
                          >
                            <Trash2 />
                          </button>
                        </div>
                      );
                    })}
                    {!(data.announcementSchedules || []).length && (
                      <Empty
                        title="No announcement schedules"
                        text="Create a weekly or specific-date announcement schedule."
                      />
                    )}
                  </SettingsCard>
                  <SettingsCard title="Upcoming scheduled announcements" description="See the next enabled announcement events.">
                    {upcomingAnnouncementOccurrences(
                      data.announcementSchedules || [],
                      data.announcements || [],
                      localNow,
                    ).map((event: any) => (
                      <div
                        className="schedule-row audio-schedule-row"
                        key={`${event.scheduleId}:${event.boundary}:${event.date}`}
                      >
                        <div className="schedule-name">
                          <b>
                            {event.scheduleName} ·{" "}
                            {event.custom
                              ? "Announcement"
                              : event.boundary === "start"
                                ? "First announcement"
                                : "Second announcement"}
                          </b>
                          <span>
                            {formatCalendarDate(event.date)} · {formatClockTime(event.time)} ·{" "}
                            {event.audioName || "Audio unavailable"}
                          </span>
                        </div>
                      </div>
                    ))}
                    {!upcomingAnnouncementOccurrences(
                      data.announcementSchedules || [],
                      data.announcements || [],
                      localNow,
                    ).length && (
                      <Empty
                        title="No upcoming announcements"
                        text="Enabled announcement events will appear here."
                      />
                    )}
                  </SettingsCard>
                </div>
              )}
              {audioManagerSection === "advertisements" && (
                <div className="form-surface audio-manager-panel" id="audio-panel-advertisements" role="tabpanel" aria-labelledby="audio-tab-advertisements">
                  <SettingsCard title="Advertisement Library" description="Import audio files and test how advertisements will sound on this computer."
                    action={
                      <button
                        className="primary"
                        disabled={advertisementBusy}
                        aria-busy={advertisementBusy}
                        onClick={async () => {
                          setAdvertisementBusy(true);
                          try {
                            const added =
                              await window.twc.advertisementsImport();
                            if (added.length)
                              await persist({
                                ...data,
                                advertisements: [
                                  ...(data.advertisements || []),
                                  ...added,
                                ],
                              });
                          } catch (e) {
                            notify(String(e));
                          } finally {
                            setAdvertisementBusy(false);
                          }
                        }}
                      >
                        <Plus size={18} />
                        {advertisementBusy ? "Importing audio..." : "Import Audio"}
                      </button>
                    }
                  >
                    {advertisementBusy && <SettingsStatus live tone="pending">Audio import in progress</SettingsStatus>}
                    {(data.advertisements || []).length ? (
                      <div className="schedule-list">
                        {data.advertisements.map((item: any) => (
                          <div className="audio-library-item" key={item.id}>
                            <div className="audio-file-info">
                              <b>{item.name}</b>
                              <span>
                                {item.description || "No description"} ·{" "}
                                {advertisementDurations[item.id]
                                  ? `${Math.floor(advertisementDurations[item.id] / 60)}:${String(Math.floor(advertisementDurations[item.id] % 60)).padStart(2, "0")}`
                                  : "Duration unavailable"}
                              </span>
                              {activeTestAdvertisementId === item.id && (
                                <SettingsStatus live tone="success">Test active</SettingsStatus>
                              )}
                            </div>
                            <label className="audio-volume">
                              <span>Volume{" "}
                              {advertisementVolumeDrafts[item.id] ??
                                item.volume ??
                                100}
                              %</span>
                              <input
                                aria-label={`${item.name} advertisement volume`}
                                type="range"
                                min="0"
                                max="100"
                                value={
                                  advertisementVolumeDrafts[item.id] ??
                                  item.volume ??
                                  100
                                }
                                onChange={(e) => {
                                  const volume = Number(e.target.value);
                                  setAdvertisementVolumeDrafts((current) => ({
                                    ...current,
                                    [item.id]: volume,
                                  }));
                                  if (
                                    activeTestAdvertisementId === item.id &&
                                    advertisementAudioRef.current
                                  )
                                    advertisementAudioRef.current.volume =
                                      volume / 100;
                                }}
                                onPointerUp={(e) =>
                                  void updateAdvertisement(item.id, {
                                    volume: Number(e.currentTarget.value),
                                  })
                                }
                                onKeyUp={(e) =>
                                  void updateAdvertisement(item.id, {
                                    volume: Number(e.currentTarget.value),
                                  })
                                }
                              />
                            </label>
                            <div className="settings-actions audio-row-actions">
                              <label className="toggle-label">
                                <input
                                  type="checkbox"
                                  aria-label={`Enable ${item.name}`}
                                  checked={item.enabled}
                                  onChange={(e) =>
                                    void updateAdvertisement(item.id, {
                                      enabled: e.target.checked,
                                    })
                                  }
                                />
                                Enabled
                              </label>
                              <button
                                className="subtle icon-btn"
                                aria-label="Edit advertisement"
                                title="Edit advertisement"
                                onClick={() => setAudioEdit({ kind: "advertisement", id: item.id, name: item.name, description: item.description ?? "" })}
                              >
                                <Pencil size={17} />
                              </button>
                              {activeTestAdvertisementId === item.id ? (
                                <button
                                  className="subtle"
                                  onClick={stopTestAdvertisement}
                                >
                                  Stop Test
                                </button>
                              ) : (
                                <button
                                  className="subtle"
                                  onClick={() => void testAdvertisement(item.id)}
                                >
                                  <Play size={16} />
                                  Test Advertisement
                                </button>
                              )}
                              <button
                                className="danger icon-btn"
                                title="Delete audio file"
                                aria-label="Delete advertisement"
                                onClick={async () => {
                                  if (!confirm(`Delete ${item.name}?`)) return;
                                  try {
                                    await window.twc.advertisementsDeleteFile(
                                      item.id,
                                    );
                                    await persist({
                                      ...data,
                                      advertisements: data.advertisements.filter(
                                        (x: any) => x.id !== item.id,
                                      ),
                                    });
                                  } catch (e) {
                                    notify(String(e));
                                  }
                                }}
                              >
                                <Trash2 />
                              </button>
                            </div>
                          </div>
                        ))}
                      </div>
                    ) : (
                      <Empty
                        title="No advertisements imported"
                        text="Import MP3 or WAV audio to build your advertisement library."
                      />
                    )}
                  </SettingsCard>
                  <SettingsCard title={advertisementScheduleForm.id ? "Edit advertisement schedule" : "Create advertisement schedule"}
                    description="Choose audio, playback days, and when advertisements should play.">
                    <label>
                      Schedule name
                      <input
                        maxLength={80}
                        value={advertisementScheduleForm.name}
                        onChange={(e) =>
                          setAdvertisementScheduleForm({
                            ...advertisementScheduleForm,
                            name: e.target.value,
                          })
                        }
                        placeholder="Weekday promotions"
                      />
                    </label>
                    <label>
                      Schedule type
                      <select
                        value={advertisementScheduleForm.type}
                        onChange={(e) =>
                          setAdvertisementScheduleForm({
                            ...advertisementScheduleForm,
                            type: e.target.value,
                            times:
                              e.target.value === "weekly"
                                ? advertisementScheduleForm.times
                                : [],
                          })
                        }
                      >
                        <option value="weekly">Weekly - specific times</option>
                        <option value="random">
                          Random during operating hours
                        </option>
                        <option value="repeat">Repeat at interval</option>
                      </select>
                    </label>
                    <div className="days">
                      <span>Weekdays</span>
                      {days.map((day) => (
                        <button
                          type="button"
                          className={
                            advertisementScheduleForm.days.includes(day)
                              ? "day active"
                              : "day"
                          }
                          key={day}
                          onClick={() =>
                            setAdvertisementScheduleForm({
                              ...advertisementScheduleForm,
                              days: advertisementScheduleForm.days.includes(day)
                                ? advertisementScheduleForm.days.filter(
                                    (value: string) => value !== day,
                                  )
                                : [...advertisementScheduleForm.days, day],
                            })
                          }
                        >
                          {day}
                        </button>
                      ))}
                    </div>
                    <div className="two-fields">
                      <TimeField label="Start time" value={advertisementScheduleForm.start} onChange={start => setAdvertisementScheduleForm({ ...advertisementScheduleForm, start })} />
                      <TimeField label="End time" value={advertisementScheduleForm.end} onChange={end => setAdvertisementScheduleForm({ ...advertisementScheduleForm, end })} />
                    </div>
                    {advertisementScheduleForm.type === "weekly" && (
                      <div className="form-field">
                        <label>Playback times</label>
                        <div className="ad-time-entry">
                          <TimeField label="New playback time" value={advertisementScheduleForm.timeDraft} hideLabel onChange={timeDraft => setAdvertisementScheduleForm({ ...advertisementScheduleForm, timeDraft })} />
                          <button
                            type="button"
                            className="subtle"
                            onClick={() => {
                              if (
                                !advertisementScheduleForm.times.includes(
                                  advertisementScheduleForm.timeDraft,
                                )
                              )
                                setAdvertisementScheduleForm({
                                  ...advertisementScheduleForm,
                                  times: [
                                    ...advertisementScheduleForm.times,
                                    advertisementScheduleForm.timeDraft,
                                  ].sort(),
                                });
                            }}
                          >
                            Add time
                          </button>
                        </div>
                        <div className="ad-time-list">
                          {advertisementScheduleForm.times.map(
                            (time: string) => (
                              <span key={time}>
                                {formatClockTime(time)}
                                <button
                                  type="button"
                                  aria-label={`Remove ${formatClockTime(time)}`}
                                  onClick={() =>
                                    setAdvertisementScheduleForm({
                                      ...advertisementScheduleForm,
                                      times:
                                        advertisementScheduleForm.times.filter(
                                          (value: string) => value !== time,
                                        ),
                                    })
                                  }
                                >
                                  ×
                                </button>
                              </span>
                            ),
                          )}
                        </div>
                      </div>
                    )}
                    {advertisementScheduleForm.type === "random" && (
                      <div className="two-fields">
                        <label>
                          Minimum interval (minutes)
                          <input
                            type="number"
                            min="1"
                            max="1440"
                            value={advertisementScheduleForm.minIntervalMinutes}
                            onChange={(e) =>
                              setAdvertisementScheduleForm({
                                ...advertisementScheduleForm,
                                minIntervalMinutes: Number(e.target.value),
                              })
                            }
                          />
                        </label>
                        <label>
                          Maximum interval (minutes)
                          <input
                            type="number"
                            min="1"
                            max="1440"
                            value={advertisementScheduleForm.maxIntervalMinutes}
                            onChange={(e) =>
                              setAdvertisementScheduleForm({
                                ...advertisementScheduleForm,
                                maxIntervalMinutes: Number(e.target.value),
                              })
                            }
                          />
                        </label>
                      </div>
                    )}
                    {advertisementScheduleForm.type === "repeat" && (
                      <label>
                        Repeat interval (minutes)
                        <input
                          type="number"
                          min="1"
                          max="1440"
                          value={
                            advertisementScheduleForm.repeatIntervalMinutes
                          }
                          onChange={(e) =>
                            setAdvertisementScheduleForm({
                              ...advertisementScheduleForm,
                              repeatIntervalMinutes: Number(e.target.value),
                            })
                          }
                        />
                      </label>
                    )}
                    <fieldset className="ad-selection">
                      <legend>Enabled advertisements</legend>
                      {(data.advertisements || [])
                        .filter((item: any) => item.enabled)
                        .map((item: any) => (
                          <label key={item.id}>
                            <input
                              type="checkbox"
                              checked={advertisementScheduleForm.advertisementIds.includes(
                                item.id,
                              )}
                              onChange={(e) =>
                                setAdvertisementScheduleForm({
                                  ...advertisementScheduleForm,
                                  advertisementIds: e.target.checked
                                    ? [
                                        ...advertisementScheduleForm.advertisementIds,
                                        item.id,
                                      ]
                                    : advertisementScheduleForm.advertisementIds.filter(
                                        (id: string) => id !== item.id,
                                      ),
                                })
                              }
                            />
                            {item.name}
                          </label>
                        ))}
                      {!(data.advertisements || []).some(
                        (item: any) => item.enabled,
                      ) && (
                        <span>
                          Enable or import an advertisement before creating a
                          schedule.
                        </span>
                      )}
                    </fieldset>
                    {advertisementScheduleForm.advertisementIds.length > 1 && (
                      <label className="toggle-label">
                        <input
                          type="checkbox"
                          checked={advertisementScheduleForm.rotate}
                          onChange={(e) =>
                            setAdvertisementScheduleForm({
                              ...advertisementScheduleForm,
                              rotate: e.target.checked,
                            })
                          }
                        />
                        Rotate selected advertisements
                      </label>
                    )}
                    <label className="toggle-label">
                      <input
                        type="checkbox"
                        checked={advertisementScheduleForm.enabled}
                        onChange={(e) =>
                          setAdvertisementScheduleForm({
                            ...advertisementScheduleForm,
                            enabled: e.target.checked,
                          })
                        }
                      />
                      Schedule enabled
                    </label>
                    <div className="settings-actions">
                      <button className="primary" onClick={saveAdSchedule}>
                        {advertisementScheduleForm.id
                          ? "Save changes"
                          : "Create schedule"}
                      </button>
                      {advertisementScheduleForm.id && (
                        <button
                          className="subtle"
                          onClick={() =>
                            setAdvertisementScheduleForm(
                              newAdvertisementScheduleForm(),
                            )
                          }
                        >
                          Cancel edit
                        </button>
                      )}
                    </div>
                  </SettingsCard>
                  <SettingsCard title="Advertisement schedules" description="Enable, edit, or delete saved advertisement schedules.">
                    {(data.advertisementSchedules || []).map(
                      (schedule: any) => {
                        const names = (schedule.advertisementIds || []).map(
                          (id: string) =>
                            data.advertisements.find(
                              (item: any) => item.id === id,
                            )?.name || "Unavailable advertisement",
                        );
                        const timeRange = `${formatClockTime(schedule.start)} – ${formatClockTime(schedule.end)}`;
                        const description =
                          schedule.type === "weekly"
                            ? `${(schedule.days || []).join(", ")} · ${(schedule.times || []).map(formatClockTime).join(", ")} · ${timeRange}`
                            : schedule.type === "random"
                              ? `${(schedule.days || []).join(", ")} · ${timeRange} · Random every ${schedule.minIntervalMinutes}-${schedule.maxIntervalMinutes} min`
                              : `${(schedule.days || []).join(", ")} · ${timeRange} · Every ${schedule.repeatIntervalMinutes} min`;
                        return (
                          <div className="schedule-row audio-schedule-row" key={schedule.id}>
                            <div className="schedule-name">
                              <b>{schedule.name}</b>
                              <span>
                                {schedule.type} · {description} ·{" "}
                                {names.join(schedule.rotate ? " → " : ", ")}
                              </span> 
                            </div>
                            <label className="toggle-label">
                              <input
                                type="checkbox"
                                checked={schedule.enabled}
                                onChange={(e) =>
                                  void persist({
                                    ...data,
                                    advertisementSchedules:
                                      setAdvertisementScheduleEnabled(
                                        data.advertisementSchedules || [],
                                        schedule.id,
                                        e.target.checked,
                                      ),
                                  })
                                }
                              />
                              {schedule.enabled ? "Enabled" : "Disabled"}
                            </label>
                            <button
                              className="subtle icon-btn"
                              aria-label="Edit advertisement schedule"
                              onClick={() => {
                                const enabledIds = new Set(
                                  (data.advertisements || [])
                                    .filter((item: any) => item.enabled)
                                    .map((item: any) => item.id),
                                );
                                setAdvertisementScheduleForm({
                                  ...newAdvertisementScheduleForm(),
                                  ...schedule,
                                  days: [...schedule.days],
                                  times: [...schedule.times],
                                  advertisementIds:
                                    schedule.advertisementIds.filter(
                                      (id: string) => enabledIds.has(id),
                                    ),
                                });
                              }}
                            >
                              <Pencil />
                            </button>
                            <button
                              className="danger icon-btn"
                              aria-label="Delete advertisement schedule"
                              onClick={() => {
                                if (confirm(`Delete ${schedule.name}?`))
                                  void persist({
                                    ...data,
                                    advertisementSchedules:
                                      removeAdvertisementSchedule(
                                        data.advertisementSchedules || [],
                                        schedule.id,
                                      ),
                                  });
                              }}
                            >
                              <Trash2 />
                            </button>
                          </div>
                        );
                      },
                    )}
                    {!(data.advertisementSchedules || []).length && (
                      <Empty
                        title="No advertisement schedules"
                        text="Create a weekly, random, or repeat schedule."
                      />
                    )}
                  </SettingsCard>
                </div>
              )}
              {audioEdit && <AudioEditDialog item={audioEdit} onClose={() => setAudioEdit(null)} onSave={item => {
                setAudioEdit(null);
                if (item.kind === "announcement") void updateAnnouncement(item.id, { name: item.name });
                else void updateAdvertisement(item.id, { name: item.name, description: item.description });
              }} />}
            </>
          )}
          {page === "Settings" && (
            <>
              <PageHeading
                title="Settings"
                sub="Application preferences and connected services."
              />
              <div className="settings-tabs" role="tablist" aria-label="Settings sections" onKeyDown={event => {
                const index = settingsTabs.findIndex(([id]) => id === settingsTab);
                const count = settingsTabs.length;
                const next = event.key === "Home" ? 0 : event.key === "End" ? count - 1
                  : event.key === "ArrowLeft" ? (index + count - 1) % count
                  : event.key === "ArrowRight" ? (index + 1) % count : -1;
                if (next < 0) return;
                event.preventDefault();
                const id = settingsTabs[next][0];
                setSettingsTab(id);
                document.getElementById("settings-tab-" + id)?.focus();
              }}>
                {settingsTabs.map(([id, label]) => (
                  <button key={id} id={`settings-tab-${id}`} type="button" role="tab" aria-selected={settingsTab === id} aria-controls={`settings-panel-${id}`} tabIndex={settingsTab === id ? 0 : -1} onClick={() => setSettingsTab(id)}>{label}</button>
                ))}
              </div>
              {settingsTab === "remote" && (
                <div id="settings-panel-remote" role="tabpanel" aria-labelledby="settings-tab-remote" className="settings-tab-panel form-surface">
                  <LanRemoteSettings />
                  <ClientAssignments announcementSchedules={data.announcementSchedules} advertisementSchedules={data.advertisementSchedules} />
                  <RemoteControllerDownload />
                </div>
              )}
              {settingsTab === "updates" && (
                <div id="settings-panel-updates" role="tabpanel" aria-labelledby="settings-tab-updates" className="settings-tab-panel form-surface">
              <SettingsCard title="Application Updates" description="Check for new versions and install updates for this Scheduler.">
                <div className="setting-readonly"><b>Installed version</b><span>{updateStatus.currentVersion || branding.version || "…"}</span></div>
                <SettingsStatus live tone={updateStatus.status === "error" ? "error"
                  : ["downloaded", "current"].includes(updateStatus.status) ? "success"
                  : ["checking", "available", "downloading", "installing"].includes(updateStatus.status) ? "pending" : "neutral"}>
                  {updateStatus.message || "Ready to check for updates"}
                </SettingsStatus>
                {updateStatus.status === "downloading" && <div className="update-progress" role="progressbar" aria-label="Update download progress" aria-valuemin={0} aria-valuemax={100} aria-valuenow={updateStatus.percent || 0}><span style={{ width: `${updateStatus.percent || 0}%` }} /></div>}
                <div className="form-inline">
                  {updateStatus.status === "downloaded" ? (
                    <button className="primary" onClick={() => { void window.twc.updaterInstall().then((started) => { if (!started) notify("The update installation could not be started. Please try again."); }).catch((error) => notify(String(error).replace(/^Error: /, ""))); }}>Restart and Install Update{updateStatus.version ? ` ${updateStatus.version}` : ""}</button>
                  ) : updateStatus.status !== "installing" && (
                    <button className="primary" disabled={["unsupported", "checking", "available", "downloading"].includes(updateStatus.status)} onClick={() => { void window.twc.updaterCheck().then(setUpdateStatus).catch((error) => notify(String(error).replace(/^Error: /, ""))); }}>{updateStatus.status === "checking" ? "Checking…" : "Check for Updates"}</button>
                  )}
                  <button className="subtle" onClick={() => setReleaseNotesRequest(value => value + 1)}>What's New</button>
                </div>
              </SettingsCard>
                </div>
               )}
              {settingsTab === "general" && (
                <div id="settings-panel-general" role="tabpanel" aria-labelledby="settings-tab-general" className="settings-tab-panel form-surface">
              <div className="panel form-panel">
                <h3>Startup &amp; Application Behavior</h3>
                <p>Choose how TWC Spotify Scheduler starts on this Windows computer.</p>
                <label className="checkline">
                  <input type="checkbox" checked={!!data.settings.startWithWindows} onChange={(e) => updateSetting("startWithWindows", e.target.checked)} />
                  Start with Windows
                </label>
                <small>Automatically launch the application when you sign in to Windows.</small>
                <label className="checkline">
                  <input type="checkbox" checked={!!data.settings.startMinimizedToTray} onChange={(e) => updateSetting("startMinimizedToTray", e.target.checked)} />
                  Start Minimized to System Tray
                </label>
                <small>When launched at Windows sign-in, keep the main window hidden until you open it from the tray.</small>
                <label htmlFor="missed-schedule-policy">Missed schedule recovery</label>
                <select id="missed-schedule-policy" value={data.settings.missedSchedulePolicy || "skip"} onChange={(e) => updateSetting("missedSchedulePolicy", e.target.value)}>
                  <option value="skip">Skip missed music starts</option>
                  <option value="latest-within-5-minutes">Run only the latest start if no more than 5 minutes late</option>
                </select>
                <small>Older starts are always skipped. Missed announcements are never replayed.</small>
              </div>
              <div className="panel form-panel branding-panel">
                <h3>Application Branding</h3>
                <p>Personalize the name and images shown in this installation.</p>
                <label>Pharmacy Name<input maxLength={100} value={branding.pharmacyName} onChange={(e) => setBranding((current: any) => ({ ...current, pharmacyName: e.target.value }))} /></label>
                <div className="branding-upload-grid">
                  <div><b>Pharmacy Logo</b><div className="branding-preview">{branding.pharmacyLogoPreview ? <img src={branding.pharmacyLogoPreview} alt="Pharmacy logo preview" /> : <span>Default TWC logo</span>}</div><button className="subtle" onClick={() => void uploadBrandAsset("logo")}>Choose Logo</button></div>
                  <div><b>Application Icon</b><div className="branding-preview icon-preview">{branding.pharmacyIconPreview ? <img src={branding.pharmacyIconSizes?.[128] || branding.pharmacyIconPreview} alt="Application icon preview" /> : <span>Default TWC icon</span>}</div><button className="subtle" onClick={() => void uploadBrandAsset("icon")}>Choose Icon</button></div>
                </div>
                <small>PNG, JPG, JPEG, or WebP. Maximum file size: 5 MB. The Windows executable icon is set during packaging.</small>
                <div className="form-inline"><button className="primary" onClick={() => void window.twc.brandingSave(branding).then(setBranding).then(() => notify("Application branding saved.")).catch((e) => notify(String(e).replace(/^Error: /, "")))}>Save Changes</button><button className="danger" onClick={() => {
                  if (window.confirm("Reset the application name, logo, and icon to the TWC defaults?")) {
                    void window.twc.brandingReset().then(setBranding).then(() => notify("Default TWC branding restored.")).catch((e) => notify(String(e)));
                  }
                }}>Reset to Default</button></div>
              </div>
                  <div className="panel form-panel">
                    <h3>Transfer Settings</h3>
                    <p>Move application settings, schedules, and saved playlist configuration to another PC. Connection tokens and local branding files are not included.</p>
                    <div className="form-inline">
                      <button className="subtle" onClick={async () => {
                        try {
                          const store = await window.twc.load();
                          const { pharmacyLogo: _logo, pharmacyIcon: _icon, ...portableSettings } = store.settings || {};
                          const payload = { format: "twc-spotify-scheduler-settings", version: 1, exportedAt: new Date().toISOString(), data: { settings: portableSettings, schedules: store.schedules || [], exceptions: store.exceptions || [], playlists: store.playlists || [] } };
                          const url = URL.createObjectURL(new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" }));
                          const link = document.createElement("a"); link.href = url; link.download = "twc-spotify-scheduler-settings.json"; link.click(); window.setTimeout(() => URL.revokeObjectURL(url), 1000);
                          notify("Settings exported successfully.");
                        } catch (error) { notify(`Export failed: ${String(error).replace(/^Error: /, "")}`); }
                      }}>Export Settings</button>
                      <button className="primary" onClick={() => document.getElementById("import-settings-file")?.click()}>Import Settings</button>
                      <input id="import-settings-file" type="file" accept=".json,application/json" style={{ display: "none" }} onChange={async (event) => {
                          const file = event.target.files?.[0]; event.target.value = ""; if (!file) return;
                          try {
                            if (file.size > 10 * 1024 * 1024) throw new Error("The settings file is too large.");
                            const payload = JSON.parse(await file.text());
                            if (!payload || payload.format !== "twc-spotify-scheduler-settings" || payload.version !== 1 || !payload.data || typeof payload.data !== "object" || !payload.data.settings || !Array.isArray(payload.data.schedules) || !Array.isArray(payload.data.exceptions) || !Array.isArray(payload.data.playlists)) throw new Error("This is not a supported TWC Scheduler settings export.");
                            await window.twc.validateSettingsImport(payload.data);
                            if (!window.confirm("Import and apply these settings? Existing application settings, schedules and playlist configuration will be overwritten.")) return;
                            await window.twc.save(payload.data, true);
                            setData(await window.twc.load());
                            notify("Settings imported successfully.");
                          } catch (error) { notify(`Import failed: ${String(error).replace(/^Error: /, "")}`); }
                        }} />
                    </div>
                    <small>Imported files are validated before they are saved. Settings files work across PCs running a compatible version of the application.</small>
                  </div>
                  <div className="panel form-panel">
                    <h3>Automatic Backup &amp; Restore</h3>
                    <p>Backups are encrypted and include application settings, music and announcement schedules, execution history, Quiet Hours playback state, branding, announcement and advertisement audio, and encrypted account connection files. Diagnostic logs and temporary files are excluded.</p>
                    <label className="checkline">
                      <input type="checkbox" checked={!!backupStatus?.settings?.enabled} disabled={!backupStatus || backupStatus.busy} onChange={async (event) => { try { setBackupStatus(await window.twc.backupUpdateSettings({ enabled: event.target.checked })); } catch (error) { notify(String(error).replace(/^Error: /, "")); } }} />
                      Enable automatic backups
                    </label>
                    <label htmlFor="backup-frequency">Backup frequency</label>
                    <select id="backup-frequency" value={backupStatus?.settings?.frequency || "daily"} disabled={!backupStatus || backupStatus.busy} onChange={async (event) => { try { setBackupStatus(await window.twc.backupUpdateSettings({ frequency: event.target.value })); } catch (error) { notify(String(error).replace(/^Error: /, "")); } }}>
                      <option value="daily">Daily</option><option value="weekly">Weekly</option>
                    </select>
                    <TimeField label="Daily Backup Time" value={backupStatus?.settings?.dailyTime || "02:00"} commitOnBlur disabled={!backupStatus || backupStatus.busy || backupStatus.settings.frequency !== "daily"} onChange={async time => {
                      try { setBackupStatus(await window.twc.backupUpdateSettings({ dailyTime: time })); }
                      catch (error) { notify(String(error).replace(/^Error: /, "")); }
                    }} />
                    <label htmlFor="backup-retention">Keep recent backups</label>
                    <select id="backup-retention" value={backupStatus?.settings?.retention || 10} disabled={!backupStatus || backupStatus.busy} onChange={async (event) => { try { setBackupStatus(await window.twc.backupUpdateSettings({ retention: Number(event.target.value) })); } catch (error) { notify(String(error).replace(/^Error: /, "")); } }}>
                      {[3, 5, 10, 20, 50].map(count => <option key={count} value={count}>{count} backups</option>)}
                    </select>
                    <div className="setting-readonly"><b>Backup folder</b><span>{backupStatus?.settings?.destination || "Loading…"}</span></div>
                    <div className="form-inline">
                      <button className="subtle" disabled={!backupStatus || backupStatus.busy} onClick={async () => { try { const next = await window.twc.backupChooseDestination(); if (next) setBackupStatus(next); } catch (error) { notify(String(error).replace(/^Error: /, "")); } }}>Choose Folder</button>
                      <button className="primary" disabled={!backupStatus || backupStatus.busy} onClick={async () => { try { const result = await window.twc.backupCreate(); if (result) notify("Backup completed successfully."); } catch (error) { notify(`Backup failed: ${String(error).replace(/^Error: /, "")}`); } }}>Create Backup Now</button>
                      <button className="subtle" disabled={!backupStatus || backupStatus.busy} onClick={async () => { try { const preview = await window.twc.backupSelectRestore(); if (preview) setRestoreBackupPreview(preview); } catch (error) { notify(`Backup validation failed: ${String(error).replace(/^Error: /, "")}`); } }}>Select Backup to Restore</button>
                    </div>
                    {backupStatus?.progress && <><small role="status" aria-live="polite">{backupStatus.progress.message}</small><div className="update-progress" role="progressbar" aria-label="Backup operation progress" aria-valuemin={0} aria-valuemax={100} aria-valuenow={backupStatus.progress.percent}><span style={{ width: `${backupStatus.progress.percent}%` }} /></div></>}
                    {backupStatus?.lastError && <small className="updater-error" role="alert">{backupStatus.lastError}</small>}
                    {backupStatus?.settings?.lastSuccessfulAt && <small>Last successful backup: {formatLocalDateTime(backupStatus.settings.lastSuccessfulAt, { seconds: true })}</small>}
                    {restoreBackupPreview && <div className="panel">
                      <h4>Backup selected for restore</h4>
                      <p>Created {formatLocalDateTime(restoreBackupPreview.createdAt, { seconds: true })} · Version {restoreBackupPreview.appVersion} · {(restoreBackupPreview.totalBytes / (1024 * 1024)).toFixed(1)} MB · {restoreBackupPreview.fileCount} files</p>
                      <p>Includes: {restoreBackupPreview.categories.join(", ")}</p>
                      {restoreBackupPreview.restoreKind === "complete" && <p><strong>Complete Scheduler backup.</strong> Application and Scheduler security state will be restored together from this archive.</p>}
                      {restoreBackupPreview.restoreKind === "legacy-application-data" && <p role="alert"><strong>Legacy application-data backup.</strong> It contains no Scheduler security state. Current certificates, pairings, assignments, and system-audio targets will be preserved.</p>}
                      <div className="form-inline">
                        <button className="danger" disabled={backupStatus?.busy} onClick={async () => {
                          try { const result = await window.twc.backupRestore(restoreBackupPreview.token); if (result?.cancelled) return; setRestoreBackupPreview(null); notify("Restore completed. Restarting the application…"); }
                          catch (error) { notify(`Restore failed: ${String(error).replace(/^Error: /, "")}`); }
                        }}>Restore and Restart</button>
                        <button className="subtle" onClick={() => setRestoreBackupPreview(null)}>Cancel</button>
                      </div>
                    </div>}
                  </div>
                  <div className="panel">
                    <h3>Backup History</h3>
                    <p>Review recent backup attempts and delete backups you no longer need.</p>
                    {backupStatus?.settings?.history?.length ? <div className="schedule-list">
                      {[...backupStatus.settings.history].reverse().map((item: any, index: number) => {
                        const created = formatLocalDateTime(item.createdAt, { seconds: true });
                        const complete = item.status === "complete";
                        return <div className="schedule-row" key={`${item.file}-${index}`}>
                          <div className="schedule-name">
                            <b>{created} · {complete ? "Complete" : "Failed"}</b>
                            <span>{complete ? `${(item.size / (1024 * 1024)).toFixed(1)} MB · ${item.reasonType || "backup"}` : item.reason || "Backup did not finish"}</span>
                          </div>
                          <button className="danger" aria-label={`Delete backup from ${created}`} disabled={!complete || !item.file || backupStatus.busy} onClick={async () => {
                            try {
                              const removed = await window.twc.backupDelete(item.file);
                              if (removed === null) return;
                              setRestoreBackupPreview((current: { createdAt: string } | null) => current?.createdAt === item.createdAt ? null : current);
                              notify(removed ? "Backup deleted." : "Backup file was already missing. Its history entry was removed.");
                            } catch (error) { notify(`Could not delete backup: ${String(error).replace(/^Error: /, "")}`); }
                          }}>Delete</button>
                        </div>;
                      })}
                    </div> : <p>No backups have been created yet.</p>}
                    <small>Automatic backups are checked while the application is running, including when it is hidden in the system tray. A backup is also attempted before installing an application update.</small>
                  </div>
                </div>
               )}
              {settingsTab === "spotify" && (
                <div id="settings-panel-spotify" role="tabpanel" aria-labelledby="settings-tab-spotify" className="settings-tab-panel form-surface">
              <div className="panel form-panel">
                <h3>Spotify</h3>
                <p>
                  Connect Spotify to control playback and access playlists. Windows protects the saved connection.
                </p>
                <label>
                  Spotify Client ID
                  <input
                    value={data.settings.spotifyClientId || ""}
                    onChange={(e) =>
                      updateSetting("spotifyClientId", e.target.value)
                    }
                    placeholder="Enter your Spotify app Client ID"
                  />
                </label>
                <small>
                  <strong>Spotify Redirect URI</strong>
                  <br />
                  <code>http://127.0.0.1:8888/callback</code>
                  <br />
                  Register this exact URL under Redirect URIs for your app in the Spotify Developer Dashboard.
                </small>
                <div className="spotify-connection-layout">
                  <div className="spotify-connection-status">
                    <SettingsStatus live tone={spotifyAuthorizationStage || spotify.message === "Checking..." ? "pending"
                      : spotify.connected ? "success" : spotify.state === "disconnected" ? "neutral" : "error"}>
                      {spotifyAuthorizationStage === "waiting" ? "Waiting for authorization in your browser."
                        : spotifyAuthorizationStage ? "Connecting to Spotify…"
                        : spotify.connected ? spotify.name ? `Connected as ${spotify.name}` : "Connected to Spotify"
                        : spotify.state === "authentication-required" ? `Token expired. ${spotify.message}`
                        : spotify.message === "Checking..." ? "Checking Spotify connection…"
                        : spotify.state === "disconnected" || /Connect Spotify in Settings/i.test(spotify.message) ? "Not connected"
                        : `Connection error. ${spotify.message}`}
                    </SettingsStatus>
                  </div>
                  {spotify.connected && spotify.state === "no-playback-device" && <small>{spotify.recoveryMessage}</small>}
                  {spotifyAuthorizationError && <small className="updater-error" role="alert">
                    {/canceled|denied/i.test(spotifyAuthorizationError) ? "" : "Authorization failed. "}{spotifyAuthorizationError}
                  </small>}
                  <div className="spotify-connection-actions">
                    <button className="primary" disabled={!!spotifyAuthorizationStage} onClick={connect}>
                      {spotifyAuthorizationStage === "waiting" ? "Waiting for authorization…"
                        : spotifyAuthorizationStage ? "Connecting…"
                        : spotifyAuthorizationError ? "Retry authorization"
                        : spotify.connected ? "Reconnect Spotify" : "Connect Spotify"}
                    </button>
                    {spotifyAuthorizationStage === "waiting" && (
                      <button className="subtle" onClick={() => void window.twc.spotifyCancelConnect().catch(error => notify(String(error)))}>Cancel authorization</button>
                    )}
                    {spotify.connected && !spotifyAuthorizationStage && (
                      <button className="danger" onClick={() => { if (window.confirm("Disconnect Spotify? Playback controls will require you to connect again.")) void disconnect(); }}>
                        Disconnect Spotify
                      </button>
                    )}
                  </div>
                </div>
                <small>
                  Required scopes: playlist read, profile, and playback state/control.
                </small>
                <small className="policy-note">
                  Spotify accounts are for personal, non-commercial use. Spotify
                  says its service must not be played publicly from a business.{" "}
                  <a
                    href="https://support.spotify.com/us/article/spotify-public-commercial-use/"
                    target="_blank"
                    rel="noreferrer"
                  >
                    Spotify's public-use policy
                  </a>
                </small>
              </div>
                </div>
               )}
              {settingsTab === "google" && (
                <div id="settings-panel-google" role="tabpanel" aria-labelledby="settings-tab-google" className="settings-tab-panel form-surface">
              <div className="panel form-panel google-panel">
                <h3>Google Business Profile</h3>
                <p>
                  Connect a Google account to review business hours and import them into the Scheduler.
                </p>
                <section className="google-settings-section">
                  <h4>Account</h4>
                  <label>
                    Google OAuth Desktop Client ID
                    <input
                      value={data.settings.googleClientId || ""}
                      onChange={(e) =>
                        updateSetting("googleClientId", e.target.value)
                      }
                      placeholder="Enter your Google OAuth client ID"
                    />
                  </label>
                  <div className="google-connection-layout">
                    <div className="google-connection-status">
                      <SettingsStatus live tone={googleBusy || googleDemo ? "pending" : googleConnected ? "success" : "neutral"}>
                        {googleBusy ? "Working…" : googleDemo ? "Demo data" : googleConnected ? "Connected" : "Disconnected"}
                      </SettingsStatus>
                    </div>
                    <div className="google-connection-actions">
                    <button
                      className="primary"
                      disabled={googleBusy}
                      onClick={() => void googleConnect()}
                    >
                      {googleBusy ? "Connecting..." : "Connect Google Account"}
                    </button>
                    {googleConnected && (
                      <button
                        className="danger"
                        disabled={googleBusy}
                        onClick={() => {
                          if (!window.confirm("Disconnect Google Business Profile? Existing schedules will be kept.")) return;
                          void (window.twc as any)
                            .googleDisconnect()
                            .then(() => {
                              setGoogleConnected(false);
                              setGoogleLocations([]);
                            });
                        }}
                      >
                        Disconnect
                      </button>
                    )}
                    <button
                      className="subtle"
                      disabled={googleBusy}
                      onClick={setGoogleDemo}
                    >
                      Load demo/test data
                    </button>
                    </div>
                  </div>
                  <details className="settings-advanced">
                  <summary>Advanced OAuth setup</summary>
                  <small>
                    Google documents the Desktop token exchange secret as
                    optional. If Google reports that a client secret is missing,
                    import the downloaded Desktop OAuth JSON here; Electron
                    encrypts its secret in system storage.
                  </small>
                  <button
                    className="subtle"
                    disabled={googleBusy || !data.settings.googleClientId}
                    onClick={() => void googleImportDesktopClient()}
                  >
                    Import Desktop OAuth Client JSON
                  </button>
                  </details>
                </section>
                {googleLocations.length > 0 && (
                  <section className="google-settings-section">
                    <h4>Business location and hours</h4>
                    <label>
                      Business location
                      <select
                        value={
                          data.settings.googleLocation ||
                          (googleDemo ? "demo" : "")
                        }
                        onChange={(e) => {
                          const location = googleLocations.find(
                            (x) => x.name === e.target.value,
                          );
                          persist({
                            ...data,
                            settings: {
                              ...data.settings,
                              googleLocation: e.target.value,
                              googleLocationTitle: location?.title || "",
                            },
                          });
                          setGooglePreview(null);
                          setGoogleHoursSource(null);
                          setGoogleHours(null);
                          setGoogleDemoMode(false);
                        }}
                      >
                        <option value="">Select a location</option>
                        {googleLocations.map((x) => (
                          <option key={x.name} value={x.name}>
                            {x.title}
                            {googleDemo ? " (demo)" : ""}
                          </option>
                        ))}
                      </select>
                    </label>
                    <div className="google-action-row">
                      <button
                        className="subtle"
                        disabled={googleBusy || !data.settings.googleLocation}
                        onClick={() =>
                          googleDemo
                            ? setGoogleHours(
                                parseBusinessHours(demoBusinessHours),
                              )
                            : void googleRefresh()
                        }
                      >
                        <RefreshCw size={16} />
                        Refresh Schedule
                      </button>
                      <label>
                        Auto sync
                        <select
                          value={data.settings.googleSyncMinutes || 0}
                          onChange={(e) =>
                            updateSetting(
                              "googleSyncMinutes",
                              Number(e.target.value),
                            )
                          }
                        >
                          <option value="0">Manual only</option>
                          <option value="60">Every hour</option>
                          <option value="360">Every 6 hours</option>
                          <option value="1440">Daily</option>
                        </select>
                      </label>
                    </div>
                  </section>
                )}
                {data.settings.googleLastSync && (
                  <small>
                    Last successful live sync:{" "}
                    {formatLocalDateTime(data.settings.googleLastSync, { seconds: true })}
                  </small>
                )}
                {googleError && (
                  <p className="settings-error" role="alert">{googleError}</p>
                )}
                {googleHours && (
                  <section className="google-settings-section">
                    <h4>
                      {googleHoursSource?.kind === "csv"
                        ? googleHoursSource.title
                        : googleDemo
                          ? "Demo weekly hours  |  test data"
                          : "Regular business hours and holiday exceptions"}
                    </h4>
                    <div className="schedule-list">
                      {["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"].map(
                        (day) => {
                          const periods = googleHours.regular.filter(
                            (x: any) => x.day === day,
                          );
                          return (
                            <div className="schedule-row" key={day}>
                              <b>{day}</b>
                              <span>
                                {periods.length
                                  ? periods
                                      .map(
                                        (x: any) =>
                                          `${formatClockTime(x.start)} – ${formatClockTime(x.end)}${x.overnight ? " (overnight)" : ""}`,
                                      )
                                      .join(", ")
                                  : googleHours.closedDays.includes(day)
                                    ? "Closed (explicitly listed)"
                                    : "No hours provided"}
                              </span>
                            </div>
                          );
                        },
                      )}
                      {googleHours.special.map((x: any) => (
                        <div className="schedule-row" key={x.date}>
                          <b>
                            {formatCalendarDate(x.date)}
                            {x.name ? `  |  ${x.name}` : ""}
                          </b>
                          <span>
                            {x.closed
                              ? "Closed  |  holiday exception"
                              : `${formatClockTime(x.start)} – ${formatClockTime(x.end)}  |  special hours`}
                          </span>
                        </div>
                      ))}
                    </div>
                    <div className="google-import-row">
                      <small>
                        Playlist:{" "}
                        {playlists.find(
                          (p: any) => p.id === data.settings.defaultPlaylist,
                        )?.name || "Select a default playlist under Playlists"}
                      </small>
                      <button
                        className="primary"
                        disabled={
                          !data.settings.defaultPlaylist ||
                          !(
                            googleHoursSource ||
                            data.settings.googleLocation ||
                            googleDemo
                          ) ||
                          googleBusy ||
                          googleImporting
                        }
                        onClick={previewGoogleImport}
                      >
                        Preview Import
                      </button>
                    </div>
                  </section>
                )}
                {googlePreview && (
                  <div className="google-review panel">
                    <h4>Review schedule changes</h4>
                    <div className="google-summary">
                      <span>
                        <b>{googlePreview.schedules.length}</b> new or updated
                        periods
                      </span>
                      <span>
                        <b>{googlePreview.exceptions.length}</b> holiday
                        overrides
                      </span>
                      <span>
                        <b>{googlePreview.duplicates}</b> duplicates skipped
                      </span>
                      <span>
                        <b>{googlePreview.conflicts.length}</b> conflicts found
                      </span>
                    </div>
                    <div className="google-schedule-preview">
                      {googlePreview.previewSchedules.map((schedule: any) => (
                        <div className="schedule-row" key={schedule.id}>
                          <b>
                            {schedule.dates?.[0] ? formatCalendarDate(schedule.dates[0]) : schedule.days.join(", ")}
                          </b>
                          <span>
                            {formatClockTime(schedule.start)} – {formatClockTime(schedule.end)}
                            {schedule.dates
                              ? "  |  holiday exception"
                              : "  |  weekly schedule"}
                            <small>
                              {schedule.isDuplicate
                                ? "Already imported  |  duplicate skipped"
                                : schedule.dates
                                  ? "Date-specific override"
                                  : `Selected days: ${schedule.days.join(", ")}`}
                            </small>
                          </span>
                        </div>
                      ))}
                    </div>
                    {googlePreview.conflicts.length > 0 && (
                      <>
                        <p>
                          Resolve each conflicting weekday or date. Keeping an
                          existing schedule excludes imported hours for the
                          affected day; other matching weekdays remain grouped.
                          Replacing removes the conflicting schedule only after
                          you apply.
                        </p>
                        <ul className="google-conflicts">
                          {googlePreview.conflicts.map((conflict: any) => (
                            <li key={conflict.id}>
                              <div>
                                <b>
                                  {conflict.location} | {formatCalendarDate(conflict.day) || conflict.day}
                                </b>
                                <span>
                                  Imported {formatClockTime(conflict.candidate.start)} – {formatClockTime(conflict.candidate.end)} overlaps "
                                  {formatSpecialHoursName(conflict.existing.name)}" (
                                  {formatClockTime(conflict.existing.start)} – {formatClockTime(conflict.existing.end)})
                                </span>
                              </div>
                              <div className="google-conflict-actions">
                                <button
                                  className={
                                    googleResolutions[conflict.id] === "keep"
                                      ? "primary"
                                      : "subtle"
                                  }
                                  disabled={googleImporting}
                                  onClick={() =>
                                    setGoogleResolutions({
                                      ...googleResolutions,
                                      [conflict.id]: "keep",
                                    })
                                  }
                                >
                                  Keep existing
                                </button>
                                <button
                                  className={
                                    googleResolutions[conflict.id] === "replace"
                                      ? "primary"
                                      : "subtle"
                                  }
                                  disabled={googleImporting}
                                  onClick={() =>
                                    setGoogleResolutions({
                                      ...googleResolutions,
                                      [conflict.id]: "replace",
                                    })
                                  }
                                >
                                  Replace existing
                                </button>
                              </div>
                            </li>
                          ))}
                        </ul>
                      </>
                    )}
                    {googlePreview.special.map((x: any) => (
                      <div className="schedule-row" key={x.date}>
                        <b>
                          {formatCalendarDate(x.date)}
                          {x.schedule?.name ? `  |  ${formatSpecialHoursName(x.schedule.name)}` : ""}
                        </b>
                        <span>
                          {x.closed
                            ? "Close imported music for this date"
                            : `Use ${formatClockTime(x.schedule.start)} – ${formatClockTime(x.schedule.end)} on this date`}
                          {x.duplicate ? "  |  already imported" : ""}
                        </span>
                      </div>
                    ))}
                    <div className="google-review-actions">
                      <button
                        className="primary"
                        disabled={
                          googleImporting ||
                          googlePreview.conflicts.some(
                            (x: any) => !googleResolutions[x.id],
                          )
                        }
                        onClick={() => void applyGoogleImport()}
                      >
                        {googleImporting ? "Applying..." : "Apply changes"}
                      </button>
                      <button
                        className="subtle"
                        disabled={googleImporting}
                        onClick={() => {
                          setGooglePreview(null);
                          setGoogleResolutions({});
                        }}
                      >
                        Cancel import
                      </button>
                    </div>
                  </div>
                )}
              </div>
              <section className="panel form-panel google-csv-panel csv-import-help">
                  <div>
                    <h3>Import Business Hours from CSV</h3>
                    <p>
                      Choose the matching CSV type. Review the parsed hours
                      and grouped schedules before applying changes.
                    </p>
                    <div className="csv-template-actions">
                      <button
                        className="subtle"
                        onClick={() => downloadBusinessHoursCsvTemplate("weekly")}
                      >
                        Download Weekly Hours Template (.csv)
                      </button>
                      <button
                        className="subtle"
                        onClick={() => downloadBusinessHoursCsvTemplate("holidays")}
                      >
                        Download Holiday Exceptions Template (.csv)
                      </button>
                    </div>
                    <div className="csv-format-grid">
                      <div>
                        <b>Weekly hours columns</b>
                        <code>day, open_time, close_time, status</code>
                        <small>Example: Monday, 8:00 AM, 6:00 PM, open</small>
                      </div>
                      <div>
                        <b>Holiday exception columns</b>
                        <code>date, name, open_time, close_time, status</code>
                        <small>
                          Example: 25/12/2026, Christmas Day, (empty),
                          (empty), closed
                        </small>
                      </div>
                    </div>
                    <ul>
                      <li>
                        Weekly hours use full weekday names; holiday exceptions
                        use DD/MM/YYYY dates.
                      </li>
                      <li>
                        Enter times with AM or PM. Status must be open or
                        closed.
                      </li>
                      <li>Closed rows can have empty opening and closing times.</li>
                      <li>
                        Matching weekly time ranges are grouped into one schedule
                        with multiple selected days.
                      </li>
                      <li>
                        Holiday exceptions override regular hours only on their
                        specified dates.
                      </li>
                    </ul>
                  </div>
                  <div className="csv-upload-actions">
                    <input
                      ref={weeklyCsvInput}
                      type="file"
                      accept=".csv,text/csv"
                      hidden
                      onChange={(event) => void importBusinessHoursCsv(event, "weekly")}
                    />
                    <button
                      className="primary"
                      disabled={googleBusy || googleImporting}
                      onClick={() => weeklyCsvInput.current?.click()}
                    >
                      <FileUp size={16} />
                      Upload Weekly Hours CSV
                    </button>
                    <input
                      ref={holidayCsvInput}
                      type="file"
                      accept=".csv,text/csv"
                      hidden
                      onChange={(event) => void importBusinessHoursCsv(event, "holidays")}
                    />
                    <button
                      className="primary"
                      disabled={googleBusy || googleImporting}
                      onClick={() => holidayCsvInput.current?.click()}
                    >
                      <FileUp size={16} />
                      Upload Holiday Exceptions CSV
                    </button>
                  </div>
              </section>
                </div>
              )}
              {settingsTab === "scheduler" && (
                <div id="settings-panel-scheduler" role="tabpanel" aria-labelledby="settings-tab-scheduler" className="settings-tab-panel form-surface">
              <div className="panel form-panel">
                <h3>Scheduler</h3>
                <p>Control whether the Scheduler runs automatically at the configured times.</p>
                <SettingsStatus tone={data.settings.schedulerEnabled ? "success" : "neutral"}>{data.settings.schedulerEnabled ? "Enabled" : "Disabled"}</SettingsStatus>
                <div className="setting-readonly">
                  <b>Computer time zone</b>
                  <span>
                    {Intl.DateTimeFormat().resolvedOptions().timeZone ||
                      "Windows local time"}
                  </span>
                </div>
                <label className="checkline">
                  <input
                    type="checkbox"
                    checked={!!data.settings.schedulerEnabled}
                    onChange={(e) =>
                      updateSetting("schedulerEnabled", e.target.checked)
                    }
                  />{" "}
                  Enable scheduler
                </label>
                <small>
                  Schedule times always follow the Windows computer's current
                  local time and time-zone rules.
                </small>
                <details className="settings-advanced">
                <summary>Restore defaults</summary>
                <p>Reset scheduling and Spotify preferences and disconnect Spotify.</p>
                <button
                  className="danger"
                  onClick={() => {
                    if (
                      !confirm(
                        "Restore scheduler and Spotify preferences to defaults and disconnect Spotify?",
                      )
                    )
                      return;
                    void window.twc
                      .spotifyDisconnect()
                      .then(setSpotify)
                      .catch(() => undefined);
                    const next = {
                      ...data,
                      settings: {
                        ...data.settings,
                        schedulerEnabled: true,
                        defaultPlaylist: "",
                        defaultPlaylistUri: "",
                        spotifyClientId: "",
                      },
                    };
                    void persist(next, true);
                  }}
                >
                  Restore Settings Defaults
                </button>
                </details>
              </div>
                </div>
               )}
              {settingsTab === "audio" && (
                <div id="settings-panel-audio" role="tabpanel" aria-labelledby="settings-tab-audio" className="settings-tab-panel form-surface">
              <SettingsCard title="Audio Output" description="Play a short test tone through the Windows default audio output. Listen to confirm the tone is audible.">
                <button className="primary" onClick={audioTest}>
                  <Volume2 size={18} />
                  Test audio output
                </button>
              </SettingsCard>
                </div>
               )}
            </>
          )}
          {page === "Logs" && (
            <div className="form-surface standard-page logs-page">
              <PageHeading
                title="Logs"
                sub="Recent application activity and integration errors."
                action={
                  <button
                    className="danger"
                    onClick={() => {
                      if (confirm("Clear all logs?"))
                        void window.twc
                          .logsClear()
                          .then(() =>
                            setData((current: any) => ({
                              ...current,
                              logs: [],
                            })),
                          )
                          .catch((e) => notify(String(e)));
                    }}
                  >
                    <Trash2 size={17} />
                    Clear logs
                  </button>
                }
              />
              <LogEntries entries={data.logs || []} />
            </div>
          )}
          {page === "About" && (
            <div className="form-surface standard-page about-page">
              <PageHeading title="About" sub={`${branding.pharmacyName} Music Scheduler`} />
              <SettingsCard title={branding.pharmacyName} description="A local desktop tool for configuring music schedules and quiet hours.">
                <div className="about-identity">
                  <span className="app-mark">
                    <img src={branding.pharmacyLogoPreview || branding.pharmacyIconSizes?.[128] || branding.pharmacyIconPreview || "./icons/app-icon.ico"} alt={`${branding.pharmacyName} brand`} />
                  </span>
                  <div>
                    <strong>Music Scheduler</strong>
                    <div className="about-version"><SettingsStatus>Version {branding.version || "..."}</SettingsStatus></div>
                  </div>
                </div>
              </SettingsCard>
              <SettingsCard title="Schedule Behavior" description="Schedules use this computer's local time.">
                <p>
                  Missed music starts follow the recovery policy in Settings. Expired announcements are skipped, and active Quiet Hours are re-applied on startup or wake.
                </p>
              </SettingsCard>
              <SettingsCard title="Documentation" description="Reference information for the Spotify integration.">
                <a className="about-doc-link" href="https://developer.spotify.com/documentation/web-api" target="_blank" rel="noreferrer">
                  Spotify Web API documentation <ExternalLink size={14} />
                </a>
              </SettingsCard>
            </div>
          )}
          <footer className="footer">
            <div className="scheduler-state">
              <Circle
                size={15}
                fill={data.settings.schedulerEnabled ? "#14b84f" : "#9aa7bb"}
                color={data.settings.schedulerEnabled ? "#14b84f" : "#9aa7bb"}
              />
              <b>
                {data.settings.schedulerEnabled
                  ? "Scheduler enabled"
                  : "Scheduler paused"}
              </b>
            </div>
            <span className="divider" />
            <span>{branding.pharmacyName} Music Scheduler v{branding.version || "…"}</span>
            <span className="footer-right">
              <img src="./hm_logo.png" alt="HM Logo" />
            </span>
          </footer>
        </div>
      </main>
      {toast && (
        <div className="toast">
          <Info size={18} />
          {toast}
          <button onClick={() => setToast("")}>
            <X size={17} />
          </button>
        </div>
      )}
      {modal !== false && (
        <ScheduleDialog
          initial={modal}
          hasDefaultPlaylist={!!data.settings.defaultPlaylist}
          playlists={playlists}
          schedules={data.schedules}
          onCancel={() => setModal(false)}
          onSave={saveSchedule}
          notify={notify}
        />
      )}
      {exceptionModal !== null && (
        <ExceptionDialog
          playlists={playlists}
          initial={typeof exceptionModal === "number" ? data.exceptions[exceptionModal] : undefined}
          existing={(data.exceptions || []).filter((_: any, index: number) => index !== exceptionModal)}
          onCancel={() => setExceptionModal(null)}
          onSave={(value: any) => {
            persist({
              ...data,
              exceptions: typeof exceptionModal === "number"
                ? data.exceptions.map((item: any, index: number) => index === exceptionModal ? value : item)
                : [...(data.exceptions || []), value],
            });
            setExceptionModal(null);
          }}
          notify={notify}
        />
      )}
    </div>
  );
}
function ExceptionDialog({
  playlists,
  initial,
  existing,
  onCancel,
  onSave,
  notify,
}: any) {
  const [date, setDate] = useState(initial?.date ?? "");
  const [type, setType] = useState<"skip" | "replace">(initial?.type ?? "skip");
  const [playlistId, setPlaylistId] = useState(initial?.playlistId ?? "");
  const [label, setLabel] = useState(initial?.label ?? "");
  function submit(e: any) {
    e.preventDefault();
    const parsed = new Date(`${date}T00:00:00`);
    if (
      !/^\d{4}-\d{2}-\d{2}$/.test(date) ||
      Number.isNaN(parsed.getTime()) ||
      `${parsed.getFullYear()}-${String(parsed.getMonth() + 1).padStart(2, "0")}-${String(parsed.getDate()).padStart(2, "0")}` !==
        date
    ) {
      notify("Choose a valid exception date.");
      return;
    }
    if (existing.some((item: any) => item.date === date && (!initial || item.scheduleId === initial.scheduleId))) {
      notify("An exception already exists for this date.");
      return;
    }
    const playlist = playlists.find((item: any) => item.id === playlistId);
    if (type === "replace" && !playlist) {
      notify("Select an available Spotify playlist for the replacement.");
      return;
    }
    onSave({
      date,
      type,
      ...(initial?.scheduleId ? { scheduleId: initial.scheduleId } : {}),
      ...(initial?.googleSourceId ? { googleSourceId: initial.googleSourceId } : {}),
      ...(type === "replace"
        ? { playlistId, playlistName: playlist.name }
        : {}),
      ...(label.trim() ? { label: label.trim() } : {}),
    });
  }
  return (
    <div
      className="overlay"
      onMouseDown={(e) => e.target === e.currentTarget && onCancel()}
    >
      <form className="dialog form-surface schedule-editor" role="dialog" aria-modal="true" aria-labelledby="exception-editor-title" onSubmit={submit}>
        <div className="dialog-head">
          <div>
            <h2 id="exception-editor-title">Date exception</h2>
            <span>Change scheduled playback for one local calendar date.</span>
          </div>
          <button type="button" className="subtle icon-btn" aria-label="Close editor" onClick={onCancel}>
            <X />
          </button>
        </div>
        <DateField label="Date" value={date} onChange={setDate} />
        <label>
          Action
          <select
            value={type}
            onChange={(e) => setType(e.target.value as "skip" | "replace")}
          >
            <option value="skip">Skip scheduled playback</option>
            <option value="replace">Use a replacement playlist</option>
          </select>
        </label>
        {type === "replace" && (
          <label>
            Replacement playlist
            <select
              value={playlistId}
              onChange={(e) => setPlaylistId(e.target.value)}
              required
            >
              <option value="">Select a Spotify playlist</option>
              {playlists.map((item: any) => (
                <option key={item.id} value={item.id}>
                  {item.name}
                </option>
              ))}
            </select>
          </label>
        )}
        <label>
          Note (optional)
          <input
            maxLength={200}
            value={label}
            onChange={(e) => setLabel(e.target.value)}
          />
        </label>
        <div className="dialog-actions">
          <button type="button" className="outline" onClick={onCancel}>
            Cancel
          </button>
          <button type="submit" className="primary">
            <Check size={17} />
            Save exception
          </button>
        </div>
      </form>
    </div>
  );
}
function PageHeading({ title, sub, action }: any) {
  return (
    <div className="page-heading">
      <div>
        <h1>{title}</h1>
        <p>{sub}</p>
      </div>
      {action}
    </div>
  );
}
type LogEntry = { time: string; level: string; message: string };

function LogEntries({ entries }: { entries: LogEntry[] }) {
  const [query, setQuery] = useState("");
  const [level, setLevel] = useState("");
  const levels = [...new Set(entries.map(entry => entry.level))].sort();
  const activeLevel = levels.includes(level) ? level : "";
  const term = query.trim().toLowerCase();
  const filtered = entries.flatMap(entry => {
    const timestamp = formatLocalDateTime(entry.time, { seconds: true });
    const message = formatLogDateTimes(entry.message);
    const label = logLevelNames[entry.level] ?? entry.level;
    return (!activeLevel || entry.level === activeLevel) &&
      (!term || [timestamp, entry.time, label, message, entry.message].some(value => value.toLowerCase().includes(term)))
      ? [{ ...entry, timestamp, message, label }] : [];
  });

  return (
    <SettingsCard title="Activity Log" description="Review Scheduler activity and integration diagnostics.">
      {entries.length > 0 && (
        <div className="log-filters">
          <label className="settings-field">Search logs
            <input type="search" value={query} onChange={event => setQuery(event.target.value)} placeholder="Search messages or dates" />
          </label>
          <label className="settings-field">Severity
            <select value={activeLevel} onChange={event => setLevel(event.target.value)}>
              <option value="">All severities</option>
              {levels.map(value => <option key={value} value={value}>{logLevelNames[value] ?? value}</option>)}
            </select>
          </label>
          {(query || activeLevel) && <button className="subtle" type="button" onClick={() => { setQuery(""); setLevel(""); }}>Clear Filters</button>}
        </div>
      )}
      {filtered.length > 0 ? (
        <>
          {(term || activeLevel) && <small role="status">{filtered.length} of {entries.length} entries</small>}
          <div className="log-list">
            {filtered.map((entry, index) => (
              <div className="log-entry" key={index}>
                <time dateTime={entry.time}>{entry.timestamp}</time>
                <SettingsStatus tone={entry.level === "error" ? "error" : entry.level === "warn" ? "pending" : entry.level === "success" ? "success" : "neutral"}>{entry.label}</SettingsStatus>
                <span className="log-message">{entry.message}</span>
              </div>
            ))}
          </div>
        </>
      ) : entries.length > 0 ? (
        <Empty title="No matching entries" text="Try another search or severity." />
      ) : (
        <Empty title="No logs yet" text="Application and integration events will appear here." />
      )}
    </SettingsCard>
  );
}

const logLevelNames: Record<string, string> = { info: "Info", warn: "Warning", error: "Error", success: "Success" };

function Empty({ title, text }: any) {
  return (
    <div className="empty">
      <span className="square-icon">
        <ListMusic />
      </span>
      <b>{title}</b>
      <span>{text}</span>
    </div>
  );
}
function BrandAsset({ variant }: { variant: "logo" | "mark" }) {
  const [candidate, setCandidate] = useState(0);
  const files =
    variant === "logo"
      ? ["./branding/twc-stafford-logo.svg", "./branding/twc-stafford-logo.png"]
      : [
          "./branding/twc-stafford-mark.svg",
          "./branding/twc-stafford-mark.png",
        ];
  if (candidate >= files.length)
    return variant === "logo" ? (
      <div className="brand-fallback-text">
        <b>TWC Stafford</b>
        <span>Music Scheduler</span>
      </div>
    ) : (
      <span className="title-icon icon-wrapper">
        <Music2 />
      </span>
    );
  return (
    <img
      className={variant === "logo" ? "brand-image" : "title-brand-image"}
      src={files[candidate]}
      alt={variant === "logo" ? "TWC Stafford" : "TWC Stafford mark"}
      onError={() => setCandidate((i) => i + 1)}
    />
  );
}
function ScheduleDialog({
  initial,
  hasDefaultPlaylist,
  playlists,
  schedules,
  onCancel,
  onSave,
  notify,
}: any) {
  const [saving, setSaving] = useState(false);
  const [form, setForm] = useState<Schedule>(
    initial || {
      id: crypto.randomUUID(),
      name: "Music schedule",
      days: ["Mon", "Tue", "Wed", "Thu", "Fri"],
      start: "09:00",
      end: "17:00",
      playlistId: "",
      playlistName: "",
      enabled: true,
      quiet: false,
    },
  );
  const set = (k: string, v: any) => setForm({ ...form, [k]: v });
  const specificDate = form.date !== undefined;
  async function submit(e: any) {
    e.preventDefault();
    if (saving) return;
    if (!form.name.trim()) {
      notify("Enter a schedule name.");
      return;
    }
    const invalid = form.date === "" ? "Enter a valid specific date as DD/MM/YYYY." : validateSchedule(form);
    if (invalid) {
      notify(invalid);
      return;
    }
    if (form.enabled && !form.quiet && !form.playlistId) {
      notify("Select a Spotify playlist for this enabled music schedule.");
      return;
    }
    const conflict = schedules.find(
      (s: Schedule) =>
        !specificDate &&
        !s.date &&
        !form.quiet &&
        !s.quiet &&
        s.id !== form.id &&
        schedulesConflict(form, s),
    );
    if (conflict) {
      notify(`This overlaps "${conflict.name}". Adjust the days or times.`);
      return;
    }
    const overlap = playlists.find((p: any) => p.id === form.playlistId);
    setSaving(true);
    try {
      await onSave({
        ...form,
        playlistName: overlap?.name || "",
        name: form.name.trim(),
      });
    } finally {
      setSaving(false);
    }
  }
  return (
    <div
      className="overlay"
      onMouseDown={(e) => e.target === e.currentTarget && onCancel()}
    >
      <form className="dialog form-surface schedule-editor" role="dialog" aria-modal="true" aria-labelledby="schedule-editor-title" onSubmit={submit}>
        <div className="dialog-head">
          <div>
            <h2 id="schedule-editor-title">{initial ? "Edit schedule" : "New schedule"}</h2>
            <span>
              Configure recurring local-time playback or quiet-hour boundaries.
            </span>
          </div>
          <button type="button" className="subtle icon-btn" aria-label="Close editor" onClick={onCancel}>
            <X />
          </button>
        </div>
        <label>
          Schedule name
          <input
            value={form.name}
            onChange={(e) => set("name", e.target.value)}
            required
            maxLength={80}
          />
        </label>
        <label>
          Schedule type
          <select
            value={specificDate ? "date" : "weekly"}
            onChange={(e) => {
              if (e.target.value === "date") {
                const n = new Date();
                setForm({
                  ...form,
                  date: `${n.getFullYear()}-${String(n.getMonth() + 1).padStart(2, "0")}-${String(n.getDate()).padStart(2, "0")}`,
                  repeat: "never",
                });
              } else setForm({ ...form, date: undefined, repeat: undefined });
            }}
          >
            <option value="weekly">Weekly schedule</option>
            <option value="date">Specific date / recurring</option>
          </select>
        </label>
        {specificDate ? (
          <div className="two-fields">
            <DateField label="Specific date" value={form.date ?? ""} onChange={date => set("date", date)} />
            <label>
              Repeat
              <select
                value={form.repeat || "never"}
                onChange={(e) => set("repeat", e.target.value)}
              >
                <option value="never">Never</option>
                <option value="daily">Daily</option>
                <option value="weekly">Weekly</option>
                <option value="monthly">Monthly</option>
                <option value="yearly">Yearly</option>
              </select>
            </label>
          </div>
        ) : (
          <div className="days">
            <span>Days</span>
            {days.map((d) => (
              <button
                type="button"
                className={form.days.includes(d) ? "day active" : "day"}
                onClick={() =>
                  set(
                    "days",
                    form.days.includes(d)
                      ? form.days.filter((x) => x !== d)
                      : [...form.days, d],
                  )
                }
                key={d}
              >
                {d}
              </button>
            ))}
          </div>
        )}
        <div className="two-fields">
          <TimeField label="Start time" value={form.start} onChange={time => set("start", time)} />
          <TimeField label="End time" value={form.end} onChange={time => set("end", time)} />
        </div>
        <label>
          {hasDefaultPlaylist ? "Fallback playlist" : "Playlist"}
          <select
            value={form.playlistId}
            disabled={form.quiet}
            onChange={(e) => set("playlistId", e.target.value)}
          >
            <option value="">No playlist selected</option>
            {playlists.map((p: any) => (
              <option value={p.id} key={p.id}>
                {p.name}
              </option>
            ))}
          </select>
        </label>
        <label className="checkline">
          <input
            type="checkbox"
            checked={form.quiet}
            onChange={(e) => set("quiet", e.target.checked)}
          />{" "}
          No Playback (eg. for Quiet Hour or When Music Should Not Be Played)
        </label>
        <label className="checkline">
          <input
            type="checkbox"
            checked={form.enabled}
            onChange={(e) => set("enabled", e.target.checked)}
          />{" "}
          Enabled
        </label>
        <div className="dialog-actions">
          <button type="button" className="subtle" onClick={onCancel}>
            Cancel
          </button>
          <button className="primary" disabled={saving}>
            <Check size={17} />
            {saving ? "Saving schedule…" : "Save schedule"}
          </button>
        </div>
      </form>
    </div>
  );
}
