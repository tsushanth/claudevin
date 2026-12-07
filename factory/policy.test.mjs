import test from "node:test";
import assert from "node:assert/strict";
import {
  classifyRisk,
  mayAutoMerge,
  normalizeChecks,
  parseReviewBody,
  parseTestsMarker,
  pickHarnessReview,
  hasChangesRequested,
  PR_BODY_MARKER,
  TESTS_PASS_MARKER,
  REVIEW_MARKER,
} from "./policy.mjs";
import { loadConfig, repoConfig } from "../lib/config.mjs";

const SHA = "a".repeat(40);
const NOW = new Date("2026-12-07T12:00:00Z");

function cfg(patch = {}, release = {}) {
  const c = loadConfig({
    owner_login: "octo",
    repos: { "octo/app": { autonomy: "auto_merge_low_risk", release, ...patch } },
  });
  return repoConfig(c, "octo/app");
}

const file = (filename, additions = 5, deletions = 1, extra = {}) => ({ filename, additions, deletions, status: "modified", ...extra });

test("classifyRisk: docs and tests only is low", () => {
  const r = classifyRisk({ files: [file("docs/guide.md"), file("lib/x.test.mjs"), file("test/helpers.mjs"), file("README.md")], repoCfg: cfg() });
  assert.equal(r.risk, "low");
});

test("classifyRisk: source files are medium", () => {
  const r = classifyRisk({ files: [file("lib/x.mjs")], repoCfg: cfg() });
  assert.equal(r.risk, "medium");
  assert.match(r.reasons.join(" "), /not a low-risk path/);
});

test("classifyRisk: dependency manifests are medium, lockfiles high", () => {
  assert.equal(classifyRisk({ files: [file("package.json")], repoCfg: cfg() }).risk, "medium");
  assert.equal(classifyRisk({ files: [file("docs/a.md"), file("package-lock.json")], repoCfg: cfg() }).risk, "high");
  assert.equal(classifyRisk({ files: [file("sub/yarn.lock")], repoCfg: cfg() }).risk, "high");
  assert.equal(classifyRisk({ files: [file("go.sum")], repoCfg: cfg() }).risk, "high");
});

test("classifyRisk: high for CI, deny paths, migrations, secret-like paths", () => {
  const high = (name, patch) => assert.equal(classifyRisk({ files: [file(name)], repoCfg: cfg(patch) }).risk, "high", name);
  high(".github/workflows/ci.yml");
  high(".gitlab-ci.yml");
  high("docs/guide.md", { deny_paths: ["docs/"] });
  high("db/migrations/001_init.sql");
  high("docs/auth/notes.md");
  high("docs/credentials.md");
  high("test/fixtures/server.pem");
  high("src/Jenkinsfile");
  assert.equal(classifyRisk({ files: [file("docs/authors.md")], repoCfg: cfg() }).risk, "low");
});

test("classifyRisk: line caps (over cap medium, over 3x high)", () => {
  const c = cfg({}, { max_low_risk_lines: 20 });
  assert.equal(classifyRisk({ files: [file("docs/a.md", 20, 0)], repoCfg: c }).risk, "low");
  assert.equal(classifyRisk({ files: [file("docs/a.md", 21, 0)], repoCfg: c }).risk, "medium");
  assert.equal(classifyRisk({ files: [file("docs/a.md", 40, 20)], repoCfg: c }).risk, "medium");
  assert.equal(classifyRisk({ files: [file("docs/a.md", 40, 21)], repoCfg: c }).risk, "high");
});

test("classifyRisk: a rename is judged by both names; empty and truncated lists are not low", () => {
  const moved = file("docs/x.md", 0, 0, { status: "renamed", previous_filename: "src/x.mjs" });
  assert.equal(classifyRisk({ files: [moved], repoCfg: cfg() }).risk, "medium");
  const intoCi = file("docs/x.md", 0, 0, { status: "renamed", previous_filename: ".github/workflows/x.yml" });
  assert.equal(classifyRisk({ files: [intoCi], repoCfg: cfg() }).risk, "high");
  assert.notEqual(classifyRisk({ files: [], repoCfg: cfg() }).risk, "low");
  assert.equal(classifyRisk({ files: [file("docs/a.md")], repoCfg: cfg(), expectedFileCount: 5 }).risk, "high");
  assert.notEqual(classifyRisk({ files: [file("../etc/x.md")], repoCfg: cfg() }).risk, "low");
});

// ---- mayAutoMerge: base input that passes every gate, then break one gate at a time.

function good(over = {}) {
  const repoCfg = over.repoCfg || cfg();
  return {
    pr: {
      state: "open",
      draft: true,
      merged: false,
      head: { sha: SHA, ref: "claude/issue-20261207-fix-docs", repo: { full_name: "octo/app" } },
      base: { ref: "main", repo: { full_name: "octo/app" } },
      user: { login: "octo" },
      labels: [],
      updated_at: "2026-12-07T11:00:00Z",
      mergeable: true,
      body: PR_BODY_MARKER,
    },
    review: { head_sha: SHA, commit_id: SHA, author: "octo", model_ok: true, blockers: 0, majors: 0, tests_ok: true, deterministic_ok: true },
    checks: [{ name: "ci", state: "success" }],
    testsPassed: true,
    risk: { risk: "low", reasons: [] },
    breaker: false,
    changesRequested: false,
    now: NOW,
    ...over,
    repoCfg,
  };
}
const withPr = (patch) => {
  const g = good();
  return good({ pr: { ...g.pr, ...patch } });
};
const withReview = (patch) => good({ review: { ...good().review, ...patch } });

test("mayAutoMerge: the baseline passes every gate", () => {
  const r = mayAutoMerge(good());
  assert.deepEqual(r.codes, []);
  assert.equal(r.ok, true);
});

const GATES = [
  ["autonomy draft_only", () => good({ repoCfg: cfg({ autonomy: "draft_only" }) }), "autonomy_draft_only"],
  ["breaker tripped", () => good({ breaker: true }), "breaker_tripped"],
  ["fork PR", () => withPr({ head: { sha: SHA, ref: "claude/x", repo: { full_name: "stranger/app" } } }), "fork_pr"],
  ["deleted fork repo", () => withPr({ head: { sha: SHA, ref: "claude/x", repo: null } }), "fork_pr"],
  ["author not allowed", () => withPr({ user: { login: "stranger" } }), "author_not_allowed"],
  ["wrong branch prefix", () => withPr({ head: { sha: SHA, ref: "feature/x", repo: { full_name: "octo/app" } } }), "branch_prefix"],
  ["head is the default branch", () => withPr({ head: { sha: SHA, ref: "main", repo: { full_name: "octo/app" } } }), "branch_prefix"],
  ["revert branch", () => withPr({ head: { sha: SHA, ref: "claude/revert-12-abc", repo: { full_name: "octo/app" } } }), "revert_pr"],
  ["revert body marker", () => withPr({ body: `${PR_BODY_MARKER}\n<!-- claudevin:revert pr=3 -->` }), "revert_pr"],
  ["wrong base branch", () => withPr({ base: { ref: "develop", repo: { full_name: "octo/app" } } }), "base_branch_mismatch"],
  ["closed PR", () => withPr({ state: "closed" }), "pr_not_open"],
  ["already merged", () => withPr({ merged: true }), "pr_not_open"],
  ["hold label", () => withPr({ labels: [{ name: "Hold" }] }), "hold_label"],
  ["do-not-merge label", () => withPr({ labels: [{ name: "do-not-merge" }] }), "hold_label"],
  ["merge conflict", () => withPr({ mergeable: false }), "not_mergeable"],
  ["bad head sha", () => good({ pr: { ...good().pr, head: { sha: "zzz", ref: "claude/x", repo: { full_name: "octo/app" } } }, review: { ...good().review, head_sha: "zzz", commit_id: "zzz" } }), "bad_head_sha"],
  ["recently updated", () => withPr({ updated_at: "2026-12-07T11:55:00Z" }), "recently_updated"],
  ["missing updated_at", () => withPr({ updated_at: undefined }), "clock_unknown"],
  ["risk medium", () => good({ risk: { risk: "medium", reasons: [] } }), "risk_not_low"],
  ["risk high", () => good({ risk: { risk: "high", reasons: [] } }), "risk_not_low"],
  ["risk missing", () => good({ risk: undefined }), "risk_not_low"],
  ["no review", () => good({ review: null }), "no_review"],
  ["stale review (older head sha)", () => withReview({ head_sha: "b".repeat(40), commit_id: "b".repeat(40) }), "stale_review"],
  ["review commit_id differs", () => withReview({ commit_id: "c".repeat(40) }), "stale_review"],
  ["review with no sha", () => withReview({ head_sha: null, commit_id: null }), "stale_review"],
  ["review author not allowed", () => withReview({ author: "stranger" }), "review_author_not_allowed"],
  ["model review skipped", () => withReview({ model_ok: false }), "review_incomplete"],
  ["blocker finding", () => withReview({ blockers: 1 }), "blocker_finding"],
  ["major finding", () => withReview({ majors: 2 }), "major_finding"],
  ["deterministic check failed", () => withReview({ deterministic_ok: false }), "review_checks_failed"],
  ["tests_ok false in review", () => withReview({ tests_ok: false }), "tests_failed"],
  ["worker marker says failing", () => good({ testsPassed: false }), "tests_marker_failed"],
  ["no checks and no worker marker", () => good({ checks: [], testsPassed: null }), "no_tests_evidence"],
  ["checks unreadable", () => good({ checks: null }), "checks_unavailable"],
  ["failing check", () => good({ checks: [{ name: "ci", state: "success" }, { name: "lint", state: "failure" }] }), "checks_failing"],
  ["unknown check state", () => good({ checks: [{ name: "ci", state: "weird" }] }), "checks_failing"],
  ["pending check", () => good({ checks: [{ name: "ci", state: "pending" }] }), "checks_pending"],
  ["changes requested", () => good({ changesRequested: true }), "changes_requested"],
  ["no PR", () => good({ pr: null }), "no_pr"],
];

for (const [name, build, code] of GATES) {
  test(`mayAutoMerge gate: ${name} blocks alone`, () => {
    const r = mayAutoMerge(build());
    assert.equal(r.ok, false, JSON.stringify(r));
    assert.ok(r.codes.includes(code), `${code} in ${r.codes}`);
    assert.equal(r.reasons.length, r.codes.length);
    // One gate at a time: nothing unrelated may also fire (no_pr and the like short-circuit).
    if (!["no_pr"].includes(code)) {
      const extra = r.codes.filter((c) => c !== code);
      assert.deepEqual(extra, [], `unexpected extra gates: ${extra}`);
    }
  });
}

test("mayAutoMerge: risk low with passing checks and marker pass is ok", () => {
  assert.equal(mayAutoMerge(good({ checks: [], testsPassed: true })).ok, true);
  assert.equal(mayAutoMerge(good({ checks: [{ name: "a", state: "skipped" }, { name: "b", state: "neutral" }] })).ok, true);
});

test("mayAutoMerge: require_reviewer_clean=false relaxes findings but not staleness or missing review", () => {
  const relaxed = cfg({}, { require_reviewer_clean: false });
  assert.equal(mayAutoMerge(good({ repoCfg: relaxed, review: { ...good().review, blockers: 3, model_ok: false } })).ok, true);
  assert.ok(mayAutoMerge(good({ repoCfg: relaxed, review: null })).codes.includes("no_review"));
  assert.ok(mayAutoMerge(good({ repoCfg: relaxed, review: { ...good().review, head_sha: "d".repeat(40), commit_id: null } })).codes.includes("stale_review"));
});

test("mayAutoMerge never throws on garbage", () => {
  for (const input of [undefined, null, {}, { pr: 5 }, { pr: {}, repoCfg: null }, { pr: { head: null }, review: 3, checks: "x" }]) {
    const r = mayAutoMerge(input);
    assert.equal(r.ok, false);
  }
});

test("parseTestsMarker only trusts the header region", () => {
  assert.equal(parseTestsMarker(`${PR_BODY_MARKER}\n${TESTS_PASS_MARKER}\n\n## Summary\n\nx`), true);
  assert.equal(parseTestsMarker(`${PR_BODY_MARKER}\n<!-- claudevin:tests=fail -->\n\n## Summary`), false);
  assert.equal(parseTestsMarker(`${PR_BODY_MARKER}\n\n## Summary\n\n${TESTS_PASS_MARKER}`), null, "marker inside the model summary is ignored");
  assert.equal(parseTestsMarker(`${TESTS_PASS_MARKER}\nno pr marker first`), null);
  assert.equal(parseTestsMarker(""), null);
  assert.equal(parseTestsMarker(`${PR_BODY_MARKER}\n${TESTS_PASS_MARKER}\n<!-- claudevin:tests=fail -->`), false);
});

test("parseReviewBody reads what reviewer.mjs renders", () => {
  const clean = [
    REVIEW_MARKER, "## Automated review", "", `Reviewed commit: ${SHA}`, "", "### Deterministic checks", "",
    "- Deny-listed paths: PASS", "- Secret scan of the diff: PASS", "- Diff size: PASS (10 changed lines, limit 150)", "",
    "### Model review", "", "Looks fine.", "", "Tests (as stated in the PR, not run by the reviewer): passing", "", "No findings.", "", "---", "_footer_",
  ].join("\n");
  assert.deepEqual(parseReviewBody(clean), { head_sha: SHA, model_ok: true, blockers: 0, majors: 0, tests_ok: true, deterministic_ok: true });
  const bad = clean
    .replace("No findings.", "#### Blocker (2)\n\n- `a.js`: bad\n\n#### Major (1)\n\n- worse")
    .replace("PASS (10", "FAIL (999")
    .replace("passing", "failing");
  const p = parseReviewBody(bad);
  assert.equal(p.blockers, 2);
  assert.equal(p.majors, 1);
  assert.equal(p.tests_ok, false);
  assert.equal(p.deterministic_ok, false);
  const skipped = clean.replace(/Looks fine[\s\S]*No findings\./, "Model review skipped: the model run failed. Only the deterministic checks above apply.");
  assert.equal(parseReviewBody(skipped).model_ok, false);
});

test("pickHarnessReview ignores untrusted authors and prefers the current sha", () => {
  const body = (sha) => `${REVIEW_MARKER}\n## Automated review\n\nReviewed commit: ${sha}\n\n### Model review\n\nok\n\nNo findings.`;
  const old = { body: body("b".repeat(40)), commit_id: "b".repeat(40), user: { login: "octo" }, submitted_at: "2026-12-07T10:00:00Z" };
  const cur = { body: body(SHA), commit_id: SHA, user: { login: "octo" }, submitted_at: "2026-12-07T09:00:00Z" };
  const forged = { body: body(SHA), commit_id: SHA, user: { login: "stranger" }, submitted_at: "2026-12-07T11:00:00Z" };
  const opts = { allowedActors: ["octo"], headSha: SHA };
  assert.equal(pickHarnessReview([old, cur, forged], opts).head_sha, SHA);
  assert.equal(pickHarnessReview([old], opts).head_sha, "b".repeat(40));
  assert.equal(pickHarnessReview([forged], opts), null);
  assert.equal(pickHarnessReview([{ body: "plain", user: { login: "octo" } }], opts), null);
  assert.equal(pickHarnessReview(null, opts), null);
});

test("hasChangesRequested uses the latest state per reviewer", () => {
  const r = (login, state, t) => ({ user: { login }, state, submitted_at: t });
  assert.equal(hasChangesRequested([r("a", "CHANGES_REQUESTED", "1")]), true);
  assert.equal(hasChangesRequested([r("a", "CHANGES_REQUESTED", "1"), r("a", "APPROVED", "2")]), false);
  assert.equal(hasChangesRequested([r("a", "COMMENTED", "1")]), false);
  assert.equal(hasChangesRequested(undefined), false);
});

test("normalizeChecks maps runs and statuses", () => {
  const out = normalizeChecks({
    check_runs: [
      { name: "a", status: "completed", conclusion: "success" },
      { name: "b", status: "in_progress" },
      { name: "c", status: "completed", conclusion: "cancelled" },
      { name: "d", status: "completed", conclusion: "skipped" },
    ],
    statuses: [{ context: "s1", state: "pending" }, { context: "s2", state: "error" }, { context: "s3", state: "success" }],
  });
  assert.deepEqual(out.map((c) => c.state), ["success", "pending", "failure", "skipped", "pending", "failure", "success"]);
  assert.deepEqual(normalizeChecks({}), []);
});
