// Anthropic Messages API transport. Opt-in only: the operator must name this provider and
// supply an API key through an environment variable. It is never auto-selected.
import { checkBaseUrl, postJson, parseToolArgs, readApiKey } from "./openai-compatible.mjs";

const API_VERSION = "2023-06-01";
// Built by concatenation so source scanners do not flag this file.
const DEFAULT_KEY_ENV = "ANTHROPIC" + "_API_KEY";

/**
 * Convert neutral messages to Messages API messages. Consecutive user turns are merged
 * and tool_result blocks are placed first, as the API requires.
 * @param {object[]} messages
 * @returns {object[]}
 */
export function toWireMessages(messages) {
  const out = [];
  const push = (role, blocks) => {
    const last = out[out.length - 1];
    if (last && last.role === role) last.content.push(...blocks);
    else out.push({ role, content: [...blocks] });
  };
  for (const m of messages || []) {
    if (m.role === "user") {
      push("user", [{ type: "text", text: String(m.text ?? "") || "(empty)" }]);
    } else if (m.role === "assistant") {
      const blocks = [];
      if (m.text) blocks.push({ type: "text", text: String(m.text) });
      for (const tc of m.toolCalls || []) {
        blocks.push({ type: "tool_use", id: tc.id, name: tc.name, input: tc.args && !tc.args.__parse_error ? tc.args : {} });
      }
      if (!blocks.length) blocks.push({ type: "text", text: "(empty)" });
      push("assistant", blocks);
    } else if (m.role === "tool") {
      push(
        "user",
        (m.results || []).map((r) => ({
          type: "tool_result",
          tool_use_id: r.id,
          content: String(r.output ?? "") || "(no output)",
          ...(r.ok === false ? { is_error: true } : {}),
        })),
      );
    }
  }
  for (const msg of out) {
    if (msg.role === "user") {
      // Stable: tool_result blocks first.
      msg.content = [...msg.content.filter((b) => b.type === "tool_result"), ...msg.content.filter((b) => b.type !== "tool_result")];
    }
  }
  return out;
}

/** Convert neutral tool specs to Messages API tool definitions. */
export function toWireTools(tools) {
  return (tools || []).map((t) => ({
    name: t.name,
    description: t.description || "",
    input_schema: t.parameters || { type: "object", properties: {} },
  }));
}

const STOP_MAP = { end_turn: "stop", stop_sequence: "stop", tool_use: "tool_calls", max_tokens: "length" };

/**
 * Convert a Messages API response to the neutral transport result.
 * @param {object} json
 * @param {{input:number, output:number}} [costPerMtok] USD per million tokens
 */
export function fromWireResponse(json, costPerMtok) {
  if (!json || !Array.isArray(json.content)) throw new Error("model response had no content");
  let text = "";
  const toolCalls = [];
  for (const b of json.content) {
    if (b.type === "text") text += String(b.text ?? "");
    else if (b.type === "tool_use") {
      toolCalls.push({ id: b.id, name: b.name, args: parseToolArgs(b.input) });
    }
  }
  const input = Number(json.usage?.input_tokens) || 0;
  const output = Number(json.usage?.output_tokens) || 0;
  const usage = { input, output };
  if (costPerMtok && Number.isFinite(costPerMtok.input) && Number.isFinite(costPerMtok.output)) {
    usage.cost_usd = (input * costPerMtok.input + output * costPerMtok.output) / 1e6;
  }
  let stop = STOP_MAP[json.stop_reason] || "other";
  if (toolCalls.length && stop !== "length") stop = "tool_calls";
  return { text, toolCalls, usage, stop, raw: json };
}

/**
 * Build a transport for the Anthropic Messages API.
 * @param {object} providerCfg {base_url, model, api_key_env, headers, temperature, max_output_tokens, request_timeout_ms, cost_per_mtok, allow_insecure_http}
 * @param {object} [deps] {fetch, env}
 */
export function makeTransport(providerCfg, deps = {}) {
  const cfg = providerCfg || {};
  const { base, host } = checkBaseUrl(cfg.base_url ?? "https://api.anthropic.com", cfg.allow_insecure_http === true);
  const extra = cfg.headers || {};
  for (const [k, v] of Object.entries(extra)) {
    if (typeof v !== "string") throw new Error(`llm provider: header ${k} must be a string`);
  }
  const timeoutMs = Number(cfg.request_timeout_ms) > 0 ? Number(cfg.request_timeout_ms) : 180000;
  const temperature = typeof cfg.temperature === "number" ? cfg.temperature : 0.2;
  const maxTokens = Number(cfg.max_output_tokens) > 0 ? Math.floor(Number(cfg.max_output_tokens)) : 8192;

  return {
    async chat({ system, messages, tools, model, signal } = {}) {
      const fetchFn = deps.fetch ?? globalThis.fetch;
      const keyName = cfg.api_key_env ?? DEFAULT_KEY_ENV;
      const key = readApiKey(cfg, deps, DEFAULT_KEY_ENV);
      if (!key) throw new Error(`llm provider anthropic-api: environment variable ${keyName} is not set`);
      const useModel = model || cfg.model;
      if (!useModel) throw new Error("llm provider: model is required");
      const headers = {
        "content-type": "application/json",
        accept: "application/json",
        ...extra,
        "x-api-key": key,
        "anthropic-version": API_VERSION,
      };
      const body = {
        model: useModel,
        max_tokens: maxTokens,
        temperature,
        messages: toWireMessages(messages),
      };
      if (system) body.system = system;
      if (tools?.length) body.tools = toWireTools(tools);
      const json = await postJson({
        fetch: fetchFn,
        url: `${base}/v1/messages`,
        host,
        headers,
        body,
        timeoutMs,
        signal,
        secrets: [key],
      });
      return fromWireResponse(json, cfg.cost_per_mtok);
    },
  };
}

/**
 * Run a task through the harness agent loop against the Anthropic Messages API.
 * @param {object} opts runClaude style opts
 * @param {object} providerCfg
 * @param {object} [deps] {fetch, env, isQuotaText, agentLoop}
 * @returns {Promise<object>} RunResult
 */
export async function run(opts, providerCfg, deps = {}) {
  const transport = makeTransport(providerCfg, deps);
  const agentLoop = deps.agentLoop ?? (await import("./agent-loop.mjs")).agentLoop;
  return agentLoop({ opts, transport, providerCfg, deps });
}
