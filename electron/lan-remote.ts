import { randomBytes, timingSafeEqual } from "node:crypto";
import { createSocket, type Socket } from "node:dgram";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createServer as createHttpsServer, type Server as HttpsServer } from "node:https";
import type { TLSSocket } from "node:tls";
import { readFile } from "node:fs/promises";
import { isIPv4 } from "node:net";
import { networkInterfaces, type NetworkInterfaceInfo } from "node:os";
import path from "node:path";
import { remotePage, remoteScript, remoteStyles } from "./lan-remote-page";
import type { remoteScheduleSummary, UpcomingAction } from "./lan-remote-dashboard";
import type { SpotifyConnectionState } from "./spotify-monitor";
import type { ClientSync } from "./client-sync";
import { audioKind, audioId, type AudioKind, type ClientAudioQueue } from "./client-audio";
import type { LanPairings } from "./lan-pairing";
import type { SystemAudio } from "./system-audio";
import type { LanBootstrapListener } from "./lan-bootstrap";
import { redactSecrets } from "./security-utils";
import { playbackLabel, playbackPlaylistId } from "./playback-display";

const PORT = 38942;
const HTTPS_PORT = 38944;
const commandRoutes = new Map([
  ["/api/playback.play", "play"],
  ["/api/playback.pause", "pause"],
  ["/api/playback.next", "next"],
] as const);
type Command = "play" | "pause" | "next" | "volume";
type Network = { address: string; netmask: string };
type Playback = {
  available: boolean; playing: boolean; track: string | null; device: string | null; deviceActive: boolean;
  volume: number | null; supportsVolume: boolean; playlistId: string | null;
  playlistName: string | null; playlistPaused: boolean;
};
export type SchedulerSpotifyStatus = {
  computerName: string;
  running: boolean | null;
  updatedAt: number;
};
type Dashboard = ReturnType<typeof remoteScheduleSummary> & {
  spotify: SpotifyConnectionState;
  announcement: boolean;
  advertisement: boolean;
  blocked: string | null;
  upcomingActions?: UpcomingAction[];
  spotifyRunning?: boolean | null;
  schedulerSpotify?: SchedulerSpotifyStatus;
  brandName?: string;
  brandLogoRevision?: string;
  playlists?: { id: string; name: string }[];
};
type PlaylistChange = { playback: unknown } | { status: 404 | 409 | 502; error: string; cause?: unknown };
type Dependencies = {
  playback: () => Promise<unknown>;
  control: (command: Command, value?: number) => Promise<unknown>;
  changePlaylist?: (playlistId: string) => Promise<PlaylistChange>;
  blocked: () => string | null | Promise<string | null>;
  dashboard: (deviceId?: string) => Promise<Dashboard>;
  theme?: { stylesheet: string; assetDirectory: string };
  brandLogo?: () => Promise<{ bytes: Buffer; mime: string } | null>;
  pairings?: LanPairings;
  systemAudio?: SystemAudio;
  discoveryName?: string;
  clientSync?: ClientSync;
  clientAudio?: { queue: ClientAudioQueue; read: (kind: AudioKind, id: string) => Promise<{ bytes: Buffer; mime: string }> };
  certificates?: {
    serverTlsMaterial: () => Promise<{ key: string | Buffer; cert: string | Buffer; ca: string | Buffer }>;
    activeClientCertificate: (fingerprint: string) => { deviceId: string; fingerprint: string; serialNumber: string } | null;
    certificateMetadata: (deviceId?: string) => { deviceId: string; fingerprint: string; serialNumber: string; status: string }[];
    revokeClientCertificate: (deviceId: string, fingerprint: string) => Promise<void>;
  };
  revocations?: {
    forget: (operationId: string, deviceId: string, retrySecret: string) => Promise<{ operationId: string; state: "committed" }>;
    isRevoked: (deviceId: string) => Promise<boolean>;
  };
  bootstrap?: LanBootstrapListener;
};

function isPrivate(address: string) {
  if (!isIPv4(address)) return false;
  const [first, second] = address.split(".").map(Number);
  return first === 10 || (first === 172 && second >= 16 && second <= 31) || (first === 192 && second === 168);
}

function ipv4Number(address: string) {
  return address.split(".").reduce((value, part) => (value << 8) | Number(part), 0);
}

export function isLanPeer(peer: string, network: Network) {
  if (!isPrivate(peer) || !isPrivate(network.address) || !isIPv4(network.netmask)) return false;
  const mask = ipv4Number(network.netmask);
  return mask !== 0 && (ipv4Number(peer) & mask) === (ipv4Number(network.address) & mask);
}

export function findLanNetwork(interfaces: Record<string, NetworkInterfaceInfo[] | undefined> = networkInterfaces()) {
  const priority = (name: string) => {
    if (/virtual|vethernet|vmware|vbox|vpn|wsl|tailscale|docker/i.test(name)) return 2;
    return /ethernet|^eth\d|^enp\d/i.test(name) ? 0 : 1;
  };
  return Object.entries(interfaces).sort(([a], [b]) => priority(a) - priority(b))
    .flatMap(([, addresses]) => addresses || [])
    .find(network => !network.internal && network.family === "IPv4" && isLanPeer(network.address, network));
}

const assets = new Map([
  ["/", ["text/html; charset=utf-8", remotePage]],
  ["/controller", ["text/html; charset=utf-8", remotePage]],
  ["/remote.css", ["text/css; charset=utf-8", remoteStyles]],
  ["/remote.js", ["text/javascript; charset=utf-8", remoteScript]],
]);
const themeAssets = new Map([
  ["/client-modal.css", "text/css; charset=utf-8"],
  ["/branding/twc-stafford-logo.png", "image/png"],
  ["/spotify.png", "image/png"],
  ...["Regular", "Medium", "SemiBold", "Bold"].map(weight => [`/fonts/Poppins-${weight}.ttf`, "font/ttf"] as const),
]);
const text = (value: unknown) => typeof value === "string" && value ? value.slice(0, 200) : null;
const validVolume = (value: unknown): value is number =>
  typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 100;
function playbackView(value: any): Playback {
  const track = text(value?.item?.name);
  const artists = Array.isArray(value?.item?.artists)
    ? value.item.artists.slice(0, 5).map((artist: any) => text(artist?.name)).filter(Boolean).join(", ")
    : "";
  const activeDevice = text(value?.activeDeviceName);
  const selectedDevice = text(value?.device?.name);
  const available = value?.device?.is_usable === true && (!activeDevice || activeDevice === selectedDevice);
  const volume = value?.device?.volume_percent;
  return {
    available,
    playing: value?.is_playing === true,
    track: track && artists ? `${track}  |  ${artists}` : track,
    device: activeDevice || selectedDevice,
    deviceActive: !!activeDevice,
    volume: available && validVolume(volume) ? volume : null,
    supportsVolume: available && value?.device?.supports_volume === true,
    playlistId: playbackPlaylistId(value?.context?.uri),
    playlistName: text(value?.playlistName),
    playlistPaused: value?.playlistPaused ?? (value?.is_playing === false && value?.device?.is_active === true),
  };
}

export class LanRemote {
  private server: Server | null = null;
  private secureServer: HttpsServer | null = null;
  private endpoint: { address: string; port: number } | null = null;
  private secureEndpoint: { address: string; port: number } | null = null;
  private secureError: string | null = null;
  private bootstrapError: string | null = null;
  private certificateSockets = new Map<string, Set<TLSSocket>>();
  private discovery?: Socket;

  private startDiscovery(network: Network, port: number, name: string) {
    const socket = createSocket("udp4");
    this.discovery = socket;
    socket.on("error", () => {
      if (this.discovery === socket) this.discovery = undefined;
      socket.close();
    });
    let windowAt = 0;
    let replies = 0;
    socket.on("message", (message, peer) => {
      if (this.discovery !== socket || !this.endpoint || !isLanPeer(peer.address, network) || message.length !== 45) return;
      const probe = /^twc-discover:([a-f0-9]{32})$/.exec(message.toString("ascii"));
      if (!probe) return;
      if (Date.now() - windowAt >= 1000) { windowAt = Date.now(); replies = 0; }
      if (++replies > 40) return;
      const response = JSON.stringify({ probe: probe[1], name, address: network.address, port });
      socket.send(response, peer.port, peer.address, () => {});
    });
    // Broadcast packets arrive on a wildcard socket. HTTP and replies remain subnet-restricted.
    socket.bind(38943, "0.0.0.0");
  }
  private accessCode = "";
  private enabled = false;
  private error: string | null = null;
  private publishPlayback: ((value: unknown) => void) | undefined;

  constructor(private deps: Dependencies, private port = PORT) {}

  updatePlayback(value: unknown) {
    this.publishPlayback?.(value);
  }

  rotateAccessCode() {
    if (this.accessCode) this.accessCode = randomBytes(32).toString("base64url");
  }

  status() {
    return {
      enabled: this.enabled,
      online: !!this.server?.listening,
      address: this.endpoint?.address || findLanNetwork()?.address || null,
      url: this.endpoint ? `http://${this.endpoint.address}:${this.endpoint.port}` : null,
      secureUrl: this.secureEndpoint ? `https://${this.secureEndpoint.address}:${this.secureEndpoint.port}` : null,
      secureOnline: !!this.secureServer?.listening,
      secureError: this.secureError,
      bootstrapOnline: this.deps.bootstrap?.status().online ?? false,
      bootstrapAddress: this.deps.bootstrap?.status().address ?? null,
      bootstrapError: this.bootstrapError,
      accessCode: this.accessCode || null,
      error: this.error,
    };
  }

  private listenerChanges = Promise.resolve();

  private changeListeners(action: () => Promise<void>) {
    const change = this.listenerChanges.then(action);
    this.listenerChanges = change.catch(() => undefined);
    return change;
  }

  configure(enabled: boolean) {
    return this.changeListeners(() => this.configureListeners(enabled));
  }

  private async configureListeners(enabled: boolean) {
    this.enabled = enabled;
    this.error = null;
    if (!enabled) return this.closeListeners();
    const network = findLanNetwork();
    if (!network) {
      this.error = "No private IPv4 LAN address is available.";
      return;
    }
    if (this.server?.listening) { await this.configureBootstrap(network); return; }
    const token = randomBytes(32).toString("base64url");
    const clients = new Map<string, number>();
    let total = 0;
    const audioClients = new Map<string, number>();
    const streamClients = new Map<string, number>();
    let streamTotal = 0;
    let audioTotal = 0;
    let windowStarted = Date.now();
    let cached: { view: Playback; expires: number } | undefined;
    let reading: Promise<Playback> | undefined;
    let revision = 0;
    let controlling = false;
    let audioTransfers = 0;
    this.publishPlayback = value => {
      revision++;
      cached = { view: playbackView(value), expires: Date.now() + 8000 };
    };
    const themeFiles = new Map<string, Buffer>();
    const view = async (deviceId?: string, raw?: unknown) => {
      if (raw !== undefined) cached = { view: playbackView(raw), expires: Date.now() + 8000 };
      if (!cached || Date.now() >= cached.expires) {
        if (!reading) {
          const started = revision;
          reading = this.deps.playback().then(playbackView, () => playbackView(null)).then(result => {
            if (started === revision) cached = { view: result, expires: Date.now() + 8000 };
            return result;
          }).finally(() => { reading = undefined; });
        }
        if (!cached) {
          // Give a fresh or shared snapshot a moment without delaying the rest of the dashboard.
          await Promise.race([reading, new Promise<void>(resolve => {
            setTimeout(resolve, 400).unref();
          })]);
        }
      }
      const dashboard = await this.deps.dashboard(deviceId);
      const spotifyUnavailable = dashboard.spotify === "reconnecting" || dashboard.spotify === "playback-error";
      const playback = dashboard.spotify === "disconnected" || dashboard.spotify === "authentication-required" || spotifyUnavailable
        ? playbackView(null) : cached && Date.now() < cached.expires ? cached.view : playbackView(null);
      const { spotify, announcement, advertisement, blocked, schedulerEnabled, quiet, nextAction, timeZone, defaultPlaylist, defaultPlaylistTracks, todayPlaylists, todayExceptions, todayPlaylist, spotifyRunning, brandName, brandLogoRevision } = dashboard;
      const { playlistId, playlistName, playlistPaused, ...playbackStatus } = playback;
      const schedulerSpotify = deviceId ? dashboard.schedulerSpotify : undefined;
      const currentPlaylist = playlistId && (playback.playing || playlistPaused)
        ? playlistName ?? dashboard.playlists?.find(item => item.id === playlistId)?.name ?? null : null;
      const playbackStatusLabel = spotify === "disconnected" || spotify === "authentication-required" ? "Spotify disconnected"
        : spotifyUnavailable ? "Playback unavailable" : playbackLabel(playback.playing, !!playlistId && playlistPaused, currentPlaylist);
      return {
        ...playbackStatus, spotify, announcement, advertisement, blocked, schedulerEnabled, quiet, timeZone, defaultPlaylist, defaultPlaylistTracks, todayPlaylists, todayExceptions, todayPlaylist,
        playbackLabel: playbackStatusLabel,
        ...(dashboard.playlists ? { playlists: dashboard.playlists, currentPlaylist } : {}),
        ...(spotifyRunning !== undefined ? { spotifyRunning } : {}),
        ...(schedulerSpotify ? { schedulerSpotify: {
          ...schedulerSpotify,
          ageMs: Date.now() - schedulerSpotify.updatedAt,
        } } : {}),
        ...(brandName ? { brandName: text(brandName) } : {}),
        ...(brandLogoRevision ? { brandLogoRevision } : {}),
        nextAction,
        ...(dashboard.upcomingActions ? { upcomingActions: dashboard.upcomingActions } : {}),
      };
    };
    const reply = (res: ServerResponse, status: number, data: unknown) =>
      res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" }).end(JSON.stringify(data));
    const handle = async (req: IncomingMessage, res: ServerResponse, secure = false, owner?: Server | HttpsServer) => {
      const isCurrent = () => secure ? this.secureServer === (owner || this.secureServer) : this.server === (owner || this.server);
      const receivedAt = Date.now();
      res.setHeader("Cache-Control", "no-store");
      res.setHeader("X-Content-Type-Options", "nosniff");
      res.setHeader("Referrer-Policy", "no-referrer");
      res.setHeader("Content-Security-Policy", "default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; img-src 'self' blob:; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'");
      const peer = req.socket.remoteAddress || "";
      const boundPort = secure ? this.secureEndpoint?.port : this.endpoint?.port;
      const authority = `${network.address}:${boundPort}`;
      if (!isCurrent() || !isLanPeer(peer, network) || req.headers.host !== authority ||
          (req.headers.origin && req.headers.origin !== `${secure ? "https" : "http"}://${authority}`) ||
          req.headers.forwarded || req.headers["x-forwarded-for"]) {
        return reply(res, 403, { error: "This connection is not allowed." });
      }
      const pairing = this.deps.pairings;
      let secureIdentity: { deviceId: string; fingerprint: string } | null = null;
      const route = req.url || "";
      const clientForget = secure && req.method === "POST" && route === "/api/client-forget";
      if (secure) {
        const socket = req.socket as TLSSocket;
        const peerCertificate = socket.getPeerCertificate();
        const fingerprint = peerCertificate.fingerprint256?.replace(/:/g, "").toLowerCase() || "";
        const known = socket.authorized && this.deps.certificates?.activeClientCertificate(fingerprint);
        const knownMetadata = socket.authorized && fingerprint
          ? this.deps.certificates?.certificateMetadata().find(item => item.fingerprint === fingerprint && ["active", "revoked"].includes(item.status))
          : undefined;
        const serial = peerCertificate.serialNumber?.replace(/^0+/, "").toLowerCase();
        const metadata = known && this.deps.certificates?.certificateMetadata(known.deviceId)
          .find(item => item.fingerprint === known.fingerprint && item.status === "active");
        const forgetMetadata = knownMetadata && this.deps.certificates?.certificateMetadata(knownMetadata.deviceId)
          .find(item => item.fingerprint === knownMetadata.fingerprint && ["active", "revoked"].includes(item.status));
        const savedSerial = metadata ? metadata.serialNumber.replace(/^0+/, "").toLowerCase() : "";
        const forgetSerial = forgetMetadata ? forgetMetadata.serialNumber.replace(/^0+/, "").toLowerCase() : "";
        const ordinaryAuthorized = !!known && !!metadata && serial === savedSerial && !!pairing && !!await pairing.enrolledDevice(known.deviceId) &&
          !(await this.deps.revocations?.isRevoked(known.deviceId));
        const forgetAuthorized = clientForget && !!knownMetadata && !!forgetMetadata && serial === forgetSerial;
        if (!ordinaryAuthorized && !forgetAuthorized)
          return reply(res, 403, { error: "An active certificate for an approved Client is required." });
        secureIdentity = { deviceId: (known && known.deviceId) || knownMetadata!.deviceId, fingerprint };
        let sockets = this.certificateSockets.get(fingerprint);
        if (!sockets) this.certificateSockets.set(fingerprint, sockets = new Set());
        if (!sockets.has(socket)) {
          sockets.add(socket);
          socket.once("close", () => {
            sockets?.delete(socket);
            if (!sockets?.size) this.certificateSockets.delete(fingerprint);
          });
        }
      }
      if (clientForget) {
        if (!this.deps.revocations || req.headers["transfer-encoding"] || (req.headers["content-length"] && req.headers["content-length"] !== "0"))
          return reply(res, 400, { error: "Invalid Forget operation." });
        const auth = /^Forget ([a-f0-9]{32}) ([A-Za-z0-9_-]{43})$/.exec(req.headers.authorization || "");
        if (!auth || !secureIdentity) return reply(res, 401, { error: "Forget operation authorization failed." });
        const result = await this.deps.revocations.forget(auth[1], secureIdentity.deviceId, auth[2]);
        return reply(res, 200, result);
      }
      const liveStream = req.method === "GET" && route === "/api/system-audio" ? this.deps.systemAudio : undefined;
      const audioRoute = !!this.deps.clientAudio && route.startsWith("/api/client-audio.");
      if (Date.now() - windowStarted >= 60_000) {
        clients.clear();
        audioClients.clear();
        streamClients.clear();
        streamTotal = 0;
        total = 0;
        audioTotal = 0;
        windowStarted = Date.now();
      }
      const bucket = liveStream ? streamClients : audioRoute ? audioClients : clients;
      const requests = liveStream ? ++streamTotal : audioRoute ? ++audioTotal : ++total;
      if (requests > (liveStream ? 960 : audioRoute ? 960 : 240) || (bucket.get(peer) || 0) >= 60) {
        res.setHeader("Retry-After", Math.max(1, Math.ceil((60_000 - (Date.now() - windowStarted)) / 1000)));
        return reply(res, 429, { error: "Too many requests. Try again shortly." });
      }
      bucket.set(peer, (bucket.get(peer) || 0) + 1);
      if (req.headers["transfer-encoding"] || (req.headers["content-length"] && req.headers["content-length"] !== "0")) {
        res.setHeader("Connection", "close");
        return reply(res, 400, { error: "Requests must have an empty body." });
      }
      const asset = req.method === "GET" && assets.get(route);
      if (asset) return res.writeHead(200, { "Content-Type": asset[0] }).end(asset[1]);
      const theme = this.deps.theme;
      const mime = route === "/dashboard-theme.css" ? "text/css; charset=utf-8" : themeAssets.get(route);
      if (theme && mime && req.method === "GET") {
        try {
          let bytes = themeFiles.get(route);
          if (!bytes) {
            const file = route === "/dashboard-theme.css" ? theme.stylesheet : path.join(theme.assetDirectory, route.slice(1));
            bytes = await readFile(file);
            if (route === "/dashboard-theme.css")
              bytes = Buffer.from(bytes.toString("utf8").replaceAll("../assets/fonts/", "/fonts/"));
            themeFiles.set(route, bytes);
          }
          res.setHeader("Cache-Control", "public, max-age=300");
          return res.writeHead(200, { "Content-Type": mime }).end(bytes);
        } catch {
          return reply(res, 404, { error: "Dashboard asset unavailable." });
        }
      }
      const statusRequest = route === "/api/playback.getStatus" && req.method === "GET";
      const logoRequest = route === "/brand-logo" && req.method === "GET" && this.deps.brandLogo;
      const volumeRequest = req.method === "POST" && (route === "/api/playback.volume" || route.startsWith("/api/playback.volume?"));
      const playlistRequest = req.method === "POST" && this.deps.changePlaylist &&
        /^\/api\/playback\.playlist(?:\?|$)/.test(route);
      const command = volumeRequest ? "volume" : req.method === "POST" && commandRoutes.get(route as Parameters<typeof commandRoutes.get>[0]);
      const checkLegacyDevice = async (deviceId: string) => {
        if (await this.deps.revocations?.isRevoked(deviceId))
          return "This Device ID was revoked. Recovery requires a new Device ID and Admin-approved secure enrollment.";
        if (this.deps.certificates?.certificateMetadata(deviceId).length)
          return "This Client has certificate history and must use the secure Scheduler connection.";
        if (await this.deps.bootstrap?.reservesDevice(deviceId))
          return "This Device ID has a secure enrollment request awaiting completion.";
        return pairing?.legacyPairingError(deviceId) ?? null;
      };
      if (pairing && req.method === "POST" && route === "/api/pairing.request") {
        const key = /^Request ([A-Za-z0-9_-]{43})$/.exec(req.headers.authorization || "")?.[1];
        const name = req.headers["x-twc-client"];
        const rawDeviceId = req.headers["x-twc-device-id"];
        const deviceId = typeof rawDeviceId === "string" ? rawDeviceId : undefined;
        if (!key || typeof name !== "string" || !/^[ -~]{1,64}$/.test(name) || !name.trim() ||
            (rawDeviceId !== undefined && (typeof rawDeviceId !== "string" || !/^[a-f0-9]{64}$/.test(rawDeviceId))))
          return reply(res, 400, { error: "Invalid pairing request." });
        if (deviceId) {
          const error = await checkLegacyDevice(deviceId);
          if (error) return reply(res, 409, { error });
        }
        const request = pairing.request(key, name.trim(), peer, deviceId);
        return request ? reply(res, 201, request) : reply(res, 429, { error: "Too many pairing requests. Try again shortly." });
      }
      if (pairing && req.method === "POST" && route === "/api/pairing.claim") {
        const key = /^Request ([A-Za-z0-9_-]{43})$/.exec(req.headers.authorization || "")?.[1];
        if (!key) return reply(res, 401, { status: "authentication-failed" });
        return reply(res, 200, await pairing.redeem(key, peer, checkLegacyDevice));
      }
      const createPairing = !!pairing && req.method === "POST" && route === "/api/pairing.create";
      const revokePairing = !!pairing && req.method === "POST" && route === "/api/pairing.revoke";
      const clientAudio = this.deps.clientAudio;
      const audioPoll = clientAudio && req.method === "POST" && /^\/api\/client-audio\.poll(?:\?|$)/.test(route);
      const audioFile = clientAudio && req.method === "GET" && /^\/api\/client-audio\.file\?/.test(route);
      const sync = this.deps.clientSync;
      const syncManifest = sync && req.method === "GET" && /^\/api\/client-audio\.sync(?:\?|$)/.test(route);
      const syncFile = sync && req.method === "GET" && /^\/api\/client-audio\.sync-file\?/.test(route);
      const syncReport = sync && req.method === "POST" && /^\/api\/client-audio\.report\?/.test(route);
      if (!statusRequest && !command && !playlistRequest && !logoRequest && !createPairing && !revokePairing && !audioPoll && !audioFile && !syncManifest && !syncFile && !syncReport && !liveStream)
        return reply(res, 404, { error: "Unknown remote operation." });
      const authorization = req.headers.authorization || "";
      const expected = Buffer.from(`Bearer ${this.accessCode}`, "ascii");
      const supplied = Buffer.from(authorization, "utf8");
      const accessCode = !!this.accessCode && supplied.length === expected.length && timingSafeEqual(supplied, expected);
      const deviceToken = authorization.startsWith("Pairing ") ? authorization.slice(8) : "";
      const pairedDeviceId = !createPairing && deviceToken && pairing ? await pairing.deviceIdForToken(deviceToken) : null;
      const paired = !!pairedDeviceId && (!secureIdentity || pairedDeviceId === secureIdentity.deviceId) &&
        !(await this.deps.revocations?.isRevoked(pairedDeviceId));
      // Keep the compatibility listener available to legacy Clients while making
      // certificate-enrolled identities HTTPS-only, even if a caller reuses a
      // valid pairing token outside the Client's normal transport.
      if (!secure && paired && this.deps.certificates?.certificateMetadata(pairedDeviceId!).length)
        return reply(res, 403, { error: "This Client has certificate history and must use the secure Scheduler connection." });
      if (!isCurrent() || req.socket.destroyed) return;
      if (liveStream) {
        if (!paired) return reply(res, 401, { error: "Desktop Client pairing required." });
        const version = req.headers["x-twc-audio-version"];
        return liveStream.subscribeForDevice(pairedDeviceId!, res, () => pairing!.allows(deviceToken), version === "3" ? 3 : version === "2" ? 2 : 1);
      }
      if (statusRequest && deviceToken && !paired)
        return reply(res, 401, { error: "Pairing is invalid, expired, or revoked.", revoked: await pairing?.revoked(deviceToken) });
      if (paired && (statusRequest || audioPoll)) void pairing?.seen(deviceToken, peer)?.catch(() => {});
      if (createPairing && accessCode) {
        const token = await pairing!.issue();
        return token ? reply(res, 201, { token }) : reply(res, 409, { error: "Admin has reached its pairing limit." });
      }
      if (revokePairing && paired) {
        if (this.deps.certificates) {
          const deviceId = pairedDeviceId!;
          for (const certificate of this.deps.certificates.certificateMetadata(deviceId)) {
            this.disconnectCertificate(certificate.fingerprint);
          }
          for (const certificate of this.deps.certificates.certificateMetadata(deviceId))
            if (certificate.status !== "revoked") await this.deps.certificates.revokeClientCertificate(deviceId, certificate.fingerprint);
        }
        await pairing.revokeId(pairedDeviceId!);
        this.deps.systemAudio?.remove(pairedDeviceId!);
        clientAudio?.queue.revokeId(pairedDeviceId!);
        return res.writeHead(204).end();
      }
      if ((!accessCode && !paired) || createPairing || revokePairing)
        return reply(res, 401, { error: "Enter a valid access code from Admin Settings." });
      if (sync && (syncManifest || syncFile || syncReport)) {
        if (!paired) return reply(res, 401, { error: "Desktop Client pairing required." });
        const query = new URLSearchParams(route.split("?")[1]);
        if (syncManifest) {
          const manifest = await sync.manifestForDevice(pairedDeviceId!);
          if (!await pairing?.allows(deviceToken)) return reply(res, 401, { error: "Pairing is no longer valid." });
          if (query.get("version") === manifest.version) return res.writeHead(304).end();
          return reply(res, 200, manifest);
        }
        if (syncReport) {
          const id = query.get("id") || "";
          const phase = query.get("phase") || "";
          const kind = query.get("kind");
          const at = Number(query.get("at"));
          if (!/^[a-f0-9]{64}$/.test(id) || !["Starting", "Playing", "Completed", "Failed", "Interrupted", "Skipped"].includes(phase) ||
              !audioKind(kind) || !Number.isSafeInteger(at) || at < 1 || at > Date.now() + 120_000)
            return reply(res, 400, { error: "Invalid execution report." });
          await sync.reportForDevice(pairedDeviceId!, id, phase, at, kind);
          return res.writeHead(204).end();
        }
        const hash = query.get("hash") || "";
        if (!/^[a-f0-9]{64}$/.test(hash)) return reply(res, 404, { error: "Media unavailable." });
        if (audioTransfers >= 2) return reply(res, 503, { error: "Client media delivery is busy." });
        audioTransfers++;
        try {
          const media = await sync.fileForDevice(pairedDeviceId!, hash);
          if (!media || !await pairing?.allows(deviceToken)) return reply(res, 404, { error: "Media unavailable." });
          if (!isCurrent() || req.socket.destroyed) return;
          if (res.destroyed) return;
          await new Promise<void>(resolve => {
            res.once("close", resolve);
            res.writeHead(200, { "Content-Type": media.mime, "Content-Length": media.bytes.length }).end(media.bytes, resolve);
          });
          return;
        } catch {
          return reply(res, 404, { error: "Media unavailable." });
        } finally { audioTransfers--; }
      }
      if (clientAudio && (audioPoll || audioFile)) {
        if (!paired) return reply(res, 401, { error: "Desktop Client pairing required." });
        const query = new URLSearchParams(route.split("?")[1]);
        const id = query.get("id");
        if (audioPoll) {
          if (id !== null && !audioId(id)) return reply(res, 400, { error: "Invalid playback session." });
          const timing = Object.fromEntries(["preparationReceivedAt", "receivedAt", "readyAt", "startedAt", "completedAt"].flatMap(key => {
            const value = Number(query.get(key));
            return Number.isSafeInteger(value) && Math.abs(value - receivedAt) < 3600_000 ? [[key, value]] : [];
          }));
          const sample = query.get("rtt");
          const rtt = sample === null ? NaN : Number(sample);
          let state = clientAudio.queue.pollForDevice(pairedDeviceId!, peer, id, query.get("phase"), query.get("started") === "1", timing,
            Number.isFinite(rtt) && rtt >= 0 ? Math.min(rtt, 1000) : undefined);
          const version = query.get("version");
          if (version !== null && String(state.version) === version) {
            const closed = new AbortController();
            const cancel = () => closed.abort();
            res.once("close", cancel);
            await clientAudio.queue.waitForDevice(pairedDeviceId!, Number(version), closed.signal);
            res.off("close", cancel);
            if (res.destroyed || !isCurrent()) return;
            if (!await pairing?.allows(deviceToken)) return reply(res, 401, { error: "Pairing is no longer valid." });
            state = clientAudio.queue.pollForDevice(pairedDeviceId!, peer, null, null);
          }
          const serverTime = Date.now();
          if (state.command) clientAudio.queue.markSentForDevice(pairedDeviceId!, state.command.id, serverTime);
          return reply(res, 200, { ...state, receivedAt, serverTime, ...(sync ? { revision: sync.notice() } : {}) });
        }
        if (audioTransfers >= 2) return reply(res, 503, { error: "Client audio delivery is busy." });
        const job = audioId(id) && clientAudio.queue.claimForDevice(pairedDeviceId!, id);
        if (!job) return reply(res, 404, { error: "Audio session is unavailable." });
        audioTransfers++;
        let reading = true;
        let closed = false;
        res.once("close", () => {
          closed = true;
          if (!reading) audioTransfers--;
        });
        try {
          const { bytes, mime } = await clientAudio.read(job.kind, job.audioId);
          if (!isCurrent() || req.socket.destroyed) return;
          const validPairing = await pairing?.allows(deviceToken);
          if (!isCurrent() || req.socket.destroyed) return;
          if (!validPairing || job.stop || job.phase !== "Downloading")
            return reply(res, 404, { error: "Audio session is unavailable." });
          return res.writeHead(200, { "Content-Type": mime, "Content-Length": bytes.length }).end(bytes);
        } catch {
          return reply(res, 404, { error: "Audio file is unavailable." });
        } finally {
          reading = false;
          if (closed) audioTransfers--;
        }
      }
      if (logoRequest) {
        const logo = await logoRequest();
        if (!logo) return reply(res, 404, { error: "No custom logo is available." });
        return res.writeHead(200, { "Content-Type": logo.mime }).end(logo.bytes);
      }
      const dashboardDeviceId = paired ? pairedDeviceId! : undefined;
      if (!command && !playlistRequest) {
        let timeout: ReturnType<typeof setTimeout> | undefined;
        try {
          const status = await Promise.race([view(dashboardDeviceId), new Promise<never>((_, reject) => {
            timeout = setTimeout(() => reject(new Error("Dashboard status timed out")), 6000);
            timeout.unref();
          })]);
          if (!res.destroyed) return reply(res, 200, { status });
        }
        catch {
          if (!res.destroyed && !res.headersSent) return reply(res, 503, { error: "Scheduler dashboard is temporarily unavailable." });
        } finally { clearTimeout(timeout); }
        return;
      }
      const volume = volumeRequest ? Number(/^\/api\/playback\.volume\?percent=(100|[1-9]?\d)$/.exec(route)?.[1]) : undefined;
      if (volumeRequest && !validVolume(volume))
        return reply(res, 400, { error: "Spotify volume must be a whole number from 0 to 100." });
      const playlistId = playlistRequest ? /^\/api\/playback\.playlist\?id=([A-Za-z0-9]{22})$/.exec(route)?.[1] : undefined;
      if (playlistRequest && !paired) return reply(res, 401, { error: "Desktop Client pairing required." });
      const submittedId = playlistRequest ? new URLSearchParams(route.slice(route.indexOf("?") + 1)).get("id") : null;
      const playlistDiagnostic = playlistRequest ? {
        source: "Client",
        clientId: (pairedDeviceId || "unknown").slice(0, 12),
        operation: "POST /api/playback.playlist",
        playlist: {
          id: submittedId === null ? { type: "undefined", missing: true } : { type: "string", length: submittedId.length },
        },
      } : undefined;
      const logPlaylistFailure = (status: number, reason: string, cause?: unknown, issues?: object[]) => {
        if (!playlistDiagnostic) return;
        // External errors can contain credentials in their messages. Keep the stack frames.
        const frames = cause instanceof Error ? cause.stack?.split(/\r?\n/).filter(line => /^\s+at\s/.test(line)).join("\n") : undefined;
        const stack = frames ? `Error: ${reason}\n${frames}` : new Error(reason).stack;
        console.error("[playlist] Client request failed", { ...playlistDiagnostic, status, reason, ...(issues && { issues }) }, redactSecrets(stack ?? reason));
      };
      if (playlistDiagnostic) console.info("[playlist] Client request received", playlistDiagnostic);
      if (playlistRequest && !playlistId) {
        const reason = "Invalid Spotify playlist selection.";
        logPlaylistFailure(400, reason, undefined, [{
          field: "id", expected: "single 22-character alphanumeric string query parameter",
          actual: playlistDiagnostic?.playlist.id,
        }]);
        return reply(res, 400, { error: reason });
      }
      const blocked = await this.deps.blocked();
      if (!isCurrent() || req.socket.destroyed) return;
      if (paired && !await pairing!.allows(deviceToken)) return reply(res, 401, { error: "Pairing is no longer valid." });
      if (!isCurrent() || req.socket.destroyed) return;
      if (blocked || controlling) {
        logPlaylistFailure(409, blocked ? "Playback controls are blocked." : "A playback command is in progress.");
        return reply(res, 409, { error: blocked || "A playback command is in progress.", status: await view(dashboardDeviceId) });
      }
      controlling = true;
      revision++;
      try {
        let result: unknown;
        if (playlistId && this.deps.changePlaylist) {
          const changed = await this.deps.changePlaylist(playlistId);
          if ("error" in changed) {
            logPlaylistFailure(changed.status, changed.error, changed.cause, changed.status === 404 ? [{
              field: "id", expected: "string identifying a playlist in the Scheduler catalog",
              actual: { ...playlistDiagnostic?.playlist.id, inCatalog: false },
            }] : undefined);
            return reply(res, changed.status, { error: changed.error });
          }
          result = changed.playback;
        } else if (command) result = await this.deps.control(command, volume);
        return reply(res, 200, { status: await view(dashboardDeviceId, result === undefined ? null : result) });
      } catch (error) {
        logPlaylistFailure(502, "Spotify could not complete the playback command.", error);
        cached = undefined;
        const reason = await this.deps.blocked();
        if (reason) return reply(res, 409, { error: reason, status: await view(dashboardDeviceId) });
        return reply(res, 502, { error: "Spotify could not complete the playback command." });
      } finally {
        controlling = false;
      }
    };
    const server = createServer({ maxHeaderSize: 4096, requestTimeout: 5000, headersTimeout: 5000, keepAliveTimeout: 2000, connectionsCheckingInterval: 1000 }, (req, res) => {
      void handle(req, res).catch(() => {
        if (!res.destroyed && !res.headersSent)
          reply(res, 502, { error: "Spotify playback is temporarily unavailable." });
      });
    });
    server.maxConnections = 32;
    server.maxRequestsPerSocket = 12;
    server.setTimeout(25000, socket => socket.destroy());
    server.on("checkContinue", (_req, res) => res.writeHead(417, { Connection: "close" }).end());
    this.server = server;
    await new Promise<void>(resolve => {
      server.once("close", resolve);
      server.on("error", (error: NodeJS.ErrnoException) => {
        if (this.server === server) {
          this.server = null;
          this.endpoint = null;
          this.accessCode = "";
          this.publishPlayback = undefined;
          this.error = `Could not listen on ${network.address}:${this.port}${error.code ? ` (${error.code})` : ""}.`;
        }
        resolve();
      });
      server.listen(this.port, network.address, () => {
        const bound = server.address();
        if (this.server === server && bound && typeof bound !== "string") {
          this.endpoint = { address: network.address, port: bound.port };
          this.accessCode = token;
          if (this.deps.discoveryName) this.startDiscovery(network, bound.port, this.deps.discoveryName);
        }
        resolve();
      });
    });
    this.secureError = null;
    if (!this.deps.certificates) {
      this.secureError = "Scheduler certificate authentication is unavailable.";
      return;
    }
    try {
      const tlsMaterial = await this.deps.certificates.serverTlsMaterial();
      await this.configureBootstrap(network, tlsMaterial);
      const securePort = this.port === 0 ? 0 : this.port === PORT ? HTTPS_PORT : this.port + 1;
      let secureServer!: HttpsServer;
      secureServer = createHttpsServer({ ...tlsMaterial, requestCert: true, rejectUnauthorized: true, minVersion: "TLSv1.2",
        maxHeaderSize: 4096, requestTimeout: 5000, headersTimeout: 5000, keepAliveTimeout: 2000, connectionsCheckingInterval: 1000 }, (req, res) => {
        void handle(req, res, true, secureServer).catch(() => {
          if (!res.destroyed && !res.headersSent) reply(res, 502, { error: "Scheduler request failed." });
        });
      });
      secureServer.maxConnections = 32;
      secureServer.maxRequestsPerSocket = 12;
      secureServer.setTimeout(25000, socket => socket.destroy());
      secureServer.on("checkContinue", (_req, res) => res.writeHead(417, { Connection: "close" }).end());
      this.secureServer = secureServer;
      await new Promise<void>(resolve => {
        secureServer.on("error", (error: NodeJS.ErrnoException) => {
          if (this.secureServer === secureServer) {
            this.secureServer = null;
            this.secureEndpoint = null;
            this.secureError = `Could not listen on ${network.address}:${securePort}${error.code ? ` (${error.code})` : ""}.`;
          }
          resolve();
        });
        secureServer.listen(securePort, network.address, () => {
          const bound = secureServer.address();
          if (this.secureServer === secureServer && bound && typeof bound !== "string") {
            this.secureEndpoint = { address: network.address, port: bound.port };
            this.secureError = null;
          }
          resolve();
        });
      });
    } catch (error) {
      this.secureServer = null;
      this.secureEndpoint = null;
      this.secureError = error instanceof Error ? error.message : "Scheduler certificate authentication is unavailable.";
      this.bootstrapError = this.secureError;
    }
  }

  private async configureBootstrap(network: Network, material?: { key: string | Buffer; cert: string | Buffer; ca: string | Buffer }) {
    if (!this.deps.bootstrap || !this.deps.certificates) return;
    try {
      await this.deps.bootstrap.configure(true, network, material ?? await this.deps.certificates.serverTlsMaterial());
      this.bootstrapError = null;
    } catch (error) {
      this.bootstrapError = error instanceof Error ? error.message : "Bootstrap enrollment listener is unavailable.";
    }
  }

  disconnectCertificate(fingerprint: string) {
    const key = fingerprint.replace(/:/g, "").toLowerCase();
    const sockets = this.certificateSockets.get(key);
    if (!sockets) return 0;
    this.certificateSockets.delete(key);
    for (const socket of sockets) socket.destroy();
    return sockets.size;
  }

  close() {
    return this.changeListeners(() => this.closeListeners());
  }

  private async closeListeners() {
    await this.deps.bootstrap?.close();
    this.deps.systemAudio?.stop();
    const discovery = this.discovery;
    this.discovery = undefined;
    discovery?.close();
    this.deps.pairings?.clearRequests();
    const server = this.server;
    this.server = null;
    this.endpoint = null;
    const secureServer = this.secureServer;
    this.secureServer = null;
    this.secureEndpoint = null;
    this.secureError = null;
    this.bootstrapError = null;
    this.accessCode = "";
    this.publishPlayback = undefined;
    this.deps.clientAudio?.queue.clear();
    for (const sockets of this.certificateSockets.values()) for (const socket of sockets) socket.destroy();
    this.certificateSockets.clear();
    await Promise.all([server && new Promise<void>(resolve => {
      server.close(() => resolve()); server.closeAllConnections();
    }), secureServer && new Promise<void>(resolve => {
      secureServer.close(() => resolve()); secureServer.closeAllConnections();
    })].filter((value): value is Promise<void> => !!value));
  }
}
