import test, { beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { useTempState } from "../test/helpers.mjs";
import { loadConfig } from "../lib/config.mjs";
import { readEvents } from "../lib/ledger.mjs";
import * as queue from "../lib/queue.mjs";
import { quotaPaused } from "../lib/guard.mjs";
import { runTask, branchName, NOTE_MARKER } from "./run-task.mjs";
import { parseTestsSha } from "../factory/policy.mjs";

const KEY = "ANTHROPIC" + "_API_KEY"; // concatenated so secret scanners ignore the fixture

const REPO = "acme/widgets";
const ID = ["-c", "user.name=seed", "-c", "user.email=seed@example.invalid", "-c", "core.hooksPath=/dev/null"];
const git = (cwd, ...args) => {
  const r = spawnSync("git", [...ID, ...args], { cwd, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
};

let state;
let tmp;
let remote;

beforeEach(() => {
  state = useTempState();
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "swe-run-"));
  remote = path.join(tmp, "remote.git");
  git(tmp, "init", "--bare", "-b", "main", remote);
  const seed = path.join(tmp, "seed");
  git(tmp, "clone", "--quiet", remote, seed);
  git(seed, "checkout", "-q", "-b", "main");
  fs.writeFileSync(path.join(seed, "README.md"), "# widgets\n");
  fs.writeFileSync(path.join(seed, "app.js"), "export const a = 1;\n");
  git(seed, "add", "-A");
  git(seed, "commit", "-q", "-m", "seed");
  git(seed, "push", "-q", "origin", "main");
});

afterEach(() => {
  state.cleanup();
  fs.rmSync(tmp, { recursive: true, force: true });
});

function makeConfig(over = {}) {
  return loadConfig({
    owner_login: "owner",
    limits: { max_concurrent: 1, max_runs_per_day: 6, max_turns: 5, timeout_min: 2, quota_pause_hours: 6 },
    repos: {
      [REPO]: {
        enabled: true,
        default_branch: "main",
        allowed_actors: ["owner"],
        test_commands: [["node", "-e", "process.exit(0)"]],
        allowed_bash: ["npm test"],
        deny_paths: ["wrangler.toml", "migrations/"],
        max_diff_lines: 20,
        ...over,
      },
    },
  });
}

function makeTask(over = {}) {
  const id = over.id || "t_20261207T164500_ab12";
  return {
    id,
    kind: "issue",
    repo: REPO,
    status: "running",
    created_at: "2026-12-07T16:45:00.000Z",
    started_at: null,
    finished_at: null,
    priority: 5,
    attempt: 0,
    parent_id: null,
    dedupe_key: `issue:${REPO}#12:x`,
    source: { type: "issue", number: 12, url: `https://github.com/${REPO}/issues/12`, actor: "owner" },
    spec: { title: "Fix the add bug", body: "a is wrong", branch_hint: "fix-add-bug" },
    limits: { max_turns: 5, timeout_ms: 60000, max_diff_lines: 150 },
    result: null,
    ...over,
  };
}

function fakeGithub(issueLabels = []) {
  const calls = { pulls: [], comments: [], labels: [] };
  return {
    calls,
    async getIssue() {
      return { labels: issueLabels.map((name) => ({ name })) };
    },
    async addLabel(repo, number, label) {
      calls.labels.push({ repo, number, label });
      return {};
    },
    async createDraftPull(repo, args) {
      calls.pulls.push({ repo, ...args });
      return { number: 7, html_url: `https://github.com/${repo}/pull/7` };
    },
    async commentIssue(repo, number, body) {
      calls.comments.push({ repo, number, body });
      return {};
    },
  };
}

// Stub for claude: applies `edit(cwd)` and returns a runClaude style result.
function stubClaude(edit, extra = {}) {
  const calls = [];
  const fn = async (opts) => {
    calls.push(opts);
    await edit(opts.cwd);
    return { ok: true, text: "What I changed: a\nWhy: b\nHow I tested: c", costUsd: 0.05, turns: 3, sessionId: "s", quota: false, ...extra };
  };
  fn.calls = calls;
  return fn;
}

function deps(over = {}) {
  return {
    config: makeConfig(),
    remoteUrl: () => remote,
    github: fakeGithub(),
    checkResource: async (name) => ({ name, ok: true, reason: null, retry_after_s: null, detail: "fake" }), // no real gh, adb or disk probe
    knowledge: { getContext: () => "" },
    now: () => new Date("2026-12-07T17:00:00Z"),
    runClaude: stubClaude((cwd) => fs.writeFileSync(path.join(cwd, "app.js"), "export const a = 2;\n")),
    ...over,
  };
}

const remoteBranches = () => git(remote, "for-each-ref", "--format=%(refname:short)", "refs/heads").split("\n").filter(Boolean);

test("happy path opens a draft PR from a claude/ branch", async () => {
  const mainBefore = git(remote, "rev-parse", "main");
  const d = deps();
  const res = await runTask(makeTask(), d);
  assert.equal(res.outcome, "pr_opened", res.notes);
  assert.equal(res.pr_url, `https://github.com/${REPO}/pull/7`);
  assert.equal(res.cost_usd, 0.05);
  assert.equal(res.turns, 3);
  assert.match(res.branch, /^claude\/issue-20261207-fix-add-bug-ab12$/);
  assert.deepEqual(remoteBranches().sort(), ["main", res.branch].sort());
  assert.equal(git(remote, "rev-parse", "main"), mainBefore, "default branch untouched");
  const pr = d.github.calls.pulls[0];
  assert.equal(pr.base, "main");
  assert.equal(pr.head, res.branch);
  assert.equal(pr.title, "Fix the add bug");
  assert.match(pr.body, /Status: passing/);
  assert.match(pr.body, /app\.js/);
  assert.equal(git(remote, "log", "-1", "--format=%an <%ae>", res.branch), "claudevin <noreply@users.noreply.github.com>");
  assert.match(git(remote, "log", "-1", "--format=%B", res.branch), /Fix the add bug\n\nCo-authored-by: Claude <noreply@anthropic.com>/);
  assert.equal(git(remote, "show", `${res.branch}:app.js`), "export const a = 2;");
  const c = d.github.calls.comments[0];
  assert.equal(c.number, 12);
  assert.ok(c.body.startsWith(`${NOTE_MARKER}\n`), "comment starts with the note marker");
  assert.match(c.body, /pull\/7/);
  const ev = readEvents({ type: "pr_opened" });
  assert.equal(ev.length, 1);
  assert.equal(ev[0].pr_number, 7);
  assert.equal(fs.existsSync(path.join(state.dir, "work", makeTask().id)), false, "worktree removed");
  // sandbox settings were handed to claude and live outside the worktree
  const opts = d.runClaude.calls[0];
  assert.ok(opts.settingsPath && !opts.settingsPath.startsWith(opts.cwd));
  assert.ok(opts.allowedTools.includes("Bash(npm test:*)"));
  assert.ok(opts.disallowedTools.includes("Bash(git push:*)"));
});

test("no change gives no_change and pushes nothing", async () => {
  const d = deps({ runClaude: stubClaude(() => {}) });
  const res = await runTask(makeTask(), d);
  assert.equal(res.outcome, "no_change");
  assert.deepEqual(remoteBranches(), ["main"]);
  assert.equal(d.github.calls.pulls.length, 0);
});

test("touching a deny-listed path is rejected and nothing is pushed", async () => {
  const d = deps({ runClaude: stubClaude((cwd) => fs.writeFileSync(path.join(cwd, "wrangler.toml"), "name = 'x'\n")) });
  const res = await runTask(makeTask(), d);
  assert.equal(res.outcome, "rejected");
  assert.match(res.reject_reason, /deny_path.*wrangler\.toml/);
  assert.deepEqual(remoteBranches(), ["main"]);
  assert.equal(d.github.calls.pulls.length, 0);
});

test("a secret in the diff is rejected", async () => {
  const fake = "gh" + "p_" + "a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8";
  const d = deps({ runClaude: stubClaude((cwd) => fs.writeFileSync(path.join(cwd, "app.js"), `export const t = "${fake}";\n`)) });
  const res = await runTask(makeTask(), d);
  assert.equal(res.outcome, "rejected");
  assert.match(res.reject_reason, /^secret_detected/);
  assert.ok(!res.notes.includes(fake));
  assert.deepEqual(remoteBranches(), ["main"]);
});

test("a diff over the size limit is rejected", async () => {
  const big = Array.from({ length: 60 }, (_, i) => `export const v${i} = ${i};`).join("\n") + "\n";
  const d = deps({ runClaude: stubClaude((cwd) => fs.writeFileSync(path.join(cwd, "big.js"), big)) });
  const res = await runTask(makeTask(), d);
  assert.equal(res.outcome, "rejected");
  assert.match(res.reject_reason, /^diff_too_large/);
  assert.deepEqual(remoteBranches(), ["main"]);
});

test("quota text pauses new runs and requeues the task", async () => {
  const t = queue.enqueue({ kind: "issue", repo: REPO, spec: { title: "T", body: "B" }, source: { type: "issue", number: 12, actor: "owner" } });
  const claimed = queue.claimNext();
  assert.equal(claimed.id, t.id);
  const d = deps({ runClaude: async () => ({ ok: false, text: "usage limit reached", costUsd: 0, turns: 0, quota: true }) });
  const res = await runTask(claimed, d);
  assert.equal(res.outcome, "failed");
  assert.equal(res.requeued, true);
  assert.match(res.notes, /quota/);
  assert.equal(quotaPaused().paused, true);
  assert.ok(fs.existsSync(path.join(state.dir, "quota_pause_until")));
  const after = queue.get(t.id);
  assert.equal(after.status, "queued");
  assert.equal(after.attempt, 1);
  assert.deepEqual(remoteBranches(), ["main"]);
});

test("a PR from an issue carries a closing keyword so merging closes the issue", async () => {
  const d = deps();
  const res = await runTask(makeTask(), d);
  assert.equal(res.outcome, "pr_opened", res.notes);
  assert.match(d.github.calls.pulls[0].body, /^Closes #12$/m);
});

test("a PR from a comment or a review does not claim to close anything", async () => {
  const d = deps();
  const res = await runTask(makeTask({ source: { type: "comment", number: 12, url: `https://github.com/${REPO}/issues/12#c1`, actor: "owner" } }), d);
  assert.equal(res.outcome, "pr_opened", res.notes);
  assert.doesNotMatch(d.github.calls.pulls[0].body, /Closes #/);
});

test("the PR header names the exact commit the tests ran on (the pushed head), and only for a passing run", async () => {
  const d = deps();
  const res = await runTask(makeTask(), d);
  assert.equal(res.outcome, "pr_opened", res.notes);
  const body = d.github.calls.pulls[0].body;
  const pushed = git(remote, "rev-parse", res.branch);
  assert.ok(body.startsWith("<!-- claudevin:pr -->\n<!-- claudevin:tests=pass -->\n<!-- claudevin:tests-sha=" + pushed + " -->\n"), body.slice(0, 200));
  assert.equal(parseTestsSha(body), pushed);
  const f = deps({ config: makeConfig({ test_commands: [["node", "-e", "process.exit(1)"]] }) });
  await runTask(makeTask(), f);
  assert.doesNotMatch(f.github.calls.pulls[0].body, /tests-sha/);
});

test("failing tests still open a draft PR that says so", async () => {
  const d = deps({ config: makeConfig({ test_commands: [["node", "-e", "console.log('boom'); process.exit(1)"]] }) });
  const res = await runTask(makeTask(), d);
  assert.equal(res.outcome, "pr_opened");
  assert.match(res.notes, /tests failing/);
  const body = d.github.calls.pulls[0].body;
  assert.match(body, /tests failing/);
  assert.match(body, /boom/);
});

test("the model never receives tokens or ANTHROPIC_* variables", async () => {
  const saved = {};
  const secrets = { GH_TOKEN: "t1", GITHUB_TOKEN: "t2", [KEY]: "k1", ANTHROPIC_AUTH_TOKEN: "k2" };
  for (const [k, v] of Object.entries(secrets)) {
    saved[k] = process.env[k];
    process.env[k] = v;
  }
  try {
    const seen = [];
    const fakeProc = async (cmd, args, opts) => {
      seen.push({ cmd, args, env: opts.env, cwd: opts.cwd });
      fs.writeFileSync(path.join(opts.cwd, "app.js"), "export const a = 3;\n");
      return { code: 0, stdout: JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "ok", total_cost_usd: 0.01, num_turns: 2 }), stderr: "", timedOut: false };
    };
    const d = deps({ run: fakeProc, claudeBin: "stub-claude" });
    delete d.runClaude; // use the real runner on top of the fake process
    const res = await runTask(makeTask(), d);
    assert.equal(res.outcome, "pr_opened", res.notes);
    assert.equal(seen.length, 1);
    assert.equal(seen[0].cmd, "stub-claude");
    for (const k of Object.keys(secrets)) assert.ok(!(k in seen[0].env), `${k} leaked`);
    assert.ok(!Object.keys(seen[0].env).some((k) => k.startsWith("ANTHROPIC_")));
    assert.ok(seen[0].args.includes("--settings"));
  } finally {
    for (const k of Object.keys(secrets)) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
});

test("never pushes to the default branch, even if the hint says so", async () => {
  const d = deps();
  const res = await runTask(makeTask({ spec: { title: "T", body: "B", branch_hint: "main" } }), d);
  assert.equal(res.outcome, "pr_opened");
  assert.ok(res.branch.startsWith("claude/"));
  assert.notEqual(res.branch, "main");
});

test("branchName shape", () => {
  assert.equal(branchName(makeTask(), new Date("2026-12-07T00:00:00Z")), "claude/issue-20261207-fix-add-bug-ab12");
  assert.match(branchName(makeTask({ spec: { title: "Hello, World!!" } }), new Date("2026-12-07T00:00:00Z")), /hello-world/);
});

test("disabled repo and non-allowed actor are rejected before any work", async () => {
  const d = deps({ config: makeConfig({ enabled: false }) });
  assert.equal((await runTask(makeTask(), d)).reject_reason, "repo_not_enabled");
  const d2 = deps();
  const res = await runTask(makeTask({ source: { type: "issue", number: 12, actor: "stranger" } }), d2);
  assert.equal(res.outcome, "rejected");
  assert.equal(res.reject_reason, "actor_not_allowed");
  assert.equal(d2.runClaude.calls.length, 0);
});

test("comment tasks with continue_branch push new commits to the existing PR branch", async () => {
  const first = await runTask(makeTask(), deps());
  assert.equal(first.outcome, "pr_opened", first.notes);
  const d = deps({ runClaude: stubClaude((cwd) => fs.writeFileSync(path.join(cwd, "extra.js"), "export const e = 1;\n")) });
  const task = makeTask({
    id: "t_20261207T170000_cd34",
    kind: "comment",
    source: { type: "comment", number: 7, url: `https://github.com/${REPO}/pull/7#issuecomment-1`, actor: "owner" },
    spec: { title: "Also add extra", body: "@claude add extra.js", pr_number: 7, continue_branch: first.branch },
  });
  const res = await runTask(task, d);
  assert.equal(res.outcome, "pr_opened", res.notes);
  assert.equal(res.branch, first.branch);
  assert.equal(res.pr_url, `https://github.com/${REPO}/pull/7`);
  assert.equal(d.github.calls.pulls.length, 0, "no second PR");
  assert.equal(git(remote, "rev-list", "--count", `main..${first.branch}`), "2");
  assert.equal(git(remote, "show", `${first.branch}:extra.js`), "export const e = 1;");
  assert.equal(git(remote, "show", `${first.branch}:app.js`), "export const a = 2;");
  assert.deepEqual(remoteBranches().sort(), ["main", first.branch].sort());
  const c = d.github.calls.comments[0];
  assert.equal(c.number, 7);
  assert.ok(c.body.startsWith(`${NOTE_MARKER}\n`));
  assert.equal(readEvents({ type: "pr_opened" }).length, 1, "no second pr_opened event");
});

test("continue_branch must be an existing claude/ branch", async () => {
  const d = deps();
  for (const bad of ["main", "feature/x", "claude/../main"]) {
    const res = await runTask(makeTask({ kind: "comment", spec: { title: "T", body: "B", continue_branch: bad } }), d);
    assert.equal(res.outcome, "rejected", bad);
    assert.equal(res.reject_reason, "continue_branch_not_allowed");
  }
  const missing = await runTask(makeTask({ kind: "comment", spec: { title: "T", body: "B", continue_branch: "claude/nope" } }), d);
  assert.equal(missing.outcome, "failed");
  assert.equal(d.runClaude.calls.length, 0);
});

test("hold and needs-owner labels on the source issue are copied to the PR", async () => {
  const d = deps({ github: fakeGithub(["claude-agent", "hold", "needs-owner", "factory"]) });
  const res = await runTask(makeTask(), d);
  assert.equal(res.outcome, "pr_opened", res.notes);
  assert.deepEqual(d.github.calls.labels, [
    { repo: REPO, number: 7, label: "hold" },
    { repo: REPO, number: 7, label: "needs-owner" },
  ]);
});

test("no hold labels on the issue means no labels added", async () => {
  const d = deps({ github: fakeGithub(["claude-agent"]) });
  const res = await runTask(makeTask(), d);
  assert.equal(res.outcome, "pr_opened", res.notes);
  assert.deepEqual(d.github.calls.labels, []);
});

test("oversight approve_all: an issue still labelled awaiting-approval is not worked on", async () => {
  const d = deps({ config: makeConfig({ oversight: { mode: "approve_all" } }), github: fakeGithub(["claude-agent", "awaiting-approval"]) });
  const res = await runTask(makeTask(), d);
  assert.equal(res.outcome, "rejected");
  assert.equal(res.reject_reason, "awaiting_approval");
  assert.equal(d.runClaude.calls.length, 0, "the model never ran");
  assert.deepEqual(d.github.calls.pulls, []);
});

test("oversight approve_all: an approved issue is worked on, the PR is still a draft, and the human is informed", async () => {
  const d = deps({ config: makeConfig({ oversight: { mode: "approve_all" } }), github: fakeGithub(["claude-agent"]) });
  const res = await runTask(makeTask(), d);
  assert.equal(res.outcome, "pr_opened");
  assert.equal(d.github.calls.pulls.length, 1);
  const informed = readEvents({ type: "action_informed" });
  assert.equal(informed.length, 1);
  assert.equal(informed[0].action, "open_pr");
  assert.equal(informed[0].repo, REPO);
});

test("oversight default mode: no label check and no notices for opening a draft PR", async () => {
  const d = deps({ github: { ...fakeGithub(["awaiting-approval"]) } });
  const res = await runTask(makeTask(), d);
  assert.equal(res.outcome, "pr_opened");
  assert.equal(readEvents({ type: "action_informed" }).length, 0);
});

test("the model's sandbox gets the registry hosts and cache dirs by default, and the repo can replace both", async () => {
  const seen = [];
  const claude = stubClaude((cwd) => fs.writeFileSync(path.join(cwd, "app.js"), "export const a = 2;\n"));
  const wrapped = async (opts) => {
    seen.push({ settings: JSON.parse(fs.readFileSync(opts.settingsPath, "utf8")), allowedTools: opts.allowedTools });
    return claude(opts);
  };
  const first = await runTask(makeTask(), deps({ config: makeConfig({ allowed_bash: undefined }), runClaude: wrapped }));
  assert.equal(first.outcome, "pr_opened", first.notes);
  const s = seen[0].settings.sandbox;
  assert.ok(s.network.allowedDomains.includes("services.gradle.org"));
  assert.ok(s.network.allowedDomains.includes("registry.npmjs.org"));
  assert.ok(s.filesystem.allowWrite.includes(path.join(os.homedir(), ".npm")));
  assert.ok(s.filesystem.allowWrite.includes(path.join(os.homedir(), ".gradle", "caches")));
  assert.equal(s.filesystem.allowWrite.includes(path.join(os.homedir(), ".ssh")), false);
  assert.equal(s.allowUnsandboxedCommands, false);
  assert.equal(s.autoAllowBashIfSandboxed, false);
  assert.ok(s.filesystem.denyRead.includes(path.join(os.homedir(), ".ssh")));
  assert.ok(seen[0].allowedTools.includes("Bash(./gradlew:*)"));
  assert.ok(seen[0].allowedTools.includes("Bash(npm test:*)"));

  // Repo override: no network, no caches, only its own bash list.
  const cfg = makeConfig({ sandbox: { allowed_hosts: [], write_paths: [] }, allowed_bash: ["make test"] });
  const second = await runTask(makeTask({ id: "t_20261207T164600_ab13", dedupe_key: "x" }), deps({ config: cfg, runClaude: wrapped }));
  assert.equal(second.outcome, "pr_opened", second.notes);
  const o = seen[1].settings.sandbox;
  assert.deepEqual(o.network.allowedDomains, []);
  assert.equal(o.filesystem.allowWrite.some((p) => p.startsWith(os.homedir())), false);
  assert.ok(seen[1].allowedTools.includes("Bash(make test:*)"));
  assert.equal(seen[1].allowedTools.includes("Bash(./gradlew:*)"), false);
});

test("the default allowed_bash is Claude Code only: another provider and an explicit empty list get no Bash", async () => {
  const seen = [];
  const claude = stubClaude((cwd) => fs.writeFileSync(path.join(cwd, "app.js"), "export const a = 2;\n"));
  const spy = async (opts) => {
    seen.push(opts.allowedTools);
    return claude(opts);
  };
  const bash = (tools) => tools.filter((t) => t.startsWith("Bash("));
  const other = makeConfig({ allowed_bash: undefined });
  other.llm = { provider: "openai-compatible", base_url: "https://example.invalid/v1", model: "m", api_key_env: "X_KEY" };
  await runTask(makeTask({ id: "t_20261207T164700_ab14" }), deps({ config: other, runClaude: spy }));
  assert.deepEqual(bash(seen[0]), [], "unsandboxed provider: no default shell");
  await runTask(makeTask({ id: "t_20261207T164800_ab15" }), deps({ config: makeConfig({ allowed_bash: [] }), runClaude: spy }));
  assert.deepEqual(bash(seen[1]), []);
});

// ---- make-mergeable follow-ups (router review_autofix): spec.merge_default merges the default branch into the PR branch.

async function openPrBranch() {
  const first = await runTask(makeTask(), deps());
  assert.equal(first.outcome, "pr_opened", first.notes);
  return first.branch;
}
function advanceMain(files) {
  const seed = path.join(tmp, "seed");
  for (const [name, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(seed, name)), { recursive: true });
    fs.writeFileSync(path.join(seed, name), text);
  }
  git(seed, "add", "-A");
  git(seed, "commit", "-q", "-m", "main moves on");
  git(seed, "push", "-q", "origin", "main");
}
function mergeTask(branch, over = {}) {
  return makeTask({
    id: "t_20261207T170500_ef56",
    kind: "comment",
    source: { type: "pr", number: 7, url: `https://github.com/${REPO}/pull/7`, actor: "owner" },
    spec: { title: "Resolve merge conflicts on PR #7", body: "resolve", pr_number: 7, continue_branch: branch, merge_default: true, autofix: { action: "conflicts" } },
    ...over,
  });
}
const parents = (ref) => git(remote, "rev-list", "--parents", "-n", "1", ref).split(" ").slice(1);

test("merge_default: a conflict is resolved by the model and pushed as a real merge commit", async () => {
  const branch = await openPrBranch(); // branch sets app.js a = 2
  const before = git(remote, "rev-parse", branch);
  advanceMain({ "app.js": "export const a = 3;\n" });
  const resolve = stubClaude((cwd) => {
    const cur = fs.readFileSync(path.join(cwd, "app.js"), "utf8");
    assert.match(cur, /<<<<<<< /, "the harness left the conflict for the model");
    fs.writeFileSync(path.join(cwd, "app.js"), "export const a = 5;\n");
  });
  const d = deps({ runClaude: resolve });
  const res = await runTask(mergeTask(branch), d);
  assert.equal(res.outcome, "pr_opened", res.notes);
  assert.equal(d.github.calls.pulls.length, 0, "no second PR");
  const ps = parents(branch);
  assert.equal(ps.length, 2, "two parents: a merge commit, not a rebase");
  assert.equal(ps[0], before, "the push is a fast-forward of the old tip");
  assert.equal(ps[1], git(remote, "rev-parse", "main"));
  assert.equal(git(remote, "show", `${branch}:app.js`), "export const a = 5;");
  assert.match(git(remote, "log", "-1", "--format=%s", branch), /^Merge main into claude\//);
});

test("merge_default: a clean merge needs no edit, and files that only main changed do not trip the deny list or size gate", async () => {
  const branch = await openPrBranch();
  advanceMain({ "README.md": "# widgets v2\n", "migrations/001.sql": "select 1;\n".repeat(60) });
  const d = deps({ runClaude: stubClaude(() => {}) });
  const res = await runTask(mergeTask(branch), d);
  assert.equal(res.outcome, "pr_opened", res.notes);
  assert.equal(parents(branch).length, 2);
  assert.equal(git(remote, "show", `${branch}:README.md`), "# widgets v2");
});

test("merge_default: leftover conflict markers are rejected and nothing is pushed", async () => {
  const branch = await openPrBranch();
  const before = git(remote, "rev-parse", branch);
  advanceMain({ "app.js": "export const a = 3;\n" });
  const d = deps({ runClaude: stubClaude(() => {}) });
  const res = await runTask(mergeTask(branch), d);
  assert.equal(res.outcome, "rejected");
  assert.equal(res.reject_reason, "conflict_markers_left");
  assert.equal(git(remote, "rev-parse", branch), before);
});

// A PR that grew past max_diff_lines (20 here) through follow-ups, each within the gate on its own.
function growPrBranch(branch, lines) {
  const seed = path.join(tmp, "seed");
  git(seed, "fetch", "-q", "origin");
  git(seed, "checkout", "-q", "-B", branch, `origin/${branch}`);
  fs.writeFileSync(path.join(seed, "feature.js"), Array.from({ length: lines }, (_, i) => `export const f${i} = ${i};\n`).join(""));
  git(seed, "add", "-A");
  git(seed, "commit", "-q", "-m", "follow-up");
  git(seed, "push", "-q", "origin", branch);
  git(seed, "checkout", "-q", "main");
}

test("merge_default: a PR already larger than max_diff_lines can still be merged up to date (the gate judges only what the merge adds)", async () => {
  const branch = await openPrBranch(); // app.js a = 2 (2 changed lines)
  growPrBranch(branch, 30); // the PR now changes 32 lines, over the limit of 20
  advanceMain({ "app.js": "export const a = 3;\n" });
  const before = git(remote, "rev-parse", branch);
  const d = deps({ runClaude: stubClaude((cwd) => fs.writeFileSync(path.join(cwd, "app.js"), "export const a = 5;\n")) });
  const res = await runTask(mergeTask(branch), d);
  assert.equal(res.outcome, "pr_opened", res.notes);
  const ps = parents(branch);
  assert.equal(ps.length, 2);
  assert.equal(ps[0], before);
  assert.equal(git(remote, "show", `${branch}:app.js`), "export const a = 5;");
});

test("merge_default: a resolution that adds more than max_diff_lines to the PR is still rejected", async () => {
  const branch = await openPrBranch();
  growPrBranch(branch, 30);
  advanceMain({ "app.js": "export const a = 3;\n" });
  const before = git(remote, "rev-parse", branch);
  const d = deps({
    runClaude: stubClaude((cwd) => {
      fs.writeFileSync(path.join(cwd, "app.js"), "export const a = 5;\n");
      fs.writeFileSync(path.join(cwd, "extra.js"), "export const x = 1;\n".repeat(25));
    }),
  });
  const res = await runTask(mergeTask(branch), d);
  assert.equal(res.outcome, "rejected");
  assert.match(res.reject_reason, /^diff_too_large: \d+ changed lines against main after the merge, the PR had 32 before it; at most 20 more allowed$/);
  assert.equal(git(remote, "rev-parse", branch), before, "nothing pushed");
});

test("merge_default: NEEDS-HUMAN from the model pushes nothing, writes a ledger event and one note on the PR", async () => {
  const branch = await openPrBranch();
  const before = git(remote, "rev-parse", branch);
  advanceMain({ "app.js": "export const a = 3;\n" });
  const d = deps({ runClaude: stubClaude(() => {}, { text: "NEEDS-HUMAN: main removes the feature this PR extends @owner" }) });
  const res = await runTask(mergeTask(branch), d);
  assert.equal(res.outcome, "no_change");
  assert.match(res.notes, /needs human/);
  assert.equal(git(remote, "rev-parse", branch), before);
  const ev = readEvents({ type: "review_autofix_needs_human" });
  assert.equal(ev.length, 1);
  assert.equal(ev[0].pr_number, 7);
  assert.equal(ev[0].action, "conflicts");
  assert.equal(d.github.calls.comments.length, 1);
  assert.ok(d.github.calls.comments[0].body.startsWith(`${NOTE_MARKER}\n`));
  assert.doesNotMatch(d.github.calls.comments[0].body, /@owner/);
});

test("merge_default: a branch that already contains main is a no_change without a model run", async () => {
  const branch = await openPrBranch();
  const claude = stubClaude(() => {});
  const res = await runTask(mergeTask(branch), deps({ runClaude: claude }));
  assert.equal(res.outcome, "no_change");
  assert.match(res.notes, /already contains main/);
  assert.equal(claude.calls.length, 0);
});

test("merge_default is ignored without continue_branch (it cannot start a merge on a fresh branch)", async () => {
  const task = makeTask({ spec: { title: "Fix the add bug", body: "a is wrong", branch_hint: "fix-add-bug", merge_default: true } });
  const res = await runTask(task, deps());
  assert.equal(res.outcome, "pr_opened", res.notes);
  assert.equal(parents(res.branch).length, 1);
});
