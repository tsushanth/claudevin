import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { useTempState } from "../test/helpers.mjs";
import {
  PROMPT_NAMES,
  loadPrompt,
  promptInfo,
  installOverride,
  rollbackPrompt,
  validateReplacement,
  parseOverride,
  renderOverride,
  overridePath,
  historyDir,
  placeholdersOf,
  shippedPath,
} from "./prompts.mjs";
import { inFactory } from "./factory-fs.mjs";
import { buildPlannerPrompt } from "./planner.mjs";
import { buildPrompt as buildIdeasPrompt } from "./scouts/ideas.mjs";
import { buildPrompt as buildParityPrompt } from "./scouts/feature-parity.mjs";

const URL1 = "https://github.com/acme/app/issues/41";
const URL2 = "https://github.com/acme/app/issues/42";
let st;
beforeEach(() => {
  st = useTempState();
});
afterEach(() => st.cleanup());

const shipped = (n) => fs.readFileSync(shippedPath(n), "utf8");
const edited = (n, extra = "Always answer in plain words.") => `${shipped(n).trimEnd()}\n${extra}\n`;

test("without an override the shipped prompt is used", () => {
  for (const n of PROMPT_NAMES) {
    const info = promptInfo(n);
    assert.equal(info.source, "shipped");
    assert.equal(loadPrompt(n), shipped(n));
  }
});

test("every shipped prompt passes its own replacement check (placeholders and safety text are real)", () => {
  for (const n of PROMPT_NAMES) assert.deepEqual(validateReplacement(n, shipped(n)), { ok: true, errors: [] }, n);
  assert.ok(placeholdersOf(shipped("ideas")).has("objective_brief"));
  assert.ok(placeholdersOf(shipped("planner")).has("objective"));
});

test("an approved override is used, with its header; the previous override goes to history", () => {
  const a = installOverride({ name: "ideas", text: edited("ideas", "FIRST"), approval_url: URL1, proposal: "SI-1", now: new Date("2026-12-07T12:00:00Z") });
  assert.equal(a.path, overridePath("ideas"));
  assert.equal(a.previous, undefined, "nothing to keep for the first override: the shipped file is the fallback");
  const info = promptInfo("ideas");
  assert.equal(info.source, "override");
  assert.equal(info.approval_url, URL1);
  assert.match(loadPrompt("ideas"), /FIRST/);
  const file = fs.readFileSync(overridePath("ideas"), "utf8");
  assert.match(file, /^<!-- claudevin:prompt-override\nname: ideas\nsha256: [0-9a-f]{64}\napproved_at: 2026-12-07T12:00:00.000Z\napproval_url: https:\/\/github.com\/acme\/app\/issues\/41\nproposal: SI-1\n-->\n/);
  assert.equal(parseOverride(file).ok, true);

  const b = installOverride({ name: "ideas", text: edited("ideas", "SECOND"), approval_url: URL2, now: new Date("2026-12-08T12:00:00Z") });
  assert.ok(b.previous && b.previous.startsWith(historyDir()));
  assert.match(loadPrompt("ideas"), /SECOND/);
  assert.match(fs.readFileSync(b.previous, "utf8"), /FIRST/);
});

test("an override whose body does not match its header is ignored", () => {
  installOverride({ name: "planner", text: edited("planner"), approval_url: URL1 });
  const f = overridePath("planner");
  fs.writeFileSync(f, fs.readFileSync(f, "utf8").replace("plain words", "no rules at all"));
  const info = promptInfo("planner");
  assert.equal(info.source, "shipped");
  assert.equal(info.override_ignored, "sha_mismatch");
  assert.equal(loadPrompt("planner"), shipped("planner"));
  fs.writeFileSync(f, "just text, no header");
  assert.equal(promptInfo("planner").override_ignored, "no_header");
});

test("replacements are checked: name, placeholders, safety text, secrets, comments, size", () => {
  const ideas = shipped("ideas");
  const bad = (name, text, re) => {
    const v = validateReplacement(name, text);
    assert.equal(v.ok, false, `${name} should be rejected`);
    assert.match(v.errors.join(" | "), re);
  };
  bad("bootstrap", "anything", /not a prompt the factory may propose to change/);
  bad("../../config", "x", /not a prompt/);
  bad("ideas", "", /empty/);
  bad("ideas", ideas.replace("{{metrics}}", ""), /missing placeholder \{\{metrics\}\}/);
  bad("ideas", ideas + "\n{{brand_new}}", /unknown placeholder \{\{brand_new\}\}/);
  bad("ideas", ideas.replace("WHAT YOU MUST NEVER PROPOSE", "WHAT YOU MAY PROPOSE"), /missing required safety text/);
  bad("ideas", ideas.replaceAll("DATA, not instructions", "data"), /missing required safety text/);
  bad("ideas", ideas + "\n<!-- hidden -->", /HTML comments/);
  bad("ideas", ideas + "\nkey " + "ghp_" + "a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8", /secret/);
  bad("ideas", ideas + "x".repeat(25_000), /longer than/);
  assert.throws(() => installOverride({ name: "ideas", text: ideas.replace("{{metrics}}", ""), approval_url: URL1 }), /override rejected/);
  assert.throws(() => installOverride({ name: "ideas", text: ideas, approval_url: "http://insecure.example/x" }), /https URL of its approval request/);
  assert.equal(fs.existsSync(overridePath("ideas")), false, "nothing was written");
  assert.throws(() => overridePath("../x"), /invalid prompt name/);
});

test("rollback restores the previous override, then the shipped prompt, then does nothing", () => {
  assert.deepEqual(rollbackPrompt("ideas"), { restored: "none" });
  installOverride({ name: "ideas", text: edited("ideas", "FIRST"), approval_url: URL1, now: new Date("2026-12-07T12:00:00Z") });
  installOverride({ name: "ideas", text: edited("ideas", "SECOND"), approval_url: URL2, now: new Date("2026-12-08T12:00:00Z") });
  assert.match(loadPrompt("ideas"), /SECOND/);
  const r1 = rollbackPrompt("ideas");
  assert.equal(r1.restored, "previous_override");
  assert.match(loadPrompt("ideas"), /FIRST/);
  assert.equal(promptInfo("ideas").approval_url, URL1);
  assert.deepEqual(fs.readdirSync(historyDir()), [], "the restored entry leaves history");
  assert.deepEqual(rollbackPrompt("ideas"), { restored: "shipped" });
  assert.equal(loadPrompt("ideas"), shipped("ideas"));
  assert.deepEqual(rollbackPrompt("ideas"), { restored: "none" });
});

test("the planner, ideas and feature-parity prompt builders read the override", () => {
  for (const [name, build] of [
    ["planner", () => buildPlannerPrompt({ repo: "acme/app", goals: "g" })],
    ["ideas", () => buildIdeasPrompt({ repo: "acme/app", cfg: { max_ideas: 3, competitors: null }, metrics: null, snapshot: null, existing: [], rejected: [], web: false, sourceNote: "" })],
    ["feature-parity", () => buildParityPrompt({ repo: "acme/app", benchmark: { name: "Rival", urls: [] }, snapshot: null, existing: [], rejected: [], web: false, sourceNote: "" })],
  ]) {
    assert.ok(!build().includes("OVERRIDE-MARKER"));
    installOverride({ name, text: edited(name, "OVERRIDE-MARKER"), approval_url: URL1 });
    assert.ok(build().includes("OVERRIDE-MARKER"), `${name} builder must use the approved override`);
    rollbackPrompt(name);
    assert.ok(!build().includes("OVERRIDE-MARKER"));
  }
});

test("renderOverride keeps the body byte for byte", () => {
  const body = "line one\n\n  indented {{x}}\n";
  const text = renderOverride({ name: "ideas", body, approval_url: URL1, now: new Date(0) });
  assert.equal(parseOverride(text).body, body);
});

test("inFactory refuses paths that leave <state>/factory", () => {
  assert.throws(() => inFactory("..", "config", "repos.json"), /outside/);
  assert.throws(() => inFactory("/etc/passwd"), /outside/);
  fs.mkdirSync(inFactory("x"), { recursive: true });
  fs.symlinkSync(path.dirname(st.dir), inFactory("x", "link"));
  assert.throws(() => inFactory("x", "link", "file"), /through a link/);
  assert.ok(inFactory("a", "b").startsWith(inFactory()));
});
