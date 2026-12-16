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
import { runLLM, resolveProvider } from "../llm/index.mjs";
import { DEFAULT_ALLOWED_BASH } from "../lib/sandbox-defaults.mjs";
import { buildSettings, writeSettings, resolveWritePaths } from "./sandbox-settings.mjs";
import { checkResource as realCheckResource, withDevice as realWithDevice, classifyTransient } from "../lib/resources.mjs";
import { resolveOversight, requiresApproval, inform, AWAITING_LABEL } from "../factory/oversight.mjs";

const MAX_QUOTA_ATTEMPTS = 3;
/** A task that hits a rate limit, a 5xx or a network error goes back to the queue at most this many times in all. */
export const MAX_DEFER_ATTEMPTS = 5;
/** Seconds to wait before a deferred task may be claimed again, by attempt number (0 based). */
const DEFER_BACKOFF_S = [300, 600, 1200, 2400, 3600];
export const DEVICE_LABEL = "needs-device-check";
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
  "the harness does that. Network access is limited to package registries for build and test tools; do not fetch anything else. " +
  // lib/deploy-check.mjs lifts this sentence into the deploy checklist the person deploying reads.
  "End your final message with one line that starts with \"To verify,\" and says, in plain steps a person can follow in the running app or service, how to check by hand that the change works (which screen or command, what to do, what should happen). Stop when the task is done.";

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
  d.checkResource ??= realCheckResource;
  d.withDevice ??= realWithDevice;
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

function buildPrBody({ task, run, stat, tests, device = { status: "none" }, testedSha = null, d }) {
  const lines = [];
  lines.push("<!-- claudevin:pr -->");
  // Machine-readable test result for the release policy. It must stay above the first "## " heading,
  // because the policy trusts this header only, not the model-written summary below.
  if (tests.status === "passing") {
    lines.push("<!-- claudevin:tests=pass -->");
    // Which commit the tests ran on: the medium-risk release rung only trusts the marker for exactly this sha.
    if (/^[0-9a-f]{40}$/i.test(String(testedSha || ""))) lines.push(`<!-- claudevin:tests-sha=${String(testedSha).toLowerCase()} -->`);
  }
  else if (tests.status === "failing") lines.push("<!-- claudevin:tests=fail -->");
  if (["pass", "fail", "skipped"].includes(device.status)) lines.push(`<!-- claudevin:device=${device.status} -->`);
  lines.push(`Draft pull request opened by claudevin for task \`${task.id}\`.`);
  if (task.source?.url) lines.push(`Source: ${task.source.url}`);
  else if (task.source?.number) lines.push(`Source: #${task.source.number}`);
  // A closing keyword makes GitHub close the source issue when this PR merges. Without it the issue stays open
  // forever and keeps counting against the factory's open-issue cap, which stops all new scouting.
  if (task.source?.type === "issue" && Number.isInteger(task.source.number)) lines.push(`Closes #${task.source.number}`);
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
  if (device.status === "skipped") lines.push("", `Device check: skipped (${device.reason})`);
  else if (device.status === "pass") lines.push("", "Device check: passing");
  else if (device.status === "fail") lines.push("", "Device check: **failing** (this draft needs a human look)");
  else if (device.status === "not_run") lines.push("", `Device check: not run (${device.reason})`);
  if (device.output) lines.push("", "```", device.output, "```");
  lines.push("", "## Diff", "", "```", stat, "```");
  lines.push("", `Turns: ${run.turns}, cost: $${run.costUsd.toFixed(4)}. Review before merging; this agent never merges.`);
  let body = lines.join("\n");
  if (d.guard.scanForSecrets(body).length) {
    body = "<!-- claudevin:pr -->\nDraft pull request opened by claudevin. Summary and test output omitted: possible secret.";
  }
  return body;
}

/**
 * Put a claimed task back in the queue to try again later and log `task_deferred`.
 * Returns the requeue patch for the result, or null when the attempt cap is reached (the caller then fails the task).
 * With countAttempt false (nothing was spent) the attempt counter and the daily run count are left alone.
 */
async function deferTask(d, task, { reason, cls, retryAfterS, countAttempt, modelRan, usage }) {
  const attempt = task.attempt || 0;
  if (countAttempt && attempt + 1 >= MAX_DEFER_ATTEMPTS) return null;
  let wait = Math.max(retryAfterS || 0, DEFER_BACKOFF_S[Math.min(attempt, DEFER_BACKOFF_S.length - 1)]);
  if (!countAttempt) wait = Math.max(retryAfterS || 60, 30);
  const notBefore = new Date(d.now().getTime() + wait * 1000);
  try {
    d.queue.requeue(task.id, { notBefore, countAttempt });
  } catch {
    return null; // the task is not in the queue (should not happen); fail it rather than lose it
  }
  try {
    d.ledger.appendEvent({
      type: "task_deferred",
      task_id: task.id,
      repo: task.repo,
      kind: task.kind,
      reason: clip(reason, 200),
      class: cls,
      attempt: attempt + (countAttempt ? 1 : 0),
      not_before: notBefore.toISOString(),
      retry_after_s: wait,
      refund_run: !modelRan,
      cost_usd: usage?.cost_usd || 0,
    });
  } catch {
    /* the ledger is informational */
  }
  return { requeued: true, notBefore: notBefore.toISOString() };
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
  let modelRan = false;
  let spent = null;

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

    // Cheap preflight, before any clone or model run: if GitHub's API budget is nearly used up, the PR could not
    // be opened afterwards and the run would be wasted. Put the task back and look again after the reset.
    if (typeof d.checkResource === "function") {
      const pre = await d.checkResource("github", d.config.resources?.github || {}, { gh: d.gh, ...d.resourceDeps });
      if (!pre.ok) {
        const q = await deferTask(d, task, { reason: `github: ${pre.detail}`, cls: "preflight", retryAfterS: pre.retry_after_s, countAttempt: false, modelRan: false });
        if (q) return done({ outcome: "failed", requeued: true, notes: `deferred before the model run: ${pre.detail}` });
        // Could not requeue: fall through and run (the PR step may still fail and be classified there).
      }
    }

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

    // 2b. Make-mergeable follow-up (router review_autofix, docs/ROUTER.md): merge the default branch into the PR
    // branch (a real merge commit, never a rebase) and leave any conflicts for the model to resolve.
    // The harness runs the merge itself, so the model needs no git permission. The task field is a flag only:
    // the branch merged is always the repo's configured default branch.
    let merge = null;
    if (continueBranch && task.spec?.merge_default === true) {
      const target = `refs/remotes/origin/${defaultBranch}`;
      const targetSha = (await must(["rev-parse", "--verify", `${target}^{commit}`], wt)).trim();
      const m = await git([...COMMIT_IDENTITY, "merge", "--no-commit", "--no-ff", "--quiet", targetSha], wt);
      const unmerged = (await git(["diff", "--name-only", "--diff-filter=U"], wt)).stdout.split("\n").filter(Boolean);
      const pending = (await git(["rev-parse", "-q", "--verify", "MERGE_HEAD"], wt)).code === 0;
      if (m.code !== 0 && !unmerged.length) {
        return done({ outcome: "failed", branch, notes: `could not merge ${defaultBranch} into the branch: ${tail(m.stderr || m.stdout, 300)}` });
      }
      if (!pending) return done({ outcome: "no_change", branch, notes: `the branch already contains ${defaultBranch}; nothing to merge` });
      // The size gate below judges a merge on the PR's net change against the default branch, which includes everything
      // the PR already holds (its first commit plus every follow-up, each of which passed the gate on its own). Measure
      // that change before the merge, so the gate limits only what this run adds and a PR that grew past max_diff_lines
      // through follow-ups can still be brought up to date.
      const fork = (await git(["merge-base", baseSha, targetSha], wt)).stdout.trim();
      const prLines = fork ? guardLib.countDiffLines(await must(["diff", "--no-renames", "--no-color", "--no-ext-diff", fork, baseSha], wt)).total : 0;
      merge = { targetSha, conflicted: unmerged, pending, prLines };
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
      allowedHosts: repoCfg.sandbox?.allowed_hosts,
      cacheWritePaths: resolveWritePaths(repoCfg.sandbox?.write_paths),
      extraWritePaths: [gitDir, path.join(common, "objects"), path.join(common, "refs", "heads"), path.join(common, "logs")],
    });
    const settingsPath = writeSettings(path.join(d.paths.work, "_settings", task.id), settings);

    // 5. Prompt and model run.
    // A repo's own allowed_bash always wins. Unset: the default build/test set, but only for Claude Code, whose Bash runs in
    // the OS sandbox; other providers run commands unsandboxed, so they get none unless the repo lists some.
    const allowedBash = repoCfg.allowed_bash_explicit || resolveProvider(d.config, "implement").provider !== "claude-code" ? repoCfg.allowed_bash : [...DEFAULT_ALLOWED_BASH];
    const k = d.knowledge;
    const context = k.getContext ? await k.getContext(task.repo, task) : "";
    const promptNotes = [];
    const prompt = k.buildTaskPrompt
      ? k.buildTaskPrompt(task, { context, notes: promptNotes })
      : `Task: ${task.spec?.title || ""}\n\n${task.spec?.body || ""}\n\n${context || ""}\n\nMake the change and run the tests. Do not commit or push.`;
    const run = await d.runClaude({
      role: "implement",
      cwd: wt,
      prompt,
      systemAppend: SYSTEM_APPEND,
      maxTurns,
      timeoutMs,
      allowedTools: defaultAllowedTools(allowedBash),
      disallowedTools: defaultDisallowedTools(),
      settingsPath,
      claudeBin: d.claudeBin,
    }, { env: repoCfg.env });
    const usage = { cost_usd: run.costUsd || 0, turns: run.turns || 0 };
    modelRan = true;
    spent = usage;

    if (run.quota) {
      d.guard.setQuotaPause(cfgLimits.quota_pause_hours ?? 6, { resetAt: run.quotaResetAt });
      const requeue = (task.attempt || 0) + 1 < MAX_QUOTA_ATTEMPTS;
      if (requeue) d.queue.requeue(task.id);
      return done({ ...usage, outcome: "failed", branch, requeued: requeue, notes: `quota or rate limit hit; new runs paused${requeue ? ", task requeued" : ", out of attempts"}` });
    }
    if (!run.ok) {
      const why = run.timedOut ? "timed out" : run.subtype === "error_max_turns" ? "hit the turn limit" : clip(run.text || run.stderr, 200) || `exit code ${run.code}`;
      return done({ ...usage, outcome: "failed", branch, notes: `model run did not finish: ${why}` });
    }

    // 5b. A follow-up from the router's review_autofix loop may stop and say a human is needed (for example two
    // sides of a conflict that contradict each other). Nothing is pushed; the ledger and the PR say so.
    if (task.spec?.autofix && /^\s*NEEDS-HUMAN\b/i.test(String(run.text || ""))) {
      const reason = clip(String(run.text).replace(/^\s*NEEDS-HUMAN:?\s*/i, "").replace(/@/g, "@\u200b"), 400);
      d.ledger.appendEvent({ type: "review_autofix_needs_human", task_id: task.id, repo: task.repo, pr_number: task.spec.pr_number ?? task.source?.number ?? null, action: task.spec.autofix.action ?? null, reason });
      const target = task.spec.pr_number ?? task.source?.number;
      if (target) {
        try {
          await d.github.commentIssue(task.repo, target, `${NOTE_MARKER}\nReview auto-fix stopped: a human needs to look at this PR.\n\nReason: ${reason}`, { gh: d.gh });
        } catch {
          // best effort; the ledger event above is the record
        }
      }
      return done({ ...usage, outcome: "no_change", branch, notes: `needs human: ${reason}` });
    }

    // 6. Diff against the base commit (includes anything the model committed itself). A merge task diffs against
    // the default branch tip instead, which is the PR's net change and what the gates below must judge.
    await must(["add", "-A"], wt);
    const diffBase = merge ? merge.targetSha : baseSha;
    const files = (await must(["diff", "--cached", "--no-renames", "--name-only", diffBase], wt)).split("\n").filter(Boolean);
    if (!files.length) return done({ ...usage, outcome: "no_change", branch, notes: clip(run.text, 300) || "the model made no change" });
    const diff = await must(["diff", "--cached", "--no-renames", "--no-color", "--no-ext-diff", diffBase], wt);
    const stat = (await must(["diff", "--cached", "--no-renames", "--stat", diffBase], wt)).trim();

    const reject = (reason) => done({ ...usage, outcome: "rejected", branch, reject_reason: reason, notes: reason });
    const paths = d.guard.checkPaths(files, repoCfg.deny_paths);
    if (!paths.ok) return reject(`deny_path: ${paths.violations.slice(0, 5).join("; ")}`);
    if (merge && /^(<<<<<<< |>>>>>>> )/m.test(addedLines(diff))) return reject("conflict_markers_left");
    const secrets = d.guard.scanForSecrets(addedLines(diff));
    if (secrets.length) return reject(`secret_detected: ${[...new Set(secrets.map((s) => s.kind))].join(", ")}`);
    const size = d.guard.checkSize(diff, merge ? merge.prLines + maxDiff : maxDiff);
    if (!size.ok) {
      return reject(
        merge
          ? `diff_too_large: ${size.total} changed lines against ${defaultBranch} after the merge, the PR had ${merge.prLines} before it; at most ${maxDiff} more allowed`
          : `diff_too_large: ${size.total} changed lines, limit ${maxDiff}`,
      );
    }

    // 7. Commit as a single squashed commit with the harness identity.
    const head = (await must(["rev-parse", "HEAD"], wt)).trim();
    const title = clip(String(task.spec?.title || `Agent change for ${task.id}`).replace(/\s+/g, " "), 100);
    if (merge) {
      // A real merge commit (two parents), so the push is a fast-forward of the PR branch and GitHub sees the base merged.
      if (head !== baseSha || (await git(["rev-parse", "-q", "--verify", "MERGE_HEAD"], wt)).code !== 0) return reject("merge_state_lost");
      await must([...COMMIT_IDENTITY, "commit", "--quiet", "--no-verify", "--no-gpg-sign", "-m", `Merge ${defaultBranch} into ${branch}\n\nCo-authored-by: Claude <noreply@anthropic.com>`], wt);
    } else {
      if (head !== baseSha) await must(["reset", "--soft", baseSha], wt);
      await must([...COMMIT_IDENTITY, "commit", "--quiet", "--no-verify", "--no-gpg-sign", "-m", `${title}\n\nCo-authored-by: Claude <noreply@anthropic.com>`], wt);
    }

    // 8. Tests (a failing run still opens the draft PR, labelled in the body). They run on the commit just made,
    // which is exactly what step 9 pushes; its sha goes into the PR header next to the pass marker.
    const testedSha = (await must(["rev-parse", "HEAD"], wt)).trim();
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

    // 8b. Device tests (optional). They need the attached phone, which is shared. If it is not available right
    // now the step is skipped, not waited for: the PR says so and gets the label needs-device-check.
    const device = { status: "none", reason: "", output: "", serial: null };
    if (repoCfg.device_test_commands.length) {
      if (tests.status === "failing") {
        Object.assign(device, { status: "not_run", reason: "the normal tests failed" });
      } else {
        await runDeviceTests({ d, task, repoCfg, wt, timeoutMs, device });
      }
    }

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
      if (device.status === "skipped") message += `\nDevice check: skipped (${device.reason})`;
      else if (device.status === "pass" || device.status === "fail") message += `\nDevice check: ${device.status === "pass" ? "passing" : "failing"}`;
      notes = `pushed to existing PR branch, tests ${tests.status}`;
    } else {
      const body = buildPrBody({ task, run, stat, tests, device, testedSha, d });
      pr = await d.github.createDraftPull(task.repo, { title, head: branch, base: defaultBranch, body }, { gh: d.gh });
      message = `I opened a draft pull request: ${pr.html_url}`;
      notes = `draft PR opened, tests ${tests.status}`;
    }
    if (device.status !== "none") notes += `, device ${device.status}`;
    if (promptNotes.length) notes += `; ${promptNotes.join("; ")}`;
    if (device.status === "skipped" && pr.number) {
      try {
        if (typeof d.github.ensureLabel === "function") await d.github.ensureLabel(task.repo, { name: DEVICE_LABEL, color: "fbca04", description: "Device tests did not run; check on a phone before merging" }, { gh: d.gh });
        await d.github.addLabel(task.repo, pr.number, DEVICE_LABEL, { gh: d.gh });
      } catch (err) {
        notes += `; could not add label ${DEVICE_LABEL}: ${clip(err.message, 100)}`;
      }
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
    const msg = String(err?.message || err);
    // A rate limit, a GitHub 5xx or a network error is not the task's fault: put it back and try later.
    const cls = classifyTransient(msg);
    if (cls) {
      let retry = cls.retry_after_s;
      if (cls.kind === "rate_limit" && typeof d.checkResource === "function") {
        try {
          const g = await d.checkResource("github", d.config?.resources?.github || {}, { gh: d.gh, ...d.resourceDeps });
          if (!g.ok && g.retry_after_s) retry = g.retry_after_s;
        } catch {
          /* keep the default backoff */
        }
      }
      const q = await deferTask(d, task, { reason: msg, cls: cls.kind, retryAfterS: retry, countAttempt: true, modelRan, usage: spent });
      if (q) return done({ ...(spent || {}), outcome: "failed", requeued: true, notes: `deferred (${cls.kind}), will retry after ${q.notBefore}: ${clip(msg, 200)}` });
      return done({ ...(spent || {}), outcome: "failed", notes: `${clip(msg, 300)} (${cls.kind}; gave up after ${MAX_DEFER_ATTEMPTS} attempts)` });
    }
    return done({ outcome: "failed", notes: clip(msg, 400) });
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

/**
 * Run `device_test_commands` on the attached phone, inside the shared phone lock. Fills `device`:
 * status "pass", "fail" or "skipped" (reason says why). Never waits for the phone and never throws.
 */
async function runDeviceTests({ d, task, repoCfg, wt, timeoutMs, device }) {
  const devCfg = d.config.resources?.device || {};
  const rdeps = { gh: d.gh, ...d.resourceDeps };
  const skip = (why) => Object.assign(device, { status: "skipped", reason: clip(why, 200) });
  let chk;
  try {
    chk = await d.checkResource("device", { serial: devCfg.serial, lock_file: devCfg.lock_file, max_claim_minutes: devCfg.max_claim_minutes }, rdeps);
  } catch (err) {
    return skip(`device check failed: ${err.message}`);
  }
  if (!chk.ok) return skip(`${chk.reason}: ${chk.detail}`);
  let out = "";
  try {
    await d.withDevice(
      {
        serial: chk.serial || devCfg.serial || undefined,
        session: `claudevin-${task.id}`,
        purpose: `device tests for ${task.repo} (${task.id})`,
        etaMin: Math.min(60, Math.ceil(timeoutMs / 60_000)),
        lockFile: devCfg.lock_file,
        maxClaimMinutes: devCfg.max_claim_minutes,
      },
      async ({ serial }) => {
        device.serial = serial;
        device.status = "pass";
        for (const cmd of repoCfg.device_test_commands) {
          const r = await d.runCmd(cmd[0], cmd.slice(1), { cwd: wt, timeoutMs, env: { ...repoCfg.env, ANDROID_SERIAL: serial } });
          out += `$ ${cmd.join(" ")}\n${tail(`${r.stdout}\n${r.stderr}`, 1500)}\n`;
          if (r.code !== 0 || r.timedOut) {
            device.status = "fail";
            break;
          }
        }
      },
      rdeps,
    );
  } catch (err) {
    if (err?.code === "device_unavailable") return skip(`${err.reason}: ${err.result?.detail || err.message}`);
    device.status = "fail";
    out += `device step error: ${clip(err?.message || err, 300)}\n`;
  }
  device.output = tail(out, 3000);
  if (d.guard.scanForSecrets(device.output).length) device.output = "(device test output omitted: possible secret)";
}
