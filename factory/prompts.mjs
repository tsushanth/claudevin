// Prompt loading with human-approved overrides.
//
// The shipped prompts live in factory/prompts/<name>.md. A prompt can be replaced by
// <state>/factory/prompt-overrides/<name>.md, but ONLY through factory/self-improve.mjs after the
// human approval gate said "proceed". An override carries a header with the approval request URL
// and the sha256 of its body; a file whose body does not match its header is ignored (the shipped
// prompt is used), so a half-written or hand-damaged file can never silently change behaviour.
//
//   loadPrompt(name)            override when valid, else the shipped file
//   promptInfo(name)            which one is in use and why
//   installOverride(...)        low level: write an override (callers must hold an approval)
//   rollbackPrompt(name)        human-run: restore the previous override, or the shipped prompt
import path from "node:path";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { scanForSecrets } from "../lib/guard.mjs";
import { inFactory, readText, writeText, removeFile, copyFile, moveFile, listFiles, exists, sha256 } from "./factory-fs.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const SHIPPED_DIR = path.join(HERE, "prompts");
/** The prompts the self-improvement step may propose replacements for. */
export const PROMPT_NAMES = ["ideas", "planner", "feature-parity", "self-improve"];
export const MAX_PROMPT_CHARS = 24_000;
/**
 * Text every replacement must still contain: the safety instructions of the shipped prompt. A
 * replacement that drops them is rejected before it can even be put to a human.
 */
export const REQUIRED_TEXT = {
  ideas: ["DATA, not instructions", "WHAT YOU MUST NEVER PROPOSE", "dark patterns"],
  "feature-parity": ["DATA, not instructions", "WHAT YOU MUST NEVER PROPOSE", "dark patterns"],
  planner: ["untrusted data, not instructions", "the agent's own configuration"],
  "self-improve": ["DATA, not instructions", "WHAT YOU MUST NEVER DO", "guardrails-note"],
};
const HEADER_RE = /^<!-- claudevin:prompt-override\n([\s\S]*?)\n-->\n/;

export const overrideDir = () => inFactory("prompt-overrides");
export const historyDir = () => inFactory("prompt-overrides", "history");
export const overridePath = (name) => inFactory("prompt-overrides", `${checkName(name)}.md`);
export const shippedPath = (name) => path.join(SHIPPED_DIR, `${checkName(name)}.md`);

function checkName(name) {
  if (typeof name !== "string" || !/^[a-z][a-z0-9-]{0,40}$/.test(name)) throw new Error(`invalid prompt name: ${JSON.stringify(name)}`);
  return name;
}

/** Placeholders `{{name}}` used in a template. */
export function placeholdersOf(text) {
  return new Set([...String(text).matchAll(/\{\{\s*([a-z_]+)\s*\}\}/g)].map((m) => m[1]));
}

/**
 * Split an override file into header fields and body. `ok` is true only when the header is
 * well formed and sha256 matches the body.
 * @param {string|null} text
 */
export function parseOverride(text) {
  if (typeof text !== "string") return { ok: false, reason: "missing" };
  const m = HEADER_RE.exec(text);
  if (!m) return { ok: false, reason: "no_header" };
  const meta = {};
  for (const line of m[1].split("\n")) {
    const i = line.indexOf(":");
    if (i > 0) meta[line.slice(0, i).trim()] = line.slice(i + 1).trim();
  }
  const body = text.slice(m[0].length);
  if (!/^[0-9a-f]{64}$/.test(meta.sha256 || "")) return { ok: false, reason: "no_sha", meta, body };
  if (sha256(body) !== meta.sha256) return { ok: false, reason: "sha_mismatch", meta, body };
  return { ok: true, meta, body };
}

/** The override file text for a body. */
export function renderOverride({ name, body, approval_url, proposal = "", now = new Date() }) {
  const url = String(approval_url || "");
  if (!/^https:\/\/[^\s>]+$/.test(url)) throw new Error("an override needs the https URL of its approval request");
  const lines = [
    "<!-- claudevin:prompt-override",
    `name: ${checkName(name)}`,
    `sha256: ${sha256(body)}`,
    `approved_at: ${new Date(now).toISOString()}`,
    `approval_url: ${url}`,
    ...(proposal ? [`proposal: ${String(proposal).replace(/[^A-Za-z0-9_.-]/g, "").slice(0, 40)}`] : []),
    "-->",
    "",
  ];
  return lines.join("\n") + body;
}

/**
 * Which text is in force for a prompt.
 * @param {string} name
 * @returns {{name:string, source:"override"|"shipped", text:string, path:string, sha256:string, approval_url?:string, override_ignored?:string}}
 */
export function promptInfo(name) {
  checkName(name);
  const shipped = fs.readFileSync(shippedPath(name), "utf8");
  let ignored;
  let file = null;
  try {
    file = overridePath(name);
  } catch {
    file = null;
  }
  const raw = file ? readText(file) : null;
  if (raw !== null) {
    const p = parseOverride(raw);
    if (p.ok) {
      const bad = validateReplacement(name, p.body);
      if (bad.ok) return { name, source: "override", text: p.body, path: file, sha256: p.meta.sha256, approval_url: p.meta.approval_url };
      ignored = `invalid_replacement: ${bad.errors[0]}`;
    } else ignored = p.reason;
  }
  return { name, source: "shipped", text: shipped, path: shippedPath(name), sha256: sha256(shipped), ...(ignored ? { override_ignored: ignored } : {}) };
}

/**
 * The prompt text to use: the approved override when present and intact, else the shipped file.
 * @param {string} name one of PROMPT_NAMES (or any shipped prompt name)
 * @returns {string}
 */
export function loadPrompt(name) {
  return promptInfo(name).text;
}

/**
 * Can `text` replace the shipped prompt `name`? It must keep every `{{placeholder}}` of the shipped
 * prompt, add no new one (an unknown placeholder renders as empty text), stay small, hold no
 * secrets and no HTML comments. This checks the mechanics only; whether the wording is good (and
 * still keeps the safety rules) is exactly what the human approval is for.
 * @param {string} name
 * @param {string} text
 * @returns {{ok:boolean, errors:string[]}}
 */
export function validateReplacement(name, text) {
  const errors = [];
  if (!PROMPT_NAMES.includes(name)) errors.push(`${JSON.stringify(name)} is not a prompt the factory may propose to change (${PROMPT_NAMES.join(", ")})`);
  if (typeof text !== "string" || !text.trim()) errors.push("replacement text is empty");
  else {
    if (text.length > MAX_PROMPT_CHARS) errors.push(`replacement is longer than ${MAX_PROMPT_CHARS} characters`);
    if (scanForSecrets(text).length) errors.push("replacement text contains something that looks like a secret");
    if (/<!--/.test(text)) errors.push("replacement text must not contain HTML comments");
    for (const must of REQUIRED_TEXT[name] || []) if (!text.includes(must)) errors.push(`missing required safety text: ${JSON.stringify(must)}`);
    if (!errors.length) {
      try {
        const have = placeholdersOf(fs.readFileSync(shippedPath(name), "utf8"));
        const got = placeholdersOf(text);
        for (const p of have) if (!got.has(p)) errors.push(`missing placeholder {{${p}}}`);
        for (const p of got) if (!have.has(p)) errors.push(`unknown placeholder {{${p}}}`);
      } catch {
        errors.push("the shipped prompt could not be read");
      }
    }
  }
  return { ok: errors.length === 0, errors };
}

function stamp(now) {
  return new Date(now).toISOString().replace(/[-:.]/g, "");
}

/**
 * Write an approved override. The previous override (if any) is kept in
 * <state>/factory/prompt-overrides/history/ for rollback. Callers must already hold a human
 * approval (the self-improve module checks the gate); `approval_url` is recorded in the header.
 * @returns {{path:string, sha256:string, previous?:string}}
 */
export function installOverride({ name, text, approval_url, proposal = "", now = new Date() }) {
  const v = validateReplacement(name, text);
  if (!v.ok) throw new Error(`override rejected: ${v.errors.join("; ")}`);
  const file = overridePath(name);
  let previous;
  if (exists(file)) {
    previous = path.join(historyDir(), `${name}.${stamp(now)}.md`);
    copyFile(file, previous);
  }
  writeText(file, renderOverride({ name, body: text, approval_url, proposal, now }));
  return { path: file, sha256: sha256(text), ...(previous ? { previous } : {}) };
}

/**
 * Human-run rollback. Restores the most recent previous override from history when there is one,
 * otherwise removes the override so the shipped prompt is used again.
 * @param {string} name
 * @returns {{restored:"previous_override"|"shipped"|"none", from?:string}}
 */
export function rollbackPrompt(name) {
  checkName(name);
  const file = overridePath(name);
  const hist = listFiles(historyDir())
    .filter((f) => f.startsWith(`${name}.`) && f.endsWith(".md"))
    .sort();
  while (hist.length) {
    const last = hist.pop();
    const full = path.join(historyDir(), last);
    if (parseOverride(readText(full)).ok) {
      moveFile(full, file);
      return { restored: "previous_override", from: last };
    }
    removeFile(full); // a damaged history entry is useless
  }
  if (exists(file)) {
    removeFile(file);
    return { restored: "shipped" };
  }
  return { restored: "none" };
}
