const fs = require("node:fs/promises");
const path = require("node:path");

const repository = "jldems-dev/TWC-Spotify-Scheduler";
const versionPattern = "(?:0|[1-9]\\d{0,8})\\.(?:0|[1-9]\\d{0,8})\\.(?:0|[1-9]\\d{0,8})";
const versionRE = new RegExp(`^${versionPattern}$`);
const compare = (a, b) => a.localeCompare(b, "en", { numeric: true });
const historyLimit = 20;
const refreshInterval = 6 * 60 * 60 * 1000;
const channels = {
  scheduler: { prefix: "v", installer: version => `TWC-Stafford-Music-Scheduler-Setup-${version}.exe`, metadata: "latest.yml" },
  client: { prefix: "client-v", installer: () => "TWC-Spotify-Client-Setup.exe", metadata: "client.yml" },
};

function parseNotes(body) {
  if (typeof body !== "string" || body.length > 60_000) return [];
  const sections = [];
  let section = { title: "", lines: [] };
  sections.push(section);
  for (const raw of body.replace(/<!--[\s\S]*?-->/g, "").split(/\r?\n/)) {
    const line = raw.trim();
    const heading = /^(?:#{1,6}\s+(.+?)\s*#*|\*\*([^*]+)\*\*)$/.exec(line);
    if (heading) {
      const title = (heading[1] || heading[2]).trim();
      section = { title: /^version\s+v?\d/i.test(title) ? "" : title, lines: [] };
      sections.push(section);
    } else if (line && !/^\*{0,2}Full Changelog\b/i.test(line) && !/^<!--/.test(line)) {
      const bullet = /^(?:[-*+] |\d+[.)] )/.exec(line);
      const content = line.slice(bullet?.[0].length ?? 0)
        .replace(/\[([^\]]+)\]\([^\n)]*\)/g, "$1")
        .replace(/\*\*([^*]+)\*\*|`([^`]+)`/g, "$1$2");
      section.lines.push({ text: content, bullet: !!bullet });
    }
  }
  return sections.filter(({ title, lines }) => lines.length &&
    !/^(?:what['’]s changed|new contributors|full changelog)$/i.test(title));
}

function selectRelease(application, release) {
  const channel = channels[application];
  if (!release || release.draft !== false || release.prerelease !== false ||
      typeof release.tag_name !== "string" || !release.tag_name.startsWith(channel.prefix) ||
      !Array.isArray(release.assets) || typeof release.published_at !== "string") return;
  const version = release.tag_name.slice(channel.prefix.length);
  const published = Date.parse(release.published_at);
  if (!versionRE.test(version) || !Number.isFinite(published)) return;
  const base = `https://github.com/${repository}/releases/download/${release.tag_name}/`;
  if (![channel.installer(version), channel.metadata].every(name => release.assets.some(asset =>
    asset?.name === name && asset.state === "uploaded" && asset.browser_download_url === base + name &&
    Number.isSafeInteger(asset.size) && asset.size > 0))) return;
  return { version, date: new Date(published).toISOString(), body: typeof release.body === "string" && release.body.length <= 60_000 ? release.body : "" };
}

function createReleaseNotes({ application, version, directory, request = fetch,
  credential = () => process.env.GH_TOKEN || process.env.GITHUB_TOKEN, now = Date.now }) {
  const file = path.join(directory, "release-notes.json");
  let refresh;
  let retryAt = 0;
  let unavailable = false;
  const content = { installed: version, pending: null, fetchedAt: null, releases: [] };
  let writes = Promise.resolve();
  function persist() {
    const json = JSON.stringify({ application, ...content });
    writes = writes.catch(() => {}).then(async () => {
      const pending = file + ".tmp";
      await fs.writeFile(pending, json, { mode: 0o600 });
      await fs.rename(pending, file);
    });
    return writes;
  }
  let initialized;
  function initialize() {
    return initialized ??= (async () => {
      let saved;
      try {
        const stat = await fs.stat(file);
        if (stat.size <= 2_000_000) saved = JSON.parse(await fs.readFile(file, "utf8"));
      } catch {}
      const valid = saved?.application === application && typeof saved.installed === "string" && versionRE.test(saved.installed);
      if (valid) {
        content.installed = saved.installed;
        content.pending = saved.pending === saved.installed ? saved.pending : null;
        content.fetchedAt = Number.isFinite(saved.fetchedAt) && saved.fetchedAt <= now() ? saved.fetchedAt : null;
        if (Array.isArray(saved.releases)) content.releases = saved.releases.slice(0, historyLimit).filter(entry =>
          entry && typeof entry.version === "string" && versionRE.test(entry.version) &&
          typeof entry.date === "string" && Number.isFinite(Date.parse(entry.date)) &&
          typeof entry.body === "string" && entry.body.length <= 60_000);
      }
      if (compare(version, content.installed) > 0) {
        content.installed = version;
        content.pending = version;
      }
      if (!valid || version !== saved.installed) await persist().catch(() => {});
    })();
  }

  async function refreshNotes() {
    if ((content.fetchedAt !== null && now() - content.fetchedAt < refreshInterval && !content.pending) || now() < retryAt) return;
    const token = credential();
    if (!token || !/^[A-Za-z0-9_]{20,512}$/.test(token)) { unavailable = true; return; }
    const byVersion = new Map(content.releases.map(release => [release.version, release]));
    const signal = AbortSignal.timeout(10_000);
    try {
      for (let page = 1; page <= 5; page++) {
        const response = await request(`https://api.github.com/repos/${repository}/releases?per_page=100&page=${page}`, {
          headers: { Accept: "application/vnd.github+json", Authorization: `Bearer ${token}`, "X-GitHub-Api-Version": "2022-11-28" },
          signal, redirect: "error",
        });
        if (!response.ok) throw new Error("Release notes unavailable.");
        const releases = await response.json();
        if (!Array.isArray(releases) || releases.length > 100) throw new Error("Invalid release list.");
        for (const item of releases) {
          const release = selectRelease(application, item);
          if (release) {
            release.body = release.body.replaceAll(token, "[redacted]");
            byVersion.set(release.version, release);
          }
        }
        if (!response.headers.get("link")?.includes('rel="next"')) break;
      }
      const versions = [...byVersion.values()].sort((a, b) => compare(b.version, a.version));
      content.releases = [...versions.filter(entry => compare(entry.version, version) <= 0).slice(0, historyLimit - 1),
        ...versions.filter(entry => compare(entry.version, version) > 0).slice(0, 1)];
      content.fetchedAt = now();
      retryAt = content.fetchedAt + refreshInterval;
      unavailable = false;
      await persist().catch(() => {});
    } catch {
      retryAt = now() + 10 * 60 * 1000;
      unavailable = true;
    }
  }

  return {
    async view() {
      await initialize();
      refresh ??= refreshNotes().finally(() => { refresh = undefined; });
      await refresh;
      const releases = content.releases.filter(entry => compare(entry.version, version) <= 0)
        .sort((a, b) => compare(b.version, a.version))
        .map(({ version, date, body }) => ({ version, date, sections: parseNotes(body) }))
        .filter(entry => entry.sections.length);
      return {
        installedVersion: version, releases, unavailable,
        automatic: content.pending === version && releases.some(entry => entry.version === version),
      };
    },
    async displayed() {
      await initialize();
      if (content.pending !== version || !content.releases.some(entry => entry.version === version && parseNotes(entry.body).length)) return;
      content.pending = null;
      await persist().catch(() => {});
    },
  };
}

module.exports = { createReleaseNotes, selectRelease, parseNotes };
