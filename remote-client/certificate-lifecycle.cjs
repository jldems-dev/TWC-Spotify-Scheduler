require("reflect-metadata");
const crypto = require("node:crypto");
const fs = require("node:fs/promises");
const path = require("node:path");
const {
  BasicConstraintsExtension,
  ExtendedKeyUsage,
  ExtendedKeyUsageExtension,
  KeyUsageFlags,
  KeyUsagesExtension,
  Pkcs10CertificateRequestGenerator,
  X509Certificate,
} = require("@peculiar/x509");

const algorithm = { name: "ECDSA", namedCurve: "P-256", hash: "SHA-256" };
const sha256 = value => crypto.createHash("sha256").update(value).digest("hex");
const fingerprint = pem => sha256(Buffer.from(new X509Certificate(pem).rawData));
const pem = (label, value) => `-----BEGIN ${label}-----\n${Buffer.from(value).toString("base64").match(/.{1,64}/g)?.join("\n")}\n-----END ${label}-----\n`;
const toDer = value => Buffer.from(value.replace(/-----[^-]+-----/g, "").replace(/\s/g, ""), "base64");

class CertificateLifecycleError extends Error {
  constructor(code, message) { super(message); this.name = "CertificateLifecycleError"; this.code = code; }
}

class ClientCertificateLifecycle {
  constructor(file, storage, options = {}) {
    this.file = file;
    this.marker = options.marker || file.replace(/\.json$/i, ".initialized");
    this.storage = storage;
    this.platform = options.platform || process.platform;
    this.now = options.now || Date.now;
    this.record = null;
    this.recovery = null;
  }

  async secureStorageAvailable() {
    if (this.platform !== "win32") return false;
    try { return await this.storage.isAsyncEncryptionAvailable(); } catch { return false; }
  }

  async encrypt(value) {
    if (!await this.secureStorageAvailable()) throw new CertificateLifecycleError("storage-unavailable", "Windows protected certificate storage is unavailable.");
    return (await this.storage.encryptStringAsync(value)).toString("base64");
  }

  async decrypt(value) {
    if (!await this.secureStorageAvailable())
      throw new CertificateLifecycleError("storage-unavailable", "Windows protected certificate storage is unavailable.");
    try {
      const result = await this.storage.decryptStringAsync(Buffer.from(value, "base64"));
      return result.result;
    } catch {
      throw new CertificateLifecycleError("recovery-required", "Client certificate private-key storage could not be decrypted.");
    }
  }

  async persist(record) {
    const temp = `${this.file}.${process.pid}.${crypto.randomBytes(8).toString("hex")}.tmp`;
    await fs.mkdir(path.dirname(this.file), { recursive: true });
    await fs.writeFile(temp, JSON.stringify(record), { mode: 0o600, flag: "wx" });
    await fs.rename(temp, this.file);
    this.record = record;
  }

  async clearCredentialsForConfirmedForget() {
    this.record = null;
    await fs.rm(this.file, { force: true });
    await fs.rm(this.marker, { force: true });
  }

  async createNewDeviceIdentityRetainingTrust(caPem, caFingerprint, deviceId = crypto.randomBytes(32).toString("hex")) {
    this.validateTrustCertificate(caPem, caFingerprint);
    if (typeof deviceId !== "string" || !/^[a-f0-9]{64}$/.test(deviceId)) throw new CertificateLifecycleError("invalid-certificate", "Replacement Device ID is invalid.");
    if (!await this.secureStorageAvailable()) throw new CertificateLifecycleError("storage-unavailable", "Windows protected certificate storage is unavailable.");
    const keys = await crypto.webcrypto.subtle.generateKey(algorithm, true, ["sign", "verify"]);
    const privateKey = await crypto.webcrypto.subtle.exportKey("pkcs8", keys.privateKey);
    const publicKey = await crypto.webcrypto.subtle.exportKey("spki", keys.publicKey);
    const record = { schemaVersion: 2, deviceId,
      encryptedPrivateKey: await this.encrypt(pem("PRIVATE KEY", privateKey)), publicKeyPem: pem("PUBLIC KEY", publicKey),
      trustCertificatePem: caPem, trustFingerprint: caFingerprint, certificatePem: null,
      createdAt: new Date(this.now()).toISOString(), lastRenewalAt: null };
    await this.persist(record);
    await fs.writeFile(this.marker, "initialized\n", { mode: 0o600 });
    return this.status();
  }

  async initialize(preferredDeviceId = null, { allowCreate = true } = {}) {
    if (preferredDeviceId !== null && (typeof preferredDeviceId !== "string" || !/^[a-f0-9]{64}$/.test(preferredDeviceId)))
      throw new CertificateLifecycleError("invalid-certificate", "Saved stable Device ID is invalid.");
    if (!await this.secureStorageAvailable()) {
      this.recovery = "Windows protected certificate storage is unavailable.";
      throw new CertificateLifecycleError("storage-unavailable", this.recovery);
    }
    try {
      const record = JSON.parse(await fs.readFile(this.file, "utf8"));
      if (![1, 2].includes(record?.schemaVersion) || typeof record.encryptedPrivateKey !== "string" || typeof record.publicKeyPem !== "string" ||
          (record.schemaVersion === 2 && record.deviceId !== null && (typeof record.deviceId !== "string" || !/^[a-f0-9]{64}$/.test(record.deviceId))))
        throw new Error("invalid metadata");
      const privateKeyPem = await this.decrypt(record.encryptedPrivateKey);
      const privateKey = crypto.createPrivateKey(privateKeyPem);
      const publicKeyPem = crypto.createPublicKey(privateKey).export({ type: "spki", format: "pem" }).toString();
      if (publicKeyPem !== record.publicKeyPem) throw new Error("key mismatch");
      if (record.trustCertificatePem) this.validateTrustCertificate(record.trustCertificatePem, record.trustFingerprint);
      if (record.certificatePem) await this.validateClientCertificate(record.certificatePem, record.trustCertificatePem, publicKeyPem);
      if (record.pendingEnrollmentCertificate) {
        const pending = record.pendingEnrollmentCertificate;
        if (typeof pending.requestId !== "string" || !/^[a-f0-9]{32}$/.test(pending.requestId) ||
            typeof pending.fingerprint !== "string" || fingerprint(pending.certificatePem) !== pending.fingerprint ||
            pending.deviceId !== record.deviceId) throw new Error("Invalid pending enrollment certificate metadata");
        await this.validateClientCertificate(pending.certificatePem, record.trustCertificatePem, publicKeyPem, pending.deviceId);
      }
      const savedDeviceId = typeof record.deviceId === "string" ? record.deviceId : null;
      if (preferredDeviceId && savedDeviceId && preferredDeviceId !== savedDeviceId)
        throw new CertificateLifecycleError("recovery-required", "Saved pairing identity does not match the Client's stable Device ID.");
      this.record = { ...record, schemaVersion: 2, deviceId: savedDeviceId };
      this.recovery = null;
      return this.status();
    } catch (error) {
      if (error?.code === "ENOENT") {
        try { await fs.access(this.marker); }
        catch (markerError) {
          if (markerError?.code === "ENOENT" && allowCreate) return this.createIdentity(preferredDeviceId);
        }
        this.recovery = allowCreate ? "Client certificate storage is missing after initialization. The existing identity was not replaced."
          : "Protected Client identity is missing while pairing or enrollment state requires recovery. Existing data was preserved.";
        throw new CertificateLifecycleError("recovery-required", this.recovery);
      }
      if (error instanceof CertificateLifecycleError) {
        this.recovery = error.message;
        throw error;
      }
      this.recovery = "Stored Client certificate material is damaged or cannot be decrypted. Existing data was preserved.";
      throw new CertificateLifecycleError("recovery-required", this.recovery);
    }
  }

  async createIdentity(deviceId = null) {
    if (deviceId !== null && (typeof deviceId !== "string" || !/^[a-f0-9]{64}$/.test(deviceId)))
      throw new CertificateLifecycleError("invalid-certificate", "Saved stable Device ID is invalid.");
    const keys = await crypto.webcrypto.subtle.generateKey(algorithm, true, ["sign", "verify"]);
    const privateKey = await crypto.webcrypto.subtle.exportKey("pkcs8", keys.privateKey);
    const publicKey = await crypto.webcrypto.subtle.exportKey("spki", keys.publicKey);
    const record = {
      schemaVersion: 2,
      deviceId: deviceId || crypto.randomBytes(32).toString("hex"),
      encryptedPrivateKey: await this.encrypt(pem("PRIVATE KEY", privateKey)),
      publicKeyPem: pem("PUBLIC KEY", publicKey),
      trustCertificatePem: null,
      trustFingerprint: null,
      certificatePem: null,
      createdAt: new Date(this.now()).toISOString(),
      lastRenewalAt: null,
    };
    await this.persist(record);
    await fs.writeFile(this.marker, "initialized\n", { mode: 0o600, flag: "wx" });
    return this.status();
  }

  async clientKeyPair() {
    if (!this.record) throw new CertificateLifecycleError("not-initialized", "Client certificate identity is not initialized.");
    const privatePem = await this.decrypt(this.record.encryptedPrivateKey);
    const privateKey = await crypto.webcrypto.subtle.importKey("pkcs8", toDer(privatePem), algorithm, false, ["sign"]);
    const publicKey = await crypto.webcrypto.subtle.importKey("spki", toDer(this.record.publicKeyPem), algorithm, true, ["verify"]);
    return { privateKey, publicKey };
  }

  async signEnrollmentProof(message) {
    if (!this.record) throw new CertificateLifecycleError("not-initialized", "Client certificate identity is not initialized.");
    const privatePem = await this.decrypt(this.record.encryptedPrivateKey);
    return crypto.sign("sha256", Buffer.from(message), crypto.createPrivateKey(privatePem)).toString("base64url");
  }

  trustCertificateForConnection() {
    if (!this.record?.trustCertificatePem || !this.record.trustFingerprint || fingerprint(this.record.trustCertificatePem) !== this.record.trustFingerprint)
      throw new CertificateLifecycleError("invalid-certificate", "Independently verified Scheduler trust is unavailable.");
    return this.record.trustCertificatePem;
  }

  async createCsr(clientName = "TWC Spotify Client") {
    if (!this.record) throw new CertificateLifecycleError("not-initialized", "Client certificate identity is not initialized.");
    const keys = await this.clientKeyPair();
    const request = await Pkcs10CertificateRequestGenerator.create({
      name: `CN=${String(clientName).replace(/[^A-Za-z0-9 ._-]/g, "").slice(0, 64) || "TWC Spotify Client"}`,
      keys,
      signingAlgorithm: algorithm,
      extensions: [new KeyUsagesExtension(KeyUsageFlags.digitalSignature)],
    });
    return request.toString("pem");
  }

  validateTrustCertificate(caPem, expectedFingerprint) {
    let ca;
    try { ca = new X509Certificate(caPem); } catch { throw new CertificateLifecycleError("invalid-certificate", "Scheduler trust certificate is invalid."); }
    if (!ca.extensions.find(item => item instanceof BasicConstraintsExtension)?.ca || ca.notAfter.getTime() <= this.now() ||
        typeof expectedFingerprint !== "string" || fingerprint(caPem) !== expectedFingerprint)
      throw new CertificateLifecycleError("invalid-certificate", "Scheduler trust certificate identity or validity check failed.");
    return ca;
  }

  async validateClientCertificate(certPem, caPem, expectedPublicKeyPem = this.record?.publicKeyPem, expectedDeviceId) {
    if (!caPem) throw new CertificateLifecycleError("invalid-certificate", "Scheduler trust identity has not been established.");
    const cert = new X509Certificate(certPem);
    const ca = new X509Certificate(caPem);
    const publicKeyPem = cert.publicKey.toString("pem");
    const eku = cert.extensions.find(item => item instanceof ExtendedKeyUsageExtension);
    const constraints = cert.extensions.find(item => item instanceof BasicConstraintsExtension);
    const keyUsage = cert.extensions.find(item => item instanceof KeyUsagesExtension);
    const certPublicDer = crypto.createPublicKey(publicKeyPem).export({ type: "spki", format: "der" });
    const expectedPublicDer = crypto.createPublicKey(expectedPublicKeyPem).export({ type: "spki", format: "der" });
    const checks = { key: certPublicDer.equals(expectedPublicDer), issuer: cert.issuer === ca.subject,
      signature: await cert.verify({ publicKey: ca.publicKey }), before: cert.notBefore.getTime() <= this.now(),
      after: cert.notAfter.getTime() > this.now(), clientAuth: !!eku?.usages.includes(ExtendedKeyUsage.clientAuth),
      constraints: !!constraints && constraints.ca === false,
      keyUsage: !!keyUsage && (keyUsage.usages & KeyUsageFlags.digitalSignature) !== 0,
      device: !expectedDeviceId || cert.subject === `CN=${expectedDeviceId}` };
    if (!checks.key || !checks.issuer || !checks.signature || !checks.before || !checks.after || !checks.clientAuth ||
        !checks.constraints || !checks.keyUsage || !checks.device)
      throw new CertificateLifecycleError("invalid-certificate", "Client certificate signature, key, purpose, or validity check failed.");
    return cert;
  }

  async prepareEnrollmentCertificate(certPem, caPem, deviceId, requestId, expectedFingerprint) {
    if (!this.record || !/^[a-f0-9]{64}$/.test(deviceId) || this.record.deviceId !== deviceId || !/^[a-f0-9]{32}$/.test(requestId))
      throw new CertificateLifecycleError("invalid-certificate", "Enrollment certificate does not match the saved Client identity.");
    if (!this.record.trustFingerprint || this.record.trustFingerprint !== fingerprint(caPem) || this.record.trustCertificatePem !== caPem)
      throw new CertificateLifecycleError("invalid-certificate", "Enrollment certificate does not match the independently pinned Scheduler CA.");
    const actualFingerprint = fingerprint(certPem);
    if (actualFingerprint !== expectedFingerprint) throw new CertificateLifecycleError("invalid-certificate", "Scheduler returned an unexpected Client certificate fingerprint.");
    await this.validateClientCertificate(certPem, caPem, this.record.publicKeyPem, deviceId);
    if (this.record.certificatePem && fingerprint(this.record.certificatePem) === actualFingerprint) return this.status();
    const previous = this.record.pendingEnrollmentCertificate;
    if (previous && (previous.requestId !== requestId || previous.fingerprint !== actualFingerprint))
      throw new CertificateLifecycleError("invalid-certificate", "A different Client certificate activation is already pending.");
    await this.persist({ ...this.record, pendingEnrollmentCertificate: { requestId, deviceId, fingerprint: actualFingerprint, certificatePem: certPem } });
    return this.status();
  }

  async activateEnrollmentCertificate(requestId, certificateFingerprint, deviceId) {
    if (!this.record) throw new CertificateLifecycleError("not-initialized", "Client certificate identity is not initialized.");
    if (this.record.certificatePem && fingerprint(this.record.certificatePem) === certificateFingerprint && !this.record.pendingEnrollmentCertificate)
      return this.status();
    const pending = this.record.pendingEnrollmentCertificate;
    if (!pending || pending.requestId !== requestId || pending.deviceId !== deviceId || pending.fingerprint !== certificateFingerprint)
      throw new CertificateLifecycleError("invalid-certificate", "No matching locally validated pending certificate exists.");
    await this.validateClientCertificate(pending.certificatePem, this.record.trustCertificatePem, this.record.publicKeyPem, deviceId);
    const previous = !!this.record.certificatePem;
    const { pendingEnrollmentCertificate: _pending, ...record } = this.record;
    await this.persist({ ...record, certificatePem: pending.certificatePem,
      lastRenewalAt: previous ? new Date(this.now()).toISOString() : this.record.lastRenewalAt || null });
    return this.status();
  }

  async setTrustIdentity(caPem, expectedFingerprint) {
    if (!this.record) throw new CertificateLifecycleError("not-initialized", "Client certificate identity is not initialized.");
    this.validateTrustCertificate(caPem, expectedFingerprint);
    if (this.record.trustFingerprint && this.record.trustFingerprint !== expectedFingerprint)
      throw new CertificateLifecycleError("invalid-certificate", "A different Scheduler trust identity is already saved.");
    await this.persist({ ...this.record, trustCertificatePem: caPem, trustFingerprint: expectedFingerprint });
    return this.status();
  }

  async installCertificate(certPem, caPem, deviceId) {
    if (!this.record) throw new CertificateLifecycleError("not-initialized", "Client certificate identity is not initialized.");
    if (!this.record.trustFingerprint || !this.record.trustCertificatePem)
      throw new CertificateLifecycleError("invalid-certificate", "Import and verify Scheduler trust information before installing a Client certificate.");
    const expectedFingerprint = fingerprint(caPem);
    if (this.record.trustFingerprint && this.record.trustFingerprint !== expectedFingerprint)
      throw new CertificateLifecycleError("invalid-certificate", "A different Scheduler trust identity is already saved.");
    if (typeof deviceId !== "string" || !/^[a-f0-9]{64}$/.test(deviceId) || this.record.deviceId !== deviceId)
      throw new CertificateLifecycleError("invalid-certificate", "Client device identity is invalid.");
    this.validateTrustCertificate(caPem, expectedFingerprint);
    await this.validateClientCertificate(certPem, caPem, this.record.publicKeyPem);
    const previous = !!this.record.certificatePem;
    await this.persist({ ...this.record, trustCertificatePem: caPem, trustFingerprint: expectedFingerprint,
      certificatePem: certPem, deviceId,
      lastRenewalAt: previous ? new Date(this.now()).toISOString() : null });
    return this.status();
  }

  async ensureDeviceId(deviceId) {
    if (!this.record) throw new CertificateLifecycleError("not-initialized", "Client certificate identity is not initialized.");
    if (typeof deviceId !== "string" || !/^[a-f0-9]{64}$/.test(deviceId)) throw new CertificateLifecycleError("invalid-certificate", "Client device identity is invalid.");
    if (this.record.deviceId && this.record.deviceId !== deviceId) throw new CertificateLifecycleError("invalid-certificate", "Saved pairing identity does not match the Client's stable Device ID.");
    if (!this.record.deviceId) await this.persist({ ...this.record, schemaVersion: 2, deviceId });
    return this.status();
  }

  async renewalDue() {
    if (!this.record?.certificatePem) return false;
    const cert = new X509Certificate(this.record.certificatePem);
    return cert.notAfter.getTime() - this.now() <= 30 * 24 * 60 * 60 * 1000;
  }

  async validateSaved() {
    if (!this.record) return false;
    const privatePem = await this.decrypt(this.record.encryptedPrivateKey);
    return crypto.createPublicKey(crypto.createPrivateKey(privatePem)).export({ type: "spki", format: "pem" }).toString() === this.record.publicKeyPem;
  }

  async transportCredentials(expectedHost) {
    if (!this.record || this.recovery || !this.record.certificatePem || !this.record.deviceId || !this.record.trustCertificatePem)
      throw new CertificateLifecycleError("certificate-unavailable", "An enrolled Client certificate and pinned Scheduler CA are required.");
    if (typeof expectedHost !== "string" || !/^(?:\d{1,3}\.){3}\d{1,3}$/.test(expectedHost))
      throw new CertificateLifecycleError("invalid-certificate", "Scheduler address is invalid.");
    const ca = this.trustCertificateForConnection();
    await this.validateClientCertificate(this.record.certificatePem, ca, this.record.publicKeyPem, this.record.deviceId);
    const key = await this.decrypt(this.record.encryptedPrivateKey);
    const keyPublic = crypto.createPublicKey(crypto.createPrivateKey(key)).export({ type: "spki", format: "pem" }).toString();
    if (keyPublic !== this.record.publicKeyPem)
      throw new CertificateLifecycleError("invalid-certificate", "Client private key does not match its enrolled certificate.");
    return { ca, cert: this.record.certificatePem, key };
  }

  status() {
    const cert = this.record?.certificatePem ? new X509Certificate(this.record.certificatePem) : null;
    return {
      ready: !!this.record && !this.recovery,
      recoveryRequired: !!this.recovery,
      message: this.recovery,
      hasCertificateHistory: !!(cert || this.record?.pendingEnrollmentCertificate || this.record?.lastRenewalAt),
      fingerprint: cert ? fingerprint(cert.toString("pem")) : null,
      serialNumber: cert?.serialNumber || null,
      notBefore: cert?.notBefore.toISOString() || null,
      notAfter: cert?.notAfter.toISOString() || null,
      trustFingerprint: this.record?.trustFingerprint || null,
      deviceId: this.record?.deviceId || null,
      lastRenewalAt: this.record?.lastRenewalAt || null,
      renewalDue: !!cert && cert.notAfter.getTime() - this.now() <= 30 * 24 * 60 * 60 * 1000,
      hasPrivateKey: !!this.record?.encryptedPrivateKey,
    };
  }
}

module.exports = { ClientCertificateLifecycle, CertificateLifecycleError, certificateFingerprint: fingerprint };
