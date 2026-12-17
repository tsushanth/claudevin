// Make-mergeable loop (review_autofix): the real queue, ledger, github and policy code against a temp state dir,
// with only `gh` faked.
import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { useTempState } from "../test/helpers.mjs";
import { normalizeConfig } from "../lib/config.mjs";
import * as queue from "../lib/queue.mjs";
import * as ledger from "../lib/ledger.mjs";
import { renderReview } from "../knowledge/reviewer.mjs";
import { pollOnce, autofixBackfill, REVIEW_MARKER, loadState } from "./poll.mjs";
import { clearBillingCache } from "../lib/billing-checks.mjs";

const REPO = "acme/widgets";
const NOW = new Date("2026-12-12T10:00:00Z");
const CHECKS = { paths: { ok: true, violations: [] }, secrets: { ok: true, kinds: [], count: 0 }, size: { ok: true, total: 10, limit: 150 } };

let st;
beforeEach(() => {
  st = useTempState();
  clearBillingCache();
});
afterEach(() => st.cleanup());

function mkConfig({ autofix, device_verify, reviewer = true } = {}) {
  return normalizeConfig({
    owner_login: "alice",
    limits: { max_runs_per_day: 50 },
    repos: {
      [REPO]: {
        allowed_actors: ["alice"],
        reviewer: { enabled: reviewer, branch_prefixes: ["claude/"] },
        ...(autofix === undefined ? {} : { review_autofix: autofix }),
        ...(device_verify === undefined ? {} : { device_verify }),
      },
    },
  });
}
const ON = { enabled: true };

function world() {
  const w = { pulls: [], reviews: {}, checkRuns: {}, statuses: {}, annotations: {}, jobs: {}, mergeable: {}, baseSha: "base1", posts: [], calls: [] };
  w.gh = async (args, opts = {}) => {
    w.calls.push(args.join(" "));
    const raw = args.find((a) => a.startsWith("repos/")) || "";
    const [pth] = raw.split("?");
    const rest = pth.replace(`repos/${REPO}`, "");
    const ok = (v) => ({ code: 0, stdout: JSON.stringify(v), stderr: "" });
    let m;
    if (args.includes("POST")) {
      w.posts.push({ path: rest, body: JSON.parse(opts.input || "{}") });
      return ok({});
    }
    if (rest === "/issues" || rest === "/issues/comments" || rest === "/pulls/comments") return ok([]);
    if (rest === "/pulls") return ok(w.pulls.filter((p) => p.state === (new URLSearchParams(raw.split("?")[1] || "").get("state") || "open")));
    if ((m = rest.match(/^\/pulls\/(\d+)\/reviews$/))) return ok(w.reviews[m[1]] || []);
    if ((m = rest.match(/^\/pulls\/(\d+)$/))) {
      const p = w.pulls.find((x) => x.number === Number(m[1]));
      return ok({ ...p, mergeable: m[1] in w.mergeable ? w.mergeable[m[1]] : true });
    }
    if (rest === "/git/ref/heads/main") return ok({ object: { sha: w.baseSha } });
    if ((m = rest.match(/^\/commits\/([^/]+)\/check-runs$/))) return ok({ check_runs: w.checkRuns[m[1]] || [] });
    if ((m = rest.match(/^\/commits\/([^/]+)\/status$/))) return ok({ statuses: w.statuses[m[1]] || [] });
    if ((m = rest.match(/^\/check-runs\/(\d+)\/annotations$/))) return ok(w.annotations[m[1]] || []);
    if ((m = rest.match(/^\/actions\/jobs\/(\d+)$/)) && w.jobs[m[1]]) return ok(w.jobs[m[1]]);
    return { code: 1, stdout: "", stderr: `fake gh: no route ${args.join(" ")}` };
  };
  return w;
}

let rid = 1;
function addPr(w, { n = 5, ref = "claude/x", sha = "sha1", author = "alice", labels = [], body = "<!-- claudevin:pr -->\nbody" } = {}) {
  w.pulls.push({ number: n, state: "open", title: "Agent PR", body, user: { login: author }, labels: labels.map((name) => ({ name })), html_url: `https://github.com/${REPO}/pull/${n}`, head: { ref, sha, repo: { full_name: REPO } } });
}
function addReview(w, n, sha, findings, { user = "alice", status = "ok", tests_ok = null } = {}) {
  const model = status === "ok" ? { summary: "ok", findings, tests_ok } : null;
  const body = renderReview({ checks: CHECKS, model, modelStatus: status, headSha: sha });
  (w.reviews[n] ||= []).push({ id: rid++, body, commit_id: sha, user: { login: user }, submitted_at: `2026-12-12T09:0${rid % 10}:00Z` });
}
const poll = (w, config) => pollOnce({ config, gh: w.gh, now: () => NOW });
const tasks = () => queue.list().filter((t) => t.kind === "comment"); // review tasks come from the normal review flow
const events = (type) => ledger.readEvents({ type });
const MAJOR = [{ severity: "major", file: "src/a.js", note: "applyScratchThat runs before applySpokenPunctuation" }];

test("review_autofix is ON by default (no block), and enabled:false still turns it off with no CI or base-branch reads", async () => {
  const on = world();
  addPr(on);
  addReview(on, 5, "sha1", MAJOR);
  await poll(on, mkConfig());
  assert.equal(tasks().length, 1, "a repo with no review_autofix block gets the loop");
  assert.equal(tasks()[0].dedupe_key, `autofix:${REPO}#5:sha1`);

  const off = world();
  addPr(off, { n: 6, ref: "claude/y", sha: "sha6" });
  addReview(off, 6, "sha6", MAJOR);
  const before = tasks().length;
  await poll(off, mkConfig({ autofix: { enabled: false } }));
  assert.equal(tasks().length, before, "enabled:false is skipped");
  assert.equal(off.calls.some((c) => c.includes("check-runs") || c.includes("git/ref")), false);
});

test("major finding on the current head becomes ONE follow-up comment task that continues the PR branch", async () => {
  const w = world();
  addPr(w, { sha: "sha1" });
  addReview(w, 5, "sha1", [...MAJOR, { severity: "minor", file: "", note: "style nit @octocat" }]);
  const cfg = mkConfig({ autofix: ON });
  const r = await poll(w, cfg);
  assert.equal(r.enqueued.length, 1);
  const [t] = tasks();
  assert.equal(t.kind, "comment");
  assert.equal(t.dedupe_key, `autofix:${REPO}#5:sha1`);
  assert.equal(t.spec.title, "Address review findings on PR #5");
  assert.equal(t.spec.continue_branch, "claude/x");
  assert.equal(t.spec.pr_number, 5);
  assert.deepEqual(t.spec.autofix, { action: "review_findings" });
  assert.equal(t.source.type, "pr");
  assert.match(t.spec.body, /applyScratchThat runs before applySpokenPunctuation/);
  assert.doesNotMatch(t.spec.body, /style nit/, "minor findings are not sent");
  assert.match(t.spec.body, /Fix only the items above/);
  const ev = events("review_autofix_enqueued");
  assert.equal(ev.length, 1);
  assert.equal(ev[0].action, "review_findings");
  assert.equal(ev[0].task_id, t.id);
  // Same head again: nothing new.
  const r2 = await poll(w, cfg);
  assert.deepEqual(r2.enqueued, []);
  assert.equal(tasks().length, 1);
  assert.equal(events("review_autofix_enqueued").length, 1);
});

test("a fix queued or running for the PR blocks a second one; the loop never calls merge, ready, approve or label", async () => {
  const w = world();
  addPr(w, { sha: "sha1" });
  addReview(w, 5, "sha1", MAJOR);
  const cfg = mkConfig({ autofix: ON });
  await poll(w, cfg);
  w.pulls[0].head.sha = "sha2";
  addReview(w, 5, "sha2", MAJOR);
  const r = await poll(w, cfg);
  assert.deepEqual(r.enqueued, [], "the first task is still queued");
  assert.equal(w.posts.length, 0);
  assert.equal(w.calls.some((c) => /-X (PUT|PATCH|DELETE)|merge|labels|ready/i.test(c) && !c.includes("-X GET")), false);
});

test("a new head sha is reviewed again, and attempts stop at max_attempts_per_pr with one note on the PR", async () => {
  const w = world();
  addPr(w, { sha: "sha1" });
  const cfg = mkConfig({ autofix: { enabled: true, max_attempts_per_pr: 2 } });
  for (const sha of ["sha1", "sha2", "sha3"]) {
    w.pulls[0].head.sha = sha;
    addReview(w, 5, sha, MAJOR);
    await poll(w, cfg);
    for (const t of queue.list({ status: "queued" })) queue.finish(t.id, "done", { outcome: "pr_opened" }); // the worker finished
  }
  const all = tasks();
  assert.deepEqual(all.map((t) => t.dedupe_key).sort(), [`autofix:${REPO}#5:sha1`, `autofix:${REPO}#5:sha2`]);
  const skipped = events("review_autofix_skipped");
  assert.equal(skipped.at(-1).reason, "max_attempts_reached");
  assert.equal(events("review_autofix_needs_human").length, 1);
  assert.equal(w.posts.length, 1);
  assert.equal(w.posts[0].path, "/issues/5/comments");
  assert.ok(w.posts[0].body.body.startsWith("<!-- claudevin:note -->"));
  assert.doesNotMatch(w.posts[0].body.body, /@\w/);
  await poll(w, cfg);
  assert.equal(w.posts.length, 1, "the note is posted once");
  assert.equal(loadState(st.dir).repos[REPO].autofix.attempts["5"], 2);
});

test("max_per_day caps enqueues across PRs and is retried the next UTC day", async () => {
  const w = world();
  for (const n of [5, 6, 7]) {
    addPr(w, { n, ref: `claude/p${n}`, sha: `s${n}` });
    addReview(w, n, `s${n}`, MAJOR);
  }
  const cfg = mkConfig({ autofix: { enabled: true, max_per_day: 2 } });
  await poll(w, cfg);
  assert.equal(tasks().length, 2);
  assert.equal(events("review_autofix_skipped").filter((e) => e.reason === "max_per_day_reached").length, 1);
  await poll(w, cfg);
  assert.equal(events("review_autofix_skipped").filter((e) => e.reason === "max_per_day_reached").length, 1, "logged once per day");
  const next = await pollOnce({ config: cfg, gh: w.gh, now: () => new Date("2026-12-13T10:00:00Z") });
  assert.equal(next.enqueued.length, 1, "the third PR goes through the next day");
});

test("findings that only say nothing could be built or tested are skipped with a reason", async () => {
  const w = world();
  addPr(w, { sha: "sha1" });
  addReview(w, 5, "sha1", [{ severity: "major", file: "", note: "Nothing has been compiled or tested because the agent's Bash calls were blocked" }]);
  await poll(w, mkConfig({ autofix: ON }));
  assert.equal(tasks().length, 0);
  const ev = events("review_autofix_skipped");
  assert.equal(ev.length, 1);
  assert.equal(ev[0].reason, "only_unverifiable_findings");
});

test("a mix sends only the findings the model can act on", async () => {
  const w = world();
  addPr(w, { sha: "sha1" });
  addReview(w, 5, "sha1", [
    { severity: "major", file: "", note: "The code has never been compiled" },
    { severity: "blocker", file: "", note: "deletes the local watcher on 429" },
  ]);
  await poll(w, mkConfig({ autofix: ON }));
  const [t] = tasks();
  assert.match(t.spec.body, /deletes the local watcher on 429/);
  assert.doesNotMatch(t.spec.body, /never been compiled/);
});

test("untrusted reviews and stale reviews never trigger a fix", async () => {
  const w = world();
  addPr(w, { n: 5, ref: "claude/a", sha: "sha1" });
  addReview(w, 5, "sha1", MAJOR, { user: "mallory" }); // anyone can paste the marker
  addPr(w, { n: 6, ref: "claude/b", sha: "new" });
  addReview(w, 6, "old", MAJOR); // review of an older head
  addPr(w, { n: 7, ref: "claude/c", sha: "sha7", author: "mallory" });
  addReview(w, 7, "sha7", MAJOR);
  addPr(w, { n: 8, ref: "feature/human", sha: "sha8" });
  addReview(w, 8, "sha8", MAJOR);
  await poll(w, mkConfig({ autofix: ON }));
  assert.equal(tasks().length, 0);
  assert.equal(JSON.stringify(w.reviews).includes(REVIEW_MARKER), true);
});

test("a hold, do-not-merge or needs-owner label does not stop the fix: the PR is fixed like any other", async () => {
  const w = world();
  addPr(w, { n: 5, sha: "sha1", labels: ["hold"] });
  addReview(w, 5, "sha1", MAJOR);
  addPr(w, { n: 6, ref: "claude/z", sha: "sha6", labels: ["needs-owner", "do-not-merge"] });
  addReview(w, 6, "sha6", MAJOR);
  const cfg = mkConfig({ autofix: ON });
  await poll(w, cfg);
  await poll(w, cfg);
  assert.deepEqual(tasks().map((t) => t.dedupe_key).sort(), [`autofix:${REPO}#5:sha1`, `autofix:${REPO}#6:sha6`]);
  assert.equal(events("review_autofix_skipped").some((e) => e.reason === "hold_label"), false);
  assert.equal(events("review_autofix_enqueued").length, 2);
  assert.equal(w.posts.length, 0, "the loop still labels and merges nothing");
});

test("a held PR on a repo with enabled:false is still skipped", async () => {
  const w = world();
  addPr(w, { sha: "sha1", labels: ["hold"] });
  addReview(w, 5, "sha1", MAJOR);
  await poll(w, mkConfig({ autofix: { enabled: false } }));
  assert.equal(tasks().length, 0);
});

test("conflict with the default branch queues a merge task, once per base sha, and counts as an attempt", async () => {
  const w = world();
  addPr(w, { sha: "sha1" });
  addReview(w, 5, "sha1", []);
  w.mergeable["5"] = false;
  const cfg = mkConfig({ autofix: ON });
  await poll(w, cfg);
  const [t] = tasks();
  assert.equal(t.dedupe_key, `autoconflict:${REPO}#5:base1`);
  assert.equal(t.spec.title, "Resolve merge conflicts on PR #5");
  assert.equal(t.spec.merge_default, true);
  assert.equal(t.spec.continue_branch, "claude/x");
  assert.deepEqual(t.spec.autofix, { action: "conflicts" });
  assert.match(t.spec.body, /BOTH sides/);
  assert.match(t.spec.body, /NEEDS-HUMAN/);
  assert.equal(events("review_autofix_enqueued")[0].action, "conflicts");
  queue.finish(t.id, "done", { outcome: "no_change" });
  await poll(w, cfg);
  assert.equal(tasks().length, 1, "same base sha: no second conflict task");
  assert.equal(loadState(st.dir).repos[REPO].autofix.attempts["5"], 1);
});

test("mergeable not computed yet is retried, a clean merge state is remembered", async () => {
  const w = world();
  addPr(w, { sha: "sha1" });
  addReview(w, 5, "sha1", []);
  w.mergeable["5"] = null;
  const cfg = mkConfig({ autofix: ON });
  await poll(w, cfg);
  assert.equal(tasks().length, 0);
  assert.equal(loadState(st.dir).repos[REPO].autofix.mergeable.length, 0);
  w.mergeable["5"] = true;
  await poll(w, cfg);
  assert.equal(loadState(st.dir).repos[REPO].autofix.mergeable.length, 1);
  const pullCalls = () => w.calls.filter((c) => /pulls\/5(\s|$)/.test(c)).length;
  const before = pullCalls();
  await poll(w, cfg);
  assert.equal(pullCalls(), before, "no repeat getPull for the same head and base");
});

test("failing CI check on the head becomes a fix task; pending checks wait; passing checks do nothing", async () => {
  const w = world();
  addPr(w, { sha: "sha1" });
  addReview(w, 5, "sha1", []);
  const cfg = mkConfig({ autofix: ON });
  w.checkRuns.sha1 = [{ name: "unit", status: "in_progress", conclusion: null }];
  await poll(w, cfg);
  assert.equal(tasks().length, 0, "waits for CI");
  w.checkRuns.sha1 = [{ name: "unit", status: "completed", conclusion: "failure" }, { name: "lint", status: "completed", conclusion: "success" }];
  await poll(w, cfg);
  const [t] = tasks();
  assert.equal(t.spec.title, "Fix failing checks on PR #5");
  assert.match(t.spec.body, /\[failing check\] unit/);
  assert.doesNotMatch(t.spec.body, /lint/);
  assert.deepEqual(t.spec.autofix, { action: "failing_checks" });
});

test("the worker's stale 'tests failing' marker only counts before the first attempt", async () => {
  const w = world();
  addPr(w, { sha: "sha1", body: "<!-- claudevin:pr -->\n<!-- claudevin:tests=fail -->\nbody" });
  addReview(w, 5, "sha1", []);
  const cfg = mkConfig({ autofix: ON });
  await poll(w, cfg);
  assert.equal(tasks().length, 1);
  assert.match(tasks()[0].spec.body, /\[tests\]/);
  queue.finish(tasks()[0].id, "done", { outcome: "pr_opened" });
  w.pulls[0].head.sha = "sha2";
  addReview(w, 5, "sha2", []);
  await poll(w, cfg);
  assert.equal(tasks().length, 1, "after a fix attempt only live CI counts, so the old body marker is ignored");
});

test("findings and failing checks on one head go into one task (one attempt)", async () => {
  const w = world();
  addPr(w, { sha: "sha1" });
  addReview(w, 5, "sha1", MAJOR);
  w.checkRuns.sha1 = [{ name: "unit", status: "completed", conclusion: "failure" }];
  await poll(w, mkConfig({ autofix: ON }));
  assert.equal(tasks().length, 1);
  assert.match(tasks()[0].spec.body, /applyScratchThat/);
  assert.match(tasks()[0].spec.body, /\[failing check\] unit/);
});

test("actions can be narrowed per repo", async () => {
  const w = world();
  addPr(w, { sha: "sha1" });
  addReview(w, 5, "sha1", MAJOR);
  w.mergeable["5"] = false;
  w.checkRuns.sha1 = [{ name: "unit", status: "completed", conclusion: "failure" }];
  await poll(w, mkConfig({ autofix: { enabled: true, actions: ["review_findings"] } }));
  const [t] = tasks();
  assert.equal(t.spec.autofix.action, "review_findings");
  assert.doesNotMatch(t.spec.body, /failing check/);
  assert.equal(w.calls.some((c) => c.includes("check-runs")), false);
  assert.equal(w.calls.some((c) => c.includes("git/ref")), false);
});

test("a clean PR ends the loop; device_verify_requested is logged once per head, only when configured", async () => {
  const w = world();
  addPr(w, { sha: "sha1" });
  addReview(w, 5, "sha1", [{ severity: "minor", file: "", note: "nit" }]);
  const cfg = mkConfig({ autofix: ON, device_verify: { enabled: true, command: "./verify-on-phone.sh" } });
  await poll(w, cfg);
  await poll(w, cfg);
  assert.equal(tasks().length, 0);
  const ev = events("device_verify_requested");
  assert.equal(ev.length, 1);
  assert.equal(ev[0].pr_number, 5);
  assert.equal(ev[0].head_sha, "sha1");
  assert.equal(ev[0].command, "./verify-on-phone.sh");
  w.pulls[0].head.sha = "sha2";
  addReview(w, 5, "sha2", []);
  await poll(w, cfg);
  assert.equal(events("device_verify_requested").length, 2);

  // Not configured: nothing requested.
  const w2 = world();
  addPr(w2, { sha: "z1" });
  addReview(w2, 5, "z1", []);
  const before = events("device_verify_requested").length;
  await poll(w2, mkConfig({ autofix: ON }));
  assert.equal(events("device_verify_requested").length, before);
});

test("a PR with blocking findings is not requested for device verification", async () => {
  const w = world();
  addPr(w, { sha: "sha1" });
  addReview(w, 5, "sha1", MAJOR);
  await poll(w, mkConfig({ autofix: ON, device_verify: { enabled: true, command: "x.sh" } }));
  assert.equal(events("device_verify_requested").length, 0);
});

test("a secret-looking string in a finding is never copied into a task", async () => {
  const w = world();
  addPr(w, { sha: "sha1" });
  addReview(w, 5, "sha1", [{ severity: "major", file: "", note: `token ghp_${"a".repeat(36)} is logged` }]);
  await poll(w, mkConfig({ autofix: ON }));
  assert.equal(tasks().length, 0);
  assert.equal(events("review_autofix_skipped")[0].reason, "secret_in_findings");
});

// ---------------------------------------------------------------- agentctl autofix-backfill

const backfill = (w, config, opts) => autofixBackfill({ config, gh: w.gh, now: () => NOW }, opts);
const rowFor = (res, n) => res.repos[0].rows.filter((r) => r.pr === n);

test("backfill: enqueues findings, conflict and failing-check PRs, skips clean and non-agent PRs, and a second run does nothing", async () => {
  const w = world();
  addPr(w, { n: 5, ref: "claude/a", sha: "s5" }); // findings (and held: still fixed)
  w.pulls[0].labels = [{ name: "hold" }];
  addReview(w, 5, "s5", MAJOR);
  addPr(w, { n: 6, ref: "claude/b", sha: "s6" }); // conflict
  addReview(w, 6, "s6", []);
  w.mergeable["6"] = false;
  addPr(w, { n: 7, ref: "claude/c", sha: "s7" }); // failing check
  addReview(w, 7, "s7", []);
  w.checkRuns.s7 = [{ name: "unit", status: "completed", conclusion: "failure" }];
  addPr(w, { n: 8, ref: "claude/d", sha: "s8" }); // clean
  addReview(w, 8, "s8", [{ severity: "minor", file: "", note: "nit" }]);
  addPr(w, { n: 9, ref: "feature/human", sha: "s9" }); // not an agent branch: not considered
  addReview(w, 9, "s9", MAJOR);
  const cfg = mkConfig({ autofix: ON });

  const res = await backfill(w, cfg);
  assert.equal(res.repos[0].open, 5);
  assert.equal(res.repos[0].candidates, 4);
  assert.deepEqual(res.totals, { enqueued: 3, would_enqueue: 0, skipped: 0, deferred: 0, clean: 1 });
  assert.equal(rowFor(res, 5)[0].outcome, "enqueued");
  assert.equal(rowFor(res, 5)[0].reason, "review_findings");
  assert.equal(rowFor(res, 6)[0].reason, "conflicts");
  assert.equal(rowFor(res, 7)[0].reason, "failing_checks");
  assert.equal(rowFor(res, 8)[0].outcome, "clean");
  assert.deepEqual(tasks().map((t) => t.dedupe_key).sort(), [`autoconflict:${REPO}#6:base1`, `autofix:${REPO}#5:s5`, `autofix:${REPO}#7:s7`]);
  assert.equal(events("review_autofix_enqueued").every((e) => e.backfill === true), true);
  assert.equal(w.posts.length, 0);

  // Second run: nothing new, even after the first tasks finished.
  const again = await backfill(w, cfg);
  assert.equal(again.totals.enqueued, 0);
  for (const t of queue.list({ status: "queued" })) queue.finish(t.id, "done", { outcome: "pr_opened" });
  const third = await backfill(w, cfg);
  assert.equal(third.totals.enqueued, 0);
  assert.equal(tasks().length, 3);
  // ... and the normal poll agrees.
  const r = await poll(w, cfg);
  assert.deepEqual(r.enqueued, []);
});

test("backfill ignores max_per_day for this run, but still honours max_attempts_per_pr", async () => {
  const w = world();
  for (const n of [1, 2, 3]) {
    addPr(w, { n, ref: `claude/p${n}`, sha: `s${n}` });
    addReview(w, n, `s${n}`, MAJOR);
  }
  const cfg = mkConfig({ autofix: { enabled: true, max_per_day: 1 } });
  const res = await backfill(w, cfg);
  assert.equal(res.totals.enqueued, 3, "3 tasks although max_per_day is 1");
  assert.equal(loadState(st.dir).repos[REPO].autofix.day.count, 0, "the backfill does not use up the day's budget");

  // A PR that already used its attempts is skipped with the reason.
  const w2 = world();
  addPr(w2, { n: 4, ref: "claude/q", sha: "s4" });
  addReview(w2, 4, "s4", MAJOR);
  const state = loadState(st.dir);
  state.repos[REPO].autofix.attempts["4"] = 2;
  (await import("./poll.mjs")).saveState(st.dir, state);
  const res2 = await backfill(w2, cfg);
  assert.equal(res2.totals.enqueued, 0);
  assert.deepEqual(rowFor(res2, 4).map((r) => [r.outcome, r.reason]), [["skipped", "max_attempts_reached"]]);
});

test("backfill --dry changes nothing; --repo limits the scan; a disabled repo is reported and skipped", async () => {
  const w = world();
  addPr(w, { sha: "sha1" });
  addReview(w, 5, "sha1", MAJOR);
  const cfg = mkConfig({ autofix: ON });
  const dry = await backfill(w, cfg, { dry: true, repo: REPO });
  assert.equal(dry.dry, true);
  assert.deepEqual(dry.totals, { enqueued: 0, would_enqueue: 1, skipped: 0, deferred: 0, clean: 0 });
  assert.equal(tasks().length, 0);
  assert.equal(events("review_autofix_enqueued").length, 0);
  assert.equal(w.posts.length, 0);
  assert.equal(loadState(st.dir).repos[REPO], undefined, "no state written");
  const real = await backfill(w, cfg);
  assert.equal(real.totals.enqueued, 1, "a dry run does not use up the PR");

  const bad = await backfill(w, cfg, { repo: "acme/other" });
  assert.match(bad.error, /not enabled/);

  const off = world();
  addPr(off, { sha: "sha1" });
  addReview(off, 5, "sha1", MAJOR);
  const res = await backfill(off, mkConfig({ autofix: { enabled: false } }));
  assert.deepEqual(res.repos[0].rows.map((r) => r.reason), ["autofix_disabled"]);
  assert.equal(res.totals.enqueued, 0);
});

test("backfill: a PR with a fix already queued, or no review for its head yet, is skipped with the reason", async () => {
  const w = world();
  addPr(w, { n: 5, ref: "claude/a", sha: "s5" });
  addReview(w, 5, "s5", MAJOR);
  addPr(w, { n: 6, ref: "claude/b", sha: "s6" }); // no review yet
  const cfg = mkConfig({ autofix: ON });
  await poll(w, cfg); // the normal poll queues PR 5
  const res = await backfill(w, cfg);
  assert.equal(res.totals.enqueued, 0);
  assert.equal(rowFor(res, 5)[0].reason, "fix_already_queued_or_running");
  assert.equal(rowFor(res, 6)[0].reason, "no_review_for_current_head");
});

// GitHub Actions jobs that never ran because of billing (lib/billing-checks.mjs, owner decision 2026-12-17)
const BILLING = "The job was not started because recent account payments have failed or your spending limit needs to be increased.";
function billingRun(w, id, name = "test") {
  w.annotations[id] = [{ annotation_level: "failure", path: ".github", message: BILLING }];
  w.jobs[id] = { id, steps: [] };
  return { id, name, status: "completed", conclusion: "failure", app: { slug: "github-actions" }, output: { annotations_count: 1 } };
}
test("billing-only failure: no fix task, with or without a local-ci result pending", async () => {
  const w = world();
  addPr(w, { sha: "sha1" });
  addReview(w, 5, "sha1", []);
  const cfg = mkConfig({ autofix: ON });
  w.checkRuns.sha1 = [billingRun(w, 9001)];
  await poll(w, cfg);
  assert.equal(tasks().length, 0, "a job that never ran is not a code problem");
  w.statuses.sha1 = [{ context: "local-ci", state: "pending" }];
  await poll(w, cfg);
  assert.equal(tasks().length, 0);
});
test("billing failure next to a real failure: the fix task names only the real one", async () => {
  const w = world();
  addPr(w, { sha: "sha1" });
  addReview(w, 5, "sha1", []);
  w.checkRuns.sha1 = [billingRun(w, 9002, "build"), { id: 9003, name: "lint", status: "completed", conclusion: "failure", app: { slug: "other-ci" } }];
  await poll(w, mkConfig({ autofix: ON }));
  const [t] = tasks();
  assert.match(t.spec.body, /\[failing check\] lint/);
  assert.doesNotMatch(t.spec.body, /\[failing check\] build/);
});
test("local-ci failure on the same sha is a real failure: a fix task names local-ci", async () => {
  const w = world();
  addPr(w, { sha: "sha1" });
  addReview(w, 5, "sha1", []);
  w.checkRuns.sha1 = [billingRun(w, 9004)];
  w.statuses.sha1 = [{ context: "local-ci", state: "failure" }];
  await poll(w, mkConfig({ autofix: ON }));
  const [t] = tasks();
  assert.match(t.spec.body, /\[failing check\] local-ci/);
  assert.doesNotMatch(t.spec.body, /\[failing check\] test\b/);
});
test("a job that failed after running steps is still a real failure even with the billing text", async () => {
  const w = world();
  addPr(w, { sha: "sha1" });
  addReview(w, 5, "sha1", []);
  const r = billingRun(w, 9005);
  w.jobs[9005] = { id: 9005, steps: [{ name: "npm test", conclusion: "failure" }] };
  w.checkRuns.sha1 = [r];
  await poll(w, mkConfig({ autofix: ON }));
  assert.equal(tasks().length, 1);
});
