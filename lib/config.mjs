// Load and validate config/repos.json. Errors name the offending field.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { applyOverrides } from "./overrides.mjs";

const PKG_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DEFAULT_DENY = [".github/", "**/.env*", "**/*.pem", "**/*.key", "**/id_rsa*"];
const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
/** Autonomy ladder: the only two accepted values. Anything else is a config error. */
export const AUTONOMY_LEVELS = ["draft_only", "auto_merge_low_risk"];
export const MERGE_METHODS = ["squash", "merge", "rebase"];
const DEFAULT_LOW_RISK_GLOBS = ["**/*.test.*", "**/test/**", "**/tests/**", "docs/**", "**/*.md"];

function fail(field, msg) {
  throw new Error(`config: ${field} ${msg}`);
}
const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

function posInt(v, field, dflt) {
  if (v === undefined) return dflt;
  if (!Number.isInteger(v) || v <= 0) fail(field, "must be a positive integer");
  return v;
}
function str(v, field, dflt) {
  if (v === undefined) return dflt;
  if (typeof v !== "string" || !v.trim()) fail(field, "must be a non-empty string");
  return v;
}
function bool(v, field, dflt) {
  if (v === undefined) return dflt;
  if (typeof v !== "boolean") fail(field, "must be true or false");
  return v;
}
function strList(v, field, dflt) {
  if (v === undefined) return [...dflt];
  if (!Array.isArray(v) || v.some((x) => typeof x !== "string" || !x)) fail(field, "must be an array of non-empty strings");
  return [...v];
}
function cmdList(v, field) {
  if (v === undefined) return [];
  if (!Array.isArray(v)) fail(field, "must be an array of commands (each an array of strings)");
  v.forEach((c, i) => {
    if (!Array.isArray(c) || !c.length || c.some((x) => typeof x !== "string")) {
      fail(`${field}[${i}]`, "must be a non-empty array of strings (argv, no shell)");
    }
  });
  return v.map((c) => [...c]);
}

function oneOf(v, field, allowed, dflt) {
  if (v === undefined) return dflt;
  if (typeof v !== "string" || !allowed.includes(v)) fail(field, `must be one of ${allowed.map((a) => JSON.stringify(a)).join(", ")}`);
  return v;
}
/** A single command as argv (no shell), or null. */
function argvOrNull(v, field) {
  if (v === undefined || v === null) return null;
  if (!Array.isArray(v) || !v.length || v.some((x) => typeof x !== "string" || !x)) {
    fail(field, "must be null or a non-empty array of strings (argv, no shell)");
  }
  return [...v];
}

function normalizeFactory(raw) {
  if (raw !== undefined && !isObj(raw)) fail("factory", "must be an object");
  const f = raw || {};
  return {
    tick_minutes: posInt(f.tick_minutes, "factory.tick_minutes", 60),
    max_open_agent_prs_per_repo: posInt(f.max_open_agent_prs_per_repo, "factory.max_open_agent_prs_per_repo", 2),
    max_new_issues_per_tick: posInt(f.max_new_issues_per_tick, "factory.max_new_issues_per_tick", 2),
    notify_command: argvOrNull(f.notify_command, "factory.notify_command"),
  };
}

const IDEAS_KEYS = ["metrics", "competitors", "max_ideas", "min_days_between_runs"];
const IDEAS_COMPETITOR_KEYS = ["names", "store_urls", "queries", "refresh_days", "snapshot_command"];

function boundedStrList(v, field, maxItems, maxLen) {
  const list = strList(v, field, []);
  if (list.length > maxItems) fail(field, `must have at most ${maxItems} entries`);
  if (list.some((x) => x.length > maxLen)) fail(field, `entries must be at most ${maxLen} characters`);
  return list;
}

function httpsUrl(v, field) {
  let u;
  try {
    u = new URL(v);
  } catch {
    fail(field, `${JSON.stringify(v)} is not a valid URL`);
  }
  if (u.protocol !== "https:") fail(field, "must be an https URL");
  if (u.username || u.password) fail(field, "must not contain credentials (the config holds no secrets)");
  return v;
}

/** scouts.ideas: metrics adapter, competitors, run limits. Null when absent. See docs/IDEAS.md. */
function normalizeIdeas(raw, f) {
  if (raw === undefined || raw === null) return null;
  if (!isObj(raw)) fail(f, "must be null or an object");
  for (const k of Object.keys(raw)) if (!IDEAS_KEYS.includes(k)) fail(`${f}.${k}`, `is not a known key (${IDEAS_KEYS.join(", ")})`);
  let metrics = null;
  if (raw.metrics !== undefined && raw.metrics !== null) {
    if (!isObj(raw.metrics)) fail(`${f}.metrics`, "must be null or an object");
    for (const k of Object.keys(raw.metrics)) if (!["command", "timeout_ms"].includes(k)) fail(`${f}.metrics.${k}`, "is not a known key (command, timeout_ms)");
    const command = argvOrNull(raw.metrics.command, `${f}.metrics.command`);
    if (!command) fail(`${f}.metrics.command`, "is required (argv array, no shell)");
    const timeout_ms = posInt(raw.metrics.timeout_ms, `${f}.metrics.timeout_ms`, 30_000);
    if (timeout_ms > 300_000) fail(`${f}.metrics.timeout_ms`, "must be at most 300000");
    metrics = { command, timeout_ms };
  }
  let competitors = null;
  if (raw.competitors !== undefined && raw.competitors !== null) {
    const c = raw.competitors;
    if (!isObj(c)) fail(`${f}.competitors`, "must be null or an object");
    for (const k of Object.keys(c)) if (!IDEAS_COMPETITOR_KEYS.includes(k)) fail(`${f}.competitors.${k}`, `is not a known key (${IDEAS_COMPETITOR_KEYS.join(", ")})`);
    const store_urls = boundedStrList(c.store_urls, `${f}.competitors.store_urls`, 20, 500);
    store_urls.forEach((u, i) => httpsUrl(u, `${f}.competitors.store_urls[${i}]`));
    const refresh_days = posInt(c.refresh_days, `${f}.competitors.refresh_days`, 7);
    if (refresh_days > 365) fail(`${f}.competitors.refresh_days`, "must be at most 365");
    competitors = {
      names: boundedStrList(c.names, `${f}.competitors.names`, 20, 100),
      store_urls,
      queries: boundedStrList(c.queries, `${f}.competitors.queries`, 10, 200),
      refresh_days,
      snapshot_command: argvOrNull(c.snapshot_command, `${f}.competitors.snapshot_command`),
    };
  }
  const max_ideas = posInt(raw.max_ideas, `${f}.max_ideas`, 3);
  if (max_ideas > 10) fail(`${f}.max_ideas`, "must be at most 10");
  return {
    metrics,
    competitors,
    max_ideas,
    min_days_between_runs: posInt(raw.min_days_between_runs, `${f}.min_days_between_runs`, 7),
  };
}

function normalizeScouts(raw, f) {
  if (raw !== undefined && !isObj(raw)) fail(f, "must be an object");
  const s = raw || {};
  if (s.error_feed !== undefined && s.error_feed !== null && !isObj(s.error_feed)) fail(`${f}.error_feed`, "must be null or an object");
  return {
    enabled: strList(s.enabled, `${f}.enabled`, []),
    error_feed: s.error_feed ?? null,
    ideas: normalizeIdeas(s.ideas, `${f}.ideas`),
    max_issue_title: posInt(s.max_issue_title, `${f}.max_issue_title`, 120),
  };
}

function normalizeRelease(raw, f) {
  if (raw !== undefined && !isObj(raw)) fail(f, "must be an object");
  const r = raw || {};
  return {
    merge_method: oneOf(r.merge_method, `${f}.merge_method`, MERGE_METHODS, "squash"),
    require_reviewer_clean: bool(r.require_reviewer_clean, `${f}.require_reviewer_clean`, true),
    low_risk_globs: strList(r.low_risk_globs, `${f}.low_risk_globs`, DEFAULT_LOW_RISK_GLOBS),
    max_low_risk_lines: posInt(r.max_low_risk_lines, `${f}.max_low_risk_lines`, 120),
    post_merge_check: cmdList(r.post_merge_check, `${f}.post_merge_check`),
    revert_on_failure: bool(r.revert_on_failure, `${f}.revert_on_failure`, true),
    deploy_command: argvOrNull(r.deploy_command, `${f}.deploy_command`),
  };
}

/** Non-secret environment extras for setup/test commands and the model's shell (e.g. ANDROID_HOME, JAVA_HOME). */
function normalizeEnv(v, field) {
  if (v === undefined) return {};
  if (!isObj(v)) fail(field, "must be an object of string values");
  const out = {};
  for (const [k, val] of Object.entries(v)) {
    if (!/^[A-Z_][A-Z0-9_]*$/.test(k)) fail(`${field}.${k}`, "name must be UPPER_SNAKE_CASE");
    if (/KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL|AUTH/i.test(k)) fail(`${field}.${k}`, "secrets do not belong in the config; this block is for non-secret paths and flags");
    if (typeof val !== "string") fail(`${field}.${k}`, "must be a string");
    out[k] = val;
  }
  return out;
}

/**
 * Validate and fill defaults for a parsed config object.
 * @param {object} raw
 * @returns {object}
 */
export function normalizeConfig(raw) {
  if (!isObj(raw)) fail("(root)", "must be a JSON object");
  const owner_login = str(raw.owner_login, "owner_login");
  if (owner_login === undefined) fail("owner_login", "is required");

  if (raw.limits !== undefined && !isObj(raw.limits)) fail("limits", "must be an object");
  const l = raw.limits || {};
  const limits = {
    max_concurrent: posInt(l.max_concurrent, "limits.max_concurrent", 1),
    max_runs_per_day: posInt(l.max_runs_per_day, "limits.max_runs_per_day", 6),
    max_turns: posInt(l.max_turns, "limits.max_turns", 40),
    timeout_min: posInt(l.timeout_min, "limits.timeout_min", 20),
    quota_pause_hours: posInt(l.quota_pause_hours, "limits.quota_pause_hours", 6),
  };

  if (raw.repos !== undefined && !isObj(raw.repos)) fail("repos", "must be an object keyed by owner/name");
  const repos = {};
  for (const [name, r] of Object.entries(raw.repos || {})) {
    const f = `repos["${name}"]`;
    if (!REPO_RE.test(name)) fail(f, 'key must look like "owner/name"');
    if (!isObj(r)) fail(f, "must be an object");
    if (r.wiki !== undefined && !isObj(r.wiki)) fail(`${f}.wiki`, "must be an object");
    if (r.reviewer !== undefined && !isObj(r.reviewer)) fail(`${f}.reviewer`, "must be an object");
    const wiki = r.wiki || {};
    const reviewer = r.reviewer || {};
    const userDeny = strList(r.deny_paths, `${f}.deny_paths`, []);
    repos[name] = {
      name,
      enabled: bool(r.enabled, `${f}.enabled`, true),
      default_branch: str(r.default_branch, `${f}.default_branch`, "main"),
      label: str(r.label, `${f}.label`, "claude-agent"),
      allowed_actors: strList(r.allowed_actors, `${f}.allowed_actors`, [owner_login]),
      setup_commands: cmdList(r.setup_commands, `${f}.setup_commands`),
      test_commands: cmdList(r.test_commands, `${f}.test_commands`),
      allowed_bash: strList(r.allowed_bash, `${f}.allowed_bash`, []),
      deny_paths: [...new Set([...DEFAULT_DENY, ...userDeny])],
      max_diff_lines: posInt(r.max_diff_lines, `${f}.max_diff_lines`, 150),
      wiki: {
        enabled: bool(wiki.enabled, `${f}.wiki.enabled`, false),
        cron: str(wiki.cron, `${f}.wiki.cron`, "weekly"),
      },
      reviewer: {
        enabled: bool(reviewer.enabled, `${f}.reviewer.enabled`, true),
        branch_prefixes: strList(reviewer.branch_prefixes, `${f}.reviewer.branch_prefixes`, ["claude/"]),
      },
      // Factory layer (docs/FACTORY.md). Defaults do nothing: draft_only, no scouts, no deploy.
      env: normalizeEnv(r.env, `${f}.env`),
      goals_file: str(r.goals_file, `${f}.goals_file`, "GOALS.md"),
      autonomy: oneOf(r.autonomy, `${f}.autonomy`, AUTONOMY_LEVELS, "draft_only"),
      scouts: normalizeScouts(r.scouts, `${f}.scouts`),
      release: normalizeRelease(r.release, `${f}.release`),
    };
    if (!repos[name].allowed_actors.length) fail(`${f}.allowed_actors`, "must not be empty");
  }
  // Model backend (docs/PROVIDERS.md). Passed through as written; llm/index.mjs validates the shape.
  if (raw.llm !== undefined && !isObj(raw.llm)) fail("llm", "must be an object");
  // How often the long-running jobs wake up. Re-read on every cycle, so changes apply without a restart.
  if (raw.schedule !== undefined && !isObj(raw.schedule)) fail("schedule", "must be an object");
  const sc = raw.schedule || {};
  const schedule = {
    poll_seconds: posInt(sc.poll_seconds, "schedule.poll_seconds", 300),
    worker_seconds: posInt(sc.worker_seconds, "schedule.worker_seconds", 30),
  };
  return { owner_login, limits, schedule, factory: normalizeFactory(raw.factory), llm: raw.llm || {}, repos };
}

/**
 * Load the config file (default config/repos.json, env CLAUDEVIN_CONFIG
 * overrides). An already-parsed object is also accepted (handy in tests).
 * @param {string|object} [file]
 * @returns {object}
 */
export function loadConfig(file) {
  if (isObj(file)) return normalizeConfig(file);
  const target = file || process.env.CLAUDEVIN_CONFIG || process.env["SWE_AGENT" + "_CONFIG"] || path.join(PKG_ROOT, "config", "repos.json");
  let text;
  try {
    text = fs.readFileSync(target, "utf8");
  } catch (err) {
    if (err.code === "ENOENT") {
      throw new Error(`config: file not found: ${target} (copy config/repos.example.json to config/repos.json)`);
    }
    throw new Error(`config: cannot read ${target}: ${err.message}`);
  }
  let raw;
  try {
    raw = JSON.parse(text);
  } catch (err) {
    throw new Error(`config: ${target} is not valid JSON: ${err.message}`);
  }
  // Temporary "turbo" rate overrides from the state dir (rate keys only, expire by themselves).
  return applyOverrides(normalizeConfig(raw));
}

/**
 * Config for one repo, or null when missing or disabled.
 * @param {object} config
 * @param {string} repo "owner/name"
 * @returns {object|null}
 */
export function repoConfig(config, repo) {
  const r = config?.repos?.[repo];
  if (!r || r.enabled === false) return null;
  return r;
}
