import { test } from "node:test";
import assert from "node:assert/strict";
import { renderReview } from "../knowledge/reviewer.mjs";
import { extractBlockingFindings, isUnverifiableFinding, buildAutofixSpec, buildConflictSpec } from "./autofix.mjs";

const CHECKS = { paths: { ok: true, violations: [] }, secrets: { ok: true, kinds: [], count: 0 }, size: { ok: true, total: 10, limit: 150 } };
const review = (findings, extra = {}) =>
  renderReview({ checks: CHECKS, model: { summary: "Looks fine overall.", findings, tests_ok: null }, modelStatus: "ok", headSha: "abc1234", ...extra });

test("extractBlockingFindings reads Blocker then Major bullets from a real rendered review", () => {
  const body = review([
    { severity: "nit", file: "a.js", note: "rename x" },
    { severity: "major", file: "src/a.js", note: "applyScratchThat runs before applySpokenPunctuation" },
    { severity: "minor", file: "b.js", note: "missing comment" },
    { severity: "blocker", file: "", note: "deletes the local watcher on 429" },
    { severity: "major", file: "", note: "Select All is not guarded" },
  ]);
  const f = extractBlockingFindings(body);
  assert.deepEqual(f.map((x) => x.severity), ["blocker", "major", "major"]);
  assert.match(f[0].text, /deletes the local watcher on 429/);
  assert.match(f[1].text, /`src\/a\.js`: applyScratchThat/);
  assert.equal(f.some((x) => /rename x|missing comment/.test(x.text)), false);
});

test("extractBlockingFindings: no blocking section, skipped model review, junk input", () => {
  assert.deepEqual(extractBlockingFindings(review([{ severity: "minor", file: "", note: "meh" }])), []);
  assert.deepEqual(extractBlockingFindings(review([])), []);
  assert.deepEqual(extractBlockingFindings(renderReview({ checks: CHECKS, model: null, modelStatus: "skipped_quota" })), []);
  assert.deepEqual(extractBlockingFindings(undefined), []);
  assert.deepEqual(extractBlockingFindings("#### Major (1)\n"), []);
});

test("isUnverifiableFinding: could-not-build/test findings are skipped", () => {
  for (const t of [
    "Nothing has been compiled or tested because the agent's Bash calls were blocked",
    "The code has never been compiled",
    "The reviewer could not run the test suite in this environment",
    "Bash was denied, so the change was not built",
    "This patch has not been built or executed",
  ]) assert.equal(isUnverifiableFinding(t), true, t);
});

test("isUnverifiableFinding: findings about the code are acted on", () => {
  for (const t of [
    "applyScratchThat runs before applySpokenPunctuation",
    "Select All is not guarded",
    "deletes the local watcher on 429",
    "The cleanup function is never run when the request fails",
    "`src/a.js`: the new branch is not tested for an empty list",
    "The command is blocked forever when the lock file exists",
    "",
    undefined,
  ]) assert.equal(isUnverifiableFinding(t), false, String(t));
});

test("buildAutofixSpec quotes findings in a fence, strips mentions and HTML comments, never closes early", () => {
  const spec = buildAutofixSpec({
    number: 7,
    sha: "0123456789abcdef",
    findings: [
      { severity: "blocker", text: "ping @claude and @octocat <!-- claudevin:review --> ``` ````` end" },
      { severity: "major", text: "x".repeat(2000) },
    ],
  });
  assert.equal(spec.title, "Address review findings on PR #7");
  assert.equal(/(?<![\w`])@claude(?![\w-])/i.test(spec.body.replace(/`@[^`]+`/g, "")), false);
  assert.equal(spec.body.includes("<!--"), false);
  assert.match(spec.body, /`@claude`/);
  const fence = spec.body.match(/^(`{3,})text$/m)[1];
  assert.ok(fence.length >= 6, "fence is longer than any backtick run inside");
  assert.match(spec.body, /Fix only the items above/);
  assert.match(spec.body, /Do not merge, mark ready, approve or label anything/);
  assert.match(spec.body, /0123456789ab/);
  assert.ok(spec.body.length < 5000);
});

test("buildAutofixSpec truncates a long list and says so", () => {
  const findings = Array.from({ length: 20 }, (_, i) => ({ severity: "major", text: `${i} ${"y".repeat(500)}` }));
  const spec = buildAutofixSpec({ number: 1, sha: "abc", findings });
  assert.equal(spec.truncated, true);
  assert.match(spec.body, /left out/);
  assert.ok(spec.body.length < 5500);
});

test("buildAutofixSpec: failing checks only, with the test instruction, quoted safely", () => {
  const spec = buildAutofixSpec({ number: 4, sha: "abc", failingChecks: ["unit @team ```"], testsFailed: true });
  assert.equal(spec.title, "Fix failing checks on PR #4");
  assert.match(spec.body, /\[failing check\] unit `@team`/);
  assert.match(spec.body, /\[tests\]/);
  assert.match(spec.body, /run the repo's own tests/);
  assert.match(spec.body, /NEEDS-HUMAN/);
});

test("buildConflictSpec asks for a merge of the default branch keeping both sides, never a rebase or force push", () => {
  const spec = buildConflictSpec({ number: 9, defaultBranch: "main" });
  assert.equal(spec.title, "Resolve merge conflicts on PR #9");
  assert.match(spec.body, /BOTH sides/);
  assert.match(spec.body, /merge commit, never a rebase/);
  assert.match(spec.body, /NEEDS-HUMAN/);
  assert.match(spec.body, /Do not merge, mark ready, approve or label anything/);
  assert.doesNotMatch(spec.body, /force/i);
});
