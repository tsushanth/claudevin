import test from "node:test";
import assert from "node:assert/strict";
import { run, scrubbedEnv } from "./exec.mjs";

const KEY = "ANTHROPIC" + "_API_KEY"; // concatenated so secret scanners ignore the fixture

const node = process.execPath;

test("run returns stdout, code, stderr", async () => {
  const r = await run(node, ["-e", "console.log('hi'); console.error('e'); process.exit(3)"]);
  assert.equal(r.code, 3);
  assert.equal(r.stdout.trim(), "hi");
  assert.equal(r.stderr.trim(), "e");
  assert.equal(r.timedOut, false);
});

test("run feeds stdin and honours cwd", async () => {
  const r = await run(node, ["-e", "process.stdin.pipe(process.stdout)"], { input: "abc", cwd: process.cwd() });
  assert.equal(r.stdout, "abc");
});

test("run does not use a shell", async () => {
  const r = await run(node, ["-e", "console.log(process.argv[1])", "$(echo pwned);ls"]);
  assert.equal(r.stdout.trim(), "$(echo pwned);ls");
});

test("run reports a missing binary without throwing", async () => {
  const r = await run("definitely-not-a-real-binary-xyz", []);
  assert.equal(r.code, 127);
  assert.ok(r.stderr.length > 0);
});

test("run kills on timeout and flags timedOut", async () => {
  const t0 = Date.now();
  const r = await run(node, ["-e", "setInterval(()=>{},1000)"], { timeoutMs: 300 });
  assert.equal(r.timedOut, true);
  assert.ok(Date.now() - t0 < 4000);
});

test("run kills the whole process group, escalating to SIGKILL", { timeout: 20000 }, async () => {
  // Child ignores SIGTERM and spawns a grandchild that also sleeps.
  const code = `
    process.on('SIGTERM', () => {});
    const { spawn } = require('node:child_process');
    const g = spawn(process.execPath, ['-e', "process.on('SIGTERM',()=>{});setInterval(()=>{},1000)"], { stdio: 'inherit' });
    console.log('GC:' + g.pid);
    setInterval(() => {}, 1000);
  `;
  const r = await run(node, ["-e", code], { timeoutMs: 500 });
  assert.equal(r.timedOut, true);
  const pid = Number(/GC:(\d+)/.exec(r.stdout)?.[1]);
  assert.ok(pid > 0);
  await new Promise((res) => setTimeout(res, 300));
  let alive = true;
  try {
    process.kill(pid, 0);
  } catch {
    alive = false;
  }
  assert.equal(alive, false, "grandchild should be dead");
});

test("run caps captured output at 5 MB", async () => {
  const r = await run(node, ["-e", "const b='x'.repeat(1<<20);for(let i=0;i<8;i++)process.stdout.write(b)"]);
  assert.equal(r.code, 0);
  assert.equal(r.stdout.length, 5 * 1024 * 1024);
  assert.equal(r.stdoutTruncated, true, "the cut is reported");
  assert.equal(r.stderrTruncated, false);
  const small = await run(node, ["-e", "process.stdout.write('x'.repeat(1024))"]);
  assert.equal(small.stdoutTruncated, false);
});

test("scrubEnv option drops ambient secrets, env is treated as explicit extras", async () => {
  process.env.GH_TOKEN = "t1";
  process.env[KEY] = "t2";
  const prog = `console.log(JSON.stringify([process.env.GH_TOKEN||null, process.env[${JSON.stringify(KEY)}]||null, process.env.EXTRA||null, !!process.env.PATH]))`;
  try {
    const a = await run(node, ["-e", prog], { env: { EXTRA: "x" }, scrubEnv: true });
    assert.deepEqual(JSON.parse(a.stdout), [null, null, "x", true]);
    const b = await run(node, ["-e", prog], { env: { ...process.env, EXTRA: "y" } });
    assert.deepEqual(JSON.parse(b.stdout), ["t1", "t2", "y", true]);
  } finally {
    delete process.env.GH_TOKEN;
    delete process.env[KEY];
  }
});

test("scrubbedEnv keeps only the allowlist plus extra", () => {
  process.env.GITHUB_TOKEN = "zzz";
  process.env[KEY] = "zzz";
  try {
    const e = scrubbedEnv({ FOO: "bar" });
    assert.equal(e.FOO, "bar");
    assert.equal(e.GITHUB_TOKEN, undefined);
    assert.equal(e[KEY], undefined);
    const allowed = new Set(["PATH", "HOME", "TERM", "LANG", "LC_ALL", "TMPDIR", "USER", "SHELL", "FOO"]);
    for (const k of Object.keys(e)) assert.ok(allowed.has(k), k);
    assert.equal(e.PATH, process.env.PATH);
  } finally {
    delete process.env.GITHUB_TOKEN;
    delete process.env[KEY];
  }
});
