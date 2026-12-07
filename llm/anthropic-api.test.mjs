import test from "node:test";
import assert from "node:assert/strict";
import { makeTransport, run, toWireMessages, toWireTools, fromWireResponse } from "./anthropic-api.mjs";
import { fakeFetch, fakeSecret } from "./transport-testkit.mjs";

const KEY = fakeSecret("a");
const DEFAULT_ENV = "ANTHROPIC" + "_API_KEY";
const env = { [DEFAULT_ENV]: KEY };
const cfg = (over = {}) => ({ model: "some-model", ...over });
const TOOLS = [{ name: "read_file", description: "read", parameters: { type: "object", properties: { path: { type: "string" } } } }];
const reply = (content, extra = {}) => ({ id: "msg_1", type: "message", role: "assistant", content, stop_reason: "end_turn", usage: { input_tokens: 1000, output_tokens: 200 }, ...extra });

test("messages convert with tool_use and tool_result blocks", () => {
  const wire = toWireMessages([
    { role: "user", text: "go" },
    { role: "assistant", text: "thinking", toolCalls: [{ id: "t1", name: "read_file", args: { path: "a" } }] },
    { role: "tool", results: [{ id: "t1", name: "read_file", output: "body", ok: true }, { id: "t2", name: "x", output: "bad", ok: false }] },
    { role: "user", text: "continue" },
  ]);
  assert.equal(wire.length, 3);
  assert.deepEqual(wire[1].content, [
    { type: "text", text: "thinking" },
    { type: "tool_use", id: "t1", name: "read_file", input: { path: "a" } },
  ]);
  assert.equal(wire[2].role, "user");
  assert.deepEqual(wire[2].content[0], { type: "tool_result", tool_use_id: "t1", content: "body" });
  assert.deepEqual(wire[2].content[1], { type: "tool_result", tool_use_id: "t2", content: "bad", is_error: true });
  assert.deepEqual(wire[2].content[2], { type: "text", text: "continue" });
  assert.deepEqual(toWireTools(TOOLS)[0], { name: "read_file", description: "read", input_schema: TOOLS[0].parameters });
});

test("response parsing: text, tool_use, usage, cost", () => {
  const r = fromWireResponse(
    reply([{ type: "text", text: "a" }, { type: "tool_use", id: "t1", name: "read_file", input: { path: "x" } }, { type: "text", text: "b" }], { stop_reason: "tool_use" }),
    { input: 3, output: 15 },
  );
  assert.equal(r.text, "ab");
  assert.deepEqual(r.toolCalls, [{ id: "t1", name: "read_file", args: { path: "x" } }]);
  assert.equal(r.stop, "tool_calls");
  assert.equal(r.usage.input, 1000);
  assert.equal(r.usage.output, 200);
  assert.ok(Math.abs(r.usage.cost_usd - (1000 * 3 + 200 * 15) / 1e6) < 1e-12);
  assert.equal(fromWireResponse(reply([{ type: "text", text: "z" }])).usage.cost_usd, undefined);
  assert.equal(fromWireResponse(reply([], { stop_reason: "max_tokens" })).stop, "length");
});

test("chat sends the Messages API request", async () => {
  const f = fakeFetch([{ json: reply([{ type: "text", text: "hello" }]) }]);
  const t = makeTransport(cfg({ max_output_tokens: 4096, headers: { "x-extra": "1" } }), { fetch: f, env });
  const out = await t.chat({ system: "SYS", messages: [{ role: "user", text: "hi" }], tools: TOOLS });
  assert.equal(out.text, "hello");
  const req = f.requests[0];
  assert.equal(req.url, "https://api.anthropic.com/v1/messages");
  assert.equal(req.headers["x-api-key"], KEY);
  assert.equal(req.headers["anthropic-version"], "2023-06-01");
  assert.equal(req.headers.authorization, undefined);
  assert.equal(req.headers["x-extra"], "1");
  assert.equal(req.json.system, "SYS");
  assert.equal(req.json.max_tokens, 4096);
  assert.equal(req.json.model, "some-model");
  assert.equal(req.json.tools[0].input_schema.type, "object");
  assert.equal(req.json.messages[0].role, "user");
});

test("custom base_url and api_key_env", async () => {
  const f = fakeFetch([{ json: reply([{ type: "text", text: "x" }]) }]);
  const name = "MY_LLM" + "_SECRET";
  await makeTransport(cfg({ base_url: "https://proxy.example/", api_key_env: name }), { fetch: f, env: { [name]: KEY } }).chat({ messages: [] });
  assert.equal(f.requests[0].url, "https://proxy.example/v1/messages");
  assert.equal(f.requests[0].headers["x-api-key"], KEY);
});

test("missing key is a clear error that names the variable only", async () => {
  const f = fakeFetch([{ json: reply([]) }]);
  await assert.rejects(makeTransport(cfg(), { fetch: f, env: {} }).chat({ messages: [] }), (e) => e.message.includes(DEFAULT_ENV) && f.requests.length === 0);
});

test("429 is quota, 529 is not, and the key never appears in errors", async () => {
  const mk = (status, body) => makeTransport(cfg(), { fetch: fakeFetch([{ status, json: body }]), env }).chat({ messages: [] });
  await assert.rejects(mk(429, { type: "error", error: { type: "rate_limit_error", message: "x" } }), (e) => e.status === 429 && e.quota === true);
  await assert.rejects(mk(529, { type: "error", error: { type: "overloaded_error", message: "Overloaded" } }), (e) => e.status === 529 && e.quota === false);
  await assert.rejects(mk(401, { type: "error", error: { type: "authentication_error", message: `invalid x-api-key ${KEY}` } }), (e) => e.status === 401 && !e.message.includes(KEY));
  await assert.rejects(
    makeTransport(cfg(), { fetch: fakeFetch([{ throws: new Error(`reset ${KEY}`) }]), env }).chat({ messages: [] }),
    (e) => !e.message.includes(KEY),
  );
});

test("https enforced", () => {
  assert.throws(() => makeTransport(cfg({ base_url: "http://example.com" }), {}), /plain http/);
  assert.doesNotThrow(() => makeTransport(cfg({ base_url: "http://localhost:8080" }), {}));
});

test("run delegates to the agent loop", async () => {
  let got;
  const out = await run({ prompt: "p" }, cfg(), { env, agentLoop: async (a) => ((got = a), { ok: true }) });
  assert.deepEqual(out, { ok: true });
  assert.equal(typeof got.transport.chat, "function");
});
