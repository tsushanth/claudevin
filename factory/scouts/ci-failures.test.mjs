import { test } from "node:test";
import assert from "node:assert/strict";
import { scan, name } from "./ci-failures.mjs";
import { fakeGh } from "../../test/helpers.mjs";
import { INJECTION } from "./testkit.mjs";

const REPO = "acme/widgets";
const run = (over) => ({
  id: 1, name: "CI", path: ".github/workflows/ci.yml", workflow_id: 10, event: "push", conclusion: "failure",
  head_sha: "abcdef0123456789", html_url: "https://github.com/acme/widgets/actions/runs/1", ...over,
});

function gh(runs, { checks = [], jobs, log = "" } = {}) {
  return fakeGh([
    [`repos/${REPO}/actions/runs?`, { workflow_runs: runs }],
    [`actions/runs/1/jobs`, jobs ?? { jobs: [{ id: 77, name: "test", conclusion: "failure", steps: [{ name: "npm test", conclusion: "failure" }] }] }],
    [`actions/jobs/77/logs`, log],
    [`check-runs`, { check_runs: checks }],
  ]);
}

test("latest failed run of a workflow becomes a finding with fenced log tail", async () => {
  const g = gh([run({})], { log: `step output\n${INJECTION}\n` });
  const out = await scan({ repo: REPO, repoCfg: { default_branch: "main" }, deps: { gh: g } });
  assert.equal(name, "ci-failures");
  assert.equal(out.length, 1);
  const f = out[0];
  assert.equal(f.severity, 4);
  assert.ok(f.title.startsWith("Fix failing CI workflow: CI"));
  assert.ok(f.body.includes("job: test / failed step: npm test"));
  const at = f.body.indexOf(INJECTION);
  assert.ok(at > f.body.indexOf("```text") && at < f.body.lastIndexOf("```"));
  assert.ok(g.calls[0].joined.includes("branch=main") && g.calls[0].joined.includes("status=completed"));
  assert.ok(g.calls.every((c) => !c.joined.includes("graphql")));
});

test("an older failure is ignored when a newer run of the same workflow passed; pull_request runs are ignored", async () => {
  const out = await scan({
    repo: REPO,
    repoCfg: {},
    deps: { gh: gh([run({ id: 3, conclusion: "success" }), run({ id: 2, conclusion: "failure" }), run({ id: 4, workflow_id: 11, name: "PR", event: "pull_request" })]) },
  });
  assert.deepEqual(out, []);
});

test("keys are stable for the same workflow and differ between workflows", async () => {
  const a = await scan({ repo: REPO, repoCfg: {}, deps: { gh: gh([run({ id: 1 })]) } });
  const b = await scan({ repo: REPO, repoCfg: {}, deps: { gh: gh([run({ id: 1, head_sha: "ffff", html_url: "x" })]) } });
  const c = await scan({ repo: REPO, repoCfg: {}, deps: { gh: gh([run({ id: 1, name: "Lint", path: ".github/workflows/lint.yml", workflow_id: 12 })]) } });
  assert.equal(a[0].key, b[0].key);
  assert.notEqual(a[0].key, c[0].key);
});

test("failing check runs from other apps count, Actions check runs are not duplicated", async () => {
  const checks = [
    { name: "ci/external", status: "completed", conclusion: "failure", app: { slug: "other-ci" }, html_url: "https://example.com/c", output: { title: "Build broke", summary: INJECTION } },
    { name: "test", status: "completed", conclusion: "failure", app: { slug: "github-actions" } },
    { name: "lint", status: "completed", conclusion: "success", app: { slug: "other-ci" } },
  ];
  const out = await scan({ repo: REPO, repoCfg: {}, deps: { gh: gh([], { checks }), } });
  // no workflow runs, so head sha comes from the commits endpoint, which this fake lacks: no check findings
  assert.deepEqual(out, []);
  const g2 = fakeGh([
    [`repos/${REPO}/actions/runs?`, { workflow_runs: [run({ conclusion: "success" })] }],
    [`check-runs`, { check_runs: checks }],
  ]);
  const out2 = await scan({ repo: REPO, repoCfg: {}, deps: { gh: g2 } });
  assert.equal(out2.length, 1);
  assert.ok(out2[0].title.includes("ci/external"));
  assert.ok(out2[0].body.indexOf(INJECTION) > out2[0].body.indexOf("```text"));
});

test("log fetch failure still yields a finding", async () => {
  const g = fakeGh([
    [`repos/${REPO}/actions/runs?`, { workflow_runs: [run({})] }],
    [`actions/runs/1/jobs`, { code: 1, stderr: "nope" }],
    [`check-runs`, { check_runs: [] }],
  ]);
  const out = await scan({ repo: REPO, repoCfg: {}, deps: { gh: g } });
  assert.equal(out.length, 1);
  assert.ok(out[0].body.includes("no details available"));
});

test("a run whose failed jobs never started because of billing is not a finding; one that ran steps still is", async () => {
  const { clearBillingCache } = await import("../../lib/billing-checks.mjs");
  clearBillingCache();
  const billing = [{ message: "The job was not started because recent account payments have failed or your spending limit needs to be increased." }];
  const g = fakeGh([
    [`repos/${REPO}/actions/runs?`, { workflow_runs: [run({})] }],
    [`actions/runs/1/jobs`, { jobs: [{ id: 78, name: "test", conclusion: "failure", steps: [] }] }],
    [`check-runs/78/annotations`, billing],
    [`actions/jobs/78`, { id: 78, steps: [] }],
    [`check-runs?`, { check_runs: [] }],
  ]);
  assert.deepEqual(await scan({ repo: REPO, repoCfg: {}, deps: { gh: g } }), []);
  clearBillingCache();
  const ran = fakeGh([
    [`repos/${REPO}/actions/runs?`, { workflow_runs: [run({})] }],
    [`actions/runs/1/jobs`, { jobs: [{ id: 79, name: "test", conclusion: "failure", steps: [{ name: "npm test", conclusion: "failure" }] }] }],
    [`check-runs/79/annotations`, billing],
    [`actions/jobs/79`, { id: 79, steps: [{ name: "npm test" }] }],
    [`check-runs?`, { check_runs: [] }],
  ]);
  assert.equal((await scan({ repo: REPO, repoCfg: {}, deps: { gh: ran } })).length, 1);
});
