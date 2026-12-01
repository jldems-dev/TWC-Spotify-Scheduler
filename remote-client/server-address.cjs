const { isIPv4 } = require("node:net");

function serverOrigin(value) {
  const match = typeof value === "string" && /^(?:http:\/\/)?([\d.]+)(?::(\d{1,5}))?\/?$/i.exec(value.trim());
  if (!match || !isIPv4(match[1])) throw new Error("Enter Admin’s private IPv4 address, with a port if needed.");
  const [first, second] = match[1].split(".").map(Number);
  if (!(first === 10 || (first === 172 && second >= 16 && second <= 31) || (first === 192 && second === 168)))
    throw new Error("Admin must have a private IPv4 address on the local network.");
  const port = match[2] === undefined ? 38942 : Number(match[2]);
  if (port < 1 || port > 65535) throw new Error("Enter a port from 1 to 65535.");
  return new URL(`http://${match[1]}:${port}`).origin;
}

function permitsDashboardRequest(origin, request) {
  try {
    const url = new URL(request.url);
    return url.origin === origin && (
      (url.protocol === "http:" && request.resourceType !== "subFrame") ||
      (url.protocol === "blob:" && request.resourceType === "image")
    );
  } catch {
    return false;
  }
}

function connectionError(origin, failure) {
  if (typeof failure === "number") {
    const reasons = {
      401: "Scheduler rejected the connection credentials",
      403: "Scheduler refused this LAN connection",
      404: "Scheduler dashboard or status endpoint was not found",
      429: "Scheduler is receiving too many requests",
      502: "Scheduler could not load the dashboard status",
      503: "Scheduler dashboard is temporarily unavailable",
    };
    return `${reasons[failure] || "Scheduler returned an unexpected response"} (HTTP ${failure}) at ${origin}.`;
  }
  const code = /(?:ERR_[A-Z_]+|E(?:CONNREFUSED|CONNRESET|HOSTUNREACH|NETUNREACH|TIMEDOUT)|UND_ERR_CONNECT_TIMEOUT)/.exec(String(failure?.cause?.code || failure?.code || failure))?.[0];
  const reasons = {
    ERR_CONNECTION_REFUSED: "Connection refused",
    ECONNREFUSED: "Connection refused",
    ERR_ADDRESS_UNREACHABLE: "LAN address unreachable",
    EHOSTUNREACH: "LAN address unreachable",
    ENETUNREACH: "LAN network unreachable",
    ERR_CONNECTION_TIMED_OUT: "Connection timed out",
    ERR_TIMED_OUT: "Connection timed out",
    ETIMEDOUT: "Connection timed out",
    UND_ERR_CONNECT_TIMEOUT: "Connection timed out",
    ERR_CONNECTION_RESET: "Connection reset",
    ECONNRESET: "Connection reset",
    ERR_NETWORK_CHANGED: "Network changed during the connection",
    ERR_INTERNET_DISCONNECTED: "Network disconnected",
    ERR_ABORTED: "Connection request was cancelled or timed out",
  };
  const reason = reasons[code] || (failure?.name === "TimeoutError" ? "Connection timed out" : "Could not establish a connection");
  return `${reason}${code ? ` (${code})` : ""} at ${origin}.`;
}

module.exports = { serverOrigin, permitsDashboardRequest, connectionError };
