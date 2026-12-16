// The verified rung (autonomy "auto_merge_verified"): pure-function tests for the verification record and every gate.
import test from "node:test";
import assert from "node:assert/strict";
import {
  mayAutoMerge,
  mayAutoMergeTested,
  mayAutoMergeVerified,
  parseVerificationRecord,
  pickVerification,
  renderVerificationMarker,
  unverifiableMajorCount,
  buildSettledMajorCount,
  isBuildSettledFinding,
  BUILD_SETTLED_RECORD_LINE,
  pickHarnessReview,
  PR_BODY_MARKER,
  REVIEW_MARKER,
  VERIFIED_POLICY_ID,
  MEDIUM_POLICY_IDS,
  LOW_RUNG_LEVELS,
  TESTED_POLICY_ID,
} from "./policy.mjs";
import { loadConfig, repoConfig, verifiedRungProblems, AUTONOMY_LEVELS } from "../lib/config.mjs";

const SHA = "a".repeat(40);
const OTHER = "b".repeat(40);
const NOW = new Date("2026-12-11T12:00:00Z");
const ALLOWED = ["octo"];

function cfg(patch = {}) {
  const c = loadConfig({ owner_login: "octo", repos: { "octo/app": { autonomy: "auto_merge_verified", ...patch } } });
  return repoConfig(c, "octo/app");
}

const record = (sha = SHA, kind = "device", result = "pass") => renderVerificationMarker({ sha, kind, result });
const comment = (body, login = "octo", at = "2026-12-11T11:00:00Z") => ({ body, user: { login }, created_at: at });
const VALID = { state: "valid", head_sha: SHA, kinds: ["device"], author: "octo" };

function good(over = {}) {
  return {
    pr: {
      state: "open",
      draft: false,
      merged: false,
      head: { sha: SHA, ref: "claude/issue-1-fix", repo: { full_name: "octo/app" } },
      base: { ref: "main", repo: { full_name: "octo/app" } },
      user: { login: "octo" },
      labels: [],
      created_at: "2026-12-09T12:00:00Z",
      updated_at: "2026-12-11T10:00:00Z",
      mergeable: true,
      body: PR_BODY_MARKER,
    },
    review: { head_sha: SHA, commit_id: SHA, author: "octo", model_ok: true, blockers: 0, majors: 0, tests_ok: true, deterministic_ok: true, env_majors: 0 },
    checks: [{ name: "ci", state: "success" }],
    testsPassed: null,
    verification: VALID,
    change: { category: null, reasons: [] },
    risk: { risk: "medium", reasons: [] },
    breaker: false,
    changesRequested: false,
    now: NOW,
    repoCfg: cfg(),
    ...over,
  };
}
const withPr = (patch) => good({ pr: { ...good().pr, ...patch } });
const withReview = (patch) => good({ review: { ...good().review, ...patch } });

// ---- the record

test("the marker format is exact and round-trips", () => {
  assert.equal(record(), `<!-- claudevin:verified sha=${SHA} kind=device result=pass -->`);
  assert.deepEqual(parseVerificationRecord(`${record()}\nTested on a Pixel 8, all flows ok.`), { sha: SHA, kind: "device", result: "pass" });
  assert.deepEqual(parseVerificationRecord(record(SHA, "tests", "fail")), { sha: SHA, kind: "tests", result: "fail" });
  assert.deepEqual(parseVerificationRecord(`\r\n  ${record(SHA.toUpperCase())}\r\ntext`), { sha: SHA, kind: "device", result: "pass" });
  assert.equal(VERIFIED_POLICY_ID, "auto_merge_verified/v1");
});

test("renderVerificationMarker refuses a short sha, an unknown kind and an unknown result", () => {
  assert.throws(() => renderVerificationMarker({ sha: "abc123", kind: "device", result: "pass" }), /40 character/);
  assert.throws(() => renderVerificationMarker({ sha: SHA, kind: "manual", result: "pass" }), /kind/);
  assert.throws(() => renderVerificationMarker({ sha: SHA, kind: "device", result: "ok" }), /result/);
});

test("parseVerificationRecord ignores anything that is not exactly the marker at the start of the comment", () => {
  for (const body of [
    "",
    null,
    undefined,
    "looks good to me",
    `see below\n${record()}`, // not at the start: a quote or a paste
    `<!-- claudevin:verified sha=${"a".repeat(39)} kind=device result=pass -->`, // short sha
    `<!-- claudevin:verified sha=${SHA} kind=manual result=pass -->`,
    `<!-- claudevin:verified sha=${SHA} kind=device result=ok -->`,
    `<!-- claudevin:verified kind=device sha=${SHA} result=pass -->`, // wrong attribute order
    `<!-- claudevin:verified sha=${SHA} kind=device result=pass`, // unterminated
    `<!-- claudevin:verified sha=${"z".repeat(40)} kind=device result=pass -->`,
  ]) {
    assert.equal(parseVerificationRecord(body), null, JSON.stringify(body));
  }
});

test("pickVerification: no comment, or only comments by people who are not allowed actors, is 'none'", () => {
  const opts = { allowedActors: ALLOWED, headSha: SHA };
  assert.equal(pickVerification([], opts).state, "none");
  assert.equal(pickVerification(null, opts).state, "none");
  assert.equal(pickVerification([comment("looks fine")], opts).state, "none");
  assert.equal(pickVerification([comment(record(), "stranger")], opts).state, "none", "anyone can paste the marker");
  assert.equal(pickVerification([{ body: record() }], opts).state, "none", "no author, no trust");
});

test("pickVerification: a record for another sha is stale, so a newer push invalidates it", () => {
  const r = pickVerification([comment(record(OTHER))], { allowedActors: ALLOWED, headSha: SHA });
  assert.equal(r.state, "stale");
  assert.equal(pickVerification([comment(record(OTHER, "device", "fail"))], { allowedActors: ALLOWED, headSha: SHA }).state, "stale");
});

test("pickVerification: a valid record for the head sha, from an allowed actor", () => {
  const r = pickVerification([comment(`${record()}\nall good`), comment(record(OTHER, "device", "fail"), "octo", "2026-12-11T11:30:00Z")], { allowedActors: ALLOWED, headSha: SHA.toUpperCase() });
  assert.deepEqual(r, { state: "valid", head_sha: SHA, kinds: ["device"], author: "octo", build_settled: false });
});

test("pickVerification: the newest record of a kind decides, in both directions", () => {
  const opts = { allowedActors: ALLOWED, headSha: SHA };
  const pass = comment(record(SHA, "device", "pass"), "octo", "2026-12-11T10:00:00Z");
  const fail = comment(record(SHA, "device", "fail"), "octo", "2026-12-11T10:30:00Z");
  assert.equal(pickVerification([pass, fail], opts).state, "failed");
  assert.equal(pickVerification([fail, pass], opts).state, "failed", "order in the list does not matter, the timestamp does");
  const rerun = comment(record(SHA, "device", "pass"), "octo", "2026-12-11T11:00:00Z");
  assert.equal(pickVerification([pass, fail, rerun], opts).state, "valid", "a later pass answers an earlier fail of the same kind");
  // Same timestamp: list order breaks the tie, the later entry wins.
  assert.equal(pickVerification([comment(record(SHA, "device", "pass")), comment(record(SHA, "device", "fail"))], opts).state, "failed");
});

test("pickVerification: a failure of any kind blocks even when another kind passed", () => {
  const opts = { allowedActors: ALLOWED, headSha: SHA };
  const device = comment(record(SHA, "device", "pass"), "octo", "2026-12-11T10:00:00Z");
  const tests = comment(record(SHA, "tests", "fail"), "octo", "2026-12-11T10:30:00Z");
  const r = pickVerification([device, tests], opts);
  assert.equal(r.state, "failed");
  assert.deepEqual(r.kinds, ["tests"]);
  const both = pickVerification([device, comment(record(SHA, "tests", "pass"), "octo", "2026-12-11T10:30:00Z")], opts);
  assert.equal(both.state, "valid");
  assert.deepEqual(both.kinds.sort(), ["device", "tests"]);
});

test("pickVerification: an untrusted fail cannot block, an untrusted pass cannot allow", () => {
  const opts = { allowedActors: ALLOWED, headSha: SHA };
  assert.equal(pickVerification([comment(record()), comment(record(SHA, "device", "fail"), "stranger", "2026-12-11T12:00:00Z")], opts).state, "valid");
  assert.equal(pickVerification([comment(record(SHA, "device", "pass"), "stranger")], opts).state, "none");
});

// ---- the rung

test("the baseline medium PR with a valid record passes every gate; the low and tested rungs refuse the same input", () => {
  const r = mayAutoMergeVerified(good());
  assert.deepEqual(r.codes, []);
  assert.equal(r.ok, true);
  assert.equal(mayAutoMerge(good()).ok, false);
  assert.ok(mayAutoMerge(good()).codes.includes("risk_not_low"));
  assert.ok(mayAutoMergeTested(good()).codes.includes("autonomy_not_tested"));
  assert.deepEqual(MEDIUM_POLICY_IDS, [TESTED_POLICY_ID, VERIFIED_POLICY_ID]);
  assert.ok(AUTONOMY_LEVELS.includes("auto_merge_verified"));
  assert.ok(LOW_RUNG_LEVELS.includes("auto_merge_verified"), "the level includes the low rung");
});

const GATES = [
  ["autonomy draft_only", () => good({ repoCfg: cfg({ autonomy: "draft_only" }) }), "autonomy_not_verified"],
  ["autonomy low rung only", () => good({ repoCfg: cfg({ autonomy: "auto_merge_low_risk" }) }), "autonomy_not_verified"],
  ["autonomy tested rung only", () => good({ repoCfg: cfg({ autonomy: "auto_merge_tested", test_commands: [["npm", "test"]], release: { post_merge_check: [["npm", "test"]] } }) }), "autonomy_not_verified"],
  ["breaker tripped", () => good({ breaker: true }), "breaker_tripped"],
  ["fork PR", () => withPr({ head: { sha: SHA, ref: "claude/x", repo: { full_name: "stranger/app" } } }), "fork_pr"],
  ["author not allowed", () => withPr({ user: { login: "stranger" } }), "author_not_allowed"],
  ["wrong branch prefix", () => withPr({ head: { sha: SHA, ref: "feature/x", repo: { full_name: "octo/app" } } }), "branch_prefix"],
  ["head is the default branch", () => withPr({ head: { sha: SHA, ref: "main", repo: { full_name: "octo/app" } } }), "branch_prefix"],
  ["targets another base", () => withPr({ base: { ref: "develop", repo: { full_name: "octo/app" } } }), "base_branch_mismatch"],
  ["revert branch", () => withPr({ head: { sha: SHA, ref: "claude/revert-1-abc", repo: { full_name: "octo/app" } } }), "revert_pr"],
  ["revert marker in the body", () => withPr({ body: "<!-- claudevin:revert pr=3 -->" }), "revert_pr"],
  ["hold label", () => withPr({ labels: [{ name: "hold" }] }), "hold_label"],
  ["do-not-merge label", () => withPr({ labels: ["do-not-merge"] }), "hold_label"],
  ["closed PR", () => withPr({ state: "closed" }), "pr_not_open"],
  ["merge conflict", () => withPr({ mergeable: false }), "not_mergeable"],
  ["mergeable not computed yet", () => withPr({ mergeable: null }), "not_mergeable"],
  ["recently updated", () => withPr({ updated_at: "2026-12-11T11:55:00Z" }), "recently_updated"],
  ["risk low", () => good({ risk: { risk: "low", reasons: [] } }), "risk_not_medium"],
  ["risk high", () => good({ risk: { risk: "high", reasons: [] } }), "risk_not_medium"],
  ["risk missing", () => good({ risk: undefined }), "risk_not_medium"],
  ["no review", () => good({ review: null }), "no_review"],
  ["stale review", () => withReview({ head_sha: OTHER, commit_id: OTHER }), "stale_review"],
  ["review by someone else", () => withReview({ author: "stranger" }), "review_author_not_allowed"],
  ["model review skipped", () => withReview({ model_ok: false }), "review_incomplete"],
  ["blocker finding", () => withReview({ blockers: 1 }), "blocker_finding"],
  ["major finding", () => withReview({ majors: 1 }), "major_finding"],
  ["blocker count missing", () => withReview({ blockers: undefined }), "blocker_finding"],
  ["major count missing", () => withReview({ majors: null }), "major_finding"],
  ["deterministic check failed", () => withReview({ deterministic_ok: false }), "review_checks_failed"],
  ["deterministic check unknown", () => withReview({ deterministic_ok: undefined }), "review_checks_failed"],
  ["review says tests fail", () => withReview({ tests_ok: false }), "tests_failed"],
  ["worker marker says failing", () => good({ testsPassed: false }), "tests_marker_failed"],
  ["checks unreadable", () => good({ checks: null }), "checks_unavailable"],
  ["failing check", () => good({ checks: [{ name: "ci", state: "success" }, { name: "lint", state: "failure" }] }), "checks_failing"],
  ["pending check", () => good({ checks: [{ name: "ci", state: "pending" }] }), "checks_pending"],
  ["changes requested", () => good({ changesRequested: true }), "changes_requested"],
  ["owner category (self change)", () => good({ change: { category: "self_change", reasons: [] } }), "owner_category"],
  ["owner category (restricted)", () => good({ change: { category: "restricted_change", reasons: [] } }), "owner_category"],
  ["change not classified", () => good({ change: undefined }), "change_unclassified"],
  ["no verification input at all", () => good({ verification: undefined }), "no_verification"],
  ["no verification record", () => good({ verification: { state: "none" } }), "no_verification"],
  ["comments unreadable", () => good({ verification: { state: "unreadable" } }), "no_verification"],
  ["stale verification", () => good({ verification: { state: "stale", head_sha: null, kinds: [], author: null } }), "stale_verification"],
  ["verification for another sha slipped through", () => good({ verification: { ...VALID, head_sha: OTHER } }), "stale_verification"],
  ["failed verification", () => good({ verification: { state: "failed", head_sha: SHA, kinds: ["device"], author: "octo" } }), "verification_failed"],
  ["verification by a stranger slipped through", () => good({ verification: { ...VALID, author: "stranger" } }), "no_verification"],
  ["revert on failure switched off", () => good({ repoCfg: { ...cfg(), release: { ...cfg().release, revert_on_failure: false } } }), "revert_disabled"],
  ["no PR", () => good({ pr: null }), "no_pr"],
];

for (const [name, build, code] of GATES) {
  test(`mayAutoMergeVerified gate: ${name} blocks alone`, () => {
    const r = mayAutoMergeVerified(build());
    assert.equal(r.ok, false, JSON.stringify(r));
    assert.ok(r.codes.includes(code), `${code} in ${r.codes}`);
    assert.equal(r.reasons.length, r.codes.length);
    if (code !== "no_pr") assert.deepEqual(r.codes.filter((c) => c !== code), [], "only that gate may fire");
  });
}

test("reason codes for a missing, stale and failed record are distinct and reasons are readable", () => {
  const code = (v) => mayAutoMergeVerified(good({ verification: v })).codes;
  assert.deepEqual(code({ state: "none" }), ["no_verification"]);
  assert.deepEqual(code({ state: "stale" }), ["stale_verification"]);
  assert.deepEqual(code({ state: "failed", kinds: ["tests"], head_sha: SHA, author: "octo" }), ["verification_failed"]);
  assert.match(mayAutoMergeVerified(good({ verification: { state: "none" } })).reasons[0], /claudevin:verified/);
});

test("risk: high never merges, even with a valid record and a clean review", () => {
  const r = mayAutoMergeVerified(good({ risk: { risk: "high", reasons: ["CI or workflow file"] } }));
  assert.equal(r.ok, false);
  assert.deepEqual(r.codes, ["risk_not_medium"]);
});

test("a blocker finding is never forgiven, with or without a record", () => {
  assert.ok(mayAutoMergeVerified(withReview({ blockers: 1, env_majors: 1, majors: 1 })).codes.includes("blocker_finding"));
  assert.ok(mayAutoMergeVerified(withReview({ blockers: 1 })).codes.includes("blocker_finding"));
});

test("Major findings that only say the work could not be built or tested are forgiven, but only against a valid record", () => {
  const review = { majors: 1, env_majors: 1 };
  assert.equal(mayAutoMergeVerified(withReview(review)).ok, true);
  for (const v of [{ state: "none" }, { state: "stale" }, { state: "failed", head_sha: SHA, kinds: ["device"], author: "octo" }]) {
    const r = mayAutoMergeVerified(good({ review: { ...good().review, ...review }, verification: v }));
    assert.ok(r.codes.includes("major_finding"), JSON.stringify(v));
  }
});

test("only the environmental Majors are forgiven: a real Major next to one still blocks", () => {
  assert.ok(mayAutoMergeVerified(withReview({ majors: 2, env_majors: 1 })).codes.includes("major_finding"));
  assert.equal(mayAutoMergeVerified(withReview({ majors: 2, env_majors: 2 })).ok, true);
  assert.ok(mayAutoMergeVerified(withReview({ majors: 1, env_majors: 0 })).codes.includes("major_finding"));
  assert.ok(mayAutoMergeVerified(withReview({ majors: 1, env_majors: undefined })).codes.includes("major_finding"));
  assert.ok(mayAutoMergeVerified(withReview({ majors: 1, env_majors: "1" })).codes.includes("major_finding"));
  assert.ok(mayAutoMergeVerified(withReview({ majors: 1, env_majors: -1 })).codes.includes("major_finding"));
  // More forgiven than declared must not go negative and hide anything: majors 1, env 5 forgives one.
  assert.equal(mayAutoMergeVerified(withReview({ majors: 1, env_majors: 5 })).ok, true);
});

test("require_reviewer_clean=false does not relax the verified rung", () => {
  const c = { ...cfg(), release: { ...cfg().release, require_reviewer_clean: false } };
  const r = mayAutoMergeVerified(good({ repoCfg: c, review: { ...good().review, majors: 2, model_ok: false } }));
  assert.ok(r.codes.includes("major_finding") && r.codes.includes("review_incomplete"));
});

test("checks: none at all is fine (the record is the evidence), skipped and neutral pass, failing and pending do not", () => {
  assert.equal(mayAutoMergeVerified(good({ checks: [] })).ok, true);
  assert.equal(mayAutoMergeVerified(good({ checks: [{ name: "a", state: "skipped" }, { name: "b", state: "neutral" }, { name: "c", state: "success" }] })).ok, true);
  assert.deepEqual(mayAutoMergeVerified(good({ checks: [{ name: "ci", state: "failure" }, { name: "x", state: "pending" }] })).codes, ["checks_failing", "checks_pending"]);
});

test("the worker's tests marker is optional here, and a recorded failure still blocks", () => {
  assert.equal(mayAutoMergeVerified(good({ testsPassed: null })).ok, true);
  assert.equal(mayAutoMergeVerified(good({ testsPassed: true })).ok, true);
  assert.deepEqual(mayAutoMergeVerified(good({ testsPassed: false })).codes, ["tests_marker_failed"]);
});

test("no scope, size, age or daily cap gate: the verification record and the findings are the evidence", () => {
  const r = mayAutoMergeVerified(good({ pr: { ...good().pr, created_at: "2026-11-01T00:00:00Z" } }));
  assert.equal(r.ok, true);
});

test("mayAutoMergeVerified never throws on garbage and stays blocked", () => {
  for (const input of [undefined, null, {}, { pr: 5 }, { pr: {}, repoCfg: null }, { checks: "x", verification: 3, change: 4 }, { verification: { state: "valid" } }]) {
    const r = mayAutoMergeVerified(input);
    assert.equal(r.ok, false);
    assert.ok(r.codes.length > 0);
  }
});

test("the low rung also runs at the verified level", () => {
  const low = { ...good(), risk: { risk: "low", reasons: [] }, testsPassed: true, checks: [{ name: "ci", state: "success" }] };
  assert.equal(mayAutoMerge(low).ok, true);
});

// ---- config fit

test("verifiedRungProblems: only revert_on_failure is required", () => {
  assert.deepEqual(verifiedRungProblems(cfg()), []);
  assert.deepEqual(verifiedRungProblems({ release: { revert_on_failure: false } }), ["release.revert_on_failure must be true"]);
  assert.deepEqual(verifiedRungProblems({}), ["release.revert_on_failure must be true"]);
  assert.deepEqual(verifiedRungProblems(null), ["release.revert_on_failure must be true"]);
});

// ---- the environmental-finding heuristic on a real review body

function reviewBody(findings) {
  const L = [REVIEW_MARKER, "## Automated review", "", `Reviewed commit: ${SHA}`, "", "### Deterministic checks", "", "- Deny-listed paths: PASS", "- Secret scan of the diff: PASS", "- Diff size: PASS (10 changed lines, limit 150)", "", "### Model review", "", "Summary.", "", "Tests (as stated in the PR, not run by the reviewer): passing"];
  for (const [sev, items] of Object.entries(findings)) {
    L.push("", `#### ${sev} (${items.length})`, "");
    for (const t of items) L.push(`- ${t}`);
  }
  return L.join("\n");
}
const pick = (body) => pickHarnessReview([{ body, commit_id: SHA, user: { login: "octo" }, submitted_at: "2026-12-11T09:00:00Z" }], { allowedActors: ALLOWED, headSha: SHA });

test("unverifiableMajorCount counts only Major bullets that only say nothing was built or tested", () => {
  const env = "Nothing was compiled or tested in this review, the Gradle build could not be run.";
  const real = "`Foo.kt`: the new cache is never invalidated, so stale data is shown after sign-out.";
  assert.equal(pick(reviewBody({ Major: [env] })).env_majors, 1);
  assert.equal(pick(reviewBody({ Major: [env, real] })).env_majors, 1);
  assert.equal(pick(reviewBody({ Major: [real] })).env_majors, 0);
  assert.equal(pick(reviewBody({})).env_majors, 0);
  // A Blocker bullet is never counted as an environmental Major.
  assert.equal(pick(reviewBody({ Blocker: [env] })).env_majors, 0);
  assert.equal(pick(reviewBody({ Blocker: [env], Major: [real] })).env_majors, 0);
});

test("unverifiableMajorCount is stricter than the router heuristic: long bullets and unmatched counts never count", () => {
  const env = "Nothing was compiled or tested in this review.";
  const long = `${env} ${"Also the retry loop in sync() can spin forever when the server returns 429. ".repeat(8)}`;
  assert.ok(long.length > 400);
  assert.equal(unverifiableMajorCount(reviewBody({ Major: [long] }), 1), 0);
  // The heading says 2 but only one bullet could be read: the count cannot be trusted.
  assert.equal(unverifiableMajorCount(reviewBody({ Major: [env] }), 2), 0);
  assert.equal(unverifiableMajorCount("", 0), 0);
  assert.equal(unverifiableMajorCount(null, 1), 0);
});

test("an environmental Major from a real review body flows through to a merge verdict", () => {
  const env = "Nothing was compiled, built or tested here; the Android toolchain is not available to the reviewer.";
  const review = pick(reviewBody({ Major: [env] }));
  assert.equal(review.majors, 1);
  assert.equal(review.env_majors, 1);
  assert.equal(mayAutoMergeVerified(good({ review })).ok, true);
  assert.ok(mayAutoMergeVerified(good({ review, verification: { state: "stale" } })).codes.includes("major_finding"));
});


// ---- build_settled: Major findings a successful build answers

const LISTEN_AI_214 =
  "`android/app/src/main/java/com/listenai/ui/playback/PlayerScreen.kt`: Nobody has compiled this. The diff assumes `QueueManager.contains(id)` and `QueueManager.addToQueue(article)` exist with these exact signatures. It also assumes `currentArticle` is non-null in this scope and has the type `addToQueue` expects. Run `./gradlew :app:compileDebugKotlin` and check QueueManager's API before merging.";
const BUILT = { ...VALID, build_settled: true };

test("isBuildSettledFinding: the real ListenAI#214 finding qualifies; the old class misses it (\"Nobody\" is not in its patterns)", () => {
  assert.equal(isBuildSettledFinding(LISTEN_AI_214), true);
  assert.equal(unverifiableMajorCount(reviewBody({ Major: [LISTEN_AI_214] }), 1), 0, "the old class does not take it");
  assert.equal(buildSettledMajorCount(reviewBody({ Major: [LISTEN_AI_214] }), 1), 1);
  assert.equal(pick(reviewBody({ Major: [LISTEN_AI_214] })).build_majors, 1);
  assert.equal(pick(reviewBody({ Major: [LISTEN_AI_214] })).env_majors, 0);
});

test("isBuildSettledFinding: shorter and plainer forms of the same point qualify", () => {
  for (const t of [
    "This was never compiled and assumes `Foo.bar(x)` exists with that signature. Run ./gradlew compileDebugKotlin.",
    "The diff assumes the `Repo.load()` method exists and returns a `List<Item>`. Check the API before merging.",
    "Not compiled: it assumes `Config.timeout` is a nullable property of type Long. Verify the type compiles.",
    "I could not confirm that `Player.seekTo(ms)` exists. The change assumes this signature.",
  ]) assert.equal(isBuildSettledFinding(t), true, t);
});

test("isBuildSettledFinding: any claim about behaviour keeps the finding blocking", () => {
  for (const extra of [
    "It will crash on rotation.",
    "The new coroutine can leak the player.",
    "There is a race between the seek and the load.",
    "This returns the wrong result when the queue is empty.",
    "It also weakens security.",
    "It needs a new permission.",
    "A failed write means data loss.",
    "The query is open to injection.",
    "It logs the auth token.",
    "It exposes a secret.",
    "It will delete the user's files.",
    "It overwrites the saved position.",
    "A NullPointerException is possible.",
    "It would throw at runtime.",
    "An unexpected exception may be thrown.",
    "The cache goes stale.",
    "It uses a deprecated thing on the main thread.",
  ]) {
    assert.equal(isBuildSettledFinding(`${LISTEN_AI_214} ${extra}`), false, extra);
    assert.equal(isBuildSettledFinding(`Nobody has compiled this and it assumes \`A.b()\` exists. ${extra}`), false, extra);
  }
});

test("isBuildSettledFinding: every sentence must be about the build, not just one of them", () => {
  // No behaviour word, but the second sentence is a real defect claim that a build does not settle.
  assert.equal(isBuildSettledFinding("Nobody has compiled this. The new cache is never invalidated after sign-out."), false);
  assert.equal(isBuildSettledFinding("Nobody has compiled this. The retry logic looks too aggressive."), false);
  // Only instructions, no no-build or assumption statement: nothing says why.
  assert.equal(isBuildSettledFinding("Run ./gradlew compileDebugKotlin before merging."), false);
  // "assumes" without an API/type word is a behaviour assumption.
  assert.equal(isBuildSettledFinding("Nobody has compiled this. It assumes the server answers within a second."), false);
  // Nothing about the build at all.
  assert.equal(isBuildSettledFinding("`Foo.kt`: the title is not trimmed."), false);
  assert.equal(isBuildSettledFinding(""), false);
  assert.equal(isBuildSettledFinding(null), false);
});

test("isBuildSettledFinding: has its own length cap (1000), not the old 400", () => {
  const base = "Nobody has compiled this. The diff assumes `Foo.bar(x)` exists with that signature.";
  const padded = (n) => `${base} ${"Check that `Foo.bar(x)` exists with this exact signature. ".repeat(n)}`;
  const ok = padded(8);
  assert.ok(ok.length > 400 && ok.length <= 1000, String(ok.length));
  assert.equal(isBuildSettledFinding(ok), true);
  assert.equal(isBuildSettledFinding(padded(30)), false);
});

test("buildSettledMajorCount: counts a class-two Major once, never double counts class one, never counts Blockers, needs matched bullets", () => {
  const env = "Nothing was compiled or tested in this review, the Gradle build could not be run.";
  const real = "`Foo.kt`: the new cache is never invalidated, so stale data is shown after sign-out.";
  assert.equal(buildSettledMajorCount(reviewBody({ Major: [env] }), 1), 0, "short env finding belongs to the first class");
  assert.equal(buildSettledMajorCount(reviewBody({ Major: [env, LISTEN_AI_214] }), 2), 1);
  assert.equal(unverifiableMajorCount(reviewBody({ Major: [env, LISTEN_AI_214] }), 2), 1);
  assert.equal(buildSettledMajorCount(reviewBody({ Major: [LISTEN_AI_214, real] }), 2), 1);
  assert.equal(buildSettledMajorCount(reviewBody({ Blocker: [LISTEN_AI_214] }), 0), 0);
  assert.equal(buildSettledMajorCount(reviewBody({ Blocker: [LISTEN_AI_214], Major: [real] }), 1), 0);
  assert.equal(buildSettledMajorCount(reviewBody({ Major: [LISTEN_AI_214] }), 2), 0, "declared count does not match the bullets");
  assert.equal(buildSettledMajorCount("", 0), 0);
});

test("pickVerification: build_settled needs the sentence on its own line of a passing device record, or a passing tests record", () => {
  const opts = { allowedActors: ALLOWED, headSha: SHA };
  const dev = (text, at) => comment(`${record()}\n${text}`, "octo", at);
  assert.equal(pickVerification([dev(`Pixel 8: ok\n${BUILD_SETTLED_RECORD_LINE}`)], opts).build_settled, true);
  assert.equal(pickVerification([dev(`${BUILD_SETTLED_RECORD_LINE}`)], opts).build_settled, true);
  assert.equal(pickVerification([comment(`${record()}\r\nPixel 8\r\n${BUILD_SETTLED_RECORD_LINE}\r\n`)], opts).build_settled, true);
  assert.equal(pickVerification([comment(record())], opts).build_settled, false, "a device record without the sentence keeps today's behaviour");
  assert.equal(pickVerification([dev("Pixel 8: ok")], opts).build_settled, false);
  assert.equal(pickVerification([dev(`Not true: ${BUILD_SETTLED_RECORD_LINE}`)], opts).build_settled, false, "must be a whole line");
  assert.equal(pickVerification([dev(`${BUILD_SETTLED_RECORD_LINE} Not.`)], opts).build_settled, false);
  assert.equal(pickVerification([dev(`built with assembleDebug at this sha.`)], opts).build_settled, false, "exact text");
  // The marker line itself is not the place for it: only lines after the marker count, and a quoted sentence before it is not a record at all.
  assert.equal(pickVerification([comment(`${BUILD_SETTLED_RECORD_LINE}\n${record()}`)], opts).state, "none");
  // kind=tests counts without the sentence.
  assert.equal(pickVerification([comment(record(SHA, "tests", "pass"))], opts).build_settled, true);
  // Failed, stale, untrusted, other-sha records never settle a build.
  assert.equal(pickVerification([comment(`${record(SHA, "device", "fail")}\n${BUILD_SETTLED_RECORD_LINE}`)], opts).build_settled, false);
  assert.equal(pickVerification([comment(`${record(SHA, "device", "pass")}\n${BUILD_SETTLED_RECORD_LINE}`, "stranger")], opts).build_settled, false);
  assert.equal(pickVerification([comment(`${record(OTHER)}\n${BUILD_SETTLED_RECORD_LINE}`)], opts).build_settled, false);
  // A later device pass without the sentence replaces an earlier one with it (newest of the kind decides).
  const first = dev(BUILD_SETTLED_RECORD_LINE, "2026-12-11T10:00:00Z");
  const later = dev("rerun, ok", "2026-12-11T11:00:00Z");
  assert.equal(pickVerification([first, later], opts).build_settled, false);
  assert.equal(pickVerification([later, first], opts).build_settled, false);
  // A failed tests record fails the whole verification, whatever the device record says.
  const failedTests = comment(record(SHA, "tests", "fail"), "octo", "2026-12-11T12:00:00Z");
  assert.equal(pickVerification([dev(BUILD_SETTLED_RECORD_LINE, "2026-12-11T10:00:00Z"), failedTests], opts).build_settled, false);
});

test("build_settled Majors are forgiven only with a valid record that states the build succeeded", () => {
  const review = { majors: 1, env_majors: 0, build_majors: 1 };
  const r = mayAutoMergeVerified(good({ review: { ...good().review, ...review }, verification: BUILT }));
  assert.equal(r.ok, true);
  assert.deepEqual(r.forgiven, { unverifiable: 0, build_settled: 1 });
  // A valid record without the build statement: today's behaviour, and the reason says why.
  const noSentence = mayAutoMergeVerified(good({ review: { ...good().review, ...review }, verification: VALID }));
  assert.ok(noSentence.codes.includes("major_finding"));
  assert.match(noSentence.reasons.join("\n"), /does not state the build succeeded/);
  assert.match(noSentence.reasons.join("\n"), /Built with assembleDebug at this sha\./);
  assert.deepEqual(noSentence.forgiven, { unverifiable: 0, build_settled: 0 });
  for (const v of [{ state: "none" }, { state: "stale" }, { state: "failed", head_sha: SHA, kinds: ["device"], author: "octo", build_settled: false }, { ...BUILT, state: "failed" }]) {
    const x = mayAutoMergeVerified(good({ review: { ...good().review, ...review }, verification: v }));
    assert.ok(x.codes.includes("major_finding"), JSON.stringify(v));
  }
  // build_settled must be exactly true (no truthy strings).
  assert.ok(mayAutoMergeVerified(good({ review: { ...good().review, ...review }, verification: { ...VALID, build_settled: "yes" } })).codes.includes("major_finding"));
});

test("build_settled: counts must be real integers, a real Major next to one still blocks, never more than declared is forgiven", () => {
  const withB = (patch) => good({ review: { ...good().review, ...patch }, verification: BUILT });
  assert.ok(mayAutoMergeVerified(withB({ majors: 1, build_majors: 0 })).codes.includes("major_finding"));
  assert.ok(mayAutoMergeVerified(withB({ majors: 1, build_majors: undefined })).codes.includes("major_finding"));
  assert.ok(mayAutoMergeVerified(withB({ majors: 1, build_majors: "1" })).codes.includes("major_finding"));
  assert.ok(mayAutoMergeVerified(withB({ majors: 1, build_majors: -1 })).codes.includes("major_finding"));
  assert.ok(mayAutoMergeVerified(withB({ majors: 2, build_majors: 1 })).codes.includes("major_finding"));
  assert.ok(mayAutoMergeVerified(withB({ majors: 2, env_majors: 1, build_majors: 0 })).codes.includes("major_finding"));
  assert.equal(mayAutoMergeVerified(withB({ majors: 2, env_majors: 1, build_majors: 1 })).ok, true);
  assert.deepEqual(mayAutoMergeVerified(withB({ majors: 2, env_majors: 1, build_majors: 1 })).forgiven, { unverifiable: 1, build_settled: 1 });
  // Over-claiming cannot hide a Major: majors 2, env 2, build 2 forgives two in total.
  assert.deepEqual(mayAutoMergeVerified(withB({ majors: 2, env_majors: 2, build_majors: 2 })).forgiven, { unverifiable: 2, build_settled: 0 });
  assert.deepEqual(mayAutoMergeVerified(withB({ majors: 1, env_majors: 0, build_majors: 5 })).forgiven, { unverifiable: 0, build_settled: 1 });
  // A Blocker is never forgiven by either class.
  assert.ok(mayAutoMergeVerified(withB({ blockers: 1, majors: 1, build_majors: 1 })).codes.includes("blocker_finding"));
});

test("build_settled does not relax any other gate", () => {
  const review = { ...good().review, majors: 1, build_majors: 1 };
  const base = { review, verification: BUILT };
  const codes = (over) => mayAutoMergeVerified(good({ ...base, ...over })).codes;
  assert.deepEqual(codes({}), []);
  assert.deepEqual(codes({ review: { ...review, deterministic_ok: false } }), ["review_checks_failed"]);
  assert.deepEqual(codes({ review: { ...review, tests_ok: false } }), ["tests_failed"]);
  assert.deepEqual(codes({ checks: [{ name: "ci", state: "failure" }] }), ["checks_failing"]);
  assert.deepEqual(codes({ checks: [{ name: "ci", state: "pending" }] }), ["checks_pending"]);
  assert.deepEqual(codes({ change: { category: "restricted_change", reasons: [] } }), ["owner_category"]);
  assert.deepEqual(codes({ breaker: true }), ["breaker_tripped"]);
  assert.deepEqual(codes({ risk: { risk: "high", reasons: [] } }), ["risk_not_medium"]);
  assert.deepEqual(codes({ repoCfg: { ...cfg(), release: { revert_on_failure: false } } }), ["revert_disabled"]);
  assert.ok(codes({ pr: { ...good().pr, mergeable: false } }).includes("not_mergeable"));
});

test("the other rungs never read build_majors", () => {
  const review = { ...good().review, majors: 1, build_majors: 1, env_majors: 1 };
  const low = mayAutoMerge({ ...good({ review, verification: BUILT }), repoCfg: { ...cfg(), autonomy: "auto_merge_low_risk" }, risk: { risk: "low", reasons: [] } });
  assert.ok(low.codes.includes("major_finding"));
  assert.equal("forgiven" in low, false);
});

// ---- compile doubts in plain wording (owner, 2026-12-15: let a passing phone build settle compile doubts)

const AI_TRANSLATE_28 =
  "`android/app/src/main/java/com/kreativekoala/sayitai/ui/screens/text/TextTranslateScreen.kt`: Both files now use `Icons.Outlined.Share`, but the diff adds no `import androidx.compose.material.icons.outlined.Share`. Unless these files already have a wildcard `icons.outlined.*` import, neither will compile. The agent could not run Gradle, so check the imports or run `./gradlew :app:assembleDebug` before merging. The same applies to HistoryScreen.kt.";
const ELEVATE_30 =
  "`app/src/test/java/com/kreativekoala/elevatecareers/JobShareTextTest.kt`: The test builds `Job(id = \"1\", title = ..., companyName = ..., applyUrl = ...)` without any other arguments. That only compiles if every other `Job` constructor parameter has a default value. `shareText()` also calls `applyUrl.trim()` and `companyName.trim()`, which won't compile if those fields are nullable. The author said nothing was compiled. Run `./gradlew compileDebugKotlin testDebugUnitTest` before merging, and add the missing arguments or null handling if it fails.";

test("isBuildSettledFinding: a missing import, 'neither will compile', 'could not run Gradle' and 'the same applies to' are compile doubts a build settles", () => {
  assert.equal(isBuildSettledFinding(AI_TRANSLATE_28), true);
  assert.equal(isBuildSettledFinding("`app/src/main/A.kt`: `Foo.bar()` only compiles if `Foo` has a public `bar` method. Run ./gradlew assembleDebug."), true);
  assert.equal(isBuildSettledFinding("`app/src/main/A.kt`: The diff uses `Color.Red` but has no import for it, so it won't compile. Same for B.kt."), true);
});

test("isBuildSettledFinding: still blocking for a test source file, a claim about behaviour, or any other kind of sentence", () => {
  assert.equal(isBuildSettledFinding(ELEVATE_30), false, "a test file: assembleDebug does not compile tests");
  assert.equal(isBuildSettledFinding(AI_TRANSLATE_28.replace("src/main", "src/androidTest")), false);
  assert.equal(isBuildSettledFinding("`app/src/main/A.kt`: The diff adds no import for `Share`, so it won't compile. Even if it compiles, the share sheet crashes on an empty list."), false, "behaviour claim");
  assert.equal(isBuildSettledFinding("`app/src/main/A.kt`: The diff adds no import for `Share`, so it won't compile. The button now shares the wrong item."), false, "behaviour claim");
  assert.equal(isBuildSettledFinding("`app/src/main/A.kt`: The diff adds no import for `Share`, so it won't compile. The new screen is also missing its back button."), false, "a sentence that is not a compile doubt");
  assert.equal(isBuildSettledFinding("`app/src/main/A.kt`: The same applies to B.kt."), false, "pointing at more files is not a doubt by itself");
});
