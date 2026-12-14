// Wiki generation: a read-only claude run in a fresh worktree writes knowledge/<slug>/wiki.md.
// The file lives in the state directory and is never committed to the target repo.
import { scanForSecrets as realScan, setQuotaPause as realSetQuotaPause } from "../lib/guard.mjs";
import { appendEvent as realAppend } from "../lib/ledger.mjs";
import { loadPrompt, writeWiki } from "./store.mjs";

export const WIKI_MAX_BYTES = 12 * 1024;
export const WIKI_TOOLS = ["Read", "Glob", "Grep"];
export const WIKI_DISALLOWED = ["Bash", "Edit", "Write", "NotebookEdit", "WebFetch", "WebSearch"];

/**
 * Strip a wrapping code fence if the model fenced the whole document.
 * @param {string} text
 * @returns {string}
 */
export function unfence(text) {
  const t = String(text || "").trim();
  const m = /^```[a-z]*\r?\n([\s\S]*?)\r?\n```$/i.exec(t);
  return m ? m[1].trim() : t;
}

/**
 * Truncate markdown to at most maxBytes (UTF-8), preferring to cut right before a heading.
 * @param {string} text
 * @param {number} [maxBytes]
 * @returns {string}
 */
export function truncateMarkdown(text, maxBytes = WIKI_MAX_BYTES) {
  const t = String(text || "");
  if (Buffer.byteLength(t) <= maxBytes) return t;
  let head = Buffer.from(t).subarray(0, maxBytes).toString("utf8").replace(/\uFFFD+$/, "");
  const re = /^#{1,6}\s/gm;
  let lastHeading = -1;
  let m;
  while ((m = re.exec(head)) !== null) {
    if (m.index > 0) lastHeading = m.index;
  }
  if (lastHeading >= maxBytes * 0.25) {
    head = head.slice(0, lastHeading);
  } else {
    const nl = head.lastIndexOf("\n");
    if (nl > maxBytes * 0.5) head = head.slice(0, nl);
  }
  return `${head.trimEnd()}\n`;
}

function result(outcome, extra = {}) {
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

async function defaultRunClaude() {
  return (await import("../llm/index.mjs")).defaultRunner();
}

/**
 * Generate the repo wiki.
 * deps: { makeWorktree(repo) -> {dir, cleanup}, runClaude, appendEvent, scanForSecrets, setQuotaPause,
 *         knowledgeRoot, quotaPauseHours }
 * @param {object} task a `wiki` task (task.repo)
 * @param {object} deps
 * @returns {Promise<object>} task result
 */
export async function generateWiki(task, deps = {}) {
  const started = Date.now();
  const repo = task.repo;
  if (typeof deps.makeWorktree !== "function") {
    return result("failed", { notes: "no makeWorktree dependency provided" });
  }
  const append = deps.appendEvent || realAppend;
  const scan = deps.scanForSecrets || realScan;
  const runClaude = deps.runClaude || (await defaultRunClaude());

  const wt = await deps.makeWorktree(repo);
  let run;
  try {
    run = await runClaude(
      {
        role: "wiki",
        cwd: wt.dir,
        prompt: loadPrompt("wiki"),
        maxTurns: 25,
        timeoutMs: 15 * 60 * 1000,
        allowedTools: WIKI_TOOLS,
        disallowedTools: WIKI_DISALLOWED,
      },
      deps.claudeDeps
    );
  } finally {
    try {
      if (wt.cleanup) await wt.cleanup();
    } catch {
      // best effort
    }
  }

  const stats = { cost_usd: run.costUsd || 0, turns: run.turns || 0, duration_ms: Date.now() - started };
  if (run.quota) {
    (deps.setQuotaPause || realSetQuotaPause)(deps.quotaPauseHours || 6, { resetAt: run.quotaResetAt });
    return result("failed", { ...stats, notes: "quota or rate limit hit, wiki skipped" });
  }
  if (!run.ok) return result("failed", { ...stats, notes: "claude run failed" });

  const doc = truncateMarkdown(unfence(run.text));
  if (doc.trim().length < 80) return result("failed", { ...stats, notes: "model returned no usable wiki" });
  if (scan(doc).length > 0) {
    return result("rejected", { ...stats, reject_reason: "secret_in_wiki", notes: "wiki output contained a secret pattern, not stored" });
  }
  const file = writeWiki(repo, doc.endsWith("\n") ? doc : `${doc}\n`, deps.knowledgeRoot ? { knowledgeRoot: deps.knowledgeRoot } : {});
  const bytes = Buffer.byteLength(doc);
  append({ type: "wiki_updated", task_id: task.id, repo, bytes });
  return result("wiki_updated", { ...stats, notes: `wiki written (${bytes} bytes) to ${file.split(/[\\/]/).slice(-2).join("/")}` });
}
