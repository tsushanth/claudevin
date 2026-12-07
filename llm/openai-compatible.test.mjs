import test from "node:test";
import assert from "node:assert/strict";
import { makeTransport, run, toWireMessages, fromWireResponse, parseToolArgs, checkBaseUrl, redact } from "./openai-compatible.mjs";
import { fakeFetch, openaiReply, fakeSecret } from "./transport-testkit.mjs";

const KEY = fakeSecret();
const ENV_NAME = "TEST_LLM" + "_KEY_VAR";
const cfg = (over = {}) => ({ base_url: "https://openrouter.ai/api/v1", model: "vendor/model", api_key_env: ENV_NAME, ...over });
const env = { [ENV_NAME]: KEY };
const TOOLS = [{ name: "read_file", description: "read", parameters: { type: "object", properties: { path: { type: "string" } } } }];

test("toWireMessages converts neutral messages including tool round trip", () => {
  const wire = toWireMessages("sys", [
    { role: "user", text: "hi" },
    { role: "assistant", text: "", toolCalls: [{ id: "c1", name: "read_file", args: { path: "a.js" } }] },
    { role: "tool", results: [{ id: "c1", name: "read_file", output: "contents", ok: true }, { id: "c2", name: "x", output: "boom", ok: false }] },
  ]);
  assert.deepEqual(wire[0], { role: "system", content: "sys" });
  assert.deepEqual(wire[1], { role: "user", content: "hi" });
  assert.equal(wire[2].content, null);
  assert.deepEqual(wire[2].tool_calls, [{ id: "c1", type: "function", function: { name: "read_file", arguments: '{"path":"a.js"}' } }]);
  assert.deepEqual(wire[3], { role: "tool", tool_call_id: "c1", content: "contents" });
  assert.deepEqual(wire[4], { role: "tool", tool_call_id: "c2", content: "ERROR: boom" });
});

test("fromWireResponse parses tool calls, usage and cost", () => {
  const r = fromWireResponse(
    openaiReply({
      content: "ok",
      toolCalls: [{ id: "c1", type: "function", function: { name: "read_file", arguments: '{"path":"x"}' } }],
      usage: { prompt_tokens: 100, completion_tokens: 20, cost: 0.0042 },
    }),
  );
  assert.equal(r.text, "ok");
  assert.deepEqual(r.toolCalls, [{ id: "c1", name: "read_file", args: { path: "x" } }]);
  assert.deepEqual(r.usage, { input: 100, output: 20, cost_usd: 0.0042 });
  assert.equal(r.stop, "tool_calls");
});

test("parseToolArgs tolerates objects, empty and invalid JSON", () => {
  assert.deepEqual(parseToolArgs({ a: 1 }), { a: 1 });
  assert.deepEqual(parseToolArgs(""), {});
  assert.ok(typeof parseToolArgs("{not json").__parse_error === "string");
  assert.ok(parseToolArgs("[1]").__parse_error);
  const r = fromWireResponse(openaiReply({ toolCalls: [{ function: { name: "n", arguments: "{bad" } }] }));
  assert.equal(r.toolCalls[0].id, "call_0");
  assert.ok(r.toolCalls[0].args.__parse_error);
});

test("content given as parts and null content are handled", () => {
  const r = fromWireResponse({ choices: [{ finish_reason: "length", message: { content: [{ type: "text", text: "a" }, { type: "text", text: "b" }] } }] });
  assert.equal(r.text, "ab");
  assert.equal(r.stop, "length");
  assert.equal(fromWireResponse({ choices: [{ message: { content: null } }] }).text, "");
});

test("chat sends the right request and returns a parsed result", async () => {
  const f = fakeFetch([{ json: openaiReply({ content: "done" }) }]);
  const t = makeTransport(cfg({ headers: { "x-extra": "1" }, openrouter: { http_referer: "https://example.org", title: "swe", provider_order: ["a", "b"] } }), { fetch: f, env });
  const out = await t.chat({ system: "S", messages: [{ role: "user", text: "go" }], tools: TOOLS });
  assert.equal(out.text, "done");
  const req = f.requests[0];
  assert.equal(req.url, "https://openrouter.ai/api/v1/chat/completions");
  assert.equal(req.method, "POST");
  assert.equal(req.headers.authorization, `Bearer ${KEY}`);
  assert.equal(req.headers["x-extra"], "1");
  assert.equal(req.headers["http-referer"], "https://example.org");
  assert.equal(req.headers["x-title"], "swe");
  assert.equal(req.json.model, "vendor/model");
  assert.equal(req.json.temperature, 0.2);
  assert.equal(req.json.max_tokens, 8192);
  assert.deepEqual(req.json.usage, { include: true });
  assert.deepEqual(req.json.provider, { order: ["a", "b"] });
  assert.equal(req.json.tools[0].function.name, "read_file");
  assert.equal(req.json.messages[0].role, "system");
});

test("non OpenRouter hosts get no usage/provider extras and key is optional", async () => {
  const f = fakeFetch([{ json: openaiReply({ content: "x" }) }]);
  const t = makeTransport({ base_url: "http://localhost:11434/v1/", model: "qwen" }, { fetch: f, env: {} });
  await t.chat({ messages: [{ role: "user", text: "go" }] });
  const req = f.requests[0];
  assert.equal(req.url, "http://localhost:11434/v1/chat/completions");
  assert.equal(req.headers.authorization, undefined);
  assert.equal(req.json.usage, undefined);
  assert.equal(req.json.provider, undefined);
  assert.equal(req.json.tools, undefined);
  assert.equal(req.headers["http-referer"], undefined);
});

test("per-call model overrides the configured model", async () => {
  const f = fakeFetch([{ json: openaiReply({}) }]);
  await makeTransport(cfg(), { fetch: f, env }).chat({ messages: [], model: "other/model" });
  assert.equal(f.requests[0].json.model, "other/model");
});

test("429 maps to quota with status", async () => {
  const f = fakeFetch([{ status: 429, json: { error: { message: "slow down" } } }]);
  await assert.rejects(makeTransport(cfg(), { fetch: f, env }).chat({ messages: [] }), (e) => e.status === 429 && e.quota === true);
});

test("402 with credit wording is quota; 500 is not; rate limit body is quota", async () => {
  const mk = (status, body) => makeTransport(cfg(), { fetch: fakeFetch([{ status, json: body }]), env }).chat({ messages: [] });
  await assert.rejects(mk(402, { error: { message: "Insufficient credits" } }), (e) => e.status === 402 && e.quota === true);
  await assert.rejects(mk(500, { error: { message: "internal" } }), (e) => e.status === 500 && e.quota === false);
  await assert.rejects(mk(400, { error: { message: "monthly quota exceeded" } }), (e) => e.quota === true);
  await assert.rejects(mk(503, { error: { message: "Rate limit hit upstream" } }), (e) => e.quota === true);
});

test("200 with an error object and no choices is thrown with the embedded code", async () => {
  const f = fakeFetch([{ json: { error: { code: 429, message: "upstream rate limit" } } }]);
  await assert.rejects(makeTransport(cfg(), { fetch: f, env }).chat({ messages: [] }), (e) => e.status === 429 && e.quota === true);
});

test("the key is sent in the header but never appears in errors", async () => {
  const echo = fakeFetch([{ status: 401, json: { error: { message: `Incorrect API key provided: ${KEY}`, hdr: `Bearer ${KEY}` } } }]);
  await assert.rejects(makeTransport(cfg(), { fetch: echo, env }).chat({ messages: [] }), (e) => {
    assert.equal(e.status, 401);
    assert.ok(!e.message.includes(KEY), e.message);
    assert.ok(!JSON.stringify(e).includes(KEY));
    return true;
  });
  assert.equal(echo.requests[0].headers.authorization, `Bearer ${KEY}`);

  const net = fakeFetch([{ throws: new Error(`connect failed using Bearer ${KEY}`) }]);
  await assert.rejects(makeTransport(cfg(), { fetch: net, env }).chat({ messages: [] }), (e) => !e.message.includes(KEY) && /network error/.test(e.message));

  const rawText = fakeFetch([{ status: 502, text: `<html>${KEY}</html>` }]);
  await assert.rejects(makeTransport(cfg(), { fetch: rawText, env }).chat({ messages: [] }), (e) => !e.message.includes(KEY));
});

test("the key is read at call time from deps.env", async () => {
  const e = {};
  const f = fakeFetch([{ json: openaiReply({}) }]);
  const t = makeTransport(cfg(), { fetch: f, env: e });
  e[ENV_NAME] = KEY;
  await t.chat({ messages: [] });
  assert.equal(f.requests[0].headers.authorization, `Bearer ${KEY}`);
});

test("request timeout aborts a hung call", async () => {
  const f = fakeFetch([{ hang: true }]);
  await assert.rejects(makeTransport(cfg({ request_timeout_ms: 20 }), { fetch: f, env }).chat({ messages: [] }), (e) => e.timedOut === true && /timed out/.test(e.message));
});

test("caller abort signal is honoured", async () => {
  const f = fakeFetch([{ hang: true }]);
  const ac = new AbortController();
  const p = makeTransport(cfg(), { fetch: f, env }).chat({ messages: [], signal: ac.signal });
  ac.abort();
  await assert.rejects(p, /aborted/);
});

test("https is enforced except for local hosts", () => {
  assert.throws(() => checkBaseUrl("http://example.com/v1"), /plain http/);
  assert.throws(() => makeTransport({ base_url: "http://10.0.0.5:8000/v1", model: "m" }), /plain http/);
  assert.throws(() => checkBaseUrl("ftp://example.com"), /unsupported protocol/);
  assert.throws(() => checkBaseUrl("https://user:pw@example.com/v1"), /credentials/);
  assert.throws(() => checkBaseUrl(""), /required/);
  for (const u of ["http://localhost:1234/v1", "http://127.0.0.1:8000/v1", "http://[::1]:8000/v1", "http://box.local:8000/v1", "https://api.openai.com/v1"]) {
    assert.doesNotThrow(() => checkBaseUrl(u), u);
  }
  assert.doesNotThrow(() => checkBaseUrl("http://10.0.0.5:8000/v1", true));
  assert.equal(checkBaseUrl("https://x.example/v1///").base, "https://x.example/v1");
});

test("redact removes keys and bearer tokens", () => {
  assert.equal(redact(`a ${KEY} b`, [KEY]), "a [redacted] b");
  assert.ok(!redact("Authorization: Bearer abcdef123456", []).includes("abcdef123456"));
});

test("run hands the transport to the agent loop and returns its result", async () => {
  let got;
  const result = { ok: true, text: "x" };
  const deps = {
    env,
    agentLoop: async (a) => {
      got = a;
      return result;
    },
  };
  const opts = { prompt: "p" };
  const out = await run(opts, cfg(), deps);
  assert.equal(out, result);
  assert.equal(got.opts, opts);
  assert.equal(got.providerCfg.model, "vendor/model");
  assert.equal(typeof got.transport.chat, "function");
  assert.equal(got.deps, deps);
});

test("run rejects an insecure base_url before any call", async () => {
  await assert.rejects(run({ prompt: "p" }, { base_url: "http://example.com/v1", model: "m" }, { agentLoop: async () => ({}) }), /plain http/);
});

test("tool call round trip through a scripted conversation", async () => {
  const f = fakeFetch([
    { json: openaiReply({ toolCalls: [{ id: "c1", type: "function", function: { name: "read_file", arguments: '{"path":"a"}' } }] }) },
    { json: openaiReply({ content: "finished" }) },
  ]);
  const t = makeTransport(cfg(), { fetch: f, env });
  const messages = [{ role: "user", text: "go" }];
  const first = await t.chat({ messages, tools: TOOLS });
  messages.push({ role: "assistant", text: first.text, toolCalls: first.toolCalls });
  messages.push({ role: "tool", results: [{ id: first.toolCalls[0].id, name: "read_file", output: "file body", ok: true }] });
  const second = await t.chat({ messages, tools: TOOLS });
  assert.equal(second.text, "finished");
  const sent = f.requests[1].json.messages;
  assert.equal(sent.at(-1).role, "tool");
  assert.equal(sent.at(-1).tool_call_id, "c1");
  assert.equal(sent.at(-2).tool_calls[0].function.arguments, '{"path":"a"}');
});
