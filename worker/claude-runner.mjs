// Runs the Claude Code CLI headless (`claude -p`) in a working directory.
// The model process gets a scrubbed environment: no GH_TOKEN, GITHUB_TOKEN or ANTHROPIC_* variables.
import { run as realRun, scrubbedEnv } from "../lib/exec.mjs";
import { isQuotaText, parseQuotaReset } from "../lib/guard.mjs";

/** Always-allowed built-in tools. Bash is only added through the repo allowlist. */
export const BASE_ALLOWED_TOOLS = ["Read", "Edit", "Write", "Glob", "Grep"];

/** Commands and tools the model may never use, whatever the repo config says. */
export const BASE_DISALLOWED_TOOLS = [
  "Bash(git push:*)",
  "Bash(git remote:*)",
  "Bash(gh:*)",
  "Bash(curl:*)",
  "Bash(wget:*)",
  "Bash(ssh:*)",
  "Bash(scp:*)",
  "Bash(rm -rf:*)",
  "WebFetch",
  "WebSearch",
];

const WEB_TOOLS = ["WebFetch", "WebSearch"];

/** Secret locations the model may not read or edit (paths relative to the home directory). */
export const SECRET_HOME_PATHS = [
  "~/.ssh", "~/.aws", "~/.config/gh", "~/.claude", "~/.netrc", "~/.gnupg", "~/.mcp.json",
  "~/.config/gcloud", "~/.docker", "~/.kube", "~/.fly", "~/.npmrc", "~/.git-hooks", "~/.ops-harness",
  "~/.gradle/gradle.properties", "~/Documents/apple_dev", "~/private_keys", "~/Library/Keychains",
];

/**
 * Read and edit deny rules for secret locations.
 * @returns {string[]}
 */
export function secretToolRules() {
  const rules = [];
  for (const p of SECRET_HOME_PATHS) {
    const glob = /\.(json|properties)$|\.(netrc|npmrc)$/.test(p) ? p : `${p}/**`;
    rules.push(`Read(${glob})`, `Edit(${glob})`);
  }
  rules.push("Read(**/.env*)", "Edit(**/.env*)", "Edit(**/.git/**)");
  return rules;
}

/**
 * Tool deny list: the fixed base list, the secret path rules, plus any extras.
 * @param {string[]} [extra]
 * @returns {string[]}
 */
export function defaultDisallowedTools(extra = []) {
  return [...new Set([...BASE_DISALLOWED_TOOLS, ...secretToolRules(), ...extra])];
}

/**
 * Tool allow list: file tools plus `Bash(<cmd>:*)` for each allowed_bash entry.
 * @param {string[]} [allowedBash] entries from the repo config, e.g. "npm test"
 * @returns {string[]}
 */
export function defaultAllowedTools(allowedBash = []) {
  const bash = allowedBash
    .map((c) => String(c).trim())
    .filter((c) => c && !c.includes(",") && !c.includes(")") && !c.includes("("))
    .map((c) => `Bash(${c}:*)`);
  return [...BASE_ALLOWED_TOOLS, ...bash];
}

/**
 * Build the argument vector for `claude`. Pure function.
 * Tool lists are passed as one comma separated argument each, because the CLI
 * flags are variadic and would otherwise swallow following arguments.
 * Flags used: -p, --output-format json, --max-turns, --permission-mode dontAsk,
 * --allowedTools, --disallowedTools, --append-system-prompt, --model, --settings,
 * --setting-sources, --strict-mcp-config, --mcp-config, --no-session-persistence.
 * @param {object} opts
 * @param {string} opts.prompt
 * @param {number} [opts.maxTurns]
 * @param {string[]} [opts.allowedTools]
 * @param {string[]} [opts.disallowedTools] merged with the always-on deny list
 * @param {string} [opts.systemAppend]
 * @param {string} [opts.model]
 * @param {string} [opts.settingsPath]
 * @param {string} [opts.settingSources] default "project" (never user settings, which may allow too much)
 * @param {boolean} [opts.allowWeb] true lifts the always-on WebFetch/WebSearch deny (research role only; the tools must also be in allowedTools)
 * @param {string[]} [opts.addDirs] extra directories the model may read (`--add-dir`)
 * @returns {string[]}
 */
export function buildArgv(opts) {
  const { prompt, maxTurns = 40, allowedTools, disallowedTools, systemAppend, model, settingsPath } = opts;
  if (typeof prompt !== "string" || !prompt.trim()) throw new Error("buildArgv: prompt is required");
  const allowed = (allowedTools || defaultAllowedTools()).filter((t) => !t.includes(","));
  const webOk = opts.allowWeb === true;
  const denied = defaultDisallowedTools(disallowedTools || []).filter(
    (t) => !t.includes(",") && !(webOk && WEB_TOOLS.includes(t) && allowed.includes(t)),
  );
  // A prompt that starts with "-" would be read as an option.
  const safePrompt = prompt.startsWith("-") ? ` ${prompt}` : prompt;
  const argv = ["-p", safePrompt, "--output-format", "json", "--max-turns", String(Math.max(1, Math.floor(maxTurns)))];
  argv.push("--permission-mode", "dontAsk");
  argv.push("--allowedTools", allowed.join(","));
  argv.push("--disallowedTools", denied.join(","));
  const dirs = Array.isArray(opts.addDirs) ? opts.addDirs.filter((d) => typeof d === "string" && d && !d.startsWith("-")) : [];
  if (dirs.length) argv.push("--add-dir", ...dirs);
  if (systemAppend) argv.push("--append-system-prompt", systemAppend);
  if (model) argv.push("--model", model);
  if (settingsPath) argv.push("--settings", settingsPath);
  argv.push("--setting-sources", opts.settingSources ?? "project");
  argv.push("--strict-mcp-config", "--mcp-config", '{"mcpServers":{}}');
  argv.push("--no-session-persistence");
  return argv;
}

/**
 * Parse the JSON printed by `claude -p --output-format json`.
 * @param {string} stdout
 * @returns {object|null}
 */
export function parseClaudeJson(stdout) {
  const text = String(stdout || "").trim();
  if (!text) return null;
  try {
    const v = JSON.parse(text);
    if (Array.isArray(v)) return v.findLast?.((x) => x && x.type === "result") ?? null;
    return v && typeof v === "object" ? v : null;
  } catch {
    // Some versions print log lines before the JSON; try the last line.
    const last = text.split("\n").filter(Boolean).pop();
    try {
      const v = JSON.parse(last);
      return v && typeof v === "object" ? v : null;
    } catch {
      return null;
    }
  }
}

/**
 * Run claude headless.
 * @param {object} opts see buildArgv, plus cwd, timeoutMs, claudeBin
 * @param {object} [deps] { run, claudeBin, isQuotaText, env }
 * @returns {Promise<{ok:boolean, text:string, costUsd:number, turns:number, sessionId:string|null, quota:boolean, quotaResetAt:string|null, subtype:string|null, timedOut:boolean, code:number, raw:object|null}>}
 */
export async function runClaude(opts, deps = {}) {
  const run = deps.run || realRun;
  const quotaCheck = deps.isQuotaText || isQuotaText;
  const claudeBin = opts.claudeBin || deps.claudeBin || process.env.CLAUDE_BIN || "claude";
  const argv = buildArgv(opts);
  const env = scrubbedEnv(deps.env || {});
  const res = await run(claudeBin, argv, {
    cwd: opts.cwd,
    env,
    timeoutMs: opts.timeoutMs,
  });
  const raw = parseClaudeJson(res.stdout);
  const text = raw && typeof raw.result === "string" ? raw.result : raw ? "" : String(res.stdout || "").trim();
  const isError = raw ? raw.is_error === true || (raw.subtype && raw.subtype !== "success") : true;
  const failed = res.code !== 0 || res.timedOut || isError;
  // Only look for quota wording when the run failed, so a task that merely talks about
  // "rate limits" in its answer does not pause the whole agent.
  const quota = Boolean(
    failed && (raw?.api_error_status === 429 || quotaCheck(`${text}\n${res.stderr || ""}`)),
  );
  return {
    ok: !failed,
    text,
    costUsd: Number(raw?.total_cost_usd) || 0,
    turns: Number(raw?.num_turns) || 0,
    sessionId: raw?.session_id || null,
    quota,
    quotaResetAt: quota ? parseQuotaReset(`${text}\n${res.stderr || ""}`) : null,
    subtype: raw?.subtype || null,
    timedOut: Boolean(res.timedOut),
    code: res.code,
    stderr: String(res.stderr || "").slice(-2000),
    raw,
  };
}
