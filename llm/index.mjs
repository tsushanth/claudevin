// Model backend router. Every part of the harness that needs a model (worker, reviewer,
// lessons, wiki, planner) calls `runLLM(opts, deps)`, which has the same inputs and result
// shape as worker/claude-runner.mjs `runClaude`. The `llm` block of the config decides which
// provider answers, optionally per role. Default: Claude Code on your own plan, no API key.
//
//   "llm": { "provider": "claude-code" }                       (default)
//   "llm": { "provider": "openai-compatible", "base_url": "https://openrouter.ai/api/v1",
//            "api_key_env": "OPENROUTER_API_KEY", "model": "anthropic/claude-sonnet-4.5",
//            "roles": { "review": { "model": "meta-llama/llama-3.3-70b-instruct" } } }
//
// See docs/PROVIDERS.md.
import { spawnSync } from "node:child_process";

export const ROLES = ["implement", "review", "lesson", "wiki", "plan", "research"];
export const DEFAULT_PROVIDER = "claude-code";

/**
 * The research role (factory ideas scout) reads the web and the repo and writes nothing.
 * runLLM forces these lists whatever the caller passes: callers may only narrow the allow list.
 * Web tools exist only for the claude-code provider; every other provider gets none.
 */
export const RESEARCH_ALLOWED_TOOLS = ["Read", "Glob", "Grep", "WebSearch", "WebFetch"];
export const RESEARCH_DISALLOWED_TOOLS = ["Edit", "Write", "Bash"];
const WEB_TOOLS = ["WebSearch", "WebFetch"];

const LOADERS = {
  "claude-code": () => import("./claude-code.mjs"),
  "openai-compatible": () => import("./openai-compatible.mjs"),
  "anthropic-api": () => import("./anthropic-api.mjs"),
  command: () => import("./command.mjs"),
};

export const PROVIDER_NAMES = Object.keys(LOADERS);

/**
 * Pick the provider block for a role. A role block without `provider` is merged over the
 * default block (change only the model, say); a role block with a different provider stands alone.
 * @param {object} [config] loaded config (uses config.llm)
 * @param {string} [role]
 * @returns {object} provider config with `provider` set
 */
export function resolveProvider(config, role = "implement") {
  const llm = config?.llm && typeof config.llm === "object" ? config.llm : {};
  const { roles, ...base } = llm;
  base.provider = base.provider || DEFAULT_PROVIDER;
  const r = roles && typeof roles === "object" ? roles[role] : null;
  if (!r || typeof r !== "object") return base;
  if (!r.provider || r.provider === base.provider) return { ...base, ...r, provider: base.provider };
  return { ...r };
}

/**
 * Run the model for one task.
 * @param {object} opts runClaude opts, plus `role` (implement|review|lesson|wiki|plan|research)
 * @param {object} [deps] {config, providers (test override), run, fetch, env, claudeBin, ...}
 * @returns {Promise<object>} runClaude result shape
 */
export async function runLLM(opts, deps = {}) {
  const config = deps.config ?? {};
  const role = opts?.role || "implement";
  const cfg = resolveProvider(config, role);
  const name = cfg.provider;
  const load = deps.providers?.[name] || LOADERS[name];
  if (!load) throw new Error(`unknown llm provider ${JSON.stringify(name)} (use one of: ${PROVIDER_NAMES.join(", ")})`);
  const mod = typeof load === "function" ? await load() : load;
  if (typeof mod.run !== "function") throw new Error(`llm provider ${name} has no run()`);
  let o = { ...opts, role };
  if (role === "research") o = hardenResearch(o, name === "claude-code");
  let d = deps;
  if (name !== "claude-code") {
    // A model alias meant for Claude Code ("sonnet") means nothing to another provider.
    o.model = cfg.model || undefined;
    // deps.env = extras the caller wants tools to see (e.g. ANDROID_HOME). The provider key lookup
    // gets the full environment plus the Keychain, but tools only ever get the extras.
    d = { ...deps, toolEnv: deps.env || {}, env: withKeychainSecrets(cfg, { ...process.env, ...(deps.env || {}) }, deps.keychainGet) };
  }
  return mod.run(o, cfg, d);
}

/**
 * Force the research tool lists: only read tools (plus web tools when `web` and the caller asked
 * for them with `allowWeb: true`), and Edit/Write/Bash/NotebookEdit always denied. Pure.
 * @param {object} opts
 * @param {boolean} web true when the provider has web tools (claude-code)
 * @returns {object} new opts with allowedTools, disallowedTools, allowWeb set
 */
export function hardenResearch(opts, web) {
  const useWeb = Boolean(web && opts.allowWeb === true);
  const asked = Array.isArray(opts.allowedTools) ? opts.allowedTools : RESEARCH_ALLOWED_TOOLS;
  const allowed = [...new Set(asked.map(String))].filter((t) => RESEARCH_ALLOWED_TOOLS.includes(t) && (useWeb || !WEB_TOOLS.includes(t)));
  const denied = [...new Set([...(opts.disallowedTools || []).map(String), ...RESEARCH_DISALLOWED_TOOLS, "NotebookEdit"])].filter(
    (t) => !(useWeb && WEB_TOOLS.includes(t)),
  );
  return { ...opts, allowedTools: allowed, disallowedTools: denied, allowWeb: useWeb };
}

/** Read one generic password from the macOS Keychain. Returns null if absent or not on macOS. */
export function keychainGet(service) {
  if (process.platform !== "darwin") return null;
  const r = spawnSync("security", ["find-generic-password", "-w", "-s", String(service)], { encoding: "utf8", timeout: 10_000 });
  return r.status === 0 ? r.stdout.replace(/\n$/, "") || null : null;
}

/**
 * Fill environment variables from the Keychain for names the provider block lists in
 * `secrets_from_keychain: { "ENV_NAME": "keychain-service" }`. Existing env values win.
 * The values go only into the env object handed to the provider (never to the model, never logged).
 */
export function withKeychainSecrets(cfg, env, get = keychainGet) {
  const map = cfg.secrets_from_keychain;
  if (!map || typeof map !== "object") return env;
  const out = { ...env };
  for (const [name, service] of Object.entries(map)) {
    if (out[name]) continue;
    const v = get(service);
    if (v) out[name] = v;
  }
  return out;
}

/**
 * A function with the runClaude signature `(opts, callDeps) => result` bound to a config.
 * Use it as the default `runClaude` dependency.
 * @param {object} config
 * @param {object} [base] extra deps (run, claudeBin, fetch, env)
 */
export function makeRunner(config, base = {}) {
  return (opts, callDeps = {}) => runLLM(opts, { ...base, ...callDeps, config });
}

/**
 * Validate the llm block. Returns problems as strings (empty = fine). Pure, no network.
 * @param {object} llm
 * @returns {string[]}
 */
export function validateLlmConfig(llm) {
  const problems = [];
  if (llm == null) return problems;
  if (typeof llm !== "object" || Array.isArray(llm)) return ["llm must be an object"];
  const check = (cfg, where) => {
    const p = cfg.provider || DEFAULT_PROVIDER;
    if (!PROVIDER_NAMES.includes(p)) problems.push(`${where}.provider "${p}" is not one of ${PROVIDER_NAMES.join(", ")}`);
    if (p === "openai-compatible") {
      if (!cfg.base_url) problems.push(`${where}.base_url is required for openai-compatible`);
      if (!cfg.model) problems.push(`${where}.model is required for openai-compatible`);
    }
    if (p === "anthropic-api" && !cfg.model) problems.push(`${where}.model is required for anthropic-api`);
    if (p === "command" && !cfg.command) problems.push(`${where}.command is required for command`);
    if (cfg.text_tool_calls !== undefined && typeof cfg.text_tool_calls !== "boolean") problems.push(`${where}.text_tool_calls must be true or false`);
    if (cfg.secrets_from_keychain !== undefined) {
      const m = cfg.secrets_from_keychain;
      if (!m || typeof m !== "object" || Object.values(m).some((v) => typeof v !== "string" || !v)) {
        problems.push(`${where}.secrets_from_keychain must map ENV_NAME to a keychain service name`);
      }
    }
    for (const k of Object.keys(cfg)) {
      if (/^(api_?key|token|secret|password)$/i.test(k)) problems.push(`${where}.${k}: never put a key in the config, use api_key_env to name an environment variable`);
    }
  };
  check(llm, "llm");
  for (const [role, r] of Object.entries(llm.roles || {})) {
    if (!ROLES.includes(role)) problems.push(`llm.roles.${role} is not a known role (${ROLES.join(", ")})`);
    else if (r && typeof r === "object") check({ ...(r.provider ? {} : llm), ...r }, `llm.roles.${role}`);
  }
  return problems;
}

/**
 * Default runner for modules that are not handed one: reads the config on first use.
 * @param {object} [deps] {config?}
 * @returns {Promise<Function>} runClaude-compatible function
 */
export async function defaultRunner(deps = {}) {
  let config = deps.config;
  if (!config) {
    try {
      config = (await import("../lib/config.mjs")).loadConfig();
    } catch {
      config = {};
    }
  }
  return makeRunner(config);
}
