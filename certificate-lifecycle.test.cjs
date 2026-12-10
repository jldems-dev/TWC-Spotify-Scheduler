require("reflect-metadata");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { CertificateLifecycleError, SchedulerCertificateLifecycle, certificateFingerprint } = require("./dist-electron/certificate-lifecycle.js");
const { ClientCertificateLifecycle } = require("./remote-client/certificate-lifecycle.cjs");
const { TrustEnrollment, matchesIndependentFingerprint } = require("./remote-client/trust-enrollment.cjs");
const { DeviceIdentityMigration } = require("./dist-electron/device-identity-migration.js");
const { LanPairings } = require("./dist-electron/lan-pairing.js");
const { BootstrapEnrollments, LanBootstrapListener } = require("./dist-electron/lan-bootstrap.js");
const { BootstrapActivation } = require("./dist-electron/bootstrap-activation.js");

function storage() {
  const key = crypto.randomBytes(32);
  const encrypt = value => {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
    const encrypted = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
    return Buffer.concat([iv, cipher.getAuthTag(), encrypted]);
  };
  const decrypt = value => {
    const iv = value.subarray(0, 12), tag = value.subarray(12, 28), encrypted = value.subarray(28);
    const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(encrypted), decipher.final()]).toString("utf8");
  };
  return {
    encryptString: value => encrypt(value),
    decryptString: value => decrypt(value),
    isAsyncEncryptionAvailable: async () => true,
    encryptStringAsync: async value => encrypt(value),
    decryptStringAsync: async value => ({ result: decrypt(value), shouldReEncrypt: false }),
  };
}

async function temporary(t) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "twc-cert-lifecycle-"));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  return directory;
}

async function makeBootstrapRequest(directory, secureStorage, deviceId = crypto.randomBytes(32).toString("hex")) {
  const client = new ClientCertificateLifecycle(path.join(directory, `client-${crypto.randomBytes(4).toString("hex")}.json`), secureStorage, { platform: "win32" });
  await client.initialize(deviceId);
  const csrPem = await client.createCsr("Bootstrap Test Client");
  const pollingSecret = crypto.randomBytes(32).toString("base64url");
  const nonce = crypto.randomBytes(16).toString("hex");
  const csrFingerprint = crypto.createHash("sha256").update(csrPem).digest("hex");
  const pollingSecretHash = crypto.createHash("sha256").update(pollingSecret).digest("hex");
  const statement = `${deviceId}\n${csrFingerprint}\n${pollingSecretHash}\n${nonce}`;
  const proof = await client.signEnrollmentProof(statement);
  return { client, payload: { deviceId, csrPem, proof, pollingSecret, nonce } };
}

function scheduler(directory, secureStorage, now = Date.now) {
  return new SchedulerCertificateLifecycle(path.join(directory, "scheduler-certificates.json"),
    path.join(directory, "scheduler-certificates.initialized"), secureStorage,
    { secureStorageAvailable: () => true, platform: "win32", now });
}

test("Scheduler CA and server certificate persist and are reused after restart", async t => {
  const directory = await temporary(t), secureStorage = storage();
  const first = scheduler(directory, secureStorage);
  const initial = await first.initialize(["192.168.10.3", "scheduler-test"]);
  const caFingerprint = certificateFingerprint(initial.caCertificatePem);
  const restarted = scheduler(directory, secureStorage);
  const afterRestart = await restarted.initialize(["192.168.10.3", "scheduler-test"]);
  assert.equal(certificateFingerprint(afterRestart.caCertificatePem), caFingerprint);
  assert.deepEqual(afterRestart.serverIdentities, ["192.168.10.3", "scheduler-test"]);
  const bytes = await fs.readFile(path.join(directory, "scheduler-certificates.json"), "utf8");
  assert.equal(bytes.includes("PRIVATE KEY"), false);
});

test("Client key is generated locally, CSR verifies, and issued certificate survives restart", async t => {
  const directory = await temporary(t), secureStorage = storage();
  const main = scheduler(directory, secureStorage);
  const schedulerStatus = await main.initialize(["192.168.10.3", "scheduler-test"]);
  const clientFile = path.join(directory, "client", "client-certificates.json");
  const client = new ClientCertificateLifecycle(clientFile, secureStorage, { platform: "win32" });
  const deviceId = "a".repeat(64);
  await client.initialize(deviceId);
  const csr = await client.createCsr("Test Client");
  const issued = await main.issueClientCertificate(deviceId, csr);
  assert.match(issued.certificatePem, /BEGIN CERTIFICATE/);
  assert.equal(issued.deviceId, deviceId);
  assert.equal(issued.status, "pending");
  assert.equal(main.isActive(deviceId, issued.fingerprint), false);
  await client.setTrustIdentity(schedulerStatus.caCertificatePem, certificateFingerprint(schedulerStatus.caCertificatePem));
  const clientStatus = await client.installCertificate(issued.certificatePem, schedulerStatus.caCertificatePem, deviceId);
  assert.equal(clientStatus.deviceId, deviceId);
  assert.equal(clientStatus.hasPrivateKey, true);
  assert.equal(Object.values(clientStatus).some(value => typeof value === "string" && value.includes("PRIVATE KEY")), false);
  const clientDisk = await fs.readFile(clientFile, "utf8");
  assert.equal(clientDisk.includes("PRIVATE KEY"), false);
  const restoredClient = new ClientCertificateLifecycle(clientFile, secureStorage, { platform: "win32" });
  await restoredClient.initialize();
  assert.equal(await restoredClient.validateSaved(), true);
  assert.equal(restoredClient.status().fingerprint, issued.fingerprint);
  await main.activateClientCertificate(deviceId, issued.fingerprint);
  assert.equal(main.isActive(deviceId, issued.fingerprint), true);
});

test("new Client identity is an independent random 256-bit Device ID and survives restart", async t => {
  const directory = await temporary(t), secureStorage = storage(), file = path.join(directory, "client-certificates.json");
  const first = new ClientCertificateLifecycle(file, secureStorage, { platform: "win32" });
  const initial = await first.initialize();
  assert.match(initial.deviceId, /^[a-f0-9]{64}$/);
  assert.equal(first.status().deviceId, initial.deviceId);
  const restarted = new ClientCertificateLifecycle(file, secureStorage, { platform: "win32" });
  await restarted.initialize();
  assert.equal(restarted.status().deviceId, initial.deviceId);
  const saved = JSON.parse(await fs.readFile(file, "utf8"));
  assert.equal(saved.schemaVersion, 2);
  assert.equal(saved.deviceId, initial.deviceId);
  assert.equal(typeof saved.encryptedPrivateKey, "string");
  assert.equal(Buffer.from(saved.encryptedPrivateKey, "base64").toString("utf8").includes("PRIVATE KEY"), false);
});

test("new-identity recovery retains only the pinned Scheduler CA and generates a fresh key and Device ID", async t => {
  const directory = await temporary(t), secureStorage = storage();
  await fs.mkdir(path.join(directory, "scheduler"));
  const ca = await scheduler(path.join(directory, "scheduler"), secureStorage).initialize(["192.168.1.10", "localhost"]);
  const client = new ClientCertificateLifecycle(path.join(directory, "client.json"), secureStorage, { platform: "win32" });
  await client.initialize();
  await client.setTrustIdentity(ca.caCertificatePem, certificateFingerprint(ca.caCertificatePem));
  const before = client.status();
  const oldPublicKey = JSON.parse(await fs.readFile(client.file, "utf8")).publicKeyPem;
  const next = await client.createNewDeviceIdentityRetainingTrust(ca.caCertificatePem, certificateFingerprint(ca.caCertificatePem));
  assert.notEqual(next.deviceId, before.deviceId);
  assert.equal(next.trustFingerprint, before.trustFingerprint);
  assert.equal(next.fingerprint, null);
  assert.notEqual(JSON.parse(await fs.readFile(client.file, "utf8")).publicKeyPem, oldPublicKey);
  const restored = new ClientCertificateLifecycle(client.file, secureStorage, { platform: "win32" });
  await restored.initialize(next.deviceId);
  assert.equal(restored.status().deviceId, next.deviceId);
  assert.equal(restored.status().trustFingerprint, before.trustFingerprint);
});

test("pairing token rotation changes authorization while retaining Device ID and storing only token hashes", async t => {
  const directory = await temporary(t), file = path.join(directory, "pairings.json"), pairings = new LanPairings(() => file);
  const deviceId = crypto.randomBytes(32).toString("hex");
  const initial = await pairings.issueForDevice(deviceId, "Client");
  assert.equal(await pairings.deviceIdForToken(initial.token), deviceId);
  const rotated = await pairings.issueForDevice(deviceId, "Client");
  assert.equal(rotated.deviceId, deviceId);
  assert.equal(await pairings.deviceIdForToken(initial.token), null);
  assert.equal(await pairings.deviceIdForToken(rotated.token), deviceId);
  const saved = await fs.readFile(file, "utf8");
  assert.equal(saved.includes(initial.token), false);
  assert.equal(saved.includes(rotated.token), false);
  const parsed = JSON.parse(saved);
  assert.deepEqual(parsed.devices.map(item => item.deviceId), [deviceId]);
  assert.equal(parsed.authorizations.length, 2);
  assert.equal(parsed.authorizations[0].revoked, true);
  assert.equal(parsed.authorizations[1].tokenHash, crypto.createHash("sha256").update(rotated.token).digest("hex"));
});

test("legacy token-hash collision cannot create a duplicate or overwrite a migrated stable Device ID", async t => {
  const directory = await temporary(t), file = path.join(directory, "pairings.json");
  let nextToken = Buffer.alloc(32, 0x11).toString("base64url");
  const pairings = new LanPairings(() => file, Date.now, () => nextToken);
  const collidingId = crypto.createHash("sha256").update(Buffer.alloc(32, 0x22).toString("base64url")).digest("hex");
  const first = await pairings.issueForDevice(collidingId, "Migrated Client", "192.168.1.8");
  assert.ok(first);
  const before = await fs.readFile(file, "utf8");
  nextToken = Buffer.alloc(32, 0x22).toString("base64url");
  assert.equal(await pairings.issue("Legacy collision", "192.168.1.9"), null);
  assert.equal(await fs.readFile(file, "utf8"), before);
  const state = JSON.parse(before);
  assert.deepEqual(state.devices.map(item => item.deviceId), [collidingId]);
  assert.equal(state.devices[0].name, "Migrated Client");
});

test("bootstrap enrollment validates proof, stores only a polling verifier, persists decisions, and expires requests", async t => {
  const directory = await temporary(t), secureStorage = storage(), file = path.join(directory, "bootstrap-enrollment-requests.json");
  let now = Date.now();
  const manager = new BootstrapEnrollments(file, { now: () => now, deviceExists: async () => false });
  const { payload } = await makeBootstrapRequest(directory, secureStorage);
  const created = await manager.create(payload);
  assert.equal(created.status, 201);
  assert.equal(created.body.state, "pending");
  assert.match(created.body.code, /^\d{6}$/);
  assert.equal("pollingSecret" in created.body, false);
  assert.equal("csrPem" in created.body, false);
  const serialized = await fs.readFile(file, "utf8");
  assert.equal(serialized.includes(payload.pollingSecret), false);
  assert.equal(serialized.includes(payload.proof), false);
  assert.equal(serialized.includes("PRIVATE KEY"), false);
  assert.equal(JSON.parse(serialized).requests[0].pollingSecretHash, crypto.createHash("sha256").update(payload.pollingSecret).digest("hex"));
  const repeated = await manager.create(payload);
  assert.equal(repeated.status, 200);
  assert.equal(repeated.body.id, created.body.id);
  assert.equal((await manager.poll(created.body.id, "x".repeat(43))).status, 401);
  assert.equal((await manager.poll(created.body.id, payload.pollingSecret)).body.state, "pending");
  assert.equal((await manager.create({ ...payload, proof: "x".repeat(96) })).status, 400);
  assert.equal((await manager.create({ ...payload, deviceId: "f".repeat(64), nonce: crypto.randomBytes(16).toString("hex") })).status, 400);
  const conflicting = await makeBootstrapRequest(directory, secureStorage, payload.deviceId);
  assert.equal((await manager.create(conflicting.payload)).status, 409);
  assert.deepEqual((await manager.pending()).map(item => item.id), [created.body.id]);
  assert.equal(await manager.decide(created.body.id, true), true);
  assert.equal((await manager.poll(created.body.id, payload.pollingSecret)).body.state, "approved");
  const restarted = new BootstrapEnrollments(file, { now: () => now, deviceExists: async () => false });
  assert.deepEqual(await restarted.pending(), []);
  assert.equal((await restarted.poll(created.body.id, payload.pollingSecret)).body.state, "approved");
  assert.equal(await restarted.decide(created.body.id, false), false);

  const expiring = await makeBootstrapRequest(directory, secureStorage);
  const expiringResult = await restarted.create(expiring.payload);
  assert.equal(expiringResult.status, 201);
  now += 10 * 60_000 + 1;
  assert.equal((await restarted.poll(expiringResult.body.id, expiring.payload.pollingSecret)).body.state, "expired");
  assert.equal((await restarted.pending()).length, 0);
  assert.equal(await restarted.decide(expiringResult.body.id, true), false);
});

test("bootstrap rejects issuance approval if a Device ID becomes paired after request creation", async t => {
  const directory = await temporary(t), secureStorage = storage();
  let paired = false;
  const manager = new BootstrapEnrollments(path.join(directory, "bootstrap.json"), { deviceExists: async () => paired });
  const { payload } = await makeBootstrapRequest(directory, secureStorage);
  const created = await manager.create(payload);
  assert.equal(created.status, 201);
  paired = true;
  assert.equal(await manager.decide(created.body.id, true), false);
  assert.equal((await manager.poll(created.body.id, payload.pollingSecret)).body.state, "rejected");
});

test("approved bootstrap issues one pending Client certificate, validates it locally, and activates authorization atomically", async t => {
  const directory = await temporary(t), secureStorage = storage(), deviceId = crypto.randomBytes(32).toString("hex");
  const schedulerState = scheduler(directory, secureStorage), ca = await schedulerState.initialize(["192.168.1.10"]);
  const pairings = new LanPairings(() => path.join(directory, "lan-remote-pairings.json"));
  const requests = new BootstrapEnrollments(path.join(directory, "bootstrap-enrollment-requests.json"), { deviceExists: id => pairings.hasDevice(id) });
  const activation = new BootstrapActivation(path.join(directory, "bootstrap-activation.json"), requests, schedulerState, pairings);
  await activation.initialize();
  const { client, payload } = await makeBootstrapRequest(directory, secureStorage, deviceId);
  const created = await requests.create(payload);
  assert.equal(created.status, 201);
  assert.equal((await activation.poll(created.body.id, payload.pollingSecret, "192.168.1.21")).body.state, "pending");
  assert.equal(schedulerState.certificateMetadata(deviceId).length, 0);
  assert.equal(await requests.decide(created.body.id, true), true);
  const issued = await activation.poll(created.body.id, payload.pollingSecret, "192.168.1.21");
  assert.equal(issued.status, 200);
  assert.equal(issued.body.state, "approved");
  assert.equal(issued.body.deviceId, deviceId);
  assert.equal(issued.body.fingerprint, certificateFingerprint(issued.body.certificatePem));
  const certs = schedulerState.certificateMetadata(deviceId);
  assert.equal(certs.length, 1);
  assert.equal(certs[0].status, "pending");
  assert.equal(certs[0].enrollmentRequestId, created.body.id);
  assert.equal(schedulerState.isActive(deviceId, issued.body.fingerprint), false);
  await client.setTrustIdentity(ca.caCertificatePem, certificateFingerprint(ca.caCertificatePem));
  await client.prepareEnrollmentCertificate(issued.body.certificatePem, issued.body.caCertificatePem,
    deviceId, created.body.id, issued.body.fingerprint);
  const clientFile = path.join(directory, "client-persisted.json");
  await fs.copyFile(client.file, clientFile);
  const persistedClient = new ClientCertificateLifecycle(clientFile, secureStorage, { platform: "win32" });
  await persistedClient.initialize(deviceId);
  const challenge = await activation.challenge(created.body.id, payload.pollingSecret, "192.168.1.21");
  assert.equal(challenge.body.state, "challenge");
  const mismatchedChallenge = await activation.activate(created.body.id, payload.pollingSecret,
    { challengeId: "f".repeat(32), signature: "A".repeat(86) }, "192.168.1.21");
  assert.equal(mismatchedChallenge.status, 409);
  const statement = "TWC bootstrap activation v1\n" + created.body.id + "\n" + deviceId + "\n" + issued.body.fingerprint + "\n" + challenge.body.challenge;
  const signature = await persistedClient.signEnrollmentProof(statement);
  const invalid = await activation.activate(created.body.id, payload.pollingSecret,
    { challengeId: challenge.body.challengeId, signature: "A".repeat(86) }, "192.168.1.21");
  assert.equal(invalid.status, 403);
  assert.equal(schedulerState.isActive(deviceId, issued.body.fingerprint), false);
  const active = await activation.activate(created.body.id, payload.pollingSecret,
    { challengeId: challenge.body.challengeId, signature }, "192.168.1.21");
  assert.equal(active.status, 200);
  assert.equal(active.body.state, "active");
  assert.equal(active.body.deviceId, deviceId);
  assert.match(active.body.pairingToken, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(schedulerState.isActive(deviceId, issued.body.fingerprint), true);
  assert.equal(await pairings.deviceIdForToken(active.body.pairingToken), deviceId);
  assert.equal(await pairings.hasEnrollmentAuthorization(created.body.id, deviceId), true);
  await persistedClient.activateEnrollmentCertificate(created.body.id, issued.body.fingerprint, deviceId);
  assert.equal(persistedClient.status().fingerprint, issued.body.fingerprint);
  const retry = await activation.poll(created.body.id, payload.pollingSecret, "192.168.1.21");
  assert.equal(retry.body.state, "active");
  assert.equal(retry.body.certificateFingerprint, issued.body.fingerprint);
  assert.equal(retry.body.pairingToken, active.body.pairingToken);
  const journal = await fs.readFile(path.join(directory, "bootstrap-activation.json"), "utf8");
  const pairingStore = await fs.readFile(path.join(directory, "lan-remote-pairings.json"), "utf8");
  assert.equal(journal.includes(active.body.pairingToken), false);
  assert.equal(pairingStore.includes(active.body.pairingToken), false);
  assert.equal(journal.includes(payload.pollingSecret), false);
  assert.equal(pairingStore.includes(payload.pollingSecret), false);
  const replay = await activation.activate(created.body.id, payload.pollingSecret,
    { challengeId: challenge.body.challengeId, signature }, "192.168.1.21");
  assert.equal(replay.body.state, "active");
  const restartedActivation = new BootstrapActivation(path.join(directory, "bootstrap-activation.json"), requests, schedulerState, pairings);
  await restartedActivation.initialize();
});

test("Admin-approved recovery rotates a lost pairing token without reactivating the prior certificate", async t => {
  const directory = await temporary(t), secureStorage = storage(), deviceId = crypto.randomBytes(32).toString("hex");
  const schedulerState = scheduler(directory, secureStorage), ca = await schedulerState.initialize(["192.168.1.10"]);
  const pairings = new LanPairings(() => path.join(directory, "pairings.json"));
  const originalAuth = await pairings.issueForDevice(deviceId, "Recovery Client", "192.168.1.21");
  const client = new ClientCertificateLifecycle(path.join(directory, "recovery-client.json"), secureStorage, { platform: "win32" });
  await client.initialize(deviceId);
  await client.setTrustIdentity(ca.caCertificatePem, certificateFingerprint(ca.caCertificatePem));
  const first = await schedulerState.issueClientCertificate(deviceId, await client.createCsr("Recovery Client"));
  await schedulerState.activateClientCertificate(deviceId, first.fingerprint);
  const requests = new BootstrapEnrollments(path.join(directory, "bootstrap.json"), {
    deviceExists: id => pairings.hasDevice(id),
    renewalAllowed: (id, csr) => schedulerState.renewalCsrMatchesActiveCertificate(id, csr),
  });
  const activation = new BootstrapActivation(path.join(directory, "activation.json"), requests, schedulerState, pairings);
  const csrPem = await client.createCsr("Recovery Client");
  const pollingSecret = crypto.randomBytes(32).toString("base64url"), nonce = crypto.randomBytes(16).toString("hex");
  const csrFingerprint = crypto.createHash("sha256").update(csrPem).digest("hex");
  const verifier = crypto.createHash("sha256").update(pollingSecret).digest("hex");
  const proof = await client.signEnrollmentProof(`${deviceId}\n${csrFingerprint}\n${verifier}\n${nonce}`);
  const created = await requests.create({ deviceId, csrPem, proof, pollingSecret, nonce, recoverAuthorization: true });
  assert.equal(created.status, 201);
  assert.equal(await requests.decide(created.body.id, true), true);
  const issued = await activation.poll(created.body.id, pollingSecret, "192.168.1.21");
  const challenge = await activation.challenge(created.body.id, pollingSecret, "192.168.1.21");
  const statement = `TWC bootstrap activation v1\n${created.body.id}\n${deviceId}\n${issued.body.fingerprint}\n${challenge.body.challenge}`;
  const signature = await client.signEnrollmentProof(statement);
  const active = await activation.activate(created.body.id, pollingSecret, { challengeId: challenge.body.challengeId, signature }, "192.168.1.21");
  assert.equal(active.status, 200);
  assert.match(active.body.pairingToken, /^[A-Za-z0-9_-]{43}$/);
  assert.notEqual(active.body.pairingToken, originalAuth.token);
  assert.equal(await pairings.deviceIdForToken(originalAuth.token), null);
  assert.equal(await pairings.deviceIdForToken(active.body.pairingToken), deviceId);
  assert.equal(schedulerState.certificateMetadata(deviceId).find(item => item.fingerprint === first.fingerprint).status, "superseded");
  assert.equal(schedulerState.isActive(deviceId, first.fingerprint), false);
});

test("activation journal resumes after interruption between certificate and pairing commits", async t => {
  const directory = await temporary(t), secureStorage = storage(), deviceId = crypto.randomBytes(32).toString("hex");
  const schedulerState = scheduler(directory, secureStorage), ca = await schedulerState.initialize(["192.168.1.10"]);
  const pairings = new LanPairings(() => path.join(directory, "pairings.json"));
  const requests = new BootstrapEnrollments(path.join(directory, "bootstrap.json"), { deviceExists: id => pairings.hasDevice(id) });
  const journal = path.join(directory, "activation.json");
  const activation = new BootstrapActivation(journal, requests, schedulerState, pairings);
  const { client, payload } = await makeBootstrapRequest(directory, secureStorage, deviceId);
  const created = await requests.create(payload);
  assert.equal(await requests.decide(created.body.id, true), true);
  const issued = await activation.poll(created.body.id, payload.pollingSecret, "192.168.1.21");
  await client.setTrustIdentity(ca.caCertificatePem, certificateFingerprint(ca.caCertificatePem));
  await client.prepareEnrollmentCertificate(issued.body.certificatePem, ca.caCertificatePem, deviceId, created.body.id, issued.body.fingerprint);
  const challenge = await activation.challenge(created.body.id, payload.pollingSecret, "192.168.1.21");
  const statement = `TWC bootstrap activation v1\n${created.body.id}\n${deviceId}\n${issued.body.fingerprint}\n${challenge.body.challenge}`;
  const signature = await client.signEnrollmentProof(statement);
  const original = pairings.activateEnrollmentAuthorizationHash.bind(pairings);
  pairings.activateEnrollmentAuthorizationHash = async () => { throw new Error("simulated interruption"); };
  await assert.rejects(activation.activate(created.body.id, payload.pollingSecret,
    { challengeId: challenge.body.challengeId, signature }, "192.168.1.21"));
  assert.equal(schedulerState.isActive(deviceId, issued.body.fingerprint), true);
  assert.equal(JSON.parse(await fs.readFile(journal, "utf8")).operations[0].state, "committing");
  pairings.activateEnrollmentAuthorizationHash = original;
  const recovered = new BootstrapActivation(journal, requests, schedulerState, pairings);
  await recovered.initialize();
  assert.equal(JSON.parse(await fs.readFile(journal, "utf8")).operations[0].state, "active");
  assert.equal(JSON.parse(await fs.readFile(journal, "utf8")).operations[0].pairingTokenHash.length, 64);
  assert.equal(await pairings.hasEnrollmentAuthorization(created.body.id, deviceId), true);
});

test("expired activation challenges cannot be consumed", async t => {
  const directory = await temporary(t), secureStorage = storage(), deviceId = crypto.randomBytes(32).toString("hex");
  const schedulerState = scheduler(directory, secureStorage);
  await schedulerState.initialize(["192.168.1.10"]);
  const pairings = new LanPairings(() => path.join(directory, "pairings.json"));
  let now = Date.now();
  const requests = new BootstrapEnrollments(path.join(directory, "bootstrap.json"), { now: () => now, deviceExists: id => pairings.hasDevice(id) });
  const activation = new BootstrapActivation(path.join(directory, "activation.json"), requests, schedulerState, pairings, () => now);
  const { client, payload } = await makeBootstrapRequest(directory, secureStorage, deviceId);
  const created = await requests.create(payload);
  await requests.decide(created.body.id, true);
  const issued = await activation.poll(created.body.id, payload.pollingSecret, "192.168.1.21");
  const challenge = await activation.challenge(created.body.id, payload.pollingSecret, "192.168.1.21");
  const statement = `TWC bootstrap activation v1\n${created.body.id}\n${deviceId}\n${issued.body.fingerprint}\n${challenge.body.challenge}`;
  const signature = await client.signEnrollmentProof(statement);
  now += 2 * 60_000 + 1;
  const result = await activation.activate(created.body.id, payload.pollingSecret,
    { challengeId: challenge.body.challengeId, signature }, "192.168.1.21");
  assert.equal(result.status, 409);
  assert.equal(schedulerState.isActive(deviceId, issued.body.fingerprint), false);
});

test("rejected, expired, mismatched, and unapproved requests cannot issue or activate certificates", async t => {
  const directory = await temporary(t), secureStorage = storage(), schedulerState = scheduler(directory, secureStorage);
  await schedulerState.initialize(["192.168.1.10"]);
  const pairings = new LanPairings(() => path.join(directory, "pairings.json"));
  let now = Date.now();
  const requests = new BootstrapEnrollments(path.join(directory, "bootstrap.json"), { now: () => now, deviceExists: id => pairings.hasDevice(id) });
  const activation = new BootstrapActivation(path.join(directory, "activation.json"), requests, schedulerState, pairings, () => now);
  const rejected = await makeBootstrapRequest(directory, secureStorage);
  const rejectedRequest = await requests.create(rejected.payload);
  await requests.decide(rejectedRequest.body.id, false);
  assert.equal((await activation.poll(rejectedRequest.body.id, rejected.payload.pollingSecret, "192.168.1.21")).body.state, "rejected");
  assert.equal(schedulerState.certificateMetadata().length, 0);
  const expired = await makeBootstrapRequest(directory, secureStorage);
  const expiredRequest = await requests.create(expired.payload);
  now += 10 * 60_000 + 1;
  assert.equal((await activation.poll(expiredRequest.body.id, expired.payload.pollingSecret, "192.168.1.21")).body.state, "expired");
  assert.equal(await requests.decide(expiredRequest.body.id, true), false);
  assert.equal(schedulerState.certificateMetadata().length, 0);
  const wrongIdentity = await makeBootstrapRequest(directory, secureStorage);
  const invalid = await requests.create({ ...wrongIdentity.payload, deviceId: crypto.randomBytes(32).toString("hex") });
  assert.equal(invalid.status, 400);
});

test("failed renewal proof leaves the existing active certificate and pairing authorization intact", async t => {
  const directory = await temporary(t), secureStorage = storage(), deviceId = crypto.randomBytes(32).toString("hex");
  const schedulerState = scheduler(directory, secureStorage), ca = await schedulerState.initialize(["192.168.1.10"]);
  const pairings = new LanPairings(() => path.join(directory, "pairings.json"));
  const requests = new BootstrapEnrollments(path.join(directory, "bootstrap.json"), {
    deviceExists: id => pairings.hasDevice(id),
    renewalAllowed: (id, csr) => schedulerState.renewalCsrMatchesActiveCertificate(id, csr),
  });
  const activation = new BootstrapActivation(path.join(directory, "activation.json"), requests, schedulerState, pairings);
  const { client, payload } = await makeBootstrapRequest(directory, secureStorage, deviceId);
  const first = await requests.create(payload); await requests.decide(first.body.id, true);
  const issued = await activation.poll(first.body.id, payload.pollingSecret, "192.168.1.21");
  await client.setTrustIdentity(ca.caCertificatePem, certificateFingerprint(ca.caCertificatePem));
  await client.prepareEnrollmentCertificate(issued.body.certificatePem, ca.caCertificatePem, deviceId, first.body.id, issued.body.fingerprint);
  const challenge = await activation.challenge(first.body.id, payload.pollingSecret, "192.168.1.21");
  const statement = "TWC bootstrap activation v1\n" + first.body.id + "\n" + deviceId + "\n" + issued.body.fingerprint + "\n" + challenge.body.challenge;
  const signature = await client.signEnrollmentProof(statement);
  const firstActive = await activation.activate(first.body.id, payload.pollingSecret, { challengeId: challenge.body.challengeId, signature }, "192.168.1.21");
  await client.activateEnrollmentCertificate(first.body.id, issued.body.fingerprint, deviceId);
  const oldToken = firstActive.body.pairingToken;
  const renewedCsr = await client.createCsr("Bootstrap Test Client");
  const renewedSecret = crypto.randomBytes(32).toString("base64url"), renewedNonce = crypto.randomBytes(16).toString("hex");
  const renewedFingerprint = crypto.createHash("sha256").update(renewedCsr).digest("hex");
  const renewedSecretHash = crypto.createHash("sha256").update(renewedSecret).digest("hex");
  const renewedProof = await client.signEnrollmentProof(deviceId + "\n" + renewedFingerprint + "\n" + renewedSecretHash + "\n" + renewedNonce);
  const newRequest = { payload: { deviceId, csrPem: renewedCsr, proof: renewedProof, pollingSecret: renewedSecret, nonce: renewedNonce } };
  const renewed = await requests.create(newRequest.payload);
  assert.equal(renewed.status, 201);
  assert.equal(JSON.parse(await fs.readFile(path.join(directory, "bootstrap.json"), "utf8")).requests.at(-1).renewal, true);
  assert.equal(await requests.decide(renewed.body.id, true), true);
  const renewalIssue = await activation.poll(renewed.body.id, newRequest.payload.pollingSecret, "192.168.1.21");
  assert.equal(renewalIssue.body.state, "approved");
  assert.equal(schedulerState.isActive(deviceId, firstActive.body.certificateFingerprint), true);
  const renewalChallenge = await activation.challenge(renewed.body.id, newRequest.payload.pollingSecret, "192.168.1.21");
  const failed = await activation.activate(renewed.body.id, newRequest.payload.pollingSecret,
    { challengeId: renewalChallenge.body.challengeId, signature: "A".repeat(86) }, "192.168.1.21");
  assert.equal(failed.status, 403);
  assert.equal(schedulerState.isActive(deviceId, firstActive.body.certificateFingerprint), true);
  assert.equal(await pairings.deviceIdForToken(oldToken), deviceId);
});

async function identityMigrationFixture(directory, id = "1".repeat(64)) {
  const userData = path.join(directory, "state"); await fs.mkdir(userData, { recursive: true });
  const pairings = path.join(userData, "lan-remote-pairings.json");
  const certificates = path.join(userData, "scheduler-certificates.json");
  const assignments = path.join(userData, "client-assignments.json");
  const schedulerData = path.join(userData, "scheduler-data.json");
  await fs.writeFile(pairings, JSON.stringify([{ hash: id, expires: Date.now() + 100_000, name: "Office", address: "192.168.1.8" }]));
  await fs.writeFile(certificates, JSON.stringify({ schemaVersion: 1, clients: [{ deviceId: id, fingerprint: "a".repeat(64), status: "active" }] }));
  await fs.writeFile(assignments, JSON.stringify({ [id]: { announcements: ["schedule"], advertisements: [] } }));
  await fs.writeFile(schedulerData, JSON.stringify({ settings: { systemAudioEnabled: true, systemAudioTargets: [id] } }));
  return { userData, pairings, certificates, assignments, schedulerData, migration: new DeviceIdentityMigration({ userData, pairings, certificates, assignments, schedulerData }), id };
}

test("legacy Device IDs, certificates, assignments and system-audio targets migrate exactly and idempotently", async t => {
  const directory = await temporary(t), fixture = await identityMigrationFixture(directory);
  const before = await Promise.all([fixture.certificates, fixture.assignments, fixture.schedulerData].map(file => fs.readFile(file)));
  const inventory = await fixture.migration.inspect();
  assert.equal(inventory.inventory.format, "legacy");
  assert.equal(inventory.inventory.issues.length, 0);
  await fixture.migration.apply(inventory.inventory);
  const migrated = JSON.parse(await fs.readFile(fixture.pairings, "utf8"));
  assert.equal(migrated.schemaVersion, 2);
  assert.deepEqual(migrated.devices.map(item => item.deviceId), [fixture.id]);
  assert.deepEqual(migrated.authorizations.map(item => [item.tokenHash, item.deviceId]), [[fixture.id, fixture.id]]);
  const after = await Promise.all([fixture.certificates, fixture.assignments, fixture.schedulerData].map(file => fs.readFile(file)));
  for (let i = 0; i < before.length; i++) assert.deepEqual(after[i], before[i]);
  const committed = await fs.readFile(fixture.pairings);
  const again = await fixture.migration.inspect();
  assert.equal(again.inventory.format, "stable-device-v2");
  await fixture.migration.apply(again.inventory);
  assert.deepEqual(await fs.readFile(fixture.pairings), committed);
  const pairings = new LanPairings(() => fixture.pairings);
  const rotated = await pairings.rotateAuthorization(fixture.id);
  assert.equal(rotated.deviceId, fixture.id);
  const afterRotation = JSON.parse(await fs.readFile(fixture.pairings, "utf8"));
  assert.deepEqual(afterRotation.devices.map(item => item.deviceId), [fixture.id]);
  assert.deepEqual(JSON.parse(await fs.readFile(fixture.certificates, "utf8")).clients.map(item => item.deviceId), [fixture.id]);
  assert.deepEqual(Object.keys(JSON.parse(await fs.readFile(fixture.assignments, "utf8"))), [fixture.id]);
  assert.deepEqual(JSON.parse(await fs.readFile(fixture.schedulerData, "utf8")).settings.systemAudioTargets, [fixture.id]);
});

test("interrupted identity migration resumes from both prepared and replaced-file states", async t => {
  const directory = await temporary(t), fixture = await identityMigrationFixture(directory);
  const plan = await fixture.migration.inspect();
  const journal = path.join(fixture.userData, "device-identity-migration.txn");
  const target = Buffer.from(JSON.stringify({ schemaVersion: 2, devices: [{ deviceId: fixture.id, name: "Office", address: "192.168.1.8" }],
    authorizations: [{ tokenHash: fixture.id, deviceId: fixture.id, expires: JSON.parse(await fs.readFile(fixture.pairings, "utf8"))[0].expires, revoked: false }] }));
  const targetDigest = crypto.createHash("sha256").update(target).digest("hex");
  await fs.writeFile(journal, JSON.stringify({ schemaVersion: 1, phase: "prepared", sourceDigest: plan.inventory.sourceDigest, targetDigest }));
  await fixture.migration.apply(plan.inventory);
  assert.equal(JSON.parse(await fs.readFile(fixture.pairings, "utf8")).schemaVersion, 2);
  assert.equal(await fs.access(journal).then(() => true, () => false), false);

  const committed = await fs.readFile(fixture.pairings);
  await fs.writeFile(journal, JSON.stringify({ schemaVersion: 1, phase: "prepared", sourceDigest: plan.inventory.sourceDigest,
    targetDigest: crypto.createHash("sha256").update(committed).digest("hex") }));
  const v2 = await fixture.migration.inspect();
  await fixture.migration.apply(v2.inventory);
  assert.deepEqual(await fs.readFile(fixture.pairings), committed);
  assert.equal(await fs.access(journal).then(() => true, () => false), false);
});

test("duplicate IDs, invalid authorization hashes, and mismatched references are quarantined without rewriting pairings", async t => {
  const directory = await temporary(t), fixture = await identityMigrationFixture(directory);
  const original = await fs.readFile(fixture.pairings);
  await fs.writeFile(fixture.pairings, JSON.stringify([
    { hash: fixture.id, expires: Date.now() + 100_000 }, { hash: fixture.id, expires: Date.now() + 100_000 },
    { hash: "not-a-hash", expires: Date.now() + 100_000 },
  ]));
  const invalid = await fs.readFile(fixture.pairings);
  const inventory = await fixture.migration.inspect();
  assert.ok(inventory.inventory.issues.some(issue => issue.kind === "duplicate-legacy-device-id"));
  assert.ok(inventory.inventory.issues.some(issue => issue.kind === "invalid-legacy-authorization"));
  await assert.rejects(fixture.migration.apply(inventory.inventory), /inconsistent records/i);
  assert.deepEqual(await fs.readFile(fixture.pairings), invalid);
  const quarantine = JSON.parse(await fs.readFile(path.join(fixture.userData, "device-identity-quarantine.json"), "utf8"));
  assert.ok(quarantine.issues.length >= 2);
  assert.equal(JSON.stringify(quarantine).includes("PRIVATE KEY"), false);
  await fs.writeFile(fixture.pairings, original);
  await fs.writeFile(fixture.certificates, JSON.stringify({ schemaVersion: 1, clients: [{ deviceId: "f".repeat(64), fingerprint: "b".repeat(64), status: "active" }] }));
  const mismatched = await fixture.migration.inspect();
  assert.ok(mismatched.inventory.issues.some(issue => issue.kind === "certificate-device-mismatch"));
  await assert.rejects(fixture.migration.apply(mismatched.inventory), /inconsistent records/i);
  assert.deepEqual(await fs.readFile(fixture.pairings), original);
});

test("first startup without a settings file creates an empty registry and durably completes migration", async t => {
  const directory = await temporary(t);
  const pairings = path.join(directory, "lan-remote-pairings.json");
  const certificates = path.join(directory, "scheduler-certificates.json");
  const assignments = path.join(directory, "client-assignments.json");
  const schedulerData = path.join(directory, "scheduler-data.json");
  const inventoryFile = path.join(directory, "device-identity-migration-inventory.json");
  const paths = { userData: directory, pairings, certificates, assignments, schedulerData };
  const certificateState = JSON.stringify({ schemaVersion: 1, clients: [] });
  await fs.writeFile(certificates, certificateState);
  await fs.writeFile(inventoryFile, JSON.stringify({ migrated: false, issues: [{ kind: "scheduler-settings-missing" }] }));
  const migrated = await new DeviceIdentityMigration(paths).migrate(async () => assert.fail("No legacy source to back up"));
  assert.equal(migrated.migrated, true);
  assert.equal(migrated.format, "stable-device-v2");
  assert.deepEqual(JSON.parse(await fs.readFile(pairings, "utf8")), { schemaVersion: 2, devices: [], authorizations: [] });
  assert.deepEqual(JSON.parse(await fs.readFile(inventoryFile, "utf8")), migrated);
  assert.equal(await fs.readFile(certificates, "utf8"), certificateState);
  await assert.rejects(fs.access(schedulerData), { code: "ENOENT" });
  const restarted = await new DeviceIdentityMigration(paths).migrate(async () => assert.fail("Already migrated"));
  assert.deepEqual(restarted, migrated);
});

test("a verified backup can update the activity log while migration still rejects changed audio targets", async t => {
  const fixture = await identityMigrationFixture(await temporary(t));
  const source = await fs.readFile(fixture.pairings);
  const stable = JSON.parse(await fs.readFile(fixture.schedulerData, "utf8"));
  await assert.rejects(fixture.migration.migrate(async () => {
    await fs.writeFile(fixture.schedulerData, JSON.stringify({ settings: { systemAudioTargets: [] } }));
  }), /changed after migration inventory/);
  assert.deepEqual(await fs.readFile(fixture.pairings), source);
  await fs.writeFile(fixture.schedulerData, JSON.stringify(stable));

  const migrated = await fixture.migration.migrate(async () => {
    await fs.writeFile(fixture.schedulerData, JSON.stringify({ ...stable, logs: [{ message: "Backup completed." }] }));
  });
  assert.equal(migrated.migrated, true);
  const settings = JSON.parse(await fs.readFile(fixture.schedulerData, "utf8"));
  assert.deepEqual(settings.settings.systemAudioTargets, [fixture.id]);
  assert.equal(settings.logs[0].message, "Backup completed.");
});

test("missing settings and an invalid journal remain blocked when identity state needs review", async t => {
  const directory = await temporary(t);
  const fixture = await identityMigrationFixture(directory);
  const original = await fs.readFile(fixture.pairings);
  const settings = await fs.readFile(fixture.schedulerData);
  await fs.unlink(fixture.schedulerData);
  await assert.rejects(fixture.migration.migrate(async () => assert.fail("Review must precede backup")), /inconsistent records/);
  assert.deepEqual(await fs.readFile(fixture.pairings), original);
  assert.match(await fs.readFile(path.join(fixture.userData, "device-identity-quarantine.json"), "utf8"), /scheduler-settings-missing/);

  await fs.writeFile(fixture.schedulerData, settings);
  const journal = path.join(fixture.userData, "device-identity-migration.txn");
  const plan = await fixture.migration.inspect();
  const malformed = JSON.stringify({ schemaVersion: 1, phase: "invalid", sourceDigest: plan.inventory.sourceDigest, targetDigest: plan.inventory.targetDigest });
  await fs.writeFile(journal, malformed);
  await assert.rejects(fixture.migration.apply(), /migration journal is damaged/);
  assert.equal(await fs.readFile(journal, "utf8"), malformed);
  assert.deepEqual(await fs.readFile(fixture.pairings), original);
});

test("migration preserves administrator revocation, Forget and decommissioning without inventing devices", async t => {
  const { DeviceRevocationJournal } = require("./dist-electron/device-revocation.js");
  const fixture = await identityMigrationFixture(await temporary(t));
  const forgotten = "2".repeat(64);
  const decommissioned = "3".repeat(64);
  const legacy = JSON.parse(await fs.readFile(fixture.pairings, "utf8"));
  legacy[0].revoked = true;
  legacy.push({ hash: forgotten, expires: legacy[0].expires, revoked: true });
  await fs.writeFile(fixture.pairings, JSON.stringify(legacy));
  const journalPath = path.join(fixture.userData, "device-revocation-journal.json");
  const makeJournal = () => new DeviceRevocationJournal(journalPath, id => pairings.revokeId(id));
  const pairings = new LanPairings(() => fixture.pairings, Date.now, undefined, id => journal.isRevoked(id));
  let journal = makeJournal();
  const audit = new DeviceRevocationJournal(journalPath, async () => {});
  await audit.revokeByAdmin(fixture.id);
  await audit.forget("4".repeat(32), forgotten, "s".repeat(43));
  await audit.revokeByAdmin(decommissioned, "decommissioned");
  const previous = await fs.readFile(journalPath);
  await fixture.migration.migrate(async () => {});
  journal = makeJournal();
  await journal.reconcile();
  assert.equal(await pairings.hasDevice(fixture.id), true);
  assert.equal(await pairings.hasDevice(forgotten), true);
  assert.equal(await pairings.hasDevice(decommissioned), false);
  for (const id of [fixture.id, forgotten, decommissioned]) {
    assert.equal(await journal.isRevoked(id), true);
    assert.equal(await pairings.enrolledDevice(id), null);
  }
  assert.deepEqual(await fs.readFile(journalPath), previous);
});

test("Client will not install an issued certificate until Scheduler trust was explicitly pinned", async t => {
  const directory = await temporary(t), secureStorage = storage();
  const client = new ClientCertificateLifecycle(path.join(directory, "client", "client-certificates.json"), secureStorage, { platform: "win32" });
  await client.initialize();
  await assert.rejects(client.installCertificate("", "", "a".repeat(64)), error => error.code === "invalid-certificate" && /verify Scheduler trust/.test(error.message));
  assert.equal(client.status().fingerprint, null);
  assert.equal(client.status().trustFingerprint, null);
});

async function trustFixture(t) {
  const directory = await temporary(t), secureStorage = storage();
  const schedulerADirectory = path.join(directory, "scheduler-a");
  await fs.mkdir(schedulerADirectory);
  const schedulerA = scheduler(schedulerADirectory, secureStorage);
  const statusA = await schedulerA.initialize(["scheduler-a"]);
  const client = new ClientCertificateLifecycle(path.join(directory, "client", "client-certificates.json"), secureStorage, { platform: "win32" });
  await client.initialize();
  const trust = new TrustEnrollment(client);
  const fileA = { format: "twc-scheduler-trust", version: 1, address: "http://scheduler-a", caCertificatePem: statusA.caCertificatePem,
    fingerprint: certificateFingerprint(statusA.caCertificatePem) };
  return { directory, secureStorage, client, trust, statusA, fileA };
}

test("independent Scheduler fingerprint accepts an exact full match", async t => {
  const { client, trust, fileA } = await trustFixture(t);
  const pending = trust.stage(fileA);
  assert.equal(client.status().trustFingerprint, null);
  const result = await trust.confirm(pending.fingerprint);
  assert.equal(result.trustFingerprint, fileA.fingerprint);
  assert.equal(client.status().trustFingerprint, fileA.fingerprint);
});

test("incorrect independent fingerprint is rejected without pinning trust", async t => {
  const { client, trust, fileA } = await trustFixture(t);
  trust.stage(fileA);
  await assert.rejects(trust.confirm("0".repeat(64)), /does not exactly match/);
  assert.equal(client.status().trustFingerprint, null);
});

test("a different valid CA with its recalculated file fingerprint still fails independent verification", async t => {
  const { directory, secureStorage, client, trust, fileA } = await trustFixture(t);
  const schedulerBDirectory = path.join(directory, "scheduler-b"); await fs.mkdir(schedulerBDirectory);
  const statusB = await scheduler(schedulerBDirectory, secureStorage).initialize(["scheduler-b"]);
  const fingerprintB = certificateFingerprint(statusB.caCertificatePem);
  trust.stage({ ...fileA, caCertificatePem: statusB.caCertificatePem, fingerprint: fingerprintB });
  await assert.rejects(trust.confirm(fileA.fingerprint), /does not exactly match/);
  assert.equal(client.status().trustFingerprint, null);
});

test("modified trust file with a stale fingerprint is rejected", async t => {
  const { directory, secureStorage, client, trust, fileA } = await trustFixture(t);
  const schedulerBDirectory = path.join(directory, "scheduler-b"); await fs.mkdir(schedulerBDirectory);
  const statusB = await scheduler(schedulerBDirectory, secureStorage).initialize(["scheduler-b"]);
  assert.notEqual(statusB.caCertificatePem, fileA.caCertificatePem);
  assert.throws(() => trust.stage({ ...fileA, caCertificatePem: statusB.caCertificatePem }), /does not match/);
  assert.equal(client.status().trustFingerprint, null);
});

test("empty or incomplete independent fingerprints are rejected", async t => {
  const { client, trust, fileA } = await trustFixture(t);
  trust.stage(fileA);
  for (const value of ["", "a".repeat(63), "A".repeat(64)]) {
    assert.equal(matchesIndependentFingerprint(fileA.fingerprint, value), false);
    await assert.rejects(trust.confirm(value), /does not exactly match/);
  }
  assert.equal(client.status().trustFingerprint, null);
});

test("cancelled fingerprint verification leaves the Client untrusted", async t => {
  const { client, trust, fileA } = await trustFixture(t);
  trust.stage(fileA);
  trust.cancel();
  await assert.rejects(trust.confirm(fileA.fingerprint), /No Scheduler trust verification is pending/);
  assert.equal(client.status().trustFingerprint, null);
});

test("a pinned Scheduler CA cannot be replaced without an authorized reset", async t => {
  const { directory, secureStorage, client, trust, fileA } = await trustFixture(t);
  const schedulerBDirectory = path.join(directory, "scheduler-b"); await fs.mkdir(schedulerBDirectory);
  const statusB = await scheduler(schedulerBDirectory, secureStorage).initialize(["scheduler-b"]);
  await client.setTrustIdentity(fileA.caCertificatePem, fileA.fingerprint);
  const replacement = { ...fileA, caCertificatePem: statusB.caCertificatePem, fingerprint: certificateFingerprint(statusB.caCertificatePem) };
  assert.throws(() => trust.stage(replacement), /different Scheduler CA is already pinned/);
  await assert.rejects(client.setTrustIdentity(replacement.caCertificatePem, replacement.fingerprint), /different Scheduler trust identity/);
  assert.equal(client.status().trustFingerprint, fileA.fingerprint);
});

test("renewal preserves device association and revocation survives restart", async t => {
  const directory = await temporary(t), secureStorage = storage();
  let clock = Date.now();
  const main = scheduler(directory, secureStorage, () => clock);
  await main.initialize(["192.168.10.3"]);
  const deviceId = "b".repeat(64);
  const client = new ClientCertificateLifecycle(path.join(directory, "client.json"), secureStorage, { platform: "win32" });
  await client.initialize(deviceId);
  const first = await main.issueClientCertificate(deviceId, await client.createCsr());
  await main.activateClientCertificate(deviceId, first.fingerprint);
  assert.equal(main.renewalDue(deviceId, first.fingerprint), false);
  clock += 61 * 24 * 60 * 60 * 1000;
  assert.equal(main.renewalDue(deviceId, first.fingerprint), true);
  clock = Date.now();
  const renewed = await main.renewClientCertificate(deviceId, await client.createCsr());
  assert.notEqual(renewed.fingerprint, first.fingerprint);
  assert.equal(renewed.status, "pending");
  assert.equal(main.certificateMetadata(deviceId).find(item => item.fingerprint === first.fingerprint).status, "active");
  await main.activateClientCertificate(deviceId, renewed.fingerprint);
  assert.equal(main.certificateMetadata(deviceId).find(item => item.fingerprint === first.fingerprint).status, "superseded");
  assert.equal(main.certificateMetadata(deviceId).find(item => item.fingerprint === renewed.fingerprint).lastRenewalAt !== null, true);
  await main.revokeClientCertificate(deviceId, renewed.fingerprint);
  assert.equal(main.isRevoked(deviceId, renewed.fingerprint), true);
  const restarted = scheduler(directory, secureStorage);
  await restarted.initialize(["192.168.10.3"]);
  assert.equal(restarted.isRevoked(deviceId, renewed.fingerprint), true);
  assert.equal(restarted.certificateMetadata(deviceId).find(item => item.fingerprint === renewed.fingerprint).revokedAt !== null, true);
});

test("missing Client identity after initialization enters recovery instead of generating a new key", async t => {
  const directory = await temporary(t), secureStorage = storage();
  const file = path.join(directory, "client-certificates.json");
  const client = new ClientCertificateLifecycle(file, secureStorage, { platform: "win32" });
  await client.initialize();
  await fs.unlink(file);
  const restarted = new ClientCertificateLifecycle(file, secureStorage, { platform: "win32" });
  await assert.rejects(restarted.initialize(), error => error.code === "recovery-required");
  assert.equal(restarted.status().recoveryRequired, true);
  assert.equal(await fs.stat(file).then(() => true, () => false), false);
});

test("protected Client identity loads with the original storage and stays intact when storage cannot decrypt it", async t => {
  const directory = await temporary(t), originalStorage = storage();
  const file = path.join(directory, "client-certificates.json");
  const first = new ClientCertificateLifecycle(file, originalStorage, { platform: "win32" });
  const created = await first.initialize();
  const bytes = await fs.readFile(file);
  const wrongStorage = new ClientCertificateLifecycle(file, storage(), { platform: "win32" });
  await assert.rejects(wrongStorage.initialize(), /private-key storage could not be decrypted/);
  assert.equal(wrongStorage.status().recoveryRequired, true);
  assert.deepEqual(await fs.readFile(file), bytes);

  const unavailable = new ClientCertificateLifecycle(file, { isAsyncEncryptionAvailable: async () => false }, { platform: "win32" });
  await assert.rejects(unavailable.initialize(), error => error.code === "storage-unavailable");
  assert.deepEqual(await fs.readFile(file), bytes);

  const mismatch = new ClientCertificateLifecycle(file, originalStorage, { platform: "win32" });
  await assert.rejects(mismatch.initialize("a".repeat(64)), /does not match the Client's stable Device ID/);
  assert.deepEqual(await fs.readFile(file), bytes);

  const reopened = new ClientCertificateLifecycle(file, originalStorage, { platform: "win32" });
  assert.equal((await reopened.initialize()).deviceId, created.deviceId);
  assert.equal(await reopened.validateSaved(), true);
  assert.deepEqual(await fs.readFile(file), bytes);
});

test("an older protected key can be associated with a verified legacy Device ID without rotating the key", async t => {
  const directory = await temporary(t), secureStorage = storage();
  const file = path.join(directory, "client-certificates.json");
  await new ClientCertificateLifecycle(file, secureStorage, { platform: "win32" }).initialize();
  const old = JSON.parse(await fs.readFile(file, "utf8"));
  const { deviceId, ...legacy } = old;
  await fs.writeFile(file, JSON.stringify({ ...legacy, schemaVersion: 1 }));
  const preserved = await fs.readFile(file);
  const legacyId = "b".repeat(64);
  const client = new ClientCertificateLifecycle(file, secureStorage, { platform: "win32" });
  assert.equal((await client.initialize(legacyId)).deviceId, null);
  assert.deepEqual(await fs.readFile(file), preserved);
  await client.ensureDeviceId(legacyId);
  const saved = JSON.parse(await fs.readFile(file, "utf8"));
  assert.equal(saved.deviceId, legacyId);
  assert.notEqual(saved.deviceId, deviceId);
  assert.equal(saved.encryptedPrivateKey, old.encryptedPrivateKey);
  assert.equal(saved.publicKeyPem, old.publicKeyPem);
  const restarted = new ClientCertificateLifecycle(file, secureStorage, { platform: "win32" });
  assert.equal((await restarted.initialize(legacyId)).deviceId, legacyId);
});

test("missing protected identity cannot generate a new key when other state requires recovery", async t => {
  const directory = await temporary(t);
  const file = path.join(directory, "client-certificates.json");
  const client = new ClientCertificateLifecycle(file, storage(), { platform: "win32" });
  await assert.rejects(client.initialize(null, { allowCreate: false }), /while pairing or enrollment state requires recovery/);
  assert.deepEqual(await fs.readdir(directory), []);
});

test("corrupt or undecryptable authority storage requires recovery and is never replaced", async t => {
  const directory = await temporary(t), secureStorage = storage();
  const first = scheduler(directory, secureStorage);
  await first.initialize(["192.168.10.3"]);
  const file = path.join(directory, "scheduler-certificates.json");
  const original = await fs.readFile(file, "utf8");
  const badStorage = { ...secureStorage, decryptString: () => { throw new Error("decrypt failed"); } };
  await assert.rejects(scheduler(directory, badStorage).initialize(["192.168.10.3"]), error => error instanceof CertificateLifecycleError && error.code === "recovery-required");
  assert.equal(await fs.readFile(file, "utf8"), original);
});

test("unavailable protected storage fails closed", async t => {
  const directory = await temporary(t);
  await assert.rejects(new SchedulerCertificateLifecycle(path.join(directory, "state.json"), path.join(directory, "marker"), storage(),
    { secureStorageAvailable: () => false, platform: "win32" }).initialize(["192.168.10.3"]),
  error => error.code === "storage-unavailable");
  const client = new ClientCertificateLifecycle(path.join(directory, "client.json"), storage(), { platform: "linux" });
  await assert.rejects(client.initialize(), error => error.code === "storage-unavailable");
});

test("HTTPS LAN server requires an active paired Client certificate and terminates revoked sessions", async t => {
  const http = require("node:http");
  const https = require("node:https");
  const { hostname } = require("node:os");
  const { findLanNetwork, LanRemote } = require("./dist-electron/lan-remote.js");
  const { LanPairings } = require("./dist-electron/lan-pairing.js");
  const { SystemAudio } = require("./dist-electron/system-audio.js");
  const { ClientSync } = require("./dist-electron/client-sync.js");
  const { DeviceRevocationJournal } = require("./dist-electron/device-revocation.js");
  const network = findLanNetwork();
  if (!network) return t.skip("No private IPv4 LAN interface available for the TLS integration test");
  const directory = await temporary(t), secureStorage = storage();
  const schedulerDirectory = path.join(directory, "scheduler"); await fs.mkdir(schedulerDirectory);
  const schedulerState = scheduler(schedulerDirectory, secureStorage);
  const authority = await schedulerState.initialize([network.address, hostname(), "localhost"]);
  const pairingFile = path.join(directory, "pairings.json");
  const schedulerData = path.join(directory, "scheduler-data.json");
  const migration = new DeviceIdentityMigration({ userData: directory, pairings: pairingFile,
    certificates: path.join(schedulerDirectory, "scheduler-certificates.json"),
    assignments: path.join(directory, "assignments.json"), schedulerData });
  const pairings = new LanPairings(() => pairingFile);
  const systemAudio = new SystemAudio();
  const { ClientAudioQueue } = require("./dist-electron/client-audio.js");
  const audioQueue = new ClientAudioQueue();
  const sync = new ClientSync({ assignmentFile: () => path.join(directory, "assignments.json"),
    readStore: async () => ({ settings: { schedulerEnabled: true }, schedules: [], exceptions: [], playlists: [], announcements: [],
      announcementSchedules: [], advertisements: [], advertisementSchedules: [] }),
    statAudio: async () => "unused", readAudio: async () => ({ bytes: Buffer.alloc(0), mime: "audio/wav" }), report: async () => {} });
  let playbackCommands = 0;
  let revocations;
  const bootstrapRequests = new BootstrapEnrollments(path.join(directory, "bootstrap-requests.json"), {
    deviceExists: id => pairings.hasDevice(id),
    deviceRevoked: id => revocations.isRevoked(id),
  });
  const fixedPorts = process.env.TWC_VERIFY_DEFAULT_LAN_PORTS === "1";
  const bootstrap = new LanBootstrapListener(bootstrapRequests, fixedPorts ? 38945 : 0);
  const remote = new LanRemote({ bootstrap, pairings, systemAudio, certificates: schedulerState, clientSync: sync,
    revocations: { forget: (...args) => revocations.forget(...args), isRevoked: id => revocations.isRevoked(id) },
    clientAudio: { queue: audioQueue, read: async () => ({ bytes: Buffer.from("audio"), mime: "audio/wav" }) },
    playback: async () => null, control: async () => { playbackCommands++; return null; }, blocked: async () => null,
    dashboard: async () => ({ spotify: "disconnected", announcement: false, advertisement: false, blocked: null }) }, fixedPorts ? 38942 : 0);
  revocations = new DeviceRevocationJournal(path.join(directory, "device-revocation-journal.json"), async id => {
    const records = schedulerState.certificateMetadata(id);
    for (const item of records) remote.disconnectCertificate(item.fingerprint);
    for (const item of records) if (item.status !== "revoked") await schedulerState.revokeClientCertificate(id, item.fingerprint);
    await pairings.revokeId(id); audioQueue.revokeId(id); systemAudio.remove(id);
  });
  t.after(async () => { await remote.close(); await fs.rm(directory, { recursive: true, force: true }); });
  const startLan = async () => {
    await migration.migrate(async () => assert.fail("No legacy source to back up"));
    await revocations.reconcile();
    await Promise.all([remote.configure(true), remote.configure(true)]);
  };
  await fs.writeFile(schedulerData, JSON.stringify({ settings: { systemAudioTargets: ["a".repeat(64)] } }));
  await assert.rejects(startLan(), /migration found inconsistent records/);
  assert.equal(remote.status().online, false);
  assert.equal(remote.status().secureOnline, false);
  assert.equal(remote.status().bootstrapOnline, false);
  await fs.writeFile(schedulerData, JSON.stringify({ settings: { systemAudioTargets: [] } }));
  await startLan();
  const secure = remote.status();
  assert.equal(secure.online, true, secure.error);
  assert.equal(secure.secureOnline, true, secure.secureError);
  assert.equal(secure.bootstrapOnline, true, secure.bootstrapError);
  const bootstrapPort = bootstrap.status().port;
  if (fixedPorts) {
    assert.equal(new URL(secure.url).port, "38942");
    assert.equal(new URL(secure.secureUrl).port, "38944");
    assert.equal(bootstrapPort, 38945);
  }
  await Promise.all([remote.configure(true), remote.configure(true)]);
  assert.deepEqual(remote.status(), secure);
  assert.equal(bootstrap.status().port, bootstrapPort);
  const token = await pairings.issue("TLS test Client", network.address);
  const deviceId = crypto.createHash("sha256").update(token).digest("hex");
  const enroll = async (id, name, issuer = schedulerState, caPem = authority.caCertificatePem, activate = true, install = true, secureEnrollment = false) => {
    const clientFile = path.join(directory, `client-${crypto.randomBytes(4).toString("hex")}`, "client-certificates.json");
    const client = new ClientCertificateLifecycle(clientFile, secureStorage, { platform: "win32" });
    await client.initialize(id);
    const csr = await client.createCsr(name);
    const issued = secureEnrollment
      ? await issuer.issueEnrollmentClientCertificate(crypto.randomBytes(16).toString("hex"), id, csr)
      : await issuer.issueClientCertificate(id, csr);
    if (activate) await issuer.activateClientCertificate(id, issued.fingerprint);
    await client.setTrustIdentity(caPem, certificateFingerprint(caPem));
    if (install) await client.installCertificate(issued.certificatePem, caPem, id);
    const clientRecord = JSON.parse(await fs.readFile(clientFile, "utf8"));
    const key = await secureStorage.decryptStringAsync(Buffer.from(clientRecord.encryptedPrivateKey, "base64"));
    return { issued, key: key.result, client };
  };
  const readResponse = async response => {
    const chunks = [];
    for await (const chunk of response) chunks.push(chunk);
    return Buffer.concat(chunks).toString("utf8");
  };
  const activeClient = await enroll(deviceId, deviceId, schedulerState, authority.caCertificatePem, true, true, true);
  const legacyHttp = (route, authorization) => new Promise((resolve, reject) => {
    const req = http.request(new URL(route, secure.url), { headers: { Authorization: authorization }, timeout: 4000 }, resolve);
    req.on("error", reject); req.end();
  });
  async function legacyPost(route, key, id) {
    const response = await new Promise((resolve, reject) => {
      const req = http.request(new URL(route, secure.url), {
        method: "POST",
        headers: { Authorization: `Request ${key}`, ...(id ? { "X-TWC-Device-ID": id, "X-TWC-Client": "Test Legacy" } : {}) },
        timeout: 4000,
      }, resolve);
      req.on("error", reject);
      req.end();
    });
    return { status: response.statusCode, body: JSON.parse(await readResponse(response)) };
  }
  const postPairing = (key, id) => legacyPost("/api/pairing.request", key, id);
  const claimPairing = key => legacyPost("/api/pairing.claim", key);
  const makeKey = () => crypto.randomBytes(32).toString("base64url");
  const certificateFreeId = crypto.randomBytes(32).toString("hex");
  const legacyKey = makeKey();
  assert.equal((await postPairing(legacyKey, certificateFreeId)).status, 201);
  assert.equal((await claimPairing(legacyKey)).body.status, "pending");
  let legacyRequestRow = (await pairings.management(true)).requests[0];
  assert.equal(legacyRequestRow.deviceId, certificateFreeId);
  assert.equal(pairings.decide(legacyRequestRow.id, true), true);
  const claimed = (await claimPairing(legacyKey)).body;
  assert.equal(claimed.status, "approved");
  assert.equal(claimed.deviceId, certificateFreeId);
  assert.equal(await pairings.deviceIdForToken(claimed.token), certificateFreeId);
  await pairings.revoke(claimed.token);
  const orphaned = await postPairing(makeKey(), certificateFreeId);
  assert.equal(orphaned.status, 409);
  assert.match(orphaned.body.error, /legacy authorization revoked/);

  const certificateRejection = await postPairing(makeKey(), deviceId);
  assert.equal(certificateRejection.status, 409);
  assert.match(certificateRejection.body.error, /certificate history/);

  const { payload } = await makeBootstrapRequest(directory, secureStorage);
  const conflictingLegacyKey = makeKey();
  assert.equal((await postPairing(conflictingLegacyKey, payload.deviceId)).status, 201);
  legacyRequestRow = (await pairings.management(true)).requests[0];
  assert.equal(pairings.decide(legacyRequestRow.id, true), true);
  const enrollment = await bootstrapRequests.create(payload);
  assert.equal(enrollment.status, 201);
  const deniedClaim = (await claimPairing(conflictingLegacyKey)).body;
  assert.equal(deniedClaim.status, "blocked");
  assert.match(deniedClaim.error, /secure enrollment request awaiting completion/);
  assert.equal(await pairings.hasDevice(payload.deviceId), false);
  assert.equal(await bootstrapRequests.decide(enrollment.body.id, false), true);
  assert.equal((await postPairing(makeKey(), payload.deviceId)).status, 201);

  const secureOverHttp = await legacyHttp("/api/playback.getStatus", `Pairing ${token}`);
  assert.equal(secureOverHttp.statusCode, 403);
  await readResponse(secureOverHttp);
  const legacyToken = await pairings.issue("Legacy HTTP Client", network.address);
  const legacyHttpStatus = await legacyHttp("/api/playback.getStatus", `Pairing ${legacyToken}`);
  assert.equal(legacyHttpStatus.statusCode, 200);
  await readResponse(legacyHttpStatus);
  const { createMtlTransport } = require("./remote-client/mtls-transport.cjs");
  const bridge = createMtlTransport({ getAddress: () => `http://${network.address}:38942`, securePort: Number(new URL(secure.secureUrl).port),
    getCredentials: host => activeClient.client.transportCredentials(host) });
  const bridgedStatus = await bridge.request(bridge.secureOrigin(`http://${network.address}:38942`) + "/api/playback.getStatus",
    { headers: { Authorization: `Pairing ${token}` } });
  assert.equal(bridgedStatus.status, 200);
  assert.equal(typeof (await bridgedStatus.json()).status, "object");
  const url = new URL(secure.secureUrl);
  const request = (route, { credential = activeClient, authorization = `Pairing ${token}`, method = "GET", host = url.host, origin } = {}) => new Promise((resolve, reject) => {
    const req = https.request(new URL(route, url), { ca: authority.caCertificatePem, servername: hostname(),
      ...(credential ? { cert: credential.issued.certificatePem, key: credential.key } : {}), method,
      headers: { Host: host, Authorization: authorization, ...(origin ? { Origin: origin } : {}) }, timeout: 4000 }, resolve);
    req.on("error", reject); req.end();
  });
  await assert.rejects(request("/api/playback.getStatus", { credential: null }), /certificate|required|alert/i);
  const valid = await request("/api/playback.getStatus");
  assert.equal(valid.statusCode, 200);
  await readResponse(valid);
  const wrongPairing = await request("/api/playback.getStatus", { authorization: "Pairing " + "A".repeat(43) });
  assert.equal(wrongPairing.statusCode, 401);
  await readResponse(wrongPairing);
  const wrongHost = await request("/api/playback.getStatus", { host: "example.invalid" });
  assert.equal(wrongHost.statusCode, 403);
  await readResponse(wrongHost);
  const wrongOrigin = await request("/api/playback.getStatus", { origin: `http://${url.host}` });
  assert.equal(wrongOrigin.statusCode, 403);
  await readResponse(wrongOrigin);
  const dashboard = await request("/controller");
  assert.equal(dashboard.statusCode, 200);
  await readResponse(dashboard);
  const playback = await request("/api/playback.play", { method: "POST" });
  assert.equal(playback.statusCode, 200);
  await readResponse(playback);
  assert.equal(playbackCommands, 1);
  const audioPoll = await request("/api/client-audio.poll", { method: "POST" });
  assert.equal(audioPoll.statusCode, 200);
  await readResponse(audioPoll);
  const syncManifest = await request("/api/client-audio.sync");
  assert.equal(syncManifest.statusCode, 200);
  await readResponse(syncManifest);
  const priorCertificate = activeClient.issued;
  const renewalRequestId = crypto.randomBytes(16).toString("hex");
  const renewalCsr = await activeClient.client.createCsr(deviceId);
  assert.equal(await schedulerState.renewalCsrMatchesActiveCertificate(deviceId, renewalCsr), true);
  const renewedCertificate = await schedulerState.issueEnrollmentClientCertificate(renewalRequestId, deviceId, renewalCsr);
  assert.equal(renewedCertificate.status, "pending");
  assert.equal(schedulerState.certificateMetadata(deviceId).find(item => item.fingerprint === priorCertificate.fingerprint).status, "active");
  await schedulerState.activateClientCertificate(deviceId, renewedCertificate.fingerprint);
  await activeClient.client.installCertificate(renewedCertificate.certificatePem, authority.caCertificatePem, deviceId);
  activeClient.issued = renewedCertificate;
  await activeClient.client.transportCredentials(network.address);
  const afterRenewal = await request("/api/playback.getStatus");
  assert.equal(afterRenewal.statusCode, 200);
  await readResponse(afterRenewal);
  assert.equal(schedulerState.certificateMetadata(deviceId).find(item => item.fingerprint === priorCertificate.fingerprint).status, "superseded");
  const supersededCertificate = await request("/api/playback.getStatus", { credential: { ...activeClient, issued: priorCertificate } });
  assert.equal(supersededCertificate.statusCode, 403);
  await readResponse(supersededCertificate);
  const pendingToken = await pairings.issue("Pending Client", network.address);
  const pendingId = crypto.createHash("sha256").update(pendingToken).digest("hex");
  const pending = await enroll(pendingId, "Pending Client", schedulerState, authority.caCertificatePem, false);
  const pendingResponse = await request("/api/playback.getStatus", { credential: pending, authorization: `Pairing ${pendingToken}` });
  assert.equal(pendingResponse.statusCode, 403);
  await readResponse(pendingResponse);
  const unknownId = "c".repeat(64);
  const unknown = await enroll(unknownId, "Unknown Client");
  const unknownResponse = await request("/api/playback.getStatus", { credential: unknown, authorization: "Bearer " + secure.accessCode });
  assert.equal(unknownResponse.statusCode, 403);
  await readResponse(unknownResponse);
  const expiredToken = await pairings.issue("Expired Client", network.address);
  const expiredId = crypto.createHash("sha256").update(expiredToken).digest("hex");
  const { Pkcs10CertificateRequest, X509Certificate, X509CertificateGenerator, BasicConstraintsExtension,
    ExtendedKeyUsage, ExtendedKeyUsageExtension, KeyUsageFlags, KeyUsagesExtension } = require("@peculiar/x509");
  const expiredClientFile = path.join(directory, "expired-client", "client-certificates.json");
  const expiredClient = new ClientCertificateLifecycle(expiredClientFile, secureStorage, { platform: "win32" });
  await expiredClient.initialize();
  const expiredCsr = new Pkcs10CertificateRequest(await expiredClient.createCsr("Expired Client"));
  const caState = JSON.parse(await fs.readFile(path.join(schedulerDirectory, "scheduler-certificates.json"), "utf8"));
  const caPrivatePem = secureStorage.decryptString(Buffer.from(caState.ca.encryptedPrivateKey, "base64"));
  const caPrivateKey = await crypto.webcrypto.subtle.importKey("pkcs8", crypto.createPrivateKey(caPrivatePem).export({ type: "pkcs8", format: "der" }),
    { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
  const expiredAt = Date.now() - 180 * 24 * 60 * 60 * 1000;
  const expiredCertificate = await X509CertificateGenerator.create({ subject: `CN=TWC Spotify Client ${expiredId.slice(0, 12)}`,
    issuer: new X509Certificate(authority.caCertificatePem).subjectName, publicKey: expiredCsr.publicKey, signingKey: caPrivateKey,
    signingAlgorithm: { name: "ECDSA", namedCurve: "P-256", hash: "SHA-256" },
    notBefore: new Date(expiredAt - 60_000), notAfter: new Date(expiredAt + 90 * 24 * 60 * 60 * 1000),
    extensions: [new BasicConstraintsExtension(false), new KeyUsagesExtension(KeyUsageFlags.digitalSignature),
      new ExtendedKeyUsageExtension([ExtendedKeyUsage.clientAuth])] });
  const expiredRecord = JSON.parse(await fs.readFile(expiredClientFile, "utf8"));
  const expiredKey = await secureStorage.decryptStringAsync(Buffer.from(expiredRecord.encryptedPrivateKey, "base64"));
  const expired = { issued: { certificatePem: expiredCertificate.toString("pem") }, key: expiredKey.result };
  await assert.rejects(request("/api/playback.getStatus", { credential: expired, authorization: `Pairing ${expiredToken}` }), /certificate|expired|alert|socket hang up/i);
  const otherDirectory = path.join(directory, "other-scheduler"); await fs.mkdir(otherDirectory);
  const otherScheduler = scheduler(otherDirectory, secureStorage);
  const otherAuthority = await otherScheduler.initialize([network.address, "other-scheduler"]);
  const untrustedScheduler = createMtlTransport({ getAddress: () => `http://${network.address}:38942`, securePort: Number(new URL(secure.secureUrl).port),
    getCredentials: async host => ({ ...await activeClient.client.transportCredentials(host), ca: otherAuthority.caCertificatePem }) });
  await assert.rejects(untrustedScheduler.request(untrustedScheduler.secureOrigin(`http://${network.address}:38942`) + "/api/playback.getStatus",
    { headers: { Authorization: `Pairing ${token}` } }), /certificate|issuer|signature|self-signed/i);
  const other = await enroll("d".repeat(64), "Untrusted Client", otherScheduler, otherAuthority.caCertificatePem);
  await assert.rejects(request("/api/playback.getStatus", { credential: other }), /certificate|alert|unknown ca|socket hang up/i);
  systemAudio.configure(true, [deviceId]);
  systemAudio.codec = "pcm";
  const stream = await bridge.request(bridge.secureOrigin(`http://${network.address}:38942`) + "/api/system-audio",
    { headers: { Authorization: `Pairing ${token}`, "X-TWC-Audio-Version": "3" } });
  assert.equal(stream.status, 200);
  const streamEnded = (async () => { try { for await (const _chunk of stream.body) {} } catch {} })();
  const forgetId = crypto.randomBytes(16).toString("hex"), retrySecret = crypto.randomBytes(32).toString("base64url");
  await assert.rejects(bridge.request(bridge.secureOrigin(`http://${network.address}:38942`) + "/api/client-forget",
    { method: "POST", headers: { Authorization: `Forget ${forgetId} ${retrySecret}` } }));
  const forgetConfirmed = await bridge.request(bridge.secureOrigin(`http://${network.address}:38942`) + "/api/client-forget",
    { method: "POST", headers: { Authorization: `Forget ${forgetId} ${retrySecret}` } });
  assert.equal(forgetConfirmed.status, 200);
  assert.deepEqual(await forgetConfirmed.json(), { operationId: forgetId, state: "committed" });
  await streamEnded;
  const revoked = await request("/api/playback.getStatus");
  assert.equal(revoked.statusCode, 403);
  await readResponse(revoked);
});

test("durable device revocation journals resume idempotently and hash Forget retry secrets", async t => {
  const { DeviceRevocationJournal } = require("./dist-electron/device-revocation.js");
  const directory = await temporary(t), file = path.join(directory, "device-revocation-journal.json");
  const deviceId = crypto.randomBytes(32).toString("hex"), operationId = crypto.randomBytes(16).toString("hex");
  const retrySecret = crypto.randomBytes(32).toString("base64url");
  let fail = true, effects = 0;
  const journal = new DeviceRevocationJournal(file, async id => {
    assert.equal(id, deviceId); effects++;
    if (fail) { fail = false; throw new Error("simulated interrupted revocation"); }
  });
  await assert.rejects(journal.forget(operationId, deviceId, retrySecret), /simulated/);
  assert.equal(await journal.isRevoked(deviceId), true);
  const saved = await fs.readFile(file, "utf8");
  assert.equal(saved.includes(retrySecret), false);
  assert.equal(JSON.parse(saved).records[0].state, "pending");
  assert.deepEqual(await journal.forget(operationId, deviceId, retrySecret), { operationId, state: "committed" });
  assert.deepEqual(await journal.forget(operationId, deviceId, retrySecret), { operationId, state: "committed" });
  assert.equal(effects, 2);
  await assert.rejects(journal.forget(operationId, deviceId, crypto.randomBytes(32).toString("base64url")), /authorization/);
  const admin = await journal.revokeByAdmin(deviceId);
  assert.equal(admin.state, "committed");
  const restarted = new DeviceRevocationJournal(file, async () => { effects++; });
  await restarted.reconcile();
  assert.equal((await restarted.snapshot()).records.every(item => item.state === "committed"), true);
  // Startup re-applies committed tombstones before listeners become available.
  assert.equal(effects, 4);
  const secondDevice = crypto.randomBytes(32).toString("hex"), concurrentFile = path.join(directory, "concurrent-journal.json");
  let concurrentEffects = 0;
  const concurrent = new DeviceRevocationJournal(concurrentFile, async id => {
    assert.equal(id, secondDevice); concurrentEffects++;
    await new Promise(resolve => setTimeout(resolve, 5));
  });
  const concurrentId = crypto.randomBytes(16).toString("hex"), concurrentSecret = crypto.randomBytes(32).toString("base64url");
  const results = await Promise.all([concurrent.forget(concurrentId, secondDevice, concurrentSecret), concurrent.revokeByAdmin(secondDevice)]);
  assert.equal(results.every(result => result.state === "committed"), true);
  assert.equal(concurrentEffects, 2);
  assert.equal((await concurrent.snapshot()).records.length, 2);
  const { LanPairings } = require("./dist-electron/lan-pairing.js");
  let tombstoned = false;
  const guardedPairings = new LanPairings(() => path.join(directory, "guarded-pairings.json"), Date.now, undefined,
    async id => tombstoned && id === deviceId);
  const existing = await guardedPairings.issueForDevice(deviceId, "Client");
  tombstoned = true;
  assert.equal(await guardedPairings.issueForDevice(deviceId, "Client"), null);
  assert.equal(await guardedPairings.rotateAuthorization(deviceId), null);
  assert.equal(await guardedPairings.activateEnrollmentAuthorizationHash(deviceId, "Client", "", "f".repeat(64), operationId), false);
  assert.equal(await guardedPairings.deviceIdForToken(existing.token), deviceId);
});

test("Client Forget retry state survives restart only as safeStorage ciphertext and rejects mismatches", async t => {
  const { ForgetOperationStore } = require("./remote-client/forget-operation.cjs");
  const directory = await temporary(t), secureStorage = storage();
  await fs.mkdir(path.join(directory, "scheduler"));
  const authority = await scheduler(path.join(directory, "scheduler"), secureStorage).initialize(["192.168.1.20", "localhost"]);
  const file = path.join(directory, "client-forget.bin"), store = new ForgetOperationStore(file, secureStorage);
  const value = { schemaVersion: 1, operationId: crypto.randomBytes(16).toString("hex"), deviceId: crypto.randomBytes(32).toString("hex"),
    schedulerAddress: "http://192.168.1.20:38942", caFingerprint: certificateFingerprint(authority.caCertificatePem),
    caCertificatePem: authority.caCertificatePem, replacementDeviceId: null, createdAt: Date.now(), state: "pending",
    retrySecret: crypto.randomBytes(32).toString("base64url") };
  await store.save(value);
  const raw = await fs.readFile(file, "utf8");
  assert.equal(raw.includes(value.retrySecret), false);
  const restarted = new ForgetOperationStore(file, secureStorage);
  assert.deepEqual(await restarted.load(), value);
  assert.equal("retrySecret" in restarted.publicView(value), false);
  const corrupt = new ForgetOperationStore(file, { isAsyncEncryptionAvailable: async () => true, decryptStringAsync: async () => { throw new Error("bad ciphertext"); } });
  await assert.rejects(corrupt.load(), /cannot be decrypted/);
  const unavailable = new ForgetOperationStore(file, { isAsyncEncryptionAvailable: async () => false });
  await assert.rejects(unavailable.load(), /secure storage is unavailable/);
});

test("bootstrap HTTPS binds only to the selected LAN interface and exposes only limited authenticated routes", async t => {
  const https = require("node:https");
  const { requestBootstrapHttps } = require("./remote-client/bootstrap-transport.cjs");
  const { hostname } = require("node:os");
  const { findLanNetwork, LanRemote } = require("./dist-electron/lan-remote.js");
  const network = findLanNetwork();
  if (!network) return t.skip("No private IPv4 LAN interface available for the bootstrap TLS integration test");
  const directory = await temporary(t), secureStorage = storage();
  const schedulerState = scheduler(directory, secureStorage);
  const authority = await schedulerState.initialize([network.address, hostname(), "localhost"]);
  const manager = new BootstrapEnrollments(path.join(directory, "bootstrap-enrollment-requests.json"));
  const listener = new LanBootstrapListener(manager, 0);
  t.after(async () => { await listener.close(); await fs.rm(directory, { recursive: true, force: true }); });
  await listener.configure(true, network, await schedulerState.serverTlsMaterial());
  const { address, port, online } = listener.status();
  assert.equal(online, true);
  assert.equal(address, network.address);
  const request = (route, { method = "GET", body, headers = {}, ca = authority.caCertificatePem, targetPort = port } = {}) => new Promise((resolve, reject) => {
    const bytes = body === undefined ? null : Buffer.from(JSON.stringify(body));
    const req = https.request({ hostname: network.address, port: targetPort, path: route, method, ca, rejectUnauthorized: true, minVersion: "TLSv1.2",
      headers: { ...(bytes ? { "Content-Type": "application/json", "Content-Length": String(bytes.length) } : {}), ...headers } }, response => {
      const chunks = []; response.on("data", chunk => chunks.push(chunk)); response.on("end", () => resolve({ status: response.statusCode, headers: response.headers, body: Buffer.concat(chunks).toString("utf8") }));
    });
    req.on("error", reject); req.end(bytes || undefined);
  });
  const unknown = await request("/api/playback.getStatus");
  assert.equal(unknown.status, 404);
  assert.equal(unknown.headers["access-control-allow-origin"], undefined);
  assert.equal((await request("/bootstrap/v1/requests", { method: "OPTIONS" })).status, 404);
  assert.equal((await request("/bootstrap/v1/requests", { headers: { Host: "192.0.2.5:" + port } })).status, 403);
  assert.equal((await request("/bootstrap/v1/requests", { headers: { "X-Forwarded-For": "192.168.1.20" } })).status, 403);
  assert.equal((await request("/bootstrap/v1/requests", { headers: { Origin: "https://example.invalid" } })).status, 403);
  await assert.rejects(requestBootstrapHttps(`http://${network.address}:38942`, "-----BEGIN CERTIFICATE-----\nMAA=\n-----END CERTIFICATE-----",
    "/bootstrap/v1/requests/00000000000000000000000000000000", "GET", null, null, port));
  const wrongSanDirectory = path.join(directory, "wrong-san"); await fs.mkdir(wrongSanDirectory);
  const wrongSanScheduler = scheduler(wrongSanDirectory, secureStorage);
  const wrongSanAuthority = await wrongSanScheduler.initialize(["localhost"]);
  const wrongSanListener = new LanBootstrapListener(new BootstrapEnrollments(path.join(wrongSanDirectory, "bootstrap.json")), 0);
  await wrongSanListener.configure(true, network, await wrongSanScheduler.serverTlsMaterial());
  t.after(() => wrongSanListener.close());
  await assert.rejects(requestBootstrapHttps(`http://${network.address}:38942`, wrongSanAuthority.caCertificatePem,
    "/bootstrap/v1/requests/00000000000000000000000000000000", "GET", null, null, wrongSanListener.status().port));

  const { payload } = await makeBootstrapRequest(directory, secureStorage);
  const created = await requestBootstrapHttps(`http://${network.address}:38942`, authority.caCertificatePem,
    "/bootstrap/v1/requests", "POST", payload, null, port);
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const safe = created.body;
  assert.equal(safe.deviceId, payload.deviceId);
  assert.equal(safe.code.length, 6);
  assert.equal(JSON.stringify(created.body).includes(payload.pollingSecret), false);
  assert.equal((await request(`/bootstrap/v1/requests/${safe.id}/approve`, { method: "POST" })).status, 404);
  const poll = await requestBootstrapHttps(`http://${network.address}:38942`, authority.caCertificatePem,
    `/bootstrap/v1/requests/${safe.id}`, "GET", null, payload.pollingSecret, port);
  assert.equal(poll.status, 200);
  assert.equal(poll.body.state, "pending");
  for (let index = 1; index < 60; index++) assert.equal((await request(`/bootstrap/v1/requests/${safe.id}`, { headers: { Authorization: "Poll " + payload.pollingSecret } })).status, 200);
  assert.equal((await request(`/bootstrap/v1/requests/${safe.id}`, { headers: { Authorization: "Poll " + payload.pollingSecret } })).status, 429);

  const oversized = await request("/bootstrap/v1/requests", { method: "POST", body: { padding: "x".repeat(100_000) } });
  assert.equal(oversized.status, 413);
  for (let index = 0; index < 10; index++) {
    const limited = await request("/bootstrap/v1/requests", { method: "POST", body: { invalid: true } });
    assert.equal(limited.status, index < 9 ? 400 : 429);
  }
  await manager.decide(safe.id, true);
  assert.equal((await manager.poll(safe.id, payload.pollingSecret)).body.state, "approved");
  const remote = new LanRemote({ bootstrap: listener, playback: async () => null, control: async () => null, blocked: () => null, dashboard: async () => ({ spotify: "disconnected", announcement: false, advertisement: false, blocked: null }) }, 0);
  await remote.configure(false);
  assert.equal(listener.status().online, false);
});


test("enrollment diagnostics read encrypted pairing metadata without upgrading or overwriting it", async t => {
  const { inspectPairing, enrollmentBlocker } = require("./remote-client/pairing-storage.cjs");
  const directory = await temporary(t);
  const file = path.join(directory, "remote-server.json");
  assert.equal((await inspectPairing(file, storage())).state, "missing");
  assert.equal(enrollmentBlocker({ state: "missing" }, {}), "");

  const record = JSON.stringify({ address: "http://192.168.1.10:38942", pairing: Buffer.from("legacy").toString("base64") });
  await fs.writeFile(file, record);
  const token = "a".repeat(43);
  const readable = {
    isAsyncEncryptionAvailable: async () => true,
    decryptStringAsync: async () => ({ result: token, shouldReEncrypt: true }),
  };
  const pairing = await inspectPairing(file, readable);
  assert.equal(pairing.state, "paired");
  assert.match(pairing.deviceId, /^[a-f0-9]{64}$/);
  assert.equal(JSON.stringify(pairing).includes(token), false);
  assert.match(enrollmentBlocker(pairing, {}), /saved legacy pairing/);
  assert.match(enrollmentBlocker(pairing, { forget: "pending" }), /Complete pending Forget/);
  assert.match(enrollmentBlocker(pairing, { secureEnrollment: true }), /Recover Client credentials/);
  assert.equal(await fs.readFile(file, "utf8"), record);

  const unavailable = await inspectPairing(file, { isAsyncEncryptionAvailable: async () => false });
  assert.equal(unavailable.state, "unavailable");
  assert.match(enrollmentBlocker(unavailable, {}), /secure storage is unavailable/);
  const invalid = await inspectPairing(file, { ...readable, decryptStringAsync: async () => { throw new Error(); } });
  assert.equal(invalid.state, "invalid");
  assert.equal(invalid.reason, "decryption-failed");
  assert.match(enrollmentBlocker(invalid, {}), /could not decrypt/);
  assert.equal(await fs.readFile(file, "utf8"), record);

  const malformed = JSON.stringify({ address: "http://192.168.1.10:38942", pairing: 42 });
  await fs.writeFile(file, malformed);
  assert.equal((await inspectPairing(file, readable)).state, "invalid");
  assert.equal(await fs.readFile(file, "utf8"), malformed);

  await fs.writeFile(file, "{");
  assert.equal((await inspectPairing(file, readable)).state, "unreadable");
  assert.equal(await fs.readFile(file, "utf8"), "{");
  assert.match(enrollmentBlocker({ state: "unpaired" }, { identityMismatch: true }), /Device IDs differ/);
  assert.equal(enrollmentBlocker({ state: "unpaired" }, { enrollmentPending: true, certificate: true }), "");
});

test("unreadable bootstrap state remains blocked on repeated reads", async t => {
  const { BootstrapEnrollmentStore } = require("./remote-client/bootstrap-enrollment.cjs");
  const directory = await temporary(t);
  const file = path.join(directory, "bootstrap-enrollment.bin");
  await fs.writeFile(file, "corrupt state");
  const store = new BootstrapEnrollmentStore(file, storage());
  await assert.rejects(store.load(), /retained/);
  await assert.rejects(store.load(), /retained/);
  assert.equal(await fs.readFile(file, "utf8"), "corrupt state");
});

test("inactive legacy devices are known and durable revocation prevents replacement authorization for the old ID", async t => {
  const { LanPairings } = require("./dist-electron/lan-pairing.js");
  const { DeviceRevocationJournal } = require("./dist-electron/device-revocation.js");
  const directory = await temporary(t);
  const file = path.join(directory, "pairings.json");
  const deviceId = "a".repeat(64);
  const unknown = "b".repeat(64);
  await fs.writeFile(file, JSON.stringify([{ hash: deviceId, expires: Date.now() + 60_000, revoked: true }]));
  const pairings = new LanPairings(() => file, Date.now, undefined, id => journal.isRevoked(id));
  const journal = new DeviceRevocationJournal(path.join(directory, "revocations.json"), id => pairings.revokeId(id));
  assert.equal(await pairings.hasDevice(unknown), false);
  assert.equal(await pairings.hasDevice(deviceId), true);
  assert.equal(await pairings.enrolledDevice(deviceId), null);
  await journal.revokeByAdmin(deviceId);
  assert.equal(await journal.isRevoked(deviceId), true);
  assert.equal(await pairings.activateEnrollmentAuthorizationHash(deviceId, "Client", "192.168.1.20", "c".repeat(64), "d".repeat(32)), false);
  assert.equal(await pairings.enrolledDevice(deviceId), null);
});

test("Admin-approved legacy migration survives restart, rotates the token and preserves device assignments", async t => {
  const directory = await temporary(t), secureStorage = storage();
  const id = crypto.randomBytes(32).toString("hex"), peer = "192.168.1.21";
  const address = "http://192.168.1.10:38942";
  const { ClientSync } = require("./dist-electron/client-sync.js");
  const { savePairing, loadPairing } = require("./remote-client/pairing-storage.cjs");
  const { BootstrapEnrollment, BootstrapEnrollmentStore } = require("./remote-client/bootstrap-enrollment.cjs");
  const pairingsFile = path.join(directory, "pairings.json");
  const requestsFile = path.join(directory, "requests.json");
  const activationFile = path.join(directory, "activation.json");
  const bootstrapFile = path.join(directory, "client-bootstrap.bin");
  const clientPairingFile = path.join(directory, "remote-server.json");
  const assignmentFile = path.join(directory, "assignments.json");
  const sync = new ClientSync({ assignmentFile: () => assignmentFile });
  const assignment = { announcements: ["opening"], advertisements: ["evening"] };
  await sync.setAssignment(id, assignment);
  const audioFile = path.join(directory, "settings.json");
  const audioSettings = JSON.stringify({ systemAudioTargets: [id] });
  await fs.writeFile(audioFile, audioSettings);
  let pairing = new LanPairings(() => pairingsFile);
  const { token: legacyToken } = await pairing.issueForDevice(id, "Lobby", peer);
  await savePairing(clientPairingFile, address, legacyToken, secureStorage, id);
  let authority = scheduler(directory, secureStorage);
  const ca = await authority.initialize(["192.168.1.10"]);
  const fingerprint = certificateFingerprint(ca.caCertificatePem);
  const makeRequests = () => new BootstrapEnrollments(requestsFile, {
    deviceExists: value => pairing.hasDevice(value),
    migrationStatus: (value, hash) => pairing.legacyMigrationStatus(value, hash),
  });
  let requests = makeRequests();
  let activation = new BootstrapActivation(activationFile, requests, authority, pairing);
  const { client, payload } = await makeBootstrapRequest(directory, secureStorage, id);
  let clientState = client;
  await clientState.setTrustIdentity(ca.caCertificatePem, fingerprint);
  const makeEnrollment = () => new BootstrapEnrollment({
    store: new BootstrapEnrollmentStore(bootstrapFile, secureStorage),
    context: async () => ({ deviceId: id, schedulerAddress: address, port: 38945, caFingerprint: fingerprint }),
    prepare: async context => {
      assert.equal(context.migration, true);
      const hash = data => crypto.createHash("sha256").update(data).digest("hex");
      const proof = await clientState.signEnrollmentProof(
        `${id}\n${hash(payload.csrPem)}\n${hash(payload.pollingSecret)}\n${payload.nonce}\nTWC legacy migration v1\n${hash(legacyToken)}`);
      return { pollingSecret: payload.pollingSecret, payload: { ...payload, proof, migration: true } };
    },
    post: async (_address, _fingerprint, submission) => requests.create(submission, (await loadPairing(clientPairingFile, secureStorage)).token),
    poll: (_address, _fingerprint, requestId, secret) => activation.poll(requestId, secret, peer),
    complete: async (saved, issued) => {
      await clientState.prepareEnrollmentCertificate(issued.certificatePem, issued.caCertificatePem, id, saved.requestId, issued.fingerprint);
      let active = issued;
      if (issued.state !== "active") {
        const challenge = await activation.challenge(saved.requestId, saved.pollingSecret, peer);
        const signature = await clientState.signEnrollmentProof(
          `TWC bootstrap activation v1\n${saved.requestId}\n${id}\n${issued.fingerprint}\n${challenge.body.challenge}`);
        const confirmed = await activation.activate(saved.requestId, saved.pollingSecret, { challengeId: challenge.body.challengeId, signature }, peer);
        assert.equal(confirmed.status, 200);
        active = confirmed.body;
      }
      assert.notEqual(active.pairingToken, legacyToken);
      await clientState.activateEnrollmentCertificate(saved.requestId, issued.fingerprint, id);
      await savePairing(clientPairingFile, address, active.pairingToken, secureStorage, id, { secureEnrollment: true });
    },
  });
  assert.equal((await requests.create(payload)).status, 409);
  const enrollment = makeEnrollment();
  const first = await enrollment.request(false, { migration: true });
  assert.equal(first.state, "pending");
  assert.equal((await enrollment.request(false, { migration: true })).id, first.id);
  assert.equal((await requests.pending()).length, 1);
  assert.equal((await requests.pending())[0].migration, true);
  assert.equal((await enrollment.status()).state, "pending");
  assert.equal(await pairing.deviceIdForToken(legacyToken), id);
  assert.equal(authority.certificateMetadata(id).length, 0);
  assert.equal((await fs.readFile(requestsFile, "utf8")).includes(legacyToken), false);

  pairing = new LanPairings(() => pairingsFile);
  authority = scheduler(directory, secureStorage);
  await authority.initialize(["192.168.1.10"]);
  requests = makeRequests();
  activation = new BootstrapActivation(activationFile, requests, authority, pairing);
  await activation.initialize();
  clientState = new ClientCertificateLifecycle(client.file, secureStorage, { platform: "win32" });
  await clientState.initialize(id);
  const restarted = makeEnrollment();
  assert.equal((await restarted.status()).state, "pending");
  assert.equal(await requests.decide(first.id, true), true);
  t.mock.method(authority, "activateClientCertificate", async () => { throw new Error("interrupted after token rotation"); });
  assert.equal((await restarted.status()).unavailable, true);
  assert.equal(await pairing.deviceIdForToken(legacyToken), null);
  assert.equal(authority.certificateMetadata(id)[0].status, "pending");
  authority = scheduler(directory, secureStorage);
  await authority.initialize(["192.168.1.10"]);
  activation = new BootstrapActivation(activationFile, makeRequests(), authority, new LanPairings(() => pairingsFile));
  await activation.initialize();
  clientState = new ClientCertificateLifecycle(client.file, secureStorage, { platform: "win32" });
  await clientState.initialize(id);
  assert.equal((await makeEnrollment().status()).state, "active");
  assert.equal(await pairing.deviceIdForToken(legacyToken), null);
  const result = await loadPairing(clientPairingFile, secureStorage);
  assert.equal(result.deviceId, id);
  assert.equal(result.secureEnrollment, true);
  assert.equal(await pairing.deviceIdForToken(result.token), id);
  assert.equal(authority.isActive(id, clientState.status().fingerprint), true);
  assert.deepEqual((await pairing.management(false)).clients.map(({ id, name }) => ({ id, name })), [{ id, name: "Lobby" }]);
  assert.deepEqual(await sync.assignment(id), assignment);
  assert.equal(await fs.readFile(audioFile, "utf8"), audioSettings);
  await new BootstrapActivation(activationFile, makeRequests(), authority, new LanPairings(() => pairingsFile)).initialize();
  assert.equal((await makeEnrollment().status()).state, "active");
});

test("legacy migration requires matching active authorization and cannot activate after revocation", async t => {
  const directory = await temporary(t), secureStorage = storage(), peer = "192.168.1.21";
  const id = crypto.randomBytes(32).toString("hex");
  const pairings = new LanPairings(() => path.join(directory, "pairings.json"));
  const { token: legacyToken } = await pairings.issueForDevice(id, "Lobby", peer);
  const authority = scheduler(directory, secureStorage);
  await authority.initialize(["192.168.1.10"]);
  let revocationStatus;
  const requests = new BootstrapEnrollments(path.join(directory, "requests.json"), {
    deviceExists: value => pairings.hasDevice(value),
    migrationStatus: (value, hash) => revocationStatus || pairings.legacyMigrationStatus(value, hash),
  });
  const signed = async (deviceId, token) => {
    const { client, payload } = await makeBootstrapRequest(directory, secureStorage, deviceId);
    const hash = data => crypto.createHash("sha256").update(data).digest("hex");
    const proof = await client.signEnrollmentProof(
      `${deviceId}\n${hash(payload.csrPem)}\n${hash(payload.pollingSecret)}\n${payload.nonce}\nTWC legacy migration v1\n${hash(token)}`);
    return { client, payload: { ...payload, migration: true, proof } };
  };
  const unknown = await signed(crypto.randomBytes(32).toString("hex"), legacyToken);
  assert.match((await requests.create(unknown.payload, legacyToken)).body.error, /unknown Device ID/);
  const wrongToken = crypto.randomBytes(32).toString("base64url");
  const mismatch = await signed(id, wrongToken);
  assert.match((await requests.create(mismatch.payload, wrongToken)).body.error, /does not match/);
  const first = await signed(id, legacyToken);
  const pending = await requests.create(first.payload, legacyToken);
  assert.equal(pending.status, 201);
  assert.equal((await requests.create(first.payload, legacyToken)).body.id, pending.body.id);
  const duplicate = await signed(id, legacyToken);
  assert.equal((await requests.create(duplicate.payload, legacyToken)).status, 409);
  assert.equal(await requests.decide(pending.body.id, true), true);
  const activation = new BootstrapActivation(path.join(directory, "activation.json"), requests, authority, pairings);
  const issued = await activation.poll(pending.body.id, first.payload.pollingSecret, peer);
  const challenge = await activation.challenge(pending.body.id, first.payload.pollingSecret, peer);
  const signature = await first.client.signEnrollmentProof(
    `TWC bootstrap activation v1\n${pending.body.id}\n${id}\n${issued.body.fingerprint}\n${challenge.body.challenge}`);
  await pairings.revoke(legacyToken);
  const blocked = await activation.activate(pending.body.id, first.payload.pollingSecret, { challengeId: challenge.body.challengeId, signature }, peer);
  assert.equal(blocked.status, 403);
  assert.equal(authority.isActive(id, issued.body.fingerprint), false);
  assert.equal(await pairings.deviceIdForToken(legacyToken), null);
  assert.equal(await pairings.enrolledDevice(id), null);
  assert.match((await requests.create(duplicate.payload, legacyToken)).body.error, /authorization revoked/);
  for (const [status, reason] of [
    ["forgotten", /forgotten/],
    ["admin-revoked", /administrator revoked/],
    ["decommissioned", /decommissioned/],
  ]) {
    revocationStatus = status;
    assert.match((await requests.create(duplicate.payload, legacyToken)).body.error, reason);
    assert.match((await activation.poll(pending.body.id, first.payload.pollingSecret, peer)).body.message, reason);
  }
  assert.equal(await pairings.enrolledDevice(id), null);
});

test("Admin decommissioning of an unknown ID creates a durable tombstone without creating a pairing", async t => {
  const directory = await temporary(t), secureStorage = storage();
  const { DeviceRevocationJournal } = require("./dist-electron/device-revocation.js");
  const pairings = new LanPairings(() => path.join(directory, "pairings.json"), Date.now, undefined, id => journal.isRevoked(id));
  const file = path.join(directory, "device-revocation-journal.json");
  let journal = new DeviceRevocationJournal(file, id => pairings.revokeId(id));
  const { payload } = await makeBootstrapRequest(directory, secureStorage);
  const requests = new BootstrapEnrollments(path.join(directory, "requests.json"), {
    deviceExists: id => pairings.hasDevice(id),
    deviceRevoked: id => journal.isRevoked(id),
  });
  const pending = await requests.create(payload);
  assert.equal(pending.status, 201);
  assert.equal(await pairings.hasDevice(payload.deviceId), false);
  await journal.revokeByAdmin(payload.deviceId);
  journal = new DeviceRevocationJournal(file, id => pairings.revokeId(id));
  await journal.reconcile();
  assert.equal(await journal.isRevoked(payload.deviceId), true);
  assert.equal(await pairings.hasDevice(payload.deviceId), false);
  assert.equal(await requests.decide(pending.body.id, true), false);
  const retry = await makeBootstrapRequest(directory, secureStorage, payload.deviceId);
  assert.equal((await requests.create(retry.payload)).status, 403);
});

test("Admin Unrevoke restores the same secure device with fresh credentials and a durable audit trail", async t => {
  const { DeviceRevocationJournal } = require("./dist-electron/device-revocation.js");
  const { ClientSync } = require("./dist-electron/client-sync.js");
  const directory = await temporary(t), secureStorage = storage(), peer = "192.168.1.21";
  const pairingsFile = path.join(directory, "pairings.json"), revocationsFile = path.join(directory, "revocations.json");
  const requestsFile = path.join(directory, "requests.json"), activationFile = path.join(directory, "activation.json");
  const assignmentsFile = path.join(directory, "assignments.json"), settingsFile = path.join(directory, "settings.json");
  let authority, pairings, journal, requests, activation;
  async function restartScheduler() {
    authority = scheduler(directory, secureStorage);
    await authority.initialize(["192.168.1.10"]);
    pairings = new LanPairings(() => pairingsFile, Date.now, undefined, id => journal.isRevoked(id));
    journal = new DeviceRevocationJournal(revocationsFile, async id => {
      for (const item of authority.certificateMetadata(id))
        if (item.status !== "revoked") await authority.revokeClientCertificate(id, item.fingerprint);
      await pairings.revokeId(id);
    });
    requests = new BootstrapEnrollments(requestsFile, {
      deviceExists: id => pairings.hasDevice(id),
      deviceRevoked: id => journal.isRevoked(id),
      restorationFor: async (id, csr, requestId) => {
        const pending = await journal.pendingRestoration(id, requestId);
        return pending && await authority.restorationCsrMatchesRevokedCertificate(id, csr, pending.fingerprint) ? pending.operationId : null;
      },
    });
    activation = new BootstrapActivation(activationFile, requests, authority, pairings, Date.now, id => journal.isRevoked(id), journal);
    await journal.reconcile();
    await activation.initialize();
    await journal.reconcile();
  }
  await restartScheduler();
  const { client, payload } = await makeBootstrapRequest(directory, secureStorage);
  const id = payload.deviceId;
  const initial = await requests.create(payload);
  assert.equal(initial.status, 201);
  assert.equal(await requests.decide(initial.body.id, true), true);
  async function signChallenge(requestId, secret) {
    const challenge = await activation.challenge(requestId, secret, peer);
    assert.equal(challenge.body.state, "challenge");
    const { challengeId, fingerprint, challenge: nonce } = challenge.body;
    const signature = await client.signEnrollmentProof(`TWC bootstrap activation v1\n${requestId}\n${id}\n${fingerprint}\n${nonce}`);
    return { challengeId, signature };
  }
  const firstProof = await signChallenge(initial.body.id, payload.pollingSecret);
  const old = (await activation.activate(initial.body.id, payload.pollingSecret, firstProof, peer)).body;
  assert.equal(old.state, "active");
  const sync = new ClientSync({ assignmentFile: () => assignmentsFile });
  const assigned = { announcements: ["opening"], advertisements: [] };
  await sync.setAssignment(id, assigned);
  await fs.writeFile(settingsFile, JSON.stringify({ systemAudioTargets: [id] }));
  const revocation = await journal.revokeByAdmin(id);
  const original = (await journal.snapshot()).records[0];
  assert.equal(await pairings.allows(old.pairingToken), false);
  assert.equal(authority.certificateMetadata(id)[0].status, "revoked");
  await assert.rejects(journal.authorizeRestoration(revocation.operationId, async () => null), /No eligible/);
  await journal.authorizeRestoration(revocation.operationId, async deviceId => {
    assert.equal(deviceId, id);
    assert.equal(await activation.lastActivatedFingerprint(id), old.certificateFingerprint);
    return { kind: "secure", fingerprint: old.certificateFingerprint };
  });
  await assert.rejects(journal.authorizeRestoration(revocation.operationId, async () => ({ kind: "secure", fingerprint: old.certificateFingerprint })), /not eligible/);
  assert.equal(await journal.isRevoked(id), true);
  assert.equal(await pairings.issueForDevice(id, "Legacy claim", peer), null);
  assert.equal((await activation.poll(initial.body.id, payload.pollingSecret, peer)).status, 403);

  const unknownKey = await makeBootstrapRequest(directory, secureStorage, id);
  assert.equal((await requests.create({ ...unknownKey.payload, recoverAuthorization: true })).status, 403);
  const pollingSecret = crypto.randomBytes(32).toString("base64url");
  const nonce = crypto.randomBytes(16).toString("hex");
  const hash = value => crypto.createHash("sha256").update(value).digest("hex");
  const proof = await client.signEnrollmentProof(`${id}\n${hash(payload.csrPem)}\n${hash(pollingSecret)}\n${nonce}`);
  const recovery = await requests.create({ ...payload, pollingSecret, nonce, proof, recoverAuthorization: true });
  assert.equal(recovery.status, 201);
  assert.equal(recovery.body.state, "approved");
  assert.equal((await requests.pending()).some(item => item.id === recovery.body.id), false);
  assert.equal(await journal.isRevoked(id), true);
  const issued = await activation.poll(recovery.body.id, pollingSecret, peer);
  assert.equal(issued.body.state, "approved");
  assert.notEqual(issued.body.fingerprint, old.certificateFingerprint);
  await restartScheduler();
  assert.equal(await journal.isRevoked(id), true);
  const recoveryProof = await signChallenge(recovery.body.id, pollingSecret);

  t.mock.method(authority, "activateClientCertificate", async () => { throw new Error("interrupted secure restoration"); });
  await assert.rejects(activation.activate(recovery.body.id, pollingSecret, recoveryProof, peer), /interrupted/);
  assert.equal(await journal.isRevoked(id), true);
  assert.equal(await pairings.allows(old.pairingToken), false);
  await restartScheduler();
  const restored = (await activation.poll(recovery.body.id, pollingSecret, peer)).body;
  assert.equal(restored.state, "active");
  assert.equal(await journal.isRevoked(id), false);
  assert.equal(restored.deviceId, id);
  assert.notEqual(restored.pairingToken, old.pairingToken);
  assert.equal(await pairings.allows(old.pairingToken), false);
  assert.equal(await pairings.deviceIdForToken(restored.pairingToken), id);
  assert.equal(await pairings.issueForDevice(id, "Legacy claim", peer), null);
  assert.equal(authority.certificateMetadata(id).find(item => item.fingerprint === old.certificateFingerprint).status, "revoked");
  assert.equal(authority.isActive(id, restored.fingerprint), true);
  assert.deepEqual(await sync.assignment(id), assigned);
  assert.deepEqual(JSON.parse(await fs.readFile(settingsFile, "utf8")).systemAudioTargets, [id]);
  assert.equal((await pairings.management(false)).clients.length, 1);
  const [audited] = (await journal.snapshot()).records;
  const { restoration, ...unchanged } = audited;
  assert.deepEqual(unchanged, original);
  assert.equal(restoration.action, "admin-unrevoke");
  assert.equal(restoration.requestId, recovery.body.id);
  assert.ok(restoration.completedAt >= restoration.requestedAt);
  await restartScheduler();
  assert.equal(await journal.isRevoked(id), false);
  assert.equal(await pairings.allows(restored.pairingToken), true);
  assert.equal(await pairings.allows(old.pairingToken), false);
  const second = await journal.revokeByAdmin(id);
  assert.notEqual(second.operationId, revocation.operationId);
  assert.equal(await journal.isRevoked(id), true);
  assert.equal(await pairings.allows(restored.pairingToken), false);
  assert.equal((await journal.snapshot()).records.length, 2);
});

test("Forget operations and superseded revocations cannot be unrevoked", async t => {
  const { DeviceRevocationJournal } = require("./dist-electron/device-revocation.js");
  const directory = await temporary(t);
  const journal = new DeviceRevocationJournal(path.join(directory, "revocations.json"), async () => {});
  const id = "b".repeat(64), fingerprint = "c".repeat(64), forgetId = "d".repeat(32);
  const first = await journal.revokeByAdmin(id);
  await journal.authorizeRestoration(first.operationId, async () => ({ kind: "secure", fingerprint }));
  const second = await journal.revokeByAdmin(id);
  assert.equal(await journal.completeRestoration(id, first.operationId, "e".repeat(32), async () => assert.fail()), false);
  await journal.forget(forgetId, id, "a".repeat(43));
  await assert.rejects(journal.authorizeRestoration(second.operationId, async () => ({ kind: "secure", fingerprint })), /not eligible/);
  await assert.rejects(journal.authorizeRestoration(forgetId, async () => ({ kind: "secure", fingerprint })), /not eligible/);
  assert.equal(await journal.pendingRestoration(id), null);
  assert.equal(await journal.isRevoked(id), true);
});

test("backup reconciliation preserves only credentials from a matching completed restoration", async t => {
  const { BackupService } = require("./dist-electron/backup-service.js");
  const directory = await temporary(t);
  const live = path.join(directory, "live"), stage = path.join(directory, "stage");
  await fs.mkdir(live); await fs.mkdir(stage);
  const deviceId = "a".repeat(64), originalRequest = "b".repeat(32), restoredRequest = "c".repeat(32);
  const journalFile = "device-revocation-journal.json";
  const pairingFile = "lan-remote-pairings.json";
  const certFile = "scheduler-certificates.json";
  const revocation = { operationId: "d".repeat(32), deviceId, kind: "admin-revocation", state: "committed",
    retrySecretHash: null, createdAt: 1, committedAt: 2 };
  const audit = { ...revocation, restoration: { action: "admin-unrevoke", requestedAt: 3,
    fingerprint: "e".repeat(64), requestId: restoredRequest, completedAt: 4 } };
  const save = (root, name, value) => fs.writeFile(path.join(root, name), JSON.stringify(value));
  const read = async name => JSON.parse(await fs.readFile(path.join(stage, name), "utf8"));
  const service = new BackupService({ userData: live, defaultDirectory: directory });
  await save(live, journalFile, { schemaVersion: 1, records: [audit] });
  for (const matching of [true, false]) {
    const requests = matching ? [originalRequest, restoredRequest] : [originalRequest];
    await save(stage, journalFile, { schemaVersion: 1, records: [matching ? audit : revocation] });
    await save(stage, pairingFile, { schemaVersion: 2, authorizations: requests.map(enrollmentRequestId => ({
      deviceId, enrollmentRequestId, revoked: false,
    })) });
    await save(stage, certFile, { clients: requests.map(enrollmentRequestId => ({ deviceId, enrollmentRequestId, status: "active" })) });
    await service.mergeCurrentRevocationJournal(stage, { files: [journalFile, pairingFile, certFile].map(name => ({ path: name, present: true })) });
    assert.deepEqual((await read(journalFile)).records, [audit]);
    assert.deepEqual((await read(pairingFile)).authorizations.map(item => item.revoked), matching ? [true, false] : [true]);
    assert.deepEqual((await read(certFile)).clients.map(item => item.status), matching ? ["revoked", "active"] : ["revoked"]);
  }
});

test("backup reconciliation preserves an unbound legacy Unrevoke without restoring old credentials", async t => {
  const { BackupService } = require("./dist-electron/backup-service.js");
  const directory = await temporary(t);
  const live = path.join(directory, "live"), stage = path.join(directory, "stage");
  await fs.mkdir(live); await fs.mkdir(stage);
  const deviceId = "a".repeat(64);
  const journal = "device-revocation-journal.json", pairings = "lan-remote-pairings.json";
  const base = { operationId: "b".repeat(32), deviceId, kind: "admin-revocation", state: "committed",
    retrySecretHash: null, createdAt: 1, committedAt: 2 };
  const authorized = { ...base, restoration: { action: "admin-legacy-enrollment", requestedAt: 3, requestId: null, completedAt: null } };
  const save = (root, file, value) => fs.writeFile(path.join(root, file), JSON.stringify(value));
  const read = async file => JSON.parse(await fs.readFile(path.join(stage, file), "utf8"));
  const state = { schemaVersion: 2, devices: [{ deviceId }], authorizations: [{ deviceId, revoked: false }] };
  const service = new BackupService({ userData: live, defaultDirectory: directory });
  const merge = () => service.mergeCurrentRevocationJournal(stage, { files: [journal, pairings].map(name => ({ path: name, present: true })) });
  await save(live, journal, { schemaVersion: 1, records: [authorized] });
  await save(stage, journal, { schemaVersion: 1, records: [base] });
  await save(stage, pairings, state);
  await merge();
  assert.deepEqual((await read(journal)).records, [authorized]);
  assert.equal((await read(pairings)).authorizations[0].revoked, true);

  const completed = { ...authorized, restoration: { ...authorized.restoration, requestId: "c".repeat(32), completedAt: 4 } };
  const fresh = { deviceId, revoked: false, enrollmentRequestId: completed.restoration.requestId };
  await save(live, journal, { schemaVersion: 1, records: [completed] });
  await save(stage, journal, { schemaVersion: 1, records: [completed] });
  await save(stage, pairings, { ...state, authorizations: [...state.authorizations, fresh] });
  await merge();
  assert.deepEqual((await read(journal)).records, [completed]);
  assert.deepEqual((await read(pairings)).authorizations.map(item => item.revoked), [true, false]);

  const conflicting = { ...completed, restoration: { ...completed.restoration, requestId: "d".repeat(32) } };
  await save(stage, journal, { schemaVersion: 1, records: [conflicting] });
  await assert.rejects(merge(), /Revocation histories conflict/);
});

async function verifyRevokedLegacyEnrollment(t, useUnrevoke) {
  const { DeviceRevocationJournal } = require("./dist-electron/device-revocation.js");
  const { ClientSync } = require("./dist-electron/client-sync.js");
  const directory = await temporary(t), secureStorage = storage(), peer = "192.168.1.21";
  const id = crypto.randomBytes(32).toString("hex");
  const otherId = crypto.randomBytes(32).toString("hex");
  const pairingsFile = path.join(directory, "pairings.json");
  const revocationsFile = path.join(directory, "revocations.json");
  const enrollmentFile = path.join(directory, "enrollment.json");
  const activationFile = path.join(directory, "activation.json");
  let authority, pairings, journal, requests, activation;
  async function restart() {
    authority = scheduler(directory, secureStorage);
    await authority.initialize(["192.168.1.10"]);
    pairings = new LanPairings(() => pairingsFile, Date.now, undefined, device => journal.isRevoked(device));
    journal = new DeviceRevocationJournal(revocationsFile, async device => {
      for (const cert of authority.certificateMetadata(device)) await authority.revokeClientCertificate(device, cert.fingerprint);
      await pairings.revokeId(device);
    });
    await journal.reconcile();
    requests = new BootstrapEnrollments(enrollmentFile, {
      deviceExists: device => pairings.hasDevice(device),
      deviceRevoked: device => journal.isRevoked(device),
      legacyRestorationFor: async (device, hash, requestId) => {
        const revocation = await journal.legacyEnrollmentRevocation(device, requestId);
        return revocation && !authority.certificateMetadata(device).some(cert =>
          !requestId || cert.enrollmentRequestId !== requestId || cert.status !== "pending") &&
          await pairings.isRevokedLegacyAuthorization(device, hash) ? revocation : null;
      },
      migrationStatus: async (device, hash) => {
        const records = (await journal.snapshot()).records.filter(item => item.deviceId === device);
        if (records.some(item => item.kind === "client-forget" && item.state === "committed")) return "forgotten";
        if (records.some(item => item.state === "pending")) return "revocation-pending";
        if (records.some(item => item.disposition === "decommissioned")) return "decommissioned";
        if (records.some(item => item.disposition === "compromised")) return "compromised";
        return records.length ? "admin-revoked" : pairings.legacyMigrationStatus(device, hash);
      },
    });
    activation = new BootstrapActivation(activationFile, requests, authority, pairings, Date.now, device => journal.isRevoked(device), journal);
    await activation.initialize();
    await journal.reconcile();
  }
  const hash = value => crypto.createHash("sha256").update(value).digest("hex");
  async function legacyRequest(device, token) {
    const { client, payload } = await makeBootstrapRequest(directory, secureStorage, device);
    const proof = await client.signEnrollmentProof(
      `${device}\n${hash(payload.csrPem)}\n${hash(payload.pollingSecret)}\n${payload.nonce}\nTWC legacy migration v1\n${hash(token)}`);
    return { client, payload: { ...payload, proof, migration: true } };
  }

  await restart();
  const { token: oldToken } = await pairings.issueForDevice(id, "Lobby", peer);
  const { token: otherToken } = await pairings.issueForDevice(otherId, "Back Office", peer);
  await pairings.revoke(oldToken);
  await journal.revokeByAdmin(otherId);
  const signed = await legacyRequest(id, oldToken);
  assert.match((await requests.create(signed.payload, oldToken)).body.error, /legacy authorization revoked/);
  assert.equal(await journal.isRevoked(id), false);
  const revocation = await journal.revokeByAdmin(id);
  const original = (await journal.snapshot()).records.find(item => item.operationId === revocation.operationId);
  if (useUnrevoke) {
    await journal.authorizeRestoration(revocation.operationId, async device => {
      assert.equal(device, id);
      return await pairings.hasRevokedLegacyPairing(device) ? { kind: "legacy" } : null;
    });
    const authorized = (await journal.snapshot()).records.find(item => item.operationId === revocation.operationId);
    assert.equal(authorized.restoration.action, "admin-legacy-enrollment");
    assert.equal(authorized.restoration.requestId, null);
    assert.equal(authorized.restoration.completedAt, null);
    await restart();
    assert.equal(await journal.isRevoked(id), true);
    assert.equal(await pairings.allows(oldToken), false);
  }
  const assignments = { announcements: ["opening"], advertisements: ["evening"] };
  const sync = new ClientSync({ assignmentFile: () => path.join(directory, "assignments.json") });
  await sync.setAssignment(id, assignments);
  const settings = path.join(directory, "settings.json");
  await fs.writeFile(settings, JSON.stringify({ systemAudioTargets: [id] }));

  const pending = await requests.create(signed.payload, oldToken);
  assert.equal(pending.status, 201);
  assert.equal(pending.body.deviceId, id);
  assert.equal(pending.body.state, "pending");
  assert.equal((await activation.poll(pending.body.id, signed.payload.pollingSecret, peer)).body.state, "pending");
  assert.equal(authority.certificateMetadata(id).length, 0);
  assert.equal(await journal.isRevoked(id), true);
  assert.equal(await pairings.allows(oldToken), false);
  const duplicate = await legacyRequest(id, oldToken);
  assert.equal((await requests.create(duplicate.payload, oldToken)).status, 409);

  await restart();
  const client = new ClientCertificateLifecycle(signed.client.file, secureStorage, { platform: "win32" });
  await client.initialize(id);
  assert.equal((await requests.create(signed.payload, oldToken)).body.id, pending.body.id);
  assert.equal(await requests.decide(pending.body.id, true), true);
  const issued = await activation.poll(pending.body.id, signed.payload.pollingSecret, peer);
  assert.equal(issued.body.state, "approved");
  assert.equal(authority.certificateMetadata(id)[0].status, "pending");
  await client.setTrustIdentity(issued.body.caCertificatePem, certificateFingerprint(issued.body.caCertificatePem));
  await client.prepareEnrollmentCertificate(issued.body.certificatePem, issued.body.caCertificatePem, id, pending.body.id, issued.body.fingerprint);

  await restart();
  assert.equal(authority.certificateMetadata(id)[0].status, "pending");
  const challenge = await activation.challenge(pending.body.id, signed.payload.pollingSecret, peer);
  const signature = await client.signEnrollmentProof(
    `TWC bootstrap activation v1\n${pending.body.id}\n${id}\n${issued.body.fingerprint}\n${challenge.body.challenge}`);
  t.mock.method(authority, "activateClientCertificate", async () => { throw new Error("activation interrupted"); });
  await assert.rejects(activation.activate(pending.body.id, signed.payload.pollingSecret,
    { challengeId: challenge.body.challengeId, signature }, peer), /activation interrupted/);
  assert.equal(await journal.isRevoked(id), true);

  await restart();
  const active = (await activation.poll(pending.body.id, signed.payload.pollingSecret, peer)).body;
  await client.activateEnrollmentCertificate(pending.body.id, issued.body.fingerprint, id);
  assert.equal(active.state, "active");
  assert.notEqual(active.pairingToken, oldToken);
  assert.equal(await pairings.allows(oldToken), false);
  assert.equal(await pairings.allows(otherToken), false);
  assert.equal(await pairings.deviceIdForToken(active.pairingToken), id);
  assert.equal(authority.isActive(id, client.status().fingerprint), true);
  assert.equal(await pairings.issueForDevice(id, "Legacy HTTP", peer), null);
  assert.equal((await requests.create(duplicate.payload, oldToken)).status, 403);
  assert.equal(authority.certificateMetadata(id).length, 1);
  assert.deepEqual((await pairings.management(false)).clients.map(item => item.id), [id]);
  assert.deepEqual(await sync.assignment(id), assignments);
  assert.deepEqual(JSON.parse(await fs.readFile(settings, "utf8")).systemAudioTargets, [id]);
  const { restoration, ...preserved } = (await journal.snapshot()).records.find(item => item.operationId === revocation.operationId);
  assert.deepEqual(preserved, original);
  assert.equal(restoration.action, "admin-legacy-enrollment");
  assert.equal(restoration.requestId, pending.body.id);
  assert.ok(restoration.completedAt >= restoration.requestedAt);

  for (const [designation, reason] of [
    ["decommissioned", /decommissioned/],
    ["compromised", /compromised/],
    ["forgotten", /forgotten/],
  ]) {
    const device = crypto.randomBytes(32).toString("hex");
    const { token } = await pairings.issueForDevice(device, "Ineligible Client", peer);
    if (designation === "forgotten") {
      await journal.revokeByAdmin(device);
      await journal.forget(crypto.randomBytes(16).toString("hex"), device, crypto.randomBytes(32).toString("base64url"));
    } else {
      await journal.revokeByAdmin(device, designation);
      await journal.revokeByAdmin(device);
    }
    const denied = await legacyRequest(device, token);
    assert.match((await requests.create(denied.payload, token)).body.error, reason);
    assert.equal(await journal.legacyEnrollmentRevocation(device), null);
    assert.equal(await pairings.allows(token), false);
  }

  const unresolved = crypto.randomBytes(32).toString("hex");
  const { token: unresolvedToken } = await pairings.issueForDevice(unresolved, "Pending Client", peer);
  const unavailable = t.mock.method(pairings, "revokeId", async () => { throw new Error("revocation interrupted"); });
  await assert.rejects(journal.revokeByAdmin(unresolved), /revocation interrupted/);
  const denied = await legacyRequest(unresolved, unresolvedToken);
  assert.match((await requests.create(denied.payload, unresolvedToken)).body.error, /revocation is pending/);
  assert.equal(await journal.legacyEnrollmentRevocation(unresolved), null);
  unavailable.mock.restore();
}

test("an exact administrator revocation permits fresh legacy secure enrollment after explicit approval", t =>
  verifyRevokedLegacyEnrollment(t, false));
test("Unrevoke permits the same legacy secure enrollment without skipping approval", t =>
  verifyRevokedLegacyEnrollment(t, true));

test("bodyless HTTPS activation works and an expired approval can reuse the same pending certificate", async t => {
  const { findLanNetwork } = require("./dist-electron/lan-remote.js");
  const { requestBootstrapHttps } = require("./remote-client/bootstrap-transport.cjs");
  const { validateActivationChallenge } = require("./remote-client/bootstrap-enrollment.cjs");
  const network = findLanNetwork();
  if (!network) return t.skip("No private IPv4 address for HTTPS activation");
  const directory = await temporary(t), secureStorage = storage();
  const requestFile = path.join(directory, "enrollment.json");
  const activationFile = path.join(directory, "activation.json");
  const pairingsFile = path.join(directory, "pairings.json");
  let now = Date.now();
  let authority, pairings, requests, activation, listener;
  async function restart() {
    await listener?.close();
    authority = scheduler(directory, secureStorage, () => now);
    await authority.initialize([network.address]);
    pairings = new LanPairings(() => pairingsFile, () => now);
    requests = new BootstrapEnrollments(requestFile, {
      now: () => now,
      deviceExists: id => pairings.hasDevice(id),
      resetExpiredActivation: (requestId, id) => activation.resetExpiredActivation(requestId, id),
    });
    activation = new BootstrapActivation(activationFile, requests, authority, pairings, () => now);
    await activation.initialize();
    listener = new LanBootstrapListener(requests, 0, () => now, activation);
    await listener.configure(true, network, await authority.serverTlsMaterial());
  }
  t.after(() => listener?.close());
  await restart();
  const ca = authority.status().caCertificatePem;
  const origin = `http://${network.address}:38942`;
  const root = "/bootstrap/v1/requests";
  const send = (route, method, body, secret) =>
    requestBootstrapHttps(origin, ca, route, method, body, secret, listener.status().port);
  const { client, payload } = await makeBootstrapRequest(directory, secureStorage);
  const created = await send(root, "POST", payload);
  assert.equal(created.status, 201);
  const { id, deviceId, expiresAt } = created.body;
  const requestPath = `${root}/${id}`;
  const challengePath = `${requestPath}/activation-challenge`;
  const proofPath = `${requestPath}/activate`;
  const originalSecret = payload.pollingSecret;
  assert.equal((await send(challengePath, "POST", null, originalSecret)).status, 403);
  assert.equal(await requests.decide(id, true), true);
  const issued = (await send(requestPath, "GET", null, originalSecret)).body;
  assert.equal(issued.state, "approved");
  assert.equal((await send(challengePath, "POST", { unexpected: true }, originalSecret)).status, 400);
  const first = await send(challengePath, "POST", null, originalSecret);
  assert.equal(first.status, 200, JSON.stringify(first.body));
  const saved = { requestId: id, deviceId };
  validateActivationChallenge(first.body, saved, issued.fingerprint, now);
  for (const altered of [
    { challenge: [first.body.challenge] }, { challengeId: "" }, { requestId: "a".repeat(32) },
    { deviceId: "a".repeat(64) }, { fingerprint: "b".repeat(64) }, { expiresAt: "tomorrow" },
  ]) assert.throws(() => validateActivationChallenge({ ...first.body, ...altered }, saved, issued.fingerprint, now), /invalid.*challenge/);
  assert.throws(() => validateActivationChallenge(first.body, saved, issued.fingerprint, first.body.expiresAt), /expired/);
  assert.deepEqual((await send(challengePath, "POST", null, originalSecret)).body, first.body);

  await client.setTrustIdentity(ca, certificateFingerprint(ca));
  await client.prepareEnrollmentCertificate(issued.certificatePem, issued.caCertificatePem, deviceId, id, issued.fingerprint);
  now = expiresAt + 1;
  assert.equal((await send(requestPath, "GET", null, originalSecret)).body.state, "expired");
  await restart();
  const wrongKey = await makeBootstrapRequest(directory, secureStorage, deviceId);
  assert.equal((await send(root, "POST", wrongKey.payload)).status, 409);
  const reopened = new ClientCertificateLifecycle(client.file, secureStorage, { platform: "win32", now: () => now });
  await reopened.initialize(deviceId);
  const csrPem = await reopened.createCsr("Retry");
  const pollingSecret = crypto.randomBytes(32).toString("base64url");
  const nonce = crypto.randomBytes(16).toString("hex");
  const hash = value => crypto.createHash("sha256").update(value).digest("hex");
  const proof = await reopened.signEnrollmentProof(`${deviceId}\n${hash(csrPem)}\n${hash(pollingSecret)}\n${nonce}`);
  const reapproval = await send(root, "POST", { deviceId, csrPem, pollingSecret, nonce, proof });
  assert.equal(reapproval.status, 200);
  assert.equal(reapproval.body.id, id);
  assert.equal(reapproval.body.state, "pending");
  assert.equal((await send(challengePath, "POST", null, pollingSecret)).status, 403);
  assert.equal((await send(requestPath, "GET", null, originalSecret)).status, 401);
  assert.equal(await pairings.hasDevice(deviceId), false);
  assert.equal(await requests.decide(id, true), true);
  const issuedAgain = (await send(requestPath, "GET", null, pollingSecret)).body;
  assert.equal(issuedAgain.fingerprint, issued.fingerprint);
  assert.equal(issuedAgain.certificatePem, issued.certificatePem);
  assert.equal(authority.certificateMetadata(deviceId).length, 1);

  const challenge = (await send(challengePath, "POST", null, pollingSecret)).body;
  validateActivationChallenge(challenge, saved, issued.fingerprint, now);
  assert.notEqual(challenge.challengeId, first.body.challengeId);
  await restart();
  assert.deepEqual((await send(challengePath, "POST", null, pollingSecret)).body, challenge);
  assert.equal((await send(proofPath, "POST", { challengeId: first.body.challengeId, signature: "A".repeat(86) }, pollingSecret)).status, 409);
  assert.equal((await send(proofPath, "POST", { challengeId: challenge.challengeId, signature: "A".repeat(86) }, pollingSecret)).status, 403);

  now = challenge.expiresAt;
  const signature = await reopened.signEnrollmentProof(`TWC bootstrap activation v1\n${id}\n${deviceId}\n${issued.fingerprint}\n${challenge.challenge}`);
  assert.equal((await send(proofPath, "POST", { challengeId: challenge.challengeId, signature }, pollingSecret)).status, 409);
  const fresh = (await send(challengePath, "POST", null, pollingSecret)).body;
  assert.notEqual(fresh.challengeId, challenge.challengeId);
  const freshSignature = await reopened.signEnrollmentProof(`TWC bootstrap activation v1\n${id}\n${deviceId}\n${issued.fingerprint}\n${fresh.challenge}`);
  const activated = await send(proofPath, "POST", { challengeId: fresh.challengeId, signature: freshSignature }, pollingSecret);
  assert.equal(activated.status, 200);
  assert.equal(activated.body.state, "active");
  await reopened.activateEnrollmentCertificate(id, issued.fingerprint, deviceId);
  assert.equal(await pairings.deviceIdForToken(activated.body.pairingToken), deviceId);
  await restart();
  assert.equal(authority.isActive(deviceId, issued.fingerprint), true);
  assert.equal((await send(challengePath, "POST", null, pollingSecret)).body.pairingToken, activated.body.pairingToken);
  assert.equal((await new ClientCertificateLifecycle(client.file, secureStorage, { platform: "win32", now: () => now }).initialize(deviceId)).fingerprint, issued.fingerprint);
});

test("startup accepts a bound first-time pending certificate and recovers a commit without pre-registering the device", async t => {
  const { canAwaitBootstrapRegistration } = require("./dist-electron/bootstrap-activation.js");
  const { DeviceRevocationJournal } = require("./dist-electron/device-revocation.js");
  const { findLanNetwork, LanRemote } = require("./dist-electron/lan-remote.js");
  const network = findLanNetwork();
  const directory = await temporary(t), secureStorage = storage(), peer = "192.168.1.21";
  const file = name => path.join(directory, name);
  const paths = { userData: directory, pairings: file("lan-remote-pairings.json"), certificates: file("scheduler-certificates.json"),
    assignments: file("client-assignments.json"), schedulerData: file("scheduler-data.json") };
  const requestFile = "bootstrap-enrollment-requests.json", activationFile = "bootstrap-activation.json";
  const read = async name => JSON.parse(await fs.readFile(file(name), "utf8"));
  const write = (name, value) => fs.writeFile(file(name), JSON.stringify(value));
  const revocations = new DeviceRevocationJournal(file("device-revocation-journal.json"), async id => pairings.revokeId(id));
  let authority, pairings, requests, activation;
  async function restart() {
    authority = scheduler(directory, secureStorage);
    await authority.initialize([network?.address || "192.168.1.10"]);
    pairings = new LanPairings(() => paths.pairings, Date.now, undefined, id => revocations.isRevoked(id));
    requests = new BootstrapEnrollments(file(requestFile), {
      deviceExists: id => pairings.hasDevice(id),
      deviceRevoked: id => revocations.isRevoked(id),
    });
    activation = new BootstrapActivation(file(activationFile), requests, authority, pairings, Date.now, id => revocations.isRevoked(id));
    await requests.validateStoredRequests();
    await activation.validateStoredOperations();
    await revocations.snapshot();
    await new DeviceIdentityMigration(paths).migrate(async () => assert.fail("No legacy source to back up"));
    await revocations.reconcile();
    await activation.initialize();
    await revocations.reconcile();
  }
  await write("scheduler-data.json", { settings: { systemAudioTargets: [] } });
  await restart();
  const { client, payload } = await makeBootstrapRequest(directory, secureStorage);
  const { id, deviceId } = (await requests.create(payload)).body;
  assert.equal(await requests.decide(id, true), true);
  const issued = (await activation.poll(id, payload.pollingSecret, peer)).body;
  assert.equal(await pairings.hasDevice(deviceId), false);
  const certStore = await read("scheduler-certificates.json"), certificate = certStore.clients[0];
  const enrollment = await read(requestFile), operation = await read(activationFile);
  assert.equal(certificate.status, "pending");
  assert.equal(canAwaitBootstrapRegistration(certificate, certStore.ca.certificatePem, enrollment, operation, undefined), true);
  assert.equal(canAwaitBootstrapRegistration(certificate, certStore.ca.certificatePem, enrollment, undefined, undefined), true);
  const pristine = await fs.readFile(paths.pairings);
  const migration = new DeviceIdentityMigration(paths);
  const backup = name => fs.readFile(file(name));
  const originalJournal = await backup(activationFile);
  await write(activationFile, { ...operation, operations: [{ ...operation.operations[0], certificateFingerprint: "a".repeat(64) }] });
  await assert.rejects(migration.apply(), /inconsistent records/);
  assert.deepEqual(await fs.readFile(paths.pairings), pristine);
  await fs.writeFile(file(activationFile), originalJournal);

  await restart();
  assert.deepEqual(await fs.readFile(paths.pairings), pristine);
  if (network) {
    const bootstrap = new LanBootstrapListener(requests, 0, Date.now, activation);
    const remote = new LanRemote({ bootstrap, pairings, certificates: authority,
      playback: async () => null, control: async () => null, blocked: async () => null,
      dashboard: async () => ({ spotify: "disconnected", announcement: false, advertisement: false, blocked: null }) }, 0);
    try {
      await remote.configure(true);
      assert.equal(remote.status().online, true);
      assert.equal(remote.status().secureOnline, true);
      assert.equal(remote.status().bootstrapOnline, true);
      assert.equal(await pairings.hasDevice(deviceId), false);
      await remote.configure(false);
      assert.equal(remote.status().online, false);
    } finally { await remote.close(); }
  }
  const resumed = (await activation.poll(id, payload.pollingSecret, peer)).body;
  assert.equal(resumed.fingerprint, issued.fingerprint);
  assert.equal(resumed.state, "approved");
  const challenge = (await activation.challenge(id, payload.pollingSecret, peer)).body;
  const signature = await client.signEnrollmentProof(`TWC bootstrap activation v1\n${id}\n${deviceId}\n${issued.fingerprint}\n${challenge.challenge}`);
  t.mock.method(pairings, "activateEnrollmentAuthorizationHash", async () => { throw new Error("commit interrupted"); });
  await assert.rejects(activation.activate(id, payload.pollingSecret, { challengeId: challenge.challengeId, signature }, peer), /commit interrupted/);
  assert.equal(authority.isActive(deviceId, issued.fingerprint), true);
  assert.equal(await pairings.hasDevice(deviceId), false);
  const committedCertificate = (await read("scheduler-certificates.json")).clients[0];
  assert.equal(canAwaitBootstrapRegistration(committedCertificate, certStore.ca.certificatePem, enrollment, undefined, undefined), false);
  assert.equal(canAwaitBootstrapRegistration(committedCertificate, certStore.ca.certificatePem, enrollment, await read(activationFile), undefined), true);

  await restart();
  const active = (await activation.poll(id, payload.pollingSecret, peer)).body;
  assert.equal(active.state, "active");
  assert.equal(active.fingerprint, issued.fingerprint);
  assert.equal(await pairings.deviceIdForToken(active.pairingToken), deviceId);
  await restart();
  assert.equal(await pairings.deviceIdForToken(active.pairingToken), deviceId);
  assert.equal(authority.certificateMetadata(deviceId).length, 1);
});
