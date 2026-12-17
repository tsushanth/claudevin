import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { useTempState, tempDir, fakeGh } from "../test/helpers.mjs";
import { loadConfig } from "../lib/config.mjs";
import * as ledger from "../lib/ledger.mjs";
import {
  releaseTick,
  markReady,
  evaluateBreaker,
  factoryDir,
  breakerFile,
  pauseFile,
  NOTE_MARKER,
  cleanText,
} from "./release.mjs";
import { PR_BODY_MARKER, TESTS_PASS_MARKER, REVIEW_MARKER } from "./policy.mjs";
import { fakeIssuesGh } from "./oversight-testkit.mjs";
import { clearBillingCache } from "../lib/billing-checks.mjs";

const SHA = "a".repeat(40);
const MERGE_SHA = "b".repeat(40);
const NOW = new Date("2026-12-07T12:00:00Z");
const REPO = "octo/app";

function config(patch = {}, release = {}) {
  return loadConfig({
    owner_login: "octo",
    factory: { notify_command: ["notify-cmd"] },
    // These tests are about the release policy, not oversight: info_only without notices keeps them unchanged.
    oversight: { mode: "info_only", inform_each_action: false },
    repos: { [REPO]: { autonomy: "auto_merge_low_risk", test_commands: [["npm", "test"]], release, ...patch } },
  });
}

function reviewBody(sha, extra = "No findings.") {
  return [REVIEW_MARKER, "## Automated review", "", `Reviewed commit: ${sha}`, "", "### Deterministic checks", "", "- Deny-listed paths: PASS",
    "- Secret scan of the diff: PASS", "- Diff size: PASS (10 changed lines, limit 150)", "", "### Model review", "", "Fine.", "",
    "Tests (as stated in the PR, not run by the reviewer): passing", "", extra].join("\n");
}

/**
 * Build a fake world: one open PR and a gh that serves it. `world.pr` is mutable.
 */
function world(over = {}) {
  const w = {
    pr: {
      number: 7,
      state: "open",
      draft: false,
      merged: false,
      title: "Fix docs",
      html_url: `https://github.com/${REPO}/pull/7`,
      head: { sha: SHA, ref: "claude/issue-20261207-fix-docs", repo: { full_name: REPO } },
      base: { ref: "main", repo: { full_name: REPO } },
      user: { login: "octo" },
      labels: [],
      updated_at: "2026-12-07T10:00:00Z",
      mergeable: true,
      changed_files: 1,
      body: `${PR_BODY_MARKER}\n${TESTS_PASS_MARKER}\n\n## Summary\n\nx`,
      ...over.pr,
    },
    files: over.files || [{ filename: "docs/guide.md", additions: 4, deletions: 1, status: "modified" }],
    reviews: over.reviews || [{ body: reviewBody(SHA), commit_id: SHA, user: { login: "octo" }, state: "COMMENTED", submitted_at: "2026-12-07T09:30:00Z" }],
    checkRuns: over.checkRuns || [{ name: "ci", status: "completed", conclusion: "success" }],
    statuses: over.statuses || [],
    annotations: over.annotations || {},
    jobs: over.jobs || {},
    comments: over.comments || [],
    mergeResult: over.mergeResult || { sha: MERGE_SHA, merged: true, message: "ok" },
    commits: over.commits || [],
    getPullShas: [],
    posts: [],
    merges: [],
    readies: [],
  };
  const routes = [
    [/^api -X GET repos\/octo\/app\/pulls\?per_page=100&state=open/, () => [w.pr]],
    [/^api -X GET repos\/octo\/app\/pulls\/7$/, () => {
      w.getPullShas.push(w.pr.head.sha);
      return over.freshPr ? over.freshPr(w.getPullShas.length, w.pr) : w.pr;
    }],
    [/^api -X GET repos\/octo\/app\/pulls\/7\/files/, () => w.files],
    [/^api -X GET repos\/octo\/app\/pulls\/7\/reviews/, () => w.reviews],
    [/^api -X GET repos\/octo\/app\/commits\/[0-9a-f]+\/check-runs/, () => ({ total_count: w.checkRuns.length, check_runs: w.checkRuns })],
    [/^api -X GET repos\/octo\/app\/commits\/[0-9a-f]+\/status/, () => ({ state: "success", statuses: w.statuses })],
    [/^api -X GET repos\/octo\/app\/check-runs\/\d+\/annotations/, (args) => w.annotations[args.join(" ").match(/check-runs\/(\d+)/)[1]] || []],
    [/^api -X GET repos\/octo\/app\/actions\/jobs\/\d+$/, (args) => w.jobs[args.join(" ").match(/jobs\/(\d+)/)[1]] || { code: 1, stderr: "HTTP 404" }],
    [/^api -X GET repos\/octo\/app\/issues\/7\/comments/, () => w.comments],
    [/^api -X POST repos\/octo\/app\/issues\/7\/comments/, (args, o) => {
      const body = JSON.parse(o.input).body;
      w.posts.push(body);
      w.comments.push({ body });
      return { id: 1 };
    }],
    [/^api -X PUT repos\/octo\/app\/pulls\/7\/merge/, (args, o) => {
      w.merges.push(JSON.parse(o.input));
      return over.mergeFails ? { code: 1, stderr: "HTTP 409: head sha changed" } : w.mergeResult;
    }],
    [/^pr ready 7 --repo octo\/app/, () => {
      w.readies.push(1);
      w.pr.draft = false;
      return "";
    }],
    [/^api -X GET repos\/octo\/app\/commits\?sha=main/, () => w.commits],
    [/^api -X POST repos\/octo\/app\/pulls --input/, (args, o) => {
      w.revertPr = JSON.parse(o.input);
      return { number: 99, html_url: `https://github.com/${REPO}/pull/99` };
    }],
  ];
  w.gh = fakeGh(routes);
  return w;
}

function worktrees() {
  const made = [];
  const fn = async (repo, { ref }) => {
    const dir = tempDir("rel-wt-");
    const wt = { dir, ref, cleaned: false, cleanup: async () => { wt.cleaned = true; fs.rmSync(dir, { recursive: true, force: true }); } };
    made.push(wt);
    return wt;
  };
  fn.made = made;
  return fn;
}

function gitFake(over = {}) {
  const calls = [];
  const fn = async (args, o = {}) => {
    calls.push(args.join(" "));
    const joined = args.join(" ");
    if (over[args[0]]) {
      const r = await over[args[0]](args, o);
      if (r) return { code: 0, stdout: "", stderr: "", ...r };
    }
    if (args[0] === "rev-parse") return { code: 0, stdout: MERGE_SHA + "\n", stderr: "" };
    if (args[0] === "rev-list") return { code: 0, stdout: `${MERGE_SHA} ${"c".repeat(40)}\n`, stderr: "" };
    return { code: 0, stdout: "", stderr: "" };
  };
  fn.calls = calls;
  return fn;
}

function runFake(over = {}) {
  const calls = [];
  const fn = async (cmd, args, o = {}) => {
    calls.push({ cmd, args, o });
    return over[cmd] ? over[cmd](args, o) : { code: 0, stdout: "", stderr: "", timedOut: false };
  };
  fn.calls = calls;
  return fn;
}

function setup(over = {}, cfgPatch = {}, release = {}) {
  const st = useTempState();
  const w = world(over);
  const wt = worktrees();
  const git = gitFake(over.git);
  const runCmd = runFake(over.runCmd);
  const run = runFake({ ...(over.run || {}) });
  const deps = {
    config: config(cfgPatch, release),
    gh: w.gh,
    now: () => NOW,
    makeWorktree: wt,
    git,
    runCmd,
    run,
    quotaPaused: () => ({ paused: false, until: null }),
  };
  return { st, w, wt, git, runCmd, run, deps };
}
const events = (type) => ledger.readEvents({ type });

test("draft_only (the default) never marks ready, merges or deploys, but records and notes once per sha", async () => {
  const s = setup({ pr: { draft: true } }, { autonomy: "draft_only" }, { post_merge_check: [["npm", "test"]], deploy_command: ["./deploy.sh"] });
  try {
    const r1 = await releaseTick(s.deps);
    assert.equal(r1.actions[0].action, "would_merge");
    assert.deepEqual(s.w.readies, []);
    assert.deepEqual(s.w.merges, []);
    assert.equal(s.run.calls.length, 0);
    assert.equal(s.runCmd.calls.length, 0);
    assert.equal(s.w.gh.calls.filter((c) => /pr ready|-X PUT|-X DELETE/.test(c.joined)).length, 0);
    assert.equal(s.w.posts.length, 1);
    assert.ok(s.w.posts[0].startsWith(NOTE_MARKER));
    assert.match(s.w.posts[0], /would be auto-merged/);
    assert.match(s.w.posts[0], /nothing was merged/);
    const d1 = events("release_decision");
    assert.equal(d1.length, 1);
    assert.equal(d1[0].decision, "would_merge");
    assert.equal(d1[0].mode, "draft_only");
    assert.equal(d1[0].head_sha, SHA);

    // Second tick on the same sha: no second note, no second decision.
    await releaseTick(s.deps);
    assert.equal(s.w.posts.length, 1);
    assert.equal(events("release_decision").length, 1);

    // Even with a fresh ledger the comment marker on GitHub prevents a repeat.
    fs.rmSync(path.join(s.st.dir, "ledger.jsonl"));
    await releaseTick(s.deps);
    assert.equal(s.w.posts.length, 1);

    // New head sha: a new note.
    const sha2 = "d".repeat(40);
    s.w.pr.head.sha = sha2;
    s.w.reviews = [{ body: reviewBody(sha2), commit_id: sha2, user: { login: "octo" }, submitted_at: "2026-12-07T09:40:00Z" }];
    await releaseTick(s.deps);
    assert.equal(s.w.posts.length, 2);
  } finally {
    s.st.cleanup();
  }
});

test("draft_only explains why it would not merge, and waits while the answer is still changing", async () => {
  const s = setup({ files: [{ filename: "src/app.mjs", additions: 3, deletions: 0 }] }, { autonomy: "draft_only" });
  try {
    await releaseTick(s.deps);
    assert.equal(s.w.posts.length, 1);
    assert.match(s.w.posts[0], /would NOT be auto-merged/);
    assert.match(s.w.posts[0], /risk is medium/);
  } finally {
    s.st.cleanup();
  }
  const s2 = setup({ reviews: [] }, { autonomy: "draft_only" });
  try {
    const r = await releaseTick(s2.deps);
    assert.equal(r.actions[0].action, "blocked");
    assert.equal(s2.w.posts.length, 0, "no note while the review is still missing");
    assert.equal(events("release_decision").length, 1);
  } finally {
    s2.st.cleanup();
  }
});

test("notes never carry markup from untrusted names", () => {
  const t = cleanText("<!-- x --> @octo `rm -rf` caf\u00e9");
  assert.equal(/<!--|-->|`|@/.test(t), false);
  assert.match(t, /^[\x20-\x7e]*$/);
});

test("auto mode: a draft is marked ready first, the merge happens on the next tick with the evaluated sha", async () => {
  const s = setup({ pr: { draft: true } }, {}, { post_merge_check: [["npm", "test"]] });
  try {
    const r1 = await releaseTick(s.deps);
    assert.equal(r1.actions[0].action, "marked_ready");
    assert.equal(s.w.readies.length, 1);
    assert.deepEqual(s.w.merges, []);
    assert.deepEqual(s.w.gh.calls.find((c) => c.joined.startsWith("pr ready")).args, ["pr", "ready", "7", "--repo", REPO]);
    assert.equal(events("release_decision").at(-1).decision, "mark_ready");

    // The PR was just updated by being marked ready, so the settle gate holds the merge.
    s.w.pr.updated_at = "2026-12-07T11:58:00Z";
    const r2 = await releaseTick(s.deps);
    assert.equal(r2.actions[0].action, "blocked");
    assert.deepEqual(s.w.merges, []);

    s.w.pr.updated_at = "2026-12-07T11:00:00Z";
    const r3 = await releaseTick(s.deps);
    assert.deepEqual(r3.actions.map((a) => a.action), ["merged"]);
    assert.deepEqual(s.w.merges, [{ merge_method: "squash", sha: SHA }]);
    assert.equal(s.w.readies.length, 1, "no second ready call");
    const merged = events("auto_merged");
    assert.equal(merged.length, 1);
    assert.equal(merged[0].merge_sha, MERGE_SHA);
    assert.equal(events("pr_merged")[0].auto, true);
    assert.equal(events("post_merge_check")[0].ok, true);
    assert.ok(s.wt.made[0].cleaned);
    assert.equal(s.wt.made[0].ref, MERGE_SHA);
    assert.deepEqual(s.runCmd.calls.map((c) => c.cmd), ["npm"]);
    assert.ok(s.runCmd.calls[0].o.timeoutMs > 0);
    assert.equal(s.run.calls.length, 0, "no deploy configured");
  } finally {
    s.st.cleanup();
  }
});

test("the merge carries the evaluated sha and is skipped when the head moved", async () => {
  const sha2 = "e".repeat(40);
  const s = setup({
    freshPr: (n, pr) => (n >= 2 ? { ...pr, head: { ...pr.head, sha: sha2 } } : pr),
  });
  try {
    const r = await releaseTick(s.deps);
    assert.equal(r.actions[0].action, "aborted_head_changed");
    assert.deepEqual(s.w.merges, []);
    assert.equal(events("auto_merged").length, 0);
  } finally {
    s.st.cleanup();
  }
  const s2 = setup({ mergeFails: true });
  try {
    const r = await releaseTick(s2.deps);
    assert.equal(r.actions[0].action, "merge_failed");
    assert.equal(s2.w.merges[0].sha, SHA);
    assert.equal(events("auto_merged").length, 0);
    assert.equal(events("release_merge_failed").length, 1);
    assert.equal(s2.runCmd.calls.length, 0);
  } finally {
    s2.st.cleanup();
  }
});

test("a blocked PR in auto mode is only recorded (stale review)", async () => {
  const s = setup({ reviews: [{ body: reviewBody("f".repeat(40)), commit_id: "f".repeat(40), user: { login: "octo" }, submitted_at: "2026-12-07T09:00:00Z" }] });
  try {
    const r = await releaseTick(s.deps);
    assert.equal(r.actions[0].action, "blocked");
    assert.ok(r.actions[0].codes.includes("stale_review"));
    assert.deepEqual(s.w.merges, []);
    assert.deepEqual(s.w.readies, []);
  } finally {
    s.st.cleanup();
  }
});

test("a forged review from a stranger does not count", async () => {
  const s = setup({ reviews: [{ body: reviewBody(SHA), commit_id: SHA, user: { login: "stranger" }, submitted_at: "2026-12-07T09:00:00Z" }] });
  try {
    const r = await releaseTick(s.deps);
    assert.ok(r.actions[0].codes.includes("no_review"));
    assert.deepEqual(s.w.merges, []);
  } finally {
    s.st.cleanup();
  }
});

test("fork PRs and strangers' PRs are ignored silently", async () => {
  const s = setup({ pr: { head: { sha: SHA, ref: "claude/x", repo: { full_name: "stranger/app" } } } });
  try {
    const r = await releaseTick(s.deps);
    assert.deepEqual(r.actions, []);
    assert.equal(s.w.posts.length, 0);
    assert.equal(events("release_decision").length, 0);
  } finally {
    s.st.cleanup();
  }
});

test("kill switch: PAUSE file stops everything and logs factory_paused", async () => {
  const s = setup();
  try {
    fs.mkdirSync(factoryDir(), { recursive: true });
    fs.writeFileSync(pauseFile(), "stop\n");
    const r = await releaseTick(s.deps);
    assert.equal(r.paused, true);
    assert.deepEqual(r.actions, []);
    assert.equal(s.w.gh.calls.length, 0);
    assert.equal(events("factory_paused")[0].reason, "pause_file");
  } finally {
    s.st.cleanup();
  }
});

test("kill switch: the quota pause (agentctl pause) stops everything", async () => {
  const s = setup();
  try {
    s.deps.quotaPaused = () => ({ paused: true, until: "2026-12-08T00:00:00Z" });
    const r = await releaseTick(s.deps);
    assert.equal(r.paused, true);
    assert.equal(s.w.gh.calls.length, 0);
    assert.equal(events("factory_paused")[0].reason, "quota_pause");
  } finally {
    s.st.cleanup();
  }
});

test("kill switch set between evaluation and merge is honoured", async () => {
  const s = setup({
    freshPr: (n, pr) => {
      fs.mkdirSync(factoryDir(), { recursive: true });
      fs.writeFileSync(pauseFile(), "x");
      return pr;
    },
  });
  try {
    // The first getPull happens before the PAUSE file exists; the stop check runs before the second.
    await releaseTick(s.deps);
    assert.deepEqual(s.w.merges, []);
    assert.equal(events("factory_paused").length, 1);
  } finally {
    s.st.cleanup();
  }
});

test("circuit breaker: two bad auto-merges in 7 days trip it, force draft_only, notify, and stay tripped", async () => {
  const s = setup();
  try {
    const old = (type, pr, extra = {}) => ledger.appendEvent({ type, repo: REPO, pr_number: pr, ts: "2026-12-05T10:00:00Z", ...extra });
    old("auto_merged", 3, { merge_sha: "1".repeat(40) });
    old("auto_merged", 4, { merge_sha: "2".repeat(40) });
    old("post_merge_check", 3, { ok: false });
    old("revert_opened", 4);
    const r = await releaseTick(s.deps);
    assert.ok(fs.existsSync(breakerFile()));
    assert.deepEqual(s.w.merges, []);
    assert.ok(["would_merge", "blocked"].includes(r.actions[0].action), r.actions[0].action);
    assert.equal(events("release_decision").at(-1).mode, "draft_only");
    assert.equal(events("breaker_tripped").length, 1);
    const note = s.run.calls.find((c) => c.cmd === "notify-cmd");
    assert.ok(note, "notify command ran");
    assert.match(note.o.input, /circuit breaker tripped/);
    const file = JSON.parse(fs.readFileSync(breakerFile(), "utf8"));
    assert.deepEqual(file.repos[REPO].prs.sort(), [3, 4]);

    // Still tripped next tick, even with the evidence aged out: only deleting the file re-arms.
    await releaseTick(s.deps);
    assert.deepEqual(s.w.merges, []);

    // A human deletes the file: the old evidence is before the trip, so it does not re-trip.
    fs.unlinkSync(breakerFile());
    s.w.comments.length = 0;
    const r3 = await releaseTick(s.deps);
    assert.equal(fs.existsSync(breakerFile()), false);
    assert.equal(r3.actions[0].action, "merged");
  } finally {
    s.st.cleanup();
  }
});

test("circuit breaker: an unreadable file trips every repo (fail closed)", async () => {
  const s = setup();
  try {
    fs.mkdirSync(factoryDir(), { recursive: true });
    fs.writeFileSync(breakerFile(), "{not json");
    await releaseTick(s.deps);
    assert.deepEqual(s.w.merges, []);
  } finally {
    s.st.cleanup();
  }
});

test("evaluateBreaker: window, distinct PRs and the threshold", () => {
  const e = (type, pr, ts, extra = {}) => ({ type, repo: REPO, pr_number: pr, ts, ...extra });
  const now = NOW;
  const base = [e("auto_merged", 1, "2026-12-06T00:00:00Z"), e("auto_merged", 2, "2026-12-06T00:00:00Z")];
  assert.equal(evaluateBreaker({ events: [...base, e("post_merge_check", 1, "2026-12-06T01:00:00Z", { ok: false })], repo: REPO, now }).trip, false);
  assert.equal(evaluateBreaker({ events: [...base, e("post_merge_check", 1, "2026-12-06T01:00:00Z", { ok: false }), e("revert_opened", 1, "2026-12-06T02:00:00Z")], repo: REPO, now }).trip, false, "same PR counts once");
  assert.equal(evaluateBreaker({ events: [...base, e("pr_reverted", 1, "2026-12-06T01:00:00Z"), e("pr_reverted", 2, "2026-12-06T01:00:00Z")], repo: REPO, now }).trip, true);
  const aged = [e("auto_merged", 1, "2026-11-20T00:00:00Z"), e("auto_merged", 2, "2026-11-20T00:00:00Z"), e("pr_reverted", 1, "2026-11-21T00:00:00Z"), e("pr_reverted", 2, "2026-11-21T00:00:00Z")];
  assert.equal(evaluateBreaker({ events: aged, repo: REPO, now }).trip, false, "outside 7 days");
  assert.equal(evaluateBreaker({ events: [...base, e("post_merge_check", 1, "x", { ok: true }), e("post_merge_check", 2, "2026-12-06T01:00:00Z", { ok: null })], repo: REPO, now }).trip, false);
  assert.equal(evaluateBreaker({ events: [{ type: "auto_merged", repo: "o/other", pr_number: 1, ts: "2026-12-06T00:00:00Z" }], repo: REPO, now }).trip, false);
});

test("manual reverts are detected from default-branch commits", async () => {
  const s = setup({
    commits: [{ sha: "9".repeat(40), commit: { message: `Revert "x"\n\nThis reverts commit ${"1".repeat(40)}.` } }],
  }, { autonomy: "draft_only" });
  try {
    ledger.appendEvent({ type: "auto_merged", repo: REPO, pr_number: 3, merge_sha: "1".repeat(40), ts: "2026-12-06T00:00:00Z" });
    await releaseTick(s.deps);
    const rv = events("pr_reverted");
    assert.equal(rv.length, 1);
    assert.equal(rv[0].pr_number, 3);
    await releaseTick(s.deps);
    assert.equal(events("pr_reverted").length, 1, "recorded once");
  } finally {
    s.st.cleanup();
  }
});

test("post-merge failure opens a draft revert PR and notifies, and never deploys", async () => {
  const s = setup(
    { runCmd: { npm: () => ({ code: 1, stdout: "FAIL one", stderr: "boom", timedOut: false }) } },
    {},
    { post_merge_check: [["npm", "test"]], deploy_command: ["./deploy.sh"] },
  );
  try {
    const r = await releaseTick(s.deps);
    assert.deepEqual(r.actions.map((a) => a.action), ["merged", "post_merge_check_failed", "revert_opened"]);
    assert.equal(s.w.revertPr.draft, true);
    assert.ok(s.w.revertPr.head.startsWith("claude/revert-7-"));
    assert.equal(s.w.revertPr.base, "main");
    assert.match(s.w.revertPr.body, /claudevin:revert pr=7/);
    assert.ok(s.git.calls.some((c) => /revert --no-edit --no-gpg-sign b+$/.test(c)), s.git.calls.join("\n"));
    const push = s.git.calls.find((c) => c.startsWith("push"));
    assert.match(push, /^push origin HEAD:refs\/heads\/claude\/revert-7-/);
    assert.ok(!s.git.calls.some((c) => /push.*(main|--force|-f)\b/.test(c)));
    assert.equal(events("post_merge_check")[0].ok, false);
    assert.match(events("post_merge_check")[0].tail, /FAIL one/);
    assert.equal(events("revert_opened").length, 1);
    assert.equal(s.run.calls.filter((c) => c.cmd === "./deploy.sh").length, 0, "no deploy after a failed check");
    assert.ok(s.run.calls.some((c) => c.cmd === "notify-cmd"));
    assert.ok(s.wt.made.every((w) => w.cleaned));
  } finally {
    s.st.cleanup();
  }
});

test("reverting a true merge commit uses -m 1", async () => {
  const s = setup(
    { runCmd: { npm: () => ({ code: 1, stdout: "", stderr: "x", timedOut: false }) }, git: { "rev-list": () => ({ stdout: `${MERGE_SHA} ${"1".repeat(40)} ${"2".repeat(40)}\n` }) } },
    {},
    { post_merge_check: [["npm", "test"]], merge_method: "merge" },
  );
  try {
    await releaseTick(s.deps);
    assert.ok(s.git.calls.some((c) => /revert --no-edit --no-gpg-sign -m 1 b+$/.test(c)), s.git.calls.join("\n"));
  } finally {
    s.st.cleanup();
  }
});

test("revert_on_failure=false only notifies", async () => {
  const s = setup({ runCmd: { npm: () => ({ code: 1, stdout: "", stderr: "x", timedOut: false }) } }, {}, { post_merge_check: [["npm", "test"]], revert_on_failure: false });
  try {
    const r = await releaseTick(s.deps);
    assert.deepEqual(r.actions.map((a) => a.action), ["merged", "post_merge_check_failed"]);
    assert.equal(s.w.revertPr, undefined);
  } finally {
    s.st.cleanup();
  }
});

test("a revert that does not apply is reported, not forced", async () => {
  const s = setup(
    { runCmd: { npm: () => ({ code: 1, stdout: "", stderr: "x", timedOut: false }) }, git: { "-c": () => ({ code: 1, stderr: "conflict" }) } },
    {},
    { post_merge_check: [["npm", "test"]] },
  );
  try {
    await releaseTick(s.deps);
    assert.equal(s.w.revertPr, undefined);
    assert.equal(events("revert_failed").length, 1);
    assert.ok(s.git.calls.some((c) => c === "revert --abort"));
  } finally {
    s.st.cleanup();
  }
});

test("deploy runs only after a green post-merge check, from the default branch, with a timeout, output recorded", async () => {
  const s = setup({ run: { "./deploy.sh": () => ({ code: 0, stdout: "deployed ok", stderr: "", timedOut: false }) } }, {}, { post_merge_check: [["npm", "test"]], deploy_command: ["./deploy.sh", "--prod"] });
  try {
    const r = await releaseTick(s.deps);
    assert.deepEqual(r.actions.map((a) => a.action), ["merged", "deployed"]);
    const dep = s.run.calls.find((c) => c.cmd === "./deploy.sh");
    assert.deepEqual(dep.args, ["--prod"]);
    assert.ok(dep.o.timeoutMs > 0);
    assert.equal(dep.o.cwd, s.wt.made[0].dir);
    assert.ok(s.git.calls.includes(`merge-base --is-ancestor ${MERGE_SHA} FETCH_HEAD`));
    const ev = events("deploy")[0];
    assert.equal(ev.ok, true);
    assert.equal(ev.on_default_branch, true);
    assert.match(ev.tail, /deployed ok/);
    assert.equal(ev.merge_sha, MERGE_SHA);
  } finally {
    s.st.cleanup();
  }
});

test("deploy is skipped when the commit is not on the default branch or the worktree differs", async () => {
  const s = setup({ git: { "merge-base": () => ({ code: 1 }) } }, {}, { post_merge_check: [["npm", "test"]], deploy_command: ["./deploy.sh"] });
  try {
    await releaseTick(s.deps);
    assert.equal(s.run.calls.filter((c) => c.cmd === "./deploy.sh").length, 0);
    assert.equal(events("deploy")[0].skipped, "merge_commit_not_on_default_branch");
  } finally {
    s.st.cleanup();
  }
  const s2 = setup({ git: { "rev-parse": () => ({ stdout: "0".repeat(40) + "\n" }) } }, {}, { post_merge_check: [["npm", "test"]], deploy_command: ["./deploy.sh"] });
  try {
    await releaseTick(s2.deps);
    assert.equal(s2.run.calls.filter((c) => c.cmd === "./deploy.sh").length, 0);
    assert.equal(events("deploy")[0].skipped, "worktree_not_at_merge_commit");
  } finally {
    s2.st.cleanup();
  }
});

test("deploy never runs without a configured post-merge check, and a failing deploy notifies", async () => {
  const s = setup({}, {}, { deploy_command: ["./deploy.sh"] });
  try {
    await releaseTick(s.deps);
    assert.equal(s.run.calls.filter((c) => c.cmd === "./deploy.sh").length, 0);
    assert.equal(events("post_merge_check")[0].skipped, "no_check_configured");
  } finally {
    s.st.cleanup();
  }
  const s2 = setup({ run: { "./deploy.sh": () => ({ code: 3, stdout: "", stderr: "nope", timedOut: false }) } }, {}, { post_merge_check: [["npm", "test"]], deploy_command: ["./deploy.sh"] });
  try {
    await releaseTick(s2.deps);
    assert.equal(events("deploy")[0].ok, false);
    assert.ok(s2.run.calls.some((c) => c.cmd === "notify-cmd" && /deploy command failed/.test(c.o.input)));
  } finally {
    s2.st.cleanup();
  }
});

test("secrets in command output are not written to the ledger", async () => {
  const key = "sk-ant-" + "a1".repeat(20);
  const s = setup({ runCmd: { npm: () => ({ code: 1, stdout: key, stderr: "", timedOut: false }) } }, {}, { post_merge_check: [["npm", "test"]], revert_on_failure: false });
  try {
    await releaseTick(s.deps);
    assert.doesNotMatch(fs.readFileSync(path.join(s.st.dir, "ledger.jsonl"), "utf8"), /sk-ant-/);
  } finally {
    s.st.cleanup();
  }
});

test("at most one auto-merge per repo per tick", async () => {
  const s = setup();
  try {
    const second = { ...s.w.pr, number: 8, head: { ...s.w.pr.head, ref: "claude/issue-b" } };
    const orig = s.deps.gh;
    s.deps.gh = async (args, o) => {
      if (/pulls\?per_page=100&state=open/.test(args.join(" "))) return { code: 0, stdout: JSON.stringify([s.w.pr, second]), stderr: "" };
      return orig(args, o);
    };
    const r = await releaseTick(s.deps);
    assert.equal(s.w.merges.length, 1);
    assert.ok(r.actions.every((a) => a.pr_number !== 8 || a.action !== "merged"));
  } finally {
    s.st.cleanup();
  }
});

test("errors never escape releaseTick", async () => {
  const s = setup();
  try {
    s.deps.gh = async () => ({ code: 1, stdout: "", stderr: "network down" });
    const r = await releaseTick(s.deps);
    assert.equal(r.errors, 1);
    assert.equal(events("factory_error").length, 1);
    const boom = { get repos() { throw new Error("config exploded"); } };
    const bad = await releaseTick({ ...s.deps, config: boom });
    assert.equal(bad.errors, 1);
  } finally {
    s.st.cleanup();
  }
});

test("markReady is the single GraphQL-backed call and validates input", async () => {
  const gh = fakeGh({ "pr ready 7 --repo octo/app": "" });
  assert.deepEqual(await markReady(REPO, 7, { gh }), { ok: true });
  assert.deepEqual(gh.calls[0].args, ["pr", "ready", "7", "--repo", REPO]);
  const bad = fakeGh({ "pr ready": { code: 1, stderr: "denied" } });
  const res = await markReady(REPO, 7, { gh: bad });
  assert.equal(res.ok, false);
  assert.match(res.error, /denied/);
  await assert.rejects(() => markReady("nope", 7, { gh }), /invalid repo/);
  await assert.rejects(() => markReady(REPO, "7; rm", { gh }), /invalid number/);
});

test("release.mjs never writes the config file and has no other graphql use", () => {
  const src = fs.readFileSync(new URL("./release.mjs", import.meta.url), "utf8");
  assert.equal(/repos\.json/.test(src.replace(/\/\/.*$/gm, "")), false);
  assert.equal((src.match(/"graphql"/g) || []).length, 0);
  assert.equal((src.match(/\["pr", "ready"/g) || []).length, 1);
  assert.equal(/[^\x00-\x7f]/.test(src), false, "ASCII only");
});

// ---------------------------------------------------------------- oversight integration (docs/OVERSIGHT.md)

/** Like setup(), but with an oversight block and an in-memory GitHub for the approval request issues (#100 and up). */
function setupOv(oversight, over = {}, cfgPatch = {}, release = {}) {
  const s = setup(over, cfgPatch, release);
  const iw = fakeIssuesGh({ repo: REPO, clock: NOW.getTime() });
  iw.nextNumber = 100;
  const labelPosts = [];
  const gh = async (args, o = {}) => {
    const joined = args.join(" ");
    if (/^api -X POST repos\/octo\/app\/issues\/7\/labels/.test(joined)) {
      labelPosts.push(JSON.parse(o.input).labels);
      return { code: 0, stdout: "[]", stderr: "" };
    }
    if (/repos\/octo\/app\/(issues(\?|\s|$)|issues\/(?!7(\/|\s|$))\d+|labels)/.test(joined)) return iw.gh(args, o);
    return s.w.gh(args, o);
  };
  gh.calls = s.w.gh.calls;
  s.iw = iw;
  s.labelPosts = labelPosts;
  s.deps.gh = gh;
  s.deps.now = () => iw.clock;
  s.deps.config = loadConfig({
    owner_login: "octo",
    factory: { notify_command: ["notify-cmd"] },
    oversight,
    repos: { [REPO]: { autonomy: "auto_merge_low_risk", test_commands: [["npm", "test"]], release, ...cfgPatch } },
  });
  return s;
}
const approvalIssues = (s) => s.iw.issues.filter((i) => /claudevin:approval:/.test(i.body));

test("oversight approve_key_actions: the merge waits for an approval, one request, then proceeds after /approve", async () => {
  const s = setupOv({ mode: "approve_key_actions" });
  try {
    const r1 = await releaseTick(s.deps);
    assert.deepEqual(r1.actions.map((a) => a.action), ["awaiting_approval"]);
    assert.deepEqual(s.w.merges, []);
    assert.deepEqual(s.w.readies, []);
    assert.equal(approvalIssues(s).length, 1);
    assert.match(approvalIssues(s)[0].body, /Merge pull request #7/);
    assert.ok(r1.actions[0].request_url.endsWith("/issues/100"));
    await releaseTick(s.deps);
    assert.equal(approvalIssues(s).length, 1, "the next tick does not file a second request");
    assert.equal(events("release_decision").filter((e) => e.decision === "awaiting_approval").length, 1, "one decision note");

    s.iw.clock += 60_000;
    s.iw.addComment(100, "octo", "/approve");
    const r3 = await releaseTick(s.deps);
    assert.deepEqual(r3.actions.map((a) => a.action), ["merged"]);
    assert.deepEqual(s.w.merges, [{ merge_method: "squash", sha: SHA }]);
    assert.equal(s.iw.issue(100).state, "closed");
    assert.equal(events("release_decision").find((e) => e.decision === "merge").approval.startsWith("approved by octo"), true);
    assert.equal(events("approval_granted").length, 1);
  } finally {
    s.st.cleanup();
  }
});

test("oversight approve_key_actions: a draft is not even marked ready before the approval", async () => {
  const s = setupOv({ mode: "approve_key_actions" }, { pr: { draft: true } });
  try {
    await releaseTick(s.deps);
    assert.deepEqual(s.w.readies, []);
    s.iw.clock += 60_000;
    s.iw.addComment(100, "octo", "/approve");
    const r = await releaseTick(s.deps);
    assert.equal(r.actions[0].action, "marked_ready");
    assert.equal(s.w.readies.length, 1);
  } finally {
    s.st.cleanup();
  }
});

test("oversight info_only: the factory merges at once and tells the human (once)", async () => {
  const s = setupOv({ mode: "info_only" });
  try {
    const r = await releaseTick(s.deps);
    assert.deepEqual(r.actions.map((a) => a.action), ["merged"]);
    assert.equal(approvalIssues(s).length, 0);
    const notices = s.run.calls.filter((c) => c.cmd === "notify-cmd" && /proceeding without approval \(info_only\)/.test(c.o.input));
    assert.equal(notices.length, 1);
    assert.match(notices[0].o.input, /merge/);
    assert.equal(events("action_informed").length, 1);
  } finally {
    s.st.cleanup();
  }
});

test("oversight hard floor: self_change and restricted_change PRs wait for approval even in info_only", async () => {
  for (const [file, expect] of [["factory/oversight.test.mjs", /touches the factory itself/], ["docs/pricing.md", /category restricted_change/]]) {
    const s = setupOv({ mode: "info_only" }, { files: [{ filename: file, additions: 4, deletions: 1, status: "modified" }] });
    try {
      const r = await releaseTick(s.deps);
      assert.deepEqual(r.actions.map((a) => a.action), ["awaiting_approval"], file);
      assert.deepEqual(s.w.merges, []);
      assert.equal(approvalIssues(s).length, 1);
      assert.match(approvalIssues(s)[0].body, expect);
      assert.equal(s.run.calls.filter((c) => c.cmd === "notify-cmd").length, 0, "nothing is announced as done");
    } finally {
      s.st.cleanup();
    }
  }
});

test("oversight: a denial labels the PR, never retries that head sha, and a new sha is asked again", async () => {
  const s = setupOv({ mode: "approve_key_actions" });
  try {
    await releaseTick(s.deps);
    s.iw.clock += 60_000;
    s.iw.addComment(100, "octo", "/deny");
    const r = await releaseTick(s.deps);
    assert.deepEqual(r.actions.map((a) => a.action), ["approval_denied"]);
    assert.deepEqual(s.labelPosts, [["claudevin-denied"]]);
    assert.deepEqual(s.w.merges, []);
    s.w.pr.labels = [{ name: "claudevin-denied" }];
    await releaseTick(s.deps);
    assert.equal(s.labelPosts.length, 1, "label added once");
    assert.equal(approvalIssues(s).length, 1, "no new request for the denied sha");
    assert.deepEqual(s.w.merges, []);

    const sha2 = "d".repeat(40);
    s.w.pr.head.sha = sha2;
    s.w.reviews = [{ body: reviewBody(sha2), commit_id: sha2, user: { login: "octo" }, submitted_at: "2026-12-07T09:40:00Z" }];
    const r2 = await releaseTick(s.deps);
    assert.deepEqual(r2.actions.map((a) => a.action), ["awaiting_approval"]);
    assert.equal(approvalIssues(s).length, 2);
  } finally {
    s.st.cleanup();
  }
});

test("oversight: an unanswered request expires (skip) and the PR is never merged by that request", async () => {
  const s = setupOv({ mode: "approve_key_actions", approval_timeout_hours: 24 });
  try {
    await releaseTick(s.deps);
    s.iw.clock += 25 * 3600_000;
    const r = await releaseTick(s.deps);
    assert.deepEqual(r.actions.map((a) => a.action), ["approval_expired"]);
    s.iw.addComment(100, "octo", "/approve");
    const r2 = await releaseTick(s.deps);
    assert.deepEqual(r2.actions.map((a) => a.action), ["approval_expired"]);
    assert.deepEqual(s.w.merges, []);
    assert.equal(events("approval_expired").length, 1);
  } finally {
    s.st.cleanup();
  }
});

test("oversight draft_only: the would-merge note says whether approval would be needed", async () => {
  const s = setupOv({ mode: "approve_key_actions" }, {}, { autonomy: "draft_only" });
  try {
    await releaseTick(s.deps);
    assert.equal(s.w.posts.length, 1);
    assert.match(s.w.posts[0], /Oversight: merging this would also need a human's \/approve first/);
    assert.equal(approvalIssues(s).length, 0, "draft_only asks for nothing");
  } finally {
    s.st.cleanup();
  }
  const s2 = setupOv({ mode: "info_only" }, {}, { autonomy: "draft_only" });
  try {
    await releaseTick(s2.deps);
    assert.match(s2.w.posts[0], /would not need a separate approval/);
  } finally {
    s2.st.cleanup();
  }
});

test("oversight deploy: the deploy command waits for its own approval, retried on a later tick", async () => {
  const s = setupOv({ mode: "approve_key_actions", key_actions: ["deploy"] }, { run: { "./deploy.sh": () => ({ code: 0, stdout: "deployed ok", stderr: "", timedOut: false }) } }, {}, { post_merge_check: [["npm", "test"]], deploy_command: ["./deploy.sh"] });
  try {
    const r1 = await releaseTick(s.deps);
    assert.deepEqual(r1.actions.map((a) => a.action), ["merged", "deploy_awaiting_approval"]);
    assert.equal(s.run.calls.filter((c) => c.cmd === "./deploy.sh").length, 0);
    assert.equal(events("deploy_pending").length, 1);
    assert.equal(approvalIssues(s).length, 1);
    assert.match(approvalIssues(s)[0].body, /Approval needed: deploy/);
    s.w.pr.head.ref = "someone/else"; // the merged PR is gone from the open list
    await releaseTick(s.deps);
    assert.equal(events("deploy_pending").length, 1);
    assert.equal(approvalIssues(s).length, 1);

    s.iw.clock += 60_000;
    s.iw.addComment(100, "octo", "/approve");
    const r3 = await releaseTick(s.deps);
    assert.deepEqual(r3.actions.map((a) => a.action), ["deployed"]);
    const dep = s.run.calls.find((c) => c.cmd === "./deploy.sh");
    assert.equal(dep.o.cwd, s.wt.made.at(-1).dir);
    assert.equal(events("deploy").at(-1).ok, true);
    assert.equal(events("deploy").at(-1).merge_sha, MERGE_SHA);
    await releaseTick(s.deps);
    assert.equal(s.run.calls.filter((c) => c.cmd === "./deploy.sh").length, 1, "deployed once");
  } finally {
    s.st.cleanup();
  }
});

test("oversight deploy: a denied deploy is dropped; a store release is its own action", async () => {
  const s = setupOv({ mode: "approve_key_actions", key_actions: ["release", "deploy"] }, {}, {}, { post_merge_check: [["npm", "test"]], deploy_command: ["./ship-to-store.sh"], store_release: true });
  try {
    await releaseTick(s.deps);
    assert.match(approvalIssues(s)[0].body, /Approval needed: release/);
    assert.match(approvalIssues(s)[0].body, /app store/);
    s.w.pr.head.ref = "someone/else";
    s.iw.clock += 60_000;
    s.iw.addComment(100, "octo", "/deny");
    const r = await releaseTick(s.deps);
    assert.deepEqual(r.actions.map((a) => a.action), ["deploy_denied"]);
    assert.equal(events("deploy_dropped").length, 1);
    await releaseTick(s.deps);
    assert.equal(s.run.calls.filter((c) => c.cmd === "./ship-to-store.sh").length, 0);
    assert.equal(events("deploy_dropped").length, 1);
  } finally {
    s.st.cleanup();
  }
});

// GitHub Actions jobs that never ran because of billing stand in for the local-ci status (lib/billing-checks.mjs)
const BILLING_MSG = "The job was not started because recent account payments have failed or your spending limit needs to be increased.";
const billingOver = (statuses) => ({
  checkRuns: [{ id: 501, name: "test", status: "completed", conclusion: "failure", app: { slug: "github-actions" }, output: { annotations_count: 1 } }],
  annotations: { 501: [{ annotation_level: "failure", path: ".github", message: BILLING_MSG }] },
  jobs: { 501: { id: 501, steps: [] } },
  statuses,
});
for (const [name, statuses, expect] of [
  ["no local-ci status: stays a failure", [], { action: "blocked", code: "checks_failing" }],
  ["local-ci pending: waits", [{ context: "local-ci", state: "pending" }], { action: "blocked", code: "checks_pending" }],
  ["local-ci failure: blocked", [{ context: "local-ci", state: "failure" }], { action: "blocked", code: "checks_failing" }],
  ["local-ci success: the billing failure no longer blocks the merge", [{ context: "local-ci", state: "success" }], { action: "merged" }],
]) {
  test(`billing-blocked Actions job, ${name}`, async () => {
    clearBillingCache();
    const s = setup(billingOver(statuses));
    try {
      const r = await releaseTick(s.deps);
      assert.equal(r.actions[0].action, expect.action, JSON.stringify(r.actions[0]));
      if (expect.code) assert.ok(r.actions[0].codes.includes(expect.code), JSON.stringify(r.actions[0].codes));
      assert.equal(s.w.merges.length, expect.action === "merged" ? 1 : 0);
    } finally {
      s.st.cleanup();
    }
  });
}
