// Settings for Claude Code's own sandbox plus permission deny rules, passed with --settings.
// Key names checked against the settings schema strings of Claude Code 2.1.x; see docs/WORKER.md.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { secretToolRules } from "./claude-runner.mjs";

/**
 * Directories (absolute) the sandboxed commands may not read.
 * @param {string} [home]
 * @returns {string[]}
 */
export function defaultDenyReads(home = os.homedir()) {
  return [
    ".ssh", ".aws", ".config/gh", ".claude", ".gnupg", ".netrc", ".mcp.json",
    ".config/gcloud", ".docker", ".kube", ".fly", ".npmrc", ".git-hooks", ".ops-harness",
    ".gradle/gradle.properties", "Documents/apple_dev", "private_keys", "Library/Keychains",
  ].map((p) => path.join(home, p));
}

/**
 * Build a settings object that turns the sandbox on.
 * - Bash commands run inside the OS sandbox and cannot fall back to running outside it.
 * - Writes are limited to the worktree (plus `extraWritePaths`, e.g. the git dir of the worktree).
 * - Reads of secret locations are denied, both in the sandbox and as permission rules.
 * - The network allowlist is empty unless `allowedHosts` is given.
 * @param {object} opts
 * @param {string} opts.worktree absolute path of the worktree
 * @param {string[]} [opts.denyReads] absolute paths; default secret locations under the home directory
 * @param {string[]} [opts.allowedHosts] hosts the sandboxed commands may reach (default none)
 * @param {string[]} [opts.extraWritePaths] more writable absolute paths
 * @param {boolean} [opts.failIfUnavailable] refuse to run when the sandbox cannot start (default true)
 * @param {string} [opts.home]
 * @returns {object}
 */
export function buildSettings({ worktree, denyReads, allowedHosts = [], extraWritePaths = [], failIfUnavailable = true, home } = {}) {
  if (!worktree || !path.isAbsolute(worktree)) throw new Error("buildSettings: worktree must be an absolute path");
  const reads = denyReads || defaultDenyReads(home);
  return {
    sandbox: {
      enabled: true,
      failIfUnavailable,
      autoAllowBashIfSandboxed: false,
      allowUnsandboxedCommands: false,
      filesystem: {
        allowWrite: [worktree, ...extraWritePaths],
        denyRead: reads,
        denyWrite: reads,
      },
      network: {
        allowedDomains: [...allowedHosts],
      },
    },
    permissions: {
      deny: secretToolRules(),
    },
  };
}

/**
 * Write the settings object as JSON into `dir` and return the file path.
 * `dir` must be outside the worktree so the model cannot edit it.
 * @param {string} dir
 * @param {object} obj
 * @returns {string}
 */
export function writeSettings(dir, obj) {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "sandbox-settings.json");
  fs.writeFileSync(file, JSON.stringify(obj, null, 2) + "\n");
  return file;
}
