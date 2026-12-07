// Shared helpers for scouts: untrusted text handling, stable keys, small utilities.
// Scouts are read-only. Anything that came from outside the harness (CI logs, test
// output, TODO text, error-feed samples) is untrusted: it goes only inside a fenced
// block, truncated, with triple backticks neutralized and secrets redacted.
import crypto from "node:crypto";
import { scanForSecrets } from "../../lib/guard.mjs";

export const REDACTED = "[redacted]";
const MAX_SCAN_CHARS = 200_000;

/**
 * Replace every line that holds a likely secret with "[redacted]". A private key
 * block is removed through its END line (or to the end of the text).
 * Repeats until lib/guard finds nothing more.
 * @param {string} text
 * @returns {string}
 */
export function redactSecrets(text) {
  let s = String(text ?? "");
  for (let pass = 0; pass < 6; pass++) {
    const hits = scanForSecrets(s);
    if (!hits.length) return s;
    const lines = s.split("\n");
    const kill = new Set();
    for (const h of hits) {
      const i = Math.max(0, (h.line || 1) - 1);
      kill.add(i);
      if (h.kind === "private_key") {
        let j = i;
        while (j < lines.length && !/END [A-Z0-9 ]*PRIVATE KEY/.test(lines[j])) {
          kill.add(j);
          j++;
        }
        if (j < lines.length) kill.add(j);
      }
    }
    const out = [];
    for (let i = 0; i < lines.length; i++) {
      if (kill.has(i)) {
        if (out[out.length - 1] !== REDACTED) out.push(REDACTED);
      } else out.push(lines[i]);
    }
    s = out.join("\n");
  }
  // Still dirty after several passes: drop everything rather than leak.
  return scanForSecrets(s).length ? REDACTED : s;
}

/**
 * Redact PII-looking strings (emails, IPv4 addresses, phone-like numbers, JWTs,
 * long opaque tokens). Applied to error-feed samples on top of redactSecrets.
 * @param {string} text
 * @returns {string}
 */
export function redactPii(text) {
  return String(text ?? "")
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*/g, "[token]")
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/g, "[email]")
    .replace(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g, "[ip]")
    .replace(/(?<![\w.])\+?\d[\d ().-]{8,}\d(?![\w.])/g, "[number]")
    .replace(/\b[A-Za-z0-9_-]{32,}\b/g, "[token]");
}

/**
 * Keep at most `max` characters. mode "head" keeps the start, "tail" keeps the end.
 * @param {string} text
 * @param {number} max
 * @param {"head"|"tail"} [mode]
 */
export function truncate(text, max, mode = "head") {
  const s = String(text ?? "");
  if (s.length <= max) return s;
  return mode === "tail" ? "[truncated]\n" + s.slice(s.length - max) : s.slice(0, max) + "\n[truncated]";
}

/** Remove control characters (keeps newline and tab), CR and ANSI escapes. */
export function stripControl(text) {
  return String(text ?? "")
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "")
    .replace(/\r\n?/g, "\n")
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, "");
}

/**
 * Make text safe to sit inside a markdown fence: no triple backticks, no HTML
 * comment openers (so nothing inside can forge a marker).
 */
export function neutralize(text) {
  return String(text ?? "")
    .replace(/`{3,}/g, "'''")
    .replace(/<!--/g, "<!- -");
}

/**
 * Turn untrusted text into a fenced block.
 * @param {string} text
 * @param {{max?:number, mode?:"head"|"tail", pii?:boolean}} [opts]
 * @returns {string}
 */
export function fence(text, { max = 2000, mode = "head", pii = false } = {}) {
  let s = stripControl(text);
  if (s.length > MAX_SCAN_CHARS) s = mode === "tail" ? s.slice(-MAX_SCAN_CHARS) : s.slice(0, MAX_SCAN_CHARS);
  s = redactSecrets(s);
  if (pii) s = redactPii(s);
  s = truncate(s, max, mode);
  s = neutralize(s);
  return "```text\n" + s.replace(/\n+$/, "") + "\n```";
}

/**
 * A single-line, plain title fragment from possibly untrusted text: only a small
 * safe character set survives.
 * @param {string} s
 * @param {number} [max]
 */
export function safeTitle(s, max = 120) {
  const t = String(s ?? "")
    .replace(/[^A-Za-z0-9 _.,:()\[\]/#+-]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return t.length > max ? t.slice(0, max - 3).trimEnd() + "..." : t;
}

/**
 * Normalize free text for hashing: lower case, hex ids and numbers collapsed.
 * Two occurrences of "the same problem" normalize to the same string.
 */
export function normalizeText(s) {
  return String(s ?? "")
    .toLowerCase()
    .replace(/\b0x[0-9a-f]+\b/g, "#")
    .replace(/\b[0-9a-f]{7,40}\b/g, "#")
    .replace(/\d+/g, "#")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Stable short key (12 hex chars) from parts. Parts are used as given apart from
 * lower casing and trimming, so callers decide what to normalize.
 * @param {...string} parts
 * @returns {string}
 */
export function hashKey(...parts) {
  const h = crypto.createHash("sha256");
  for (const p of parts) {
    h.update(String(p ?? "").toLowerCase().trim());
    h.update("\u0000");
  }
  return h.digest("hex").slice(0, 12);
}

/**
 * Milliseconds for a `now` dep: function, Date, number, ISO string or undefined.
 * @param {any} now
 * @returns {number}
 */
export function nowMs(now) {
  const v = typeof now === "function" ? now() : now;
  if (v === undefined || v === null) return Date.now();
  const ms = v instanceof Date ? v.getTime() : typeof v === "number" ? v : Date.parse(v);
  return Number.isNaN(ms) ? Date.now() : ms;
}

/** Clamp a number into an integer 1..5. */
export function sev(n) {
  return Math.max(1, Math.min(5, Math.round(n)));
}

/** Scouts config for a repo, never undefined. */
export function scoutsCfg(repoCfg) {
  return (repoCfg && repoCfg.scouts) || {};
}

/**
 * Pick the run function: injected, or the real one from lib/exec.
 * @param {object} deps
 */
export async function getRun(deps) {
  if (deps && typeof deps.run === "function") return deps.run;
  return (await import("../../lib/exec.mjs")).run;
}

/**
 * Open a worktree through the injected makeWorktree (required).
 * @returns {Promise<{dir:string, cleanup:()=>Promise<void>|void}>}
 */
export async function openWorktree(deps, repo, repoCfg) {
  if (!deps || typeof deps.makeWorktree !== "function") throw new Error("makeWorktree dep is required");
  const wt = await deps.makeWorktree(repo, { ref: repoCfg?.default_branch || "main" });
  if (!wt || !wt.dir) throw new Error("makeWorktree returned no dir");
  return wt;
}

/**
 * Run `fn(dir)` in a fresh worktree and always clean up.
 */
export async function withWorktree(deps, repo, repoCfg, fn) {
  const wt = await openWorktree(deps, repo, repoCfg);
  try {
    return await fn(wt.dir);
  } finally {
    try {
      await wt.cleanup?.();
    } catch {
      /* best effort */
    }
  }
}

/** Compose a finding body from our own text plus fenced untrusted blocks. */
export function body(...parts) {
  return parts.filter((p) => p !== null && p !== undefined && p !== "").join("\n\n");
}
