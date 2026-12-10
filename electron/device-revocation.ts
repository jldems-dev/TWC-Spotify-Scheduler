import { createHash, randomBytes } from "node:crypto";
import { mkdir, readFile, rename, unlink } from "node:fs/promises";
import path from "node:path";

export type RevocationRecord = {
  operationId: string; deviceId: string; kind: "client-forget" | "admin-revocation";
  retrySecretHash: string | null; state: "pending" | "committed";
  createdAt: number; committedAt: number | null;
  disposition?: "decommissioned" | "compromised";
  restoration?: { requestedAt: number; completedAt: number | null } & (
    { action: "admin-unrevoke"; fingerprint: string; requestId: string | null } |
    { action: "admin-legacy-enrollment"; requestId: string | null }
  );
};
export type RestorationEligibility = { kind: "secure"; fingerprint: string } | { kind: "legacy" };
type Store = { schemaVersion: 1; records: RevocationRecord[] };
const latestFor = (store: Store, deviceId: string) => store.records.filter(record => record.deviceId === deviceId).at(-1);
export function hasRestorationBlocker(store: Store, deviceId: string) {
  return store.records.some(record => record.deviceId === deviceId &&
    (record.kind === "client-forget" || record.disposition || record.state === "pending"));
}
export function deviceRevocationApplies(store: Store, deviceId: string) {
  const latest = latestFor(store, deviceId);
  return !!latest && (latest.restoration?.completedAt == null || hasRestorationBlocker(store, deviceId));
}
const empty = (): Store => ({ schemaVersion: 1, records: [] });
const digest = (value: string) => createHash("sha256").update(value).digest("hex");
const deviceIdValid = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const operationIdValid = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{32}$/.test(value);
const secretValid = (value: unknown): value is string => typeof value === "string" && /^[A-Za-z0-9_-]{43}$/.test(value);

async function atomicWrite(file: string, value: Store) {
  await mkdir(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.${randomBytes(8).toString("hex")}.tmp`;
  let handle;
  try {
    handle = await import("node:fs/promises").then(fs => fs.open(temp, "wx", 0o600));
    await handle.writeFile(JSON.stringify(value)); await handle.sync(); await handle.close(); handle = undefined;
    await rename(temp, file);
  } catch (error) { await handle?.close().catch(() => undefined); await unlink(temp).catch(() => undefined); throw error; }
}

export class DeviceRevocationJournal {
  private store?: Store;
  private writes: Promise<unknown> = Promise.resolve();
  constructor(private readonly file: string, private readonly applyRevocation: (deviceId: string) => Promise<void>, private readonly now = Date.now) {}

  private validate(value: any): Store {
    if (value?.schemaVersion !== 1 || !Array.isArray(value.records) || value.records.length > 20_000)
      throw new Error("Device revocation journal is invalid; LAN services remain disabled.");
    const ids = new Set<string>();
    for (const record of value.records) {
      if (!operationIdValid(record?.operationId) || ids.has(record.operationId) || !deviceIdValid(record.deviceId) ||
          !["client-forget", "admin-revocation"].includes(record.kind) || !["pending", "committed"].includes(record.state) ||
          !(record.retrySecretHash === null || /^[a-f0-9]{64}$/.test(record.retrySecretHash)) ||
          (record.disposition !== undefined && (record.kind !== "admin-revocation" ||
            !["decommissioned", "compromised"].includes(record.disposition))) ||
          (record.kind === "client-forget") !== (record.retrySecretHash !== null) || !Number.isSafeInteger(record.createdAt) ||
          !(record.committedAt === null || Number.isSafeInteger(record.committedAt)) ||
          (record.state === "committed") !== (record.committedAt !== null))
        throw new Error("Device revocation journal contains inconsistent records; LAN services remain disabled.");
      const restoration = record.restoration;
      if (restoration !== undefined && (record.kind !== "admin-revocation" || record.state !== "committed" ||
          record.disposition !== undefined || !["admin-unrevoke", "admin-legacy-enrollment"].includes(restoration?.action) ||
          !Number.isSafeInteger(restoration.requestedAt) || restoration.requestedAt < record.committedAt ||
          !(restoration.requestId === null || operationIdValid(restoration.requestId)) ||
          (restoration.action === "admin-unrevoke" && !deviceIdValid(restoration.fingerprint)) ||
          !(restoration.completedAt === null || (restoration.requestId && Number.isSafeInteger(restoration.completedAt) &&
            restoration.completedAt >= restoration.requestedAt))))
        throw new Error("Device revocation journal contains an invalid restoration.");
      ids.add(record.operationId);
    }
    return value as Store;
  }

  private async read() {
    if (this.store) return this.store;
    try { this.store = this.validate(JSON.parse(await readFile(this.file, "utf8"))); }
    catch (error: any) {
      if (error?.code === "ENOENT") this.store = empty();
      else throw error instanceof Error && error.message.includes("journal") ? error : new Error("Device revocation journal cannot be read; LAN services remain disabled.");
    }
    return this.store;
  }

  private serialize<T>(action: () => Promise<T>): Promise<T> {
    const task = this.writes.then(action);
    this.writes = task.then(() => undefined, () => undefined);
    return task;
  }

  private async save(store: Store) { await atomicWrite(this.file, store); this.store = store; }

  private async commit(record: RevocationRecord, store: Store) {
    await this.applyRevocation(record.deviceId);
    record.state = "committed"; record.committedAt = this.now();
    await this.save(store);
    return { operationId: record.operationId, state: "committed" as const };
  }

  forget(operationId: string, deviceId: string, retrySecret: string) {
    if (!operationIdValid(operationId) || !deviceIdValid(deviceId) || !secretValid(retrySecret))
      return Promise.reject(new Error("Invalid Forget operation."));
    return this.serialize(async () => {
      const store = await this.read(); const hash = digest(retrySecret);
      let record = store.records.find(item => item.operationId === operationId);
      if (record) {
        if (record.kind !== "client-forget" || record.deviceId !== deviceId || record.retrySecretHash !== hash)
          throw new Error("Forget operation authorization does not match the saved operation.");
      } else {
        record = { operationId, deviceId, kind: "client-forget", retrySecretHash: hash, state: "pending", createdAt: this.now(), committedAt: null };
        store.records.push(record);
        // The durable intent precedes all revocation side effects and the response.
        await this.save(store);
      }
      if (record.state === "committed") return { operationId, state: "committed" as const };
      return this.commit(record, store);
    });
  }

  revokeByAdmin(deviceId: string, disposition?: RevocationRecord["disposition"]) {
    if (!deviceIdValid(deviceId)) return Promise.reject(new Error("Invalid Client Device ID."));
    return this.serialize(async () => {
      const store = await this.read();
      const latest = latestFor(store, deviceId);
      let record = latest?.kind === "admin-revocation" && !latest.restoration && (!disposition || latest.disposition === disposition) ? latest : undefined;
      if (!record) {
        record = { operationId: randomBytes(16).toString("hex"), deviceId, kind: "admin-revocation", retrySecretHash: null,
          state: "pending", createdAt: this.now(), committedAt: null, ...(disposition ? { disposition } : {}) };
        store.records.push(record); await this.save(store);
      }
      if (record.state === "committed") return { operationId: record.operationId, state: "committed" as const };
      return this.commit(record, store);
    });
  }

  canRestore(store: Store, operationId: string) {
    const record = store.records.find(item => item.operationId === operationId);
    return !!record && record.kind === "admin-revocation" && record.state === "committed" && !record.restoration &&
      latestFor(store, record.deviceId) === record &&
      !hasRestorationBlocker(store, record.deviceId);
  }

  authorizeRestoration(operationId: string, verify: (deviceId: string) => Promise<RestorationEligibility | null>) {
    return this.serialize(async () => {
      const store = structuredClone(await this.read());
      const record = store.records.find(item => item.operationId === operationId);
      if (!record || !this.canRestore(store, operationId)) throw new Error("This revocation is not eligible for restoration.");
      const eligible = await verify(record.deviceId);
      if (!eligible || (eligible.kind === "secure" && !deviceIdValid(eligible.fingerprint)))
        throw new Error("No eligible revoked secure certificate was found.");
      const timing = { requestedAt: Math.max(this.now(), record.committedAt!), requestId: null, completedAt: null };
      record.restoration = eligible.kind === "legacy"
        ? { action: "admin-legacy-enrollment", ...timing }
        : { action: "admin-unrevoke", fingerprint: eligible.fingerprint, ...timing };
      await this.save(store);
    });
  }

  async pendingRestoration(deviceId: string, requestId?: string) {
    const store = await this.read();
    if (!deviceRevocationApplies(store, deviceId) || hasRestorationBlocker(store, deviceId)) return null;
    const latest = latestFor(store, deviceId);
    return latest?.restoration?.action === "admin-unrevoke" && (!latest.restoration.requestId || latest.restoration.requestId === requestId)
      ? { operationId: latest.operationId, fingerprint: latest.restoration.fingerprint } : null;
  }

  async legacyEnrollmentRevocation(deviceId: string, requestId?: string) {
    const store = await this.read();
    const latest = latestFor(store, deviceId);
    if (!latest || hasRestorationBlocker(store, deviceId)) return null;
    if (latest.restoration?.action === "admin-legacy-enrollment" && latest.restoration.completedAt === null &&
        (latest.restoration.requestId === null || latest.restoration.requestId === requestId)) return latest.operationId;
    return this.canRestore(store, latest.operationId) ? latest.operationId : null;
  }

  stageLegacyEnrollment(deviceId: string, operationId: string, requestId: string) {
    return this.serialize(async () => {
      const store = structuredClone(await this.read());
      const record = latestFor(store, deviceId);
      if (!operationIdValid(requestId) || record?.operationId !== operationId ||
          hasRestorationBlocker(store, deviceId)) return false;
      if (record.restoration?.action === "admin-legacy-enrollment") {
        if (record.restoration.completedAt !== null) return false;
        if (record.restoration.requestId !== null) return record.restoration.requestId === requestId;
        record.restoration.requestId = requestId;
      } else {
        if (!this.canRestore(store, operationId)) return false;
        record.restoration = { action: "admin-legacy-enrollment", requestedAt: Math.max(this.now(), record.committedAt!),
          requestId, completedAt: null };
      }
      await this.save(store);
      return true;
    });
  }

  completeRestoration(deviceId: string, operationId: string, requestId: string, activate: () => Promise<void>, legacy = false) {
    return this.serialize(async () => {
      const store = structuredClone(await this.read());
      const record = latestFor(store, deviceId);
      if (!operationIdValid(requestId) || record?.operationId !== operationId ||
          hasRestorationBlocker(store, deviceId)) return false;
      if (!record.restoration || record.restoration.action !== (legacy ? "admin-legacy-enrollment" : "admin-unrevoke") ||
          ((legacy || record.restoration.requestId !== null) && record.restoration.requestId !== requestId)) return false;
      if (record.restoration.completedAt !== null) return true;
      record.restoration.requestId = requestId;
      await this.save(store);
      await activate();
      const completed = structuredClone(store);
      latestFor(completed, deviceId)!.restoration!.completedAt = Math.max(this.now(), record.restoration.requestedAt);
      await this.save(completed);
      return true;
    });
  }

  async reconcile() {
    return this.serialize(async () => {
      const store = await this.read();
      const devices = new Set<string>();
      for (const record of store.records) {
        if (devices.has(record.deviceId)) continue;
        devices.add(record.deviceId);
        const latest = latestFor(store, record.deviceId);
        if (!deviceRevocationApplies(store, record.deviceId)) continue;
        if (latest?.restoration && !hasRestorationBlocker(store, record.deviceId))
          continue;
        await this.applyRevocation(record.deviceId);
        const pending = store.records.filter(item => item.deviceId === record.deviceId && item.state === "pending");
        if (pending.length) {
          const committedAt = this.now();
          for (const item of pending) { item.state = "committed"; item.committedAt = committedAt; }
          await this.save(store);
        }
      }
      return true;
    });
  }

  async validateSnapshot(value: unknown) { this.validate(value); }
  async snapshot() { await this.writes; const store = await this.read(); return structuredClone(store); }
  async isRevoked(deviceId: string) {
    const store = await this.read();
    return deviceRevocationApplies(store, deviceId);
  }
  static validateSnapshot(value: unknown) { return new DeviceRevocationJournal("", async () => {}).validate(value); }
}
