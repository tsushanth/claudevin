// Worker daemon: claims queued tasks and dispatches them by kind.
//   node worker/daemon.mjs          loop forever, one pass every 30 seconds
//   node worker/daemon.mjs --once   one pass, then exit
import { pathToFileURL } from "node:url";
import * as queueLib from "../lib/queue.mjs";
import * as guardLib from "../lib/guard.mjs";
import * as ledgerLib from "../lib/ledger.mjs";
import { loadConfig } from "../lib/config.mjs";
import { LIGHT_KINDS, LIGHT_RUN_FACTOR } from "../lib/ledger.mjs";
import { runTask as realRunTask } from "./run-task.mjs";
import { runLLM } from "../llm/index.mjs";
import { run as realRun } from "../lib/exec.mjs";
import * as githubLib from "../lib/github.mjs";
import { checkAll as realCheckAll, firstWait, waitingText, nextDelayMs, DEFAULT_REQUIRE_BEFORE_CLAIM } from "../lib/resources.mjs";

export const TASK_KINDS = ["issue", "comment", "scheduled", "child", "review", "lesson", "wiki"];
const IMPLEMENT_KINDS = ["issue", "comment", "scheduled", "child"];
const LOOP_MS = 30_000;

async function optionalImport(file) {
  try {
    return await import(file);
  } catch {
    return null;
  }
}

async function fillDeps(deps = {}) {
  const d = { ...deps };
  d.queue ??= queueLib;
  d.guard ??= guardLib;
  d.ledger ??= ledgerLib;
  d.github ??= githubLib;
  d.run ??= realRun;
  d.runTask ??= realRunTask;
  d.runClaude ??= (opts, cd) => runLLM(opts, { ...cd, run: d.run, claudeBin: d.claudeBin, config: d.config });
  d.config ??= loadConfig();
  d.log ??= (msg) => process.stderr.write(`[worker] ${msg}\n`);
  d.checkAll ??= realCheckAll;
  d.knowledge ??= {};
  if (!d.knowledge.captureLesson) Object.assign(d.knowledge, (await optionalImport("../knowledge/lessons.mjs")) || {});
  if (!d.knowledge.generateWiki) Object.assign(d.knowledge, (await optionalImport("../knowledge/wiki.mjs")) || {});
  if (!d.knowledge.getContext) Object.assign(d.knowledge, (await optionalImport("../knowledge/store.mjs")) || {});
  d.reviewer ??= (await optionalImport("../knowledge/reviewer.mjs")) || {};
  return d;
}

/**
 * Run one task by kind and return its result.
 * @param {object} task
 * @param {object} d filled dependencies
 * @returns {Promise<{status:"done"|"failed"|"skipped", result:object}>}
 */
export async function dispatch(task, d) {
  const empty = { outcome: "failed", pr_url: null, branch: null, cost_usd: 0, turns: 0, duration_ms: 0, notes: "", reject_reason: null };
  if (!TASK_KINDS.includes(task.kind)) {
    return { status: "skipped", result: { ...empty, outcome: "rejected", reject_reason: "unknown_kind", notes: `unknown task kind: ${String(task.kind).slice(0, 40)}` } };
  }
  // An issue with a "Subtasks" checklist is split into child tasks instead of run as one.
  if (task.kind === "issue" && !d.noFanout) {
    try {
      const fan = d.fanout || (await optionalImport("../fanout/fanout.mjs"));
      if (fan?.planFanout && fan.planFanout(task).length > 0) {
        const result = await fan.fanOut(task, { queue: d.queue, ledger: d.ledger, github: d.github, gh: d.gh });
        return { status: "done", result: { ...empty, outcome: "fanned_out", ...result } };
      }
    } catch (err) {
      return { status: "failed", result: { ...empty, notes: `fan-out failed: ${String(err?.message || err).slice(0, 200)}` } };
    }
  }
  let handler;
  if (IMPLEMENT_KINDS.includes(task.kind)) handler = d.runTask;
  else if (task.kind === "review") handler = d.reviewer.reviewPr;
  else if (task.kind === "lesson") handler = d.knowledge.captureLesson;
  else handler = d.knowledge.generateWiki;
  if (typeof handler !== "function") {
    return { status: "failed", result: { ...empty, notes: `no handler available for kind ${task.kind}` } };
  }
  const started = Date.now();
  try {
    const result = await handler(task, d);
    const r = { ...empty, ...result };
    if (!r.duration_ms) r.duration_ms = Date.now() - started;
    return { status: r.outcome === "failed" ? "failed" : "done", result: r };
  } catch (err) {
    return { status: "failed", result: { ...empty, duration_ms: Date.now() - started, notes: String(err?.message || err).slice(0, 300) } };
  }
}

// The last reason the worker waited for a resource, so the log gets one line per change and not one per pass.
let lastWait = null;
/** Forget the last wait reason (tests). */
export function resetWaitLog() {
  lastWait = null;
}

/**
 * Check what the worker needs before it claims anything (config.resources.require_before_claim).
 * @returns {Promise<null|{reason:string, retry_after_s:number}>} null when everything is available
 */
async function resourceGate(d) {
  const cfg = d.config.resources || {};
  const need = cfg.require_before_claim ?? DEFAULT_REQUIRE_BEFORE_CLAIM;
  let wait = null;
  if (need.length) {
    const check = await d.checkAll(need, cfg, { gh: d.gh, run: d.run, now: d.now });
    wait = firstWait(check);
  }
  if (!wait) {
    if (lastWait) d.log(`resources available again (was waiting for ${lastWait}); claiming resumes`);
    lastWait = null;
    return null;
  }
  const key = `${wait.name}:${wait.reason}`;
  if (lastWait !== key) {
    d.log(`waiting for ${wait.results.map(waitingText).join("; ")}; tasks stay queued, the worker looks again in ${Math.min(wait.retry_after_s, 120)} s`);
    lastWait = key;
  }
  return { reason: `waiting_for_${wait.name}`, retry_after_s: wait.retry_after_s };
}

/**
 * One pass: respect the quota pause, the daily cap and the concurrency cap, check that the resources the
 * worker needs exist (GitHub budget, disk), then claim and run tasks (in parallel up to the free slots).
 * @param {object} [deps]
 * @returns {Promise<{ran:number, reason?:string, retry_after_s?:number}>}
 */
export async function runOnce(deps = {}) {
  const d = await fillDeps(deps);
  const limits = d.config.limits || {};
  const maxConcurrent = limits.max_concurrent ?? 1;
  const maxPerDay = limits.max_runs_per_day ?? 6;
  const staleMs = ((limits.timeout_min ?? 20) + 10) * 60_000;

  d.queue.requeueStale(staleMs);

  const pause = d.guard.quotaPaused();
  if (pause.paused) return { ran: 0, reason: `quota_paused_until_${pause.until}` };

  const running = d.queue.list({ status: "running" }).length;
  const today = d.ledger.runsToday();
  const freeSlots = maxConcurrent - running;
  let capLeft = maxPerDay - today;

  // Review and lesson tasks (LIGHT_KINDS) do not count against the daily cap, so they can still run when the
  // cap is used up. They are bounded too: past LIGHT_RUN_FACTOR times the cap they stay queued until tomorrow.
  const lightDone = typeof d.ledger.lightRunsToday === "function" ? d.ledger.lightRunsToday() : 0;
  const lightFull = lightDone >= LIGHT_RUN_FACTOR * maxPerDay;
  const heavyKinds = TASK_KINDS.filter((k) => !LIGHT_KINDS.includes(k));
  const lightKinds = lightFull ? [] : TASK_KINDS.filter((k) => LIGHT_KINDS.includes(k));

  if (freeSlots <= 0) return { ran: 0, reason: "max_concurrent" };
  if (capLeft <= 0 && lightKinds.length === 0) return { ran: 0, reason: "max_runs_per_day" };

  // Nothing is claimed while a required resource is missing: the tasks stay queued and no model run is spent.
  const wait = await resourceGate(d);
  if (wait) return { ran: 0, ...wait };

  const claimed = [];
  for (let i = 0; i < freeSlots; i++) {
    const kinds = capLeft > 0 ? (lightFull ? heavyKinds : TASK_KINDS) : lightKinds;
    if (kinds.length === 0) break; // an empty list would mean "any kind" to the queue
    const task = d.queue.claimNext({ kinds });
    if (!task) break;
    claimed.push(task);
    if (!LIGHT_KINDS.includes(task.kind)) capLeft--;
  }

  // Cap used up and no review or lesson task was waiting: report the cap, as before.
  if (claimed.length === 0 && capLeft <= 0) return { ran: 0, reason: "max_runs_per_day" };

  const all = Promise.all(
    claimed.map(async (task) => {
      const { status, result } = await dispatch(task, d);
      if (result.requeued) return; // run-task already put it back in the queue
      try {
        d.queue.finish(task.id, status, result);
      } catch (err) {
        d.log(`could not finish ${task.id}: ${err.message}`);
        return;
      }
      if (task.parent_id) await notifyParent(task, d);
    }),
  );
  // In the daemon loop the passes must not wait for the slowest task of a batch, or free slots sit idle:
  // the caller gets the promise and keeps polling; running tasks count against the cap through the queue.
  if (d.background) return { ran: claimed.length, done: all };
  await all;
  return { ran: claimed.length };
}

// When a child finishes, let the fan-out module post its summary if all children are done.
async function notifyParent(task, d) {
  try {
    const fan = d.fanout || (await optionalImport("../fanout/fanout.mjs"));
    if (!fan?.postSummary) return;
    const parent = d.queue.get(task.parent_id);
    if (parent) await fan.postSummary(parent, { gh: d.gh, github: d.github, queue: d.queue });
  } catch (err) {
    d.log(`fan-out summary failed: ${String(err?.message || err).slice(0, 150)}`);
  }
}

// Seconds between passes come from config.schedule.worker_seconds (default 30), re-read each time.
function loopDelayMs() {
  try {
    return loadConfig().schedule.worker_seconds * 1000;
  } catch {
    return LOOP_MS;
  }
}

/**
 * Entry point. `--once` runs a single pass; otherwise loops every 30 seconds
 * until SIGTERM or SIGINT, finishing the current pass first.
 * @param {string[]} [argv]
 * @param {object} [deps]
 * @returns {Promise<void>}
 */
export async function main(argv = process.argv.slice(2), deps = {}) {
  const once = argv.includes("--once");
  let stop = false;
  let wake = null;
  const onSignal = () => {
    stop = true;
    if (wake) wake();
  };
  process.on("SIGTERM", onSignal);
  process.on("SIGINT", onSignal);
  const inflight = new Set();
  let waitSeconds;
  try {
    do {
      waitSeconds = undefined;
      try {
        const r = await runOnce(once ? deps : { ...deps, background: true });
        if (r.done) {
          inflight.add(r.done);
          r.done.finally(() => inflight.delete(r.done)).catch(() => {});
        }
        waitSeconds = r.retry_after_s;
        if (once) process.stdout.write(`${JSON.stringify({ ran: r.ran, ...(r.reason ? { reason: r.reason } : {}), ...(r.retry_after_s ? { retry_after_s: r.retry_after_s } : {}) })}\n`);
      } catch (err) {
        process.stderr.write(`[worker] pass failed: ${String(err?.message || err).slice(0, 300)}\n`);
      }
      if (once || stop) break;
      await new Promise((resolve) => {
        // Waiting for a resource: look again after min(retry_after_s, 120 s) instead of the normal delay.
        const t = setTimeout(resolve, deps.loopMs ?? nextDelayMs(waitSeconds, loopDelayMs()));
        wake = () => {
          clearTimeout(t);
          resolve();
        };
      });
      wake = null;
    } while (!stop);
  } finally {
    await Promise.allSettled([...inflight]); // finish running tasks before exiting
    process.off("SIGTERM", onSignal);
    process.off("SIGINT", onSignal);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    process.stderr.write(`${err?.stack || err}\n`);
    process.exit(1);
  });
}
