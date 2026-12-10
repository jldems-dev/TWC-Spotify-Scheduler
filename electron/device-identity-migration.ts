import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { canAwaitBootstrapRegistration } from "./bootstrap-activation";

const validId = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const digest = (bytes: Buffer) => crypto.createHash("sha256").update(bytes).digest("hex");
type LegacyAuthorization = { hash: string; expires: number; revoked?: boolean; name?: string; address?: string; lastSeen?: number };
type Device = { deviceId: string; name?: string; address?: string; lastSeen?: number };
type Authorization = { tokenHash: string; deviceId: string; expires: number; revoked: boolean; enrollmentRequestId?: string };
type StoreV2 = { schemaVersion: 2; devices: Device[]; authorizations: Authorization[] };
type MigrationJournal = { schemaVersion: 1; phase: "prepared" | "committed"; sourceDigest: string; targetDigest: string; referencesDigest?: string };
type Issue = { kind: string; index?: number; reference?: string; recordDigest?: string };
export type IdentityInventory = {
  schemaVersion: 1; sourceDigest: string; referencesDigest: string; targetDigest: string | null; format: "legacy" | "stable-device-v2" | "invalid";
  deviceCount: number; authorizationCount: number; issues: Issue[]; migrated: boolean;
};

async function readOptional(file: string): Promise<Buffer | null> {
  try { return await fs.readFile(file); } catch (error: any) { if (error?.code === "ENOENT") return null; throw error; }
}
async function writeAtomic(file: string, bytes: Buffer) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.${crypto.randomBytes(8).toString("hex")}.tmp`;
  const handle = await fs.open(temp, "wx", 0o600);
  try { await handle.writeFile(bytes); await handle.sync(); } finally { await handle.close(); }
  try { await fs.rename(temp, file); }
  catch (error) { await fs.unlink(temp).catch(() => undefined); throw error; }
}
function safeIssue(kind: string, index?: number, reference?: unknown, record?: unknown): Issue {
  return { kind, ...(index === undefined ? {} : { index }), ...(validId(reference) ? { reference } : {}),
    ...(record === undefined ? {} : { recordDigest: digest(Buffer.from(JSON.stringify(record))) }) };
}

/** Read-only inventory and journaled, idempotent conversion of legacy token-hash IDs. */
export class DeviceIdentityMigration {
  private readonly journal: string;
  private readonly inventoryFile: string;
  private readonly quarantineFile: string;
  constructor(private readonly paths: { userData: string; pairings: string; certificates: string; assignments: string; schedulerData: string }) {
    this.journal = path.join(paths.userData, "device-identity-migration.txn");
    this.inventoryFile = path.join(paths.userData, "device-identity-migration-inventory.json");
    this.quarantineFile = path.join(paths.userData, "device-identity-quarantine.json");
  }

  async inspect(): Promise<{ inventory: IdentityInventory; target: Buffer | null }> {
    const source = await readOptional(this.paths.pairings);
    const sourceDigest = source ? digest(source) : "missing";
    const issues: Issue[] = [];
    let raw: any;
    if (source) try { raw = JSON.parse(source.toString("utf8")); } catch { raw = null; issues.push(safeIssue("pairing-json-invalid")); }
    else raw = [];
    if (raw && raw.schemaVersion === 2) {
      if (!Array.isArray(raw.devices) || !Array.isArray(raw.authorizations)) issues.push(safeIssue("stable-device-store-invalid"));
      const devices: Device[] = Array.isArray(raw.devices) ? raw.devices : [];
      const auths: Authorization[] = Array.isArray(raw.authorizations) ? raw.authorizations : [];
      const ids = new Set<string>();
      for (let i = 0; i < devices.length; i++) {
        const item = devices[i];
        if (!validId(item?.deviceId) || ids.has(item.deviceId)) issues.push(safeIssue("invalid-or-duplicate-device-id", i, item?.deviceId, item));
        else ids.add(item.deviceId);
      }
      const hashes = new Set<string>();
      const enrollmentRequests = new Set<string>();
      for (let i = 0; i < auths.length; i++) {
        const item = auths[i];
        if (!validId(item?.tokenHash) || hashes.has(item.tokenHash) || !validId(item?.deviceId) || !ids.has(item.deviceId) || !Number.isSafeInteger(item?.expires) || typeof item?.revoked !== "boolean")
          issues.push(safeIssue("invalid-authorization-or-device-reference", i, item?.deviceId, item));
        else hashes.add(item.tokenHash);
        if (item?.enrollmentRequestId !== undefined) {
          if (typeof item.enrollmentRequestId !== "string" || !/^[a-f0-9]{32}$/.test(item.enrollmentRequestId) ||
              enrollmentRequests.has(item.enrollmentRequestId))
            issues.push(safeIssue("invalid-or-duplicate-enrollment-authorization", i, item?.deviceId, item));
          else enrollmentRequests.add(item.enrollmentRequestId);
        }
      }
      const referencesDigest = await this.inspectReferences(ids, issues, !devices.length && !auths.length);
      return { inventory: { schemaVersion: 1, sourceDigest, referencesDigest, targetDigest: null, format: "stable-device-v2", deviceCount: devices.length,
        authorizationCount: auths.length, issues, migrated: issues.length === 0 }, target: null };
    }
    if (!Array.isArray(raw)) {
      if (!issues.some(item => item.kind === "pairing-json-invalid")) issues.push(safeIssue("unsupported-pairing-schema"));
      const referencesDigest = await this.inspectReferences(new Set(), issues, false);
      return { inventory: { schemaVersion: 1, sourceDigest, referencesDigest, targetDigest: null, format: "invalid", deviceCount: 0, authorizationCount: 0, issues, migrated: false }, target: null };
    }
    const devices: Device[] = [];
    const authorizations: Authorization[] = [];
    const ids = new Set<string>();
    for (let i = 0; i < raw.length; i++) {
      const item = raw[i] as LegacyAuthorization;
      if (!validId(item?.hash) || !Number.isSafeInteger(item?.expires) || (item.revoked !== undefined && typeof item.revoked !== "boolean")) {
        issues.push(safeIssue("invalid-legacy-authorization", i, item?.hash, item)); continue;
      }
      if (ids.has(item.hash)) { issues.push(safeIssue("duplicate-legacy-device-id", i, item.hash, item)); continue; }
      ids.add(item.hash);
      devices.push({ deviceId: item.hash, ...(typeof item.name === "string" ? { name: item.name } : {}),
        ...(typeof item.address === "string" ? { address: item.address } : {}), ...(Number.isSafeInteger(item.lastSeen) ? { lastSeen: item.lastSeen } : {}) });
      authorizations.push({ tokenHash: item.hash, deviceId: item.hash, expires: item.expires, revoked: item.revoked === true });
    }
    const referencesDigest = await this.inspectReferences(ids, issues, source === null);
    const target = Buffer.from(JSON.stringify({ schemaVersion: 2, devices, authorizations } satisfies StoreV2));
    return { inventory: { schemaVersion: 1, sourceDigest, referencesDigest, targetDigest: digest(target), format: "legacy", deviceCount: devices.length,
      authorizationCount: authorizations.length, issues, migrated: false }, target };
  }

  private async inspectReferences(ids: Set<string>, issues: Issue[], emptyPairings: boolean) {
    const certBytes = await readOptional(this.paths.certificates);
    const assignmentBytes = await readOptional(this.paths.assignments);
    const storeBytes = await readOptional(this.paths.schedulerData);
    let targets: unknown;
    let hasCertificateRecords = false;
    let bootstrapDigests: (string | null)[] = [];
    if (certBytes) {
      let certs: any; try { certs = JSON.parse(certBytes.toString("utf8")); } catch { issues.push(safeIssue("certificate-json-invalid")); certs = null; }
      if (!certs || !Array.isArray(certs.clients) || certs.schemaVersion !== 1) issues.push(safeIssue("certificate-store-invalid"));
      hasCertificateRecords = Array.isArray(certs?.clients) && certs.clients.length > 0;
      const clients: any[] = Array.isArray(certs?.clients) ? certs.clients : [];
      const references = clients.filter(cert => validId(cert?.deviceId) && !ids.has(cert.deviceId));
      const groups = new Map<string, number>();
      for (const cert of references) groups.set(cert.deviceId, (groups.get(cert.deviceId) || 0) + 1);
      let bootstrap: any, activation: any, revocations: any;
      if (references.length) {
        const state = await Promise.all(["bootstrap-enrollment-requests.json", "bootstrap-activation.json", "device-revocation-journal.json"]
          .map(name => readOptional(path.join(this.paths.userData, name))));
        bootstrapDigests = state.map(bytes => bytes ? digest(bytes) : null);
        try {
          [bootstrap, activation, revocations] = state.map(bytes => bytes ? JSON.parse(bytes.toString("utf8")) : undefined);
        } catch { issues.push(safeIssue("bootstrap-identity-state-invalid")); }
      }
      const fingerprints = new Set<string>();
      for (const [index, cert] of clients.entries()) {
        if (!validId(cert?.deviceId) || (!ids.has(cert.deviceId) &&
            (groups.get(cert.deviceId) !== 1 || !canAwaitBootstrapRegistration(cert, certs?.ca?.certificatePem, bootstrap, activation, revocations))))
          issues.push(safeIssue("certificate-device-mismatch", index, cert?.deviceId, cert));
        if (typeof cert?.fingerprint !== "string" || !/^[a-f0-9]{64}$/.test(cert.fingerprint) || fingerprints.has(cert.fingerprint) ||
            !["pending", "active", "revoked", "superseded"].includes(cert.status)) issues.push(safeIssue("invalid-or-duplicate-certificate-record", index, cert?.deviceId, cert));
        else fingerprints.add(cert.fingerprint);
      }
    }
    if (assignmentBytes) {
      let assignments: any; try { assignments = JSON.parse(assignmentBytes.toString("utf8")); } catch { issues.push(safeIssue("assignment-json-invalid")); assignments = null; }
      if (!assignments || typeof assignments !== "object" || Array.isArray(assignments)) issues.push(safeIssue("assignment-store-invalid"));
      else for (const [id, value] of Object.entries(assignments)) {
        if (!validId(id) || !ids.has(id)) issues.push(safeIssue("assignment-device-missing", undefined, id));
        if (!value || typeof value !== "object" || Array.isArray(value)) issues.push(safeIssue("assignment-record-invalid", undefined, id, value));
      }
    }
    if (!storeBytes) {
      // The Scheduler opens a new profile with defaults before the settings file is first written.
      // Only an empty Client identity state can use that default, including a restart after writing an empty registry.
      const settingsName = path.basename(this.paths.schedulerData);
      const entries = await fs.readdir(this.paths.userData).catch(error => {
        if (error?.code === "ENOENT") return [];
        throw error;
      });
      const priorState = entries.some(name => name === `${settingsName}.bak` || name.startsWith(`${settingsName}.invalid-`) ||
        ["device-revocation-journal.json", "bootstrap-enrollment-requests.json", "bootstrap-activation.json", "lan-remote-enabled"].includes(name));
      if (!emptyPairings || issues.length || hasCertificateRecords || assignmentBytes || priorState)
        issues.push(safeIssue("scheduler-settings-missing"));
    } else {
      let store: any; try { store = JSON.parse(storeBytes.toString("utf8")); } catch { store = null; }
      if (!store || typeof store !== "object" || Array.isArray(store) ||
          (store.settings !== undefined && (!store.settings || typeof store.settings !== "object" || Array.isArray(store.settings))))
        issues.push(safeIssue("scheduler-settings-invalid"));
      targets = store?.settings?.systemAudioTargets;
      if (targets !== undefined && (!Array.isArray(targets) || targets.some((id: unknown) => !validId(id) || !ids.has(id))))
        issues.push(safeIssue("system-audio-target-missing"));
    }
    // Backups and startup logging can update other settings without changing identity references.
    return digest(Buffer.from(JSON.stringify([certBytes ? digest(certBytes) : null, assignmentBytes ? digest(assignmentBytes) : null,
      targets ?? [], ...bootstrapDigests])));
  }

  private async readJournal(): Promise<MigrationJournal | null> {
    const bytes = await readOptional(this.journal);
    if (!bytes) return null;
    let state: any;
    try { state = JSON.parse(bytes.toString("utf8")); } catch { state = null; }
    if (state?.schemaVersion !== 1 || !["prepared", "committed"].includes(state.phase) ||
        !(state.sourceDigest === "missing" || validId(state.sourceDigest)) || !validId(state.targetDigest) ||
        (state.referencesDigest !== undefined && !validId(state.referencesDigest)))
      throw new Error("Device identity migration journal is damaged; LAN services remain disabled.");
    return state;
  }

  private async writeInventory(inventory: IdentityInventory) {
    await writeAtomic(this.inventoryFile, Buffer.from(JSON.stringify(inventory, null, 2)));
  }

  async migrate(backupLegacyPairings: () => Promise<void>) {
    const { inventory } = await this.inspect();
    if (inventory.format === "legacy" && inventory.sourceDigest !== "missing" && !inventory.issues.length)
      await backupLegacyPairings();
    return this.apply(inventory);
  }

  async apply(inventory?: IdentityInventory) {
    const fresh = await this.inspect();
    const plan = inventory ?? fresh.inventory;
    if (plan.sourceDigest !== fresh.inventory.sourceDigest || plan.referencesDigest !== fresh.inventory.referencesDigest || plan.targetDigest !== fresh.inventory.targetDigest)
      throw new Error("Pairing data changed after migration inventory; migration was stopped.");
    if (fresh.inventory.issues.length) {
      await this.writeInventory(fresh.inventory);
      await writeAtomic(this.quarantineFile, Buffer.from(JSON.stringify({ schemaVersion: 1, sourceDigest: fresh.inventory.sourceDigest, issues: fresh.inventory.issues }, null, 2)));
      throw new Error("Device identity migration found inconsistent records. LAN services remain disabled; no pairing records were changed.");
    }
    let journal = await this.readJournal();
    if (fresh.inventory.format === "stable-device-v2") {
      if (journal && (journal.targetDigest !== fresh.inventory.sourceDigest ||
          (journal.referencesDigest !== undefined && journal.referencesDigest !== fresh.inventory.referencesDigest)))
        throw new Error("Pairing state does not match the pending migration journal; LAN services remain disabled.");
      await this.writeInventory(fresh.inventory);
      if (journal) await fs.unlink(this.journal);
      return fresh.inventory;
    }
    if (!fresh.target || !fresh.inventory.targetDigest) throw new Error("Migration target was not produced.");
    if (journal) {
      if (journal.phase !== "prepared" || journal.sourceDigest !== fresh.inventory.sourceDigest ||
          journal.targetDigest !== fresh.inventory.targetDigest ||
          (journal.referencesDigest !== undefined && journal.referencesDigest !== fresh.inventory.referencesDigest))
        throw new Error("Pairing state differs from the pending migration journal; LAN services remain disabled.");
    } else {
      journal = { schemaVersion: 1, phase: "prepared", sourceDigest: fresh.inventory.sourceDigest,
        targetDigest: fresh.inventory.targetDigest, referencesDigest: fresh.inventory.referencesDigest };
      await writeAtomic(this.journal, Buffer.from(JSON.stringify(journal)));
    }
    await this.writeInventory(fresh.inventory);
    const beforeWrite = (await this.inspect()).inventory;
    if (beforeWrite.issues.length || beforeWrite.sourceDigest !== journal.sourceDigest ||
        beforeWrite.referencesDigest !== fresh.inventory.referencesDigest || beforeWrite.targetDigest !== journal.targetDigest)
      throw new Error("Identity records changed during migration; no replacement was applied.");
    await writeAtomic(this.paths.pairings, fresh.target);
    const completed = (await this.inspect()).inventory;
    if (completed.issues.length || completed.format !== "stable-device-v2" ||
        completed.sourceDigest !== journal.targetDigest || completed.referencesDigest !== fresh.inventory.referencesDigest)
      throw new Error("Migrated pairing store verification failed; LAN services remain disabled.");
    await writeAtomic(this.journal, Buffer.from(JSON.stringify({ ...journal, phase: "committed" })));
    await this.writeInventory(completed);
    await fs.unlink(this.journal);
    return completed;
  }
}
