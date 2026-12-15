// Tag keeper (pr_tags): the real queue, ledger, github and policy code against a temp state dir, with only `gh` faked.
import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { useTempState } from "../test/helpers.mjs";
import { normalizeConfig } from "../lib/config.mjs";
import * as ledger from "../lib/ledger.mjs";
import { renderReview } from "../knowledge/reviewer.mjs";
import { renderVerificationMarker } from "../factory/policy.mjs";
import { pollOnce } from "./poll.mjs";

const REPO = "acme/widgets";
const T0 = new Date("2026-12-14T10:00:00Z");
const CHECKS = { paths: { ok: true, violations: [] }, secrets: { ok: true, kinds: [], count: 0 }, size: { ok: true, total: 10, limit: 150 } };
const SHA1 = "1".repeat(40);
const SHA2 = "2".repeat(40);
const MAJOR = [{ severity: "major", file: "src/a.js", note: "the cache is never invalidated after a delete" }];

let st;
beforeEach(() => {
  st = useTempState();
});
afterEach(() => st.cleanup());

function mkConfig({ tags = true, autofix = { enabled: false }, reviewer = true } = {}) {
  return normalizeConfig({
    owner_login: "alice",
    limits: { max_runs_per_day: 50 },
    repos: {
      [REPO]: {
        allowed_actors: ["alice"],
        reviewer: { enabled: reviewer, branch_prefixes: ["claude/"] },
        review_autofix: autofix,
        ...(tags ? { pr_tags: { enabled: true } } : {}),
      },
    },
  });
}

// A fake GitHub that applies label writes, so a second poll sees what the first one did.
function world() {
  const w = { pulls: [], reviews: {}, comments: {}, checkRuns: {}, mergeable: {}, repoLabels: [], calls: [], writes: [] };
  w.gh = async (args, opts = {}) => {
    const line = args.join(" ");
    w.calls.push(line);
    const raw = args.find((a) => a.startsWith("repos/")) || "";
    const [pth] = raw.split("?");
    const rest = pth.replace(`repos/${REPO}`, "");
    const ok = (v) => ({ code: 0, stdout: JSON.stringify(v), stderr: "" });
    let m;
    if (args.includes("POST")) {
      w.writes.push(line);
      if (rest === "/labels") {
        w.repoLabels.push(args[args.indexOf("-f") + 1].replace("name=", ""));
        return ok({});
      }
      if ((m = rest.match(/^\/issues\/(\d+)\/labels$/))) {
        const p = w.pulls.find((x) => x.number === Number(m[1]));
        for (const name of JSON.parse(opts.input || "{}").labels || []) if (!p.labels.some((l) => l.name === name)) p.labels.push({ name });
        p.updated_at = `bumped-${w.writes.length}`;
        return ok({});
      }
      return ok({});
    }
    if (args.includes("DELETE")) {
      w.writes.push(line);
      if ((m = rest.match(/^\/issues\/(\d+)\/labels\/(.+)$/))) {
        const p = w.pulls.find((x) => x.number === Number(m[1]));
        p.labels = p.labels.filter((l) => l.name !== decodeURIComponent(m[2]));
        p.updated_at = `bumped-${w.writes.length}`;
        return ok({});
      }
    }
    if (args.includes("PUT") || args.includes("PATCH")) {
      w.writes.push(line);
      return ok({});
    }
    if (rest === "/issues" || rest === "/issues/comments" || rest === "/pulls/comments") return ok([]);
    if (rest === "/pulls") return ok(w.pulls.filter((p) => p.state === "open"));
    if ((m = rest.match(/^\/pulls\/(\d+)\/reviews$/))) return ok(w.reviews[m[1]] || []);
    if ((m = rest.match(/^\/issues\/(\d+)\/comments$/))) return ok(w.comments[m[1]] || []);
    if ((m = rest.match(/^\/pulls\/(\d+)$/))) {
      const p = w.pulls.find((x) => x.number === Number(m[1]));
      return ok({ ...p, mergeable: m[1] in w.mergeable ? w.mergeable[m[1]] : true });
    }
    if (rest === "/git/ref/heads/main") return ok({ object: { sha: "base1" } });
    if ((m = rest.match(/^\/commits\/([^/]+)\/check-runs$/))) return ok({ check_runs: w.checkRuns[m[1]] || [] });
    if ((m = rest.match(/^\/commits\/([^/]+)\/status$/))) return ok({ statuses: [] });
    return { code: 1, stdout: "", stderr: `fake gh: no route ${line}` };
  };
  return w;
}

let rid = 1;
function addPr(w, { n = 5, ref = "claude/x", sha = SHA1, author = "alice", labels = [] } = {}) {
  w.pulls.push({ number: n, state: "open", title: "Agent PR", body: "<!-- claudevin:pr -->\nbody", user: { login: author }, updated_at: "2026-12-14T09:00:00Z", labels: labels.map((name) => ({ name })), head: { ref, sha, repo: { full_name: REPO } } });
  return w.pulls.at(-1);
}
function addReview(w, n, sha, findings = [], { user = "alice" } = {}) {
  const body = renderReview({ checks: CHECKS, model: { summary: "ok", findings, tests_ok: null }, modelStatus: "ok", headSha: sha });
  (w.reviews[n] ||= []).push({ id: rid++, body, commit_id: sha, user: { login: user }, submitted_at: "2026-12-14T09:01:00Z" });
}
function addRecord(w, n, sha, result, { user = "alice", kind = "device" } = {}) {
  (w.comments[n] ||= []).push({ id: rid++, body: `${renderVerificationMarker({ sha, kind, result })}\nPixel: ${result}`, user: { login: user }, created_at: `2026-12-14T09:0${rid % 10}:00Z` });
}
const poll = (w, config, now = T0) => pollOnce({ config, gh: w.gh, now: () => now });
const tagsOf = (w, n = 5) => w.pulls.find((p) => p.number === n).labels.map((l) => l.name).filter((x) => x.startsWith("cv:"));
const events = () => ledger.readEvents({ type: "pr_tag_set" });

test("off by default: no label is read or written", async () => {
  const w = world();
  addPr(w);
  await poll(w, mkConfig({ tags: false }));
  assert.deepEqual(tagsOf(w), []);
  assert.equal(w.writes.some((c) => c.includes("/labels")), false);
});

test("a PR with no review gets cv:needs-review; a label is created in the repo the first time it is needed", async () => {
  const w = world();
  addPr(w);
  await poll(w, mkConfig());
  assert.deepEqual(tagsOf(w), ["cv:needs-review"]);
  assert.deepEqual(w.repoLabels, ["cv:needs-review"]);
  const [ev] = events();
  assert.deepEqual({ pr: ev.pr_number, from: ev.from, to: ev.to, sha: ev.head_sha }, { pr: 5, from: [], to: "needs-review", sha: SHA1 });
  addPr(w, { n: 6, ref: "claude/y" });
  addPr(w, { n: 7, ref: "claude/z" });
  addReview(w, 7, SHA1);
  await poll(w, mkConfig());
  assert.deepEqual(w.repoLabels, ["cv:needs-review", "cv:needs-test"], "an existing label is not created again");
  assert.deepEqual(tagsOf(w, 6), ["cv:needs-review"]);
  assert.deepEqual(tagsOf(w, 7), ["cv:needs-test"]);
});

test("at most the per-poll cap of PRs is relabelled; the rest follow on later polls", async () => {
  const w = world();
  for (const n of [1, 2, 3, 4, 5]) addPr(w, { n, ref: `claude/b${n}` });
  const tagged = () => [1, 2, 3, 4, 5].filter((n) => tagsOf(w, n).length === 1).length;
  const r = await pollOnce({ config: mkConfig(), gh: w.gh, now: () => T0, maxTagWritesPerPoll: 2 });
  assert.equal(tagged(), 2);
  assert.ok(r.skipped.some((s) => s.reason === "pr_tags_deferred" && s.why === "write_cap"));
  await pollOnce({ config: mkConfig(), gh: w.gh, now: () => T0, maxTagWritesPerPoll: 2 });
  assert.equal(tagged(), 4);
  await pollOnce({ config: mkConfig(), gh: w.gh, now: () => T0, maxTagWritesPerPoll: 2 });
  assert.equal(tagged(), 5);
});

test("clean review: needs-test; a pass record by an allowed actor for the head commit: ready-to-merge", async () => {
  const w = world();
  addPr(w);
  addReview(w, 5, SHA1);
  await poll(w, mkConfig());
  assert.deepEqual(tagsOf(w), ["cv:needs-test"]);
  addRecord(w, 5, SHA1, "pass", { user: "mallory" });
  w.pulls[0].updated_at = "after-stranger";
  await poll(w, mkConfig());
  assert.deepEqual(tagsOf(w), ["cv:needs-test"], "a record pasted by someone not allowed is ignored");
  addRecord(w, 5, SHA2, "pass");
  w.pulls[0].updated_at = "after-stale";
  await poll(w, mkConfig());
  assert.deepEqual(tagsOf(w), ["cv:needs-test"], "a record for another commit does not count");
  addRecord(w, 5, SHA1, "pass");
  w.pulls[0].updated_at = "after-pass";
  await poll(w, mkConfig());
  assert.deepEqual(tagsOf(w), ["cv:ready-to-merge"]);
  assert.equal(events().at(-1).reason, "test passed on this commit");
});

test("a finding, a red check, a conflict or a failed test each give cv:needs-fix", async () => {
  const cases = {
    finding: (w) => addReview(w, 5, SHA1, MAJOR),
    check: (w) => (addReview(w, 5, SHA1), (w.checkRuns[SHA1] = [{ name: "ci", status: "completed", conclusion: "failure" }])),
    conflict: (w) => (addReview(w, 5, SHA1), (w.mergeable[5] = false)),
    test: (w) => (addReview(w, 5, SHA1), addRecord(w, 5, SHA1, "fail")),
  };
  for (const [name, setup] of Object.entries(cases)) {
    const w = world();
    addPr(w);
    setup(w);
    await poll(w, mkConfig({ autofix: { enabled: true, actions: [] } }));
    assert.deepEqual(tagsOf(w), ["cv:needs-fix"], name);
  }
});

test("an owner label gives cv:needs-owner without reading reviews, checks or comments", async () => {
  const w = world();
  addPr(w, { labels: ["hold"] });
  addReview(w, 5, SHA1);
  addRecord(w, 5, SHA1, "pass");
  await poll(w, mkConfig({ reviewer: false }));
  assert.deepEqual(tagsOf(w), ["cv:needs-owner"]);
  assert.equal(w.calls.some((c) => c.includes("/issues/5/comments") || c.includes("check-runs")), false);
});

test("with the fix loop off, something to fix goes to the owner", async () => {
  const w = world();
  addPr(w);
  addReview(w, 5, SHA1, MAJOR);
  await poll(w, mkConfig());
  assert.deepEqual(tagsOf(w), ["cv:needs-owner"]);
  assert.match(events().at(-1).reason, /fix loop is off/);
});

test("missing, doubled, stale and hand-added tags are corrected to exactly one", async () => {
  const w = world();
  addPr(w, { labels: ["cv:ready-to-merge", "cv:needs-fix", "bug"] });
  await poll(w, mkConfig());
  assert.deepEqual(tagsOf(w), ["cv:needs-review"], "a hand-added ready tag with no review and no record does not stand");
  assert.ok(w.pulls[0].labels.some((l) => l.name === "bug"), "other labels are left alone");
  assert.deepEqual(events().at(-1).from.sort(), ["needs-fix", "ready-to-merge"]);
});

test("a new push sends a ready PR back to review", async () => {
  const w = world();
  const pr = addPr(w);
  addReview(w, 5, SHA1);
  addRecord(w, 5, SHA1, "pass");
  await poll(w, mkConfig());
  assert.deepEqual(tagsOf(w), ["cv:ready-to-merge"]);
  pr.head.sha = SHA2;
  pr.updated_at = "pushed";
  await poll(w, mkConfig());
  assert.deepEqual(tagsOf(w), ["cv:needs-review"]);
});

test("a test worker's cv:testing claim is kept while the PR still waits for a test", async () => {
  const w = world();
  addPr(w, { labels: ["cv:testing"] });
  addReview(w, 5, SHA1);
  await poll(w, mkConfig());
  assert.deepEqual(tagsOf(w), ["cv:testing"]);
  assert.equal(events().length, 0);
});

test("an unchanged PR is not read again until it changes or the recheck time passes", async () => {
  const w = world();
  const pr = addPr(w);
  addReview(w, 5, SHA1);
  await poll(w, mkConfig()); // labels it, which changes updated_at
  await poll(w, mkConfig()); // sees the new updated_at once, records it
  const reads = () => w.calls.filter((c) => c.includes("/pulls/5/reviews")).length;
  const settled = reads();
  await poll(w, mkConfig());
  // The normal review flow may read reviews itself; the tag keeper must not add a read.
  const perPollWithoutKeeper = reads() - settled;
  await poll(w, mkConfig());
  assert.equal(reads() - settled, perPollWithoutKeeper * 2, "no extra reads while nothing changed");
  w.checkRuns[SHA1] = [{ name: "ci", status: "completed", conclusion: "failure" }]; // CI does not touch updated_at
  await poll(w, mkConfig(), new Date(T0.getTime() + 60 * 60 * 1000));
  assert.deepEqual(tagsOf(w), ["cv:needs-test"], "not noticed within the recheck time");
  await poll(w, mkConfig(), new Date(T0.getTime() + 7 * 60 * 60 * 1000));
  assert.deepEqual(tagsOf(w), ["cv:needs-owner"], "noticed after it (fix loop off in this config)");
  pr.updated_at = "x";
});

test("a PR whose mergeability GitHub has not computed keeps its tag and is tried again", async () => {
  const w = world();
  addPr(w, { labels: ["cv:needs-review"] });
  addReview(w, 5, SHA1);
  w.mergeable[5] = null;
  const r = await poll(w, mkConfig());
  assert.deepEqual(tagsOf(w), ["cv:needs-review"]);
  assert.ok(r.skipped.some((s) => s.reason === "pr_tags_deferred" && s.number === 5));
  w.mergeable[5] = true;
  await poll(w, mkConfig());
  assert.deepEqual(tagsOf(w), ["cv:needs-test"]);
});

test("the keeper only labels: fork PRs, strangers' PRs and non-agent branches are untouched, and nothing is merged", async () => {
  const w = world();
  addPr(w, { n: 1, ref: "feature/x" });
  addPr(w, { n: 2, author: "mallory" });
  addPr(w, { n: 3 });
  w.pulls[2].head.repo.full_name = "mallory/widgets";
  addPr(w, { n: 4 });
  addReview(w, 4, SHA1);
  addRecord(w, 4, SHA1, "pass");
  await poll(w, mkConfig());
  for (const n of [1, 2, 3]) assert.deepEqual(tagsOf(w, n), [], `PR ${n}`);
  assert.deepEqual(tagsOf(w, 4), ["cv:ready-to-merge"]);
  assert.equal(w.writes.some((c) => /\/merge|\/ready|PUT|PATCH/.test(c)), false);
  assert.ok(w.writes.every((c) => c.includes("/labels")), "every write is a label write");
});
