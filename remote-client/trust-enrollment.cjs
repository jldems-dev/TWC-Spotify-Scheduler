const { certificateFingerprint, CertificateLifecycleError } = require("./certificate-lifecycle.cjs");

function matchesIndependentFingerprint(calculated, entered) {
  return typeof calculated === "string" && /^[a-f0-9]{64}$/.test(calculated) &&
    typeof entered === "string" && /^[a-f0-9]{64}$/.test(entered) && calculated === entered;
}

class TrustEnrollment {
  constructor(certificates) {
    this.certificates = certificates;
    this.pending = null;
  }

  stage(value) {
    if (value?.format !== "twc-scheduler-trust" || value.version !== 1 ||
        typeof value.caCertificatePem !== "string" || typeof value.fingerprint !== "string")
      throw new CertificateLifecycleError("invalid-certificate", "Unsupported Scheduler trust file.");
    const calculated = certificateFingerprint(value.caCertificatePem);
    if (value.fingerprint !== calculated)
      throw new CertificateLifecycleError("invalid-certificate", "The trust file fingerprint does not match its CA certificate.");
    this.certificates.validateTrustCertificate(value.caCertificatePem, calculated);
    const saved = this.certificates.status().trustFingerprint;
    if (saved && saved !== calculated)
      throw new CertificateLifecycleError("invalid-certificate", "A different Scheduler CA is already pinned. Trust reset requires a separate authorized re-enrollment procedure.");
    this.pending = { caCertificatePem: value.caCertificatePem, fingerprint: calculated };
    return { fingerprint: calculated };
  }

  async confirm(enteredFingerprint) {
    if (!this.pending) throw new CertificateLifecycleError("invalid-certificate", "No Scheduler trust verification is pending.");
    if (!matchesIndependentFingerprint(this.pending.fingerprint, enteredFingerprint))
      throw new CertificateLifecycleError("invalid-certificate", "The entered fingerprint does not exactly match the Scheduler fingerprint.");
    const pending = this.pending;
    const result = await this.certificates.setTrustIdentity(pending.caCertificatePem, pending.fingerprint);
    this.pending = null;
    return result;
  }

  cancel() { this.pending = null; }
}

module.exports = { TrustEnrollment, matchesIndependentFingerprint };
