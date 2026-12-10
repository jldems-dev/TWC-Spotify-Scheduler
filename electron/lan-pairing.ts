import { createHash, randomBytes, randomInt } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";

const lifetime = 90 * 24 * 60 * 60 * 1000;
const digest = (token: string) => createHash("sha256").update(token).digest("hex");
const validToken = (token: string) => /^[A-Za-z0-9_-]{43}$/.test(token);
const validDeviceId = (id: unknown): id is string => typeof id === "string" && /^[a-f0-9]{64}$/.test(id);
type Device = { deviceId: string; name?: string; address?: string; lastSeen?: number };
type Authorization = { tokenHash: string; deviceId: string; expires: number; revoked: boolean; enrollmentRequestId?: string };
type Store = { schemaVersion: 2; devices: Device[]; authorizations: Authorization[] };
type LegacyEntry = { hash: string; expires: number; revoked?: boolean; name?: string; address?: string; lastSeen?: number };
type Request = { id: string; name: string; address: string; code: string; expires: number; status: "pending" | "approved" | "rejected" | "used"; deviceId?: string };
const emptyStore = (): Store => ({ schemaVersion: 2, devices: [], authorizations: [] });

export class LanPairings {
  private writes = Promise.resolve();
  private requests = new Map<string, Request>();
  private activity = new Map<string, { address: string; lastSeen: number }>();
  constructor(private file: () => string, private now = Date.now, private createToken = () => randomBytes(32).toString("base64url"),
    private deviceRevoked: (deviceId: string) => Promise<boolean> = async () => false) {}

  private async read(): Promise<Store> {
    let value: any;
    try { value = JSON.parse(await readFile(this.file(), "utf8")); }
    catch (error: any) { if (error?.code === "ENOENT") return emptyStore(); throw new Error("Client pairing storage is unreadable; LAN authorization is disabled."); }
    if (Array.isArray(value)) {
      const store = emptyStore();
      for (const entry of value as LegacyEntry[]) {
        if (!validDeviceId(entry?.hash) || !Number.isSafeInteger(entry?.expires) || (entry.revoked !== undefined && typeof entry.revoked !== "boolean"))
          throw new Error("Legacy Client pairing records require migration before LAN authorization can start.");
        if (store.devices.some(item => item.deviceId === entry.hash)) throw new Error("Duplicate legacy Client identity requires migration review.");
        store.devices.push({ deviceId: entry.hash, ...(entry.name ? { name: entry.name } : {}), ...(entry.address ? { address: entry.address } : {}), ...(entry.lastSeen ? { lastSeen: entry.lastSeen } : {}) });
        store.authorizations.push({ tokenHash: entry.hash, deviceId: entry.hash, expires: entry.expires, revoked: entry.revoked === true });
      }
      return store;
    }
    if (value?.schemaVersion !== 2 || !Array.isArray(value.devices) || !Array.isArray(value.authorizations))
      throw new Error("Client pairing storage has an unsupported schema; LAN authorization is disabled.");
    const deviceIds = new Set<string>(); const tokenHashes = new Set<string>();
    for (const device of value.devices) {
      if (!validDeviceId(device?.deviceId) || deviceIds.has(device.deviceId)) throw new Error("Invalid or duplicate Device ID in pairing store.");
      deviceIds.add(device.deviceId);
    }
    const enrollmentIds = new Set<string>();
    for (const auth of value.authorizations) {
      if (!validDeviceId(auth?.tokenHash) || !deviceIds.has(auth?.deviceId) || !Number.isSafeInteger(auth?.expires) || typeof auth?.revoked !== "boolean" || tokenHashes.has(auth.tokenHash))
        throw new Error("Invalid pairing authorization or Device ID reference.");
      if (auth.enrollmentRequestId !== undefined && (typeof auth.enrollmentRequestId !== "string" || !/^[a-f0-9]{32}$/.test(auth.enrollmentRequestId) || enrollmentIds.has(auth.enrollmentRequestId)))
        throw new Error("Invalid or duplicate enrollment authorization reference.");
      if (auth.enrollmentRequestId) enrollmentIds.add(auth.enrollmentRequestId);
      tokenHashes.add(auth.tokenHash);
    }
    return value as Store;
  }

  private update<T>(change: (store: Store) => T | Promise<T>): Promise<T> {
    const work = this.writes.then(async () => {
      const store = await this.read();
      const result = await change(store);
      const file = this.file();
      await mkdir(path.dirname(file), { recursive: true });
      const temp = `${file}.${process.pid}.${randomBytes(8).toString("hex")}.tmp`;
      await writeFile(temp, JSON.stringify(store), { mode: 0o600, flag: "wx" });
      await rename(temp, file);
      return result;
    });
    this.writes = work.then(() => undefined, () => undefined);
    return work;
  }

  /** Compatibility issuer for legacy Clients: historical hash remains their Device ID. */
  issue(name?: string, address?: string) {
    const token = this.createToken();
    const id = digest(token);
    return this.update(store => {
      // Hash collisions must fail closed; never append a duplicate device or
      // attach a legacy authorization to an already stable identity.
      if (store.devices.some(device => device.deviceId === id) || store.authorizations.some(auth => auth.tokenHash === id)) return null;
      if (store.authorizations.filter(entry => !entry.revoked && entry.expires > this.now()).length >= 32) return null;
      store.devices.push({ deviceId: id, name, address });
      store.authorizations.push({ tokenHash: id, deviceId: id, expires: this.now() + lifetime, revoked: false });
      return token;
    });
  }

  private async legacyPairingBlocker(store: Store, deviceId: string) {
    if (await this.deviceRevoked(deviceId))
      return "This Device ID was revoked. Recovery requires a new Device ID and Admin-approved secure enrollment.";
    const authorizations = store.authorizations.filter(auth => auth.deviceId === deviceId);
    if (authorizations.some(auth => auth.enrollmentRequestId))
      return "This Client has certificate history and must use the secure Scheduler connection.";
    if (authorizations.length && authorizations.every(auth => auth.revoked))
      return "Scheduler verification: legacy authorization revoked. Confirm durable decommissioning before enrolling a replacement.";
    return null;
  }

  async legacyPairingError(deviceId: string) {
    await this.writes;
    return this.legacyPairingBlocker(await this.read(), deviceId);
  }

  /** Issue a token bound to a stable Client-generated identity. */
  issueForDevice(deviceId: string, name?: string, address?: string) {
    if (!validDeviceId(deviceId)) return Promise.reject(new Error("Invalid stable Device ID."));
    const token = this.createToken(); const tokenHash = digest(token);
    return this.update(async store => {
      if (await this.legacyPairingBlocker(store, deviceId)) return null;
      if (store.authorizations.some(auth => auth.tokenHash === tokenHash)) return null;
      const device = store.devices.find(item => item.deviceId === deviceId);
      const activeDevices = new Set(store.authorizations.filter(item => !item.revoked && item.expires > this.now()).map(item => item.deviceId));
      if (!activeDevices.has(deviceId) && activeDevices.size >= 32) return null;
      if (device) {
        Object.assign(device, { ...(name ? { name } : {}), ...(address ? { address } : {}) });
        // An administrator-approved re-pair of the same stable identity rotates
        // its authorization token without creating a second Device record.
        for (const authorization of store.authorizations)
          if (authorization.deviceId === deviceId && !authorization.revoked) authorization.revoked = true;
      }
      else store.devices.push({ deviceId, ...(name ? { name } : {}), ...(address ? { address } : {}) });
      store.authorizations.push({ tokenHash, deviceId, expires: this.now() + lifetime, revoked: false });
      return { token, deviceId };
    });
  }

  activateEnrollmentAuthorizationHash(deviceId: string, name: string, address: string, tokenHash: string, requestId: string, legacyHash?: string, restoring = false) {
    if (!validDeviceId(deviceId) || !/^[a-f0-9]{64}$/.test(tokenHash) || !/^[a-f0-9]{32}$/.test(requestId))
      return Promise.reject(new Error("Invalid enrollment authorization."));
    return this.update(async store => {
      if (!restoring && await this.deviceRevoked(deviceId)) return false;
      const prior = store.authorizations.find(auth => auth.enrollmentRequestId === requestId);
      if (prior) return prior.deviceId === deviceId && prior.tokenHash === tokenHash;
      if (legacyHash && (restoring
        ? !this.hasRevokedLegacyAuthorization(store, deviceId, legacyHash)
        : !store.authorizations.some(auth => auth.deviceId === deviceId && auth.tokenHash === legacyHash &&
          !auth.enrollmentRequestId && !auth.revoked && auth.expires > this.now()))) return false;
      if (store.authorizations.some(auth => auth.tokenHash === tokenHash)) return false;
      const device = store.devices.find(item => item.deviceId === deviceId);
      const activeDevices = new Set(store.authorizations.filter(item => !item.revoked && item.expires > this.now()).map(item => item.deviceId));
      if (!device && activeDevices.size >= 32) return false;
      if (device) Object.assign(device, legacyHash || restoring ? { address } : { name, address });
      else store.devices.push({ deviceId, name, address });
      for (const authorization of store.authorizations)
        if (authorization.deviceId === deviceId && !authorization.revoked) authorization.revoked = true;
      store.authorizations.push({ tokenHash, deviceId, expires: this.now() + lifetime, revoked: false, enrollmentRequestId: requestId });
      return true;
    });
  }

  /** Rotate a device token without changing its stable identity. */
  rotateAuthorization(deviceId: string) {
    if (!validDeviceId(deviceId)) return Promise.reject(new Error("Invalid stable Device ID."));
    const token = this.createToken(); const tokenHash = digest(token);
    return this.update(async store => {
      if (await this.deviceRevoked(deviceId)) return null;
      if (store.authorizations.some(auth => auth.tokenHash === tokenHash)) return null;
      if (!store.devices.some(item => item.deviceId === deviceId)) return null;
      for (const auth of store.authorizations) if (auth.deviceId === deviceId && !auth.revoked) auth.revoked = true;
      store.authorizations.push({ tokenHash, deviceId, expires: this.now() + lifetime, revoked: false });
      this.activity.delete(deviceId);
      return { token, deviceId };
    });
  }

  async allows(token: string) {
    if (!validToken(token)) return false;
    await this.writes;
    const hash = digest(token); const store = await this.read();
    return store.authorizations.some(entry => entry.tokenHash === hash && !entry.revoked && entry.expires > this.now());
  }

  async deviceIdForToken(token: string) {
    if (!validToken(token)) return null;
    await this.writes;
    const hash = digest(token); const store = await this.read();
    const auth = store.authorizations.find(entry => entry.tokenHash === hash && !entry.revoked && entry.expires > this.now());
    return auth?.deviceId ?? null;
  }

  revoke(token: string) {
    if (!validToken(token)) return Promise.resolve();
    const tokenHash = digest(token);
    return this.update(store => {
      const auth = store.authorizations.find(entry => entry.tokenHash === tokenHash);
      if (auth) auth.revoked = true;
      if (auth) this.activity.delete(auth.deviceId);
    });
  }

  revokeId(id: string) {
    if (!validDeviceId(id)) return Promise.resolve();
    return this.update(store => {
      for (const auth of store.authorizations) if (auth.deviceId === id) auth.revoked = true;
      this.activity.delete(id);
    });
  }

  revokeAll() {
    this.clearRequests();
    return this.update(store => { for (const entry of store.authorizations) entry.revoked = true; this.activity.clear(); });
  }

  async revoked(token: string) {
    if (!validToken(token)) return false;
    await this.writes;
    const auth = (await this.read()).authorizations.find(item => item.tokenHash === digest(token));
    return !!auth && (auth.revoked || auth.expires <= this.now());
  }

  async enrolledDevice(id: string) {
    if (!validDeviceId(id)) return null;
    await this.writes;
    const store = await this.read(); const device = store.devices.find(item => item.deviceId === id);
    const authorized = store.authorizations.some(item => item.deviceId === id && !item.revoked && item.expires > this.now());
    return device && authorized ? { id, name: device.name || "Legacy Client", address: device.address ?? null } : null;
  }

  private hasRevokedLegacyAuthorization(store: Store, id: string, hash?: string) {
    if (!store.devices.some(device => device.deviceId === id)) return false;
    const authorizations = store.authorizations.filter(auth => auth.deviceId === id);
    return authorizations.some(auth => hash === undefined || auth.tokenHash === hash) &&
      authorizations.every(auth => auth.revoked && !auth.enrollmentRequestId);
  }

  async hasRevokedLegacyPairing(id: string) {
    await this.writes;
    return this.hasRevokedLegacyAuthorization(await this.read(), id);
  }

  async isRevokedLegacyAuthorization(id: string, hash: string) {
    await this.writes;
    return this.hasRevokedLegacyAuthorization(await this.read(), id, hash);
  }

  async legacyMigrationStatus(id: string, hash: string) {
    await this.writes;
    const store = await this.read();
    if (!store.devices.some(device => device.deviceId === id)) return "unknown";
    const authorization = store.authorizations.find(auth => auth.deviceId === id && auth.tokenHash === hash && !auth.enrollmentRequestId);
    if (!authorization) return "mismatch";
    if (authorization.revoked) return "revoked";
    return authorization.expires > this.now() ? "active" : "expired";
  }

  async hasDevice(id: string) {
    if (!validDeviceId(id)) return false;
    await this.writes;
    return (await this.read()).devices.some(device => device.deviceId === id);
  }

  async hasEnrollmentAuthorization(requestId: string, deviceId: string) {
    if (!/^[a-f0-9]{32}$/.test(requestId) || !validDeviceId(deviceId)) return false;
    await this.writes;
    return (await this.read()).authorizations.some(auth => auth.enrollmentRequestId === requestId && auth.deviceId === deviceId && !auth.revoked && auth.expires > this.now());
  }

  async hasEnrollmentAuthorizationRecord(requestId: string, deviceId: string) {
    if (!/^[a-f0-9]{32}$/.test(requestId) || !validDeviceId(deviceId)) return false;
    await this.writes;
    return (await this.read()).authorizations.some(auth => auth.enrollmentRequestId === requestId && auth.deviceId === deviceId);
  }

  seen(token: string, address: string) {
    if (!validToken(token)) return Promise.resolve();
    const hash = digest(token); const lastSeen = this.now();
    return this.update(store => {
      const auth = store.authorizations.find(item => item.tokenHash === hash && !item.revoked && item.expires > this.now());
      if (!auth) return;
      const previous = this.activity.get(auth.deviceId);
      this.activity.set(auth.deviceId, { address, lastSeen });
      if (previous?.address === address && Math.floor(lastSeen / 60_000) === Math.floor(previous.lastSeen / 60_000)) return;
      const device = store.devices.find(item => item.deviceId === auth.deviceId);
      if (device) Object.assign(device, { address, lastSeen });
    });
  }

  private expireRequests() { for (const [key, request] of this.requests) if (request.expires <= this.now()) this.requests.delete(key); }

  request(key: string, name: string, address: string, deviceId?: string) {
    this.expireRequests();
    if (!validToken(key) || (deviceId !== undefined && !validDeviceId(deviceId)) || this.requests.size >= 32 ||
        [...this.requests.values()].filter(item => item.address === address && ["pending", "approved"].includes(item.status)).length >= 3) return null;
    const hash = digest(key);
    if (this.requests.has(hash)) return null;
    let code: string;
    do { code = String(randomInt(1_000_000)).padStart(6, "0"); } while ([...this.requests.values()].some(item => item.code === code));
    const request: Request = { id: randomBytes(16).toString("hex"), name, address, code, expires: this.now() + 120_000, status: "pending", ...(deviceId ? { deviceId } : {}) };
    this.requests.set(hash, request);
    return { code, expires: request.expires };
  }

  decide(id: string, approve: boolean) {
    this.expireRequests();
    const request = [...this.requests.values()].find(item => item.id === id && item.status === "pending");
    if (!request) return false;
    request.status = approve ? "approved" : "rejected";
    return true;
  }

  async redeem(key: string, address: string, checkDevice?: (id: string) => Promise<string | null>) {
    this.expireRequests();
    if (!validToken(key)) return { status: "authentication-failed" };
    const hash = digest(key); const request = this.requests.get(hash);
    if (!request || request.status === "used") return { status: "expired" };
    if (request.address !== address) return { status: "authentication-failed" };
    if (request.status === "pending") return { status: "pending" };
    if (request.status === "rejected") return { status: "rejected" };
    request.status = "used";
    if (request.deviceId && checkDevice) {
      const error = await checkDevice(request.deviceId);
      if (error) return { status: "blocked", error };
    }
    const issued = request.deviceId
      ? await this.issueForDevice(request.deviceId, request.name, address)
      : await this.issue(request.name, address).then(token => token ? { token, deviceId: digest(token) } : null);
    if (!issued) {
      const error = request.deviceId ? await this.legacyPairingError(request.deviceId) : null;
      return error ? { status: "blocked", error } : { status: "limit" };
    }
    return { status: "approved", token: issued.token, deviceId: issued.deviceId };
  }

  clearRequests() { this.requests.clear(); this.activity.clear(); }

  async management(online: boolean) {
    this.expireRequests(); await this.writes;
    const store = await this.read();
    const clients = store.devices.filter(device => store.authorizations.some(auth => auth.deviceId === device.deviceId && !auth.revoked && auth.expires > this.now())).map(device => {
      const live = this.activity.get(device.deviceId);
      return { id: device.deviceId, name: device.name || "Legacy Client", address: live?.address ?? device.address ?? null,
        lastSeen: live?.lastSeen ?? device.lastSeen ?? null, online: online && !!live && this.now() - live.lastSeen < 30_000 };
    });
    return { requests: [...this.requests.values()].filter(item => item.status === "pending"), clients };
  }
}
