import test from "node:test";
import assert from "node:assert/strict";
import { loadConfig, OBJECTIVE_CATEGORIES, OBJECTIVE_GOALS, SELF_IMPROVE_SCOPES } from "./config.mjs";
import { CATEGORIES } from "../factory/scouts/ideas.mjs";

// secret-looking fixtures are built by concatenation so the pre-push scanner ignores this file
const FAKE_TOKEN = "ghp_" + "a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8";

const metric = { name: "MRR", command: ["node", "scripts/mrr.mjs"], path: "data.mrr", direction: "up" };
const repoWith = (extra) => loadConfig({ owner_login: "o", repos: { "o/a": extra } }).repos["o/a"];
const obj = (o) => repoWith({ objective: { goal: "revenue", statement: "reach $500 MRR from the pro subscription", metric, ...o } }).objective;
const bad = (extra, re) => assert.throws(() => repoWith(extra), re);
const badObj = (o, re) => bad({ objective: { goal: "revenue", statement: "grow", metric, ...o } }, re);

test("objective and self_improve default to off", () => {
  const r = repoWith({});
  assert.equal(r.objective, null);
  assert.deepEqual(r.self_improve, { enabled: false, scopes: ["priorities", "prompts"], retro_every_days: 7 });
});

test("a minimal revenue objective gets defaults", () => {
  const o = obj({});
  assert.equal(o.goal, "revenue");
  assert.equal(o.horizon_days, 28);
  assert.equal(o.max_active_experiments, 2);
  assert.deepEqual(o.categories, []);
  assert.equal(o.benchmark, null);
  assert.deepEqual(o.metric, { ...metric, baseline: null, target: null, noise_floor: 0 });
});

test("goal enum, statement length, unknown keys", () => {
  assert.deepEqual(OBJECTIVE_GOALS, ["revenue", "user_acquisition", "feature_parity", "retention", "quality", "custom"]);
  for (const goal of OBJECTIVE_GOALS.filter((g) => g !== "feature_parity")) assert.equal(obj({ goal }).goal, goal);
  badObj({ goal: "world_domination" }, /objective\.goal must be one of/);
  badObj({ goal: undefined }, /objective\.goal is required/);
  badObj({ statement: undefined }, /objective\.statement is required/);
  badObj({ statement: "x".repeat(501) }, /at most 500/);
  badObj({ surprise: 1 }, /objective\.surprise is not a known key/);
  bad({ objective: "grow" }, /objective must be null or an object/);
});

test("metric is validated strictly", () => {
  badObj({ metric: { ...metric, command: "node x" } }, /command must be null or a non-empty array/);
  badObj({ metric: { ...metric, command: [] } }, /metric\.command/);
  badObj({ metric: { ...metric, direction: "sideways" } }, /direction must be one of/);
  badObj({ metric: { ...metric, direction: undefined } }, /direction is required/);
  badObj({ metric: { ...metric, path: "data..mrr" } }, /dot path/);
  badObj({ metric: { ...metric, path: "__proto__;rm" } }, /dot path/);
  badObj({ metric: { ...metric, baseline: "12" } }, /baseline must be a finite number/);
  badObj({ metric: { ...metric, noise_floor: -1 } }, /noise_floor must be zero or more/);
  badObj({ metric: { ...metric, extra: 1 } }, /metric\.extra is not a known key/);
  badObj({ metric: undefined }, /objective\.metric is required for goal "revenue"/);
  assert.equal(obj({ metric: { ...metric, path: "rows[0].value", baseline: 10, target: 500, noise_floor: 2.5 } }).metric.noise_floor, 2.5);
});

test("no secrets in the statement or in commands", () => {
  badObj({ statement: `use ${FAKE_TOKEN}` }, /statement looks like it contains a secret/);
  badObj({ metric: { ...metric, command: ["curl", "-H", `Authorization: Bearer ${FAKE_TOKEN}`] } }, /metric\.command looks like it contains a secret/);
});

test("feature_parity needs a benchmark; urls must be https without credentials", () => {
  const fp = { goal: "feature_parity", statement: "match Rival on the core features", metric: undefined };
  bad({ objective: fp }, /objective\.benchmark is required for goal "feature_parity"/);
  const ok = repoWith({ objective: { ...fp, benchmark: { name: "Rival", store_url: "https://play.google.com/store/apps/details?id=x", urls: ["https://rival.example/features"] } } }).objective;
  assert.equal(ok.benchmark.name, "Rival");
  assert.equal(ok.metric, null, "a metric is optional for feature_parity");
  const b = (benchmark) => bad({ objective: { ...fp, benchmark } }, /benchmark/);
  b({ name: "Rival", store_url: "http://rival.example/x" });
  b({ name: "Rival", urls: ["http://rival.example/x"] });
  b({ name: "Rival", urls: ["https://user:pw@rival.example/x"] });
  b({ name: "Rival", urls: ["not a url"] });
  b({ urls: ["https://rival.example/"] });
  b({ name: "Rival", snapshot_command: "cat x" });
  b({ name: "Rival", snapshot_command: ["tool", "--key", FAKE_TOKEN] });
  // optional for other goals
  assert.equal(obj({ benchmark: { name: "Rival" } }).benchmark.name, "Rival");
});

test("horizon, experiment cap and categories", () => {
  assert.equal(obj({ horizon_days: 14, max_active_experiments: 3 }).horizon_days, 14);
  badObj({ horizon_days: 0 }, /horizon_days must be a positive integer/);
  badObj({ horizon_days: 400 }, /at most 365/);
  badObj({ max_active_experiments: 11 }, /at most 10/);
  assert.deepEqual(obj({ categories: ["growth", "ux", "growth"] }).categories, ["growth", "ux"]);
  badObj({ categories: ["nonsense"] }, /not an idea category/);
  assert.deepEqual(OBJECTIVE_CATEGORIES, CATEGORIES, "config and the ideas scout agree on the categories");
});

test("self_improve: guardrails is never a valid scope", () => {
  assert.deepEqual(SELF_IMPROVE_SCOPES, ["priorities", "prompts"]);
  const ok = repoWith({ self_improve: { enabled: true, scopes: ["prompts"], retro_every_days: 14 } }).self_improve;
  assert.deepEqual(ok, { enabled: true, scopes: ["prompts"], retro_every_days: 14 });
  for (const scope of ["guardrails", "allowlists", "deny_paths", "autonomy", "oversight", "config"]) {
    bad({ self_improve: { enabled: true, scopes: ["priorities", scope] } }, /can never be self-applied/);
  }
  bad({ self_improve: { scopes: ["whatever"] } }, /is not a valid scope/);
  bad({ self_improve: { enabled: "yes" } }, /self_improve\.enabled must be true or false/);
  bad({ self_improve: { retro_every_days: 0 } }, /retro_every_days/);
  bad({ self_improve: { extra: 1 } }, /self_improve\.extra is not a known key/);
});
