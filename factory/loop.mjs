// The factory loop: one tick runs scouts, planner, release, learning and (weekly) the retro.
//
//   tick(deps)   never throws; per-step errors go to the ledger as `factory_error`
//   main()       `node factory/loop.mjs --once` runs one tick, otherwise ticks every factory.tick_minutes
//   buildTickDeps()  real dependencies from the lib modules, for `tick(buildTickDeps())`
//
// Safe to run twice at once: a lock file (<state>/factory/tick.lock) makes the second tick a no-op.
// A kill switch (<state>/factory/PAUSE file, or the quota pause set by `agentctl pause`) makes a
// tick do nothing and log `factory_paused`; it is re-checked between steps.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { run as realRun } from "../lib/exec.mjs";
import { ensureDirs, repoSlug } from "../lib/paths.mjs";
import { loadConfig, repoConfig } from "../lib/config.mjs";
import * as githubLib from "../lib/github.mjs";
import * as ledgerLib from "../lib/ledger.mjs";
import * as guardLib from "../lib/guard.mjs";
import * as queueLib from "../lib/queue.mjs";
import { runClaude as realRunClaude } from "../worker/claude-runner.mjs";
import { factoryDir, factoryPaused, logPaused, releaseTick } from "./release.mjs";
import { computeWeights, writeWeights, retro } from "./learn.mjs";
import { sendDigest } from "./digest.mjs";
import { runObjectiveTick, objectiveProgress } from "./objective.mjs";

export const LOCK_STALE_MS = 2 * 3600 * 1000;
export const RETRO_EVERY_MS = 7 * 24 * 3600 * 1000;
const PLAN_TOLERANCE = 0.9;
const lockFile = () => path.join(factoryDir(), "tick.lock");
const loopStateFile = () => path.join(factoryDir(), "loop.json");

function toDate(now) {
  const v = typeof now === "function" ? now() : now;
  if (v instanceof Date) return v;
  if (v === undefined || v === null) return new Date();
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? new Date() : d;
}

// ------------------------------------------------------------------ worktrees

/**
 * Worktree maker used by scouts, the planner and release. Shares the bare cache clone with the
 * worker (work/_cache/<slug>) and checks out a DETACHED worktree of `ref`, which is a branch name
 * (taken from origin) or a full commit sha. Never checks out anything writable on the default branch.
 * @param {{git?:Function, remoteUrl?:(repo:string)=>string, workDir?:string}} [deps]
 * @returns {(repo:string, opts?:{ref?:string}) => Promise<{dir:string, cleanup:()=>Promise<void>}>}
 */
export function createMakeWorktree(deps = {}) {
  return async function makeWorktree(repo, { ref = "main" } = {}) {
    const slug = repoSlug(repo);
    if (!/^[A-Za-z0-9._][A-Za-z0-9._\/-]*$/.test(ref) || ref.includes("..")) throw new Error(`unsafe ref: ${JSON.stringify(ref)}`);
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
    const spec = /^[0-9a-f]{40}$/i.test(ref) ? ref : `refs/remotes/origin/${ref}`;
    const sha = await must(["rev-parse", "--verify", `${spec}^{commit}`], cache);
    const dir = path.join(work, `factory_${slug}_${crypto.randomBytes(4).toString("hex")}`);
    await must(["worktree", "add", "--detach", dir, sha], cache);
    return {
      dir,
      async cleanup() {
        await git(["worktree", "remove", "--force", dir], { cwd: cache });
        fs.rmSync(dir, { recursive: true, force: true });
        await git(["worktree", "prune"], { cwd: cache });
      },
    };
  };
}

// ------------------------------------------------------------------ real dependencies

/**
 * Assemble the real dependencies for a tick from the lib modules. Everything can be overridden.
 * Safe to call without network or side effects; nothing runs until tick() uses it.
 * @param {object} [overrides]
 * @returns {object}
 */
export function buildTickDeps(overrides = {}) {
  const config = overrides.config ?? loadConfig();
  const git = (args, o = {}) =>
    realRun("git", ["-c", "core.hooksPath=/dev/null", ...args], {
      cwd: o.cwd,
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
      timeoutMs: o.timeoutMs ?? 300_000,
    });
  const d = {
    config,
    factoryCfg: config.factory,
    gh: githubLib.defaultGh,
    github: githubLib,
    ledger: ledgerLib,
    guard: guardLib,
    queue: queueLib,
    quotaPaused: guardLib.quotaPaused,
    setQuotaPause: guardLib.setQuotaPause,
    run: realRun,
    runCmd: (cmd, args, o) => realRun(cmd, args, { ...o, scrubEnv: true }),
    git,
    runClaude: (opts, cd) => realRunClaude(opts, { ...cd, run: realRun }),
    now: () => new Date(),
    ...overrides,
  };
  d.makeWorktree ??= createMakeWorktree({ git: d.git });
  return d;
}

// ------------------------------------------------------------------ lock and state

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === "EPERM";
  }
}

/**
 * Take the tick lock. Returns a release function, or null when another live tick holds it.
 * A lock older than LOCK_STALE_MS or owned by a dead process is taken over.
 * @param {Date} now
 */
export function acquireLock(now = new Date()) {
  const file = lockFile();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = fs.openSync(file, "wx");
      fs.writeSync(fd, JSON.stringify({ pid: process.pid, ts: now.toISOString() }));
      fs.closeSync(fd);
      return () => {
        try {
          fs.unlinkSync(file);
        } catch {
          /* already gone */
        }
      };
    } catch (err) {
      if (err.code !== "EEXIST") throw err;
      let info = null;
      try {
        info = JSON.parse(fs.readFileSync(file, "utf8"));
      } catch {
        /* unreadable lock: judge by age below */
      }
      const age = now.getTime() - (Date.parse(info?.ts) || fs.statSync(file).mtimeMs);
      if (age < LOCK_STALE_MS && (info ? pidAlive(info.pid) : true)) return null;
      try {
        fs.unlinkSync(file);
      } catch {
        /* someone else took it over */
      }
    }
  }
  return null;
}

function readLoopState() {
  try {
    const s = JSON.parse(fs.readFileSync(loopStateFile(), "utf8"));
    return s && typeof s === "object" ? { lastPlanned: {}, ...s } : { lastPlanned: {} };
  } catch {
    return { lastPlanned: {} };
  }
}
function writeLoopState(state) {
  fs.mkdirSync(path.dirname(loopStateFile()), { recursive: true });
  const tmp = `${loopStateFile()}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2) + "\n");
  fs.renameSync(tmp, loopStateFile());
}

// ------------------------------------------------------------------ the tick

async function lazy(file, inject, name) {
  if (typeof inject === "function") return inject;
  try {
    const mod = await import(file);
    if (typeof mod[name] !== "function") return null;
    return mod[name];
  } catch (err) {
    // Only "that file does not exist yet" is tolerated; a real error inside the module is reported.
    if (err?.code === "ERR_MODULE_NOT_FOUND" && String(err.message).includes(path.basename(file))) return null;
    throw err;
  }
}

/**
 * Run one factory tick. Order: scouts, planner (per repo, throttled to tick_minutes), release,
 * weights, weekly retro, digest. Never throws. With an objective or self_improve configured, steps
 * "objective" (after release) and "self_improve" (before digest) are added.
 * @param {object} [deps] see buildTickDeps(); also runScouts, planGoals, releaseTick, retro overrides
 * @returns {Promise<{paused?:boolean, locked?:boolean, ran:string[], skipped:object[], errors:object[], scouts?:object, planned?:object[], release?:object, weights?:object, retro?:object}>}
 */
export async function tick(deps = {}) {
  const summary = { ran: [], skipped: [], errors: [] };
  let release = null;
  try {
    const d = { ...deps };
    d.config ??= loadConfig();
    d.ledger ??= ledgerLib;
    d.guard ??= guardLib;
    d.now ??= () => new Date();
    d.factoryCfg ??= d.config.factory;
    // Text for the digest: progress toward each repo's stated objective (docs/OBJECTIVES.md).
    d.objectiveProgress ??= () => objectiveProgress({ deps: d });
    const now = () => toDate(d.now);
    const ledger = d.ledger;
    const logError = (step, err, repo = null) => {
      const message = String(err?.message || err).slice(0, 300);
      summary.errors.push({ step, repo, message });
      try {
        ledger.appendEvent({ type: "factory_error", step, repo, message });
      } catch {
        /* nothing else we can do */
      }
    };

    let status = factoryPaused(d);
    if (status.paused) {
      logPaused(d, "tick", status);
      return { ...summary, paused: true };
    }
    release = acquireLock(now());
    if (!release) {
      summary.skipped.push({ step: "tick", reason: "locked" });
      return { ...summary, locked: true };
    }

    // Re-check the kill switch between steps; returns true when the tick must stop.
    const halted = (where) => {
      status = factoryPaused(d);
      if (status.paused) logPaused(d, where, status);
      return status.paused;
    };
    let stopped = false;
    const step = async (name, fn) => {
      if (stopped || halted(name)) {
        stopped = true;
        summary.paused = true;
        return false;
      }
      try {
        await fn();
        summary.ran.push(name);
      } catch (err) {
        logError(name, err);
      }
      return true;
    };

    // 1. scouts (SCOUTS agent, factory/backlog.mjs)
    await step("scouts", async () => {
      const runScouts = await lazy("./backlog.mjs", d.runScouts, "runScouts");
      if (!runScouts) return void summary.skipped.push({ step: "scouts", reason: "module_missing" });
      summary.scouts = await runScouts(d);
    });

    // 2. planner (PLANNER agent, factory/planner.mjs), at most once per tick_minutes per repo
    await step("planner", async () => {
      const planGoals = await lazy("./planner.mjs", d.planGoals, "planGoals");
      if (!planGoals) return void summary.skipped.push({ step: "planner", reason: "module_missing" });
      const state = readLoopState();
      const everyMs = (d.config.factory?.tick_minutes ?? 60) * 60_000 * PLAN_TOLERANCE;
      summary.planned = [];
      for (const repo of Object.keys(d.config.repos || {})) {
        const repoCfg = repoConfig(d.config, repo);
        if (!repoCfg) continue;
        const last = Date.parse(state.lastPlanned[repo] || "");
        if (!Number.isNaN(last) && now().getTime() - last < everyMs) {
          summary.skipped.push({ step: "planner", repo, reason: "throttled" });
          continue;
        }
        if (halted("planner")) break;
        try {
          summary.planned.push({ repo, ...(await planGoals({ repo, repoCfg, deps: d })) });
        } catch (err) {
          logError("planner", err, repo);
        }
        state.lastPlanned[repo] = now().toISOString();
        writeLoopState(state);
      }
    });

    // 3. release (policy gate)
    await step("release", async () => {
      summary.release = await (d.releaseTick ?? releaseTick)(d);
    });

    // 3b. objectives (docs/OBJECTIVES.md): metric snapshot, experiments for newly merged factory PRs,
    // judging. Runs only when a repo has an `objective`, so other setups see no new step.
    if (Object.keys(d.config.repos || {}).some((r) => repoConfig(d.config, r)?.objective)) {
      await step("objective", async () => {
        const events = ledger.readEvents({ since: new Date(now().getTime() - 62 * 24 * 3600 * 1000) });
        const tasks = await Promise.resolve()
          .then(() => (d.queue ?? queueLib).list({}))
          .catch(() => []);
        summary.objective = await (d.runObjectiveTick ?? runObjectiveTick)({ deps: d, events, tasks, onError: logError });
      });
    }

    // 4. learn: merge rates -> weights the scouts read next tick
    await step("learn", async () => {
      const events = ledger.readEvents({ since: new Date(now().getTime() - 31 * 24 * 3600 * 1000) });
      const tasks = await Promise.resolve()
        .then(() => (d.queue ?? queueLib).list({}))
        .catch(() => []);
      const weights = computeWeights({ events, tasks, now: now() });
      writeWeights(weights, { now: now() });
      summary.weights = { byScout: weights.byScout, byKind: weights.byKind };
    });

    // 5. weekly retro (first run only starts the clock)
    await step("retro", async () => {
      const state = readLoopState();
      const last = Date.parse(state.lastRetro || "");
      if (Number.isNaN(last)) {
        state.lastRetro = now().toISOString();
        writeLoopState(state);
        return void summary.skipped.push({ step: "retro", reason: "clock_started" });
      }
      if (now().getTime() - last < RETRO_EVERY_MS) return void summary.skipped.push({ step: "retro", reason: "not_due" });
      const events = ledger.readEvents({ since: new Date(now().getTime() - 31 * 24 * 3600 * 1000) });
      const tasks = await Promise.resolve()
        .then(() => (d.queue ?? queueLib).list({}))
        .catch(() => []);
      const r = await (d.retro ?? retro)({
        events,
        tasks,
        deps: { runClaude: d.runClaude, claudeDeps: d.claudeDeps, guard: d.guard, ledger, now: now() },
      });
      state.lastRetro = now().toISOString();
      writeLoopState(state);
      summary.retro = { file: r.file, model_status: r.model_status };
    });

    // 5b. self-improvement (docs/OBJECTIVES.md): weekly proposals; approved prompt changes are applied
    // here, only after the oversight gate said proceed. Runs only when a repo enables `self_improve`.
    const selfImproveRepos = Object.keys(d.config.repos || {}).filter((r) => repoConfig(d.config, r)?.self_improve?.enabled);
    if (selfImproveRepos.length) {
      await step("self_improve", async () => {
        const mod = await import("./self-improve.mjs");
        summary.self_improve = { settled: await (d.settleProposals ?? mod.settleProposals)({ deps: d }), proposed: [] };
        for (const repo of selfImproveRepos) {
          if (halted("self_improve")) break;
          try {
            const r = await (d.proposeImprovements ?? mod.proposeImprovements)({ repo, repoCfg: repoConfig(d.config, repo), deps: d });
            summary.self_improve.proposed.push({ repo, status: r.status, proposal_path: r.proposal_path });
          } catch (err) {
            logError("self_improve", err, repo);
          }
        }
      });
    }

    // 6. digest (docs/OVERSIGHT.md): tells the human what happened; sent at most every oversight.digest.every_hours
    await step("digest", async () => {
      const r = await (d.sendDigest ?? sendDigest)({ ...d, now: d.now });
      summary.digest = { sent: Boolean(r?.sent), reason: r?.reason ?? null };
      if (String(r?.reason ?? "").startsWith("error")) throw new Error(`digest failed: ${r.reason}`);
    });

    try {
      ledger.appendEvent({ type: "factory_tick", ran: summary.ran, errors: summary.errors.length, skipped: summary.skipped.length });
    } catch {
      /* best effort */
    }
  } catch (err) {
    summary.errors.push({ step: "tick", repo: null, message: String(err?.message || err).slice(0, 300) });
    try {
      (deps.ledger ?? ledgerLib).appendEvent({ type: "factory_error", step: "tick", repo: null, message: String(err?.message || err).slice(0, 300) });
    } catch {
      /* ledger unavailable */
    }
  } finally {
    try {
      release?.();
    } catch {
      /* best effort */
    }
  }
  return summary;
}

// ------------------------------------------------------------------ main

function sleep(ms, signal) {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    signal.addEventListener("abort", () => {
      clearTimeout(t);
      resolve();
    });
  });
}

/**
 * CLI entry. `--once` runs a single tick and exits; otherwise ticks every factory.tick_minutes
 * until SIGINT or SIGTERM.
 * @param {string[]} [argv]
 * @returns {Promise<number>} exit code
 */
export async function main(argv = process.argv.slice(2)) {
  const once = argv.includes("--once");
  const unknown = argv.filter((a) => a !== "--once");
  if (unknown.length) {
    process.stderr.write(`usage: node factory/loop.mjs [--once]\n`);
    return 2;
  }
  const ac = new AbortController();
  for (const sig of ["SIGINT", "SIGTERM"]) process.once(sig, () => ac.abort());
  do {
    let deps;
    try {
      deps = buildTickDeps();
    } catch (err) {
      process.stderr.write(`factory: ${err.message}\n`);
      return 1;
    }
    const s = await tick(deps);
    process.stdout.write(
      `factory tick: ran=[${s.ran.join(",")}] errors=${s.errors.length}${s.paused ? " paused" : ""}${s.locked ? " locked" : ""}\n`,
    );
    if (once || ac.signal.aborted) break;
    await sleep((deps.config.factory?.tick_minutes ?? 60) * 60_000, ac.signal);
  } while (!ac.signal.aborted);
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().then((code) => process.exit(code));
}
