// Release policy: pure functions that decide how risky a pull request is and whether the
// harness may merge it without a human. Nothing here touches the network, the disk or the
// clock (the caller passes `now`). Every gate is checked and every failing gate is reported,
// so a single failing gate is enough to block and the reasons are complete.
import { checkPaths } from "../lib/guard.mjs";
import { restrictedAreas } from "./scouts/ideas.mjs";

/** Identifier written into notes and ledger events so a decision can be traced to a policy version. */
export const POLICY_ID = "auto_merge_low_risk/v1";
/** First line of every PR body the worker writes; the tests marker is only trusted next to it. */
export const PR_BODY_MARKER = "<!-- claudevin:pr -->";
export const TESTS_PASS_MARKER = "<!-- claudevin:tests=pass -->";
export const TESTS_FAIL_MARKER = "<!-- claudevin:tests=fail -->";
export const REVIEW_MARKER = "<!-- claudevin:review -->";
/** A PR touched more recently than this is not merged: CI may not have started on the new state. */
export const SETTLE_MS = 10 * 60 * 1000;
export const HOLD_LABELS = ["hold", "do-not-merge"];
export const REVERT_BRANCH_PREFIX = "claude/revert-";

const LOCKFILES = new Set([
  "package-lock.json", "npm-shrinkwrap.json", "yarn.lock", "pnpm-lock.yaml", "bun.lockb", "bun.lock",
  "cargo.lock", "poetry.lock", "pipfile.lock", "uv.lock", "pdm.lock", "gemfile.lock", "go.sum",
  "composer.lock", "mix.lock", "podfile.lock", "pubspec.lock", "packages.lock.json", "flake.lock",
]);
const MANIFESTS = [
  /^package\.json$/, /^requirements[^/]*\.txt$/, /^pyproject\.toml$/, /^pipfile$/, /^setup\.(py|cfg)$/,
  /^gemfile$/, /^go\.mod$/, /^cargo\.toml$/, /^composer\.json$/, /^pom\.xml$/, /^build\.gradle(\.kts)?$/,
  /^settings\.gradle(\.kts)?$/, /^package\.swift$/, /^pubspec\.yaml$/, /^[^/]*\.csproj$/, /^deno\.jsonc?$/,
  /^podfile$/, /^mix\.exs$/,
];
const CI_PATTERNS = [
  /^\.github\//, /(^|\/)\.gitlab-ci\.ya?ml$/, /^\.circleci\//, /(^|\/)jenkinsfile$/, /(^|\/)azure-pipelines\.ya?ml$/,
  /(^|\/)\.travis\.ya?ml$/, /(^|\/)bitbucket-pipelines\.ya?ml$/, /^\.buildkite\//, /(^|\/)\.drone\.ya?ml$/,
  /(^|\/)cloudbuild\.ya?ml$/, /(^|\/)appveyor\.ya?ml$/, /^\.woodpecker/,
];
const SECRET_TOKENS = new Set([
  "auth", "oauth", "oauth2", "authn", "authz", "authentication", "authorization", "secret", "secrets",
  "credential", "credentials", "password", "passwords", "passwd", "token", "tokens", "keystore", "jks",
  "pem", "p12", "pfx", "npmrc", "netrc", "env", "iam", "sso", "ssh", "aws", "gnupg", "gpg",
]);
const MIGRATION_SEGMENT = /^(migrations?|migrate|alembic|flyway)$/;

const norm = (p) => String(p || "").replace(/\\/g, "/").replace(/^(\.\/)+/, "").replace(/^\/+/, "");
const base = (p) => p.split("/").pop();

function matchesAny(file, globs) {
  const p = norm(file);
  if (!p || p.split("/").includes("..")) return false;
  return !checkPaths([p], globs || []).ok;
}

function isLockfile(p) {
  return LOCKFILES.has(base(p).toLowerCase());
}
function isManifest(p) {
  const b = base(p).toLowerCase();
  return MANIFESTS.some((re) => re.test(b));
}
function isCi(p) {
  const l = p.toLowerCase();
  return CI_PATTERNS.some((re) => re.test(l));
}
function isMigration(p) {
  const l = p.toLowerCase();
  return l.split("/").some((s) => MIGRATION_SEGMENT.test(s)) || l.endsWith(".sql");
}
function isSecretLike(p) {
  const l = p.toLowerCase();
  if (l.includes("id_rsa") || /private[_-]?key/.test(l)) return true;
  return l.split(/[^a-z0-9]+/).some((t) => SECRET_TOKENS.has(t));
}

/**
 * Classify the risk of a change set. Low risk is the only class that may ever be merged
 * without a human, so every doubt resolves upwards.
 * @param {{files:Array<{filename:string, previous_filename?:string, additions?:number, deletions?:number, status?:string}>, repoCfg:object, expectedFileCount?:number}} input
 * @returns {{risk:'low'|'medium'|'high', reasons:string[]}}
 */
export function classifyRisk({ files, repoCfg, expectedFileCount } = {}) {
  const rel = repoCfg?.release || {};
  const lowGlobs = rel.low_risk_globs || [];
  const maxLines = rel.max_low_risk_lines ?? 120;
  const deny = repoCfg?.deny_paths || [];
  const high = [];
  const medium = [];
  const list = Array.isArray(files) ? files : [];
  if (!list.length) medium.push("no changed files reported");
  if (Number.isInteger(expectedFileCount) && expectedFileCount > list.length) {
    high.push(`file list incomplete (${list.length} of ${expectedFileCount})`);
  }
  let lines = 0;
  for (const f of list) {
    // A rename must be judged by both names: moving a source file into docs/ is not a docs change.
    const names = [f.filename, f.previous_filename].filter(Boolean).map(norm);
    if (!names.length) {
      high.push("a file entry has no name");
      continue;
    }
    lines += (Number(f.additions) || 0) + (Number(f.deletions) || 0);
    for (const p of names) {
      if (!checkPaths([p], deny).ok) high.push(`deny-listed path: ${p}`);
      if (isCi(p)) high.push(`CI or workflow file: ${p}`);
      if (isLockfile(p)) high.push(`lockfile: ${p}`);
      if (isMigration(p)) high.push(`migration: ${p}`);
      if (isSecretLike(p)) high.push(`auth or secret-like path: ${p}`);
      if (isManifest(p)) medium.push(`dependency manifest: ${p}`);
      if (!matchesAny(p, lowGlobs)) medium.push(`not a low-risk path: ${p}`);
    }
  }
  if (lines > maxLines * 3) high.push(`${lines} changed lines is more than 3x the low-risk cap (${maxLines})`);
  else if (lines > maxLines) medium.push(`${lines} changed lines exceeds the low-risk cap (${maxLines})`);
  const uniq = (a) => [...new Set(a)];
  if (high.length) return { risk: "high", reasons: uniq([...high, ...medium]) };
  if (medium.length) return { risk: "medium", reasons: uniq(medium) };
  return { risk: "low", reasons: [`all ${list.length} file(s) are low-risk paths, ${lines} changed line(s)`] };
}

/**
 * Read the worker's test marker from the PR body. Only trusted in the header (before the first
 * "## " heading and after the PR marker line) because the model's summary comes after that and
 * could contain anything.
 * @param {string} body
 * @returns {boolean|null} true pass, false fail, null unknown
 */
export function parseTestsMarker(body) {
  const text = String(body || "").replace(/\r\n?/g, "\n");
  if (!text.startsWith(PR_BODY_MARKER)) return null;
  const cut = text.search(/\n##\s/);
  const header = cut === -1 ? text : text.slice(0, cut);
  if (header.includes(TESTS_FAIL_MARKER)) return false;
  if (header.includes(TESTS_PASS_MARKER)) return true;
  return null;
}

/**
 * Parse the body written by knowledge/reviewer.mjs renderReview().
 * @param {string} body
 * @returns {{head_sha:string|null, model_ok:boolean, blockers:number, majors:number, tests_ok:boolean|null, deterministic_ok:boolean}}
 */
export function parseReviewBody(body) {
  const text = String(body || "").replace(/\r\n?/g, "\n");
  const sha = /^Reviewed commit: ([0-9a-f]{7,64})\s*$/im.exec(text);
  const count = (sev) => {
    const m = new RegExp(`^#### ${sev} \\((\\d+)\\)\\s*$`, "im").exec(text);
    return m ? Number(m[1]) : 0;
  };
  const tests = /^Tests \(as stated in the PR, not run by the reviewer\): (passing|failing)\s*$/im.exec(text);
  return {
    head_sha: sha ? sha[1].toLowerCase() : null,
    // "Model review skipped" means only the deterministic checks ran: not a clean review.
    model_ok: !/^Model review skipped:/im.test(text) && /^### Model review/im.test(text),
    blockers: count("Blocker"),
    majors: count("Major"),
    tests_ok: tests ? tests[1].toLowerCase() === "passing" : null,
    deterministic_ok: !/^- (Deny-listed paths|Secret scan of the diff|Diff size): FAIL/im.test(text),
  };
}

/**
 * Pick the harness review that counts: carries the review marker and was written by an allowed
 * actor (anyone can paste the marker). Prefers the newest review for `headSha`; otherwise the newest
 * trusted review, which the caller will see as stale.
 * @param {object[]} reviews GitHub review objects
 * @param {{allowedActors:string[], headSha:string}} opts
 * @returns {object|null} normalized review for mayAutoMerge, or null
 */
export function pickHarnessReview(reviews, { allowedActors = [], headSha = "" } = {}) {
  const mine = (Array.isArray(reviews) ? reviews : [])
    .filter((r) => typeof r?.body === "string" && r.body.includes(REVIEW_MARKER) && allowedActors.includes(r.user?.login))
    .sort((a, b) => String(a.submitted_at || "").localeCompare(String(b.submitted_at || "")));
  if (!mine.length) return null;
  const head = String(headSha).toLowerCase();
  const parsed = mine.map((r) => ({ r, p: parseReviewBody(r.body) }));
  const current = parsed.filter(({ r, p }) => (p.head_sha || String(r.commit_id || "").toLowerCase()) === head);
  const { r, p } = (current.length ? current : parsed).at(-1);
  return {
    head_sha: p.head_sha,
    commit_id: r.commit_id ? String(r.commit_id).toLowerCase() : null,
    author: r.user?.login ?? null,
    model_ok: p.model_ok,
    blockers: p.blockers,
    majors: p.majors,
    tests_ok: p.tests_ok,
    deterministic_ok: p.deterministic_ok,
  };
}

/**
 * Whether any human left a standing CHANGES_REQUESTED review (latest state per reviewer).
 * @param {object[]} reviews
 * @returns {boolean}
 */
export function hasChangesRequested(reviews) {
  const latest = new Map();
  for (const r of (Array.isArray(reviews) ? reviews : []).slice().sort((a, b) => String(a.submitted_at || "").localeCompare(String(b.submitted_at || "")))) {
    if (!r?.user?.login || !["APPROVED", "CHANGES_REQUESTED", "DISMISSED"].includes(r.state)) continue;
    latest.set(r.user.login, r.state);
  }
  return [...latest.values()].includes("CHANGES_REQUESTED");
}

/**
 * Turn GitHub check runs and legacy commit statuses into [{name, state}] where state is one of
 * success | neutral | skipped | pending | failure.
 * @param {{check_runs?:object[], statuses?:object[]}} input
 * @returns {Array<{name:string, state:string}>}
 */
export function normalizeChecks({ check_runs = [], statuses = [] } = {}) {
  const out = [];
  for (const c of check_runs) {
    let state;
    if (c.status !== "completed") state = "pending";
    else if (c.conclusion === "success") state = "success";
    else if (c.conclusion === "neutral") state = "neutral";
    else if (c.conclusion === "skipped") state = "skipped";
    else state = "failure";
    out.push({ name: String(c.name || "check"), state });
  }
  for (const s of statuses) {
    const state = s.state === "success" ? "success" : s.state === "pending" ? "pending" : "failure";
    out.push({ name: String(s.context || "status"), state });
  }
  return out;
}

const PASSING = new Set(["success", "neutral", "skipped"]);
const HEX = /^[0-9a-f]{7,64}$/i;

/**
 * Decide whether the harness may merge a PR without a human. Pure and total: it never throws and
 * unknown or missing input blocks. Every failing gate adds a reason, so `ok` is true only when no
 * gate failed.
 * @param {object} input
 * @param {object} input.pr GitHub PR object (state, draft, head{sha,ref,repo}, base{ref,repo}, user, labels, updated_at, mergeable)
 * @param {object|null} input.review normalized review from pickHarnessReview()
 * @param {Array<{name:string,state:string}>|null} input.checks null means checks could not be read
 * @param {boolean|null} input.testsPassed worker marker from the PR body
 * @param {object} input.repoCfg normalized repo config
 * @param {{risk:string}} input.risk result of classifyRisk()
 * @param {boolean} [input.breaker] circuit breaker tripped for this repo
 * @param {boolean} [input.changesRequested] a human requested changes
 * @param {Date|number|string} [input.now]
 * @returns {{ok:boolean, reasons:string[], codes:string[]}}
 */
export function mayAutoMerge(input = {}) {
  const codes = [];
  const reasons = [];
  const block = (code, why) => {
    codes.push(code);
    reasons.push(why);
  };
  try {
    const { pr, review, checks, testsPassed, repoCfg, risk, breaker = false, changesRequested = false } = input;
    const nowMs = input.now === undefined ? NaN : input.now instanceof Date ? input.now.getTime() : new Date(input.now).getTime();
    const rel = repoCfg?.release || {};

    if (repoCfg?.autonomy !== "auto_merge_low_risk") block("autonomy_draft_only", `autonomy is ${JSON.stringify(repoCfg?.autonomy ?? null)}, not "auto_merge_low_risk"`);
    if (breaker) block("breaker_tripped", "the circuit breaker is tripped for this repo (a human must delete <state>/factory/breaker.json)");
    if (!pr || typeof pr !== "object") {
      block("no_pr", "no pull request data");
      return { ok: false, reasons, codes };
    }

    const sha = String(pr.head?.sha || "");
    if (!HEX.test(sha)) block("bad_head_sha", "the PR head sha is missing or malformed");
    if (pr.state !== "open" || pr.merged === true) block("pr_not_open", "the PR is not open");

    const baseRepo = pr.base?.repo?.full_name;
    const headRepo = pr.head?.repo?.full_name;
    if (!baseRepo || !headRepo || baseRepo !== headRepo) block("fork_pr", "the PR does not come from a branch in the same repository");
    if (!repoCfg?.default_branch || pr.base?.ref !== repoCfg.default_branch) block("base_branch_mismatch", `the PR does not target the default branch ${JSON.stringify(repoCfg?.default_branch ?? null)}`);

    const author = pr.user?.login;
    if (!author || !(repoCfg?.allowed_actors || []).includes(author)) block("author_not_allowed", "the PR author is not in allowed_actors");

    const ref = String(pr.head?.ref || "");
    const prefixes = repoCfg?.reviewer?.branch_prefixes || [];
    if (!ref || ref === repoCfg?.default_branch || !prefixes.some((p) => ref.startsWith(p))) block("branch_prefix", "the branch name does not start with an agent branch prefix");
    if (ref.startsWith(REVERT_BRANCH_PREFIX) || /<!--\s*claudevin:revert/i.test(String(pr.body || ""))) block("revert_pr", "revert PRs always need a human");

    const labels = (pr.labels || []).map((l) => String(typeof l === "string" ? l : l?.name || "").toLowerCase());
    if (labels.some((l) => HOLD_LABELS.includes(l))) block("hold_label", "the PR carries a hold label");
    if (changesRequested) block("changes_requested", "a reviewer requested changes");
    if (pr.mergeable === false) block("not_mergeable", "GitHub reports merge conflicts");

    if (risk?.risk !== "low") block("risk_not_low", `risk is ${risk?.risk ?? "unknown"}, only low risk may auto-merge`);

    const updated = Date.parse(pr.updated_at || "");
    if (Number.isNaN(nowMs) || Number.isNaN(updated)) block("clock_unknown", "cannot tell how recently the PR changed");
    else if (nowMs - updated < SETTLE_MS) block("recently_updated", "the PR changed in the last 10 minutes; waiting for CI to settle");

    // Review gates.
    if (!review) {
      block("no_review", "no harness review by an allowed actor exists");
    } else {
      if (!(repoCfg?.allowed_actors || []).includes(review.author)) block("review_author_not_allowed", "the review was not written by an allowed actor");
      const known = [review.head_sha, review.commit_id].filter(Boolean).map((s) => String(s).toLowerCase());
      if (!known.length || known.some((s) => s !== sha.toLowerCase())) block("stale_review", "the review is for a different head sha than the PR head");
      if (rel.require_reviewer_clean !== false) {
        if (review.model_ok !== true) block("review_incomplete", "the review did not include a model review (it was skipped)");
        if ((review.blockers || 0) > 0) block("blocker_finding", `the review has ${review.blockers} blocker finding(s)`);
        if ((review.majors || 0) > 0) block("major_finding", `the review has ${review.majors} major finding(s)`);
        if (review.deterministic_ok === false) block("review_checks_failed", "a deterministic review check failed");
        if (review.tests_ok === false) block("tests_failed", "the review states the tests are failing");
      }
    }

    // CI and test evidence.
    if (testsPassed === false) block("tests_marker_failed", "the worker recorded failing tests");
    if (!Array.isArray(checks)) {
      block("checks_unavailable", "check results could not be read");
    } else if (checks.length === 0) {
      if (testsPassed !== true) block("no_tests_evidence", "the repo has no checks on this sha and the worker test marker is missing");
    } else {
      const failing = checks.filter((c) => c.state === "failure" || !(PASSING.has(c.state) || c.state === "pending"));
      const pending = checks.filter((c) => c.state === "pending");
      if (failing.length) block("checks_failing", `failing check(s): ${failing.map((c) => c.name).slice(0, 5).join(", ")}`);
      if (pending.length) block("checks_pending", `pending check(s): ${pending.map((c) => c.name).slice(0, 5).join(", ")}`);
    }
  } catch (err) {
    block("policy_error", `policy evaluation failed: ${String(err?.message || err).slice(0, 120)}`);
  }
  return { ok: codes.length === 0, reasons, codes };
}

/** Codes that only mean "not yet": the answer may change without anyone editing anything. */
export const TRANSIENT_CODES = new Set(["no_review", "stale_review", "checks_pending", "recently_updated", "checks_unavailable"]);

// ------------------------------------------------------------------ change categories (oversight)

/** Labels that mark a change as needing the owner (the ideas scout sets these on restricted ideas). */
export const OWNER_LABELS = [...HOLD_LABELS, "needs-owner"];
/**
 * Paths that make up the factory itself: its prompts, rules, allowlists, deny paths, config, scout and
 * policy code. A change touching one is a `self_change` (docs/OVERSIGHT.md, hard floor).
 */
export const SELF_CHANGE_GLOBS = [
  "factory/**", "config/**", "knowledge/prompts/**", "lib/guard.*", "lib/config.*", "lib/overrides.*", "worker/sandbox-settings.*", "**/repos.json",
];

const labelName = (l) => String(typeof l === "string" ? l : l?.name ?? "").toLowerCase();

/**
 * Pure: which oversight category does a change fall in? `self_change` (touches the factory itself) beats
 * `restricted_change` (store listing text, pricing, billing, permissions, privacy, new dependencies, auth,
 * or flagged hold/needs-owner/high risk by the release policy). Anything else is null (an ordinary change).
 * Doubt resolves upwards: a false positive only costs one approval.
 * @param {{labels?:Array<string|{name:string}>, files?:Array<{filename:string, previous_filename?:string}>, risk?:{risk:string}|null, title?:string}} input
 * @returns {{category:'self_change'|'restricted_change'|null, reasons:string[]}}
 */
export function classifyChange({ labels = [], files = [], risk = null, title = "" } = {}) {
  const names = [];
  for (const f of Array.isArray(files) ? files : []) for (const n of [f?.filename, f?.previous_filename]) if (n) names.push(norm(n));
  const self = names.filter((n) => !checkPaths([n], SELF_CHANGE_GLOBS).ok);
  if (self.length) return { category: "self_change", reasons: [...new Set(self)].slice(0, 5).map((n) => `touches the factory itself: ${n}`) };
  const reasons = [];
  for (const l of labels) if (OWNER_LABELS.includes(labelName(l))) reasons.push(`label ${labelName(l)}`);
  if (risk?.risk === "high") reasons.push("the release policy classed it high risk (deny path, CI, lockfile, migration, auth or secret-like path)");
  for (const n of names) {
    if (isManifest(n) || isLockfile(n)) reasons.push(`dependency manifest or lockfile: ${n}`);
  }
  const text = [title, ...names].join("\n").replace(/[_./-]+/g, " ");
  for (const area of restrictedAreas(text)) reasons.push(`mentions ${area.replace("_", " ")}`);
  return reasons.length ? { category: "restricted_change", reasons: [...new Set(reasons)].slice(0, 8) } : { category: null, reasons: [] };
}
