import test from "node:test";
import assert from "node:assert/strict";
import { useTempState } from "../test/helpers.mjs";
import { normalizeConfig } from "../lib/config.mjs";
import * as ledger from "../lib/ledger.mjs";
import { tick } from "./loop.mjs";
import { readObjectiveState } from "./objective.mjs";
import { fakeRun } from "./scouts/testkit.mjs";

const NOW = new Date("2026-12-07T12:00:00Z");
const METRIC = { name: "Installs", command: ["node", "m.mjs"], path: "installs", direction: "up", baseline: 100 };
const cfg = (repo = {}) =>
  normalizeConfig({ owner_login: "octo", repos: { "octo/app": { objective: { goal: "user_acquisition", statement: "reach 1000 installs a month", metric: METRIC }, ...repo }, "octo/plain": {} } });

function fakes(over = {}) {
  const calls = [];
  const deps = {
    config: cfg(),
    now: () => NOW,
    quotaPaused: () => ({ paused: false, until: null }),
    runScouts: async () => (calls.push("scouts"), { created: [], skipped: [] }),
    planGoals: async ({ repo }) => (calls.push(`plan:${repo}`), { epic_number: null, notes: "none" }),
    releaseTick: async () => (calls.push("release"), { actions: [] }),
    sendDigest: async () => ({ sent: false, reason: "not_due" }),
    queue: { list: () => [] },
    run: fakeRun(() => ({ code: 0, stdout: JSON.stringify({ installs: 140 }) })),
    ...over,
  };
  return { deps, calls };
}

test("a repo with an objective adds an objective step (snapshot, experiments) after release and exposes objectiveProgress", async () => {
  const st = useTempState();
  try {
    // an objective-tagged issue whose PR merged yesterday
    const day = 86400000;
    const ts = (d) => new Date(NOW.getTime() - d * day).toISOString();
    ledger.appendEvent({ type: "scout_issue_created", repo: "octo/app", scout: "ideas", key: "k", issue_number: 7, objective: true, category: "onboarding", ts: ts(3) });
    ledger.appendEvent({ type: "pr_opened", repo: "octo/app", task_id: "t", pr_number: 70, source_number: 7, ts: ts(2) });
    ledger.appendEvent({ type: "pr_merged", repo: "octo/app", pr_number: 70, merge_sha: "abc1234", ts: ts(1) });
    let progress;
    const { deps } = fakes({ sendDigest: async (d) => ((progress = await d.objectiveProgress?.()), { sent: false, reason: "not_due" }) });
    const s = await tick(deps);
    assert.deepEqual(s.errors, []);
    assert.deepEqual(s.ran.slice(0, 5), ["scouts", "planner", "release", "objective", "learn"]);
    assert.equal(s.objective.repos.length, 1);
    assert.equal(s.objective.repos[0].snapshot.value, 140);
    assert.equal(s.objective.repos[0].recorded[0].recorded, true);
    assert.equal(readObjectiveState("octo/app").experiments[0].category, "onboarding");
    assert.ok(ledger.readEvents({ type: "objective_metric" }).length === 1);
    assert.match(progress, /Objective for octo\/app: user acquisition/);
    assert.match(progress, /latest 140/);
    assert.ok(!s.ran.includes("self_improve"), "self_improve is off by default");
  } finally {
    st.cleanup();
  }
});

test("a failing objective step is logged as factory_error and the tick goes on", async () => {
  const st = useTempState();
  try {
    const { deps } = fakes({ runObjectiveTick: async () => { throw new Error("boom"); } });
    const s = await tick(deps);
    assert.deepEqual(s.errors.map((e) => [e.step, e.message]), [["objective", "boom"]]);
    assert.ok(s.ran.includes("learn") && s.ran.includes("release"));
    assert.equal(ledger.readEvents({ type: "factory_error" }).length, 1);
  } finally {
    st.cleanup();
  }
});

test("self_improve step runs only when enabled; proposal errors are contained", async () => {
  const st = useTempState();
  try {
    const config = cfg({ self_improve: { enabled: true } });
    const seen = [];
    const { deps } = fakes({
      config,
      settleProposals: async () => [],
      proposeImprovements: async ({ repo }) => (seen.push(repo), { status: "clock_started", proposal_path: null }),
    });
    const s = await tick(deps);
    assert.deepEqual(seen, ["octo/app"]);
    assert.ok(s.ran.indexOf("self_improve") > s.ran.indexOf("retro") && s.ran.indexOf("self_improve") < s.ran.indexOf("digest"));
    assert.deepEqual(s.self_improve.proposed, [{ repo: "octo/app", status: "clock_started", proposal_path: null }]);
    const s2 = await tick({ ...deps, proposeImprovements: async () => { throw new Error("model down"); } });
    assert.deepEqual(s2.errors.map((e) => [e.step, e.repo]), [["self_improve", "octo/app"]]);
  } finally {
    st.cleanup();
  }
});

test("without an objective or self_improve nothing changes in the tick", async () => {
  const st = useTempState();
  try {
    const { deps } = fakes({ config: normalizeConfig({ owner_login: "octo", repos: { "octo/app": {} } }) });
    const s = await tick(deps);
    assert.ok(!s.ran.includes("objective") && !s.ran.includes("self_improve"));
  } finally {
    st.cleanup();
  }
});
