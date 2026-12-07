import { test } from "node:test";
import assert from "node:assert/strict";
import { renderPlist, renderAll, xmlEscape, buildPath, ROUTER_LABEL, WORKER_LABEL, FACTORY_LABEL } from "./install-launchd.mjs";

const P = { repoDir: "/path/to/claudevin", nodePath: "/opt/node/bin/node", stateDir: "/path/to/state" };

test("xmlEscape", () => {
  assert.equal(xmlEscape(`a&b<c>"d"'e'`), "a&amp;b&lt;c&gt;&quot;d&quot;&apos;e&apos;");
});

test("buildPath includes node dir and homebrew paths", () => {
  const p = buildPath("/opt/node/bin/node").split(":");
  assert.equal(p[0], "/opt/node/bin");
  assert.ok(p.includes("/opt/homebrew/bin"));
  assert.ok(p.includes("/usr/local/bin"));
});

test("router plist: long-running agentctl poll --loop (interval comes from config)", () => {
  const { router } = renderAll(P);
  assert.equal(router.label, ROUTER_LABEL);
  const x = router.plist;
  assert.match(x, /<key>Label<\/key>\s*<string>com\.claudevin\.router<\/string>/);
  assert.match(x, /<string>\/opt\/node\/bin\/node<\/string>\s*<string>\/path\/to\/claudevin\/bin\/agentctl\.mjs<\/string>\s*<string>poll<\/string>\s*<string>--loop<\/string>/);
  assert.match(x, /KeepAlive/);
  assert.doesNotMatch(x, /StartInterval/);
  assert.match(x, /<key>PATH<\/key>\s*<string>\/opt\/node\/bin:/);
  assert.match(x, /\/opt\/homebrew\/bin/);
  assert.match(x, /<key>CLAUDEVIN_STATE<\/key>\s*<string>\/path\/to\/state<\/string>/);
  assert.match(x, /<key>WorkingDirectory<\/key>\s*<string>\/path\/to\/claudevin<\/string>/);
});

test("worker plist: RunAtLoad, KeepAlive, ThrottleInterval 30, daemon", () => {
  const { worker } = renderAll(P);
  assert.equal(worker.label, WORKER_LABEL);
  const x = worker.plist;
  assert.match(x, /worker\/daemon\.mjs<\/string>/);
  assert.match(x, /<key>RunAtLoad<\/key>\s*<true\/>/);
  assert.match(x, /<key>KeepAlive<\/key>\s*<true\/>/);
  assert.match(x, /<key>ThrottleInterval<\/key>\s*<integer>30<\/integer>/);
  assert.doesNotMatch(x, /StartInterval/);
});

test("plists escape XML in paths", () => {
  const x = renderPlist("com.example.x", ["/bin/echo", "a&b <c>"], { workingDir: "/tmp/a&b", logDir: "/tmp/l", envVars: { PATH: "/usr/bin" } });
  assert.match(x, /a&amp;b &lt;c&gt;/);
  assert.match(x, /\/tmp\/a&amp;b/);
  assert.doesNotMatch(x, /a&b/);
});

test("plists are well formed enough: balanced dict/array and ASCII only", () => {
  const { router, worker, factory } = renderAll(P);
  for (const { plist } of [router, worker, factory]) {
    assert.equal((plist.match(/<dict>/g) || []).length, (plist.match(/<\/dict>/g) || []).length);
    assert.equal((plist.match(/<array>/g) || []).length, (plist.match(/<\/array>/g) || []).length);
    assert.match(plist, /^<\?xml/);
    assert.match(plist, /<\/plist>\n$/);
    assert.equal(/[^\x00-\x7f]/.test(plist), false);
  }
});

test("secrets are never embedded", () => {
  assert.throws(() => renderPlist("l", ["/bin/x"], { workingDir: "/w", logDir: "/l", envVars: { GH_TOKEN: "x" } }), /no secrets/);
  assert.throws(() => renderPlist("l", ["/bin/x"], { workingDir: "/w", logDir: "/l", envVars: { ["ANTHROPIC" + "_API_KEY"]: "x" } }), /no secrets/);
  const { router, worker, factory } = renderAll(P);
  for (const { plist } of [router, worker, factory]) assert.doesNotMatch(plist, /TOKEN|API_KEY|SECRET|PASSWORD/i);
});

test("renderPlist defaults PATH from the program and validates input", () => {
  const x = renderPlist("l", ["/x/node", "a"], { workingDir: "/w", logDir: "/l" });
  assert.match(x, /<key>PATH<\/key>\s*<string>\/x:/);
  assert.throws(() => renderPlist("", ["a"], { workingDir: "/w", logDir: "/l" }));
  assert.throws(() => renderPlist("l", ["a"], {}));
});

test("factory plist: long-running agentctl factory loop (interval = factory.tick_minutes)", () => {
  const { factory } = renderAll(P);
  assert.equal(factory.label, FACTORY_LABEL);
  assert.match(factory.plist, /agentctl\.mjs<\/string>\s*<string>factory<\/string>\s*<\/array>/);
  assert.match(factory.plist, /KeepAlive/);
  assert.doesNotMatch(factory.plist, /StartInterval/);
});

test("jobs run at low priority by default and pass CLAUDE_BIN through when set", () => {
  const prev = process.env.CLAUDE_BIN;
  process.env.CLAUDE_BIN = "/opt/wrapper/claude";
  try {
    const { worker, router, factory } = renderAll(P);
    for (const { plist } of [worker, router, factory]) {
      assert.match(plist, /<key>Nice<\/key>\s*<integer>10<\/integer>/);
      assert.match(plist, /<key>ProcessType<\/key>\s*<string>Background<\/string>/);
      assert.match(plist, /<key>CLAUDE_BIN<\/key>\s*<string>\/opt\/wrapper\/claude<\/string>/);
    }
  } finally {
    if (prev === undefined) delete process.env.CLAUDE_BIN;
    else process.env.CLAUDE_BIN = prev;
  }
});
