// Owner approval on the verified rung (lib/owner-decision.mjs, docs/AUTONOMY.md "Owner approval"): what it waives and
// what it never waives. Pure-function tests.
import test from "node:test";
import assert from "node:assert/strict";
import { mayAutoMerge, mayAutoMergeTested, mayAutoMergeVerified, pickHarnessReview, failedDeterministicChecks, PR_BODY_MARKER, REVIEW_MARKER } from "./policy.mjs";
import { loadConfig, repoConfig } from "../lib/config.mjs";

const SHA = "a".repeat(40);
const NOW = new Date("2026-12-11T12:00:00Z");

function cfg(patch = {}) {
  const c = loadConfig({ owner_login: "octo", repos: { "octo/app": { autonomy: "auto_merge_verified", ...patch } } });
  return repoConfig(c, "octo/app");
}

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
    review: { head_sha: SHA, commit_id: SHA, author: "octo", model_ok: true, blockers: 0, majors: 0, tests_ok: true, deterministic_ok: true, env_majors: 0, failed_checks: [] },
    checks: [{ name: "ci", state: "success" }],
    testsPassed: null,
    verification: { state: "valid", head_sha: SHA, kinds: ["device"], author: "octo" },
    change: { category: null, reasons: [] },
    risk: { risk: "medium", reasons: [] },
    breaker: false,
    changesRequested: false,
    now: NOW,
    repoCfg: cfg(),
    ...over,
  };
}

// What the owner's approval accepts: the restricted area, high or low risk, Blocker and Major findings, a deny path.
const ACCEPTED = good({
  change: { category: "restricted_change", reasons: ["mentions pricing", "label needs-owner"] },
  risk: { risk: "high", reasons: ["deny path"] },
  review: { ...good().review, blockers: 2, majors: 3, deterministic_ok: false, failed_checks: ["Deny-listed paths"] },
});

test("without the owner's approval the restricted, high-risk PR with findings is blocked on each of those", () => {
  const v = mayAutoMergeVerified(ACCEPTED);
  assert.equal(v.ok, false);
  for (const code of ["risk_not_medium", "blocker_finding", "major_finding", "review_checks_failed", "owner_category"]) assert.ok(v.codes.includes(code), code);
});

test("the owner's approval waives the restricted area, the risk class, the findings and a deny-listed path", () => {
  const v = mayAutoMergeVerified({ ...ACCEPTED, ownerApproved: true });
  assert.deepEqual(v.codes, []);
  assert.equal(v.ok, true);
  for (const risk of ["low", "medium", "high"]) assert.equal(mayAutoMergeVerified({ ...ACCEPTED, risk: { risk }, ownerApproved: true }).ok, true, risk);
  assert.deepEqual(mayAutoMergeVerified({ ...ACCEPTED, risk: { risk: "weird" }, ownerApproved: true }).codes, ["risk_unknown"]);
  // Only a literal true counts.
  assert.equal(mayAutoMergeVerified({ ...ACCEPTED, ownerApproved: "yes" }).ok, false);
});

const STILL = [
  ["no verification record", { verification: { state: "none" } }, "no_verification"],
  ["a stale verification", { verification: { state: "stale" } }, "stale_verification"],
  ["a failed verification", { verification: { state: "failed", head_sha: SHA, kinds: ["device"], author: "octo" } }, "verification_failed"],
  ["a verification by an outsider", { verification: { state: "valid", head_sha: SHA, kinds: ["device"], author: "mallory" } }, "no_verification"],
  ["failing CI", { checks: [{ name: "ci", state: "failure" }] }, "checks_failing"],
  ["pending CI", { checks: [{ name: "ci", state: "pending" }] }, "checks_pending"],
  ["unreadable CI", { checks: null }, "checks_unavailable"],
  ["conflicts", { pr: { ...ACCEPTED.pr, mergeable: false } }, "not_mergeable"],
  ["mergeability not computed", { pr: { ...ACCEPTED.pr, mergeable: null } }, "not_mergeable"],
  ["a do-not-merge label", { pr: { ...ACCEPTED.pr, labels: [{ name: "do-not-merge" }] } }, "hold_label"],
  ["a hold label", { pr: { ...ACCEPTED.pr, labels: ["hold"] } }, "hold_label"],
  ["autonomy not verified", { repoCfg: cfg({ autonomy: "auto_merge_low_risk" }) }, "autonomy_not_verified"],
  ["the breaker", { breaker: true }, "breaker_tripped"],
  ["a self_change (hard floor)", { change: { category: "self_change", reasons: ["touches the factory itself: factory/policy.mjs"] } }, "owner_category"],
  ["a secret in the diff", { review: { ...ACCEPTED.review, failed_checks: ["Deny-listed paths", "Secret scan of the diff"] } }, "review_checks_failed"],
  ["an oversized diff", { review: { ...ACCEPTED.review, failed_checks: ["Diff size"] } }, "review_checks_failed"],
  ["failed checks it cannot name", { review: { ...ACCEPTED.review, failed_checks: undefined } }, "review_checks_failed"],
  ["a skipped model review", { review: { ...ACCEPTED.review, model_ok: false } }, "review_incomplete"],
  ["a review of another commit", { review: { ...ACCEPTED.review, head_sha: "b".repeat(40), commit_id: "b".repeat(40) } }, "stale_review"],
  ["no review", { review: null }, "no_review"],
  ["a human requested changes", { changesRequested: true }, "changes_requested"],
  ["a recent push", { pr: { ...ACCEPTED.pr, updated_at: "2026-12-11T11:55:00Z" } }, "recently_updated"],
  ["the worker recorded failing tests", { testsPassed: false }, "tests_marker_failed"],
  ["a fork", { pr: { ...ACCEPTED.pr, head: { ...ACCEPTED.pr.head, repo: { full_name: "evil/app" } } } }, "fork_pr"],
];
for (const [name, patch, code] of STILL) {
  test(`the owner's approval still blocks on ${name}`, () => {
    const v = mayAutoMergeVerified({ ...ACCEPTED, ...patch, ownerApproved: true });
    assert.equal(v.ok, false);
    assert.ok(v.codes.includes(code), `${code} in ${v.codes.join(",")}`);
  });
}

test("the owner's approval does nothing on the low-risk and tested rungs", () => {
  const low = good({ risk: { risk: "low" }, repoCfg: cfg({ autonomy: "auto_merge_low_risk" }), review: { ...good().review, majors: 1 }, ownerApproved: true });
  assert.ok(mayAutoMerge(low).codes.includes("major_finding"));
  const tested = good({ repoCfg: { ...cfg(), autonomy: "auto_merge_tested" }, change: { category: "restricted_change", reasons: ["x"] }, ownerApproved: true });
  assert.ok(mayAutoMergeTested(tested).codes.includes("owner_category"));
});

test("failedDeterministicChecks names the failing checks; pickHarnessReview carries them", () => {
  const body = [REVIEW_MARKER, "## Automated review", "", `Reviewed commit: ${SHA}`, "", "### Deterministic checks", "", "- Deny-listed paths: FAIL (`.github/x.yml`)", "- Secret scan of the diff: PASS", "- Diff size: FAIL (900 changed lines, limit 400)", "", "### Model review", "ok"].join("\n");
  assert.deepEqual(failedDeterministicChecks(body), ["Deny-listed paths", "Diff size"]);
  assert.deepEqual(failedDeterministicChecks("- Deny-listed paths: PASS"), []);
  const r = pickHarnessReview([{ body, commit_id: SHA, user: { login: "octo" }, submitted_at: "2026-12-11T09:00:00Z" }], { allowedActors: ["octo"], headSha: SHA });
  assert.deepEqual(r.failed_checks, ["Deny-listed paths", "Diff size"]);
  assert.equal(r.deterministic_ok, false);
});
