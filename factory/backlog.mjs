// The factory backlog: run the enabled scouts for every repo, drop findings that
// are already filed (or declined), rank the rest and file a few as agent issues.
// Read-only toward repos (scouts never edit or push); the only writes are new issues,
// best-effort labels and ledger events.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { loadConfig, repoConfig } from "../lib/config.mjs";
import { defaultGh, ghJson, listIssues, listPulls } from "../lib/github.mjs";
import { appendEvent, runsToday, isLightKind } from "../lib/ledger.mjs";
import { quotaPaused } from "../lib/guard.mjs";
import * as queue from "../lib/queue.mjs";
import { run as realRun } from "../lib/exec.mjs";
import { ensureDirs, repoSlug, stateDir } from "../lib/paths.mjs";
import { loadScouts, scouts as registry } from "./scouts/index.mjs";
import { nowMs, scoutsCfg, redactSecrets, safeTitle } from "./scouts/common.mjs";
import { experimentCapReached } from "./objective.mjs";
import { resolveOversight, proposeBatch, resolveBatches, AWAITING_LABEL } from "./oversight.mjs";

export const MARKER_PREFIX = "claudevin:scout:";
const MARKER_RE = /^<!-- claudevin:scout:([a-z0-9-]+):([A-Za-z0-9]+) -->$/;
const DAY_MS = 86_400_000;
const RECENT_DAYS = 14;
const DECLINE_LABELS = ["wontfix", "claude-skip"];
const KEY_RE = /^[A-Za-z0-9]{6,64}$/;

const DEFAULT_FACTORY = {
  tick_minutes: 60,
  max_open_agent_prs_per_repo: 2,
  max_new_issues_per_tick: 2,
  max_open_scout_issues: 6,
  notify_command: null,
};

const DEFINITION_OF_DONE = [
  "## Definition of done",
  "",
  "- The test commands configured for this repository pass.",
  "- The diff is minimal and limited to what this issue asks for.",
  "- No unrelated changes, no dependency or CI changes unless this issue is about them.",
  "- If the problem cannot be fixed safely, explain why in the pull request instead of guessing.",
].join("\n");

/** The first line of every issue the scouts file. */
export function markerFor(scout, key) {
  return `<!-- ${MARKER_PREFIX}${scout}:${key} -->`;
}

/** `scout:key` from the FIRST line of an issue body, or null. Text deeper in the body never counts. */
export function parseMarker(bodyText) {
  const first = String(bodyText || "").split("\n", 1)[0].trim();
  const m = MARKER_RE.exec(first);
  return m ? `${m[1]}:${m[2]}` : null;
}

/** Weights from `<state>/factory/weights.json` ({byScout:{name:w}} or a flat map). Default 1. */
export function readWeights(dir = stateDir()) {
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(path.join(dir, "factory", "weights.json"), "utf8"));
  } catch {
    return {};
  }
  const map = raw && typeof raw.byScout === "object" && raw.byScout ? raw.byScout : raw;
  const out = {};
  for (const [k, v] of Object.entries(map && typeof map === "object" ? map : {})) {
    if (typeof v === "number" && Number.isFinite(v) && v > 0) out[k] = v;
  }
  return out;
}

/**
 * Default worktree maker: bare cache clone under work/_cache (shared with the worker),
 * fetch, then a detached worktree of origin/<ref>. Cleanup removes the worktree.
 * @param {string} repo
 * @param {{ref?:string}} [opts]
 * @param {{git?:Function, remoteUrl?:(repo:string)=>string, workDir?:string}} [deps]
 * @returns {Promise<{dir:string, cleanup:()=>Promise<void>}>}
 */
export async function makeScoutWorktree(repo, { ref = "main" } = {}, deps = {}) {
  const slug = repoSlug(repo);
  const work = deps.workDir || ensureDirs().work;
  const git =
    deps.git ||
    ((args, o = {}) =>
      realRun("git", ["-c", "core.hooksPath=/dev/null", ...args], {
        cwd: o.cwd,
        env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
        timeoutMs: 300_000,
      }));
  const remote = (deps.remoteUrl || ((r) => `https://github.com/${r}.git`))(repo);
  const must = async (args, cwd) => {
    const r = await git(args, { cwd });
    if (r.code !== 0) throw new Error(`git ${args[0]} failed: ${String(r.stderr || r.stdout).trim().slice(0, 300)}`);
    return String(r.stdout || "").trim();
  };
  const cache = path.join(work, "_cache", slug);
  fs.mkdirSync(path.dirname(cache), { recursive: true });
  if (!fs.existsSync(path.join(cache, "HEAD"))) await must(["clone", "--bare", "--quiet", remote, cache]);
  await must(["fetch", "--quiet", "--prune", "origin", "+refs/heads/*:refs/remotes/origin/*"], cache);
  const sha = await must(["rev-parse", "--verify", `refs/remotes/origin/${ref}^{commit}`], cache);
  const dir = path.join(work, `scout_${slug}_${crypto.randomBytes(4).toString("hex")}`);
  await must(["worktree", "add", "--detach", dir, sha], cache);
  return {
    dir,
    async cleanup() {
      await git(["worktree", "remove", "--force", dir], { cwd: cache });
      fs.rmSync(dir, { recursive: true, force: true });
      await git(["worktree", "prune"], { cwd: cache });
    },
  };
}

const LABEL_COLORS = { factory: "5319e7", "claude-agent": "0e8a16", [AWAITING_LABEL]: "fbca04" };

async function ensureLabels(repo, labels, gh) {
  for (const name of labels) {
    try {
      await gh(
        ["api", "-X", "POST", `repos/${repo}/labels`, "-f", `name=${name}`, "-f", `color=${LABEL_COLORS[name] || "ededed"}`, "-f", "description=Filed by the claudevin factory"],
        {},
      );
    } catch {
      /* best effort: it usually exists already */
    }
  }
}

function labelNames(issue) {
  return (issue.labels || []).map((l) => (typeof l === "string" ? l : l && l.name)).filter(Boolean);
}

/**
 * Build the set of `scout:key` markers that must not be filed again, with a reason each.
 * @returns {Promise<{blocked:Map<string,string>, openScoutIssues:number}>}
 */
async function collectBlocked(repo, ghDeps, now) {
  const blocked = new Map();
  let openScoutIssues = 0;
  const open = await listIssues(repo, { state: "open" }, ghDeps);
  for (const i of open) {
    const m = parseMarker(i.body);
    if (!m) continue;
    openScoutIssues++;
    blocked.set(m, "open_issue");
  }
  const cutoff = now - RECENT_DAYS * DAY_MS;
  const recent = await listIssues(repo, { state: "all", since: new Date(cutoff).toISOString() }, ghDeps);
  for (const i of recent) {
    const m = parseMarker(i.body);
    if (!m || blocked.has(m)) continue;
    if (i.state === "open") blocked.set(m, "open_issue");
    else if (i.state_reason === "not_planned") blocked.set(m, "declined");
    else {
      const closed = Date.parse(i.closed_at || "");
      if (Number.isNaN(closed) || closed >= cutoff) blocked.set(m, "recently_closed");
    }
  }
  // Declined issues stay declined forever, however old.
  for (const label of DECLINE_LABELS) {
    const declined = await listIssues(repo, { state: "closed", label }, ghDeps);
    for (const i of declined) {
      const m = parseMarker(i.body);
      if (m) blocked.set(m, "declined");
    }
  }
  return { blocked, openScoutIssues };
}

function validFinding(f) {
  return (
    f &&
    typeof f === "object" &&
    typeof f.key === "string" &&
    KEY_RE.test(f.key) &&
    typeof f.title === "string" &&
    f.title.trim() &&
    typeof f.body === "string" &&
    f.body.trim()
  );
}

/**
 * Run the enabled scouts for every enabled repo and file new issues.
 *
 * deps (all optional): config, gh, run, makeWorktree, now, fetch, env, scouts (registry
 * override), queue, ledger {appendEvent, runsToday}, quotaPaused, log(msg), git/remoteUrl
 * (for the default worktree maker).
 *
 * @param {object} [deps]
 * @returns {Promise<{created:{repo:string,number:number,scout:string,key:string}[], skipped:object[]}>}
 */
export async function runScouts(deps = {}) {
  const d = { ...deps };
  const config = d.config || loadConfig();
  const gh = d.gh || defaultGh;
  const ghDeps = { gh };
  const q = d.queue || queue;
  const led = d.ledger || { appendEvent, runsToday };
  const isPaused = d.quotaPaused || quotaPaused;
  const log = d.log || (() => {});
  const now = nowMs(d.now);
  const factory = { ...DEFAULT_FACTORY, ...(config.factory || {}) };
  const maxRuns = config.limits?.max_runs_per_day ?? 6;
  const scoutDeps = {
    gh,
    run: d.run || realRun,
    makeWorktree: d.makeWorktree || ((repo, o) => makeScoutWorktree(repo, o, { git: d.git, remoteUrl: d.remoteUrl })),
    now: () => now,
    fetch: d.fetch,
    env: d.env,
    // For the ideas scout (model call, cost guards). Undefined values fall back to the real modules.
    config,
    runClaude: d.runClaude,
    runLLM: d.runLLM,
    ledger: d.ledger,
    quotaPaused: d.quotaPaused,
    setQuotaPause: d.setQuotaPause,
    claudeDeps: d.claudeDeps,
  };
  const result = { created: [], skipped: [] };
  const weights = readWeights();
  // Oversight (docs/OVERSIGHT.md): approve_all holds what the factory files until a human approves the batch.
  const oversightDeps = { gh, ledger: d.ledger, run: d.run, now: () => now, config };

  const stopReason = async () => {
    const p = await isPaused();
    if (p && p.paused) return { reason: "quota_pause", until: p.until ?? null };
    const started = await led.runsToday();
    const queued = (await q.list({ status: "queued" })).filter((t) => !isLightKind(t.kind)).length;
    if (started + queued + result.created.length >= maxRuns) return { reason: "daily_cap" };
    return null;
  };

  for (const repo of Object.keys(config.repos || {})) {
    const repoCfg = repoConfig(config, repo);
    if (!repoCfg) continue;
    try {
      // Settle batches proposed on earlier ticks (release the approved ones, close the denied or expired).
      await resolveBatches({ repo, config, deps: oversightDeps });
    } catch (err) {
      result.skipped.push({ reason: "batch_resolve_error", repo, error: String(err && err.message ? err.message : err).slice(0, 200) });
    }
    const names = scoutsCfg(repoCfg).enabled;
    if (!Array.isArray(names) || !names.length) continue;

    if (result.created.length >= factory.max_new_issues_per_tick) {
      result.skipped.push({ reason: "tick_issue_cap", repo });
      continue;
    }
    const stop = await stopReason();
    if (stop) {
      result.skipped.push({ ...stop, repo });
      continue;
    }

    try {
      // Open agent PRs (head branch prefix claude/) cap the intake.
      const pulls = await listPulls(repo, { state: "open" }, ghDeps);
      const openAgentPrs = pulls.filter((p) => String(p.head?.ref || "").startsWith("claude/")).length;
      if (openAgentPrs >= factory.max_open_agent_prs_per_repo) {
        result.skipped.push({ reason: "open_pr_cap", repo, open: openAgentPrs });
        continue;
      }

      const { blocked, openScoutIssues } = await collectBlocked(repo, ghDeps, now);
      if (openScoutIssues >= factory.max_open_scout_issues) {
        result.skipped.push({ reason: "open_issue_cap", repo, open: openScoutIssues });
        continue;
      }

      // Run the scouts. One that throws is logged and skipped.
      const mods = loadScouts(names, {
        warn: (msg) => {
          log(msg);
          result.skipped.push({ reason: "unknown_scout", repo, message: msg });
        },
        registry: d.scouts || registry,
      });
      const findings = [];
      const seen = new Set();
      for (const mod of mods) {
        let out;
        try {
          out = await mod.scan({ repo, repoCfg, deps: scoutDeps });
        } catch (err) {
          const message = String(err && err.message ? err.message : err).slice(0, 300);
          log(`scout ${mod.name} failed on ${repo}: ${message}`);
          try {
            led.appendEvent({ type: "factory_error", step: "scout", repo, scout: mod.name, error: message });
          } catch {
            /* ledger trouble must not stop the tick */
          }
          result.skipped.push({ reason: "scout_error", repo, scout: mod.name, error: message });
          continue;
        }
        for (const f of Array.isArray(out) ? out : []) {
          if (!validFinding(f)) {
            result.skipped.push({ reason: "invalid_finding", repo, scout: mod.name });
            continue;
          }
          const id = `${mod.name}:${f.key}`;
          if (seen.has(id)) continue;
          seen.add(id);
          if (blocked.has(id)) {
            result.skipped.push({ reason: blocked.get(id), repo, scout: mod.name, key: f.key });
            continue;
          }
          const severity = Math.max(1, Math.min(5, Math.round(Number(f.severity) || 1)));
          findings.push({ ...f, scout: mod.name, severity, score: severity * (weights[mod.name] ?? 1) });
        }
      }
      findings.sort((a, b) => b.score - a.score || b.severity - a.severity || a.scout.localeCompare(b.scout) || a.key.localeCompare(b.key));

      // File the best ones.
      const labelBase = repoCfg.label || "claude-agent";
      const ensured = new Set();
      let objectiveFiled = 0; // objective-tagged issues filed this tick count toward the experiment cap
      const hold = resolveOversight(config, repo).mode === "approve_all";
      const held = [];
      for (const f of findings) {
        if (result.created.length >= factory.max_new_issues_per_tick) {
          result.skipped.push({ reason: "tick_issue_cap", repo, scout: f.scout, key: f.key });
          continue;
        }
        const again = await stopReason();
        if (again) {
          result.skipped.push({ ...again, repo, scout: f.scout, key: f.key });
          continue;
        }
        // Objective-tagged findings (ideas / feature-parity under a stated objective) wait while the repo
        // already has max_active_experiments running: overlapping changes make results unreadable.
        if (f.objective && experimentCapReached(repo, repoCfg, { pending: objectiveFiled })) {
          result.skipped.push({ reason: "experiment_cap", repo, scout: f.scout, key: f.key });
          continue;
        }
        const extra = (Array.isArray(f.labels) ? f.labels : [])
          .map((l) => safeTitle(l, 50))
          .filter((l) => l && !DECLINE_LABELS.includes(l));
        const labels = [...new Set([labelBase, "factory", `factory:${f.scout}`, ...extra, ...(hold ? [AWAITING_LABEL] : [])])];
        await ensureLabels(repo, labels.filter((l) => !ensured.has(l)), gh);
        for (const l of labels) ensured.add(l);

        const maxTitle = scoutsCfg(repoCfg).max_issue_title ?? 120;
        const title = safeTitle(f.title, maxTitle) || `${f.scout} finding ${f.key}`;
        const bodyText = redactSecrets([markerFor(f.scout, f.key), "", f.body.trim(), "", DEFINITION_OF_DONE, ""].join("\n"));
        try {
          const args = ["api", "-X", "POST", `repos/${repo}/issues`, "-f", `title=${title}`, "-f", `body=${bodyText}`];
          for (const l of labels) args.push("-f", `labels[]=${l}`);
          const issue = await ghJson(args, ghDeps);
          const number = Number(issue && issue.number);
          if (!Number.isInteger(number) || number <= 0) throw new Error("issue created but no number returned");
          led.appendEvent({ type: "scout_issue_created", repo, scout: f.scout, key: f.key, issue_number: number, severity: f.severity, ...(f.objective ? { objective: true, category: typeof f.category === "string" ? f.category : "other" } : {}) });
          if (f.objective) objectiveFiled++;
          result.created.push({ repo, number, scout: f.scout, key: f.key });
          if (hold) held.push({ number, title, body: bodyText });
        } catch (err) {
          result.skipped.push({ reason: "create_failed", repo, scout: f.scout, key: f.key, error: String(err && err.message ? err.message : err).slice(0, 300) });
        }
      }
      // approve_all: ONE approval request for everything filed this tick (titles listed, bodies fenced).
      if (held.length) {
        try {
          const ask = await proposeBatch({ repo, config, issues: held, deps: oversightDeps });
          (result.batches ??= []).push({ repo, issues: held.map((h) => h.number), request_url: ask?.request_url ?? null, decision: ask?.decision ?? null });
        } catch (err) {
          result.skipped.push({ reason: "approval_request_failed", repo, error: String(err && err.message ? err.message : err).slice(0, 200) });
        }
      }
    } catch (err) {
      const message = String(err && err.message ? err.message : err).slice(0, 300);
      log(`backlog failed on ${repo}: ${message}`);
      result.skipped.push({ reason: "repo_error", repo, error: message });
    }
  }
  return result;
}
