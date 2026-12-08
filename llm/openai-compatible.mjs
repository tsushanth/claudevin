// OpenAI Chat Completions transport (OpenRouter, OpenAI, Ollama, vLLM, LM Studio, llama.cpp server).
// Zero dependencies. The API key is read from the environment at call time and is never
// written into an error message, a result or a log line.
import { parseTextToolCalls } from "./text-tool-calls.mjs";

/** Hosts that may be reached over plain http without `allow_insecure_http`. */
function isLocalHost(hostname) {
  const h = hostname.toLowerCase();
  return h === "localhost" || h === "127.0.0.1" || h === "[::1]" || h === "::1" || h.endsWith(".local");
}

/**
 * Validate and normalise a base URL. Throws on a bad URL, on credentials inside the URL,
 * and on plain http to a non-local host unless `allowInsecureHttp` is true.
 * @param {string} baseUrl
 * @param {boolean} [allowInsecureHttp]
 * @returns {{base:string, host:string}} base has no trailing slash
 */
export function checkBaseUrl(baseUrl, allowInsecureHttp = false) {
  if (typeof baseUrl !== "string" || !baseUrl.trim()) throw new Error("llm provider: base_url is required");
  let u;
  try {
    u = new URL(baseUrl.trim());
  } catch {
    throw new Error("llm provider: base_url is not a valid URL");
  }
  if (u.username || u.password) throw new Error("llm provider: base_url must not contain credentials");
  if (u.protocol === "http:") {
    if (!allowInsecureHttp && !isLocalHost(u.hostname)) {
      throw new Error(
        `llm provider: refusing plain http to ${u.hostname}; use https or set allow_insecure_http: true`,
      );
    }
  } else if (u.protocol !== "https:") {
    throw new Error(`llm provider: unsupported protocol ${u.protocol}`);
  }
  u.hash = "";
  u.search = "";
  return { base: u.toString().replace(/\/+$/, ""), host: u.hostname.toLowerCase() };
}

/**
 * Remove secrets from text that may end up in an error message.
 * @param {string} text
 * @param {string[]} [secrets] exact values to blank out
 * @returns {string}
 */
export function redact(text, secrets = []) {
  let out = String(text ?? "");
  for (const s of secrets) {
    if (typeof s === "string" && s.length >= 4) out = out.split(s).join("[redacted]");
  }
  return out.replace(/\bBearer\s+[A-Za-z0-9._~+\/=-]{6,}/gi, "Bearer [redacted]");
}

const QUOTA_BODY = /rate[ _-]?limit|quota|insufficient[ _]?(?:credits?|funds|balance|quota)|out of credits?|credit balance|billing/i;

/**
 * Should an HTTP failure be treated as a quota / rate limit pause?
 * @param {number} status
 * @param {string} body
 * @returns {boolean}
 */
export function isQuotaFailure(status, body) {
  if (status === 429) return true;
  if (status === 402) return /credit|balance|quota|billing|insufficient|payment|limit/i.test(body || "");
  return QUOTA_BODY.test(body || "");
}

/** Pull a short human message out of an error body (JSON or text). */
function errorSummary(bodyText) {
  const t = String(bodyText || "").trim();
  try {
    const j = JSON.parse(t);
    const e = j?.error ?? j;
    const msg = typeof e === "string" ? e : (e?.message ?? j?.message ?? j?.detail);
    if (typeof msg === "string" && msg) return msg;
  } catch {
    // not JSON
  }
  return t;
}

/**
 * Build the Error thrown for a failed HTTP call. Never contains secrets.
 * @param {number} status
 * @param {string} bodyText
 * @param {string} host
 * @param {string[]} secrets
 */
export function httpError(status, bodyText, host, secrets) {
  const msg = redact(errorSummary(bodyText), secrets).replace(/\s+/g, " ").slice(0, 500);
  const err = new Error(`HTTP ${status} from ${host}: ${msg}`);
  err.status = status;
  err.quota = isQuotaFailure(status, bodyText);
  return err;
}

/**
 * POST JSON with a timeout. Throws a redacted Error on network failure, timeout and non-2xx.
 * @param {{fetch:Function, url:string, host:string, headers:Record<string,string>, body:object, timeoutMs:number, signal?:AbortSignal, secrets?:string[]}} a
 * @returns {Promise<object>} parsed JSON body
 */
export async function postJson({ fetch, url, host, headers, body, timeoutMs, signal, secrets = [] }) {
  const ctrl = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    ctrl.abort();
  }, timeoutMs);
  const onAbort = () => ctrl.abort();
  if (signal) {
    if (signal.aborted) ctrl.abort();
    else signal.addEventListener("abort", onAbort, { once: true });
  }
  let status;
  let text;
  try {
    const res = await fetch(url, { method: "POST", headers, body: JSON.stringify(body), signal: ctrl.signal });
    status = res.status;
    text = await res.text();
  } catch (e) {
    if (timedOut) {
      const err = new Error(`request to ${host} timed out after ${timeoutMs} ms`);
      err.timedOut = true;
      throw err;
    }
    if (signal?.aborted) throw new Error(`request to ${host} aborted`);
    throw new Error(`network error calling ${host}: ${redact(e?.cause?.code || e?.message || e, secrets).slice(0, 300)}`);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener?.("abort", onAbort);
  }
  if (status < 200 || status >= 300) throw httpError(status, text, host, secrets);
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`invalid JSON from ${host}: ${redact(text, secrets).slice(0, 200)}`);
  }
}

/**
 * Parse tool call arguments. Models sometimes send an object, sometimes invalid JSON.
 * @param {unknown} raw
 * @returns {object}
 */
export function parseToolArgs(raw) {
  if (raw && typeof raw === "object" && !Array.isArray(raw)) return raw;
  if (raw === undefined || raw === null || (typeof raw === "string" && !raw.trim())) return {};
  if (typeof raw !== "string") return { __parse_error: "tool arguments must be a JSON object" };
  try {
    const v = JSON.parse(raw);
    if (v && typeof v === "object" && !Array.isArray(v)) return v;
    return { __parse_error: "tool arguments must be a JSON object" };
  } catch (e) {
    return { __parse_error: String(e?.message || e) };
  }
}

/**
 * Resolve the API key from the env var named in the config. Returns "" when unset.
 * @param {object} cfg
 * @param {object} deps {env}
 * @param {string} [defaultName] env var name used when cfg.api_key_env is absent
 * @returns {string}
 */
export function readApiKey(cfg, deps, defaultName) {
  const name = cfg.api_key_env ?? defaultName;
  if (!name) return "";
  const env = deps.env ?? process.env;
  const v = env[name];
  return typeof v === "string" ? v.trim() : "";
}

/**
 * Convert neutral messages to Chat Completions messages.
 * @param {string|undefined} system
 * @param {object[]} messages neutral messages
 * @returns {object[]}
 */
export function toWireMessages(system, messages) {
  const out = [];
  if (system) out.push({ role: "system", content: system });
  for (const m of messages || []) {
    if (m.role === "user") {
      out.push({ role: "user", content: String(m.text ?? "") });
    } else if (m.role === "assistant") {
      const wire = { role: "assistant", content: m.text ? String(m.text) : null };
      if (m.toolCalls?.length) {
        wire.tool_calls = m.toolCalls.map((tc) => ({
          id: tc.id,
          type: "function",
          function: {
            name: tc.name,
            arguments: tc.args && !tc.args.__parse_error ? JSON.stringify(tc.args) : "{}",
          },
        }));
      }
      out.push(wire);
    } else if (m.role === "tool") {
      for (const r of m.results || []) {
        const output = String(r.output ?? "");
        out.push({
          role: "tool",
          tool_call_id: r.id,
          content: r.ok === false && !/^error/i.test(output) ? `ERROR: ${output}` : output,
        });
      }
    }
  }
  return out;
}

/** Convert neutral tool specs to Chat Completions tool definitions. */
export function toWireTools(tools) {
  return (tools || []).map((t) => ({
    type: "function",
    function: { name: t.name, description: t.description || "", parameters: t.parameters || { type: "object", properties: {} } },
  }));
}

function contentText(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content.map((p) => (typeof p === "string" ? p : p?.type === "text" || p?.text ? String(p.text ?? "") : "")).join("");
  }
  return "";
}

const STOP_MAP = { stop: "stop", tool_calls: "tool_calls", function_call: "tool_calls", length: "length" };

/**
 * Convert a Chat Completions response body to the neutral transport result.
 * @param {object} json
 * @returns {{text:string, toolCalls:{id:string,name:string,args:object}[], usage:{input:number,output:number,cost_usd?:number}, stop:string, raw:object}}
 */
export function fromWireResponse(json) {
  const choice = json?.choices?.[0];
  if (!choice) throw new Error("model response had no choices");
  const msg = choice.message || {};
  const toolCalls = (msg.tool_calls || []).map((tc, i) => ({
    id: tc.id || `call_${i}`,
    name: tc.function?.name || tc.name || "",
    args: parseToolArgs(tc.function?.arguments ?? tc.arguments),
  }));
  const u = json.usage || {};
  const usage = { input: Number(u.prompt_tokens) || 0, output: Number(u.completion_tokens) || 0 };
  if (typeof u.cost === "number" && Number.isFinite(u.cost)) usage.cost_usd = u.cost;
  let stop = STOP_MAP[choice.finish_reason] || "other";
  if (toolCalls.length && stop !== "length") stop = "tool_calls";
  return { text: contentText(msg.content), toolCalls, usage, stop, raw: json };
}

/**
 * Build a transport for an OpenAI compatible server.
 * @param {object} providerCfg {base_url, model, api_key_env, headers, temperature, max_output_tokens, request_timeout_ms, allow_insecure_http, openrouter, text_tool_calls}
 * @param {object} [deps] {fetch, env}
 */
export function makeTransport(providerCfg, deps = {}) {
  const cfg = providerCfg || {};
  const { base, host } = checkBaseUrl(cfg.base_url, cfg.allow_insecure_http === true);
  const isOpenRouter = host === "openrouter.ai" || host.endsWith(".openrouter.ai");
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
      const key = readApiKey(cfg, deps);
      const useModel = model || cfg.model;
      if (!useModel) throw new Error("llm provider: model is required");
      const headers = { "content-type": "application/json", accept: "application/json", ...extra };
      if (key) headers.authorization = `Bearer ${key}`;
      if (isOpenRouter) {
        if (cfg.openrouter?.http_referer) headers["HTTP-Referer"] = String(cfg.openrouter.http_referer);
        if (cfg.openrouter?.title) headers["X-Title"] = String(cfg.openrouter.title);
      }
      const body = {
        model: useModel,
        messages: toWireMessages(system, messages),
        temperature,
        max_tokens: maxTokens,
        stream: false,
      };
      if (tools?.length) body.tools = toWireTools(tools);
      if (isOpenRouter) {
        body.usage = { include: true };
        if (Array.isArray(cfg.openrouter?.provider_order) && cfg.openrouter.provider_order.length) {
          body.provider = { order: cfg.openrouter.provider_order };
        }
      }
      const json = await postJson({
        fetch: fetchFn,
        url: `${base}/chat/completions`,
        host,
        headers,
        body,
        timeoutMs,
        signal,
        secrets: [key],
      });
      // Some gateways answer 200 with an error object and no choices.
      if (json?.error && !json.choices?.length) {
        const e = typeof json.error === "object" ? json.error : { message: String(json.error) };
        const status = Number(e.code) >= 400 ? Number(e.code) : 502;
        throw httpError(status, JSON.stringify({ error: { message: e.message || "upstream error" } }), host, [key]);
      }
      const out = fromWireResponse(json);
      // Opt-in: a reply with no structured tool call whose whole text is a clean call to an offered tool.
      if (cfg.text_tool_calls === true && !out.toolCalls.length && out.stop !== "length" && tools?.length) {
        const t = parseTextToolCalls(out.text, tools.map((x) => x.name));
        if (t) return { ...out, text: t.text, toolCalls: t.calls, stop: "tool_calls", textToolCalls: true };
      }
      return out;
    },
  };
}

/**
 * Run a task through the harness agent loop against an OpenAI compatible server.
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
