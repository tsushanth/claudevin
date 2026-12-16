// The verified rung through releaseTick: opt-in only, record handling, merge path, strict breaker, no deploy.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { useTempState, tempDir, fakeGh } from "../test/helpers.mjs";
import { loadConfig } from "../lib/config.mjs";
import * as ledger from "../lib/ledger.mjs";
import { releaseTick, breakerFile, evaluateBreaker } from "./release.mjs";
import { renderDecisionComment } from "../lib/owner-decision.mjs";
import { retroFacts } from "./learn.mjs";
import { BUILD_SETTLED_RECORD_LINE, PR_BODY_MARKER, TESTS_PASS_MARKER, REVIEW_MARKER, POLICY_ID, TESTED_POLICY_ID, VERIFIED_POLICY_ID, renderVerificationMarker } from "./policy.mjs";

const SHA = "a".repeat(40);
const OTHER = "b".repeat(40);
const MERGE_SHA = "c".repeat(40);
const NOW = new Date("2026-12-12T12:00:00Z");
const REPO = "octo/app";
// A medium-risk change with NO tests in the diff: the tested rung would never take it, the verified rung can.
const MEDIUM_FILES = [{ filename: "app/src/Player.kt", additions: 30, deletions: 4, status: "modified" }];
const record = (sha = SHA, kind = "device", result = "pass") => `${renderVerificationMarker({ sha, kind, result })}\nChecked on a Pixel 8.`;
const rec = (body, login = "octo", at = "2026-12-12T10:30:00Z") => ({ body, user: { login }, created_at: at });
const ENV_FINDING = "Nothing was compiled or tested in this review; the Android build could not be run.";

function config(autonomy = "auto_merge_verified", release = {}, extra = {}) {
  // The tested level refuses to load without its own tests configured.
  if (autonomy === "auto_merge_tested") {
    release = { post_merge_check: [["npm", "test"]], ...release };
    extra = { test_commands: [["npm", "test"]], ...extra };
  }
  return loadConfig({
    owner_login: "octo",
    factory: { notify_command: ["notify-cmd"] },
    oversight: { mode: "info_only", inform_each_action: false },
    repos: { [REPO]: { autonomy, ...extra, release: { ...release } } },
  });
}

function reviewBody(sha, findings = {}) {
  const L = [REVIEW_MARKER, "## Automated review", "", `Reviewed commit: ${sha}`, "", "### Deterministic checks", "", "- Deny-listed paths: PASS", "- Secret scan of the diff: PASS",
    "- Diff size: PASS (34 changed lines, limit 150)", "", "### Model review", "", "Fine.", "", "Tests (as stated in the PR, not run by the reviewer): passing"];
  const entries = Object.entries(findings);
  if (!entries.length) L.push("", "No findings.");
  for (const [sev, items] of entries) {
    L.push("", `#### ${sev} (${items.length})`, "");
    for (const t of items) L.push(`- ${t}`);
  }
  return L.join("\n");
}

function world(over = {}) {
  const w = {
    pr: {
      number: 7, state: "open", draft: false, merged: false, title: "Fix player", html_url: `https://github.com/${REPO}/pull/7`,
      head: { sha: SHA, ref: "claude/issue-1-fix-player", repo: { full_name: REPO } }, base: { ref: "main", repo: { full_name: REPO } },
      user: { login: "octo" }, labels: [], created_at: "2026-12-11T10:00:00Z", updated_at: "2026-12-12T10:00:00Z", mergeable: true, changed_files: 1,
      body: `${PR_BODY_MARKER}\n${TESTS_PASS_MARKER}\n\n## Summary\n\nx`, ...over.pr,
    },
    files: over.files || MEDIUM_FILES,
    reviews: [{ body: reviewBody(SHA, over.findings), commit_id: SHA, user: { login: "octo" }, state: "COMMENTED", submitted_at: "2026-12-12T09:30:00Z" }],
    checkRuns: over.checkRuns || [{ name: "ci", status: "completed", conclusion: "success" }],
    comments: over.comments ?? [rec(record())],
    commentsFail: over.commentsFail ?? false,
    posts: [], merges: [], readies: [],
  };
  w.gh = fakeGh([
    [/^api -X GET repos\/octo\/app\/pulls\?per_page=100&state=open/, () => [w.pr]],
    [/^api -X GET repos\/octo\/app\/pulls\/7$/, () => w.pr],
    [/^api -X GET repos\/octo\/app\/pulls\/7\/files/, () => w.files],
    [/^api -X GET repos\/octo\/app\/pulls\/7\/reviews/, () => w.reviews],
    [/^api -X GET repos\/octo\/app\/commits\/[0-9a-f]+\/check-runs/, () => ({ check_runs: w.checkRuns })],
    [/^api -X GET repos\/octo\/app\/commits\/[0-9a-f]+\/status/, () => ({ state: "success", statuses: [] })],
    [/^api -X GET repos\/octo\/app\/contents\/\.github\/workflows/, () => ({ code: 1, stderr: "gh: Not Found (HTTP 404)" })],
    [/^api -X GET repos\/octo\/app\/git\/trees\//, () => ({ truncated: false, tree: [] })],
    [/^api -X GET repos\/octo\/app\/issues\/7\/comments/, () => (w.commentsFail ? { code: 1, stderr: "HTTP 502" } : w.comments)],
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

function setup(over = {}, autonomy = "auto_merge_verified", release = {}, extra = {}) {
  const st = useTempState();
  const w = world(over);
  const wtFn = async (repo, { ref }) => {
    const dir = tempDir("verified-wt-");
    return { dir, ref, cleanup: async () => fs.rmSync(dir, { recursive: true, force: true }) };
  };
  const git = async (args) => {
    if (args[0] === "rev-parse") return { code: 0, stdout: MERGE_SHA + "\n", stderr: "" };
    if (args[0] === "rev-list") return { code: 0, stdout: `${MERGE_SHA} ${"d".repeat(40)}\n`, stderr: "" };
    return { code: 0, stdout: "", stderr: "" };
  };
  const runCalls = [];
  const runCmdCalls = [];
  const mk = (list, handlers = {}) => async (cmd, args, o = {}) => {
    list.push({ cmd, args, o });
    return handlers[cmd] ? handlers[cmd](args, o) : { code: 0, stdout: "", stderr: "", timedOut: false };
  };
  const deps = {
    config: config(autonomy, release, extra),
    gh: w.gh,
    now: () => NOW,
    makeWorktree: wtFn,
    git,
    runCmd: mk(runCmdCalls, over.runCmd),
    run: mk(runCalls, over.run),
    quotaPaused: () => ({ paused: false, until: null }),
  };
  return { st, w, deps, runCalls, runCmdCalls };
}
const events = (type) => ledger.readEvents({ type });
const decisions = (policy) => events("release_decision").filter((e) => e.policy === policy);

async function blockedWith(over, code, msg, autonomy) {
  const s = setup(over, autonomy);
  try {
    const r = await releaseTick(s.deps);
    assert.deepEqual(s.w.merges, [], msg);
    assert.deepEqual(r.actions.map((a) => a.action), ["blocked"], msg);
    assert.ok(r.actions[0].codes.includes(code), `${msg}: ${r.actions[0].codes}`);
    assert.equal(events("auto_merged").length, 0, msg);
    return { s, r };
  } finally {
    s.st.cleanup();
  }
}

test("enabled: a medium PR with a valid device record merges with the verified policy id, and the record is in the ledger", async () => {
  const s = setup();
  try {
    const r = await releaseTick(s.deps);
    assert.deepEqual(r.actions.map((a) => a.action), ["merged"]);
    assert.deepEqual(s.w.merges, [{ merge_method: "squash", sha: SHA }]);
    assert.equal(events("auto_merged")[0].policy, VERIFIED_POLICY_ID);
    const merge = events("release_decision").find((e) => e.decision === "merge");
    assert.equal(merge.policy, VERIFIED_POLICY_ID);
    assert.equal(merge.verification, "valid");
    assert.deepEqual(merge.verified_kinds, ["device"]);
    assert.match(s.w.posts.at(-1), /auto_merge_verified\/v1/);
    // The tested rung is not consulted for a repo on this level.
    assert.equal(decisions(TESTED_POLICY_ID).length, 0);
    // No post-merge check is configured: it is optional for this rung and is recorded as skipped.
    assert.equal(s.runCmdCalls.length, 0);
    assert.equal(events("post_merge_check")[0].skipped, "no_check_configured");
  } finally {
    s.st.cleanup();
  }
});

test("enabled: a tests record counts the same, and a configured post-merge check runs on the merge commit", async () => {
  const s = setup({ comments: [rec(record(SHA, "tests"))] }, "auto_merge_verified", { post_merge_check: [["npm", "test"]] });
  try {
    assert.deepEqual((await releaseTick(s.deps)).actions.map((a) => a.action), ["merged"]);
    assert.deepEqual(s.runCmdCalls.map((c) => [c.cmd, ...c.args]), [["npm", "test"]]);
    assert.equal(events("post_merge_check")[0].ok, true);
  } finally {
    s.st.cleanup();
  }
});

test("a repo with no CI at all merges on the record alone", async () => {
  const s = setup({ checkRuns: [] });
  try {
    assert.deepEqual((await releaseTick(s.deps)).actions.map((a) => a.action), ["merged"]);
  } finally {
    s.st.cleanup();
  }
});

test("reason code no_verification: no comment, a comment without a record, or an untrusted author's record", async () => {
  for (const [msg, comments] of [
    ["no comments", []],
    ["plain comment", [rec("tested it myself, looks good")]],
    ["stranger pasted a valid record", [rec(record(), "stranger")]],
    ["the marker is quoted, not first", [rec(`> ${record()}`), rec(`ok\n${record()}`)]],
    ["wrong kind", [rec(`<!-- claudevin:verified sha=${SHA} kind=manual result=pass -->`)]],
  ]) {
    const { r } = await blockedWith({ comments }, "no_verification", msg);
    assert.ok(r.actions[0].codes.every((c) => c === "no_verification"), msg);
  }
});

test("reason code no_verification: unreadable comments fail closed without an error", async () => {
  const { r } = await blockedWith({ commentsFail: true }, "no_verification", "comments unreadable");
  assert.equal(r.errors, 0);
});

test("reason code stale_verification: a record for an older head, i.e. a push after the verification", async () => {
  const { r } = await blockedWith({ comments: [rec(record(OTHER))] }, "stale_verification", "record for another sha");
  assert.deepEqual(r.actions[0].codes, ["stale_verification"]);
});

test("a push after verification invalidates it: merges on the first head, then is blocked on the next one", async () => {
  const s = setup();
  try {
    assert.deepEqual((await releaseTick(s.deps)).actions.map((a) => a.action), ["merged"]);
  } finally {
    s.st.cleanup();
  }
  const t = setup();
  try {
    t.w.pr.head.sha = OTHER;
    t.w.reviews = [{ body: reviewBody(OTHER), commit_id: OTHER, user: { login: "octo" }, submitted_at: "2026-12-12T09:40:00Z" }];
    const r = await releaseTick(t.deps);
    assert.deepEqual(t.w.merges, []);
    assert.deepEqual(r.actions[0].codes, ["stale_verification"]);
  } finally {
    t.st.cleanup();
  }
});

test("reason code verification_failed: a fail record blocks, a later pass of the same kind answers it, a later fail beats a pass", async () => {
  const fail = rec(record(SHA, "device", "fail"), "octo", "2026-12-12T10:20:00Z");
  const pass = rec(record(SHA, "device", "pass"), "octo", "2026-12-12T10:40:00Z");
  const { r } = await blockedWith({ comments: [fail] }, "verification_failed", "fail record");
  assert.deepEqual(r.actions[0].codes, ["verification_failed"]);
  const s = setup({ comments: [fail, pass] });
  try {
    assert.deepEqual((await releaseTick(s.deps)).actions.map((a) => a.action), ["merged"]);
  } finally {
    s.st.cleanup();
  }
  await blockedWith({ comments: [rec(record(SHA, "device", "pass"), "octo", "2026-12-12T10:10:00Z"), rec(record(SHA, "device", "fail"), "octo", "2026-12-12T10:20:00Z")] }, "verification_failed", "later fail");
});

test("an environmental Major merges with a record and is blocked without one; a real Major or any Blocker always blocks", async () => {
  const findings = { Major: [ENV_FINDING] };
  const s = setup({ findings });
  try {
    assert.deepEqual((await releaseTick(s.deps)).actions.map((a) => a.action), ["merged"]);
  } finally {
    s.st.cleanup();
  }
  const { r } = await blockedWith({ findings, comments: [] }, "major_finding", "no record");
  assert.ok(r.actions[0].codes.includes("no_verification"));
  await blockedWith({ findings, comments: [rec(record(OTHER))] }, "major_finding", "stale record");
  await blockedWith({ findings, comments: [rec(record(SHA, "device", "fail"))] }, "major_finding", "failed record");
  await blockedWith({ findings: { Major: [ENV_FINDING, "`Player.kt`: the new seek handler drops the last position on rotation."] } }, "major_finding", "a real Major next to an environmental one");
  await blockedWith({ findings: { Major: ["`Player.kt`: the new seek handler drops the last position on rotation."] } }, "major_finding", "a real Major");
  await blockedWith({ findings: { Blocker: [ENV_FINDING] } }, "blocker_finding", "an environmental Blocker is still a Blocker");
});

const BUILD_FINDING =
  "`app/src/Player.kt`: Nobody has compiled this. The diff assumes `QueueManager.contains(id)` and `QueueManager.addToQueue(article)` exist with these exact signatures. It also assumes `currentArticle` is non-null in this scope and has the type `addToQueue` expects. Run `./gradlew :app:compileDebugKotlin` and check QueueManager's API before merging.";
const builtRecord = (kind = "device") => `${renderVerificationMarker({ sha: SHA, kind, result: "pass" })}\nPixel 8: launched, stayed alive.\n${BUILD_SETTLED_RECORD_LINE}`;

test("a build_settled Major merges against a device record that states the build, with the forgiven count in the ledger and the merge comment", async () => {
  const s = setup({ findings: { Major: [BUILD_FINDING] }, comments: [rec(builtRecord())] });
  try {
    assert.deepEqual((await releaseTick(s.deps)).actions.map((a) => a.action), ["merged"]);
    const merge = events("release_decision").find((e) => e.decision === "merge");
    assert.deepEqual(merge.forgiven_majors, { unverifiable: 0, build_settled: 1 });
    assert.equal(merge.build_settled_record, true);
    assert.match(s.w.posts.at(-1), /Forgiven Major findings: 1 \(unverifiable: 0, build_settled: 1\)/);
  } finally {
    s.st.cleanup();
  }
});

test("a build_settled Major merges against a passing tests record, with or without the sentence", async () => {
  const s = setup({ findings: { Major: [BUILD_FINDING] }, comments: [rec(record(SHA, "tests"))] });
  try {
    assert.deepEqual((await releaseTick(s.deps)).actions.map((a) => a.action), ["merged"]);
    assert.deepEqual(events("release_decision").find((e) => e.decision === "merge").forgiven_majors, { unverifiable: 0, build_settled: 1 });
  } finally {
    s.st.cleanup();
  }
});

test("a build_settled Major still blocks on a device record without the build sentence, with no record, with a stale or failed one", async () => {
  const findings = { Major: [BUILD_FINDING] };
  const s = setup({ findings });
  try {
    assert.deepEqual((await releaseTick(s.deps)).actions.map((a) => a.action), ["blocked"], "device record without the sentence (today's behaviour)");
    const blocked = events("release_decision").find((e) => e.decision === "blocked");
    assert.deepEqual(blocked.codes, ["major_finding"]);
    assert.match(blocked.reasons.join("\n"), /does not state the build succeeded/);
    assert.deepEqual(blocked.forgiven_majors, { unverifiable: 0, build_settled: 0 });
    assert.deepEqual(s.w.merges, []);
  } finally {
    s.st.cleanup();
  }
  await blockedWith({ findings, comments: [] }, "major_finding", "no record");
  await blockedWith({ findings, comments: [rec(builtRecord("device").replace(SHA, OTHER))] }, "major_finding", "stale record");
  await blockedWith({ findings, comments: [rec(`${renderVerificationMarker({ sha: SHA, kind: "device", result: "fail" })}\n${BUILD_SETTLED_RECORD_LINE}`)] }, "major_finding", "failed record");
  // The sentence from someone who is not an allowed actor proves nothing.
  await blockedWith({ findings, comments: [rec(record()), rec(builtRecord(), "stranger", "2026-12-12T10:45:00Z")] }, "major_finding", "untrusted sentence");
});

test("a build_settled-looking Major with a behaviour claim, or next to a real Major, or a Blocker, still blocks even with a built record", async () => {
  const comments = [rec(builtRecord())];
  await blockedWith({ findings: { Major: [`${BUILD_FINDING} It can also crash when the queue is empty.`] }, comments }, "major_finding", "behaviour claim");
  await blockedWith({ findings: { Major: [BUILD_FINDING, "`Player.kt`: the new seek handler drops the last position on rotation."] }, comments }, "major_finding", "real Major next to it");
  await blockedWith({ findings: { Blocker: [BUILD_FINDING] }, comments }, "blocker_finding", "a Blocker");
  // A restricted change is still the owner's, whatever the build showed.
  await blockedWith({ findings: { Major: [BUILD_FINDING] }, comments, pr: { labels: [{ name: "needs-owner" }] } }, "owner_category", "owner category");
});

test("never merges: high risk, revert PR, hold label, other base, default-branch head, failing or pending check, conflicts, failing worker tests", async () => {
  // High risk is judged by the low rung, which only takes low risk: it reports risk_not_low and nothing merges.
  await blockedWith({ files: [{ filename: ".github/workflows/ci.yml", additions: 4, deletions: 1, status: "modified" }] }, "risk_not_low", "high risk (workflow file)");
  await blockedWith({ files: [{ filename: "app/src/auth/Login.kt", additions: 4, deletions: 1, status: "modified" }] }, "risk_not_low", "high risk (auth path)");
  await blockedWith({ pr: { head: { sha: SHA, ref: "claude/revert-3-abc1234", repo: { full_name: REPO } } } }, "revert_pr", "revert PR");
  await blockedWith({ pr: { labels: [{ name: "hold" }] } }, "hold_label", "hold label");
  await blockedWith({ pr: { base: { ref: "develop", repo: { full_name: REPO } } } }, "base_branch_mismatch", "other base");
  await blockedWith({ checkRuns: [{ name: "ci", status: "completed", conclusion: "failure" }] }, "checks_failing", "failing check");
  await blockedWith({ checkRuns: [{ name: "ci", status: "in_progress" }] }, "checks_pending", "pending check");
  await blockedWith({ pr: { mergeable: false } }, "not_mergeable", "conflicts");
  await blockedWith({ pr: { mergeable: null } }, "not_mergeable", "mergeability not computed");
  await blockedWith({ pr: { body: `${PR_BODY_MARKER}\n<!-- claudevin:tests=fail -->\n\n## S` } }, "tests_marker_failed", "worker says tests fail");
  await blockedWith({ pr: { updated_at: "2026-12-12T11:58:00Z" } }, "recently_updated", "settling");
  await blockedWith({ pr: { changed_files: 3 } }, "risk_not_low", "file list shorter than the PR says (high risk)");
});

test("a PR whose head is the default branch, or not an agent branch, is never looked at", async () => {
  for (const ref of ["main", "feature/x"]) {
    const s = setup({ pr: { head: { sha: SHA, ref, repo: { full_name: REPO } } } });
    try {
      const r = await releaseTick(s.deps);
      assert.deepEqual(r.actions, [], ref);
      assert.deepEqual(s.w.merges, [], ref);
    } finally {
      s.st.cleanup();
    }
  }
});

test("a restricted or factory-touching change still needs a human even with a record", async () => {
  await blockedWith({ pr: { title: "Change the pricing of the premium plan" } }, "owner_category", "restricted area");
  await blockedWith({ files: [{ filename: "factory/policy.mjs", additions: 4, deletions: 1, status: "modified" }] }, "owner_category", "touches the factory");
});

test("a changes-requested review blocks", async () => {
  const s = setup();
  try {
    s.w.reviews.push({ body: "please redo", user: { login: "reviewer" }, state: "CHANGES_REQUESTED", submitted_at: "2026-12-12T09:50:00Z" });
    const r = await releaseTick(s.deps);
    assert.ok(r.actions[0].codes.includes("changes_requested"));
    assert.deepEqual(s.w.merges, []);
  } finally {
    s.st.cleanup();
  }
});

test("a draft PR is marked ready first and merged on a later tick, like every other rung", async () => {
  const s = setup({ pr: { draft: true } });
  try {
    let readied = 0;
    s.deps.markReady = async () => {
      readied += 1;
      return { ok: true };
    };
    assert.deepEqual((await releaseTick(s.deps)).actions.map((a) => a.action), ["marked_ready"]);
    assert.equal(readied, 1);
    assert.deepEqual(s.w.merges, []);
  } finally {
    s.st.cleanup();
  }
});

test("strictly opt-in: a record changes nothing at draft_only, auto_merge_low_risk or auto_merge_tested", async () => {
  for (const level of ["draft_only", "auto_merge_low_risk", "auto_merge_tested"]) {
    const s = setup({}, level);
    try {
      const r = await releaseTick(s.deps);
      assert.deepEqual(s.w.merges, [], level);
      assert.ok(r.actions.every((a) => !["merged", "marked_ready"].includes(a.action)), level);
      assert.equal(decisions(VERIFIED_POLICY_ID).length, 0, `${level}: no verified decision is written`);
    } finally {
      s.st.cleanup();
    }
  }
});

test("a default config never merges anything: autonomy stays draft_only", async () => {
  const st = useTempState();
  try {
    const w = world();
    const deps = {
      config: loadConfig({ owner_login: "octo", oversight: { mode: "info_only", inform_each_action: false }, repos: { [REPO]: {} } }),
      gh: w.gh, now: () => NOW, quotaPaused: () => ({ paused: false }), runCmd: async () => ({ code: 0 }), run: async () => ({ code: 0, stdout: "", stderr: "" }),
    };
    await releaseTick(deps);
    assert.deepEqual(w.merges, []);
    assert.equal(decisions(VERIFIED_POLICY_ID).length, 0);
  } finally {
    st.cleanup();
  }
});

test("a low-risk PR at the verified level goes through the low-risk rung and policy id, with no record needed", async () => {
  const s = setup({ files: [{ filename: "docs/guide.md", additions: 4, deletions: 1, status: "modified" }], comments: [] });
  try {
    const r = await releaseTick(s.deps);
    assert.deepEqual(r.actions.map((a) => a.action), ["merged"]);
    assert.equal(events("auto_merged")[0].policy, POLICY_ID);
    assert.equal(decisions(VERIFIED_POLICY_ID).length, 0);
  } finally {
    s.st.cleanup();
  }
});

test("strict breaker: ONE failed verified merge trips it, opens a draft revert, and the repo is draft_only afterwards", async () => {
  const s = setup({ runCmd: { npm: () => ({ code: 1, stdout: "FAIL", stderr: "boom", timedOut: false }) } }, "auto_merge_verified", { post_merge_check: [["npm", "test"]] });
  try {
    const r = await releaseTick(s.deps);
    assert.deepEqual(r.actions.map((a) => a.action), ["merged", "post_merge_check_failed", "revert_opened"]);
    assert.equal(s.w.revertPr.draft, true);
    assert.ok(s.w.revertPr.head.startsWith("claude/revert-7-"));
    assert.equal(events("breaker_tripped").length, 1);
    const file = JSON.parse(fs.readFileSync(breakerFile(), "utf8"));
    assert.deepEqual(file.repos[REPO].prs, [7]);
    assert.match(file.repos[REPO].reason, /medium-risk/);
    // Next tick, new head with a fresh record: the tripped breaker keeps the repo at draft_only.
    s.w.pr.head.sha = OTHER;
    s.w.reviews = [{ body: reviewBody(OTHER), commit_id: OTHER, user: { login: "octo" }, submitted_at: "2026-12-12T09:40:00Z" }];
    s.w.comments.push(rec(record(OTHER), "octo", "2026-12-12T10:45:00Z"));
    s.w.merges.length = 0;
    const r2 = await releaseTick(s.deps);
    assert.deepEqual(s.w.merges, []);
    assert.ok(r2.actions.every((a) => !["merged", "marked_ready"].includes(a.action)));
    assert.equal(events("release_decision").at(-1).mode, "draft_only");
  } finally {
    s.st.cleanup();
  }
});

test("evaluateBreaker counts a bad verified merge like a bad tested merge", () => {
  const e = (type, pr, ts, extra = {}) => ({ type, repo: REPO, pr_number: pr, ts, ...extra });
  const med = e("auto_merged", 1, "2026-12-11T00:00:00Z", { policy: VERIFIED_POLICY_ID });
  const r = evaluateBreaker({ events: [med, e("post_merge_check", 1, "2026-12-11T01:00:00Z", { ok: false })], repo: REPO, now: NOW });
  assert.equal(r.trip, true);
  assert.deepEqual(r.bad_tested, [1]);
  assert.equal(evaluateBreaker({ events: [med, e("post_merge_check", 1, "2026-12-11T01:00:00Z", { ok: null })], repo: REPO, now: NOW }).trip, false, "no check configured is not a failure");
});

test("the harness never deploys after a verified medium-risk merge, even with a deploy command and a green check", async () => {
  const s = setup({}, "auto_merge_verified", { post_merge_check: [["npm", "test"]], deploy_command: ["./deploy.sh"] });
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
      if (/pulls\/7$/.test(args.join(" ")) && ++n === 2) s.w.pr.head.sha = OTHER;
      return orig(args, o);
    };
    const r = await releaseTick(s.deps);
    assert.deepEqual(s.w.merges, []);
    assert.equal(r.actions[0].action, "aborted_head_changed");
  } finally {
    s.st.cleanup();
  }
});

test("at most one merge per tick, as for every rung", async () => {
  const s = setup();
  try {
    const second = { ...s.w.pr, number: 8, head: { ...s.w.pr.head, ref: "claude/issue-2-other" } };
    const orig = s.w.gh;
    s.deps.gh = async (args, o) => {
      const j = args.join(" ");
      if (/pulls\?per_page=100&state=open/.test(j)) return { code: 0, stdout: JSON.stringify([s.w.pr, second]), stderr: "" };
      if (/pulls\/8$/.test(j)) return { code: 0, stdout: JSON.stringify(second), stderr: "" };
      if (/pulls\/8\/files/.test(j)) return { code: 0, stdout: JSON.stringify(s.w.files), stderr: "" };
      if (/pulls\/8\/reviews/.test(j)) return { code: 0, stdout: JSON.stringify(s.w.reviews), stderr: "" };
      if (/issues\/8\/comments/.test(j)) return { code: 0, stdout: JSON.stringify(s.w.comments), stderr: "" };
      return orig(args, o);
    };
    const r = await releaseTick(s.deps);
    assert.deepEqual(r.actions.map((a) => a.action), ["merged", "deferred_one_merge_per_tick"]);
    assert.equal(s.w.merges.length, 1);
  } finally {
    s.st.cleanup();
  }
});

test("weekly retro counts ignore verified decisions, like tested ones", async () => {
  const s = setup({ comments: [] });
  try {
    await releaseTick(s.deps);
    assert.equal(decisions(VERIFIED_POLICY_ID).length, 1);
    ledger.appendEvent({ type: "release_decision", repo: REPO, pr_number: 9, head_sha: SHA, decision: "would_merge", policy: VERIFIED_POLICY_ID, codes: [], mode: "auto_merge_verified", risk: "medium" });
    ledger.appendEvent({ type: "release_decision", repo: REPO, pr_number: 10, head_sha: SHA, decision: "would_merge", policy: POLICY_ID, codes: [], mode: "draft_only", risk: "low" });
    const facts = retroFacts({ events: events("release_decision"), now: new Date() }).facts;
    assert.equal(facts.would_merge_decisions, 1, "only the low-risk decision counts");
    assert.equal(facts.release_block_codes.no_verification, undefined, "medium-rung codes stay out of the low-risk block counts");
  } finally {
    s.st.cleanup();
  }
});

test("config: the level cannot be loaded with revert_on_failure off, and loads with it on or by default", () => {
  assert.throws(() => config("auto_merge_verified", { revert_on_failure: false }), /auto_merge_verified.*revert_on_failure must be true/);
  assert.equal(config("auto_merge_verified", { revert_on_failure: true }).repos[REPO].autonomy, "auto_merge_verified");
  assert.equal(config("auto_merge_verified").repos[REPO].autonomy, "auto_merge_verified");
  assert.equal(config("draft_only", { revert_on_failure: false }).repos[REPO].autonomy, "draft_only");
});

// ---- owner decisions (lib/owner-decision.mjs, docs/AUTONOMY.md "Owner approval")

const approve = (login = "octo", at = "2026-12-12T10:40:00Z") => rec(renderDecisionComment({ action: "approve", date: "2026-12-12" }), login, at);

test("an owner approval merges a restricted change through the verified rung; oversight is not asked again", async () => {
  const s = setup({ pr: { title: "Change the pricing of the premium plan" }, comments: [rec(record()), approve()] });
  try {
    const r = await releaseTick(s.deps);
    assert.deepEqual(r.actions.map((a) => a.action), ["merged"]);
    const merge = events("release_decision").find((e) => e.decision === "merge");
    assert.equal(merge.policy, VERIFIED_POLICY_ID);
    assert.equal(merge.owner_decision, "approve");
    assert.match(s.w.posts.at(-1), /The owner approved this pull request/);
  } finally {
    s.st.cleanup();
  }
});

test("an owner approval merges a high-risk change with Blocker and Major findings when the record passes", async () => {
  const s = setup({ files: [{ filename: "app/src/auth/Login.kt", additions: 4, deletions: 1, status: "modified" }], findings: { Blocker: ["the token is logged"], Major: ["no retry on 401"] }, comments: [rec(record()), approve()] });
  try {
    const r = await releaseTick(s.deps);
    assert.deepEqual(r.actions.map((a) => a.action), ["merged"]);
    assert.equal(events("auto_merged")[0].policy, VERIFIED_POLICY_ID);
    assert.equal(events("release_decision").find((e) => e.decision === "merge").risk, "high");
  } finally {
    s.st.cleanup();
  }
});

test("an owner approval still needs the record, CI, no conflicts, no hold label, and never answers a factory change or a stranger", async () => {
  const restricted = { title: "Change the pricing of the premium plan" };
  await blockedWith({ pr: restricted, comments: [approve()] }, "no_verification", "approved, no record");
  await blockedWith({ files: [{ filename: "docs/guide.md", additions: 4, deletions: 1, status: "modified" }], comments: [approve()] }, "no_verification", "approved low risk now needs a record too");
  await blockedWith({ pr: restricted, comments: [rec(record(OTHER)), approve()] }, "stale_verification", "approved, record for another head");
  await blockedWith({ pr: restricted, comments: [rec(record(SHA, "device", "fail")), approve()] }, "verification_failed", "approved, failed record");
  await blockedWith({ pr: restricted, comments: [rec(record()), approve()], checkRuns: [{ name: "ci", status: "completed", conclusion: "failure" }] }, "checks_failing", "approved, red CI");
  await blockedWith({ pr: { ...restricted, mergeable: false }, comments: [rec(record()), approve()] }, "not_mergeable", "approved, conflicts");
  await blockedWith({ pr: { ...restricted, labels: [{ name: "do-not-merge" }] }, comments: [rec(record()), approve()] }, "hold_label", "approved, do-not-merge");
  await blockedWith({ files: [{ filename: "factory/policy.mjs", additions: 4, deletions: 1, status: "modified" }], comments: [rec(record()), approve()] }, "owner_category", "approved, factory change");
  await blockedWith({ pr: restricted, comments: [rec(record()), approve("mallory")] }, "owner_category", "a stranger's approval");
});

test("a later retry decision replaces an approval; an approval changes nothing below the verified level", async () => {
  const retry = rec(renderDecisionComment({ action: "retry", date: "2026-12-12" }), "octo", "2026-12-12T10:50:00Z");
  await blockedWith({ pr: { title: "Change the pricing of the premium plan" }, comments: [rec(record()), approve(), retry] }, "owner_category", "approve then retry");
  for (const autonomy of ["auto_merge_low_risk", "auto_merge_tested"]) {
    const s = setup({ pr: { title: "Change the pricing of the premium plan" }, comments: [rec(record()), approve()] }, autonomy);
    try {
      await releaseTick(s.deps);
      assert.deepEqual(s.w.merges, [], autonomy);
    } finally {
      s.st.cleanup();
    }
  }
});
