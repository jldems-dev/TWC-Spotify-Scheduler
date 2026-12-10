const fs = require("node:fs/promises");
const path = require("node:path");
const { createHash } = require("node:crypto");
const { serverOrigin } = require("./server-address.cjs");

const isPairingToken = value => typeof value === "string" && /^[A-Za-z0-9_-]{43}$/.test(value);

const legacyDeviceId = token => createHash("sha256").update(token).digest("hex");
const isDeviceId = value => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);

async function savePairing(file, address, token, storage, deviceId = token ? legacyDeviceId(token) : null, options = {}) {
  if (deviceId !== null && !isDeviceId(deviceId)) throw new Error("Stable Device ID is invalid.");
  const saved = { schemaVersion: 2, address: serverOrigin(address), ...(deviceId ? { deviceId } : {}),
    ...(options.secureEnrollment === true ? { secureEnrollment: true } : {}), ...(options.freshEnrollment === true ? { freshEnrollment: true } : {}) };
  if (token) {
    if (!isPairingToken(token) || !await storage.isAsyncEncryptionAvailable()) throw new Error("Secure pairing storage is unavailable.");
    saved.pairing = (await storage.encryptStringAsync(token)).toString("base64");
  }
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file + ".tmp", JSON.stringify(saved), { mode: 0o600 });
  await fs.rename(file + ".tmp", file);
}

async function loadPairing(file, storage, { readOnly = false } = {}) {
  const saved = JSON.parse(await fs.readFile(file, "utf8"));
  const address = serverOrigin(saved.address);
  const savedDeviceId = isDeviceId(saved.deviceId) ? saved.deviceId : null;
  if (saved.deviceId !== undefined && !savedDeviceId)
    return { address, token: "", invalid: true, ...(readOnly ? { reason: "invalid-device-id" } : {}) };
  if (Object.hasOwn(saved, "pairing") && typeof saved.pairing !== "string")
    return { address, token: "", deviceId: savedDeviceId, invalid: true };
  if (typeof saved.pairing !== "string") return { address, token: "", deviceId: savedDeviceId, secureEnrollment: saved.secureEnrollment === true, ...(saved.freshEnrollment === true ? { freshEnrollment: true } : {}) };
  try {
    if (!await storage.isAsyncEncryptionAvailable()) return { address, token: "", ...(savedDeviceId ? { deviceId: savedDeviceId } : {}), secureEnrollment: saved.secureEnrollment === true, ...(saved.freshEnrollment === true ? { freshEnrollment: true } : {}), unavailable: true };
  } catch { return { address, token: "", ...(savedDeviceId ? { deviceId: savedDeviceId } : {}), secureEnrollment: saved.secureEnrollment === true, ...(saved.freshEnrollment === true ? { freshEnrollment: true } : {}), unavailable: true }; }
  const invalid = { address, token: "", ...(savedDeviceId ? { deviceId: savedDeviceId } : {}),
    secureEnrollment: saved.secureEnrollment === true, ...(saved.freshEnrollment === true ? { freshEnrollment: true } : {}), invalid: true };
  let decrypted;
  try {
    decrypted = await storage.decryptStringAsync(Buffer.from(saved.pairing, "base64"));
  } catch {
    return readOnly ? { ...invalid, reason: "decryption-failed" } : invalid;
  }
  const { result, shouldReEncrypt } = decrypted;
  if (!isPairingToken(result)) return readOnly ? { ...invalid, reason: "invalid-authorization" } : invalid;
  const deviceId = savedDeviceId || legacyDeviceId(result);
  try {
    if (!readOnly && (!savedDeviceId || shouldReEncrypt)) await savePairing(file, address, result, storage, deviceId);
  } catch {
    return invalid;
  }
  return { address, token: result, deviceId, secureEnrollment: saved.secureEnrollment === true,
    ...(saved.freshEnrollment === true ? { freshEnrollment: true } : {}) };
}

async function inspectPairing(file, storage) {
  try {
    const saved = await loadPairing(file, storage, { readOnly: true });
    const state = saved.unavailable ? "unavailable" : saved.invalid ? "invalid" : saved.token ? "paired" : "unpaired";
    return { state, deviceId: saved.deviceId || null, reason: saved.reason || null };
  } catch (error) {
    return { state: error?.code === "ENOENT" ? "missing" : "unreadable", deviceId: null, reason: null };
  }
}

function enrollmentBlocker(pairing, lifecycle) {
  if (lifecycle.forget === "pending" || lifecycle.forget === "confirmed")
    return "Complete pending Forget. The Client is retrying the saved operation with the original Scheduler.";
  if (lifecycle.forget === "recovery")
    return "Saved Forget state requires recovery. Contact the Scheduler administrator. Saved credentials were retained.";
  if (pairing.state === "unavailable")
    return "Windows secure storage is unavailable. Reopen the Client under the original Windows account after secure storage is available.";
  if (pairing.reason === "decryption-failed")
    return "Windows secure storage could not decrypt the saved pairing. Reopen under the original Windows account or contact the Scheduler administrator. The record was retained.";
  if (pairing.reason === "invalid-authorization")
    return "The saved pairing decrypted, but its authorization is invalid. Ask the Scheduler administrator to verify the Device ID. The record was retained.";
  if (pairing.state === "invalid" || pairing.state === "unreadable")
    return "The saved pairing record cannot be verified. Contact the Scheduler administrator to compare the Device ID and repair local secure storage. The record was retained.";
  if (lifecycle.identityMismatch)
    return "The pairing and certificate Device IDs differ. Contact the Scheduler administrator. Both records were retained.";
  if (lifecycle.recoveryRequired)
    return "Saved certificate or enrollment state requires recovery. Contact the Scheduler administrator. Existing data was retained.";
  if (lifecycle.secureEnrollment)
    return "This Client has a secure enrollment. Use its existing connection or Recover Client credentials if that action is available.";
  if (pairing.state === "paired")
    return "This Client has a saved legacy pairing. Select its original Scheduler and use Request Secure Enrollment.";
  if (lifecycle.certificate && !lifecycle.enrollmentPending)
    return "A Client certificate already exists. Contact the Scheduler administrator to recover the existing identity.";
  return "";
}

function isPairingRequest(origin, request) {
  if (request.resourceType !== "xhr") return false;
  let url;
  try { url = new URL(request.url); } catch { return false; }
  if (url.origin !== origin || url.protocol !== "http:") return false;
    if (request.method === "GET") return !url.search && ["/api/playback.getStatus", "/brand-logo"].includes(url.pathname);
    if (request.method === "POST" && url.pathname === "/api/playback.playlist") return /^\?id=[A-Za-z0-9]{22}$/.test(url.search);
  return request.method === "POST" && (["/api/playback.play", "/api/playback.pause", "/api/playback.next"].includes(url.pathname)
    ? !url.search : url.pathname === "/api/playback.volume" && /^\?percent=(100|[1-9]?\d)$/.test(url.search));
}

module.exports = { isPairingToken, isDeviceId, legacyDeviceId, savePairing, loadPairing, inspectPairing, enrollmentBlocker, isPairingRequest };
