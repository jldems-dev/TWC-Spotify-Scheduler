const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const { createReleaseNotes, parseNotes, selectRelease } = require("./remote-client/release-notes.cjs");

const token = "github_pat_example_test_credential";
const date = "2026-07-20T08:00:00Z";
const repository = "jldems-dev/TWC-Spotify-Scheduler";
const body = "### Improvements\n- Faster startup\n### Bug Fixes\n\n## What's Changed\n- Generated commit summary";

function release(tag, notes = body) {
  const client = tag.startsWith("client-");
  const version = tag.replace(/^(?:client-)?v/, "");
  const names = client ? ["TWC-Spotify-Client-Setup.exe", "client.yml"] :
    [`TWC-Stafford-Music-Scheduler-Setup-${version}.exe`, "latest.yml"];
  return { tag_name: tag, published_at: date, draft: false, prerelease: false, body: notes,
    assets: names.map(name => ({ name, state: "uploaded", size: 50,
      browser_download_url: `https://github.com/${repository}/releases/download/${tag}/${name}` })) };
}

async function fixture(t, application, options = {}) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "twc-whats-new-"));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  return (version, overrides) => createReleaseNotes({ application, version, directory, credential: () => token, ...options, ...overrides });
}

test("Scheduler and Client authenticate separately and select the matching release and assets", async t => {
  const calls = [];
  const request = async (url, options) => {
    calls.push(url);
    assert.equal(options.headers.Authorization, `Bearer ${token}`);
    assert.equal(options.redirect, "error");
    assert.equal(new URL(url).origin, "https://api.github.com");
    return url.endsWith("page=1")
      ? Response.json([release("client-v1.0.4", "### New Features\n- Client update"), release("v1.0.4")],
        { headers: { Link: '<https://unexpected.invalid>; rel="next"' } })
      : Response.json([release("v1.0.11", `### Security\n- Scheduler update ${token}`)]);
  };
  const scheduler = (await fixture(t, "scheduler", { request }))("1.0.11");
  const client = (await fixture(t, "client", { request }))("1.0.4");
  const schedulerView = await scheduler.view();
  const clientView = await client.view();
  assert.deepEqual(schedulerView.releases.map(item => item.version), ["1.0.11", "1.0.4"]);
  assert.deepEqual(clientView.releases.map(item => item.version), ["1.0.4"]);
  assert.equal(clientView.releases[0].sections[0].lines[0].text, "Client update");
  assert.equal(schedulerView.releases[0].sections[0].lines[0].text, "Scheduler update [redacted]");
  assert.ok(!JSON.stringify(schedulerView).includes(token));
  await scheduler.view();
  assert.equal(calls.length, 4);
});

test("only a higher installed version prompts, once after acknowledgment, including offline", async t => {
  const boot = await fixture(t, "client", { request: async () =>
    Response.json([release("client-v1.0.5"), release("client-v1.0.4"), release("client-v1.0.3")]) });
  const first = await boot("1.0.4").view();
  assert.equal(first.automatic, false);
  assert.deepEqual(first.releases.map(item => item.version), ["1.0.4", "1.0.3"]);
  const offline = { credential: () => undefined, request: () => assert.fail("No unauthenticated fetch") };
  assert.equal((await boot("1.0.4", offline).view()).automatic, false);
  const updated = boot("1.0.5", offline);
  const upgrade = await updated.view();
  assert.equal(upgrade.automatic, true);
  assert.equal(upgrade.releases[0].version, "1.0.5");
  await updated.displayed();
  assert.equal((await boot("1.0.5", offline).view()).automatic, false);
  assert.equal((await boot("1.0.4", offline).view()).automatic, false);
  assert.equal((await boot("1.0.5", offline).view()).automatic, false);
});

test("missing notes stay pending and failed authentication leaves cached notes readable", async t => {
  let response = () => Response.json([release("v1.0.10"), release("v1.0.11", null)]);
  const boot = await fixture(t, "scheduler", { request: async () => response() });
  await boot("1.0.10").view();
  const missing = await boot("1.0.11").view();
  assert.equal(missing.automatic, false);
  assert.deepEqual(missing.releases.map(item => item.version), ["1.0.10"]);

  response = () => new Response(token, { status: 401 });
  const failure = await boot("1.0.11").view();
  assert.equal(failure.unavailable, true);
  assert.deepEqual(failure.releases, missing.releases);
  assert.ok(!JSON.stringify(failure).includes(token));

  response = () => Response.json([release("v1.0.11")]);
  assert.equal((await boot("1.0.11").view()).automatic, true);
});

test("ignores invalid mapping, invalid responses and empty or generated sections", async t => {
  assert.equal(selectRelease("scheduler", release("client-v1.0.11")), undefined);
  assert.equal(selectRelease("client", { ...release("client-v1.0.4"), draft: true }), undefined);
  assert.equal(selectRelease("client", { ...release("client-v1.0.4"), published_at: "invalid" }), undefined);
  assert.equal(selectRelease("client", { ...release("client-v1.0.4"), assets: release("v1.0.4").assets }), undefined);
  assert.equal(selectRelease("client", release("client-v1.0.4-beta")), undefined);
  assert.deepEqual(parseNotes(body), [{ title: "Improvements", lines: [{ text: "Faster startup", bullet: true }] }]);
  assert.deepEqual(parseNotes("<!-- ignored -->\n## What's Changed\n* PR title\n**Full Changelog**: url"), []);
  const boot = await fixture(t, "client", { request: async () => Response.json({ body: "Wrong response shape" }) });
  assert.deepEqual(await boot("1.0.4").view(), { installedVersion: "1.0.4", automatic: false, unavailable: true, releases: [] });
});
