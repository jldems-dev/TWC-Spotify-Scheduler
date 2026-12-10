const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const asar = require("@electron/asar");

const workspace = __dirname;
const packages = [
  { name: "Scheduler", archive: path.join(workspace, "release", "win-unpacked", "resources", "app.asar"), lifecycle: /dist-electron[\\/]certificate-lifecycle\.js$/i },
  { name: "Client", archive: path.join(workspace, "release-remote", "win-unpacked", "resources", "app.asar"), lifecycle: /certificate-lifecycle\.cjs$/i },
];
const keyName = /\.(?:pem|key|p12|pfx)$/i;
const pemPrivateKey = /-----BEGIN (?:RSA |EC )?PRIVATE KEY-----[\r\n]+[A-Za-z0-9+/=\r\n]{64,}-----END (?:RSA |EC )?PRIVATE KEY-----/;

for (const item of packages) {
  assert.ok(fs.existsSync(item.archive), `${item.name} production ASAR was not found: ${item.archive}`);
  const entries = asar.listPackage(item.archive);
  assert.ok(entries.some(name => item.lifecycle.test(name)), `${item.name} lifecycle module is missing from its ASAR`);
  assert.ok(entries.some(name => /node_modules[\\/]@peculiar[\\/]x509[\\/]package\.json$/i.test(name)), `${item.name} X.509 runtime dependency is missing`);
  assert.ok(entries.some(name => /node_modules[\\/]reflect-metadata[\\/]package\.json$/i.test(name)), `${item.name} Reflect polyfill is missing`);
  const file = pattern => {
    const entry = entries.find(name => pattern.test(name));
    assert.ok(entry, `${item.name} packaged file ${pattern} is missing`);
    return asar.extractFile(item.archive, entry.replace(/^[\\/]+/, "")).toString("utf8");
  };
  if (item.name === "Scheduler") {
    const main = file(/dist-electron[\\/]main\.js$/i);
    assert.match(main, /cert-enrollment:import-csr/);
    assert.match(file(/dist-electron[\\/]lan-remote\.js$/i), /rejectUnauthorized:\s*true/);
    assert.match(file(/dist-electron[\\/]lan-remote\.js$/i), /requestCert:\s*true/);
    assert.match(file(/dist-electron[\\/]lan-remote\.js$/i), /activeClientCertificate/);
    assert.match(file(/dist-electron[\\/]certificate-lifecycle\.js$/i), /serverTlsMaterial/);
    assert.match(file(/dist-electron[\\/]preload\.js$/i), /certificateImportCsr/);
    assert.match(file(/dist[\\/]assets[\\/]index-.*\.js$/i), /Client Certificate Enrollment/);
  } else {
    assert.match(file(/main\.cjs$/i), /cert-enrollment:confirm-trust/);
    assert.match(file(/[\\/]preload\.cjs$/i), /certificateConfirmTrust/);
    assert.match(file(/trust-enrollment\.cjs$/i), /matchesIndependentFingerprint/);
    assert.match(file(/connection\.html$/i), /trust-verification-dialog/);
    assert.match(file(/connection\.js$/i), /certificateConfirmTrust/);
    assert.match(file(/server-address\.cjs$/i), /http:\/\//);
  }
  const sensitiveFiles = entries.filter(name => keyName.test(name));
  assert.deepEqual(sensitiveFiles, [], `${item.name} ASAR contains certificate/key material files`);
  const extracted = fs.mkdtempSync(path.join(os.tmpdir(), "twc-cert-package-check-"));
  try {
    asar.extractAll(item.archive, extracted);
    const scan = directory => {
      for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
        const filename = path.join(directory, entry.name);
        if (entry.isDirectory()) scan(filename);
        else assert.equal(pemPrivateKey.test(fs.readFileSync(filename, "utf8")), false,
          `${item.name} ASAR contains a plaintext private key in ${path.relative(extracted, filename)}`);
      }
    };
    scan(extracted);
  } finally {
    fs.rmSync(extracted, { recursive: true, force: true });
  }
  process.stdout.write(`${item.name}: lifecycle module and runtime dependencies present; no private-key files or PEM keys found.\n`);
}
