// RELEASE: the policy gate between "draft PR exists" and "code is on the default branch".
//
// Everything defaults to doing nothing. With autonomy "draft_only" (the default) releaseTick only
// records `release_decision` ledger events and posts at most one note per head sha saying what it
// would have done. Merging, marking ready and deploying happen only when ALL of these hold:
//   - no kill switch (<state>/factory/PAUSE file, quota pause)
//   - the circuit breaker (<state>/factory/breaker.json) is not tripped for the repo
//   - repo autonomy is "auto_merge_low_risk" (or "auto_merge_tested" / "auto_merge_verified", which each add a
//     stricter, different rung for medium risk)
//   - factory/policy.mjs mayAutoMerge() (or mayAutoMergeTested() / mayAutoMergeVerified() for a medium-risk PR)
//     passes every gate for the CURRENT head sha
// and the merge call carries that sha, so GitHub itself refuses if the head moved.
//
// This module never edits config/repos.json and never pushes to the default branch.
import { markBillingBlocked, ghGetter } from "../lib/billing-checks.mjs";
import fs from "node:fs";
import path from "node:path";
import { run as realRun } from "../lib/exec.mjs";
import { stateDir } from "../lib/paths.mjs";
import { loadConfig, repoConfig } from "../lib/config.mjs";
import * as githubLib from "../lib/github.mjs";
import * as ledgerLib from "../lib/ledger.mjs";
import * as guardLib from "../lib/guard.mjs";
import {
  POLICY_ID,
  TESTED_POLICY_ID,
  VERIFIED_POLICY_ID,
  MEDIUM_POLICY_IDS,
  LOW_RUNG_LEVELS,
  TRANSIENT_CODES,
  classifyRisk,
  mayAutoMerge,
  mayAutoMergeTested,
  mayAutoMergeVerified,
  pickVerification,
  assessTestedScope,
  normalizeChecks,
  parseTestsMarker,
  parseTestsSha,
  pickHarnessReview,
  hasChangesRequested,
  classifyChange,
} from "./policy.mjs";
import { pickOwnerDecision } from "../lib/owner-decision.mjs";
import { gate as oversightGate, resolveOversight, requiresApproval, DENIED_LABEL } from "./oversight.mjs";

/** Every comment the harness posts starts with this line (the router ignores such comments). */
export const NOTE_MARKER = "<!-- claudevin:note -->";
export const CHECK_TIMEOUT_MS = 15 * 60 * 1000;
export const DEPLOY_TIMEOUT_MS = 30 * 60 * 1000;
export const BREAKER_THRESHOLD = 2;
/** The medium-risk rungs (tested, verified) are stricter: ONE bad medium merge in the window trips the breaker. */
export const TESTED_BREAKER_THRESHOLD = 1;
export const BREAKER_WINDOW_MS = 7 * 24 * 3600 * 1000;
/** At most one medium-risk auto-merge per repo in this window. */
export const TESTED_MERGE_WINDOW_MS = 24 * 3600 * 1000;
const MAX_PRS_PER_REPO = 20;
const DECISION_MEMORY_MS = 14 * 24 * 3600 * 1000;
const HEX40 = /^[0-9a-f]{40}$/i;
const COMMIT_IDENTITY = ["-c", "user.name=claudevin", "-c", "user.email=noreply@users.noreply.github.com"];

// ------------------------------------------------------------------ small helpers

/** Directory for factory state files. */
export function factoryDir() {
  return path.join(stateDir(), "factory");
}
export const pauseFile = () => path.join(factoryDir(), "PAUSE");
export const breakerFile = () => path.join(factoryDir(), "breaker.json");

function toDate(now) {
  const v = typeof now === "function" ? now() : now;
  if (v instanceof Date) return v;
  if (v === undefined || v === null) return new Date();
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? new Date() : d;
}

function tail(text, max = 2000) {
  const s = String(text || "").trim();
  return s.length > max ? "..." + s.slice(s.length - max) : s;
}

/** Make an untrusted string safe for a comment: printable ASCII, no HTML comments, no mentions, no backticks. */
export function cleanText(s, max = 200) {
  const t = String(s ?? "")
    .replace(/[^\x20-\x7e]/g, "?")
    .replace(/<!--|-->/g, "")
    .replace(/`/g, "'")
    .replace(/@/g, "(at)")
    .replace(/\s+/g, " ")
    .trim();
  return t.length > max ? t.slice(0, max - 3) + "..." : t;
}

function writeJsonAtomic(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + "\n");
  fs.renameSync(tmp, file);
}

/** Default git runner (same shape as worker/run-task.mjs): hooks off, no prompts. */
function defaultGit(args, o = {}) {
  return realRun("git", ["-c", "core.hooksPath=/dev/null", ...args], {
    cwd: o.cwd,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    timeoutMs: o.timeoutMs ?? 300_000,
  });
}

/**
 * Fill in defaults. Everything with a side effect can be replaced in tests.
 * @param {object} [deps]
 */
export function resolveReleaseDeps(deps = {}) {
  const d = { ...deps };
  d.config ??= loadConfig();
  d.github ??= githubLib;
  d.ledger ??= ledgerLib;
  d.guard ??= guardLib;
  d.run ??= realRun;
  d.runCmd ??= (cmd, args, o) => realRun(cmd, args, { ...o, scrubEnv: true });
  d.git ??= defaultGit;
  d.checkTimeoutMs ??= CHECK_TIMEOUT_MS;
  d.deployTimeoutMs ??= DEPLOY_TIMEOUT_MS;
  d.ghDeps = { gh: d.gh };
  d.nowDate = () => toDate(d.now);
  // Oversight (docs/OVERSIGHT.md): `d.gate` is factory/oversight.mjs gate(); tests may replace it.
  d.gate ??= oversightGate;
  d.oversightDeps = { gh: d.gh, ledger: d.ledger, run: d.run, now: d.nowDate, config: d.config };
  return d;
}

// ------------------------------------------------------------------ kill switch and notify

/**
 * Is the factory paused? Either the PAUSE file exists or the quota pause (agentctl pause) is active.
 * @param {object} [deps] { guard }
 * @returns {{paused:boolean, reason:string|null, until?:string}}
 */
export function factoryPaused(deps = {}) {
  try {
    if (fs.existsSync(pauseFile())) return { paused: true, reason: "pause_file" };
  } catch {
    return { paused: true, reason: "pause_file_unreadable" };
  }
  const guard = deps.guard ?? guardLib;
  const q = (deps.quotaPaused ?? guard.quotaPaused)();
  if (q?.paused) return { paused: true, reason: "quota_pause", until: q.until ?? undefined };
  return { paused: false, reason: null };
}

/** Log a `factory_paused` event. */
export function logPaused(deps, where, status) {
  try {
    (deps.ledger ?? ledgerLib).appendEvent({ type: "factory_paused", where, reason: status.reason, until: status.until ?? null });
  } catch {
    /* logging must not break the kill switch */
  }
}

/**
 * Tell the operator something happened. Runs factory.notify_command (argv, no shell) with the
 * message on stdin. The message is built from fixed text, repo names and numbers only.
 * @param {object} deps
 * @param {string} message
 * @returns {Promise<boolean>} whether a command ran and exited 0
 */
export async function notify(deps, message) {
  const text = cleanText(message, 500);
  try {
    (deps.ledger ?? ledgerLib).appendEvent({ type: "factory_notify", message: text });
  } catch {
    /* best effort */
  }
  const cmd = deps.config?.factory?.notify_command;
  if (!Array.isArray(cmd) || !cmd.length) return false;
  try {
    const res = await (deps.run ?? realRun)(cmd[0], cmd.slice(1), { input: text + "\n", timeoutMs: 30_000, env: process.env });
    return res.code === 0;
  } catch {
    return false;
  }
}

// ------------------------------------------------------------------ mark ready (the one GraphQL call)

/**
 * Mark a draft PR ready for review.
 *
 * This is the ONE place the project uses a GraphQL-backed command. GitHub has no REST endpoint that
 * converts a draft pull request to ready for review (the REST update endpoint cannot change `draft`),
 * and a draft cannot be merged through the REST merge endpoint. `gh pr ready` is the supported way.
 * Keep it isolated and injectable: tests and restricted environments pass their own `deps.gh`
 * (or replace this whole function with `deps.markReady`).
 * @param {string} repo owner/name
 * @param {number} number
 * @param {{gh?:Function}} [deps]
 * @returns {Promise<{ok:boolean, error?:string}>}
 */
export async function markReady(repo, number, deps = {}) {
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(String(repo))) throw new Error(`invalid repo: ${JSON.stringify(repo)}`);
  const n = Number(number);
  if (!Number.isInteger(n) || n <= 0) throw new Error(`invalid number: ${JSON.stringify(number)}`);
  const gh = deps.gh ?? githubLib.defaultGh;
  const res = await gh(["pr", "ready", String(n), "--repo", repo], {});
  if (!res || res.code !== 0) return { ok: false, error: tail(res?.stderr || res?.stdout || "no output", 300) };
  return { ok: true };
}

// ------------------------------------------------------------------ circuit breaker

/**
 * Read the breaker file. A missing file means not tripped; a file that cannot be parsed trips every
 * repo (fail closed). Only a human deleting the file re-arms the breaker.
 * @returns {{all:boolean, repos:Set<string>}}
 */
export function readBreaker() {
  let text;
  try {
    text = fs.readFileSync(breakerFile(), "utf8");
  } catch (err) {
    if (err.code === "ENOENT") return { all: false, repos: new Set() };
    return { all: true, repos: new Set() };
  }
  try {
    const obj = JSON.parse(text);
    if (!obj || typeof obj !== "object" || !obj.repos || typeof obj.repos !== "object") return { all: true, repos: new Set() };
    return { all: false, repos: new Set(Object.keys(obj.repos)) };
  } catch {
    return { all: true, repos: new Set() };
  }
}

export function breakerTrippedFor(repo) {
  const b = readBreaker();
  return b.all || b.repos.has(repo);
}

/**
 * Pure: should the breaker trip? Counts distinct auto-merged PRs merged inside the window (the last 7
 * days, and after the last trip, so a re-armed breaker needs fresh failures) that later failed their
 * post-merge check or were reverted. Two such PRs trip it; ONE bad medium-risk merge (policy
 * auto_merge_tested or auto_merge_verified) is enough, and it also counts toward the two.
 * @param {{events:object[], repo:string, now:Date|number}} input
 * @returns {{trip:boolean, bad:number[], bad_tested:number[]}}
 */
export function evaluateBreaker({ events, repo, now }) {
  const nowMs = toDate(now).getTime();
  const mine = (events || []).filter((e) => e.repo === repo);
  const lastTrip = Math.max(0, ...mine.filter((e) => e.type === "breaker_tripped").map((e) => Date.parse(e.ts) || 0));
  const start = Math.max(nowMs - BREAKER_WINDOW_MS, lastTrip);
  const mergedEvents = mine.filter((e) => e.type === "auto_merged" && (Date.parse(e.ts) || 0) >= start);
  const merged = new Set(mergedEvents.map((e) => e.pr_number));
  const mediumPrs = new Set(mergedEvents.filter((e) => MEDIUM_POLICY_IDS.includes(e.policy)).map((e) => e.pr_number));
  const bad = new Set();
  for (const e of mine) {
    if (!merged.has(e.pr_number)) continue;
    if (e.type === "post_merge_check" && e.ok === false) bad.add(e.pr_number);
    else if (e.type === "revert_opened" || e.type === "pr_reverted") bad.add(e.pr_number);
  }
  const badTested = [...bad].filter((n) => mediumPrs.has(n));
  return { trip: bad.size >= BREAKER_THRESHOLD || badTested.length >= TESTED_BREAKER_THRESHOLD, bad: [...bad], bad_tested: badTested };
}

/**
 * Evaluate the breaker for a repo and trip it if needed (writes <state>/factory/breaker.json,
 * logs `breaker_tripped`, notifies). Returns true when the repo is (now) tripped.
 * @param {string} repo
 * @param {object} d resolved deps
 */
export async function checkBreaker(repo, d) {
  if (breakerTrippedFor(repo)) return true;
  const since = new Date(d.nowDate().getTime() - BREAKER_WINDOW_MS - 24 * 3600 * 1000);
  const events = d.ledger.readEvents({ since, repo });
  const { trip, bad, bad_tested } = evaluateBreaker({ events, repo, now: d.nowDate() });
  if (!trip) return false;
  let existing = { version: 1, repos: {} };
  try {
    const cur = JSON.parse(fs.readFileSync(breakerFile(), "utf8"));
    if (cur && typeof cur.repos === "object") existing = cur;
  } catch {
    /* new file */
  }
  existing.repos[repo] = {
    tripped_at: d.nowDate().toISOString(),
    prs: bad,
    reason: bad_tested.length
      ? `a medium-risk auto-merged PR (${bad_tested.map((n) => `#${n}`).join(", ")}) was reverted or failed its post-merge check in 7 days`
      : `${bad.length} auto-merged PRs were reverted or failed their post-merge check in 7 days`,
  };
  writeJsonAtomic(breakerFile(), existing);
  d.ledger.appendEvent({ type: "breaker_tripped", repo, prs: bad });
  await notify(d, `circuit breaker tripped for ${repo}: autonomy is forced to draft_only. Delete ${breakerFile()} to re-arm.`);
  return true;
}

// ------------------------------------------------------------------ GitHub reads and writes used here

async function fetchChecks(repo, sha, d) {
  const gh = d.ghDeps;
  const pull = (x) => (Array.isArray(x) ? x : x ? [x] : []);
  const runs = pull(await d.github.ghJson(["api", "-X", "GET", `repos/${repo}/commits/${sha}/check-runs?per_page=100`, "--paginate"], gh)).flatMap((o) => o?.check_runs || []);
  const status = pull(await d.github.ghJson(["api", "-X", "GET", `repos/${repo}/commits/${sha}/status?per_page=100`, "--paginate"], gh));
  await markBillingBlocked(repo, runs, ghGetter(d.github.ghJson, gh));
  const seen = new Set();
  const statuses = [];
  for (const o of status) {
    for (const s of o?.statuses || []) {
      if (seen.has(s.context)) continue;
      seen.add(s.context);
      statuses.push(s);
    }
  }
  return normalizeChecks({ check_runs: runs, statuses });
}

/**
 * Merge through REST. `sha` makes GitHub reject the merge if the head moved after evaluation.
 * @returns {Promise<{merged:boolean, sha:string|null, message:string}>}
 */
async function mergePull(repo, number, { sha, method }, d) {
  if (!HEX40.test(String(sha))) throw new Error("merge needs the full 40 character head sha");
  const out = await d.github.ghJson(["api", "-X", "PUT", `repos/${repo}/pulls/${Number(number)}/merge`, "--input", "-"], d.ghDeps, {
    input: JSON.stringify({ merge_method: method, sha }),
  });
  return { merged: out?.merged !== false, sha: out?.sha ?? null, message: String(out?.message || "") };
}

// ------------------------------------------------------------------ notes

function buildNote({ sha, verdict, risk, wouldMerge, breaker, approval, testedWould }) {
  const lines = [NOTE_MARKER, `<!-- claudevin:release sha=${sha} -->`];
  lines.push(`Release policy check for ${sha.slice(0, 10)} (policy ${POLICY_ID}). Autonomy is draft_only${breaker ? " (the circuit breaker is tripped)" : ""}, so nothing was merged, marked ready or deployed.`);
  lines.push("");
  if (wouldMerge) {
    lines.push(`Under this policy the PR would be auto-merged once autonomy is set to auto_merge_low_risk: risk is ${risk.risk}, the harness review is current and clean, and the checks passed.`);
  } else {
    lines.push("Under this policy the PR would NOT be auto-merged. Reasons:");
    for (const r of verdict.reasons.filter((x) => !/^autonomy is/.test(x))) lines.push(`- ${cleanText(r)}`);
  }
  if (wouldMerge && approval) {
    lines.push("", approval.required
      ? `Oversight: merging this would also need a human's /approve first (${cleanText(approval.why, 160)}).`
      : `Oversight: merging this would not need a separate approval (${cleanText(approval.why, 160)}).`);
  }
  if (testedWould) lines.push("", `Under the stricter medium-risk policy (${TESTED_POLICY_ID}, autonomy auto_merge_tested) it would also be auto-merged: tests passed on this exact commit, the diff carries its own tests, and it is small and touches no sensitive path.`);
  lines.push("", "A human decides whether to merge this pull request.");
  return lines.join("\n");
}

// ------------------------------------------------------------------ post-merge: checks, revert, deploy

async function runPostMergeChecks(repo, repoCfg, prNumber, mergeSha, d) {
  const cmds = repoCfg.release.post_merge_check;
  if (!cmds.length) {
    d.ledger.appendEvent({ type: "post_merge_check", repo, pr_number: prNumber, merge_sha: mergeSha, ok: null, skipped: "no_check_configured" });
    return { ok: null, wt: null };
  }
  let wt = null;
  let ok = true;
  let output = "";
  try {
    wt = await d.makeWorktree(repo, { ref: mergeSha });
    for (const cmd of cmds) {
      const r = await d.runCmd(cmd[0], cmd.slice(1), { cwd: wt.dir, timeoutMs: d.checkTimeoutMs });
      output += `$ ${cmd.join(" ")}\n${tail(`${r.stdout}\n${r.stderr}`, 1200)}\n`;
      if (r.code !== 0 || r.timedOut) {
        ok = false;
        if (r.timedOut) output += "(timed out)\n";
        break;
      }
    }
  } catch (err) {
    ok = false;
    output += `error: ${String(err?.message || err).slice(0, 300)}\n`;
  }
  let outTail = tail(output, 2000);
  if (d.guard.scanForSecrets(outTail).length) outTail = "(output omitted: possible secret)";
  d.ledger.appendEvent({ type: "post_merge_check", repo, pr_number: prNumber, merge_sha: mergeSha, ok, tail: outTail });
  return { ok, wt };
}

async function openRevert(repo, repoCfg, pr, mergeSha, d) {
  const def = repoCfg.default_branch;
  const branch = `claude/revert-${pr.number}-${mergeSha.slice(0, 7)}`;
  if (!branch.startsWith("claude/revert-") || branch === def) throw new Error("refusing unsafe revert branch");
  let wt = null;
  try {
    wt = await d.makeWorktree(repo, { ref: def });
    const git = (args) => d.git(args, { cwd: wt.dir });
    const must = async (args) => {
      const r = await git(args);
      if (r.code !== 0) throw new Error(`git ${args[0]} failed: ${tail(r.stderr || r.stdout, 300)}`);
      return r.stdout;
    };
    await must(["checkout", "-b", branch]);
    const parents = (await must(["rev-list", "--parents", "-n", "1", mergeSha])).trim().split(/\s+/).length - 1;
    const revert = [...COMMIT_IDENTITY, "revert", "--no-edit", "--no-gpg-sign", ...(parents > 1 ? ["-m", "1"] : []), mergeSha];
    const r = await git(revert);
    if (r.code !== 0) {
      await git(["revert", "--abort"]);
      throw new Error(`revert did not apply cleanly: ${tail(r.stderr || r.stdout, 300)}`);
    }
    await must(["push", "origin", `HEAD:refs/heads/${branch}`]);
    const title = `Revert: ${cleanText(pr.title, 80)}`;
    const body = [
      NOTE_MARKER,
      `<!-- claudevin:revert pr=${pr.number} -->`,
      `Automatic revert of #${pr.number} (merge ${mergeSha.slice(0, 10)}): the post-merge check failed. This is a draft; a human decides whether to merge it.`,
    ].join("\n");
    const created = await d.github.createDraftPull(repo, { title, head: branch, base: def, body }, d.ghDeps);
    d.ledger.appendEvent({ type: "revert_opened", repo, pr_number: pr.number, revert_pr_number: created.number, branch, merge_sha: mergeSha });
    return created;
  } finally {
    try {
      await wt?.cleanup?.();
    } catch {
      /* best effort */
    }
  }
}

async function runDeploy(repo, repoCfg, prNumber, mergeSha, wt, d) {
  const cmd = repoCfg.release.deploy_command;
  const record = (extra) => d.ledger.appendEvent({ type: "deploy", repo, pr_number: prNumber, merge_sha: mergeSha, ...extra });
  const def = repoCfg.default_branch;
  // Deployed code must live on the default branch: the worktree has to be exactly the merge commit,
  // and that commit has to be an ancestor of the remote default branch. Never deploy from a branch.
  const head = (await d.git(["rev-parse", "HEAD"], { cwd: wt.dir })).stdout.trim().toLowerCase();
  if (head !== mergeSha.toLowerCase()) return record({ ok: false, skipped: "worktree_not_at_merge_commit" });
  const f = await d.git(["fetch", "--quiet", "origin", def], { cwd: wt.dir });
  if (f.code !== 0) return record({ ok: false, skipped: "could_not_fetch_default_branch" });
  const anc = await d.git(["merge-base", "--is-ancestor", mergeSha, "FETCH_HEAD"], { cwd: wt.dir });
  if (anc.code !== 0) return record({ ok: false, skipped: "merge_commit_not_on_default_branch" });
  // The deploy command is operator configuration and normally needs credentials, so it gets the
  // normal environment (post_merge_check, which runs repo code, gets the scrubbed one).
  const r = await d.run(cmd[0], cmd.slice(1), { cwd: wt.dir, env: process.env, timeoutMs: d.deployTimeoutMs });
  let outTail = tail(`${r.stdout}\n${r.stderr}`, 2000);
  if (d.guard.scanForSecrets(outTail).length) outTail = "(output omitted: possible secret)";
  const ok = r.code === 0 && !r.timedOut;
  record({ ok, code: r.code, timed_out: Boolean(r.timedOut), command: cmd[0], on_default_branch: true, tail: outTail });
  if (!ok) await notify(d, `deploy command failed for ${repo} at ${mergeSha.slice(0, 10)} (exit ${r.code}${r.timedOut ? ", timed out" : ""}).`);
  return ok;
}

/** Oversight gate for the deploy command: action "release" for a store release, otherwise "deploy". */
function askDeploy(repo, repoCfg, prNumber, mergeSha, d) {
  const action = repoCfg.release.store_release ? "release" : "deploy";
  return d.gate({
    action,
    repo,
    repoCfg,
    config: d.config,
    ref: `deploy@${mergeSha}`,
    summary: `Run the ${action} command (${repoCfg.release.deploy_command[0]}) for ${repo} at merge commit ${mergeSha.slice(0, 10)} (pull request #${prNumber}). The post-merge check passed.`,
    risk: action === "release" ? "ships to an app store; hard to take back" : "changes what runs in production",
    deps: d.oversightDeps,
  });
}

/** A deploy that is not approved (yet): leave a decision note once, and remember it so a later tick can retry. */
function noteDeployWaiting(repo, prNumber, mergeSha, ask, d, actions) {
  const type = ask.decision === "wait" ? "deploy_pending" : "deploy_dropped";
  actions.push({ repo, pr_number: prNumber, action: ask.decision === "wait" ? "deploy_awaiting_approval" : `deploy_${ask.decision}`, request_url: ask.request_url ?? null });
  try {
    const seen = d.ledger.readEvents({ repo, type }).some((e) => e.merge_sha === mergeSha);
    if (!seen) d.ledger.appendEvent({ type, repo, pr_number: prNumber, merge_sha: mergeSha, decision: ask.decision, reason: cleanText(ask.reason, 200), request_url: ask.request_url ?? null });
  } catch {
    /* best effort */
  }
}

/** Deploys that were waiting for approval on an earlier tick: ask again (read the answer) and run or drop them. */
async function retryPendingDeploys(repo, repoCfg, d, actions) {
  const events = d.ledger.readEvents({ repo, since: new Date(d.nowDate().getTime() - DECISION_MEMORY_MS) });
  const settled = new Set(events.filter((e) => e.type === "deploy" || e.type === "deploy_dropped").map((e) => e.merge_sha));
  const seen = new Set();
  for (const p of events.filter((e) => e.type === "deploy_pending")) {
    if (settled.has(p.merge_sha) || seen.has(p.merge_sha) || !HEX40.test(String(p.merge_sha))) continue;
    seen.add(p.merge_sha);
    const ask = await askDeploy(repo, repoCfg, p.pr_number, p.merge_sha, d);
    if (ask.decision === "wait") continue;
    if (ask.decision !== "proceed") {
      noteDeployWaiting(repo, p.pr_number, p.merge_sha, ask, d, actions);
      continue;
    }
    const s = factoryPaused(d);
    if (s.paused) return logPaused(d, "release_deploy", s);
    let wt = null;
    try {
      wt = await d.makeWorktree(repo, { ref: p.merge_sha });
      const done = await runDeploy(repo, repoCfg, p.pr_number, p.merge_sha, wt, d);
      actions.push({ repo, pr_number: p.pr_number, action: done === true ? "deployed" : "deploy_skipped_or_failed" });
    } finally {
      try {
        await wt?.cleanup?.();
      } catch {
        /* best effort */
      }
    }
  }
}

async function postMerge(repo, repoCfg, pr, mergeSha, d, actions, policy = POLICY_ID) {
  const check = await runPostMergeChecks(repo, repoCfg, pr.number, mergeSha, d);
  try {
    if (check.ok === false) {
      actions.push({ repo, pr_number: pr.number, action: "post_merge_check_failed" });
      await notify(d, `post-merge check failed for ${repo} #${pr.number} (merge ${mergeSha.slice(0, 10)}).`);
      if (repoCfg.release.revert_on_failure) {
        try {
          const rv = await openRevert(repo, repoCfg, pr, mergeSha, d);
          actions.push({ repo, pr_number: pr.number, action: "revert_opened", revert_pr_number: rv.number });
          await notify(d, `opened draft revert PR #${rv.number} in ${repo} for #${pr.number}.`);
        } catch (err) {
          d.ledger.appendEvent({ type: "revert_failed", repo, pr_number: pr.number, message: String(err?.message || err).slice(0, 300) });
          await notify(d, `could not open a revert for ${repo} #${pr.number}: a human must look at the default branch.`);
        }
      }
    } else if (check.ok === true && MEDIUM_POLICY_IDS.includes(policy) && repoCfg.release.deploy_command) {
      // The harness never deploys a medium-risk merge: a human ships it (docs/AUTONOMY.md).
      actions.push({ repo, pr_number: pr.number, action: "deploy_not_for_medium_risk" });
    } else if (check.ok === true && repoCfg.release.deploy_command && LOW_RUNG_LEVELS.includes(repoCfg.autonomy) && !breakerTrippedFor(repo)) {
      const ask = await askDeploy(repo, repoCfg, pr.number, mergeSha, d);
      if (ask.decision === "proceed") {
        const done = await runDeploy(repo, repoCfg, pr.number, mergeSha, check.wt, d);
        actions.push({ repo, pr_number: pr.number, action: done === true ? "deployed" : "deploy_skipped_or_failed" });
      } else {
        noteDeployWaiting(repo, pr.number, mergeSha, ask, d, actions);
      }
    }
  } finally {
    try {
      await check.wt?.cleanup?.();
    } catch {
      /* best effort */
    }
  }
}

// ------------------------------------------------------------------ manual reverts

async function detectManualReverts(repo, repoCfg, d) {
  const since = new Date(d.nowDate().getTime() - BREAKER_WINDOW_MS);
  const events = d.ledger.readEvents({ since, repo });
  const merged = events.filter((e) => e.type === "auto_merged");
  if (!merged.length) return;
  const known = new Set(events.filter((e) => e.type === "pr_reverted").map((e) => e.pr_number));
  const open = merged.filter((e) => !known.has(e.pr_number));
  if (!open.length) return;
  const commits = await d.github.ghJson(
    ["api", "-X", "GET", `repos/${repo}/commits?sha=${encodeURIComponent(repoCfg.default_branch)}&since=${encodeURIComponent(since.toISOString())}&per_page=100`],
    d.ghDeps,
  );
  for (const e of open) {
    const hit = (commits || []).find((c) => {
      const msg = String(c?.commit?.message || "");
      if (c.sha === e.merge_sha) return false;
      return msg.toLowerCase().includes(`this reverts commit ${String(e.merge_sha).toLowerCase()}`) || new RegExp(`Reverts\\s+${repo.replace(/[.]/g, "\\.")}#${e.pr_number}\\b`, "i").test(msg);
    });
    if (hit) d.ledger.appendEvent({ type: "pr_reverted", repo, pr_number: e.pr_number, revert_commit: hit.sha });
  }
}

// ------------------------------------------------------------------ the tick

/**
 * Run one release pass over every enabled repo. Never throws; per-PR failures are logged to the
 * ledger as `factory_error`.
 * @param {object} [deps] injectable: config, gh, github, ledger, guard, run, runCmd, git, makeWorktree,
 *   markReady, quotaPaused, now, checkTimeoutMs, deployTimeoutMs
 * @returns {Promise<{actions:object[], paused?:boolean, errors:number}>}
 */
export async function releaseTick(deps = {}) {
  const actions = [];
  let errors = 0;
  let d;
  try {
    d = resolveReleaseDeps(deps);
  } catch (err) {
    return { actions, errors: 1, error: String(err?.message || err).slice(0, 200) };
  }
  const logError = (step, repo, err) => {
    errors += 1;
    try {
      d.ledger.appendEvent({ type: "factory_error", step, repo: repo ?? null, message: String(err?.message || err).slice(0, 300) });
    } catch {
      /* nothing else to do */
    }
  };

  try {
    const status = factoryPaused(d);
    if (status.paused) {
      logPaused(d, "release", status);
      return { actions, paused: true, errors };
    }

    const memory = new Set(
      d.ledger
        .readEvents({ type: "release_decision", since: new Date(d.nowDate().getTime() - DECISION_MEMORY_MS) })
        .map((e) => `${e.repo}#${e.pr_number}@${e.head_sha}|${e.policy ?? POLICY_ID}|${e.decision}|${(e.codes || []).join(",")}`),
    );

    for (const repo of Object.keys(d.config.repos || {})) {
      const repoCfg = repoConfig(d.config, repo);
      if (!repoCfg) continue;
      try {
        await releaseRepo(repo, repoCfg, d, { actions, memory, logError });
      } catch (err) {
        logError("release_repo", repo, err);
      }
    }
  } catch (err) {
    logError("release_tick", null, err);
  }
  return { actions, errors };
}

async function releaseRepo(repo, repoCfg, d, { actions, memory, logError }) {
  const prefixes = repoCfg.reviewer.branch_prefixes;
  try {
    await detectManualReverts(repo, repoCfg, d);
  } catch (err) {
    logError("detect_reverts", repo, err);
  }
  let breaker = await checkBreaker(repo, d);
  if (!breaker && LOW_RUNG_LEVELS.includes(repoCfg.autonomy) && repoCfg.release.deploy_command) {
    try {
      await retryPendingDeploys(repo, repoCfg, d, actions);
    } catch (err) {
      logError("retry_deploys", repo, err);
    }
  }
  const open = (await d.github.listPulls(repo, { state: "open" }, d.ghDeps)) || [];
  let mergedThisTick = false;
  let seen = 0;

  for (const listed of open) {
    const ref = listed.head?.ref || "";
    if (!prefixes.some((p) => ref.startsWith(p))) continue;
    if (listed.head?.repo?.full_name !== repo || !repoCfg.allowed_actors.includes(listed.user?.login)) continue; // not ours: stay silent
    if (++seen > MAX_PRS_PER_REPO) break;
    try {
      const out = await releasePr(repo, repoCfg, listed.number, d, { breaker, mergedThisTick, memory, actions });
      if (out.merged) {
        mergedThisTick = true;
        breaker = await checkBreaker(repo, d);
      }
    } catch (err) {
      logError("release_pr", repo, err);
    }
  }
}

/** Whether the repo has CI workflows at `ref`: true, false (404) or null (could not tell). Read only when no check ran. */
async function repoHasWorkflows(repo, ref, d) {
  try {
    const out = await d.github.ghJson(["api", "-X", "GET", `repos/${repo}/contents/.github/workflows?ref=${ref}`], d.ghDeps);
    return Array.isArray(out) ? out.length > 0 : null;
  } catch (err) {
    return /404|not found/i.test(String(err?.message || err)) ? false : null;
  }
}

/** Every file path in the repo at `ref`, or null when GitHub truncated the list or the call failed. */
async function repoTree(repo, ref, d) {
  try {
    const out = await d.github.ghJson(["api", "-X", "GET", `repos/${repo}/git/trees/${ref}?recursive=1`], d.ghDeps);
    if (!out || out.truncated || !Array.isArray(out.tree)) return null;
    return out.tree.filter((t) => t?.type === "blob" && typeof t.path === "string").map((t) => t.path);
  } catch {
    return null;
  }
}

/**
 * Evaluate the medium-risk rung for a PR (always run for medium risk: in draft_only it is the dry run). Reads from
 * GitHub only what the verdict still needs, and only after the cheap gates had their say.
 */
async function evaluateTested({ repo, repoCfg, cfg, pr, sha, files, review, checks, reviews, risk, change, breaker, active, d }) {
  const testsPassed = parseTestsMarker(pr.body);
  const events = d.ledger.readEvents({ since: new Date(d.nowDate().getTime() - TESTED_MERGE_WINDOW_MS), repo, type: "auto_merged" });
  const mediumMergesToday = events.filter((e) => e.policy === TESTED_POLICY_ID).length;
  const assess = (tree) => assessTestedScope({ files, repoCfg, expectedFileCount: pr.changed_files, tree });
  let scope = assess(null);
  // The repo file list (one call) is only read when name-based coverage is on and the diff has no tests of its own.
  if (repoCfg.release.tested.counterpart_coverage && scope.codes.includes("diff_without_tests") && scope.codes.every((c) => c === "diff_without_tests")) scope = assess(await repoTree(repo, sha, d));
  const judge = (ciPresent) =>
    mayAutoMergeTested({
      pr,
      review,
      checks,
      testsPassed,
      testedSha: parseTestsSha(pr.body),
      ciPresent,
      scope,
      change,
      mediumMergesToday,
      // Dry run: judge the PR as if the repo were enabled and the breaker were not tripped; the real state is in `mode`.
      repoCfg: active ? cfg : { ...repoCfg, autonomy: "auto_merge_tested" },
      risk,
      breaker: active ? breaker : false,
      changesRequested: hasChangesRequested(reviews),
      now: d.nowDate(),
    });
  let verdict = judge(null);
  // The workflow lookup only matters when it is the one thing standing in the way: spare the shared API budget otherwise.
  if (verdict.codes.length === 1 && verdict.codes[0] === "ci_not_reported") verdict = judge(await repoHasWorkflows(repo, sha, d));
  return { verdict, scope };
}

/**
 * Evaluate the verified rung for a medium-risk PR. Reads the PR's comments (one call) for the verification record; an
 * unreadable comment list is "no verification", never an exception, so the PR is simply not merged.
 */
async function evaluateVerified({ cfg, pr, sha, review, checks, reviews, risk, change, breaker, comments, ownerApproved, d }) {
  const verification = Array.isArray(comments) ? pickVerification(comments, { allowedActors: cfg.allowed_actors, headSha: sha }) : { state: "unreadable", head_sha: null, kinds: [], author: null };
  const verdict = mayAutoMergeVerified({
    pr,
    review,
    checks,
    testsPassed: parseTestsMarker(pr.body),
    verification,
    change,
    ownerApproved,
    repoCfg: cfg,
    risk,
    breaker,
    changesRequested: hasChangesRequested(reviews),
    now: d.nowDate(),
  });
  return { verdict, verification };
}

async function releasePr(repo, repoCfg, number, d, { breaker, mergedThisTick, memory, actions }) {
  const pr = await d.github.getPull(repo, number, d.ghDeps);
  const sha = String(pr?.head?.sha || "");
  if (!pr || !HEX40.test(sha)) return {};
  const effective = breaker ? "draft_only" : repoCfg.autonomy;
  const cfg = { ...repoCfg, autonomy: effective };

  const files = (await d.github.getPullFiles(repo, number, d.ghDeps)) || [];
  const risk = classifyRisk({ files, repoCfg: cfg, expectedFileCount: pr.changed_files });
  const reviews = (await d.github.listReviews(repo, number, d.ghDeps)) || [];
  const review = pickHarnessReview(reviews, { allowedActors: repoCfg.allowed_actors, headSha: sha });
  let checks = null;
  try {
    checks = await fetchChecks(repo, sha, d);
  } catch {
    checks = null; // unreadable checks block the merge
  }
  const lowVerdict = mayAutoMerge({
    pr,
    review,
    checks,
    testsPassed: parseTestsMarker(pr.body),
    repoCfg: cfg,
    risk,
    breaker,
    changesRequested: hasChangesRequested(reviews),
    now: d.nowDate(),
  });

  // Oversight category of this change: touching the factory itself or a restricted area always needs a human.
  const change = classifyChange({ labels: pr.labels, files, risk, title: pr.title });
  const testedActive = effective === "auto_merge_tested" && risk.risk === "medium";
  // On the verified level the PR's comments carry the verification record and the owner's decision (one read). An
  // unreadable list is "no verification" and "no decision", never an exception.
  let comments = null;
  if (effective === "auto_merge_verified") {
    try {
      comments = (await d.github.listIssueComments(repo, number, d.ghDeps)) || [];
    } catch {
      comments = null;
    }
  }
  const decision = comments ? pickOwnerDecision(comments, { allowedActors: repoCfg.allowed_actors }) : null;
  // An owner approval sends the PR through the verified rung whatever its risk, so it still needs a passing
  // verification record for its head; the rung then waives what the owner accepted (factory/policy.mjs).
  const ownerApproved = decision?.action === "approve";
  // The medium-risk rung is evaluated for every medium PR, enabled or not: when it is not enabled this is the dry run.
  const verifiedActive = effective === "auto_merge_verified" && (risk.risk === "medium" || ownerApproved);
  // A repo on the verified level has its own rung for medium PRs: the tested rung's dry run is not run for it.
  const tested = risk.risk === "medium" && !verifiedActive ? await evaluateTested({ repo, repoCfg, cfg, pr, sha, files, review, checks, reviews, risk, change, breaker, active: testedActive, d }) : null;
  const verified = verifiedActive ? await evaluateVerified({ cfg, pr, sha, review, checks, reviews, risk, change, breaker, comments, ownerApproved, d }) : null;
  const verdict = testedActive ? tested.verdict : verifiedActive ? verified.verdict : lowVerdict;
  const policy = testedActive ? TESTED_POLICY_ID : verifiedActive ? VERIFIED_POLICY_ID : POLICY_ID;
  // Evidence the medium rungs add to their ledger decisions.
  const rungExtra = testedActive ? { scope: tested.scope.stats } : verifiedActive ? { verification: verified.verification.state, verified_kinds: verified.verification.kinds, build_settled_record: verified.verification.build_settled === true, forgiven_majors: verified.verdict.forgiven ?? { unverifiable: 0, build_settled: 0 }, ...(ownerApproved ? { owner_decision: "approve", owner_decision_comment: decision.id ?? null } : {}) } : {};
  const record = (decision, extra = {}, as = { verdict, policy }) => {
    const key = `${repo}#${number}@${sha}|${as.policy}|${decision}|${as.verdict.codes.join(",")}`;
    const act = decision === "merge" || decision === "mark_ready";
    if (!act && memory.has(key)) return;
    memory.add(key);
    d.ledger.appendEvent({
      type: "release_decision",
      repo,
      pr_number: number,
      head_sha: sha,
      decision,
      mode: effective,
      risk: risk.risk,
      policy: as.policy,
      codes: as.verdict.codes,
      reasons: as.verdict.reasons.map((r) => cleanText(r, 160)).slice(0, 12),
      ...extra,
    });
  };

  // draft_only (or breaker tripped): record and, once the picture is final, leave one note per sha.
  if (!LOW_RUNG_LEVELS.includes(effective)) {
    const policyOnly = lowVerdict.codes.filter((c) => c !== "autonomy_draft_only" && c !== "breaker_tripped");
    const would = policyOnly.length === 0;
    record(would ? "would_merge" : "blocked");
    // Dry run of the medium rung: its own decision, under its own policy id, so counts can be told apart.
    let testedWould = false;
    if (tested) {
      testedWould = tested.verdict.ok;
      record(testedWould ? "would_merge" : "blocked", { scope: tested.scope.stats }, { verdict: tested.verdict, policy: TESTED_POLICY_ID });
    }
    const approval = requiresApproval({ action: "merge", category: change.category, oversight: resolveOversight(d.config, repo) });
    if (policyOnly.every((c) => !TRANSIENT_CODES.has(c))) await postNoteOnce(repo, number, sha, d, { verdict: lowVerdict, risk, wouldMerge: would, breaker, approval, testedWould });
    actions.push({ repo, pr_number: number, action: would ? "would_merge" : "blocked", codes: lowVerdict.codes });
    if (tested) actions.push({ repo, pr_number: number, action: testedWould ? "would_merge_tested" : "blocked_tested", codes: tested.verdict.codes });
    return {};
  }

  if (!verdict.ok) {
    record("blocked", rungExtra);
    actions.push({ repo, pr_number: number, action: "blocked", codes: verdict.codes });
    // A repo on the low-risk rung gets the medium rung's dry run too, so its would_merge count is visible before opting in.
    if (tested && !testedActive) {
      record(tested.verdict.ok ? "would_merge" : "blocked", { scope: tested.scope.stats }, { verdict: tested.verdict, policy: TESTED_POLICY_ID });
      actions.push({ repo, pr_number: number, action: tested.verdict.ok ? "would_merge_tested" : "blocked_tested", codes: tested.verdict.codes });
    }
    return {};
  }
  if (mergedThisTick) {
    actions.push({ repo, pr_number: number, action: "deferred_one_merge_per_tick" });
    return {};
  }

  // Oversight: a human may have to say yes before anything below changes GitHub (mark ready and merge are
  // one request, bound to this head sha). `wait` does nothing this tick; `denied` labels the PR and this
  // sha is never retried; `expired` drops the action (on_timeout skip) or asks again (ask_again).
  // The owner's approval on the PR answers a restricted_change (it is the approval); the hard floor still asks.
  const category = verifiedActive && ownerApproved && change.category === "restricted_change" ? null : change.category;
  const ask = await d.gate({
    action: "merge",
    category,
    repo,
    repoCfg,
    config: d.config,
    ref: `pr#${number}@${sha}`,
    summary: `Merge pull request #${number} "${cleanText(pr.title, 80)}" at ${sha.slice(0, 10)} into ${repoCfg.default_branch} (${repoCfg.release.merge_method}). It passed every release policy gate (${policy}).`,
    risk: `${risk.risk}${change.category ? `; category ${change.category}: ${change.reasons.join("; ")}` : ""}${category !== change.category ? "; approved by the owner on the PR" : ""}`,
    details: { links: [pr.html_url].filter(Boolean) },
    deps: d.oversightDeps,
  });
  if (ask.decision !== "proceed") {
    const decision = { wait: "awaiting_approval", denied: "approval_denied", expired: "approval_expired" }[ask.decision] || "awaiting_approval";
    record(decision, { approval: cleanText(ask.reason, 200), request_url: ask.request_url ?? null });
    actions.push({ repo, pr_number: number, action: decision, request_url: ask.request_url ?? null });
    if (ask.decision === "denied" && !(pr.labels || []).some((l) => String(l?.name ?? l).toLowerCase() === DENIED_LABEL)) {
      try {
        await d.github.addLabel(repo, number, DENIED_LABEL, d.ghDeps);
      } catch {
        /* the ledger has the denial */
      }
    }
    return {};
  }
  const approval = cleanText(ask.reason, 100);

  // Everything below changes GitHub state. Re-check the kill switch right before each change.
  const stop = () => {
    const s = factoryPaused(d);
    if (s.paused) logPaused(d, "release_merge", s);
    return s.paused;
  };

  if (pr.draft) {
    if (stop()) return {};
    const res = await (d.markReady ?? markReady)(repo, number, d.ghDeps);
    record("mark_ready", { ok: res.ok, approval });
    actions.push({ repo, pr_number: number, action: res.ok ? "marked_ready" : "mark_ready_failed" });
    // The merge happens on a later tick against fresh data: marking ready can start CI that did
    // not run on the draft, and the settle gate in the policy holds the merge until it has.
    return {};
  }

  if (stop()) return {};
  const fresh = await d.github.getPull(repo, number, d.ghDeps);
  if (String(fresh?.head?.sha || "") !== sha || fresh.state !== "open") {
    record("aborted_head_changed");
    actions.push({ repo, pr_number: number, action: "aborted_head_changed" });
    return {};
  }
  record("merge", { approval, ...rungExtra });
  let res;
  try {
    res = await mergePull(repo, number, { sha, method: repoCfg.release.merge_method }, d);
  } catch (err) {
    d.ledger.appendEvent({ type: "release_merge_failed", repo, pr_number: number, head_sha: sha, message: String(err?.message || err).slice(0, 300) });
    actions.push({ repo, pr_number: number, action: "merge_failed" });
    return {};
  }
  if (!res.merged || !res.sha) {
    d.ledger.appendEvent({ type: "release_merge_failed", repo, pr_number: number, head_sha: sha, message: cleanText(res.message, 200) });
    actions.push({ repo, pr_number: number, action: "merge_failed" });
    return {};
  }
  d.ledger.appendEvent({ type: "auto_merged", repo, pr_number: number, head_sha: sha, merge_sha: res.sha, method: repoCfg.release.merge_method, policy });
  d.ledger.appendEvent({ type: "pr_merged", repo, pr_number: number, pr_url: pr.html_url, branch: pr.head.ref, merge_sha: res.sha, auto: true });
  actions.push({ repo, pr_number: number, action: "merged", merge_sha: res.sha });
  try {
    const f = verifiedActive ? verdict.forgiven : null;
    const forgivenLine = f && f.unverifiable + f.build_settled > 0 ? `\nForgiven Major findings: ${f.unverifiable + f.build_settled} (unverifiable: ${f.unverifiable}, build_settled: ${f.build_settled}), against the verification record for this head.` : "";
    const ownerLine = verifiedActive && ownerApproved ? "\nThe owner approved this pull request (an owner decision comment), which accepts its risk class, restricted area and review findings; the verification record, CI and the other gates still applied." : "";
    await d.github.commentIssue(repo, number, `${NOTE_MARKER}\nMerged by the release policy ${policy} at head ${sha.slice(0, 10)}. Post-merge checks follow.${forgivenLine}${ownerLine}`, d.ghDeps);
  } catch {
    /* the merge already happened; the ledger has it */
  }
  await postMerge(repo, repoCfg, pr, res.sha, d, actions, policy);
  return { merged: true };
}

async function postNoteOnce(repo, number, sha, d, info) {
  const posted = d.ledger.readEvents({ type: "release_note", repo }).some((e) => e.pr_number === number && e.head_sha === sha);
  if (posted) return false;
  const marker = `claudevin:release sha=${sha}`;
  const comments = (await d.github.listIssueComments(repo, number, d.ghDeps)) || [];
  if (comments.some((c) => String(c.body || "").includes(marker))) {
    d.ledger.appendEvent({ type: "release_note", repo, pr_number: number, head_sha: sha, existing: true });
    return false;
  }
  await d.github.commentIssue(repo, number, buildNote({ sha, ...info }), d.ghDeps);
  d.ledger.appendEvent({ type: "release_note", repo, pr_number: number, head_sha: sha });
  return true;
}
