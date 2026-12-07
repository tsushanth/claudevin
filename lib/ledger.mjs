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
 * Number of task_started events since local midnight, minus the starts that were given back:
 * a task deferred before the model ran (task_deferred with refund_run true) did not use a run.
 * @param {string} [repo]
 * @returns {number}
 */
export function runsToday(repo) {
  const midnight = new Date();
  midnight.setHours(0, 0, 0, 0);
  const started = readEvents({ since: midnight, type: "task_started", repo }).length;
  const refunded = readEvents({ since: midnight, type: "task_deferred", repo }).filter((e) => e.refund_run === true).length;
  return Math.max(0, started - refunded);
}
