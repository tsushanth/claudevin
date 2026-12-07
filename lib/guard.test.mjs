import test, { beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { scanForSecrets, checkPaths, countDiffLines, checkSize, isQuotaText, quotaPaused, setQuotaPause, clearQuotaPause } from "./guard.mjs";
import { ensureDirs } from "./paths.mjs";
import { readEvents } from "./ledger.mjs";
import { useTempState } from "../test/helpers.mjs";

// Fake tokens are assembled at runtime so this file holds no scannable secret.
const ghp = "gh" + "p_" + "a".repeat(36);
const ghs = "gh" + "s_" + "B".repeat(36);
const ant = "sk" + "-ant-" + "api03-" + "z".repeat(40);
const aws = "AK" + "IA" + "ABCDEFGHIJKLMNOP";
const slack = "xo" + "xb-" + "1234567890-abcdefghij";
const jwt = "Bearer " + "ey" + "J" + "hbGciOiJIUzI1NiJ9".repeat(2);
const pem = "-----BEGIN " + "RSA PRIVATE KEY-----";
const generic = "api_" + "key = \"" + "Q".repeat(30) + "\"";

test("scanForSecrets finds each kind and redacts snippets", () => {
  const cases = [
    ["github_token", ghp],
    ["github_token", ghs],
    ["anthropic_key", ant],
    ["aws_access_key", aws],
    ["slack_token", slack],
    ["bearer_jwt", jwt],
    ["private_key", pem],
    ["generic_api_key", generic],
  ];
  for (const [kind, secret] of cases) {
    const hits = scanForSecrets(`line one\nconst x = '${secret}';\n`);
    const hit = hits.find((h) => h.kind === kind);
    assert.ok(hit, `${kind} not detected`);
    assert.equal(hit.line, 2);
    assert.equal(hit.snippet.length, 7, "4 chars plus three dots");
    assert.ok(hit.snippet.endsWith("..."));
    assert.ok(!hit.snippet.includes(secret.slice(5)), "full secret must not leak");
  }
});

test("scanForSecrets result never contains the full secret anywhere", () => {
  const json = JSON.stringify(scanForSecrets(`token=${ghp} and ${ant}`));
  assert.ok(!json.includes(ghp));
  assert.ok(!json.includes(ant));
  assert.ok(json.includes("ghp_..."));
});

test("scanForSecrets ignores benign text", () => {
  assert.deepEqual(scanForSecrets(""), []);
  assert.deepEqual(scanForSecrets(null), []);
  assert.deepEqual(scanForSecrets("const apiKey = process.env.API_KEY; // bearer token docs; ghp_short; AKIA short"), []);
  assert.deepEqual(scanForSecrets('api_key = "short"'), []);
});

test("checkPaths: directory prefix, ** , *, ?, dotfiles", () => {
  const deny = [".github/", "**/.env*", "**/*.pem", "**/*.key", "**/id_rsa*", "secrets/*.txt", "a?.md"];
  const bad = [
    ".github/workflows/ci.yml",
    ".github/CODEOWNERS",
    ".env",
    ".env.local",
    "app/.env.production",
    "deep/er/server.pem",
    "cert.pem",
    "keys/a.key",
    "id_rsa",
    "home/.ssh/id_rsa.pub",
    "secrets/x.txt",
    "ab.md",
    "src/.envrc.d/readme", // a matching directory denies everything under it
  ];
  const good = ["src/index.js", "README.md", "docs/github/notes.md", "environment.js", "secrets/deep/x.txt", "abc.md", "pem.txt", "keyring.js"];
  const r = checkPaths([...bad, ...good], deny);
  assert.equal(r.ok, false);
  const flagged = r.violations.map((v) => v.split(" (")[0]);
  assert.deepEqual(flagged.sort(), [...bad].sort());
  for (const v of r.violations) assert.match(v, / \(matches .+\)$/);
});

test("checkPaths: ok when nothing matches, handles ./ prefix, case and traversal", () => {
  assert.deepEqual(checkPaths(["src/a.js"], [".github/"]), { ok: true, violations: [] });
  assert.equal(checkPaths(["./.github/x.yml"], [".github/"]).ok, false);
  assert.equal(checkPaths([".GitHub/x.yml"], [".github/"]).ok, false);
  assert.equal(checkPaths(["a/../.github/x"], [".github/"]).ok, false);
  assert.equal(checkPaths(["x"], []).ok, true);
  assert.equal(checkPaths([], [".github/"]).ok, true);
});

test("checkPaths: nested dir prefix and pattern without slash", () => {
  assert.equal(checkPaths(["pkg/node_modules/x/index.js"], ["node_modules/"]).ok, false);
  assert.equal(checkPaths(["vendor/x.js"], ["vendor/"]).ok, false);
  assert.equal(checkPaths(["a/b/c.pem"], ["*.pem"]).ok, false);
  assert.equal(checkPaths(["src/gen/x.js"], ["src/gen/**"]).ok, false);
  assert.equal(checkPaths(["src/other/x.js"], ["src/gen/**"]).ok, true);
  assert.equal(checkPaths(["a.b"], ["a.b"]).ok, false);
  assert.equal(checkPaths(["axb"], ["a.b"]).ok, true, "dot is literal");
});

const DIFF = `diff --git a/f.txt b/f.txt
index 111..222 100644
--- a/f.txt
+++ b/f.txt
@@ -1,4 +1,5 @@
 keep
-old one
-old two
+new one
+new two
+new three
 tail
`;

test("countDiffLines counts added and removed, ignoring headers", () => {
  assert.deepEqual(countDiffLines(DIFF), { added: 3, removed: 2, total: 5 });
  assert.deepEqual(countDiffLines(""), { added: 0, removed: 0, total: 0 });
  assert.deepEqual(countDiffLines(undefined), { added: 0, removed: 0, total: 0 });
});

test("countDiffLines counts content that looks like headers inside hunks", () => {
  const d = `--- a/x\n+++ b/x\n@@ -1,2 +1,2 @@\n--- removed dashes\n+++ added pluses\n`;
  assert.deepEqual(countDiffLines(d), { added: 1, removed: 1, total: 2 });
});

test("countDiffLines handles several files, new files and no-newline marker", () => {
  const d = `diff --git a/n b/n
new file mode 100644
index 0..1
--- /dev/null
+++ b/n
@@ -0,0 +1,2 @@
+a
+b
diff --git a/m b/m
--- a/m
+++ b/m
@@ -1 +1 @@
-x
\\ No newline at end of file
+y
\\ No newline at end of file
`;
  assert.deepEqual(countDiffLines(d), { added: 3, removed: 1, total: 4 });
});

test("countDiffLines falls back for bare +/- lines", () => {
  assert.equal(countDiffLines("+a\n+b\n-c\n").total, 3);
});

test("checkSize compares total to max", () => {
  assert.deepEqual(checkSize(DIFF, 5), { ok: true, total: 5 });
  assert.deepEqual(checkSize(DIFF, 4), { ok: false, total: 5 });
});

test("isQuotaText", () => {
  for (const s of [
    "Claude usage limit reached",
    "You have hit the rate limit",
    "rate_limit_error",
    "HTTP 429 Too Many Requests",
    "Quota exceeded",
    "5-hour limit reached",
    "Your limit resets at 3pm",
    "RATE LIMIT",
  ]) {
    assert.equal(isQuotaText(s), true, s);
  }
  for (const s of ["all good", "edited 4290 lines", "", null, undefined, 42]) assert.equal(isQuotaText(s), false, String(s));
});

let t;
beforeEach(() => {
  t = useTempState();
});
afterEach(() => t.cleanup());

test("quota pause round trip", () => {
  assert.deepEqual(quotaPaused(), { paused: false, until: null });
  const until = setQuotaPause(2);
  const q = quotaPaused();
  assert.equal(q.paused, true);
  assert.equal(q.until, until);
  const ms = Date.parse(until) - Date.now();
  assert.ok(ms > 1.9 * 3600_000 && ms <= 2 * 3600_000);
  assert.equal(readEvents({ type: "quota_pause" }).length, 1);
  assert.equal(setQuotaPause(0), null);
  assert.equal(quotaPaused().paused, false);
  assert.equal(fs.existsSync(ensureDirs().quotaFile), false);
});

test("expired or corrupt pause file means not paused", () => {
  const f = ensureDirs().quotaFile;
  fs.writeFileSync(f, new Date(Date.now() - 1000).toISOString());
  assert.deepEqual(quotaPaused(), { paused: false, until: null });
  fs.writeFileSync(f, "garbage");
  assert.deepEqual(quotaPaused(), { paused: false, until: null });
  setQuotaPause(1);
  clearQuotaPause();
  clearQuotaPause();
  assert.equal(quotaPaused().paused, false);
});
