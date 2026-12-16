import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { loadConfig, normalizeConfig, repoConfig, playbooksDir } from "./config.mjs";
import { tempDir } from "../test/helpers.mjs";
import { DEFAULT_ALLOWED_HOSTS, DEFAULT_WRITE_PATHS } from "./sandbox-defaults.mjs";

const minimal = { owner_login: "octo", repos: { "octo/app": {} } };

test("defaults are filled", () => {
  const c = loadConfig(minimal);
  assert.deepEqual(c.limits, { max_concurrent: 1, max_runs_per_day: 6, max_turns: 40, timeout_min: 20, quota_pause_hours: 6 });
  const r = c.repos["octo/app"];
  assert.equal(r.enabled, true);
  assert.equal(r.default_branch, "main");
  assert.equal(r.label, "claude-agent");
  assert.deepEqual(r.allowed_actors, ["octo"]);
  assert.deepEqual(r.setup_commands, []);
  assert.deepEqual(r.test_commands, []);
  assert.deepEqual(r.allowed_bash, []);
  assert.equal(r.allowed_bash_explicit, false);
  for (const d of [".github/", "**/.env*", "**/*.pem", "**/*.key", "**/id_rsa*"]) assert.ok(r.deny_paths.includes(d), d);
  assert.equal(r.max_diff_lines, 150);
  assert.deepEqual(r.wiki, { enabled: false, cron: "weekly" });
  assert.deepEqual(r.reviewer, { enabled: true, branch_prefixes: ["claude/"] });
});

test("user values override and deny_paths always keep the defaults", () => {
  const c = loadConfig({
    owner_login: "octo",
    limits: { max_turns: 10, max_runs_per_day: 2 },
    repos: {
      "octo/app": {
        default_branch: "trunk",
        allowed_actors: ["octo", "pal"],
        test_commands: [["npm", "test"]],
        deny_paths: ["secrets/", ".github/"],
        max_diff_lines: 50,
        wiki: { enabled: true },
        reviewer: { branch_prefixes: ["bot/"] },
      },
    },
  });
  assert.equal(c.limits.max_turns, 10);
  assert.equal(c.limits.timeout_min, 20);
  const r = c.repos["octo/app"];
  assert.equal(r.default_branch, "trunk");
  assert.deepEqual(r.allowed_actors, ["octo", "pal"]);
  assert.deepEqual(r.test_commands, [["npm", "test"]]);
  assert.ok(r.deny_paths.includes("secrets/"));
  assert.equal(r.deny_paths.filter((d) => d === ".github/").length, 1);
  assert.ok(r.deny_paths.includes("**/*.pem"));
  assert.deepEqual(r.wiki, { enabled: true, cron: "weekly" });
  assert.deepEqual(r.reviewer, { enabled: true, branch_prefixes: ["bot/"] });
});

test("errors name the field", () => {
  const bad = (cfg, re) => assert.throws(() => loadConfig(cfg), re);
  assert.throws(() => normalizeConfig(null), /root/);
  bad({}, /owner_login/);
  bad({ owner_login: 5 }, /owner_login/);
  bad({ owner_login: "o", limits: { max_turns: "x" } }, /limits\.max_turns/);
  bad({ owner_login: "o", limits: { timeout_min: 0 } }, /limits\.timeout_min/);
  bad({ owner_login: "o", limits: [] }, /limits/);
  bad({ owner_login: "o", repos: { nope: {} } }, /owner\/name/);
  bad({ owner_login: "o", repos: { "o/a": { enabled: "yes" } } }, /enabled/);
  bad({ owner_login: "o", repos: { "o/a": { allowed_actors: "o" } } }, /allowed_actors/);
  bad({ owner_login: "o", repos: { "o/a": { allowed_actors: [] } } }, /allowed_actors/);
  bad({ owner_login: "o", repos: { "o/a": { test_commands: ["npm test"] } } }, /test_commands\[0\]/);
  bad({ owner_login: "o", repos: { "o/a": { max_diff_lines: -1 } } }, /max_diff_lines/);
  bad({ owner_login: "o", repos: { "o/a": { wiki: 3 } } }, /wiki/);
  bad({ owner_login: "o", repos: { "o/a": { reviewer: { branch_prefixes: [1] } } } }, /branch_prefixes/);
  const sch = (s) => ({ owner_login: "o", repos: { "o/a": { schedules: [s] } } });
  bad(sch({ name: "x", title: "T", every: "hourly" }), /schedules\[0\]\.every/);
  bad(sch({ name: "x", every: "daily" }), /schedules\[0\]\.title/);
  bad(sch({ name: "Bad Name", title: "T", every: "daily" }), /schedules\[0\]\.name/);
  bad(sch({ name: "x", title: "T", every: "daily", cron: "* *" }), /schedules\[0\]\.cron/);
  const ok = normalizeConfig(sch({ name: "x", title: "T", every: "weekly" }));
  assert.deepEqual(ok.repos["o/a"].schedules, [{ name: "x", title: "T", body: "", every: "weekly" }]);
});

test("repoConfig returns null for missing or disabled", () => {
  const c = loadConfig({ owner_login: "o", repos: { "o/on": {}, "o/off": { enabled: false } } });
  assert.ok(repoConfig(c, "o/on"));
  assert.equal(repoConfig(c, "o/off"), null);
  assert.equal(repoConfig(c, "o/missing"), null);
  assert.equal(repoConfig(null, "o/on"), null);
});

test("loadConfig reads a file, honours CLAUDEVIN_CONFIG, reports bad files", () => {
  const dir = tempDir();
  try {
    const good = path.join(dir, "good.json");
    fs.writeFileSync(good, JSON.stringify(minimal));
    assert.equal(loadConfig(good).owner_login, "octo");

    process.env.CLAUDEVIN_CONFIG = good;
    assert.equal(loadConfig().owner_login, "octo");
    assert.equal(playbooksDir(), path.join(path.resolve(dir), "playbooks"));

    const bad = path.join(dir, "bad.json");
    fs.writeFileSync(bad, "{oops");
    assert.throws(() => loadConfig(bad), /not valid JSON/);
    assert.throws(() => loadConfig(path.join(dir, "missing.json")), /not found/);
  } finally {
    delete process.env.CLAUDEVIN_CONFIG;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("the default config path is next to the package", () => {
  delete process.env.CLAUDEVIN_CONFIG;
  try {
    loadConfig();
  } catch (e) {
    assert.match(e.message, /config[\\/]repos\.json/);
  }
});

test("factory keys default to doing nothing", () => {
  const c = loadConfig(minimal);
  assert.deepEqual(c.factory, { tick_minutes: 60, max_open_agent_prs_per_repo: 2, max_new_issues_per_tick: 2, notify_command: null });
  const r = c.repos["octo/app"];
  assert.equal(r.goals_file, "GOALS.md");
  assert.equal(r.autonomy, "draft_only");
  assert.deepEqual(r.scouts, { enabled: [], error_feed: null, ideas: null, max_issue_title: 120 });
  assert.deepEqual(r.release, {
    merge_method: "squash",
    require_reviewer_clean: true,
    low_risk_globs: ["**/*.test.*", "**/test/**", "**/tests/**", "docs/**", "**/*.md"],
    max_low_risk_lines: 120,
    post_merge_check: [],
    revert_on_failure: true,
    deploy_command: null,
    store_release: false,
    tested: { max_changed_lines: 120, max_files: 5, max_age_days: 7, counterpart_coverage: false },
  });
});

test("factory keys accept overrides", () => {
  const c = loadConfig({
    owner_login: "octo",
    factory: { tick_minutes: 15, notify_command: ["notify-send", "factory"] },
    repos: {
      "octo/app": {
        goals_file: "docs/GOALS.md",
        autonomy: "auto_merge_low_risk",
        scouts: { enabled: ["deps"], error_feed: { url: "https://example.com/feed" }, max_issue_title: 80 },
        release: { merge_method: "rebase", post_merge_check: [["npm", "test"]], deploy_command: ["./deploy.sh"], max_low_risk_lines: 40 },
      },
    },
  });
  assert.equal(c.factory.tick_minutes, 15);
  assert.equal(c.factory.max_new_issues_per_tick, 2);
  assert.deepEqual(c.factory.notify_command, ["notify-send", "factory"]);
  const r = c.repos["octo/app"];
  assert.equal(r.goals_file, "docs/GOALS.md");
  assert.equal(r.autonomy, "auto_merge_low_risk");
  assert.deepEqual(r.scouts.enabled, ["deps"]);
  assert.equal(r.scouts.error_feed.url, "https://example.com/feed");
  assert.equal(r.release.merge_method, "rebase");
  assert.deepEqual(r.release.post_merge_check, [["npm", "test"]]);
  assert.deepEqual(r.release.deploy_command, ["./deploy.sh"]);
  assert.equal(r.release.revert_on_failure, true);
});

test("factory keys are validated, an unknown autonomy value is an error", () => {
  const bad = (repoPatch, re) => assert.throws(() => loadConfig({ owner_login: "o", repos: { "o/a": repoPatch } }), re);
  bad({ autonomy: "full_auto" }, /autonomy must be one of/);
  bad({ autonomy: "AUTO_MERGE_LOW_RISK" }, /autonomy/);
  bad({ autonomy: true }, /autonomy/);
  bad({ autonomy: "" }, /autonomy/);
  bad({ goals_file: "" }, /goals_file/);
  bad({ scouts: [] }, /scouts/);
  bad({ scouts: { enabled: "deps" } }, /scouts\.enabled/);
  bad({ scouts: { error_feed: "http://x" } }, /error_feed/);
  bad({ release: { merge_method: "fast-forward" } }, /merge_method/);
  bad({ release: { low_risk_globs: [1] } }, /low_risk_globs/);
  bad({ release: { max_low_risk_lines: 0 } }, /max_low_risk_lines/);
  bad({ release: { post_merge_check: ["npm test"] } }, /post_merge_check\[0\]/);
  bad({ release: { deploy_command: "deploy.sh" } }, /deploy_command/);
  bad({ release: { deploy_command: [] } }, /deploy_command/);
  bad({ release: { revert_on_failure: "yes" } }, /revert_on_failure/);
  const badTop = (factory, re) => assert.throws(() => loadConfig({ owner_login: "o", factory }), re);
  badTop([], /factory/);
  badTop({ tick_minutes: 0 }, /tick_minutes/);
  badTop({ notify_command: "echo hi" }, /notify_command/);
});

test("scouts.ideas defaults, overrides and validation", () => {
  const cfg = (ideas) => loadConfig({ owner_login: "o", repos: { "o/a": { scouts: { enabled: ["ideas"], ideas } } } }).repos["o/a"].scouts.ideas;
  assert.equal(cfg(undefined), null);
  assert.deepEqual(cfg({}), { metrics: null, competitors: null, max_ideas: 3, min_days_between_runs: 7 });
  const full = cfg({
    metrics: { command: ["play-metrics", "--json"], timeout_ms: 60000 },
    competitors: { names: ["Rival"], store_urls: ["https://play.google.com/store/apps/details?id=com.rival.app"], queries: ["best habit tracker"], refresh_days: 14, snapshot_command: ["snap"] },
    max_ideas: 5,
    min_days_between_runs: 3,
  });
  assert.deepEqual(full.metrics, { command: ["play-metrics", "--json"], timeout_ms: 60000 });
  assert.deepEqual(full.competitors, { names: ["Rival"], store_urls: ["https://play.google.com/store/apps/details?id=com.rival.app"], queries: ["best habit tracker"], refresh_days: 14, snapshot_command: ["snap"] });
  assert.equal(full.max_ideas, 5);
  assert.deepEqual(cfg({ competitors: {} }).competitors, { names: [], store_urls: [], queries: [], refresh_days: 7, snapshot_command: null });
  assert.equal(cfg({ metrics: { command: ["m"] } }).metrics.timeout_ms, 30000);
  const bad = (ideas, re) => assert.throws(() => cfg(ideas), re);
  bad("x", /scouts\.ideas/);
  bad([], /scouts\.ideas/);
  bad({ nope: 1 }, /ideas\.nope/);
  bad({ metrics: {} }, /metrics\.command/);
  bad({ metrics: { command: "play-metrics" } }, /metrics\.command/);
  bad({ metrics: { command: [] } }, /metrics\.command/);
  bad({ metrics: { command: ["m"], timeout_ms: 999999 } }, /timeout_ms/);
  bad({ metrics: { command: ["m"], header: "x" } }, /metrics\.header/);
  bad({ competitors: { store_urls: ["http://play.example.com/x"] } }, /https/);
  bad({ competitors: { store_urls: ["https://user:pw@example.com/x"] } }, /credentials/);
  bad({ competitors: { store_urls: ["not a url"] } }, /valid URL/);
  bad({ competitors: { names: "Rival" } }, /competitors\.names/);
  bad({ competitors: { refresh_days: 0 } }, /refresh_days/);
  bad({ competitors: { snapshot_command: "snap" } }, /snapshot_command/);
  bad({ competitors: { bogus: 1 } }, /competitors\.bogus/);
  bad({ max_ideas: 0 }, /max_ideas/);
  bad({ max_ideas: 11 }, /max_ideas/);
  bad({ min_days_between_runs: 1.5 }, /min_days_between_runs/);
});

test("oversight: defaults, global block, per-repo override, store_release", () => {
  const d = loadConfig({ owner_login: "octo", repos: { "octo/app": {} } });
  assert.deepEqual(d.oversight, {
    mode: "approve_key_actions",
    approvers: ["octo"],
    key_actions: ["merge", "release", "deploy", "restricted_change", "self_change", "spend", "enable_autonomy"],
    approval_timeout_hours: 72,
    on_timeout: "skip",
    digest: { every_hours: 24, command: null, also_comment: false, issue_repo: null },
    inform_each_action: true,
  });
  assert.equal(d.repos["octo/app"].oversight, null);
  const c = loadConfig({
    owner_login: "octo",
    oversight: { mode: "info_only", approvers: ["octo", "pal"], key_actions: ["merge", "open_pr"], approval_timeout_hours: 12, on_timeout: "ask_again", inform_each_action: false, digest: { every_hours: 6, command: ["say-it"], also_comment: true, issue_repo: "octo/app" } },
    repos: { "octo/app": { oversight: { mode: "approve_all", approvers: ["boss"] }, release: { store_release: true } } },
  });
  assert.equal(c.oversight.mode, "info_only");
  assert.deepEqual(c.oversight.key_actions, ["merge", "open_pr"]);
  assert.deepEqual(c.oversight.digest, { every_hours: 6, command: ["say-it"], also_comment: true, issue_repo: "octo/app" });
  assert.deepEqual(c.repos["octo/app"].oversight, { mode: "approve_all", approvers: ["boss"] });
  assert.equal(c.repos["octo/app"].release.store_release, true);
});

test("oversight: bad values are errors that name the field", () => {
  const bad = (oversight, re, repo) =>
    assert.throws(() => loadConfig({ owner_login: "octo", ...(repo ? { repos: { "octo/app": { oversight: repo } } } : { oversight }) }), re);
  bad({ mode: "yolo" }, /oversight\.mode must be one of/);
  bad({ mode: "APPROVE_ALL" }, /oversight\.mode/);
  bad({ mode: true }, /oversight\.mode/);
  bad({ approvers: [] }, /oversight\.approvers must not be empty/);
  bad({ approvers: "octo" }, /oversight\.approvers/);
  bad({ approvers: ["not a login"] }, /oversight\.approvers\[0\]/);
  bad({ key_actions: ["merge", "launch"] }, /oversight\.key_actions has unknown action "launch"/);
  bad({ key_actions: "merge" }, /oversight\.key_actions/);
  bad({ approval_timeout_hours: 0 }, /approval_timeout_hours/);
  bad({ approval_timeout_hours: 1.5 }, /approval_timeout_hours/);
  bad({ on_timeout: "proceed" }, /on_timeout must be one of/);
  bad({ inform_each_action: "yes" }, /inform_each_action/);
  bad({ digest: { every_hours: 0 } }, /digest\.every_hours/);
  bad({ digest: { command: "echo" } }, /digest\.command/);
  bad({ digest: { also_comment: "yes" } }, /digest\.also_comment/);
  bad({ digest: { issue_repo: "nope" } }, /digest\.issue_repo/);
  bad({ digest: { bogus: 1 } }, /digest\.bogus/);
  bad({ bogus: 1 }, /oversight\.bogus is not a known key/);
  bad([], /oversight must be an object/);
  bad(null, /oversight\.mode/, { mode: "nope" });
  bad(null, /oversight\.approvers must not be empty/, { approvers: [] });
  bad(null, /repos\["octo\/app"\]\.oversight\.key_actions/, { key_actions: ["x"] });
  bad(null, /oversight\.digest is not a known key/, { digest: {} });
  assert.throws(() => loadConfig({ owner_login: "octo", repos: { "octo/app": { release: { store_release: "yes" } } } }), /store_release/);
});

test("sandbox defaults: package-registry hosts, cache write paths and allowed_bash apply when a repo sets none", () => {
  const r = loadConfig({ owner_login: "o", repos: { "o/a": {} } }).repos["o/a"];
  assert.deepEqual(r.sandbox.allowed_hosts, [...DEFAULT_ALLOWED_HOSTS]);
  assert.deepEqual(r.sandbox.write_paths, [...DEFAULT_WRITE_PATHS]);
  assert.equal(r.allowed_bash_explicit, false, "unset: the worker applies DEFAULT_ALLOWED_BASH for Claude Code only");
});

test("sandbox: every default can be overridden per repo, an explicit empty list means none", () => {
  const r = loadConfig({ owner_login: "o", repos: { "o/a": { allowed_bash: [], sandbox: { allowed_hosts: ["Registry.Example.com", "registry.example.com"], write_paths: [] } } } }).repos["o/a"];
  assert.deepEqual(r.allowed_bash, []);
  assert.equal(r.allowed_bash_explicit, true);
  assert.deepEqual(r.sandbox.allowed_hosts, ["registry.example.com"]);
  assert.deepEqual(r.sandbox.write_paths, []);
  const only = loadConfig({ owner_login: "o", repos: { "o/a": { sandbox: { allowed_hosts: [] } } } }).repos["o/a"].sandbox;
  assert.deepEqual(only.allowed_hosts, []);
  assert.deepEqual(only.write_paths, [...DEFAULT_WRITE_PATHS]);
});

test("sandbox: hosts and write paths are validated, secret locations can never be made writable", () => {
  const bad = (sandbox, re) => assert.throws(() => loadConfig({ owner_login: "o", repos: { "o/a": { sandbox } } }), re);
  bad("x", /sandbox must be an object/);
  bad({ nope: 1 }, /not a known key/);
  for (const h of ["https://pypi.org", "pypi.org:443", "*.npmjs.org", "pypi.org/simple", "localhost", "10.0.0.1", "a b.com"]) bad({ allowed_hosts: [h] }, /invalid host/);
  for (const p of ["/etc", "~/", "~", "~/..", "~/a/../b", "rel/dir"]) bad({ write_paths: [p] }, /write_paths/);
  for (const p of ["~/.ssh", "~/.ssh/id", "~/.aws", "~/.config/gh", "~/.gradle/gradle.properties", "~/.npmrc", "~/Library/Keychains", "~/.cargo/credentials.toml", "~/.gradle/init.d", "~/.gradle", "~/.cargo", "~/Documents", "~/.config"]) bad({ write_paths: [p] }, /protected secret location/);
});

test("review_autofix: absent block is the ON default, enabled:false turns it off, keys are validated", () => {
  const cfg = (patch) => loadConfig({ owner_login: "o", repos: { "o/a": patch } }).repos["o/a"];
  assert.deepEqual(cfg({}).review_autofix, {
    enabled: true,
    max_attempts_per_pr: 2,
    extra_attempts_for_test_failures: 1,
    max_per_day: 10,
    only_agent_branches: true,
    actions: ["review_findings", "conflicts", "failing_checks", "test_failures"],
  });
  assert.equal(cfg({ review_autofix: { enabled: true } }).review_autofix.enabled, true);
  assert.equal(cfg({ review_autofix: {} }).review_autofix.enabled, true, "a block without `enabled` keeps the default");
  assert.equal(cfg({ review_autofix: { enabled: false } }).review_autofix.enabled, false);
  assert.deepEqual(cfg({ review_autofix: { enabled: true, max_attempts_per_pr: 3, max_per_day: 4, only_agent_branches: false, actions: ["conflicts", "conflicts"] } }).review_autofix, {
    enabled: true,
    max_attempts_per_pr: 3,
    extra_attempts_for_test_failures: 1,
    max_per_day: 4,
    only_agent_branches: false,
    actions: ["conflicts"],
  });
  const bad = (patch, re) => assert.throws(() => cfg({ review_autofix: patch }), re);
  bad("yes", /review_autofix must be an object/);
  bad({ enabled: "yes" }, /enabled/);
  bad({ max_attempts_per_pr: 0 }, /max_attempts_per_pr/);
  bad({ max_attempts_per_pr: 99 }, /max_attempts_per_pr/);
  bad({ max_per_day: 1.5 }, /max_per_day/);
  bad({ only_agent_branches: 1 }, /only_agent_branches/);
  bad({ actions: ["merge"] }, /unknown action/);
  bad({ actions: "conflicts" }, /actions/);
  bad({ merge: true }, /review_autofix\.merge is not a known key/);
});

test("device_verify: extension point, off by default, command required when enabled", () => {
  const cfg = (patch) => loadConfig({ owner_login: "o", repos: { "o/a": patch } }).repos["o/a"].device_verify;
  assert.deepEqual(cfg({}), { enabled: false, command: null });
  assert.deepEqual(cfg({ device_verify: { enabled: true, command: "./verify.sh" } }), { enabled: true, command: "./verify.sh" });
  assert.deepEqual(cfg({ device_verify: { command: "./verify.sh" } }), { enabled: false, command: "./verify.sh" });
  assert.throws(() => cfg({ device_verify: { enabled: true } }), /command is required/);
  assert.throws(() => cfg({ device_verify: { command: "" } }), /command/);
  assert.throws(() => cfg({ device_verify: { x: 1 } }), /not a known key/);
});

test("pr_tags: off by default, on per repo, optional test capability, unknown keys refused", () => {
  const cfg = (patch) => loadConfig({ owner_login: "o", repos: { "o/a": patch } }).repos["o/a"].pr_tags;
  assert.deepEqual(cfg({}), { enabled: false, test_capability: null });
  assert.deepEqual(cfg({ pr_tags: {} }), { enabled: false, test_capability: null });
  assert.deepEqual(cfg({ pr_tags: { enabled: true } }), { enabled: true, test_capability: null });
  assert.deepEqual(cfg({ pr_tags: { enabled: true, test_capability: "android-phone" } }), { enabled: true, test_capability: "android-phone" });
  assert.throws(() => cfg({ pr_tags: { enabled: "yes" } }), /pr_tags\.enabled/);
  assert.throws(() => cfg({ pr_tags: { test_capability: "Android Phone" } }), /test_capability/);
  assert.throws(() => cfg({ pr_tags: { x: 1 } }), /not a known key/);
});

test("deploy_check.ci_counts_as_tests: off by default, kept through loadConfig, unknown keys refused", () => {
  const cfg = (patch) => loadConfig({ owner_login: "o", repos: { "o/a": patch } }).repos["o/a"].deploy_check;
  assert.deepEqual(cfg({}), { ci_counts_as_tests: false });
  assert.deepEqual(cfg({ deploy_check: { ci_counts_as_tests: true } }), { ci_counts_as_tests: true });
  assert.throws(() => cfg({ deploy_check: { ci_counts_as_tests: "yes" } }), /ci_counts_as_tests/);
  assert.throws(() => cfg({ deploy_check: { x: 1 } }), /not a known key/);
});

test("review_autofix.extra_attempts_for_test_failures: default 1, 0 to 3", () => {
  const cfg = (patch) => loadConfig({ owner_login: "o", repos: { "o/a": patch } }).repos["o/a"].review_autofix;
  assert.equal(cfg({}).extra_attempts_for_test_failures, 1);
  assert.equal(cfg({ review_autofix: { extra_attempts_for_test_failures: 0 } }).extra_attempts_for_test_failures, 0);
  assert.throws(() => cfg({ review_autofix: { extra_attempts_for_test_failures: 4 } }), /extra_attempts_for_test_failures/);
});
