#!/usr/bin/env node
// agentctl: thin command line front end. Every subcommand loads its module
// with a dynamic import so a missing or broken module produces a clear error
// instead of a crash. Exit codes: 0 ok, 1 error, 2 usage.
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export const USAGE = `usage: agentctl <command> [options]

commands:
  poll [--loop]                  look for new work on GitHub once (--loop: keep polling every schedule.poll_seconds)
  turbo [on|off|status] [--until HH:MM|ISO] [--concurrency N] [--runs N] [--poll S] [--worker S] [--tick M]
                                 run at maximum frequency until a deadline, then fall back by itself
  autofix-backfill [--repo owner/name] [--dry]
                                 one-time scan of every open agent PR: queue the review auto-fix follow-ups the poll
                                 would (ignores the per-day cap once; --dry changes nothing)
  work [--once]                  run the worker (loop, or one pass with --once)
  queue [--status <status>]      list tasks
  enqueue <repo> <title> [--body <text>]
                                 create a manual task (repo must be enabled in config)
  cancel <task-id>               drop a queued task before it runs (running or finished tasks are left alone)
  report [--out <file>]          write the HTML report
  pause <hours>                  stop starting new runs for N hours
  resume                         clear a pause
  deployed <owner/repo> [--through <pr>]  record a deploy: that repo's merged PRs go from cv:merged to cv:deployed (deploys nothing),
                                 then print which of them still need a hands-on check
  deploy-notes <owner/repo> [--json]
                                 merged PRs riding the next deploy (cv:merged, not cv:deployed), oldest first, split into
                                 "Check after deploying" (with what to try) and "Covered by tests". Markdown on stdout
  checked <owner/repo> <pr> pass|fail [--note <text>] [--dry]
                                 record a hands-on check after deploy: pass gives cv:checked; fail gives cv:check-failed
                                 and opens a "Regression after deploy" bug issue the factory picks up. One JSON line
  decide <owner/repo> <pr> approve|retry|close [--note <text>] [--dry]
                                 apply the owner's decision on a PR: approve (accept its risk and findings; the
                                 merge gate still needs a passing verification, CI and the rest), retry (2 more fix
                                 attempts) or close (close it, delete its claude/ branch). Prints one JSON line.
                                 --dry reads and prints what it would do, writes nothing
  config-check                   validate config, gh login and the claude binary
  factory [--once]               run the factory tick (scouts, planner, release policy, learning)
  factory status                 show weights, open proposals and the last tick
  factory proposals              list the factory's self-improvement proposals and their approval state
  factory rollback-prompt <name> restore a prompt's previous version (or the shipped one); human-run
  factory digest [--send]        print the digest (--send: deliver it now through the notify command)
  approvals                      list approval requests waiting for a human (docs/OVERSIGHT.md)
  new <name> --spec-file <file> [--owner <login>]
                                 bootstrap a new private repo from a spec, then plan it
  install | uninstall | print-launchd
                                 manage the macOS launchd jobs
  status                         queue, runs today, quota pause, resources, recent events
  resources                      show what the factory needs (GitHub budget, disk, memory, phone) and what is missing
  help                           show this text

exit codes: 0 ok, 1 error, 2 usage`;

class CtlError extends Error {}
class UsageError extends Error {}

/**
 * Minimal option parser. `spec` maps flag name to "bool" or "string".
 * @param {string[]} args
 * @param {Record<string,"bool"|"string">} spec
 * @returns {{positional:string[], flags:Record<string,string|boolean>}}
 */
export function parseArgs(args, spec = {}) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (!a.startsWith("--")) {
      positional.push(a);
      continue;
    }
    const eq = a.indexOf("=");
    const name = eq === -1 ? a.slice(2) : a.slice(2, eq);
    const kind = spec[name];
    if (!kind) throw new UsageError(`unknown option: --${name}`);
    if (kind === "bool") {
      flags[name] = true;
    } else {
      const value = eq === -1 ? args[++i] : a.slice(eq + 1);
      if (value === undefined) throw new UsageError(`--${name} needs a value`);
      flags[name] = value;
    }
  }
  return { positional, flags };
}

async function loadModule(rel, io) {
  try {
    return await io.load(rel);
  } catch (err) {
    const first = String(err?.message ?? err).split("\n")[0];
    if (err?.code === "ERR_MODULE_NOT_FOUND" || err?.code === "ENOENT") {
      throw new CtlError(`module ${rel} is not available (${first}). Is the install complete?`);
    }
    throw new CtlError(`module ${rel} failed to load: ${first}`);
  }
}

function onPath(bin, env = process.env) {
  const isExec = (p) => {
    try {
      fs.accessSync(p, fs.constants.X_OK);
      return fs.statSync(p).isFile();
    } catch {
      return false;
    }
  };
  if (bin.includes("/")) return isExec(bin) ? bin : null;
  const exts = process.platform === "win32" ? (env.PATHEXT || ".EXE;.CMD").split(";") : [""];
  for (const dir of (env.PATH || "").split(path.delimiter)) {
    if (!dir) continue;
    for (const ext of exts) {
      const p = path.join(dir, bin + ext);
      if (isExec(p)) return p;
    }
  }
  return null;
}

function defaultIo() {
  return {
    out: (s) => process.stdout.write(s + "\n"),
    err: (s) => process.stderr.write(s + "\n"),
    color: Boolean(process.stdout.isTTY) && !process.env.NO_COLOR,
    load: (rel) => import(pathToFileURL(path.join(ROOT, rel)).href),
    exec: (cmd, args) => {
      const r = spawnSync(cmd, args, { encoding: "utf8", timeout: 30_000 });
      return { code: r.error ? 127 : (r.status ?? 1), stdout: r.stdout || "", stderr: r.stderr || "" };
    },
    which: (bin) => onPath(bin),
    spawn: (file, args) => spawnSync(process.execPath, [file, ...args], { stdio: "inherit" }).status ?? 1,
    root: ROOT,
  };
}

function fmtTask(t) {
  const title = String(t.spec?.title ?? "").replace(/\s+/g, " ").slice(0, 60);
  return `${t.id}  ${String(t.status).padEnd(7)} ${String(t.kind).padEnd(9)} ${t.repo}  ${title}`;
}

async function cmdPoll(args, io) {
  const { flags } = parseArgs(args, { loop: "bool" });
  const { pollOnce } = await loadModule("router/poll.mjs", io);
  const cfgMod = flags.loop ? await loadModule("lib/config.mjs", io) : null;
  let stop = false;
  const onSig = () => {
    stop = true;
  };
  if (flags.loop) for (const s of ["SIGINT", "SIGTERM"]) process.once(s, onSig);
  do {
    try {
      const r = await pollOnce();
      io.out(`poll: enqueued ${r?.enqueued?.length ?? 0}, skipped ${r?.skipped?.length ?? 0}`);
      for (const s of r?.skipped ?? []) {
        // Say which repo and why: a bare "skipped: error" every poll hid two failing repos for days.
        const where = [s.repo, s.number ? `#${s.number}` : ""].filter(Boolean).join("");
        const why = s.error || s.why || "";
        io.out(`  skipped: ${s.reason ?? "unknown"}${where ? ` ${where}` : ""}${why ? `: ${String(why).replace(/\s+/g, " ").slice(0, 200)}` : ""}`);
      }
    } catch (err) {
      if (!flags.loop) throw err;
      io.err(`poll failed: ${String(err?.message ?? err).slice(0, 200)}`);
    }
    if (!flags.loop) break;
    let seconds = 300;
    try {
      seconds = cfgMod.loadConfig().schedule.poll_seconds;
    } catch {
      // keep the default
    }
    for (let waited = 0; waited < seconds && !stop; waited += 1) await new Promise((r) => setTimeout(r, 1000));
  } while (!stop);
  return 0;
}

/** "23:30" means today at 23:30 local time (tomorrow if already past); otherwise an ISO date. */
export function parseUntil(text, now = new Date()) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(text || "").trim());
  if (m) {
    const d = new Date(now);
    d.setHours(Number(m[1]), Number(m[2]), 0, 0);
    if (d <= now) d.setDate(d.getDate() + 1);
    return d;
  }
  const d = new Date(text);
  if (Number.isNaN(d.getTime())) throw new UsageError(`cannot read --until ${JSON.stringify(text)} (use HH:MM or an ISO time)`);
  return d;
}

async function cmdTurbo(args, io) {
  const { flags, positional } = parseArgs(args, { until: "string", concurrency: "string", runs: "string", poll: "string", worker: "string", tick: "string" });
  const ov = await loadModule("lib/overrides.mjs", io);
  const sub = positional[0] || "on";
  if (sub === "off") {
    ov.clearOverrides();
    io.out("turbo: off (configured rates are back in effect)");
    return 0;
  }
  if (sub === "status") {
    const o = ov.readOverrides();
    io.out(o ? `turbo: ON until ${o.until}\n${JSON.stringify(o.values, null, 2)}` : "turbo: off");
    return 0;
  }
  if (sub !== "on") throw new UsageError("turbo takes on, off or status");
  const values = { ...ov.TURBO_DEFAULTS };
  const num = (v, name) => {
    const n = Number(v);
    if (!Number.isFinite(n) || n <= 0) throw new UsageError(`--${name} must be a positive number`);
    return n;
  };
  if (flags.concurrency) values["limits.max_concurrent"] = num(flags.concurrency, "concurrency");
  if (flags.runs) values["limits.max_runs_per_day"] = num(flags.runs, "runs");
  if (flags.poll) values["schedule.poll_seconds"] = num(flags.poll, "poll");
  if (flags.worker) values["schedule.worker_seconds"] = num(flags.worker, "worker");
  if (flags.tick) values["factory.tick_minutes"] = num(flags.tick, "tick");
  const until = flags.until ? parseUntil(flags.until) : parseUntil("23:59");
  ov.writeOverrides({ until, values });
  const o = ov.readOverrides();
  io.out(`turbo: ON until ${o.until} (local ${new Date(o.until).toString()})`);
  io.out(JSON.stringify(o.values, null, 2));
  io.out("Running jobs pick this up on their next cycle; no restart needed. Undo early with: agentctl turbo off");
  return 0;
}

/** One-time backfill of the review auto-fix loop over all open agent PRs (docs/ROUTER.md "Review auto-fix"). */
async function cmdAutofixBackfill(args, io) {
  const { flags, positional } = parseArgs(args, { repo: "string", dry: "bool" });
  if (positional.length) throw new UsageError("autofix-backfill takes no positional arguments (use --repo owner/name)");
  const repo = flags.repo ?? null;
  if (repo !== null && !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) throw new UsageError(`--repo must look like owner/name, got ${JSON.stringify(repo)}`);
  const { autofixBackfill } = await loadModule("router/poll.mjs", io);
  const r = await autofixBackfill({}, { repo, dry: Boolean(flags.dry) });
  if (r.error) {
    io.err(`autofix-backfill: ${r.error}`);
    return 1;
  }
  io.out(`autofix-backfill${r.dry ? " (dry run, nothing changed)" : ""}`);
  for (const rp of r.repos) {
    io.out(`${rp.repo}: ${rp.open} open PR(s), ${rp.candidates} agent PR(s) considered`);
    for (const row of rp.rows) {
      const who = row.pr === null ? "  (repo)" : `  #${row.pr}`;
      io.out(`${who} ${row.outcome}: ${row.reason}${row.action && row.action !== row.reason ? ` (${row.action})` : ""}`);
    }
  }
  const t = r.totals;
  io.out(`summary: ${r.dry ? `would enqueue ${t.would_enqueue}` : `enqueued ${t.enqueued}`}, deferred ${t.deferred}, skipped ${t.skipped}, clean ${t.clean}`);
  if (t.deferred) io.out("deferred PRs are not marked handled: the normal poll retries them (quota pause, max_runs_per_day).");
  return 0;
}

async function cmdWork(args, io) {
  const { flags } = parseArgs(args, { once: "bool" });
  const mod = await loadModule("worker/daemon.mjs", io);
  if (flags.once) {
    const r = await mod.runOnce({});
    io.out(`work: ran ${r?.ran ?? 0} task(s)`);
    return 0;
  }
  await mod.main();
  return 0;
}

async function cmdQueue(args, io) {
  const { flags, positional } = parseArgs(args, { status: "string" });
  if (positional.length) throw new UsageError("queue takes no positional arguments");
  const queue = await loadModule("lib/queue.mjs", io);
  const filter = flags.status ? { status: flags.status } : {};
  const tasks = await queue.list(filter);
  if (tasks.length === 0) io.out("queue: no tasks" + (flags.status ? ` with status ${flags.status}` : ""));
  for (const t of tasks) io.out(fmtTask(t));
  return 0;
}

async function cmdEnqueue(args, io) {
  const { positional, flags } = parseArgs(args, { body: "string" });
  if (positional.length < 2) throw new UsageError("enqueue needs <repo> and <title>");
  if (positional.length > 2) throw new UsageError("enqueue takes exactly <repo> <title>; quote the title");
  const [repo, title] = positional;
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) throw new UsageError(`repo must look like owner/name, got ${JSON.stringify(repo)}`);
  const cfgMod = await loadModule("lib/config.mjs", io);
  const config = cfgMod.loadConfig();
  if (!cfgMod.repoConfig(config, repo)) {
    io.err(`enqueue: ${repo} is not enabled in the config; refusing`);
    return 1;
  }
  const queue = await loadModule("lib/queue.mjs", io);
  const slug =
    title
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 30)
      .replace(/-+$/g, "") || "task";
  const task = await queue.enqueue({
    kind: "issue",
    repo,
    dedupe_key: `manual:${repo}:${Date.now()}`,
    source: { type: "manual", actor: config.owner_login },
    spec: { title, body: flags.body ?? "", branch_hint: slug },
  });
  if (!task) {
    io.err("enqueue: a task with the same key already exists");
    return 1;
  }
  io.out(`enqueued ${task.id} for ${repo}`);
  return 0;
}

async function cmdCancel(args, io) {
  const { positional } = parseArgs(args, {});
  if (positional.length !== 1) throw new UsageError("cancel needs exactly one <task-id>");
  const id = positional[0];
  if (!/^[A-Za-z0-9_.-]+$/.test(id) || id.startsWith(".")) throw new UsageError(`invalid task id: ${JSON.stringify(id)}`);
  const queue = await loadModule("lib/queue.mjs", io);
  const task = await queue.cancel(id);
  if (!task) {
    const cur = await queue.get(id);
    io.err(cur ? `cancel: ${id} is ${cur.status}, not queued; left unchanged` : `cancel: no such task ${id}`);
    return 1;
  }
  io.out(`cancelled ${task.id} (now skipped; the same trigger will not re-enqueue for 24h)`);
  return 0;
}

const REPO_ARG_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

/** A repo of the config with PR state tags on, or a CtlError. */
async function taggedRepoConfig(repo, io) {
  const { loadConfig } = await loadModule("lib/config.mjs", io);
  const rc = loadConfig().repos?.[repo];
  if (!rc || rc.enabled === false) throw new CtlError(`${repo} is not an enabled repo in the config`);
  if (!rc.pr_tags?.enabled) throw new CtlError(`${repo} does not use PR state tags (pr_tags.enabled is off)`);
  return rc;
}

async function cmdDeployed(args, io) {
  const { positional, flags } = parseArgs(args, { through: "string" });
  if (positional.length !== 1 || !REPO_ARG_RE.test(positional[0])) throw new UsageError("deployed needs exactly one <owner/repo>");
  const repo = positional[0];
  let through = null;
  if (flags.through !== undefined) {
    through = Number(flags.through);
    if (!Number.isInteger(through) || through < 1) throw new UsageError("--through needs a pull request number");
  }
  const rc = await taggedRepoConfig(repo, io);
  const { markDeployed } = await loadModule("lib/pr-deploy.mjs", io);
  const ledger = await loadModule("lib/ledger.mjs", io);
  const ghDeps = io.github ? { github: io.github } : {};
  const { marked, left, prs = [] } = await markDeployed({ repo, through }, { ...ghDeps, appendEvent: ledger.appendEvent });
  io.out(marked.length ? `recorded as deployed: ${marked.map((n) => `#${n}`).join(", ")}` : "nothing to record: no merged pull request carries cv:merged");
  if (left.length) io.out(`left as cv:merged (merged after #${through}): ${left.map((n) => `#${n}`).join(", ")}`);
  if (prs.length) {
    // The deployer sees, at the moment of the deploy, what in it nobody has exercised yet.
    const dc = await loadModule("lib/deploy-check.mjs", io);
    try {
      const rows = await dc.deployNoteRows({ repo, prs, rc }, ghDeps);
      io.out("");
      io.out(dc.renderDeployNotes({ repo, rows, heading: `Just deployed: ${repo}` }));
    } catch (err) {
      io.err(`deployed: recorded, but the check list could not be read: ${String(err?.message || err).slice(0, 200)} (run agentctl deploy-notes later; the labels are on the PRs)`);
    }
  }
  return 0;
}

async function cmdDeployNotes(args, io) {
  const { positional, flags } = parseArgs(args, { json: "bool" });
  if (positional.length !== 1 || !REPO_ARG_RE.test(positional[0])) throw new UsageError("deploy-notes needs exactly one <owner/repo>");
  const repo = positional[0];
  const rc = await taggedRepoConfig(repo, io);
  const dc = await loadModule("lib/deploy-check.mjs", io);
  const notes = await dc.deployNotes({ repo, rc }, io.github ? { github: io.github } : {});
  io.out(flags.json ? JSON.stringify({ repo, prs: notes.rows }) : notes.markdown);
  return 0;
}

async function cmdChecked(args, io) {
  const { positional, flags } = parseArgs(args, { note: "string", dry: "bool" });
  if (positional.length !== 3) throw new UsageError("checked needs <owner/repo> <pr> pass|fail");
  const [repo, prText, result] = positional;
  if (!REPO_ARG_RE.test(repo)) throw new UsageError("checked needs <owner/repo>");
  const number = Number(prText);
  if (!Number.isInteger(number) || number < 1) throw new UsageError("checked needs a pull request number");
  if (!["pass", "fail"].includes(result)) throw new UsageError("the result must be pass or fail");
  const dry = Boolean(flags.dry);
  const fail = (error) => {
    io.out(JSON.stringify({ ok: false, dry, repo, pr: number, result, error: String(error).slice(0, 300) }));
    return 1;
  };
  const { loadConfig } = await loadModule("lib/config.mjs", io);
  const rc = loadConfig().repos?.[repo];
  if (!rc) return fail(`${repo} is not in the config`);
  const dc = await loadModule("lib/deploy-check.mjs", io);
  const ledger = dry ? null : await loadModule("lib/ledger.mjs", io);
  try {
    const out = await dc.recordCheck(
      { repo, number, result, note: flags.note || "", dry, rc, now: new Date() },
      { ...(io.github ? { github: io.github } : {}), ...(ledger ? { appendEvent: ledger.appendEvent } : {}) },
    );
    io.out(JSON.stringify(out));
    return 0;
  } catch (err) {
    return fail(err?.message || err);
  }
}

async function cmdDecide(args, io) {
  const { positional, flags } = parseArgs(args, { note: "string", dry: "bool" });
  if (positional.length !== 3) throw new UsageError("decide needs <owner/repo> <pr> approve|retry|close");
  const [repo, prText, action] = positional;
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) throw new UsageError("decide needs <owner/repo>");
  const number = Number(prText);
  if (!Number.isInteger(number) || number < 1) throw new UsageError("decide needs a pull request number");
  if (!["approve", "retry", "close"].includes(action)) throw new UsageError("the decision must be approve, retry or close");
  const dry = Boolean(flags.dry);
  // Every outcome, a refusal included, is one JSON line on stdout, so a page or script can read it.
  const fail = (error) => {
    io.out(JSON.stringify({ ok: false, dry, repo, pr: number, action, error: String(error).slice(0, 300) }));
    return 1;
  };
  const { loadConfig } = await loadModule("lib/config.mjs", io);
  const rc = loadConfig().repos?.[repo];
  if (!rc) return fail(`${repo} is not in the config`);
  const decide = await loadModule("lib/owner-decision.mjs", io);
  const ledger = dry ? null : await loadModule("lib/ledger.mjs", io);
  try {
    const result = await decide.applyDecision(
      { repo, number, action, note: flags.note || "", dry, allowedActors: rc.allowed_actors || [], now: new Date() },
      { ...(io.github ? { github: io.github } : {}), ...(ledger ? { appendEvent: ledger.appendEvent } : {}) },
    );
    io.out(JSON.stringify(result));
    return 0;
  } catch (err) {
    return fail(err?.message || err);
  }
}

async function cmdReport(args, io) {
  const { flags } = parseArgs(args, { out: "string" });
  const { writeReport } = await loadModule("dashboard/report.mjs", io);
  const file = await writeReport(flags.out);
  io.out(`report written to ${file}`);
  return 0;
}

async function cmdPause(args, io) {
  const { positional } = parseArgs(args, {});
  if (positional.length !== 1) throw new UsageError("pause needs <hours>");
  const hours = Number(positional[0]);
  if (!Number.isFinite(hours) || hours <= 0 || hours > 24 * 14) throw new UsageError("hours must be a number greater than 0 and at most 336");
  const guard = await loadModule("lib/guard.mjs", io);
  const until = guard.setQuotaPause(hours);
  io.out(`paused until ${until}`);
  return 0;
}

async function cmdResume(args, io) {
  parseArgs(args, {});
  const guard = await loadModule("lib/guard.mjs", io);
  guard.clearQuotaPause();
  io.out("resumed: no pause set");
  return 0;
}

async function cmdConfigCheck(args, io) {
  parseArgs(args, {});
  const paint = (code, s) => (io.color ? `\x1b[${code}m${s}\x1b[0m` : s);
  const ok = (s) => io.out(`${paint(32, "[ OK ]")} ${s}`);
  const bad = (s) => io.out(`${paint(31, "[FAIL]")} ${s}`);
  const warn = (s) => io.out(`${paint(33, "[WARN]")} ${s}`);
  let failures = 0;

  const cfgMod = await loadModule("lib/config.mjs", io);
  let config;
  try {
    config = cfgMod.loadConfig();
    ok(`config loaded (${Object.keys(config.repos).length} repo(s), owner ${config.owner_login})`);
  } catch (err) {
    bad(String(err.message ?? err));
    failures += 1;
  }

  if (config) {
    for (const [name, r] of Object.entries(config.repos)) {
      if (r.enabled === false) {
        io.out(`[ off ] ${name} (disabled)`);
        continue;
      }
      const problems = [];
      if (!r.allowed_actors?.length) problems.push("allowed_actors is empty");
      if (!r.default_branch) problems.push("default_branch missing");
      if (problems.length) {
        bad(`${name}: ${problems.join(", ")}`);
        failures += 1;
      } else {
        ok(`${name}: branch ${r.default_branch}, label ${r.label}, ${r.allowed_actors.length} allowed actor(s), ${r.test_commands?.length ?? 0} test command(s)`);
        if (!r.test_commands?.length) warn(`${name}: no test_commands; draft PRs will not report test results`);
      }
    }
  }

  const gh = io.exec("gh", ["auth", "status"]);
  if (gh.code === 0) ok("gh is signed in (gh auth status)");
  else {
    bad("gh is not signed in or not installed (run: gh auth login)");
    failures += 1;
  }

  // Model backend: check the llm block, and only require the claude binary when a role uses it.
  const llmMod = await loadModule("llm/index.mjs", io);
  const problems = llmMod.validateLlmConfig(config?.llm);
  for (const p of problems) {
    bad(`llm: ${p}`);
    failures += 1;
  }
  const roleProviders = llmMod.ROLES.map((r) => ({ role: r, cfg: llmMod.resolveProvider(config || {}, r) }));
  const used = [...new Set(roleProviders.map((x) => x.cfg.provider))];
  if (!problems.length) ok(`llm provider(s): ${used.join(", ")}`);
  for (const { cfg } of roleProviders.filter((x, i, a) => a.findIndex((y) => y.cfg.provider === x.cfg.provider && y.cfg.api_key_env === x.cfg.api_key_env) === i)) {
    if (cfg.api_key_env) {
      if (process.env[cfg.api_key_env]) ok(`${cfg.api_key_env} is set (value not shown)`);
      else warn(`${cfg.api_key_env} is not set in this shell; the launchd jobs need it in their environment`);
    }
  }
  if (used.includes("claude-code")) {
    const claudeBin = process.env.CLAUDE_BIN || "claude";
    const found = io.which(claudeBin);
    if (found) ok(`${claudeBin} found at ${found}`);
    else {
      bad(`${claudeBin} not found on PATH (install Claude Code and sign in)`);
      failures += 1;
    }
  }

  io.out(failures === 0 ? "config-check: all good" : `config-check: ${failures} problem(s)`);
  return failures === 0 ? 0 : 1;
}

async function cmdFactory(args, io) {
  const { flags, positional } = parseArgs(args, { once: "bool", send: "bool" });
  if (positional[0] === "digest") {
    const cfgMod = await loadModule("lib/config.mjs", io);
    const queue = await loadModule("lib/queue.mjs", io);
    const digest = await loadModule("factory/digest.mjs", io);
    const deps = { config: cfgMod.loadConfig(), queue };
    if (flags.send) {
      const r = await digest.sendDigest({ ...deps, force: true });
      io.out(r.text ?? "");
      io.out(r.sent ? `digest: sent (notify: ${r.notified ? "yes" : "no"}, comment: ${r.commented ? "yes" : "no"}${r.reason ? `, ${r.reason}` : ""})` : `digest: not sent (${r.reason})`);
      return r.sent ? 0 : 1;
    }
    io.out((await digest.buildDigest({ deps })).text);
    return 0;
  }
  if (positional[0] === "status") {
    const paths = await loadModule("lib/paths.mjs", io);
    const dir = path.join(paths.stateDir(), "factory");
    const read = (f) => {
      try {
        return fs.readFileSync(path.join(dir, f), "utf8");
      } catch {
        return null;
      }
    };
    const json = (f) => {
      try {
        return JSON.parse(read(f));
      } catch {
        return null;
      }
    };
    io.out(`factory state: ${dir}`);
    io.out(`paused: ${fs.existsSync(path.join(dir, "PAUSE")) ? "yes (PAUSE file present)" : "no"}`);
    io.out(`weights: ${JSON.stringify(json("weights.json")?.byScout ?? "none yet")}`);
    io.out(`planner: ${JSON.stringify(json("planner.json") ?? "no plans yet")}`);
    const prop = read("proposals.md");
    io.out(prop ? `proposals.md: ${prop.split("\n").length} lines (review it: ${path.join(dir, "proposals.md")})` : "proposals.md: none yet");
    return 0;
  }
  if (positional[0] === "proposals") {
    const si = await loadModule("factory/self-improve.mjs", io);
    const list = si.listProposals();
    if (!list.length) io.out("proposals: none yet (they appear when self_improve is enabled; see docs/OBJECTIVES.md)");
    for (const r of list) {
      io.out(`${r.id}  ${r.repo}  ${r.scope}${r.prompt ? `:${r.prompt}` : ""}  [${r.status}]  ${r.title}${r.request_url ? `\n    approval: ${r.request_url}` : ""}`);
    }
    return 0;
  }
  if (positional[0] === "rollback-prompt") {
    const name = positional[1];
    if (!name || positional.length !== 2) throw new UsageError("factory rollback-prompt needs exactly one <name>");
    const prompts = await loadModule("factory/prompts.mjs", io);
    const r = prompts.rollbackPrompt(name);
    io.out(r.restored === "none" ? `rollback-prompt: ${name} has no override, nothing to do` : `rollback-prompt: ${name} restored to ${r.restored === "shipped" ? "the shipped prompt" : `the previous override (${r.from})`}`);
    return 0;
  }
  const mod = await loadModule("factory/loop.mjs", io);
  return await mod.main(flags.once ? ["--once"] : []);
}

async function cmdApprovals(args, io) {
  parseArgs(args, {});
  const cfgMod = await loadModule("lib/config.mjs", io);
  const oversight = await loadModule("factory/oversight.mjs", io);
  const config = cfgMod.loadConfig();
  const list = await oversight.pendingApprovals({ config });
  if (!list.length) {
    io.out("approvals: nothing is waiting for you");
    return 0;
  }
  io.out(`approvals: ${list.length} waiting (reply /approve or /deny as the first line of a comment)`);
  for (const p of list) io.out(`  ${p.repo}  ${p.action}  ${p.age_hours} h old${p.expires_at ? `, expires ${p.expires_at}` : ""}  ${p.request_url}`);
  return 0;
}

async function cmdNew(args, io) {
  const { flags, positional } = parseArgs(args, { "spec-file": "string", owner: "string" });
  const name = positional[0];
  if (!name || !flags["spec-file"]) throw new UsageError("new needs <name> and --spec-file <file>");
  const spec = fs.readFileSync(String(flags["spec-file"]), "utf8");
  const owner = String(flags.owner || io.exec("gh", ["api", "user", "--jq", ".login"]).stdout.trim());
  const mod = await loadModule("factory/bootstrap.mjs", io);
  const r = await mod.newProject({ name, owner, spec, visibility: "private", deps: {} });
  io.out(`new: created ${r.repo_url}`);
  if (r.config_snippet) io.out(`add this to config/repos.json to let the factory work on it:\n${JSON.stringify(r.config_snippet, null, 2)}`);
  return 0;
}

async function cmdLaunchd(cmd, args, io) {
  parseArgs(args, {});
  const flag = { install: "--install", uninstall: "--uninstall", "print-launchd": "--print" }[cmd];
  const file = path.join(io.root, "router", "install-launchd.mjs");
  if (!fs.existsSync(file)) throw new CtlError("module router/install-launchd.mjs is not available. Is the install complete?");
  return io.spawn(file, [flag]);
}

/** State of every resource as plain text. Never fails: a broken check is reported as a line, exit code stays 0. */
async function cmdResources(args, io) {
  parseArgs(args, {});
  const mod = await loadModule("lib/resources.mjs", io);
  const cfgMod = await loadModule("lib/config.mjs", io);
  let config = null;
  try {
    config = cfgMod.loadConfig();
  } catch (err) {
    io.out(`(config not loaded: ${String(err?.message ?? err).split("\n")[0]}; using defaults)`);
  }
  const need = config?.resources?.require_before_claim ?? mod.DEFAULT_REQUIRE_BEFORE_CLAIM;
  for (const r of await mod.describeResources({ config, ...(io.resourceDeps || {}) })) {
    const gate = need.includes(r.name) ? " [required before claiming a task]" : "";
    io.out(`${r.name.padEnd(7)} ${r.state === "ok" ? "ok     " : "missing"}  ${r.detail}${gate}`);
    if (!r.ok) io.out(`        retry: ${Number.isFinite(r.retry_after_s) ? `look again in ${Math.max(1, Math.ceil(r.retry_after_s / 60))} min` : "no estimate"}${r.reason ? ` (${r.reason})` : ""}`);
  }
  return 0;
}

async function cmdStatus(args, io) {
  parseArgs(args, {});
  const queue = await loadModule("lib/queue.mjs", io);
  const ledger = await loadModule("lib/ledger.mjs", io);
  const guard = await loadModule("lib/guard.mjs", io);
  const cfgMod = await loadModule("lib/config.mjs", io);

  const counts = { queued: 0, running: 0, done: 0, failed: 0, skipped: 0 };
  for (const t of await queue.list({})) counts[t.status] = (counts[t.status] ?? 0) + 1;
  io.out("queue: " + Object.entries(counts).map(([k, v]) => `${k}=${v}`).join(" "));

  let cap = "?";
  try {
    cap = String(cfgMod.loadConfig().limits.max_runs_per_day);
  } catch {
    cap = "? (config not loaded)";
  }
  io.out(`runs today: ${await ledger.runsToday()} of ${cap}`);
  if (typeof ledger.lightRunsToday === "function") io.out(`review and lesson runs today (not counted): ${await ledger.lightRunsToday()}`);

  const q = await guard.quotaPaused();
  io.out(q.paused ? `quota pause: until ${q.until}` : "quota pause: none");

  try {
    const res = await loadModule("lib/resources.mjs", io);
    let config = null;
    try {
      config = cfgMod.loadConfig();
    } catch {
      /* defaults */
    }
    const need = config?.resources?.require_before_claim ?? res.DEFAULT_REQUIRE_BEFORE_CLAIM;
    const check = await res.checkAll(need, config?.resources || {}, io.resourceDeps || {});
    const missing = check.results.filter((r) => !r.ok);
    io.out(missing.length ? `resources: waiting for ${missing.map(res.waitingText).join("; ")}` : "resources: ok");
  } catch (err) {
    io.out(`resources: unknown (${String(err?.message ?? err).split("\n")[0]})`);
  }

  const events = (await ledger.readEvents({})).slice(-5);
  io.out("last events:");
  if (events.length === 0) io.out("  (none)");
  for (const e of events) io.out(`  ${e.ts}  ${e.type}  ${e.repo ?? "-"}  ${e.task_id ?? "-"}`);
  return 0;
}

/**
 * Run agentctl. Returns the exit code instead of exiting so tests can call it.
 * @param {string[]} argv arguments after the script name
 * @param {object} [overrides] injectable io: out, err, load, exec, which, spawn, color, root
 * @returns {Promise<number>}
 */
export async function main(argv, overrides = {}) {
  const io = { ...defaultIo(), ...overrides };
  const [cmd, ...rest] = argv;
  try {
    switch (cmd) {
      case undefined:
      case "help":
      case "--help":
      case "-h":
        (cmd === undefined ? io.err : io.out)(USAGE);
        return cmd === undefined ? 2 : 0;
      case "poll":
        return await cmdPoll(rest, io);
      case "turbo":
        return await cmdTurbo(rest, io);
      case "autofix-backfill":
        return await cmdAutofixBackfill(rest, io);
      case "work":
        return await cmdWork(rest, io);
      case "queue":
        return await cmdQueue(rest, io);
      case "enqueue":
        return await cmdEnqueue(rest, io);
      case "cancel":
        return await cmdCancel(rest, io);
      case "report":
        return await cmdReport(rest, io);
      case "pause":
        return await cmdPause(rest, io);
      case "resume":
        return await cmdResume(rest, io);
      case "deployed":
        return await cmdDeployed(rest, io);
      case "decide":
        return await cmdDecide(rest, io);
      case "deploy-notes":
        return await cmdDeployNotes(rest, io);
      case "checked":
        return await cmdChecked(rest, io);
      case "config-check":
        return await cmdConfigCheck(rest, io);
      case "factory":
        return await cmdFactory(rest, io);
      case "approvals":
        return await cmdApprovals(rest, io);
      case "new":
        return await cmdNew(rest, io);
      case "install":
      case "uninstall":
      case "print-launchd":
        return await cmdLaunchd(cmd, rest, io);
      case "status":
        return await cmdStatus(rest, io);
      case "resources":
        return await cmdResources(rest, io);
      default:
        io.err(`unknown command: ${cmd}\n\n${USAGE}`);
        return 2;
    }
  } catch (err) {
    if (err instanceof UsageError) {
      io.err(`${cmd}: ${err.message}\n\n${USAGE}`);
      return 2;
    }
    io.err(`${cmd}: ${err instanceof CtlError ? err.message : String(err?.message ?? err)}`);
    return 1;
  }
}

function isMain() {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMain()) {
  main(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
