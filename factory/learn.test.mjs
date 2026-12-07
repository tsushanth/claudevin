import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { useTempState } from "../test/helpers.mjs";
import { computeWeights, weightFor, writeWeights, retro, retroFacts, weightsFile, proposalsFile } from "./learn.mjs";

const NOW = new Date("2026-12-07T12:00:00Z");
const REPO = "octo/app";
const T = (d) => new Date(NOW.getTime() - d * 86400000).toISOString();

/** n PRs for scout `scout`: issue numbers start at base, outcomes from `states`. */
function scoutRun({ scout, base, states, viaTasks = false }) {
  const events = [];
  const tasks = [];
  states.forEach((state, i) => {
    const issue = base + i;
    const pr = base + 100 + i;
    const task_id = `t_${scout}_${i}`;
    events.push({ type: "scout_issue_created", repo: REPO, issue_number: issue, scout, key: String(i), ts: T(20) });
    events.push({ type: "task_enqueued", task_id, repo: REPO, kind: "issue", ts: T(19) });
    events.push({ type: "pr_opened", task_id, repo: REPO, pr_number: pr, ...(viaTasks ? {} : { source_number: issue }), ts: T(18) });
    if (viaTasks) tasks.push({ id: task_id, kind: "issue", source: { type: "issue", number: issue } });
    if (state === "merged") events.push({ type: "pr_merged", repo: REPO, pr_number: pr, ts: T(5) });
    else if (state === "closed") events.push({ type: "pr_closed", repo: REPO, pr_number: pr, ts: T(5) });
  });
  return { events, tasks };
}

test("weightFor: neutral under 3 outcomes, linear otherwise, clamped", () => {
  assert.equal(weightFor(0, 0), 1);
  assert.equal(weightFor(2, 0), 1);
  assert.equal(weightFor(1, 1), 1);
  assert.equal(weightFor(3, 0), 1.5);
  assert.equal(weightFor(0, 3), 0.2);
  assert.equal(weightFor(2, 2), 0.85);
  assert.equal(weightFor(1, 2), 0.633);
});

test("computeWeights joins scout issues to PR outcomes via source_number", () => {
  const good = scoutRun({ scout: "failing-tests", base: 10, states: ["merged", "merged", "merged", "merged"] });
  const bad = scoutRun({ scout: "todo-debt", base: 50, states: ["closed", "closed", "merged"] });
  const few = scoutRun({ scout: "deps", base: 80, states: ["merged", "closed"] });
  const w = computeWeights({ events: [...good.events, ...bad.events, ...few.events], now: NOW });
  assert.equal(w.window_days, 30);
  assert.equal(w.byScout["failing-tests"], 1.5);
  assert.equal(w.byScout["todo-debt"], 0.633);
  assert.equal(w.byScout.deps, 1);
  assert.equal(w.byKind.issue, weightFor(6, 3) );
  assert.deepEqual(w.stats.byScout["todo-debt"], { merged: 1, closed: 2 });
});

test("computeWeights falls back to the queue task source when source_number is missing", () => {
  const run = scoutRun({ scout: "ci-failures", base: 10, states: ["closed", "closed", "closed"], viaTasks: true });
  const without = computeWeights({ events: run.events, now: NOW });
  assert.deepEqual(without.byScout, { "ci-failures": 1 }, "no join possible without tasks or source_number");
  const withTasks = computeWeights({ events: run.events, tasks: run.tasks, now: NOW });
  assert.equal(withTasks.byScout["ci-failures"], 0.2);
});

test("outcomes count once per PR, merged wins, open PRs and old outcomes are ignored", () => {
  const run = scoutRun({ scout: "deps", base: 10, states: ["merged", "merged", "open"] });
  const dup = [
    ...run.events,
    { type: "pr_merged", repo: REPO, pr_number: 110, ts: T(4), auto: true },
    { type: "pr_closed", repo: REPO, pr_number: 110, ts: T(3) },
    { type: "pr_merged", repo: REPO, pr_number: 111, ts: T(4) },
  ];
  const w = computeWeights({ events: dup, now: NOW });
  assert.deepEqual(w.stats.byScout.deps, { merged: 2, closed: 0 });
  const old = scoutRun({ scout: "deps", base: 10, states: ["closed", "closed", "closed"] });
  old.events.forEach((e) => { if (e.type === "pr_closed") e.ts = T(40); });
  assert.deepEqual(computeWeights({ events: old.events, now: NOW }).byScout, { deps: 1 });
});

test("PRs without a factory issue only count toward kinds", () => {
  const events = [];
  for (let i = 0; i < 3; i++) {
    events.push({ type: "task_enqueued", task_id: `t${i}`, repo: REPO, kind: "comment", ts: T(10) });
    events.push({ type: "pr_opened", task_id: `t${i}`, repo: REPO, pr_number: i + 1, source_number: 900 + i, ts: T(9) });
    events.push({ type: "pr_merged", repo: REPO, pr_number: i + 1, ts: T(8) });
  }
  const w = computeWeights({ events, now: NOW });
  assert.deepEqual(w.byScout, {});
  assert.equal(w.byKind.comment, 1.5);
  assert.deepEqual(computeWeights({ events: [], now: NOW }).byScout, {});
});

test("writeWeights writes <state>/factory/weights.json", () => {
  const st = useTempState();
  try {
    const file = writeWeights({ byScout: { a: 1.2 }, byKind: { issue: 0.9 }, window_days: 30, stats: { x: 1 } }, { now: NOW });
    assert.equal(file, weightsFile());
    const j = JSON.parse(fs.readFileSync(file, "utf8"));
    assert.deepEqual(j.byScout, { a: 1.2 });
    assert.deepEqual(j.byKind, { issue: 0.9 });
    assert.equal(j.computed_at, NOW.toISOString());
    assert.equal(j.stats, undefined);
  } finally {
    st.cleanup();
  }
});

test("retro without a model writes facts only, appends, and never touches anything else", async () => {
  const st = useTempState();
  try {
    const events = [
      { type: "pr_opened", repo: REPO, pr_number: 1, ts: T(2) },
      { type: "release_decision", repo: REPO, pr_number: 1, codes: ["autonomy_draft_only", "risk_not_low"], ts: T(1) },
      { type: "factory_error", step: "x", ts: T(1) },
    ];
    const r1 = await retro({ events, deps: { now: NOW } });
    assert.equal(r1.model_status, "not_requested");
    assert.equal(r1.file, proposalsFile());
    const text = fs.readFileSync(proposalsFile(), "utf8");
    assert.match(text, /^# Factory proposals/);
    assert.match(text, /Proposals only/);
    assert.match(text, /prs_opened: 1/);
    assert.match(text, /risk_not_low/);
    await retro({ events, deps: { now: new Date(NOW.getTime() + 7 * 86400000) } });
    assert.equal((fs.readFileSync(proposalsFile(), "utf8").match(/^## Retro /gm) || []).length, 2);
    assert.equal(retroFacts({ events, now: NOW }).facts.factory_errors, 1);
  } finally {
    st.cleanup();
  }
});

test("retro with a model: read-only tools, data fenced, secrets withheld, quota respected", async () => {
  const st = useTempState();
  try {
    let seen;
    const runClaude = async (opts) => {
      seen = opts;
      return { ok: true, text: "## What worked\n- ok <!-- hidden -->\n\u2014 fine", quota: false };
    };
    const r = await retro({ events: [], deps: { now: NOW, runClaude, guard: { quotaPaused: () => ({ paused: false }), scanForSecrets: () => [] } } });
    assert.equal(r.model_status, "ok");
    assert.deepEqual(seen.allowedTools, ["Read", "Glob", "Grep"]);
    assert.ok(seen.disallowedTools.includes("Bash"));
    assert.match(seen.prompt, /<facts>/);
    assert.doesNotMatch(r.markdown, /<!--|\u2014/);

    const leaky = async () => ({ ok: true, text: "key sk-ant-" + "a1".repeat(20), quota: false });
    const r2 = await retro({ events: [], deps: { now: NOW, runClaude: leaky } });
    assert.equal(r2.model_status, "withheld_secret");
    assert.doesNotMatch(fs.readFileSync(proposalsFile(), "utf8"), /sk-ant-/);

    let called = false;
    const r3 = await retro({ events: [], deps: { now: NOW, runClaude: async () => { called = true; return {}; }, guard: { quotaPaused: () => ({ paused: true }) } } });
    assert.equal(r3.model_status, "skipped_quota");
    assert.equal(called, false);

    let paused = 0;
    const quota = async () => ({ ok: false, text: "usage limit", quota: true });
    const r4 = await retro({ events: [], deps: { now: NOW, runClaude: quota, guard: { quotaPaused: () => ({ paused: false }), setQuotaPause: () => { paused += 1; }, scanForSecrets: () => [] } } });
    assert.equal(r4.model_status, "skipped_quota");
    assert.equal(paused, 1);

    const boom = async () => { throw new Error("spawn failed"); };
    assert.equal((await retro({ events: [], deps: { now: NOW, runClaude: boom } })).model_status, "skipped_failed");
  } finally {
    st.cleanup();
  }
});
