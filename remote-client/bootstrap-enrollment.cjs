const fs = require("node:fs/promises");
const path = require("node:path");
const { randomBytes } = require("node:crypto");

const BOOTSTRAP_PORT = 38945;
const isDeviceId = value => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const isFingerprint = value => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);

async function encryptionAvailable(storage) {
  try { return !!storage && await storage.isAsyncEncryptionAvailable(); }
  catch { return false; }
}

async function atomicWrite(file, bytes) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.${randomBytes(8).toString("hex")}.tmp`;
  let handle;
  try {
    handle = await fs.open(temp, "wx", 0o600);
    await handle.writeFile(bytes);
    await handle.sync();
    await handle.close(); handle = null;
    await fs.rename(temp, file);
  } catch (error) {
    await handle?.close().catch(() => {});
    await fs.unlink(temp).catch(() => {});
    throw error;
  }
}

class BootstrapEnrollmentStore {
  constructor(file, safeStorage) { this.file = file; this.safeStorage = safeStorage; this.value = null; this.loaded = false; this.error = null; }

  validate(value) {
    const allowedStates = ["submitting", "pending", "approved", "rejected", "expired", "active"];
    if (value?.schemaVersion !== 1 || !isDeviceId(value.deviceId) || !isFingerprint(value.caFingerprint) ||
        typeof value.schedulerAddress !== "string" || !Number.isInteger(value.port) || value.port !== BOOTSTRAP_PORT ||
        !Number.isSafeInteger(value.createdAt) || !Number.isSafeInteger(value.expiresAt) || value.expiresAt <= value.createdAt ||
        value.expiresAt - value.createdAt > 10 * 60_000 + 1000 || !allowedStates.includes(value.state) ||
        !(value.requestId === null || typeof value.requestId === "string" && /^[a-f0-9]{32}$/.test(value.requestId)) ||
        !(value.code === null || typeof value.code === "string" && /^\d{6}$/.test(value.code)) ||
        !(value.pollingSecret === null || typeof value.pollingSecret === "string" && /^[A-Za-z0-9_-]{43}$/.test(value.pollingSecret)) ||
        !(value.submission === null || typeof value.submission === "object" && value.submission !== null))
      throw new Error("Saved secure enrollment state is invalid.");
    if (value.migration !== undefined && value.migration !== true) throw new Error("Invalid saved migration state.");
    if (value.state === "submitting" && (!value.submission || !value.pollingSecret || value.requestId !== null ||
        !["csrPem,deviceId,nonce,pollingSecret,proof", "csrPem,deviceId,nonce,pollingSecret,proof,recoverAuthorization", "csrPem,deviceId,migration,nonce,pollingSecret,proof"].includes(Object.keys(value.submission).sort().join(",")) ||
        value.submission.migration !== value.migration ||
        (value.submission.recoverAuthorization !== undefined && value.submission.recoverAuthorization !== true) ||
        value.submission.deviceId !== value.deviceId || value.submission.pollingSecret !== value.pollingSecret ||
        typeof value.submission.csrPem !== "string" || !value.submission.csrPem.length || value.submission.csrPem.length > 64 * 1024 ||
        typeof value.submission.proof !== "string" || !/^[A-Za-z0-9_-]{80,180}$/.test(value.submission.proof) ||
        typeof value.submission.nonce !== "string" || !/^[a-f0-9]{32}$/.test(value.submission.nonce)))
      throw new Error("Saved secure enrollment submission is incomplete.");
    if (["pending", "approved"].includes(value.state) && (!value.requestId || !value.pollingSecret || !value.code))
      throw new Error("Saved secure enrollment request is incomplete.");
    if (["pending", "approved", "rejected", "expired", "active"].includes(value.state) && value.submission !== null)
      throw new Error("Saved secure enrollment request contains an unexpected submission payload.");
    if (["rejected", "expired", "active"].includes(value.state) && value.pollingSecret !== null)
      throw new Error("Terminal enrollment state retained a polling secret.");
    if (value.state === "active" && !value.requestId) throw new Error("Completed enrollment state has no request ID.");
    return value;
  }

  async load() {
    if (this.loaded) return this.value;
    this.loading ??= this.read().then(value => {
      this.loaded = true;
      this.error = null;
      return value;
    }).finally(() => { this.loading = null; });
    return this.loading;
  }

  async read() {
    let encrypted;
    try { encrypted = await fs.readFile(this.file, "utf8"); }
    catch (error) { if (error?.code === "ENOENT") return null; this.error = "Saved secure enrollment state could not be read."; throw new Error(this.error); }
    if (!await encryptionAvailable(this.safeStorage)) { this.error = "Windows secure storage is unavailable; saved enrollment was retained."; throw new Error(this.error); }
    try {
      if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(encrypted)) throw new Error();
      const plaintext = await this.safeStorage.decryptStringAsync(Buffer.from(encrypted, "base64"));
      this.value = this.validate(JSON.parse(plaintext.result));
      return this.value;
    } catch {
      this.error = "Saved secure enrollment state is damaged or cannot be decrypted. It was retained; no new request was created.";
      throw new Error(this.error);
    }
  }

  async save(value) {
    if (!await encryptionAvailable(this.safeStorage)) throw new Error("Windows secure storage is unavailable; no plaintext enrollment state was saved.");
    const validated = this.validate(value);
    const ciphertext = await this.safeStorage.encryptStringAsync(JSON.stringify(validated));
    await atomicWrite(this.file, Buffer.from(ciphertext).toString("base64"));
    this.value = validated; this.loaded = true; this.error = null;
    return validated;
  }

  getError() { return this.error; }
  async clearForConfirmedForget() {
    this.value = null; this.loaded = true; this.error = null;
    await fs.rm(this.file, { force: true });
  }
  async ensureAvailable() {
    if (!await encryptionAvailable(this.safeStorage)) throw new Error("Windows secure storage is unavailable; secure enrollment cannot be saved or resumed.");
  }
}

class BootstrapEnrollment {
  constructor(options) {
    this.store = options.store;
    this.context = options.context;
    this.prepare = options.prepare;
    this.post = options.post;
    this.poll = options.poll;
    this.complete = options.complete;
    this.now = options.now || Date.now;
    this.operation = Promise.resolve();
  }

  exclusive(action) {
    const next = this.operation.then(action);
    this.operation = next.then(() => undefined, () => undefined);
    return next;
  }

  current(value, context) {
    return value.deviceId === context.deviceId && value.schedulerAddress === context.schedulerAddress &&
      value.port === BOOTSTRAP_PORT && value.caFingerprint === context.caFingerprint;
  }

  view(value, state = value.state) {
    return { state, id: value.requestId || undefined, code: value.code || undefined,
      createdAt: value.createdAt, expiresAt: value.expiresAt, ...(value.migration ? { migration: true } : {}) };
  }

  async submit(value) {
    const response = await this.post(value.schedulerAddress, value.caFingerprint, value.submission);
    if (![200, 201].includes(response.status)) {
      if (value.migration && [400, 403, 409].includes(response.status))
        await this.store.save({ ...value, state: "rejected", pollingSecret: null, submission: null });
      throw new Error(response.body?.error || `Secure enrollment was rejected (HTTP ${response.status}).`);
    }
    const result = response.body;
    if (!result || !/^[a-f0-9]{32}$/.test(result.id) || !/^\d{6}$/.test(result.code) ||
        !Number.isSafeInteger(result.createdAt) || !Number.isSafeInteger(result.expiresAt) ||
        !["pending", "approved", "rejected", "expired"].includes(result.state))
      throw new Error("Scheduler returned an invalid enrollment request.");
    const pending = { ...value, requestId: result.id, code: result.code, createdAt: result.createdAt,
      expiresAt: result.expiresAt, state: result.state,
      pollingSecret: ["rejected", "expired"].includes(result.state) ? null : value.pollingSecret, submission: null };
    await this.store.save(pending);
    return this.view(pending);
  }

  request(forceRenewal = false, { migration = false, recovery = false } = {}) {
    return this.exclusive(async () => {
      const context = await this.context();
      let saved;
      try { saved = await this.store.load(); }
      catch (error) { throw new Error(this.store.getError() || error.message); }
      if (saved && !this.current(saved, context)) throw new Error("Saved enrollment belongs to a different Scheduler, pinned CA, or Client identity. It was retained and not sent.");
      if (saved && ["submitting", "pending", "approved"].includes(saved.state) && !!saved.migration !== migration)
        throw new Error(saved.migration ? "Resume the existing legacy migration." : "A different enrollment is already pending.");
      if (saved?.state === "active" && !forceRenewal) return this.view(saved);
      if (forceRenewal && !recovery && saved?.state !== "active") throw new Error("Certificate renewal is available only after secure enrollment is complete.");
      if (saved && ["pending", "approved"].includes(saved.state)) return this.view(saved);
      if (saved?.state === "submitting") return this.submit(saved);
      await this.store.ensureAvailable();
      const prepared = await this.prepare({ ...context, migration });
      const now = this.now();
      const submitting = await this.store.save({ schemaVersion: 1, deviceId: context.deviceId,
        schedulerAddress: context.schedulerAddress, port: BOOTSTRAP_PORT, caFingerprint: context.caFingerprint,
        requestId: null, code: null, createdAt: now, expiresAt: now + 10 * 60_000,
        state: "submitting", ...(prepared.payload.migration ? { migration: true } : {}), pollingSecret: prepared.pollingSecret, submission: prepared.payload });
      return this.submit(submitting);
    });
  }

  status() {
    return this.exclusive(async () => {
      let saved;
      try { saved = await this.store.load(); }
      catch (error) { return { state: "unavailable", message: this.store.getError() || error.message }; }
      if (!saved) return { state: "none" };
      let context;
      try { context = await this.context(); }
      catch { return { ...this.view(saved), state: "mismatch", message: "Saved enrollment cannot be resumed until the Scheduler address, pinned trust, and Client identity are available." }; }
      if (!this.current(saved, context)) return { ...this.view(saved), state: "mismatch", message: "Saved enrollment does not match the current Scheduler address, pinned CA, or Client identity. It was not sent." };
      if (["rejected", "expired", "active"].includes(saved.state)) return this.view(saved);
      if (saved.state === "submitting") {
        try { return await this.submit(saved); }
        catch (error) { return { ...this.view(saved, "pending"), recovering: true, unavailable: true,
          message: /CERT|TLS|fingerprint|certificate/i.test(error?.message || "")
            ? `Pinned HTTPS trust verification failed: ${error.message}`
            : "Scheduler bootstrap listener is unavailable at HTTPS port 38945. The saved request was retained." }; }
      }
      try {
        const response = await this.poll(saved.schedulerAddress, saved.caFingerprint, saved.requestId, saved.pollingSecret);
        if (response.status === 429 || response.status >= 500) return this.view(saved);
        if (saved.migration && response.status === 403) {
          const rejected = await this.store.save({ ...saved, state: "rejected", pollingSecret: null, submission: null });
          return { ...this.view(rejected), message: response.body?.error };
        }
        if (response.status !== 200 || !["pending", "approved", "rejected", "expired", "active"].includes(response.body?.state))
          return { ...this.view(saved), unavailable: true };
        const state = response.body.state;
        if (["approved", "active"].includes(state) && response.body.certificatePem && this.complete) {
          try { await this.complete(saved, response.body); }
          catch (error) { return { ...this.view(saved, "approved"), unavailable: true,
            message: `Certificate issuance validation or activation failed: ${error?.message || "Scheduler certificate could not be activated."}` }; }
          const completed = await this.store.save({ ...saved, state: "active", pollingSecret: null, submission: null });
          return this.view(completed);
        }
        const updated = await this.store.save({ ...saved, state,
          pollingSecret: ["rejected", "expired"].includes(state) ? null : saved.pollingSecret,
          submission: null });
        return { ...this.view(updated), ...(state === "rejected" && response.body.message ? { message: response.body.message } : {}) };
      } catch (error) {
        const message = /CERT|TLS|fingerprint|certificate/i.test(error?.message || "")
          ? `Pinned HTTPS trust verification failed: ${error.message}`
          : "Scheduler bootstrap listener is unavailable at HTTPS port 38945. The saved request was retained.";
        return { ...this.view(saved), unavailable: true, message };
      }
    });
  }
}

function validateActivationChallenge(challenge, saved, fingerprint, now = Date.now()) {
  if (challenge?.state !== "challenge" || challenge.fingerprint !== fingerprint ||
      (challenge.requestId !== undefined && challenge.requestId !== saved.requestId) ||
      (challenge.deviceId !== undefined && challenge.deviceId !== saved.deviceId) ||
      typeof challenge.challengeId !== "string" || !/^[a-f0-9]{32}$/.test(challenge.challengeId) ||
      typeof challenge.challenge !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(challenge.challenge) ||
      !Number.isSafeInteger(challenge.expiresAt))
    throw new Error("Scheduler returned an invalid certificate activation challenge.");
  if (challenge.expiresAt <= now) throw new Error("Scheduler certificate activation challenge has expired.");
}

module.exports = { BOOTSTRAP_PORT, BootstrapEnrollmentStore, BootstrapEnrollment, atomicWrite, validateActivationChallenge };
