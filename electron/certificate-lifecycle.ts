import "reflect-metadata";
import {
  BasicConstraintsExtension,
  ExtendedKeyUsage,
  ExtendedKeyUsageExtension,
  KeyUsageFlags,
  KeyUsagesExtension,
  Pkcs10CertificateRequest,
  SubjectAlternativeNameExtension,
  X509Certificate,
  X509CertificateGenerator,
} from "@peculiar/x509";
import { createHash, createPrivateKey, createPublicKey, webcrypto } from "node:crypto";
import { readFile, rename, writeFile } from "node:fs/promises";

const CA_VALIDITY_MS = 10 * 365 * 24 * 60 * 60 * 1000;
const LEAF_VALIDITY_MS = 397 * 24 * 60 * 60 * 1000;
const CLIENT_VALIDITY_MS = 90 * 24 * 60 * 60 * 1000;
const RENEW_BEFORE_MS = 30 * 24 * 60 * 60 * 1000;
const algorithm = { name: "ECDSA", namedCurve: "P-256", hash: "SHA-256" } as const;
const nowDate = (now: number) => new Date(now);
const fp = (pem: string) => createHash("sha256").update(Buffer.from(new X509Certificate(pem).rawData)).digest("hex");
const b64 = (bytes: ArrayBuffer) => Buffer.from(bytes).toString("base64");
const fromB64 = (value: string) => Buffer.from(value, "base64");
const pem = (label: string, bytes: Buffer) => `-----BEGIN ${label}-----\n${bytes.toString("base64").match(/.{1,64}/g)?.join("\n")}\n-----END ${label}-----\n`;
const safeId = (value: string) => /^[a-f0-9]{64}$/.test(value);

export type SecureStorage = {
  encryptString(value: string): Buffer;
  decryptString(value: Buffer): string;
};
export type CertificateStatus = "pending" | "active" | "revoked" | "superseded";
export type ClientCertificateMetadata = {
  deviceId: string;
  fingerprint: string;
  certificatePem: string;
  serialNumber: string;
  notBefore: string;
  notAfter: string;
  status: CertificateStatus;
  createdAt: string;
  lastRenewalAt: string | null;
  revokedAt: string | null;
  enrollmentRequestId?: string;
  csrFingerprint?: string;
};
type Stored = {
  schemaVersion: 1;
  ca: { certificatePem: string; encryptedPrivateKey: string; createdAt: string };
  server: { certificatePem: string; encryptedPrivateKey: string; identities: string[]; createdAt: string };
  clients: ClientCertificateMetadata[];
};

export class CertificateLifecycleError extends Error {
  constructor(readonly code: "storage-unavailable" | "recovery-required" | "invalid-certificate" | "not-initialized", message: string) {
    super(message);
    this.name = "CertificateLifecycleError";
  }
}

export class SchedulerCertificateLifecycle {
  private stored?: Stored;
  private caPrivateKey?: CryptoKey;
  private writes: Promise<unknown> = Promise.resolve();
  private recovery: string | null = null;

  constructor(
    private readonly file: string,
    private readonly marker: string,
    private readonly storage: SecureStorage,
    private readonly options: { secureStorageAvailable: () => boolean; platform?: NodeJS.Platform; now?: () => number },
  ) {}

  private now() { return (this.options.now ?? Date.now)(); }

  private assertSecureStorage() {
    if ((this.options.platform ?? process.platform) !== "win32" || !this.options.secureStorageAvailable())
      throw new CertificateLifecycleError("storage-unavailable", "Windows protected certificate storage is unavailable.");
  }

  private async encryptPrivateKey(key: CryptoKey) {
    const raw = await webcrypto.subtle.exportKey("pkcs8", key);
    return this.storage.encryptString(pem("PRIVATE KEY", Buffer.from(raw))).toString("base64");
  }

  private decryptPrivateKey(value: string) {
    try {
      const decrypted = this.storage.decryptString(fromB64(value));
      const key = createPrivateKey(decrypted);
      const publicPem = createPublicKey(key).export({ type: "spki", format: "pem" }).toString();
      const publicDer = createPublicKey(key).export({ type: "spki", format: "der" }) as Buffer;
      return { decrypted, key, publicPem, publicDer };
    } catch {
      throw new CertificateLifecycleError("recovery-required", "Certificate private-key storage could not be decrypted.");
    }
  }

  private async importPrivateKey(value: string) {
    const { decrypted } = this.decryptPrivateKey(value);
    const der = createPrivateKey(decrypted).export({ type: "pkcs8", format: "der" });
    return webcrypto.subtle.importKey("pkcs8", der, algorithm, false, ["sign"]);
  }

  private async persist(value: Stored) {
    const payload = JSON.stringify(value);
    const temp = `${this.file}.${process.pid}.${createHash("sha1").update(String(this.now())).digest("hex")}.tmp`;
    await writeFile(temp, payload, { mode: 0o600, flag: "wx" });
    await rename(temp, this.file);
    this.stored = value;
  }

  async initialize(identities: string[]) {
    this.assertSecureStorage();
    try {
      const raw = await readFile(this.file, "utf8");
      let value: Stored;
      try { value = JSON.parse(raw) as Stored; }
      catch { throw new Error("Certificate metadata is corrupted."); }
      if (!this.validStored(value)) throw new Error("Certificate metadata is invalid.");
      const ca = new X509Certificate(value.ca.certificatePem);
      const server = new X509Certificate(value.server.certificatePem);
      const caKey = this.decryptPrivateKey(value.ca.encryptedPrivateKey);
      const serverKey = this.decryptPrivateKey(value.server.encryptedPrivateKey);
      const diagnostic = { caKeyMatches: caKey.publicDer.equals(createPublicKey(ca.publicKey.toString("pem")).export({ type: "spki", format: "der" }) as Buffer), serverKeyMatches: serverKey.publicDer.equals(createPublicKey(server.publicKey.toString("pem")).export({ type: "spki", format: "der" }) as Buffer),
        caIsCa: ca.extensions.find(item => item instanceof BasicConstraintsExtension)?.ca, caValid: ca.notAfter.getTime() > this.now(),
        serverSigned: await server.verify({ publicKey: ca.publicKey }) };
      if (!diagnostic.caKeyMatches || !diagnostic.serverKeyMatches || !diagnostic.caIsCa || !diagnostic.caValid || !diagnostic.serverSigned) throw new Error("Certificate and private-key material do not match or are invalid.");
      for (const client of value.clients) {
        const cert = new X509Certificate(client.certificatePem);
        const constraints = cert.extensions.find(item => item instanceof BasicConstraintsExtension);
        const keyUsage = cert.extensions.find(item => item instanceof KeyUsagesExtension);
        const extendedUsage = cert.extensions.find(item => item instanceof ExtendedKeyUsageExtension);
        if (fp(client.certificatePem) !== client.fingerprint || cert.serialNumber !== client.serialNumber ||
            cert.issuer !== ca.subject || !(await cert.verify({ publicKey: ca.publicKey })) || !constraints || constraints.ca ||
            !keyUsage || (keyUsage.usages & KeyUsageFlags.digitalSignature) === 0 ||
            !extendedUsage?.usages.includes(ExtendedKeyUsage.clientAuth) || cert.notBefore.toISOString() !== client.notBefore ||
            cert.notAfter.toISOString() !== client.notAfter ||
            client.enrollmentRequestId !== undefined && cert.subject !== `CN=${client.deviceId}`)
          throw new Error("Stored Client certificate metadata is invalid.");
      }
      this.stored = value;
      this.caPrivateKey = await this.importPrivateKey(value.ca.encryptedPrivateKey);
      if (this.needsServerRenewal(value, identities)) await this.renewServerCertificate(identities);
      await writeFile(this.marker, "initialized\n", { mode: 0o600 }).catch(error => {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      });
      return this.status();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        this.recovery = "Stored certificate material is missing, damaged, or cannot be decrypted. Existing data was preserved.";
        throw new CertificateLifecycleError("recovery-required", this.recovery);
      }
      try { await readFile(this.marker); }
      catch (markerError) {
        if ((markerError as NodeJS.ErrnoException).code === "ENOENT") return this.createAuthority(identities);
        this.recovery = "Certificate recovery state could not be read.";
        throw new CertificateLifecycleError("recovery-required", this.recovery);
      }
      this.recovery = "Certificate storage is missing after initialization. The existing trust authority was not replaced.";
      throw new CertificateLifecycleError("recovery-required", this.recovery);
    }
  }

  private validStored(value: Stored) {
    return value?.schemaVersion === 1 && typeof value.ca?.certificatePem === "string" &&
      typeof value.ca?.encryptedPrivateKey === "string" && typeof value.server?.certificatePem === "string" &&
      typeof value.server?.encryptedPrivateKey === "string" && Array.isArray(value.server?.identities) &&
      Array.isArray(value.clients) && value.clients.every(client => safeId(client.deviceId) && /^[a-f0-9]{64}$/.test(client.fingerprint) &&
        typeof client.serialNumber === "string" && ["pending", "active", "revoked", "superseded"].includes(client.status) &&
        (client.enrollmentRequestId === undefined || /^[a-f0-9]{32}$/.test(client.enrollmentRequestId)) &&
        (client.csrFingerprint === undefined || /^[a-f0-9]{64}$/.test(client.csrFingerprint)) &&
        ((client.enrollmentRequestId === undefined) === (client.csrFingerprint === undefined)));
  }

  private async createAuthority(identities: string[]) {
    const created = nowDate(this.now());
    const caKeys = await webcrypto.subtle.generateKey(algorithm, true, ["sign", "verify"]);
    const ca = await X509CertificateGenerator.createSelfSigned({
      name: "CN=TWC Spotify Scheduler Local CA",
      keys: caKeys,
      notBefore: new Date(created.getTime() - 60_000),
      notAfter: new Date(created.getTime() + CA_VALIDITY_MS),
      signingAlgorithm: algorithm,
      extensions: [new BasicConstraintsExtension(true, 0, true), new KeyUsagesExtension(KeyUsageFlags.keyCertSign | KeyUsageFlags.cRLSign, true)],
    });
    const caKeyEncrypted = await this.encryptPrivateKey(caKeys.privateKey);
    this.caPrivateKey = caKeys.privateKey;
    this.stored = { schemaVersion: 1, ca: { certificatePem: ca.toString("pem"), encryptedPrivateKey: caKeyEncrypted, createdAt: created.toISOString() },
      server: { certificatePem: "", encryptedPrivateKey: "", identities: [], createdAt: "" }, clients: [] };
    await this.renewServerCertificate(identities);
    await writeFile(this.marker, "initialized\n", { mode: 0o600, flag: "wx" });
    return this.status();
  }

  private async renewServerCertificate(identities: string[]) {
    if (!this.stored || !this.caPrivateKey) throw new CertificateLifecycleError("not-initialized", "Certificate authority is not initialized.");
    const names = [...new Set(identities.filter(value => typeof value === "string" && value.length > 0))];
    if (!names.length) throw new CertificateLifecycleError("invalid-certificate", "At least one Scheduler network identity is required.");
    const created = nowDate(this.now());
    const keys = await webcrypto.subtle.generateKey(algorithm, true, ["sign", "verify"]);
    const ca = new X509Certificate(this.stored.ca.certificatePem);
    const cert = await X509CertificateGenerator.create({
      subject: "CN=TWC Spotify Scheduler",
      issuer: ca.subjectName,
      publicKey: keys.publicKey,
      signingKey: this.caPrivateKey,
      signingAlgorithm: algorithm,
      notBefore: new Date(created.getTime() - 60_000),
      notAfter: new Date(created.getTime() + LEAF_VALIDITY_MS),
      extensions: [new BasicConstraintsExtension(false), new KeyUsagesExtension(KeyUsageFlags.digitalSignature),
        new ExtendedKeyUsageExtension([ExtendedKeyUsage.serverAuth]),
        new SubjectAlternativeNameExtension(names.map(value => value.includes(":") ? { type: "dns" as const, value } :
          /^\d{1,3}(?:\.\d{1,3}){3}$/.test(value) ? { type: "ip" as const, value } : { type: "dns" as const, value }))],
    });
    if (!(await cert.verify({ publicKey: ca.publicKey })) || cert.notAfter <= created) throw new CertificateLifecycleError("invalid-certificate", "Generated Scheduler certificate failed validation.");
    this.stored = { ...this.stored, server: { certificatePem: cert.toString("pem"), encryptedPrivateKey: await this.encryptPrivateKey(keys.privateKey), identities: names, createdAt: created.toISOString() } };
    await this.persist(this.stored);
  }

  private needsServerRenewal(value: Stored, identities: string[]) {
    const server = new X509Certificate(value.server.certificatePem);
    const current = [...new Set(identities)].sort();
    return server.notAfter.getTime() - this.now() <= RENEW_BEFORE_MS ||
      current.join("\n") !== [...value.server.identities].sort().join("\n");
  }

  private async mutate(change: (value: Stored) => Promise<Stored> | Stored) {
    const work = this.writes.then(async () => {
      if (!this.stored || this.recovery) throw new CertificateLifecycleError("recovery-required", this.recovery || "Certificate lifecycle is not initialized.");
      const next = await change(structuredClone(this.stored));
      await this.persist(next);
    });
    this.writes = work.then(() => undefined, () => undefined);
    await work;
  }

  async issueClientCertificate(deviceId: string, csrPem: string) {
    if (!safeId(deviceId)) throw new CertificateLifecycleError("invalid-certificate", "Invalid Client device identity.");
    const issued: { value?: ClientCertificateMetadata } = {};
    await this.mutate(async value => {
      if (!this.caPrivateKey) throw new CertificateLifecycleError("not-initialized", "Certificate authority is not initialized.");
      let csr: Pkcs10CertificateRequest;
      try { csr = new Pkcs10CertificateRequest(csrPem); }
      catch { throw new CertificateLifecycleError("invalid-certificate", "Client certificate request is invalid."); }
      if (!(await csr.verify()) || csr.subject.length > 256) throw new CertificateLifecycleError("invalid-certificate", "Client certificate request signature is invalid.");
      const created = nowDate(this.now());
      const ca = new X509Certificate(value.ca.certificatePem);
      const cert = await X509CertificateGenerator.create({
        subject: `CN=TWC Spotify Client ${deviceId.slice(0, 12)}`,
        issuer: ca.subjectName,
        publicKey: csr.publicKey,
        signingKey: this.caPrivateKey,
        signingAlgorithm: algorithm,
        notBefore: new Date(created.getTime() - 60_000),
        notAfter: new Date(created.getTime() + CLIENT_VALIDITY_MS),
        extensions: [new BasicConstraintsExtension(false), new KeyUsagesExtension(KeyUsageFlags.digitalSignature), new ExtendedKeyUsageExtension([ExtendedKeyUsage.clientAuth])],
      });
      if (!(await cert.verify({ publicKey: ca.publicKey })) || cert.notAfter <= created) throw new CertificateLifecycleError("invalid-certificate", "Issued Client certificate failed validation.");
      const metadata: ClientCertificateMetadata = { deviceId, certificatePem: cert.toString("pem"), fingerprint: fp(cert.toString("pem")), serialNumber: cert.serialNumber,
        notBefore: cert.notBefore.toISOString(), notAfter: cert.notAfter.toISOString(), status: "pending", createdAt: created.toISOString(), lastRenewalAt: null, revokedAt: null };
      issued.value = metadata;
      value.clients.push(metadata);
      return value;
    });
    const metadata = issued.value;
    if (!metadata) throw new CertificateLifecycleError("invalid-certificate", "Client certificate issuance did not complete.");
    return { ...metadata };
  }

  async issueClientCertificateWithPem(deviceId: string, csrPem: string) {
    return this.issueClientCertificate(deviceId, csrPem);
  }

  async issueEnrollmentClientCertificate(requestId: string, deviceId: string, csrPem: string) {
    if (!/^[a-f0-9]{32}$/.test(requestId) || !safeId(deviceId))
      throw new CertificateLifecycleError("invalid-certificate", "Enrollment certificate identity is invalid.");
    const csrFingerprint = createHash("sha256").update(Buffer.from(csrPem)).digest("hex");
    const issued: { value?: ClientCertificateMetadata } = {};
    await this.mutate(async value => {
      if (!this.caPrivateKey) throw new CertificateLifecycleError("not-initialized", "Certificate authority is not initialized.");
      const prior = value.clients.find(item => item.enrollmentRequestId === requestId);
      if (prior) {
        if (prior.deviceId !== deviceId || prior.csrFingerprint !== csrFingerprint || !["pending", "active"].includes(prior.status))
          throw new CertificateLifecycleError("invalid-certificate", "Enrollment request conflicts with previously issued certificate state.");
        issued.value = prior;
        return value;
      }
      let csr: Pkcs10CertificateRequest;
      try { csr = new Pkcs10CertificateRequest(csrPem); }
      catch { throw new CertificateLifecycleError("invalid-certificate", "Client certificate request is invalid."); }
      const keyAlgorithm = csr.publicKey.algorithm as Algorithm & { namedCurve?: string };
      if (!(await csr.verify()) || csr.subject.length > 256 || keyAlgorithm.name !== "ECDSA" || keyAlgorithm.namedCurve !== "P-256")
        throw new CertificateLifecycleError("invalid-certificate", "Client certificate request signature or key type is invalid.");
      const created = nowDate(this.now());
      const ca = new X509Certificate(value.ca.certificatePem);
      const cert = await X509CertificateGenerator.create({
        subject: `CN=${deviceId}`,
        issuer: ca.subjectName,
        publicKey: csr.publicKey,
        signingKey: this.caPrivateKey,
        signingAlgorithm: algorithm,
        notBefore: new Date(created.getTime() - 60_000),
        notAfter: new Date(created.getTime() + CLIENT_VALIDITY_MS),
        extensions: [new BasicConstraintsExtension(false, undefined, true),
          new KeyUsagesExtension(KeyUsageFlags.digitalSignature, true),
          new ExtendedKeyUsageExtension([ExtendedKeyUsage.clientAuth], true)],
      });
      const certificatePem = cert.toString("pem");
      if (!(await cert.verify({ publicKey: ca.publicKey })) || cert.notAfter <= created || cert.subject !== `CN=${deviceId}`)
        throw new CertificateLifecycleError("invalid-certificate", "Issued Client certificate failed validation.");
      const metadata: ClientCertificateMetadata = { deviceId, fingerprint: fp(certificatePem), certificatePem,
        serialNumber: cert.serialNumber, notBefore: cert.notBefore.toISOString(), notAfter: cert.notAfter.toISOString(),
        status: "pending", createdAt: created.toISOString(), lastRenewalAt: null, revokedAt: null, enrollmentRequestId: requestId, csrFingerprint };
      issued.value = metadata;
      value.clients.push(metadata);
      return value;
    });
    if (!issued.value) throw new CertificateLifecycleError("invalid-certificate", "Enrollment certificate issuance did not complete.");
    return { ...issued.value };
  }

  enrollmentCertificate(requestId: string, fingerprint: string) {
    const client = this.stored?.clients.find(item => item.enrollmentRequestId === requestId && item.fingerprint === fingerprint &&
      ["pending", "active"].includes(item.status));
    if (!client || !this.stored) throw new CertificateLifecycleError("invalid-certificate", "Enrollment certificate is unavailable.");
    return { ...client, caCertificatePem: this.stored.ca.certificatePem };
  }

  enrollmentMetadata(requestId: string) {
    const client = this.stored?.clients.find(item => item.enrollmentRequestId === requestId);
    if (!client) return null;
    const { certificatePem: _certificatePem, ...metadata } = client;
    return { ...metadata };
  }

  async renewClientCertificate(deviceId: string, csrPem: string) {
    const previous = this.stored?.clients.filter(item => item.deviceId === deviceId && item.status === "active").at(-1);
    if (!previous) throw new CertificateLifecycleError("invalid-certificate", "No active Client certificate exists for this device.");
    return this.issueClientCertificateWithPem(deviceId, csrPem);
  }

  async renewalCsrMatchesActiveCertificate(deviceId: string, csrPem: string) {
    if (!safeId(deviceId) || !this.stored || this.recovery) return false;
    const active = this.stored.clients.filter(item => item.deviceId === deviceId && item.status === "active" && Date.parse(item.notAfter) > this.now()).at(-1);
    if (!active) return false;
    return this.csrMatchesCertificate(csrPem, active.certificatePem);
  }

  async restorationCsrMatchesRevokedCertificate(deviceId: string, csrPem: string, fingerprint: string) {
    const previous = this.stored?.clients.find(item => item.deviceId === deviceId && item.fingerprint === fingerprint && item.status === "revoked");
    return !!previous && !this.recovery && this.csrMatchesCertificate(csrPem, previous.certificatePem);
  }

  private async csrMatchesCertificate(csrPem: string, certificatePem: string) {
    try {
      const csr = new Pkcs10CertificateRequest(csrPem);
      const keyAlgorithm = csr.publicKey.algorithm as Algorithm & { namedCurve?: string };
      if (!(await csr.verify()) || keyAlgorithm.name !== "ECDSA" || keyAlgorithm.namedCurve !== "P-256") return false;
      const csrKey = createPublicKey(csr.publicKey.toString("pem")).export({ type: "spki", format: "der" }) as Buffer;
      const activeKey = createPublicKey(new X509Certificate(certificatePem).publicKey.toString("pem")).export({ type: "spki", format: "der" }) as Buffer;
      return csrKey.equals(activeKey);
    } catch { return false; }
  }

  async activateClientCertificate(deviceId: string, fingerprint: string) {
    if (!safeId(deviceId) || !/^[a-f0-9]{64}$/.test(fingerprint)) throw new CertificateLifecycleError("invalid-certificate", "Invalid Client certificate identity.");
    await this.mutate(value => {
      const candidate = value.clients.find(item => item.deviceId === deviceId && item.fingerprint === fingerprint && ["pending", "active"].includes(item.status));
      if (!candidate || Date.parse(candidate.notBefore) > this.now() || Date.parse(candidate.notAfter) <= this.now())
        throw new CertificateLifecycleError("invalid-certificate", "Pending Client certificate is missing or outside its validity period.");
      if (candidate.status === "active") return value;
      const hadActive = value.clients.some(previous => previous.deviceId === deviceId && previous.status === "active");
      for (const previous of value.clients) if (previous.deviceId === deviceId && previous.status === "active") previous.status = "superseded";
      candidate.status = "active";
      if (hadActive) candidate.lastRenewalAt = nowDate(this.now()).toISOString();
      return value;
    });
  }

  async revokeClientCertificate(deviceId: string, fingerprint: string) {
    if (!safeId(deviceId) || !/^[a-f0-9]{64}$/.test(fingerprint)) throw new CertificateLifecycleError("invalid-certificate", "Invalid Client certificate identity.");
    await this.mutate(value => {
      const record = value.clients.find(item => item.deviceId === deviceId && item.fingerprint === fingerprint);
      if (!record) throw new CertificateLifecycleError("invalid-certificate", "Client certificate was not found.");
      if (record.status !== "revoked") { record.status = "revoked"; record.revokedAt = nowDate(this.now()).toISOString(); }
      return value;
    });
  }

  certificateMetadata(deviceId?: string) {
    if (!this.stored) return [];
    return this.stored.clients.filter(item => !deviceId || item.deviceId === deviceId).map(({ certificatePem: _certificatePem, ...metadata }) => ({ ...metadata }));
  }

  activeClientCertificate(fingerprint: string) {
    if (!/^[a-f0-9]{64}$/.test(fingerprint)) return null;
    const item = this.stored?.clients.find(client => client.fingerprint === fingerprint && client.status === "active" &&
      Date.parse(client.notBefore) <= this.now() && Date.parse(client.notAfter) > this.now());
    return item ? { deviceId: item.deviceId, fingerprint: item.fingerprint, serialNumber: item.serialNumber } : null;
  }

  async serverTlsMaterial(): Promise<{ key: string; cert: string; ca: string }> {
    if (!this.stored || this.recovery) throw new CertificateLifecycleError("recovery-required", this.recovery || "Scheduler certificate storage is unavailable.");
    const key = this.decryptPrivateKey(this.stored.server.encryptedPrivateKey).decrypted;
    return { key, cert: this.stored.server.certificatePem, ca: this.stored.ca.certificatePem };
  }

  isRevoked(deviceId: string, fingerprint: string) {
    return !!this.stored?.clients.some(item => item.deviceId === deviceId && item.fingerprint === fingerprint && item.status === "revoked");
  }

  isActive(deviceId: string, fingerprint: string) {
    const record = this.stored?.clients.find(item => item.deviceId === deviceId && item.fingerprint === fingerprint && item.status === "active");
    return !!record && Date.parse(record.notBefore) <= this.now() && Date.parse(record.notAfter) > this.now();
  }

  renewalDue(deviceId: string, fingerprint: string) {
    const record = this.stored?.clients.find(item => item.deviceId === deviceId && item.fingerprint === fingerprint && item.status === "active");
    return !!record && Date.parse(record.notAfter) - this.now() <= RENEW_BEFORE_MS;
  }

  status() {
    return { ready: !!this.stored && !this.recovery, recoveryRequired: !!this.recovery, message: this.recovery,
      caCertificatePem: this.stored?.ca.certificatePem || null, serverCertificatePem: this.stored?.server.certificatePem || null,
      serverIdentities: [...(this.stored?.server.identities || [])], clients: this.certificateMetadata() };
  }
}

export function certificateFingerprint(certificatePem: string) { return fp(certificatePem); }
