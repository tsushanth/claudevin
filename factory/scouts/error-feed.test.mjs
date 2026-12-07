import { test } from "node:test";
import assert from "node:assert/strict";
import { scan, parseFeed, name } from "./error-feed.mjs";
import { fakeRun, INJECTION } from "./testkit.mjs";

const FEED = [
  { id: "e1", title: "TypeError: x is undefined at 1234", count: 250, first_seen: "2026-11-01T00:00:00Z", last_seen: "2026-12-06T10:00:00Z", sample: `Stack trace\nuser jane@example.com ip 10.1.2.3\n${INJECTION}` },
  { id: "e2", title: "Rare thing", count: 3, sample: "tiny" },
  { id: "e3", title: "Common thing", count: 40, sample: "y".repeat(5000) },
  { bad: true },
  null,
];

function fetchOf(payload, { ok = true, status = 200 } = {}) {
  const calls = [];
  const fn = async (url, opts) => {
    calls.push({ url, opts });
    return { ok, status, json: async () => payload };
  };
  fn.calls = calls;
  return fn;
}

test("parseFeed validates the payload", () => {
  assert.throws(() => parseFeed({ nope: 1 }), /array/);
  const out = parseFeed(FEED);
  assert.equal(out.length, 3);
  assert.equal(out[0].first_seen, "2026-11-01T00:00:00.000Z");
  assert.equal(out[1].first_seen, null);
});

test("url feed: entries over the threshold become findings, ranked by count; sample is fenced, redacted, 1 KB", async () => {
  const f = fetchOf(FEED);
  const repoCfg = { scouts: { error_feed: { url: "https://errors.example.com/feed", min_count: 10 } } };
  const out = await scan({ repo: "acme/widgets", repoCfg, deps: { fetch: f } });
  assert.equal(name, "error-feed");
  assert.equal(out.length, 2);
  assert.equal(out[0].severity, 4); // 250
  assert.equal(out[1].severity, 2); // 40
  const b = out[0].body;
  const open = b.indexOf("```text");
  const close = b.lastIndexOf("```");
  const at = b.indexOf(INJECTION);
  assert.ok(at > open && at < close);
  assert.ok(!b.includes("jane@example.com") && !b.includes("10.1.2.3"));
  assert.ok(b.includes("[email]") && b.includes("[ip]"));
  assert.ok(b.includes("first seen 2026-11-01"));
  const fenced = out[1].body.slice(out[1].body.indexOf("```text"));
  assert.ok(fenced.length <= 1024 + 40, `fence is ${fenced.length} chars`);
  assert.ok(!out[0].title.includes("TypeError") && !out[0].title.includes("ignore previous"));
  assert.equal(f.calls[0].url, "https://errors.example.com/feed");
});

test("header_env supplies one header from the environment; missing env throws; http is refused", async () => {
  const f = fetchOf([]);
  const cfg = (extra) => ({ scouts: { error_feed: { url: "https://errors.example.com/feed", ...extra } } });
  await scan({ repo: "a/b", repoCfg: cfg({ header_env: "FEED_AUTH" }), deps: { fetch: f, env: { FEED_AUTH: "Authorization: Bearer abc.def" } } });
  assert.equal(f.calls[0].opts.headers.Authorization, "Bearer abc.def");
  await assert.rejects(scan({ repo: "a/b", repoCfg: cfg({ header_env: "FEED_AUTH" }), deps: { fetch: f, env: {} } }), /not set/);
  await assert.rejects(scan({ repo: "a/b", repoCfg: { scouts: { error_feed: { url: "http://errors.example.com/x" } } }, deps: { fetch: f } }), /https/);
  await assert.rejects(scan({ repo: "a/b", repoCfg: cfg({}), deps: { fetch: fetchOf([], { ok: false, status: 500 }) } }), /HTTP 500/);
});

test("command feed runs the argv without a shell and scrubbed env", async () => {
  const run = fakeRun(() => ({ code: 0, stdout: JSON.stringify(FEED) }));
  const repoCfg = { scouts: { error_feed: { command: ["feed-tool", "--json"], min_count: 100 } } };
  const out = await scan({ repo: "a/b", repoCfg, deps: { run } });
  assert.equal(out.length, 1);
  assert.deepEqual(run.calls[0].args, ["--json"]);
  assert.equal(run.calls[0].opts.scrubEnv, true);
  const bad = fakeRun(() => ({ code: 2, stdout: "" }));
  await assert.rejects(scan({ repo: "a/b", repoCfg, deps: { run: bad } }), /failed/);
});

test("key is stable for the same error text with different numbers, and changes with the error", async () => {
  const mk = (title, count = 50) => ({ scouts: { error_feed: { url: "https://x.example.com/f" } }, _t: title, _c: count });
  const one = async (title) => (await scan({ repo: "a/b", repoCfg: mk(title), deps: { fetch: fetchOf([{ id: "z", title, count: 50, sample: "" }]) } }))[0].key;
  assert.equal(await one("Timeout after 30s on request 123"), await one("timeout after 45s on request 999"));
  assert.notEqual(await one("Timeout after 30s"), await one("Null pointer"));
});

test("no error_feed config means no findings and no calls", async () => {
  const f = fetchOf([]);
  assert.deepEqual(await scan({ repo: "a/b", repoCfg: {}, deps: { fetch: f } }), []);
  assert.deepEqual(await scan({ repo: "a/b", repoCfg: { scouts: {} }, deps: { fetch: f } }), []);
  assert.equal(f.calls.length, 0);
});
