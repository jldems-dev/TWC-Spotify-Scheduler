const fs = require("node:fs/promises");
const path = require("node:path");
const crypto = require("node:crypto");
const { serverOrigin } = require("./server-address.cjs");

const valid = value => {
  if (!(value && value.schemaVersion === 1 && /^[a-f0-9]{32}$/.test(value.operationId) &&
  /^[a-f0-9]{64}$/.test(value.deviceId) && typeof value.schedulerAddress === "string" &&
  Number.isSafeInteger(value.createdAt) && ["pending", "confirmed"].includes(value.state) &&
  (value.state === "confirmed" ? value.retrySecret === null : /^[A-Za-z0-9_-]{43}$/.test(value.retrySecret)) &&
  /^[a-f0-9]{64}$/.test(value.caFingerprint) && typeof value.caCertificatePem === "string" && value.caCertificatePem.length <= 16_384 &&
  (value.replacementDeviceId === null || /^[a-f0-9]{64}$/.test(value.replacementDeviceId)))) return false;
  try { return new crypto.X509Certificate(value.caCertificatePem).fingerprint256.replace(/:/g, "").toLowerCase() === value.caFingerprint; }
  catch { return false; }
};

class ForgetOperationStore {
  constructor(file, safeStorage) { this.file = file; this.safeStorage = safeStorage; }
  async available() {
    try { return await this.safeStorage.isAsyncEncryptionAvailable(); } catch { return false; }
  }
  async save(value) {
    if (!valid(value)) throw new Error("Invalid Forget operation state.");
    if (!await this.available()) throw new Error("Windows secure storage is unavailable; Forget credentials were not saved.");
    const encrypted = await this.safeStorage.encryptStringAsync(JSON.stringify(value));
    const temp = `${this.file}.${process.pid}.${crypto.randomBytes(8).toString("hex")}.tmp`;
    await fs.mkdir(path.dirname(this.file), { recursive: true });
    let handle;
    try {
      handle = await fs.open(temp, "wx", 0o600); await handle.writeFile(JSON.stringify({ schemaVersion: 1, encrypted: encrypted.toString("base64") }));
      await handle.sync(); await handle.close(); handle = undefined; await fs.rename(temp, this.file);
    } catch (error) { await handle?.close().catch(() => undefined); await fs.unlink(temp).catch(() => undefined); throw error; }
    return this.publicView(value);
  }
  async load() {
    let wrapper;
    try { wrapper = JSON.parse(await fs.readFile(this.file, "utf8")); }
    catch (error) { if (error?.code === "ENOENT") return null; throw new Error("Saved Forget state is damaged; normal Client operations remain disabled."); }
    if (wrapper?.schemaVersion !== 1 || typeof wrapper.encrypted !== "string" || !/^[A-Za-z0-9+/]+={0,2}$/.test(wrapper.encrypted))
      throw new Error("Saved Forget state is invalid; normal Client operations remain disabled.");
    if (!await this.available()) throw new Error("Windows secure storage is unavailable; saved Forget state cannot be read.");
    try {
      const { result } = await this.safeStorage.decryptStringAsync(Buffer.from(wrapper.encrypted, "base64"));
      const value = JSON.parse(result);
      if (!valid(value) || serverOrigin(value.schedulerAddress) !== value.schedulerAddress) throw new Error();
      return value;
    } catch { throw new Error("Saved Forget state cannot be decrypted; normal Client operations remain disabled."); }
  }
  async clear() { await fs.rm(this.file, { force: true }); }
  publicView(value) { return { operationId: value.operationId, deviceId: value.deviceId, state: value.state, createdAt: value.createdAt }; }
}

module.exports = { ForgetOperationStore };
