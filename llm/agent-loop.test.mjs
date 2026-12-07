import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { agentLoop, deriveToolConfig, redact } from "./agent-loop.mjs";

function tmp() {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "llm-loop-")));
}

/** Scripted transport: each step is a reply object or a function (req) => reply | throws. Records requests. */
function fake(steps) {
  const seen = [];
  let i = 0;
  return {
    seen,
    async chat(req) {
      seen.push({ system: req.system, tools: req.tools.map((t) => t.name), messages: JSON.parse(JSON.stringify(req.messages)), model: req.model });
      const step = steps[Math.min(i++, steps.length - 1)];
      const r = typeof step === "function" ? await step(req) : step;
      return { text: "", toolCalls: [], usage: { input: 10, output: 5 }, stop: "stop", ...r };
    },
  };
}
const call = (id, name, args) => ({ id, name, args });
const EDIT = ["Read", "Edit", "Write", "Glob", "Grep"];

test("deriveToolConfig maps claude-style tool lists", () => {
  assert.deepEqual(deriveToolConfig({ allowedTools: ["Read", "Glob", "Grep"] }), { mode: "readonly", allowedBash: [], denyCommands: [] });
  const c = deriveToolConfig({ allowedTools: [...EDIT, "Bash(npm test:*)", "Bash(git diff:*)"], disallowedTools: ["Bash(git push:*)", "WebFetch", "Read(~/.ssh/**)", "Bash(make deploy:*)"] });
  assert.equal(c.mode, "edit");
  assert.deepEqual(c.allowedBash, ["npm test", "git diff"]);
  assert.deepEqual(c.denyCommands, ["git push", "make deploy"]);
  assert.equal(deriveToolConfig({}).mode, "edit");
});

test("happy path: reads, edits, reports usage and returns the final text", async () => {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, "a.txt"), "hello world\n");
  const t = fake([
    { text: "looking", toolCalls: [call("c1", "read_file", { path: "a.txt" })], usage: { input: 100, output: 20, cost_usd: 0.01 } },
    { toolCalls: [call("c2", "edit_file", { path: "a.txt", old_text: "world", new_text: "there" }), call("c3", "write_file", { path: "b/new.txt", content: "x" })], usage: { input: 150, output: 30, cost_usd: 0.02 } },
    { text: "All done.", usage: { input: 200, output: 10 } },
  ]);
  const r = await agentLoop({
    opts: { prompt: "fix it", cwd: dir, allowedTools: EDIT, systemAppend: "EXTRA-RULES", model: "m1", maxTurns: 10, role: "implementer" },
    transport: t,
    providerCfg: {},
  });
  assert.equal(r.ok, true);
  assert.equal(r.text, "All done.");
  assert.equal(r.turns, 3);
  assert.equal(r.sessionId, null);
  assert.equal(r.quota, false);
  assert.equal(r.timedOut, false);
  assert.equal(r.code, 0);
  assert.equal(r.subtype, "success");
  assert.equal(r.stderr, "");
  assert.ok(Math.abs(r.costUsd - 0.03) < 1e-9);
  assert.deepEqual(r.raw.usage, { input: 450, output: 60 });
  assert.deepEqual(r.raw.turns_log, [
    { tool: "read_file", ok: true },
    { tool: "edit_file", ok: true },
    { tool: "write_file", ok: true },
  ]);
  assert.equal(fs.readFileSync(path.join(dir, "a.txt"), "utf8"), "hello there\n");
  assert.equal(fs.readFileSync(path.join(dir, "b/new.txt"), "utf8"), "x");
  // request shape
  assert.match(t.seen[0].system, /software engineer/);
  assert.match(t.seen[0].system, /EXTRA-RULES/);
  assert.equal(t.seen[0].model, "m1");
  assert.deepEqual(t.seen[0].messages, [{ role: "user", text: "fix it" }]);
  assert.deepEqual(t.seen[0].tools.sort(), ["edit_file", "glob", "grep", "read_file", "write_file"]);
  const last = t.seen[2].messages;
  assert.equal(last[1].role, "assistant");
  assert.equal(last[1].toolCalls[0].id, "c1");
  assert.equal(last[2].role, "tool");
  assert.equal(last[2].results[0].id, "c1");
  assert.match(last[2].results[0].output, /hello world/);
  assert.equal(last[4].results.length, 2);
});

test("result has exactly the claude-runner shape", async () => {
  const r = await agentLoop({ opts: { prompt: "x", cwd: tmp(), allowedTools: ["Read"] }, transport: fake([{ text: "ok" }]) });
  assert.deepEqual(Object.keys(r).sort(), ["code", "costUsd", "ok", "quota", "raw", "sessionId", "stderr", "subtype", "text", "timedOut", "turns"]);
});

test("model comes from providerCfg when opts has none", async () => {
  const t = fake([{ text: "ok" }]);
  await agentLoop({ opts: { prompt: "x", cwd: tmp(), allowedTools: ["Read"] }, transport: t, providerCfg: { model: "cfg-model" } });
  assert.equal(t.seen[0].model, "cfg-model");
});

test("max turns: ok false, subtype error_max_turns, last tools not run", async () => {
  const dir = tmp();
  let n = 0;
  const t = fake([() => ({ text: `t${n}`, toolCalls: [call(`c${n}`, "write_file", { path: `f${n++}.txt`, content: "x" })] })]);
  const r = await agentLoop({ opts: { prompt: "x", cwd: dir, allowedTools: EDIT, maxTurns: 3 }, transport: t });
  assert.equal(r.ok, false);
  assert.equal(r.subtype, "error_max_turns");
  assert.equal(r.turns, 3);
  assert.deepEqual(fs.readdirSync(dir).sort(), ["f0.txt", "f1.txt"]);
});

test("default max turns is 40", async () => {
  let n = 0;
  const t = fake([() => ({ toolCalls: [call(`c${n}`, "glob", { pattern: `p${n++}` })] })]);
  const r = await agentLoop({ opts: { prompt: "x", cwd: tmp(), allowedTools: ["Read"] }, transport: t });
  assert.equal(r.subtype, "error_max_turns");
  assert.equal(r.turns, 40);
});

test("timeout: aborts a hanging transport, timedOut true", async () => {
  let aborted = false;
  const t = {
    chat: ({ signal }) =>
      new Promise((resolve, reject) => {
        signal.addEventListener("abort", () => {
          aborted = true;
          reject(new Error("aborted"));
        });
      }),
  };
  const r = await agentLoop({ opts: { prompt: "x", cwd: tmp(), allowedTools: ["Read"], timeoutMs: 60 }, transport: t });
  assert.equal(r.ok, false);
  assert.equal(r.timedOut, true);
  assert.equal(r.subtype, "error_timeout");
  assert.equal(aborted, true);
});

test("timeout also fires when the transport ignores the signal", async () => {
  const t = { chat: () => new Promise(() => {}) };
  const r = await agentLoop({ opts: { prompt: "x", cwd: tmp(), allowedTools: ["Read"], timeoutMs: 50 }, transport: t });
  assert.equal(r.timedOut, true);
  assert.equal(r.ok, false);
});

test("quota errors: status 429, quota flag, quota wording", async () => {
  for (const err of [Object.assign(new Error("boom"), { status: 429 }), Object.assign(new Error("boom"), { quota: true }), new Error("You exceeded your current quota")]) {
    const r = await agentLoop({ opts: { prompt: "x", cwd: tmp(), allowedTools: ["Read"] }, transport: { chat: async () => { throw err; } } });
    assert.equal(r.ok, false);
    assert.equal(r.quota, true);
    assert.equal(r.subtype, "error_quota");
  }
  const r = await agentLoop({
    opts: { prompt: "x", cwd: tmp(), allowedTools: ["Read"] },
    transport: { chat: async () => { throw new Error("custom"); } },
    deps: { isQuotaText: (s) => s === "custom" },
  });
  assert.equal(r.quota, true);
});

test("other transport errors: ok false, stderr is redacted", async () => {
  const fakeKey = "sk-" + "x".repeat(30);
  const r = await agentLoop({
    opts: { prompt: "x", cwd: tmp(), allowedTools: ["Read"] },
    transport: { chat: async () => { throw new Error(`401 bad auth for ${fakeKey} and Bearer ${"a".repeat(20)}`); } },
  });
  assert.equal(r.ok, false);
  assert.equal(r.quota, false);
  assert.equal(r.subtype, "error_transport");
  assert.match(r.stderr, /401 bad auth/);
  assert.doesNotMatch(r.stderr, /xxxxxxxx/);
  assert.doesNotMatch(r.stderr, /aaaaaaaa/);
  assert.equal(redact("plain text stays"), "plain text stays");
});

test("malformed args produce error results and the loop continues; 3 in a row abort", async () => {
  const dir = tmp();
  const t = fake([
    { toolCalls: [call("a", "read_file", null)] },
    { toolCalls: [call("b", "read_file", { path: 7 })] },
    { toolCalls: [call("c", "nonexistent_tool", {})] },
    { text: "never reached" },
  ]);
  const r = await agentLoop({ opts: { prompt: "x", cwd: dir, allowedTools: ["Read"] }, transport: t });
  assert.equal(r.ok, false);
  assert.equal(r.subtype, "error_malformed");
  assert.equal(r.turns, 3);
  assert.match(t.seen[1].messages.at(-1).results[0].output, /^error: arguments must be a JSON object/);
  assert.match(t.seen[2].messages.at(-1).results[0].output, /^error: argument path must be of type string/);

  // a valid turn resets the counter and the loop recovers
  fs.writeFileSync(path.join(dir, "a.txt"), "hi\n");
  const t2 = fake([
    { toolCalls: [call("a", "read_file", null)] },
    { toolCalls: [call("b", "read_file", null)] },
    { toolCalls: [call("c", "read_file", { path: "a.txt" })] },
    { toolCalls: [call("d", "read_file", null)] },
    { toolCalls: [call("e", "read_file", null)] },
    { text: "recovered" },
  ]);
  const r2 = await agentLoop({ opts: { prompt: "x", cwd: dir, allowedTools: ["Read"] }, transport: t2 });
  assert.equal(r2.ok, true);
  assert.equal(r2.text, "recovered");
});

test("loop detection: 4 identical tool calls in a row abort with error_loop", async () => {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, "a.txt"), "hi\n");
  const t = fake([{ toolCalls: [call("x", "read_file", { path: "a.txt" })] }]);
  const r = await agentLoop({ opts: { prompt: "x", cwd: dir, allowedTools: ["Read"] }, transport: t });
  assert.equal(r.ok, false);
  assert.equal(r.subtype, "error_loop");
  assert.equal(r.turns, 4);
  assert.equal(r.raw.turns_log.length, 3);

  // different calls in between do not trigger it
  let n = 0;
  const seq = [call("1", "read_file", { path: "a.txt" }), call("2", "glob", { pattern: "*" })];
  const t2 = fake([() => (n < 6 ? { toolCalls: [seq[n++ % 2]] } : { text: "fine" })]);
  const r2 = await agentLoop({ opts: { prompt: "x", cwd: dir, allowedTools: ["Read"] }, transport: t2 });
  assert.equal(r2.ok, true);
});

test("readonly role cannot write: write_file is unknown and nothing is created", async () => {
  const dir = tmp();
  const t = fake([
    { toolCalls: [call("w", "write_file", { path: "evil.txt", content: "x" })] },
    { toolCalls: [call("r", "run_command", { command: "touch evil2.txt" })] },
    { text: "gave up" },
  ]);
  const r = await agentLoop({ opts: { prompt: "review", cwd: dir, allowedTools: ["Read", "Glob", "Grep"], role: "reviewer" }, transport: t });
  assert.equal(r.ok, true);
  assert.deepEqual(t.seen[0].tools.sort(), ["glob", "grep", "read_file"]);
  assert.match(t.seen[1].messages.at(-1).results[0].output, /unknown tool: write_file/);
  assert.deepEqual(fs.readdirSync(dir), []);
});

test("no run_command tool unless Bash entries are allowed; bash entries enable it", async () => {
  const dir = tmp();
  const t = fake([{ text: "ok" }]);
  await agentLoop({ opts: { prompt: "x", cwd: dir, allowedTools: EDIT }, transport: t });
  assert.ok(!t.seen[0].tools.includes("run_command"));
  const t2 = fake([{ text: "ok" }]);
  await agentLoop({ opts: { prompt: "x", cwd: dir, allowedTools: [...EDIT, "Bash(node --version:*)"] }, transport: t2 });
  assert.ok(t2.seen[0].tools.includes("run_command"));
});

test("tool calls beyond 8 per turn get an error result, each call still gets a result", async () => {
  const dir = tmp();
  const calls = Array.from({ length: 10 }, (_, i) => call(`c${i}`, "write_file", { path: `f${i}.txt`, content: String(i) }));
  const t = fake([{ toolCalls: calls }, { text: "done" }]);
  const r = await agentLoop({ opts: { prompt: "x", cwd: dir, allowedTools: EDIT }, transport: t });
  assert.equal(r.ok, true);
  const results = t.seen[1].messages.at(-1).results;
  assert.equal(results.length, 10);
  assert.equal(results[7].ok, true);
  assert.equal(results[8].ok, false);
  assert.match(results[9].output, /too many tool calls/);
  assert.equal(fs.readdirSync(dir).length, 8);
});

test("tool failures are returned to the model and do not stop the loop", async () => {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, ".env"), "A=1");
  const t = fake([{ toolCalls: [call("s", "read_file", { path: ".env" })] }, { toolCalls: [call("o", "read_file", { path: "../x" })] }, { text: "ok" }]);
  const r = await agentLoop({ opts: { prompt: "x", cwd: dir, allowedTools: ["Read"] }, transport: t });
  assert.equal(r.ok, true);
  assert.deepEqual(r.raw.turns_log, [{ tool: "read_file", ok: false }, { tool: "read_file", ok: false }]);
  assert.doesNotMatch(JSON.stringify(r.raw), /A=1/);
});

test("environment passed to tools is deps.toolEnv only (deps.env holds the provider key and never reaches tools)", async () => {
  let got;
  const t = fake([{ toolCalls: [call("c", "run_command", { command: "echo hi" })] }, { text: "ok" }]);
  const r = await agentLoop({
    opts: { prompt: "x", cwd: tmp(), allowedTools: [...EDIT, "Bash(echo:*)"] },
    transport: t,
    deps: {
      env: { PROVIDER_SECRET_STAND_IN: "1" },
      toolEnv: { FOO: "1" },
      makeTools: (o) => {
        got = o;
        return { specs: [{ name: "run_command", description: "", parameters: { type: "object", properties: { command: { type: "string" } }, required: ["command"] } }], call: async () => ({ ok: true, output: "hi" }) };
      },
    },
  });
  assert.equal(r.ok, true);
  assert.deepEqual(got.env, { FOO: "1" });
  assert.equal(got.mode, "edit");
  assert.deepEqual(got.allowedBash, ["echo"]);
});

test("truncated final answer and missing prompt are failures", async () => {
  const r = await agentLoop({ opts: { prompt: "x", cwd: tmp(), allowedTools: ["Read"] }, transport: fake([{ text: "partial", stop: "length" }]) });
  assert.equal(r.ok, false);
  assert.equal(r.subtype, "error_output_truncated");
  assert.equal(r.text, "partial");
  const r2 = await agentLoop({ opts: { prompt: " ", cwd: tmp() }, transport: fake([{}]) });
  assert.equal(r2.ok, false);
});

test("transport parse-error marker is reported to the model as an error result", async () => {
  const { agentLoop } = await import("./agent-loop.mjs");
  const seen = [];
  let n = 0;
  const transport = {
    async chat({ messages }) {
      seen.push(messages.at(-1));
      n += 1;
      if (n === 1) return { text: "", toolCalls: [{ id: "c1", name: "read_file", args: { __parse_error: "Unexpected token" } }], usage: { input: 1, output: 1 }, stop: "tool_calls" };
      return { text: "done", toolCalls: [], usage: { input: 1, output: 1 }, stop: "stop" };
    },
  };
  const r = await agentLoop({ opts: { prompt: "p", cwd: process.cwd(), allowedTools: ["Read"], maxTurns: 5 }, transport, providerCfg: {}, deps: {} });
  assert.equal(r.ok, true);
  assert.match(JSON.stringify(seen[1]), /not valid JSON/);
});
