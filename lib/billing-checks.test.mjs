import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { isBillingBlocked, markBillingBlocked, clearBillingCache, LOCAL_CI_CONTEXT } from "./billing-checks.mjs";
import { normalizeChecks } from "../factory/policy.mjs";

const REPO = "acme/widgets";
// The real shape seen on tsushanth/realtime-tts on 2026-12-17: one failure annotation on path .github, a job with no steps.
const BILLING_MSG = "The job was not started because recent account payments have failed or your spending limit needs to be increased. Please check the 'Billing & plans' section in your settings";
const failedRun = (id, over = {}) => ({ id, name: `job${id}`, status: "completed", conclusion: "failure", app: { slug: "github-actions" }, output: { annotations_count: 1 }, ...over });

function getter({ anns = {}, jobs = {}, fail = false } = {}) {
  const calls = [];
  const get = async (p) => {
    calls.push(p);
    if (fail) throw new Error("api down");
    let m;
    if ((m = p.match(/check-runs\/(\d+)\/annotations/))) return anns[m[1]] ?? [];
    if ((m = p.match(/actions\/jobs\/(\d+)$/))) return jobs[m[1]] ?? null;
    throw new Error(`no route ${p}`);
  };
  get.calls = calls;
  return get;
}
const billingWorld = (id) => getter({ anns: { [id]: [{ annotation_level: "failure", path: ".github", message: BILLING_MSG }] }, jobs: { [id]: { id, steps: [] } } });

beforeEach(() => clearBillingCache());

test("a failed Actions job with the billing annotation and no steps is billing-blocked", async () => {
  assert.equal(await isBillingBlocked(REPO, failedRun(1), billingWorld(1)), true);
});

test("not billing-blocked: steps ran, a different annotation, a passing run, another app, no annotations", async () => {
  const ranSteps = getter({ anns: { 2: [{ message: BILLING_MSG }] }, jobs: { 2: { steps: [{ name: "npm test" }] } } });
  assert.equal(await isBillingBlocked(REPO, failedRun(2), ranSteps), false, "the job ran steps: a real failure");
  const other = getter({ anns: { 3: [{ message: "Process completed with exit code 1." }] }, jobs: { 3: { steps: [] } } });
  assert.equal(await isBillingBlocked(REPO, failedRun(3), other), false);
  const g = billingWorld(4);
  assert.equal(await isBillingBlocked(REPO, failedRun(4, { conclusion: "success" }), g), false);
  assert.equal(await isBillingBlocked(REPO, failedRun(4, { app: { slug: "other-ci" } }), g), false);
  assert.equal(await isBillingBlocked(REPO, failedRun(4, { output: { annotations_count: 0 } }), g), false);
  assert.equal(g.calls.length, 0, "no API calls for runs that cannot be billing-blocked");
});

test("a read error leaves the run a failure and is not cached; a real answer is cached", async () => {
  assert.equal(await isBillingBlocked(REPO, failedRun(5), getter({ fail: true })), false);
  const g = billingWorld(5);
  assert.equal(await isBillingBlocked(REPO, failedRun(5), g), true, "asked again after the error");
  assert.equal(await isBillingBlocked(REPO, failedRun(5), g), true);
  assert.equal(g.calls.length, 2, "second answer came from the cache (one annotations + one jobs call)");
});

test("markBillingBlocked flags only the billing runs", async () => {
  const runs = [failedRun(6), failedRun(7, { conclusion: "success" })];
  await markBillingBlocked(REPO, runs, billingWorld(6));
  assert.equal(runs[0].billing_blocked, true);
  assert.equal(runs[1].billing_blocked, undefined);
});

const blocked = { name: "test", status: "completed", conclusion: "failure", billing_blocked: true };
const local = (state) => ({ context: LOCAL_CI_CONTEXT, state });
test("normalizeChecks: a billing run takes the local-ci state (success drops it, pending, failure, error, none)", () => {
  assert.deepEqual(normalizeChecks({ check_runs: [blocked], statuses: [local("success")] }), [{ name: LOCAL_CI_CONTEXT, state: "success" }]);
  assert.deepEqual(normalizeChecks({ check_runs: [blocked], statuses: [local("pending")] }).map((c) => [c.name, c.state, !!c.billing]), [["test", "pending", true], [LOCAL_CI_CONTEXT, "pending", false]]);
  assert.deepEqual(normalizeChecks({ check_runs: [blocked], statuses: [local("failure")] }).map((c) => [c.name, c.state, !!c.billing]), [["test", "failure", true], [LOCAL_CI_CONTEXT, "failure", false]]);
  assert.deepEqual(normalizeChecks({ check_runs: [blocked], statuses: [local("error")] })[0], { name: "test", state: "failure", billing: true });
  assert.deepEqual(normalizeChecks({ check_runs: [blocked], statuses: [] }), [{ name: "test", state: "failure", billing: true }]);
});

test("normalizeChecks: real failures are unchanged even with local-ci success; only an exact local-ci context counts", () => {
  const real = { name: "lint", status: "completed", conclusion: "failure" };
  assert.deepEqual(normalizeChecks({ check_runs: [blocked, real], statuses: [local("success")] }).map((c) => [c.name, c.state]), [["lint", "failure"], [LOCAL_CI_CONTEXT, "success"]]);
  assert.equal(normalizeChecks({ check_runs: [blocked], statuses: [{ context: "local-ci/extra", state: "success" }] })[0].state, "failure");
  assert.equal(normalizeChecks({ check_runs: [blocked], statuses: [{ context: "Local-CI", state: "success" }] })[0].state, "failure");
});

test("the newest local-ci status decides (the status API lists newest first)", () => {
  const out = normalizeChecks({ check_runs: [blocked], statuses: [local("success")] });
  assert.equal(out.some((c) => c.name === "test"), false);
  assert.equal(normalizeChecks({ check_runs: [blocked], statuses: [local("pending"), local("success")] })[0].state, "pending");
});
