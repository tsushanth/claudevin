// The medium-risk rung (autonomy "auto_merge_tested"): pure-function tests for every gate.
import test from "node:test";
import assert from "node:assert/strict";
import {
  mayAutoMerge,
  mayAutoMergeTested,
  assessTestedScope,
  sensitivePathReasons,
  fileKind,
  hasCounterpartTest,
  parseTestsSha,
  classifyRisk,
  PR_BODY_MARKER,
  TESTS_PASS_MARKER,
  TESTED_POLICY_ID,
} from "./policy.mjs";
import { loadConfig, repoConfig, testedRungProblems } from "../lib/config.mjs";

const SHA = "a".repeat(40);
const OTHER = "b".repeat(40);
const NOW = new Date("2026-12-11T12:00:00Z");

function cfg(patch = {}, tested) {
  const c = loadConfig({
    owner_login: "octo",
    repos: {
      "octo/app": {
        autonomy: "auto_merge_tested",
        test_commands: [["npm", "test"]],
        release: { post_merge_check: [["npm", "test"]], ...(tested ? { tested } : {}) },
        ...patch,
      },
    },
  });
  return repoConfig(c, "octo/app");
}

const file = (filename, additions = 5, deletions = 1, extra = {}) => ({ filename, additions, deletions, status: "modified", ...extra });
const PATCH = "@@ -1,2 +1,6 @@\n+test('x', () => {\n+  assert.equal(add(1, 2), 3);\n+});\n+// more\n";
const GOOD_FILES = [file("lib/math.mjs", 10, 2), file("lib/math.test.mjs", 12, 0, { patch: PATCH })];

function scopeOf(files = GOOD_FILES, over = {}) {
  return assessTestedScope({ files, repoCfg: over.repoCfg || cfg(), expectedFileCount: files.length, ...over });
}

function good(over = {}) {
  const repoCfg = over.repoCfg || cfg();
  const files = over.files || GOOD_FILES;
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
      body: `${PR_BODY_MARKER}\n${TESTS_PASS_MARKER}\n<!-- claudevin:tests-sha=${SHA} -->`,
    },
    review: { head_sha: SHA, commit_id: SHA, author: "octo", model_ok: true, blockers: 0, majors: 0, tests_ok: true, deterministic_ok: true },
    checks: [{ name: "ci", state: "success" }],
    testsPassed: true,
    testedSha: SHA,
    ciPresent: true,
    scope: assessTestedScope({ files, repoCfg, expectedFileCount: files.length }),
    change: { category: null, reasons: [] },
    mediumMergesToday: 0,
    risk: { risk: "medium", reasons: [] },
    breaker: false,
    changesRequested: false,
    now: NOW,
    ...over,
    repoCfg,
  };
}
const withPr = (patch) => good({ pr: { ...good().pr, ...patch } });
const withReview = (patch) => good({ review: { ...good().review, ...patch } });

test("the baseline medium PR passes every gate, and the same input is refused by the low rung", () => {
  const r = mayAutoMergeTested(good());
  assert.deepEqual(r.codes, []);
  assert.equal(r.ok, true);
  assert.equal(mayAutoMerge(good()).ok, false);
  assert.ok(mayAutoMerge(good()).codes.includes("risk_not_low"));
  assert.equal(TESTED_POLICY_ID, "auto_merge_tested/v1");
});

const GATES = [
  ["autonomy draft_only", () => good({ repoCfg: cfg({ autonomy: "draft_only" }) }), "autonomy_not_tested"],
  ["autonomy low rung only", () => good({ repoCfg: cfg({ autonomy: "auto_merge_low_risk" }) }), "autonomy_not_tested"],
  ["breaker tripped", () => good({ breaker: true }), "breaker_tripped"],
  ["fork PR", () => withPr({ head: { sha: SHA, ref: "claude/x", repo: { full_name: "stranger/app" } } }), "fork_pr"],
  ["author not allowed", () => withPr({ user: { login: "stranger" } }), "author_not_allowed"],
  ["wrong branch prefix", () => withPr({ head: { sha: SHA, ref: "feature/x", repo: { full_name: "octo/app" } } }), "branch_prefix"],
  ["revert PR", () => withPr({ head: { sha: SHA, ref: "claude/revert-1-abc", repo: { full_name: "octo/app" } } }), "revert_pr"],
  ["hold label", () => withPr({ labels: [{ name: "hold" }] }), "hold_label"],
  ["closed PR", () => withPr({ state: "closed" }), "pr_not_open"],
  ["merge conflict", () => withPr({ mergeable: false }), "not_mergeable"],
  ["mergeable not computed yet (null)", () => withPr({ mergeable: null }), "not_mergeable"],
  ["recently updated", () => withPr({ updated_at: "2026-12-11T11:55:00Z" }), "recently_updated"],
  ["older than 7 days", () => withPr({ created_at: "2026-12-04T11:59:00Z" }), "pr_too_old"],
  ["created_at missing", () => withPr({ created_at: undefined }), "age_unknown"],
  ["risk low", () => good({ risk: { risk: "low", reasons: [] } }), "risk_not_medium"],
  ["risk high", () => good({ risk: { risk: "high", reasons: [] } }), "risk_not_medium"],
  ["risk missing", () => good({ risk: undefined }), "risk_not_medium"],
  ["no review", () => good({ review: null }), "no_review"],
  ["stale review", () => withReview({ head_sha: OTHER, commit_id: OTHER }), "stale_review"],
  ["model review skipped", () => withReview({ model_ok: false }), "review_incomplete"],
  ["blocker finding", () => withReview({ blockers: 1 }), "blocker_finding"],
  ["major finding", () => withReview({ majors: 1 }), "major_finding"],
  ["blocker count missing", () => withReview({ blockers: undefined }), "blocker_finding"],
  ["major count missing", () => withReview({ majors: null }), "major_finding"],
  ["deterministic check failed", () => withReview({ deterministic_ok: false }), "review_checks_failed"],
  ["deterministic check unknown", () => withReview({ deterministic_ok: undefined }), "review_checks_failed"],
  ["review says tests fail", () => withReview({ tests_ok: false }), "tests_failed"],
  ["worker marker says failing", () => good({ testsPassed: false }), "tests_marker_failed"],
  ["worker marker missing", () => good({ testsPassed: null }), "tests_marker_missing"],
  ["tests ran on another sha", () => good({ testedSha: OTHER }), "tests_not_on_head"],
  ["no tests-sha marker", () => good({ testedSha: null }), "tests_not_on_head"],
  ["checks unreadable", () => good({ checks: null }), "checks_unavailable"],
  ["failing check", () => good({ checks: [{ name: "ci", state: "success" }, { name: "lint", state: "failure" }] }), "checks_failing"],
  ["pending check", () => good({ checks: [{ name: "ci", state: "pending" }] }), "checks_pending"],
  ["skipped check is not success", () => good({ checks: [{ name: "ci", state: "success" }, { name: "e2e", state: "skipped" }] }), "checks_not_success"],
  ["neutral check is not success", () => good({ checks: [{ name: "ci", state: "neutral" }] }), "checks_not_success"],
  ["no checks and the repo has workflows", () => good({ checks: [], ciPresent: true }), "ci_not_reported"],
  ["no checks and CI presence unknown", () => good({ checks: [], ciPresent: null }), "ci_not_reported"],
  ["changes requested", () => good({ changesRequested: true }), "changes_requested"],
  ["owner category (self change)", () => good({ change: { category: "self_change", reasons: [] } }), "owner_category"],
  ["owner category (restricted)", () => good({ change: { category: "restricted_change", reasons: [] } }), "owner_category"],
  ["change not classified", () => good({ change: undefined }), "change_unclassified"],
  ["one medium merge already today", () => good({ mediumMergesToday: 1 }), "daily_cap_reached"],
  ["daily count unknown", () => good({ mediumMergesToday: undefined }), "daily_cap_unknown"],
  ["scope not assessed", () => good({ scope: undefined }), "scope_unknown"],
  ["scope malformed", () => good({ scope: { ok: true } }), "scope_unknown"],
  ["no PR", () => good({ pr: null }), "no_pr"],
];

for (const [name, build, code] of GATES) {
  test(`mayAutoMergeTested gate: ${name} blocks alone`, () => {
    const r = mayAutoMergeTested(build());
    assert.equal(r.ok, false, JSON.stringify(r));
    assert.ok(r.codes.includes(code), `${code} in ${r.codes}`);
    assert.equal(r.reasons.length, r.codes.length);
    if (code !== "no_pr") assert.deepEqual(r.codes.filter((c) => c !== code), [], "only that gate may fire");
  });
}

test("no checks at all passes only when the repo is known to have no CI (the marker plus its sha are then the evidence)", () => {
  assert.equal(mayAutoMergeTested(good({ checks: [], ciPresent: false })).ok, true);
  assert.equal(mayAutoMergeTested(good({ checks: [], ciPresent: false, testsPassed: null })).ok, false);
});

test("require_reviewer_clean=false does not relax the tested rung", () => {
  const c = cfg({ release: { require_reviewer_clean: false, post_merge_check: [["npm", "test"]] } });
  const r = mayAutoMergeTested(good({ repoCfg: c, review: { ...good().review, majors: 2, model_ok: false } }));
  assert.ok(r.codes.includes("major_finding") && r.codes.includes("review_incomplete"));
});

test("the age limit can be tightened but never loosened past 7 days", () => {
  const tight = cfg({}, { max_age_days: 1 });
  assert.ok(mayAutoMergeTested(good({ repoCfg: tight, pr: { ...good().pr, created_at: "2026-12-09T12:00:00Z" } })).codes.includes("pr_too_old"));
  const hand = { ...cfg(), release: { ...cfg().release, tested: { max_age_days: 90 } } };
  assert.ok(mayAutoMergeTested(good({ repoCfg: hand, pr: { ...good().pr, created_at: "2026-12-01T12:00:00Z" } })).codes.includes("pr_too_old"));
});

test("config-fit gates: tests, post-merge run and revert must all be configured", () => {
  const base = cfg();
  const noTests = { ...base, test_commands: [] };
  assert.ok(mayAutoMergeTested(good({ repoCfg: noTests })).codes.includes("no_test_commands"));
  const noPost = { ...base, release: { ...base.release, post_merge_check: [] } };
  assert.ok(mayAutoMergeTested(good({ repoCfg: noPost })).codes.includes("post_merge_check_missing"));
  const otherPost = { ...base, release: { ...base.release, post_merge_check: [["npm", "run", "lint"]] } };
  assert.ok(mayAutoMergeTested(good({ repoCfg: otherPost })).codes.includes("post_merge_check_missing"));
  const noRevert = { ...base, release: { ...base.release, revert_on_failure: false } };
  assert.ok(mayAutoMergeTested(good({ repoCfg: noRevert })).codes.includes("revert_disabled"));
  assert.deepEqual(testedRungProblems(base), []);
});

test("mayAutoMergeTested never throws on garbage and stays blocked", () => {
  for (const input of [undefined, null, {}, { pr: 5 }, { pr: {}, repoCfg: null }, { checks: "x", scope: 3, change: 4 }]) {
    const r = mayAutoMergeTested(input);
    assert.equal(r.ok, false);
    assert.ok(r.codes.length > 0);
  }
});

test("the low rung also runs at the tested level, and ignores the tested-only inputs", () => {
  const low = good({ repoCfg: cfg(), risk: { risk: "low", reasons: [] } });
  assert.equal(mayAutoMerge(low).ok, true);
});

// ---- scope

test("scope: a small source change with its own test passes, via test_changes", () => {
  const s = scopeOf();
  assert.deepEqual(s.codes, []);
  assert.equal(s.stats.via, "test_changes");
  assert.equal(s.stats.source_files, 1);
});

test("scope: size caps (lines and files) and their configuration", () => {
  const big = [file("lib/math.mjs", 100, 21), file("lib/math.test.mjs", 40, 0, { patch: PATCH })];
  assert.ok(scopeOf(big).codes.includes("diff_too_large"));
  assert.ok(!scopeOf(big, { repoCfg: cfg({}, { max_changed_lines: 400 }) }).codes.includes("diff_too_large"));
  const many = [file("lib/a.mjs", 1, 0), file("lib/b.mjs", 1, 0), file("lib/c.mjs", 1, 0), file("lib/a.test.mjs", 5, 0, { patch: PATCH }), file("lib/b.test.mjs", 5, 0, { patch: PATCH }), file("lib/c.test.mjs", 5, 0, { patch: PATCH })];
  assert.ok(scopeOf(many).codes.includes("too_many_files"));
  assert.ok(!scopeOf(many, { repoCfg: cfg({}, { max_files: 6 }) }).codes.includes("too_many_files"));
});

test("scope fails closed on an unknown or incomplete file list", () => {
  assert.ok(scopeOf([]).codes.includes("no_files"));
  assert.ok(assessTestedScope({ files: GOOD_FILES, repoCfg: cfg(), expectedFileCount: 5 }).codes.includes("file_list_incomplete"));
  assert.ok(assessTestedScope({ files: GOOD_FILES, repoCfg: cfg() }).codes.includes("file_list_incomplete"), "unknown expected count");
  assert.ok(assessTestedScope({ files: GOOD_FILES, repoCfg: cfg(), expectedFileCount: "2" }).codes.includes("file_list_incomplete"));
  assert.ok(assessTestedScope({ files: [{ additions: 1, deletions: 0 }, ...GOOD_FILES], repoCfg: cfg(), expectedFileCount: 3 }).codes.includes("file_list_incomplete"), "entry without a name");
  const noCounts = [{ filename: "lib/math.mjs" }, GOOD_FILES[1]];
  assert.ok(scopeOf(noCounts).codes.includes("file_list_incomplete"), "entry without line counts");
  assert.ok(scopeOf([{ filename: "lib/math.mjs", additions: "5", deletions: 1 }, GOOD_FILES[1]]).codes.includes("file_list_incomplete"));
  assert.equal(assessTestedScope({}).ok, false);
  assert.equal(assessTestedScope().ok, false);
  assert.equal(assessTestedScope({ files: "nope", repoCfg: cfg(), expectedFileCount: 1 }).ok, false);
});

test("scope: every sensitive path class is refused, by either name of a rename", () => {
  const sensitive = [
    "package.json", "package-lock.json", "yarn.lock", "go.mod", ".github/workflows/ci.yml", ".gitlab-ci.yml", "db/migrations/001.sql", "schema.sql",
    "src/auth/login.mjs", "src/AuthService.kt", "lib/oauth.mjs", "config/secrets.mjs", "src/credentials.mjs", "server.pem",
    "lib/billing.mjs", "lib/PaymentSheet.kt", "src/paywall/Screen.tsx", "lib/subscriptions.mjs", "lib/stripe-client.mjs", "lib/revenuecat.mjs", "src/InAppPurchase.swift",
    "lib/analytics.mjs", "src/Telemetry.kt", "lib/posthog.mjs", "lib/gaugemint.js", "lib/tracking.mjs",
    "lib/privacy.mjs", "src/ConsentBanner.tsx", "lib/gdpr.mjs", "docs/privacy-policy.md", "src/cookies.js", "legal/terms.md",
    "fastlane/Fastfile", "fastlane/metadata/en-US/description.txt", "store/listing.json", "scripts/release.sh", "deploy.sh", "Dockerfile", "fly.toml", "wrangler.toml", "Makefile",
    "app/src/main/AndroidManifest.xml", "ios/App/Info.plist", "app/build.gradle.kts", "ios/App.xcodeproj/project.pbxproj",
    ".env.production", ".eslintrc.json", "dist/app.min.js", "node_modules/x/index.js", "vendor/lib.js", "assets/app.min.js",
    "lib/permissions.mjs", "CODEOWNERS", "../outside.mjs",
  ];
  for (const p of sensitive) {
    const s = scopeOf([file(p, 3, 1), ...GOOD_FILES]);
    assert.ok(s.codes.includes("sensitive_path"), `${JSON.stringify(p)} must be refused: ${s.codes}`);
  }
  const rename = file("lib/moved.mjs", 0, 0, { status: "renamed", previous_filename: ".github/workflows/x.yml" });
  assert.ok(scopeOf([rename, ...GOOD_FILES]).codes.includes("sensitive_path"));
  const toBilling = file("lib/ok.mjs", 0, 0, { status: "renamed", previous_filename: "lib/billing/old.mjs" });
  assert.ok(scopeOf([toBilling, ...GOOD_FILES]).codes.includes("sensitive_path"));
});

test("scope: ordinary paths are not flagged (no false alarms on authors, administration, tokens-as-words)", () => {
  for (const p of ["lib/authors.mjs", "lib/admin.js", "src/parser.mjs", "lib/math.mjs", "src/Retry.kt", "docs/guide.md", "lib/ids.mjs"]) {
    assert.deepEqual(sensitivePathReasons(p), [], p);
  }
  assert.ok(sensitivePathReasons("lib/x.mjs", ["lib/"]).includes("deny-listed path"), "a repo deny path is honoured");
});

test("scope: deny_paths from the repo config are honoured", () => {
  const c = cfg({ deny_paths: ["lib/"] });
  assert.ok(assessTestedScope({ files: GOOD_FILES, repoCfg: c, expectedFileCount: 2 }).codes.includes("sensitive_path"));
});

test("scope: evidence of tests. No tests, tiny tests, unmatched tests, non-assertion tests all fail", () => {
  assert.ok(scopeOf([file("lib/math.mjs", 10, 2)]).codes.includes("diff_without_tests"), "source only");
  assert.ok(scopeOf([file("lib/math.mjs", 10, 2), file("lib/math.test.mjs", 2, 0, { patch: PATCH })]).codes.includes("diff_without_tests"), "fewer than 3 test lines");
  assert.ok(scopeOf([file("lib/math.mjs", 80, 2), file("lib/math.test.mjs", 5, 0, { patch: PATCH })]).codes.includes("diff_without_tests"), "tests below a quarter of the source change");
  assert.ok(scopeOf([file("lib/math.mjs", 10, 2), file("lib/other.test.mjs", 12, 0, { patch: PATCH })]).codes.includes("diff_without_tests"), "test for another module");
  assert.ok(scopeOf([file("lib/math.mjs", 10, 2), file("lib/math.test.mjs", 12, 0, { patch: "+// a\n+// b\n+// c\n" })]).codes.includes("diff_without_tests"), "no assertion");
  assert.ok(scopeOf([file("lib/math.mjs", 10, 2), file("lib/math.test.mjs", 12, 0)]).codes.includes("diff_without_tests"), "patch missing (large or binary)");
  assert.ok(scopeOf([file("lib/math.mjs", 10, 2), file("test/helpers.mjs", 12, 0, { patch: PATCH })]).codes.includes("diff_without_tests"), "test support files are not tests");
  assert.ok(scopeOf([file("lib/math.mjs", 10, 2), file("lib/math.test.mjs", 12, 0, { patch: PATCH, status: "removed" })]).codes.includes("tests_weakened"));
  const two = [file("lib/math.mjs", 5, 0), file("lib/other.mjs", 5, 0), file("lib/math.test.mjs", 12, 0, { patch: PATCH })];
  assert.ok(scopeOf(two).codes.includes("diff_without_tests"), "every changed source file needs its own test change");
  const nonCode = [file("lib/math.mjs", 5, 0), file("lib/style.css", 2, 0), file("lib/math.test.mjs", 12, 0, { patch: PATCH })];
  assert.ok(scopeOf(nonCode).codes.includes("diff_without_tests"), "a non-code source file cannot be evidenced by name");
});

test("scope: weakening tests is refused", () => {
  const deleted = [file("lib/math.mjs", 10, 2), file("lib/math.test.mjs", 0, 30, { status: "removed" })];
  assert.ok(scopeOf(deleted).codes.includes("tests_weakened"));
  const shrunk = [file("lib/math.mjs", 10, 2), file("lib/math.test.mjs", 12, 20, { patch: PATCH })];
  assert.ok(scopeOf(shrunk).codes.includes("tests_weakened"));
  for (const bad of ["+it.skip('x', () => {})", "+test.only('x', () => {})", "+xit('x')", "+@Ignore", "+  @pytest.mark.skip", "+describe.todo('x')"]) {
    const files = [file("lib/math.mjs", 10, 2), file("lib/math.test.mjs", 12, 0, { patch: `${PATCH}${bad}\n` })];
    assert.ok(scopeOf(files).codes.includes("tests_disabled"), bad);
  }
});

test("scope: a PR without any source file has nothing to judge", () => {
  const s = scopeOf([file("lib/math.test.mjs", 12, 0, { patch: PATCH })]);
  assert.ok(s.codes.includes("no_source_change"));
});

test("scope: counterpart coverage is opt-in, needs the repo tree, and is by name", () => {
  const src = [file("lib/math.mjs", 10, 2)];
  const tree = ["lib/math.mjs", "lib/math.test.mjs", "lib/other.mjs"];
  const on = cfg({}, { counterpart_coverage: true });
  assert.ok(assessTestedScope({ files: src, repoCfg: cfg(), expectedFileCount: 1, tree }).codes.includes("diff_without_tests"), "off by default");
  const yes = assessTestedScope({ files: src, repoCfg: on, expectedFileCount: 1, tree });
  assert.deepEqual(yes.codes, []);
  assert.equal(yes.stats.via, "counterpart");
  assert.ok(assessTestedScope({ files: src, repoCfg: on, expectedFileCount: 1, tree: null }).codes.includes("diff_without_tests"), "unknown tree fails closed");
  assert.ok(assessTestedScope({ files: [file("lib/other.mjs", 3, 1)], repoCfg: on, expectedFileCount: 1, tree: ["lib/other.mjs"] }).codes.includes("diff_without_tests"));
  // Counterpart coverage never excuses a sensitive path, a size breach or weakened tests.
  const sens = assessTestedScope({ files: [file("lib/billing.mjs", 3, 1)], repoCfg: on, expectedFileCount: 1, tree: ["lib/billing.test.mjs"] });
  assert.ok(sens.codes.includes("sensitive_path"));
  const weak = assessTestedScope({ files: [...src, file("lib/math.test.mjs", 0, 9, { patch: "" })], repoCfg: on, expectedFileCount: 2, tree });
  assert.ok(weak.codes.includes("tests_weakened"));
});

test("counterpart matching: same directory, adjacent test dir, top-level test dir (non-generic names only)", () => {
  assert.equal(hasCounterpartTest("lib/a.mjs", ["lib/a.test.mjs"]), true);
  assert.equal(hasCounterpartTest("lib/a.mjs", ["lib/__tests__/a.test.mjs"]), true);
  assert.equal(hasCounterpartTest("lib/a.mjs", ["lib/test/a.spec.mjs"]), true);
  assert.equal(hasCounterpartTest("lib/a.py", ["tests/test_a.py"]), true);
  assert.equal(hasCounterpartTest("lib/index.mjs", ["tests/index.test.mjs"]), false, "generic name in a faraway dir");
  assert.equal(hasCounterpartTest("lib/index.mjs", ["lib/index.test.mjs"]), true);
  assert.equal(hasCounterpartTest("lib/a.mjs", ["other/a.test.mjs"]), false);
  assert.equal(hasCounterpartTest("lib/a.json", ["lib/a.test.mjs"]), false, "not a code file");
  assert.equal(hasCounterpartTest("lib/a.mjs", ["lib/a.mjs"]), false, "a source file is not its own test");
  assert.equal(hasCounterpartTest("app/Foo.kt", ["app/FooTest.kt"]), true);
});

test("fileKind", () => {
  assert.equal(fileKind("lib/a.test.mjs"), "test_case");
  assert.equal(fileKind("lib/a.spec.ts"), "test_case");
  assert.equal(fileKind("tests/test_a.py"), "test_case");
  assert.equal(fileKind("pkg/a_test.go"), "test_case");
  assert.equal(fileKind("app/FooTest.kt"), "test_case");
  assert.equal(fileKind("test/helpers.mjs"), "test_support");
  assert.equal(fileKind("docs/x.png"), "doc");
  assert.equal(fileKind("README.md"), "doc");
  assert.equal(fileKind("lib/a.mjs"), "source");
});

test("classifyRisk still says medium for what the rung is built for (and high stays high)", () => {
  assert.equal(classifyRisk({ files: GOOD_FILES, repoCfg: cfg(), expectedFileCount: 2 }).risk, "medium");
  assert.equal(classifyRisk({ files: [file(".github/workflows/x.yml")], repoCfg: cfg() }).risk, "high");
});

// ---- the worker's sha marker

test("parseTestsSha: only the trusted header counts, malformed or conflicting values are ignored", () => {
  const h = `${PR_BODY_MARKER}\n${TESTS_PASS_MARKER}\n<!-- claudevin:tests-sha=${SHA.toUpperCase()} -->\nText`;
  assert.equal(parseTestsSha(h), SHA);
  assert.equal(parseTestsSha(`${PR_BODY_MARKER}\n${TESTS_PASS_MARKER}`), null);
  assert.equal(parseTestsSha(`${PR_BODY_MARKER}\n## Summary\n<!-- claudevin:tests-sha=${SHA} -->`), null, "below the first heading");
  assert.equal(parseTestsSha(`<!-- claudevin:tests-sha=${SHA} -->`), null, "no PR marker first");
  assert.equal(parseTestsSha(`${PR_BODY_MARKER}\n<!-- claudevin:tests-sha=abc -->`), null, "short sha");
  assert.equal(parseTestsSha(`${PR_BODY_MARKER}\n<!-- claudevin:tests-sha=${SHA} -->\n<!-- claudevin:tests-sha=${OTHER} -->`), null, "two different shas");
  assert.equal(parseTestsSha(undefined), null);
});

test("config: tested knobs have defaults, ceilings and reject unknown keys", () => {
  const load = (tested) => loadConfig({ owner_login: "o", repos: { "o/a": { release: { tested } } } }).repos["o/a"].release.tested;
  assert.deepEqual(load(undefined), { max_changed_lines: 120, max_files: 5, max_age_days: 7, counterpart_coverage: false });
  assert.deepEqual(load({ max_files: 3, counterpart_coverage: true }), { max_changed_lines: 120, max_files: 3, max_age_days: 7, counterpart_coverage: true });
  for (const bad of [{ max_changed_lines: 0 }, { max_changed_lines: 401 }, { max_files: 21 }, { max_age_days: 8 }, { max_age_days: 0 }, { counterpart_coverage: "yes" }, { surprise: 1 }, []]) {
    assert.throws(() => load(bad), /tested/, JSON.stringify(bad));
  }
});

test("config: auto_merge_tested is only accepted when the repo can test, re-test after merge and revert", () => {
  const load = (repo) => loadConfig({ owner_login: "o", repos: { "o/a": { autonomy: "auto_merge_tested", ...repo } } });
  assert.throws(() => load({}), /test_commands is empty/);
  assert.throws(() => load({ test_commands: [["npm", "test"]] }), /post_merge_check is empty/);
  assert.throws(() => load({ test_commands: [["npm", "test"]], release: { post_merge_check: [["npm", "run", "lint"]] } }), /must include every test_commands/);
  assert.throws(() => load({ test_commands: [["npm", "test"]], release: { post_merge_check: [["npm", "test"]], revert_on_failure: false } }), /revert_on_failure/);
  assert.equal(load({ test_commands: [["npm", "test"]], release: { post_merge_check: [["npm", "ci"], ["npm", "test"]] } }).repos["o/a"].autonomy, "auto_merge_tested");
  // A repo that stays draft_only or low-risk is not asked for any of this.
  assert.equal(loadConfig({ owner_login: "o", repos: { "o/a": { autonomy: "auto_merge_low_risk" } } }).repos["o/a"].autonomy, "auto_merge_low_risk");
});
