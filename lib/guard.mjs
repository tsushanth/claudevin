// Safety checks run by the harness on model output. Never trust the model.
import fs from "node:fs";
import { ensureDirs } from "./paths.mjs";
import { appendEvent } from "./ledger.mjs";

const SECRET_PATTERNS = [
  ["private_key", /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----/g],
  ["github_token", /\bgh[pousr]_[A-Za-z0-9]{30,}/g],
  ["github_pat", /\bgithub_pat_[A-Za-z0-9_]{30,}/g],
  ["anthropic_key", /\bsk-ant-[A-Za-z0-9_-]{16,}/g],
  ["aws_access_key", /\bAKIA[0-9A-Z]{16}\b/g],
  ["slack_token", /\bxox[bp]-[A-Za-z0-9-]{10,}/g],
  ["bearer_jwt", /\bBearer\s+ey[A-Za-z0-9_-]{10,}/g],
  ["generic_api_key", /api[_-]?key\s*[:=]\s*['"][A-Za-z0-9_-]{24,}/gi],
];

/**
 * Find likely secrets in text. Snippets are redacted (first 4 chars + "..."),
 * the full secret is never returned.
 * @param {string} text
 * @returns {{kind:string, snippet:string, line:number}[]}
 */
export function scanForSecrets(text) {
  if (typeof text !== "string" || !text) return [];
  const hits = [];
  const seen = new Set();
  for (const [kind, re] of SECRET_PATTERNS) {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(text)) !== null) {
      if (seen.has(m.index + ":" + kind)) continue;
      seen.add(m.index + ":" + kind);
      const line = text.slice(0, m.index).split("\n").length;
      hits.push({ kind, snippet: m[0].slice(0, 4) + "...", line });
      if (m[0].length === 0) re.lastIndex++;
    }
  }
  return hits;
}

function normPath(p) {
  return String(p).replace(/\\/g, "/").replace(/^(\.\/)+/, "").replace(/^\/+/, "");
}

function globBody(g) {
  let re = "";
  for (let i = 0; i < g.length; i++) {
    const c = g[i];
    if (c === "*") {
      if (g[i + 1] === "*") {
        if (g[i + 2] === "/") {
          re += "(?:.*/)?";
          i += 2;
        } else {
          re += ".*";
          i += 1;
        }
      } else {
        re += "[^/]*";
      }
    } else if (c === "?") {
      re += "[^/]";
    } else {
      re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    }
  }
  return re;
}

/**
 * Compile one deny glob to a matcher on normalized relative paths.
 * Rules: `**` crosses directories, `*` and `?` stay inside one path segment,
 * a trailing `/` means a directory prefix, a pattern with no slash matches
 * the file name at any depth, matching is case-insensitive, dotfiles match.
 * @param {string} pattern
 * @returns {(p:string)=>boolean}
 */
function compileGlob(pattern) {
  let g = normPath(pattern);
  if (!g) return () => false;
  if (g.endsWith("/")) {
    const dir = g.replace(/\/+$/, "");
    const anyDepth = !dir.includes("/") && !dir.includes("**");
    const re = new RegExp(`^${anyDepth ? "(?:.*/)?" : ""}${globBody(dir)}(?:/.*)?$`, "i");
    return (p) => re.test(p);
  }
  if (!g.includes("/")) {
    const re = new RegExp(`^(?:.*/)?${globBody(g)}$`, "i");
    return (p) => re.test(p);
  }
  const re = new RegExp(`^${globBody(g)}(?:/.*)?$`, "i");
  return (p) => re.test(p);
}

/**
 * Check changed files against deny globs.
 * @param {string[]} changedFiles
 * @param {string[]} denyGlobs
 * @returns {{ok:boolean, violations:string[]}} violations look like "path (matches pattern)"
 */
export function checkPaths(changedFiles, denyGlobs) {
  const matchers = (denyGlobs || []).map((g) => [g, compileGlob(g)]);
  const violations = [];
  for (const f of changedFiles || []) {
    const p = normPath(f);
    const parts = p.split("/");
    const hit = matchers.find(([, m]) => m(p) || parts.includes(".."));
    if (hit) violations.push(`${f} (matches ${hit[0]})`);
  }
  return { ok: violations.length === 0, violations };
}

/**
 * Count added and removed lines in a unified diff (headers excluded).
 * @param {string} diffText
 * @returns {{added:number, removed:number, total:number}}
 */
export function countDiffLines(diffText) {
  let added = 0;
  let removed = 0;
  let oldLeft = 0;
  let newLeft = 0;
  for (const line of String(diffText || "").split("\n")) {
    if (oldLeft > 0 || newLeft > 0) {
      const c = line[0];
      if (c === "+") {
        added++;
        newLeft--;
      } else if (c === "-") {
        removed++;
        oldLeft--;
      } else if (c === "\\") {
        // "\ No newline at end of file"
      } else {
        oldLeft--;
        newLeft--;
      }
      continue;
    }
    const h = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/.exec(line);
    if (h) {
      oldLeft = h[1] === undefined ? 1 : Number(h[1]);
      newLeft = h[2] === undefined ? 1 : Number(h[2]);
      continue;
    }
    if (/^(\+\+\+ |--- |diff |index |new file|deleted file|similarity|rename |old mode|new mode|Binary files)/.test(line)) continue;
    // Fallback for bare +/- lines outside any hunk header.
    if (line[0] === "+") added++;
    else if (line[0] === "-") removed++;
  }
  return { added, removed, total: added + removed };
}

/**
 * @param {string} diffText
 * @param {number} maxLines
 * @returns {{ok:boolean, total:number}}
 */
export function checkSize(diffText, maxLines) {
  const { total } = countDiffLines(diffText);
  return { ok: total <= maxLines, total };
}

/**
 * Does this output look like a rate limit or usage limit message?
 * @param {string} text
 * @returns {boolean}
 */
export function isQuotaText(text) {
  if (typeof text !== "string" || !text) return false;
  return /usage limit|rate[ _-]?limit|\b429\b|quota|limit reached|resets at/i.test(text);
}

/**
 * @returns {{paused:boolean, until:string|null}} until is an ISO time when paused
 */
export function quotaPaused() {
  const { quotaFile } = ensureDirs();
  let raw;
  try {
    raw = fs.readFileSync(quotaFile, "utf8").trim();
  } catch {
    return { paused: false, until: null };
  }
  const ms = Date.parse(raw);
  if (Number.isNaN(ms) || ms <= Date.now()) return { paused: false, until: null };
  return { paused: true, until: new Date(ms).toISOString() };
}

/**
 * Stop starting new runs for `hours`. Zero or less clears the pause.
 * @param {number} hours
 * @returns {string|null} the ISO time the pause ends, or null when cleared
 */
export function setQuotaPause(hours) {
  const { quotaFile } = ensureDirs();
  if (!(hours > 0)) {
    clearQuotaPause();
    return null;
  }
  const until = new Date(Date.now() + hours * 3600 * 1000).toISOString();
  fs.writeFileSync(quotaFile, until + "\n");
  appendEvent({ type: "quota_pause", task_id: null, repo: null, until, hours });
  return until;
}

/** Remove any quota pause. */
export function clearQuotaPause() {
  try {
    fs.unlinkSync(ensureDirs().quotaFile);
  } catch {
    /* none set */
  }
}
