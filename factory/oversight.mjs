// OVERSIGHT: when a human must say yes before the factory acts, and how the human is informed.
// Orthogonal to autonomy (draft_only | auto_merge_low_risk). See docs/OVERSIGHT.md.
//
//   resolveOversight(config, repo)   global `oversight` block merged with the per-repo override
//   requiresApproval({action, category, oversight})   pure decision table (below)
//   gate({action, category, repo, repoCfg, config, ref, summary, risk, details, deps})
//                                    THE interface other code calls: proceed | wait | denied | expired
//   inform({repo, action, summary, url, ref, deps})   one-line notice through the notify command
//   pendingApprovals(deps)           open approval requests, for the digest and `agentctl approvals`
//   proposeBatch / resolveBatches    approve_all: one approval for a tick's worth of filed issues
//
// HARD FLOOR (code-enforced, not configurable): `self_change` and `enable_autonomy` ALWAYS need approval,
// in every mode, and `restricted_change` needs it in every mode too. Nothing in this repo writes
// config/repos.json or the oversight block; raising autonomy or loosening oversight is a config edit
// by a human.
//
// An approval request is an issue in the same repo labelled `claudevin-approval` + `needs-owner`. The first
// line of its body is `<!-- claudevin:approval:<id> -->`, id = hash(repo, action, ref), so the decision is
// bound to the exact reference (a new head sha is a new request). The only thing that counts as an answer
// is a COMMENT on that issue whose first line is exactly `/approve` or `/deny`, written by a login in
// `approvers`, after the request was created, before it expired, and not edited afterwards.
import crypto from "node:crypto";
import { run as realRun } from "../lib/exec.mjs";
import { loadConfig, DEFAULT_KEY_ACTIONS, OVERSIGHT_ACTIONS, OVERSIGHT_MODES } from "../lib/config.mjs";
import * as githubLib from "../lib/github.mjs";
import * as ledgerLib from "../lib/ledger.mjs";
import { fence, redactSecrets, safeTitle, nowMs } from "./scouts/common.mjs";

export const APPROVAL_LABEL = "claudevin-approval";
export const NEEDS_OWNER_LABEL = "needs-owner";
export const AWAITING_LABEL = "awaiting-approval";
export const DENIED_LABEL = "claudevin-denied";
export const APPROVAL_MARKER_PREFIX = "<!-- claudevin:approval:";
/** Categories that always need approval, whatever the mode or the key_actions list says. */
export const HARD_FLOOR = ["self_change", "enable_autonomy"];
export const CATEGORIES = ["self_change", "restricted_change", "enable_autonomy"];
const CORE_ACTIONS = DEFAULT_KEY_ACTIONS;
const HOUR = 3_600_000;
const NOTIFY_TIMEOUT_MS = 30_000;
const LOGIN_RE = /^[A-Za-z0-9][A-Za-z0-9-]*(\[bot\])?$/;
const COMMANDS = ["/approve", "/deny"];

export const approvalMarker = (id) => `${APPROVAL_MARKER_PREFIX}${id} -->`;

// ------------------------------------------------------------------ config

/** Oversight settings when the config object has no normalized block (hand-built configs in tests). */
function defaultOversight(owner) {
  return {
    mode: "approve_key_actions",
    approvers: owner ? [owner] : [],
    key_actions: [...DEFAULT_KEY_ACTIONS],
    approval_timeout_hours: 72,
    on_timeout: "skip",
    digest: { every_hours: 24, command: null, also_comment: false, issue_repo: null },
    inform_each_action: true,
  };
}

/**
 * Global oversight block merged with the repo's override (per-repo keys win).
 * @param {object} config normalized config
 * @param {string} [repo] "owner/name"
 * @returns {{mode:string, approvers:string[], key_actions:string[], approval_timeout_hours:number, on_timeout:string, digest:object, inform_each_action:boolean}}
 */
export function resolveOversight(config, repo) {
  const base = { ...defaultOversight(config?.owner_login), ...(config?.oversight || {}) };
  const over = (repo && config?.repos?.[repo]?.oversight) || {};
  const out = { ...base };
  for (const [k, v] of Object.entries(over)) if (v !== undefined && k !== "digest") out[k] = v;
  out.approvers = [...(out.approvers || [])];
  out.key_actions = [...(out.key_actions || [])];
  out.digest = { ...base.digest };
  return out;
}

// ------------------------------------------------------------------ the decision table

/**
 * Pure. Does this action need a human's yes, and should it be announced?
 *
 * | mode                | self_change, enable_autonomy | restricted_change | other actions                          |
 * | ------------------- | ---------------------------- | ----------------- | -------------------------------------- |
 * | info_only           | approval                     | approval          | no approval; a key action is announced |
 * | approve_key_actions | approval                     | approval          | approval iff the action is in key_actions (the 7 core ones) |
 * | approve_all         | approval                     | approval          | approval for everything except open_pr (always a draft, announced only) |
 *
 * The category (when given) is applied on top of the action: a `merge` whose category is `self_change` is a
 * self_change. An unknown action, category or mode fails closed (approval required).
 * @param {{action:string, category?:string|null, oversight:object}} input
 * @returns {{required:boolean, inform:boolean, why:string}}
 */
export function requiresApproval({ action, category = null, oversight } = {}) {
  const ov = oversight || defaultOversight("");
  if (!OVERSIGHT_ACTIONS.includes(action)) return { required: true, inform: false, why: `unknown action ${JSON.stringify(String(action).slice(0, 40))}: unknown actions always need approval` };
  const cat = category === undefined || category === null || category === "" || category === "normal" ? null : String(category);
  if (cat !== null && !CATEGORIES.includes(cat)) return { required: true, inform: false, why: `unknown category ${JSON.stringify(cat.slice(0, 40))}: unknown categories always need approval` };
  for (const x of [action, cat]) {
    if (HARD_FLOOR.includes(x)) return { required: true, inform: false, why: `hard floor: ${x} always needs approval, in every mode` };
  }
  if (action === "restricted_change" || cat === "restricted_change") {
    return { required: true, inform: false, why: "restricted change (store listing text, pricing, billing, permissions, privacy, new dependencies, auth) always needs approval" };
  }
  const key = (ov.key_actions || []).includes(action);
  switch (ov.mode) {
    case "info_only":
      return { required: false, inform: Boolean(ov.inform_each_action && key), why: key ? "info_only: a key action is announced, not approved" : "info_only: not a key action" };
    case "approve_key_actions":
      if (CORE_ACTIONS.includes(action) && key) return { required: true, inform: false, why: `${action} is a key action` };
      return { required: false, inform: false, why: `${action} is not a key action` };
    case "approve_all":
      if (action === "open_pr") return { required: false, inform: Boolean(ov.inform_each_action), why: "approve_all: pull requests are always opened as drafts (reversible); announced only" };
      return { required: true, inform: false, why: "approve_all: every action needs approval" };
    default:
      return { required: true, inform: false, why: `unknown oversight mode ${JSON.stringify(String(ov.mode).slice(0, 40))} (expected ${OVERSIGHT_MODES.join(", ")}): failing closed` };
  }
}

// ------------------------------------------------------------------ small helpers

/** Stable id of an approval request: bound to repo, action and the exact reference (for example pr#7@<sha>). */
export function requestId(repo, action, ref) {
  return crypto.createHash("sha256").update([repo, action, ref].map((x) => String(x ?? "")).join("\u0000")).digest("hex").slice(0, 16);
}

/** One safe printable line: no control or non-ASCII characters, no HTML comments, no mentions, secrets redacted. */
function oneLine(s, max = 200) {
  const t = redactSecrets(String(s ?? ""))
    .replace(/[^\x20-\x7e]/g, " ")
    .replace(/<!--|-->/g, "")
    .replace(/`/g, "'")
    .replace(/@/g, "(at)")
    .replace(/\s+/g, " ")
    .trim();
  return t.length > max ? t.slice(0, max - 3) + "..." : t;
}

const firstLine = (body) => String(body ?? "").replace(/\r\n?/g, "\n").split("\n", 1)[0];
const lower = (s) => String(s ?? "").toLowerCase();
const iso = (ms) => new Date(ms).toISOString();

function ledgerOf(deps) {
  const l = deps?.ledger;
  return {
    appendEvent: l?.appendEvent ?? ledgerLib.appendEvent,
    readEvents: l?.readEvents ?? ledgerLib.readEvents,
  };
}
const ghDeps = (deps) => ({ gh: deps?.gh });
function safeAppend(led, ev) {
  try {
    return led.appendEvent(ev);
  } catch {
    return null;
  }
}
/** Append an event unless one of the same type already exists for this repo and request id (and comment id). */
function appendOnce(led, ev) {
  try {
    const dup = led.readEvents({ type: ev.type }).some((e) => e.repo === ev.repo && e.request_id === ev.request_id && (ev.comment_id === undefined || e.comment_id === ev.comment_id));
    if (dup) return null;
  } catch {
    /* if the ledger cannot be read, writing twice is the lesser evil */
  }
  return safeAppend(led, ev);
}

function notifyCommand(config, which) {
  const f = config?.factory?.notify_command;
  const d = config?.oversight?.digest?.command;
  const cmd = which === "digest" ? d || f : f || d;
  return Array.isArray(cmd) && cmd.length ? cmd : null;
}

/** Run the notify command with `message` on stdin. Never throws. Returns whether a command ran and exited 0. */
export async function notifyVia(config, which, message, deps = {}) {
  const cmd = notifyCommand(config, which);
  if (!cmd) return false;
  try {
    const res = await (deps.run ?? realRun)(cmd[0], cmd.slice(1), { input: message + "\n", timeoutMs: NOTIFY_TIMEOUT_MS, env: process.env });
    return Boolean(res && res.code === 0 && !res.timedOut);
  } catch {
    return false;
  }
}

// ------------------------------------------------------------------ inform

/**
 * Tell the human what happened or is happening. Runs the notify command (argv, message on stdin, timeout,
 * secrets redacted) and appends ledger `action_informed`. Never throws. With a `ref`, the same notice is
 * sent once.
 * @param {{repo:string, action:string, summary:string, url?:string|null, ref?:string, request_number?:number, deps?:object}} input
 * @returns {Promise<{informed:boolean, notified:boolean, skipped?:string}>}
 */
export async function inform({ repo, action, summary, url = null, ref = null, request_number, deps = {} } = {}) {
  try {
    const led = ledgerOf(deps);
    if (ref !== null) {
      let dup = false;
      try {
        dup = led.readEvents({ type: "action_informed" }).some((e) => e.repo === repo && e.action === action && e.ref === ref);
      } catch {
        /* send anyway */
      }
      if (dup) return { informed: false, notified: false, skipped: "already_informed" };
    }
    const cleanUrl = typeof url === "string" && /^https:\/\/[^\s]+$/.test(url) ? url : null;
    const message = oneLine(`claudevin ${repo}: ${action}: ${summary}`, 400) + (cleanUrl ? ` ${cleanUrl}` : "");
    const config = deps.config ?? null;
    const notified = await notifyVia(config, "inform", message, deps);
    safeAppend(led, { type: "action_informed", repo, action, ref, summary: oneLine(summary, 200), url: cleanUrl, notified, ...(request_number ? { request_number } : {}) });
    return { informed: true, notified };
  } catch {
    return { informed: false, notified: false, skipped: "error" };
  }
}

// ------------------------------------------------------------------ the approval request

function linkList(details) {
  const links = Array.isArray(details?.links) ? details.links : details?.url ? [details.url] : [];
  return links.filter((l) => typeof l === "string" && /^https:\/\/[^\s<>()`]+$/.test(l)).slice(0, 5);
}

function requestBody({ id, repo, action, ref, summary, risk, details, why, ov, expiresMs, nowMsValue }) {
  const d = typeof details === "string" ? { text: details } : details && typeof details === "object" ? details : {};
  const lines = [
    approvalMarker(id),
    `<!-- claudevin:approval-meta action=${action} expires=${iso(expiresMs)} -->`,
    "",
    `## Approval needed: ${action}`,
    "",
    oneLine(summary, 400) || "(no summary given)",
    "",
    `- Repo: ${repo}`,
    `- Action: ${action}`,
    `- Reference: ${oneLine(ref, 120)}`,
    `- Risk: ${oneLine(risk, 300) || "not stated"}`,
    `- Why approval is needed: ${oneLine(why, 300)}`,
    `- Requested: ${iso(nowMsValue)}`,
    `- Expires: ${iso(expiresMs)} (${ov.approval_timeout_hours} h). If nobody answers: ${ov.on_timeout === "ask_again" ? "the request is renewed and asked again" : "the action is dropped and recorded; it never proceeds by itself"}.`,
  ];
  const links = linkList(d);
  if (links.length) lines.push("", "### Links", ...links.map((l) => `- ${l}`));
  const items = Array.isArray(d.items) ? d.items.slice(0, 20).map((x) => `- ${oneLine(x, 160)}`) : [];
  if (items.length) lines.push("", "### Items", ...items);
  if (d.text) lines.push("", "### Details (untrusted text, shown as data)", "", fence(String(d.text), { max: 3000 }));
  lines.push(
    "",
    "### How to answer",
    "",
    "Reply to this issue with a comment whose FIRST line is exactly one of these:",
    "",
    "- `/approve` to let the action go ahead",
    "- `/deny` to refuse it (this exact reference is never retried)",
    "",
    `Only comments by ${ov.approvers.map((a) => `\`${a}\``).join(", ")} count. Anyone else is ignored. Edited comments are ignored. The answer is bound to the reference above: a new commit or change needs a new request.`,
  );
  return lines.join("\n");
}

async function findRequest(repo, id, g) {
  const marker = approvalMarker(id);
  const issues = await githubLib.listIssues(repo, { label: APPROVAL_LABEL, state: "all" }, g);
  return (issues || []).find((i) => firstLine(i.body).trim() === marker) || null;
}

async function createRequest({ repo, action, ref, id, summary, risk, details, why, ov, now, g, led }) {
  const expiresMs = now + ov.approval_timeout_hours * HOUR;
  for (const l of [
    { name: APPROVAL_LABEL, color: "fbca04", description: "Approval request from claudevin" },
    { name: NEEDS_OWNER_LABEL, color: "d93f0b", description: "Needs a human decision" },
  ]) {
    try {
      await githubLib.ensureLabel(repo, l, g);
    } catch {
      /* best effort: GitHub creates missing labels when they are applied */
    }
  }
  const title = `Approval needed: ${action} in ${repo}: ${safeTitle(oneLine(summary, 100), 80)}`.slice(0, 200);
  const body = requestBody({ id, repo, action, ref, summary, risk, details, why, ov, expiresMs, nowMsValue: now });
  const issue = await githubLib.createIssue(repo, { title, body, labels: [APPROVAL_LABEL, NEEDS_OWNER_LABEL] }, g);
  appendOnce(led, { type: "approval_requested", repo, action, ref, request_id: id, request_number: issue.number, request_url: issue.html_url, expires_at: iso(expiresMs) });
  return issue;
}

const inflight = new Map();

/**
 * Ask for (or read the state of) an approval. Idempotent: the same repo, action and ref always maps to the
 * same request issue, so calling this every tick never creates a second one. Fails closed: any problem
 * reading GitHub returns `wait`.
 *
 * @param {object} p
 * @param {string} p.action one of the oversight actions
 * @param {string|null} [p.category] "self_change" | "restricted_change" | "enable_autonomy" | null
 * @param {string} p.repo owner/name where the request issue lives
 * @param {object} [p.repoCfg]
 * @param {object} [p.config] normalized config (default deps.config, else loaded)
 * @param {string} p.ref what exactly is being approved, for example `pr#7@<head sha>`; part of the request id
 * @param {string} p.summary plain-language description of what will happen
 * @param {string} [p.risk]
 * @param {string|{text?:string, items?:string[], links?:string[], url?:string}} [p.details] untrusted text goes in `text` (fenced)
 * @param {object} [p.deps] { gh, ledger, now, run, config }
 * @returns {Promise<{decision:"proceed"|"wait"|"denied"|"expired", reason:string, request_url?:string, request_id?:string, request_number?:number}>}
 */
export async function gate(p = {}) {
  const key = `${p.repo}|${p.action}|${p.ref}`;
  if (inflight.has(key)) return inflight.get(key);
  const job = gateInner(p).finally(() => inflight.delete(key));
  inflight.set(key, job);
  return job;
}

async function gateInner({ action, category = null, repo, repoCfg, config, ref, summary, risk, details, deps = {} }) {
  try {
    if (!repo || !action || !ref) throw new Error("gate needs repo, action and ref");
    const cfg = config ?? deps.config ?? loadConfig();
    const ov = resolveOversight(cfg, repo);
    const need = requiresApproval({ action, category, oversight: ov });
    const led = ledgerOf(deps);
    const now = nowMs(deps.now);
    if (!need.required) {
      if (need.inform) {
        await inform({ repo, action, summary: `proceeding without approval (${ov.mode}): ${summary}`, ref, deps: { ...deps, config: cfg } });
      }
      return { decision: "proceed", reason: need.why };
    }
    const g = ghDeps(deps);
    const id = requestId(repo, action, ref);
    const issue = await findRequest(repo, id, g);
    if (!issue) {
      const created = await createRequest({ repo, action, ref, id, summary, risk, details, why: need.why, ov, now, g, led });
      return { decision: "wait", reason: `approval requested: ${created.html_url}`, request_url: created.html_url, request_id: id, request_number: created.number };
    }
    return await evaluate({ repo, issue, id, action, ref, ov, now, g, led, cfg, deps });
  } catch (err) {
    return { decision: "wait", reason: `approval state unreadable, failing closed: ${oneLine(err?.message || err, 200)}` };
  }
}

async function evaluate({ repo, issue, id, action, ref, ov, now, g, led, cfg, deps }) {
  const common = { request_url: issue.html_url, request_id: id, request_number: issue.number };
  const evBase = { repo, action, ref, request_id: id, request_number: issue.number, request_url: issue.html_url };
  const comments = ((await githubLib.listIssueComments(repo, issue.number, g)) || []).slice().sort((a, b) => (Date.parse(a.created_at) || 0) - (Date.parse(b.created_at) || 0));
  const createdMs = Date.parse(issue.created_at) || 0;
  let renewedMs = 0;
  try {
    for (const e of led.readEvents({ type: "approval_renewed" })) if (e.repo === repo && e.request_id === id) renewedMs = Math.max(renewedMs, Date.parse(e.renewed_at) || 0);
  } catch {
    /* no renewals known */
  }
  const deadlineMs = Math.max(createdMs, renewedMs) + ov.approval_timeout_hours * HOUR;
  const approvers = ov.approvers.map(lower);

  let approved = null;
  let denied = null;
  const ignored = [];
  for (const c of comments) {
    const cmd = firstLine(c.body).trim();
    if (!COMMANDS.includes(cmd)) continue;
    const login = String(c.user?.login ?? "");
    const t = Date.parse(c.created_at) || 0;
    if (!approvers.includes(lower(login))) ignored.push({ c, login, why: "not_an_approver" });
    else if (!(t > createdMs)) ignored.push({ c, login, why: "before_request" });
    else if (t > deadlineMs) ignored.push({ c, login, why: "after_expiry" });
    else if (c.updated_at && Math.abs((Date.parse(c.updated_at) || 0) - t) > 1000) ignored.push({ c, login, why: "edited" });
    else if (cmd === "/deny") denied ||= c;
    else approved ||= c;
  }

  // Note ignored answers: a ledger event per comment, and one visible comment per request for outsiders.
  for (const i of ignored) {
    appendOnce(led, { type: "approval_ignored", ...evBase, comment_id: i.c.id ?? null, login: oneLine(i.login, 60), why: i.why });
  }
  const outsider = ignored.find((i) => i.why === "not_an_approver");
  if (outsider && !comments.some((c) => firstLine(c.body).trim() === `<!-- claudevin:approval-ignored:${id} -->`)) {
    const who = LOGIN_RE.test(outsider.login) ? `\`${outsider.login}\`` : "an account that is not in the list";
    try {
      await githubLib.commentIssue(repo, issue.number, `<!-- claudevin:approval-ignored:${id} -->\nA \`${firstLine(outsider.c.body).trim()}\` from ${who} was ignored: only ${ov.approvers.map((a) => `\`${a}\``).join(", ")} can answer this request. This note is posted once.`, g);
    } catch {
      /* the ledger has it */
    }
  }

  const close = async (comment, reason) => {
    if (issue.state === "closed") return;
    try {
      await githubLib.commentIssue(repo, issue.number, `<!-- claudevin:approval-result:${id} -->\n${comment}`, g);
      await githubLib.updateIssue(repo, issue.number, { state: "closed", state_reason: reason }, g);
    } catch {
      /* closing is bookkeeping; the decision stands */
    }
  };

  if (denied) {
    await close("Denied. Recorded; this exact reference will not be retried.", "not_planned");
    appendOnce(led, { type: "approval_denied", ...evBase });
    return { decision: "denied", reason: "denied by an approver", ...common };
  }
  if (approved) {
    await close("Approved: applied.", "completed");
    appendOnce(led, { type: "approval_granted", ...evBase, approver: oneLine(approved.user?.login, 60) });
    return { decision: "proceed", reason: `approved by ${oneLine(approved.user?.login, 60)}`, ...common };
  }
  if (issue.state === "closed") {
    if (now > deadlineMs) {
      appendOnce(led, { type: "approval_expired", ...evBase });
      return { decision: "expired", reason: "the request expired without an answer; the action is dropped", ...common };
    }
    appendOnce(led, { type: "approval_denied", ...evBase, closed_without_answer: true });
    return { decision: "denied", reason: "the request was closed without an approval", ...common };
  }
  if (now > deadlineMs) {
    if (ov.on_timeout === "ask_again") {
      const until = now + ov.approval_timeout_hours * HOUR;
      try {
        await githubLib.commentIssue(repo, issue.number, `<!-- claudevin:approval-renewed:${id} -->\nNo answer within ${ov.approval_timeout_hours} h. Asking again: reply \`/approve\` or \`/deny\` as the first line of a comment before ${iso(until)}.`, g);
      } catch {
        /* still renew in the ledger below */
      }
      safeAppend(led, { type: "approval_renewed", ...evBase, renewed_at: iso(now), expires_at: iso(until) });
      return { decision: "wait", reason: "the request expired and was renewed; waiting for an answer", ...common };
    }
    await close("Expired without an answer. The action is dropped and recorded; it will not proceed by itself.", "not_planned");
    appendOnce(led, { type: "approval_expired", ...evBase });
    return { decision: "expired", reason: "the request expired without an answer; the action is dropped", ...common };
  }
  return { decision: "wait", reason: `waiting for an approver: ${issue.html_url}`, ...common };
}

// ------------------------------------------------------------------ pending approvals

/**
 * Open approval requests in every enabled repo (for the digest and `agentctl approvals`).
 * @param {{config?:object, gh?:Function, now?:any}} [deps]
 * @returns {Promise<Array<{repo:string, request_url:string, action:string, age_hours:number, number:number, request_id:string, expires_at:string|null}>>}
 */
export async function pendingApprovals(deps = {}) {
  const cfg = deps.config ?? loadConfig();
  const now = nowMs(deps.now);
  const out = [];
  for (const [repo, rc] of Object.entries(cfg.repos || {})) {
    if (rc?.enabled === false) continue;
    let issues;
    try {
      issues = await githubLib.listIssues(repo, { label: APPROVAL_LABEL, state: "open" }, ghDeps(deps));
    } catch {
      continue;
    }
    for (const i of issues || []) {
      const m = /^<!-- claudevin:approval:([0-9a-f]{16}) -->$/.exec(firstLine(i.body).trim());
      if (!m) continue;
      const meta = /<!-- claudevin:approval-meta action=([a-z_]+) expires=([0-9TZ:.-]+) -->/.exec(String(i.body).slice(0, 400));
      const action = meta && OVERSIGHT_ACTIONS.includes(meta[1]) ? meta[1] : "unknown";
      out.push({
        repo,
        request_url: i.html_url,
        action,
        age_hours: Math.max(0, Math.round(((now - (Date.parse(i.created_at) || now)) / HOUR) * 10) / 10),
        number: i.number,
        request_id: m[1],
        expires_at: meta ? meta[2] : null,
      });
    }
  }
  return out;
}

// ------------------------------------------------------------------ approve_all: one batch per tick

export const batchRef = (numbers) => `batch:${[...numbers].sort((a, b) => a - b).join(",")}`;

/**
 * approve_all: ask ONE approval for a set of issues the factory just filed (all carry `awaiting-approval`).
 * Titles are listed as plain text; bodies go in a fenced untrusted block.
 * @param {{repo:string, config?:object, issues:Array<{number:number, title:string, body?:string}>, deps?:object}} p
 */
export async function proposeBatch({ repo, config, issues, deps = {} }) {
  if (!issues?.length) return null;
  const numbers = issues.map((i) => i.number);
  const ref = batchRef(numbers);
  const items = issues.map((i) => `#${i.number} ${safeTitle(i.title, 120)}`);
  const text = issues.map((i) => `#${i.number} ${safeTitle(i.title, 120)}\n${String(i.body ?? "").slice(0, 600)}`).join("\n\n---\n\n");
  const r = await gate({
    action: "file_issue",
    repo,
    config,
    ref,
    summary: `claudevin filed ${issues.length} issue(s) and holds them (label ${AWAITING_LABEL}). Approving lets the normal agent flow pick them up; denying closes them.`,
    risk: "low: issues only. Pull requests are opened as drafts and still go through the release policy.",
    details: { items, text },
    deps,
  });
  appendOnce(ledgerOf(deps), { type: "batch_proposed", repo, request_id: requestId(repo, "file_issue", ref), ref, issues: numbers, items });
  return r;
}

/**
 * Settle batches proposed earlier: approved -> remove `awaiting-approval` from each issue; denied or expired
 * -> close them as not planned. Works whatever the current mode is (a repo moved out of approve_all releases
 * its held issues because the gate then proceeds).
 * @returns {Promise<Array<{request_id:string, decision:string}>>}
 */
export async function resolveBatches({ repo, config, deps = {} }) {
  const led = ledgerOf(deps);
  const g = ghDeps(deps);
  let events;
  try {
    events = led.readEvents({ repo });
  } catch {
    return [];
  }
  const done = new Set(events.filter((e) => e.type === "batch_resolved").map((e) => e.request_id));
  const out = [];
  for (const b of events.filter((e) => e.type === "batch_proposed" && !done.has(e.request_id))) {
    const r = await gate({ action: "file_issue", repo, config, ref: b.ref, summary: `claudevin holds ${b.issues?.length ?? 0} filed issue(s) (label ${AWAITING_LABEL}).`, details: { items: b.items || [] }, deps });
    out.push({ request_id: b.request_id, decision: r.decision });
    if (r.decision === "wait") continue;
    let failed = false;
    for (const n of b.issues || []) {
      try {
        if (r.decision === "proceed") await githubLib.removeLabel(repo, n, AWAITING_LABEL, g);
        else {
          await githubLib.commentIssue(repo, n, `<!-- claudevin:note -->\nThe approval request for this batch was ${r.decision === "denied" ? "denied" : "not answered in time"}, so this issue is closed and dropped.`, g);
          await githubLib.updateIssue(repo, n, { state: "closed", state_reason: "not_planned" }, g);
        }
      } catch {
        failed = true;
      }
    }
    if (!failed) safeAppend(led, { type: "batch_resolved", repo, request_id: b.request_id, ref: b.ref, outcome: r.decision, issues: b.issues });
  }
  return out;
}
