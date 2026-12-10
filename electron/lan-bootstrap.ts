import "reflect-metadata";
import { createHash, createPublicKey, randomBytes, randomInt, timingSafeEqual, verify } from "node:crypto";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createServer as createHttpsServer, type Server as HttpsServer } from "node:https";
import type { TLSSocket } from "node:tls";
import { isIPv4 } from "node:net";
import path from "node:path";
import { Pkcs10CertificateRequest } from "@peculiar/x509";
import { isLanPeer } from "./lan-remote";
import type { BootstrapActivation } from "./bootstrap-activation";

export const BOOTSTRAP_PORT = 38945;
const REQUEST_TTL = 10 * 60_000;
const MAX_BODY = 96 * 1024;
const sha256 = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
const validDeviceId = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const validPollingSecret = (value: unknown): value is string => typeof value === "string" && /^[A-Za-z0-9_-]{43}$/.test(value);
const validNonce = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{32}$/.test(value);

type EnrollmentState = "pending" | "approved" | "rejected" | "expired";
type EnrollmentRequest = {
  id: string; deviceId: string; csrPem: string; csrFingerprint: string; code: string;
  createdAt: number; expiresAt: number; state: EnrollmentState; pollingSecretHash: string; nonce: string; renewal?: boolean; recoverAuthorization?: boolean; activated?: boolean; legacyHash?: string; restorationId?: string;
};
type EnrollmentStore = { schemaVersion: 1; requests: EnrollmentRequest[] };
export type EnrollmentRequestView = { id: string; deviceId: string; code: string; createdAt: number; expiresAt: number; state: EnrollmentState; migration?: boolean };
type LanNetwork = { address: string; netmask: string };
type TlsMaterial = { key: string | Buffer; cert: string | Buffer; ca: string | Buffer };

async function atomicWrite(file: string, bytes: Buffer) {
  await mkdir(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.${randomBytes(8).toString("hex")}.tmp`;
  await writeFile(temp, bytes, { mode: 0o600, flag: "wx" });
  try { await rename(temp, file); } catch (error) { await unlink(temp).catch(() => undefined); throw error; }
}

export class BootstrapEnrollments {
  private writes = Promise.resolve();
  private loaded?: Promise<EnrollmentStore>;
  constructor(private readonly file: string, private readonly options: { now?: () => number; deviceExists?: (id: string) => Promise<boolean>;
    renewalAllowed?: (id: string, csrPem: string) => Promise<boolean>;
    migrationStatus?: (id: string, hash: string) => Promise<string>;
    legacyRestorationFor?: (deviceId: string, legacyHash: string, requestId?: string) => Promise<string | null>;
    resetExpiredActivation?: (id: string, deviceId: string) => Promise<boolean>;
    restorationFor?: (deviceId: string, csrPem: string, requestId?: string) => Promise<string | null>;
    deviceRevoked?: (id: string) => Promise<boolean> } = {}) {}
  private now() { return this.options.now?.() ?? Date.now(); }

  private async read(): Promise<EnrollmentStore> {
    this.loaded ??= (async () => {
      let value: any;
      try { value = JSON.parse(await readFile(this.file, "utf8")); }
      catch (error: any) { if (error?.code === "ENOENT") return { schemaVersion: 1, requests: [] }; throw new Error("Bootstrap enrollment storage is unreadable; the listener remains unavailable."); }
      if (value?.schemaVersion !== 1 || !Array.isArray(value.requests) || value.requests.length > 500)
        throw new Error("Bootstrap enrollment storage has an unsupported schema; the listener remains unavailable.");
      const ids = new Set<string>(); const nonces = new Set<string>(); const reserved = new Set<string>();
      for (const item of value.requests) {
        if (typeof item?.id !== "string" || !/^[a-f0-9]{32}$/.test(item.id) || ids.has(item.id) || !validDeviceId(item.deviceId) ||
            typeof item.csrPem !== "string" || item.csrPem.length > 64 * 1024 || !/^[a-f0-9]{64}$/.test(item.csrFingerprint) ||
            typeof item.code !== "string" || !/^\d{6}$/.test(item.code) || !Number.isSafeInteger(item.createdAt) || !Number.isSafeInteger(item.expiresAt) ||
            !["pending", "approved", "rejected", "expired"].includes(item.state) || !/^[a-f0-9]{64}$/.test(item.pollingSecretHash) ||
            !validNonce(item.nonce) || nonces.has(item.nonce) || (item.renewal !== undefined && typeof item.renewal !== "boolean") ||
            (item.recoverAuthorization !== undefined && typeof item.recoverAuthorization !== "boolean") ||
            (item.legacyHash !== undefined && (!validDeviceId(item.legacyHash) || item.renewal || item.recoverAuthorization)) ||
            (item.restorationId !== undefined && (!validNonce(item.restorationId) || item.renewal || (!!item.recoverAuthorization === !!item.legacyHash))) ||
            (item.activated !== undefined && typeof item.activated !== "boolean")) throw new Error("Bootstrap enrollment storage is inconsistent; the listener remains unavailable.");
        ids.add(item.id); nonces.add(item.nonce);
        if (!item.activated && (item.state === "approved" || item.state === "pending" && item.expiresAt > this.now()) && reserved.has(item.deviceId))
          throw new Error("Multiple active bootstrap requests use the same Device ID; the listener remains unavailable.");
        if (!item.activated && (item.state === "approved" || item.state === "pending" && item.expiresAt > this.now())) reserved.add(item.deviceId);
        try {
          const csr = new Pkcs10CertificateRequest(item.csrPem);
          const algorithm = csr.publicKey.algorithm as Algorithm & { namedCurve?: string };
          if (sha256(item.csrPem) !== item.csrFingerprint || algorithm.name !== "ECDSA" ||
              algorithm.namedCurve !== "P-256" || !(await csr.verify())) throw new Error();
        }
        catch { throw new Error("A stored bootstrap certificate request is invalid; the listener remains unavailable."); }
      }
      return value as EnrollmentStore;
    })();
    return this.loaded;
  }

  private update<T>(change: (store: EnrollmentStore) => T | Promise<T>): Promise<T> {
    const task = this.writes.then(async () => {
      const store = await this.read();
      const result = await change(store);
      await atomicWrite(this.file, Buffer.from(JSON.stringify(store)));
      return result;
    });
    this.writes = task.then(() => undefined, () => undefined);
    return task;
  }

  private expire(store: EnrollmentStore) {
    let changed = false;
    for (const request of store.requests) if (request.state === "pending" && request.expiresAt <= this.now()) { request.state = "expired"; changed = true; }
    return changed;
  }

  async create(input: { deviceId: unknown; csrPem: unknown; proof: unknown; pollingSecret: unknown; nonce: unknown; recoverAuthorization?: unknown; migration?: unknown }, legacyToken = "") {
    if (!validDeviceId(input.deviceId) || typeof input.csrPem !== "string" || !input.csrPem.length || input.csrPem.length > 64 * 1024 ||
        !validPollingSecret(input.pollingSecret) || typeof input.proof !== "string" || !/^[A-Za-z0-9_-]{80,180}$/.test(input.proof) || !validNonce(input.nonce) ||
        (input.migration !== undefined && (input.migration !== true || input.recoverAuthorization !== undefined || !validPollingSecret(legacyToken))) ||
        (input.recoverAuthorization !== undefined && typeof input.recoverAuthorization !== "boolean"))
      return { status: 400 as const, body: { error: "Invalid enrollment request." } };
    let csr: Pkcs10CertificateRequest;
    try { csr = new Pkcs10CertificateRequest(input.csrPem); }
    catch { return { status: 400 as const, body: { error: "Client certificate request is invalid." } }; }
    const keyAlgorithm = csr.publicKey.algorithm as Algorithm & { namedCurve?: string };
    if (csr.subject.length > 256 || keyAlgorithm.name !== "ECDSA" || keyAlgorithm.namedCurve !== "P-256" || !(await csr.verify()))
      return { status: 400 as const, body: { error: "Client certificate request signature or key type is invalid." } };
    const csrFingerprint = sha256(Buffer.from(input.csrPem));
    const pollingSecretHash = sha256(input.pollingSecret);
    const legacyHash = input.migration ? sha256(legacyToken) : undefined;
    const statement = `${input.deviceId}\n${csrFingerprint}\n${pollingSecretHash}\n${input.nonce}` +
      (legacyHash ? `\nTWC legacy migration v1\n${legacyHash}` : "");
    let proofValid = false;
    try { proofValid = verify("sha256", Buffer.from(statement), createPublicKey(csr.publicKey.toString("pem")), Buffer.from(input.proof, "base64url")); }
    catch { /* Malformed proofs are rejected without details. */ }
    if (!proofValid) return { status: 400 as const, body: { error: "Client proof of possession is invalid." } };
    const deviceId = input.deviceId as string, csrPem = input.csrPem as string, nonce = input.nonce as string;
    return this.update(async store => {
      this.expire(store);
      const repeated = store.requests.find(item => item.nonce === nonce);
      const revoked = await this.options.deviceRevoked?.(deviceId);
      const restorationId = !revoked ? null : legacyHash
        ? await this.options.legacyRestorationFor?.(deviceId, legacyHash, repeated?.id)
        : input.recoverAuthorization === true
          ? await this.options.restorationFor?.(deviceId, csrPem, repeated?.id) : null;
      if (revoked && restorationId) {
        for (const request of store.requests)
          if (request.deviceId === deviceId && !request.activated && request.restorationId !== restorationId &&
              ["pending", "approved"].includes(request.state)) request.state = "rejected";
      }
      if (repeated) {
        const sameVerifier = timingSafeEqual(Buffer.from(repeated.pollingSecretHash, "hex"), Buffer.from(pollingSecretHash, "hex"));
        if (sameVerifier && repeated.deviceId === deviceId && repeated.csrFingerprint === csrFingerprint && repeated.legacyHash === legacyHash && (!revoked || !!restorationId && repeated.restorationId === restorationId))
          return { status: 200 as const, body: this.publicView(repeated) };
        return { status: 409 as const, body: { error: "Enrollment request conflicts with an existing request." } };
      }
      if (store.requests.filter(item => item.state === "pending" && item.expiresAt > this.now()).length >= 100)
        return { status: 429 as const, body: { error: "Too many pending enrollment requests." } };
      const now = this.now();
      const expired = !revoked && !legacyHash && !input.recoverAuthorization && this.options.resetExpiredActivation
        ? store.requests.filter(item => item.deviceId === deviceId && item.expiresAt <= now && !item.activated &&
            !item.legacyHash && !item.recoverAuthorization && !item.renewal && !item.restorationId &&
            (item.state === "approved" || item.state === "expired")).at(-1)
        : undefined;
      if (store.requests.some(item => item !== expired && item.deviceId === deviceId && !item.activated &&
          (item.state === "approved" || item.state === "pending" && item.expiresAt > now)))
        return { status: 409 as const, body: { error: "This Device ID already has an enrollment request." } };
      if (legacyHash && !restorationId) {
        const error = await this.legacyEnrollmentError(deviceId, legacyHash);
        if (error) return { status: 403 as const, body: { error } };
      }
      if (revoked && !restorationId)
        return { status: 403 as const, body: { error: "This Device ID is revoked. Confirm durable decommissioning before enrolling a replacement." } };
      const exists = await this.options.deviceExists?.(deviceId) || false;
      const renewal = !legacyHash && !restorationId && exists && await this.options.renewalAllowed?.(deviceId, csrPem) === true;
      if (exists && !renewal && !legacyHash && !restorationId) return { status: 409 as const, body: { error: "This Device ID is already enrolled and cannot start a replacement enrollment." } };
      if (expired) {
        const originalCsr = new Pkcs10CertificateRequest(expired.csrPem);
        if (!Buffer.from(originalCsr.publicKey.rawData).equals(Buffer.from(csr.publicKey.rawData)) ||
            !await this.options.resetExpiredActivation?.(expired.id, deviceId))
          return { status: 409 as const, body: { error: "The expired enrollment could not be reused for this Client identity." } };
        Object.assign(expired, { state: "pending", code: this.comparisonCode(store), createdAt: now,
          expiresAt: now + REQUEST_TTL, pollingSecretHash, nonce });
        return { status: 200 as const, body: this.publicView(expired) };
      }
      store.requests = store.requests.filter(item => now - item.createdAt < 30 * 24 * 60 * 60 * 1000);
      if (store.requests.length >= 500) return { status: 429 as const, body: { error: "Enrollment history is full; remove expired records before retrying." } };
      const request: EnrollmentRequest = { id: randomBytes(16).toString("hex"), deviceId, csrPem,
        csrFingerprint, code: this.comparisonCode(store), createdAt: now, expiresAt: now + REQUEST_TTL,
        state: restorationId && !legacyHash ? "approved" : "pending", pollingSecretHash, nonce, ...(restorationId ? { restorationId } : {}), ...(legacyHash ? { legacyHash } : {}), ...(renewal ? { renewal: true } : {}), ...(input.recoverAuthorization === true ? { recoverAuthorization: true } : {}) };
      store.requests.push(request);
      return { status: 201 as const, body: this.publicView(request) };
    });
  }

  async legacyEnrollmentError(deviceId: string, legacyHash: string) {
    const status = await this.options.migrationStatus?.(deviceId, legacyHash);
    if (status === "active") return null;
    const messages: Record<string, string> = {
      unknown: "Scheduler verification: unknown Device ID. Ask the administrator to verify the original Scheduler and review decommissioning.",
      revoked: "Scheduler verification: legacy authorization revoked. Confirm durable decommissioning before enrolling a replacement.",
      expired: "Scheduler verification: legacy authorization expired. Ask the administrator to review decommissioning.",
      forgotten: "Scheduler verification: Device ID was forgotten. Confirm the matching revocation history before enrolling a replacement.",
      "admin-revoked": "Scheduler verification: the administrator revoked this Device ID.",
      compromised: "Scheduler verification: this Device ID was designated compromised.",
      "revocation-pending": "Scheduler verification: revocation is pending for this Device ID.",
      decommissioned: "Scheduler verification: this Device ID was decommissioned.",
      mismatch: "Scheduler verification: the saved authorization does not match this Device ID. Ask the administrator to verify the original pairing.",
      secured: "Scheduler verification: this Device ID has certificate history. Use secure credential recovery.",
    };
    return messages[status || ""] || "This Scheduler does not support secure enrollment of an existing legacy pairing.";
  }

  private publicView(request: EnrollmentRequest): EnrollmentRequestView {
    return { id: request.id, deviceId: request.deviceId, code: request.code, createdAt: request.createdAt, expiresAt: request.expiresAt, state: request.state, ...(request.legacyHash ? { migration: true } : {}) };
  }

  private comparisonCode(store: EnrollmentStore) {
    const activeCodes = new Set(store.requests.filter(item => item.state === "pending" && item.expiresAt > this.now()).map(item => item.code));
    let code: string;
    do { code = String(randomInt(1_000_000)).padStart(6, "0"); } while (activeCodes.has(code));
    return code;
  }

  async poll(id: string, secret: string) {
    if (!/^[a-f0-9]{32}$/.test(id) || !validPollingSecret(secret)) return { status: 401 as const, body: { error: "Enrollment authentication failed." } };
    await this.writes;
    const request = (await this.read()).requests.find(item => item.id === id);
    if (!request) return { status: 404 as const, body: { error: "Enrollment request not found." } };
    const supplied = Buffer.from(sha256(secret), "hex"), saved = Buffer.from(request.pollingSecretHash, "hex");
    if (supplied.length !== saved.length || !timingSafeEqual(supplied, saved)) return { status: 401 as const, body: { error: "Enrollment authentication failed." } };
    const state = request.state === "pending" && request.expiresAt <= this.now() ? "expired" : request.state;
    if (request.legacyHash && (state === "pending" || state === "rejected")) {
      const stillEligible = state === "pending" && request.restorationId &&
        request.restorationId === await this.options.legacyRestorationFor?.(request.deviceId, request.legacyHash, request.id);
      const message = stillEligible ? null : await this.legacyEnrollmentError(request.deviceId, request.legacyHash);
      if (message) {
        const rejected = state === "rejected" || await this.update(store => {
          const current = store.requests.find(item => item.id === id && item.state === "pending");
          if (!current) return false;
          current.state = "rejected";
          return true;
        });
        if (rejected) return { status: 200 as const, body: { state: "rejected" as const, expiresAt: request.expiresAt, message } };
      }
    }
    return { status: 200 as const, body: { state, expiresAt: request.expiresAt } };
  }

  async validateStoredRequests() {
    await this.writes;
    await this.read();
  }

  async approvedActivationCommit(id: string) {
    await this.writes;
    const request = (await this.read()).requests.find(item => item.id === id && item.state === "approved");
    return request ? { ...request } : null;
  }

  async approvedRequest(id: string, secret: string) {
    if (!/^[a-f0-9]{32}$/.test(id) || !validPollingSecret(secret)) return null;
    await this.writes;
    const request = (await this.read()).requests.find(item => item.id === id);
    if (!request || request.state !== "approved" || request.expiresAt <= this.now()) return null;
    const supplied = Buffer.from(sha256(secret), "hex"), saved = Buffer.from(request.pollingSecretHash, "hex");
    if (supplied.length !== saved.length || !timingSafeEqual(supplied, saved)) return null;
    return { ...request };
  }

  rejectActivation(id: string) {
    return this.update(store => {
      const request = store.requests.find(item => item.id === id && item.state === "approved" && !item.activated);
      if (request) request.state = "rejected";
    });
  }

  markActivated(id: string) {
    return this.update(store => {
      const request = store.requests.find(item => item.id === id && item.state === "approved");
      if (!request) return false;
      request.activated = true;
      return true;
    });
  }

  async pending(): Promise<EnrollmentRequestView[]> {
    await this.writes;
    const now = this.now();
    return (await this.read()).requests.filter(item => item.state === "pending" && item.expiresAt > now).map(item => this.publicView(item));
  }

  async reservesDevice(deviceId: string) {
    await this.writes;
    return (await this.read()).requests.some(item => item.deviceId === deviceId && !item.activated &&
      (item.state === "approved" || item.state === "pending") && item.expiresAt > this.now());
  }

  decide(id: string, approve: boolean) {
    return this.update(async store => {
      this.expire(store);
      const request = store.requests.find(item => item.id === id && item.state === "pending");
      if (!request) return false;
      if (approve) {
        const blocked = request.legacyHash && request.restorationId
          ? request.restorationId !== await this.options.legacyRestorationFor?.(request.deviceId, request.legacyHash, request.id)
          : await this.options.deviceRevoked?.(request.deviceId) || (request.legacyHash
            ? await this.options.migrationStatus?.(request.deviceId, request.legacyHash) !== "active"
            : await this.options.deviceExists?.(request.deviceId) &&
              !(request.renewal && await this.options.renewalAllowed?.(request.deviceId, request.csrPem)));
        if (blocked) { request.state = "rejected"; return false; }
      }
      request.state = approve ? "approved" : "rejected";
      return true;
    });
  }

  close() { return this.writes; }
}

export class LanBootstrapListener {
  private server: HttpsServer | null = null;
  private endpoint: { address: string; port: number } | null = null;
  private readonly counters = new Map<string, { at: number; requests: number; polls: number }>();
  private totalAt = 0;
  private totalRequests = 0;
  constructor(private readonly enrollments: BootstrapEnrollments, private readonly port = BOOTSTRAP_PORT, private readonly now = Date.now,
    private readonly activation?: BootstrapActivation) {}
  status() { return { online: !!this.server?.listening, address: this.endpoint?.address ?? null, port: this.endpoint?.port ?? this.port }; }
  reservesDevice(deviceId: string) { return this.enrollments.reservesDevice(deviceId); }

  async configure(enabled: boolean, network: LanNetwork, tls: TlsMaterial) {
    if (!enabled) return this.close();
    if (this.server?.listening) return this.status();
    if (!isIPv4(network.address) || !isIPv4(network.netmask) || !isLanPeer(network.address, network)) throw new Error("Bootstrap listener requires a private LAN interface.");
    await this.enrollments.pending(); // Validate persisted state before opening the port.
    const server = createHttpsServer({ key: tls.key, cert: tls.cert, minVersion: "TLSv1.2", maxHeaderSize: 4096,
      requestTimeout: 10_000, headersTimeout: 5000, keepAliveTimeout: 2000, connectionsCheckingInterval: 1000 }, (req, res) => {
      void this.handle(req, res, network, server).catch(() => { if (!res.headersSent && !res.destroyed) this.reply(res, 500, { error: "Bootstrap request failed." }); });
    });
    server.maxConnections = 32; server.maxRequestsPerSocket = 12; server.setTimeout(15_000, socket => socket.destroy());
    server.on("checkContinue", (_req, res) => res.writeHead(417, { Connection: "close" }).end());
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(this.port, network.address, () => { server.removeListener("error", reject); resolve(); });
    }).catch(error => { server.close(); throw error; });
    const bound = server.address();
    if (!bound || typeof bound === "string") { server.close(); throw new Error("Bootstrap listener did not bind to the LAN interface."); }
    this.server = server; this.endpoint = { address: network.address, port: bound.port };
    return this.status();
  }

  private reply(res: ServerResponse, status: number, body: unknown) {
    return res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer", "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'" })
      .end(JSON.stringify(body));
  }

  private async readBody(req: IncomingMessage) {
    const length = req.headers["content-length"];
    if (req.headers["transfer-encoding"] || !length || !/^\d+$/.test(length) || Number(length) > MAX_BODY) throw new Error("invalid-body");
    const chunks: Buffer[] = []; let size = 0;
    for await (const chunk of req) { const bytes = Buffer.from(chunk); size += bytes.length; if (size > MAX_BODY) throw new Error("invalid-body"); chunks.push(bytes); }
    if (size !== Number(length)) throw new Error("invalid-body");
    return Buffer.concat(chunks).toString("utf8");
  }

  private rateLimit(peer: string, poll: boolean) {
    const now = this.now();
    if (now - this.totalAt >= 60_000) { this.totalAt = now; this.totalRequests = 0; }
    if (++this.totalRequests > 300) return false;
    let entry = this.counters.get(peer);
    if (!entry || now - entry.at >= 60_000) {
      if (!entry && this.counters.size >= 512) return false;
      this.counters.set(peer, entry = { at: now, requests: 0, polls: 0 });
    }
    if (poll) return ++entry.polls <= 60;
    return ++entry.requests <= 10;
  }

  private async handle(req: IncomingMessage, res: ServerResponse, network: LanNetwork, owner: HttpsServer) {
    res.setHeader("Cache-Control", "no-store");
    const peer = req.socket.remoteAddress || "";
    const authority = `${network.address}:${this.endpoint?.port ?? this.port}`;
    if (owner !== this.server || !isLanPeer(peer, network) || req.headers.host !== authority || req.headers.origin ||
        req.headers.forwarded || req.headers["x-forwarded-for"])
      return this.reply(res, 403, { error: "This bootstrap connection is not allowed." });
    if (req.headers["content-length"] && Number(req.headers["content-length"]) > MAX_BODY) return this.reply(res, 413, { error: "Request is too large." });
    const route = req.url || "";
    const requestRoute = req.method === "POST" && route === "/bootstrap/v1/requests";
    const match = /^\/bootstrap\/v1\/requests\/([a-f0-9]{32})$/.exec(route);
    const pollRoute = req.method === "GET" && !!match;
    const challengeMatch = /^\/bootstrap\/v1\/requests\/([a-f0-9]{32})\/activation-challenge$/.exec(route);
    const challengeRoute = req.method === "POST" && !!challengeMatch;
    const activationMatch = /^\/bootstrap\/v1\/requests\/([a-f0-9]{32})\/activate$/.exec(route);
    const activationRoute = req.method === "POST" && !!activationMatch;
    if (!requestRoute && !pollRoute && !challengeRoute && !activationRoute) return this.reply(res, 404, { error: "Unknown bootstrap operation." });
    if (!this.rateLimit(peer, pollRoute || challengeRoute || activationRoute)) { res.setHeader("Retry-After", "60"); return this.reply(res, 429, { error: "Too many bootstrap requests." }); }
    if (pollRoute) {
      if (req.headers["content-length"] || req.headers["transfer-encoding"]) return this.reply(res, 400, { error: "Polling requests must not have a body." });
      const secret = /^Poll ([A-Za-z0-9_-]{43})$/.exec(req.headers.authorization || "")?.[1] || "";
      const result = this.activation ? await this.activation.poll(match![1], secret, peer) : await this.enrollments.poll(match![1], secret);
      return this.reply(res, result.status, result.body);
    }
    if (challengeRoute) {
      const length = req.headers["content-length"];
      if ((length !== undefined && length !== "0") || req.headers["transfer-encoding"])
        return this.reply(res, 400, { error: "Challenge requests must not have a body." });
      const secret = /^Poll ([A-Za-z0-9_-]{43})$/.exec(req.headers.authorization || "")?.[1] || "";
      if (!this.activation) return this.reply(res, 404, { error: "Bootstrap activation is unavailable." });
      const result = await this.activation.challenge(challengeMatch![1], secret, peer);
      return this.reply(res, result.status, result.body);
    }
    if (activationRoute) {
      if (!this.activation) return this.reply(res, 404, { error: "Bootstrap activation is unavailable." });
      if (req.headers["content-type"] !== "application/json") return this.reply(res, 415, { error: "Use application/json." });
      let body: any;
      try { body = JSON.parse(await this.readBody(req)); } catch { return this.reply(res, 400, { error: "Activation proof body is invalid." }); }
      if (!body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).sort().join(",") !== "challengeId,signature")
        return this.reply(res, 400, { error: "Activation proof fields are invalid." });
      const secret = /^Poll ([A-Za-z0-9_-]{43})$/.exec(req.headers.authorization || "")?.[1] || "";
      const result = await this.activation.activate(activationMatch![1], secret, body, peer);
      return this.reply(res, result.status, result.body);
    }
    if (req.headers["content-type"] !== "application/json") return this.reply(res, 415, { error: "Use application/json." });
    let body: any;
    try { body = JSON.parse(await this.readBody(req)); } catch { return this.reply(res, 400, { error: "Enrollment request body is invalid." }); }
    const fields = body && typeof body === "object" && !Array.isArray(body) ? Object.keys(body).sort().join(",") : "";
    if (!body || typeof body !== "object" || Array.isArray(body) || !["csrPem,deviceId,nonce,pollingSecret,proof", "csrPem,deviceId,nonce,pollingSecret,proof,recoverAuthorization", "csrPem,deviceId,migration,nonce,pollingSecret,proof"].includes(fields))
      return this.reply(res, 400, { error: "Enrollment request fields are invalid." });
    const legacyToken = /^Migrate ([A-Za-z0-9_-]{43})$/.exec(req.headers.authorization || "")?.[1];
    const result = await this.enrollments.create(body, legacyToken);
    return this.reply(res, result.status, result.body);
  }

  async close() {
    const server = this.server; this.server = null; this.endpoint = null; this.counters.clear();
    if (server) await new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); });
  }
}
