// The medium-risk rung through releaseTick: dry run, enabled run, daily cap, strict breaker, revert, no deploy.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { useTempState, tempDir, fakeGh } from "../test/helpers.mjs";
import { loadConfig } from "../lib/config.mjs";
import * as ledger from "../lib/ledger.mjs";
import { releaseTick, evaluateBreaker, breakerFile, NOTE_MARKER, TESTED_BREAKER_THRESHOLD } from "./release.mjs";
import { retroFacts } from "./learn.mjs";
import { PR_BODY_MARKER, TESTS_PASS_MARKER, REVIEW_MARKER, POLICY_ID, TESTED_POLICY_ID } from "./policy.mjs";

const SHA = "a".repeat(40);
const MERGE_SHA = "b".repeat(40);
const NOW = new Date("2026-12-11T12:00:00Z");
const REPO = "octo/app";
const PATCH = "@@ -1,2 +1,6 @@\n+test('x', () => {\n+  assert.equal(add(1, 2), 3);\n+});\n+// more\n";
const MEDIUM_FILES = [
  { filename: "lib/math.mjs", additions: 10, deletions: 2, status: "modified" },
  { filename: "lib/math.test.mjs", additions: 12, deletions: 0, status: "modified", patch: PATCH },
];
const body = (sha) => `${PR_BODY_MARKER}\n${TESTS_PASS_MARKER}\n<!-- claudevin:tests-sha=${sha} -->\n\n## Summary\n\nx`;

function config(autonomy = "auto_merge_tested", release = {}) {
  return loadConfig({
    owner_login: "octo",
    factory: { notify_command: ["notify-cmd"] },
    oversight: { mode: "info_only", inform_each_action: false },
    repos: { [REPO]: { autonomy, test_commands: [["npm", "test"]], release: { post_merge_check: [["npm", "test"]], ...release } } },
  });
}

function reviewBody(sha) {
  return [REVIEW_MARKER, "## Automated review", "", `Reviewed commit: ${sha}`, "", "### Deterministic checks", "", "- Deny-listed paths: PASS", "- Secret scan of the diff: PASS",
    "- Diff size: PASS (10 changed lines, limit 150)", "", "### Model review", "", "Fine.", "", "Tests (as stated in the PR, not run by the reviewer): passing", "", "No findings."].join("\n");
}

function world(over = {}) {
  const w = {
    pr: {
      number: 7, state: "open", draft: false, merged: false, title: "Fix math", html_url: `https://github.com/${REPO}/pull/7`,
      head: { sha: SHA, ref: "claude/issue-1-fix-math", repo: { full_name: REPO } }, base: { ref: "main", repo: { full_name: REPO } },
      user: { login: "octo" }, labels: [], created_at: "2026-12-10T10:00:00Z", updated_at: "2026-12-11T10:00:00Z", mergeable: true, changed_files: 2,
      body: body(SHA), ...over.pr,
    },
    files: over.files || MEDIUM_FILES,
    reviews: [{ body: reviewBody(SHA), commit_id: SHA, user: { login: "octo" }, state: "COMMENTED", submitted_at: "2026-12-11T09:30:00Z" }],
    checkRuns: over.checkRuns || [{ name: "ci", status: "completed", conclusion: "success" }],
    workflows: over.workflows ?? "none",
    tree: over.tree || null,
    comments: [], posts: [], merges: [], readies: [],
  };
  w.gh = fakeGh([
    [/^api -X GET repos\/octo\/app\/pulls\?per_page=100&state=open/, () => [w.pr]],
    [/^api -X GET repos\/octo\/app\/pulls\/7$/, () => w.pr],
    [/^api -X GET repos\/octo\/app\/pulls\/7\/files/, () => w.files],
    [/^api -X GET repos\/octo\/app\/pulls\/7\/reviews/, () => w.reviews],
    [/^api -X GET repos\/octo\/app\/commits\/[0-9a-f]+\/check-runs/, () => ({ check_runs: w.checkRuns })],
    [/^api -X GET repos\/octo\/app\/commits\/[0-9a-f]+\/status/, () => ({ state: "success", statuses: [] })],
    [/^api -X GET repos\/octo\/app\/contents\/\.github\/workflows/, () => (w.workflows === "none" ? { code: 1, stderr: "gh: Not Found (HTTP 404)" } : w.workflows === "error" ? { code: 1, stderr: "HTTP 502" } : w.workflows)],
    [/^api -X GET repos\/octo\/app\/git\/trees\//, () => ({ truncated: false, tree: (w.tree || []).map((p) => ({ type: "blob", path: p })) })],
    [/^api -X GET repos\/octo\/app\/issues\/7\/comments/, () => w.comments],
    [/^api -X POST repos\/octo\/app\/issues\/7\/comments/, (args, o) => {
      const b = JSON.parse(o.input).body;
      w.posts.push(b);
      w.comments.push({ body: b });
      return { id: 1 };
    }],
    [/^api -X PUT repos\/octo\/app\/pulls\/7\/merge/, (args, o) => {
      w.merges.push(JSON.parse(o.input));
      return { sha: MERGE_SHA, merged: true, message: "ok" };
    }],
    [/^api -X GET repos\/octo\/app\/commits\?sha=main/, () => []],
    [/^api -X POST repos\/octo\/app\/pulls --input/, (args, o) => {
      w.revertPr = JSON.parse(o.input);
      return { number: 99, html_url: `https://github.com/${REPO}/pull/99` };
    }],
  ]);
  return w;
}

function setup(over = {}, autonomy = "auto_merge_tested", release = {}) {
  const st = useTempState();
  const w = world(over);
  const calls = [];
  const wtFn = async (repo, { ref }) => {
    const dir = tempDir("tested-wt-");
    const wt = { dir, ref, cleanup: async () => fs.rmSync(dir, { recursive: true, force: true }) };
    return wt;
  };
  const git = async (args) => {
    calls.push(args.join(" "));
    if (args[0] === "rev-parse") return { code: 0, stdout: MERGE_SHA + "\n", stderr: "" };
    if (args[0] === "rev-list") return { code: 0, stdout: `${MERGE_SHA} ${"c".repeat(40)}\n`, stderr: "" };
    return { code: 0, stdout: "", stderr: "" };
  };
  const runCalls = [];
  const runCmdCalls = [];
  const mk = (list, handlers = {}) => async (cmd, args, o = {}) => {
    list.push({ cmd, args, o });
    return handlers[cmd] ? handlers[cmd](args, o) : { code: 0, stdout: "", stderr: "", timedOut: false };
  };
  const deps = {
    config: config(autonomy, release),
    gh: w.gh,
    now: () => NOW,
    makeWorktree: wtFn,
    git,
    runCmd: mk(runCmdCalls, over.runCmd),
    run: mk(runCalls, over.run),
    quotaPaused: () => ({ paused: false, until: null }),
  };
  return { st, w, deps, git: calls, runCalls, runCmdCalls };
}
const events = (type) => ledger.readEvents({ type });
const decisions = (policy) => events("release_decision").filter((e) => e.policy === policy);
const wfCalls = (s) => s.w.gh.calls.filter((c) => /contents\/\.github\/workflows/.test(c.joined)).length;

test("dry run (repo still draft_only): the medium PR is judged under its own policy id and nothing is touched", async () => {
  const s = setup({}, "draft_only", { deploy_command: ["./deploy.sh"] });
  try {
    const r = await releaseTick(s.deps);
    assert.deepEqual(r.actions.map((a) => a.action), ["blocked", "would_merge_tested"]);
    const low = decisions(POLICY_ID);
    const tested = decisions(TESTED_POLICY_ID);
    assert.equal(low.length, 1);
    assert.equal(low[0].decision, "blocked");
    assert.ok(low[0].codes.includes("risk_not_low"));
    assert.equal(tested.length, 1);
    assert.equal(tested[0].decision, "would_merge");
    assert.equal(tested[0].mode, "draft_only");
    assert.equal(tested[0].risk, "medium");
    assert.equal(tested[0].head_sha, SHA);
    assert.deepEqual(tested[0].codes, []);
    assert.equal(tested[0].scope.via, "test_changes");
    assert.deepEqual(s.w.merges, []);
    assert.equal(s.runCalls.filter((c) => c.cmd !== "notify-cmd").length, 0);
    assert.equal(s.w.gh.calls.filter((c) => /pr ready|-X PUT|-X DELETE|git\/trees/.test(c.joined)).length, 0);
    assert.equal(s.w.posts.length, 1);
    assert.ok(s.w.posts[0].startsWith(NOTE_MARKER));
    assert.match(s.w.posts[0], /auto_merge_tested\/v1/);
    // Same sha next tick: no duplicate decisions.
    await releaseTick(s.deps);
    assert.equal(decisions(TESTED_POLICY_ID).length, 1);
    assert.equal(decisions(POLICY_ID).length, 1);
    // The weekly facts do not count the dry run as a low-risk would_merge.
    const facts = retroFacts({ events: events("release_decision"), now: NOW }).facts;
    assert.equal(facts.would_merge_decisions, 0);
  } finally {
    s.st.cleanup();
  }
});

test("dry run says why a medium PR would not qualify, and a repo at auto_merge_low_risk gets the same dry run", async () => {
  const s = setup({ pr: { changed_files: 1, body: `${PR_BODY_MARKER}\n${TESTS_PASS_MARKER}\n\n## Summary\n\nx` }, files: [MEDIUM_FILES[0]] }, "auto_merge_low_risk");
  try {
    const r = await releaseTick(s.deps);
    assert.deepEqual(r.actions.map((a) => a.action), ["blocked", "blocked_tested"]);
    assert.equal(decisions(POLICY_ID).length, 1);
    const t = decisions(TESTED_POLICY_ID)[0];
    assert.equal(t.decision, "blocked");
    assert.ok(t.codes.includes("tests_not_on_head") && t.codes.includes("diff_without_tests"), t.codes.join());
    assert.equal(t.mode, "auto_merge_low_risk");
    assert.deepEqual(s.w.merges, []);
    assert.equal(wfCalls(s), 0, "no extra API call while other gates already block");
  } finally {
    s.st.cleanup();
  }
});

test("enabled: a clean medium PR merges once, with the tested policy id, then the repo's tests run on the merge commit", async () => {
  const s = setup();
  try {
    const r = await releaseTick(s.deps);
    assert.deepEqual(r.actions.map((a) => a.action), ["merged"]);
    assert.deepEqual(s.w.merges, [{ merge_method: "squash", sha: SHA }]);
    const am = events("auto_merged");
    assert.equal(am.length, 1);
    assert.equal(am[0].policy, TESTED_POLICY_ID);
    const dec = events("release_decision").find((e) => e.decision === "merge");
    assert.equal(dec.policy, TESTED_POLICY_ID);
    assert.deepEqual(s.runCmdCalls.map((c) => [c.cmd, ...c.args]), [["npm", "test"]]);
    assert.equal(events("post_merge_check")[0].ok, true);
    assert.match(s.w.posts.at(-1), /auto_merge_tested\/v1/);
  } finally {
    s.st.cleanup();
  }
});

test("enabled: a medium PR missing any hard evidence is only recorded as blocked", async () => {
  const cases = [
    ["tests ran on an older sha", { pr: { body: body("d".repeat(40)) } }, "tests_not_on_head"],
    ["no worker marker", { pr: { body: `${PR_BODY_MARKER}\n\n## S` } }, "tests_marker_missing"],
    ["a check failed", { checkRuns: [{ name: "ci", status: "completed", conclusion: "failure" }] }, "checks_failing"],
    ["a check was skipped", { checkRuns: [{ name: "ci", status: "completed", conclusion: "success" }, { name: "e2e", status: "completed", conclusion: "skipped" }] }, "checks_not_success"],
    ["PR is 8 days old", { pr: { created_at: "2026-12-03T10:00:00Z" } }, "pr_too_old"],
    ["sensitive path", { files: [...MEDIUM_FILES, { filename: "lib/billing.mjs", additions: 1, deletions: 0, status: "modified" }], pr: { changed_files: 3 } }, "sensitive_path"],
    ["no tests in the diff", { files: [MEDIUM_FILES[0]], pr: { changed_files: 1 } }, "diff_without_tests"],
    ["file list shorter than the PR says", { pr: { changed_files: 3 } }, "risk_not_low"],
    ["mergeable not computed", { pr: { mergeable: null } }, "not_mergeable"],
  ];
  for (const [name, over, code] of cases) {
    const s = setup(over);
    try {
      const r = await releaseTick(s.deps);
      assert.deepEqual(s.w.merges, [], name);
      assert.deepEqual(r.actions.map((a) => a.action), ["blocked"], name);
      assert.ok(r.actions[0].codes.includes(code), `${name}: ${r.actions[0].codes}`);
      assert.equal(events("auto_merged").length, 0, name);
    } finally {
      s.st.cleanup();
    }
  }
});

test("a repo without CI merges on the marker alone, but only once the repo is known to have no workflows", async () => {
  const none = setup({ checkRuns: [], workflows: "none" });
  try {
    assert.deepEqual((await releaseTick(none.deps)).actions.map((a) => a.action), ["merged"]);
    assert.equal(wfCalls(none), 1);
  } finally {
    none.st.cleanup();
  }
  for (const workflows of [[{ name: "ci.yml" }], "error"]) {
    const s = setup({ checkRuns: [], workflows });
    try {
      const r = await releaseTick(s.deps);
      assert.deepEqual(s.w.merges, []);
      assert.deepEqual(r.actions[0].codes, ["ci_not_reported"]);
    } finally {
      s.st.cleanup();
    }
  }
});

test("at most one medium merge per repo per day (rolling 24 hours); older merges and low-policy merges do not count", async () => {
  const s = setup();
  try {
    ledger.appendEvent({ type: "auto_merged", repo: REPO, pr_number: 3, policy: TESTED_POLICY_ID, ts: "2026-12-11T01:00:00Z", merge_sha: "1".repeat(40) });
    const r = await releaseTick(s.deps);
    assert.deepEqual(r.actions[0].codes, ["daily_cap_reached"]);
    assert.deepEqual(s.w.merges, []);
  } finally {
    s.st.cleanup();
  }
  const t = setup();
  try {
    ledger.appendEvent({ type: "auto_merged", repo: REPO, pr_number: 3, policy: TESTED_POLICY_ID, ts: "2026-12-10T11:00:00Z", merge_sha: "1".repeat(40) });
    ledger.appendEvent({ type: "auto_merged", repo: REPO, pr_number: 4, policy: POLICY_ID, ts: "2026-12-11T09:00:00Z", merge_sha: "2".repeat(40) });
    assert.deepEqual((await releaseTick(t.deps)).actions.map((a) => a.action), ["merged"]);
  } finally {
    t.st.cleanup();
  }
});

test("a low-risk PR at the tested level still goes through the low-risk rung and policy id", async () => {
  const s = setup({ files: [{ filename: "docs/guide.md", additions: 4, deletions: 1, status: "modified" }], pr: { changed_files: 1, body: `${PR_BODY_MARKER}\n${TESTS_PASS_MARKER}\n\n## S` } });
  try {
    const r = await releaseTick(s.deps);
    assert.deepEqual(r.actions.map((a) => a.action), ["merged"]);
    assert.equal(events("auto_merged")[0].policy, POLICY_ID);
    assert.equal(decisions(TESTED_POLICY_ID).length, 0, "the medium rung is not consulted for low risk");
  } finally {
    s.st.cleanup();
  }
});

test("a high-risk PR never merges at the tested level", async () => {
  const s = setup({ files: [{ filename: ".github/workflows/ci.yml", additions: 4, deletions: 1, status: "modified" }, ...MEDIUM_FILES], pr: { changed_files: 3 } });
  try {
    const r = await releaseTick(s.deps);
    assert.deepEqual(s.w.merges, []);
    assert.ok(r.actions[0].codes.includes("risk_not_low"));
    assert.equal(decisions(TESTED_POLICY_ID).length, 0);
  } finally {
    s.st.cleanup();
  }
});

test("counterpart coverage reads the repo file list only when switched on and the diff has no tests", async () => {
  const off = setup({ files: [MEDIUM_FILES[0]], pr: { changed_files: 1 }, tree: ["lib/math.mjs", "lib/math.test.mjs"] });
  try {
    await releaseTick(off.deps);
    assert.deepEqual(off.w.merges, []);
    assert.equal(off.w.gh.calls.filter((c) => /git\/trees/.test(c.joined)).length, 0);
  } finally {
    off.st.cleanup();
  }
  const on = setup({ files: [MEDIUM_FILES[0]], pr: { changed_files: 1 }, tree: ["lib/math.mjs", "lib/math.test.mjs"] }, "auto_merge_tested", { tested: { counterpart_coverage: true } });
  try {
    assert.deepEqual((await releaseTick(on.deps)).actions.map((a) => a.action), ["merged"]);
    assert.equal(on.w.gh.calls.filter((c) => /git\/trees/.test(c.joined)).length, 1);
  } finally {
    on.st.cleanup();
  }
  const missing = setup({ files: [MEDIUM_FILES[0]], pr: { changed_files: 1 }, tree: ["lib/math.mjs"] }, "auto_merge_tested", { tested: { counterpart_coverage: true } });
  try {
    await releaseTick(missing.deps);
    assert.deepEqual(missing.w.merges, []);
  } finally {
    missing.st.cleanup();
  }
});

test("strict breaker: ONE failed medium merge trips it, opens a draft revert, flips the repo to draft_only and keeps it there", async () => {
  const s = setup({ runCmd: { npm: () => ({ code: 1, stdout: "FAIL", stderr: "boom", timedOut: false }) } });
  try {
    const r = await releaseTick(s.deps);
    assert.deepEqual(r.actions.map((a) => a.action), ["merged", "post_merge_check_failed", "revert_opened"]);
    assert.equal(s.w.revertPr.draft, true);
    assert.ok(s.w.revertPr.head.startsWith("claude/revert-7-"));
    assert.equal(events("post_merge_check")[0].ok, false);
    assert.equal(events("breaker_tripped").length, 1, "tripped right after the merge in the same tick");
    const file = JSON.parse(fs.readFileSync(breakerFile(), "utf8"));
    assert.deepEqual(file.repos[REPO].prs, [7]);
    assert.match(file.repos[REPO].reason, /medium-risk/);
    assert.ok(s.runCalls.some((c) => c.cmd === "notify-cmd" && /circuit breaker tripped/.test(c.o.input)));
    // Next tick: draft_only, nothing merges, the dry-run decision is still written.
    s.w.pr.head.sha = "e".repeat(40);
    s.w.pr.body = body(s.w.pr.head.sha);
    s.w.reviews = [{ body: reviewBody(s.w.pr.head.sha), commit_id: s.w.pr.head.sha, user: { login: "octo" }, submitted_at: "2026-12-11T09:40:00Z" }];
    s.w.merges.length = 0;
    const r2 = await releaseTick(s.deps);
    assert.deepEqual(s.w.merges, []);
    assert.ok(r2.actions.every((a) => !["merged", "marked_ready"].includes(a.action)));
    assert.equal(events("release_decision").at(-1).mode, "draft_only");
  } finally {
    s.st.cleanup();
  }
});

test("strict breaker: a failed LOW-risk merge at the tested level still needs two to trip", async () => {
  const s = setup({ files: [{ filename: "docs/guide.md", additions: 4, deletions: 1, status: "modified" }], pr: { changed_files: 1 }, runCmd: { npm: () => ({ code: 1, stdout: "", stderr: "x", timedOut: false }) } });
  try {
    const r = await releaseTick(s.deps);
    assert.deepEqual(r.actions.map((a) => a.action), ["merged", "post_merge_check_failed", "revert_opened"]);
    assert.equal(fs.existsSync(breakerFile()), false);
  } finally {
    s.st.cleanup();
  }
});

test("evaluateBreaker: one bad medium merge trips, one bad low merge does not, and a medium failure counts toward two", () => {
  const e = (type, pr, ts, extra = {}) => ({ type, repo: REPO, pr_number: pr, ts, ...extra });
  const med = (pr) => e("auto_merged", pr, "2026-12-10T00:00:00Z", { policy: TESTED_POLICY_ID });
  const low = (pr) => e("auto_merged", pr, "2026-12-10T00:00:00Z", { policy: POLICY_ID });
  assert.equal(TESTED_BREAKER_THRESHOLD, 1);
  const one = evaluateBreaker({ events: [med(1), e("post_merge_check", 1, "2026-12-10T01:00:00Z", { ok: false })], repo: REPO, now: NOW });
  assert.equal(one.trip, true);
  assert.deepEqual(one.bad_tested, [1]);
  assert.equal(evaluateBreaker({ events: [low(1), e("post_merge_check", 1, "2026-12-10T01:00:00Z", { ok: false })], repo: REPO, now: NOW }).trip, false);
  assert.equal(evaluateBreaker({ events: [med(1), e("revert_opened", 1, "2026-12-10T01:00:00Z")], repo: REPO, now: NOW }).trip, true);
  assert.equal(evaluateBreaker({ events: [med(1), e("pr_reverted", 1, "2026-12-10T01:00:00Z")], repo: REPO, now: NOW }).trip, true, "a manual revert counts");
  assert.equal(evaluateBreaker({ events: [med(1), e("post_merge_check", 1, "2026-12-10T01:00:00Z", { ok: true })], repo: REPO, now: NOW }).trip, false);
  assert.equal(evaluateBreaker({ events: [med(1), e("post_merge_check", 1, "2026-12-10T01:00:00Z", { ok: null })], repo: REPO, now: NOW }).trip, false, "no check configured is not a failure");
  assert.equal(evaluateBreaker({ events: [low(1), low(2), e("revert_opened", 1, "2026-12-10T01:00:00Z"), e("revert_opened", 2, "2026-12-10T01:00:00Z")], repo: REPO, now: NOW }).trip, true);
  const old = { ...med(1), ts: "2026-12-01T00:00:00Z" };
  assert.equal(evaluateBreaker({ events: [old, e("post_merge_check", 1, "2026-12-01T01:00:00Z", { ok: false })], repo: REPO, now: NOW }).trip, false, "outside the 7 day window");
  const tripped = e("breaker_tripped", 0, "2026-12-10T05:00:00Z");
  assert.equal(evaluateBreaker({ events: [med(1), e("post_merge_check", 1, "2026-12-10T01:00:00Z", { ok: false }), tripped], repo: REPO, now: NOW }).trip, false, "a re-armed breaker needs fresh failures");
  assert.equal(evaluateBreaker({ events: [{ ...med(1), repo: "o/other" }, e("post_merge_check", 1, "2026-12-10T01:00:00Z", { ok: false, repo: "o/other" })], repo: REPO, now: NOW }).trip, false);
});

test("the harness never deploys after a medium-risk merge, even with a deploy command and a green check", async () => {
  const s = setup({}, "auto_merge_tested", { deploy_command: ["./deploy.sh"] });
  try {
    const r = await releaseTick(s.deps);
    assert.deepEqual(r.actions.map((a) => a.action), ["merged", "deploy_not_for_medium_risk"]);
    assert.equal(s.runCalls.filter((c) => c.cmd === "./deploy.sh").length, 0);
    assert.equal(events("deploy").length, 0);
  } finally {
    s.st.cleanup();
  }
});

test("the merge is skipped when the head moved after evaluation (the merge call carries the sha)", async () => {
  const s = setup();
  try {
    const orig = s.w.gh;
    let n = 0;
    s.deps.gh = async (args, o) => {
      if (/pulls\/7$/.test(args.join(" ")) && ++n === 2) s.w.pr.head.sha = "f".repeat(40);
      return orig(args, o);
    };
    // The first getPull is the evaluation, the second the fresh re-read just before merging.
    const r = await releaseTick(s.deps);
    assert.deepEqual(s.w.merges, []);
    assert.equal(r.actions[0].action, "aborted_head_changed");
  } finally {
    s.st.cleanup();
  }
});

test("repos that never opt in are untouched: a default config still never merges a medium PR", async () => {
  const st = useTempState();
  try {
    const w = world();
    const deps = {
      config: loadConfig({ owner_login: "octo", oversight: { mode: "info_only", inform_each_action: false }, repos: { [REPO]: {} } }),
      gh: w.gh, now: () => NOW, quotaPaused: () => ({ paused: false }), runCmd: async () => ({ code: 0 }), run: async () => ({ code: 0, stdout: "", stderr: "" }),
    };
    await releaseTick(deps);
    assert.deepEqual(w.merges, []);
    assert.equal(decisions(TESTED_POLICY_ID)[0].mode, "draft_only");
  } finally {
    st.cleanup();
  }
});
