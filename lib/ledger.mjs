// Append-only event log (JSON lines).
import fs from "node:fs";
import { ensureDirs } from "./paths.mjs";

/**
 * Append one event; adds `ts` (ISO) unless already present.
 * @param {object} ev
 * @returns {object} the stored event
 */
export function appendEvent(ev) {
  if (!ev || typeof ev !== "object" || typeof ev.type !== "string") {
    throw new Error("ledger event needs a string 'type'");
  }
  const { ledger } = ensureDirs();
  const full = { ts: new Date().toISOString(), ...ev };
  fs.appendFileSync(ledger, JSON.stringify(full) + "\n");
  return full;
}

function toMs(v) {
  if (v === undefined || v === null) return null;
  const ms = v instanceof Date ? v.getTime() : typeof v === "number" ? v : Date.parse(v);
  return Number.isNaN(ms) ? null : ms;
}

/**
 * Read events, optionally filtered.
 * @param {{since?:Date|string|number, type?:string|string[], repo?:string}} [filter]
 * @returns {object[]}
 */
export function readEvents({ since, type, repo } = {}) {
  const { ledger } = ensureDirs();
  let text;
  try {
    text = fs.readFileSync(ledger, "utf8");
  } catch (err) {
    if (err.code === "ENOENT") return [];
    throw err;
  }
  const sinceMs = toMs(since);
  const types = type === undefined ? null : Array.isArray(type) ? type : [type];
  const events = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    let ev;
    try {
      ev = JSON.parse(line);
    } catch {
      continue; // tolerate a torn or corrupt line
    }
    if (types && !types.includes(ev.type)) continue;
    if (repo && ev.repo !== repo) continue;
    if (sinceMs !== null) {
      const t = Date.parse(ev.ts);
      if (Number.isNaN(t) || t < sinceMs) continue;
    }
    events.push(ev);
  }
  return events;
}

/**
 * Task kinds that are cheap follow-ups to work that already happened (a review comment on a PR the harness
 * opened, a lesson captured from a merged PR). They do not count against `limits.max_runs_per_day`, so a
 * burst of lessons after a bulk merge cannot use up the day's allowance for real issue work. They are still
 * bounded: the worker stops claiming them at LIGHT_RUN_FACTOR times the daily cap (see worker/daemon.mjs).
 */
export const LIGHT_KINDS = Object.freeze(["review", "lesson"]);
export const LIGHT_RUN_FACTOR = 4;

/** True when a task kind is exempt from the daily run cap. */
export function isLightKind(kind) {
  return LIGHT_KINDS.includes(kind);
}

function startedToday(repo) {
  const midnight = new Date();
  midnight.setHours(0, 0, 0, 0);
  const started = readEvents({ since: midnight, type: "task_started", repo });
  const kindOf = new Map(started.map((e) => [e.task_id, e.kind]));
  const refunds = readEvents({ since: midnight, type: "task_deferred", repo }).filter((e) => e.refund_run === true);
  return { started, refunds, kindOf };
}

/**
 * Number of task_started events since local midnight that count against the daily run cap, minus the starts
 * that were given back: a task deferred before the model ran (task_deferred with refund_run true) did not use
 * a run. Review and lesson tasks (LIGHT_KINDS) are not counted; see lightRunsToday.
 * @param {string} [repo]
 * @returns {number}
 */
export function runsToday(repo) {
  const { started, refunds, kindOf } = startedToday(repo);
  const counted = started.filter((e) => !isLightKind(e.kind)).length;
  const refunded = refunds.filter((e) => !isLightKind(e.kind ?? kindOf.get(e.task_id))).length;
  return Math.max(0, counted - refunded);
}

/**
 * Review and lesson tasks started since local midnight (not counted by runsToday), minus refunds.
 * @param {string} [repo]
 * @returns {number}
 */
export function lightRunsToday(repo) {
  const { started, refunds, kindOf } = startedToday(repo);
  const counted = started.filter((e) => isLightKind(e.kind)).length;
  const refunded = refunds.filter((e) => isLightKind(e.kind ?? kindOf.get(e.task_id))).length;
  return Math.max(0, counted - refunded);
}

/** Queued tasks that count against the cap (everything except LIGHT_KINDS). */
export function cappedTasks(tasks) {
  return (tasks || []).filter((t) => !isLightKind(t.kind));
}
