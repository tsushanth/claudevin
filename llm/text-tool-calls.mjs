// Fallback for models that write a tool call as plain text instead of a structured `tool_calls`
// field (small Qwen and Llama models behind Ollama do this). Used by the openai-compatible
// transport only when the provider block sets `text_tool_calls: true`. See docs/PROVIDERS.md.
//
// The parser is strict on purpose. A reply counts as a tool call only when ALL of these hold:
//   - the whole reply (after an optional leading <think> block) is one of: a JSON object, a JSON
//     array of objects, one or more ```json fences, or one or more <tool_call>...</tool_call>
//     blocks (plain prose may come before the first <tool_call> tag, never after or between);
//   - every call names a tool that was offered on this request (the role's own tool list);
//   - every call has only the keys name|tool and arguments|input|parameters|args (plus id, type);
//   - the arguments are a JSON object, or a string holding one.
// Anything else (unknown tool, malformed or truncated JSON, JSON quoted inside prose, one bad item
// in an array) returns null and the reply stays a plain answer. The result goes through the same
// agent loop checks as a structured call: argument validation, path confinement, size caps.

const NAME_KEYS = ["name", "tool"];
const ARG_KEYS = ["arguments", "input", "parameters", "args"];
const OTHER_KEYS = ["id", "type"];

function isPlainObject(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function parseJson(s) {
  try {
    return { value: JSON.parse(s) };
  } catch {
    return null;
  }
}

/** One parsed item -> {name, args}, or null when it is not a clean call to an allowed tool. */
function toCall(item, allowed) {
  if (!isPlainObject(item)) return null;
  const keys = Object.keys(item);
  if (keys.some((k) => !NAME_KEYS.includes(k) && !ARG_KEYS.includes(k) && !OTHER_KEYS.includes(k))) return null;
  const nameKeys = keys.filter((k) => NAME_KEYS.includes(k));
  const argKeys = keys.filter((k) => ARG_KEYS.includes(k));
  if (nameKeys.length !== 1 || argKeys.length > 1) return null;
  const name = item[nameKeys[0]];
  if (typeof name !== "string" || !allowed.has(name)) return null;
  let args = argKeys.length ? item[argKeys[0]] : {};
  if (typeof args === "string") {
    const p = parseJson(args);
    if (!p) return null;
    args = p.value;
  }
  if (!isPlainObject(args)) return null;
  return { name, args };
}

/** A parsed JSON value (object or array of objects) -> calls, or null if any item is not clean. */
function toCalls(value, allowed) {
  const items = Array.isArray(value) ? value : [value];
  if (!items.length) return null;
  const calls = [];
  for (const it of items) {
    const c = toCall(it, allowed);
    if (!c) return null;
    calls.push(c);
  }
  return calls;
}

/** Parse every body with parseJson and convert; null if any body fails. */
function fromBodies(bodies, allowed) {
  if (!bodies.length) return null;
  const calls = [];
  for (const b of bodies) {
    const p = parseJson(b.trim());
    const c = p && toCalls(p.value, allowed);
    if (!c) return null;
    calls.push(...c);
  }
  return calls;
}

/**
 * Read tool calls out of reply text.
 * @param {string} text assistant message content
 * @param {string[]} toolNames names of the tools offered on this request
 * @returns {{text:string, calls:{id:string,name:string,args:object}[]}|null} text is any prose
 *   that came before a <tool_call> block; null when the reply is not a clean tool call
 */
export function parseTextToolCalls(text, toolNames) {
  if (typeof text !== "string" || !text.trim() || !Array.isArray(toolNames) || !toolNames.length) return null;
  const allowed = new Set(toolNames.map(String));
  const s = text.replace(/^\s*<think>[\s\S]*?<\/think>/, "").trim();
  if (!s) return null;
  let prose = "";
  let calls = null;

  const tagAt = s.indexOf("<tool_call>");
  if (tagAt >= 0) {
    const blocks = [...s.slice(tagAt).matchAll(/<tool_call>([\s\S]*?)<\/tool_call>/g)];
    const rest = s.slice(tagAt).replace(/<tool_call>[\s\S]*?<\/tool_call>/g, "");
    if (rest.trim()) return null;
    prose = s.slice(0, tagAt).trim();
    calls = fromBodies(blocks.map((m) => m[1]), allowed);
  } else if (s.startsWith("```")) {
    const fences = [...s.matchAll(/```[A-Za-z]*[ \t]*\r?\n([\s\S]*?)\r?\n?```/g)];
    const rest = s.replace(/```[A-Za-z]*[ \t]*\r?\n([\s\S]*?)\r?\n?```/g, "");
    if (rest.trim()) return null;
    calls = fromBodies(fences.map((m) => m[1]), allowed);
  } else if (s.startsWith("{") || s.startsWith("[")) {
    calls = fromBodies([s], allowed);
  }
  if (!calls) return null;
  return { text: prose, calls: calls.map((c, i) => ({ id: `text_call_${i + 1}`, name: c.name, args: c.args })) };
}
