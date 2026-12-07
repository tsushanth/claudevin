// Fan-out: split a parent issue with a "Subtasks" checklist into child tasks,
// then post one summary comment on the parent when every child has finished.
//
// Concurrency is bounded by the queue (max_concurrent, one task per repo at a
// time), not by this module. Every dependency is injectable through `deps`:
//   deps.queue   { enqueue, list, get, finish }   default: lib/queue.mjs
//   deps.ledger  { appendEvent, readEvents }      default: lib/ledger.mjs
//   deps.github  { commentIssue }                 default: lib/github.mjs
//   deps.gh      forwarded to github functions as { gh }

export const MAX_SUBTASKS = 6;
export const FANOUT_LABEL = "claude-fanout";
export const SUMMARY_EVENT = "fanout_summary";

const BAD_OUTCOMES = new Set(["failed", "rejected"]);

async function loadDeps(deps = {}) {
  const queue = deps.queue ?? (await import("../lib/queue.mjs"));
  const ledger = deps.ledger ?? (await import("../lib/ledger.mjs"));
  const github = deps.github ?? (await import("../lib/github.mjs"));
  return { queue, ledger, github, gh: deps.gh };
}

function labelsOf(task) {
  const raw = task?.spec?.labels ?? task?.labels ?? task?.source?.labels ?? [];
  return raw.map((l) => (typeof l === "string" ? l : l?.name)).filter(Boolean);
}

/**
 * Parse a markdown checklist out of text. Checked items are ignored.
 * @param {string[]} lines
 * @returns {string[]} unchecked item texts
 */
function checklistItems(lines) {
  const items = [];
  for (const line of lines) {
    const m = /^\s*[-*+]\s+\[( |x|X)\]\s+(.*\S)\s*$/.exec(line);
    if (!m) continue;
    if (m[1] !== " ") continue;
    items.push(m[2].trim());
  }
  return items;
}

/**
 * Plan a fan-out from a parent issue. Looks for a heading named "Subtasks"
 * (any level) and reads the unchecked `- [ ] text` items under it, up to the
 * next heading. If there is no such heading but the parent carries the
 * `claude-fanout` label, every unchecked item in the body is used. At most 6
 * items are returned; checked items are ignored.
 * @param {{spec?:{body?:string, labels?:string[]}}} task
 * @returns {{index:number, text:string, title:string}[]}
 */
export function planFanout(task) {
  const body = String(task?.spec?.body ?? "");
  const lines = body.split(/\r?\n/);
  let section = null;
  let inFence = false;
  for (let i = 0; i < lines.length; i++) {
    if (/^\s*(```|~~~)/.test(lines[i])) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    if (/^#{1,6}\s+subtasks\s*:?\s*#*\s*$/i.test(lines[i].trim())) {
      const rest = [];
      let fence = false;
      for (let j = i + 1; j < lines.length; j++) {
        if (/^\s*(```|~~~)/.test(lines[j])) {
          fence = !fence;
          continue;
        }
        if (!fence && /^#{1,6}\s+\S/.test(lines[j].trim())) break;
        if (!fence) rest.push(lines[j]);
      }
      section = rest;
      break;
    }
  }
  let items;
  if (section) items = checklistItems(section);
  else if (labelsOf(task).includes(FANOUT_LABEL)) items = checklistItems(lines);
  else items = [];
  return items.slice(0, MAX_SUBTASKS).map((text, index) => ({
    index,
    text,
    title: text.length > 100 ? text.slice(0, 97) + "..." : text,
  }));
}

function slugify(text) {
  return (
    String(text)
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 30)
      .replace(/-+$/g, "") || "subtask"
  );
}

function childBody(parent, spec, total) {
  const parentTitle = parent.spec?.title ?? "";
  const parentBody = String(parent.spec?.body ?? "").slice(0, 4000);
  return [
    `This is subtask ${spec.index + 1} of ${total} from a larger issue.`,
    `Do only this subtask and leave the others to their own runs.`,
    "",
    `Subtask: ${spec.text}`,
    "",
    `Parent issue: ${parentTitle}`,
    "",
    "Parent description (for context only):",
    parentBody,
  ].join("\n");
}

/**
 * Enqueue one `child` task per planned subtask. Children share the parent's
 * repo and source (so the PR link is commented on the parent issue), carry
 * `parent_id`, and use dedupe_key `child:<parentId>:<index>`.
 *
 * Returns the parent's result object (outcome `fanned_out`). When
 * `deps.finishParent` is true the parent is also finished as `done` through
 * the queue; otherwise the caller (the worker) is expected to finish it with
 * the returned result.
 * @param {object} parent parent task
 * @param {object} [deps]
 * @returns {Promise<object>} result with outcome "fanned_out" or "no_change" when nothing to plan
 */
export async function fanOut(parent, deps = {}) {
  const { queue } = await loadDeps(deps);
  const specs = deps.plan ?? planFanout(parent);
  if (specs.length === 0) {
    return {
      outcome: "no_change",
      pr_url: null,
      branch: null,
      cost_usd: 0,
      turns: 0,
      duration_ms: 0,
      notes: "no Subtasks checklist found",
      reject_reason: null,
    };
  }
  const childIds = [];
  const duplicates = [];
  for (const spec of specs) {
    const child = await queue.enqueue({
      kind: "child",
      repo: parent.repo,
      parent_id: parent.id,
      priority: parent.priority ?? 5,
      dedupe_key: `child:${parent.id}:${spec.index}`,
      source: { ...(parent.source ?? {}) },
      spec: {
        title: spec.title,
        body: childBody(parent, spec, specs.length),
        branch_hint: slugify(spec.text),
      },
    });
    if (child) childIds.push(child.id);
    else duplicates.push(spec.index);
  }
  const result = {
    outcome: "fanned_out",
    pr_url: null,
    branch: null,
    cost_usd: 0,
    turns: 0,
    duration_ms: 0,
    notes: `enqueued ${childIds.length} child task(s)` + (duplicates.length ? `, ${duplicates.length} already queued` : ""),
    reject_reason: null,
    children: childIds,
  };
  if (deps.finishParent) await queue.finish(parent.id, "done", result);
  return result;
}

function classify(child) {
  const outcome = child.result?.outcome ?? null;
  if (child.status === "queued" || child.status === "running") return "pending";
  if (child.status === "failed" || child.status === "skipped") return "failed";
  if (BAD_OUTCOMES.has(outcome)) return "failed";
  return "done";
}

/**
 * Summarise the children of a parent task.
 * `done` counts finished children that did not fail or get rejected,
 * `failed` counts failed, skipped, or rejected children, `pending` counts
 * queued and running children.
 * @param {string} parentId
 * @param {object} [deps]
 * @returns {Promise<{total:number, done:number, failed:number, pending:number, finished:boolean, prUrls:string[], children:object[]}>}
 */
export async function gather(parentId, deps = {}) {
  const { queue } = await loadDeps(deps);
  const all = await queue.list({ kind: "child" });
  const kids = all
    .filter((t) => t.parent_id === parentId)
    .sort((a, b) => String(a.dedupe_key).localeCompare(String(b.dedupe_key), "en", { numeric: true }));
  const out = { total: kids.length, done: 0, failed: 0, pending: 0, finished: false, prUrls: [], children: [] };
  for (const kid of kids) {
    const state = classify(kid);
    out[state] += 1;
    const prUrl = kid.result?.pr_url ?? null;
    if (prUrl && !out.prUrls.includes(prUrl)) out.prUrls.push(prUrl);
    out.children.push({
      id: kid.id,
      title: kid.spec?.title ?? "",
      state,
      status: kid.status,
      outcome: kid.result?.outcome ?? null,
      pr_url: prUrl,
      notes: kid.result?.notes ?? null,
    });
  }
  out.finished = out.total > 0 && out.pending === 0;
  return out;
}

function oneLine(text) {
  return String(text ?? "").replace(/\s+/g, " ").trim();
}

/**
 * Build the markdown summary comment.
 * @param {object} parent
 * @param {object} g result of gather()
 * @returns {string}
 */
export function summaryBody(parent, g) {
  const lines = [`Fan-out summary: ${g.done} of ${g.total} subtask(s) finished without failure` + (g.failed ? `, ${g.failed} did not.` : ".")];
  lines.push("");
  g.children.forEach((c, i) => {
    const what = c.pr_url ? `draft PR ${c.pr_url}` : c.state === "failed" ? `no PR (${c.outcome ?? c.status})` : `no PR (${c.outcome ?? "no change"})`;
    lines.push(`${i + 1}. ${oneLine(c.title)}: ${c.outcome ?? c.status}, ${what}`);
  });
  lines.push("");
  lines.push("All PRs are drafts. Review each one on its own; nothing was merged.");
  return lines.join("\n");
}

const inflight = new Set();

/**
 * Post exactly one summary comment on the parent issue once all children have
 * finished. Idempotent: a `fanout_summary` ledger event for the parent means
 * the comment was already posted.
 * @param {object} parent
 * @param {object} [deps]
 * @returns {Promise<{posted:boolean, reason?:string, body?:string}>}
 */
export async function postSummary(parent, deps = {}) {
  const { ledger, github, gh } = await loadDeps(deps);
  if (inflight.has(parent.id)) return { posted: false, reason: "in_progress" };
  inflight.add(parent.id);
  try {
    const g = await gather(parent.id, deps);
    if (g.total === 0) return { posted: false, reason: "no_children" };
    if (!g.finished) return { posted: false, reason: "pending" };
    const prior = await ledger.readEvents({ type: SUMMARY_EVENT, repo: parent.repo });
    if (prior.some((e) => e.task_id === parent.id)) return { posted: false, reason: "already_posted" };
    const number = parent.source?.number;
    if (!number) return { posted: false, reason: "no_source_issue" };
    const body = summaryBody(parent, g);
    await github.commentIssue(parent.repo, number, body, gh ? { gh } : {});
    await ledger.appendEvent({
      type: SUMMARY_EVENT,
      task_id: parent.id,
      repo: parent.repo,
      total: g.total,
      done: g.done,
      failed: g.failed,
      pr_urls: g.prUrls,
    });
    return { posted: true, body };
  } finally {
    inflight.delete(parent.id);
  }
}

/**
 * Daemon hook: find parents that have children and post a summary for each
 * one that is complete and not yet summarised. Safe to call every loop.
 * @param {object} [deps]
 * @returns {Promise<{checked:number, posted:string[], errors:{id:string, error:string}[]}>}
 */
export async function tick(deps = {}) {
  const { queue, ledger } = await loadDeps(deps);
  const kids = await queue.list({ kind: "child" });
  const parentIds = [...new Set(kids.map((k) => k.parent_id).filter(Boolean))];
  const done = new Set((await ledger.readEvents({ type: SUMMARY_EVENT })).map((e) => e.task_id));
  const result = { checked: 0, posted: [], errors: [] };
  for (const id of parentIds) {
    if (done.has(id)) continue;
    const parent = await queue.get(id);
    if (!parent) continue;
    if (parent.status !== "running" && parent.status !== "done") continue;
    result.checked += 1;
    try {
      const r = await postSummary(parent, deps);
      if (r.posted) result.posted.push(id);
    } catch (err) {
      result.errors.push({ id, error: String(err?.message ?? err) });
    }
  }
  return result;
}
