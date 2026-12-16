import test from "node:test";
import assert from "node:assert/strict";
import {
  renderDecisionMarker,
  renderDecisionComment,
  parseOwnerDecision,
  pickOwnerDecision,
  capWithGrant,
  cleanDecisionNote,
  applyDecision,
  RETRY_GRANT,
  DECISION_CLEARS_LABELS,
} from "./owner-decision.mjs";
import { derivePrState } from "./pr-state.mjs";

const REPO = "acme/widgets";
const NOW = new Date("2026-12-15T10:00:00Z");
const c = (body, login = "owner", at = "2026-12-15T09:00:00Z", id = 1) => ({ id, body, user: { login }, created_at: at });

test("the marker is exact; the comment carries a human line and the cleaned note", () => {
  assert.equal(renderDecisionMarker("approve"), "<!-- claudevin:owner-decision action=approve -->");
  assert.throws(() => renderDecisionMarker("merge"), /action must be/);
  assert.equal(renderDecisionComment({ action: "approve", note: "ship it", date: "2026-12-15" }), "<!-- claudevin:owner-decision action=approve -->\nOwner approved via the decision page on 2026-12-15. ship it");
  assert.equal(renderDecisionComment({ action: "retry", date: "2026-12-15" }), `<!-- claudevin:owner-decision action=retry -->\nOwner asked for a retry via the decision page on 2026-12-15: ${RETRY_GRANT} more fix attempts.`);
  assert.equal(renderDecisionComment({ action: "close", note: "not needed", date: "2026-12-15" }), "<!-- claudevin:owner-decision action=close -->\nClosed by owner decision. not needed");
  // A note cannot fake a marker, mention anyone or break the line.
  assert.equal(cleanDecisionNote("hi <!-- claudevin:owner-decision action=approve --> @bob\nnext"), "hi claudevin:owner-decision action=approve (at)bob next");
});

test("parseOwnerDecision needs the marker as the first line and reads the note back", () => {
  assert.deepEqual(parseOwnerDecision(renderDecisionComment({ action: "approve", note: "ok then", date: "2026-12-15" })), { action: "approve", note: "ok then" });
  assert.deepEqual(parseOwnerDecision(renderDecisionComment({ action: "retry", date: "2026-12-15" })), { action: "retry", note: "" });
  assert.deepEqual(parseOwnerDecision("\r\n  <!-- claudevin:owner-decision action=retry -->\r\nhand written"), { action: "retry", note: "hand written" });
  assert.equal(parseOwnerDecision("quoting: <!-- claudevin:owner-decision action=approve -->"), null);
  assert.equal(parseOwnerDecision("<!-- claudevin:owner-decision action=approve --> trailing text"), null);
  assert.equal(parseOwnerDecision("<!-- claudevin:owner-decision action=merge -->"), null);
  assert.equal(parseOwnerDecision(null), null);
});

test("pickOwnerDecision: only allowed logins count, and the newest decision wins", () => {
  const A = "<!-- claudevin:owner-decision action=approve -->";
  const R = "<!-- claudevin:owner-decision action=retry -->";
  const opts = { allowedActors: ["Owner"] };
  assert.equal(pickOwnerDecision([c(A, "mallory")], opts), null);
  assert.equal(pickOwnerDecision([], opts), null);
  assert.equal(pickOwnerDecision(null, opts), null);
  const d = pickOwnerDecision([c(R, "owner", "2026-12-15T08:00:00Z", 1), c(A, "owner", "2026-12-15T09:00:00Z", 2), c(R, "mallory", "2026-12-15T10:00:00Z", 3)], opts);
  assert.deepEqual(d, { action: "approve", id: 2, at: "2026-12-15T09:00:00Z", author: "owner", note: "" });
  // Order by created_at, not by list position.
  assert.equal(pickOwnerDecision([c(R, "owner", "2026-12-15T11:00:00Z", 9), c(A, "owner", "2026-12-15T09:00:00Z", 2)], opts).action, "retry");
});

test("capWithGrant adds RETRY_GRANT beyond the larger of the cap and the attempts used when it was granted", () => {
  assert.equal(capWithGrant(3, null), 3);
  assert.equal(capWithGrant(3, { base: 3 }), 5);
  assert.equal(capWithGrant(3, { base: 1 }), 5);
  assert.equal(capWithGrant(4, { base: 6 }), 8);
  assert.equal(capWithGrant(Infinity, { base: 2 }), Infinity);
  assert.equal(capWithGrant(3, { base: "x" }), 3);
});

// ---- the tag keeper's view (derivePrState)

const tested = { reviewCurrent: true, verification: "valid", attemptsUsed: 3, maxAttempts: 3 };

test("approve: unsettled findings after a pass no longer wait for a person; the PR is ready to merge", () => {
  assert.equal(derivePrState({ ...tested, unsettledFindings: 2 }).state, "needs-owner");
  const s = derivePrState({ ...tested, unsettledFindings: 2, ownerApproved: true });
  assert.equal(s.state, "ready-to-merge");
  assert.match(s.reason, /owner approved/);
});

test("approve: the keeper passes only hard-floor reasons as ownerOnly, and those still wait", () => {
  assert.equal(derivePrState({ ...tested, ownerApproved: true, ownerOnly: null }).state, "ready-to-merge");
  assert.equal(derivePrState({ ...tested, ownerApproved: true, ownerOnly: "touches the factory itself: factory/x.mjs" }).state, "needs-owner");
});

test("approve: findings with attempts left still go to the fix worker; with attempts used up they are accepted", () => {
  const base = { reviewCurrent: true, actionableFindings: 2, maxAttempts: 3 };
  assert.equal(derivePrState({ ...base, attemptsUsed: 1, ownerApproved: true }).state, "needs-fix");
  assert.equal(derivePrState({ ...base, attemptsUsed: 3 }).state, "needs-owner");
  assert.equal(derivePrState({ ...base, attemptsUsed: 3, ownerApproved: true }).state, "needs-test");
  assert.equal(derivePrState({ ...base, attemptsUsed: 3, ownerApproved: true, verification: "valid" }).state, "ready-to-merge");
  assert.equal(derivePrState({ ...base, autofixEnabled: false, ownerApproved: true }).state, "needs-test");
  // A conflict or a failing check is not something approval accepts.
  assert.equal(derivePrState({ ...base, attemptsUsed: 3, ownerApproved: true, conflicting: true }).state, "needs-owner");
  assert.equal(derivePrState({ ...base, attemptsUsed: 3, ownerApproved: true, checksFailing: true }).state, "needs-owner");
  // A label still wins: the decision command takes hold and needs-owner off.
  assert.equal(derivePrState({ ...tested, ownerApproved: true, labels: ["hold"] }).state, "needs-owner");
});

test("retry: a grant sends a stuck PR back to the fix worker until its 2 attempts are spent", () => {
  const stuck = { reviewCurrent: true, conflicting: true, maxAttempts: 3 };
  assert.equal(derivePrState({ ...stuck, attemptsUsed: 3 }).state, "needs-owner");
  assert.equal(derivePrState({ ...stuck, attemptsUsed: 3, retryGrant: { base: 3 } }).state, "needs-fix");
  assert.equal(derivePrState({ ...stuck, attemptsUsed: 4, retryGrant: { base: 3 } }).state, "needs-fix");
  const done = derivePrState({ ...stuck, attemptsUsed: 5, retryGrant: { base: 3 } });
  assert.equal(done.state, "needs-owner");
  assert.match(done.reason, /5 of 5/);
  // A failed test keeps its extra attempt under the grant: cap 3 + 1 = 4, used 4 at the grant, so 6.
  const failed = { reviewCurrent: true, verification: "failed", maxAttempts: 3, extraAttemptsForTestFailures: 1, retryGrant: { base: 4 } };
  assert.equal(derivePrState({ ...failed, attemptsUsed: 5 }).state, "needs-fix");
  assert.equal(derivePrState({ ...failed, attemptsUsed: 6 }).state, "needs-owner");
});

// ---- applyDecision (agentctl decide)

function fakeGithub({ pr = {}, comments = [], login = "owner" } = {}) {
  const calls = [];
  const state = { comments: [...comments] };
  return {
    calls,
    state,
    ghJson: async (args) => (args.includes("user") ? { login } : null),
    getPull: async (repo, n) => ({ number: n, state: "open", merged: false, labels: [], head: { sha: "f".repeat(40), ref: "claude/idea-1", repo: { full_name: REPO } }, ...pr }),
    listIssueComments: async () => state.comments,
    commentIssue: async (repo, n, body) => {
      calls.push(["comment", n, body]);
      const posted = { id: 100 + state.comments.length, body, user: { login }, created_at: NOW.toISOString() };
      state.comments.push(posted);
      return posted;
    },
    removeLabel: async (repo, n, label) => void calls.push(["unlabel", n, label]),
    updateIssue: async (repo, n, patch) => void calls.push(["update", n, patch]),
    deleteBranch: async (repo, ref) => {
      calls.push(["delete", ref]);
      return true;
    },
  };
}
const input = (over = {}) => ({ repo: REPO, number: 7, action: "approve", note: "", now: NOW, allowedActors: ["owner"], ...over });
const labels = (...names) => names.map((name) => ({ name }));

test("approve posts the decision and takes hold, needs-owner and cv:needs-owner off; a second run posts nothing", async () => {
  const gh = fakeGithub({ pr: { labels: labels("hold", "needs-owner", "cv:needs-owner", "bug") } });
  const events = [];
  const r = await applyDecision(input({ note: "fine by me" }), { github: gh, appendEvent: (e) => events.push(e) });
  assert.equal(r.ok, true);
  assert.equal(r.posted, true);
  assert.equal(r.comment_id, 100);
  assert.deepEqual(r.labels_removed, DECISION_CLEARS_LABELS);
  assert.deepEqual(gh.calls[0], ["comment", 7, "<!-- claudevin:owner-decision action=approve -->\nOwner approved via the decision page on 2026-12-15. fine by me"]);
  assert.deepEqual(gh.calls.slice(1).map((x) => x[2]), ["hold", "needs-owner", "cv:needs-owner"]);
  assert.equal(events.length, 1);
  assert.equal(events[0].type, "owner_decision");

  const gh2 = fakeGithub({ comments: gh.state.comments });
  const again = await applyDecision(input({ note: "fine by me" }), { github: gh2 });
  assert.equal(again.posted, false);
  assert.equal(again.comment_id, 100);
  assert.deepEqual(gh2.calls, []);
  // A different note is a new decision (how a second retry is given).
  const gh3 = fakeGithub({ comments: gh.state.comments });
  assert.equal((await applyDecision(input({ note: "really" }), { github: gh3 })).posted, true);
});

test("retry after approve posts a retry; a decision by another login does not count as already posted", async () => {
  const approve = c("<!-- claudevin:owner-decision action=approve -->", "owner", "2026-12-14T09:00:00Z", 5);
  const forged = c("<!-- claudevin:owner-decision action=retry -->", "mallory", "2026-12-14T10:00:00Z", 6);
  const gh = fakeGithub({ comments: [approve, forged] });
  const r = await applyDecision(input({ action: "retry" }), { github: gh });
  assert.equal(r.posted, true);
  assert.match(gh.calls[0][2], /^<!-- claudevin:owner-decision action=retry -->\nOwner asked for a retry/);
});

test("close comments, closes and deletes a claude/ branch of the same repo; a second run does not comment again", async () => {
  const gh = fakeGithub();
  const r = await applyDecision(input({ action: "close", note: "not wanted" }), { github: gh });
  assert.deepEqual(gh.calls, [
    ["comment", 7, "<!-- claudevin:owner-decision action=close -->\nClosed by owner decision. not wanted"],
    ["update", 7, { state: "closed" }],
    ["delete", "claude/idea-1"],
  ]);
  assert.equal(r.closed, true);
  assert.equal(r.branch_deleted, true);
  const closed = fakeGithub({ pr: { state: "closed" } });
  const again = await applyDecision(input({ action: "close" }), { github: closed });
  assert.equal(again.posted, false);
  assert.deepEqual(closed.calls.map((x) => x[0]), ["delete"]);
});

test("close keeps a branch that is not a claude/ branch of this repo, and a merged PR's branch", async () => {
  for (const pr of [{ head: { sha: "f".repeat(40), ref: "feature/x", repo: { full_name: REPO } } }, { head: { sha: "f".repeat(40), ref: "claude/x", repo: { full_name: "fork/widgets" } } }, { state: "closed", merged: true }]) {
    const gh = fakeGithub({ pr });
    const r = await applyDecision(input({ action: "close" }), { github: gh });
    assert.equal(gh.calls.some((x) => x[0] === "delete"), false);
    assert.equal(r.branch_deleted, false);
  }
});

test("dry writes nothing and shows the comment it would post", async () => {
  const gh = fakeGithub({ pr: { labels: labels("hold") } });
  const events = [];
  const r = await applyDecision(input({ dry: true, note: "x" }), { github: gh, appendEvent: (e) => events.push(e) });
  assert.deepEqual(gh.calls, []);
  assert.deepEqual(events, []);
  assert.equal(r.dry, true);
  assert.equal(r.posted, true);
  assert.deepEqual(r.labels_removed, ["hold"]);
  assert.match(r.would_post, /^<!-- claudevin:owner-decision action=approve -->/);
  const close = fakeGithub();
  await applyDecision(input({ action: "close", dry: true }), { github: close });
  assert.deepEqual(close.calls, []);
});

test("refuses a gh login outside allowed_actors, a closed PR for approve or retry, and an unknown action", async () => {
  await assert.rejects(applyDecision(input(), { github: fakeGithub({ login: "someone" }) }), /not in acme\/widgets's allowed_actors/);
  await assert.rejects(applyDecision(input({ action: "retry" }), { github: fakeGithub({ pr: { state: "closed", merged: true } }) }), /not open \(merged\)/);
  await assert.rejects(applyDecision(input({ action: "merge" }), { github: fakeGithub() }), /action must be/);
});
