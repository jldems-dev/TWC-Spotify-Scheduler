const https = require("node:https");
const { isIPv4 } = require("node:net");

const BOOTSTRAP_PORT = 38945;
const MAX_RESPONSE = 8192;

function requestBootstrapHttps(origin, caCertificatePem, route, method, body, pollingSecret, port = BOOTSTRAP_PORT, legacyToken) {
  const scheduler = new URL(origin);
  const [first, second] = scheduler.hostname.split(".").map(Number);
  const privateAddress = first === 10 || first === 172 && second >= 16 && second <= 31 || first === 192 && second === 168;
  const requestRoute = route === "/bootstrap/v1/requests";
  const pollRoute = /^\/bootstrap\/v1\/requests\/[a-f0-9]{32}$/.test(route);
  const challengeRoute = /^\/bootstrap\/v1\/requests\/[a-f0-9]{32}\/activation-challenge$/.test(route);
  const activationRoute = /^\/bootstrap\/v1\/requests\/[a-f0-9]{32}\/activate$/.test(route);
  const validRoute = requestRoute || pollRoute || challengeRoute || activationRoute;
  if (scheduler.protocol !== "http:" || scheduler.username || scheduler.password || scheduler.pathname !== "/" ||
      scheduler.search || scheduler.hash || !isIPv4(scheduler.hostname) || !privateAddress ||
      (legacyToken !== undefined && (!requestRoute || pollingSecret || !/^[A-Za-z0-9_-]{43}$/.test(legacyToken))) ||
      !Number.isInteger(port) || port < 1 || port > 65535 || !validRoute ||
      !(method === "POST" && (requestRoute || challengeRoute || activationRoute) || method === "GET" && pollRoute))
    throw new Error("Invalid Scheduler bootstrap address.");
  return new Promise((resolve, reject) => {
    const bytes = body ? Buffer.from(JSON.stringify(body)) : null;
    const request = https.request({ protocol: "https:", hostname: scheduler.hostname, port, path: route, method,
      ca: caCertificatePem, rejectUnauthorized: true, minVersion: "TLSv1.2", timeout: 7000,
      headers: { ...(bytes ? { "Content-Type": "application/json", "Content-Length": String(bytes.length) } : {}),
        ...(legacyToken ? { Authorization: "Migrate " + legacyToken } : pollingSecret ? { Authorization: "Poll " + pollingSecret } : {}) },
    }, response => {
      const chunks = []; let size = 0;
      response.on("data", chunk => {
        size += chunk.length;
        if (size > MAX_RESPONSE) { request.destroy(new Error("Bootstrap response is too large.")); return; }
        chunks.push(chunk);
      });
      response.on("end", () => {
        try { resolve({ status: response.statusCode || 0, body: JSON.parse(Buffer.concat(chunks).toString("utf8")) }); }
        catch { reject(new Error("Scheduler returned an invalid bootstrap response.")); }
      });
    });
    request.on("timeout", () => request.destroy(new Error("Scheduler bootstrap request timed out.")));
    request.on("error", reject);
    request.end(bytes || undefined);
  });
}

module.exports = { BOOTSTRAP_PORT, requestBootstrapHttps };
