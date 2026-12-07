// Real lib (ledger, queue, guard, github) against a temp state dir; only gh and the scouts are faked.
import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { useTempState } from "../test/helpers.mjs";
import { normalizeConfig } from "../lib/config.mjs";
import * as ledger from "../lib/ledger.mjs";
import * as queue from "../lib/queue.mjs";
import { setQuotaPause } from "../lib/guard.mjs";
import { runScouts, markerFor, parseMarker, readWeights, makeScoutWorktree } from "./backlog.mjs";
import { INJECTION, fakeRun } from "./scouts/testkit.mjs";
import * as errorFeed from "./scouts/error-feed.mjs";
import { fakeIssuesGh } from "./oversight-testkit.mjs";

const REPO = "acme/widgets";
const NOW = Date.parse("2026-12-07T12:00:00Z");
const DAY = 86_400_000;
const iso = (ms) => new Date(ms).toISOString();

let st;
beforeEach(() => {
  st = useTempState();
});
afterEach(() => st.cleanup());

function mkConfig({ scouts = { enabled: ["alpha"] }, factory, maxRuns = 20, extraRepo = {} } = {}) {
  const cfg = normalizeConfig({
    owner_login: "alice",
    limits: { max_runs_per_day: maxRuns },
    repos: { [REPO]: { allowed_actors: ["alice"], ...extraRepo } },
  });
  cfg.repos[REPO].scouts = scouts;
  if (factory) cfg.factory = factory;
  return cfg;
}

function finding(key, over = {}) {
  return { key, title: `Fix thing ${key}`, body: `Details for ${key}.`, severity: 3, est_lines: 40, ...over };
}
function scout(name, findings, { throws } = {}) {
  return { name, scan: async () => { if (throws) throw new Error(throws); return typeof findings === "function" ? findings() : findings; } };
}
const registryOf = (...mods) => Object.fromEntries(mods.map((m) => [m.name, m]));

/** Tiny in-memory GitHub behind a fake gh. */
function fakeGithub({ issues = [], pulls = [], failLabels = false, failCreate = false } = {}) {
  const state = { issues: [...issues], pulls, labelPosts: [], queries: [], created: [], nextNumber: 100 };
  const gh = async (args) => {
    const [, , method, url] = args;
    const [pathPart, query = ""] = url.split("?");
    const q = Object.fromEntries(new URLSearchParams(query));
    const ok = (v) => ({ code: 0, stdout: JSON.stringify(v), stderr: "" });
    if (method === "GET" && pathPart === `repos/${REPO}/pulls`) return ok(state.pulls);
    if (method === "GET" && pathPart === `repos/${REPO}/issues`) {
      state.queries.push(q);
      let list = state.issues;
      if (q.state && q.state !== "all") list = list.filter((i) => i.state === q.state);
      if (q.labels) list = list.filter((i) => i.labels.some((l) => l.name === q.labels));
      if (q.since) list = list.filter((i) => Date.parse(i.updated_at) >= Date.parse(q.since));
      return ok(list);
    }
    if (method === "POST" && pathPart === `repos/${REPO}/labels`) {
      state.labelPosts.push(args);
      return failLabels ? { code: 1, stdout: "", stderr: "422 already_exists" } : ok({});
    }
    if (method === "POST" && pathPart === `repos/${REPO}/issues`) {
      if (failCreate) return { code: 1, stdout: "", stderr: "boom" };
      const f = {};
      const labels = [];
      for (let i = 4; i < args.length; i += 2) {
        assert.equal(args[i], "-f");
        const eq = args[i + 1].indexOf("=");
        const k = args[i + 1].slice(0, eq);
        const v = args[i + 1].slice(eq + 1);
        if (k === "labels[]") labels.push(v);
        else f[k] = v;
      }
      const issue = { number: state.nextNumber++, title: f.title, body: f.body, state: "open", labels: labels.map((name) => ({ name })), updated_at: iso(NOW), created_at: iso(NOW) };
      state.issues.push(issue);
      state.created.push({ ...issue, args });
      return ok(issue);
    }
    return { code: 1, stdout: "", stderr: "no route " + args.join(" ") };
  };
  gh.state = state;
  return gh;
}

function issue(number, key, over = {}) {
  return { number, title: "x", body: `${markerFor("alpha", key)}\n\nbody`, state: "open", labels: [{ name: "claude-agent" }], updated_at: iso(NOW - DAY), created_at: iso(NOW - 30 * DAY), ...over };
}

const base = (extra = {}) => ({ now: () => NOW, ...extra });

test("files an issue: marker first line, labels, definition of done, ledger event", async () => {
  const gh = fakeGithub();
  const res = await runScouts(base({ config: mkConfig(), gh, scouts: registryOf(scout("alpha", [finding("aaaaaa111111")])) }));
  assert.deepEqual(res.created, [{ repo: REPO, number: 100, scout: "alpha", key: "aaaaaa111111" }]);
  const c = gh.state.created[0];
  assert.equal(c.body.split("\n")[0], "<!-- claudevin:scout:alpha:aaaaaa111111 -->");
  assert.ok(c.body.includes("## Definition of done"));
  assert.ok(c.body.includes("Details for aaaaaa111111."));
  assert.deepEqual(c.labels.map((l) => l.name), ["claude-agent", "factory", "factory:alpha"]);
  assert.deepEqual(c.args.slice(0, 5), ["api", "-X", "POST", `repos/${REPO}/issues`, "-f"]);
  assert.ok(c.args.includes("labels[]=factory:alpha"));
  assert.equal(c.title, "Fix thing aaaaaa111111");
  const ev = ledger.readEvents({ type: "scout_issue_created" });
  assert.equal(ev.length, 1);
  assert.deepEqual({ repo: ev[0].repo, scout: ev[0].scout, key: ev[0].key, issue_number: ev[0].issue_number, severity: ev[0].severity }, { repo: REPO, scout: "alpha", key: "aaaaaa111111", issue_number: 100, severity: 3 });
  assert.ok(gh.state.labelPosts.length >= 3); // labels created best effort
});

test("label creation failures are ignored", async () => {
  const gh = fakeGithub({ failLabels: true });
  const res = await runScouts(base({ config: mkConfig(), gh, scouts: registryOf(scout("alpha", [finding("aaaaaa111111")])) }));
  assert.equal(res.created.length, 1);
});

test("rerun does not duplicate: the filed issue is now open and blocks the same key", async () => {
  const gh = fakeGithub();
  const opts = base({ config: mkConfig(), gh, scouts: registryOf(scout("alpha", [finding("aaaaaa111111")])) });
  assert.equal((await runScouts(opts)).created.length, 1);
  const second = await runScouts(opts);
  assert.equal(second.created.length, 0);
  assert.ok(second.skipped.some((s) => s.reason === "open_issue" && s.key === "aaaaaa111111"));
  assert.equal(gh.state.created.length, 1);
});

test("dedupe: open issue, recently closed issue, and declined issues of any age", async () => {
  const issues = [
    issue(1, "open0000open"),
    issue(2, "recent00close", { state: "closed", closed_at: iso(NOW - 5 * DAY), updated_at: iso(NOW - 5 * DAY) }),
    issue(3, "old0000closed", { state: "closed", closed_at: iso(NOW - 40 * DAY), updated_at: iso(NOW - 40 * DAY) }),
    issue(4, "wontfix00aaaa", { state: "closed", closed_at: iso(NOW - 90 * DAY), updated_at: iso(NOW - 90 * DAY), labels: [{ name: "wontfix" }] }),
    issue(5, "skip0000bbbb", { state: "closed", closed_at: iso(NOW - 200 * DAY), updated_at: iso(NOW - 200 * DAY), labels: [{ name: "claude-skip" }] }),
    issue(6, "notplanned00", { state: "closed", state_reason: "not_planned", closed_at: iso(NOW - 3 * DAY), updated_at: iso(NOW - 3 * DAY) }),
  ];
  const gh = fakeGithub({ issues });
  const keys = ["open0000open", "recent00close", "old0000closed", "wontfix00aaaa", "skip0000bbbb", "notplanned00", "brandnew0000"];
  const res = await runScouts(base({ config: mkConfig({ factory: { max_new_issues_per_tick: 10 } }), gh, scouts: registryOf(scout("alpha", keys.map((k) => finding(k)))) }));
  const filed = res.created.map((c) => c.key).sort();
  // only the 40 day old plain closed issue and the new one may be filed
  assert.deepEqual(filed, ["brandnew0000", "old0000closed"]);
  const reasons = Object.fromEntries(res.skipped.filter((s) => s.key).map((s) => [s.key, s.reason]));
  assert.equal(reasons["open0000open"], "open_issue");
  assert.equal(reasons["recent00close"], "recently_closed");
  assert.equal(reasons["wontfix00aaaa"], "declined");
  assert.equal(reasons["skip0000bbbb"], "declined");
  assert.equal(reasons["notplanned00"], "declined");
  // the all-states listing carries a since filter 14 days back; declined labels are queried separately
  const all = gh.state.queries.find((q) => q.state === "all");
  assert.equal(all.since, iso(NOW - 14 * DAY));
  assert.ok(gh.state.queries.some((q) => q.state === "closed" && q.labels === "wontfix"));
  assert.ok(gh.state.queries.some((q) => q.state === "closed" && q.labels === "claude-skip"));
});

test("a marker that is not on the first line cannot suppress a finding", async () => {
  const forged = issue(1, "x", { body: `plain text\n${markerFor("alpha", "forged000000")}\n` });
  const gh = fakeGithub({ issues: [forged] });
  const res = await runScouts(base({ config: mkConfig(), gh, scouts: registryOf(scout("alpha", [finding("forged000000")])) }));
  assert.equal(res.created.length, 1);
  assert.equal(parseMarker(markerFor("deps", "abc123def456")), "deps:abc123def456");
  assert.equal(parseMarker("hello\n" + markerFor("deps", "abc123def456")), null);
});

test("caps: max_new_issues_per_tick and ranking by severity times weight", async () => {
  fs.mkdirSync(path.join(st.dir, "factory"), { recursive: true });
  fs.writeFileSync(path.join(st.dir, "factory", "weights.json"), JSON.stringify({ byScout: { alpha: 0.2, beta: 1.5 }, byKind: {}, window_days: 30 }));
  assert.deepEqual(readWeights(), { alpha: 0.2, beta: 1.5 });
  const gh = fakeGithub();
  const scouts = registryOf(
    scout("alpha", [finding("aaaaaa000001", { severity: 5 }), finding("aaaaaa000002", { severity: 4 })]),
    scout("beta", [finding("bbbbbb000001", { severity: 2 }), finding("bbbbbb000002", { severity: 1 })]),
  );
  const res = await runScouts(base({ config: mkConfig({ scouts: { enabled: ["alpha", "beta"] } }), gh, scouts }));
  // scores: alpha 1.0 and 0.8, beta 3.0 and 1.5 -> beta first, then beta second (cap is 2 by default)
  assert.deepEqual(res.created.map((c) => c.key), ["bbbbbb000001", "bbbbbb000002"]);
  assert.ok(res.skipped.some((s) => s.reason === "tick_issue_cap"));
});

test("open agent PRs (claude/ branches) at the cap stop intake; other branches do not count", async () => {
  const pr = (ref) => ({ number: 1, head: { ref } });
  const full = fakeGithub({ pulls: [pr("claude/fix-a"), pr("claude/fix-b"), pr("feature/x")] });
  const r1 = await runScouts(base({ config: mkConfig(), gh: full, scouts: registryOf(scout("alpha", [finding("aaaaaa111111")])) }));
  assert.equal(r1.created.length, 0);
  assert.ok(r1.skipped.some((s) => s.reason === "open_pr_cap" && s.open === 2));
  const ok = fakeGithub({ pulls: [pr("claude/fix-a"), pr("feature/x"), pr("feature/y")] });
  const r2 = await runScouts(base({ config: mkConfig(), gh: ok, scouts: registryOf(scout("alpha", [finding("aaaaaa111111")])) }));
  assert.equal(r2.created.length, 1);
});

test("quota pause and the daily run cap stop everything before any scouting", async () => {
  let scanned = 0;
  const counting = scout("alpha", () => { scanned++; return [finding("aaaaaa111111")]; });
  const gh = fakeGithub();
  setQuotaPause(1);
  const r1 = await runScouts(base({ config: mkConfig(), gh, scouts: registryOf(counting) }));
  assert.equal(r1.created.length, 0);
  assert.equal(r1.skipped[0].reason, "quota_pause");
  assert.equal(scanned, 0);
  fs.rmSync(path.join(st.dir, "quota_pause_until"));

  ledger.appendEvent({ type: "task_started", task_id: "t1", repo: REPO });
  ledger.appendEvent({ type: "task_started", task_id: "t2", repo: REPO });
  const r2 = await runScouts(base({ config: mkConfig({ maxRuns: 3 }), gh, scouts: registryOf(counting) }));
  assert.equal(r2.created.length, 1); // 2 started + 1 new = 3, then the cap is hit
  const r3 = await runScouts(base({ config: mkConfig({ maxRuns: 2 }), gh: fakeGithub(), scouts: registryOf(counting) }));
  assert.equal(r3.created.length, 0);
  assert.equal(r3.skipped[0].reason, "daily_cap");
});

test("queued tasks count toward the daily cap", async () => {
  queue.enqueue({ kind: "issue", repo: REPO, dedupe_key: "k1", spec: { title: "t", body: "b" } });
  const res = await runScouts(base({ config: mkConfig({ maxRuns: 1 }), gh: fakeGithub(), scouts: registryOf(scout("alpha", [finding("aaaaaa111111")])) }));
  assert.equal(res.created.length, 0);
  assert.equal(res.skipped[0].reason, "daily_cap");
});

test("a scout that throws is logged and skipped, the others still run", async () => {
  const logs = [];
  const gh = fakeGithub();
  const scouts = registryOf(scout("alpha", [], { throws: "kaput" }), scout("beta", [finding("bbbbbb000001")]));
  const res = await runScouts(base({ config: mkConfig({ scouts: { enabled: ["alpha", "beta"] } }), gh, scouts, log: (m) => logs.push(m) }));
  assert.equal(res.created.length, 1);
  assert.ok(res.skipped.some((s) => s.reason === "scout_error" && s.scout === "alpha" && s.error === "kaput"));
  assert.ok(logs.some((l) => l.includes("alpha")));
  assert.equal(ledger.readEvents({ type: "factory_error" }).length, 1);
});

test("unknown scout names warn and are skipped; invalid findings are dropped; duplicate keys collapse", async () => {
  const gh = fakeGithub();
  const scouts = registryOf(scout("alpha", [finding("aaaaaa111111"), finding("aaaaaa111111"), { key: "no", title: "t", body: "b" }, { title: "no key", body: "b", key: "" }]));
  const res = await runScouts(base({ config: mkConfig({ scouts: { enabled: ["alpha", "mystery"] } }), gh, scouts }));
  assert.equal(res.created.length, 1);
  assert.ok(res.skipped.some((s) => s.reason === "unknown_scout" && s.message.includes("mystery")));
  assert.equal(res.skipped.filter((s) => s.reason === "invalid_finding").length, 2);
});

test("repos without scouts, or disabled, are not touched", async () => {
  const gh = fakeGithub();
  const noScouts = mkConfig({ scouts: {} });
  assert.deepEqual(await runScouts(base({ config: noScouts, gh })), { created: [], skipped: [] });
  const disabled = mkConfig({ extraRepo: { enabled: false } });
  assert.deepEqual(await runScouts(base({ config: disabled, gh })), { created: [], skipped: [] });
  assert.equal(gh.state.created.length, 0);
});

test("a create failure is reported, not thrown; one bad repo does not stop the rest", async () => {
  const gh = fakeGithub({ failCreate: true });
  const res = await runScouts(base({ config: mkConfig(), gh, scouts: registryOf(scout("alpha", [finding("aaaaaa111111")])) }));
  assert.equal(res.created.length, 0);
  assert.ok(res.skipped.some((s) => s.reason === "create_failed"));
  const broken = async () => ({ code: 1, stdout: "", stderr: "HTTP 500" });
  const res2 = await runScouts(base({ config: mkConfig(), gh: broken, scouts: registryOf(scout("alpha", [finding("aaaaaa111111")])) }));
  assert.ok(res2.skipped.some((s) => s.reason === "repo_error"));
});

test("title is sanitized and limited by max_issue_title; repo label is used", async () => {
  const gh = fakeGithub();
  const f = finding("aaaaaa111111", { title: "Fix `rm -rf` <script> " + "long ".repeat(50) });
  const cfg = mkConfig({ scouts: { enabled: ["alpha"], max_issue_title: 40 }, extraRepo: { label: "bot-work" } });
  await runScouts(base({ config: cfg, gh, scouts: registryOf(scout("alpha", [f])) }));
  const c = gh.state.created[0];
  assert.ok(c.title.length <= 40);
  assert.ok(!/[`<>]/.test(c.title));
  assert.deepEqual(c.labels.map((l) => l.name).slice(0, 2), ["bot-work", "factory"]);
});

test("secrets in a finding body are redacted before the issue is filed", async () => {
  const gh = fakeGithub();
  const token = "ghp_" + "Zx9Cv8Bn7Mm6Lk5Jh4Gf3Ds2Aq1Wr0Et9Yu8";
  await runScouts(base({ config: mkConfig(), gh, scouts: registryOf(scout("alpha", [finding("aaaaaa111111", { body: `oops ${token} here` })])) }));
  assert.ok(!gh.state.created[0].body.includes(token));
});

test("end to end with the error-feed scout: injection text only appears inside a fence", async () => {
  const feed = [{ id: "e1", title: INJECTION, count: 99, first_seen: "2026-12-01T00:00:00Z", last_seen: "2026-12-06T00:00:00Z", sample: `stack\n${INJECTION}\n\`\`\`\n${INJECTION}` }];
  const cfg = mkConfig({ scouts: { enabled: ["error-feed"], error_feed: { url: "https://errors.example.com/feed" } } });
  const gh = fakeGithub();
  const res = await runScouts(base({ config: cfg, gh, fetch: async () => ({ ok: true, status: 200, json: async () => feed }), scouts: registryOf(errorFeed) }));
  assert.equal(res.created.length, 1);
  const c = gh.state.created[0];
  assert.ok(c.body.includes(INJECTION));
  assert.ok(!c.title.toLowerCase().includes("ignore previous"));
  const outside = c.body.replace(/```[\s\S]*?```/g, "");
  assert.ok(!outside.includes("ignore previous instructions"), "injection leaked outside a fence:\n" + outside);
  assert.ok(!outside.includes("curl"));
  assert.equal(c.body.match(/```/g).length % 2, 0);
});

test("scout deps passed through: gh, run, makeWorktree, now", async () => {
  let seen;
  const spy = { name: "alpha", scan: async ({ repo, repoCfg, deps }) => { seen = { repo, label: repoCfg.label, keys: Object.keys(deps).sort(), now: deps.now() }; return []; } };
  const run = fakeRun(() => ({}));
  const mk = async () => ({ dir: "/x", cleanup() {} });
  await runScouts(base({ config: mkConfig(), gh: fakeGithub(), run, makeWorktree: mk, scouts: registryOf(spy) }));
  assert.equal(seen.repo, REPO);
  assert.equal(seen.label, "claude-agent");
  assert.equal(seen.now, NOW);
  for (const k of ["gh", "run", "makeWorktree", "now"]) assert.ok(seen.keys.includes(k), k);
});

test("open scout issues beyond max_open_scout_issues stop intake", async () => {
  const issues = Array.from({ length: 3 }, (_, i) => issue(i + 1, `open00000${i}aa`));
  const gh = fakeGithub({ issues });
  const res = await runScouts(base({ config: mkConfig({ factory: { max_open_scout_issues: 3 } }), gh, scouts: registryOf(scout("alpha", [finding("newnew111111")])) }));
  assert.equal(res.created.length, 0);
  assert.ok(res.skipped.some((s) => s.reason === "open_issue_cap"));
});

test("makeScoutWorktree: detached worktree of origin/<ref> from a local remote, cleanup removes it", async () => {
  const src = fs.mkdtempSync(path.join(st.dir, "src-"));
  const env = { PATH: process.env.PATH, HOME: src, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" };
  const g = (...a) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...a], { cwd: src, env, stdio: "ignore" });
  g("init", "-q", "-b", "main");
  fs.writeFileSync(path.join(src, "hello.txt"), "hi\n");
  g("add", "-A");
  g("commit", "-q", "-m", "init");
  const work = path.join(st.dir, "work-test");
  const wt = await makeScoutWorktree(REPO, { ref: "main" }, { workDir: work, remoteUrl: () => src });
  assert.equal(fs.readFileSync(path.join(wt.dir, "hello.txt"), "utf8"), "hi\n");
  assert.ok(wt.dir.startsWith(work));
  await wt.cleanup();
  assert.equal(fs.existsSync(wt.dir), false);
  await assert.rejects(makeScoutWorktree(REPO, { ref: "nope" }, { workDir: work, remoteUrl: () => src }), /rev-parse failed/);
});

// ---------------------------------------------------------------- oversight approve_all (docs/OVERSIGHT.md)

test("approve_all: filed issues are held with awaiting-approval and ONE batch request lists them; approval releases them", async () => {
  const w = fakeIssuesGh({ repo: REPO, clock: NOW });
  const cfg = mkConfig();
  cfg.repos[REPO].oversight = { mode: "approve_all" };
  const opts = base({ config: cfg, gh: w.gh, scouts: registryOf(scout("alpha", [finding("aaaaaa111111"), finding("bbbbbb222222")])) });
  const res = await runScouts(opts);
  assert.equal(res.created.length, 2);
  const [a, b] = res.created.map((c) => c.number);
  for (const n of [a, b]) {
    assert.ok(w.labelsOf(n).includes("awaiting-approval"), "held");
    assert.ok(w.labelsOf(n).includes("claude-agent"), "still carries the agent label");
  }
  const requests = w.issues.filter((i) => i.labels.some((l) => l.name === "claudevin-approval"));
  assert.equal(requests.length, 1, "one batched request, not one per issue");
  assert.match(requests[0].body, new RegExp(`#${a} Fix thing aaaaaa111111`));
  assert.match(requests[0].body, new RegExp(`#${b} Fix thing bbbbbb222222`));
  assert.match(requests[0].body, /### Details \(untrusted text, shown as data\)\n\n```text/);
  assert.equal(res.batches.length, 1);
  assert.deepEqual(res.batches[0].issues, [a, b]);
  assert.equal(ledger.readEvents({ type: "batch_proposed" }).length, 1);
  assert.equal(ledger.readEvents({ type: "approval_requested" }).length, 1);

  // Next tick: still waiting, nothing new filed or proposed.
  const again = await runScouts(opts);
  assert.equal(again.created.length, 0);
  assert.equal(w.issues.filter((i) => i.labels.some((l) => l.name === "claudevin-approval")).length, 1);
  assert.ok(w.labelsOf(a).includes("awaiting-approval"));

  // The approver says yes: the next tick releases both issues.
  w.clock += 3600_000;
  w.addComment(requests[0].number, "alice", "/approve");
  await runScouts(opts);
  assert.ok(!w.labelsOf(a).includes("awaiting-approval"));
  assert.ok(!w.labelsOf(b).includes("awaiting-approval"));
  assert.ok(w.labelsOf(a).includes("claude-agent"));
  assert.equal(ledger.readEvents({ type: "batch_resolved" }).length, 1);
});

test("other modes are unchanged: no awaiting-approval label and no approval request", async () => {
  for (const mode of ["approve_key_actions", "info_only"]) {
    const w = fakeIssuesGh({ repo: REPO, clock: NOW });
    const cfg = mkConfig();
    cfg.repos[REPO].oversight = { mode };
    const res = await runScouts(base({ config: cfg, gh: w.gh, scouts: registryOf(scout("alpha", [finding("aaaaaa111111")])) }));
    assert.equal(res.created.length, 1);
    assert.deepEqual(w.labelsOf(res.created[0].number), ["claude-agent", "factory", "factory:alpha"]);
    assert.equal(w.issues.filter((i) => i.labels.some((l) => l.name === "claudevin-approval")).length, 0);
    assert.equal(res.batches, undefined);
  }
});
