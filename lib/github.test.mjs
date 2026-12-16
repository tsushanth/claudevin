import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as gh from "./github.mjs";
import { fakeGh } from "../test/helpers.mjs";

test("ghJson parses JSON and throws with stderr on failure", async () => {
  const deps = { gh: fakeGh({ "api x": { a: 1 }, "api bad": { code: 1, stderr: "HTTP 404 Not Found" } }) };
  assert.deepEqual(await gh.ghJson(["api", "x"], deps), { a: 1 });
  await assert.rejects(gh.ghJson(["api", "bad"], deps), /HTTP 404 Not Found/);
  await assert.rejects(gh.ghJson(["api", "unrouted"], deps), /no route/);
});

test("ghJson handles empty output and concatenated paginated arrays", async () => {
  const deps = {
    gh: fakeGh({
      "api empty": "",
      "api pages": '[{"a":"]"},{"a":2}]\n[{"a":3}]',
      "api junk": "<html>",
    }),
  };
  assert.equal(await gh.ghJson(["api", "empty"], deps), null);
  assert.deepEqual(await gh.ghJson(["api", "pages"], deps), [{ a: "]" }, { a: 2 }, { a: 3 }]);
  await assert.rejects(gh.ghJson(["api", "junk"], deps), /invalid JSON/);
});

test("list calls use REST, GET, paginate, and flatten", async () => {
  const fake = fakeGh({ "repos/o/r/issues": '[{"number":1},{"number":2,"pull_request":{}}]\n[{"number":3}]' });
  const issues = await gh.listIssues("o/r", { label: "claude agent", state: "open", since: "2026-01-01T00:00:00Z" }, { gh: fake });
  assert.deepEqual(issues.map((i) => i.number), [1, 3], "pull requests filtered out");
  const call = fake.calls[0].joined;
  assert.match(call, /^api -X GET repos\/o\/r\/issues\?/);
  assert.match(call, /labels=claude%20agent/);
  assert.match(call, /since=2026-01-01T00%3A00%3A00Z/);
  assert.match(call, /per_page=100/);
  assert.ok(call.endsWith("--paginate"));
});

test("simple getters hit the right endpoints", async () => {
  const fake = fakeGh({
    "repos/o/r/issues/5/comments": [{ id: 1 }],
    "repos/o/r/issues/5": { number: 5 },
    "repos/o/r/pulls/7/files": [{ filename: "a" }],
    "repos/o/r/pulls/7/reviews": [{ id: 9 }],
    "repos/o/r/pulls/7": { number: 7 },
    "repos/o/r/pulls?": [{ number: 7 }],
    "repos/o/r/collaborators/pal/permission": { permission: "write" },
    "repos/o/r": { full_name: "o/r" },
  });
  const deps = { gh: fake };
  assert.deepEqual(await gh.listIssueComments("o/r", 5, deps), [{ id: 1 }]);
  assert.equal((await gh.getIssue("o/r", 5, deps)).number, 5);
  assert.equal((await gh.getPull("o/r", 7, deps)).number, 7);
  assert.equal((await gh.getPullFiles("o/r", 7, deps))[0].filename, "a");
  assert.equal((await gh.listReviews("o/r", 7, deps))[0].id, 9);
  assert.equal((await gh.listPulls("o/r", { state: "closed" }, deps))[0].number, 7);
  assert.match(fake.calls.at(-1).joined, /state=closed/);
  assert.equal((await gh.getUserPermission("o/r", "pal", deps)).permission, "write");
  assert.equal((await gh.getRepo("o/r", deps)).full_name, "o/r");
});

test("getPullDiff returns raw text with the diff accept header", async () => {
  const fake = fakeGh({ "repos/o/r/pulls/7": "diff --git a/x b/x\n+hi\n" });
  const diff = await gh.getPullDiff("o/r", 7, { gh: fake });
  assert.equal(diff, "diff --git a/x b/x\n+hi\n");
  assert.match(fake.calls[0].joined, /Accept: application\/vnd\.github\.diff/);
});

test("createDraftPull always sends draft:true and returns number and url", async () => {
  const fake = fakeGh({ "api -X POST repos/o/r/pulls": { number: 12, html_url: "https://example.test/pr/12", extra: 1 } });
  const pr = await gh.createDraftPull("o/r", { title: "T", head: "claude/x", base: "main", body: "B" }, { gh: fake });
  assert.deepEqual(pr, { number: 12, html_url: "https://example.test/pr/12" });
  const sent = JSON.parse(fake.calls[0].input);
  assert.equal(sent.draft, true);
  assert.deepEqual([sent.title, sent.head, sent.base, sent.body], ["T", "claude/x", "main", "B"]);
  assert.ok(fake.calls[0].args.includes("--input"));
  await assert.rejects(gh.createDraftPull("o/r", { title: "T" }, { gh: fake }), /needs title/);
});

test("commentIssue, addLabel and createReview post JSON bodies", async () => {
  const fake = fakeGh({ "api -X POST": { id: 1 } });
  const deps = { gh: fake };
  await gh.commentIssue("o/r", 3, "hello", deps);
  assert.match(fake.calls[0].joined, /repos\/o\/r\/issues\/3\/comments/);
  assert.deepEqual(JSON.parse(fake.calls[0].input), { body: "hello" });
  await gh.addLabel("o/r", 3, "bug", deps);
  assert.deepEqual(JSON.parse(fake.calls[1].input), { labels: ["bug"] });
  await gh.createReview("o/r", 4, { body: "ok", event: "COMMENT" }, deps);
  assert.match(fake.calls[2].joined, /repos\/o\/r\/pulls\/4\/reviews/);
  assert.deepEqual(JSON.parse(fake.calls[2].input), { body: "ok", event: "COMMENT" });
  await gh.createReview("o/r", 4, { body: "default event" }, deps);
  assert.equal(JSON.parse(fake.calls[3].input).event, "COMMENT");
  await assert.rejects(gh.createReview("o/r", 4, { body: "x", event: "APPROVE" }, deps), /only event COMMENT/);
  await assert.rejects(gh.createReview("o/r", 4, { body: "x", event: "REQUEST_CHANGES" }, deps), /only event COMMENT/);
});

test("inputs are validated before any call is made", async () => {
  const fake = fakeGh({});
  const deps = { gh: fake };
  await assert.rejects(gh.getRepo("not a repo", deps), /invalid repo/);
  await assert.rejects(gh.getIssue("o/r", "5; rm", deps), /invalid number/);
  await assert.rejects(gh.getUserPermission("o/r", "bad/login", deps), /invalid login/);
  assert.equal(fake.calls.length, 0);
});

test("source never uses graphql in executable code", () => {
  const src = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "github.mjs"), "utf8");
  const code = src
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .split("\n")
    .map((l) => l.replace(/(^|\s)\/\/.*$/, ""))
    .join("\n");
  assert.doesNotMatch(code, /graphql/i);
});

test("deleteBranch deletes the ref, treats a missing branch as false and refuses odd names", async () => {
  const fake = fakeGh({
    "api -X DELETE repos/o/r/git/refs/heads/claude/idea-1": "",
    "api -X DELETE repos/o/r/git/refs/heads/claude/gone": { code: 1, stderr: "gh: Reference does not exist (HTTP 422)" },
    "api -X DELETE repos/o/r/git/refs/heads/claude/boom": { code: 1, stderr: "HTTP 500" },
  });
  assert.equal(await gh.deleteBranch("o/r", "claude/idea-1", { gh: fake }), true);
  assert.equal(await gh.deleteBranch("o/r", "claude/gone", { gh: fake }), false);
  await assert.rejects(gh.deleteBranch("o/r", "claude/boom", { gh: fake }), /delete branch failed/);
  for (const bad of ["", "claude/../main", "claude/a b", "/x", "x/"]) await assert.rejects(gh.deleteBranch("o/r", bad, { gh: fake }), /invalid branch/);
});

test("ghJson names truncated gh output instead of calling it invalid JSON", async () => {
  const deps = { gh: async () => ({ code: 0, stdout: '[{"number":1},{"numb', stderr: "", stdoutTruncated: true }) };
  await assert.rejects(gh.ghJson(["api", "-X", "GET", "repos/o/r/pulls"], deps), (err) => {
    assert.match(err.message, /^gh output exceeded 5 MB \(truncated\)/);
    assert.doesNotMatch(err.message, /invalid JSON/);
    return true;
  });
});

// A paged fake: `pages(path, params)` returns the items for one request; every request is recorded.
function pagedGh(pages) {
  const calls = [];
  const fn = async (args) => {
    const raw = args.find((a) => a.startsWith("repos/")) || "";
    calls.push(args.join(" "));
    const [pth, query = ""] = raw.split("?");
    const params = new URLSearchParams(query);
    const v = pages(pth, params);
    if (v === undefined) return { code: 1, stdout: "", stderr: `no route ${raw}` };
    return { code: 0, stdout: JSON.stringify(v), stderr: "" };
  };
  fn.calls = calls;
  return fn;
}
const HOUR = 3_600_000;
const T = Date.parse("2026-12-16T12:00:00Z");
// 100 closed PRs per page, newest update first, one hour apart, for `total` PRs.
const history = (total) => (pth, params) => {
  if (pth !== "repos/o/r/pulls") return undefined;
  const page = Number(params.get("page"));
  const out = [];
  for (let i = (page - 1) * 100; i < Math.min(total, page * 100); i++) out.push({ number: total - i, updated_at: new Date(T - i * HOUR).toISOString() });
  return out;
};

test("listClosedPullsSince pages by hand, sorted by update, and stops at the first page that reaches `since`", async () => {
  const fake = pagedGh(history(5000));
  const prs = await gh.listClosedPullsSince("o/r", { since: T - 150 * HOUR }, { gh: fake });
  assert.equal(prs.length, 151, "only PRs updated at or after since");
  assert.ok(prs.every((p) => Date.parse(p.updated_at) >= T - 150 * HOUR));
  assert.equal(fake.calls.length, 2, "page 2 reaches since: no page 3");
  for (const c of fake.calls) {
    assert.doesNotMatch(c, /--paginate/);
    assert.match(c, /state=closed/);
    assert.match(c, /sort=updated/);
    assert.match(c, /direction=desc/);
    assert.match(c, /per_page=100/);
  }
  assert.match(fake.calls[1], /page=2/);
});

test("listClosedPullsSince stops at a short page and at the page cap", async () => {
  const short = pagedGh(history(130));
  assert.equal((await gh.listClosedPullsSince("o/r", { since: 0 }, { gh: short })).length, 130);
  assert.equal(short.calls.length, 2);
  const capped = pagedGh(history(100_000));
  const prs = await gh.listClosedPullsSince("o/r", { since: new Date(0) }, { gh: capped });
  assert.equal(capped.calls.length, 10, "hard cap of 10 pages by default");
  assert.equal(prs.length, 1000);
  const three = pagedGh(history(100_000));
  await gh.listClosedPullsSince("o/r", { since: "1970-01-01T00:00:00Z", maxPages: 3 }, { gh: three });
  assert.equal(three.calls.length, 3);
  await assert.rejects(gh.listClosedPullsSince("o/r", { since: "nope" }, { gh: three }), /invalid since/);
});

test("listClosedLabelledPulls reads the issues endpoint by label, keeps only PRs, and fetches each with getPull", async () => {
  const fake = pagedGh((pth, params) => {
    if (pth === "repos/o/r/issues") {
      assert.equal(params.get("labels"), "cv:merged");
      assert.equal(params.get("state"), "closed");
      return [
        { number: 1, pull_request: { merged_at: "2026-12-01T00:00:00Z" }, labels: [{ name: "cv:merged" }] },
        { number: 2, labels: [{ name: "cv:merged" }] }, // a plain issue
        { number: 3, pull_request: { merged_at: "2026-12-02T00:00:00Z" }, labels: [{ name: "cv:merged" }, { name: "cv:deployed" }] },
        { number: 4, pull_request: { merged_at: "2026-12-03T00:00:00Z" }, labels: [{ name: "cv:merged" }] },
      ];
    }
    const m = pth.match(/^repos\/o\/r\/pulls\/(\d+)$/);
    if (m) return { number: Number(m[1]), merged_at: "2026-12-01T00:00:00Z", head: { ref: "claude/x" } };
    return undefined;
  });
  const all = await gh.listClosedLabelledPulls("o/r", "cv:merged", {}, { gh: fake });
  assert.deepEqual(all.map((p) => p.number), [1, 3, 4]);
  assert.equal(all[0].head.ref, "claude/x", "the full PR, from getPull");
  assert.match(fake.calls[0], /^api -X GET repos\/o\/r\/issues\?state=closed&labels=cv%3Amerged&per_page=100&page=1$/);
  assert.ok(!fake.calls.some((c) => /pulls\/2$/.test(c)), "the plain issue is never fetched as a PR");
  fake.calls.length = 0;
  const kept = await gh.listClosedLabelledPulls("o/r", "cv:merged", { keep: (i) => !i.labels.some((l) => l.name === "cv:deployed"), limit: 1 }, { gh: fake });
  assert.deepEqual(kept.map((p) => p.number), [1], "keep filters before getPull; limit caps the fetches");
  assert.equal(fake.calls.filter((c) => /\/pulls\/\d+$/.test(c)).length, 1);
});
