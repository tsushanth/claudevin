// Provider for external agent CLIs (aider, codex, opencode, goose, anything with a command line).
//
// SAFETY: this provider gives the harness NO control over which tools the external agent uses.
// The harness cannot restrict its file access, shell commands or network use. Safety rests only
// on the harness gates that run AFTER the run: deny_paths, the secret scan, the diff size cap and
// draft-PR-only. Read-only roles (review, lesson, wiki, plan) are refused unless
// providerCfg.allow_readonly_roles is true, because an external CLI cannot be made read-only.
//
// The child gets the scrubbed base environment (PATH, HOME, ...) plus ONLY the variables named in
// providerCfg.pass_env. No GitHub token is ever forwarded.
import { run as realRun, scrubbedEnv } from "../lib/exec.mjs";
import { isQuotaText, parseQuotaReset } from "../lib/guard.mjs";

/** Roles that must not modify the working tree. */
export const READONLY_ROLES = ["review", "lesson", "wiki", "plan", "research"];

const TAIL_BYTES = 4096;
const STDERR_CHARS = 2000;
const NEVER_FORWARD = /^(GH_TOKEN|GITHUB_TOKEN|GH_ENTERPRISE_TOKEN|GITHUB_PAT)$/i;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * Substitute {prompt}, {model} and {max_turns} in one argument. Pure; uses a replacer
 * function so "$" sequences in the prompt are never interpreted.
 * @param {string} arg
 * @param {{prompt:string, model:string, maxTurns:number}} vars
 * @returns {string}
 */
export function substituteArg(arg, vars) {
  const s = String(arg);
  if (s === "{prompt}" && vars.prompt.startsWith("-")) return ` ${vars.prompt}`; // never read as an option
  return s.replace(/\{(prompt|model|max_turns)\}/g, (_, k) => (k === "prompt" ? vars.prompt : k === "model" ? vars.model : String(vars.maxTurns)));
}

function tail(text, bytes) {
  const b = Buffer.from(String(text || ""), "utf8");
  return b.length <= bytes ? b.toString("utf8") : b.subarray(b.length - bytes).toString("utf8");
}

function failure(subtype, message) {
  return {
    ok: false,
    text: message,
    costUsd: 0,
    turns: 0,
    sessionId: null,
    quota: false,
    subtype,
    timedOut: false,
    code: 2,
    stderr: message,
    raw: null,
  };
}

/**
 * Run an external agent CLI in opts.cwd.
 * @param {object} opts runClaude style opts (prompt, systemAppend, model, maxTurns, cwd, timeoutMs, role)
 * @param {object} providerCfg {command, args, prompt_via, pass_env, timeout_ms, model, allow_readonly_roles}
 * @param {object} [deps] {run, env, isQuotaText}
 * @returns {Promise<object>} RunResult (costUsd 0, turns 0, sessionId null, raw null)
 */
export async function run(opts, providerCfg, deps = {}) {
  const cfg = providerCfg || {};
  if (typeof cfg.command !== "string" || !cfg.command.trim()) {
    return failure("config_error", "llm provider command: `command` is required");
  }
  const args = Array.isArray(cfg.args) ? cfg.args.map(String) : [];
  if (opts.role && READONLY_ROLES.includes(opts.role) && cfg.allow_readonly_roles !== true) {
    return failure(
      "readonly_role_refused",
      `llm provider command cannot run the read-only role "${opts.role}": the harness cannot make an external CLI read-only. ` +
        "Use another provider for this role (llm.roles." + opts.role + ") or set allow_readonly_roles: true on the command provider.",
    );
  }
  if (typeof opts.prompt !== "string" || !opts.prompt.trim()) return failure("config_error", "llm provider command: prompt is required");

  const passEnv = Array.isArray(cfg.pass_env) ? cfg.pass_env.map(String) : [];
  for (const n of passEnv) {
    if (!ENV_NAME.test(n)) return failure("config_error", `llm provider command: invalid pass_env name ${JSON.stringify(n)}`);
    if (NEVER_FORWARD.test(n)) return failure("config_error", `llm provider command: pass_env may not include ${n}`);
  }

  const model = opts.model ?? cfg.model ?? "";
  if (!model && args.some((a) => a.includes("{model}"))) {
    return failure("config_error", "llm provider command: args use {model} but no model is configured");
  }
  // External CLIs have no separate system prompt, so the harness instructions go in front.
  const prompt = opts.systemAppend ? `${opts.systemAppend}\n\n${opts.prompt}` : opts.prompt;
  const vars = { prompt, model, maxTurns: Math.max(1, Math.floor(opts.maxTurns || 40)) };
  const argv = args.map((a) => substituteArg(a, vars));
  const via = cfg.prompt_via ?? (args.some((a) => a.includes("{prompt}")) ? "arg" : "stdin");
  if (via !== "arg" && via !== "stdin") return failure("config_error", 'llm provider command: prompt_via must be "arg" or "stdin"');

  const source = deps.env ?? process.env;
  const extra = {};
  const secretValues = [];
  for (const n of passEnv) {
    const v = source[n];
    if (typeof v === "string" && v !== "") {
      extra[n] = v;
      if (v.length >= 8) secretValues.push(v);
    }
  }
  const env = scrubbedEnv(extra);

  const limits = [opts.timeoutMs, cfg.timeout_ms].map(Number).filter((n) => n > 0);
  const timeoutMs = limits.length ? Math.min(...limits) : undefined;

  const doRun = deps.run || realRun;
  const quotaCheck = deps.isQuotaText || isQuotaText;
  const res = await doRun(cfg.command, argv, {
    cwd: opts.cwd,
    env,
    timeoutMs,
    ...(via === "stdin" ? { input: prompt } : {}),
  });

  const clean = (s) => {
    let t = String(s || "");
    for (const v of secretValues) t = t.split(v).join("[redacted]");
    return t;
  };
  const stdout = clean(tail(res.stdout, TAIL_BYTES));
  const stderr = clean(res.stderr).slice(-STDERR_CHARS);
  const ok = res.code === 0 && !res.timedOut;
  const quota = !ok && Boolean(quotaCheck(`${stdout}\n${stderr}`));
  return {
    ok,
    text: stdout.trim(),
    costUsd: 0,
    turns: 0,
    sessionId: null,
    quota,
    quotaResetAt: quota ? parseQuotaReset(`${stdout}\n${stderr}`) : null,
    subtype: ok ? "success" : res.timedOut ? "timeout" : "error",
    timedOut: Boolean(res.timedOut),
    code: res.code,
    stderr,
    raw: null,
  };
}
