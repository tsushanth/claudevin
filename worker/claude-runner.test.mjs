import test from "node:test";
import assert from "node:assert/strict";
import { buildArgv, runClaude, defaultAllowedTools, defaultDisallowedTools, parseClaudeJson } from "./claude-runner.mjs";

const KEY = "ANTHROPIC" + "_API_KEY"; // concatenated so secret scanners ignore the fixture

const val = (argv, flag) => argv[argv.indexOf(flag) + 1];

test("buildArgv has the expected flags", () => {
  const argv = buildArgv({
    prompt: "do it",
    maxTurns: 12,
    allowedTools: defaultAllowedTools(["npm test", "git diff"]),
    systemAppend: "be brief",
    model: "some-model",
    settingsPath: "/tmp/s.json",
  });
  assert.equal(argv[0], "-p");
  assert.equal(argv[1], "do it");
  assert.equal(val(argv, "--output-format"), "json");
  assert.equal(val(argv, "--max-turns"), "12");
  assert.equal(val(argv, "--permission-mode"), "dontAsk");
  assert.equal(val(argv, "--append-system-prompt"), "be brief");
  assert.equal(val(argv, "--model"), "some-model");
  assert.equal(val(argv, "--settings"), "/tmp/s.json");
  assert.equal(val(argv, "--setting-sources"), "project");
  assert.ok(argv.includes("--strict-mcp-config"));
  const allowed = val(argv, "--allowedTools").split(",");
  assert.deepEqual(allowed.slice(0, 5), ["Read", "Edit", "Write", "Glob", "Grep"]);
  assert.ok(allowed.includes("Bash(npm test:*)"));
  assert.ok(allowed.includes("Bash(git diff:*)"));
});

test("default deny list covers push, network and secrets", () => {
  const denied = val(buildArgv({ prompt: "x" }), "--disallowedTools").split(",");
  for (const t of ["Bash(git push:*)", "Bash(gh:*)", "Bash(curl:*)", "Bash(wget:*)", "Bash(ssh:*)", "Bash(scp:*)", "Bash(rm -rf:*)", "WebFetch", "WebSearch", "Read(~/.ssh/**)", "Read(~/.aws/**)", "Read(**/.env*)"]) {
    assert.ok(denied.includes(t), `missing ${t}`);
  }
  assert.ok(defaultDisallowedTools(["Bash"]).includes("Bash"));
});

test("allowWeb lifts the web deny only for tools that are also allowed; addDirs adds --add-dir", () => {
  const research = ["Read", "Glob", "Grep", "WebSearch", "WebFetch"];
  const off = val(buildArgv({ prompt: "x", allowedTools: research }), "--disallowedTools").split(",");
  assert.ok(off.includes("WebFetch") && off.includes("WebSearch"));
  const argv = buildArgv({ prompt: "x", allowedTools: research, allowWeb: true, disallowedTools: ["Edit", "Write", "Bash"], addDirs: ["/tmp/src", "-bad"] });
  const denied = val(argv, "--disallowedTools").split(",");
  assert.ok(!denied.includes("WebFetch") && !denied.includes("WebSearch"));
  for (const t of ["Edit", "Write", "Bash", "Bash(curl:*)"]) assert.ok(denied.includes(t), t);
  assert.equal(val(argv, "--add-dir"), "/tmp/src");
  assert.ok(!argv.includes("-bad"));
  // allowWeb without the tools in the allow list changes nothing
  const noAllow = val(buildArgv({ prompt: "x", allowWeb: true }), "--disallowedTools").split(",");
  assert.ok(noAllow.includes("WebFetch"));
});

test("buildArgv guards odd input", () => {
  assert.throws(() => buildArgv({ prompt: "  " }));
  assert.equal(buildArgv({ prompt: "-x" })[1], " -x");
  assert.deepEqual(defaultAllowedTools(["a,b", "ok"]).slice(5), ["Bash(ok:*)"]);
});

test("parseClaudeJson", () => {
  assert.equal(parseClaudeJson("not json"), null);
  assert.equal(parseClaudeJson('{"result":"ok"}').result, "ok");
  assert.equal(parseClaudeJson('log line\n{"result":"ok"}').result, "ok");
});

function fakeRun(stdout, extra = {}) {
  const calls = [];
  const run = async (cmd, args, opts) => {
    calls.push({ cmd, args, opts });
    return { code: 0, stdout, stderr: "", timedOut: false, ...extra };
  };
  run.calls = calls;
  return run;
}

test("runClaude parses the result and scrubs the environment", async () => {
  process.env.GH_TOKEN = "gh" + "p_abcdefghijklmnopqrstuvwxyz0123456789";
  process.env.GITHUB_TOKEN = "x";
  process.env[KEY] = "y";
  try {
    const run = fakeRun(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "done", total_cost_usd: 0.12, num_turns: 3, session_id: "s1" }));
    const r = await runClaude({ cwd: "/work/x", prompt: "p", timeoutMs: 5000 }, { run, claudeBin: "fake-claude" });
    assert.equal(r.ok, true);
    assert.equal(r.text, "done");
    assert.equal(r.costUsd, 0.12);
    assert.equal(r.turns, 3);
    assert.equal(r.sessionId, "s1");
    assert.equal(r.quota, false);
    const call = run.calls[0];
    assert.equal(call.cmd, "fake-claude");
    assert.equal(call.opts.cwd, "/work/x");
    assert.equal(call.opts.timeoutMs, 5000);
    for (const k of Object.keys(call.opts.env)) assert.ok(!/^(GH_TOKEN|GITHUB_TOKEN|ANTHROPIC_)/.test(k), `leaked ${k}`);
  } finally {
    for (const k of ["GH_TOKEN", "GITHUB_TOKEN", KEY]) delete process.env[k];
  }
});

test("claudeBin falls back to CLAUDE_BIN then claude", async () => {
  const run = fakeRun('{"result":"x"}');
  const prev = process.env.CLAUDE_BIN;
  process.env.CLAUDE_BIN = "env-claude";
  await runClaude({ cwd: "/", prompt: "p" }, { run });
  delete process.env.CLAUDE_BIN;
  await runClaude({ cwd: "/", prompt: "p" }, { run });
  if (prev !== undefined) process.env.CLAUDE_BIN = prev;
  assert.equal(run.calls[0].cmd, "env-claude");
  assert.equal(run.calls[1].cmd, "claude");
});

test("quota detection only on failed runs", async () => {
  const limited = fakeRun(JSON.stringify({ is_error: true, subtype: "success", result: "Claude usage limit reached. Resets at 5pm" }), { code: 1 });
  assert.equal((await runClaude({ cwd: "/", prompt: "p" }, { run: limited })).quota, true);
  const talks = fakeRun(JSON.stringify({ is_error: false, subtype: "success", result: "I added rate limit handling for HTTP 429" }));
  const r = await runClaude({ cwd: "/", prompt: "p" }, { run: talks });
  assert.equal(r.quota, false);
  assert.equal(r.ok, true);
  const text429 = fakeRun("Error: 429 rate limit exceeded", { code: 1 });
  assert.equal((await runClaude({ cwd: "/", prompt: "p" }, { run: text429 })).quota, true);
});

test("timeouts and max turns are not ok", async () => {
  const t = await runClaude({ cwd: "/", prompt: "p" }, { run: fakeRun("", { code: 143, timedOut: true }) });
  assert.equal(t.ok, false);
  assert.equal(t.timedOut, true);
  const m = await runClaude({ cwd: "/", prompt: "p" }, { run: fakeRun(JSON.stringify({ subtype: "error_max_turns", is_error: false })) });
  assert.equal(m.ok, false);
  assert.equal(m.subtype, "error_max_turns");
});

test("a limit message's reset time is returned as quotaResetAt, and only for quota failures", async () => {
  const limited = fakeRun(JSON.stringify({ is_error: true, subtype: "success", result: "You've hit your weekly limit · resets 11am (America/Los_Angeles)" }), { code: 1 });
  const r = await runClaude({ cwd: "/", prompt: "p" }, { run: limited });
  assert.equal(r.quota, true);
  const ms = Date.parse(r.quotaResetAt);
  assert.ok(ms > Date.now() && ms <= Date.now() + 24 * 3600 * 1000, r.quotaResetAt);
  assert.equal(new Intl.DateTimeFormat("en-US", { timeZone: "America/Los_Angeles", hour: "numeric", minute: "2-digit" }).format(new Date(ms)), "11:00 AM");

  const noTime = fakeRun("Error: 429 rate limit exceeded", { code: 1 });
  assert.equal((await runClaude({ cwd: "/", prompt: "p" }, { run: noTime })).quotaResetAt, null);
  const fine = fakeRun(JSON.stringify({ is_error: false, subtype: "success", result: "The limit resets 11am (America/Los_Angeles)" }));
  assert.equal((await runClaude({ cwd: "/", prompt: "p" }, { run: fine })).quotaResetAt, null);
});
