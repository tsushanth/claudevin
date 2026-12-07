// Resource preflight: before a step runs, check that what it needs exists (GitHub API budget, disk,
// memory, the attached Android phone and the shared phone lock). A missing resource means "wait or defer",
// never "fail". Everything with a side effect is injectable, so tests use fakes and touch nothing real.
// See docs/RESOURCES.md.
import fs from "node:fs";
import path from "node:path";
import { run as realRun } from "./exec.mjs";
import { ghJson } from "./github.mjs";
import { stateDir } from "./paths.mjs";

export const RESOURCE_NAMES = ["github", "disk", "memory", "device"];
export const DEFAULT_LOCK_FILE = "/tmp/pixel-device.lock";
export const DEFAULT_REQUIRE_BEFORE_CLAIM = ["github", "disk"];
export const RESOURCE_DEFAULTS = {
  github: { min_remaining: 300 },
  disk: { min_free_gb: 2, path: null },
  memory: { min_free_percent: 15 },
  device: { serial: null, lock_file: DEFAULT_LOCK_FILE, max_claim_minutes: 45 },
  require_before_claim: DEFAULT_REQUIRE_BEFORE_CLAIM,
};

const GIB = 1024 ** 3;
const PAUSE_ENV = "CLAUDEVIN_RESOURCES";

function fillDeps(deps = {}) {
  return {
    run: deps.run || realRun,
    fs: deps.fs || fs,
    now: deps.now || (() => new Date()),
    readFile: deps.readFile || ((p) => fs.readFileSync(p, "utf8")),
    gh: deps.gh, // undefined: lib/github.mjs uses the real gh
    platform: deps.platform || process.platform,
    env: deps.env || process.env,
    workDir: deps.workDir || null,
    adb: deps.adb || "adb",
  };
}

function res(name, ok, { reason = null, retry_after_s = null, detail = "", ...extra } = {}) {
  return { name, ok, reason: ok ? null : reason, retry_after_s: ok ? null : retry_after_s, detail, ...extra };
}

const clip = (s, n = 160) => String(s ?? "").replace(/\s+/g, " ").trim().slice(0, n);
const hhmm = (date) => `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;

// ---------------------------------------------------------------- github

/**
 * Classify an error message from gh, git or the network. Returns null for errors that are not worth retrying
 * later (bad input, permission, validation). Used by the worker to defer a task instead of failing it.
 * @param {string} text
 * @returns {{kind:"rate_limit"|"secondary_rate_limit"|"server_error"|"network", retry_after_s:number|null}|null}
 */
export function classifyTransient(text) {
  const s = String(text ?? "");
  if (/secondary rate limit|abuse detection|abuse rate limit/i.test(s)) return { kind: "secondary_rate_limit", retry_after_s: 120 };
  if (/rate limit/i.test(s)) return { kind: "rate_limit", retry_after_s: null };
  if (/\bHTTP 5\d\d\b|\(HTTP 5\d\d\)|\b50[0-4]\b.{0,40}(error|gateway|unavailable|timeout)|bad gateway|service unavailable|gateway time-?out|internal server error|returned error: 5\d\d/i.test(s)) {
    return { kind: "server_error", retry_after_s: 120 };
  }
  if (/ETIMEDOUT|ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH|socket hang up|network is unreachable|could not resolve host|temporary failure in name resolution|connection (reset|refused|timed out)|tls handshake timeout|dial tcp|unable to access .*(timed out|resolve|connect)|error connecting to api\.github\.com/i.test(s)) {
    return { kind: "network", retry_after_s: 60 };
  }
  return null;
}

async function checkGithub(opts, d) {
  const min = opts.min_remaining ?? RESOURCE_DEFAULTS.github.min_remaining;
  let data;
  try {
    data = await ghJson(["api", "rate_limit"], { gh: d.gh });
  } catch (err) {
    const msg = String(err?.message || err);
    if (/rate limit/i.test(msg)) return res("github", false, { reason: "rate_limited", retry_after_s: 300, detail: clip(`GitHub says the rate limit is used up: ${msg}`) });
    // Cannot read the budget (gh missing, offline, not signed in): do not block the factory on a guess.
    return res("github", true, { detail: clip(`rate limit not readable (${msg}); assuming ok`) });
  }
  const core = data?.resources?.core ?? data?.rate;
  const remaining = Number(core?.remaining);
  if (!core || !Number.isFinite(remaining)) return res("github", true, { detail: "rate limit not readable (unexpected answer); assuming ok" });
  const limit = Number(core.limit);
  const reset = Number(core.reset);
  const nowS = d.now().getTime() / 1000;
  const retry = Number.isFinite(reset) && reset > 0 ? Math.max(5, Math.ceil(reset - nowS) + 2) : null;
  const info = { remaining, limit: Number.isFinite(limit) ? limit : null, reset_at: Number.isFinite(reset) && reset > 0 ? new Date(reset * 1000).toISOString() : null };
  if (remaining >= min) return res("github", true, { detail: `${remaining}${info.limit ? ` of ${info.limit}` : ""} requests left (need ${min})`, ...info });
  return res("github", false, {
    reason: "rate_limit_low",
    retry_after_s: retry ?? 300, // reset time missing or unreadable: look again in 5 minutes
    detail: `${remaining} requests left, need ${min}${retry ? `; resets in ${Math.ceil((reset - nowS) / 60)} min` : "; reset time unknown"}`,
    ...info,
  });
}

// ---------------------------------------------------------------- disk

function nearestExisting(p, d) {
  let cur = path.resolve(p);
  for (let i = 0; i < 64; i++) {
    if (d.fs.existsSync ? d.fs.existsSync(cur) : true) return cur;
    const up = path.dirname(cur);
    if (up === cur) return cur;
    cur = up;
  }
  return cur;
}

async function freeBytes(p, d) {
  const target = nearestExisting(p, d);
  if (typeof d.fs.statfsSync === "function") {
    try {
      const s = d.fs.statfsSync(target);
      const bytes = Number(s.bavail) * Number(s.bsize);
      if (Number.isFinite(bytes)) return bytes;
    } catch {
      /* fall through to df */
    }
  }
  const r = await d.run("df", ["-Pk", target], { timeoutMs: 10_000 });
  if (r?.code === 0) {
    const line = String(r.stdout).trim().split("\n").pop().trim().split(/\s+/);
    const kb = Number(line[3]);
    if (Number.isFinite(kb)) return kb * 1024;
  }
  return null;
}

async function checkDisk(opts, d) {
  const min = opts.min_free_gb ?? RESOURCE_DEFAULTS.disk.min_free_gb;
  const where = opts.path || d.workDir || path.join(stateDir(), "work");
  const bytes = await freeBytes(where, d);
  if (bytes === null) return res("disk", true, { detail: `free space at ${where} not readable; assuming ok` });
  const gb = bytes / GIB;
  const rounded = Math.round(gb * 10) / 10;
  if (gb >= min) return res("disk", true, { detail: `${rounded} GB free at ${where} (need ${min})`, free_gb: rounded });
  return res("disk", false, { reason: "disk_low", retry_after_s: 600, detail: `${rounded} GB free at ${where}, need ${min}`, free_gb: rounded });
}

// ---------------------------------------------------------------- memory

function parseVmStat(text) {
  const pages = {};
  for (const m of String(text).matchAll(/^(?:Pages\s+)?([A-Za-z ]+?):\s+(\d+)\.?\s*$/gm)) pages[m[1].trim().toLowerCase()] = Number(m[2]);
  const free = (pages.free ?? 0) + (pages.inactive ?? 0) + (pages.speculative ?? 0);
  const total = free + (pages.active ?? 0) + (pages["wired down"] ?? 0) + (pages["occupied by compressor"] ?? 0);
  return total > 0 && pages.free !== undefined ? (free / total) * 100 : null;
}

async function freePercent(d) {
  if (d.platform === "darwin") {
    const r = await d.run("memory_pressure", [], { timeoutMs: 15_000 });
    const m = r?.code === 0 ? String(r.stdout).match(/free percentage:\s*(\d+(?:\.\d+)?)%/i) : null;
    if (m) return Number(m[1]);
    const v = await d.run("vm_stat", [], { timeoutMs: 10_000 });
    return v?.code === 0 ? parseVmStat(v.stdout) : null;
  }
  if (d.platform === "linux") {
    const text = String(d.readFile("/proc/meminfo"));
    const total = Number(text.match(/^MemTotal:\s+(\d+)/m)?.[1]);
    const avail = Number(text.match(/^MemAvailable:\s+(\d+)/m)?.[1]);
    return total > 0 && Number.isFinite(avail) ? (avail / total) * 100 : null;
  }
  return null;
}

async function checkMemory(opts, d) {
  const min = opts.min_free_percent ?? RESOURCE_DEFAULTS.memory.min_free_percent;
  let pct = null;
  try {
    pct = await freePercent(d);
  } catch {
    pct = null;
  }
  if (pct === null || !Number.isFinite(pct)) return res("memory", true, { detail: "free memory not readable; assuming ok" }); // unknown is ok
  const rounded = Math.round(pct);
  if (pct >= min) return res("memory", true, { detail: `${rounded}% memory free (need ${min}%)`, free_percent: rounded });
  return res("memory", false, { reason: "memory_low", retry_after_s: 60, detail: `${rounded}% memory free, need ${min}%`, free_percent: rounded });
}

// ---------------------------------------------------------------- device (adb, phone lock, call state)

/**
 * Parse the phone lock file. State lines start with IN USE, RELEASED or PAUSED; NOTE lines are heartbeats.
 * Format: `<STATE> <session> <HH:MM> <text>`. Returns the last state line and the time of the latest activity after it.
 * @param {string} text
 * @param {Date} now
 */
export function parseLock(text, now = new Date()) {
  const lines = String(text ?? "").split("\n").map((l) => l.trim()).filter(Boolean);
  let idx = -1;
  for (let i = lines.length - 1; i >= 0; i--) {
    if (/^(IN USE|RELEASED|PAUSED)\b/.test(lines[i])) {
      idx = i;
      break;
    }
  }
  if (idx < 0) return { state: null, session: null, activity_at: null, line: null };
  const m = lines[idx].match(/^(IN USE|RELEASED|PAUSED)\s+(\S+)\s+(\d{1,2}):(\d{2})\b/);
  const state = lines[idx].startsWith("IN USE") ? "IN USE" : lines[idx].startsWith("PAUSED") ? "PAUSED" : "RELEASED";
  const session = m ? m[2] : lines[idx].split(/\s+/)[state === "IN USE" ? 2 : 1] || null;
  const toDate = (h, min) => {
    const t = new Date(now);
    t.setHours(Number(h), Number(min), 0, 0);
    if (t.getTime() > now.getTime() + 60_000) t.setDate(t.getDate() - 1); // a time later than now was yesterday
    return t;
  };
  let activity = m ? toDate(m[3], m[4]) : null;
  for (let i = idx + 1; i < lines.length; i++) {
    const n = lines[i].match(/^NOTE\s+\S+\s+(\d{1,2}):(\d{2})\b/);
    if (n) activity = toDate(n[1], n[2]);
  }
  return { state, session, activity_at: activity, line: lines[idx] };
}

function adbDevices(stdout) {
  const out = [];
  for (const line of String(stdout).split("\n").slice(1)) {
    const m = line.trim().match(/^(\S+)\s+(device|offline|unauthorized|recovery|sideload|bootloader|no permissions.*)$/);
    if (m) out.push({ serial: m[1], state: m[2].startsWith("no permissions") ? "no permissions" : m[2] });
  }
  return out;
}

async function checkDevice(opts, d) {
  const want = opts.serial || null;
  const lockFile = opts.lock_file || DEFAULT_LOCK_FILE;
  const maxMin = opts.max_claim_minutes ?? RESOURCE_DEFAULTS.device.max_claim_minutes;
  const bad = (reason, retry, detail, extra) => res("device", false, { reason, retry_after_s: retry, detail, ...extra });

  // 1. adb sees a phone in state `device`. `adb devices` only reads; it never touches the screen.
  const r = await d.run(d.adb, ["devices"], { timeoutMs: 15_000 });
  if (!r || r.code !== 0) {
    const missing = !r || r.code === 127 || /ENOENT|not found/i.test(String(r?.stderr));
    return bad(missing ? "no_adb" : "adb_failed", 300, missing ? "adb is not installed or not on PATH" : `adb devices failed: ${clip(r?.stderr || r?.stdout, 100)}`);
  }
  const devices = adbDevices(r.stdout);
  const ready = devices.filter((x) => x.state === "device");
  let serial;
  if (want) {
    const hit = devices.find((x) => x.serial === want);
    if (!hit) return bad("no_device", 120, `no phone attached with serial ${want}`);
    if (hit.state !== "device") return bad("device_not_ready", 120, `phone ${want} is ${hit.state}, not ready (unlock it or accept the USB prompt)`);
    serial = want;
  } else {
    if (!ready.length) {
      const other = devices[0];
      return bad(other ? "device_not_ready" : "no_device", 120, other ? `phone ${other.serial} is ${other.state}, not ready` : "no phone attached (adb devices is empty)");
    }
    serial = ready[0].serial;
  }

  // 2. The shared phone lock must be free. We only read it here.
  let lockText = "";
  try {
    lockText = String(d.readFile(lockFile));
  } catch (err) {
    if (err?.code !== "ENOENT") return bad("lock_unreadable", 60, `cannot read the phone lock ${lockFile}: ${clip(err?.message, 80)}`, { serial });
  }
  const now = d.now();
  const lock = parseLock(lockText, now);
  if (lock.state === "PAUSED" && lock.session !== opts.session) {
    return bad("lock_paused", 300, `the phone is paused by ${lock.session} (${lock.line})`, { serial });
  }
  if (lock.state === "IN USE" && lock.session !== opts.session) {
    const ageMin = lock.activity_at ? (now.getTime() - lock.activity_at.getTime()) / 60_000 : Infinity;
    if (ageMin <= maxMin) {
      const wait = Math.max(30, Math.min(300, Math.round((maxMin - ageMin) * 60)));
      return bad("lock_held", wait, `the phone is in use by ${lock.session} (${clip(lock.line, 120)})`, { serial, lock_holder: lock.session });
    }
    // Held for more than max_claim_minutes with no NOTE since: the session is gone. Treated as free.
  }

  // 3. No call in progress. dumpsys only reads. An unreadable answer blocks (never risk a call); a phone
  // without telephony (no mCallState line) has no call to protect.
  const t = await d.run(d.adb, ["-s", serial, "shell", "dumpsys", "telephony.registry"], { timeoutMs: 20_000 });
  if (!t || t.code !== 0) return bad("call_state_unreadable", 60, `cannot read the call state of ${serial}: ${clip(t?.stderr || t?.stdout, 100)}`, { serial });
  const states = [...String(t.stdout).matchAll(/mCallState=(\d+)/g)].map((m) => Number(m[1]));
  if (states.some((s) => s !== 0)) return bad("call_active", 60, `a phone call is active on ${serial} (mCallState=${states.join(",")})`, { serial });
  return res("device", true, { detail: `phone ${serial} attached, lock free, no call${states.length ? "" : " (no telephony)"}`, serial });
}

// ---------------------------------------------------------------- public API

const CHECKS = { github: checkGithub, disk: checkDisk, memory: checkMemory, device: checkDevice };

/**
 * Check one resource. Never throws. `opts` is that resource's config block, for example
 * `{min_remaining: 300}` for github or `{serial, lock_file, max_claim_minutes, session}` for device.
 * Set the environment variable CLAUDEVIN_RESOURCES=off to skip github, disk and memory (never device).
 * @param {"github"|"disk"|"memory"|"device"} name
 * @param {object} [opts]
 * @param {object} [deps] injectable: run, fs, now, readFile, gh, platform, env, workDir, adb
 * @returns {Promise<{name:string, ok:boolean, reason:string|null, retry_after_s:number|null, detail:string, [k:string]:any}>}
 */
export async function checkResource(name, opts = {}, deps = {}) {
  const check = CHECKS[name];
  if (!check) return res(String(name), false, { reason: "unknown_resource", detail: `unknown resource: ${String(name).slice(0, 40)}` });
  const d = fillDeps(deps);
  if (name !== "device" && String(d.env[PAUSE_ENV] || "").toLowerCase() === "off") return res(name, true, { detail: `preflight off (${PAUSE_ENV}=off)` });
  try {
    return await check(opts || {}, d);
  } catch (err) {
    // A broken probe must not stop the factory, except for the phone, where "unknown" is not safe.
    const msg = clip(err?.message || err, 120);
    return name === "device"
      ? res(name, false, { reason: "check_error", retry_after_s: 120, detail: `device check failed: ${msg}` })
      : res(name, true, { detail: `check failed (${msg}); assuming ok` });
  }
}

/**
 * Check several resources (in parallel, results in the order asked). `cfg` is config.resources.
 * @param {string[]} names
 * @param {object} [cfg]
 * @param {object} [deps]
 * @returns {Promise<{ok:boolean, results:object[]}>}
 */
export async function checkAll(names, cfg = {}, deps = {}) {
  const results = await Promise.all((names || []).map((n) => checkResource(n, cfg?.[n] || {}, deps)));
  return { ok: results.every((r) => r.ok), results };
}

/**
 * First failing result as `{name, reason, retry_after_s}` for the worker, or null when everything is ok.
 * retry_after_s is the shortest wait among the failing resources.
 * @param {{results:object[]}} check
 */
export function firstWait(check) {
  const bad = (check?.results || []).filter((r) => !r.ok);
  if (!bad.length) return null;
  const waits = bad.map((r) => r.retry_after_s).filter((n) => Number.isFinite(n));
  return { name: bad[0].name, reason: bad[0].reason, retry_after_s: waits.length ? Math.min(...waits) : 60, results: bad };
}

/** Short text for one missing resource, for example "github (resets in 12 min)". */
export function waitingText(r) {
  const mins = Number.isFinite(r.retry_after_s) ? Math.max(1, Math.ceil(r.retry_after_s / 60)) : null;
  if (r.name === "github" && mins) return `github (resets in ${/resets in (\d+) min/.exec(r.detail || "")?.[1] ?? mins} min)`;
  const why = r.detail ? `${r.detail}` : r.reason;
  return `${r.name} (${clip(why, 90)}${mins ? `; look again in ${mins} min` : ""})`;
}

/**
 * Seconds for the daemon loop to sleep when it is waiting for a resource: min(retry_after_s, 120), at least 5.
 * @param {number|undefined|null} retryAfterS
 * @param {number} normalMs the normal delay, used when there is nothing to wait for
 */
export function nextDelayMs(retryAfterS, normalMs) {
  if (!Number.isFinite(retryAfterS) || retryAfterS <= 0) return normalMs;
  return Math.max(5, Math.min(retryAfterS, 120)) * 1000;
}

/**
 * State of every resource, for `agentctl resources` and `agentctl status`. Uses `deps.config.resources`
 * for thresholds. Each entry has `state` "ok" or "missing" on top of the checkResource fields.
 * @param {object} [deps] same as checkResource, plus `config`
 */
export async function describeResources(deps = {}) {
  const cfg = deps.config?.resources || {};
  const out = [];
  for (const name of RESOURCE_NAMES) {
    const r = await checkResource(name, cfg[name] || {}, deps);
    out.push({ ...r, state: r.ok ? "ok" : "missing" });
  }
  return out;
}

// ---------------------------------------------------------------- phone lock

export class DeviceUnavailableError extends Error {
  constructor(result) {
    super(`device not available: ${result.reason} (${result.detail})`);
    this.name = "DeviceUnavailableError";
    this.code = "device_unavailable";
    this.reason = result.reason;
    this.retry_after_s = result.retry_after_s;
    this.result = result;
  }
}

const oneLine = (s, n) => String(s ?? "").replace(/[\r\n]+/g, " ").replace(/\s+/g, " ").trim().slice(0, n);

/**
 * Hold the shared phone while `fn` runs. Re-checks `device`, appends `IN USE <session> <HH:MM> <purpose> ETA <min>`
 * to the lock file, runs `fn({serial})`, and always appends `RELEASED <session> <HH:MM>` afterwards, also when
 * `fn` throws. The lock file is only ever appended to, never truncated or rewritten.
 * Throws DeviceUnavailableError when the phone is not available (nothing is written in that case).
 * @param {{serial?:string, session:string, purpose:string, etaMin?:number, lockFile?:string, maxClaimMinutes?:number}} o
 * @param {(ctx:{serial:string})=>Promise<any>} fn
 * @param {object} [deps]
 */
export async function withDevice(o, fn, deps = {}) {
  const d = fillDeps(deps);
  const lockFile = o.lockFile || DEFAULT_LOCK_FILE;
  const session = oneLine(o.session, 60).replace(/[^A-Za-z0-9._+-]/g, "-") || "claudevin";
  const purpose = oneLine(o.purpose, 200) || "device checks";
  const eta = Number.isFinite(o.etaMin) && o.etaMin > 0 ? Math.ceil(o.etaMin) : 15;
  const check = await checkResource("device", { serial: o.serial, lock_file: lockFile, max_claim_minutes: o.maxClaimMinutes, session }, { ...deps });
  if (!check.ok) throw new DeviceUnavailableError(check);

  const append = (line) => {
    let prefix = "";
    try {
      const cur = String(d.readFile(lockFile));
      if (cur && !cur.endsWith("\n")) prefix = "\n";
    } catch {
      /* new file */
    }
    d.fs.appendFileSync(lockFile, `${prefix}${line}\n`);
  };
  append(`IN USE ${session} ${hhmm(d.now())} ${purpose} ETA ${eta}`);
  try {
    // Two sessions can check at the same moment. The first IN USE line wins; the later one steps back.
    const lines = String(d.readFile(lockFile)).split("\n").map((l) => l.trim()).filter((l) => /^(IN USE|RELEASED|PAUSED)\b/.test(l));
    const mine = lines.lastIndexOf(lines.filter((l) => l.startsWith(`IN USE ${session} `)).pop());
    const before = mine > 0 ? lines[mine - 1] : null;
    if (before && /^IN USE\b/.test(before) && !before.startsWith(`IN USE ${session} `)) {
      const holder = before.split(/\s+/)[2];
      const t = parseLock(`${before}\n`, d.now());
      const fresh = t.activity_at && (d.now().getTime() - t.activity_at.getTime()) / 60_000 <= (o.maxClaimMinutes ?? RESOURCE_DEFAULTS.device.max_claim_minutes);
      if (fresh) {
        try {
          append(`NOTE ${session} ${hhmm(d.now())} lost the claim to ${holder}, not using the phone`);
        } catch {
          /* best effort */
        }
        throw new DeviceUnavailableError({ reason: "lock_held", retry_after_s: 60, detail: `the phone was claimed by ${holder} at the same moment` });
      }
    }
  } catch (err) {
    if (err instanceof DeviceUnavailableError) throw err;
    /* verification is best effort; the claim itself was written */
  }
  try {
    return await fn({ serial: check.serial });
  } finally {
    try {
      append(`RELEASED ${session} ${hhmm(d.now())}`);
    } catch {
      /* nothing more we can do; the stale rule frees the lock after max_claim_minutes */
    }
  }
}
