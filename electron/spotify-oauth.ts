import { createHash, randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { readSpotifyResponse, validateOAuthCallback } from "./spotify-utils";

export const spotifyRedirectUri = "http://127.0.0.1:8888/callback";
const redirect = new URL(spotifyRedirectUri);
const scopes = "user-read-private user-read-playback-state user-modify-playback-state playlist-read-private playlist-read-collaborative";

export async function authorizeSpotify(options: {
  clientId: string;
  openBrowser: (url: string) => Promise<void>;
  signal: AbortSignal;
  onStage: (stage: "waiting" | "connecting") => void;
  fetcher?: typeof fetch;
  timeoutMs?: number;
}) {
  const clientId = options.clientId.trim();
  if (!/^[a-f0-9]{32}$/i.test(clientId)) throw new Error("Enter a valid Spotify Client ID from the Spotify Developer Dashboard.");
  const verifier = randomBytes(48).toString("base64url");
  const state = randomBytes(24).toString("hex");
  const auth = new URL("https://accounts.spotify.com/authorize");
  auth.search = new URLSearchParams({
    response_type: "code", client_id: clientId, redirect_uri: spotifyRedirectUri,
    code_challenge_method: "S256", code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    state, scope: scopes,
  }).toString();

  const server = createServer();
  const signal = options.signal;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let cancel: (() => void) | undefined;
  let waiting = true;
  let code: string;
  try {
    code = await new Promise<string>((resolve, reject) => {
      cancel = () => reject(new Error("Spotify authorization canceled. Try again when ready."));
      signal.addEventListener("abort", cancel, { once: true });
      if (signal.aborted) { cancel(); return; }
      timer = setTimeout(() => reject(new Error("Spotify authorization timed out. Use the registered redirect URI and try again.")), options.timeoutMs ?? 180_000);
      server.on("error", error => reject((error as NodeJS.ErrnoException).code === "EADDRINUSE"
        ? new Error("Port 8888 is already in use. Close the application using it, then retry Spotify authorization.")
        : new Error(`Could not start the Spotify callback on port 8888: ${error.message}`)));
      server.on("request", (req, res) => {
        if (req.method !== "GET" || req.headers.host !== redirect.host || req.url?.split("?")[0] !== redirect.pathname) {
          res.writeHead(404).end();
          return;
        }
        const reply = (status: number, message: string) => res.writeHead(status, {
          "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store", Connection: "close",
        }).end(message);
        const url = new URL(req.url, redirect);
        try {
          const result = validateOAuthCallback(url.href, spotifyRedirectUri, state);
          reply(200, "Authorization received. Return to TWC Spotify Scheduler to finish connecting.");
          resolve(result.code);
        } catch {
          const validSession = url.searchParams.getAll("state").length === 1 && url.searchParams.get("state") === state;
          const message = url.searchParams.get("error") === "access_denied"
            ? "Spotify authorization was canceled or denied. Click Connect Spotify to retry."
            : "Spotify returned an invalid authorization callback. Try again from Settings.";
          reply(400, validSession ? message : "This callback does not match the current Spotify authorization.");
          if (validSession) reject(new Error(message));
        }
      });
      server.listen(Number(redirect.port), redirect.hostname, () => {
        if (!waiting || signal.aborted) return;
        void Promise.resolve().then(() => {
          options.onStage("waiting");
          return options.openBrowser(auth.href);
        })
          .catch(() => reject(new Error("Could not open the Spotify authorization page. Check your default browser and try again.")));
      });
    });
  } finally {
    waiting = false;
    clearTimeout(timer);
    if (cancel) signal.removeEventListener("abort", cancel);
    server.close();
    server.closeIdleConnections();
    setTimeout(() => server.closeAllConnections(), 250).unref();
  }

  signal.throwIfAborted();
  options.onStage("connecting");
  const fetcher = options.fetcher ?? fetch;
  const requestSignal = AbortSignal.any([signal, AbortSignal.timeout(15_000)]);
  const response = await fetcher("https://accounts.spotify.com/api/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code", code, redirect_uri: spotifyRedirectUri, client_id: clientId, code_verifier: verifier,
    }),
    signal: requestSignal,
  });
  const token = await readSpotifyResponse(response);
  if (!token || typeof token.access_token !== "string" || !token.access_token || token.access_token.length > 8192 ||
    !Number.isFinite(token.expires_in) || token.expires_in <= 0 ||
    (token.refresh_token !== undefined && (typeof token.refresh_token !== "string" || !token.refresh_token || token.refresh_token.length > 8192))) {
    throw new Error("Spotify returned invalid credentials. Try authorizing again.");
  }
  return token;
}
