// Settings for Claude Code's own sandbox plus permission deny rules, passed with --settings.
// Key names checked against the settings schema strings of Claude Code 2.1.x; see docs/WORKER.md.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { secretToolRules } from "./claude-runner.mjs";
import { DEFAULT_ALLOWED_HOSTS, DEFAULT_WRITE_PATHS, EXTRA_DENY_READS } from "../lib/sandbox-defaults.mjs";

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
    ...EXTRA_DENY_READS,
  ].map((p) => path.join(home, p));
}

/**
 * Turn "~/x" entries into absolute paths under `home`. Entries that do not start with "~/" or climb out with ".." are dropped.
 * @param {string[]} list
 * @param {string} [home]
 * @returns {string[]}
 */
export function resolveWritePaths(list, home = os.homedir()) {
  const out = [];
  for (const entry of list || []) {
    const e = String(entry);
    if (!e.startsWith("~/") || e.split("/").includes("..")) continue;
    const abs = path.join(home, e.slice(2));
    if (abs !== path.resolve(home) && abs.startsWith(path.resolve(home) + path.sep)) out.push(abs);
  }
  return out;
}

/** True when `p` is one of `roots`, lies inside one, or contains one (a writable parent would expose the secret path). */
function isInside(p, roots) {
  return roots.some((r) => p === r || p.startsWith(r + path.sep) || r.startsWith(p + path.sep));
}

/**
 * Build a settings object that turns the sandbox on.
 * - Bash commands run inside the OS sandbox and cannot fall back to running outside it.
 * - Writes are limited to the worktree (plus `extraWritePaths`, e.g. the git dir of the worktree).
 * - Reads of secret locations are denied, both in the sandbox and as permission rules.
 * - The network allowlist is `allowedHosts`: the package-registry defaults (lib/sandbox-defaults.mjs) unless the
 *   caller passes its own list; `[]` means no network at all.
 * - `cacheWritePaths` (absolute) are extra writable package caches outside the worktree, default ~/.gradle caches,
 *   ~/.npm, ~/.cache/pip and ~/.cargo registry; `[]` means none. A cache path inside a denied location is dropped.
 * @param {object} opts
 * @param {string} opts.worktree absolute path of the worktree
 * @param {string[]} [opts.denyReads] absolute paths; default secret locations under the home directory
 * @param {string[]} [opts.allowedHosts] hosts the sandboxed commands may reach (default DEFAULT_ALLOWED_HOSTS; [] = none)
 * @param {string[]} [opts.cacheWritePaths] absolute package cache dirs (default DEFAULT_WRITE_PATHS under home; [] = none)
 * @param {string[]} [opts.extraWritePaths] more writable absolute paths
 * @param {boolean} [opts.failIfUnavailable] refuse to run when the sandbox cannot start (default true)
 * @param {string} [opts.home]
 * @returns {object}
 */
export function buildSettings({ worktree, denyReads, allowedHosts = [...DEFAULT_ALLOWED_HOSTS], cacheWritePaths, extraWritePaths = [], failIfUnavailable = true, home } = {}) {
  if (!worktree || !path.isAbsolute(worktree)) throw new Error("buildSettings: worktree must be an absolute path");
  const reads = denyReads || defaultDenyReads(home);
  const caches = (cacheWritePaths || resolveWritePaths(DEFAULT_WRITE_PATHS, home)).filter((c) => path.isAbsolute(c) && !isInside(c, reads));
  return {
    sandbox: {
      enabled: true,
      failIfUnavailable,
      autoAllowBashIfSandboxed: false,
      allowUnsandboxedCommands: false,
      filesystem: {
        allowWrite: [worktree, ...extraWritePaths, ...caches],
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
