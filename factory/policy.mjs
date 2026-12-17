// Release policy: pure functions that decide how risky a pull request is and whether the
// harness may merge it without a human. Nothing here touches the network, the disk or the
// clock (the caller passes `now`). Every gate is checked and every failing gate is reported,
// so a single failing gate is enough to block and the reasons are complete.
import { checkPaths } from "../lib/guard.mjs";
import { restrictedAreas } from "./scouts/ideas.mjs";
import { TESTED_DEFAULTS, testedRungProblems, verifiedRungProblems } from "../lib/config.mjs";
import { extractBlockingFindings, isUnverifiableFinding } from "../router/autofix.mjs";
import { LOCAL_CI_CONTEXT } from "../lib/billing-checks.mjs";

/** Identifier written into notes and ledger events so a decision can be traced to a policy version. */
export const POLICY_ID = "auto_merge_low_risk/v1";
/** Policy id of the medium-risk rung (autonomy "auto_merge_tested"). Written on every decision it makes, dry runs included. */
export const TESTED_POLICY_ID = "auto_merge_tested/v1";
/** Policy id of the verified rung (autonomy "auto_merge_verified"): medium risk, merged on a verification record. */
export const VERIFIED_POLICY_ID = "auto_merge_verified/v1";
/** Policy ids of the two medium-risk rungs: both trip the circuit breaker on ONE failure and never deploy. */
export const MEDIUM_POLICY_IDS = [TESTED_POLICY_ID, VERIFIED_POLICY_ID];
/** Autonomy levels at which the harness acts on the low-risk rung (the tested and verified levels include it). */
export const LOW_RUNG_LEVELS = ["auto_merge_low_risk", "auto_merge_tested", "auto_merge_verified"];
/** First line of every PR body the worker writes; the tests marker is only trusted next to it. */
export const PR_BODY_MARKER = "<!-- claudevin:pr -->";
export const TESTS_PASS_MARKER = "<!-- claudevin:tests=pass -->";
export const TESTS_FAIL_MARKER = "<!-- claudevin:tests=fail -->";
export const REVIEW_MARKER = "<!-- claudevin:review -->";
/** Header marker the worker writes next to tests=pass: the full commit sha the tests ran on (the pushed head). */
export const TESTS_SHA_PREFIX = "<!-- claudevin:tests-sha=";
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

// ------------------------------------------------------------------ the tested rung: scope of the diff

// Stems matched anywhere in the lowercased path with separators removed (so billing, in_app_purchase and
// InAppPurchase all hit). Deliberately broad: a false positive costs one human merge, a miss costs a bad merge.
const SENSITIVE_STEMS = [
  // billing and money
  "billing", "payment", "paywall", "subscription", "purchase", "checkout", "invoice", "stripe", "revenuecat", "pricing", "entitlement", "paypal",
  // analytics, tracking, privacy, consent, legal
  "analytics", "telemetry", "tracking", "posthog", "gaugemint", "mixpanel", "amplitude", "crashlytics", "sentry", "privacy", "consent", "gdpr", "ccpa", "coppa", "cookie", "termsof", "legal",
  // store listing and release files
  "fastlane", "appstore", "playstore", "storelisting", "storemetadata", "screenshots", "releasenotes", "release", "deploy", "androidmanifest", "infoplist", "entitlements", "pbxproj", "xcconfig", "xcodeproj", "permission",
  // build, deploy and infra config
  "dockerfile", "dockercompose", "flytoml", "wrangler", "vercel", "netlify", "procfile", "terraform", "kubernetes", "helm", "makefile", "gradle", "podfile", "codeowners", "dependabot", "renovate",
  // generated and vendored code is never reviewed line by line
  "nodemodules", "vendor",
];
// Short words that would over-match as substrings, matched as whole tokens (camelCase and punctuation split).
const SENSITIVE_TOKENS = new Set(["tos", "iap", "pii", "ads", "adsense", "admob", "tf", "sdk", "dist"]);

function pathTokens(p) {
  return String(p)
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

/**
 * Why a path may not be auto-merged on the tested rung. Superset of classifyRisk's high-risk detection (deny paths,
 * CI, lockfiles, migrations, auth and secret-like names) plus dependency manifests, billing, analytics, privacy and
 * consent, store listing and release files, permission and build config, dotfiles, generated or vendored code.
 * @param {string} file
 * @param {string[]} [denyPaths]
 * @returns {string[]} reasons, empty when the path is not sensitive
 */
export function sensitivePathReasons(file, denyPaths = []) {
  const p = norm(file);
  const out = [];
  if (!p || p.split("/").includes("..")) return [`unsafe or empty path: ${JSON.stringify(String(file))}`];
  if (!checkPaths([p], denyPaths).ok) out.push("deny-listed path");
  if (isCi(p)) out.push("CI or workflow file");
  if (isLockfile(p)) out.push("lockfile");
  if (isManifest(p)) out.push("dependency manifest");
  if (isMigration(p)) out.push("migration");
  if (isSecretLike(p)) out.push("auth or secret-like path");
  const tokens = pathTokens(p);
  if (tokens.some((t) => SECRET_TOKENS.has(t))) out.push("auth or secret-like path (camelCase name)");
  const squashed = p.toLowerCase().replace(/[^a-z0-9]+/g, "");
  const stem = SENSITIVE_STEMS.find((x) => squashed.includes(x));
  if (stem) out.push(`sensitive area (${stem})`);
  const tok = tokens.find((t) => SENSITIVE_TOKENS.has(t));
  if (tok) out.push(`sensitive area (${tok})`);
  if (p.split("/").some((seg) => seg.startsWith("."))) out.push("hidden config file or directory");
  if (/\.min\.(js|css)$/i.test(p) || /\.(map|lock|pb|bin|jar|so|dylib|a|wasm)$/i.test(p)) out.push("generated or binary file");
  return [...new Set(out)];
}

const TEST_DIRS = new Set(["test", "tests", "__tests__", "spec", "specs", "e2e", "__mocks__", "fixtures", "testdata", "testing"]);
const DOC_EXT = /\.(md|mdx|rst|txt|adoc)$/i;

/** @returns {'test_case'|'test_support'|'doc'|'source'} */
export function fileKind(file) {
  const p = norm(file);
  const b = base(p);
  if (/\.(test|spec)\.[^.]+$/i.test(b) || /_tests?\.[^.]+$/i.test(b) || /^test_[^/]+\.[^.]+$/i.test(b) || /[a-z0-9]Tests?\.(swift|kt|java|cs|scala)$/.test(b)) return "test_case";
  const dirs = p.split("/").slice(0, -1).map((x) => x.toLowerCase());
  if (dirs.some((d) => TEST_DIRS.has(d))) return "test_support";
  if (DOC_EXT.test(b) || dirs[0] === "docs") return "doc";
  return "source";
}

const CODE_EXT = new Set(["js", "mjs", "cjs", "jsx", "ts", "tsx", "py", "rb", "go", "rs", "java", "kt", "swift", "cs", "php", "scala", "sh"]);
const GENERIC_STEMS = new Set(["index", "main", "utils", "util", "helpers", "helper", "common", "types", "constants", "config", "app", "init", "mod"]);
const ASSERTION_RE = /\b(assert\w*|expect\w*|should|toBe\w*|toEqual|toThrow|toHaveBeen\w*|verify|XCTAssert\w*|require\.(equal|ok)|t\.(is|ok|equal|deepEqual|throws|true|false))\b\s*[.(]/;
const DISABLE_RE = /(\b(it|test|describe|context)\.(skip|only|todo)\b|\bx(it|describe|test)\s*\(|\bfit\s*\(|\bfdescribe\s*\(|@(Ignore|Disabled)\b|pytest\.mark\.(skip|xfail)|\bt\.skip\b|\bskipTest\b|\bunittest\.skip)/;

function stemOf(file) {
  return base(norm(file)).replace(/\.[^.]*$/, "");
}
function extOf(file) {
  const m = /\.([^./]+)$/.exec(base(norm(file)));
  return m ? m[1].toLowerCase() : "";
}

/**
 * Whether `tree` holds a test case file for this source file: same directory, a test directory next to it, or (for
 * non-generic names only) a top-level test directory. With `loose` any directory counts for a non-generic name (used
 * for the test files inside the PR itself). A name match is a hint, not coverage: see docs/AUTONOMY.md.
 * @param {string} file
 * @param {string[]} tree paths to look in
 * @param {{loose?:boolean}} [opts]
 */
export function hasCounterpartTest(file, tree, { loose = false } = {}) {
  const p = norm(file);
  if (!CODE_EXT.has(extOf(p))) return false;
  const stem = stemOf(p).toLowerCase();
  if (!stem) return false;
  const dir = p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : "";
  const pre = dir ? dir + "/" : "";
  const names = new Set([`${stem}.test`, `${stem}.spec`, `${stem}_test`, `${stem}_tests`, `test_${stem}`, `${stem}test`, `${stem}tests`]);
  for (const t of tree) {
    const q = norm(t);
    if (fileKind(q) !== "test_case") continue;
    if (!names.has(base(q).toLowerCase().replace(/\.[^.]*$/, ""))) continue;
    if (loose && !GENERIC_STEMS.has(stem)) return true;
    const qdir = q.includes("/") ? q.slice(0, q.lastIndexOf("/")) : "";
    const segs = qdir ? qdir.split("/") : [];
    const last = (segs.at(-1) || "").toLowerCase();
    if (qdir === dir) return true;
    if (TEST_DIRS.has(last) && qdir === pre + last) return true;
    if (!GENERIC_STEMS.has(stem) && segs.length && TEST_DIRS.has(segs[0].toLowerCase())) return true;
  }
  return false;
}

/**
 * Pure: is this change set small, clean and evidenced enough for the tested rung? Fails closed on an unknown
 * or incomplete file list. Every failing check adds a code and a reason.
 * @param {{files:object[], repoCfg:object, expectedFileCount?:number, tree?:string[]|null}} input `tree` is the repo
 *   file list at the head sha, only used when release.tested.counterpart_coverage is on (null = unknown)
 * @returns {{ok:boolean, codes:string[], reasons:string[], stats:object}}
 */
export function assessTestedScope({ files, repoCfg, expectedFileCount, tree = null } = {}) {
  const codes = [];
  const reasons = [];
  const add = (c, r) => {
    if (!codes.includes(c)) codes.push(c);
    reasons.push(r);
  };
  const t = { ...TESTED_DEFAULTS, ...(repoCfg?.release?.tested || {}) };
  const deny = repoCfg?.deny_paths || [];
  const list = Array.isArray(files) ? files : [];
  const stats = { files: list.length, lines: 0, source_files: 0, source_lines: 0, test_added: 0, test_deleted: 0, assertion_lines: 0, via: null };
  if (!list.length) add("no_files", "no changed files reported");
  if (!Number.isInteger(expectedFileCount) || expectedFileCount < list.length) add("file_list_incomplete", "the PR's file count is unknown or does not match the list");
  else if (expectedFileCount > list.length) add("file_list_incomplete", `file list incomplete (${list.length} of ${expectedFileCount})`);
  const sourceFiles = [];
  let testRemoved = 0;
  let disabled = 0;
  for (const f of list) {
    const names = [f?.filename, f?.previous_filename].filter(Boolean).map(norm);
    const adds = f?.additions;
    const dels = f?.deletions;
    if (!names.length) {
      add("file_list_incomplete", "a file entry has no name");
      continue;
    }
    if (!Number.isInteger(adds) || !Number.isInteger(dels) || adds < 0 || dels < 0) {
      add("file_list_incomplete", `no line counts for ${names[0]}`);
      continue;
    }
    stats.lines += adds + dels;
    for (const n of names) {
      const why = sensitivePathReasons(n, deny);
      if (why.length) add("sensitive_path", `${n}: ${why.join(", ")}`);
    }
    // A rename counts as the stricter of its two names: source beats test beats doc.
    const kinds = names.map(fileKind);
    const kind = kinds.includes("source") ? "source" : kinds.includes("test_support") ? "test_support" : kinds.includes("test_case") ? "test_case" : "doc";
    if (kind === "source") {
      stats.source_files += 1;
      stats.source_lines += adds + dels;
      sourceFiles.push(names[0]);
    } else if (kind === "test_case") {
      if (f.status === "removed") testRemoved += 1;
      stats.test_added += adds;
      stats.test_deleted += dels;
      for (const line of String(f.patch || "").split("\n")) {
        if (!line.startsWith("+") || line.startsWith("+++")) continue;
        if (ASSERTION_RE.test(line)) stats.assertion_lines += 1;
        if (DISABLE_RE.test(line)) disabled += 1;
      }
    }
  }
  if (stats.lines > t.max_changed_lines) add("diff_too_large", `${stats.lines} changed lines exceeds the tested-rung cap (${t.max_changed_lines})`);
  if (list.length > t.max_files) add("too_many_files", `${list.length} files exceeds the tested-rung cap (${t.max_files})`);
  if (!stats.source_files) add("no_source_change", "no source file changed, so there is nothing for the tested rung to judge");
  if (testRemoved) add("tests_weakened", `${testRemoved} test file(s) deleted`);
  if (stats.test_deleted > stats.test_added) add("tests_weakened", `test files lose more lines (${stats.test_deleted}) than they gain (${stats.test_added})`);
  if (disabled) add("tests_disabled", `${disabled} added line(s) skip, disable or focus tests`);

  // Test evidence: (A) the diff itself carries real tests, or (B, opt-in) every changed source file has a counterpart test file.
  if (stats.source_files) {
    const diffTests = list.filter((f) => fileKind(f?.filename || "") === "test_case" && f.status !== "removed" && f.additions > 0).map((f) => norm(f.filename));
    const uncovered = sourceFiles.filter((n) => !hasCounterpartTest(n, diffTests, { loose: true }));
    const enough = stats.test_added >= 3 && stats.assertion_lines >= 1 && stats.test_added * 4 >= stats.source_lines;
    if (enough && !uncovered.length) stats.via = "test_changes";
    else if (t.counterpart_coverage && Array.isArray(tree) && sourceFiles.every((n) => hasCounterpartTest(n, tree))) stats.via = "counterpart";
    if (!stats.via) {
      let why = `the diff does not carry tests for the source change: needs, for every changed source file, a changed test file of the same name, and at least 3 added test lines, one assertion and test additions of at least a quarter of the ${stats.source_lines} changed source lines (saw ${stats.test_added} added test lines, ${stats.assertion_lines} assertion lines`;
      why += uncovered.length ? `, no matching test change for ${uncovered.slice(0, 3).join(", ")})` : ")";
      if (t.counterpart_coverage) why += Array.isArray(tree) ? "; and not every changed source file has a counterpart test file in the repo" : "; and the repo file list is unknown";
      add("diff_without_tests", why);
    }
  }
  return { ok: codes.length === 0, codes, reasons, stats };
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
 * The commit the worker's tests ran on, from the same trusted header as the tests marker.
 * @param {string} body
 * @returns {string|null} lowercase 40 character sha, or null (no marker, or malformed)
 */
export function parseTestsSha(body) {
  const text = String(body || "").replace(/\r\n?/g, "\n");
  if (!text.startsWith(PR_BODY_MARKER)) return null;
  const cut = text.search(/\n##\s/);
  const header = cut === -1 ? text : text.slice(0, cut);
  const all = [...header.matchAll(/<!--\s*claudevin:tests-sha=([0-9a-fA-F]{40})\s*-->/g)].map((m) => m[1].toLowerCase());
  // Two different shas in one header is tampering or a bug: trust neither.
  return all.length && all.every((x) => x === all[0]) ? all[0] : null;
}

// ------------------------------------------------------------------ the verified rung: verification records

/** Where a verification can come from: a real device ("device") or a test run on a machine that can build ("tests"). */
export const VERIFICATION_KINDS = ["device", "tests"];
export const VERIFICATION_RESULTS = ["pass", "fail"];
/**
 * The line a device runner puts in its record (on its own line) to say the debug APK for exactly this sha was built
 * with assembleDebug. Together with kind=device it lets the policy forgive Major findings that only a successful build
 * settles (see isBuildSettledFinding). A kind=tests record counts without it: tests only run on code that built.
 */
export const BUILD_SETTLED_RECORD_LINE = "Built with assembleDebug at this sha.";
const VERIFICATION_RE = /^<!--[ \t]*claudevin:verified[ \t]+sha=([0-9a-fA-F]{40})[ \t]+kind=(device|tests)[ \t]+result=(pass|fail)[ \t]*-->/;

/**
 * The exact marker line a verifier puts first in its PR comment.
 * @param {{sha:string, kind:'device'|'tests', result:'pass'|'fail'}} input
 * @returns {string}
 */
export function renderVerificationMarker({ sha, kind, result }) {
  if (!/^[0-9a-f]{40}$/i.test(String(sha))) throw new Error("a verification record needs the full 40 character head sha");
  if (!VERIFICATION_KINDS.includes(kind)) throw new Error(`kind must be one of: ${VERIFICATION_KINDS.join(", ")}`);
  if (!VERIFICATION_RESULTS.includes(result)) throw new Error(`result must be one of: ${VERIFICATION_RESULTS.join(", ")}`);
  return `<!-- claudevin:verified sha=${String(sha).toLowerCase()} kind=${kind} result=${result} -->`;
}

/**
 * Read a verification record from a comment body. The marker must open the comment (free text follows it), so a
 * marker quoted in the middle of someone's text is not a record. The marker alone proves nothing: pickVerification
 * also checks who wrote the comment.
 * @param {string} body
 * @returns {{sha:string, kind:'device'|'tests', result:'pass'|'fail'}|null}
 */
export function parseVerificationRecord(body) {
  const m = VERIFICATION_RE.exec(String(body || "").replace(/\r\n?/g, "\n").trimStart());
  return m ? { sha: m[1].toLowerCase(), kind: m[2], result: m[3] } : null;
}

/**
 * Decide what the PR's comments say about the CURRENT head sha. Only comments by an allowed actor count (anyone can
 * paste the marker). Per kind the newest record for the head wins, so a later fail beats an earlier pass and a later
 * pass answers an earlier fail of the same kind; any kind whose latest record fails makes the whole verification
 * failed. Records for another sha are stale: a newer push invalidates every earlier record.
 * @param {object[]} comments GitHub issue comments
 * @param {{allowedActors:string[], headSha:string}} opts
 * `build_settled` is true only for a valid verification where a passing record of the head sha states the build
 * succeeded: kind=tests, or kind=device with the BUILD_SETTLED_RECORD_LINE on a line of its own after the marker.
 * @returns {{state:'none'|'stale'|'failed'|'valid', head_sha:string|null, kinds:string[], author:string|null, build_settled:boolean}}
 */
export function pickVerification(comments, { allowedActors = [], headSha = "" } = {}) {
  const head = String(headSha).toLowerCase();
  const mine = (Array.isArray(comments) ? comments : [])
    .map((c, i) => ({ c, i, rec: allowedActors.includes(c?.user?.login) ? parseVerificationRecord(c?.body) : null }))
    .filter((x) => x.rec);
  if (!mine.length) return { state: "none", head_sha: null, kinds: [], author: null, build_settled: false };
  const current = mine.filter((x) => x.rec.sha === head);
  if (!current.length) return { state: "stale", head_sha: null, kinds: [], author: null, build_settled: false };
  const when = (x) => String(x.c.updated_at || x.c.created_at || "");
  const latest = new Map();
  for (const x of current.sort((a, b) => when(a).localeCompare(when(b)) || a.i - b.i)) latest.set(x.rec.kind, x);
  const last = [...latest.values()];
  const failed = last.find((x) => x.rec.result === "fail");
  const shown = failed || last.at(-1);
  return {
    state: failed ? "failed" : "valid",
    head_sha: head,
    kinds: last.filter((x) => x.rec.result === (failed ? "fail" : "pass")).map((x) => x.rec.kind),
    author: shown.c.user?.login ?? null,
    build_settled: !failed && last.some((x) => x.rec.kind === "tests" || recordStatesBuild(x.c.body)),
  };
}

/**
 * The report of the failed verification of the CURRENT head sha: the text after the marker line of the newest failing
 * record by an allowed actor, when that kind's latest record for the head is a fail (same rule as pickVerification).
 * @param {object[]} comments GitHub issue comments
 * @param {{allowedActors:string[], headSha:string}} opts
 * @returns {{kind:string, text:string}|null}
 */
export function failedVerificationReport(comments, { allowedActors = [], headSha = "" } = {}) {
  const head = String(headSha).toLowerCase();
  const current = (Array.isArray(comments) ? comments : [])
    .map((c, i) => ({ c, i, rec: allowedActors.includes(c?.user?.login) ? parseVerificationRecord(c?.body) : null }))
    .filter((x) => x.rec && x.rec.sha === head);
  const when = (x) => String(x.c.updated_at || x.c.created_at || "");
  const latest = new Map();
  for (const x of current.sort((a, b) => when(a).localeCompare(when(b)) || a.i - b.i)) latest.set(x.rec.kind, x);
  const failed = [...latest.values()].filter((x) => x.rec.result === "fail").at(-1);
  if (!failed) return null;
  const text = String(failed.c.body || "").replace(/\r\n?/g, "\n").trimStart().split("\n").slice(1).join("\n").trim();
  return { kind: failed.rec.kind, text };
}

/** True when a record comment has the build sentence as a whole line after its marker line. */
function recordStatesBuild(body) {
  const lines = String(body || "").replace(/\r\n?/g, "\n").trimStart().split("\n").slice(1);
  return lines.some((l) => l.trim() === BUILD_SETTLED_RECORD_LINE);
}

const MAX_UNVERIFIABLE_FINDING_CHARS = 400;

/**
 * How many of a review's Major findings only say the work could not be built or tested (the review environment had
 * no toolchain), which a verification record answers. Reuses the router's conservative heuristic
 * (router/autofix.mjs isUnverifiableFinding) and is stricter on top: a long bullet may carry a real defect next to
 * the disclaimer, so it never counts, and when the bullets cannot be matched one to one with the declared Major
 * count nothing counts. Blockers are never discounted.
 * @param {string} body review body
 * @param {number} declaredMajors the "#### Major (n)" count
 * @returns {number}
 */
export function unverifiableMajorCount(body, declaredMajors) {
  const majors = extractBlockingFindings(body).filter((f) => f.severity === "major");
  if (!majors.length || majors.length !== declaredMajors) return 0;
  return majors.filter((f) => f.text.length <= MAX_UNVERIFIABLE_FINDING_CHARS && isUnverifiableFinding(f.text)).length;
}

// ---- build_settled: findings a successful build answers

const MAX_BUILD_SETTLED_FINDING_CHARS = 1000;

// A sentence that says nobody compiled/built it, or that the reviewer could not confirm it.
const BS_NO_BUILD = [
  /\b(?:nobody|no\s*one|none)\b[^.\n]{0,40}\b(?:compiled|built|type-?checked|verified)\b/i,
  /\b(?:never|not|n't|hasn't|haven't|has\s+not|have\s+not)\s+(?:yet\s+)?(?:been\s+)?(?:compiled|built|type-?checked|verified)\b/i,
  /\bun-?compiled\b/i,
  /\b(?:could\s+not|couldn't|cannot|can't|unable\s+to)\s+(?:compile|build|confirm|verify|type-?check)\b/i,
  /\b(?:could\s+not|couldn't|cannot|can't|unable\s+to|did\s+not|didn't)\s+run\s+(?:gradle|gradlew|the\s+build|a\s+build|the\s+compiler)\b/i,
];
// A sentence whose only claim is that the code may not compile: a missing import, or a compile failure stated as a
// condition ("neither will compile", "only compiles if", "won't compile if"). Exactly what a successful build answers.
const BS_COMPILE_DOUBT = [
  /\b(?:will\s+not|won't|would\s+not|wouldn't|does\s+not|doesn't|do\s+not|don't|may\s+not|might\s+not|neither\s+will|nor\s+will|fails?\s+to|failing\s+to)\s+(?:compile|build|resolve)\b/i,
  /\bonly\s+(?:compiles?|builds?|resolves?)\s+if\b/i,
  /\b(?:adds?|added|has|have|with)\s+no\s+`?import\b/i,
  /\b(?:missing|no)\s+`?import(?:s|\s+statements?)?\b/i,
];
// A sentence that only points the finding at more files: "The same applies to HistoryScreen.kt."
const BS_SAME_FOR = /^(?:the\s+)?same\s+(?:applies|goes|holds|is\s+true)\s+(?:to|for)\s+[`\w./,\s-]+\.?$|^same\s+for\s+[`\w./,\s-]+\.?$/i;
// Test sources: a debug build of the app (assembleDebug) does not compile them, so it settles nothing about them.
const BS_TEST_SOURCE = /(?:^|\/)src\/(?:test|androidTest|testDebug|testRelease)\//;
// A sentence that assumes an API, signature or type exists: exactly what the compiler checks.
const BS_API_NOUN = /\b(?:exists?|signatures?|types?|non-?null|nullable|import(?:s|ed)?|overloads?|parameters?|arguments?|methods?|functions?|class(?:es)?|propert(?:y|ies)|fields?|constructors?|symbols?|members?|API|visib\w*|resolves?)\b/i;
const BS_ASSUME = [/\bassum(?:es|ed|ing|ption|ptions)\b/i, /\b(?:may|might|could|does|do)(?:\s+not|n't)\s+exist\b/i];
// A sentence that only tells the reader to build or to check the API.
const BS_INSTRUCT = [
  /\b(?:run|execute|check|verify|confirm)\b[^\n]{0,100}\b(?:gradlew|compile\w*|build|assemble\w*|API|signatures?|exists?|types?|imports?)\b/i,
  /\b(?:do\s+not|don't|should\s+not|shouldn't|not)\s+merge\b[^\n]{0,60}\b(?:compiled|built|verified|compiles|builds)\b/i,
];
// Anything that is a claim about what the code does when it runs, or touches a sensitive area. One hit keeps the
// finding blocking. Deliberately broad: a false hit costs one human look, a miss costs a bad merge.
const BS_BEHAVIOUR = new RegExp(
  "\\b(?:" +
    [
      "crash\\w*", "leak\\w*", "race", "races", "racy", "deadlock\\w*", "wrong\\w*", "incorrect\\w*", "security", "insecure", "vulnerab\\w*",
      "permission\\w*", "data\\s+loss", "lose", "loses", "lost", "inject\\w*", "token\\w*", "secret\\w*", "password\\w*", "credential\\w*", "api\\s*keys?",
      "delet\\w*", "remov\\w*", "overwrit\\w*", "overwrote", "corrupt\\w*", "infinite", "loops?", "regress\\w*", "null\\s*pointer\\w*", "NPE", "NullPointerException",
      "ANR", "runtime", "exceptions?", "stale", "duplicat\\w*", "bugs?", "break", "breaks", "broken", "silently", "drops?", "dropped", "unbounded", "threads?", "concurren\\w*",
      "synchroni[sz]\\w*", "memory", "battery", "privacy", "PII", "auth\\w*", "login", "payments?", "billing", "purchas\\w*", "charg\\w*", "misleading", "unsafe",
    ].join("|") +
    ")\\b",
  "i",
);

/**
 * True when a finding's only point is "this was never compiled / assumes this API, signature or type exists", which a
 * successful build of exactly this commit answers. Stricter than isUnverifiableFinding (router/autofix.mjs) and
 * meant only for use next to a verification record that states the build succeeded. EVERY sentence must be a
 * no-build statement, an API/signature/type assumption, a compile doubt (a missing import, "won't compile",
 * "only compiles if"), an instruction to build or check the API, or "the same applies to <files>"; at least one must
 * be of the first three kinds; a finding about a test source file (src/test, src/androidTest) never counts, because
 * assembleDebug does not compile tests; and no word that claims concrete behaviour (crash, leak, race, wrong result,
 * security, permission, data loss, injection, token, secret, delete, overwrite, runtime, ...) may appear.
 * @param {string} text one finding
 * @returns {boolean}
 */
export function isBuildSettledFinding(text) {
  let t = String(text || "").replace(/\s+/g, " ").trim();
  if (!t || t.length > MAX_BUILD_SETTLED_FINDING_CHARS) return false;
  const lead = /^`([^`]+)`:\s*/.exec(t);
  if (lead && BS_TEST_SOURCE.test(lead[1])) return false;
  t = t.replace(/^`[^`]+`:\s*/, ""); // the leading "`path/File.kt`:" the reviewer adds
  t = t.replace(/\b(?:e\.g|i\.e|etc)\./gi, "x");
  if (BS_BEHAVIOUR.test(t.replace(/\bfail(?:s|ed|ing)?\s+to\s+(?:compile|build|resolve)\b/gi, "x"))) return false;
  const sentences = t.split(/(?<=[.!?])\s+/).filter(Boolean);
  if (!sentences.length) return false;
  let core = false;
  for (const sentence of sentences) {
    const noBuild = BS_NO_BUILD.some((re) => re.test(sentence));
    const assume = BS_ASSUME.some((re) => re.test(sentence)) && BS_API_NOUN.test(sentence);
    const instruct = BS_INSTRUCT.some((re) => re.test(sentence));
    const doubt = BS_COMPILE_DOUBT.some((re) => re.test(sentence));
    const sameFor = BS_SAME_FOR.test(sentence.trim());
    if (!noBuild && !assume && !instruct && !doubt && !sameFor) return false;
    if (noBuild || assume || doubt) core = true;
  }
  return core;
}

/**
 * How many of a review's Major findings are build_settled (see isBuildSettledFinding) and NOT already counted by
 * unverifiableMajorCount, so the two classes never double count. Same one-to-one bullet matching rule: when the
 * "#### Major (n)" count does not match the readable bullets, nothing counts. Blockers never count.
 * @param {string} body review body
 * @param {number} declaredMajors
 * @returns {number}
 */
export function buildSettledMajorCount(body, declaredMajors) {
  const majors = extractBlockingFindings(body).filter((f) => f.severity === "major");
  if (!majors.length || majors.length !== declaredMajors) return 0;
  return majors.filter((f) => !(f.text.length <= MAX_UNVERIFIABLE_FINDING_CHARS && isUnverifiableFinding(f.text)) && isBuildSettledFinding(f.text)).length;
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
 * Names of the deterministic review checks that FAIL in a review body ("Deny-listed paths", "Secret scan of the diff",
 * "Diff size"), in order.
 * @param {string} body
 * @returns {string[]}
 */
export function failedDeterministicChecks(body) {
  const re = /^- (Deny-listed paths|Secret scan of the diff|Diff size): FAIL/gim;
  const text = String(body || "").replace(/\r\n?/g, "\n");
  return [...text.matchAll(re)].map((m) => m[1]);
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
    // Which deterministic checks failed, by name. Only read by the verified rung with an owner approval.
    failed_checks: failedDeterministicChecks(r.body),
    // Only read by the verified rung, and only when a valid verification record exists.
    env_majors: unverifiableMajorCount(r.body, p.majors),
    // Also only read by the verified rung, and only with a valid record that states the build succeeded.
    build_majors: buildSettledMajorCount(r.body, p.majors),
  };
}

/**
 * Findings the verified rung still counts against a PR: Blockers, and Majors it does not forgive against this
 * verification (same arithmetic as mayAutoMergeVerified). For callers that must agree with the gate without running it,
 * such as the PR tag keeper. A missing or non-numeric count counts as one finding, as on the medium rungs.
 * @param {ReturnType<typeof pickHarnessReview>} review
 * @param {{state:string, build_settled?:boolean}|null} verification from pickVerification
 * @returns {{blockers:number, majors:number}}
 */
export function unforgivenFindings(review, verification) {
  if (!review) return { blockers: 0, majors: 0 };
  const blockers = Number.isInteger(review.blockers) ? review.blockers : 1;
  if (!Number.isInteger(review.majors)) return { blockers, majors: 1 };
  const recordOk = verification?.state === "valid";
  const env = recordOk && Number.isInteger(review.env_majors) && review.env_majors > 0 ? Math.min(review.env_majors, review.majors) : 0;
  const build = recordOk && verification.build_settled === true && Number.isInteger(review.build_majors) && review.build_majors > 0 ? Math.min(review.build_majors, review.majors - env) : 0;
  return { blockers, majors: Math.max(0, review.majors - env - build) };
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
  // A GitHub Actions job that never ran because of billing (flagged by lib/billing-checks.mjs) takes the state of the
  // `local-ci` commit status on the same sha: success drops it, pending/failure carry over, none leaves it a failure.
  // Those entries carry `billing: true` so the fix loop and tag keeper do not treat them as work.
  const local = statuses.find((s) => s && s.context === LOCAL_CI_CONTEXT);
  const localState = !local ? null : local.state === "success" ? "success" : local.state === "pending" ? "pending" : "failure";
  for (const c of check_runs) {
    if (c && c.billing_blocked === true) {
      if (localState === "success") continue;
      out.push({ name: String(c.name || "check"), state: localState === "pending" ? "pending" : "failure", billing: true });
      continue;
    }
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
  return evaluate(input, "low");
}

/**
 * The medium-risk rung (autonomy "auto_merge_tested"). Same pure shape as mayAutoMerge, but it accepts only
 * `medium` risk and asks for much more: see docs/AUTONOMY.md "The tested rung". Extra input:
 * @param {object} input everything mayAutoMerge takes, plus:
 * @param {string|null} input.testedSha commit sha the worker's tests ran on (parseTestsSha)
 * @param {boolean|null} input.ciPresent whether the repo has CI workflows (only read when `checks` is empty)
 * @param {{ok:boolean, codes:string[], reasons:string[]}} input.scope result of assessTestedScope()
 * @param {{category:string|null}} input.change result of classifyChange()
 * @param {number} input.mediumMergesToday auto-merged medium PRs in this repo in the last 24 hours
 * @returns {{ok:boolean, reasons:string[], codes:string[]}}
 */
export function mayAutoMergeTested(input = {}) {
  return evaluate(input, "tested");
}

/**
 * The verified rung (autonomy "auto_merge_verified"). Same pure shape as mayAutoMergeTested, but the hard evidence is a
 * verification record posted by a machine that can build and test (a phone, an Android toolchain) instead of the
 * worker's own marker: see docs/AUTONOMY.md "The verified rung". Medium risk only. Extra input:
 * @param {object} input everything mayAutoMerge takes (`testsPassed` is only used to refuse a recorded failure), plus:
 * @param {{state:string, head_sha?:string|null, author?:string|null}|null} input.verification result of pickVerification()
 * @param {{category:string|null}} input.change result of classifyChange()
 * @param {boolean} [input.ownerApproved] the newest owner decision on the PR is `approve` (lib/owner-decision.mjs). The
 *   owner then accepts the risk class (low, medium or high), a restricted_change category, Blocker and Major findings,
 *   and a deny-listed path in the deterministic checks. Everything else still holds: the verification record for this
 *   head, CI, mergeability, hold labels, the autonomy level, the breaker, the secret scan and size checks, and the
 *   self_change hard floor.
 * @returns {{ok:boolean, reasons:string[], codes:string[], forgiven:{unverifiable:number, build_settled:number}}} `forgiven` is
 *   how many Major findings were forgiven, per class, for the ledger and the merge comment
 */
export function mayAutoMergeVerified(input = {}) {
  return evaluate(input, "verified");
}

function evaluate(input, rung) {
  const tested = rung === "tested";
  const verified = rung === "verified";
  const medium = tested || verified; // the two medium-risk rungs share the strict gates
  // The owner's approval only counts on the verified rung: it never relaxes the low-risk or tested rungs.
  const approved = verified && input?.ownerApproved === true;
  const codes = [];
  const reasons = [];
  let forgiven = { unverifiable: 0, build_settled: 0 };
  const block = (code, why) => {
    codes.push(code);
    reasons.push(why);
  };
  try {
    const { pr, review, checks, testsPassed, repoCfg, risk, breaker = false, changesRequested = false } = input;
    const nowMs = input.now === undefined ? NaN : input.now instanceof Date ? input.now.getTime() : new Date(input.now).getTime();
    const rel = repoCfg?.release || {};

    if (tested) {
      if (repoCfg?.autonomy !== "auto_merge_tested") block("autonomy_not_tested", `autonomy is ${JSON.stringify(repoCfg?.autonomy ?? null)}, not "auto_merge_tested"`);
    } else if (verified) {
      if (repoCfg?.autonomy !== "auto_merge_verified") block("autonomy_not_verified", `autonomy is ${JSON.stringify(repoCfg?.autonomy ?? null)}, not "auto_merge_verified"`);
    } else if (!LOW_RUNG_LEVELS.includes(repoCfg?.autonomy)) {
      block("autonomy_draft_only", `autonomy is ${JSON.stringify(repoCfg?.autonomy ?? null)}, not "auto_merge_low_risk"`);
    }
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
    if (medium ? pr.mergeable !== true : pr.mergeable === false) block("not_mergeable", medium ? "GitHub does not report the PR as cleanly mergeable (conflicts or not computed yet)" : "GitHub reports merge conflicts");

    if (approved) {
      if (!["low", "medium", "high"].includes(risk?.risk)) block("risk_unknown", `risk is ${risk?.risk ?? "unknown"}; the owner's approval covers low, medium and high risk only`);
    } else if (medium) {
      if (risk?.risk !== "medium") block("risk_not_medium", `risk is ${risk?.risk ?? "unknown"}; this rung only handles medium risk (low goes through the low-risk rung, high never auto-merges)`);
    } else if (risk?.risk !== "low") {
      block("risk_not_low", `risk is ${risk?.risk ?? "unknown"}, only low risk may auto-merge`);
    }

    const updated = Date.parse(pr.updated_at || "");
    if (Number.isNaN(nowMs) || Number.isNaN(updated)) block("clock_unknown", "cannot tell how recently the PR changed");
    else if (nowMs - updated < SETTLE_MS) block("recently_updated", "the PR changed in the last 10 minutes; waiting for CI to settle");
    if (tested) {
      const maxAgeDays = Number.isInteger(rel.tested?.max_age_days) && rel.tested.max_age_days > 0 ? Math.min(rel.tested.max_age_days, TESTED_DEFAULTS.max_age_days) : TESTED_DEFAULTS.max_age_days;
      const created = Date.parse(pr.created_at || "");
      if (Number.isNaN(nowMs) || Number.isNaN(created)) block("age_unknown", "cannot tell how old the PR is");
      else if (nowMs - created > maxAgeDays * 24 * 3600 * 1000) block("pr_too_old", `the PR is older than ${maxAgeDays} days; the base branch has likely moved on, so it needs a fresh run`);
    }

    // Review gates.
    if (!review) {
      block("no_review", "no harness review by an allowed actor exists");
    } else {
      if (!(repoCfg?.allowed_actors || []).includes(review.author)) block("review_author_not_allowed", "the review was not written by an allowed actor");
      const known = [review.head_sha, review.commit_id].filter(Boolean).map((s) => String(s).toLowerCase());
      if (!known.length || known.some((s) => s !== sha.toLowerCase())) block("stale_review", "the review is for a different head sha than the PR head");
      // The medium rungs never relax the findings gates, whatever require_reviewer_clean says.
      if (medium || rel.require_reviewer_clean !== false) {
        if (review.model_ok !== true) block("review_incomplete", "the review did not include a model review (it was skipped)");
        // The medium rungs also treat a missing or non-numeric count as a finding.
        const bad = (n) => (medium ? !Number.isInteger(n) || n > 0 : (n || 0) > 0);
        if (!approved && bad(review.blockers)) block("blocker_finding", `the review has ${review.blockers} blocker finding(s)`);
        // The verified rung forgives two classes of Major finding, and only against a valid verification record for this
        // head sha. "unverifiable": the review environment could not build or test (env_majors). "build_settled": the
        // finding only doubts that the code compiles or that an API, signature or type exists, which a successful
        // build answers (build_majors); this class additionally needs the record to state the build succeeded.
        // Blockers are never forgiven.
        const recordOk = verified && input.verification?.state === "valid" && Number.isInteger(review.majors);
        const envForgiven = recordOk && Number.isInteger(review.env_majors) && review.env_majors > 0 ? Math.min(review.env_majors, review.majors) : 0;
        const buildRecord = recordOk && input.verification.build_settled === true;
        const buildForgiven = buildRecord && Number.isInteger(review.build_majors) && review.build_majors > 0 ? Math.min(review.build_majors, review.majors - envForgiven) : 0;
        forgiven = { unverifiable: envForgiven, build_settled: buildForgiven };
        const forgivenTotal = envForgiven + buildForgiven;
        if (!approved && bad(Number.isInteger(review.majors) ? review.majors - forgivenTotal : review.majors)) {
          const parts = [];
          if (envForgiven) parts.push(`${envForgiven} only say the work could not be built or tested`);
          if (buildForgiven) parts.push(`${buildForgiven} only doubt that it builds, settled by the verified build`);
          const unsettled = recordOk && !buildRecord && Number.isInteger(review.build_majors) && review.build_majors > 0;
          block(
            "major_finding",
            `the review has ${review.majors} major finding(s)${parts.length ? ` (forgiven: ${parts.join("; ")})` : ""}${unsettled ? ` (${review.build_majors} look settled by a build, but the verification record does not state the build succeeded: it needs the line "${BUILD_SETTLED_RECORD_LINE}" or kind=tests)` : ""}`,
          );
        }
        // With the owner's approval a deny-listed path (the high-risk class it accepts) is not a failure; the secret
        // scan and the size check still are, and so is a review whose checks cannot be read.
        const ownerAccepted = approved && review.deterministic_ok !== true && Array.isArray(review.failed_checks) && review.failed_checks.length > 0 && review.failed_checks.every((c) => c === "Deny-listed paths");
        if (!ownerAccepted && (medium ? review.deterministic_ok !== true : review.deterministic_ok === false)) block("review_checks_failed", "a deterministic review check failed");
        if (review.tests_ok === false) block("tests_failed", "the review states the tests are failing");
      }
    }

    // CI and test evidence.
    if (testsPassed === false) block("tests_marker_failed", "the worker recorded failing tests");
    if (tested) {
      testedEvidence(input, sha, block);
    } else if (verified) {
      verifiedEvidence(input, block);
    } else if (!Array.isArray(checks)) {
      block("checks_unavailable", "check results could not be read");
    } else if (checks.length === 0) {
      if (testsPassed !== true) block("no_tests_evidence", "the repo has no checks on this sha and the worker test marker is missing");
    } else {
      const failing = checks.filter((c) => c.state === "failure" || !(PASSING.has(c.state) || c.state === "pending"));
      const pending = checks.filter((c) => c.state === "pending");
      if (failing.length) block("checks_failing", `failing check(s): ${failing.map((c) => c.name).slice(0, 5).join(", ")}`);
      if (pending.length) block("checks_pending", `pending check(s): ${pending.map((c) => c.name).slice(0, 5).join(", ")}`);
    }
    if (tested) testedExtras(input, block);
    if (verified) verifiedExtras({ ...input, approved }, sha, block);
  } catch (err) {
    block("policy_error", `policy evaluation failed: ${String(err?.message || err).slice(0, 120)}`);
  }
  return verified ? { ok: codes.length === 0, reasons, codes, forgiven } : { ok: codes.length === 0, reasons, codes };
}

/** Hard evidence the tests ran on THIS head and CI (if any) agrees. Anything unknown blocks. */
function testedEvidence({ checks, testsPassed, testedSha, ciPresent }, sha, block) {
  if (testsPassed !== true && testsPassed !== false) block("tests_marker_missing", "the PR body has no readable worker marker <!-- claudevin:tests=pass --> in its header");
  if (!HEX.test(String(testedSha || "")) || String(testedSha).toLowerCase() !== sha.toLowerCase()) {
    block("tests_not_on_head", "the worker's tests did not run on this head sha (no <!-- claudevin:tests-sha=... --> marker for it, so a later push is untested)");
  }
  if (!Array.isArray(checks)) {
    block("checks_unavailable", "check results could not be read");
  } else if (checks.length === 0) {
    if (ciPresent !== false) block("ci_not_reported", ciPresent === true ? "the repo has CI workflows but no check ran on this sha" : "could not tell whether the repo has CI, and no check ran on this sha");
  } else {
    const failing = checks.filter((c) => c.state === "failure" || !(PASSING.has(c.state) || c.state === "pending"));
    const pending = checks.filter((c) => c.state === "pending");
    const other = checks.filter((c) => c.state !== "success" && !failing.includes(c) && !pending.includes(c));
    if (failing.length) block("checks_failing", `failing check(s): ${failing.map((c) => c.name).slice(0, 5).join(", ")}`);
    if (pending.length) block("checks_pending", `pending check(s): ${pending.map((c) => c.name).slice(0, 5).join(", ")}`);
    if (other.length) block("checks_not_success", `check(s) that did not report success (skipped or neutral): ${other.map((c) => c.name).slice(0, 5).join(", ")}`);
  }
}

/**
 * CI evidence for the verified rung: no check may fail or still be running, and the checks must be readable. No checks
 * at all is fine (the verification record is the evidence), and skipped or neutral checks count as passing.
 */
function verifiedEvidence({ checks }, block) {
  if (!Array.isArray(checks)) {
    block("checks_unavailable", "check results could not be read");
    return;
  }
  const failing = checks.filter((c) => c.state === "failure" || !(PASSING.has(c.state) || c.state === "pending"));
  const pending = checks.filter((c) => c.state === "pending");
  if (failing.length) block("checks_failing", `failing check(s): ${failing.map((c) => c.name).slice(0, 5).join(", ")}`);
  if (pending.length) block("checks_pending", `pending check(s): ${pending.map((c) => c.name).slice(0, 5).join(", ")}`);
}

/** Gates only the verified rung has: config fit, the verification record for THIS head sha, and the owner-category floor. */
function verifiedExtras({ repoCfg, verification, change, approved }, sha, block) {
  for (const p of verifiedRungProblems(repoCfg)) block("revert_disabled", p);
  const v = verification && typeof verification === "object" ? verification : null;
  if (!v || v.state === "none" || !["stale", "failed", "valid"].includes(v.state)) {
    block("no_verification", "no verification record (<!-- claudevin:verified sha=... kind=device|tests result=pass -->) by an allowed actor exists");
  } else if (v.state === "stale" || (v.state === "valid" && String(v.head_sha || "").toLowerCase() !== sha.toLowerCase())) {
    block("stale_verification", "the verification records are for a different head sha than the PR head (a push since invalidates them)");
  } else if (v.state === "failed") {
    block("verification_failed", `the latest verification of this head sha recorded a failure${v.kinds?.length ? ` (${v.kinds.join(", ")})` : ""}`);
  } else if (!(repoCfg?.allowed_actors || []).includes(v.author)) {
    block("no_verification", "the verification record was not written by an allowed actor");
  }
  if (!change || typeof change !== "object" || !("category" in change)) block("change_unclassified", "the change category was not determined");
  // The owner's approval answers a restricted_change; self_change is a hard floor it never answers.
  else if (change.category && !(approved && change.category === "restricted_change")) block("owner_category", `the change is a ${change.category} and always needs a human`);
}

/** Gates only the tested rung has: config fit, scope, owner-category, and the one-per-day cap. */
function testedExtras({ repoCfg, scope, change, mediumMergesToday }, block) {
  for (const p of testedRungProblems(repoCfg)) {
    block(p.startsWith("test_commands") ? "no_test_commands" : p.startsWith("release.revert") ? "revert_disabled" : "post_merge_check_missing", p);
  }
  if (!scope || typeof scope !== "object" || !Array.isArray(scope.codes)) {
    block("scope_unknown", "the diff scope was not assessed");
  } else {
    scope.codes.forEach((c, i) => block(c, scope.reasons?.[i] || c));
  }
  if (!change || typeof change !== "object" || !("category" in change)) block("change_unclassified", "the change category was not determined");
  else if (change.category) block("owner_category", `the change is a ${change.category} and always needs a human`);
  if (!Number.isInteger(mediumMergesToday) || mediumMergesToday < 0) block("daily_cap_unknown", "could not count today's medium merges");
  else if (mediumMergesToday >= 1) block("daily_cap_reached", "a medium-risk PR was already auto-merged in this repo in the last 24 hours (limit 1 a day)");
}

/** Codes that only mean "not yet": the answer may change without anyone editing anything. */
export const TRANSIENT_CODES = new Set(["no_review", "stale_review", "checks_pending", "recently_updated", "checks_unavailable", "no_verification", "stale_verification"]);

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
