import test, { beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { tempDir, useTempState, fakeGh } from "../test/helpers.mjs";
import { main, USAGE } from "./agentctl.mjs";

const BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), "agentctl.mjs");
let state;
let dir;
let cfgFile;
let prevCfg;
beforeEach(() => {
  state = useTempState();
  dir = tempDir("agentctl-res-");
  cfgFile = path.join(dir, "repos.json");
  fs.writeFileSync(cfgFile, JSON.stringify({ owner_login: "o", resources: { device: { lock_file: path.join(dir, "pixel.lock") } }, repos: {} }));
  prevCfg = process.env.CLAUDEVIN_CONFIG;
  process.env.CLAUDEVIN_CONFIG = cfgFile;
});
afterEach(() => {
  if (prevCfg === undefined) delete process.env.CLAUDEVIN_CONFIG;
  else process.env.CLAUDEVIN_CONFIG = prevCfg;
  state.cleanup();
  fs.rmSync(dir, { recursive: true, force: true });
});

const nowFn = () => new Date(2026, 11, 7, 12, 0, 0);
const roomy = { existsSync: () => true, statfsSync: () => ({ bavail: 100 * 1024, bsize: 1024 * 1024 }) };
const noPhone = async () => ({ code: 0, stdout: "List of devices attached\n\n", stderr: "" });
const gh = (remaining) => fakeGh({ "api rate_limit": { resources: { core: { limit: 5000, remaining, reset: Math.floor(nowFn().getTime() / 1000) + 12 * 60 } } } });

function capture(resourceDeps) {
  const out = [];
  return { out, io: { out: (s) => out.push(s), err: (s) => out.push(`ERR ${s}`), color: false, resourceDeps: { now: nowFn, fs: roomy, platform: "win32", run: noPhone, ...resourceDeps } } };
}

test("help lists the resources command", () => {
  assert.match(USAGE, /resources\s+show what the factory needs/);
});

test("agentctl resources prints one block per resource and exits 0 even when things are missing", async () => {
  const c = capture({ gh: gh(10) });
  const code = await main(["resources"], c.io);
  assert.equal(code, 0);
  const text = c.out.join("\n");
  assert.match(text, /^github\s+missing\s+10 requests left, need 300; resets in 12 min \[required before claiming a task\]/m);
  assert.match(text, /retry: look again in 13 min \(rate_limit_low\)/);
  assert.match(text, /^disk\s+ok\s+100 GB free/m);
  assert.match(text, /^memory\s+ok/m);
  assert.match(text, /^device\s+missing\s+no phone attached/m);
  assert.doesNotMatch(text, /^device.*required before claiming/m);
});

test("agentctl resources exits 0 when everything is fine too", async () => {
  const c = capture({ gh: gh(4000) });
  assert.equal(await main(["resources"], c.io), 0);
  assert.match(c.out.join("\n"), /^github\s+ok/m);
});

test("status shows `resources: waiting for github (resets in 12 min)` or `resources: ok`", async () => {
  const waiting = capture({ gh: gh(10) });
  assert.equal(await main(["status"], waiting.io), 0);
  assert.ok(waiting.out.includes("resources: waiting for github (resets in 12 min)"), waiting.out.join("|"));
  const fine = capture({ gh: gh(4000) });
  assert.equal(await main(["status"], fine.io), 0);
  assert.ok(fine.out.includes("resources: ok"));
});

test("status as a real process, with the preflight switched off", () => {
  const r = spawnSync(process.execPath, [BIN, "status"], { env: { ...process.env, CLAUDEVIN_STATE: state.dir, CLAUDEVIN_CONFIG: cfgFile, CLAUDEVIN_RESOURCES: "off", NO_COLOR: "1" }, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^resources: ok$/m);
});
