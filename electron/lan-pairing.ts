import { createHash, randomBytes, randomInt } from "node:crypto";
import { readFile, rename, writeFile } from "node:fs/promises";

const lifetime = 90 * 24 * 60 * 60 * 1000;
const digest = (token: string) => createHash("sha256").update(token).digest("hex");
const validToken = (token: string) => /^[A-Za-z0-9_-]{43}$/.test(token);
type Entry = { hash: string; expires: number; revoked?: boolean; name?: string; address?: string; lastSeen?: number };
type Request = { id: string; name: string; address: string; code: string; expires: number; status: "pending" | "approved" | "rejected" | "used" };

export class LanPairings {
  private writes = Promise.resolve();
  private requests = new Map<string, Request>();
  private activity = new Map<string, { address: string; lastSeen: number }>();
  constructor(private file: () => string, private now = Date.now) {}

  private async entries(): Promise<Entry[]> {
    try {
      const value = JSON.parse(await readFile(this.file(), "utf8"));
      if (Array.isArray(value)) return value.filter(entry => typeof entry?.hash === "string"
        && /^[a-f0-9]{64}$/.test(entry.hash) && Number.isSafeInteger(entry.expires) && entry.expires > this.now());
    } catch (error) {
      if (!(error instanceof SyntaxError) && (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    return [];
  }

  private update<T>(change: (entries: Entry[]) => T): Promise<T> {
    const work = this.writes.then(async () => {
      const entries = await this.entries();
      const value = change(entries);
      const file = this.file();
      await writeFile(file + ".tmp", JSON.stringify(entries), { mode: 0o600 });
      await rename(file + ".tmp", file);
      return value;
    });
    this.writes = work.then(() => undefined, () => undefined);
    return work;
  }

  issue(name?: string, address?: string) {
    return this.update(entries => {
      if (entries.filter(entry => !entry.revoked).length >= 32) return null;
      const token = randomBytes(32).toString("base64url");
      entries.push({ hash: digest(token), expires: this.now() + lifetime, name, address });
      return token;
    });
  }

  async allows(token: string) {
    if (!validToken(token)) return false;
    const hash = digest(token);
    await this.writes;
    return (await this.entries()).some(entry => entry.hash === hash && !entry.revoked);
  }

  revoke(token: string) {
    return this.revokeId(digest(token));
  }

  revokeId(id: string) {
    return this.update(entries => {
      const entry = entries.find(entry => entry.hash === id);
      if (entry) entry.revoked = true;
      this.activity.delete(id);
      const oldest = entries.filter(item => item.revoked).slice(0, -128);
      if (oldest.length) entries.splice(0, entries.length, ...entries.filter(item => !oldest.includes(item)));
    });
  }

  revokeAll() {
    this.clearRequests();
    return this.update(entries => {
      for (const entry of entries) entry.revoked = true;
      if (entries.length > 128) entries.splice(0, entries.length - 128);
      this.activity.clear();
    });
  }

  async revoked(token: string) {
    return validToken(token) && (await this.entries()).some(entry => entry.hash === digest(token) && entry.revoked);
  }

  seen(token: string, address: string) {
    const hash = digest(token);
    const previous = this.activity.get(hash);
    const lastSeen = this.now();
    this.activity.set(hash, { address, lastSeen });
    if (previous?.address === address && Math.floor(lastSeen / 60_000) === Math.floor(previous.lastSeen / 60_000)) return;
    return this.update(entries => {
      const entry = entries.find(item => item.hash === hash && !item.revoked);
      if (entry) Object.assign(entry, { address, lastSeen });
    });
  }

  private expireRequests() {
    for (const [key, request] of this.requests) {
      if (request.expires <= this.now()) this.requests.delete(key);
    }
  }

  request(key: string, name: string, address: string) {
    this.expireRequests();
    if (!validToken(key) || this.requests.size >= 32 ||
        [...this.requests.values()].filter(item => item.address === address && ["pending", "approved"].includes(item.status)).length >= 3) return null;
    const hash = digest(key);
    if (this.requests.has(hash)) return null;
    let code: string;
    do { code = String(randomInt(1_000_000)).padStart(6, "0"); }
    while ([...this.requests.values()].some(item => item.code === code));
    const request: Request = { id: randomBytes(16).toString("hex"), name, address, code, expires: this.now() + 120_000, status: "pending" };
    this.requests.set(hash, request);
    return { code, expires: request.expires };
  }

  decide(id: string, approve: boolean) {
    this.expireRequests();
    const request = [...this.requests.values()].find(item => item.id === id && item.status === "pending");
    if (!request) return false;
    request.status = approve ? "approved" : "rejected";
    return true;
  }

  async redeem(key: string, address: string) {
    this.expireRequests();
    if (!validToken(key)) return { status: "authentication-failed" };
    const hash = digest(key);
    const request = this.requests.get(hash);
    if (!request || request.status === "used") return { status: "expired" };
    if (request.address !== address) return { status: "authentication-failed" };
    if (request.status === "pending") return { status: "pending" };
    if (request.status === "rejected") return { status: "rejected" };
    request.status = "used";
    const token = await this.issue(request.name, address);
    return token ? { status: "approved", token } : { status: "limit" };
  }

  clearRequests() {
    this.requests.clear();
    this.activity.clear();
  }

  async management(online: boolean) {
    this.expireRequests();
    await this.writes;
    const clients = (await this.entries()).filter(entry => !entry.revoked).map(entry => {
      const live = this.activity.get(entry.hash);
      return {
        id: entry.hash, name: entry.name || "Legacy Client", address: live?.address ?? entry.address ?? null,
        lastSeen: live?.lastSeen ?? entry.lastSeen ?? null, online: online && !!live && this.now() - live.lastSeen < 30_000,
      };
    });
    return { requests: [...this.requests.values()].filter(item => item.status === "pending"), clients };
  }
}
