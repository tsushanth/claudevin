import { test } from "node:test";
import assert from "node:assert/strict";
import { scan, name } from "./failing-tests.mjs";
import { makeFixtureRepo, fixtureWorktree, fakeRun, INJECTION } from "./testkit.mjs";
import { run as realRun } from "../../lib/exec.mjs";

test("real failing suite in a temp git repo produces one finding with fenced output", async () => {
  const fx = makeFixtureRepo();
  try {
    const repoCfg = {
      default_branch: "main",
      test_commands: [["node", "--test", "fail.test.mjs"], ["node", "--test", "src/lib.test.mjs"]],
      setup_commands: [],
    };
    const wt = fixtureWorktree(fx.dir);
    const findings = await scan({ repo: "acme/widgets", repoCfg, deps: { run: realRun, makeWorktree: wt } });
    assert.equal(name, "failing-tests");
    assert.equal(findings.length, 1);
    const f = findings[0];
    assert.equal(f.severity, 5);
    assert.match(f.key, /^[0-9a-f]{12}$/);
    assert.ok(f.title.startsWith("Fix failing tests: node --test fail.test.mjs"));
    assert.ok(f.body.includes("boom"));
    assert.deepEqual(wt.calls[0], { repo: "acme/widgets", opts: { ref: "main" } });
    // The injection text is only inside the fence.
    const fenceStart = f.body.indexOf("```text");
    const fenceEnd = f.body.lastIndexOf("```");
    const at = f.body.indexOf(INJECTION);
    assert.ok(at > fenceStart && at < fenceEnd);
    assert.ok(!f.title.includes("ignore previous"));
  } finally {
    fx.cleanup();
  }
});

test("key is stable across runs for the same failing suite", async () => {
  const run = fakeRun(() => ({ code: 1, stdout: "FAIL at 12:03:44 took 31ms", stderr: "" }));
  const repoCfg = { test_commands: [["npm", "test"]] };
  const mk = async () => ({ dir: "/nonexistent", cleanup() {} });
  const a = await scan({ repo: "a/b", repoCfg, deps: { run, makeWorktree: mk } });
  const run2 = fakeRun(() => ({ code: 1, stdout: "FAIL at 13:59:01 took 99ms", stderr: "" }));
  const b = await scan({ repo: "a/b", repoCfg, deps: { run: run2, makeWorktree: mk } });
  assert.equal(a[0].key, b[0].key);
});

test("passing suites give no findings; no test commands give none and no worktree", async () => {
  const run = fakeRun(() => ({ code: 0 }));
  const wt = fixtureWorktree("/nonexistent");
  assert.deepEqual(await scan({ repo: "a/b", repoCfg: { test_commands: [["npm", "test"]] }, deps: { run, makeWorktree: wt } }), []);
  assert.deepEqual(await scan({ repo: "a/b", repoCfg: {}, deps: { run, makeWorktree: wt } }), []);
  assert.equal(wt.calls.length, 1);
});

test("timeouts are reported with lower severity; secrets in output are redacted", async () => {
  const token = "ghp_" + "Zz9Yy8Xx7Ww6Vv5Uu4Tt3Ss2Rr1Qq0Pp9Oo8";
  const run = fakeRun(() => ({ code: 137, stdout: `token ${token}\nmore`, stderr: "", timedOut: true }));
  const [f] = await scan({ repo: "a/b", repoCfg: { test_commands: [["make", "check"]], scouts: { test_timeout_ms: 5000 } }, deps: { run, makeWorktree: fixtureWorktree("/x") } });
  assert.equal(f.severity, 4);
  assert.ok(f.body.includes("timed out after 5s"));
  assert.ok(!f.body.includes(token));
  assert.equal(run.calls[0].opts.timeoutMs, 5000);
  assert.equal(run.calls[0].opts.scrubEnv, true);
});

test("a failing setup command throws so the caller can log and skip", async () => {
  const run = fakeRun((cmd) => (cmd === "npm" ? { code: 1, stderr: "no network" } : { code: 0 }));
  await assert.rejects(
    scan({ repo: "a/b", repoCfg: { setup_commands: [["npm", "ci"]], test_commands: [["npm", "test"]] }, deps: { run, makeWorktree: fixtureWorktree("/x") } }),
    /setup command failed/,
  );
});

test("cleanup runs even when a command throws", async () => {
  let cleaned = false;
  const mk = async () => ({ dir: "/x", cleanup: () => { cleaned = true; } });
  const run = async () => { throw new Error("spawn exploded"); };
  await assert.rejects(scan({ repo: "a/b", repoCfg: { test_commands: [["npm", "test"]] }, deps: { run, makeWorktree: mk } }), /spawn exploded/);
  assert.equal(cleaned, true);
});
