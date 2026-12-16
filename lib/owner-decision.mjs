// Owner decisions on a pull request (docs/LIFECYCLE.md "Owner decisions", docs/AUTONOMY.md "Owner approval").
//
// A decision is a PR comment whose FIRST line is `<!-- claudevin:owner-decision action=approve|retry|close -->`,
// written by a login in the repo's allowed_actors (the same list the verification record is checked against). It is
// PR-level, not bound to a commit: fix commits pushed after an approval keep it. The newest decision comment by an
// allowed login wins.
//
//   approve  the owner accepts the change's risk class or restricted area and any outstanding review findings. The
//            merge gate still needs everything else (see factory/policy.mjs, `ownerApproved`).
//   retry    the owner grants RETRY_GRANT more fix attempts, counted from the decision (router/poll.mjs records the
//            grant in router state the first time the tag keeper sees the comment).
//   close    written by `agentctl decide ... close` just before it closes the PR; it never merges anything.
//
// The pure parts (parse, pick, budget) are used by the tag keeper, the fix loop and the release policy. applyDecision
// is the side-effecting part behind `agentctl decide`.
import * as realGithub from "./github.mjs";

export const DECISION_ACTIONS = ["approve", "retry", "close"];
/** Fix attempts one retry decision grants, on top of what the PR already had. */
export const RETRY_GRANT = 2;
/** Labels a decision takes off the PR: the owner has answered, so nothing should still wait for them. */
export const DECISION_CLEARS_LABELS = ["hold", "needs-owner", "cv:needs-owner"];

const DECISION_RE = /^<!--[ \t]*claudevin:owner-decision[ \t]+action=(approve|retry|close)[ \t]*-->[ \t]*$/;
const MAX_NOTE = 500;

/** @param {'approve'|'retry'|'close'} action @returns {string} the marker line */
export function renderDecisionMarker(action) {
  if (!DECISION_ACTIONS.includes(action)) throw new Error(`action must be one of: ${DECISION_ACTIONS.join(", ")}`);
  return `<!-- claudevin:owner-decision action=${action} -->`;
}

/** Free text made safe to post: printable ASCII, one line, no HTML comments (cannot fake a marker), no live mentions. */
export function cleanDecisionNote(text) {
  const t = String(text ?? "")
    .replace(/[^\x20-\x7e]/g, " ")
    .replace(/<!--|-->/g, "")
    .replace(/@/g, "(at)")
    .replace(/\s+/g, " ")
    .trim();
  return t.length > MAX_NOTE ? `${t.slice(0, MAX_NOTE - 3)}...` : t;
}

const HUMAN_PREFIXES = [
  /^Owner approved via the decision page on \d{4}-\d{2}-\d{2}\./,
  /^Owner asked for a retry via the decision page on \d{4}-\d{2}-\d{2}: \d+ more fix attempts\./,
  /^Closed by owner decision\./,
];
const HUMAN_LINE = {
  approve: (date) => `Owner approved via the decision page on ${date}.`,
  retry: (date) => `Owner asked for a retry via the decision page on ${date}: ${RETRY_GRANT} more fix attempts.`,
  close: () => "Closed by owner decision.",
};

/**
 * The full comment body for a decision.
 * @param {{action:string, note?:string, date:string}} input date as YYYY-MM-DD
 */
export function renderDecisionComment({ action, note = "", date }) {
  const n = cleanDecisionNote(note);
  return `${renderDecisionMarker(action)}\n${HUMAN_LINE[action](date)}${n ? ` ${n}` : ""}`;
}

/**
 * Read a decision from a comment body: the marker must be the comment's first line. The marker alone proves nothing;
 * pickOwnerDecision also checks who wrote it.
 * @returns {{action:string, note:string}|null}
 */
export function parseOwnerDecision(body) {
  const lines = String(body || "").replace(/\r\n?/g, "\n").trimStart().split("\n");
  const m = DECISION_RE.exec(lines[0] || "");
  if (!m) return null;
  let note = String(lines[1] || "").trim();
  for (const re of HUMAN_PREFIXES) {
    if (re.test(note)) {
      note = note.replace(re, "").trim();
      break;
    }
  }
  return { action: m[1], note };
}

/**
 * The decision that counts on a PR: the newest decision comment (by created_at, then position) written by an allowed
 * login. Comments by anyone else are ignored, so a pasted marker decides nothing.
 * @param {object[]} comments GitHub issue comments
 * @param {{allowedActors:string[]}} opts
 * @returns {{action:'approve'|'retry'|'close', id:number|string|null, at:string|null, author:string, note:string}|null}
 */
export function pickOwnerDecision(comments, { allowedActors = [] } = {}) {
  const allowed = (Array.isArray(allowedActors) ? allowedActors : []).map((a) => String(a).toLowerCase());
  const mine = (Array.isArray(comments) ? comments : [])
    .map((c, i) => ({ c, i, d: allowed.includes(String(c?.user?.login || "").toLowerCase()) ? parseOwnerDecision(c?.body) : null }))
    .filter((x) => x.d);
  if (!mine.length) return null;
  const when = (x) => String(x.c.created_at || "");
  const last = mine.sort((a, b) => when(a).localeCompare(when(b)) || a.i - b.i).at(-1);
  return { action: last.d.action, id: last.c.id ?? null, at: last.c.created_at ?? null, author: last.c.user.login, note: last.d.note };
}

/**
 * Fix-attempt cap once a retry grant is taken into account. A grant records how many attempts the PR had used when the
 * retry decision was first seen (`base`); it allows RETRY_GRANT more beyond whichever is larger, that or the normal cap.
 * @param {number} max the normal cap (max_attempts_per_pr, plus the test-failure extra where it applies)
 * @param {{base:number}|null|undefined} grant
 * @returns {number}
 */
export function capWithGrant(max, grant) {
  const base = Number(grant?.base);
  if (!grant || !Number.isFinite(base) || !Number.isFinite(max)) return max;
  return Math.max(max, base) + RETRY_GRANT;
}

const has = (pr, name) => (pr?.labels || []).some((l) => String(l?.name ?? l).toLowerCase() === name);

/**
 * Apply an owner decision to one PR (`agentctl decide`). approve/retry: post the decision comment unless the newest
 * decision by an allowed login already says the same thing (same action and note), then take DECISION_CLEARS_LABELS
 * off. close: comment, close the PR, and delete its branch when it is a `claude/` branch of the same repo; a PR that is
 * already closed gets no second comment. `dry` reads but writes nothing. Never merges.
 * @param {{repo:string, number:number, action:'approve'|'retry'|'close', note?:string, dry?:boolean, now?:Date, allowedActors:string[]}} input
 * @param {{github?:object, gh?:Function, appendEvent?:Function}} [deps]
 * @returns {Promise<object>} one JSON-able result
 */
export async function applyDecision({ repo, number, action, note = "", dry = false, now = new Date(), allowedActors = [] }, deps = {}) {
  if (!DECISION_ACTIONS.includes(action)) throw new Error(`action must be one of: ${DECISION_ACTIONS.join(", ")}`);
  const github = deps.github || realGithub;
  const ghDeps = deps.gh ? { gh: deps.gh } : {};
  const out = { ok: true, dry, repo, pr: number, action, posted: false, comment_id: null, labels_removed: [], closed: false, branch_deleted: false, notes: [] };

  const me = await github.ghJson(["api", "-X", "GET", "user"], ghDeps);
  const login = String(me?.login || "");
  if (!allowedActors.map((a) => String(a).toLowerCase()).includes(login.toLowerCase())) {
    throw new Error(`gh is signed in as ${JSON.stringify(login)}, which is not in ${repo}'s allowed_actors, so its decision would not count`);
  }
  out.as = login;

  const pr = await github.getPull(repo, number, ghDeps);
  if (!pr || !pr.number) throw new Error(`#${number} is not a pull request of ${repo}`);
  const comments = (await github.listIssueComments(repo, number, ghDeps)) || [];
  const latest = pickOwnerDecision(comments, { allowedActors });
  const cleanNote = cleanDecisionNote(note);
  const body = renderDecisionComment({ action, note: cleanNote, date: now.toISOString().slice(0, 10) });
  const post = async () => {
    if (!dry) {
      const c = await github.commentIssue(repo, number, body, ghDeps);
      out.comment_id = c?.id ?? null;
    }
    out.posted = true;
  };

  if (action === "close") {
    if (pr.state !== "open") {
      out.notes.push("already closed");
    } else {
      await post();
      if (!dry) await github.updateIssue(repo, number, { state: "closed" }, ghDeps);
      out.closed = true;
    }
    const ref = String(pr.head?.ref || "");
    if (!pr.merged && ref.startsWith("claude/") && pr.head?.repo?.full_name === repo) {
      if (!dry) out.branch_deleted = await github.deleteBranch(repo, ref, ghDeps);
      else out.branch_deleted = true;
      out.branch = ref;
    } else {
      out.notes.push("branch kept: not a claude/ branch of this repo, or the PR was merged");
    }
  } else {
    if (pr.state !== "open") throw new Error(`#${number} is not open (${pr.merged ? "merged" : pr.state}); only an open PR can be ${action === "approve" ? "approved" : "retried"}`);
    if (latest && latest.action === action && latest.note === cleanNote) {
      out.notes.push(`the latest decision already says ${action} (comment ${latest.id})`);
      out.comment_id = latest.id;
    } else {
      await post();
    }
    for (const label of DECISION_CLEARS_LABELS) {
      if (!has(pr, label)) continue;
      if (!dry) await github.removeLabel(repo, number, label, ghDeps);
      out.labels_removed.push(label);
    }
  }
  if (!dry && (out.posted || out.labels_removed.length || out.closed)) {
    deps.appendEvent?.({ type: "owner_decision", repo, pr_number: number, head_sha: pr.head?.sha || null, action, comment_id: out.comment_id, labels_removed: out.labels_removed, closed: out.closed, branch_deleted: out.branch_deleted });
  }
  if (dry) out.would_post = out.posted ? body : null;
  return out;
}
