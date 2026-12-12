import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildSettings, writeSettings, defaultDenyReads, resolveWritePaths } from "./sandbox-settings.mjs";
import { DEFAULT_ALLOWED_HOSTS, DEFAULT_WRITE_PATHS, DEFAULT_ALLOWED_BASH } from "../lib/sandbox-defaults.mjs";

test("buildSettings enables the sandbox with safe defaults", () => {
  const wt = path.join(os.tmpdir(), "wt-example");
  const s = buildSettings({ worktree: wt, home: "/home/someone" });
  assert.equal(s.sandbox.enabled, true);
  assert.equal(s.sandbox.allowUnsandboxedCommands, false);
  assert.deepEqual(s.sandbox.filesystem.allowWrite, [wt, ...resolveWritePaths(DEFAULT_WRITE_PATHS, "/home/someone")]);
  assert.deepEqual(s.sandbox.network.allowedDomains, [...DEFAULT_ALLOWED_HOSTS]);
  assert.equal(s.sandbox.autoAllowBashIfSandboxed, false);
  assert.equal(s.sandbox.failIfUnavailable, true);
  for (const p of [".ssh", ".aws", ".config/gh", ".claude", ".netrc", ".mcp.json"]) {
    assert.ok(s.sandbox.filesystem.denyRead.includes(path.join("/home/someone", p)), p);
  }
  assert.ok(s.permissions.deny.includes("Read(**/.env*)"));
  assert.ok(s.permissions.deny.includes("Read(~/.ssh/**)"));
});

test("hosts and extra write paths are passed through; relative worktree rejected", () => {
  const s = buildSettings({ worktree: "/w/a", allowedHosts: ["registry.example.com"], cacheWritePaths: [], extraWritePaths: ["/w/.git/x"], failIfUnavailable: false });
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

test("default hosts are the package registries, and github.com is not one of them", () => {
  for (const h of ["services.gradle.org", "plugins.gradle.org", "repo.maven.apache.org", "dl.google.com", "maven.google.com", "jitpack.io", "registry.npmjs.org", "pypi.org", "files.pythonhosted.org"]) {
    assert.ok(DEFAULT_ALLOWED_HOSTS.includes(h), h);
  }
  assert.equal(DEFAULT_ALLOWED_HOSTS.some((h) => h.includes("github") || h.includes("*")), false);
});

test("default caches are writable outside the worktree, but secret and startup-script locations are not", () => {
  const s = buildSettings({ worktree: "/w/a", home: "/home/someone" });
  const w = s.sandbox.filesystem.allowWrite;
  for (const p of [".gradle/caches", ".gradle/wrapper", ".npm", ".cache/pip", ".cargo/registry"]) assert.ok(w.includes(path.join("/home/someone", p)), p);
  // Whole ~/.gradle (init.d, gradle.properties), ~/.cargo (credentials.toml) and the home itself are never writable.
  for (const p of ["/home/someone", "/home/someone/.gradle", "/home/someone/.cargo", "/home/someone/.cache"]) assert.equal(w.includes(p), false, p);
  const deny = s.sandbox.filesystem.denyRead;
  for (const p of [".ssh", ".aws", ".config/gh", "Library/Keychains", ".gradle/gradle.properties", ".gradle/init.d", ".cargo/credentials.toml", ".pypirc", ".npmrc"]) {
    assert.ok(deny.includes(path.join("/home/someone", p)), p);
    assert.ok(s.sandbox.filesystem.denyWrite.includes(path.join("/home/someone", p)), `${p} write`);
  }
  assert.equal(w.some((x) => deny.some((d) => x === d || x.startsWith(d + path.sep))), false, "no writable path inside a denied one");
});

test("overrides: no network, no caches; a cache path inside a denied location is dropped", () => {
  const none = buildSettings({ worktree: "/w/a", home: "/h", allowedHosts: [], cacheWritePaths: [] });
  assert.deepEqual(none.sandbox.network.allowedDomains, []);
  assert.deepEqual(none.sandbox.filesystem.allowWrite, ["/w/a"]);
  const bad = buildSettings({ worktree: "/w/a", home: "/h", cacheWritePaths: ["/h/.ssh", "/h/.ssh/keys", "/h/.gradle/init.d/x", "/h/.gradle", "/h/.npm"] });
  assert.deepEqual(bad.sandbox.filesystem.allowWrite, ["/w/a", "/h/.npm"]);
});

test("resolveWritePaths keeps only ~/ paths below home", () => {
  assert.deepEqual(resolveWritePaths(["~/.npm", "~/a/b", "/abs", "~/../x", "~/", "rel", "~"], "/h"), ["/h/.npm", "/h/a/b"]);
  assert.deepEqual(resolveWritePaths(undefined, "/h"), []);
});

test("default allowed_bash covers the common build and test commands and nothing that pushes", () => {
  for (const c of ["./gradlew", "gradle", "npm test", "npm run", "npx", "node", "python -m pytest"]) assert.ok(DEFAULT_ALLOWED_BASH.includes(c), c);
  assert.equal(DEFAULT_ALLOWED_BASH.some((c) => /push|remote|^gh|curl|wget|ssh|sudo|rm\b/.test(c)), false);
});
