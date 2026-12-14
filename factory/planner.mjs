// PLANNER: turns a repo's goals file (GOALS.md) into one epic issue with a
// "## Subtasks" checklist, which the fanout module turns into child tasks.
//
// Idempotent by design:
//   - at most one open epic per repo (found by its first-line marker),
//   - a repo is planned again only when the goals text changed (sha256),
//   - when the goals are unchanged and the epic is closed with every subtask
//     done, a `goals_complete` ledger event is written once and planning stops
//     until the goals change.
//
// deps (all optional except makeWorktree):
//   gh            gh(args, {input}) runner, forwarded to lib/github.mjs
//   makeWorktree  (repo, {ref}) -> {dir, cleanup}  fresh read-only checkout
//   runClaude     default worker/claude-runner.mjs
//   knowledge     { getContext }   default knowledge/store.mjs
//   ledger        { appendEvent }  default lib/ledger.mjs
//   listChildren  (repo, epicNumber) -> child tasks   default lib/queue.mjs
//   quotaPaused / setQuotaPause     default lib/guard.mjs
//   factoryCfg    { max_open_agent_prs_per_repo }
//   errorBackoffMs  wait after a failed plan for the same goals (default 6 h)
//   claudeDeps    forwarded to runClaude
//   now           Date, ms number, or function returning either
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { stateDir } from "../lib/paths.mjs";
import { ghJson, listIssues, getIssue, listPulls } from "../lib/github.mjs";
import { renderTemplate } from "../knowledge/store.mjs";
import { planFanout } from "../fanout/fanout.mjs";
import { loadPrompt } from "./prompts.mjs";
import { objectiveBrief } from "./objective.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const PROMPT_DIR = path.join(HERE, "prompts");

export const MAX_SUBTASKS = 6;
export const MAX_TITLE = 120;
export const MAX_ACCEPTANCE = 5;
export const MAX_BULLET = 200;
export const MAX_EST_LINES = 150;
export const MAX_GOALS_CHARS = 20000;
export const PLANNER_TOOLS = ["Read", "Glob", "Grep"];
export const PLANNER_DISALLOWED = ["Bash", "Edit", "Write", "NotebookEdit", "WebFetch", "WebSearch"];
export const EPIC_LABELS = ["claude-fanout", "factory"];
const DEFAULT_ERROR_BACKOFF_MS = 6 * 3600 * 1000;
const EPIC_MARKER_RE = /^\s*<!--\s*claudevin:epic:([0-9a-f]{6,64})\s*-->/;

// ---------------------------------------------------------------- hashing

/**
 * sha256 (hex) of the goals text. Line endings and outer whitespace do not
 * change it, so an editor that rewrites CRLF does not trigger a new plan.
 * @param {string} text
 * @returns {string}
 */
export function goalsHash(text) {
  const norm = String(text ?? "").replace(/\r\n?/g, "\n").trim();
  return crypto.createHash("sha256").update(norm, "utf8").digest("hex");
}

/**
 * @param {string} sha
 * @returns {string} first 8 hex chars
 */
export function sha8(sha) {
  return String(sha).slice(0, 8);
}

/**
 * First line of an epic issue.
 * @param {string} sha full or short sha
 * @returns {string}
 */
export function epicMarker(sha) {
  return `<!-- claudevin:epic:${sha8(sha)} -->`;
}

/**
 * Short sha inside an epic marker on the first non-empty line, or null.
 * @param {string} body
 * @returns {string|null}
 */
export function parseEpicMarker(body) {
  const first = String(body ?? "").split(/\r?\n/).find((l) => l.trim() !== "");
  const m = first ? EPIC_MARKER_RE.exec(first) : null;
  return m ? m[1] : null;
}

// --------------------------------------------------- text and JSON hygiene

/**
 * One plain line: no control characters, no HTML comment markers, no " -- "
 * (which separates fields on a checklist line).
 * @param {unknown} s
 * @returns {string}
 */
export function cleanLine(s) {
  let t = String(s ?? "")
    .replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, " ")
    .replace(/<!--|-->/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  while (/\s--\s/.test(t)) t = t.replace(/\s--\s/g, " - ");
  return t.replace(/\s+/g, " ").trim();
}

function cleanBullet(s) {
  return cleanLine(s).replace(/;/g, ",").trim();
}

function matchBrace(text, start) {
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let i = start; i < text.length; i++) {
    const c = text[i];
    if (inStr) {
      if (esc) esc = false;
      else if (c === "\\") esc = true;
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') inStr = true;
    else if (c === "{") depth++;
    else if (c === "}") {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/**
 * Pull the JSON object out of model output: plain JSON, a fenced block, or
 * the first balanced object that has a `subtasks` key amid other prose.
 * @param {string} text
 * @returns {object|null}
 */
export function extractJson(text) {
  const t = String(text ?? "").trim();
  if (!t) return null;
  const tryParse = (s) => {
    try {
      const v = JSON.parse(s);
      return v && typeof v === "object" ? v : null;
    } catch {
      return null;
    }
  };
  const direct = tryParse(t);
  if (direct) return direct;
  const fence = /```[a-z]*\s*\n([\s\S]*?)\n\s*```/i.exec(t);
  if (fence) {
    const v = tryParse(fence[1].trim());
    if (v) return v;
  }
  for (let i = t.indexOf("{"); i >= 0; i = t.indexOf("{", i + 1)) {
    const end = matchBrace(t, i);
    if (end < 0) continue;
    const v = tryParse(t.slice(i, end + 1));
    if (v && !Array.isArray(v) && "subtasks" in v) return v;
  }
  return null;
}

// -------------------------------------------------------------- validation

/**
 * Validate and normalise the model's plan.
 * @param {unknown} raw parsed JSON
 * @returns {{ok:boolean, errors:string[], plan:null|{epic_title:string, rationale:string, subtasks:{title:string, acceptance:string[], est_lines:number, depends_on:number[]}[]}}}
 */
export function validatePlan(raw) {
  const errors = [];
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, errors: ["answer must be a JSON object with epic_title, rationale and subtasks"], plan: null };
  }
  if (!Array.isArray(raw.subtasks)) {
    return { ok: false, errors: ["subtasks must be an array"], plan: null };
  }
  const rationale = cleanLine(raw.rationale).slice(0, 600);
  const epicTitle = cleanLine(raw.epic_title);
  if (raw.subtasks.length === 0) {
    return { ok: true, errors, plan: { epic_title: epicTitle.slice(0, MAX_TITLE), rationale, subtasks: [] } };
  }
  if (!epicTitle) errors.push("epic_title must be a non-empty string");
  else if (epicTitle.length > MAX_TITLE) errors.push(`epic_title is ${epicTitle.length} chars, max ${MAX_TITLE}`);
  if (raw.subtasks.length > MAX_SUBTASKS) errors.push(`${raw.subtasks.length} subtasks, max ${MAX_SUBTASKS}`);

  const seen = new Set();
  const subtasks = [];
  raw.subtasks.slice(0, MAX_SUBTASKS).forEach((s, i) => {
    const at = `subtasks[${i}]`;
    if (!s || typeof s !== "object" || Array.isArray(s)) {
      errors.push(`${at} must be an object`);
      return;
    }
    const title = cleanLine(s.title);
    if (!title) errors.push(`${at}.title must be a non-empty string`);
    else if (title.length > MAX_TITLE) errors.push(`${at}.title is ${title.length} chars, max ${MAX_TITLE}`);
    else {
      const key = title.toLowerCase();
      if (seen.has(key)) errors.push(`${at}.title duplicates an earlier title: ${title.slice(0, 60)}`);
      seen.add(key);
    }
    let acceptance = [];
    if (!Array.isArray(s.acceptance)) errors.push(`${at}.acceptance must be an array of 1 to ${MAX_ACCEPTANCE} strings`);
    else {
      acceptance = s.acceptance.map(cleanBullet).filter(Boolean);
      if (acceptance.length < 1 || s.acceptance.length > MAX_ACCEPTANCE) {
        errors.push(`${at}.acceptance needs 1 to ${MAX_ACCEPTANCE} non-empty bullets`);
      } else if (acceptance.some((b) => b.length > MAX_BULLET)) {
        errors.push(`${at}.acceptance bullets must be at most ${MAX_BULLET} chars`);
      }
    }
    const est = s.est_lines;
    if (typeof est !== "number" || !Number.isFinite(est) || est < 1 || est > MAX_EST_LINES) {
      errors.push(`${at}.est_lines must be a number from 1 to ${MAX_EST_LINES}`);
    }
    let depends = [];
    if (s.depends_on !== undefined && s.depends_on !== null) {
      if (!Array.isArray(s.depends_on)) errors.push(`${at}.depends_on must be an array of earlier subtask positions`);
      else {
        depends = [...new Set(s.depends_on)];
        if (depends.some((d) => !Number.isInteger(d) || d < 0 || d >= i)) {
          errors.push(`${at}.depends_on must hold 0-based positions of EARLIER subtasks`);
        }
      }
    }
    subtasks.push({ title, acceptance, est_lines: Math.round(Number(est)), depends_on: depends.sort((a, b) => a - b) });
  });
  if (errors.length) return { ok: false, errors, plan: null };
  return { ok: true, errors, plan: { epic_title: epicTitle, rationale, subtasks } };
}

// ---------------------------------------------- checklist round trip (fanout)

/**
 * One checklist line for a subtask:
 *   - [ ] <title> -- acceptance: a; b -- est_lines: 60 -- after: 1,2
 * planFanout keeps the whole text after "- [ ] " as the child task text, and
 * parseSubtaskLine reads it back. `after` numbers are 1-based positions.
 * @param {{title:string, acceptance:string[], est_lines:number, depends_on?:number[]}} s
 * @returns {string}
 */
export function renderSubtaskLine(s) {
  let line = `- [ ] ${s.title} -- acceptance: ${s.acceptance.join("; ")} -- est_lines: ${s.est_lines}`;
  if (s.depends_on && s.depends_on.length) line += ` -- after: ${s.depends_on.map((d) => d + 1).join(",")}`;
  return line;
}

/**
 * Inverse of renderSubtaskLine, applied to the text planFanout returns.
 * A plain checklist item (no fields) gives acceptance [] and est_lines null.
 * @param {string} text
 * @returns {{title:string, acceptance:string[], est_lines:number|null, depends_on:number[]}}
 */
export function parseSubtaskLine(text) {
  const parts = String(text ?? "").split(" -- ");
  const out = { title: parts[0].trim(), acceptance: [], est_lines: null, depends_on: [] };
  for (const p of parts.slice(1)) {
    let m;
    if ((m = /^acceptance:\s*(.*)$/.exec(p))) out.acceptance = m[1].split("; ").map((x) => x.trim()).filter(Boolean);
    else if ((m = /^est_lines:\s*(\d+)\s*$/.exec(p))) out.est_lines = Number(m[1]);
    else if ((m = /^after:\s*([\d,\s]+)$/.exec(p))) {
      out.depends_on = m[1].split(",").map((x) => Number(x.trim()) - 1).filter((n) => Number.isInteger(n) && n >= 0);
    }
  }
  return out;
}

/**
 * Epic issue body: marker first, then a "## Subtasks" checklist.
 * @param {{sha:string, goalsFile?:string, rationale?:string, subtasks:object[]}} p
 * @returns {string}
 */
export function renderEpicBody({ sha, goalsFile = "GOALS.md", rationale = "", subtasks }) {
  const lines = [epicMarker(sha), "", `Planned by the factory planner from \`${cleanLine(goalsFile)}\` (version ${sha8(sha)}).`];
  if (rationale) lines.push("", rationale);
  lines.push("", "## Subtasks", ...subtasks.map(renderSubtaskLine), "");
  lines.push(
    "## Definition of done",
    "",
    "Each subtask becomes its own draft pull request: tests pass, minimal diff, no unrelated changes. Check its box (or close this issue) once the work is merged.",
    ""
  );
  return lines.join("\n");
}

// ------------------------------------------------------------------ prompt

/**
 * Markdown fence that cannot be closed from the inside.
 * @param {string} text
 * @returns {string}
 */
export function fenced(text) {
  const body = String(text ?? "");
  const longest = Math.max(0, ...(body.match(/`+/g) || []).map((r) => r.length));
  const fence = "`".repeat(Math.max(3, longest + 1));
  return `${fence}text\n${body}\n${fence}`;
}

/**
 * @returns {string} raw template text
 */
export function loadPlannerTemplate() {
  return loadPrompt("planner"); // the shipped file, or a human-approved override (factory/prompts.mjs)
}

/**
 * Build the planner prompt. Goals, issue titles and repo notes are untrusted
 * and always appear inside fences.
 * `objective` is the operator's stated objective (objectiveBrief(repoCfg)), our own config text.
 * @param {{repo:string, goals:string, goalsFile?:string, context?:string, issueTitles?:string[], retryError?:string, objective?:string}} p
 * @returns {string}
 */
export function buildPlannerPrompt({ repo, goals, goalsFile = "GOALS.md", context = "", issueTitles = [], retryError = "", objective = "" }) {
  const titles = issueTitles.slice(0, 60).map((t) => `- ${cleanLine(t).slice(0, 160)}`);
  return renderTemplate(loadPlannerTemplate(), {
    repo,
    goals_file: goalsFile,
    goals: fenced(String(goals).slice(0, MAX_GOALS_CHARS)),
    issues: fenced(titles.length ? titles.join("\n") : "(none)"),
    context: fenced(String(context).trim() || "(none)"),
    objective: String(objective).trim() || "(none)",
    max_subtasks: MAX_SUBTASKS,
    max_lines: MAX_EST_LINES,
    max_acceptance: MAX_ACCEPTANCE,
    max_title: MAX_TITLE,
    retry_note: retryError
      ? `\nYour previous answer was rejected for these reasons: ${retryError}\nFix every problem and answer again with the JSON object only.`
      : "",
  });
}

// ------------------------------------------------------------------- state

/**
 * @returns {string} <state>/factory/planner.json
 */
export function plannerStatePath() {
  return path.join(stateDir(), "factory", "planner.json");
}

/**
 * @returns {Record<string, {goalsSha?:string, epicNumber?:number|null, plannedAt?:string}>}
 */
export function readPlannerState() {
  try {
    const v = JSON.parse(fs.readFileSync(plannerStatePath(), "utf8"));
    return v && typeof v === "object" && !Array.isArray(v) ? v : {};
  } catch {
    return {};
  }
}

function writePlannerState(state) {
  const file = plannerStatePath();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2) + "\n", "utf8");
  fs.renameSync(tmp, file);
}

function saveRepoState(repo, patch, replace = false) {
  const state = readPlannerState();
  state[repo] = replace ? patch : { ...(state[repo] || {}), ...patch };
  writePlannerState(state);
  return state[repo];
}

// ----------------------------------------------------------------- helpers

function toDate(now) {
  const v = typeof now === "function" ? now() : now;
  if (v instanceof Date) return v;
  if (typeof v === "number" || typeof v === "string") return new Date(v);
  return new Date();
}

function encodePath(p) {
  return String(p).split("/").map(encodeURIComponent).join("/");
}

function isNotFound(err) {
  return /\b404\b|not found/i.test(String(err?.message ?? err));
}

async function fetchGoals(repo, goalsFile, branch, deps) {
  let res;
  try {
    res = await ghJson(["api", "-X", "GET", `repos/${repo}/contents/${encodePath(goalsFile)}?ref=${encodeURIComponent(branch)}`], { gh: deps.gh });
  } catch (err) {
    if (isNotFound(err)) return { missing: true };
    throw err;
  }
  if (!res || Array.isArray(res) || typeof res.content !== "string" || res.encoding !== "base64") {
    return { missing: true };
  }
  return { text: Buffer.from(res.content.replace(/\s+/g, ""), "base64").toString("utf8") };
}

function allowedActors(repoCfg) {
  const a = repoCfg?.allowed_actors;
  return Array.isArray(a) && a.length ? a.map((x) => String(x).toLowerCase()) : null;
}

function findOpenEpic(issues, repoCfg) {
  const actors = allowedActors(repoCfg);
  for (const i of issues) {
    const marker = parseEpicMarker(i.body);
    if (!marker) continue;
    if (actors && !actors.includes(String(i.user?.login ?? "").toLowerCase())) continue;
    return { number: i.number, marker };
  }
  return null;
}

function checklistState(body) {
  let checked = 0;
  let unchecked = 0;
  let inFence = false;
  for (const line of String(body ?? "").split(/\r?\n/)) {
    if (/^\s*(```|~~~)/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const m = /^\s*[-*+]\s+\[( |x|X)\]\s+\S/.exec(line);
    if (m) (m[1] === " " ? unchecked++ : checked++);
  }
  return { checked, unchecked };
}

async function defaultListChildren(repo, epicNumber) {
  const queue = await import("../lib/queue.mjs");
  return queue.list({ kind: "child", repo }).filter((t) => t.source?.number === epicNumber);
}

/**
 * Are all subtasks of a closed epic done? True when every checklist box is
 * ticked, or when child tasks exist for the epic and every one finished
 * without failing or being rejected. An epic closed as "not planned" is never
 * done.
 * @param {{body?:string, state_reason?:string}} issue
 * @param {{status?:string, result?:{outcome?:string}}[]} children
 * @returns {boolean}
 */
export function subtasksDone(issue, children = []) {
  if (issue?.state_reason === "not_planned") return false;
  const { checked, unchecked } = checklistState(issue?.body);
  if (checked > 0 && unchecked === 0) return true;
  if (!children.length) return false;
  return children.every((t) => t.status === "done" && !["failed", "rejected"].includes(t.result?.outcome));
}

async function loadDefaults(deps) {
  const ledger = deps.ledger ?? (await import("../lib/ledger.mjs"));
  const guard = await import("../lib/guard.mjs");
  const knowledge = deps.knowledge ?? (await import("../knowledge/store.mjs"));
  const runClaude = deps.runClaude ?? (await (await import("../llm/index.mjs")).defaultRunner());
  return {
    appendEvent: ledger.appendEvent,
    quotaPaused: deps.quotaPaused ?? guard.quotaPaused,
    setQuotaPause: deps.setQuotaPause ?? guard.setQuotaPause,
    getContext: knowledge.getContext,
    runClaude,
  };
}

function out(status, notes, extra = {}) {
  return { epic_number: null, status, notes, ...extra };
}

// ----------------------------------------------------------------- planGoals

/**
 * Plan a repo's goals into one epic issue. See the file header for the
 * idempotency rules. Never throws for expected conditions; unexpected gh
 * errors while reading state are returned in `notes`.
 * @param {{repo:string, repoCfg:object, deps:object}} args
 * @returns {Promise<{epic_number:number|null, status:string, notes:string, existing_epic_number?:number}>}
 */
export async function planGoals({ repo, repoCfg = {}, deps = {} }) {
  const d = await loadDefaults(deps);
  const now = toDate(deps.now);
  const goalsFile = repoCfg.goals_file ?? "GOALS.md";
  const branch = repoCfg.default_branch ?? "main";
  const event = (type, extra = {}) => d.appendEvent({ type, repo, ...extra });

  if (d.quotaPaused().paused) return out("skipped", "quota_paused");

  let goals;
  try {
    goals = await fetchGoals(repo, goalsFile, branch, deps);
  } catch (err) {
    return out("error", `goals_fetch_failed: ${String(err.message ?? err).slice(0, 300)}`);
  }
  if (goals.missing) return out("skipped", `no_goals_file: ${goalsFile}`);
  if (!goals.text.trim()) return out("skipped", "empty_goals_file");
  const sha = goalsHash(goals.text);

  let issues;
  try {
    issues = await listIssues(repo, { state: "open" }, { gh: deps.gh });
  } catch (err) {
    return out("error", `issue_list_failed: ${String(err.message ?? err).slice(0, 300)}`);
  }

  // (1) one open epic per repo, found by marker so lost state heals itself.
  const open = findOpenEpic(issues, repoCfg);
  const prior = readPlannerState()[repo];
  if (open) {
    if (!prior?.epicNumber && open.marker === sha8(sha)) {
      saveRepoState(repo, { goalsSha: sha, epicNumber: open.number, plannedAt: now.toISOString() });
    }
    return out("skipped", open.marker === sha8(sha) ? "epic_open" : "epic_open_goals_changed", { existing_epic_number: open.number });
  }

  // (2) goals unchanged since the last plan: never plan the same goals again.
  if (prior?.goalsSha === sha) {
    if (prior.epicNumber) {
      let epic = null;
      try {
        epic = await getIssue(repo, prior.epicNumber, { gh: deps.gh });
      } catch {
        return out("skipped", "goals_unchanged");
      }
      if (epic && epic.state === "open") return out("skipped", "epic_open", { existing_epic_number: prior.epicNumber });
      const children = await Promise.resolve()
        .then(() => (deps.listChildren ?? defaultListChildren)(repo, prior.epicNumber))
        .catch(() => []);
      if (subtasksDone(epic, children)) {
        if (prior.completeSha !== sha) {
          event("goals_complete", { epic_number: prior.epicNumber, goals_sha: sha8(sha) });
          saveRepoState(repo, { completeSha: sha, completeAt: now.toISOString() });
        }
        return out("complete", "goals_complete: epic closed and all subtasks done, waiting for GOALS.md to change");
      }
      return out("skipped", "epic_closed_incomplete: goals unchanged, edit GOALS.md to plan again");
    }
    return out("skipped", prior.completeSha === sha ? "goals_complete" : "goals_unchanged");
  }

  // (3) backoff after a failed plan for these exact goals.
  const backoff = deps.errorBackoffMs ?? DEFAULT_ERROR_BACKOFF_MS;
  if (prior?.lastError?.goalsSha === sha && now.getTime() - Date.parse(prior.lastError.at) < backoff) {
    return out("skipped", "backoff_after_error");
  }

  // (4) capacity: open agent PRs.
  const cap = deps.factoryCfg?.max_open_agent_prs_per_repo ?? 2;
  const prefixes = repoCfg.reviewer?.branch_prefixes ?? ["claude/"];
  let pulls;
  try {
    pulls = await listPulls(repo, { state: "open" }, { gh: deps.gh });
  } catch (err) {
    return out("error", `pull_list_failed: ${String(err.message ?? err).slice(0, 300)}`);
  }
  const openAgentPrs = pulls.filter((p) => prefixes.some((x) => String(p.head?.ref ?? "").startsWith(x))).length;
  if (openAgentPrs >= cap) return out("skipped", `open_agent_prs_at_cap: ${openAgentPrs} >= ${cap}`);

  if (typeof deps.makeWorktree !== "function") return out("error", "no makeWorktree dependency provided");

  // (5) ask the model, validate, retry once with the error.
  const context = String((await d.getContext(repo, { spec: { title: "plan goals", body: goals.text.slice(0, 2000) } }, { maxChars: 4000 })) ?? "");
  const issueTitles = issues.map((i) => i.title);
  let cost = 0;
  let plan = null;
  let lastError = "";
  const wt = await deps.makeWorktree(repo, { ref: branch });
  try {
    for (let attempt = 0; attempt < 2 && !plan; attempt++) {
      const run = await d.runClaude(
        {
          role: "plan",
          cwd: wt.dir,
          prompt: buildPlannerPrompt({ repo, goals: goals.text, goalsFile, context, issueTitles, retryError: attempt ? lastError : "", objective: objectiveBrief(repoCfg) }),
          maxTurns: 10,
          timeoutMs: 10 * 60 * 1000,
          allowedTools: PLANNER_TOOLS,
          disallowedTools: PLANNER_DISALLOWED,
        },
        deps.claudeDeps
      );
      cost += run.costUsd || 0;
      if (run.quota) {
        d.setQuotaPause(deps.quotaPauseHours || 6, { resetAt: run.quotaResetAt });
        return out("skipped", "quota_hit_while_planning", { cost_usd: cost });
      }
      if (!run.ok) {
        lastError = "the claude run failed";
        continue;
      }
      const json = extractJson(run.text);
      if (!json) {
        lastError = "the answer was not a JSON object; reply with the JSON object only";
        continue;
      }
      const v = validatePlan(json);
      if (v.ok) plan = v.plan;
      else lastError = v.errors.slice(0, 8).join("; ");
    }
  } finally {
    try {
      if (wt.cleanup) await wt.cleanup();
    } catch {
      // best effort
    }
  }

  if (!plan) {
    event("planner_error", { goals_sha: sha8(sha), error: lastError.slice(0, 500), cost_usd: cost });
    saveRepoState(repo, { lastError: { goalsSha: sha, at: now.toISOString() } });
    return out("error", `planner_error: ${lastError.slice(0, 300)}`, { cost_usd: cost });
  }

  if (plan.subtasks.length === 0) {
    event("goals_complete", { goals_sha: sha8(sha), epic_number: null, reason: "no_work_needed", cost_usd: cost });
    saveRepoState(repo, { goalsSha: sha, epicNumber: null, plannedAt: now.toISOString(), completeSha: sha, completeAt: now.toISOString() }, true);
    return out("complete", "goals_complete: the planner found nothing left to do", { cost_usd: cost });
  }

  // (6) create the epic through REST.
  const labels = [...new Set([repoCfg.label ?? "claude-agent", ...EPIC_LABELS])];
  let created;
  try {
    created = await ghJson(["api", "-X", "POST", `repos/${repo}/issues`, "--input", "-"], { gh: deps.gh }, {
      input: JSON.stringify({
        title: plan.epic_title,
        body: renderEpicBody({ sha, goalsFile, rationale: plan.rationale, subtasks: plan.subtasks }),
        labels,
      }),
    });
  } catch (err) {
    const msg = String(err.message ?? err).slice(0, 300);
    event("planner_error", { goals_sha: sha8(sha), error: `epic_create_failed: ${msg}`, cost_usd: cost });
    return out("error", `epic_create_failed: ${msg}`, { cost_usd: cost });
  }
  saveRepoState(repo, { goalsSha: sha, epicNumber: created.number, plannedAt: now.toISOString() }, true);
  event("epic_created", { epic_number: created.number, goals_sha: sha8(sha), subtasks: plan.subtasks.length, cost_usd: cost });
  return { epic_number: created.number, status: "planned", notes: `epic #${created.number} with ${plan.subtasks.length} subtask(s)`, cost_usd: cost };
}

/**
 * What fanout will see for an epic body (convenience for tests and docs).
 * @param {string} body
 * @returns {{title:string, acceptance:string[], est_lines:number|null, depends_on:number[]}[]}
 */
export function subtasksFromEpicBody(body) {
  return planFanout({ spec: { body } }).map((p) => parseSubtaskLine(p.text));
}
