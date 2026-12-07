import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { useTempState } from "../test/helpers.mjs";
import { loadConfig } from "../lib/config.mjs";
import * as ledger from "../lib/ledger.mjs";
import { buildDigest, sendDigest, readDigestState, lastDigestFile, DIGEST_LABEL } from "./digest.mjs";
import { gate } from "./oversight.mjs";
import { fakeIssuesGh, fakeNotify } from "./oversight-testkit.mjs";

const NOW = Date.parse("2026-12-07T12:00:00Z");
const HOUR = 3_600_000;
const iso = (ms) => new Date(ms).toISOString();
const A = "octo/app";
const B = "octo/other";

let st;
beforeEach(() => {
  st = useTempState();
});
afterEach(() => st.cleanup());

const cfg = (oversight = {}, factory = { notify_command: ["notify-cmd"] }) => loadConfig({ owner_login: "octo", factory, oversight, repos: { [A]: {}, [B]: {} } });
const ev = (type, hoursAgo, extra = {}) => ledger.appendEvent({ type, ts: iso(NOW - hoursAgo * HOUR), ...extra });

function seed() {
  ev("scout_issue_created", 2, { repo: A, issue_number: 1 });
  ev("scout_issue_created", 3, { repo: A, issue_number: 2 });
  ev("epic_created", 3, { repo: A });
  ev("pr_opened", 2, { repo: A, pr_number: 10 });
  ev("pr_opened", 2, { repo: A, pr_number: 11 });
  ev("pr_merged", 1, { repo: A, pr_number: 10 });
  ev("pr_closed", 1, { repo: A, pr_number: 11 });
  ev("pr_closed", 1, { repo: A, pr_number: 10 }); // merged wins
  ev("pr_reverted", 1, { repo: A, pr_number: 10 });
  ev("revert_opened", 1, { repo: A, pr_number: 10 });
  ev("task_finished", 2, { repo: A, cost_usd: 0.5, turns: 10 });
  ev("task_finished", 2, { repo: A, cost_usd: 0.255, turns: 5 });
  ev("action_informed", 2, { repo: A, action: "merge" });
  ev("approval_granted", 2, { repo: A });
  ev("approval_denied", 2, { repo: A });
  ev("pr_opened", 30, { repo: A, pr_number: 9 }); // before the window
  ev("pr_opened", 2, { repo: B, pr_number: 3 });
}

test("buildDigest: per repo counts, costs, approvals; events before `since` are excluded", async () => {
  seed();
  const { text, repos } = await buildDigest({ since: NOW - 24 * HOUR, deps: { config: cfg(), now: () => NOW, pendingApprovals: async () => [] } });
  assert.match(text, /^claudevin digest, 2026-12-06T12:00Z to 2026-12-07T12:00Z/);
  assert.match(text, /Waiting for you: nothing\./);
  assert.match(text, /- octo\/app: 3 issues filed, 2 PRs opened, 1 merged, 1 closed unmerged, 1 reverted; 2 runs, 15 turns, \$0\.76; 1 notice sent/);
  assert.match(text, /- octo\/other: 0 issues filed, 1 PR opened, 0 merged, 0 closed unmerged, 0 reverted; 0 runs, 0 turns, \$0\.00/);
  assert.match(text, /approvals: 1 granted, 1 denied, 0 expired/);
  assert.equal(repos[A].prs_opened, 2);
  assert.ok(!/Objectives/.test(text), "no objective section without objectiveProgress");
});

test("buildDigest: pending approvals with links, objective progress stub, next up, redaction", async () => {
  const fakeToken = "gh" + "p_" + "C".repeat(36);
  const pending = [{ repo: A, action: "merge", age_hours: 5, request_url: "https://github.com/octo/app/issues/9", number: 9 }];
  const queue = { list: async () => [
    { repo: A, kind: "issue", priority: 1, spec: { title: "low" } },
    { repo: A, kind: "issue", priority: 9, spec: { title: `top ${fakeToken}` } },
    { repo: B, kind: "issue", priority: 5, spec: { title: "mid" } },
    { repo: B, kind: "issue", priority: 3, spec: { title: "third" } },
  ] };
  const { text } = await buildDigest({ since: NOW - HOUR, deps: { config: cfg(), now: () => NOW, queue, pendingApprovals: async () => pending, objectiveProgress: async () => ["grow signups: 40% of target", "- cut errors: on track"] } });
  assert.match(text, /Waiting for you \(1 approval\):\n- octo\/app: merge, 5 h old: https:\/\/github\.com\/octo\/app\/issues\/9/);
  assert.match(text, /Objectives:\n- grow signups: 40% of target\n- cut errors: on track/);
  const next = text.slice(text.indexOf("Next up:"));
  assert.ok(next.indexOf("[redacted]") < next.indexOf("mid") && next.indexOf("mid") < next.indexOf("third"), "top three by priority, the secret line redacted");
  assert.ok(!text.includes(fakeToken));
  assert.ok(!text.includes("low"), "only the top three");
  // a failing objective provider does not break the digest
  const ok = await buildDigest({ since: NOW - HOUR, deps: { config: cfg(), now: () => NOW, pendingApprovals: async () => [], objectiveProgress: async () => { throw new Error("nope"); } } });
  assert.ok(!/Objectives/.test(ok.text));
});

test("buildDigest: reads pending approvals from GitHub when not injected", async () => {
  const w = fakeIssuesGh({ repo: A, clock: NOW });
  await gate({ action: "deploy", repo: A, config: cfg(), ref: "deploy@abc", summary: "Deploy it", deps: { gh: w.gh, now: () => NOW, run: fakeNotify() } });
  const bw = { gh: async (args, o) => (args.join(" ").includes(`repos/${A}/`) ? w.gh(args, o) : { code: 0, stdout: "[]", stderr: "" }) };
  const { text } = await buildDigest({ since: NOW - HOUR, deps: { config: cfg(), now: () => NOW + 3 * HOUR, gh: bw.gh } });
  assert.match(text, /Waiting for you \(1 approval\):\n- octo\/app: deploy, 3 h old: https:\/\/github\.com\/octo\/app\/issues\/1/);
});

test("sendDigest: sends through the notify command, then waits every_hours", async () => {
  seed();
  const run = fakeNotify();
  const base = { config: cfg({ digest: { every_hours: 6 } }), run, pendingApprovals: async () => [] };
  const r1 = await sendDigest({ ...base, now: () => NOW });
  assert.equal(r1.sent, true);
  assert.equal(r1.notified, true);
  assert.equal(run.calls.length, 1);
  assert.equal(run.calls[0].cmd, "notify-cmd");
  assert.match(run.calls[0].input, /claudevin digest/);
  assert.ok(fs.readFileSync(lastDigestFile(), "utf8").includes("octo/app"));
  assert.equal(readDigestState().last_sent, iso(NOW));
  assert.equal(ledger.readEvents({ type: "digest_sent" }).length, 1);

  const r2 = await sendDigest({ ...base, now: () => NOW + 5 * HOUR });
  assert.deepEqual({ sent: r2.sent, reason: r2.reason }, { sent: false, reason: "not_due" });
  assert.equal(run.calls.length, 1);

  const r3 = await sendDigest({ ...base, now: () => NOW + 6 * HOUR + 1 });
  assert.equal(r3.sent, true);
  assert.equal(run.calls.length, 2);
  // the second digest covers since the first one: the seeded events (all before) are not repeated
  assert.match(run.calls[1].input, /octo\/app: no activity/);

  const forced = await sendDigest({ ...base, now: () => NOW + 6 * HOUR + 2, force: true });
  assert.equal(forced.sent, true);
});

test("sendDigest: digest.command wins over notify_command; a failing channel retries next tick", async () => {
  const calls = [];
  let code = 1;
  const run = async (cmd, args, o) => (calls.push(cmd), { code, stdout: "", stderr: "", timedOut: false });
  const base = { config: cfg({ digest: { command: ["digest-cmd"] } }), run, pendingApprovals: async () => [] };
  const r1 = await sendDigest({ ...base, now: () => NOW });
  assert.deepEqual({ sent: r1.sent, reason: r1.reason }, { sent: false, reason: "delivery_failed" });
  assert.deepEqual(calls, ["digest-cmd"]);
  assert.deepEqual(readDigestState(), {}, "the clock did not advance");
  code = 0;
  const r2 = await sendDigest({ ...base, now: () => NOW + 60_000 });
  assert.equal(r2.sent, true);
  assert.deepEqual(calls, ["digest-cmd", "digest-cmd"]);
});

test("sendDigest: with no channel it still keeps the text and the clock", async () => {
  const r = await sendDigest({ config: cfg({}, {}), now: () => NOW, pendingApprovals: async () => [] });
  assert.equal(r.sent, true);
  assert.equal(r.reason, "no_channel_configured");
  assert.ok(fs.existsSync(lastDigestFile()));
  assert.equal((await sendDigest({ config: cfg({}, {}), now: () => NOW + HOUR, pendingApprovals: async () => [] })).reason, "not_due");
});

test("sendDigest: also_comment posts on one pinned digest issue, created once", async () => {
  const w = fakeIssuesGh({ repo: A, clock: NOW });
  const base = { config: cfg({ digest: { every_hours: 1, also_comment: true } }, {}), gh: w.gh, pendingApprovals: async () => [] };
  const r1 = await sendDigest({ ...base, now: () => NOW });
  assert.equal(r1.sent, true);
  assert.equal(r1.commented, true);
  const pinned = w.issues.filter((i) => i.labels.some((l) => l.name === DIGEST_LABEL));
  assert.equal(pinned.length, 1);
  assert.equal(w.commentsOf(pinned[0].number).length, 1);
  assert.match(w.commentsOf(pinned[0].number)[0].body, /claudevin digest/);
  await sendDigest({ ...base, now: () => NOW + 2 * HOUR });
  assert.equal(w.issues.filter((i) => i.labels.some((l) => l.name === DIGEST_LABEL)).length, 1);
  assert.equal(w.commentsOf(pinned[0].number).length, 2);
});

test("sendDigest never throws", async () => {
  const r = await sendDigest({ config: cfg(), now: () => { throw new Error("clock"); } });
  assert.equal(r.sent, false);
  assert.match(r.reason, /^error/);
});
