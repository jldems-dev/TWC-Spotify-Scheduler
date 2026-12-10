const https = require("node:https");
const { isIPv4 } = require("node:net");
const tls = require("node:tls");
const { serverOrigin } = require("./server-address.cjs");

const secureOrigin = (value, port = 38944) => {
  const legacy = serverOrigin(value);
  const { hostname } = new URL(legacy);
  return `https://${hostname}:${port}`;
};

function allowed(path, method) {
  if (method === "POST" && path === "/api/client-forget") return true;
  if (method === "GET" && ["/controller", "/remote.css", "/remote.js", "/dashboard-theme.css", "/client-modal.css", "/spotify.png", "/branding/twc-stafford-logo.png"].includes(path)) return true;
  if (method === "GET" && /^\/fonts\/Poppins-(Regular|Medium|SemiBold|Bold)\.ttf$/.test(path)) return true;
  if (method === "GET" && path === "/brand-logo") return true;
  if (method === "GET" && path === "/api/playback.getStatus") return true;
  if (method === "POST" && /^\/api\/playback\.(play|pause|next)$/.test(path)) return true;
  if (method === "POST" && /^\/api\/playback\.volume\?percent=(?:100|[1-9]?\d)$/.test(path)) return true;
  if (method === "POST" && /^\/api\/playback\.playlist\?id=[A-Za-z0-9]{22}$/.test(path)) return true;
  if (method === "GET" && path === "/api/system-audio") return true;
  if (method === "POST" && /^\/api\/client-audio\.poll(?:\?.*)?$/.test(path)) {
    const query = new URLSearchParams(path.split("?")[1] || "");
    const allowedKeys = new Set(["id", "phase", "started", "version", "rtt", "preparationReceivedAt", "receivedAt", "readyAt", "startedAt", "completedAt"]);
    return [...query.keys()].every(key => allowedKeys.has(key)) &&
      (!query.has("id") || /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(query.get("id"))) &&
      (!query.has("phase") || /^(Downloading|Ready|Playing|Completed|Failed|Interrupted|Skipped|Idle)$/.test(query.get("phase"))) &&
      (!query.has("started") || query.get("started") === "1") &&
      [...query].every(([key, value]) => !["version", "rtt", "preparationReceivedAt", "receivedAt", "readyAt", "startedAt", "completedAt"].includes(key) || /^\d{1,16}$/.test(value));
  }
  if (method === "GET" && /^\/api\/client-audio\.file\?id=[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(path)) return true;
  if (method === "GET" && /^\/api\/client-audio\.sync(?:\?version=[a-f0-9]{64})?$/.test(path)) return true;
  if (method === "GET" && /^\/api\/client-audio\.sync-file\?hash=[a-f0-9]{64}$/.test(path)) return true;
  if (method === "POST" && /^\/api\/client-audio\.report\?id=[a-f0-9]{64}&at=\d{1,16}&phase=(?:Starting|Playing|Completed|Failed|Interrupted|Skipped)&kind=(?:announcements|advertisements)$/.test(path)) return true;
  return false;
}

function makeResponse(message, maxBytes) {
  let received = 0;
  const body = (async function* () {
    for await (const chunk of message) {
      received += chunk.length;
      if (received > maxBytes) { message.destroy(new Error("Scheduler response exceeded the permitted size.")); throw new Error("Scheduler response exceeded the permitted size."); }
      yield chunk;
    }
  })();
  const read = async () => {
    const chunks = [];
    let size = 0;
    for await (const chunk of body) { chunks.push(Buffer.from(chunk)); size += chunk.length; }
    return Buffer.concat(chunks, size);
  };
  const headers = { get: name => {
    const value = message.headers[String(name).toLowerCase()];
    return Array.isArray(value) ? value.join(", ") : value === undefined ? null : String(value);
  } };
  return { status: message.statusCode || 502, ok: (message.statusCode || 0) >= 200 && (message.statusCode || 0) < 300,
    headers, body, json: async () => JSON.parse((await read()).toString("utf8")), text: async () => (await read()).toString("utf8"),
    arrayBuffer: async () => { const bytes = await read(); return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength); } };
}

function createMtlTransport({ getAddress, getCredentials, securePort = 38944 }) {
  async function request(input, options = {}) {
    const address = getAddress();
    if (!address) throw Object.assign(new Error("Scheduler address is not configured."), { code: "TWC_NO_SCHEDULER" });
    const origin = secureOrigin(address, securePort);
    let url;
    try { url = new URL(input); } catch { throw new Error("Invalid internal Scheduler request."); }
    if (url.origin !== origin || !isIPv4(url.hostname) || !allowed(url.pathname + url.search, String(options.method || "GET").toUpperCase()))
      throw Object.assign(new Error("Scheduler operation is not permitted by the Client transport."), { code: "TWC_ROUTE_DENIED" });
    if (options.body !== undefined && options.body !== null && options.body !== "") throw new Error("Scheduler Client requests cannot include an unapproved body.");
    const method = String(options.method || "GET").toUpperCase();
    const headers = options.headers || {};
    const authorization = headers.Authorization || headers.authorization;
    const forgetRoute = url.pathname === "/api/client-forget" && method === "POST";
    if (typeof authorization !== "string" || !(forgetRoute
      ? /^Forget [a-f0-9]{32} [A-Za-z0-9_-]{43}$/.test(authorization)
      : /^Pairing [A-Za-z0-9_-]{43}$/.test(authorization)))
      throw Object.assign(new Error("Scheduler pairing authorization is unavailable."), { code: "TWC_AUTH_UNAVAILABLE" });
    for (const key of Object.keys(headers)) if (!/^(authorization|x-twc-audio-version)$/i.test(key)) throw new Error("Unapproved Scheduler request header.");
    if (headers["X-TWC-Audio-Version"] !== undefined && headers["X-TWC-Audio-Version"] !== "3") throw new Error("Unsupported Client audio protocol version.");
    const credentials = await getCredentials(url.hostname);
    if (!credentials || !credentials.ca || !credentials.cert || !credentials.key) throw Object.assign(new Error("Secure Client certificate is unavailable."), { code: "TWC_CERT_UNAVAILABLE", permanent: true });
    const maxBytes = url.pathname === "/api/system-audio" ? Number.MAX_SAFE_INTEGER
      : url.pathname.endsWith(".file") || url.pathname.endsWith("sync-file") ? 100 * 1024 * 1024 : 12 * 1024 * 1024;
    return new Promise((resolve, reject) => {
      if (options.signal?.aborted) return reject(options.signal.reason || new Error("Request aborted."));
      const req = https.request({ protocol: "https:", hostname: url.hostname, port: securePort, path: url.pathname + url.search,
        method, headers: { Authorization: authorization, ...(headers["X-TWC-Audio-Version"] ? { "X-TWC-Audio-Version": headers["X-TWC-Audio-Version"] } : {}) },
        ca: credentials.ca, cert: credentials.cert, key: credentials.key, rejectUnauthorized: true, minVersion: "TLSv1.2",
        checkServerIdentity: (host, cert) => tls.checkServerIdentity(host, cert), agent: false,
      }, response => resolve(makeResponse(response, maxBytes)));
      const onAbort = () => req.destroy(options.signal.reason || new Error("Request aborted."));
      options.signal?.addEventListener("abort", onAbort, { once: true });
      req.setTimeout(30_000, () => req.destroy(Object.assign(new Error("Scheduler request timed out."), { code: "ETIMEDOUT" })));
      req.once("error", error => {
        options.signal?.removeEventListener("abort", onAbort);
        if (/^(?:ERR_TLS_CERT|ERR_SSL.*(?:CERT|CA))/.test(error.code || "") ||
            ["CERT_HAS_EXPIRED", "UNABLE_TO_VERIFY_LEAF_SIGNATURE", "DEPTH_ZERO_SELF_SIGNED_CERT", "TWC_CERT_UNAVAILABLE",
              "certificate-unavailable", "invalid-certificate", "storage-unavailable", "recovery-required"].includes(error.code)) error.permanent = true;
        reject(error);
      });
      req.once("response", response => response.once("close", () => options.signal?.removeEventListener("abort", onAbort)));
      req.end();
    });
  }
  return { request, secureOrigin: address => secureOrigin(address, securePort) };
}

module.exports = { createMtlTransport, secureOrigin, allowed };
