const { execFileSync } = require("node:child_process");
const { writeFileSync } = require("node:fs");

const channels = {
  scheduler: { name: "TWC Spotify Scheduler", tag: /^v\d+\.\d+\.\d+(?:-[\w.-]+)?(?:\+[\w.-]+)?$/ },
  client: { name: "TWC Spotify Client", tag: /^client-v(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/ },
};
const categories = {
  feat: "New Features",
  perf: "Improvements",
  fix: "Bug Fixes",
  security: "Security Updates",
  docs: "Other Changes",
  refactor: "Improvements",
};
const sharedModules = new Set([
  "remote-client/audio-service.cjs",
  "remote-client/date-format.mjs",
  "remote-client/date-format.d.mts",
  "remote-client/release-notes.cjs",
  "assets/icons/app-icon-release.ico",
  "src/style.css",
]);

function pathOwner(file) {
  if (/(?:^|\/)[^/]+\.test\.[^/]+$/.test(file) ||
      /^(?:\.github\/|\.gitignore$|release\.js$|verify-certificate-packages\.cjs$)/.test(file) ||
      /(?:^|\/)package-lock\.json$/.test(file)) return;
  if (sharedModules.has(file)) return "shared";
  if (/^remote-client\/(?:package\.json|builder\.cjs|dev\.cjs)$/.test(file)) return;
  if (file.startsWith("remote-client/")) return "client";
  if (/^electron\/(?:client-|lan-|remote-release|bootstrap-|dashboard-cards|certificate-lifecycle|device-)/.test(file)) return "shared";
  if (/^(?:electron\/|src\/|index\.html$)/.test(file)) return "scheduler";
  if (/^assets\/(?:branding\/twc-stafford-logo\.png$|client-modal\.css$|spotify\.png$|fonts\/Poppins-(?:Regular|Medium|Bold)\.ttf$)/.test(file)) return "shared";
  return "unknown";
}

function renderNotes({ application, tag, commits, repositoryUrl, generatedBody = "", previous, warn }) {
  const { name } = channels[application];
  const version = tag.replace(/^(?:client-)?v/, "");
  const sections = new Map([...new Set(Object.values(categories))].map(category => [category, []]));
  for (const { sha, subject, files } of commits) {
    const owners = new Set(files.map(pathOwner).filter(Boolean));
    if (!owners.size || /^(?:chore|ci|build|test|style)(?:\([^)]*\))?!?:/i.test(subject)) continue;
    const match = /^(feat|fix|perf|security|docs|refactor)(?:\(([^)]+)\))?!?:\s+(\S.*)$/i.exec(subject);
    const scope = match?.[2]?.toLowerCase();
    const explicit = ["scheduler", "client", "shared"].includes(scope);
    const inferred = owners.size === 1 && owners.has(application);
    if (!match || (!explicit && !inferred)) {
      if (match && owners.size === 1 && (owners.has("client") || owners.has("scheduler"))) continue;
      warn(sha);
      continue;
    }
    if (explicit && scope !== application && scope !== "shared") continue;
    const [, type, , description] = match;
    const pr = / \(#(\d+)\)$/.exec(description);
    const prUrl = pr && `${repositoryUrl}/pull/${pr[1]}`;
    const link = prUrl && generatedBody.split(/\s+/).includes(prUrl)
      ? `[#${pr[1]}](${prUrl})`
      : `[${sha.slice(0, 7)}](${repositoryUrl}/commit/${sha})`;
    sections.get(categories[type.toLowerCase()]).push(`- ${description} (${link})`);
  }
  const entries = [...sections].filter(([, bullets]) => bullets.length);
  const lines = [`# ${name} ${version} (${tag})`, ""];
  if (!entries.length) lines.push("No user-facing changes were classified for this release.", "");
  for (const [category, bullets] of entries) lines.push(`## ${category}`, ...bullets, "");
  if (previous) lines.push(`**Full Changelog**: ${repositoryUrl}/compare/${previous}...${tag}`, "");
  return lines.join("\n");
}

function prepareNotes({ application, tag, releases, git, generate, repositoryUrl, warn }) {
  if (!channels[application]?.tag.test(tag)) throw new Error("Invalid application release tag.");
  const existing = releases.find(release => release.tag_name === tag);
  if (existing?.draft) throw new Error(`A draft release already exists for ${tag}. Review it on GitHub.`);
  if (existing) return;

  const target = git("rev-parse", "--verify", `refs/tags/${tag}^{commit}`);
  const ancestors = new Set(git("rev-list", target).split("\n"));
  let previous;
  let shortest = Infinity;
  for (const release of releases) {
    const base = release.tag_name;
    if (release.draft !== false || !release.published_at || !channels[application].tag.test(base)) continue;
    const commit = git("rev-parse", "--verify", `refs/tags/${base}^{commit}`);
    if (!ancestors.has(commit)) continue;
    const distance = Number(git("rev-list", "--count", `${commit}..${target}`));
    if (distance < shortest) {
      previous = base;
      shortest = distance;
    }
  }

  const range = previous ? `refs/tags/${previous}..${target}` : target;
  const commits = git("log", "--no-merges", "--format=%H%x00%s", range).split("\n").filter(Boolean).map(line => {
    const [sha, subject] = line.split("\0");
    const files = git("diff-tree", "--root", "--no-commit-id", "--name-only", "--no-renames", "-r", "-z", sha).split("\0").filter(Boolean);
    return { sha, subject, files };
  });
  const generatedBody = previous ? generate(tag, previous, target) ?? "" : "";
  return renderNotes({ application, tag, commits, repositoryUrl, generatedBody, previous, warn });
}

function main() {
  const [application, output] = process.argv.slice(2);
  const tag = process.env.RELEASE_TAG;
  const repository = process.env.GITHUB_REPOSITORY;
  const run = (command, args) => execFileSync(command, args, { encoding: "utf8", maxBuffer: 32 * 1024 * 1024 }).trimEnd();
  const api = (...args) => JSON.parse(run("gh", ["api", ...args]));
  const pages = api(`repos/${repository}/releases?per_page=100`, "--paginate", "--slurp");
  const body = prepareNotes({
    application, tag, releases: pages.flat(),
    git: (...args) => run("git", args),
    generate: (current, previous, target) => api(`repos/${repository}/releases/generate-notes`,
      "-f", `tag_name=${current}`, "-f", `previous_tag_name=${previous}`, "-f", `target_commitish=${target}`).body,
    repositoryUrl: `https://github.com/${repository}`,
    warn: sha => console.error(`Skipped commit ${sha}: missing release-note classification.`),
  });
  if (body === undefined) {
    console.log("existing");
  } else {
    if (body.length > 60_000) throw new Error("Release notes exceed the What's New size limit.");
    writeFileSync(output, body, "utf8");
    console.log("create");
  }
}

if (require.main === module) main();
module.exports = { prepareNotes, renderNotes };
