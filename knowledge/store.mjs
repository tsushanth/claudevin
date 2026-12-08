// Knowledge store: lessons and wiki files under <stateDir>/knowledge/<repoSlug>/.
// Layout:
//   lessons/<id>.md   simple frontmatter (id, created, source_pr, tags) + one short lesson line
//   wiki.md           generated repo notes (see wiki.mjs)
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { stateDir, repoSlug } from "../lib/paths.mjs";
import { loadPlaybook } from "./playbooks.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const PROMPT_DIR = path.join(HERE, "prompts");
export const WIKI_SUMMARY_CHARS = 2500;
export const DEFAULT_MAX_CHARS = 6000;
export const DEFAULT_MAX_LESSONS = 60;

const STOPWORDS = new Set(
  (
    "about above after again also another because been before being below between both but " +
    "could does doing down during each either else even every from further have having here " +
    "into itself just like make many more most much must need never only other over same " +
    "should since some such than that their them then there these they this those through " +
    "under until upon very want well were what when where which while will with without " +
    "would your you the and for are not can use used using add added fix fixed"
  ).split(/\s+/)
);

/**
 * Directory that holds a repo's knowledge files.
 * @param {string} repo "owner/name"
 * @param {{knowledgeRoot?: string}} [opts] override of <stateDir>/knowledge (tests)
 * @returns {string}
 */
export function repoKnowledgeDir(repo, opts = {}) {
  const root = opts.knowledgeRoot || path.join(stateDir(), "knowledge");
  return path.join(root, repoSlug(repo));
}

/**
 * Write a file atomically (temp file in the same directory, then rename).
 * @param {string} file
 * @param {string} content
 */
export function atomicWrite(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  fs.writeFileSync(tmp, content, "utf8");
  fs.renameSync(tmp, file);
}

/**
 * Lowercase alphanumeric form used for dedupe.
 * @param {string} text
 * @returns {string}
 */
export function normalizeText(text) {
  return String(text || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

/**
 * Keyword tokens: lowercase, length >= 4, stopwords removed.
 * @param {string} text
 * @returns {Set<string>}
 */
export function tokenize(text) {
  const out = new Set();
  for (const t of String(text || "").toLowerCase().split(/[^a-z0-9]+/)) {
    if (t.length >= 4 && !STOPWORDS.has(t)) out.add(t);
  }
  return out;
}

function cleanTags(tags) {
  const list = Array.isArray(tags) ? tags : String(tags || "").split(",");
  const out = [];
  for (const t of list) {
    const c = String(t).toLowerCase().trim().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "");
    if (c && !out.includes(c)) out.push(c);
  }
  return out.slice(0, 8);
}

function oneLine(text) {
  return String(text || "").replace(/\s+/g, " ").trim();
}

function serializeLesson(l) {
  return (
    "---\n" +
    `id: ${l.id}\n` +
    `created: ${l.created}\n` +
    `source_pr: ${l.source_pr ?? ""}\n` +
    `tags: ${l.tags.join(", ")}\n` +
    "---\n" +
    `${l.text}\n`
  );
}

/**
 * Parse one lesson file. Returns null when it is not a valid lesson file.
 * @param {string} raw
 * @returns {{id:string, created:string, source_pr:number|null, tags:string[], text:string}|null}
 */
export function parseLessonFile(raw) {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(String(raw));
  if (!m) return null;
  const fm = {};
  for (const line of m[1].split(/\r?\n/)) {
    const i = line.indexOf(":");
    if (i > 0) fm[line.slice(0, i).trim()] = line.slice(i + 1).trim();
  }
  const text = oneLine(m[2]);
  if (!fm.id || !text) return null;
  const pr = Number.parseInt(fm.source_pr, 10);
  return {
    id: fm.id,
    created: fm.created || "",
    source_pr: Number.isFinite(pr) ? pr : null,
    tags: cleanTags(fm.tags),
    text,
  };
}

/**
 * List stored lessons, oldest first (created, then id).
 * @param {string} repo
 * @param {{knowledgeRoot?: string}} [opts]
 * @returns {Array<{id:string, created:string, source_pr:number|null, tags:string[], text:string}>}
 */
export function listLessons(repo, opts = {}) {
  const dir = path.join(repoKnowledgeDir(repo, opts), "lessons");
  let names = [];
  try {
    names = fs.readdirSync(dir).filter((n) => n.endsWith(".md"));
  } catch {
    return [];
  }
  const out = [];
  for (const n of names) {
    try {
      const l = parseLessonFile(fs.readFileSync(path.join(dir, n), "utf8"));
      if (l) out.push(l);
    } catch {
      // skip unreadable file
    }
  }
  out.sort((a, b) => (a.created < b.created ? -1 : a.created > b.created ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return out;
}

/**
 * Store a lesson. A lesson with identical normalized text returns the existing id.
 * @param {string} repo
 * @param {{text:string, source_pr?:number|null, tags?:string[]|string, created?:string}} lesson
 * @param {{knowledgeRoot?: string, now?: Date}} [opts]
 * @returns {string} lesson id
 */
export function addLesson(repo, lesson, opts = {}) {
  const text = oneLine(lesson && lesson.text);
  if (!text) throw new Error("addLesson: empty text");
  const norm = normalizeText(text);
  const existing = listLessons(repo, opts).find((l) => normalizeText(l.text) === norm);
  if (existing) return existing.id;
  const now = opts.now || new Date();
  const created = lesson.created || now.toISOString();
  const stamp = created.replace(/[-:]/g, "").replace(/\.\d+Z?$/, "").replace(/Z$/, "");
  const hash = crypto.createHash("sha1").update(norm).digest("hex").slice(0, 6);
  const id = `l_${stamp}_${hash}`;
  const pr = Number.parseInt(lesson.source_pr, 10);
  const rec = {
    id,
    created,
    source_pr: Number.isFinite(pr) ? pr : null,
    tags: cleanTags(lesson.tags),
    text,
  };
  atomicWrite(path.join(repoKnowledgeDir(repo, opts), "lessons", `${id}.md`), serializeLesson(rec));
  return id;
}

/**
 * Dedupe by normalized text and cap the lesson count. Lessons tagged "pinned" are never dropped.
 * Among duplicates the pinned one is kept, else the oldest. Over the cap, the oldest unpinned go first.
 * @param {string} repo
 * @param {{maxLessons?: number}} [limits]
 * @param {{knowledgeRoot?: string}} [opts]
 * @returns {{kept:number, removed:string[]}}
 */
export function prune(repo, limits = {}, opts = {}) {
  const maxLessons = Number.isInteger(limits.maxLessons) ? limits.maxLessons : DEFAULT_MAX_LESSONS;
  const dir = path.join(repoKnowledgeDir(repo, opts), "lessons");
  const lessons = listLessons(repo, opts);
  const removed = [];
  const drop = (l) => {
    try {
      fs.rmSync(path.join(dir, `${l.id}.md`), { force: true });
    } catch {
      // ignore
    }
    removed.push(l.id);
  };
  const isPinned = (l) => l.tags.includes("pinned");

  const byNorm = new Map();
  for (const l of lessons) {
    const k = normalizeText(l.text);
    if (!byNorm.has(k)) byNorm.set(k, []);
    byNorm.get(k).push(l);
  }
  let survivors = [];
  for (const group of byNorm.values()) {
    const keep = group.find(isPinned) || group[0];
    for (const l of group) if (l !== keep) drop(l);
    survivors.push(keep);
  }
  survivors.sort((a, b) => (a.created < b.created ? -1 : a.created > b.created ? 1 : a.id < b.id ? -1 : 1));
  let excess = survivors.length - Math.max(0, maxLessons);
  if (excess > 0) {
    const next = [];
    for (const l of survivors) {
      if (excess > 0 && !isPinned(l)) {
        drop(l);
        excess -= 1;
      } else {
        next.push(l);
      }
    }
    survivors = next;
  }
  return { kept: survivors.length, removed };
}

/**
 * Read the wiki file, or null.
 * @param {string} repo
 * @param {{knowledgeRoot?: string}} [opts]
 * @returns {string|null}
 */
export function readWiki(repo, opts = {}) {
  try {
    const t = fs.readFileSync(path.join(repoKnowledgeDir(repo, opts), "wiki.md"), "utf8");
    return t.trim() ? t : null;
  } catch {
    return null;
  }
}

/**
 * Write the wiki file atomically.
 * @param {string} repo
 * @param {string} markdown
 * @param {{knowledgeRoot?: string}} [opts]
 * @returns {string} file path
 */
export function writeWiki(repo, markdown, opts = {}) {
  const file = path.join(repoKnowledgeDir(repo, opts), "wiki.md");
  atomicWrite(file, markdown);
  return file;
}

function cutAtBoundary(text, max) {
  if (text.length <= max) return text;
  const slice = text.slice(0, max);
  const nl = slice.lastIndexOf("\n");
  const cut = nl > max * 0.5 ? slice.slice(0, nl) : slice;
  return `${cut.trimEnd()}\n...`;
}

function scoreLesson(lesson, taskTokens) {
  const lt = tokenize(`${lesson.text} ${lesson.tags.join(" ")}`);
  let n = 0;
  for (const t of lt) if (taskTokens.has(t)) n += 1;
  return n;
}

/**
 * Build the knowledge context for a task, bounded by maxChars.
 * Contains the wiki summary (if a wiki exists) and the most relevant lessons. '' when nothing exists.
 * The always-on rules live in prompts/guardrails.md and are injected by the worker separately.
 * @param {string} repo
 * @param {{spec?: {title?: string, body?: string}}} task
 * @param {{maxChars?: number, knowledgeRoot?: string}} [opts]
 * @returns {string}
 */
export function getContext(repo, task, opts = {}) {
  const maxChars = Number.isInteger(opts.maxChars) && opts.maxChars > 0 ? opts.maxChars : DEFAULT_MAX_CHARS;
  const spec = (task && task.spec) || {};
  const taskTokens = tokenize(`${spec.title || ""} ${spec.body || ""}`);

  const wiki = readWiki(repo, opts);
  const lessons = listLessons(repo, opts);
  if (!wiki && lessons.length === 0) return "";

  const parts = [];
  let used = 0;

  if (wiki) {
    const h = "## Repo notes\n\n";
    const budget = Math.min(WIKI_SUMMARY_CHARS, Math.floor(maxChars * 0.5)) - h.length;
    if (budget > 80) {
      const body = cutAtBoundary(wiki.trim(), budget);
      parts.push(`${h}${body}\n`);
      used += parts[0].length + 1;
    }
  }

  const scored = lessons.map((l) => ({ l, score: scoreLesson(l, taskTokens), pinned: l.tags.includes("pinned") }));
  let picks = scored.filter((s) => s.score > 0 || s.pinned);
  if (picks.length === 0) picks = scored.slice(-3);
  picks.sort(
    (a, b) =>
      Number(b.pinned) - Number(a.pinned) ||
      b.score - a.score ||
      (a.l.created < b.l.created ? 1 : a.l.created > b.l.created ? -1 : 0) ||
      (a.l.id < b.l.id ? -1 : 1)
  );

  const heading = "## Lessons from earlier agent PRs\n\n";
  const lines = [];
  let lessonLen = heading.length;
  for (const { l } of picks) {
    const line = `- ${l.text}\n`;
    if (used + lessonLen + line.length + 1 > maxChars) continue;
    lines.push(line);
    lessonLen += line.length;
  }
  if (lines.length) parts.push(`${heading}${lines.join("")}`);

  const out = parts.join("\n");
  return out.length > maxChars ? out.slice(0, maxChars) : out;
}

/**
 * Read a prompt template from knowledge/prompts.
 * @param {string} name file name without extension, e.g. "review"
 * @returns {string}
 */
export function loadPrompt(name) {
  return fs.readFileSync(path.join(PROMPT_DIR, `${name}.md`), "utf8");
}

/**
 * Fill {{name}} placeholders in a single pass (values are never re-expanded).
 * @param {string} template
 * @param {Record<string,string|number>} vars
 * @returns {string}
 */
export function renderTemplate(template, vars) {
  return template.replace(/\{\{\s*([a-z_]+)\s*\}\}/g, (m, k) => (k in vars ? String(vars[k]) : ""));
}

/**
 * Wrap untrusted text in a labelled block that cannot be closed from the inside.
 * @param {string} label
 * @param {string} text
 * @returns {string}
 */
export function untrustedBlock(label, text) {
  const safe = String(text || "").replace(/<\/?untrusted[-_]/gi, "<untrusted-");
  return `<untrusted_${label}>\n${safe}\n</untrusted_${label}>`;
}

/**
 * Text of prompts/guardrails.md (the worker injects it into every run).
 * @returns {string}
 */
export function loadGuardrails() {
  return loadPrompt("guardrails").trim();
}

/**
 * Build the worker prompt for an implementation task from prompts/task.md.
 * @param {{spec?: {title?: string, body?: string}}} task
 * When spec.playbook names an owner playbook, a "## Playbook" section follows
 * the context; a missing or invalid one leaves the prompt unchanged and pushes
 * a note onto parts.notes.
 * @param {{context?: string, notes?: string[], playbookDir?: string}} [parts]
 * @returns {string}
 */
export function buildTaskPrompt(task, parts = {}) {
  const spec = (task && task.spec) || {};
  let context = parts.context ? `\n${parts.context.trim()}\n` : "";
  if (spec.playbook) {
    const pb = loadPlaybook(spec.playbook, parts.playbookDir);
    if (pb.text) context += `\n## Playbook\n\n${pb.text}\n`;
    else if (Array.isArray(parts.notes)) parts.notes.push(pb.note);
  }
  return renderTemplate(loadPrompt("task"), {
    title: spec.title || "",
    body: spec.body || "(no description)",
    context,
    guardrails: loadGuardrails(),
  });
}
