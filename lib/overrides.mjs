// Temporary rate overrides ("turbo"): <state>/overrides.json raises how fast the factory runs
// until a deadline, then expires on its own. Only rate keys are allowed, each with a hard
// ceiling. Guardrails (autonomy, deny paths, allowlists, diff caps, secret scans, the quota pause)
// can never be changed from here.
import fs from "node:fs";
import path from "node:path";
import { stateDir } from "./paths.mjs";

/** key -> [min, max]. Anything else in the file is ignored. */
export const RATE_KEYS = {
  "limits.max_concurrent": [1, 8],
  "limits.max_runs_per_day": [1, 500],
  "schedule.poll_seconds": [15, 3600],
  "schedule.worker_seconds": [5, 600],
  "factory.tick_minutes": [1, 1440],
  "factory.max_new_issues_per_tick": [1, 20],
  "factory.max_open_agent_prs_per_repo": [1, 10],
};

/** What `agentctl turbo` applies when you give no numbers: as fast as the limits above allow sensibly. */
export const TURBO_DEFAULTS = {
  "limits.max_concurrent": 3,
  "limits.max_runs_per_day": 300,
  "schedule.poll_seconds": 60,
  "schedule.worker_seconds": 10,
  "factory.tick_minutes": 10,
  "factory.max_new_issues_per_tick": 6,
  "factory.max_open_agent_prs_per_repo": 4,
};

export function overridesFile() {
  return path.join(stateDir(), "overrides.json");
}

/**
 * Read the overrides file. Returns null when absent, malformed or expired.
 * @param {Date} [now]
 * @returns {{until:string, values:Object<string,number>, set_at?:string}|null}
 */
export function readOverrides(now = new Date()) {
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(overridesFile(), "utf8"));
  } catch {
    return null;
  }
  if (!raw || typeof raw !== "object" || typeof raw.until !== "string") return null;
  const until = new Date(raw.until);
  if (Number.isNaN(until.getTime()) || until.getTime() <= now.getTime()) return null;
  const values = {};
  for (const [k, [lo, hi]] of Object.entries(RATE_KEYS)) {
    const v = raw.values?.[k];
    if (Number.isFinite(v)) values[k] = Math.min(hi, Math.max(lo, Math.trunc(v)));
  }
  return Object.keys(values).length ? { until: until.toISOString(), values, set_at: raw.set_at } : null;
}

/**
 * Return a copy of `config` with active overrides applied. No file means the config is unchanged.
 * @param {object} config normalized config
 * @param {Date} [now]
 */
export function applyOverrides(config, now = new Date()) {
  const o = readOverrides(now);
  if (!o) return config;
  const out = { ...config, limits: { ...config.limits }, schedule: { ...config.schedule }, factory: { ...config.factory }, overrides_until: o.until };
  for (const [k, v] of Object.entries(o.values)) {
    const [section, key] = k.split(".");
    out[section][key] = v;
  }
  return out;
}

/**
 * Write the overrides file. `values` keys outside RATE_KEYS are rejected.
 * @param {{until:Date, values:Object<string,number>, now?:Date}} p
 */
export function writeOverrides({ until, values, now = new Date() }) {
  for (const k of Object.keys(values)) if (!(k in RATE_KEYS)) throw new Error(`overrides: ${k} is not an adjustable rate (allowed: ${Object.keys(RATE_KEYS).join(", ")})`);
  if (!(until instanceof Date) || Number.isNaN(until.getTime()) || until <= now) throw new Error("overrides: until must be a future time");
  const file = overridesFile();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ until: until.toISOString(), set_at: now.toISOString(), values }, null, 2) + "\n");
  fs.renameSync(tmp, file);
}

export function clearOverrides() {
  fs.rmSync(overridesFile(), { force: true });
}
