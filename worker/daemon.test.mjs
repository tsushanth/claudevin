import test, { beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { useTempState } from "../test/helpers.mjs";
import { loadConfig } from "../lib/config.mjs";
import * as queue from "../lib/queue.mjs";
import { setQuotaPause } from "../lib/guard.mjs";
import { runOnce, dispatch, main, resetWaitLog } from "./daemon.mjs";

let state;
beforeEach(() => {
  state = useTempState();
});
afterEach(() => state.cleanup());

const cfg = (limits = {}) =>
  loadConfig({ owner_login: "owner", limits: { max_concurrent: 5, max_runs_per_day: 50, ...limits }, repos: { "acme/widgets": {} } });

const okResult = (outcome) => ({ outcome, pr_url: null, branch: null, cost_usd: 0, turns: 0, duration_ms: 1, notes: "", reject_reason: null });

function handlers() {
  const seen = [];
  const mk = (name, outcome) => async (task) => {
    seen.push([name, task.kind]);
    return okResult(outcome);
  };
  return {
    seen,
    runTask: mk("runTask", "pr_opened"),
    reviewer: { reviewPr: mk("reviewPr", "reviewed") },
    knowledge: { captureLesson: mk("captureLesson", "lesson_added"), generateWiki: mk("generateWiki", "wiki_updated"), getContext: () => "" },
    fanout: null,
    checkAll: async () => ({ ok: true, results: [] }), // no real gh or disk probe in tests
  };
}

const add = (kind, extra = {}) => queue.enqueue({ kind, repo: "acme/widgets", spec: { title: kind, body: "" }, ...extra });

test("dispatches each kind to its handler", async () => {
  const h = handlers();
  const kinds = ["issue", "comment", "scheduled", "child", "review", "lesson", "wiki"];
  for (const k of kinds) add(k);
  const r = await runOnce({ ...h, config: cfg({ max_concurrent: 10 }) });
  assert.equal(r.ran, 7);
  const byKind = Object.fromEntries(h.seen.map(([n, k]) => [k, n]));
  assert.deepEqual(byKind, {
    issue: "runTask",
    comment: "runTask",
    scheduled: "runTask",
    child: "runTask",
    review: "reviewPr",
    lesson: "captureLesson",
    wiki: "generateWiki",
  });
  assert.equal(queue.list({ status: "done" }).length, 7);
});

test("unknown kinds are marked skipped", async () => {
  const id = "t_20261207T000000_zzzz";
  const { queue: qdir } = (await import("../lib/paths.mjs")).ensureDirs();
  fs.writeFileSync(
    path.join(qdir, `${id}.json`),
    JSON.stringify({ id, kind: "mystery", repo: "acme/widgets", status: "running", created_at: new Date().toISOString(), started_at: new Date().toISOString(), priority: 5, attempt: 0, spec: {}, limits: {}, result: null }),
  );
  const out = await dispatch(queue.get(id), { ...handlers() });
  assert.equal(out.status, "skipped");
  assert.equal(out.result.reject_reason, "unknown_kind");
});

test("respects max_concurrent", async () => {
  const h = handlers();
  add("issue");
  add("issue", { dedupe_key: "b" });
  const config = cfg({ max_concurrent: 1 });
  assert.equal((await runOnce({ ...h, config })).ran, 1);
  assert.equal((await runOnce({ ...h, config })).ran, 1);
  assert.equal((await runOnce({ ...h, config })).ran, 0);
  // a task already running holds the slot
  add("issue", { dedupe_key: "c" });
  add("issue", { dedupe_key: "d" });
  queue.claimNext();
  const r = await runOnce({ ...h, config });
  assert.deepEqual(r, { ran: 0, reason: "max_concurrent" });
});

test("respects max_runs_per_day using the ledger", async () => {
  const h = handlers();
  for (const k of ["a", "b", "c"]) add("issue", { dedupe_key: k });
  const config = cfg({ max_runs_per_day: 2, max_concurrent: 5 });
  assert.equal((await runOnce({ ...h, config })).ran, 2);
  const r = await runOnce({ ...h, config });
  assert.equal(r.ran, 0);
  assert.equal(r.reason, "max_runs_per_day");
  assert.equal(queue.list({ status: "queued" }).length, 1);
});

test("review and lesson tasks still run after the daily cap is used up, and do not use it", async () => {
  const h = handlers();
  add("issue", { dedupe_key: "a" });
  add("issue", { dedupe_key: "b" });
  const config = cfg({ max_runs_per_day: 1, max_concurrent: 5 });
  assert.equal((await runOnce({ ...h, config })).ran, 1);
  add("lesson", { dedupe_key: "l1" });
  add("review", { dedupe_key: "r1" });
  const r = await runOnce({ ...h, config });
  assert.equal(r.ran, 2);
  assert.deepEqual(h.seen.map(([, k]) => k).sort(), ["issue", "lesson", "review"]);
  assert.equal(queue.list({ status: "queued" }).filter((t) => t.kind === "issue").length, 1);
  const again = await runOnce({ ...h, config });
  assert.equal(again.ran, 0);
  assert.equal(again.reason, "max_runs_per_day");
});

test("review and lesson tasks stop at four times the daily cap", async () => {
  const h = handlers();
  const config = cfg({ max_runs_per_day: 1, max_concurrent: 20 });
  for (let i = 0; i < 6; i++) add("lesson", { dedupe_key: "l" + i });
  const r = await runOnce({ ...h, config });
  assert.equal(r.ran, 6); // 6 > 4: the check happens once per pass, so the whole batch is claimed
  add("lesson", { dedupe_key: "late" });
  add("issue", { dedupe_key: "i" });
  const next = await runOnce({ ...h, config });
  assert.equal(next.ran, 1);
  assert.deepEqual(h.seen.at(-1), ["runTask", "issue"]);
  assert.equal(queue.list({ status: "queued" }).filter((t) => t.kind === "lesson").length, 1);
});

test("does nothing while the quota is paused", async () => {
  const h = handlers();
  add("issue");
  setQuotaPause(1);
  const r = await runOnce({ ...h, config: cfg() });
  assert.equal(r.ran, 0);
  assert.match(r.reason, /^quota_paused/);
  assert.equal(queue.list({ status: "queued" }).length, 1);
  assert.equal(h.seen.length, 0);
});

test("stale running tasks are failed first", async () => {
  const h = handlers();
  const t = add("issue");
  queue.claimNext();
  queue.update(t.id, { started_at: new Date(Date.now() - 3 * 3600 * 1000).toISOString() });
  await runOnce({ ...h, config: cfg({ timeout_min: 20 }) });
  const after = queue.get(t.id);
  assert.equal(after.status, "failed");
  assert.match(after.result.notes, /stale/);
});

test("a requeued result is not finished, a thrown error fails the task", async () => {
  const t = add("issue");
  const h = handlers();
  h.runTask = async () => {
    queue.requeue(t.id);
    return { ...okResult("failed"), requeued: true };
  };
  assert.equal((await runOnce({ ...h, config: cfg() })).ran, 1);
  assert.equal(queue.get(t.id).status, "queued");
  assert.equal(queue.get(t.id).attempt, 1);
  h.runTask = async () => {
    throw new Error("kaboom");
  };
  await runOnce({ ...h, config: cfg() });
  const after = queue.get(t.id);
  assert.equal(after.status, "failed");
  assert.match(after.result.notes, /kaboom/);
});

test("a finished child triggers the parent summary hook", async () => {
  const parent = add("issue", { dedupe_key: "p" });
  queue.claimNext();
  add("child", { parent_id: parent.id, dedupe_key: "c1" });
  const h = handlers();
  const calls = [];
  h.fanout = { postSummary: async (p) => calls.push(p.id) };
  await runOnce({ ...h, config: cfg({ max_concurrent: 5 }) });
  assert.deepEqual(calls, [parent.id]);
});

test("main --once runs a single pass and returns", async () => {
  const h = handlers();
  add("issue");
  await main(["--once"], { ...h, config: cfg() });
  assert.equal(queue.list({ status: "done" }).length, 1);
});

test("main loop stops on SIGTERM after the current pass", async () => {
  const h = handlers();
  const p = main([], { ...h, config: cfg(), loopMs: 60_000 });
  await new Promise((r) => setTimeout(r, 100));
  process.emit("SIGTERM");
  await p; // would hang for 60s if the signal were ignored
  assert.ok(true);
});

test("an issue with a Subtasks checklist is fanned out instead of run", async () => {
  const calls = [];
  const task = { id: "t_x", kind: "issue", repo: "acme/widgets", spec: { title: "epic", body: "## Subtasks\n- [ ] one\n- [ ] two" } };
  const d = {
    ...handlers(),
    queue,
    fanout: {
      planFanout: () => [{ title: "one" }, { title: "two" }],
      fanOut: async (t) => { calls.push(t.id); return { outcome: "fanned_out", notes: "2 children" }; },
    },
  };
  const out = await dispatch(task, d);
  assert.deepEqual(calls, ["t_x"]);
  assert.equal(out.status, "done");
  assert.equal(out.result.outcome, "fanned_out");
});

test("an issue without subtasks still goes to runTask", async () => {
  const h = handlers();
  const d = { ...h, queue, fanout: { planFanout: () => [], fanOut: async () => { throw new Error("must not run"); } } };
  const out = await dispatch({ id: "t_y", kind: "issue", repo: "acme/widgets", spec: { title: "x", body: "" } }, d);
  assert.equal(out.status, "done");
  assert.deepEqual(h.seen[0], ["runTask", "issue"]);
});

test("background mode returns before the tasks finish, so free slots can be refilled", async () => {
  const h = handlers();
  let release;
  const gate = new Promise((r) => (release = r));
  h.runTask = async () => {
    await gate;
    return okResult("pr_opened");
  };
  add("issue");
  add("issue");
  const d = { ...h, config: cfg({ max_concurrent: 3 }), background: true };
  const r1 = await runOnce(d);
  assert.equal(r1.ran, 2);
  assert.equal(queue.list({ status: "running" }).length, 2);
  add("issue");
  const r2 = await runOnce(d); // one free slot: starts the new task while the first two are still running
  assert.equal(r2.ran, 1);
  release();
  await Promise.all([r1.done, r2.done]);
  assert.equal(queue.list({ status: "done" }).length, 3);
});

// ---- resource gate (docs/RESOURCES.md)
const missing = (name, retry, detail = "low") => ({ ok: false, results: [{ name, ok: false, reason: `${name}_low`, retry_after_s: retry, detail }] });
const okAll = { ok: true, results: [] };

test("resource gate: a missing resource claims nothing, a recovered one lets work start", async () => {
  resetWaitLog();
  const t = add("issue");
  const h = handlers();
  let answer = missing("github", 90, "5 requests left, need 300; resets in 2 min");
  const asked = [];
  h.checkAll = async (names, cfg) => (asked.push([names, cfg.github.min_remaining]), answer);
  const logs = [];
  const d = { ...h, config: cfg(), log: (m) => logs.push(m) };
  const r1 = await runOnce(d);
  assert.deepEqual(r1, { ran: 0, reason: "waiting_for_github", retry_after_s: 90 });
  assert.equal(queue.get(t.id).status, "queued");
  assert.equal(h.seen.length, 0);
  assert.deepEqual(asked[0], [["github", "disk"], 300]);
  answer = okAll;
  const r2 = await runOnce(d);
  assert.equal(r2.ran, 1);
  assert.equal(queue.get(t.id).status, "done");
  assert.ok(logs.some((l) => /resources available again/.test(l)));
});

test("resource gate: logs once per change of reason, not on every pass", async () => {
  resetWaitLog();
  add("issue");
  const h = handlers();
  let answer = missing("github", 30);
  h.checkAll = async () => answer;
  const logs = [];
  const d = { ...h, config: cfg(), log: (m) => logs.push(m) };
  for (let i = 0; i < 4; i++) await runOnce(d);
  assert.equal(logs.filter((l) => /waiting for/.test(l)).length, 1);
  answer = missing("disk", 600);
  const r = await runOnce(d);
  assert.equal(r.reason, "waiting_for_disk");
  assert.equal(r.retry_after_s, 600);
  assert.equal(logs.filter((l) => /waiting for/.test(l)).length, 2);
});

test("resource gate: require_before_claim [] turns it off, and a full pool does not ask at all", async () => {
  resetWaitLog();
  add("issue");
  const h = handlers();
  let asks = 0;
  h.checkAll = async () => (asks++, missing("github", 30));
  const off = loadConfig({ owner_login: "owner", limits: { max_concurrent: 5, max_runs_per_day: 50 }, resources: { require_before_claim: [] }, repos: { "acme/widgets": {} } });
  assert.equal((await runOnce({ ...h, config: off })).ran, 1);
  assert.equal(asks, 0);
  add("issue");
  await runOnce({ ...h, config: cfg({ max_concurrent: 1 }), background: false }); // gate asks, finds github missing
  assert.equal(asks, 1);
  queue.claimNext(); // fill the only slot
  await runOnce({ ...h, config: cfg({ max_concurrent: 1 }) });
  assert.equal(asks, 1, "no gh call when there is no free slot anyway");
});
