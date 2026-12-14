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
  return /usage limit|rate[ _-]?limit|\b429\b|quota|limit reached|resets at|hit your (?:[a-z]+ ){0,3}limit/i.test(text);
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

const MONTHS = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };
const RESET_MAX_AHEAD_MS = 8 * 24 * 3600 * 1000;
const RESET_MARGIN_MS = 60 * 1000;

/** Wall clock time in `tz` at `utcMs`, as if it were UTC, minus `utcMs` (whole seconds). Throws on an unknown zone. */
function zoneOffsetMs(utcMs, tz) {
  const fmt = new Intl.DateTimeFormat("en-US", {
    timeZone: tz,
    hourCycle: "h23",
    year: "numeric",
    month: "numeric",
    day: "numeric",
    hour: "numeric",
    minute: "numeric",
    second: "numeric",
  });
  const p = Object.fromEntries(fmt.formatToParts(new Date(utcMs)).map((x) => [x.type, x.value]));
  const wall = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second);
  return wall - Math.floor(utcMs / 1000) * 1000;
}

/** The instant at which the clock in `tz` shows the given wall time. */
function wallToUtc(y, mo, d, h, mi, tz) {
  const wall = Date.UTC(y, mo, d, h, mi);
  const first = wall - zoneOffsetMs(wall, tz);
  return wall - zoneOffsetMs(first, tz);
}

/**
 * Find the time a usage limit message says the limit resets.
 * Understands "resets 11am (America/Los_Angeles)", "resets Dec 14 at 11am (America/Los_Angeles)",
 * "resets 3:30pm" (no zone: this machine's zone) and the older "usage limit reached|<epoch seconds>".
 * Returns null when no reset time is stated, it cannot be read, it is not in the future,
 * or it is more than 8 days ahead.
 * @param {string} text
 * @param {number} [now] ms since epoch
 * @param {string} [localZone] IANA zone used when the message names none
 * @returns {string|null} ISO time
 */
export function parseQuotaReset(text, now = Date.now(), localZone) {
  if (typeof text !== "string" || !text) return null;
  const inRange = (ms) => (Number.isFinite(ms) && ms > now && ms - now <= RESET_MAX_AHEAD_MS ? new Date(ms).toISOString() : null);

  const epoch = /usage limit reached\|(\d{10,13})\b/i.exec(text);
  if (epoch) {
    const n = Number(epoch[1]);
    return inRange(epoch[1].length > 10 ? n : n * 1000);
  }

  const m =
    /\bresets?\s+(?:at\s+)?(?:(?:on\s+)?([A-Za-z]{3,9})\.?\s+(\d{1,2})(?:,?\s+(\d{4}))?(?:,|\s+at)?\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)\b(?:\s*\(([A-Za-z0-9_+\-/]+)\))?/i.exec(
      text,
    );
  if (!m) return null;
  const [, monName, dayStr, yearStr, hourStr, minStr, ampm, zone] = m;
  const hour12 = Number(hourStr);
  const minute = minStr ? Number(minStr) : 0;
  if (hour12 < 1 || hour12 > 12 || minute > 59) return null;
  const hour = (hour12 % 12) + (ampm.toLowerCase() === "pm" ? 12 : 0);
  try {
    const tz = zone || localZone || Intl.DateTimeFormat().resolvedOptions().timeZone;
    const today = new Date(now + zoneOffsetMs(now, tz));
    const y = today.getUTCFullYear();
    if (!monName) {
      // Time only: the next time the clock in that zone shows it.
      const mo = today.getUTCMonth();
      const d = today.getUTCDate();
      const t = wallToUtc(y, mo, d, hour, minute, tz);
      return inRange(t > now ? t : wallToUtc(y, mo, d + 1, hour, minute, tz));
    }
    const mo = MONTHS[monName.slice(0, 3).toLowerCase()];
    const d = Number(dayStr);
    if (mo === undefined || d < 1 || d > 31) return null;
    if (yearStr) return inRange(wallToUtc(Number(yearStr), mo, d, hour, minute, tz));
    const t = wallToUtc(y, mo, d, hour, minute, tz);
    // "Jan 2" read in late December means next year.
    return inRange(t < now - 24 * 3600 * 1000 ? wallToUtc(y + 1, mo, d, hour, minute, tz) : t);
  } catch {
    return null; // unknown time zone
  }
}

/**
 * Stop starting new runs. Zero or less `hours` clears the pause.
 * With `opts.resetAt` (the time the limit message said the limit resets, see parseQuotaReset)
 * the pause ends one minute after that time instead of after `hours`, so a limit that resets
 * in 40 minutes does not hold work for the full `hours`, and one that resets in 3 days is not
 * retried every `hours`. A reset time that is missing, unreadable, not in the future or more
 * than 8 days ahead is ignored and `hours` is used.
 * @param {number} hours
 * @param {{resetAt?:string|number|Date|null, now?:number}} [opts]
 * @returns {string|null} the ISO time the pause ends, or null when cleared
 */
export function setQuotaPause(hours, opts = {}) {
  const { quotaFile } = ensureDirs();
  if (!(hours > 0)) {
    clearQuotaPause();
    return null;
  }
  const now = Number.isFinite(opts?.now) ? opts.now : Date.now();
  const resetMs = opts?.resetAt == null ? NaN : new Date(opts.resetAt).getTime();
  const useReset = Number.isFinite(resetMs) && resetMs > now && resetMs - now <= RESET_MAX_AHEAD_MS;
  const untilMs = useReset ? resetMs + RESET_MARGIN_MS : now + hours * 3600 * 1000;
  const until = new Date(untilMs).toISOString();
  fs.writeFileSync(quotaFile, until + "\n");
  appendEvent({
    type: "quota_pause",
    task_id: null,
    repo: null,
    until,
    hours: useReset ? Math.round(((untilMs - now) / 3600000) * 100) / 100 : hours,
    source: useReset ? "reset_time" : "default_hours",
  });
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
