// Make-mergeable loop (review_autofix): the real queue, ledger, github and policy code against a temp state dir,
// with only `gh` faked.
import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { useTempState } from "../test/helpers.mjs";
import { normalizeConfig } from "../lib/config.mjs";
import * as queue from "../lib/queue.mjs";
import * as ledger from "../lib/ledger.mjs";
import { renderReview } from "../knowledge/reviewer.mjs";
import { pollOnce, REVIEW_MARKER, loadState } from "./poll.mjs";

const REPO = "acme/widgets";
const NOW = new Date("2026-12-12T10:00:00Z");
const CHECKS = { paths: { ok: true, violations: [] }, secrets: { ok: true, kinds: [], count: 0 }, size: { ok: true, total: 10, limit: 150 } };

let st;
beforeEach(() => {
  st = useTempState();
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
  const w = { pulls: [], reviews: {}, checkRuns: {}, statuses: {}, mergeable: {}, baseSha: "base1", posts: [], calls: [] };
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

test("review_autofix is OFF by default: no task, no ledger event, no CI or base-branch reads", async () => {
  const w = world();
  addPr(w);
  addReview(w, 5, "sha1", MAJOR);
  await poll(w, mkConfig());
  await poll(w, mkConfig({ autofix: { enabled: false } }));
  assert.equal(tasks().length, 0);
  assert.equal(events("review_autofix_enqueued").length + events("review_autofix_skipped").length, 0);
  assert.equal(w.calls.some((c) => c.includes("check-runs") || c.includes("git/ref")), false);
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

test("a hold label leaves the PR alone (logged once)", async () => {
  const w = world();
  addPr(w, { sha: "sha1", labels: ["hold"] });
  addReview(w, 5, "sha1", MAJOR);
  const cfg = mkConfig({ autofix: ON });
  await poll(w, cfg);
  await poll(w, cfg);
  assert.equal(tasks().length, 0);
  assert.deepEqual(events("review_autofix_skipped").map((e) => e.reason), ["hold_label"]);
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
