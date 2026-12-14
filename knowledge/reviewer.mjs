// Automated PR reviewer. Posts ONE review with event COMMENT. It cannot approve, request
// changes or merge. Deterministic checks (deny-listed paths, secret scan, diff size) run
// without the model and are always posted, even when the model call fails.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  scanForSecrets as realScan,
  checkPaths as realCheckPaths,
  checkSize as realCheckSize,
  setQuotaPause as realSetQuotaPause,
} from "../lib/guard.mjs";
import { appendEvent as realAppend } from "../lib/ledger.mjs";
import { loadConfig, repoConfig } from "../lib/config.mjs";
import { loadPrompt, renderTemplate, untrustedBlock } from "./store.mjs";
import { extractJsonObject } from "./lessons.mjs";

export const REVIEW_MARKER = "<!-- claudevin:review -->";
export const REVIEW_EVENT = "COMMENT";
export const REVIEW_TOOLS = ["Read", "Glob", "Grep"];
export const REVIEW_DISALLOWED = ["Bash", "Edit", "Write", "NotebookEdit", "WebFetch", "WebSearch"];
export const DIFF_PROMPT_LIMIT = 60 * 1024;
const GUIDE_LIMIT = 8 * 1024;
const BODY_LIMIT = 4000;
const SEVERITIES = ["blocker", "major", "minor", "nit"];
const MAX_FINDINGS = 25;
const FALLBACK_DENY = [".github/", "**/.env*", "**/*.pem", "**/*.key"];
export const FOOTER =
  "_This is an automated review by claudevin. It cannot approve, request changes or merge; a human decides._";

/**
 * Truncate a diff to a byte limit with a visible note.
 * @param {string} diff
 * @param {number} [limit]
 * @returns {{text:string, truncated:boolean, omittedBytes:number}}
 */
export function truncateDiff(diff, limit = DIFF_PROMPT_LIMIT) {
  const d = String(diff || "");
  const total = Buffer.byteLength(d);
  if (total <= limit) return { text: d, truncated: false, omittedBytes: 0 };
  const head = Buffer.from(d).subarray(0, limit).toString("utf8").replace(/\uFFFD+$/, "");
  const omitted = total - Buffer.byteLength(head);
  return { text: `${head}\n[diff truncated: ${omitted} bytes omitted]`, truncated: true, omittedBytes: omitted };
}

/**
 * Make model-provided text safe to embed: no HTML comments (cannot fake the marker),
 * no live @mentions, bounded length, single line.
 * @param {unknown} s
 * @param {number} [max]
 * @returns {string}
 */
export function sanitizeText(s, max = 600) {
  let t = String(s == null ? "" : s).replace(/\s+/g, " ").trim();
  t = t.replace(/<!--|-->/g, "").replace(/@([A-Za-z0-9][A-Za-z0-9_/-]*)/g, "`@$1`");
  return t.length > max ? `${t.slice(0, max - 3)}...` : t;
}

/**
 * Validate and normalise the model's JSON answer. Returns null if unusable.
 * @param {string} text
 * @returns {{summary:string, findings:Array<{severity:string,file:string,note:string}>, tests_ok:boolean|null}|null}
 */
export function parseReview(text) {
  const obj = extractJsonObject(text);
  if (!obj || typeof obj.summary !== "string") return null;
  const findings = [];
  for (const f of Array.isArray(obj.findings) ? obj.findings : []) {
    if (!f || typeof f.note !== "string" || !f.note.trim()) continue;
    const sev = String(f.severity || "").toLowerCase();
    findings.push({
      severity: SEVERITIES.includes(sev) ? sev : "minor",
      file: typeof f.file === "string" ? f.file : "",
      note: f.note,
    });
    if (findings.length >= MAX_FINDINGS) break;
  }
  return {
    summary: obj.summary,
    findings,
    tests_ok: obj.tests_ok === true ? true : obj.tests_ok === false ? false : null,
  };
}

/**
 * Run the deterministic checks.
 * @param {{files:string[], diff:string, denyPaths:string[], maxDiffLines:number}} input
 * @param {{scanForSecrets?:Function, checkPaths?:Function, checkSize?:Function}} [deps]
 */
export function deterministicChecks({ files, diff, denyPaths, maxDiffLines }, deps = {}) {
  const scan = deps.scanForSecrets || realScan;
  const paths = (deps.checkPaths || realCheckPaths)(files, denyPaths);
  const hits = scan(diff);
  const size = (deps.checkSize || realCheckSize)(diff, maxDiffLines);
  return {
    paths: { ok: paths.ok, violations: paths.violations || [] },
    secrets: { ok: hits.length === 0, kinds: [...new Set(hits.map((h) => h.kind))], count: hits.length },
    size: { ok: size.ok, total: size.total, limit: maxDiffLines },
  };
}

/**
 * Render the review body. Always starts with the marker and ends with the automation notice.
 * @param {{checks:object, model:object|null, modelStatus:string, diffTruncated?:boolean, headSha?:string}} input
 * @returns {string}
 */
export function renderReview({ checks, model, modelStatus, diffTruncated = false, headSha = "" }) {
  const sha = /^[0-9a-f]{7,64}$/i.test(String(headSha || "")) ? String(headSha) : "unknown";
  const L = [REVIEW_MARKER, "## Automated review", "", `Reviewed commit: ${sha}`, "", "### Deterministic checks", ""];
  L.push(
    checks.paths.ok
      ? "- Deny-listed paths: PASS"
      : `- Deny-listed paths: FAIL (${checks.paths.violations.map((v) => `\`${sanitizeText(v, 120)}\``).join(", ")})`
  );
  L.push(
    checks.secrets.ok
      ? "- Secret scan of the diff: PASS"
      : `- Secret scan of the diff: FAIL (${checks.secrets.count} hit(s): ${checks.secrets.kinds.map((k) => sanitizeText(k, 40)).join(", ")}). Rotate anything real and remove it from the history.`
  );
  L.push(
    checks.size.ok
      ? `- Diff size: PASS (${checks.size.total} changed lines, limit ${checks.size.limit})`
      : `- Diff size: FAIL (${checks.size.total} changed lines, limit ${checks.size.limit})`
  );
  L.push("", "### Model review", "");

  if (modelStatus === "ok" && model) {
    L.push(sanitizeText(model.summary, 1200) || "(no summary)");
    if (model.tests_ok !== null) {
      L.push("", `Tests (as stated in the PR, not run by the reviewer): ${model.tests_ok ? "passing" : "failing"}`);
    }
    if (diffTruncated) L.push("", "Note: the diff was truncated before review; later files were not seen.");
    if (model.findings.length === 0) {
      L.push("", "No findings.");
    } else {
      for (const sev of SEVERITIES) {
        const group = model.findings.filter((f) => f.severity === sev);
        if (!group.length) continue;
        L.push("", `#### ${sev[0].toUpperCase()}${sev.slice(1)} (${group.length})`, "");
        for (const f of group) {
          const file = f.file ? `\`${sanitizeText(f.file, 200).replace(/`/g, "")}\`: ` : "";
          L.push(`- ${file}${sanitizeText(f.note)}`);
        }
      }
    }
  } else {
    const why = {
      skipped_quota: "the model review was skipped because the Claude plan is at a usage or rate limit",
      skipped_failed: "the model review was skipped because the model run failed",
      skipped_unparseable: "the model review was skipped because the model answer could not be read",
      withheld_secret: "the model review was withheld because its output matched a secret pattern",
      not_requested: "the model review was not run",
    }[modelStatus] || "the model review was skipped";
    L.push(`Model review skipped: ${why}. Only the deterministic checks above apply.`);
  }
  L.push("", "---", FOOTER);
  return L.join("\n");
}

function decodeContent(res) {
  if (!res || typeof res.content !== "string") return null;
  try {
    return Buffer.from(res.content, res.encoding === "base64" || !res.encoding ? "base64" : "utf8").toString("utf8");
  } catch {
    return null;
  }
}

async function defaultGithub() {
  return import("../lib/github.mjs");
}

async function defaultRunClaude() {
  return (await import("../llm/index.mjs")).defaultRunner();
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

function repoSettings(repo, deps) {
  let cfg = deps.repoCfg || null;
  if (!cfg) {
    try {
      cfg = repoConfig(deps.config || loadConfig(), repo);
    } catch {
      cfg = null;
    }
  }
  return {
    denyPaths: (cfg && cfg.deny_paths) || FALLBACK_DENY,
    maxDiffLines: (cfg && cfg.max_diff_lines) || 150,
    defaultBranch: (cfg && cfg.default_branch) || "main",
  };
}

/**
 * Review a pull request and post one COMMENT review.
 * deps: { github, gh, runClaude, makeWorktree, repoCfg|config, appendEvent, scanForSecrets,
 *         checkPaths, checkSize, setQuotaPause, quotaPauseHours, claudeDeps }
 * @param {object} task a `review` task (task.repo, task.source.number)
 * @param {object} [deps]
 * @returns {Promise<object>} task result
 */
export async function reviewPr(task, deps = {}) {
  const started = Date.now();
  const repo = task.repo;
  const number = (task.spec && task.spec.pr_number) || (task.source && task.source.number);
  if (!number) return result("failed", { notes: "review task has no pull request number" });
  const append = deps.appendEvent || realAppend;
  const scan = deps.scanForSecrets || realScan;
  const github = deps.github || (await defaultGithub());
  const ghDeps = { gh: deps.gh };
  const settings = repoSettings(repo, deps);

  let pull;
  let files;
  let diff;
  try {
    pull = await github.getPull(repo, number, ghDeps);
    files = (await github.getPullFiles(repo, number, ghDeps)) || [];
    diff = (await github.getPullDiff(repo, number, ghDeps)) || "";
  } catch (err) {
    return result("failed", { notes: `could not read PR: ${String(err.message || err).slice(0, 200)}` });
  }
  if (pull && pull.state && pull.state !== "open") {
    return result("no_change", { notes: `PR is ${pull.state}, review skipped` });
  }
  const fileNames = files.map((f) => f.filename).filter(Boolean);
  const defaultBranch = (pull && pull.base && pull.base.ref) || settings.defaultBranch;

  const checks = deterministicChecks(
    { files: fileNames, diff, denyPaths: settings.denyPaths, maxDiffLines: settings.maxDiffLines },
    deps
  );

  // Optional maintainer guide, from the default branch only (a PR cannot alter it).
  let guide = "";
  try {
    const res = await github.ghJson(
      ["api", "-X", "GET", `repos/${repo}/contents/REVIEW.md?ref=${encodeURIComponent(defaultBranch)}`],
      ghDeps
    );
    guide = (decodeContent(res) || "").slice(0, GUIDE_LIMIT);
  } catch {
    guide = "";
  }

  // Model review (best effort).
  let model = null;
  let modelStatus = "not_requested";
  let costUsd = 0;
  let turns = 0;
  const td = truncateDiff(diff);
  let wt = null;
  let tmp = null;
  try {
    const runClaude = deps.runClaude || (await defaultRunClaude());
    let cwd;
    let checkout = "No repository checkout is available. Review from the diff only.";
    if (deps.makeWorktree) {
      wt = await deps.makeWorktree(repo, { ref: (pull && pull.head && pull.head.sha) || (task.spec && task.spec.head_sha), number });
      cwd = wt.dir;
      checkout = "The current directory is a checkout of the pull request branch. Use Read, Glob and Grep for context.";
    } else {
      tmp = fs.mkdtempSync(path.join(os.tmpdir(), "swe-review-"));
      cwd = tmp;
    }
    const fileList = files
      .map((f) => `${f.filename} (+${f.additions ?? 0} -${f.deletions ?? 0})`)
      .slice(0, 300)
      .join("\n");
    const prompt = renderTemplate(loadPrompt("review"), {
      checkout_note: checkout,
      review_guide: guide ? `<repo_review_guide>\n${guide}\n</repo_review_guide>` : "(none)",
      repo,
      number,
      pr_title: untrustedBlock("pr_title", (pull && pull.title) || ""),
      pr_body: untrustedBlock("pr_description", String((pull && pull.body) || "").slice(0, BODY_LIMIT)),
      files: untrustedBlock("changed_files", fileList || "(none)"),
      diff: untrustedBlock("pr_diff", td.text),
    });
    const run = await runClaude(
      {
        role: "review",
        cwd,
        prompt,
        maxTurns: 8,
        timeoutMs: 10 * 60 * 1000,
        allowedTools: REVIEW_TOOLS,
        disallowedTools: REVIEW_DISALLOWED,
      },
      deps.claudeDeps
    );
    costUsd = run.costUsd || 0;
    turns = run.turns || 0;
    if (run.quota) {
      (deps.setQuotaPause || realSetQuotaPause)(deps.quotaPauseHours || 6, { resetAt: run.quotaResetAt });
      modelStatus = "skipped_quota";
    } else if (!run.ok) {
      modelStatus = "skipped_failed";
    } else {
      const parsed = parseReview(run.text);
      if (!parsed) modelStatus = "skipped_unparseable";
      else if (scan(JSON.stringify(parsed)).length > 0) modelStatus = "withheld_secret";
      else {
        model = parsed;
        modelStatus = "ok";
      }
    }
  } catch {
    modelStatus = "skipped_failed";
  } finally {
    try {
      if (wt && wt.cleanup) await wt.cleanup();
      if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
    } catch {
      // best effort
    }
  }

  const headSha = (pull && pull.head && pull.head.sha) || (task.spec && task.spec.head_sha) || "";
  const body = renderReview({ checks, model, modelStatus, diffTruncated: td.truncated, headSha });
  try {
    await github.createReview(repo, number, { body, event: REVIEW_EVENT }, ghDeps);
  } catch (err) {
    return result("failed", {
      cost_usd: costUsd,
      turns,
      duration_ms: Date.now() - started,
      notes: `could not post review: ${String(err.message || err).slice(0, 200)}`,
    });
  }
  const findings = model ? model.findings.length : 0;
  append({
    type: "review_posted",
    task_id: task.id,
    repo,
    pr_number: number,
    model_status: modelStatus,
    findings,
    checks_ok: checks.paths.ok && checks.secrets.ok && checks.size.ok,
  });
  return result("reviewed", {
    cost_usd: costUsd,
    turns,
    duration_ms: Date.now() - started,
    notes: `review posted (model: ${modelStatus}, findings: ${findings})`,
  });
}
