import test from "node:test";
import assert from "node:assert/strict";
import { derivePrState, stateTagsOn, tagFor, STATES, TAG_STYLE, OWNER_LABELS, capTagsOn, capTagFor, TEST_STATES, CLOSED_STATES, closedTagsOn, closedTagPlan } from "./pr-state.mjs";

const clean = { reviewCurrent: true, actionableFindings: 0, verification: "none", attemptsUsed: 0, maxAttempts: 2 };
const state = (f) => derivePrState(f).state;

test("every state has a label style, and tagFor adds the prefix", () => {
  for (const s of STATES) assert.ok(TAG_STYLE[s]?.color && TAG_STYLE[s]?.description, s);
  assert.equal(tagFor("needs-test"), "cv:needs-test");
});

test("a new PR or a new push waits for review, whatever earlier results say", () => {
  assert.equal(state({ reviewCurrent: false }), "needs-review");
  assert.equal(state({ reviewCurrent: false, verification: "valid" }), "needs-review");
  assert.equal(state({ reviewCurrent: false, actionableFindings: 3, checksFailing: true }), "needs-review");
});

test("a clean review goes to test; a claim by a test worker is kept while it waits", () => {
  assert.deepEqual(derivePrState(clean), { state: "needs-test", reason: "clean review, not tested on this commit" });
  assert.equal(state({ ...clean, verification: "stale" }), "needs-test", "a record for an older commit does not count");
  assert.equal(state({ ...clean, labels: ["cv:testing"] }), "testing");
  assert.equal(state({ ...clean, labels: [{ name: "cv:testing" }], verification: "valid" }), "ready-to-merge", "a result ends the claim");
});

test("findings, red CI, a conflict or a failed test go to the fix worker", () => {
  assert.equal(state({ ...clean, actionableFindings: 1 }), "needs-fix");
  assert.equal(state({ ...clean, checksFailing: true }), "needs-fix");
  assert.equal(state({ ...clean, conflicting: true }), "needs-fix");
  assert.equal(state({ ...clean, verification: "failed" }), "needs-fix");
  assert.equal(derivePrState({ ...clean, actionableFindings: 2, conflicting: true }).reason, "conflicts with the default branch; 2 review findings to fix");
  assert.equal(state({ ...clean, verification: "valid", checksFailing: true }), "needs-fix", "a passing test does not excuse red CI");
});

test("only a pass for the head commit is ready to merge", () => {
  assert.deepEqual(derivePrState({ ...clean, verification: "valid" }), { state: "ready-to-merge", reason: "test passed on this commit" });
  assert.equal(state({ ...clean, verification: "valid", labels: ["cv:needs-fix"] }), "ready-to-merge", "an old state tag does not decide");
  assert.equal(state({ ...clean, labels: ["cv:ready-to-merge"] }), "needs-test", "a hand-added ready tag without a record is corrected");
});

test("a person takes over on an owner label, when fix attempts run out, or when the fix loop is off", () => {
  for (const l of OWNER_LABELS) assert.equal(state({ ...clean, verification: "valid", labels: [l] }), "needs-owner", l);
  assert.equal(state({ ...clean, labels: ["HOLD"] }), "needs-owner", "label case does not matter");
  assert.equal(state({ ...clean, actionableFindings: 1, attemptsUsed: 2 }), "needs-owner");
  assert.match(derivePrState({ ...clean, actionableFindings: 1, attemptsUsed: 2 }).reason, /fix attempts used up \(2 of 2\)/);
  assert.equal(state({ ...clean, actionableFindings: 1, attemptsUsed: 1 }), "needs-fix");
  assert.equal(state({ ...clean, checksFailing: true, autofixEnabled: false }), "needs-owner");
  assert.equal(state({ ...clean, attemptsUsed: 5 }), "needs-test", "used-up attempts do not matter once nothing is left to fix");
});

test("a repo without the reviewer skips the review state", () => {
  assert.equal(state({ reviewerEnabled: false, verification: "none" }), "needs-test");
  assert.equal(derivePrState({ reviewerEnabled: false }).reason, "not tested on this commit");
  assert.equal(state({ reviewerEnabled: false, verification: "valid" }), "ready-to-merge");
});

test("stateTagsOn lists known state tags only", () => {
  assert.deepEqual(stateTagsOn([{ name: "cv:needs-test" }, "bug", "cv:needs-test", { name: "CV:Needs-Fix" }, "cv:unknown", "cap:android-phone"]), ["needs-test", "needs-fix"]);
  assert.deepEqual(stateTagsOn(null), []);
});

test("capability labels: cap:<name>, shown only while a PR waits for a test", () => {
  assert.equal(capTagFor("android-phone"), "cap:android-phone");
  assert.deepEqual(capTagsOn(["cap:android-phone", { name: "CAP:Node" }, "cap:", "cap:bad name", "cv:needs-test", "cap:android-phone"]), ["android-phone", "node"]);
  assert.deepEqual(TEST_STATES, ["needs-test", "testing"]);
});

test("closed PRs: merged gets cv:merged and loses its open tags; closed unmerged loses every cv: tag; deployed is kept", () => {
  for (const s of CLOSED_STATES) assert.ok(TAG_STYLE[s]?.color, s);
  assert.deepEqual(closedTagsOn(["cv:merged", "cv:needs-test", "bug"]), ["merged"]);
  assert.deepEqual(closedTagPlan({ merged: true, labels: ["cv:ready-to-merge", "cap:node", "bug"] }), { add: ["cv:merged"], remove: ["cv:ready-to-merge", "cap:node"] });
  assert.deepEqual(closedTagPlan({ merged: true, labels: [] }), { add: ["cv:merged"], remove: [] }, "merged by hand, never tagged");
  assert.deepEqual(closedTagPlan({ merged: true, labels: ["cv:merged"] }), { add: [], remove: [] });
  assert.deepEqual(closedTagPlan({ merged: true, labels: ["cv:deployed"] }), { add: [], remove: [] });
  assert.deepEqual(closedTagPlan({ merged: true, labels: ["cv:deployed", "cv:merged"] }), { add: [], remove: ["cv:merged"] });
  assert.deepEqual(closedTagPlan({ merged: false, labels: ["cv:needs-fix", "cap:android-phone", "cv:merged", "bug"] }), { add: [], remove: ["cv:needs-fix", "cap:android-phone", "cv:merged"] });
  assert.deepEqual(closedTagPlan({ merged: false, labels: ["bug"] }), { add: [], remove: [] });
  assert.deepEqual(stateTagsOn(["cv:merged"]), [], "merged is not an open state");
});

test("a tested change the merge gate leaves to a person goes to the owner, not to ready-to-merge", () => {
  const r = derivePrState({ ...clean, verification: "valid", ownerOnly: "mentions billing" });
  assert.equal(r.state, "needs-owner");
  assert.match(r.reason, /test passed, but a person merges this: mentions billing/);
  assert.equal(state({ ...clean, verification: "none", ownerOnly: "x" }), "needs-test", "it is still tested first");
  assert.equal(state({ ...clean, verification: "failed", ownerOnly: "x" }), "needs-fix");
});

test("a tested PR whose review findings the gate does not forgive goes to the owner", () => {
  const r = derivePrState({ ...clean, verification: "valid", unsettledFindings: 1 });
  assert.equal(r.state, "needs-owner");
  assert.match(r.reason, /1 review finding is not settled by it/);
  assert.equal(state({ ...clean, verification: "valid", unsettledFindings: 0 }), "ready-to-merge");
  assert.equal(state({ ...clean, verification: "none", unsettledFindings: 2 }), "needs-test", "only looked at after a pass");
});

test("a failed test keeps the PR with the fix worker for its extra attempt", () => {
  const f = { ...clean, verification: "failed", attemptsUsed: 2, maxAttempts: 2 };
  assert.equal(state(f), "needs-owner", "no extra attempt configured");
  assert.equal(state({ ...f, extraAttemptsForTestFailures: 1 }), "needs-fix");
  assert.equal(state({ ...f, attemptsUsed: 3, extraAttemptsForTestFailures: 1 }), "needs-owner");
  assert.equal(state({ ...clean, actionableFindings: 1, attemptsUsed: 2, maxAttempts: 2, extraAttemptsForTestFailures: 1 }), "needs-owner", "only for a failed test");
});

test("no extra attempt while the PR also conflicts: the conflict is handled first and gets none", () => {
  assert.equal(state({ ...clean, verification: "failed", conflicting: true, attemptsUsed: 2, maxAttempts: 2, extraAttemptsForTestFailures: 1 }), "needs-owner");
  assert.equal(state({ ...clean, verification: "failed", conflicting: true, attemptsUsed: 1, maxAttempts: 2, extraAttemptsForTestFailures: 1 }), "needs-fix");
});
