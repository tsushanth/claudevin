import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { useTempState } from "../test/helpers.mjs";
import { installOverride, loadPrompt, shippedPath } from "../factory/prompts.mjs";
import { inFactory } from "../factory/factory-fs.mjs";

const BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), "agentctl.mjs");
let st;
beforeEach(() => {
  st = useTempState();
});
afterEach(() => st.cleanup());

const ctl = (...args) => {
  const r = spawnSync(process.execPath, [BIN, ...args], { env: { ...process.env, CLAUDEVIN_STATE: st.dir, NO_COLOR: "1" }, encoding: "utf8" });
  return { code: r.status, out: r.stdout, err: r.stderr };
};

test("usage lists the new subcommands", () => {
  const r = ctl("help");
  assert.match(r.out, /factory proposals/);
  assert.match(r.out, /factory rollback-prompt <name>/);
});

test("factory proposals: empty, then a list with approval URLs", () => {
  assert.match(ctl("factory", "proposals").out, /proposals: none yet/);
  fs.mkdirSync(inFactory("self-improve"), { recursive: true });
  fs.writeFileSync(
    inFactory("self-improve", "proposals.json"),
    JSON.stringify([
      { id: "SI-aaaaaaaaaa", repo: "acme/app", scope: "prompts", prompt: "ideas", status: "pending", title: "Name the metric", request_url: "https://github.com/acme/app/issues/5" },
      { id: "SI-bbbbbbbbbb", repo: "acme/app", scope: "guardrails-note", status: "human_only", title: "Allow more paths" },
    ]),
  );
  const r = ctl("factory", "proposals");
  assert.equal(r.code, 0);
  assert.match(r.out, /SI-aaaaaaaaaa {2}acme\/app {2}prompts:ideas {2}\[pending\] {2}Name the metric\n {4}approval: https:\/\/github.com\/acme\/app\/issues\/5/);
  assert.match(r.out, /SI-bbbbbbbbbb {2}acme\/app {2}guardrails-note {2}\[human_only\] {2}Allow more paths/);
});

test("factory rollback-prompt restores the previous override, then the shipped prompt", () => {
  const text = (extra) => `${fs.readFileSync(shippedPath("planner"), "utf8").trimEnd()}\n${extra}\n`;
  const url = "https://github.com/acme/app/issues/5";
  installOverride({ name: "planner", text: text("ONE"), approval_url: url, now: new Date("2026-12-07T10:00:00Z") });
  installOverride({ name: "planner", text: text("TWO"), approval_url: url, now: new Date("2026-12-07T11:00:00Z") });
  let r = ctl("factory", "rollback-prompt", "planner");
  assert.equal(r.code, 0);
  assert.match(r.out, /planner restored to the previous override/);
  assert.match(loadPrompt("planner"), /ONE/);
  r = ctl("factory", "rollback-prompt", "planner");
  assert.match(r.out, /planner restored to the shipped prompt/);
  assert.ok(!loadPrompt("planner").includes("ONE"));
  assert.match(ctl("factory", "rollback-prompt", "planner").out, /has no override, nothing to do/);
});

test("factory rollback-prompt needs exactly one valid name", () => {
  assert.equal(ctl("factory", "rollback-prompt").code, 2);
  assert.equal(ctl("factory", "rollback-prompt", "a", "b").code, 2);
  const bad = ctl("factory", "rollback-prompt", "../../config/repos");
  assert.equal(bad.code, 1);
  assert.match(bad.err, /invalid prompt name/);
});
