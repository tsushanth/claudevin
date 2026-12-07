import test from "node:test";
import assert from "node:assert/strict";
import { loadConfig } from "./config.mjs";

const cfg = (resources, repo = {}) => loadConfig({ owner_login: "o", resources, repos: { "o/app": repo } });
const bad = (resources, re) => assert.throws(() => cfg(resources), re);

test("resources has a default for every key", () => {
  assert.deepEqual(loadConfig({ owner_login: "o" }).resources, {
    github: { min_remaining: 300 },
    disk: { min_free_gb: 2, path: null },
    memory: { min_free_percent: 15 },
    device: { serial: null, lock_file: "/tmp/pixel-device.lock", max_claim_minutes: 45 },
    require_before_claim: ["github", "disk"],
  });
});

test("resources values are accepted and kept", () => {
  const r = cfg({
    github: { min_remaining: 100 },
    disk: { min_free_gb: 0.5, path: "/var/work" },
    memory: { min_free_percent: 10 },
    device: { serial: "R5CT61VZ33V", lock_file: "/tmp/other.lock", max_claim_minutes: 30 },
    require_before_claim: ["github", "memory", "github"],
  }).resources;
  assert.equal(r.github.min_remaining, 100);
  assert.deepEqual(r.disk, { min_free_gb: 0.5, path: "/var/work" });
  assert.equal(r.memory.min_free_percent, 10);
  assert.deepEqual(r.device, { serial: "R5CT61VZ33V", lock_file: "/tmp/other.lock", max_claim_minutes: 30 });
  assert.deepEqual(r.require_before_claim, ["github", "memory"]);
  assert.deepEqual(cfg({ require_before_claim: [] }).resources.require_before_claim, []);
});

test("unknown keys are rejected at every level", () => {
  bad({ gihub: {} }, /resources\.gihub is not a known key/);
  bad({ github: { min: 1 } }, /resources\.github\.min is not a known key/);
  bad({ disk: { free: 1 } }, /resources\.disk\.free is not a known key/);
  bad({ memory: { percent: 1 } }, /resources\.memory\.percent is not a known key/);
  bad({ device: { adb: "x" } }, /resources\.device\.adb is not a known key/);
});

test("ranges and types are checked", () => {
  bad({ github: { min_remaining: -1 } }, /min_remaining/);
  bad({ github: { min_remaining: 1.5 } }, /min_remaining/);
  bad({ github: { min_remaining: 20000 } }, /min_remaining/);
  bad({ disk: { min_free_gb: -1 } }, /min_free_gb/);
  bad({ disk: { min_free_gb: "2" } }, /min_free_gb/);
  bad({ disk: { path: "relative/dir" } }, /absolute/);
  bad({ memory: { min_free_percent: 95 } }, /min_free_percent/);
  bad({ memory: { min_free_percent: NaN } }, /min_free_percent/);
  bad({ device: { max_claim_minutes: 0 } }, /max_claim_minutes/);
  bad({ device: { max_claim_minutes: 5000 } }, /max_claim_minutes/);
  bad({ device: { serial: "a b; rm -rf" } }, /serial/);
  bad({ device: { lock_file: "lock" } }, /absolute/);
  bad({ require_before_claim: ["github", "toaster"] }, /not a resource/);
  bad({ require_before_claim: "github" }, /array/);
  bad("yes", /resources must be an object/);
});

test("device_test_commands: argv arrays only, default empty", () => {
  assert.deepEqual(cfg({}, {}).repos["o/app"].device_test_commands, []);
  assert.deepEqual(cfg({}, { device_test_commands: [["./gradlew", "connectedDebugAndroidTest"]] }).repos["o/app"].device_test_commands, [["./gradlew", "connectedDebugAndroidTest"]]);
  assert.throws(() => cfg({}, { device_test_commands: ["./gradlew connectedCheck"] }), /device_test_commands\[0\].*argv/);
  assert.throws(() => cfg({}, { device_test_commands: [[]] }), /device_test_commands\[0\]/);
  assert.throws(() => cfg({}, { device_test_commands: "adb shell" }), /device_test_commands/);
});
