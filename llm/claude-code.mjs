// Default provider: the Claude Code CLI (`claude -p`), signed in with your own plan.
// No API key is read or needed. This is the only provider with an OS-level sandbox.
import { runClaude } from "../worker/claude-runner.mjs";

/**
 * @param {object} opts runClaude options
 * @param {object} providerCfg {model?, bin?}
 * @param {object} [deps] {run, claudeBin, env, isQuotaText}
 */
export async function run(opts, providerCfg = {}, deps = {}) {
  const o = { ...opts };
  if (!o.model && providerCfg.model) o.model = providerCfg.model;
  if (providerCfg.bin) o.claudeBin = providerCfg.bin;
  return runClaude(o, deps);
}
