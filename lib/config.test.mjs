import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { loadConfig, normalizeConfig, repoConfig } from "./config.mjs";
import { tempDir } from "../test/helpers.mjs";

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
  assert.deepEqual(r.scouts, { enabled: [], error_feed: null, max_issue_title: 120 });
  assert.deepEqual(r.release, {
    merge_method: "squash",
    require_reviewer_clean: true,
    low_risk_globs: ["**/*.test.*", "**/test/**", "**/tests/**", "docs/**", "**/*.md"],
    max_low_risk_lines: 120,
    post_merge_check: [],
    revert_on_failure: true,
    deploy_command: null,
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
