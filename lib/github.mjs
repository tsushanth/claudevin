// GitHub access through the `gh` CLI, REST only (`gh api`).
// Every function takes deps = { gh } so tests never touch the network.
import { run, MAX_OUTPUT } from "./exec.mjs";

/**
 * Default gh runner: spawns the real `gh` with the normal environment
 * (gh needs its own auth). Output is never logged here.
 * @param {string[]} args
 * @param {{input?:string}} [opts]
 * @returns {Promise<{code:number, stdout:string, stderr:string}>}
 */
export function defaultGh(args, { input } = {}) {
  return run("gh", args, { input, env: process.env, timeoutMs: 120_000 });
}

const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const LOGIN_RE = /^[A-Za-z0-9][A-Za-z0-9-]*(\[bot\])?$/;

function checkRepo(repo) {
  if (!REPO_RE.test(String(repo))) throw new Error(`invalid repo: ${JSON.stringify(repo)}`);
  return repo;
}
function checkNum(n) {
  if (!Number.isInteger(Number(n)) || Number(n) <= 0) throw new Error(`invalid number: ${JSON.stringify(n)}`);
  return Number(n);
}
function runner(deps) {
  return (deps && deps.gh) || defaultGh;
}

/**
 * Split concatenated JSON values (what `gh api --paginate` prints) into a list.
 * @param {string} text
 * @returns {any[]}
 */
function parseJsonStream(text) {
  const values = [];
  let depth = 0;
  let start = -1;
  let inStr = false;
  let esc = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inStr) {
      if (esc) esc = false;
      else if (c === "\\") esc = true;
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') inStr = true;
    else if (c === "[" || c === "{") {
      if (depth === 0) start = i;
      depth++;
    } else if (c === "]" || c === "}") {
      depth--;
      if (depth === 0 && start >= 0) {
        values.push(JSON.parse(text.slice(start, i + 1)));
        start = -1;
      }
    }
  }
  return values;
}

/**
 * Run gh and parse stdout as JSON. Paginated output (several arrays back to
 * back) is flattened into one array. Throws with stderr on non-zero exit.
 * @param {string[]} args
 * @param {{gh?:Function}} [deps]
 * @param {{input?:string}} [opts]
 * @returns {Promise<any>}
 */
export async function ghJson(args, deps, opts = {}) {
  const res = await runner(deps)(args, opts);
  if (!res || res.code !== 0) {
    const msg = (res && (res.stderr || res.stdout) || "no output").toString().trim().slice(0, 2000);
    throw new Error(`gh ${args.slice(0, 3).join(" ")} failed (code ${res ? res.code : "?"}): ${msg}`);
  }
  if (res.stdoutTruncated) {
    throw new Error(`gh output exceeded ${Math.round(MAX_OUTPUT / 1024 / 1024)} MB (truncated): ${args.slice(0, 4).join(" ").slice(0, 300)}`);
  }
  const text = (res.stdout || "").trim();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    let vals;
    try {
      vals = parseJsonStream(text);
    } catch (err) {
      throw new Error(`gh returned invalid JSON: ${err.message}`);
    }
    if (!vals.length) throw new Error("gh returned invalid JSON");
    if (vals.length === 1) return vals[0];
    return vals.every(Array.isArray) ? vals.flat() : vals;
  }
}

function qs(params) {
  const parts = [];
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && v !== "") parts.push(`${k}=${encodeURIComponent(v)}`);
  }
  return parts.length ? "?" + parts.join("&") : "";
}

async function getList(path, params, deps) {
  const out = await ghJson(["api", "-X", "GET", path + qs({ per_page: 100, ...params }), "--paginate"], deps);
  return Array.isArray(out) ? out : out ? [out] : [];
}

async function post(path, body, deps) {
  return ghJson(["api", "-X", "POST", path, "--input", "-"], deps, { input: JSON.stringify(body) });
}

/**
 * Issues only (pull requests are filtered out of the issues endpoint).
 * @param {string} repo
 * @param {{label?:string, state?:string, since?:string}} [opts]
 * @param {object} [deps]
 */
export async function listIssues(repo, { label, state = "open", since } = {}, deps) {
  checkRepo(repo);
  const items = await getList(`repos/${repo}/issues`, { state, labels: label, since }, deps);
  return items.filter((i) => !i.pull_request);
}

export async function listIssueComments(repo, number, deps) {
  checkRepo(repo);
  return getList(`repos/${repo}/issues/${checkNum(number)}/comments`, {}, deps);
}

export async function getIssue(repo, number, deps) {
  checkRepo(repo);
  return ghJson(["api", "-X", "GET", `repos/${repo}/issues/${checkNum(number)}`], deps);
}

export async function listPulls(repo, { state = "open" } = {}, deps) {
  checkRepo(repo);
  return getList(`repos/${repo}/pulls`, { state }, deps);
}

const PAGE_SIZE = 100;
const DEFAULT_MAX_PAGES = 10;

/** One page of a list endpoint, fetched without --paginate so a long history is never read in full. */
async function getPage(path, params, page, deps) {
  const out = await ghJson(["api", "-X", "GET", path + qs({ ...params, per_page: PAGE_SIZE, page })], deps);
  return Array.isArray(out) ? out : [];
}

/**
 * Closed pull requests updated at or after `since`, newest update first. Pages by hand and stops at the first short
 * page, at the first page whose last item was updated before `since`, or after `maxPages` pages. Every PR closed or
 * merged since `since` was updated since then too, so this covers them without reading the repo's whole history.
 * @param {string} repo
 * @param {{since:number|string|Date, maxPages?:number}} opts
 * @param {object} [deps]
 * @returns {Promise<object[]>}
 */
export async function listClosedPullsSince(repo, { since, maxPages = DEFAULT_MAX_PAGES } = {}, deps) {
  checkRepo(repo);
  const sinceMs = since instanceof Date ? since.getTime() : typeof since === "number" ? since : Date.parse(since || "");
  if (!Number.isFinite(sinceMs)) throw new Error(`invalid since: ${JSON.stringify(since)}`);
  const recent = (pr) => {
    const t = Date.parse(pr?.updated_at || "");
    return !Number.isFinite(t) || t >= sinceMs;
  };
  const out = [];
  for (let page = 1; page <= maxPages; page++) {
    const items = await getPage(`repos/${repo}/pulls`, { state: "closed", sort: "updated", direction: "desc" }, page, deps);
    out.push(...items.filter(recent));
    if (items.length < PAGE_SIZE || !recent(items.at(-1))) break;
  }
  return out;
}

/**
 * Closed pull requests carrying `label`, found through the issues endpoint (which filters by label server-side, so
 * no history scan), then each fetched with getPull for merged_at, head and body. `keep(issue)` filters the issue
 * entries before any getPull; `limit` caps the getPull calls. Pages are bounded by `maxPages`.
 * @param {string} repo
 * @param {string} label
 * @param {{maxPages?:number, keep?:(issue:object)=>boolean, limit?:number}} [opts]
 * @param {object} [deps]
 * @returns {Promise<object[]>}
 */
export async function listClosedLabelledPulls(repo, label, { maxPages = DEFAULT_MAX_PAGES, keep = () => true, limit = Infinity } = {}, deps) {
  checkRepo(repo);
  if (!label) throw new Error("label is required");
  const entries = [];
  for (let page = 1; page <= maxPages; page++) {
    const items = await getPage(`repos/${repo}/issues`, { state: "closed", labels: label }, page, deps);
    entries.push(...items.filter((i) => i && i.pull_request));
    if (items.length < PAGE_SIZE) break;
  }
  const out = [];
  for (const issue of entries) {
    if (out.length >= limit) break;
    if (!keep(issue)) continue;
    const pr = await getPull(repo, issue.number, deps);
    if (pr) out.push(pr);
  }
  return out;
}

export async function getPull(repo, number, deps) {
  checkRepo(repo);
  return ghJson(["api", "-X", "GET", `repos/${repo}/pulls/${checkNum(number)}`], deps);
}

export async function getPullFiles(repo, number, deps) {
  checkRepo(repo);
  return getList(`repos/${repo}/pulls/${checkNum(number)}/files`, {}, deps);
}

/**
 * Unified diff text of a pull request.
 * @returns {Promise<string>}
 */
export async function getPullDiff(repo, number, deps) {
  checkRepo(repo);
  const args = ["api", "-X", "GET", "-H", "Accept: application/vnd.github.diff", `repos/${repo}/pulls/${checkNum(number)}`];
  const res = await runner(deps)(args, {});
  if (!res || res.code !== 0) {
    throw new Error(`gh api pulls diff failed (code ${res ? res.code : "?"}): ${String(res?.stderr || "").trim().slice(0, 2000)}`);
  }
  return res.stdout || "";
}

/**
 * Open a DRAFT pull request. Always draft; there is no way to ask otherwise.
 * @returns {Promise<{number:number, html_url:string}>}
 */
export async function createDraftPull(repo, { title, head, base, body }, deps) {
  checkRepo(repo);
  if (!title || !head || !base) throw new Error("createDraftPull needs title, head and base");
  const pr = await post(`repos/${repo}/pulls`, { title, head, base, body: body || "", draft: true }, deps);
  return { number: pr.number, html_url: pr.html_url };
}

export async function commentIssue(repo, number, body, deps) {
  checkRepo(repo);
  return post(`repos/${repo}/issues/${checkNum(number)}/comments`, { body }, deps);
}

/**
 * Post a review. Only event COMMENT is allowed: the agent never approves or
 * requests changes.
 */
export async function createReview(repo, number, { body, event = "COMMENT" }, deps) {
  checkRepo(repo);
  if (event !== "COMMENT") throw new Error("createReview: only event COMMENT is allowed");
  return post(`repos/${repo}/pulls/${checkNum(number)}/reviews`, { body, event }, deps);
}

export async function listReviews(repo, number, deps) {
  checkRepo(repo);
  return getList(`repos/${repo}/pulls/${checkNum(number)}/reviews`, {}, deps);
}

export async function addLabel(repo, number, label, deps) {
  checkRepo(repo);
  return post(`repos/${repo}/issues/${checkNum(number)}/labels`, { labels: [label] }, deps);
}

export async function getRepo(repo, deps) {
  checkRepo(repo);
  return ghJson(["api", "-X", "GET", `repos/${repo}`], deps);
}

/**
 * Collaborator permission of a user on a repo ({permission, ...}).
 */
export async function getUserPermission(repo, login, deps) {
  checkRepo(repo);
  if (!LOGIN_RE.test(String(login))) throw new Error(`invalid login: ${JSON.stringify(login)}`);
  return ghJson(["api", "-X", "GET", `repos/${repo}/collaborators/${login}/permission`], deps);
}

/**
 * Create an issue (JSON body, so titles and bodies need no shell or form escaping).
 * @returns {Promise<{number:number, html_url:string, created_at?:string}>}
 */
export async function createIssue(repo, { title, body, labels = [] }, deps) {
  checkRepo(repo);
  if (!title) throw new Error("createIssue needs a title");
  return post(`repos/${repo}/issues`, { title, body: body || "", labels }, deps);
}

/**
 * Patch an issue: state ("open"|"closed"), state_reason, title, body, labels.
 */
export async function updateIssue(repo, number, patch, deps) {
  checkRepo(repo);
  return ghJson(["api", "-X", "PATCH", `repos/${repo}/issues/${checkNum(number)}`, "--input", "-"], deps, { input: JSON.stringify(patch) });
}

/** Remove one label from an issue or pull request. A label that is not there is not an error. */
export async function removeLabel(repo, number, label, deps) {
  checkRepo(repo);
  const res = await runner(deps)(["api", "-X", "DELETE", `repos/${repo}/issues/${checkNum(number)}/labels/${encodeURIComponent(String(label))}`], {});
  if (!res || (res.code !== 0 && !/404|not found/i.test(String(res.stderr || res.stdout)))) {
    throw new Error(`gh api remove label failed (code ${res ? res.code : "?"}): ${String(res?.stderr || "").trim().slice(0, 300)}`);
  }
}

/** Create a label; an existing one is fine. */
export async function ensureLabel(repo, { name, color = "ededed", description = "" }, deps) {
  checkRepo(repo);
  const res = await runner(deps)(["api", "-X", "POST", `repos/${repo}/labels`, "-f", `name=${name}`, "-f", `color=${color}`, "-f", `description=${description}`], {});
  return Boolean(res && res.code === 0);
}

/**
 * Delete a branch of the repo. Returns true when it was deleted, false when it was already gone (404/422). The name must
 * be a plain branch name (letters, digits, . _ - /), never the default branch: callers only pass agent branches.
 */
export async function deleteBranch(repo, branch, deps) {
  checkRepo(repo);
  const b = String(branch || "");
  if (!/^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/.test(b) || b.includes("..")) throw new Error(`invalid branch: ${JSON.stringify(branch)}`);
  const res = await runner(deps)(["api", "-X", "DELETE", `repos/${repo}/git/refs/heads/${b}`], {});
  if (res && res.code === 0) return true;
  if (res && /404|422|not found|Reference does not exist/i.test(String(res.stderr || res.stdout))) return false;
  throw new Error(`gh api delete branch failed (code ${res ? res.code : "?"}): ${String(res?.stderr || "").trim().slice(0, 300)}`);
}
