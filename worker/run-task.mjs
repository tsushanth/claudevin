// Runs one implementation task end to end: worktree, claude, guards, tests, commit, push, draft PR.
// Only this harness runs `git push` and creates the pull request; the model never does.
import fs from "node:fs";
import path from "node:path";
import { run as realRun } from "../lib/exec.mjs";
import { ensureDirs, repoSlug } from "../lib/paths.mjs";
import { loadConfig, repoConfig } from "../lib/config.mjs";
import * as guardLib from "../lib/guard.mjs";
import * as githubLib from "../lib/github.mjs";
import * as ledgerLib from "../lib/ledger.mjs";
import * as queueLib from "../lib/queue.mjs";
import { defaultAllowedTools, defaultDisallowedTools } from "./claude-runner.mjs";
import { runLLM } from "../llm/index.mjs";
import { buildSettings, writeSettings } from "./sandbox-settings.mjs";
import { resolveOversight, requiresApproval, inform, AWAITING_LABEL } from "../factory/oversight.mjs";

const MAX_QUOTA_ATTEMPTS = 3;
/** Every comment the harness posts starts with this line so the router never reacts to it. */
// One lock per repo, in this process: tasks for the same repo take turns on the shared bare cache.
const repoLocks = new Map();
export async function lockRepo(slug) {
  const prev = repoLocks.get(slug) || Promise.resolve();
  let release;
  const next = new Promise((r) => (release = r));
  const tail = prev.then(() => next);
  repoLocks.set(slug, tail);
  await prev;
  return () => {
    release();
    if (repoLocks.get(slug) === tail) repoLocks.delete(slug);
  };
}

export const NOTE_MARKER = "<!-- claudevin:note -->";
const CONTINUE_BRANCH_RE = /^claude\/[A-Za-z0-9._\/-]+$/;
const SYSTEM_APPEND =
  "You are running headless inside an automated harness. Do not commit, push or open a pull request; " +
  "the harness does that. Do not use the network. Stop when the task is done.";

/** Identity used for task commits (no operator identity). */
export const COMMIT_IDENTITY = ["-c", "user.name=claudevin", "-c", "user.email=noreply@users.noreply.github.com"];

function tail(text, max = 3000) {
  const s = String(text || "").trim();
  return s.length > max ? "..." + s.slice(s.length - max) : s;
}

function clip(text, max) {
  const s = String(text || "").trim();
  return s.length > max ? s.slice(0, max) + "..." : s;
}

/**
 * Lower case slug for branch names.
 * @param {string} s
 * @returns {string}
 */
export function slugify(s) {
  const out = String(s || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40)
    .replace(/-+$/g, "");
  return out || "task";
}

/**
 * Branch name `claude/<kind>-<YYYYMMDD>-<slug>-<id suffix>`.
 * @param {object} task
 * @param {Date} now
 * @returns {string}
 */
export function branchName(task, now = new Date()) {
  const date = now.toISOString().slice(0, 10).replace(/-/g, "");
  const kind = slugify(task.kind || "task");
  const suffix = String(task.id || "").split("_").pop().replace(/[^A-Za-z0-9]/g, "").slice(0, 8).toLowerCase();
  const slug = slugify(task.spec?.branch_hint || task.spec?.title);
  return `claude/${kind}-${date}-${slug}${suffix ? "-" + suffix : ""}`;
}

async function defaultKnowledge() {
  const k = {};
  for (const f of ["store", "lessons", "wiki"]) {
    try {
      Object.assign(k, await import(`../knowledge/${f}.mjs`));
    } catch {
      /* module not available */
    }
  }
  return k;
}

/**
 * Fill in default dependencies. Everything with a side effect can be replaced.
 * @param {object} [deps]
 * @returns {Promise<object>}
 */
export async function resolveDeps(deps = {}) {
  const d = { ...deps };
  d.fs ??= fs;
  d.now ??= () => new Date();
  d.guard ??= guardLib;
  d.github ??= githubLib;
  d.ledger ??= ledgerLib;
  d.queue ??= queueLib;
  d.run ??= realRun; // runs the claude process
  d.runCmd ??= (cmd, args, o) => realRun(cmd, args, { ...o, scrubEnv: true }); // setup and test commands; o.env carries the repo env extras
  d.git ??= (args, o = {}) =>
    realRun("git", ["-c", "core.hooksPath=/dev/null", ...args], {
      cwd: o.cwd,
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
      timeoutMs: o.timeoutMs ?? 300_000,
    });
  d.runClaude ??= (opts, cd) => runLLM(opts, { ...cd, run: d.run, claudeBin: d.claudeBin, config: d.config });
  d.remoteUrl ??= (repo) => `https://github.com/${repo}.git`;
  d.config ??= loadConfig();
  d.paths ??= ensureDirs();
  d.knowledge ??= await defaultKnowledge();
  return d;
}

function makeResult(patch) {
  return {
    outcome: "failed",
    pr_url: null,
    branch: null,
    cost_usd: 0,
    turns: 0,
    duration_ms: 0,
    notes: "",
    reject_reason: null,
    ...patch,
  };
}

function addedLines(diff) {
  return String(diff || "")
    .split("\n")
    .filter((l) => l.startsWith("+") && !l.startsWith("+++"))
    .map((l) => l.slice(1))
    .join("\n");
}

function buildPrBody({ task, run, stat, tests, d }) {
  const lines = [];
  lines.push("<!-- claudevin:pr -->");
  // Machine-readable test result for the release policy. It must stay above the first "## " heading,
  // because the policy trusts this header only, not the model-written summary below.
  if (tests.status === "passing") lines.push("<!-- claudevin:tests=pass -->");
  else if (tests.status === "failing") lines.push("<!-- claudevin:tests=fail -->");
  lines.push(`Draft pull request opened by claudevin for task \`${task.id}\`.`);
  if (task.source?.url) lines.push(`Source: ${task.source.url}`);
  else if (task.source?.number) lines.push(`Source: #${task.source.number}`);
  lines.push("", "## Agent summary (written by the model, not verified)", "", clip(run.text, 1500) || "(no summary from the model)");
  const denied = Array.isArray(run.raw?.permission_denials) ? run.raw.permission_denials : [];
  if (denied.length) {
    lines.push("", "## Blocked tool calls", "", `The agent tried ${denied.length} call(s) that the permission rules blocked:`);
    for (const x of denied.slice(0, 5)) {
      const arg = clip(typeof x.tool_input === "string" ? x.tool_input : JSON.stringify(x.tool_input || {}), 120).replace(/\s+/g, " ");
      lines.push(`- ${clip(String(x.tool_name || "tool"), 30)}: \`${arg.replace(/`/g, "'")}\``);
    }
  }
  lines.push("", "## Tests (run by the harness after the agent finished; this is the authoritative result)", "");
  if (tests.status === "none") lines.push("No test commands are configured for this repo.");
  else if (tests.status === "passing") lines.push("Status: passing");
  else lines.push("Status: **tests failing** (this draft needs a human look)");
  if (tests.output) lines.push("", "```", tests.output, "```");
  lines.push("", "## Diff", "", "```", stat, "```");
  lines.push("", `Turns: ${run.turns}, cost: $${run.costUsd.toFixed(4)}. Review before merging; this agent never merges.`);
  let body = lines.join("\n");
  if (d.guard.scanForSecrets(body).length) {
    body = "<!-- claudevin:pr -->\nDraft pull request opened by claudevin. Summary and test output omitted: possible secret.";
  }
  return body;
}

/**
 * Run one task. Returns the task result; the caller (daemon) writes it to the queue
 * unless `result.requeued` is true.
 * @param {object} task
 * @param {object} [deps] injectable: config, git, gh, run, runCmd, runClaude, knowledge, now, fs, guard,
 *   github, ledger, queue, paths, remoteUrl, claudeBin
 * @returns {Promise<object>}
 */
export async function runTask(task, deps = {}) {
  const d = await resolveDeps(deps);
  const t0 = d.now().getTime();
  const done = (patch) => makeResult({ duration_ms: d.now().getTime() - t0, ...patch });
  let wt = null;
  let cache = null;

  const git = (args, cwd) => d.git(args, { cwd });
  const must = async (args, cwd) => {
    const r = await git(args, cwd);
    if (r.code !== 0) throw new Error(`git ${args[0]} failed: ${tail(r.stderr || r.stdout, 400)}`);
    return r.stdout;
  };

  try {
    const repoCfg = repoConfig(d.config, task.repo);
    if (!repoCfg) return done({ outcome: "rejected", reject_reason: "repo_not_enabled", notes: "repo is missing or disabled in config" });
    if (!/^[A-Za-z0-9_.-]+$/.test(String(task.id || ""))) return done({ outcome: "rejected", reject_reason: "bad_task_id", notes: "invalid task id" });
    if (["issue", "comment", "pr"].includes(task.source?.type) && !repoCfg.allowed_actors.includes(task.source?.actor)) {
      return done({ outcome: "rejected", reject_reason: "actor_not_allowed", notes: "source actor is not in allowed_actors" });
    }
    // Oversight approve_all: an issue the factory filed is claimed only once a human removed `awaiting-approval`
    // (the router already skips such issues; this covers a task queued before the label was applied).
    const oversight = resolveOversight(d.config, task.repo);
    if (oversight.mode === "approve_all" && ["issue", "scheduled"].includes(task.kind) && task.source?.type === "issue" && task.source.number) {
      const src = await d.github.getIssue(task.repo, task.source.number, { gh: d.gh });
      if ((src?.labels || []).some((l) => String(typeof l === "string" ? l : l?.name).toLowerCase() === AWAITING_LABEL)) {
        return done({ outcome: "rejected", reject_reason: "awaiting_approval", notes: "the source issue is waiting for approval (label awaiting-approval)" });
      }
    }

    const slug = repoSlug(task.repo);
    const defaultBranch = repoCfg.default_branch;
    // A comment on an existing agent PR continues that PR's branch instead of making a new one.
    const continueBranch = task.spec?.continue_branch || null;
    if (continueBranch && (!CONTINUE_BRANCH_RE.test(continueBranch) || continueBranch.includes("..") || continueBranch === defaultBranch)) {
      return done({ outcome: "rejected", reject_reason: "continue_branch_not_allowed", notes: "only existing claude/ branches can be continued" });
    }
    let branch = continueBranch || branchName(task, d.now());
    if (!branch.startsWith("claude/") || branch === defaultBranch) throw new Error("refusing unsafe branch name");
    const cfgLimits = d.config.limits || {};
    const maxTurns = task.limits?.max_turns ?? cfgLimits.max_turns ?? 40;
    const timeoutMs = task.limits?.timeout_ms ?? (cfgLimits.timeout_min ?? 20) * 60_000;
    const maxDiff = Math.min(task.limits?.max_diff_lines ?? Infinity, repoCfg.max_diff_lines ?? 150);

    // 1 and 2 run under a per-repo lock: parallel tasks for one repo would otherwise race to clone the
    // same cache directory and to modify the same bare repository.
    const releaseRepo = await lockRepo(slug);
    let wtReal;
    try {
      // 1. Bare cache clone and fetch.
      cache = path.join(d.paths.work, "_cache", slug);
      d.fs.mkdirSync(path.dirname(cache), { recursive: true });
      if (!d.fs.existsSync(path.join(cache, "HEAD"))) {
        d.fs.rmSync(cache, { recursive: true, force: true }); // a half-finished earlier clone
        await must(["clone", "--bare", "--quiet", d.remoteUrl(task.repo), cache]);
      }
      await must(["fetch", "--quiet", "--prune", "origin", `+refs/heads/*:refs/remotes/origin/*`], cache);
      // A retry of the same task (for example after a failed PR creation) must not collide with the branch an
      // earlier attempt already pushed: the harness never force-pushes, so pick a free name instead.
      if (!continueBranch) {
        const stem = branch;
        for (let n = 2; n < 20; n++) {
          const taken = await git(["rev-parse", "--verify", "--quiet", `refs/remotes/origin/${branch}`], cache);
          if (taken.code !== 0) break;
          branch = `${stem}-r${n}`;
        }
      }
      const base = `refs/remotes/origin/${continueBranch || defaultBranch}`;
      var baseSha = (await must(["rev-parse", "--verify", `${base}^{commit}`], cache)).trim();

      // 2. Worktree on a new branch from the default branch.
      wt = path.join(d.paths.work, task.id);
      if (d.fs.existsSync(wt)) {
        await git(["worktree", "remove", "--force", wt], cache);
        d.fs.rmSync(wt, { recursive: true, force: true });
      }
      await git(["worktree", "prune"], cache);
      await must(["worktree", "add", "-B", branch, wt, baseSha], cache);
      wtReal = d.fs.realpathSync(wt);
    } finally {
      releaseRepo();
    }

    // 3. Setup commands (run by the harness, not by the model).
    for (const cmd of repoCfg.setup_commands) {
      const r = await d.runCmd(cmd[0], cmd.slice(1), { cwd: wt, timeoutMs, env: repoCfg.env });
      if (r.code !== 0 || r.timedOut) {
        return done({ outcome: "failed", branch, notes: `setup failed: ${cmd.join(" ")}: ${tail(r.stderr || r.stdout, 300)}` });
      }
    }

    // 4. Sandbox settings, outside the worktree so the model cannot edit them.
    const gitDir = (await must(["rev-parse", "--absolute-git-dir"], wt)).trim();
    const common = (await must(["rev-parse", "--path-format=absolute", "--git-common-dir"], wt)).trim();
    const settings = buildSettings({
      worktree: wtReal,
      extraWritePaths: [gitDir, path.join(common, "objects"), path.join(common, "refs", "heads"), path.join(common, "logs")],
    });
    const settingsPath = writeSettings(path.join(d.paths.work, "_settings", task.id), settings);

    // 5. Prompt and model run.
    const k = d.knowledge;
    const context = k.getContext ? await k.getContext(task.repo, task) : "";
    const prompt = k.buildTaskPrompt
      ? k.buildTaskPrompt(task, { context })
      : `Task: ${task.spec?.title || ""}\n\n${task.spec?.body || ""}\n\n${context || ""}\n\nMake the change and run the tests. Do not commit or push.`;
    const run = await d.runClaude({
      role: "implement",
      cwd: wt,
      prompt,
      systemAppend: SYSTEM_APPEND,
      maxTurns,
      timeoutMs,
      allowedTools: defaultAllowedTools(repoCfg.allowed_bash),
      disallowedTools: defaultDisallowedTools(),
      settingsPath,
      claudeBin: d.claudeBin,
    }, { env: repoCfg.env });
    const usage = { cost_usd: run.costUsd || 0, turns: run.turns || 0 };

    if (run.quota) {
      d.guard.setQuotaPause(cfgLimits.quota_pause_hours ?? 6);
      const requeue = (task.attempt || 0) + 1 < MAX_QUOTA_ATTEMPTS;
      if (requeue) d.queue.requeue(task.id);
      return done({ ...usage, outcome: "failed", branch, requeued: requeue, notes: `quota or rate limit hit; new runs paused${requeue ? ", task requeued" : ", out of attempts"}` });
    }
    if (!run.ok) {
      const why = run.timedOut ? "timed out" : run.subtype === "error_max_turns" ? "hit the turn limit" : clip(run.text || run.stderr, 200) || `exit code ${run.code}`;
      return done({ ...usage, outcome: "failed", branch, notes: `model run did not finish: ${why}` });
    }

    // 6. Diff against the base commit (includes anything the model committed itself).
    await must(["add", "-A"], wt);
    const files = (await must(["diff", "--cached", "--no-renames", "--name-only", baseSha], wt)).split("\n").filter(Boolean);
    if (!files.length) return done({ ...usage, outcome: "no_change", branch, notes: clip(run.text, 300) || "the model made no change" });
    const diff = await must(["diff", "--cached", "--no-renames", "--no-color", "--no-ext-diff", baseSha], wt);
    const stat = (await must(["diff", "--cached", "--no-renames", "--stat", baseSha], wt)).trim();

    const reject = (reason) => done({ ...usage, outcome: "rejected", branch, reject_reason: reason, notes: reason });
    const paths = d.guard.checkPaths(files, repoCfg.deny_paths);
    if (!paths.ok) return reject(`deny_path: ${paths.violations.slice(0, 5).join("; ")}`);
    const secrets = d.guard.scanForSecrets(addedLines(diff));
    if (secrets.length) return reject(`secret_detected: ${[...new Set(secrets.map((s) => s.kind))].join(", ")}`);
    const size = d.guard.checkSize(diff, maxDiff);
    if (!size.ok) return reject(`diff_too_large: ${size.total} changed lines, limit ${maxDiff}`);

    // 7. Commit as a single squashed commit with the harness identity.
    const head = (await must(["rev-parse", "HEAD"], wt)).trim();
    if (head !== baseSha) await must(["reset", "--soft", baseSha], wt);
    const title = clip(String(task.spec?.title || `Agent change for ${task.id}`).replace(/\s+/g, " "), 100);
    await must([...COMMIT_IDENTITY, "commit", "--quiet", "--no-verify", "--no-gpg-sign", "-m", `${title}\n\nCo-authored-by: Claude <noreply@anthropic.com>`], wt);

    // 8. Tests (a failing run still opens the draft PR, labelled in the body).
    const tests = { status: repoCfg.test_commands.length ? "passing" : "none", output: "" };
    for (const cmd of repoCfg.test_commands) {
      const r = await d.runCmd(cmd[0], cmd.slice(1), { cwd: wt, timeoutMs, env: repoCfg.env });
      const out = tail(`${r.stdout}\n${r.stderr}`, 1500);
      tests.output += `$ ${cmd.join(" ")}\n${out}\n`;
      if (r.code !== 0 || r.timedOut) {
        tests.status = "failing";
        break;
      }
    }
    tests.output = tail(tests.output, 3000);
    if (d.guard.scanForSecrets(tests.output).length) tests.output = "(test output omitted: possible secret)";

    // 9. Push (harness only, never to the default branch, never forced) and open the draft PR.
    if (!branch.startsWith("claude/") || branch === defaultBranch) throw new Error("refusing to push this branch");
    await must(["push", "origin", `HEAD:refs/heads/${branch}`], wt);
    let pr;
    let notes;
    let commentOn = task.source?.number && ["issue", "comment", "pr"].includes(task.source.type) ? task.source.number : null;
    let message;
    if (continueBranch) {
      const number = task.spec?.pr_number ?? task.source?.number;
      pr = { number, html_url: `https://github.com/${task.repo}/pull/${number}` };
      commentOn = number || null;
      message = `I pushed a new commit to this pull request (tests ${tests.status}).`;
      notes = `pushed to existing PR branch, tests ${tests.status}`;
    } else {
      const body = buildPrBody({ task, run, stat, tests, d });
      pr = await d.github.createDraftPull(task.repo, { title, head: branch, base: defaultBranch, body }, { gh: d.gh });
      message = `I opened a draft pull request: ${pr.html_url}`;
      notes = `draft PR opened, tests ${tests.status}`;
    }
    // Carry "hold" and "needs-owner" from the source issue to the PR: the release policy reads PR labels.
    if (!continueBranch && task.source?.type === "issue" && task.source.number && typeof d.github.getIssue === "function" && typeof d.github.addLabel === "function") {
      try {
        const issue = await d.github.getIssue(task.repo, task.source.number, { gh: d.gh });
        const names = (issue?.labels || []).map((l) => (typeof l === "string" ? l : l?.name));
        for (const label of ["hold", "needs-owner"]) {
          if (names.includes(label)) await d.github.addLabel(task.repo, pr.number, label, { gh: d.gh });
        }
      } catch (err) {
        notes += `; could not copy hold labels: ${clip(err.message, 100)}`;
      }
    }
    if (commentOn) {
      try {
        await d.github.commentIssue(task.repo, commentOn, `${NOTE_MARKER}\n${message}`, { gh: d.gh });
      } catch (err) {
        notes += `; could not comment on the source: ${clip(err.message, 120)}`;
      }
    }
    if (!continueBranch) {
      d.ledger.appendEvent({ type: "pr_opened", task_id: task.id, repo: task.repo, pr_url: pr.html_url, pr_number: pr.number, branch, ...(task.source?.type === "issue" && task.source.number ? { source_number: task.source.number } : {}) });
    }
    // approve_all: the draft PR is safe and reversible, so it is opened and the human is only informed.
    if (!continueBranch && requiresApproval({ action: "open_pr", oversight }).inform) {
      await inform({ repo: task.repo, action: "open_pr", summary: `opened draft pull request #${pr.number}`, url: pr.html_url, ref: `pr#${pr.number}`, deps: { gh: d.gh, ledger: d.ledger, config: d.config } });
    }
    return done({ ...usage, outcome: "pr_opened", pr_url: pr.html_url, branch, notes });
  } catch (err) {
    return done({ outcome: "failed", notes: clip(String(err?.message || err), 400) });
  } finally {
    if (wt && cache) {
      try {
        await git(["worktree", "remove", "--force", wt], cache);
        d.fs.rmSync(wt, { recursive: true, force: true });
      } catch {
        /* best effort; the branch is kept */
      }
    }
  }
}
