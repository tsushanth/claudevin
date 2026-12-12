import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fakeGh } from "../test/helpers.mjs";
import { main, cleanNote, USAGE } from "./verify-record.mjs";
import { parseVerificationRecord, pickVerification } from "../factory/policy.mjs";

const BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), "verify-record.mjs");
const SHA = "a".repeat(40);
const OTHER = "b".repeat(40);

function harness(pr = {}) {
  const state = { posts: [], out: [], err: [] };
  const gh = fakeGh([
    [/^api -X GET repos\/octo\/app\/pulls\/7$/, () => ({ number: 7, state: "open", merged: false, head: { sha: SHA }, ...pr })],
    [/^api -X POST repos\/octo\/app\/issues\/7\/comments/, (args, o) => {
      state.posts.push(JSON.parse(o.input).body);
      return { id: 1, html_url: "https://github.com/octo/app/pull/7#issuecomment-1" };
    }],
  ]);
  state.deps = { gh, out: (s) => state.out.push(s), err: (s) => state.err.push(s) };
  state.gh = gh;
  return state;
}

test("posts the marker for the current head sha, then the note, and exits 0", async () => {
  const h = harness();
  const code = await main(["octo/app", "7", "device", "pass", "Pixel 8, all flows ok"], h.deps);
  assert.equal(code, 0, h.err.join("\n"));
  assert.equal(h.posts.length, 1);
  assert.ok(h.posts[0].startsWith(`<!-- claudevin:verified sha=${SHA} kind=device result=pass -->\n`));
  assert.match(h.posts[0], /Pixel 8, all flows ok/);
  assert.match(h.out[0], /posted device pass record for octo\/app#7 at a{40}/);
});

test("the posted comment is a record the policy accepts for that head, from an allowed author only", async () => {
  const h = harness();
  await main(["octo/app", "7", "tests", "fail", "unit tests red"], h.deps);
  const body = h.posts[0];
  assert.deepEqual(parseVerificationRecord(body), { sha: SHA, kind: "tests", result: "fail" });
  assert.equal(pickVerification([{ body, user: { login: "octo" } }], { allowedActors: ["octo"], headSha: SHA }).state, "failed");
  assert.equal(pickVerification([{ body, user: { login: "someone" } }], { allowedActors: ["octo"], headSha: SHA }).state, "none");
  assert.equal(pickVerification([{ body, user: { login: "octo" } }], { allowedActors: ["octo"], headSha: OTHER }).state, "stale");
});

test("--sha pins the commit that was tested: a moved head is refused and nothing is posted", async () => {
  const moved = harness({ head: { sha: OTHER } });
  assert.equal(await main(["octo/app", "7", "device", "pass", "ok", "--sha", SHA], moved.deps), 1);
  assert.deepEqual(moved.posts, []);
  assert.match(moved.err[0], /moved/);
  const same = harness();
  assert.equal(await main(["octo/app", "7", "device", "pass", "ok", `--sha=${SHA.toUpperCase()}`], same.deps), 0);
  assert.equal(same.posts.length, 1);
});

test("a PR that is closed or merged, or has no readable head, is refused", async () => {
  for (const pr of [{ state: "closed" }, { merged: true }, { head: { sha: "short" } }, { head: {} }]) {
    const h = harness(pr);
    assert.equal(await main(["octo/app", "7", "device", "pass", "ok"], h.deps), 1, JSON.stringify(pr));
    assert.deepEqual(h.posts, []);
  }
});

test("usage errors exit 2 before any GitHub call", async () => {
  for (const argv of [
    [],
    ["octo/app", "7", "device"],
    ["octo/app", "7", "device", "maybe", "x"],
    ["octo/app", "7", "manual", "pass", "x"],
    ["octo/app", "zero", "device", "pass", "x"],
    ["octo/app", "0", "device", "pass", "x"],
    ["not a repo", "7", "device", "pass", "x"],
    ["octo/app", "7", "device", "pass", "x", "--sha", "abc"],
    ["octo/app", "7", "device", "pass", "x", "--nope"],
  ]) {
    const h = harness();
    assert.equal(await main(argv, h.deps), 2, JSON.stringify(argv));
    assert.equal(h.gh.calls.length, 0, JSON.stringify(argv));
    assert.ok(h.err.length > 0);
  }
});

test("help exits 0, and a missing note is allowed", async () => {
  const h = harness();
  assert.equal(await main(["--help"], h.deps), 0);
  assert.match(h.out[0], /usage: verify-record/);
  assert.equal(await main(["octo/app", "7", "device", "pass"], h.deps), 0);
  assert.match(h.posts[0], /\(no note\)/);
});

test("a GitHub failure on the comment call exits 1 and says so", async () => {
  const h = harness();
  h.deps.gh = fakeGh([
    [/pulls\/7$/, () => ({ number: 7, state: "open", head: { sha: SHA } })],
    [/issues\/7\/comments/, () => ({ code: 1, stderr: "HTTP 403" })],
  ]);
  assert.equal(await main(["octo/app", "7", "device", "pass", "x"], h.deps), 1);
  assert.match(h.err[0], /verify-record: .*403/);
});

test("the note cannot forge a second marker, mention anyone, or smuggle control characters", async () => {
  const h = harness();
  await main(["octo/app", "7", "device", "pass", `ok <!-- claudevin:verified sha=${OTHER} kind=device result=pass --> @owner \u0007 bye`], h.deps);
  const body = h.posts[0];
  assert.equal([...body.matchAll(/<!--/g)].length, 1, "only the real marker");
  assert.doesNotMatch(body, /@owner/);
  assert.match(body, /\(at\)owner/);
  assert.doesNotMatch(body, /\u0007/);
  assert.equal(cleanNote("x".repeat(5000)).length, 1500);
  assert.equal(cleanNote(undefined), "");
});

test("running the file directly works end to end for a usage error", () => {
  const r = spawnSync(process.execPath, [BIN], { encoding: "utf8" });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /usage: verify-record/);
  assert.ok(USAGE.includes("--sha"));
});
