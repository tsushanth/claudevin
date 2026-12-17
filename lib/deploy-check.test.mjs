import test from "node:test";
import assert from "node:assert/strict";
import { renderReview } from "../knowledge/reviewer.mjs";
import { renderVerificationMarker } from "../factory/policy.mjs";
import { renderDecisionComment } from "./owner-decision.mjs";
import {
  extractTestSteps,
  stepsFromTitle,
  deployCheckDecision,
  renderDeployCheckComment,
  parseDeployCheckComment,
  findDeployCheckComment,
  assessMergedPr,
  deployNotes,
  renderDeployNotes,
  recordCheck,
  parseCheckedComment,
  DEPLOY_CHECK_MARKER,
  ciAtHead,
} from "./deploy-check.mjs";

const REPO = "acme/widgets";
const SHA = "a".repeat(40);
const OLD = "b".repeat(40);
const RC = { allowed_actors: ["alice"], label: "claude-agent", pr_tags: { enabled: true }, reviewer: { enabled: true }, deny_paths: [] };
const CHECKS = { paths: { ok: true, violations: [] }, secrets: { ok: true, kinds: [], count: 0 }, size: { ok: true, total: 10, limit: 150 } };

const BODY = [
  "<!-- claudevin:pr -->",
  "Draft pull request opened by claudevin.",
  "",
  "## Agent summary (written by the model, not verified)",
  "",
  "I added a share button to the result card.",
  "",
  "To verify, run `./gradlew :app:assembleDebug` from `android/`, then translate something, tap Share, and check the sheet. Nothing else changes.",
  "",
  "## Tests",
  "",
  "To test, this line is outside the summary and must not count.",
].join("\n");

// ---- steps from the body

test("extractTestSteps takes the agent's own 'To verify,' / 'To test,' sentences from the Agent summary only", () => {
  assert.deepEqual(extractTestSteps(BODY), ["To verify, run `./gradlew :app:assembleDebug` from `android/`, then translate something, tap Share, and check the sheet."]);
  const two = "## Agent summary\n\nDone. To test the fix, open Settings and toggle Dark mode. To verify: the app restarts dark.\n- To test, swipe back with text typed.\n";
  assert.deepEqual(extractTestSteps(two), ["To test the fix, open Settings and toggle Dark mode.", "To verify: the app restarts dark.", "To test, swipe back with text typed."]);
  // Not at a sentence start, no summary section, nothing there: no steps.
  assert.deepEqual(extractTestSteps("## Agent summary\n\nI wanted to verify, but could not.\n"), []);
  assert.deepEqual(extractTestSteps("To verify, run it."), []);
  assert.deepEqual(extractTestSteps(""), []);
  assert.deepEqual(extractTestSteps(null), []);
  // A dot inside a backtick span does not end the sentence; a long sentence is cut.
  assert.deepEqual(extractTestSteps("## Agent summary\nTo verify, run `a. b` then look. Next."), ["To verify, run `a. b` then look."]);
  assert.ok(extractTestSteps(`## Agent summary\nTo verify, ${"x".repeat(900)}.`)[0].length <= 500);
});

test("stepsFromTitle falls back to the title without the Idea: prefix", () => {
  assert.deepEqual(stepsFromTitle("Idea: Add a share button"), ["Try the change the title describes: Add a share button"]);
  assert.deepEqual(stepsFromTitle(""), []);
});

// ---- the decision rule

const tests = { state: "valid", kinds: ["tests"], author: "alice" };
const device = { state: "valid", kinds: ["device"], author: "alice" };
const clean = { blockers: 0, majors: 0, findings: [] };
const plain = { category: null, reasons: [] };

test("no check only when a kind=tests pass at the merged head, no approval, no findings and no restricted area all hold", () => {
  const ok = deployCheckDecision({ headSha: SHA, verification: tests, approvals: [], review: clean, change: plain });
  assert.equal(ok.needed, false);
  assert.match(ok.evidence, /kind=tests at the merged commit aaaaaaa by alice/);
  // tests + device: the tests exercised it.
  assert.equal(deployCheckDecision({ headSha: SHA, verification: { ...tests, kinds: ["device", "tests"] }, review: clean, change: plain }).needed, false);
  // No review at all (reviewer off) is not itself a reason.
  assert.equal(deployCheckDecision({ headSha: SHA, verification: tests, review: null, change: plain }).needed, false);
});

test("each failed condition alone makes a check needed, with a plain reason", () => {
  const cases = [
    [{ verification: device }, /Only a launch smoke test ran \(installed, alive 12 s, no crash, screen not blank\); the feature itself was not exercised/],
    [{ verification: { state: "none", kinds: [] } }, /No test record exists for the merged commit/],
    [{ verification: { state: "stale", kinds: [] } }, /records are for older commits/],
    [{ verification: { state: "failed", kinds: ["tests"] } }, /latest test of the merged commit failed/],
    [{ approvals: [{ at: "2026-12-15T10:00:00Z", note: "fine by me" }] }, /owner approved it on 2026-12-15.*note: fine by me/],
    [{ review: { blockers: 0, majors: 1, findings: [{ severity: "major", text: "`A.kt`: no import for Share, neither will compile" }] } }, /1 review finding open.*Major: `A\.kt`: no import for Share/],
    [{ change: { category: "restricted_change", reasons: ["mentions billing"] } }, /Restricted area or high risk: mentions billing/],
    [{ change: { category: "restricted_change", reasons: ["the release policy classed it high risk (deny path, CI, lockfile, migration, auth or secret-like path)"] } }, /high risk/],
    [{ change: { category: "self_change", reasons: ["touches the factory itself: factory/policy.mjs"] } }, /changes the factory itself \(factory\/policy\.mjs\)/],
  ];
  for (const [over, re] of cases) {
    const d = deployCheckDecision({ headSha: SHA, verification: tests, approvals: [], review: clean, change: plain, ...over });
    assert.equal(d.needed, true, String(re));
    assert.match(d.reasons.join("\n"), re);
  }
  const smoke = deployCheckDecision({ headSha: SHA, verification: device, review: clean, change: plain });
  assert.match(smoke.evidence, /kind=device.*launch smoke test/);
});

// ---- the comment

test("the deploy-check comment starts with the marker and reads back to the same steps, reasons and evidence", () => {
  const body = renderDeployCheckComment({ repo: REPO, number: 7, steps: ["To verify, tap Share."], reasons: ["Only a launch smoke test ran."], evidence: "passing record kind=device" });
  assert.equal(body.split("\n")[0], DEPLOY_CHECK_MARKER);
  assert.match(body, /agentctl checked acme\/widgets 7 pass/);
  assert.deepEqual(parseDeployCheckComment(body), { steps: ["To verify, tap Share."], reasons: ["Only a launch smoke test ran."], evidence: "passing record kind=device" });
  assert.equal(parseDeployCheckComment(`hello\n${body}`), null);
  // Only an allowed login's comment counts.
  assert.equal(findDeployCheckComment([{ id: 1, body, user: { login: "mallory" } }], { allowedActors: ["alice"] }), null);
  assert.equal(findDeployCheckComment([{ id: 2, body, user: { login: "alice" } }], { allowedActors: ["alice"] }).id, 2);
});

// ---- a fake GitHub for the async parts

function fakeGithub({ pulls = [], comments = {}, reviews = {}, files = {}, issues = [], login = "alice" } = {}) {
  const w = { pulls, comments, reviews, files, issues, writes: [] };
  const pr = (n) => w.pulls.find((p) => p.number === n);
  w.github = {
    ghJson: async () => ({ login }),
    listPulls: async (repo, { state }) => w.pulls.filter((p) => p.state === state),
    listClosedLabelledPulls: async (repo, label, { keep = () => true } = {}) => w.pulls.filter((p) => p.state === "closed" && (p.labels || []).some((l) => l.name === label) && keep(p)),
    getPull: async (repo, n) => ({ ...pr(n), merged: Boolean(pr(n)?.merged_at), changed_files: (w.files[n] || [1]).length }),
    getPullFiles: async (repo, n) => w.files[n] || [{ filename: "src/a.js", status: "modified", additions: 3, deletions: 1 }],
    listReviews: async (repo, n) => w.reviews[n] || [],
    listIssueComments: async (repo, n) => w.comments[n] || [],
    listIssues: async (repo, { label } = {}) => w.issues.filter((i) => !label || (i.labels || []).some((l) => l.name === label)),
    commentIssue: async (repo, n, body) => {
      w.writes.push(`comment ${n}`);
      (w.comments[n] ||= []).push({ id: 100 + w.writes.length, body, user: { login } });
      return { id: 100 + w.writes.length };
    },
    ensureLabel: async (repo, { name }) => void w.writes.push(`ensure ${name}`),
    addLabel: async (repo, n, l) => {
      w.writes.push(`add ${n} ${l}`);
      pr(n).labels.push({ name: l });
    },
    removeLabel: async (repo, n, l) => {
      w.writes.push(`remove ${n} ${l}`);
      pr(n).labels = pr(n).labels.filter((x) => x.name !== l);
    },
    createIssue: async (repo, { title, body, labels }) => {
      w.writes.push(`issue ${title}`);
      const issue = { number: 900 + w.issues.length, title, body, labels: labels.map((name) => ({ name })), user: { login }, state: "open", html_url: `https://github.com/${repo}/issues/${900 + w.issues.length}` };
      w.issues.push(issue);
      return issue;
    },
  };
  return w;
}
const merged = (number, { labels = ["cv:merged"], sha = SHA, at = `2026-12-1${number % 10}T10:00:00Z`, body = BODY, title = `Idea: thing ${number}` } = {}) => ({
  number,
  state: "closed",
  merged_at: at,
  title,
  body,
  html_url: `https://github.com/${REPO}/pull/${number}`,
  labels: labels.map((name) => ({ name })),
  head: { sha, ref: `claude/x${number}`, repo: { full_name: REPO } },
  user: { login: "alice" },
});
const record = (sha, kind, result = "pass", user = "alice") => ({ id: Math.random(), body: `${renderVerificationMarker({ sha, kind, result })}\nreport`, user: { login: user }, created_at: "2026-12-15T09:00:00Z" });
const review = (sha, findings = []) => ({ id: 1, body: renderReview({ checks: CHECKS, model: { summary: "ok", findings, tests_ok: null }, modelStatus: "ok", headSha: sha }), commit_id: sha, user: { login: "alice" }, submitted_at: "2026-12-15T08:00:00Z" });

test("assessMergedPr reads the records of the merged head, the review of that head, approvals and the change class", async () => {
  const w = fakeGithub({
    pulls: [merged(1), merged(2), merged(3), merged(4), merged(5)],
    comments: {
      1: [record(SHA, "tests")],
      2: [record(SHA, "device")],
      3: [record(OLD, "tests")],
      4: [record(SHA, "tests"), { id: 9, body: renderDecisionComment({ action: "approve", note: "ok", date: "2026-12-15" }), user: { login: "alice" }, created_at: "2026-12-15T07:00:00Z" }],
      5: [record(SHA, "tests", "pass", "mallory")],
    },
    reviews: { 1: [review(SHA), review(OLD, [{ severity: "major", file: "a.js", note: "stale finding on an old commit" }])] },
  });
  const a = async (n) => assessMergedPr({ repo: REPO, pr: w.pulls[n - 1], rc: RC }, { github: w.github });
  const one = await a(1);
  assert.equal(one.needed, false, one.reasons.join("; "));
  assert.equal(one.stepsFromBody, true);
  assert.equal((await a(2)).needed, true);
  assert.match((await a(3)).reasons[0], /older commits/);
  assert.match((await a(4)).reasons.join(" "), /owner approved/);
  assert.match((await a(5)).reasons[0], /No test record/, "a stranger's record proves nothing");
  // A finding on the merged head counts; a restricted area counts.
  w.reviews[1] = [review(SHA, [{ severity: "major", file: "a.js", note: "this was never compiled" }])];
  assert.match((await a(1)).reasons.join(" "), /1 review finding open/);
  w.reviews[1] = [review(SHA)];
  w.files[1] = [{ filename: "app/src/main/billing/Checkout.kt", status: "modified", additions: 3, deletions: 1 }];
  assert.match((await a(1)).reasons.join(" "), /Restricted area or high risk/);
});

// ---- deploy notes

test("deploy-notes lists cv:merged (not cv:deployed) PRs oldest first, split into checks with steps and covered by tests", async () => {
  const tagged = merged(3, { labels: ["cv:merged", "cv:check-after-deploy"], at: "2026-12-11T10:00:00Z" });
  const w = fakeGithub({
    pulls: [
      merged(5, { at: "2026-12-14T10:00:00Z" }), // untagged, tests pass: covered
      tagged,
      merged(4, { at: "2026-12-12T10:00:00Z", body: "no summary" }), // untagged, device only: check, title steps
      merged(6, { labels: ["cv:deployed"] }), // already deployed
      merged(7, { labels: ["cv:merged", "cv:checked"], at: "2026-12-13T10:00:00Z" }),
      { ...merged(8), merged_at: null }, // closed unmerged
    ],
    comments: {
      3: [{ id: 1, user: { login: "alice" }, body: renderDeployCheckComment({ repo: REPO, number: 3, steps: ["To verify, open the app."], reasons: ["Only a launch smoke test ran."], evidence: "kind=device" }) }],
      4: [record(SHA, "device")],
      5: [record(SHA, "tests")],
    },
  });
  const notes = await deployNotes({ repo: REPO, rc: RC }, { github: w.github });
  assert.deepEqual(notes.rows.map((r) => [r.number, r.group]), [[3, "check"], [4, "check"], [7, "checked"], [5, "covered"]]);
  const md = notes.markdown;
  assert.match(md, /### Check after deploying \(2\)/);
  assert.match(md, /#3 Idea: thing 3, merged 2026-12-11\n {2}- Try: To verify, open the app\.\n {2}- Why: Only a launch smoke test ran\./);
  assert.match(md, /#4 Idea: thing 4, merged 2026-12-12 \(not tagged yet\)\n {2}- Try: Try the change the title describes: thing 4/);
  assert.match(md, /### Covered by tests \(1\)\n\n- \[ \] #5 /);
  assert.match(md, /### Already checked by hand \(1\)/);
  assert.doesNotMatch(md, /#6|#8/);
  assert.equal(w.writes.length, 0, "deploy notes only read");
  assert.match(renderDeployNotes({ repo: REPO, rows: [] }), /Nothing merged is waiting/);
});

// ---- recording a check

test("checked pass: cv:checked on, cv:check-after-deploy off, one comment; running it again writes nothing", async () => {
  const w = fakeGithub({ pulls: [merged(3, { labels: ["cv:merged", "cv:check-after-deploy"] })] });
  const events = [];
  const out = await recordCheck({ repo: REPO, number: 3, result: "pass", note: "share works", rc: RC, now: new Date("2026-12-16T00:00:00Z") }, { github: w.github, appendEvent: (e) => events.push(e) });
  assert.equal(out.posted, true);
  assert.deepEqual(out.labels_added, ["cv:checked"]);
  assert.deepEqual(out.labels_removed, ["cv:check-after-deploy"]);
  assert.deepEqual(w.pulls[0].labels.map((l) => l.name), ["cv:merged", "cv:checked"]);
  assert.deepEqual(parseCheckedComment(w.comments[3][0].body), { result: "pass", note: "share works" });
  assert.equal(events.length, 1);
  const before = w.writes.length;
  const again = await recordCheck({ repo: REPO, number: 3, result: "pass", note: "share works", rc: RC }, { github: w.github });
  assert.equal(again.posted, false);
  assert.equal(w.writes.length, before, "nothing new");
  assert.equal(w.issues.length, 0);
});

test("checked fail: cv:check-failed, a comment with the note, and ONE regression issue with the intake label", async () => {
  const pr = merged(3, { labels: ["cv:merged", "cv:check-after-deploy"], title: "Idea: Add a share button" });
  const w = fakeGithub({ pulls: [pr], comments: { 3: [{ id: 1, user: { login: "alice" }, body: renderDeployCheckComment({ repo: REPO, number: 3, steps: ["To verify, tap Share."], reasons: ["r"], evidence: "e" }) }] } });
  const out = await recordCheck({ repo: REPO, number: 3, result: "fail", note: "the sheet is empty", rc: RC }, { github: w.github });
  assert.equal(out.issue_created, true);
  assert.equal(w.issues.length, 1);
  const issue = w.issues[0];
  assert.equal(issue.title, "Regression after deploy: Idea: Add a share button");
  assert.deepEqual(issue.labels.map((l) => l.name), ["claude-agent", "bug"]);
  assert.match(issue.body, /^<!-- claudevin:regression pr=3 -->/);
  assert.match(issue.body, /pull\/3/);
  assert.match(issue.body, /What broke: the sheet is empty/);
  assert.match(issue.body, /- To verify, tap Share\./);
  assert.deepEqual(pr.labels.map((l) => l.name), ["cv:merged", "cv:check-failed"]);
  const comment = w.comments[3].at(-1).body;
  assert.deepEqual(parseCheckedComment(comment), { result: "fail", note: "the sheet is empty" });
  assert.match(comment, /Regression issue: https:\/\/github\.com\/acme\/widgets\/issues\/900/);
  // Again: no second issue, no second comment.
  const again = await recordCheck({ repo: REPO, number: 3, result: "fail", note: "the sheet is empty", rc: RC }, { github: w.github });
  assert.equal(again.issue_created, false);
  assert.equal(again.issue.number, 900);
  assert.equal(again.posted, false);
  assert.equal(w.issues.length, 1);
  // A later pass flips the labels back.
  await recordCheck({ repo: REPO, number: 3, result: "pass", rc: RC }, { github: w.github });
  assert.deepEqual(pr.labels.map((l) => l.name), ["cv:merged", "cv:checked"]);
});

test("checked --dry writes nothing; an unmerged PR or a gh login outside allowed_actors is refused", async () => {
  const w = fakeGithub({ pulls: [merged(3, { labels: ["cv:merged", "cv:check-after-deploy"] }), { ...merged(4), merged_at: null }] });
  const dry = await recordCheck({ repo: REPO, number: 3, result: "fail", note: "x", dry: true, rc: RC }, { github: w.github });
  assert.equal(dry.issue_created, true);
  assert.match(dry.would_post, /result=fail/);
  assert.deepEqual(dry.would_open.labels, ["claude-agent", "bug"]);
  assert.equal(w.writes.length, 0);
  await assert.rejects(recordCheck({ repo: REPO, number: 4, result: "pass", rc: RC }, { github: w.github }), /not merged/);
  const stranger = fakeGithub({ pulls: [merged(3)], login: "mallory" });
  await assert.rejects(recordCheck({ repo: REPO, number: 3, result: "pass", rc: RC }, { github: stranger.github }), /not in acme\/widgets's allowed_actors/);
  await assert.rejects(recordCheck({ repo: REPO, number: 3, result: "maybe", rc: RC }, { github: w.github }), /pass, fail/);
});

// ---- green CI counts as tested on a repo that opts in (deploy_check.ci_counts_as_tests; the owner set it for claudevin)

const none = { state: "none", kinds: [] };
const selfChange = { category: "self_change", reasons: ["touches the factory itself: factory/policy.mjs"] };

test("green CI stands in for a tests record and drops the factory-itself reason, when given", () => {
  const d = deployCheckDecision({ headSha: SHA, verification: none, review: null, change: selfChange, ci: { passed: true, count: 4 } });
  assert.equal(d.needed, false, d.reasons.join(" | "));
  assert.match(d.evidence, /CI passed at the merged commit aaaaaaa \(4 checks; this repo counts green CI as tested\)/);
});
test("red, empty or missing CI changes nothing", () => {
  for (const ci of [{ passed: false, count: 4 }, { passed: true, count: 0 }, null]) {
    const d = deployCheckDecision({ headSha: SHA, verification: none, review: null, change: selfChange, ci });
    assert.equal(d.needed, true);
    assert.ok(d.reasons.some((r) => /factory itself/.test(r)));
  }
});
test("green CI does not hide approvals, open findings or a restricted area", () => {
  const ci = { passed: true, count: 4 };
  assert.equal(deployCheckDecision({ headSha: SHA, verification: none, approvals: [{ at: null, note: "" }], ci }).needed, true);
  assert.equal(deployCheckDecision({ headSha: SHA, verification: none, review: { blockers: 0, majors: 1, findings: [] }, ci }).needed, true);
  assert.equal(deployCheckDecision({ headSha: SHA, verification: none, change: { category: "restricted_change", reasons: ["mentions billing"] }, ci }).needed, true);
});
test("ciAtHead: passes only when every run and status is green; a read error is null", async () => {
  const gh = (runs, statuses) => ({ ghJson: async (args) => (args[3].includes("check-runs") ? { check_runs: runs } : { statuses }) });
  const ok = { status: "completed", conclusion: "success", name: "a" };
  assert.deepEqual(await ciAtHead(REPO, SHA, gh([ok, { ...ok, conclusion: "skipped" }], [{ context: "s", state: "success" }])), { passed: true, count: 3 });
  assert.equal((await ciAtHead(REPO, SHA, gh([ok, { ...ok, conclusion: "failure" }], []))).passed, false);
  assert.equal((await ciAtHead(REPO, SHA, gh([{ status: "in_progress", name: "x" }], []))).passed, false);
  assert.equal((await ciAtHead(REPO, SHA, gh([], []))).passed, false);
  assert.equal(await ciAtHead(REPO, SHA, { ghJson: async () => { throw new Error("down"); } }), null);
});
test("ciAtHead: a billing-blocked Actions job counts as passed only with local-ci success; the newest status per context wins", async () => {
  const { clearBillingCache } = await import("./billing-checks.mjs");
  const run = { id: 801, name: "test", status: "completed", conclusion: "failure", app: { slug: "github-actions" }, output: { annotations_count: 1 } };
  const gh = (statuses) => ({
    ghJson: async (args) => {
      const p = args[3];
      if (p.includes("/annotations")) return [{ message: "The job was not started because recent account payments have failed or your spending limit needs to be increased." }];
      if (p.includes("/actions/jobs/")) return { id: 801, steps: [] };
      return p.includes("check-runs") ? { check_runs: [{ ...run }] } : { statuses };
    },
  });
  clearBillingCache();
  assert.equal((await ciAtHead(REPO, SHA, gh([]))).passed, false, "no local-ci: still a failure");
  assert.equal((await ciAtHead(REPO, SHA, gh([{ context: "local-ci", state: "pending" }]))).passed, false);
  assert.deepEqual(await ciAtHead(REPO, SHA, gh([{ context: "local-ci", state: "success" }])), { passed: true, count: 1 });
  assert.equal((await ciAtHead(REPO, SHA, gh([{ context: "local-ci", state: "success" }, { context: "local-ci", state: "failure" }]))).passed, true, "an older local-ci failure is replaced by the newer success");
});
