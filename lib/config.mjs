// Load and validate config/repos.json. Errors name the offending field.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { applyOverrides } from "./overrides.mjs";
import { scanForSecrets } from "./guard.mjs";
import { RESOURCE_NAMES, RESOURCE_DEFAULTS } from "./resources.mjs";
import { DEFAULT_ALLOWED_HOSTS, DEFAULT_WRITE_PATHS, EXTRA_DENY_READS } from "./sandbox-defaults.mjs";

const PKG_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DEFAULT_DENY = [".github/", "**/.env*", "**/*.pem", "**/*.key", "**/id_rsa*"];
const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
/** Autonomy ladder: the only accepted values. Anything else is a config error. Each level includes the ones before it. */
export const AUTONOMY_LEVELS = ["draft_only", "auto_merge_low_risk", "auto_merge_tested", "auto_merge_verified"];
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

// ---- objective and self_improve (docs/OBJECTIVES.md) ----

export const OBJECTIVE_GOALS = ["revenue", "user_acquisition", "feature_parity", "retention", "quality", "custom"];
/** Same list as CATEGORIES in factory/scouts/ideas.mjs (a test keeps them equal). */
export const OBJECTIVE_CATEGORIES = ["growth", "retention", "onboarding", "ux", "performance", "reliability", "accessibility", "content", "monetization", "other"];
/** The only things the factory may propose to change about itself. Guardrails are NOT a scope. */
export const SELF_IMPROVE_SCOPES = ["priorities", "prompts"];
const OBJECTIVE_KEYS = ["goal", "statement", "metric", "benchmark", "horizon_days", "max_active_experiments", "categories"];
const METRIC_KEYS = ["name", "command", "path", "direction", "baseline", "target", "noise_floor"];
const BENCHMARK_KEYS = ["name", "store_url", "urls", "snapshot_command"];
const SELF_IMPROVE_KEYS = ["enabled", "scopes", "retro_every_days"];
const METRIC_PATH_RE = /^[A-Za-z0-9_-]+(?:(?:\.[A-Za-z0-9_-]+)|(?:\[\d{1,4}\]))*$/;

function noSecrets(text, field) {
  if (scanForSecrets(String(text)).length) fail(field, "looks like it contains a secret; the config holds no secrets (a command reads its own credentials from a file or keychain)");
}
function finiteNum(v, field) {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "number" || !Number.isFinite(v)) fail(field, "must be a finite number");
  return v;
}

/** `objective`: the stated goal the factory works toward. Null (default) = feature off. */
function normalizeObjective(raw, f) {
  if (raw === undefined || raw === null) return null;
  if (!isObj(raw)) fail(f, "must be null or an object");
  for (const k of Object.keys(raw)) if (!OBJECTIVE_KEYS.includes(k)) fail(`${f}.${k}`, `is not a known key (${OBJECTIVE_KEYS.join(", ")})`);
  const goal = oneOf(raw.goal, `${f}.goal`, OBJECTIVE_GOALS, undefined);
  if (goal === undefined) fail(`${f}.goal`, `is required (one of ${OBJECTIVE_GOALS.map((g) => JSON.stringify(g)).join(", ")})`);
  const statement = str(raw.statement, `${f}.statement`, undefined);
  if (statement === undefined) fail(`${f}.statement`, "is required (one plain sentence about what you want, at most 500 characters)");
  if (statement.length > 500) fail(`${f}.statement`, "must be at most 500 characters");
  noSecrets(statement, `${f}.statement`);

  let metric = null;
  if (raw.metric !== undefined && raw.metric !== null) {
    const m = raw.metric;
    const mf = `${f}.metric`;
    if (!isObj(m)) fail(mf, "must be an object");
    for (const k of Object.keys(m)) if (!METRIC_KEYS.includes(k)) fail(`${mf}.${k}`, `is not a known key (${METRIC_KEYS.join(", ")})`);
    const name = str(m.name, `${mf}.name`, undefined);
    if (name === undefined) fail(`${mf}.name`, "is required");
    if (name.length > 80) fail(`${mf}.name`, "must be at most 80 characters");
    const command = argvOrNull(m.command, `${mf}.command`);
    if (!command) fail(`${mf}.command`, "is required (argv array, no shell, prints JSON)");
    noSecrets(command.join(" "), `${mf}.command`);
    const pth = str(m.path, `${mf}.path`, undefined);
    if (pth === undefined) fail(`${mf}.path`, 'is required (dot path to a number in the JSON, for example "data.mrr")');
    if (!METRIC_PATH_RE.test(pth) || pth.length > 120) fail(`${mf}.path`, 'must be a dot path like "a.b" or "rows[0].value" (letters, digits, _ and - only)');
    const direction = oneOf(m.direction, `${mf}.direction`, ["up", "down"], undefined);
    if (direction === undefined) fail(`${mf}.direction`, 'is required ("up" when more is better, "down" when less is better)');
    const noise = finiteNum(m.noise_floor, `${mf}.noise_floor`);
    if (noise !== undefined && noise < 0) fail(`${mf}.noise_floor`, "must be zero or more");
    metric = { name, command, path: pth, direction, baseline: finiteNum(m.baseline, `${mf}.baseline`) ?? null, target: finiteNum(m.target, `${mf}.target`) ?? null, noise_floor: noise ?? 0 };
  } else if (goal !== "feature_parity") {
    fail(`${f}.metric`, `is required for goal "${goal}" (how else would the factory know whether a change worked?)`);
  }

  let benchmark = null;
  if (raw.benchmark !== undefined && raw.benchmark !== null) {
    const b = raw.benchmark;
    const bf = `${f}.benchmark`;
    if (!isObj(b)) fail(bf, "must be an object");
    for (const k of Object.keys(b)) if (!BENCHMARK_KEYS.includes(k)) fail(`${bf}.${k}`, `is not a known key (${BENCHMARK_KEYS.join(", ")})`);
    const name = str(b.name, `${bf}.name`, undefined);
    if (name === undefined) fail(`${bf}.name`, "is required");
    if (name.length > 100) fail(`${bf}.name`, "must be at most 100 characters");
    const urls = boundedStrList(b.urls, `${bf}.urls`, 10, 500);
    urls.forEach((u, i) => httpsUrl(u, `${bf}.urls[${i}]`));
    let store_url = null;
    if (b.store_url !== undefined && b.store_url !== null) store_url = httpsUrl(str(b.store_url, `${bf}.store_url`), `${bf}.store_url`);
    const snapshot_command = argvOrNull(b.snapshot_command, `${bf}.snapshot_command`);
    if (snapshot_command) noSecrets(snapshot_command.join(" "), `${bf}.snapshot_command`);
    benchmark = { name, store_url, urls, snapshot_command };
  } else if (goal === "feature_parity") {
    fail(`${f}.benchmark`, 'is required for goal "feature_parity" (the app you want to match: {"name": "...", "store_url": "https://..."})');
  }

  const horizon_days = posInt(raw.horizon_days, `${f}.horizon_days`, 28);
  if (horizon_days > 365) fail(`${f}.horizon_days`, "must be at most 365");
  const max_active_experiments = posInt(raw.max_active_experiments, `${f}.max_active_experiments`, 2);
  if (max_active_experiments > 10) fail(`${f}.max_active_experiments`, "must be at most 10");
  const categories = strList(raw.categories, `${f}.categories`, []);
  categories.forEach((c, i) => {
    if (!OBJECTIVE_CATEGORIES.includes(c)) fail(`${f}.categories[${i}]`, `${JSON.stringify(c)} is not an idea category (${OBJECTIVE_CATEGORIES.join(", ")})`);
  });
  return { goal, statement, metric, benchmark, horizon_days, max_active_experiments, categories: [...new Set(categories)] };
}

/** `self_improve`: what the factory may tune about itself. Guardrails are never a scope. */
function normalizeSelfImprove(raw, f) {
  if (raw === undefined || raw === null) return { enabled: false, scopes: [...SELF_IMPROVE_SCOPES], retro_every_days: 7 };
  if (!isObj(raw)) fail(f, "must be null or an object");
  for (const k of Object.keys(raw)) if (!SELF_IMPROVE_KEYS.includes(k)) fail(`${f}.${k}`, `is not a known key (${SELF_IMPROVE_KEYS.join(", ")})`);
  const scopes = strList(raw.scopes, `${f}.scopes`, SELF_IMPROVE_SCOPES);
  scopes.forEach((s, i) => {
    if (!SELF_IMPROVE_SCOPES.includes(s)) {
      const why = /guardrail|allowlist|deny|autonomy|oversight|config/i.test(s)
        ? "changes to the factory's own guardrails always go through a human and can never be self-applied, so they are not a valid scope"
        : "is not a valid scope";
      fail(`${f}.scopes[${i}]`, `${JSON.stringify(s)}: ${why} (allowed: ${SELF_IMPROVE_SCOPES.join(", ")})`);
    }
  });
  const retro_every_days = posInt(raw.retro_every_days, `${f}.retro_every_days`, 7);
  if (retro_every_days > 365) fail(`${f}.retro_every_days`, "must be at most 365");
  return { enabled: bool(raw.enabled, `${f}.enabled`, false), scopes: [...new Set(scopes)], retro_every_days };
}

// `release.tested`: knobs of the medium-risk rung (autonomy "auto_merge_tested", docs/AUTONOMY.md). They can only
// tighten the rung inside a built-in ceiling; the safety gates themselves are not configurable.
const TESTED_KEYS = ["max_changed_lines", "max_files", "max_age_days", "counterpart_coverage"];
export const TESTED_DEFAULTS = Object.freeze({ max_changed_lines: 120, max_files: 5, max_age_days: 7, counterpart_coverage: false });
const TESTED_MAX_LINES = 400;
const TESTED_MAX_FILES = 20;

function normalizeTested(raw, f) {
  if (raw === undefined || raw === null) return { ...TESTED_DEFAULTS };
  checkKeys(raw, f, TESTED_KEYS);
  return {
    max_changed_lines: intRange(raw.max_changed_lines, `${f}.max_changed_lines`, TESTED_DEFAULTS.max_changed_lines, 1, TESTED_MAX_LINES),
    max_files: intRange(raw.max_files, `${f}.max_files`, TESTED_DEFAULTS.max_files, 1, TESTED_MAX_FILES),
    max_age_days: intRange(raw.max_age_days, `${f}.max_age_days`, TESTED_DEFAULTS.max_age_days, 1, 7),
    counterpart_coverage: bool(raw.counterpart_coverage, `${f}.counterpart_coverage`, TESTED_DEFAULTS.counterpart_coverage),
  };
}

/**
 * What the medium-risk rung needs from the repo config before it may act: the repo's tests exist, are run again on
 * the merge commit, and a failure opens a revert. An empty list means the config is fit for the rung.
 * @param {{test_commands?:string[][], release?:{post_merge_check?:string[][], revert_on_failure?:boolean}}} repoCfg
 * @returns {string[]}
 */
export function testedRungProblems(repoCfg) {
  const problems = [];
  const tests = repoCfg?.test_commands;
  const post = repoCfg?.release?.post_merge_check;
  if (!Array.isArray(tests) || !tests.length) problems.push("test_commands is empty (the rung needs the repo's own tests)");
  if (!Array.isArray(post) || !post.length) problems.push("release.post_merge_check is empty (the rung must run the tests again on the merge commit)");
  else if (Array.isArray(tests)) {
    const have = new Set(post.map((c) => JSON.stringify(c)));
    const missing = tests.filter((c) => !have.has(JSON.stringify(c)));
    if (missing.length) problems.push(`release.post_merge_check must include every test_commands entry (missing ${JSON.stringify(missing[0])})`);
  }
  if (repoCfg?.release?.revert_on_failure !== true) problems.push("release.revert_on_failure must be true");
  return problems;
}

/**
 * What the verified rung (autonomy "auto_merge_verified", docs/AUTONOMY.md) needs from the repo config before it may
 * act: a failed post-merge check must open a revert, because the rung merges on a record posted by another machine.
 * An empty list means the config is fit for the rung. A post-merge check itself is optional here.
 * @param {{release?:{revert_on_failure?:boolean}}} repoCfg
 * @returns {string[]}
 */
export function verifiedRungProblems(repoCfg) {
  return repoCfg?.release?.revert_on_failure === true ? [] : ["release.revert_on_failure must be true"];
}

// ---- sandbox (docs/WORKER.md): what the model's sandboxed Bash may reach and write. Defaults live in lib/sandbox-defaults.mjs.
const HOST_RE = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
// Never writable, whatever the repo config says (home-relative; the worker's own deny-read list adds more).
const NEVER_WRITE = [".ssh", ".aws", ".config/gh", ".claude", ".gnupg", ".netrc", ".mcp.json", ".config/gcloud", ".docker", ".kube", ".fly", ".npmrc", ".git-hooks", ".ops-harness", ".gradle/gradle.properties", "Documents/apple_dev", "private_keys", "Library/Keychains", ...EXTRA_DENY_READS];

function normalizeSandbox(raw, f) {
  if (raw === undefined || raw === null) return { allowed_hosts: [...DEFAULT_ALLOWED_HOSTS], write_paths: [...DEFAULT_WRITE_PATHS] };
  checkKeys(raw, f, ["allowed_hosts", "write_paths"]);
  const hosts = strList(raw.allowed_hosts, `${f}.allowed_hosts`, DEFAULT_ALLOWED_HOSTS).map((h) => h.toLowerCase());
  for (const h of hosts) if (!HOST_RE.test(h)) fail(`${f}.allowed_hosts`, `has an invalid host ${JSON.stringify(h)} (exact host names only: no scheme, port, path or wildcard)`);
  const paths = strList(raw.write_paths, `${f}.write_paths`, DEFAULT_WRITE_PATHS);
  for (const p of paths) {
    const parts = p.replace(/^~\//, "").split("/").filter(Boolean);
    if (!p.startsWith("~/") || !parts.length || parts.includes("..") || parts.includes(".")) fail(`${f}.write_paths`, `entry ${JSON.stringify(p)} must be "~/" followed by a path below the home directory`);
    const rel = parts.join("/");
    if (NEVER_WRITE.some((d) => rel === d || rel.startsWith(`${d}/`) || d.startsWith(`${rel}/`))) fail(`${f}.write_paths`, `entry ${JSON.stringify(p)} is, is inside, or contains a protected secret location and can never be writable (list narrower sub-directories instead)`);
  }
  return { allowed_hosts: [...new Set(hosts)], write_paths: [...new Set(paths)] };
}

// ---- review_autofix (docs/ROUTER.md): a bounded make-mergeable loop for agent PRs. ON by default; `enabled:false` turns it off per repo.
export const AUTOFIX_ACTIONS = ["review_findings", "conflicts", "failing_checks", "test_failures"];
const AUTOFIX_KEYS = ["enabled", "max_attempts_per_pr", "extra_attempts_for_test_failures", "max_per_day", "only_agent_branches", "actions"];
const AUTOFIX_DEFAULTS = Object.freeze({ enabled: true, max_attempts_per_pr: 2, extra_attempts_for_test_failures: 1, max_per_day: 10, only_agent_branches: true });

function normalizeReviewAutofix(raw, f) {
  if (raw === undefined || raw === null) return { ...AUTOFIX_DEFAULTS, actions: [...AUTOFIX_ACTIONS] };
  checkKeys(raw, f, AUTOFIX_KEYS);
  const actions = strList(raw.actions, `${f}.actions`, AUTOFIX_ACTIONS);
  for (const a of actions) if (!AUTOFIX_ACTIONS.includes(a)) fail(`${f}.actions`, `has unknown action ${JSON.stringify(a)} (allowed: ${AUTOFIX_ACTIONS.join(", ")})`);
  return {
    enabled: bool(raw.enabled, `${f}.enabled`, AUTOFIX_DEFAULTS.enabled),
    max_attempts_per_pr: intRange(raw.max_attempts_per_pr, `${f}.max_attempts_per_pr`, AUTOFIX_DEFAULTS.max_attempts_per_pr, 1, 5),
    // A failed test on a real device or toolchain is new evidence after the review-driven fixes, so it may use this many
    // attempts beyond max_attempts_per_pr (only the test_failures action does).
    extra_attempts_for_test_failures: intRange(raw.extra_attempts_for_test_failures, `${f}.extra_attempts_for_test_failures`, AUTOFIX_DEFAULTS.extra_attempts_for_test_failures, 0, 3),
    max_per_day: intRange(raw.max_per_day, `${f}.max_per_day`, AUTOFIX_DEFAULTS.max_per_day, 1, 100),
    only_agent_branches: bool(raw.only_agent_branches, `${f}.only_agent_branches`, AUTOFIX_DEFAULTS.only_agent_branches),
    actions: [...new Set(actions)],
  };
}

// device_verify: extension point only. When enabled, a PR that is otherwise clean gets a `device_verify_requested`
// ledger event; a runner on a machine with a phone (the laptop) consumes it. Nothing here runs the command.
function normalizeDeviceVerify(raw, f) {
  if (raw === undefined || raw === null) return { enabled: false, command: null };
  checkKeys(raw, f, ["enabled", "command"]);
  const enabled = bool(raw.enabled, `${f}.enabled`, false);
  const command = raw.command === undefined || raw.command === null ? null : str(raw.command, `${f}.command`);
  if (enabled && !command) fail(`${f}.command`, "is required when enabled is true");
  return { enabled, command };
}

// pr_tags (docs/LIFECYCLE.md): the router gives every open agent PR one `cv:<state>` label. Off by default: it writes
// labels to the repo.
// `test_capability` names what a machine must have to test this repo's PRs ("android-phone"); a PR waiting for a test
// then also carries the label `cap:<test_capability>`, which a test worker with that capability filters on.
// After-merge deploy checks (docs/LIFECYCLE.md). ci_counts_as_tests: green CI at the merged commit counts as tested.
function normalizeDeployCheck(raw, f) {
  if (raw === undefined || raw === null) return { ci_counts_as_tests: false };
  if (!isObj(raw)) fail(f, "must be an object");
  checkKeys(raw, f, ["ci_counts_as_tests"]);
  return { ci_counts_as_tests: bool(raw.ci_counts_as_tests, `${f}.ci_counts_as_tests`, false) };
}

function normalizePrTags(raw, f) {
  if (raw === undefined || raw === null) return { enabled: false, test_capability: null };
  checkKeys(raw, f, ["enabled", "test_capability"]);
  let cap = null;
  if (raw.test_capability !== undefined && raw.test_capability !== null) {
    cap = str(raw.test_capability, `${f}.test_capability`);
    if (!/^[a-z0-9][a-z0-9-]{0,39}$/.test(cap)) fail(`${f}.test_capability`, "must be lower-case letters, digits and dashes, at most 40 characters");
  }
  return { enabled: bool(raw.enabled, `${f}.enabled`, false), test_capability: cap };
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
    // true: the deploy_command ships to an app store; oversight treats it as action "release" instead of "deploy".
    store_release: bool(r.store_release, `${f}.store_release`, false),
    tested: normalizeTested(r.tested, `${f}.tested`),
  };
}

// ---- resources (docs/RESOURCES.md): what a step needs before it runs.
const RESOURCES_KEYS = ["github", "disk", "memory", "device", "require_before_claim"];
const SERIAL_RE = /^[A-Za-z0-9._:-]{1,64}$/;

function checkKeys(raw, f, allowed) {
  if (!isObj(raw)) fail(f, "must be an object");
  for (const k of Object.keys(raw)) if (!allowed.includes(k)) fail(`${f}.${k}`, `is not a known key (${allowed.join(", ")})`);
}
function numRange(v, field, dflt, min, max) {
  if (v === undefined) return dflt;
  if (typeof v !== "number" || !Number.isFinite(v) || v < min || v > max) fail(field, `must be a number from ${min} to ${max}`);
  return v;
}
function intRange(v, field, dflt, min, max) {
  if (v === undefined) return dflt;
  if (!Number.isInteger(v) || v < min || v > max) fail(field, `must be a whole number from ${min} to ${max}`);
  return v;
}

// ---- schedules (docs/ROUTER.md): owner-defined recurring tasks, once per UTC day or ISO week.
const SCHEDULE_KEYS = ["name", "title", "body", "every"];
const SCHEDULE_NAME_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;
function normalizeSchedules(raw, f) {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) fail(f, "must be an array");
  const seen = new Set();
  return raw.map((e, i) => {
    const ef = `${f}[${i}]`;
    checkKeys(e, ef, SCHEDULE_KEYS);
    if (e.name === undefined) fail(`${ef}.name`, "is required");
    const name = str(e.name, `${ef}.name`);
    if (!SCHEDULE_NAME_RE.test(name)) fail(`${ef}.name`, "must be a slug (lowercase letters, digits and -, at most 40 characters)");
    if (seen.has(name)) fail(`${ef}.name`, `${JSON.stringify(name)} is used twice`);
    seen.add(name);
    if (e.title === undefined) fail(`${ef}.title`, "is required");
    const title = str(e.title, `${ef}.title`);
    if (e.body !== undefined && typeof e.body !== "string") fail(`${ef}.body`, "must be a string");
    if (e.every === undefined) fail(`${ef}.every`, 'is required ("daily" or "weekly")');
    return { name, title, body: e.body ?? "", every: oneOf(e.every, `${ef}.every`, ["daily", "weekly"]) };
  });
}

/** `resources`: thresholds for the preflight checks and which ones gate claiming a task. Every key has a default. */
function normalizeResources(raw, f) {
  const r = raw === undefined || raw === null ? {} : raw;
  checkKeys(r, f, RESOURCES_KEYS);
  const D = RESOURCE_DEFAULTS;
  const sect = (name, keys) => {
    const v = r[name] === undefined || r[name] === null ? {} : r[name];
    checkKeys(v, `${f}.${name}`, keys);
    return v;
  };
  const gh = sect("github", ["min_remaining"]);
  const disk = sect("disk", ["min_free_gb", "path"]);
  const mem = sect("memory", ["min_free_percent"]);
  const dev = sect("device", ["serial", "lock_file", "max_claim_minutes"]);
  let serial = null;
  if (dev.serial !== undefined && dev.serial !== null) {
    serial = str(dev.serial, `${f}.device.serial`);
    if (!SERIAL_RE.test(serial)) fail(`${f}.device.serial`, "must look like an adb serial (letters, digits, . _ : -)");
  }
  let diskPath = null;
  if (disk.path !== undefined && disk.path !== null) {
    diskPath = str(disk.path, `${f}.disk.path`);
    if (!path.isAbsolute(diskPath)) fail(`${f}.disk.path`, "must be an absolute path");
  }
  const lock_file = str(dev.lock_file, `${f}.device.lock_file`, D.device.lock_file);
  if (!path.isAbsolute(lock_file)) fail(`${f}.device.lock_file`, "must be an absolute path");
  const need = strList(r.require_before_claim, `${f}.require_before_claim`, D.require_before_claim);
  need.forEach((n, i) => {
    if (!RESOURCE_NAMES.includes(n)) fail(`${f}.require_before_claim[${i}]`, `${JSON.stringify(n)} is not a resource (${RESOURCE_NAMES.join(", ")})`);
  });
  return {
    github: { min_remaining: intRange(gh.min_remaining, `${f}.github.min_remaining`, D.github.min_remaining, 0, 15000) },
    disk: { min_free_gb: numRange(disk.min_free_gb, `${f}.disk.min_free_gb`, D.disk.min_free_gb, 0, 10000), path: diskPath },
    memory: { min_free_percent: numRange(mem.min_free_percent, `${f}.memory.min_free_percent`, D.memory.min_free_percent, 0, 90) },
    device: { serial, lock_file, max_claim_minutes: intRange(dev.max_claim_minutes, `${f}.device.max_claim_minutes`, D.device.max_claim_minutes, 1, 1440) },
    require_before_claim: [...new Set(need)],
  };
}

// ---- oversight (docs/OVERSIGHT.md): when a human must say yes, and how they are informed.
/** How much a human is involved. Orthogonal to autonomy. */
export const OVERSIGHT_MODES = ["info_only", "approve_key_actions", "approve_all"];
/** Default key actions. */
export const DEFAULT_KEY_ACTIONS = ["merge", "release", "deploy", "restricted_change", "self_change", "spend", "enable_autonomy"];
/** Every action name oversight knows. The last three only matter in approve_all. */
export const OVERSIGHT_ACTIONS = [...DEFAULT_KEY_ACTIONS, "open_pr", "file_issue", "start_task"];
export const OVERSIGHT_TIMEOUT_ACTIONS = ["skip", "ask_again"];
const OVERSIGHT_KEYS = ["mode", "approvers", "key_actions", "approval_timeout_hours", "on_timeout", "digest", "inform_each_action"];
const OVERSIGHT_REPO_KEYS = OVERSIGHT_KEYS.filter((k) => k !== "digest");
const OVERSIGHT_DIGEST_KEYS = ["every_hours", "command", "also_comment", "issue_repo"];
const LOGIN_RE = /^[A-Za-z0-9][A-Za-z0-9-]*(\[bot\])?$/;

function oversightFields(o, f, repoLevel) {
  if (!isObj(o)) fail(f, "must be an object");
  for (const k of Object.keys(o)) {
    if (!(repoLevel ? OVERSIGHT_REPO_KEYS : OVERSIGHT_KEYS).includes(k)) {
      fail(`${f}.${k}`, `is not a known key (${(repoLevel ? OVERSIGHT_REPO_KEYS : OVERSIGHT_KEYS).join(", ")})`);
    }
  }
  const out = {};
  if (o.mode !== undefined) out.mode = oneOf(o.mode, `${f}.mode`, OVERSIGHT_MODES);
  if (o.approvers !== undefined) {
    out.approvers = strList(o.approvers, `${f}.approvers`, []);
    if (!out.approvers.length) fail(`${f}.approvers`, "must not be empty (nobody could approve anything)");
    out.approvers.forEach((a, i) => {
      if (!LOGIN_RE.test(a)) fail(`${f}.approvers[${i}]`, `${JSON.stringify(a)} is not a GitHub login`);
    });
  }
  if (o.key_actions !== undefined) {
    out.key_actions = [...new Set(strList(o.key_actions, `${f}.key_actions`, []))];
    for (const a of out.key_actions) {
      if (!OVERSIGHT_ACTIONS.includes(a)) fail(`${f}.key_actions`, `has unknown action ${JSON.stringify(a)} (allowed: ${OVERSIGHT_ACTIONS.join(", ")})`);
    }
  }
  if (o.approval_timeout_hours !== undefined) {
    out.approval_timeout_hours = posInt(o.approval_timeout_hours, `${f}.approval_timeout_hours`);
    if (out.approval_timeout_hours > 24 * 365) fail(`${f}.approval_timeout_hours`, "must be at most 8760");
  }
  if (o.on_timeout !== undefined) out.on_timeout = oneOf(o.on_timeout, `${f}.on_timeout`, OVERSIGHT_TIMEOUT_ACTIONS);
  if (o.inform_each_action !== undefined) out.inform_each_action = bool(o.inform_each_action, `${f}.inform_each_action`);
  if (!repoLevel && o.digest !== undefined) {
    if (!isObj(o.digest)) fail(`${f}.digest`, "must be an object");
    for (const k of Object.keys(o.digest)) if (!OVERSIGHT_DIGEST_KEYS.includes(k)) fail(`${f}.digest.${k}`, `is not a known key (${OVERSIGHT_DIGEST_KEYS.join(", ")})`);
    const g = o.digest;
    out.digest = {
      every_hours: posInt(g.every_hours, `${f}.digest.every_hours`, 24),
      command: argvOrNull(g.command, `${f}.digest.command`),
      also_comment: bool(g.also_comment, `${f}.digest.also_comment`, false),
      issue_repo: g.issue_repo === undefined || g.issue_repo === null ? null : str(g.issue_repo, `${f}.digest.issue_repo`),
    };
    if (out.digest.issue_repo !== null && !REPO_RE.test(out.digest.issue_repo)) fail(`${f}.digest.issue_repo`, 'must look like "owner/name"');
  }
  return out;
}

/** Global oversight block with every default filled in. */
function normalizeOversightGlobal(raw, owner_login) {
  const given = raw === undefined || raw === null ? {} : oversightFields(raw, "oversight", false);
  return {
    mode: given.mode ?? "approve_key_actions",
    approvers: given.approvers ?? [owner_login],
    key_actions: given.key_actions ?? [...DEFAULT_KEY_ACTIONS],
    approval_timeout_hours: given.approval_timeout_hours ?? 72,
    on_timeout: given.on_timeout ?? "skip",
    digest: given.digest ?? { every_hours: 24, command: null, also_comment: false, issue_repo: null },
    inform_each_action: given.inform_each_action ?? true,
  };
}

/** Per-repo override: only the keys that were given (they win over the global block). Null when absent. */
function normalizeOversightRepo(raw, f) {
  if (raw === undefined || raw === null) return null;
  return oversightFields(raw, f, true);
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
      // Run after test_commands, only if they passed and only when the attached phone is free (docs/RESOURCES.md).
      device_test_commands: cmdList(r.device_test_commands, `${f}.device_test_commands`),
      // Unset keeps [] here; the worker applies DEFAULT_ALLOWED_BASH only when the implement provider is Claude Code (its
      // commands run in the OS sandbox). Other providers run commands unsandboxed, so they only get what a repo lists.
      allowed_bash: strList(r.allowed_bash, `${f}.allowed_bash`, []),
      allowed_bash_explicit: r.allowed_bash !== undefined,
      sandbox: normalizeSandbox(r.sandbox, `${f}.sandbox`),
      deny_paths: [...new Set([...DEFAULT_DENY, ...userDeny])],
      max_diff_lines: posInt(r.max_diff_lines, `${f}.max_diff_lines`, 150),
      wiki: {
        enabled: bool(wiki.enabled, `${f}.wiki.enabled`, false),
        cron: str(wiki.cron, `${f}.wiki.cron`, "weekly"),
      },
      schedules: normalizeSchedules(r.schedules, `${f}.schedules`),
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
      oversight: normalizeOversightRepo(r.oversight, `${f}.oversight`),
      objective: normalizeObjective(r.objective, `${f}.objective`),
      review_autofix: normalizeReviewAutofix(r.review_autofix, `${f}.review_autofix`),
      device_verify: normalizeDeviceVerify(r.device_verify, `${f}.device_verify`),
      pr_tags: normalizePrTags(r.pr_tags, `${f}.pr_tags`),
      deploy_check: normalizeDeployCheck(r.deploy_check, `${f}.deploy_check`),
      self_improve: normalizeSelfImprove(r.self_improve, `${f}.self_improve`),
    };
    if (!repos[name].allowed_actors.length) fail(`${f}.allowed_actors`, "must not be empty");
    if (repos[name].autonomy === "auto_merge_tested") {
      const problems = testedRungProblems(repos[name]);
      if (problems.length) fail(`${f}.autonomy`, `"auto_merge_tested" needs: ${problems.join("; ")}`);
    }
    if (repos[name].autonomy === "auto_merge_verified") {
      const problems = verifiedRungProblems(repos[name]);
      if (problems.length) fail(`${f}.autonomy`, `"auto_merge_verified" needs: ${problems.join("; ")}`);
    }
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
  const oversight = normalizeOversightGlobal(raw.oversight, owner_login);
  const resources = normalizeResources(raw.resources, "resources");
  return { owner_login, limits, schedule, factory: normalizeFactory(raw.factory), oversight, resources, llm: raw.llm || {}, repos };
}

/**
 * Directory of owner-written playbooks: "playbooks/" next to the config file
 * (env CLAUDEVIN_CONFIG moves it too), outside any worktree.
 * @returns {string}
 */
export function playbooksDir() {
  const file = process.env.CLAUDEVIN_CONFIG || path.join(PKG_ROOT, "config", "repos.json");
  return path.join(path.dirname(path.resolve(file)), "playbooks");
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
