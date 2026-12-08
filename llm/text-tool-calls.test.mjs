import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseTextToolCalls } from "./text-tool-calls.mjs";
import { makeTransport } from "./openai-compatible.mjs";
import { agentLoop } from "./agent-loop.mjs";
import { fakeFetch, openaiReply } from "./transport-testkit.mjs";

const NAMES = ["read_file", "glob", "grep", "write_file", "edit_file"];
const READ = { name: "read_file", arguments: { path: "a.txt" } };
const parse = (t, names = NAMES) => parseTextToolCalls(t, names);
const tmp = () => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "llm-text-")));

test("accepts a bare JSON object with name and arguments", () => {
  const r = parse(JSON.stringify(READ));
  assert.deepEqual(r, { text: "", calls: [{ id: "text_call_1", name: "read_file", args: { path: "a.txt" } }] });
});

test("accepts tool and input keys, parameters, and arguments given as a JSON string", () => {
  assert.deepEqual(parse('{"tool":"glob","input":{"pattern":"*.js"}}').calls[0], { id: "text_call_1", name: "glob", args: { pattern: "*.js" } });
  assert.deepEqual(parse('{"name":"glob","parameters":{"pattern":"*.js"}}').calls[0].args, { pattern: "*.js" });
  assert.deepEqual(parse('{"name":"read_file","arguments":"{\\"path\\":\\"b.txt\\"}"}').calls[0].args, { path: "b.txt" });
  assert.deepEqual(parse('{"name":"glob"}').calls[0].args, {});
});

test("accepts an array of calls", () => {
  const r = parse(JSON.stringify([READ, { tool: "grep", input: { pattern: "x" } }]));
  assert.deepEqual(r.calls.map((c) => c.name), ["read_file", "grep"]);
  assert.deepEqual(r.calls.map((c) => c.id), ["text_call_1", "text_call_2"]);
});

test("accepts a json fence, a bare fence and several fences, with nothing else in the reply", () => {
  assert.equal(parse("```json\n" + JSON.stringify(READ) + "\n```").calls[0].name, "read_file");
  assert.equal(parse("\n```\n" + JSON.stringify(READ) + "\n```\n").calls[0].name, "read_file");
  const two = "```json\n" + JSON.stringify(READ) + "\n```\n\n```json\n" + JSON.stringify({ name: "glob", arguments: { pattern: "*" } }) + "\n```";
  assert.deepEqual(parse(two).calls.map((c) => c.name), ["read_file", "glob"]);
  assert.equal(parse("```json\n" + JSON.stringify([READ, READ]) + "\n```").calls.length, 2);
});

test("accepts Qwen style tool_call blocks, with optional prose before the first one", () => {
  const one = `<tool_call>\n${JSON.stringify(READ)}\n</tool_call>`;
  assert.equal(parse(one).calls[0].name, "read_file");
  const two = `${one}\n<tool_call>\n{"name":"glob","arguments":{"pattern":"*"}}\n</tool_call>`;
  assert.deepEqual(parse(two).calls.map((c) => c.name), ["read_file", "glob"]);
  const r = parse(`I will read the file first.\n${one}`);
  assert.equal(r.text, "I will read the file first.");
  assert.equal(r.calls.length, 1);
  assert.equal(parse(`<think>plan it</think>\n${one}`).calls.length, 1);
});

test("rejects: unknown tool, tool not offered, bad shapes", () => {
  assert.equal(parse('{"name":"delete_everything","arguments":{}}'), null);
  assert.equal(parse(JSON.stringify({ name: "write_file", arguments: { path: "a", content: "x" } }), ["read_file", "glob", "grep"]), null);
  assert.equal(parse(JSON.stringify([READ, { name: "nope", arguments: {} }])), null, "one bad item rejects the whole array");
  assert.equal(parse('{"name":"read_file","arguments":["a.txt"]}'), null, "arguments must be an object");
  assert.equal(parse('{"name":"read_file","arguments":"not json"}'), null);
  assert.equal(parse('{"name":"read_file","tool":"read_file","arguments":{}}'), null, "two name keys");
  assert.equal(parse('{"name":"read_file","arguments":{},"extra":1}'), null, "unknown key");
  assert.equal(parse('{"name":"Read_File","arguments":{}}'), null, "names match exactly");
  assert.equal(parse('{"path":"a.txt"}'), null);
  assert.equal(parse("[]"), null);
  assert.equal(parse(JSON.stringify(READ), []), null, "no tools offered");
});

test("rejects: JSON quoted in prose, text after or between blocks, truncated or malformed JSON", () => {
  const j = JSON.stringify(READ);
  assert.equal(parse(`Here is the call I would make: ${j}`), null);
  assert.equal(parse(`${j}\nThat is what I would do.`), null);
  assert.equal(parse("I changed it. Example:\n```json\n" + j + "\n```"), null);
  assert.equal(parse("```json\n" + j + "\n```\nDone."), null);
  assert.equal(parse(`<tool_call>${j}</tool_call> and then I stopped.`), null);
  assert.equal(parse(`<tool_call>${j}</tool_call> text between <tool_call>${j}</tool_call>`), null);
  assert.equal(parse(`<tool_call>${j}`), null, "unclosed tag");
  assert.equal(parse(j.slice(0, -3)), null, "truncated JSON");
  assert.equal(parse("```json\n" + j.slice(0, -3) + "\n```"), null);
  assert.equal(parse(`<tool_call>{"name":"read_file","arguments":{"path":</tool_call>`), null);
  assert.equal(parse("All done. I read a.txt and fixed it."), null);
  assert.equal(parse(""), null);
  assert.equal(parse(null), null);
});

function chatCfg(over = {}) {
  return { base_url: "http://localhost:11434/v1", model: "m", ...over };
}
const TOOLS = [{ name: "read_file", description: "r", parameters: { type: "object", properties: { path: { type: "string" } } } }];

test("transport: flag off (default) leaves a text tool call as a plain answer", async () => {
  const content = JSON.stringify(READ);
  const f = fakeFetch([{ json: openaiReply({ content }) }]);
  const r = await makeTransport(chatCfg(), { fetch: f }).chat({ messages: [{ role: "user", text: "x" }], tools: TOOLS });
  assert.equal(r.text, content);
  assert.deepEqual(r.toolCalls, []);
  assert.equal(r.stop, "stop");
  assert.equal(r.textToolCalls, undefined);
  const f2 = fakeFetch([{ json: openaiReply({ content }) }]);
  const r2 = await makeTransport(chatCfg({ text_tool_calls: false }), { fetch: f2 }).chat({ messages: [{ role: "user", text: "x" }], tools: TOOLS });
  assert.deepEqual(r2.toolCalls, []);
  const f3 = fakeFetch([{ json: openaiReply({ content }) }]);
  const r3 = await makeTransport(chatCfg({ text_tool_calls: "true" }), { fetch: f3 }).chat({ messages: [{ role: "user", text: "x" }], tools: TOOLS });
  assert.deepEqual(r3.toolCalls, [], "only the boolean true turns it on");
});

test("transport: flag on turns a clean text call into a tool call; structured calls and cut-off replies are untouched", async () => {
  const content = JSON.stringify(READ);
  const t = (script) => makeTransport(chatCfg({ text_tool_calls: true }), { fetch: fakeFetch(script) });
  const r = await t([{ json: openaiReply({ content }) }]).chat({ messages: [{ role: "user", text: "x" }], tools: TOOLS });
  assert.deepEqual(r.toolCalls, [{ id: "text_call_1", name: "read_file", args: { path: "a.txt" } }]);
  assert.equal(r.stop, "tool_calls");
  assert.equal(r.text, "");
  assert.equal(r.textToolCalls, true);
  // a structured call wins and the text is left alone
  const s = await t([{ json: openaiReply({ content: "note", toolCalls: [{ id: "c1", type: "function", function: { name: "read_file", arguments: '{"path":"z"}' } }] }) }]).chat({ messages: [], tools: TOOLS });
  assert.equal(s.text, "note");
  assert.equal(s.toolCalls[0].id, "c1");
  assert.equal(s.textToolCalls, undefined);
  // cut off by the output limit: never a call
  const cut = await t([{ json: openaiReply({ content, finish: "length" }) }]).chat({ messages: [], tools: TOOLS });
  assert.deepEqual(cut.toolCalls, []);
  assert.equal(cut.stop, "length");
  // a tool that was not offered on this request
  const other = await t([{ json: openaiReply({ content: '{"name":"write_file","arguments":{"path":"a","content":"b"}}' }) }]).chat({ messages: [], tools: TOOLS });
  assert.deepEqual(other.toolCalls, []);
  // no tools offered at all
  const none = await t([{ json: openaiReply({ content }) }]).chat({ messages: [] });
  assert.deepEqual(none.toolCalls, []);
});

/** Run the real agent loop and real tools against scripted model replies given as plain text. */
async function loop({ replies, allowedTools, flag = true, dir = tmp(), limits }) {
  const f = fakeFetch(replies.map((content) => ({ json: openaiReply({ content }) })));
  const transport = makeTransport(chatCfg(flag === "omit" ? {} : { text_tool_calls: flag }), { fetch: f });
  const r = await agentLoop({ opts: { prompt: "do it", cwd: dir, allowedTools, maxTurns: 6 }, transport, providerCfg: { limits } });
  return { r, dir, f };
}
const EDIT = ["Read", "Edit", "Write", "Glob", "Grep"];
const call = (name, args) => JSON.stringify({ name, arguments: args });

test("loop: a text tool call runs the tool, the result goes back as a structured round trip, and the run finishes", async () => {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, "a.txt"), "hello world\n");
  const { r, f } = await loop({
    dir,
    allowedTools: EDIT,
    replies: [call("edit_file", { path: "a.txt", old_text: "world", new_text: "there" }), "Changed a.txt."],
  });
  assert.equal(r.ok, true);
  assert.equal(r.turns, 2);
  assert.equal(r.text, "Changed a.txt.");
  assert.equal(fs.readFileSync(path.join(dir, "a.txt"), "utf8"), "hello there\n");
  assert.deepEqual(r.raw.turns_log, [{ tool: "edit_file", ok: true }]);
  // the second request carries the earlier call as a structured tool call plus its tool result
  const second = f.requests[1].json.messages;
  assert.equal(second[2].role, "assistant");
  assert.equal(second[2].tool_calls[0].function.name, "edit_file");
  assert.equal(second[3].role, "tool");
  assert.equal(second[3].tool_call_id, "text_call_1");
});

test("loop: default off, the same reply ends the run at turn 1 and changes nothing", async () => {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, "a.txt"), "hello world\n");
  const { r } = await loop({ dir, flag: "omit", allowedTools: EDIT, replies: [call("edit_file", { path: "a.txt", old_text: "world", new_text: "there" })] });
  assert.equal(r.ok, true);
  assert.equal(r.turns, 1);
  assert.equal(fs.readFileSync(path.join(dir, "a.txt"), "utf8"), "hello world\n");
  assert.deepEqual(r.raw.turns_log, []);
});

test("loop: a write tool is refused for a read-only role even though the model asks for it as text", async () => {
  const dir = tmp();
  const { r } = await loop({ dir, allowedTools: ["Read", "Glob", "Grep"], replies: [call("write_file", { path: "pwned.txt", content: "x" })] });
  assert.equal(r.turns, 1, "no tool call was recognised, so the text is the final answer");
  assert.equal(r.raw.turns_log.length, 0);
  assert.equal(fs.existsSync(path.join(dir, "pwned.txt")), false);
});

test("loop: path escapes and secret files are refused exactly as for structured calls", async () => {
  const dir = tmp();
  const outside = tmp();
  const { r } = await loop({
    dir,
    allowedTools: EDIT,
    replies: [
      call("write_file", { path: "../escaped.txt", content: "x" }),
      call("write_file", { path: path.join(outside, "abs.txt"), content: "x" }),
      call("write_file", { path: ".env", content: "K=1" }),
      call("read_file", { path: ".git/config" }),
      "gave up",
    ],
  });
  assert.equal(r.ok, true);
  assert.deepEqual(r.raw.turns_log, [{ tool: "write_file", ok: false }, { tool: "write_file", ok: false }, { tool: "write_file", ok: false }, { tool: "read_file", ok: false }]);
  assert.equal(fs.existsSync(path.join(dir, "..", "escaped.txt")), false);
  assert.equal(fs.existsSync(path.join(outside, "abs.txt")), false);
  assert.equal(fs.existsSync(path.join(dir, ".env")), false);
});

test("loop: size caps and argument validation apply to text calls", async () => {
  const dir = tmp();
  const { r } = await loop({
    dir,
    allowedTools: EDIT,
    limits: { maxWriteBytes: 10 },
    replies: [call("write_file", { path: "big.txt", content: "x".repeat(100) }), call("read_file", {}), call("read_file", { path: 5 }), "stop"],
  });
  assert.deepEqual(r.raw.turns_log, [{ tool: "write_file", ok: false }, { tool: "read_file", ok: false }, { tool: "read_file", ok: false }]);
  assert.equal(fs.existsSync(path.join(dir, "big.txt")), false);
});

test("loop: JSON quoted in a final answer ends the run as a plain answer", async () => {
  const { r } = await loop({ allowedTools: EDIT, replies: ["I did not change anything. A call would look like " + call("read_file", { path: "a.txt" }) + " but I stopped."] });
  assert.equal(r.ok, true);
  assert.equal(r.turns, 1);
  assert.equal(r.raw.turns_log.length, 0);
});
