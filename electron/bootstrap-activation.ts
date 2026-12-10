import "reflect-metadata";
import { createHash, createHmac, createPublicKey, randomBytes, verify, X509Certificate } from "node:crypto";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { Pkcs10CertificateRequest } from "@peculiar/x509";
import { DeviceRevocationJournal, deviceRevocationApplies } from "./device-revocation";
import type { BootstrapEnrollments } from "./lan-bootstrap";
import type { SchedulerCertificateLifecycle } from "./certificate-lifecycle";
import type { LanPairings } from "./lan-pairing";

type ActivationRecord = {
  requestId: string; deviceId: string; csrFingerprint: string; certificateFingerprint: string;
  state: "issued" | "challenged" | "committing" | "active" | "aborted";
  legacyHash?: string;
  restorationId?: string;
  challengeId: string | null; challenge: string | null; challengeExpiresAt: number | null;
  pairingTokenHash: string | null; preserveAuthorization: boolean; peerAddress: string;
};
type Store = { schemaVersion: 1; operations: ActivationRecord[] };
const empty = (): Store => ({ schemaVersion: 1, operations: [] });
const digest = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");

/** A first-time bootstrap has no registry entry until its activation commit creates one. */
export function canAwaitBootstrapRegistration(certificate: any, caPem: unknown, requests: any, journal: any, revocations: any) {
  if (requests?.schemaVersion !== 1 || !Array.isArray(requests.requests) || typeof caPem !== "string" ||
      typeof certificate.enrollmentRequestId !== "string" || !/^[a-f0-9]{32}$/.test(certificate.enrollmentRequestId) ||
      !/^[a-f0-9]{64}$/.test(certificate.deviceId)) return false;
  const matches = requests.requests.filter((request: any) => request?.id === certificate.enrollmentRequestId);
  if (matches.length !== 1) return false;
  const request = matches[0];
  if (request.deviceId !== certificate.deviceId || (request.activated !== undefined && request.activated !== false) ||
      request.legacyHash !== undefined || request.restorationId !== undefined || request.recoverAuthorization || request.renewal ||
      !["pending", "approved", "expired", "rejected"].includes(request.state) ||
      !/^[a-f0-9]{64}$/.test(request.pollingSecretHash || "") || !/^[a-f0-9]{32}$/.test(request.nonce || "") ||
      !Number.isSafeInteger(request.createdAt) || !Number.isSafeInteger(request.expiresAt) || request.expiresAt <= request.createdAt ||
      typeof request.csrPem !== "string" || request.csrPem.length > 64 * 1024 ||
      digest(request.csrPem) !== request.csrFingerprint || request.csrFingerprint !== certificate.csrFingerprint) return false;
  if (journal !== undefined && (journal?.schemaVersion !== 1 || !Array.isArray(journal.operations))) return false;
  const operations = (journal?.operations ?? []).filter((operation: any) =>
    operation?.requestId === request.id || operation?.deviceId === request.deviceId);
  if (operations.length > 1) return false;
  const operation = operations[0];
  if (operation && (operation.requestId !== request.id || operation.deviceId !== request.deviceId ||
      operation.csrFingerprint !== request.csrFingerprint || operation.certificateFingerprint !== certificate.fingerprint ||
      operation.legacyHash || operation.restorationId || operation.preserveAuthorization !== false ||
      !["issued", "challenged", "committing"].includes(operation.state))) return false;
  if (operation?.state === "committing" && !/^[a-f0-9]{64}$/.test(operation.pairingTokenHash || "")) return false;
  try {
    const revoked = revocations !== undefined && deviceRevocationApplies(DeviceRevocationJournal.validateSnapshot(revocations), certificate.deviceId);
    if (certificate.status === "active" && (revoked || request.state !== "approved" || operation?.state !== "committing"))
      return false;
    if (certificate.status === "pending" && !(request.state === "approved" ||
        ["pending", "expired"].includes(request.state) && operation?.state === "issued")) return false;
    if (certificate.status === "revoked" && !revoked) return false;
    if (!["pending", "active", "revoked"].includes(certificate.status)) return false;
    const leaf = new X509Certificate(certificate.certificatePem);
    const ca = new X509Certificate(caPem);
    const csr = new Pkcs10CertificateRequest(request.csrPem);
    return ca.ca && leaf.subject === `CN=${certificate.deviceId}` && leaf.checkIssued(ca) && leaf.verify(ca.publicKey) &&
      digest(leaf.raw) === certificate.fingerprint &&
      Buffer.from(csr.publicKey.rawData).equals(leaf.publicKey.export({ type: "spki", format: "der" }));
  } catch {
    return false;
  }
}

async function atomicWrite(file: string, data: Buffer) {
  await mkdir(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.${randomBytes(8).toString("hex")}.tmp`;
  let handle;
  try {
    handle = await import("node:fs/promises").then(fs => fs.open(temp, "wx", 0o600));
    await handle.writeFile(data); await handle.sync(); await handle.close(); handle = undefined;
    await rename(temp, file);
  } catch (error) { await handle?.close().catch(() => undefined); await unlink(temp).catch(() => undefined); throw error; }
}

export class BootstrapActivation {
  private store?: Store;
  private writes: Promise<unknown> = Promise.resolve();
  constructor(private file: string, private requests: BootstrapEnrollments,
    private certificates: SchedulerCertificateLifecycle, private pairings: LanPairings,
    private now = Date.now, private deviceRevoked: (deviceId: string) => Promise<boolean> = async () => false,
    private restorations?: Pick<DeviceRevocationJournal, "pendingRestoration" | "completeRestoration" | "legacyEnrollmentRevocation" | "stageLegacyEnrollment">) {}

  private async blocked(deviceId: string, requestId: string, restorationId?: string, legacyHash?: string) {
    if (!await this.deviceRevoked(deviceId)) return false;
    if (!restorationId) return true;
    const allowed = legacyHash
      ? await this.restorations?.legacyEnrollmentRevocation(deviceId, requestId)
      : (await this.restorations?.pendingRestoration(deviceId, requestId))?.operationId;
    return restorationId !== allowed;
  }

  private validate(value: any): Store {
    if (value?.schemaVersion !== 1 || !Array.isArray(value.operations) || value.operations.length > 500)
      throw new Error("Bootstrap activation journal is invalid; LAN enrollment is disabled.");
    const requests = new Set<string>();
    for (const item of value.operations) {
      if (!/^[a-f0-9]{32}$/.test(item?.requestId) || requests.has(item.requestId) || !/^[a-f0-9]{64}$/.test(item.deviceId) ||
          !/^[a-f0-9]{64}$/.test(item.csrFingerprint) || !/^[a-f0-9]{64}$/.test(item.certificateFingerprint) ||
          !["issued", "challenged", "committing", "active", "aborted"].includes(item.state) ||
          (item.restorationId !== undefined && (!/^[a-f0-9]{32}$/.test(item.restorationId) || item.preserveAuthorization)) ||
          (item.legacyHash !== undefined && (!/^[a-f0-9]{64}$/.test(item.legacyHash) || item.preserveAuthorization)) ||
          !(item.challengeId === null || /^[a-f0-9]{32}$/.test(item.challengeId)) ||
          !(item.challenge === null || /^[A-Za-z0-9_-]{43}$/.test(item.challenge)) ||
          !(item.challengeExpiresAt === null || Number.isSafeInteger(item.challengeExpiresAt)) ||
          !(item.pairingTokenHash === null || /^[a-f0-9]{64}$/.test(item.pairingTokenHash)) ||
          typeof item.preserveAuthorization !== "boolean" || typeof item.peerAddress !== "string")
        throw new Error("Bootstrap activation journal is inconsistent; LAN enrollment is disabled.");
      if (item.state === "challenged" && (!item.challengeId || !item.challenge || !item.challengeExpiresAt))
        throw new Error("Bootstrap activation challenge is incomplete; LAN enrollment is disabled.");
      if (item.state === "committing" && !item.preserveAuthorization && !item.pairingTokenHash)
        throw new Error("Bootstrap activation journal lacks its pairing authorization verifier.");
      requests.add(item.requestId);
    }
    return value as Store;
  }

  private async read() {
    if (this.store) return this.store;
    let value: any;
    try { value = JSON.parse(await readFile(this.file, "utf8")); }
    catch (error: any) { if (error?.code === "ENOENT") return this.store = empty(); throw new Error("Bootstrap activation journal cannot be read; LAN enrollment is disabled."); }
    return this.store = this.validate(value);
  }

  private update<T>(change: (store: Store) => Promise<T> | T) {
    const work = this.writes.then(async () => {
      const store = await this.read(); const result = await change(store);
      await atomicWrite(this.file, Buffer.from(JSON.stringify(store)));
      return result;
    });
    this.writes = work.then(() => undefined, () => undefined);
    return work;
  }

  async lastActivatedFingerprint(deviceId: string) {
    await this.writes;
    return (await this.read()).operations.filter(item => item.deviceId === deviceId && item.state === "active").at(-1)?.certificateFingerprint;
  }

  async validateStoredOperations() {
    await this.writes;
    await this.read();
  }

  async initialize() {
    const store = await this.read();
    for (const record of store.operations) {
      if (await this.blocked(record.deviceId, record.requestId, record.restorationId, record.legacyHash)) continue;
      if (record.state === "aborted") { await this.requests.rejectActivation(record.requestId); continue; }
      const certificate = this.certificates.enrollmentMetadata(record.requestId);
      if (!certificate || certificate.deviceId !== record.deviceId || certificate.fingerprint !== record.certificateFingerprint || certificate.csrFingerprint !== record.csrFingerprint)
        throw new Error("Bootstrap activation record does not match its Client certificate.");
      if (record.state === "committing" && certificate.status === "revoked") continue;
      if (record.state === "committing" && !["pending", "active"].includes(certificate.status))
        throw new Error("Interrupted certificate activation cannot be safely resumed.");
      if (record.state === "committing") {
        const request = await this.requests.approvedActivationCommit(record.requestId);
        if (!request || request.deviceId !== record.deviceId || request.csrFingerprint !== record.csrFingerprint ||
            request.legacyHash !== record.legacyHash || request.restorationId !== record.restorationId)
          throw new Error("Interrupted activation does not match a durable enrollment approval.");
        await this.complete(record);
      }
      if (record.state === "active" && certificate.status === "active" && !record.preserveAuthorization &&
          !await this.pairings.hasEnrollmentAuthorizationRecord(record.requestId, record.deviceId))
        throw new Error("Activated certificate has no matching durable pairing authorization.");
      if (record.state === "active") await this.requests.markActivated(record.requestId);
    }
  }

  resetExpiredActivation(requestId: string, deviceId: string): Promise<boolean> {
    return this.update(store => {
      const certificate = this.certificates.enrollmentMetadata(requestId);
      if (certificate && (certificate.deviceId !== deviceId || certificate.status !== "pending" ||
          Date.parse(certificate.notAfter) <= this.now())) return false;
      const record = store.operations.find(item => item.requestId === requestId);
      if (record) {
        if (!certificate || record.deviceId !== deviceId || record.certificateFingerprint !== certificate.fingerprint ||
            !["issued", "challenged"].includes(record.state)) return false;
        record.state = "issued";
        record.challengeId = null;
        record.challenge = null;
        record.challengeExpiresAt = null;
      }
      return true;
    });
  }

  private async complete(record: ActivationRecord) {
    if (record.legacyHash && !record.restorationId) {
      const rotated = await this.pairings.activateEnrollmentAuthorizationHash(record.deviceId, "", record.peerAddress,
        record.pairingTokenHash!, record.requestId, record.legacyHash);
      if (!rotated) {
        await this.update(store => {
          const current = store.operations.find(item => item.requestId === record.requestId);
          if (current?.state === "committing") current.state = "aborted";
        });
        await this.requests.rejectActivation(record.requestId);
        return false;
      }
    }
    if (record.restorationId) {
      const restored = await this.restorations?.completeRestoration(record.deviceId, record.restorationId, record.requestId, async () => {
        const saved = await this.pairings.activateEnrollmentAuthorizationHash(record.deviceId, "", record.peerAddress,
          record.pairingTokenHash!, record.requestId, record.legacyHash, true);
        if (!saved) throw new Error("Fresh restoration authorization could not be committed.");
        await this.certificates.activateClientCertificate(record.deviceId, record.certificateFingerprint);
      }, !!record.legacyHash);
      if (!restored) return false;
    } else {
      await this.certificates.activateClientCertificate(record.deviceId, record.certificateFingerprint);
    }
    if (!record.restorationId && !record.legacyHash && !record.preserveAuthorization) {
      const name = `TWC Client ${record.deviceId.slice(0, 12)}`;
      const saved = await this.pairings.activateEnrollmentAuthorizationHash(record.deviceId, name, record.peerAddress, record.pairingTokenHash!, record.requestId);
      if (!saved) throw new Error("Pairing authorization could not be committed during activation recovery.");
    }
    await this.update(store => {
      const current = store.operations.find(item => item.requestId === record.requestId);
      if (current) { current.state = "active"; current.challenge = null; current.challengeId = null; current.challengeExpiresAt = null; }
      return true;
    });
    await this.requests.markActivated(record.requestId);
    return true;
  }

  private async approved(id: string, secret: string) {
    const request = await this.requests.approvedRequest(id, secret);
    if (!request || await this.blocked(request.deviceId, id, request.restorationId, request.legacyHash)) return null;
    if (request.legacyHash && request.restorationId &&
        !await this.restorations?.stageLegacyEnrollment(request.deviceId, request.restorationId, id)) return null;
    const certificate = await this.certificates.issueEnrollmentClientCertificate(id, request.deviceId, request.csrPem);
    return { request, certificate: this.certificates.enrollmentCertificate(id, certificate.fingerprint) };
  }

  async poll(id: string, secret: string, peerAddress: string): Promise<{ status: number; body: any }> {
    const initial = await this.requests.poll(id, secret);
    if (initial.status !== 200 || initial.body.state !== "approved") return initial;
    const pendingRequest = await this.requests.approvedRequest(id, secret);
    if (pendingRequest && await this.blocked(pendingRequest.deviceId, id, pendingRequest.restorationId, pendingRequest.legacyHash)) {
      const reason = pendingRequest.legacyHash && await this.requests.legacyEnrollmentError(pendingRequest.deviceId, pendingRequest.legacyHash);
      return { status: 403, body: { error: reason || "This Device ID has been revoked; recovery requires a new Admin-approved enrollment." } };
    }
    const previous = (await this.read()).operations.find(item => item.requestId === id);
    if (previous && await this.blocked(previous.deviceId, id, previous.restorationId, previous.legacyHash))
      return { status: 403, body: { error: "This Device ID remains revoked." } };
    if (previous?.state === "aborted") {
      await this.requests.rejectActivation(id);
      return { status: 200, body: { state: "rejected", expiresAt: initial.body.expiresAt } };
    }
    if (previous?.state === "committing") {
      if (!await this.complete(previous)) return { status: 403, body: { error: "The pairing is no longer eligible for activation." } };
      return this.poll(id, secret, peerAddress);
    }
    if (previous?.state === "active") {
      const certificate = this.certificates.enrollmentCertificate(id, previous.certificateFingerprint);
      const body: Record<string, unknown> = { state: "active", requestId: id, deviceId: previous.deviceId,
        certificatePem: certificate.certificatePem, caCertificatePem: certificate.caCertificatePem,
        fingerprint: certificate.fingerprint, certificateFingerprint: certificate.fingerprint, serialNumber: certificate.serialNumber,
        notBefore: certificate.notBefore, notAfter: certificate.notAfter };
      if (!previous.preserveAuthorization) body.pairingToken = this.pairingToken(secret, previous);
      return { status: 200, body };
    }
    if (initial.body.expiresAt <= this.now()) return { status: 200, body: { state: "expired", expiresAt: initial.body.expiresAt } };
    if (pendingRequest?.legacyHash && !pendingRequest.restorationId) {
      const message = await this.requests.legacyEnrollmentError(pendingRequest.deviceId, pendingRequest.legacyHash);
      if (message) {
        await this.requests.rejectActivation(id);
        return { status: 200, body: { state: "rejected", expiresAt: initial.body.expiresAt, message } };
      }
    }
    const approved = await this.approved(id, secret);
    if (!approved) return { status: 200, body: { state: "expired", expiresAt: initial.body.expiresAt } };
    const operation = await this.update(async store => {
      let record = store.operations.find(item => item.requestId === id);
      const csrFingerprint = approved.request.csrFingerprint;
      if (record && (record.deviceId !== approved.request.deviceId || record.csrFingerprint !== csrFingerprint ||
          record.certificateFingerprint !== approved.certificate.fingerprint)) throw new Error("Enrollment certificate journal does not match its approved request.");
      if (!record) {
        record = { requestId: id, deviceId: approved.request.deviceId, csrFingerprint,
          certificateFingerprint: approved.certificate.fingerprint, state: "issued", challengeId: null, challenge: null,
          challengeExpiresAt: null, pairingTokenHash: null,
          ...(approved.request.restorationId ? { restorationId: approved.request.restorationId } : {}),
          ...(approved.request.legacyHash ? { legacyHash: approved.request.legacyHash } : {}),
          preserveAuthorization: !approved.request.legacyHash && !approved.request.recoverAuthorization && !!(await this.pairings.enrolledDevice(approved.request.deviceId)), peerAddress };
        store.operations.push(record);
      }
      return { ...record };
    });
    const body: Record<string, unknown> = { state: operation.state === "active" ? "active" : "approved",
      requestId: id, deviceId: approved.request.deviceId, certificatePem: approved.certificate.certificatePem,
      caCertificatePem: approved.certificate.caCertificatePem, fingerprint: approved.certificate.fingerprint,
      serialNumber: approved.certificate.serialNumber, notBefore: approved.certificate.notBefore, notAfter: approved.certificate.notAfter };
    if (operation.state === "active" && !operation.preserveAuthorization)
      body.pairingToken = this.pairingToken(secret, operation);
    return { status: 200, body };
  }

  async challenge(id: string, secret: string, peerAddress: string) {
    const current = await this.poll(id, secret, peerAddress);
    if (current.status !== 200 || current.body.state === "active") return current;
    if (current.body.state !== "approved")
      return { status: 403, body: { error: "Enrollment request is not approved or has expired." } };
    const approved = await this.approved(id, secret);
    if (!approved) return { status: 403, body: { error: "Enrollment request is not approved or has expired." } };
    if (await this.blocked(approved.request.deviceId, id, approved.request.restorationId, approved.request.legacyHash)) return { status: 403, body: { error: "This Device ID has been revoked; recovery requires a new Admin-approved enrollment." } };
    const operation = await this.update(store => {
      const record = store.operations.find(item => item.requestId === id);
      if (!record || record.deviceId !== approved.request.deviceId || record.csrFingerprint !== approved.request.csrFingerprint ||
          record.certificateFingerprint !== approved.certificate.fingerprint) throw new Error("Pending enrollment certificate is unavailable.");
      if (record.state === "active") return { ...record };
      if (record.state === "committing") return { ...record };
      if (record.state === "challenged" && (record.challengeExpiresAt ?? 0) > this.now()) return { ...record };
      record.state = "challenged"; record.challengeId = randomBytes(16).toString("hex");
      record.challenge = randomBytes(32).toString("base64url");
      record.challengeExpiresAt = Math.min(this.now() + 2 * 60_000, approved.request.expiresAt);
      return { ...record };
    });
    if (operation.state === "active") return this.activeResponse(operation, secret);
    if (operation.state === "committing") {
      return await this.complete(operation) ? this.activeResponse(operation, secret) : { status: 403, body: { state: "rejected" } };
    }
    return { status: 200, body: { state: "challenge", requestId: operation.requestId, deviceId: operation.deviceId,
      challengeId: operation.challengeId, challenge: operation.challenge,
      expiresAt: operation.challengeExpiresAt, fingerprint: operation.certificateFingerprint } };
  }

  async activate(id: string, secret: string, input: { challengeId: unknown; signature: unknown }, peerAddress: string) {
    const authorization = await this.requests.poll(id, secret);
    if (authorization.status !== 200) return authorization;
    const previous = (await this.read()).operations.find(item => item.requestId === id);
    if (previous && await this.blocked(previous.deviceId, id, previous.restorationId, previous.legacyHash)) return { status: 403, body: { error: "This Device ID has been revoked; recovery requires a new Admin-approved enrollment." } };
    if (previous?.state === "active") return this.activeResponse(previous, secret);
    if (previous?.state === "committing") {
      if (!await this.complete(previous)) return { status: 403, body: { error: "The pairing is no longer eligible for activation." } };
      return this.activeResponse((await this.read()).operations.find(item => item.requestId === id)!, secret);
    }
    const approved = await this.approved(id, secret);
    if (!approved) return { status: 403, body: { error: "Enrollment request is not approved or has expired." } };
    if (await this.blocked(approved.request.deviceId, id, approved.request.restorationId, approved.request.legacyHash)) return { status: 403, body: { error: "This Device ID has been revoked; recovery requires a new Admin-approved enrollment." } };
    let record = (await this.read()).operations.find(item => item.requestId === id);
    if (!record || record.deviceId !== approved.request.deviceId || record.csrFingerprint !== approved.request.csrFingerprint ||
        record.certificateFingerprint !== approved.certificate.fingerprint)
      return { status: 409, body: { error: "No matching pending activation exists." } };
    if (record.state !== "challenged" || record.challengeExpiresAt! <= this.now() || input.challengeId !== record.challengeId ||
        typeof input.signature !== "string" || !/^[A-Za-z0-9_-]{80,180}$/.test(input.signature))
      return { status: 409, body: { error: "Activation challenge is invalid, expired, or already consumed." } };
    const challengeStatement = `TWC bootstrap activation v1\n${id}\n${record.deviceId}\n${record.certificateFingerprint}\n${record.challenge}`;
    let valid = false;
    try { valid = verify("sha256", Buffer.from(challengeStatement), createPublicKey(approved.certificate.certificatePem), Buffer.from(input.signature, "base64url")); }
    catch { /* Invalid proofs are rejected without details. */ }
    if (!valid) return { status: 403, body: { error: "Client proof of possession is invalid." } };
    const enrolled = !!(await this.pairings.enrolledDevice(record.deviceId));
    const preserveAuthorization = enrolled && !approved.request.restorationId && !approved.request.legacyHash && !approved.request.recoverAuthorization;
    const pairingTokenHash = preserveAuthorization ? null : digest(this.pairingToken(secret, record));
    record = await this.update(store => {
      const current = store.operations.find(item => item.requestId === id);
      if (!current || current.state !== "challenged" || current.challengeId !== input.challengeId ||
          current.challengeExpiresAt! <= this.now() || approved.request.expiresAt <= this.now())
        throw new Error("Activation challenge was consumed by another request.");
      current.state = "committing"; current.challenge = null; current.challengeId = null; current.challengeExpiresAt = null;
      current.pairingTokenHash = pairingTokenHash; current.preserveAuthorization = preserveAuthorization; current.peerAddress = peerAddress;
      return { ...current };
    });
    if (!await this.complete(record)) return { status: 403, body: { error: "The pairing is no longer eligible for activation." } };
    return this.activeResponse((await this.read()).operations.find(item => item.requestId === id)!, secret);
  }

  private pairingToken(secret: string, record: ActivationRecord) {
    return createHmac("sha256", secret)
      .update(`TWC pairing authorization v1\n${record.requestId}\n${record.deviceId}\n${record.certificateFingerprint}`)
      .digest("base64url");
  }

  private activeResponse(record: ActivationRecord, secret: string) {
    const body: Record<string, unknown> = { state: "active", requestId: record.requestId, deviceId: record.deviceId,
      certificateFingerprint: record.certificateFingerprint };
    if (!record.preserveAuthorization) body.pairingToken = this.pairingToken(secret, record);
    return { status: 200, body };
  }
}
