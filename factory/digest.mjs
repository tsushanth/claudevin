// The digest: one plain-text summary of what the factory did since the last one, what is waiting for a
// human, and (when the objective layer provides it) how the objectives are going. See docs/OVERSIGHT.md.
//
//   buildDigest({since, deps})  -> {text, since, repos}      pure of side effects apart from reading
//   sendDigest(deps)            -> {sent, reason?, ...}      honours oversight.digest.every_hours
//
// State: <state>/factory/digest.json ({last_sent}) and <state>/factory/last-digest.txt (the latest text).
// Nothing here throws; the text contains no secrets (redacted) and no untrusted text beyond sanitized titles.
import fs from "node:fs";
import path from "node:path";
import { stateDir } from "../lib/paths.mjs";
import { loadConfig, repoConfig } from "../lib/config.mjs";
import * as githubLib from "../lib/github.mjs";
import * as ledgerLib from "../lib/ledger.mjs";
import { redactSecrets, safeTitle, nowMs } from "./scouts/common.mjs";
import { pendingApprovals, notifyVia, resolveOversight } from "./oversight.mjs";

export const DIGEST_LABEL = "claudevin-digest";
const HOUR = 3_600_000;
const MAX_COMMENT_CHARS = 60_000;

const dir = () => path.join(stateDir(), "factory");
const stateFile = () => path.join(dir(), "digest.json");
export const lastDigestFile = () => path.join(dir(), "last-digest.txt");

export function readDigestState() {
  try {
    const s = JSON.parse(fs.readFileSync(stateFile(), "utf8"));
    return s && typeof s === "object" ? s : {};
  } catch {
    return {};
  }
}
function writeFileAtomic(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, text);
  fs.renameSync(tmp, file);
}

const money = (n) => `$${(Math.round(n * 100) / 100).toFixed(2)}`;
const plural = (n, one, many = one + "s") => `${n} ${n === 1 ? one : many}`;
const num = (v) => (typeof v === "number" && Number.isFinite(v) ? v : 0);

function objectiveLines(v) {
  if (v === undefined || v === null || v === "") return [];
  if (Array.isArray(v)) return v.map((x) => String(x ?? "")).filter(Boolean);
  if (typeof v === "object" && typeof v.text === "string") return v.text.split("\n");
  return String(v).split("\n");
}

/**
 * Build the digest text.
 * @param {{since?:Date|string|number, deps?:object}} p deps: config, ledger {readEvents}, now, queue {list},
 *   pendingApprovals (override), objectiveProgress (async () => string | string[] | {text}), gh
 * @returns {Promise<{text:string, since:string, repos:Object<string,object>}>}
 */
export async function buildDigest({ since, deps = {} } = {}) {
  const config = deps.config ?? loadConfig();
  const now = nowMs(deps.now);
  const everyH = resolveOversight(config).digest.every_hours;
  const sinceMs = since === undefined || since === null ? now - everyH * HOUR : nowMs(since);
  const led = deps.ledger?.readEvents ? deps.ledger : ledgerLib;
  let events = [];
  try {
    events = led.readEvents({ since: new Date(sinceMs) });
  } catch {
    events = [];
  }
  const repos = {};
  const R = (r) => (repos[r] ??= { issues_filed: 0, prs_opened: 0, merged: new Set(), closed: new Set(), reverted: new Set(), runs: 0, cost_usd: 0, turns: 0, informed: 0 });
  for (const e of events) {
    if (!e.repo) continue;
    const r = R(e.repo);
    switch (e.type) {
      case "scout_issue_created":
      case "epic_created":
        r.issues_filed += 1;
        break;
      case "pr_opened":
        r.prs_opened += 1;
        break;
      case "pr_merged":
        r.merged.add(e.pr_number);
        break;
      case "pr_closed":
        r.closed.add(e.pr_number);
        break;
      case "pr_reverted":
      case "revert_opened":
        r.reverted.add(e.pr_number);
        break;
      case "task_finished":
        r.runs += 1;
        r.cost_usd += num(e.cost_usd);
        r.turns += num(e.turns);
        break;
      case "action_informed":
        r.informed += 1;
        break;
      default:
    }
  }
  for (const r of Object.values(repos)) {
    for (const n of r.merged) r.closed.delete(n); // merged wins: not "closed unmerged"
  }

  const lines = [];
  const head = `claudevin digest, ${new Date(sinceMs).toISOString().slice(0, 16)}Z to ${new Date(now).toISOString().slice(0, 16)}Z`;
  lines.push(head, "");

  // Waiting on a human.
  let pending = [];
  try {
    pending = await (deps.pendingApprovals ?? pendingApprovals)({ config, gh: deps.gh, now });
  } catch {
    pending = [];
  }
  lines.push(pending.length ? `Waiting for you (${plural(pending.length, "approval")}):` : "Waiting for you: nothing.");
  for (const p of pending.slice(0, 20)) lines.push(`- ${p.repo}: ${p.action}, ${p.age_hours} h old: ${p.request_url}`);
  if (pending.length > 20) lines.push(`- ... and ${pending.length - 20} more (agentctl approvals)`);
  lines.push("");

  // Per repo activity (every enabled repo is listed, quiet ones included).
  lines.push("Activity:");
  const names = Object.keys(config.repos || {}).filter((r) => repoConfig(config, r));
  for (const extra of Object.keys(repos)) if (!names.includes(extra)) names.push(extra);
  let any = false;
  for (const name of names) {
    const r = repos[name];
    if (!r) {
      lines.push(`- ${name}: no activity`);
      continue;
    }
    any = true;
    lines.push(
      `- ${name}: ${plural(r.issues_filed, "issue")} filed, ${plural(r.prs_opened, "PR")} opened, ${r.merged.size} merged, ${r.closed.size} closed unmerged, ${r.reverted.size} reverted; ${plural(r.runs, "run")}, ${r.turns} turns, ${money(r.cost_usd)}${r.informed ? `; ${plural(r.informed, "notice")} sent` : ""}`,
    );
  }
  if (!names.length && !any) lines.push("- no repos configured");
  const approvalEvents = events.filter((e) => ["approval_granted", "approval_denied", "approval_expired"].includes(e.type));
  if (approvalEvents.length) {
    const c = (t) => approvalEvents.filter((e) => e.type === t).length;
    lines.push(`- approvals: ${c("approval_granted")} granted, ${c("approval_denied")} denied, ${c("approval_expired")} expired`);
  }
  lines.push("");

  // Objectives (provided by the objective layer; nothing is rendered without it).
  if (typeof deps.objectiveProgress === "function") {
    try {
      const obj = objectiveLines(await deps.objectiveProgress());
      if (obj.length) lines.push("Objectives:", ...obj.map((l) => (l.startsWith("-") || !l ? l : `- ${l}`)), "");
    } catch {
      /* the digest must not fail because of this section */
    }
  }

  // The next three things the queue will do, when the queue is at hand.
  try {
    const queued = deps.queue ? await deps.queue.list({ status: "queued" }) : [];
    const top = [...queued].sort((a, b) => num(b.priority) - num(a.priority)).slice(0, 3);
    if (top.length) {
      lines.push("Next up:", ...top.map((t) => `- ${t.repo}: ${safeTitle(t.spec?.title || t.kind, 100)}`), "");
    }
  } catch {
    /* skip */
  }

  const text = redactSecrets(lines.join("\n").replace(/\n{3,}/g, "\n\n").trimEnd()) + "\n";
  return { text, since: new Date(sinceMs).toISOString(), repos: Object.fromEntries(Object.entries(repos).map(([k, v]) => [k, { ...v, merged: v.merged.size, closed: v.closed.size, reverted: v.reverted.size }])) };
}

async function commentOnPinned(config, text, deps) {
  const repoName = resolveOversight(config).digest.issue_repo || Object.keys(config.repos || {}).find((r) => repoConfig(config, r));
  if (!repoName) return false;
  const g = { gh: deps.gh };
  let issue = ((await githubLib.listIssues(repoName, { label: DIGEST_LABEL, state: "open" }, g)) || [])[0];
  if (!issue) {
    try {
      await githubLib.ensureLabel(repoName, { name: DIGEST_LABEL, color: "c5def5", description: "claudevin digest comments" }, g);
    } catch {
      /* best effort */
    }
    issue = await githubLib.createIssue(repoName, { title: "claudevin digest", body: "<!-- claudevin:digest -->\nclaudevin posts its periodic digest here. Pin this issue to find it.", labels: [DIGEST_LABEL] }, g);
  }
  await githubLib.commentIssue(repoName, issue.number, text.length > MAX_COMMENT_CHARS ? text.slice(0, MAX_COMMENT_CHARS) + "\n[truncated]" : text, g);
  return true;
}

/**
 * Send the digest if one is due (every_hours since the last send; the first run is due). Sent through the
 * notify command (digest.command, else factory.notify_command) and, when also_comment is set, as a comment
 * on the pinned digest issue. The latest text is always kept in <state>/factory/last-digest.txt. When a
 * channel is configured but fails, the clock does not advance, so the next tick tries again.
 * @param {object} [deps] see buildDigest; plus force:boolean, run
 * @returns {Promise<{sent:boolean, reason?:string, notified?:boolean, commented?:boolean, text?:string}>}
 */
export async function sendDigest(deps = {}) {
  try {
    const config = deps.config ?? loadConfig();
    const ov = resolveOversight(config);
    const now = nowMs(deps.now);
    const last = Date.parse(readDigestState().last_sent || "");
    if (!deps.force && !Number.isNaN(last) && now - last < ov.digest.every_hours * HOUR) return { sent: false, reason: "not_due" };
    const { text } = await buildDigest({ since: Number.isNaN(last) ? undefined : last, deps: { ...deps, config } });
    writeFileAtomic(lastDigestFile(), text);
    const hasCommand = Boolean((ov.digest.command || config.factory?.notify_command)?.length);
    const notified = hasCommand ? await notifyVia(config, "digest", text, deps) : false;
    let commented = false;
    if (ov.digest.also_comment) {
      try {
        commented = await commentOnPinned(config, text, deps);
      } catch {
        commented = false;
      }
    }
    const wanted = hasCommand || ov.digest.also_comment;
    const delivered = notified || commented;
    if (wanted && !delivered) return { sent: false, reason: "delivery_failed", text };
    writeFileAtomic(stateFile(), JSON.stringify({ last_sent: new Date(now).toISOString(), notified, commented }, null, 2) + "\n");
    try {
      (deps.ledger?.appendEvent ? deps.ledger : ledgerLib).appendEvent({ type: "digest_sent", notified, commented, chars: text.length });
    } catch {
      /* best effort */
    }
    return { sent: true, notified, commented, text, ...(wanted ? {} : { reason: "no_channel_configured" }) };
  } catch (err) {
    return { sent: false, reason: `error: ${String(err?.message || err).slice(0, 200)}` };
  }
}
