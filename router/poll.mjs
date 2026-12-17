// Router: polls GitHub (REST only) and turns trusted events into queue tasks.
//
// Security model: a task is created only from content authored by a login in
// the repo's allowed_actors. Text from anyone else is never copied into a task
// spec, and skipped entries carry logins and ids only, never bodies.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isoWeekKey, periodKey, shouldRunWeekly } from "./schedules.mjs";
import { playbookFromLabels } from "../knowledge/playbooks.mjs";
import { isLightKind } from "../lib/ledger.mjs";
import { scanForSecrets } from "../lib/guard.mjs";
import { extractBlockingFindings, isUnverifiableFinding, buildAutofixSpec, buildConflictSpec, buildTestFailureSpec } from "./autofix.mjs";
import { markBillingBlocked } from "../lib/billing-checks.mjs";
import { normalizeChecks, parseReviewBody, parseTestsMarker, pickVerification, failedVerificationReport, classifyRisk, classifyChange, pickHarnessReview, unforgivenFindings } from "../factory/policy.mjs";
import { pickOwnerDecision, capWithGrant } from "../lib/owner-decision.mjs";
import { derivePrState, stateTagsOn, tagFor, TAG_STYLE, OWNER_LABELS, capTagsOn, capTagFor, CAP_STYLE, TEST_STATES, closedTagPlan } from "../lib/pr-state.mjs";
import { assessMergedPr, renderDeployCheckComment, CHECK_TAGS } from "../lib/deploy-check.mjs";

/** Label the factory puts on issues it filed while oversight is approve_all; the router leaves them alone. */
const AWAITING_LABEL = "awaiting-approval";
/** Marker the reviewer includes in every review body it posts. */
export const REVIEW_MARKER = "<!-- claudevin:review -->";
/** Any comment or review body starting a marker with this prefix came from the harness. */
export const HARNESS_MARKER_PREFIX = "<!-- claudevin:";

const MENTION_RE = /(?<![\w@])@claude(?![\w-])/i;
const MAX_TRACKED = 500;
const DAY_MS = 86400000;

// Task priorities: higher number is claimed first by the queue.
const PRIORITY = { comment: 7, issue: 5, review: 4, schedule: 3, lesson: 2, wiki: 1 };

/**
 * True when the text contains the literal token @claude (case-insensitive,
 * word boundary, so "@claude-bot" and "me@claude.com" do not count).
 * @param {string} text
 * @returns {boolean}
 */
export function hasMention(text) {
  return typeof text === "string" && MENTION_RE.test(text);
}

/**
 * Case-insensitive membership test against an allowed_actors list.
 * @param {string|undefined|null} login
 * @param {string[]|undefined} allowed
 * @returns {boolean}
 */
export function isAllowed(login, allowed) {
  if (!login || !Array.isArray(allowed)) return false;
  const l = String(login).toLowerCase();
  return allowed.some((a) => String(a).toLowerCase() === l);
}

function slugify(text, fallback) {
  const s = String(text || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40)
    .replace(/-+$/g, "");
  return s || fallback;
}

// ---------------------------------------------------------------- state file

function defaultStateDir() {
  return process.env.CLAUDEVIN_STATE || path.join(os.homedir(), ".claudevin");
}

function emptyRepoState() {
  return { since: null, comments_since: null, comments: [], review_comments_since: null, review_comments: [], issues: {},wiki_week: null, schedules: {}, merged: [], closed: [], lessons: [], reviews: {}, autofix: {} };
}

/**
 * Load router state from <stateDir>/router.json (empty state if missing or corrupt).
 * @param {string} stateDir
 * @returns {{repos: Object<string, object>}}
 */
export function loadState(stateDir) {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(stateDir, "router.json"), "utf8"));
    if (raw && typeof raw === "object" && raw.repos && typeof raw.repos === "object") return raw;
  } catch {
    // missing or unreadable: start fresh
  }
  return { repos: {} };
}

/**
 * Write router state atomically (temp file then rename).
 * @param {string} stateDir
 * @param {object} state
 */
export function saveState(stateDir, state) {
  fs.mkdirSync(stateDir, { recursive: true });
  const file = path.join(stateDir, "router.json");
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2) + "\n");
  fs.renameSync(tmp, file);
}

function remember(list, value) {
  if (!list.includes(value)) list.push(value);
  while (list.length > MAX_TRACKED) list.shift();
}

// -------------------------------------------------------------------- deps

async function buildCtx(deps) {
  const d = { ...deps };
  if (!d.config) d.config = (await import("../lib/config.mjs")).loadConfig();
  if (!d.github) d.github = await import("../lib/github.mjs");
  if (!d.queue) d.queue = await import("../lib/queue.mjs");
  if (!d.ledger) d.ledger = await import("../lib/ledger.mjs");
  if (!d.quotaPaused) d.quotaPaused = (await import("../lib/guard.mjs")).quotaPaused;
  if (!d.stateDir) d.stateDir = (await import("../lib/paths.mjs")).stateDir();
  const nowFn = typeof d.now === "function" ? d.now : () => (d.now ? new Date(d.now) : new Date());
  const ghDeps = d.gh ? { gh: d.gh } : {};
  const api = (p) => d.github.ghJson(["api", "-X", "GET", p, "--paginate"], ghDeps);
  return {
    config: d.config,
    github: d.github,
    queue: d.queue,
    ledger: d.ledger,
    quotaPaused: d.quotaPaused,
    stateDir: d.stateDir,
    now: () => new Date(nowFn()),
    ghDeps,
    api,
    maxRunsPerDay: d.config.limits?.max_runs_per_day ?? 6,
    // PRs the tag keeper may relabel in one poll, over all repos (GitHub limits content-creating requests per hour).
    tagBudget: { left: Number.isInteger(d.maxTagWritesPerPoll) ? d.maxTagWritesPerPoll : MAX_TAG_WRITES_PER_POLL },
  };
}

function enabledRepoConfig(config, name) {
  const rc = config.repos?.[name];
  if (!rc || rc.enabled === false) return null;
  return rc;
}

// --------------------------------------------------------------- enqueueing

async function capReached(ctx) {
  const started = await ctx.ledger.runsToday();
  const queued = await ctx.queue.list({ status: "queued" });
  // Review and lesson tasks are exempt from the daily cap (lib/ledger.mjs LIGHT_KINDS), so queued ones do not count.
  return started + queued.filter((t) => !isLightKind(t.kind)).length >= ctx.maxRunsPerDay;
}

/**
 * Enqueue one task honouring quota pause and the per-day cap.
 * Returns {handled} true when the item is safe to mark as handled
 * (enqueued or already known to the queue), false to retry next poll.
 */
async function tryEnqueue(ctx, result, partial, ref) {
  const q = await ctx.quotaPaused();
  if (q && q.paused) {
    result.skipped.push({ reason: "quota_pause", until: q.until ?? null, ...ref });
    return { handled: false };
  }
  if (await capReached(ctx)) {
    result.skipped.push({ reason: "daily_cap", ...ref });
    return { handled: false };
  }
  const task = await ctx.queue.enqueue(partial);
  if (!task) {
    result.skipped.push({ reason: "duplicate", dedupe_key: partial.dedupe_key, ...ref });
    return { handled: true };
  }
  result.enqueued.push(task.id);
  return { handled: true, task };
}

function agentBranch(ref, prefixes) {
  return typeof ref === "string" && prefixes.some((p) => ref.startsWith(p));
}

// ---------------------------------------------------------------- per repo

async function pollIssues(ctx, repo, rc, rs, result) {
  const { github, ghDeps } = ctx;
  const issues = await github.listIssues(repo, { label: rc.label, state: "open", since: rs.since || undefined }, ghDeps);
  for (const issue of issues || []) {
    if (issue.pull_request) continue;
    const n = issue.number;
    const ref = { repo, number: n };
    // Issues the factory filed in approve_all mode wait for a human's approval (docs/OVERSIGHT.md).
    if ((issue.labels || []).some((l) => String(typeof l === "string" ? l : l?.name).toLowerCase() === AWAITING_LABEL)) {
      result.skipped.push({ reason: "awaiting_approval", ...ref });
      continue;
    }
    const events = await ctx.api(`repos/${repo}/issues/${n}/events?per_page=100`);
    const labeled = (Array.isArray(events) ? events : []).filter(
      (e) => e.event === "labeled" && String(e.label?.name || "").toLowerCase() === String(rc.label || "").toLowerCase(),
    );
    const last = labeled[labeled.length - 1];
    if (!last) {
      result.skipped.push({ reason: "no_label_event", ...ref });
      continue;
    }
    const prev = rs.issues[n];
    if (prev && prev.label_event_id === last.id) continue; // already handled this labeling
    const actor = last.actor?.login;
    if (!isAllowed(actor, rc.allowed_actors)) {
      result.skipped.push({ reason: "actor_not_allowed", actor: actor ?? null, ...ref });
      continue;
    }
    const author = issue.user?.login;
    if (!isAllowed(author, rc.allowed_actors)) {
      result.skipped.push({ reason: "issue_author_not_allowed", actor: author ?? null, ...ref });
      continue;
    }
    const spec = { title: issue.title, body: issue.body || "", branch_hint: slugify(issue.title, `issue-${n}`) };
    const playbook = playbookFromLabels(issue.labels);
    if (playbook) spec.playbook = playbook;
    const out = await tryEnqueue(
      ctx,
      result,
      {
        kind: "issue",
        repo,
        priority: PRIORITY.issue,
        dedupe_key: `issue:${repo}#${n}:${issue.updated_at}`,
        source: { type: "issue", number: n, url: issue.html_url, actor },
        spec,
      },
      ref,
    );
    if (out.handled) rs.issues[n] = { label_event_id: last.id, updated_at: issue.updated_at, task_id: out.task?.id ?? null };
  }
}

async function pollComments(ctx, repo, rc, rs, result, prefixes, startedAt) {
  const { github, ghDeps } = ctx;
  const since = rs.comments_since || rs.since || new Date(startedAt.getTime() - DAY_MS).toISOString();
  const comments = await ctx.api(`repos/${repo}/issues/comments?since=${encodeURIComponent(since)}&sort=updated&direction=asc&per_page=100`);
  const list = Array.isArray(comments) ? comments : [];
  const issueCache = new Map();
  const getIssueCached = async (n) => {
    if (!issueCache.has(n)) issueCache.set(n, await github.getIssue(repo, n, ghDeps));
    return issueCache.get(n);
  };
  let allOk = true;

  for (const c of list) {
    const body = typeof c.body === "string" ? c.body : "";
    if (!hasMention(body)) continue;
    if (body.includes(HARNESS_MARKER_PREFIX)) continue; // our own comments never trigger work
    if (rs.comments.includes(c.id)) continue;
    const n = Number(String(c.issue_url || "").match(/\/issues\/(\d+)$/)?.[1]);
    const ref = { repo, comment_id: c.id, number: Number.isFinite(n) ? n : null };
    const login = c.user?.login;
    if (!isAllowed(login, rc.allowed_actors)) {
      result.skipped.push({ reason: "actor_not_allowed", actor: login ?? null, ...ref });
      continue;
    }
    if (!Number.isFinite(n)) {
      result.skipped.push({ reason: "bad_issue_url", ...ref });
      continue;
    }
    const issue = await getIssueCached(n);
    if (!issue || issue.state === "closed") {
      result.skipped.push({ reason: "target_closed", ...ref });
      continue;
    }
    const authorOk = isAllowed(issue.user?.login, rc.allowed_actors);
    let spec;
    let source;
    if (issue.pull_request) {
      const pr = await github.getPull(repo, n, ghDeps);
      const head = pr?.head;
      if (!pr || pr.state !== "open") {
        result.skipped.push({ reason: "target_closed", ...ref });
        continue;
      }
      if (!agentBranch(head?.ref, prefixes) || head?.repo?.full_name !== repo) {
        result.skipped.push({ reason: "not_agent_pr", ...ref });
        continue;
      }
      if (!isAllowed(pr.user?.login, rc.allowed_actors)) {
        result.skipped.push({ reason: "issue_author_not_allowed", actor: pr.user?.login ?? null, ...ref });
        continue;
      }
      spec = {
        title: `Follow up on PR #${n}: ${pr.title}`,
        body: `${body}\n\n---\nPull request #${n} description:\n${pr.body || ""}`,
        branch_hint: head.ref,
        continue_branch: head.ref,
      };
      source = { type: "pr", number: n, url: pr.html_url || issue.html_url, actor: login };
    } else {
      // Issue text is only used when its author is allowed too.
      spec = authorOk
        ? { title: issue.title, body: `${body}\n\n---\nIssue #${n} description:\n${issue.body || ""}`, branch_hint: slugify(issue.title, `issue-${n}`) }
        : { title: `Request in comment on issue #${n}`, body, branch_hint: `issue-${n}` };
      source = { type: "issue", number: n, url: issue.html_url, actor: login };
    }
    const out = await tryEnqueue(
      ctx,
      result,
      { kind: "comment", repo, priority: PRIORITY.comment, dedupe_key: `comment:${repo}#${c.id}`, source, spec },
      ref,
    );
    if (out.handled) remember(rs.comments, c.id);
    else allOk = false;
  }

  // Advance the watermark to poll start (minus overlap). If an enqueue was
  // deferred (cap or quota), keep the old watermark so it retries next poll.
  if (allOk) rs.comments_since = new Date(startedAt.getTime() - 60000).toISOString();
}

/** Inline review comments on diff lines of agent PRs (a separate endpoint from issue comments). */
async function pollReviewComments(ctx, repo, rc, rs, result, prefixes, startedAt) {
  const { github, ghDeps } = ctx;
  const since = rs.review_comments_since || rs.since || new Date(startedAt.getTime() - DAY_MS).toISOString();
  const comments = await ctx.api(`repos/${repo}/pulls/comments?since=${encodeURIComponent(since)}&sort=updated&direction=asc&per_page=100`);
  const prCache = new Map();
  let allOk = true;

  for (const c of Array.isArray(comments) ? comments : []) {
    const body = typeof c.body === "string" ? c.body : "";
    if (!hasMention(body)) continue;
    if (body.includes(HARNESS_MARKER_PREFIX)) continue;
    if (rs.review_comments.includes(c.id)) continue;
    const n = Number(String(c.pull_request_url || "").match(/\/pulls\/(\d+)$/)?.[1]);
    const ref = { repo, review_comment_id: c.id, number: Number.isFinite(n) ? n : null };
    const login = c.user?.login;
    if (!isAllowed(login, rc.allowed_actors)) {
      result.skipped.push({ reason: "actor_not_allowed", actor: login ?? null, ...ref });
      continue;
    }
    if (!Number.isFinite(n)) {
      result.skipped.push({ reason: "bad_pull_url", ...ref });
      continue;
    }
    if (!prCache.has(n)) prCache.set(n, await github.getPull(repo, n, ghDeps));
    const pr = prCache.get(n);
    const head = pr?.head;
    if (!pr || pr.state !== "open") {
      result.skipped.push({ reason: "target_closed", ...ref });
      continue;
    }
    if (!agentBranch(head?.ref, prefixes) || head?.repo?.full_name !== repo) {
      result.skipped.push({ reason: "not_agent_pr", ...ref });
      continue;
    }
    if (!isAllowed(pr.user?.login, rc.allowed_actors)) {
      result.skipped.push({ reason: "issue_author_not_allowed", actor: pr.user?.login ?? null, ...ref });
      continue;
    }
    const line = c.line ?? c.original_line ?? null;
    const hunk = String(c.diff_hunk || "").split("\n").slice(-20).join("\n");
    const out = await tryEnqueue(
      ctx,
      result,
      {
        kind: "comment",
        repo,
        priority: PRIORITY.comment,
        dedupe_key: `review_comment:${repo}#${c.id}`,
        source: { type: "pr", number: n, url: c.html_url || pr.html_url, actor: login },
        spec: {
          title: `Follow up on PR #${n}: ${pr.title}`,
          body: `${body}\n\n---\nInline review comment on ${c.path}${line != null ? ` line ${line}` : ""}:\n\`\`\`diff\n${hunk}\n\`\`\`\n\n---\nPull request #${n} description:\n${pr.body || ""}`,
          branch_hint: head.ref,
          continue_branch: head.ref,
        },
      },
      ref,
    );
    if (out.handled) remember(rs.review_comments, c.id);
    else allOk = false;
  }
  if (allOk) rs.review_comments_since = new Date(startedAt.getTime() - 60000).toISOString();
}

// A hold / do-not-merge / needs-owner label only matters to the merge policy (factory/policy.mjs). The auto-fix loop
// never merges, so it fixes held PRs like any other (owner decision 2026-12-12).
const NOTE_MARKER = "<!-- claudevin:note -->";
const AUTO_KEY_RE = /^auto(?:fix|conflict):(.+)#(\d+):/;

function autofixState(rs) {
  const a = (rs.autofix = rs.autofix && typeof rs.autofix === "object" ? rs.autofix : {});
  if (!a.attempts || typeof a.attempts !== "object") a.attempts = {};
  // Owner retry grants per PR: {id, base, at}. `base` is the attempts used when the retry decision was first seen.
  if (!a.grants || typeof a.grants !== "object") a.grants = {};
  for (const k of ["seen", "logged", "mergeable"]) if (!Array.isArray(a[k])) a[k] = [];
  if (!a.day || typeof a.day !== "object") a.day = { date: null, count: 0 };
  return a;
}

/**
 * Record an owner `retry` decision the first time it is seen: RETRY_GRANT more fix attempts from here, and the fix
 * loop's "already handled" and "stopped" memory for this PR is cleared so it works the PR again. Returns true when the
 * grant is new.
 */
function recordRetryGrant(a, n, decision, attemptsUsed, nowMs) {
  const key = String(n);
  if (!decision || decision.action !== "retry" || a.grants[key]?.id === decision.id) return false;
  a.grants[key] = { id: decision.id, base: Number(attemptsUsed) || 0, at: nowMs };
  const mine = (k) => k.startsWith(`${key}:`) || k.startsWith(`c:${key}:`) || k.startsWith(`v:${key}:`);
  a.seen = a.seen.filter((k) => !mine(String(k)));
  a.logged = a.logged.filter((k) => String(k) !== `exhausted:${key}`);
  const keys = Object.keys(a.grants);
  for (const k of keys.slice(0, Math.max(0, keys.length - MAX_TRACKED))) delete a.grants[k];
  return true;
}

async function fetchChecks(ctx, repo, sha) {
  const flat = (x) => (Array.isArray(x) ? x : x ? [x] : []);
  const runs = flat(await ctx.api(`repos/${repo}/commits/${sha}/check-runs?per_page=100`)).flatMap((o) => o?.check_runs || []);
  const status = flat(await ctx.api(`repos/${repo}/commits/${sha}/status?per_page=100`));
  await markBillingBlocked(repo, runs, (p) => ctx.api(p));
  const seen = new Set();
  const statuses = [];
  for (const o of status) {
    for (const st of o?.statuses || []) {
      if (seen.has(st.context)) continue;
      seen.add(st.context);
      statuses.push(st);
    }
  }
  return normalizeChecks({ check_runs: runs, statuses });
}

/**
 * Make-mergeable loop (on by default, `review_autofix.enabled:false` turns it off per repo; docs/ROUTER.md "Review auto-fix"). For each open agent PR
 * it enqueues at most ONE follow-up `comment` task per situation that continues the PR branch:
 *   conflicts       the PR conflicts with the default branch (merge the default branch in; dedupe autoconflict:<repo>#<n>:<base sha>)
 *   review_findings the latest claudevin review is for the current head sha and has Blocker/Major findings (autofix:<repo>#<n>:<head sha>)
 *   failing_checks  CI checks failed on the head sha, or the worker's own tests failed (bundled into the autofix task)
 *   test_failures   a verification record by an allowed actor says `fail` for the head sha (a test machine built or
 *                   launched it and it failed). Needs pr_tags on the repo: the tag keeper is what reads the records
 *                   (autofix:<repo>#<n>:<head sha>:test)
 * It never merges, marks ready, approves or labels anything. Caps: max_attempts_per_pr (ever, all actions together;
 * test_failures may use extra_attempts_for_test_failures more)
 * and max_per_day (UTC day, per repo). After a fix is pushed the existing review flow reviews the new head sha, and
 * the loop looks again; it ends when the PR is clean or a cap is hit (one note is then posted on the PR).
 *
 * `opts` is used by `agentctl autofix-backfill` (autofixBackfill below): `backfill` ignores the per-day cap (and does
 * not count against it), `dry` changes nothing (no enqueue, no ledger, no PR note; the caller must not save state),
 * `report` collects one row per PR ({pr, action, outcome, reason}) and `stats` receives {open, candidates}.
 */
async function pollReviewAutofix(ctx, repo, rc, rs, result, prefixes, opts = {}) {
  const cfg = rc.review_autofix;
  const { backfill = false, dry = false, report = null, stats = null } = opts;
  if (!cfg?.enabled) {
    if (report) report.push({ pr: null, action: null, outcome: "skipped", reason: "autofix_disabled" });
    return;
  }
  const { github, ghDeps, ledger } = ctx;
  const a = autofixState(rs);
  const today = ctx.now().toISOString().slice(0, 10);
  if (a.day.date !== today) a.day = { date: today, count: 0 };
  const log = (type, pr, sha, extra) => (dry ? undefined : ledger.appendEvent({ type, repo, pr_number: pr, head_sha: sha, ...extra }));
  const note = (pr, outcome, reason, action = null) => {
    if (report) report.push({ pr, action, outcome, reason });
  };
  const wants = (action) => cfg.actions.includes(action);
  const once = (key) => {
    if (a.logged.includes(key)) return false;
    remember(a.logged, key);
    return true;
  };

  const open = await github.listPulls(repo, { state: "open" }, ghDeps);
  if (stats) stats.open = (open || []).length;
  const candidates = (open || []).filter((pr) => pr.head?.sha && pr.head?.repo?.full_name === repo && isAllowed(pr.user?.login, rc.allowed_actors) && (!cfg.only_agent_branches || agentBranch(pr.head?.ref, prefixes)));
  if (stats) stats.candidates = candidates.length;
  if (!candidates.length) return;

  // A PR with a fix already queued or running is left alone, whatever the action, so two fixes never race.
  const busy = new Set();
  for (const t of await ctx.queue.list({ status: ["queued", "running"], repo })) {
    const m = AUTO_KEY_RE.exec(String(t.dedupe_key || ""));
    if (m) busy.add(Number(m[2]));
  }
  let baseSha;
  const getBaseSha = async () => {
    if (baseSha === undefined) {
      try {
        const ref = await ctx.api(`repos/${repo}/git/ref/heads/${rc.default_branch}`);
        baseSha = String((Array.isArray(ref) ? ref[0] : ref)?.object?.sha || "") || null;
      } catch {
        baseSha = null;
      }
    }
    return baseSha;
  };

  // One gated attempt: caps, secret scan, enqueue, counters, ledger. Returns "enqueued" | "skipped" | "deferred".
  const attempt = async ({ pr, action, dedupe, seenKey, spec, extra = {} }) => {
    const n = pr.number;
    const sha = pr.head.sha;
    const done = (type, reason, more = {}) => {
      remember(a.seen, seenKey);
      log(type, n, sha, { action, reason, ...more });
      note(n, "skipped", reason, action);
    };
    const attempts = Number(a.attempts[n]) || 0;
    // An owner retry decision (recorded by the tag keeper) adds RETRY_GRANT attempts; the keeper uses the same cap.
    const maxAttempts = capWithGrant(cfg.max_attempts_per_pr + (action === "test_failures" ? cfg.extra_attempts_for_test_failures ?? 0 : 0), a.grants[n]);
    if (attempts >= maxAttempts) {
      done("review_autofix_skipped", "max_attempts_reached", { attempts, max: maxAttempts });
      if (once(`exhausted:${n}`)) {
        log("review_autofix_needs_human", n, sha, { action, reason: "max_attempts_reached", attempts });
        try {
          if (!dry) await github.commentIssue(repo, n, `${NOTE_MARKER}\nReview auto-fix stopped on this pull request: ${attempts} attempt(s) were made and the cap (${maxAttempts}) is reached, but it is still not clean (${action.replace("_", " ")}). A human needs to look at it.`, ghDeps);
        } catch {
          // the ledger event is the record
        }
      }
      return "skipped";
    }
    if (!backfill && a.day.count >= cfg.max_per_day) {
      if (once(`limit:${today}:${seenKey}`)) log("review_autofix_skipped", n, sha, { action, reason: "max_per_day_reached", max: cfg.max_per_day });
      note(n, "deferred", "max_per_day_reached", action);
      return "deferred"; // not marked as seen: retried after the UTC day rolls over
    }
    if (scanForSecrets(spec.body).length) {
      done("review_autofix_skipped", "secret_in_findings");
      return "skipped";
    }
    if (dry) {
      note(n, "would_enqueue", action, action);
      return "dry";
    }
    const skippedBefore = result.skipped.length;
    const out = await tryEnqueue(
      ctx,
      result,
      {
        kind: "comment",
        repo,
        priority: PRIORITY.comment,
        dedupe_key: dedupe,
        source: { type: "pr", number: n, url: pr.html_url, actor: pr.user.login },
        spec: { title: spec.title, body: spec.body, branch_hint: pr.head.ref, continue_branch: pr.head.ref, pr_number: n, head_sha: sha, autofix: { action }, ...extra },
      },
      { repo, number: n },
    );
    if (!out.handled) {
      note(n, "deferred", result.skipped[skippedBefore]?.reason || "deferred", action); // quota pause or max_runs_per_day: retried next poll
      return "deferred";
    }
    remember(a.seen, seenKey);
    if (!out.task) {
      note(n, "skipped", "already_queued", action); // the queue already had this exact task
      return "skipped";
    }
    a.attempts[n] = attempts + 1;
    if (!backfill) a.day.count += 1;
    const keys = Object.keys(a.attempts);
    for (const k of keys.slice(0, Math.max(0, keys.length - MAX_TRACKED))) delete a.attempts[k];
    log("review_autofix_enqueued", n, sha, { action, reason: action, task_id: out.task.id, attempt: attempts + 1, max_attempts: maxAttempts, ...(backfill ? { backfill: true } : {}) });
    note(n, "enqueued", action, action);
    return "enqueued";
  };

  for (const pr of candidates) {
    const n = pr.number;
    const sha = pr.head.sha;
    if (busy.has(n)) {
      note(n, "skipped", "fix_already_queued_or_running");
      continue;
    }
    if (!agentBranch(pr.head.ref, ["claude/"])) {
      if (once(`branch:${n}:${sha}`)) log("review_autofix_skipped", n, sha, { reason: "branch_not_continuable", branch: pr.head.ref });
      note(n, "skipped", "branch_not_continuable");
      continue;
    }

    // 1. Conflicts with the default branch. Done first: a merge changes the head, so findings are judged after it.
    let conflicting = false;
    if (wants("conflicts")) {
      const base = await getBaseSha();
      if (base) {
        const mkey = `${n}:${sha}:${base}`;
        if (!a.mergeable.includes(mkey)) {
          const full = await github.getPull(repo, n, ghDeps);
          if (full?.mergeable === null || full?.mergeable === undefined) {
            note(n, "skipped", "mergeable_not_computed_yet"); // GitHub has not computed it yet
            continue;
          }
          if (full.mergeable === false) {
            conflicting = true;
            const ckey = `c:${n}:${base}`;
            if (!a.seen.includes(ckey)) {
              const spec = buildConflictSpec({ number: n, defaultBranch: rc.default_branch });
              await attempt({ pr, action: "conflicts", dedupe: `autoconflict:${repo}#${n}:${base}`, seenKey: ckey, spec, extra: { merge_default: true } });
            } else note(n, "skipped", "already_handled", "conflicts");
            continue;
          }
          remember(a.mergeable, mkey);
        }
      }
    }

    // 1b. A failed verification of this head (pr_tags must be on: the tag keeper read the records this poll or an
    // earlier one). Checked before the "already handled" gate below, because the record usually arrives after the
    // review of the same head was found clean.
    if (wants("test_failures")) {
      const tagged = rs.pr_tags?.seen?.[n];
      const vKey = `v:${n}:${sha}`;
      if (tagged && tagged.verification === "failed" && String(tagged.key || "").startsWith(`${sha}|`) && !a.seen.includes(vKey)) {
        const report = failedVerificationReport(await github.listIssueComments(repo, n, ghDeps), { allowedActors: rc.allowed_actors, headSha: sha });
        if (report) {
          const spec = buildTestFailureSpec({ number: n, sha, kind: report.kind, text: report.text });
          await attempt({ pr, action: "test_failures", dedupe: `autofix:${repo}#${n}:${sha}:test`, seenKey: vKey, spec });
          continue;
        }
      }
    }

    // 2. Review findings and failing checks on this head, in one attempt.
    const sKey = `${n}:${sha}`;
    if (a.seen.includes(sKey)) {
      note(n, "skipped", "already_handled");
      continue;
    }
    let blocking = [];
    let review = null;
    if (rc.reviewer?.enabled) {
      // Only a review posted by an allowed login counts: anyone can paste the marker into a review comment.
      const reviews = await github.listReviews(repo, n, ghDeps);
      const marked = (reviews || []).filter((r) => typeof r.body === "string" && r.body.includes(REVIEW_MARKER) && isAllowed(r.user?.login, rc.allowed_actors));
      review = marked[marked.length - 1] || null;
      if (!review || review.commit_id !== sha) {
        note(n, "skipped", "no_review_for_current_head"); // look again next poll
        continue;
      }
      blocking = wants("review_findings") ? extractBlockingFindings(review.body) : [];
    }
    const actionable = blocking.filter((f) => !isUnverifiableFinding(f.text));
    const unverifiableOnly = blocking.length > 0 && !actionable.length;

    let failingChecks = [];
    let pendingChecks = false;
    let testsFailed = false;
    if (wants("failing_checks")) {
      let checks = null;
      try {
        checks = await fetchChecks(ctx, repo, sha);
      } catch {
        checks = null; // unreadable: try again next poll
      }
      if (checks === null) {
        note(n, "skipped", "checks_unreadable");
        continue;
      }
      // A job that never ran because of billing is not something a code change can fix (lib/billing-checks.mjs).
      failingChecks = checks.filter((c) => c.state === "failure" && !c.billing).map((c) => c.name);
      pendingChecks = checks.some((c) => c.state === "pending");
      // The worker's own "tests failing" statement lives in the PR body, which a follow-up push does not rewrite.
      // It is only trusted before the first fix attempt; after that only live CI results on the head count.
      if (!(Number(a.attempts[n]) > 0)) {
        const stated = review ? parseReviewBody(review.body).tests_ok === false : false;
        testsFailed = stated || parseTestsMarker(pr.body) === false;
      }
    }

    if (actionable.length || failingChecks.length || testsFailed) {
      const spec = buildAutofixSpec({ number: n, sha, findings: actionable, failingChecks, testsFailed });
      await attempt({ pr, action: actionable.length ? "review_findings" : "failing_checks", dedupe: `autofix:${repo}#${n}:${sha}`, seenKey: sKey, spec });
      continue;
    }
    if (unverifiableOnly) {
      remember(a.seen, sKey);
      log("review_autofix_skipped", n, sha, { action: "review_findings", reason: "only_unverifiable_findings", findings: blocking.length });
      note(n, "skipped", "only_unverifiable_findings", "review_findings");
      continue;
    }
    if (pendingChecks) {
      note(n, "skipped", "checks_pending"); // wait for CI to finish before calling the PR clean
      continue;
    }
    // Clean: no conflict, a current review without blocking findings, no failing checks. The loop ends here.
    remember(a.seen, sKey);
    note(n, "clean", "nothing_to_fix");
    if (review && rc.device_verify?.enabled && !conflicting) {
      log("device_verify_requested", n, sha, { branch: pr.head.ref, command: rc.device_verify.command });
    }
  }
}

// A PR whose head and updated_at did not change is looked at again after this long, to catch what does not touch the
// PR itself: a CI run that finished, or a conflict that appeared because the default branch moved.
const TAG_RECHECK_MS = 6 * 60 * 60 * 1000;
// A first run over a few hundred open PRs would otherwise send several hundred label writes at once. The rest are
// picked up by the following polls.
const MAX_TAG_WRITES_PER_POLL = 40;

function tagState(rs) {
  const t = (rs.pr_tags = rs.pr_tags && typeof rs.pr_tags === "object" ? rs.pr_tags : {});
  if (!t.seen || typeof t.seen !== "object") t.seen = {};
  return t;
}

/**
 * Tag keeper (`pr_tags.enabled`, off by default; docs/LIFECYCLE.md). Gives every open agent PR exactly one `cv:<state>`
 * label saying which worker acts next: needs-review, needs-fix, needs-test, testing, ready-to-merge or needs-owner.
 * The state comes from derivePrState over facts bound to the head commit (the harness review, verification records by
 * allowed actors, checks, mergeability, fix attempts), so a label that is missing, doubled, stale after a push or added
 * by hand is corrected here. It only labels: it never enqueues, merges, marks ready or approves, and the merge gate
 * does not read these labels.
 *
 * A PR is recomputed when its head sha or updated_at changed, or every TAG_RECHECK_MS. A PR whose facts cannot be read
 * this poll (GitHub has not computed mergeability, checks unreadable) keeps its label and is tried again next poll.
 * At most MAX_TAG_WRITES_PER_POLL PRs are relabelled per poll over all repos; a label is created in a repo the first
 * time it is needed there.
 */
async function pollPrTags(ctx, repo, rc, rs, result, prefixes) {
  if (!rc.pr_tags?.enabled) return;
  const { github, ghDeps, ledger } = ctx;
  const t = tagState(rs);
  const nowMs = ctx.now().getTime();
  let open;
  try {
    open = await github.listPulls(repo, { state: "open" }, ghDeps);
  } catch (err) {
    result.skipped.push({ reason: "pr_tags_error", repo, error: String(err?.message || err).slice(0, 200) });
    return;
  }
  const candidates = (open || []).filter((pr) => pr.head?.sha && pr.head?.repo?.full_name === repo && isAllowed(pr.user?.login, rc.allowed_actors) && agentBranch(pr.head?.ref, prefixes));
  const openNumbers = new Set(candidates.map((pr) => String(pr.number)));
  for (const k of Object.keys(t.seen)) if (!openNumbers.has(k)) delete t.seen[k];
  const af = autofixState(rs);
  const attemptsByPr = af.attempts;

  for (const pr of candidates) {
    const n = pr.number;
    const sha = pr.head.sha;
    const key = `${sha}|${pr.updated_at || ""}`;
    const prev = t.seen[n];
    const current = stateTagsOn(pr.labels);
    const cap = rc.pr_tags.test_capability || null;
    const currentCaps = capTagsOn(pr.labels);
    const capsRight = (state) => {
      const want = cap && TEST_STATES.includes(state) ? [cap] : [];
      return currentCaps.length === want.length && currentCaps.every((c) => want.includes(c));
    };
    if (prev && prev.key === key && nowMs - (Number(prev.at) || 0) < TAG_RECHECK_MS && current.length === 1 && current[0] === prev.state && capsRight(prev.state)) continue;
    try {
      const labels = (pr.labels || []).map((l) => String(typeof l === "string" ? l : l?.name || ""));
      const facts = {
        labels,
        reviewerEnabled: Boolean(rc.reviewer?.enabled),
        autofixEnabled: Boolean(rc.review_autofix?.enabled),
        attemptsUsed: Number(attemptsByPr[n]) || 0,
        maxAttempts: rc.review_autofix?.max_attempts_per_pr,
        extraAttemptsForTestFailures: Number(rc.review_autofix?.extra_attempts_for_test_failures) || 0,
        retryGrant: af.grants[n] || null,
      };
      const ownerLabelled = labels.some((l) => OWNER_LABELS.includes(l.toLowerCase()));
      let unreadable = null;
      let reviews = [];
      if (!ownerLabelled) {
        if (facts.reviewerEnabled) {
          // Only a review by an allowed login counts: anyone can paste the marker.
          reviews = await github.listReviews(repo, n, ghDeps);
          const marked = (reviews || []).filter((r) => typeof r.body === "string" && r.body.includes(REVIEW_MARKER) && isAllowed(r.user?.login, rc.allowed_actors));
          const review = marked[marked.length - 1] || null;
          facts.reviewCurrent = Boolean(review && review.commit_id === sha);
          if (facts.reviewCurrent) facts.actionableFindings = extractBlockingFindings(review.body).filter((x) => !isUnverifiableFinding(x.text)).length;
        }
        if (!facts.reviewerEnabled || facts.reviewCurrent) {
          const full = await github.getPull(repo, n, ghDeps);
          if (full?.mergeable === null || full?.mergeable === undefined) unreadable = "mergeable_not_computed_yet";
          else facts.conflicting = full.mergeable === false;
          if (!unreadable) {
            let checks = null;
            try {
              checks = await fetchChecks(ctx, repo, sha);
            } catch {
              checks = null;
            }
            if (checks === null) unreadable = "checks_unreadable";
            else facts.checksFailing = checks.some((c) => c.state === "failure" && !c.billing);
          }
          if (!unreadable) {
            const comments = await github.listIssueComments(repo, n, ghDeps);
            // The owner's decision (lib/owner-decision.mjs): approve accepts the risk class and the review findings;
            // retry grants more fix attempts, recorded once so the fix loop and this keeper count the same budget.
            const decision = pickOwnerDecision(comments, { allowedActors: rc.allowed_actors });
            if (recordRetryGrant(af, n, decision, facts.attemptsUsed, nowMs)) {
              facts.retryGrant = af.grants[n];
              ledger.appendEvent({ type: "owner_retry_granted", repo, pr_number: n, head_sha: sha, comment_id: decision.id, attempts_used: facts.attemptsUsed });
            }
            // Only where the merge gate honours it (the verified level), so the tag never promises a merge that cannot come.
            facts.ownerApproved = rc.autonomy === "auto_merge_verified" && decision?.action === "approve";
            const verification = pickVerification(comments, { allowedActors: rc.allowed_actors, headSha: sha });
            facts.verification = verification.state;
            if (facts.verification === "valid" && facts.reviewerEnabled) {
              // Agree with the merge gate: it forgives only findings a test answers.
              const left = unforgivenFindings(pickHarnessReview(reviews, { allowedActors: rc.allowed_actors, headSha: sha }), verification);
              facts.unsettledFindings = left.blockers + left.majors;
            }
            if (facts.verification === "valid") {
              // The same classification the merge gate applies: such a change never merges without a person.
              const files = (await github.getPullFiles(repo, n, ghDeps)) || [];
              const risk = classifyRisk({ files, repoCfg: rc, expectedFileCount: full.changed_files });
              const change = classifyChange({ labels: pr.labels, files, risk, title: pr.title });
              // The owner's approval accepts a restricted area or high risk, never the hard floor (the factory itself).
              const ownerOnly = facts.ownerApproved ? change.category === "self_change" : Boolean(change.category);
              facts.ownerOnly = ownerOnly ? change.reasons.slice(0, 2).join("; ") : null;
            }
          }
        }
      }
      if (unreadable) {
        result.skipped.push({ reason: "pr_tags_deferred", repo, number: n, why: unreadable });
        continue;
      }
      const { state, reason } = derivePrState(facts);
      if (!(current.length === 1 && current[0] === state) || !capsRight(state)) {
        const budget = ctx.tagBudget || { left: Infinity };
        if (budget.left <= 0) {
          result.skipped.push({ reason: "pr_tags_deferred", repo, number: n, why: "write_cap" });
          break;
        }
        budget.left -= 1;
        if (!current.includes(state)) {
          if (!Array.isArray(t.labels)) t.labels = [];
          if (!t.labels.includes(state)) {
            await github.ensureLabel(repo, { name: tagFor(state), ...TAG_STYLE[state] }, ghDeps);
            t.labels.push(state);
          }
          await github.addLabel(repo, n, tagFor(state), ghDeps);
        }
        for (const old of current) if (old !== state) await github.removeLabel(repo, n, tagFor(old), ghDeps);
        // The capability label: present exactly while the PR waits for a test.
        const wantCap = cap && TEST_STATES.includes(state) ? cap : null;
        if (wantCap && !currentCaps.includes(wantCap)) {
          if (!Array.isArray(t.caps)) t.caps = [];
          if (!t.caps.includes(wantCap)) {
            await github.ensureLabel(repo, { name: capTagFor(wantCap), ...CAP_STYLE }, ghDeps);
            t.caps.push(wantCap);
          }
          await github.addLabel(repo, n, capTagFor(wantCap), ghDeps);
        }
        for (const old of currentCaps) if (old !== wantCap) await github.removeLabel(repo, n, capTagFor(old), ghDeps);
        if (!(current.length === 1 && current[0] === state)) ledger.appendEvent({ type: "pr_tag_set", repo, pr_number: n, head_sha: sha, from: current, to: state, reason });
      }
      t.seen[n] = { key, at: nowMs, state, ...(facts.verification ? { verification: facts.verification } : {}) };
    } catch (err) {
      result.skipped.push({ reason: "pr_tags_error", repo, number: n, error: String(err?.message || err).slice(0, 200) });
    }
  }
}

/**
 * One-time scan of every open agent PR (`agentctl autofix-backfill`): the same decisions and the same enqueue path and
 * dedupe keys as the poll, but the per-day cap is ignored for this run (max_attempts_per_pr still applies), and every
 * PR gets a row saying what happened. Running it twice enqueues nothing the second time. `dry` changes nothing.
 * @param {object} [deps] same injectable deps as pollOnce
 * @param {{repo?:string, dry?:boolean}} [opts]
 * @returns {Promise<{dry:boolean, repos:{repo:string, open:number, candidates:number, rows:object[]}[], totals:{enqueued:number, would_enqueue:number, skipped:number, deferred:number, clean:number}, error?:string}>}
 */
export async function autofixBackfill(deps = {}, { repo: only = null, dry = false } = {}) {
  const ctx = await buildCtx(deps);
  const names = Object.keys(ctx.config.repos || {}).filter((r) => enabledRepoConfig(ctx.config, r));
  const out = { dry, repos: [], totals: { enqueued: 0, would_enqueue: 0, skipped: 0, deferred: 0, clean: 0 } };
  if (only && !names.includes(only)) return { ...out, error: `repo ${only} is not enabled in the config` };
  const state = loadState(ctx.stateDir);
  for (const repo of only ? [only] : names) {
    const rc = enabledRepoConfig(ctx.config, repo);
    const rs = Object.assign(emptyRepoState(), state.repos[repo] || {});
    state.repos[repo] = rs;
    const prefixes = rc.reviewer?.branch_prefixes?.length ? rc.reviewer.branch_prefixes : ["claude/"];
    const rows = [];
    const stats = { open: 0, candidates: 0 };
    try {
      await pollReviewAutofix(ctx, repo, rc, rs, { enqueued: [], skipped: [] }, prefixes, { backfill: true, dry, report: rows, stats });
    } catch (err) {
      rows.push({ pr: null, action: null, outcome: "skipped", reason: `error: ${String(err?.message || err).slice(0, 160)}` });
    }
    if (!dry) saveState(ctx.stateDir, state);
    for (const r of rows) if (r.outcome in out.totals) out.totals[r.outcome] += 1;
    out.repos.push({ repo, ...stats, rows });
  }
  return out;
}

/**
 * PR state tags for one closed agent PR (docs/LIFECYCLE.md): a merged PR carries cv:merged until it is recorded as
 * deployed; a PR closed without merging carries no cv: tag. Covers merges by the harness and by a person alike.
 */
async function tagClosedPr(ctx, repo, rc, rs, result, pr) {
  if (!rc.pr_tags?.enabled) return "off";
  const { github, ghDeps, ledger } = ctx;
  const n = pr.number;
  const plan = closedTagPlan({ merged: Boolean(pr.merged_at), labels: pr.labels });
  const budget = ctx.tagBudget || { left: Infinity };
  if (!(plan.add.length || plan.remove.length)) return "unchanged";
  if (budget.left <= 0) return "deferred";
  budget.left -= 1;
  try {
    const t = tagState(rs);
    for (const l of plan.add) {
      if (!Array.isArray(t.labels)) t.labels = [];
      if (!t.labels.includes("merged")) {
        await github.ensureLabel(repo, { name: l, ...TAG_STYLE.merged }, ghDeps);
        t.labels.push("merged");
      }
      await github.addLabel(repo, n, l, ghDeps);
    }
    for (const l of plan.remove) await github.removeLabel(repo, n, l, ghDeps);
    await ledger.appendEvent({ type: "pr_tag_set", repo, pr_number: n, head_sha: pr.head?.sha || null, from: plan.remove, to: pr.merged_at ? "merged" : "closed", reason: pr.merged_at ? "the pull request was merged" : "the pull request was closed without merging" });
    return plan.add.includes(tagFor("merged")) ? "tagged" : "changed";
  } catch (err) {
    result.skipped.push({ reason: "pr_tags_error", repo, number: n, error: String(err?.message || err).slice(0, 200) });
    return "error";
  }
}

const labelOn = (pr, name) => (pr.labels || []).some((l) => String(typeof l === "string" ? l : l?.name || "").toLowerCase() === name);

/**
 * After merge: does this merged PR need a hands-on check after deploy (lib/deploy-check.mjs, docs/LIFECYCLE.md "After
 * merge: deploy checks")? Decided once per PR while it carries cv:merged, also for PRs merged before this existed (a
 * backfill on the keeper's next looks). When needed: label cv:check-after-deploy and one comment that starts with the
 * deploy-check marker; never a second comment. Writes count against the per-poll tag write cap.
 * @param {string} closedStatus what tagClosedPr did with this PR on this poll
 */
async function deployCheckClosedPr(ctx, repo, rc, rs, result, pr, closedStatus) {
  if (!rc.pr_tags?.enabled || !pr.merged_at) return;
  const merged = labelOn(pr, tagFor("merged")) || closedStatus === "tagged";
  if (!merged || labelOn(pr, tagFor("deployed"))) return;
  const t = tagState(rs);
  if (!t.deploy_checks || typeof t.deploy_checks !== "object") t.deploy_checks = {};
  const key = String(pr.number);
  if (t.deploy_checks[key]) return;
  const decided = (needed, how) => {
    t.deploy_checks[key] = { needed, how, at: ctx.now().getTime() };
    const keys = Object.keys(t.deploy_checks);
    for (const k of keys.slice(0, Math.max(0, keys.length - MAX_TRACKED))) delete t.deploy_checks[k];
  };
  // Already settled on the PR itself (state lost, or a person recorded a check): nothing to read.
  if ([CHECK_TAGS.needed, CHECK_TAGS.passed, CHECK_TAGS.failed].some((s) => labelOn(pr, tagFor(s)))) return decided(true, "labelled");
  const budget = ctx.tagBudget || { left: Infinity };
  if (budget.left <= 0) {
    result.skipped.push({ reason: "pr_tags_deferred", repo, number: pr.number, why: "write_cap" });
    return;
  }
  const { github, ghDeps, ledger } = ctx;
  try {
    const a = await assessMergedPr({ repo, pr, rc }, { github, ghDeps });
    if (!a.needed) {
      decided(false, "covered");
      ledger.appendEvent({ type: "deploy_check_set", repo, pr_number: pr.number, head_sha: pr.head?.sha || null, needed: false, evidence: a.evidence });
      return;
    }
    budget.left -= 1;
    if (!Array.isArray(t.labels)) t.labels = [];
    if (!t.labels.includes(CHECK_TAGS.needed)) {
      await github.ensureLabel(repo, { name: tagFor(CHECK_TAGS.needed), ...TAG_STYLE[CHECK_TAGS.needed] }, ghDeps);
      t.labels.push(CHECK_TAGS.needed);
    }
    // The comment first, then the label: the label is the record that the comment exists.
    if (!a.existing) await github.commentIssue(repo, pr.number, renderDeployCheckComment({ repo, number: pr.number, steps: a.steps, reasons: a.reasons, evidence: a.evidence }), ghDeps);
    await github.addLabel(repo, pr.number, tagFor(CHECK_TAGS.needed), ghDeps);
    decided(true, a.existing ? "comment_existed" : "commented");
    ledger.appendEvent({ type: "deploy_check_set", repo, pr_number: pr.number, head_sha: pr.head?.sha || null, needed: true, reasons: a.reasons, steps_from: a.stepsFromBody ? "body" : "title", commented: !a.existing });
  } catch (err) {
    result.skipped.push({ reason: "pr_tags_error", repo, number: pr.number, error: String(err?.message || err).slice(0, 200) });
  }
}

const CLOSED_MARGIN_MS = DAY_MS;
const MAX_BACKFILL_FETCHES = 20;

/** Closed PRs updated since `sinceMs` minus a day's margin (bounded paging, see listClosedPullsSince). */
async function recentClosedPulls(ctx, repo, sinceMs) {
  return (await ctx.github.listClosedPullsSince(repo, { since: sinceMs - CLOSED_MARGIN_MS }, ctx.ghDeps)) || [];
}

/**
 * Deploy-check backfill for merged agent PRs still carrying cv:merged that closed before the recent listing's window.
 * They are found by label (issues endpoint), not by reading the closed history; at most MAX_BACKFILL_FETCHES PRs are
 * fetched per repo per poll and writes still count against the per-poll tag write cap, so a backlog drains over polls.
 * PRs already decided, already in `recent`, labelled cv:deployed, closed unmerged, or not agent PRs are skipped.
 */
async function backfillDeployChecks(ctx, repo, rc, rs, result, prefixes, recent) {
  if (!rc.pr_tags?.enabled) return;
  const t = tagState(rs);
  if (!Array.isArray(t.backfill_skip)) t.backfill_skip = [];
  const seen = new Set((recent || []).map((pr) => pr.number));
  const decided = t.deploy_checks && typeof t.deploy_checks === "object" ? t.deploy_checks : {};
  const keep = (issue) =>
    !seen.has(issue.number) &&
    !decided[String(issue.number)] &&
    !t.backfill_skip.includes(issue.number) &&
    !labelOn(issue, tagFor("deployed")) &&
    issue.pull_request?.merged_at !== null;
  const pulls = (await ctx.github.listClosedLabelledPulls(repo, tagFor("merged"), { keep, limit: MAX_BACKFILL_FETCHES }, ctx.ghDeps)) || [];
  for (const pr of pulls) {
    if (!pr.merged_at || !agentBranch(pr.head?.ref, prefixes) || pr.head?.repo?.full_name !== repo) {
      remember(t.backfill_skip, pr.number);
      continue;
    }
    await deployCheckClosedPr(ctx, repo, rc, rs, result, pr, "old");
  }
}

/**
 * Tags only, for a poll that may not enqueue anything (daily run cap reached, quota paused). Test workers and the merge
 * gate keep working then, and labels cost no model run. Watermarks are not moved, so the next full poll misses nothing.
 */
async function pollTagsOnly(ctx, state, result, startedAt) {
  for (const repo of Object.keys(ctx.config.repos || {})) {
    const rc = enabledRepoConfig(ctx.config, repo);
    if (!rc?.pr_tags?.enabled) continue;
    const rs = Object.assign(emptyRepoState(), state.repos[repo] || {});
    state.repos[repo] = rs;
    const prefixes = rc.reviewer?.branch_prefixes?.length ? rc.reviewer.branch_prefixes : ["claude/"];
    const sinceMs = Date.parse(rs.since || "") || startedAt.getTime() - 7 * DAY_MS;
    try {
      await pollPrTags(ctx, repo, rc, rs, result, prefixes);
      const closed = await recentClosedPulls(ctx, repo, sinceMs);
      for (const pr of closed) {
        if (!agentBranch(pr.head?.ref, prefixes) || pr.head?.repo?.full_name !== repo) continue;
        // Older merged PRs still carrying cv:merged get their deploy-check decision too (backfill).
        const status = (Date.parse(pr.merged_at || pr.closed_at || "") || 0) < sinceMs ? "old" : await tagClosedPr(ctx, repo, rc, rs, result, pr);
        await deployCheckClosedPr(ctx, repo, rc, rs, result, pr, status);
      }
      await backfillDeployChecks(ctx, repo, rc, rs, result, prefixes, closed);
    } catch (err) {
      result.skipped.push({ reason: "pr_tags_error", repo, error: String(err?.message || err).slice(0, 200) });
    }
    saveState(ctx.stateDir, state);
  }
}

async function pollPulls(ctx, repo, rc, rs, result, prefixes, startedAt) {
  const { github, ghDeps, ledger } = ctx;
  const sinceMs = Date.parse(rs.since || "") || startedAt.getTime() - 7 * DAY_MS;

  // (c) review tasks for open agent PRs
  if (rc.reviewer?.enabled) {
    const open = await github.listPulls(repo, { state: "open" }, ghDeps);
    for (const pr of open || []) {
      if (!agentBranch(pr.head?.ref, prefixes)) continue;
      const n = pr.number;
      const sha = pr.head?.sha;
      const ref = { repo, number: n };
      if (pr.head?.repo?.full_name !== repo) {
        result.skipped.push({ reason: "fork_pr", ...ref });
        continue;
      }
      if (!isAllowed(pr.user?.login, rc.allowed_actors)) {
        result.skipped.push({ reason: "actor_not_allowed", actor: pr.user?.login ?? null, ...ref });
        continue;
      }
      if (rs.reviews[n] === sha) continue;
      const reviews = await github.listReviews(repo, n, ghDeps);
      const done = (reviews || []).some((r) => typeof r.body === "string" && r.body.includes(REVIEW_MARKER) && r.commit_id === sha);
      if (done) {
        rs.reviews[n] = sha;
        continue;
      }
      const out = await tryEnqueue(
        ctx,
        result,
        {
          kind: "review",
          repo,
          priority: PRIORITY.review,
          dedupe_key: `review:${repo}#${n}:${sha}`,
          source: { type: "pr", number: n, url: pr.html_url, actor: pr.user.login },
          spec: { title: `Review PR #${n}: ${pr.title}`, body: "", branch_hint: pr.head.ref, pr_number: n, head_sha: sha },
        },
        ref,
      );
      if (out.handled) rs.reviews[n] = sha;
    }
  }

  // (d) lessons and (f) ledger bookkeeping for closed agent PRs: only those updated since the watermark (minus a
  // margin), never the repo's whole closed history, which can exceed gh's output cap.
  const closed = await recentClosedPulls(ctx, repo, sinceMs);
  for (const pr of closed) {
    if (!agentBranch(pr.head?.ref, prefixes) || pr.head?.repo?.full_name !== repo) continue;
    const n = pr.number;
    const ref = { repo, number: n };
    const endMs = Date.parse(pr.merged_at || pr.closed_at || "") || 0;
    if (endMs < sinceMs) {
      // Older merged PRs still carrying cv:merged get their deploy-check decision too (backfill).
      await deployCheckClosedPr(ctx, repo, rc, rs, result, pr, "old");
      continue;
    }
    await deployCheckClosedPr(ctx, repo, rc, rs, result, pr, await tagClosedPr(ctx, repo, rc, rs, result, pr));
    if (pr.merged_at) {
      if (!rs.merged.includes(n)) {
        await ledger.appendEvent({ type: "pr_merged", repo, pr_number: n, pr_url: pr.html_url, branch: pr.head.ref });
        remember(rs.merged, n);
      }
      if (rs.lessons?.includes(n)) continue;
      if (!isAllowed(pr.user?.login, rc.allowed_actors)) {
        result.skipped.push({ reason: "actor_not_allowed", actor: pr.user?.login ?? null, ...ref });
        continue;
      }
      const out = await tryEnqueue(
        ctx,
        result,
        {
          kind: "lesson",
          repo,
          priority: PRIORITY.lesson,
          dedupe_key: `lesson:${repo}#${n}`,
          source: { type: "pr", number: n, url: pr.html_url, actor: pr.user.login },
          spec: { title: `Lessons from merged PR #${n}: ${pr.title}`, body: "", branch_hint: pr.head.ref, pr_number: n },
        },
        ref,
      );
      if (out.handled) {
        rs.lessons = rs.lessons || [];
        remember(rs.lessons, n);
      }
    } else if (!rs.closed.includes(n)) {
      await ledger.appendEvent({ type: "pr_closed", repo, pr_number: n, pr_url: pr.html_url, branch: pr.head.ref });
      remember(rs.closed, n);
    }
  }
  // After the recent PRs, so a backlog never takes their share of the tag write cap.
  await backfillDeployChecks(ctx, repo, rc, rs, result, prefixes, closed);
}

async function pollWiki(ctx, repo, rc, rs, result, now) {
  if (!rc.wiki?.enabled || (rc.wiki.cron || "weekly") !== "weekly") return;
  if (!shouldRunWeekly(rs, now)) return;
  const week = isoWeekKey(now);
  const out = await tryEnqueue(
    ctx,
    result,
    {
      kind: "wiki",
      repo,
      priority: PRIORITY.wiki,
      dedupe_key: `wiki:${repo}:${week}`,
      source: { type: "schedule", number: null, url: null, actor: "schedule" },
      spec: { title: `Weekly wiki refresh ${week}`, body: "", branch_hint: null },
    },
    { repo, week },
  );
  if (out.handled) rs.wiki_week = week;
}

// Owner-defined recurring tasks. Title and body come only from the config file.
async function pollSchedules(ctx, repo, rc, rs, result, now) {
  for (const s of rc.schedules || []) {
    const period = periodKey(s.every, now);
    if (rs.schedules[s.name] === period) continue;
    const out = await tryEnqueue(
      ctx,
      result,
      {
        kind: "issue",
        repo,
        priority: PRIORITY.schedule,
        dedupe_key: `schedule:${repo}:${s.name}:${period}`,
        source: { type: "schedule", number: null, url: null, actor: "schedule" },
        spec: { title: s.title, body: s.body, branch_hint: null },
      },
      { repo, schedule: s.name, period },
    );
    if (out.handled) rs.schedules[s.name] = period;
  }
}

/**
 * Poll every enabled repo once and enqueue tasks for trusted events.
 *
 * deps (all optional, defaulting to the real lib modules): config, gh, github,
 * queue, ledger, quotaPaused, stateDir, now (Date|number|function).
 * @param {object} [deps]
 * @returns {Promise<{enqueued: string[], skipped: object[]}>}
 */
export async function pollOnce(deps = {}) {
  const ctx = await buildCtx(deps);
  const result = { enqueued: [], skipped: [] };
  const state = loadState(ctx.stateDir);
  const startedAt = ctx.now();

  // Nothing can be enqueued while the daily cap is reached or the quota is paused, so do not spend GitHub
  // API calls listing every repo just to defer each item again (PR state tags are still kept). Watermarks stay as they are, so the items
  // are picked up on the first poll with room (2026-12-07: about 540 calls per cycle, 4 cycles an hour).
  const paused = await ctx.quotaPaused();
  if (paused && paused.paused) {
    result.skipped.push({ reason: "quota_pause", until: paused.until ?? null, scope: "all" });
    await pollTagsOnly(ctx, state, result, startedAt);
    return result;
  }
  if (await capReached(ctx)) {
    result.skipped.push({ reason: "daily_cap", scope: "all" });
    await pollTagsOnly(ctx, state, result, startedAt);
    return result;
  }

  for (const repo of Object.keys(ctx.config.repos || {})) {
    const rc = enabledRepoConfig(ctx.config, repo);
    if (!rc) continue;
    const rs = Object.assign(emptyRepoState(), state.repos[repo] || {});
    state.repos[repo] = rs;
    const prefixes = rc.reviewer?.branch_prefixes?.length ? rc.reviewer.branch_prefixes : ["claude/"];
    const before = result.skipped.length;
    try {
      await pollIssues(ctx, repo, rc, rs, result);
      await pollComments(ctx, repo, rc, rs, result, prefixes, startedAt);
      await pollReviewComments(ctx, repo, rc, rs, result, prefixes, startedAt);
      // Tags first: the fix loop below reads what the tag keeper learned about verification records.
      await pollPrTags(ctx, repo, rc, rs, result, prefixes);
      await pollReviewAutofix(ctx, repo, rc, rs, result, prefixes);
      await pollPulls(ctx, repo, rc, rs, result, prefixes, startedAt);
      await pollWiki(ctx, repo, rc, rs, result, startedAt);
      await pollSchedules(ctx, repo, rc, rs, result, startedAt);
      // Advance the watermark only when nothing was deferred by cap or quota.
      const deferred = result.skipped.slice(before).some((s) => s.reason === "daily_cap" || s.reason === "quota_pause");
      if (!deferred) rs.since = new Date(startedAt.getTime() - 60000).toISOString();
    } catch (err) {
      result.skipped.push({ reason: "error", repo, error: String(err?.message || err).slice(0, 200) });
    }
    saveState(ctx.stateDir, state);
  }
  saveState(ctx.stateDir, state);
  return result;
}

export { defaultStateDir };
