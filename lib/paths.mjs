// State directory layout. Reads the environment on every call so tests can
// point CLAUDEVIN_STATE at a temp dir at any time.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * Root of the state directory.
 * @returns {string}
 */
export function stateDir() {
  const env = process.env.CLAUDEVIN_STATE;
  if (env && env.trim()) return path.resolve(env);
  // Pre-rename installs used ~/.claude-swe-agent: keep using it until it is moved.
  const next = path.join(os.homedir(), ".claudevin");
  const legacy = path.join(os.homedir(), ".claude-swe-agent");
  return !fs.existsSync(next) && fs.existsSync(legacy) ? legacy : next;
}

/**
 * Create the state subdirectories and return all paths.
 * @returns {{root:string, queue:string, work:string, ledger:string, knowledge:string, locks:string, quotaFile:string}}
 */
export function ensureDirs() {
  const root = stateDir();
  const paths = {
    root,
    queue: path.join(root, "queue"),
    work: path.join(root, "work"),
    ledger: path.join(root, "ledger.jsonl"),
    knowledge: path.join(root, "knowledge"),
    locks: path.join(root, "locks"),
    quotaFile: path.join(root, "quota_pause_until"),
  };
  for (const d of [paths.root, paths.queue, paths.work, paths.knowledge, paths.locks]) {
    fs.mkdirSync(d, { recursive: true });
  }
  return paths;
}

/**
 * Turn "owner/name" into a filesystem-safe slug "owner__name".
 * @param {string} repo
 * @returns {string}
 */
export function repoSlug(repo) {
  if (typeof repo !== "string" || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) {
    throw new Error(`invalid repo name: ${JSON.stringify(repo)} (expected "owner/name")`);
  }
  return repo.replace("/", "__");
}
