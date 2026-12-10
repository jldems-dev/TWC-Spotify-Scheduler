const assert = require("node:assert/strict");
const { test } = require("node:test");
const { prepareNotes, renderNotes } = require("./release-notes.cjs");
const { parseNotes, selectRelease } = require("../../remote-client/release-notes.cjs");

const repositoryUrl = "https://github.com/jldems-dev/TWC-Spotify-Scheduler";
const changes = [
  ["feat: Schedule an announcement (#42)", ["src/App.tsx", "package-lock.json"]],
  ["fix: Reconnect to Scheduler", ["remote-client/discovery.cjs"]],
  ["security(shared): Reject expired credentials", ["remote-client/release-notes.cjs"]],
  ["perf(client): Load the dashboard faster", ["electron/lan-remote-dashboard.ts"]],
  ["docs(scheduler): Explain backup restoration", ["README.md"]],
  ["refactor(scheduler): Simplify schedule recovery", ["electron/scheduler.ts"]],
  ["feat: Ambiguous mixed change", ["src/App.tsx", "remote-client/main.cjs"]],
  ["misc cleanup", ["src/App.tsx"]],
  ["fix: CI-only change", [".github/workflows/release.yml"]],
  ["fix: Update lockfile", ["package-lock.json"]],
  ["style: Reformat UI", ["src/App.tsx"]],
].map(([subject, files], index) => ({ sha: String(index + 1).repeat(40), subject, files }));

test("generates separate, categorized bodies that the installed apps can read", () => {
  const skipped = [];
  const common = {
    repositoryUrl, commits: changes, warn: sha => skipped.push(sha),
    generatedBody: `* Update in ${repositoryUrl}/pull/42\n* Unrelated PR title`,
  };
  for (const [application, tag, previous, version, names, sections] of [
    ["scheduler", "v2.0.0", "v1.9.0", "2.0.0",
      ["TWC-Stafford-Music-Scheduler-Setup-2.0.0.exe", "latest.yml"],
      ["New Features", "Improvements", "Security Updates", "Other Changes"]],
    ["client", "client-v1.2.0", "client-v1.1.0", "1.2.0",
      ["TWC-Spotify-Client-Setup.exe", "client.yml"],
      ["Improvements", "Bug Fixes", "Security Updates"]],
  ]) {
    const body = renderNotes({ ...common, application, tag, previous });
    assert.match(body, new RegExp(` ${version.replaceAll(".", "\\.")} \\(${tag}\\)`));
    assert.match(body, /Reject expired credentials/);
    assert.doesNotMatch(body, /Ambiguous|misc cleanup|CI-only|Update lockfile|Reformat|Unrelated/);
    if (application === "scheduler") {
      assert.match(body, /pull\/42/);
      assert.doesNotMatch(body, /Reconnect|dashboard faster/);
    } else {
      assert.match(body, /Reconnect|dashboard faster/);
      assert.doesNotMatch(body, /announcement|backup restoration|schedule recovery/);
    }
    const release = selectRelease(application, {
      tag_name: tag, draft: false, prerelease: false, published_at: "2026-12-10T00:00:00Z", body,
      assets: names.map(name => ({ name, size: 1, state: "uploaded",
        browser_download_url: `${repositoryUrl}/releases/download/${tag}/${name}` })),
    });
    assert.equal(release.version, version);
    assert.deepEqual(parseNotes(release.body).map(section => section.title), sections);
  }
  assert(skipped.includes(changes[6].sha));
  assert(skipped.includes(changes[7].sha));
});

function release(tag_name, draft = false) {
  return { tag_name, draft, published_at: "2026-12-01T00:00:00Z" };
}

test("uses the nearest same-app published ancestor and handles an empty GitHub body", () => {
  const refs = { "v2.0.0": "target", "v1.0.0": "old", "v1.9.0": "previous", "v1.8.0": "diverged" };
  const git = (...args) => {
    const command = args.join(" ");
    if (args[0] === "rev-parse") return refs[args[2].slice(10, -9)] ?? assert.fail(command);
    return ({
      "rev-list target": "target\nprevious\nold",
      "rev-list --count old..target": "2",
      "rev-list --count previous..target": "1",
      "log --no-merges --format=%H%x00%s refs/tags/v1.9.0..target": "sha\0fix: Restore saved schedule",
      "diff-tree --root --no-commit-id --name-only --no-renames -r -z sha": "src/App.tsx\0",
    })[command] ?? assert.fail(command);
  };
  const body = prepareNotes({
    application: "scheduler", tag: "v2.0.0", repositoryUrl, git, warn: assert.fail,
    releases: ["v1.0.0", "v1.8.0", "v1.9.0", "client-v4.0.0"].map(tag => release(tag)).concat(release("v1.9.1", true)),
    generate: (...args) => {
      assert.deepEqual(args, ["v2.0.0", "v1.9.0", "target"]);
      return "";
    },
  });
  assert.match(body, /## Bug Fixes\n- Restore saved schedule/);
  assert.match(body, /compare\/v1\.9\.0\.\.\.v2\.0\.0/);
});

test("first Client release reads tagged history and emits a visible fallback for no entries", () => {
  const calls = [];
  const body = prepareNotes({
    application: "client", tag: "client-v1.0.0", repositoryUrl, releases: [release("v5.0.0")],
    git: (...args) => { calls.push(args); return args[0] === "log" ? "" : "target"; },
    generate: assert.fail, warn: assert.fail,
  });
  assert.deepEqual(calls.at(-1), ["log", "--no-merges", "--format=%H%x00%s", "target"]);
  assert.match(body, /No user-facing changes were classified/);
  assert.equal(parseNotes(body).length, 1);
  assert.doesNotMatch(body, /Full Changelog/);
});

test("existing releases, including releases with empty bodies, skip generation", () => {
  const options = { application: "client", tag: "client-v1.0.4", git: assert.fail, generate: assert.fail };
  assert.equal(prepareNotes({ ...options, releases: [{ ...release(options.tag), body: null }] }), undefined);
  assert.throws(() => prepareNotes({ ...options, releases: [release(options.tag, true)] }), /draft release already exists/);
  assert.throws(() => prepareNotes({ ...options, tag: "v1.0.4", releases: [] }), /Invalid application release tag/);
});
