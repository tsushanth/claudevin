// What to check after a deploy (docs/LIFECYCLE.md "After merge: deploy checks"). Deploys of merged PRs are manual and
// carry many PRs at once, so whoever deploys must know which merged changes nobody has exercised yet. The tag keeper
// decides that once per merged PR and, when a check is needed, labels the PR `cv:check-after-deploy` and posts one
// comment saying what to try, why, and what test evidence there is. `agentctl deploy-notes` lists what rides the next
// deploy, `agentctl checked` records the result of a hands-on check. No model call: everything is read from the PR.
import { markBillingBlocked, ghGetter } from "./billing-checks.mjs";
import * as realGithub from "./github.mjs";
import { tagFor, TAG_STYLE } from "./pr-state.mjs";
import { parseOwnerDecision } from "./owner-decision.mjs";
import { extractBlockingFindings } from "../router/autofix.mjs";
import { classifyRisk, classifyChange, parseReviewBody, pickVerification, normalizeChecks, REVIEW_MARKER } from "../factory/policy.mjs";

export const DEPLOY_CHECK_MARKER = "<!-- claudevin:deploy-check -->";
export const CHECKED_MARKER_PREFIX = "<!-- claudevin:deploy-checked";
export const REGRESSION_MARKER_PREFIX = "<!-- claudevin:regression";
export const CHECK_TAGS = { needed: "check-after-deploy", passed: "checked", failed: "check-failed" };
export const CHECK_RESULTS = ["pass", "fail"];
/** Labels the regression issue gets besides the repo's intake label. */
export const REGRESSION_LABELS = ["bug"];

const MAX_STEPS = 3;
const MAX_STEP_CHARS = 500;
const MAX_FINDINGS = 5;
const MAX_FINDING_CHARS = 300;
const MAX_NOTE = 500;

const labelName = (l) => String(typeof l === "string" ? l : l?.name || "").toLowerCase();
const hasLabel = (pr, name) => (pr?.labels || []).some((l) => labelName(l) === name);
const short = (sha) => String(sha || "").slice(0, 7);
const oneLine = (s, max) => {
  const t = String(s || "").replace(/\s+/g, " ").trim();
  return t.length > max ? `${t.slice(0, max - 3).trimEnd()}...` : t;
};
const allowedSet = (actors) => new Set((Array.isArray(actors) ? actors : []).map((a) => String(a).toLowerCase()));
const byAllowed = (c, allowed) => allowed.has(String(c?.user?.login || "").toLowerCase());

// ------------------------------------------------------------------ steps from the PR body

const SUMMARY_RE = /^##[ \t]+Agent summary\b.*$/im;
const STEP_START_RE = /\bTo (?:verify|test)\b[^,:.\n]{0,80}[,:]/gi;

/** The text of the "## Agent summary" section, or "" when the body has none. */
function agentSummary(body) {
  const text = String(body || "").replace(/\r\n?/g, "\n");
  const m = SUMMARY_RE.exec(text);
  if (!m) return "";
  const rest = text.slice(m.index + m[0].length);
  const next = /^##[ \t]/m.exec(rest);
  return next ? rest.slice(0, next.index) : rest;
}

/** From `start`, the sentence up to its end: . ! or ? followed by white space or the end, or a line break. Backtick spans are kept whole. */
function sentenceFrom(text, start) {
  let tick = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (ch === "`") tick = !tick;
    else if (ch === "\n" && !tick) return text.slice(start, i);
    else if (!tick && /[.!?]/.test(ch) && (i + 1 === text.length || /\s/.test(text[i + 1]))) return text.slice(start, i + 1);
  }
  return text.slice(start);
}

/**
 * The agent's own instructions for trying the change: every sentence of the "## Agent summary" section that starts with
 * "To verify," or "To test," (also "To verify the fix," and the like). Pure.
 * @param {string} body the PR body
 * @returns {string[]} at most 3 sentences, white space collapsed
 */
export function extractTestSteps(body) {
  const text = agentSummary(body);
  const out = [];
  for (const m of text.matchAll(STEP_START_RE)) {
    // Only at the start of a sentence: the text before it ends a sentence, a line, or a list marker.
    const before = text.slice(0, m.index);
    if (before.trim() && !/(?:[.!?:]\s+|\n\s*(?:[-*]\s+|\d+\.\s+)?|^\s*)$/.test(before)) continue;
    const s = oneLine(sentenceFrom(text, m.index), MAX_STEP_CHARS);
    if (s && !out.includes(s)) out.push(s);
    if (out.length >= MAX_STEPS) break;
  }
  return out;
}

/** What to try when the agent wrote no steps: the change the title describes. */
export function stepsFromTitle(title) {
  const t = oneLine(String(title || "").replace(/^Idea:\s*/i, ""), MAX_STEP_CHARS);
  return t ? [`Try the change the title describes: ${t}`] : [];
}

// ------------------------------------------------------------------ the decision

const SMOKE = "installed, alive 12 s, no crash, screen not blank";

/**
 * Does a merged PR need a hands-on check after deploy? It does UNLESS all of these hold: the merge evidence is a passing
 * verification record of kind=tests for the merged head; the owner never approved it (an approval waives findings and
 * the risk class); it touches no restricted area and is not high risk or a change to the factory itself; and the review
 * of the merged head has no Blocker or Major finding (any left at merge were forgiven as build or environment doubts,
 * or waived). A kind=device record alone is a launch smoke test: the feature itself was not exercised. Pure.
 *
 * @param {object} f
 * @param {string} f.headSha the merged head commit
 * @param {{state:string, kinds:string[], author:string|null}} f.verification pickVerification for the merged head
 * @param {Array<{at:string|null, note:string}>} [f.approvals] owner approve decisions by allowed logins
 * @param {{blockers:number, majors:number, findings:Array<{severity:string, text:string}>}|null} [f.review] the harness
 *   review of the merged head, if any
 * @param {{category:string|null, reasons:string[]}} [f.change] classifyChange of the merged diff
 * @param {{passed:boolean, count:number}|null} [f.ci] CI at the merged head, given only for a repo whose
 *   `deploy_check.ci_counts_as_tests` is on (the owner counts green CI as tested there, e.g. claudevin itself). Green
 *   CI then stands in for a kind=tests record, and a change to the factory itself is no longer a reason on its own.
 * @returns {{needed:boolean, reasons:string[], evidence:string}}
 */
export function deployCheckDecision({ headSha, verification, approvals = [], review = null, change = null, ci = null } = {}) {
  const reasons = [];
  const v = verification || { state: "none", kinds: [] };
  const kinds = Array.isArray(v.kinds) ? v.kinds : [];
  const ciTested = Boolean(ci?.passed) && Number(ci?.count) > 0;
  let evidence;
  if (ciTested && !(v.state === "valid" && kinds.includes("tests"))) {
    evidence = `CI passed at the merged commit ${short(headSha)} (${ci.count} check${ci.count === 1 ? "" : "s"}; this repo counts green CI as tested)`;
  } else if (v.state === "valid") {
    evidence = `passing record kind=${kinds.join("+") || "?"} at the merged commit ${short(headSha)}${v.author ? ` by ${v.author}` : ""}`;
    if (!kinds.includes("tests")) {
      evidence += ` (a launch smoke test: ${SMOKE})`;
      reasons.push(`Only a launch smoke test ran (${SMOKE}); the feature itself was not exercised.`);
    }
  } else if (v.state === "failed") {
    evidence = `the latest test of the merged commit ${short(headSha)} failed${kinds.length ? ` (${kinds.join(", ")})` : ""}`;
    reasons.push("The latest test of the merged commit failed, and it was merged anyway.");
  } else if (v.state === "stale") {
    evidence = `test records exist only for older commits, not the merged commit ${short(headSha)}`;
    reasons.push("No test ran on the merged commit: the records are for older commits.");
  } else {
    evidence = `no test record for the merged commit ${short(headSha)}`;
    reasons.push("No test record exists for the merged commit: nothing ran this change before it merged.");
  }
  for (const a of approvals) {
    reasons.push(`The owner approved it${a.at ? ` on ${String(a.at).slice(0, 10)}` : ""}, accepting the findings or risk the merge gate would otherwise leave to a person${a.note ? ` (note: ${oneLine(a.note, MAX_FINDING_CHARS)})` : ""}.`);
  }
  if (review) {
    const open = (Number(review.blockers) || 0) + (Number(review.majors) || 0);
    if (open > 0) {
      const list = (review.findings || []).slice(0, MAX_FINDINGS).map((x) => `${x.severity === "blocker" ? "Blocker" : "Major"}: ${oneLine(x.text, MAX_FINDING_CHARS)}`);
      const text = `It merged with ${open} review finding${open === 1 ? "" : "s"} open on the merged commit, forgiven as build or environment doubts or waived${list.length ? `: ${list.join(" / ")}` : ""}`;
      reasons.push(/[.!?]$/.test(text) ? text : `${text}.`);
    }
  }
  if (change?.category === "self_change") {
    const paths = (change.reasons || []).slice(0, 3).map((r) => String(r).replace(/^touches the factory itself:\s*/, ""));
    if (!ciTested) reasons.push(`It changes the factory itself (${paths.join(", ")}).`);
  }
  else if (change?.category) reasons.push(`Restricted area or high risk: ${(change.reasons || []).slice(0, 4).join("; ")}.`);
  return { needed: reasons.length > 0, reasons, evidence };
}

// ------------------------------------------------------------------ the comment

/**
 * The deploy-check comment: first line is the marker, then plain sections the deploy notes read back.
 * @param {{repo:string, number:number, steps:string[], reasons:string[], evidence:string}} input
 */
export function renderDeployCheckComment({ repo, number, steps, reasons, evidence }) {
  return [
    DEPLOY_CHECK_MARKER,
    "**Check after deploying.** This change has not been exercised by a test, so try it by hand once the deploy that carries it is live.",
    "",
    "What to try:",
    ...steps.map((s) => `- ${s}`),
    "",
    "Why a check is needed:",
    ...reasons.map((r) => `- ${r}`),
    "",
    "Test evidence:",
    `- ${evidence}`,
    "",
    `Record the result: \`agentctl checked ${repo} ${number} pass\`, or \`agentctl checked ${repo} ${number} fail --note "what broke"\` (opens a bug issue).`,
  ].join("\n");
}

/**
 * Read a deploy-check comment back. Pure.
 * @returns {{steps:string[], reasons:string[], evidence:string}|null} null when the body is not one
 */
export function parseDeployCheckComment(body) {
  const lines = String(body || "").replace(/\r\n?/g, "\n").trimStart().split("\n");
  if ((lines[0] || "").trim() !== DEPLOY_CHECK_MARKER) return null;
  const out = { steps: [], reasons: [], evidence: "" };
  let into = null;
  for (const line of lines.slice(1)) {
    const t = line.trim();
    if (t === "What to try:") into = out.steps;
    else if (t === "Why a check is needed:") into = out.reasons;
    else if (t === "Test evidence:") into = "evidence";
    else if (!t) into = into === "evidence" ? null : into;
    else if (t.startsWith("- ") && into === "evidence") out.evidence = t.slice(2);
    else if (t.startsWith("- ") && Array.isArray(into)) into.push(t.slice(2));
    else into = null;
  }
  return out;
}

/** The newest deploy-check comment by an allowed login, or null. */
export function findDeployCheckComment(comments, { allowedActors = [] } = {}) {
  const allowed = allowedSet(allowedActors);
  const mine = (Array.isArray(comments) ? comments : []).filter((c) => byAllowed(c, allowed) && parseDeployCheckComment(c.body));
  const c = mine.at(-1);
  return c ? { id: c.id ?? null, ...parseDeployCheckComment(c.body) } : null;
}

// ------------------------------------------------------------------ reading a merged PR

/**
 * Gather the facts about a merged PR and decide. Reads only.
 * @param {{repo:string, pr:object, rc:object}} input `pr` as listed (closed, merged); `rc` the repo config
 * @param {{github?:object, ghDeps?:object}} [deps]
 * @returns {Promise<{needed:boolean, reasons:string[], evidence:string, steps:string[], stepsFromBody:boolean, existing:object|null, comments:object[]}>}
 */
export async function assessMergedPr({ repo, pr, rc }, deps = {}) {
  const github = deps.github || realGithub;
  const ghDeps = deps.ghDeps || {};
  const n = pr.number;
  const headSha = String(pr.head?.sha || "").toLowerCase();
  const actors = rc?.allowed_actors || [];
  const allowed = allowedSet(actors);
  const comments = (await github.listIssueComments(repo, n, ghDeps)) || [];
  const reviews = (await github.listReviews(repo, n, ghDeps)) || [];
  const files = (await github.getPullFiles(repo, n, ghDeps)) || [];
  let expected = pr.changed_files;
  if (!Number.isInteger(expected)) expected = (await github.getPull(repo, n, ghDeps))?.changed_files;

  const verification = pickVerification(comments, { allowedActors: actors, headSha });
  const approvals = comments
    .filter((c) => byAllowed(c, allowed))
    .map((c) => ({ c, d: parseOwnerDecision(c.body) }))
    .filter((x) => x.d?.action === "approve")
    .map((x) => ({ at: x.c.created_at || null, note: x.d.note }));
  // The harness review of exactly the merged head, newest first.
  const mine = reviews
    .filter((r) => typeof r?.body === "string" && r.body.includes(REVIEW_MARKER) && byAllowed(r, allowed))
    .filter((r) => (parseReviewBody(r.body).head_sha || String(r.commit_id || "").toLowerCase()) === headSha)
    .sort((a, b) => String(a.submitted_at || "").localeCompare(String(b.submitted_at || "")));
  const last = mine.at(-1);
  const review = last ? { ...parseReviewBody(last.body), findings: extractBlockingFindings(last.body) } : null;
  const risk = classifyRisk({ files, repoCfg: rc, expectedFileCount: Number.isInteger(expected) ? expected : undefined });
  const change = classifyChange({ labels: pr.labels, files, risk, title: pr.title });

  let ci = null;
  if (rc?.deploy_check?.ci_counts_as_tests === true && headSha) ci = await ciAtHead(repo, headSha, github, ghDeps);
  const decision = deployCheckDecision({ headSha, verification, approvals, review, change, ci });
  const fromBody = extractTestSteps(pr.body);
  return {
    ...decision,
    steps: fromBody.length ? fromBody : stepsFromTitle(pr.title),
    stepsFromBody: fromBody.length > 0,
    existing: findDeployCheckComment(comments, { allowedActors: actors }),
    comments,
  };
}

/** CI at a commit: passed when every check run and status is success, neutral or skipped. Never throws. */
export async function ciAtHead(repo, sha, github, ghDeps) {
  try {
    const pull = (x) => (Array.isArray(x) ? x : x ? [x] : []);
    const runs = pull(await github.ghJson(["api", "-X", "GET", `repos/${repo}/commits/${sha}/check-runs?per_page=100`, "--paginate"], ghDeps)).flatMap((o) => o?.check_runs || []);
    const status = pull(await github.ghJson(["api", "-X", "GET", `repos/${repo}/commits/${sha}/status?per_page=100`, "--paginate"], ghDeps)).flatMap((o) => o?.statuses || []);
    await markBillingBlocked(repo, runs, ghGetter(github.ghJson, ghDeps));
    // Newest status per context only (the API lists newest first): a re-run that passed replaces the old failure.
    const seen = new Set();
    const latest = status.filter((st) => st && !seen.has(st.context) && seen.add(st.context));
    const checks = normalizeChecks({ check_runs: runs, statuses: latest });
    return { passed: checks.length > 0 && checks.every((c) => ["success", "neutral", "skipped"].includes(c.state)), count: checks.length };
  } catch {
    return null;
  }
}

// ------------------------------------------------------------------ deploy notes

/** Merged PRs riding the next deploy: cv:merged and not cv:deployed, oldest merge first. */
export function ridingNextDeploy(closed) {
  return (Array.isArray(closed) ? closed : [])
    .filter((pr) => pr.merged_at && hasLabel(pr, tagFor("merged")) && !hasLabel(pr, tagFor("deployed")))
    .sort((a, b) => Date.parse(a.merged_at) - Date.parse(b.merged_at) || a.number - b.number);
}

/**
 * One row per PR, with its group: "check" (try it after deploying), "failed" (a check after deploy failed), "checked"
 * (a person already checked it) or "covered" (a test exercised it). A PR the tag keeper has not looked at yet is
 * assessed here the same way, read-only.
 * @param {{repo:string, prs:object[], rc:object}} input
 * @param {{github?:object, ghDeps?:object}} [deps]
 */
export async function deployNoteRows({ repo, prs, rc }, deps = {}) {
  const github = deps.github || realGithub;
  const ghDeps = deps.ghDeps || {};
  const rows = [];
  for (const pr of prs) {
    const base = { number: pr.number, title: pr.title || "", url: pr.html_url || null, merged_at: pr.merged_at || null };
    if (hasLabel(pr, tagFor(CHECK_TAGS.passed)) && !hasLabel(pr, tagFor(CHECK_TAGS.failed))) {
      rows.push({ ...base, group: "checked", steps: [], reasons: [], evidence: "" });
      continue;
    }
    if (hasLabel(pr, tagFor(CHECK_TAGS.needed)) || hasLabel(pr, tagFor(CHECK_TAGS.failed))) {
      const found = findDeployCheckComment((await github.listIssueComments(repo, pr.number, ghDeps)) || [], { allowedActors: rc?.allowed_actors || [] });
      const steps = found?.steps?.length ? found.steps : extractTestSteps(pr.body).length ? extractTestSteps(pr.body) : stepsFromTitle(pr.title);
      rows.push({ ...base, group: hasLabel(pr, tagFor(CHECK_TAGS.failed)) ? "failed" : "check", steps, reasons: found?.reasons || [], evidence: found?.evidence || "", tagged: true });
      continue;
    }
    const a = await assessMergedPr({ repo, pr, rc }, { github, ghDeps });
    rows.push({ ...base, group: a.needed ? "check" : "covered", steps: a.needed ? a.steps : [], reasons: a.reasons, evidence: a.evidence, tagged: false });
  }
  return rows;
}

const GROUP_TITLES = { check: "Check after deploying", failed: "Check failed after an earlier deploy", checked: "Already checked by hand", covered: "Covered by tests" };

/**
 * Plain markdown for deploy notes. Pure.
 * @param {{repo:string, rows:object[], heading?:string}} input
 */
export function renderDeployNotes({ repo, rows, heading = null }) {
  const out = [`## ${heading || `Deploy notes: ${repo}`}`, ""];
  if (!rows.length) {
    out.push("Nothing merged is waiting for a deploy (no pull request carries cv:merged).");
    return out.join("\n");
  }
  const checks = rows.filter((r) => r.group === "check" || r.group === "failed").length;
  out.push(`${rows.length} merged pull request${rows.length === 1 ? "" : "s"}, oldest first. ${checks ? `${checks} need${checks === 1 ? "s" : ""} a hands-on check after deploying.` : "None needs a hands-on check."}`);
  for (const g of ["check", "failed", "covered", "checked"]) {
    const list = rows.filter((r) => r.group === g);
    if (!list.length && g !== "check" && g !== "covered") continue;
    out.push("", `### ${GROUP_TITLES[g]} (${list.length})`, "");
    if (!list.length) out.push("None.");
    for (const r of list) {
      const date = r.merged_at ? `, merged ${String(r.merged_at).slice(0, 10)}` : "";
      out.push(`- [ ] #${r.number} ${oneLine(r.title, 200)}${date}${r.tagged === false && g === "check" ? " (not tagged yet)" : ""}`);
      if (g === "check" || g === "failed") {
        for (const s of r.steps) out.push(`  - Try: ${s}`);
        for (const why of r.reasons) out.push(`  - Why: ${why}`);
      }
      if (r.evidence && g !== "checked") out.push(`  - Evidence: ${r.evidence}`);
    }
  }
  if (checks) out.push("", `After trying one: \`agentctl checked ${repo} <pr> pass\` or \`agentctl checked ${repo} <pr> fail --note "what broke"\`.`);
  return out.join("\n");
}

/**
 * Deploy notes for a repo: every PR riding the next deploy.
 * @param {{repo:string, rc:object}} input
 * @param {{github?:object, gh?:Function}} [deps]
 * @returns {Promise<{repo:string, rows:object[], markdown:string}>}
 */
export async function deployNotes({ repo, rc }, deps = {}) {
  const github = deps.github || realGithub;
  const ghDeps = deps.gh ? { gh: deps.gh } : {};
  // Found by label (cv:merged, not cv:deployed) so the repo's whole closed history is never read.
  const labelled = await github.listClosedLabelledPulls(repo, tagFor("merged"), { keep: (issue) => !hasLabel(issue, tagFor("deployed")) }, ghDeps);
  const prs = ridingNextDeploy(labelled);
  const rows = await deployNoteRows({ repo, prs, rc }, { github, ghDeps });
  return { repo, rows, markdown: renderDeployNotes({ repo, rows }) };
}

// ------------------------------------------------------------------ recording a check

/** Trim a note to one paragraph of plain text. */
export function cleanCheckNote(text) {
  return oneLine(String(text || "").replace(/<!--|-->/g, ""), MAX_NOTE);
}

/** @returns {{result:'pass'|'fail', note:string}|null} */
export function parseCheckedComment(body) {
  const lines = String(body || "").replace(/\r\n?/g, "\n").trimStart().split("\n");
  const m = /^<!--[ \t]*claudevin:deploy-checked[ \t]+result=(pass|fail)[ \t]*-->[ \t]*$/.exec(lines[0] || "");
  if (!m) return null;
  const nm = /^Note:\s*(.*)$/m.exec(lines.slice(1).join("\n"));
  return { result: m[1], note: nm ? nm[1].trim() : "" };
}

export function renderCheckedComment({ result, note, date, issueUrl = null }) {
  const head = result === "pass" ? `Checked by hand after deploy on ${date}: it works.` : `Checked by hand after deploy on ${date}: it does NOT work.`;
  return [`${CHECKED_MARKER_PREFIX} result=${result} -->`, head, ...(note ? [`Note: ${note}`] : []), ...(issueUrl ? [`Regression issue: ${issueUrl}`] : [])].join("\n");
}

/**
 * Record the result of a hands-on check after deploy (`agentctl checked`).
 * pass: cv:check-after-deploy and cv:check-failed off, cv:checked on, one comment.
 * fail: cv:check-after-deploy and cv:checked off, cv:check-failed on, one comment, and one issue
 *   "Regression after deploy: <title>" carrying the repo's intake label so the factory picks it up as a bug to fix.
 * Running it again with the same result and note writes nothing new; the issue is opened once per PR. `dry` reads only.
 * @param {{repo:string, number:number, result:'pass'|'fail', note?:string, dry?:boolean, now?:Date, rc:object}} input
 * @param {{github?:object, gh?:Function, appendEvent?:Function}} [deps]
 */
export async function recordCheck({ repo, number, result, note = "", dry = false, now = new Date(), rc }, deps = {}) {
  if (!CHECK_RESULTS.includes(result)) throw new Error(`result must be one of: ${CHECK_RESULTS.join(", ")}`);
  const github = deps.github || realGithub;
  const ghDeps = deps.gh ? { gh: deps.gh } : {};
  const actors = rc?.allowed_actors || [];
  const allowed = allowedSet(actors);
  const out = { ok: true, dry, repo, pr: number, result, posted: false, labels_added: [], labels_removed: [], issue: null, issue_created: false, notes: [] };

  const me = await github.ghJson(["api", "-X", "GET", "user"], ghDeps);
  const login = String(me?.login || "");
  // The issue must count for the router's intake, which only takes issues opened and labelled by an allowed login.
  if (!allowed.has(login.toLowerCase())) throw new Error(`gh is signed in as ${JSON.stringify(login)}, which is not in ${repo}'s allowed_actors`);
  out.as = login;

  const pr = await github.getPull(repo, number, ghDeps);
  if (!pr || !pr.number || !pr.head) throw new Error(`#${number} is not a pull request of ${repo}`);
  if (!pr.merged && !pr.merged_at) throw new Error(`#${number} is not merged; only a merged pull request can be checked after deploy`);
  const comments = (await github.listIssueComments(repo, number, ghDeps)) || [];
  const cleanNote = cleanCheckNote(note);
  const date = now.toISOString().slice(0, 10);

  // The regression issue (fail only), found again by its marker so it is opened once per PR.
  const marker = `${REGRESSION_MARKER_PREFIX} pr=${number} -->`;
  if (result === "fail") {
    const label = rc?.label || null;
    const existing = ((await github.listIssues(repo, { state: "all", ...(label ? { label } : {}) }, ghDeps)) || []).find(
      (i) => !i.pull_request && String(i.body || "").includes(marker) && allowed.has(String(i.user?.login || "").toLowerCase()),
    );
    if (existing) {
      out.issue = { number: existing.number, url: existing.html_url || null, state: existing.state || null };
      out.notes.push(`regression issue #${existing.number} already exists`);
    } else {
      const steps = findDeployCheckComment(comments, { allowedActors: actors })?.steps || [];
      const body = [
        marker,
        `A hands-on check after deploy found that #${number} does not work as intended.`,
        "",
        `Pull request: ${pr.html_url || `#${number}`} (${oneLine(pr.title, 200)}), merged at ${String(pr.merge_commit_sha || pr.head?.sha || "").slice(0, 12)}.`,
        ...(cleanNote ? ["", `What broke: ${cleanNote}`] : []),
        ...(steps.length ? ["", "What was tried:", ...steps.map((s) => `- ${s}`)] : []),
        "",
        "Fix the regression on a new branch, with a test that would have caught it.",
      ].join("\n");
      const labels = [...(label ? [label] : []), ...REGRESSION_LABELS];
      const title = `Regression after deploy: ${oneLine(pr.title, 200)}`;
      if (!dry) {
        for (const l of REGRESSION_LABELS) await github.ensureLabel(repo, { name: l, color: "d73a4a", description: "Something isn't working" }, ghDeps);
        const issue = await github.createIssue(repo, { title, body, labels }, ghDeps);
        out.issue = { number: issue?.number ?? null, url: issue?.html_url || null, state: "open" };
      } else {
        out.would_open = { title, labels };
      }
      out.issue_created = true;
    }
  }

  const latest = comments.filter((c) => byAllowed(c, allowed) && parseCheckedComment(c.body)).at(-1);
  const prev = latest ? parseCheckedComment(latest.body) : null;
  if (prev && prev.result === result && prev.note === cleanNote) {
    out.notes.push(`the latest check already says ${result} (comment ${latest.id ?? "?"})`);
  } else {
    const body = renderCheckedComment({ result, note: cleanNote, date, issueUrl: result === "fail" ? out.issue?.url || null : null });
    if (!dry) await github.commentIssue(repo, number, body, ghDeps);
    else out.would_post = body;
    out.posted = true;
  }

  const add = tagFor(result === "pass" ? CHECK_TAGS.passed : CHECK_TAGS.failed);
  const remove = result === "pass" ? [tagFor(CHECK_TAGS.needed), tagFor(CHECK_TAGS.failed)] : [tagFor(CHECK_TAGS.needed), tagFor(CHECK_TAGS.passed)];
  if (!hasLabel(pr, add)) {
    if (!dry) {
      const key = result === "pass" ? CHECK_TAGS.passed : CHECK_TAGS.failed;
      await github.ensureLabel(repo, { name: add, ...TAG_STYLE[key] }, ghDeps);
      await github.addLabel(repo, number, add, ghDeps);
    }
    out.labels_added.push(add);
  }
  for (const l of remove) {
    if (!hasLabel(pr, l)) continue;
    if (!dry) await github.removeLabel(repo, number, l, ghDeps);
    out.labels_removed.push(l);
  }
  if (!dry && (out.posted || out.labels_added.length || out.labels_removed.length || out.issue_created)) {
    deps.appendEvent?.({ type: "deploy_check_recorded", repo, pr_number: number, head_sha: pr.head?.sha || null, result, issue: out.issue?.number ?? null, labels_added: out.labels_added, labels_removed: out.labels_removed });
  }
  return out;
}
