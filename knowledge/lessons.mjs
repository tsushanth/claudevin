// Lesson capture: after an agent PR is merged, ask claude (read-only) for at most two
// short, general lessons and store them. Everything external is injectable through `deps`.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { scanForSecrets as realScan, setQuotaPause as realSetQuotaPause } from "../lib/guard.mjs";
import { appendEvent as realAppend } from "../lib/ledger.mjs";
import { addLesson, prune, loadPrompt, renderTemplate, untrustedBlock } from "./store.mjs";

export const MAX_LESSONS_PER_PR = 2;
export const MAX_LESSON_CHARS = 200;
export const LESSON_TOOLS = ["Read", "Glob", "Grep"];
export const LESSON_DISALLOWED = ["Bash", "Edit", "Write", "NotebookEdit", "WebFetch", "WebSearch"];
const DIFF_LIMIT = 40 * 1024;
const BODY_LIMIT = 4000;

/**
 * Extract the first balanced JSON object from model text and parse it. Returns null on failure.
 * @param {string} text
 * @returns {object|null}
 */
export function extractJsonObject(text) {
  const s = String(text || "");
  for (let start = s.indexOf("{"); start !== -1; start = s.indexOf("{", start + 1)) {
    let depth = 0;
    let inStr = false;
    let esc = false;
    for (let i = start; i < s.length; i += 1) {
      const c = s[i];
      if (inStr) {
        if (esc) esc = false;
        else if (c === "\\") esc = true;
        else if (c === '"') inStr = false;
        continue;
      }
      if (c === '"') inStr = true;
      else if (c === "{") depth += 1;
      else if (c === "}") {
        depth -= 1;
        if (depth === 0) {
          try {
            const v = JSON.parse(s.slice(start, i + 1));
            if (v && typeof v === "object" && !Array.isArray(v)) return v;
          } catch {
            // fall through and try the next "{"
          }
          break;
        }
      }
    }
  }
  return null;
}

/**
 * Parse the model answer into candidate lessons.
 * @param {string} text
 * @returns {Array<{text:string, tags:string[]}>}
 */
export function parseLessons(text) {
  const obj = extractJsonObject(text);
  if (!obj || !Array.isArray(obj.lessons)) return [];
  const out = [];
  for (const l of obj.lessons) {
    if (!l || typeof l.text !== "string") continue;
    const tags = Array.isArray(l.tags) ? l.tags.filter((t) => typeof t === "string") : [];
    out.push({ text: l.text.replace(/\s+/g, " ").trim(), tags });
  }
  return out;
}

const TOKEN_URL = /https?:\/\/[^\s/]*:[^\s/@]*@|https?:\/\/\S*[?&#](?:[a-z_]*token|[a-z_]*key|secret|sig|signature|password|auth)=|https?:\/\/\S*[A-Za-z0-9_-]{32,}/i;
const PR_NUMBER = /(?:^|[^A-Za-z0-9])#\d+\b|\b(?:pr|pull request|pull|issue)\s*#?\d+\b|\/pull\/\d+|\/issues\/\d+/i;
const PATH_LINE = /[\w.@-]*\/[\w./@-]+\.[A-Za-z0-9]+:\d+|[\w.-]+\.[A-Za-z]{1,5}:\d+|\bline\s+\d+\b|\blines\s+\d+/i;

/**
 * Decide whether a candidate lesson may be stored.
 * @param {{text:string}} lesson
 * @param {{scanForSecrets?: Function}} [deps]
 * @returns {{ok:boolean, reason?:string}}
 */
export function validateLesson(lesson, deps = {}) {
  const scan = deps.scanForSecrets || realScan;
  const text = lesson && typeof lesson.text === "string" ? lesson.text : "";
  if (!text) return { ok: false, reason: "empty" };
  if (text.length > MAX_LESSON_CHARS) return { ok: false, reason: "too_long" };
  if (scan(text).length > 0 || scan((lesson.tags || []).join(" ")).length > 0) return { ok: false, reason: "secret" };
  if (TOKEN_URL.test(text)) return { ok: false, reason: "token_url" };
  if (PR_NUMBER.test(text)) return { ok: false, reason: "one_off_pr_number" };
  if (PATH_LINE.test(text)) return { ok: false, reason: "one_off_path_line" };
  return { ok: true };
}

function clip(text, limit, label) {
  const s = String(text || "");
  if (Buffer.byteLength(s) <= limit) return s;
  return `${Buffer.from(s).subarray(0, limit).toString("utf8")}\n[${label} truncated]`;
}

async function defaultGithub() {
  return import("../lib/github.mjs");
}

async function defaultRunClaude() {
  return (await import("../llm/index.mjs")).defaultRunner();
}

function baseResult(outcome, extra = {}) {
  return {
    outcome,
    pr_url: null,
    branch: null,
    cost_usd: 0,
    turns: 0,
    duration_ms: 0,
    notes: "",
    reject_reason: null,
    ...extra,
  };
}

/**
 * Capture lessons from a merged agent PR.
 * deps: { github, gh, runClaude, makeWorktree, appendEvent, scanForSecrets, setQuotaPause,
 *         knowledgeRoot, maxLessons, quotaPauseHours }
 * @param {object} task a `lesson` task (task.repo, task.source.number)
 * @param {object} [deps]
 * @returns {Promise<object>} task result
 */
export async function captureLesson(task, deps = {}) {
  const started = Date.now();
  const repo = task.repo;
  const number = (task.spec && task.spec.pr_number) || (task.source && task.source.number);
  const append = deps.appendEvent || realAppend;
  const kopts = deps.knowledgeRoot ? { knowledgeRoot: deps.knowledgeRoot } : {};
  if (!number) return baseResult("failed", { notes: "lesson task has no pull request number" });

  const github = deps.github || (await defaultGithub());
  const ghDeps = { gh: deps.gh };
  let pull;
  let diff;
  let reviews = [];
  let comments = [];
  try {
    pull = await github.getPull(repo, number, ghDeps);
    diff = await github.getPullDiff(repo, number, ghDeps);
  } catch (err) {
    return baseResult("failed", { notes: `could not read PR: ${String(err.message || err).slice(0, 200)}` });
  }
  try {
    reviews = (await github.listReviews(repo, number, ghDeps)) || [];
  } catch {
    reviews = [];
  }
  try {
    if (github.listIssueComments) comments = (await github.listIssueComments(repo, number, ghDeps)) || [];
  } catch {
    comments = [];
  }

  const feedback = [...reviews, ...comments]
    .filter((r) => r && typeof r.body === "string" && r.body.trim() && !r.body.includes("<!-- claudevin:review -->"))
    .map((r) => `- ${r.user && r.user.login ? r.user.login : "someone"}: ${r.body.replace(/\s+/g, " ").trim().slice(0, 600)}`)
    .slice(0, 12)
    .join("\n");

  const prompt = renderTemplate(loadPrompt("lesson"), {
    repo,
    pr_title: untrustedBlock("pr_title", pull.title || ""),
    pr_body: untrustedBlock("pr_description", clip(pull.body || "", BODY_LIMIT, "description")),
    reviews: untrustedBlock("review_comments", feedback || "(none)"),
    diff: untrustedBlock("pr_diff", clip(diff || "", DIFF_LIMIT, "diff")),
  });

  const runClaude = deps.runClaude || (await defaultRunClaude());
  let wt = null;
  let cwd;
  let tmp = null;
  if (deps.makeWorktree) {
    wt = await deps.makeWorktree(repo);
    cwd = wt.dir;
  } else {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "swe-lesson-"));
    cwd = tmp;
  }
  let run;
  try {
    run = await runClaude(
      {
        role: "lesson",
        cwd,
        prompt,
        maxTurns: 6,
        timeoutMs: 5 * 60 * 1000,
        allowedTools: LESSON_TOOLS,
        disallowedTools: LESSON_DISALLOWED,
      },
      deps.claudeDeps
    );
  } finally {
    try {
      if (wt && wt.cleanup) await wt.cleanup();
      if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
    } catch {
      // cleanup is best effort
    }
  }

  const stats = { cost_usd: run.costUsd || 0, turns: run.turns || 0, duration_ms: Date.now() - started };
  if (run.quota) {
    (deps.setQuotaPause || realSetQuotaPause)(deps.quotaPauseHours || 6, { resetAt: run.quotaResetAt });
    return baseResult("failed", { ...stats, notes: "quota or rate limit hit, lesson capture skipped" });
  }
  if (!run.ok) return baseResult("failed", { ...stats, notes: "claude run failed" });

  const candidates = parseLessons(run.text);
  const stored = [];
  const rejected = [];
  for (const c of candidates) {
    if (stored.length >= MAX_LESSONS_PER_PR) break;
    const v = validateLesson(c, deps);
    if (!v.ok) {
      rejected.push(v.reason);
      continue;
    }
    const id = addLesson(repo, { text: c.text, source_pr: number, tags: c.tags }, kopts);
    stored.push(id);
    append({ type: "lesson_added", task_id: task.id, repo, lesson_id: id, source_pr: number });
  }
  prune(repo, { maxLessons: deps.maxLessons }, kopts);

  if (stored.length === 0) {
    const why = rejected.length ? `rejected: ${rejected.join(", ")}` : "no lessons proposed";
    return baseResult("no_change", { ...stats, notes: why });
  }
  return baseResult("lesson_added", {
    ...stats,
    notes: `${stored.length} lesson(s) stored${rejected.length ? `, ${rejected.length} rejected` : ""}`,
  });
}
