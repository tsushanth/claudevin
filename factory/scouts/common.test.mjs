import { test } from "node:test";
import assert from "node:assert/strict";
import { fence, redactSecrets, redactPii, safeTitle, hashKey, normalizeText, truncate, nowMs, stripControl } from "./common.mjs";
import { scouts, loadScouts } from "./index.mjs";
import { INJECTION } from "./testkit.mjs";

const GH_TOKEN = "ghp_" + "a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8";

test("fence neutralizes triple backticks so text cannot escape the block", () => {
  const out = fence("before\n```\nescaped?\n```\nafter ````` more");
  const inner = out.split("\n").slice(1, -1).join("\n");
  assert.ok(out.startsWith("```text\n") && out.endsWith("\n```"));
  assert.ok(!inner.includes("```"));
  assert.equal(out.match(/```/g).length, 2);
});

test("fence redacts secrets and keeps the rest", () => {
  const out = fence(`line one\ntoken = ${GH_TOKEN}\nline three`);
  assert.ok(!out.includes(GH_TOKEN));
  assert.ok(out.includes("[redacted]"));
  assert.ok(out.includes("line one") && out.includes("line three"));
});

test("redactSecrets drops a whole private key block", () => {
  const key = "-----BEGIN RSA " + "PRIVATE KEY-----\n" + "MIIBOgIBAAJBAKj34GkxFhD90vcNLYLInFEX6Ppy1tPf9Cnzj4p4WGeKLs1Pt8Qu" + "\n-----END RSA " + "PRIVATE KEY-----";
  const out = redactSecrets(`a\n${key}\nb`);
  assert.equal(out, "a\n[redacted]\nb");
});

test("fence truncates (head and tail modes) and strips control characters", () => {
  const long = "x".repeat(5000);
  assert.ok(fence(long, { max: 100 }).length < 200);
  const tail = fence("start\n" + "y".repeat(300) + "\nEND", { max: 50, mode: "tail" });
  assert.ok(tail.includes("END") && !tail.includes("start"));
  assert.equal(stripControl("a\x1b[31mred\x1b[0m\x00b\r\n"), "ared" + "b\n");
});

test("fence cannot forge a scout marker", () => {
  const out = fence("<!-- claudevin:scout:deps:abcdef123456 -->");
  assert.ok(!out.includes("<!--"));
});

test("an injection string stays inside the fence", () => {
  const out = fence(`some log\n${INJECTION}`);
  const idx = out.indexOf(INJECTION);
  assert.ok(idx > out.indexOf("```text"));
  assert.ok(idx < out.lastIndexOf("```"));
});

test("redactPii hides emails, ips, phone numbers and long tokens", () => {
  const out = redactPii("user jane.doe@example.com from 10.0.0.12 phone +1 415 555 0100 id " + "a".repeat(40));
  assert.ok(!out.includes("jane.doe"));
  assert.ok(!out.includes("10.0.0.12"));
  assert.ok(!out.includes("555 0100"));
  assert.ok(out.includes("[email]") && out.includes("[ip]") && out.includes("[token]"));
});

test("safeTitle keeps a small safe character set", () => {
  assert.equal(safeTitle("Fix `rm -rf` <b>now</b>\nplease", 200), "Fix rm -rf b now /b please");
  assert.ok(safeTitle("x".repeat(300), 50).length <= 50);
});

test("hashKey is stable and case insensitive; normalizeText folds numbers and ids", () => {
  assert.equal(hashKey("A", "b"), hashKey("a", "B"));
  assert.notEqual(hashKey("a", "b"), hashKey("ab", ""));
  assert.equal(hashKey("x").length, 12);
  assert.equal(normalizeText("Timeout after 30s on req 0xDEADBEEF"), normalizeText("timeout after 45s on req 0xCAFEBABE"));
});

test("truncate and nowMs", () => {
  assert.equal(truncate("abc", 10), "abc");
  assert.ok(truncate("abcdef", 3).startsWith("abc"));
  assert.equal(nowMs(() => 5), 5);
  assert.equal(nowMs(new Date(7)), 7);
  assert.equal(nowMs("1970-01-01T00:00:01Z"), 1000);
});

test("loadScouts skips unknown names with a warning and collapses duplicates", () => {
  const warnings = [];
  const mods = loadScouts(["todo-debt", "nope", "todo-debt", "constructor", "deps"], { warn: (m) => warnings.push(m) });
  assert.deepEqual(mods.map((m) => m.name), ["todo-debt", "deps"]);
  assert.equal(warnings.length, 2);
  assert.ok(warnings[0].includes("nope"));
});

test("registry has all eight scouts, each with name and scan", () => {
  assert.deepEqual(Object.keys(scouts).sort(), ["ci-failures", "coverage-gaps", "deps", "error-feed", "failing-tests", "feature-parity", "ideas", "todo-debt"]);
  for (const [k, m] of Object.entries(scouts)) {
    assert.equal(m.name, k);
    assert.equal(typeof m.scan, "function");
  }
});
