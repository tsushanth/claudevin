import test from "node:test";
import assert from "node:assert/strict";
import { run, substituteArg, READONLY_ROLES } from "./command.mjs";
import { fakeSecret } from "./transport-testkit.mjs";

const fakeRun = (res = {}) => {
  const calls = [];
  const fn = async (cmd, args, o) => {
    calls.push({ cmd, args, o });
    return { code: 0, stdout: "done", stderr: "", timedOut: false, ...res };
  };
  fn.calls = calls;
  return fn;
};
const base = { prompt: "fix the bug", cwd: "/work/repo", model: "gpt-x", maxTurns: 7, role: "implement" };
const cfgArg = { command: "aider", args: ["--yes-always", "--model", "{model}", "--max-turns={max_turns}", "--message", "{prompt}"] };

test("substitutes {prompt}, {model}, {max_turns} and runs in cwd without a shell", async () => {
  const r = fakeRun();
  const out = await run(base, cfgArg, { run: r });
  assert.equal(r.calls[0].cmd, "aider");
  assert.deepEqual(r.calls[0].args, ["--yes-always", "--model", "gpt-x", "--max-turns=7", "--message", "fix the bug"]);
  assert.equal(r.calls[0].o.cwd, "/work/repo");
  assert.equal(r.calls[0].o.input, undefined);
  assert.equal(out.ok, true);
  assert.equal(out.text, "done");
  assert.equal(out.code, 0);
  assert.equal(out.costUsd, 0);
});

test("substituteArg handles $ in prompts and leading dashes", () => {
  const vars = { prompt: "cost $& $1 {model}", model: "m", maxTurns: 3 };
  assert.equal(substituteArg("x={prompt}", vars), "x=cost $& $1 {model}");
  assert.equal(substituteArg("{prompt}", { ...vars, prompt: "--evil" }), " --evil");
  assert.equal(substituteArg("{model}-{max_turns}-{model}", vars), "m-3-m");
});

test("prompt_via defaults to stdin when no arg has {prompt}", async () => {
  const r = fakeRun();
  await run({ ...base, systemAppend: "RULES" }, { command: "codex", args: ["exec", "-"] }, { run: r });
  assert.equal(r.calls[0].o.input, "RULES\n\nfix the bug");
  assert.deepEqual(r.calls[0].args, ["exec", "-"]);
  const r2 = fakeRun();
  await run(base, { command: "tool", args: ["--msg", "{prompt}"], prompt_via: "stdin" }, { run: r2 });
  assert.equal(r2.calls[0].o.input, "fix the bug");
});

test("only pass_env names are forwarded on top of the scrubbed base env", async () => {
  const secret = fakeSecret("p");
  const other = fakeSecret("o");
  const r = fakeRun();
  await run(base, { ...cfgArg, pass_env: ["TOOL_KEY_A", "TOOL_UNSET"] }, { run: r, env: { TOOL_KEY_A: secret, GITHUB_TOKEN: other, OTHER_VAR: other, ANTHROPIC_X: other } });
  const env = r.calls[0].o.env;
  assert.equal(env.TOOL_KEY_A, secret);
  assert.ok(!("TOOL_UNSET" in env));
  assert.ok(!("GITHUB_TOKEN" in env));
  assert.ok(!("OTHER_VAR" in env));
  assert.ok(!Object.values(env).includes(other));
  const allowed = new Set(["PATH", "HOME", "TERM", "LANG", "LC_ALL", "TMPDIR", "USER", "SHELL", "TOOL_KEY_A"]);
  for (const k of Object.keys(env)) assert.ok(allowed.has(k), `unexpected env var ${k}`);
});

test("without pass_env nothing extra is forwarded, even if present in deps.env", async () => {
  const r = fakeRun();
  await run(base, cfgArg, { run: r, env: { SOMETHING_SECRET: fakeSecret("s") } });
  assert.ok(!("SOMETHING_SECRET" in r.calls[0].o.env));
});

test("pass_env refuses GitHub tokens and bad names", async () => {
  const r = fakeRun();
  for (const n of ["GITHUB_TOKEN", "GH_TOKEN", "bad name", "A=B"]) {
    const out = await run(base, { ...cfgArg, pass_env: [n] }, { run: r });
    assert.equal(out.ok, false);
    assert.equal(out.subtype, "config_error");
  }
  assert.equal(r.calls.length, 0);
});

test("forwarded secret values are redacted from output", async () => {
  const secret = fakeSecret("q");
  const r = fakeRun({ stdout: `used ${secret}`, stderr: `warn ${secret}`, code: 1 });
  const out = await run(base, { ...cfgArg, pass_env: ["TOOL_KEY_A"] }, { run: r, env: { TOOL_KEY_A: secret } });
  assert.ok(!out.text.includes(secret));
  assert.ok(!out.stderr.includes(secret));
});

test("read-only roles are refused unless allowed", async () => {
  for (const role of READONLY_ROLES) {
    const r = fakeRun();
    const out = await run({ ...base, role }, cfgArg, { run: r });
    assert.equal(out.ok, false);
    assert.equal(out.subtype, "readonly_role_refused");
    assert.match(out.stderr, new RegExp(role));
    assert.equal(r.calls.length, 0);
  }
  const r = fakeRun();
  const out = await run({ ...base, role: "review" }, { ...cfgArg, allow_readonly_roles: true }, { run: r });
  assert.equal(out.ok, true);
  assert.equal(r.calls.length, 1);
});

test("non-zero exit, timeout and quota detection", async () => {
  let out = await run(base, cfgArg, { run: fakeRun({ code: 1, stderr: "boom" }) });
  assert.equal(out.ok, false);
  assert.equal(out.quota, false);
  assert.equal(out.subtype, "error");

  out = await run(base, cfgArg, { run: fakeRun({ code: 1, stderr: "Error 429: rate limit exceeded" }) });
  assert.equal(out.quota, true);

  out = await run(base, cfgArg, { run: fakeRun({ code: 0, stdout: "talks about rate limits", timedOut: false }) });
  assert.equal(out.ok, true);
  assert.equal(out.quota, false);

  out = await run(base, cfgArg, { run: fakeRun({ code: 143, timedOut: true }) });
  assert.equal(out.ok, false);
  assert.equal(out.timedOut, true);
  assert.equal(out.subtype, "timeout");
});

test("text is the last 4 KB of stdout; stderr is capped", async () => {
  const out = await run(base, cfgArg, { run: fakeRun({ stdout: "A".repeat(10000) + "END", stderr: "e".repeat(5000) }) });
  assert.ok(out.text.length <= 4096);
  assert.ok(out.text.endsWith("END"));
  assert.equal(out.stderr.length, 2000);
});

test("timeout is the smaller of opts.timeoutMs and timeout_ms", async () => {
  let r = fakeRun();
  await run({ ...base, timeoutMs: 5000 }, { ...cfgArg, timeout_ms: 1000 }, { run: r });
  assert.equal(r.calls[0].o.timeoutMs, 1000);
  r = fakeRun();
  await run({ ...base, timeoutMs: 5000 }, cfgArg, { run: r });
  assert.equal(r.calls[0].o.timeoutMs, 5000);
  r = fakeRun();
  await run(base, { ...cfgArg, timeout_ms: 900 }, { run: r });
  assert.equal(r.calls[0].o.timeoutMs, 900);
});

test("config errors return a failed result instead of running", async () => {
  const r = fakeRun();
  assert.equal((await run(base, {}, { run: r })).subtype, "config_error");
  assert.equal((await run({ ...base, model: undefined }, cfgArg, { run: r })).subtype, "config_error");
  assert.equal((await run(base, { ...cfgArg, prompt_via: "pipe" }, { run: r })).subtype, "config_error");
  assert.equal((await run({ ...base, prompt: " " }, cfgArg, { run: r })).subtype, "config_error");
  assert.equal(r.calls.length, 0);
  // model can come from providerCfg
  const ok = await run({ ...base, model: undefined }, { ...cfgArg, model: "from-cfg" }, { run: r });
  assert.equal(ok.ok, true);
  assert.ok(r.calls[0].args.includes("from-cfg"));
});
