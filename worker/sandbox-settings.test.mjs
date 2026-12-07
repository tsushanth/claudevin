import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildSettings, writeSettings, defaultDenyReads } from "./sandbox-settings.mjs";

test("buildSettings enables the sandbox with safe defaults", () => {
  const wt = path.join(os.tmpdir(), "wt-example");
  const s = buildSettings({ worktree: wt, home: "/home/someone" });
  assert.equal(s.sandbox.enabled, true);
  assert.equal(s.sandbox.allowUnsandboxedCommands, false);
  assert.deepEqual(s.sandbox.filesystem.allowWrite, [wt]);
  assert.deepEqual(s.sandbox.network.allowedDomains, []);
  for (const p of [".ssh", ".aws", ".config/gh", ".claude", ".netrc", ".mcp.json"]) {
    assert.ok(s.sandbox.filesystem.denyRead.includes(path.join("/home/someone", p)), p);
  }
  assert.ok(s.permissions.deny.includes("Read(**/.env*)"));
  assert.ok(s.permissions.deny.includes("Read(~/.ssh/**)"));
});

test("hosts and extra write paths are passed through; relative worktree rejected", () => {
  const s = buildSettings({ worktree: "/w/a", allowedHosts: ["registry.example.com"], extraWritePaths: ["/w/.git/x"], failIfUnavailable: false });
  assert.deepEqual(s.sandbox.network.allowedDomains, ["registry.example.com"]);
  assert.deepEqual(s.sandbox.filesystem.allowWrite, ["/w/a", "/w/.git/x"]);
  assert.equal(s.sandbox.failIfUnavailable, false);
  assert.throws(() => buildSettings({ worktree: "relative" }));
  const d = defaultDenyReads("/h");
  assert.ok(d.length >= 7);
  for (const p of ["/h/.ssh", "/h/.gradle/gradle.properties", "/h/Documents/apple_dev", "/h/private_keys", "/h/.ops-harness"]) assert.ok(d.includes(p), p);
});

test("writeSettings writes valid JSON and returns the path", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sbx-"));
  try {
    const obj = buildSettings({ worktree: "/w/a" });
    const file = writeSettings(path.join(dir, "nested"), obj);
    assert.ok(file.startsWith(dir));
    assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), obj);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
