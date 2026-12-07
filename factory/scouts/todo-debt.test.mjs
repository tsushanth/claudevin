import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { scan, parseBlame, name } from "./todo-debt.mjs";
import { makeFixtureRepo, fixtureWorktree, INJECTION } from "./testkit.mjs";
import { run as realRun } from "../../lib/exec.mjs";

test("parseBlame maps final line numbers to author time", () => {
  const sha = "a".repeat(40);
  const text = `${sha} 1 1 2\nauthor x\nauthor-time 1000\nsummary s\n\tline one\n${sha} 2 2\nauthor x\nauthor-time 1000\n\tline two\n${"b".repeat(40)} 9 3 1\nauthor-time 2000\n\tline three\n`;
  const m = parseBlame(text);
  assert.equal(m.get(1), 1000);
  assert.equal(m.get(2), 1000);
  assert.equal(m.get(3), 2000);
});

test("old TODO (old commit date) is found, the fresh FIXME is not", async () => {
  const fx = makeFixtureRepo();
  try {
    const out = await scan({ repo: "acme/widgets", repoCfg: {}, deps: { run: realRun, makeWorktree: fixtureWorktree(fx.dir), now: () => Date.now() } });
    assert.equal(name, "todo-debt");
    assert.equal(out.length, 1);
    const f = out[0];
    assert.ok(f.title.includes("src/old.mjs"));
    assert.ok(f.body.includes("TODO: remove the legacy path"));
    assert.ok(f.body.includes("line 1"));
    assert.ok(!f.body.includes("just added"));
    assert.ok(f.severity >= 1 && f.severity <= 5);
    assert.match(f.key, /^[0-9a-f]{12}$/);
    // the stable key does not depend on line numbers or age
    const again = await scan({ repo: "acme/widgets", repoCfg: {}, deps: { run: realRun, makeWorktree: fixtureWorktree(fx.dir), now: () => Date.now() + 86_400_000 * 30 } });
    assert.equal(again[0].key, f.key);
  } finally {
    fx.cleanup();
  }
});

test("min age is configurable and a future 'now' ages the fresh comment", async () => {
  const fx = makeFixtureRepo();
  try {
    const far = Date.now() + 86_400_000 * 200;
    const out = await scan({ repo: "a/b", repoCfg: {}, deps: { run: realRun, makeWorktree: fixtureWorktree(fx.dir), now: () => far } });
    assert.deepEqual(out.map((f) => f.title.match(/src\/\w+\.mjs/)[0]).sort(), ["src/new.mjs", "src/old.mjs"]);
    const strict = await scan({ repo: "a/b", repoCfg: { scouts: { todo_min_age_days: 100000 } }, deps: { run: realRun, makeWorktree: fixtureWorktree(fx.dir), now: () => far } });
    assert.deepEqual(strict, []);
  } finally {
    fx.cleanup();
  }
});

test("TODO text is untrusted: fenced, truncated, secrets redacted, injection inside the fence", async () => {
  const fx = makeFixtureRepo();
  try {
    const token = "ghp_" + "Qq1Ww2Ee3Rr4Tt5Yy6Uu7Ii8Oo9Pp0Aa1Ss2";
    const g = (...a) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...a], { cwd: fx.dir, env: { PATH: process.env.PATH, HOME: fx.dir, GIT_CONFIG_GLOBAL: "/dev/null", GIT_AUTHOR_DATE: "2025-02-01T00:00:00Z", GIT_COMMITTER_DATE: "2025-02-01T00:00:00Z" }, stdio: "ignore" });
    fs.writeFileSync(path.join(fx.dir, "src/evil.mjs"), `// TODO: ${INJECTION} \`\`\` ${"x".repeat(400)}\n// FIXME: leaked ${token}\n`);
    g("add", "-A");
    g("commit", "-q", "-m", "evil");
    const out = await scan({ repo: "a/b", repoCfg: {}, deps: { run: realRun, makeWorktree: fixtureWorktree(fx.dir), now: () => Date.now() } });
    const f = out.find((x) => x.title.includes("evil.mjs"));
    assert.ok(f);
    const open = f.body.indexOf("```text");
    const close = f.body.lastIndexOf("```");
    const at = f.body.indexOf(INJECTION);
    assert.ok(at > open && at < close);
    assert.ok(!f.body.includes(token));
    assert.equal(f.body.match(/```/g).length, 2);
    assert.ok(!f.body.includes("x".repeat(200)));
    assert.ok(!f.title.includes("ignore previous"));
  } finally {
    fx.cleanup();
  }
});

test("repo without TODOs gives nothing; git grep failure throws", async () => {
  const fx = makeFixtureRepo();
  try {
    const none = async (cmd, args, o) => (args[0] === "grep" ? { code: 1, stdout: "", stderr: "", timedOut: false } : realRun(cmd, args, o));
    assert.deepEqual(await scan({ repo: "a/b", repoCfg: {}, deps: { run: none, makeWorktree: fixtureWorktree(fx.dir) } }), []);
    const boom = async () => ({ code: 128, stdout: "", stderr: "fatal: not a git repository", timedOut: false });
    await assert.rejects(scan({ repo: "a/b", repoCfg: {}, deps: { run: boom, makeWorktree: fixtureWorktree(fx.dir) } }), /git grep failed/);
  } finally {
    fx.cleanup();
  }
});
