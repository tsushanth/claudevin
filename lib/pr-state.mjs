// PR state tags (docs/LIFECYCLE.md). Every open agent PR carries exactly one `cv:<state>` label that says which worker
// acts next. The label is a routing index only: it is derived from facts that are bound to the head commit (the
// harness review, verification records, checks), and nothing ever merges on the label alone.
import { capWithGrant } from "./owner-decision.mjs";

export const TAG_PREFIX = "cv:";

/** States of an open PR, in the order a PR normally passes through them. */
export const STATES = ["needs-review", "needs-fix", "needs-test", "testing", "ready-to-merge", "needs-owner"];

/** Tags of a closed PR: merged and waiting for a deploy, then deployed. They are a record, not a queue for the merge gate. */
export const CLOSED_STATES = ["merged", "deployed"];

/** Labels that hand a PR to a person, whatever else is true of it. */
export const OWNER_LABELS = ["hold", "do-not-merge", "needs-owner"];

export const TAG_STYLE = {
  "needs-review": { color: "c5def5", description: "claudevin: waiting for the reviewer" },
  "needs-fix": { color: "f9d0c4", description: "claudevin: waiting for the fix worker" },
  "needs-test": { color: "fef2c0", description: "claudevin: waiting for a test worker" },
  testing: { color: "fbca04", description: "claudevin: a test worker is on it" },
  "ready-to-merge": { color: "c2e0c6", description: "claudevin: tested on this commit, waiting for the merge gate" },
  "needs-owner": { color: "d93f0b", description: "claudevin: waiting for a person" },
  merged: { color: "5319e7", description: "claudevin: merged, not recorded as deployed yet" },
  deployed: { color: "0e8a16", description: "claudevin: merged and recorded as deployed" },
  // After merge: does a person need to try it once it is deployed (lib/deploy-check.mjs)?
  "check-after-deploy": { color: "e99695", description: "claudevin: no test exercised this; try it by hand after deploying" },
  checked: { color: "bfdadc", description: "claudevin: checked by hand after deploy, it works" },
  "check-failed": { color: "b60205", description: "claudevin: checked by hand after deploy, it does not work" },
};

/** A PR waiting for a test also carries one `cap:<capability>` label: what the machine that tests it must have. */
export const CAP_PREFIX = "cap:";
export const CAP_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;
export const CAP_STYLE = { color: "bfd4f2", description: "claudevin: a test of this PR needs this capability" };
/** States in which the capability label is shown. */
export const TEST_STATES = ["needs-test", "testing"];

/** @param {string} cap @returns {string} the label name */
export const capTagFor = (cap) => `${CAP_PREFIX}${cap}`;

/**
 * The capability labels a PR carries now (normally none or one).
 * @param {Array<string|{name:string}>} labels
 * @returns {string[]} capabilities, without the prefix
 */
export function capTagsOn(labels) {
  const out = [];
  for (const l of Array.isArray(labels) ? labels : []) {
    const name = String(typeof l === "string" ? l : l?.name || "").toLowerCase();
    if (!name.startsWith(CAP_PREFIX)) continue;
    const cap = name.slice(CAP_PREFIX.length);
    if (CAP_RE.test(cap) && !out.includes(cap)) out.push(cap);
  }
  return out;
}

/** @param {string} state @returns {string} the label name */
export const tagFor = (state) => `${TAG_PREFIX}${state}`;

const labelName = (l) => String(typeof l === "string" ? l : l?.name || "").toLowerCase();

/**
 * The state tags a PR carries now (normally one).
 * @param {Array<string|{name:string}>} labels
 * @returns {string[]} states, without the prefix
 */
export function stateTagsOn(labels) {
  const out = [];
  for (const l of Array.isArray(labels) ? labels : []) {
    const name = labelName(l);
    if (!name.startsWith(TAG_PREFIX)) continue;
    const state = name.slice(TAG_PREFIX.length);
    if (STATES.includes(state) && !out.includes(state)) out.push(state);
  }
  return out;
}

/**
 * The closed-PR tags a PR carries now.
 * @param {Array<string|{name:string}>} labels
 * @returns {string[]} "merged" and/or "deployed"
 */
export function closedTagsOn(labels) {
  const names = (Array.isArray(labels) ? labels : []).map(labelName);
  return CLOSED_STATES.filter((s) => names.includes(tagFor(s)));
}

/**
 * Label changes that make a CLOSED PR's tags right. A merged PR carries cv:merged until it is recorded as deployed
 * (cv:deployed, which is left alone); a PR closed without merging carries no cv: tag. Open-state tags and cap: labels
 * are always removed. Pure.
 * @param {{merged:boolean, labels:Array<string|{name:string}>}} input
 * @returns {{add:string[], remove:string[]}} label names
 */
export function closedTagPlan({ merged, labels }) {
  const open = stateTagsOn(labels).map(tagFor);
  const caps = capTagsOn(labels).map(capTagFor);
  const closed = closedTagsOn(labels);
  if (!merged) return { add: [], remove: [...open, ...caps, ...closed.map(tagFor)] };
  const add = closed.length ? [] : [tagFor("merged")];
  // Both tags at once: deployed wins.
  const remove = [...open, ...caps, ...(closed.includes("merged") && closed.includes("deployed") ? [tagFor("merged")] : [])];
  return { add, remove };
}

/**
 * The state an open agent PR is in, from facts about its CURRENT head commit. Pure.
 *
 * @param {object} f
 * @param {Array<string|{name:string}>} [f.labels] the PR's labels
 * @param {boolean} [f.reviewerEnabled] the repo runs the harness reviewer (default true)
 * @param {boolean} [f.reviewCurrent] a harness review by an allowed actor exists for the head commit
 * @param {number} [f.actionableFindings] Blocker and Major findings of that review that a model can act on
 *   (findings that only say "could not build or test" are not counted: a test settles those)
 * @param {boolean} [f.conflicting] the PR conflicts with the default branch
 * @param {boolean} [f.checksFailing] a CI check failed on the head commit
 * @param {'none'|'stale'|'failed'|'valid'} [f.verification] what the verification records say about the head commit
 * @param {string|null} [f.ownerOnly] why the merge gate leaves this change to a person even when it is tested (high
 *   risk, a restricted area, the factory itself); only looked at once the test passed
 * @param {number} [f.unsettledFindings] Blocker and Major findings the merge gate still counts once the test passed (it
 *   forgives only findings that a test answers); only looked at once the test passed
 * @param {boolean} [f.autofixEnabled] the fix loop runs for this repo (default true)
 * @param {number} [f.attemptsUsed] fix attempts already spent on this PR
 * @param {number} [f.maxAttempts] the cap on fix attempts per PR
 * @param {number} [f.extraAttemptsForTestFailures] attempts beyond the cap that a failed test may still use
 * @param {boolean} [f.ownerApproved] the newest owner decision on the PR is `approve` (lib/owner-decision.mjs): the owner
 *   accepts the outstanding review findings, so they no longer send a tested PR to a person, and findings left once
 *   the fix attempts are used up no longer block. The caller passes only hard-floor reasons (self_change) as ownerOnly.
 * @param {{base:number}|null} [f.retryGrant] an owner retry decision recorded for this PR: RETRY_GRANT more attempts
 * @returns {{state:string, reason:string}}
 */
export function derivePrState(f = {}) {
  const labels = (Array.isArray(f.labels) ? f.labels : []).map(labelName);
  const ownerLabel = labels.find((l) => OWNER_LABELS.includes(l));
  if (ownerLabel) return { state: "needs-owner", reason: `label ${ownerLabel}` };

  const reviewerEnabled = f.reviewerEnabled !== false;
  if (reviewerEnabled && !f.reviewCurrent) return { state: "needs-review", reason: "no review for the head commit" };

  const problems = [];
  if (f.conflicting) problems.push("conflicts with the default branch");
  if (f.verification === "failed") problems.push("test failed on this commit");
  if (f.checksFailing) problems.push("CI failed on this commit");
  const findings = Number(f.actionableFindings) || 0;
  if (findings > 0) problems.push(`${findings} review finding${findings === 1 ? "" : "s"} to fix`);
  if (problems.length) {
    const used = Number(f.attemptsUsed) || 0;
    const base = Number.isFinite(f.maxAttempts) ? Number(f.maxAttempts) : Infinity;
    // A failed test may use extra attempts, but the fix loop resolves a conflict first and a conflict gets none.
    const max = capWithGrant(f.verification === "failed" && !f.conflicting ? base + (Number(f.extraAttemptsForTestFailures) || 0) : base, f.retryGrant);
    // With the owner's approval, findings the fix loop can no longer work on are accepted, not a reason to wait.
    const onlyFindings = findings > 0 && problems.length === 1;
    const stuck = f.autofixEnabled === false || used >= max;
    if (!(f.ownerApproved && onlyFindings && stuck)) {
      if (f.autofixEnabled === false) return { state: "needs-owner", reason: `${problems.join("; ")}; the fix loop is off for this repo` };
      if (used >= max) return { state: "needs-owner", reason: `${problems.join("; ")}; fix attempts used up (${used} of ${max})` };
      return { state: "needs-fix", reason: problems.join("; ") };
    }
  }

  const unsettled = f.ownerApproved ? 0 : Number(f.unsettledFindings) || 0;
  if (f.verification === "valid" && unsettled > 0) return { state: "needs-owner", reason: `test passed, but ${unsettled} review finding${unsettled === 1 ? " is" : "s are"} not settled by it; a person decides` };
  if (f.verification === "valid" && f.ownerOnly) return { state: "needs-owner", reason: `test passed, but a person merges this: ${f.ownerOnly}` };
  if (f.verification === "valid") return { state: "ready-to-merge", reason: f.ownerApproved ? "test passed on this commit; the owner approved" : "test passed on this commit" };
  // A test worker's claim stands while the PR is still waiting for a test of this commit.
  if (labels.includes(tagFor("testing"))) return { state: "testing", reason: "claimed by a test worker" };
  return { state: "needs-test", reason: reviewerEnabled ? "clean review, not tested on this commit" : "not tested on this commit" };
}
