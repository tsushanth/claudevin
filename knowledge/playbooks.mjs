// Owner-written playbooks: reusable task procedures selected by an issue label "playbook:<name>".
// Files live in <config dir>/playbooks/<name>.md, outside any worktree.
import fs from "node:fs";
import path from "node:path";
import { playbooksDir } from "../lib/config.mjs";

export const PLAYBOOK_NAME_RE = /^[a-z0-9-]{1,40}$/;
export const PLAYBOOK_MAX_CHARS = 4000;
const LABEL_RE = /^playbook:\s*(.*)$/i;

/**
 * Playbook name from an issue's labels ("playbook:<name>"), or null.
 * Invalid names are returned as-is so loadPlaybook can reject them with a note.
 * @param {Array<string|{name?: string}>} labels
 * @returns {string|null}
 */
export function playbookFromLabels(labels) {
  for (const l of labels || []) {
    const m = LABEL_RE.exec(String(typeof l === "string" ? l : l?.name || "").trim());
    if (m && m[1]) return m[1].trim();
  }
  return null;
}

/**
 * Read a playbook. Never throws; never reads outside dir.
 * @param {string} name
 * @param {string} [dir]
 * @returns {{text: string|null, note: string|null}}
 */
export function loadPlaybook(name, dir = playbooksDir()) {
  if (typeof name !== "string" || !PLAYBOOK_NAME_RE.test(name)) {
    return { text: null, note: "playbook name is invalid (allowed: a-z, 0-9, -; at most 40 chars)" };
  }
  try {
    const text = fs.readFileSync(path.join(dir, `${name}.md`), "utf8").trim();
    if (!text) return { text: null, note: `playbook ${name} is empty` };
    return { text: text.slice(0, PLAYBOOK_MAX_CHARS), note: null };
  } catch {
    return { text: null, note: `playbook ${name} not found` };
  }
}
