import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { tempDir } from "../test/helpers.mjs";
import { main, parseArgs, USAGE } from "./agentctl.mjs";

const BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), "agentctl.mjs");
const REPO = "your-org/your-repo";

let dir;
let stateDir;
let cfgFile;

before(() => {
  dir = tempDir("agentctl-test-");
  stateDir = path.join(dir, "state");
  cfgFile = path.join(dir, "repos.json");
  fs.writeFileSync(
    cfgFile,
    JSON.stringify({
      owner_login: "your-login",
      limits: { max_runs_per_day: 4 },
      repos: {
        [REPO]: { enabled: true, allowed_actors: ["your-login"], test_commands: [["npm", "test"]] },
        "your-org/disabled-repo": { enabled: false },
      },
    }),
  );
});

after(() => fs.rmSync(dir, { recursive: true, force: true }));

function run(args, extraEnv = {}) {
  const env = { ...process.env, CLAUDEVIN_STATE: stateDir, CLAUDEVIN_CONFIG: cfgFile, NO_COLOR: "1", CLAUDEVIN_RESOURCES: "off", ...extraEnv };
  const r = spawnSync(process.execPath, [BIN, ...args], { env, encoding: "utf8" });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

function capture(overrides = {}) {
  const out = [];
  const err = [];
  return { out, err, io: { out: (s) => out.push(s), err: (s) => err.push(s), color: false, ...overrides } };
}

test("parseArgs handles flags, = form and unknown flags", () => {
  const r = parseArgs(["a", "--body=hi there", "b", "--once"], { body: "string", once: "bool" });
  assert.deepEqual(r.positional, ["a", "b"]);
  assert.deepEqual(r.flags, { body: "hi there", once: true });
  assert.throws(() => parseArgs(["--nope"], {}), /unknown option/);
  assert.throws(() => parseArgs(["--body"], { body: "string" }), /needs a value/);
});

test("no command prints usage and exits 2; help exits 0", () => {
  const a = run([]);
  assert.equal(a.code, 2);
  assert.match(a.err, /usage: agentctl/);
  const b = run(["help"]);
  assert.equal(b.code, 0);
  assert.match(b.out, /config-check/);
});

test("unknown command exits 2", () => {
  const r = run(["frobnicate"]);
  assert.equal(r.code, 2);
  assert.match(r.err, /unknown command: frobnicate/);
});

test("status on an empty state dir", () => {
  const r = run(["status"]);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /queue: queued=0 running=0 done=0 failed=0 skipped=0/);
  assert.match(r.out, /runs today: 0 of 4/);
  assert.match(r.out, /quota pause: none/);
  assert.match(r.out, /last events:/);
});

test("enqueue creates a manual task and queue lists it", () => {
  const e = run(["enqueue", REPO, "Fix the thing", "--body", "details here"]);
  assert.equal(e.code, 0, e.err);
  assert.match(e.out, /enqueued t_\S+ for your-org\/your-repo/);
  const q = run(["queue"]);
  assert.equal(q.code, 0, q.err);
  assert.match(q.out, /queued .*your-org\/your-repo\s+Fix the thing/);
  const none = run(["queue", "--status", "done"]);
  assert.match(none.out, /no tasks with status done/);
  const s = run(["status"]);
  assert.match(s.out, /queued=1/);
  assert.match(s.out, /task_enqueued/);
  const file = fs.readdirSync(path.join(stateDir, "queue"))[0];
  const task = JSON.parse(fs.readFileSync(path.join(stateDir, "queue", file), "utf8"));
  assert.equal(task.source.type, "manual");
  assert.equal(task.spec.body, "details here");
});

test("enqueue refuses repos that are not enabled", () => {
  const off = run(["enqueue", "your-org/disabled-repo", "x"]);
  assert.equal(off.code, 1);
  assert.match(off.err, /not enabled/);
  const unknown = run(["enqueue", "your-org/unknown", "x"]);
  assert.equal(unknown.code, 1);
});

test("enqueue usage errors exit 2", () => {
  assert.equal(run(["enqueue"]).code, 2);
  assert.equal(run(["enqueue", REPO]).code, 2);
  assert.equal(run(["enqueue", "not-a-repo", "title"]).code, 2);
});

test("pause and resume change the quota state", () => {
  const p = run(["pause", "2"]);
  assert.equal(p.code, 0, p.err);
  assert.match(p.out, /paused until \d{4}-/);
  assert.match(run(["status"]).out, /quota pause: until /);
  assert.equal(run(["resume"]).code, 0);
  assert.match(run(["status"]).out, /quota pause: none/);
  assert.equal(run(["pause"]).code, 2);
  assert.equal(run(["pause", "abc"]).code, 2);
  assert.equal(run(["pause", "-1"]).code, 2);
});

test("report writes a self-contained html file", () => {
  const out = path.join(dir, "out", "r.html");
  const r = run(["report", "--out", out]);
  assert.equal(r.code, 0, r.err);
  assert.ok(fs.existsSync(out));
  assert.match(fs.readFileSync(out, "utf8"), /Judge this by merge rate, not by PRs opened\./);
});

test("config-check prints green summary when everything is present", async () => {
  const prev = process.env.CLAUDEVIN_CONFIG;
  process.env.CLAUDEVIN_CONFIG = cfgFile;
  try {
    const c = capture({ exec: () => ({ code: 0, stdout: "", stderr: "" }), which: (b) => `/usr/local/bin/${b}` });
    const code = await main(["config-check"], c.io);
    const text = c.out.join("\n");
    assert.equal(code, 0, text);
    assert.match(text, /\[ OK \] config loaded \(2 repo/);
    assert.match(text, /\[ OK \] your-org\/your-repo/);
    assert.match(text, /\[ off \] your-org\/disabled-repo/);
    assert.match(text, /gh is signed in/);
    assert.match(text, /all good/);
  } finally {
    if (prev === undefined) delete process.env.CLAUDEVIN_CONFIG;
    else process.env.CLAUDEVIN_CONFIG = prev;
  }
});

test("config-check goes red when gh or claude is missing", async () => {
  const prev = process.env.CLAUDEVIN_CONFIG;
  process.env.CLAUDEVIN_CONFIG = cfgFile;
  try {
    const c = capture({ exec: () => ({ code: 1, stdout: "", stderr: "" }), which: () => null });
    const code = await main(["config-check"], c.io);
    const text = c.out.join("\n");
    assert.equal(code, 1);
    assert.match(text, /\[FAIL\] gh is not signed in/);
    assert.match(text, /\[FAIL\] claude not found/);
    assert.match(text, /2 problem/);
  } finally {
    if (prev === undefined) delete process.env.CLAUDEVIN_CONFIG;
    else process.env.CLAUDEVIN_CONFIG = prev;
  }
});

test("config-check reports a broken config file as red", async () => {
  const bad = path.join(dir, "bad.json");
  fs.writeFileSync(bad, "{not json");
  const prev = process.env.CLAUDEVIN_CONFIG;
  process.env.CLAUDEVIN_CONFIG = bad;
  try {
    const c = capture({ exec: () => ({ code: 0 }), which: () => "/bin/claude" });
    const code = await main(["config-check"], c.io);
    assert.equal(code, 1);
    assert.match(c.out.join("\n"), /\[FAIL\] config:/);
  } finally {
    if (prev === undefined) delete process.env.CLAUDEVIN_CONFIG;
    else process.env.CLAUDEVIN_CONFIG = prev;
  }
});

test("a missing module gives a clear error and exit 1, not a crash", async () => {
  const c = capture({
    load: async (rel) => {
      const e = new Error(`Cannot find module '${rel}'`);
      e.code = "ERR_MODULE_NOT_FOUND";
      throw e;
    },
  });
  const code = await main(["poll"], c.io);
  assert.equal(code, 1);
  assert.match(c.err.join("\n"), /module router\/poll\.mjs is not available/);
});

test("poll and work --once dispatch to their modules", async () => {
  const calls = [];
  const c = capture({
    load: async (rel) => {
      calls.push(rel);
      if (rel === "router/poll.mjs") return { pollOnce: async () => ({ enqueued: ["a", "b"], skipped: [{ reason: "actor_not_allowed" }] }) };
      if (rel === "worker/daemon.mjs") return { runOnce: async () => ({ ran: 3 }), main: async () => {} };
      throw new Error("unexpected " + rel);
    },
  });
  assert.equal(await main(["poll"], c.io), 0);
  assert.equal(await main(["work", "--once"], c.io), 0);
  const text = c.out.join("\n");
  assert.match(text, /enqueued 2, skipped 1/);
  assert.match(text, /actor_not_allowed/);
  assert.match(text, /ran 3 task/);
  assert.deepEqual(calls, ["router/poll.mjs", "worker/daemon.mjs"]);
});

test("autofix-backfill passes --repo and --dry through and prints a per-PR summary", async () => {
  const seen = [];
  const c = capture({
    load: async (rel) => {
      if (rel !== "router/poll.mjs") throw new Error("unexpected " + rel);
      return {
        autofixBackfill: async (deps, opts) => {
          seen.push(opts);
          return {
            dry: opts.dry,
            repos: [{ repo: "o/r", open: 3, candidates: 2, rows: [{ pr: 5, action: "review_findings", outcome: opts.dry ? "would_enqueue" : "enqueued", reason: "review_findings" }, { pr: 6, action: null, outcome: "skipped", reason: "max_attempts_reached" }] }],
            totals: { enqueued: opts.dry ? 0 : 1, would_enqueue: opts.dry ? 1 : 0, skipped: 1, deferred: 0, clean: 0 },
          };
        },
      };
    },
  });
  assert.equal(await main(["autofix-backfill", "--repo", "o/r", "--dry"], c.io), 0);
  assert.equal(await main(["autofix-backfill"], c.io), 0);
  assert.deepEqual(seen, [{ repo: "o/r", dry: true }, { repo: null, dry: false }]);
  const text = c.out.join("\n");
  assert.match(text, /dry run, nothing changed/);
  assert.match(text, /o\/r: 3 open PR\(s\), 2 agent PR\(s\) considered/);
  assert.match(text, /#5 would_enqueue: review_findings/);
  assert.match(text, /#6 skipped: max_attempts_reached/);
  assert.match(text, /summary: would enqueue 1, deferred 0, skipped 1, clean 0/);
  assert.match(text, /summary: enqueued 1, deferred 0, skipped 1, clean 0/);
  assert.equal(await main(["autofix-backfill", "--repo", "bad"], c.io), 2);
  assert.equal(await main(["autofix-backfill", "extra"], c.io), 2);
  const err = capture({ load: async () => ({ autofixBackfill: async () => ({ error: "repo x/y is not enabled in the config" }) }) });
  assert.equal(await main(["autofix-backfill", "--repo", "x/y"], err.io), 1);
});

test("install, uninstall and print-launchd pass the right flag", async () => {
  const seen = [];
  const root = path.join(dir, "fakeroot");
  fs.mkdirSync(path.join(root, "router"), { recursive: true });
  fs.writeFileSync(path.join(root, "router", "install-launchd.mjs"), "");
  const c = capture({ root, spawn: (file, args) => (seen.push(args[0]), 0) });
  for (const cmd of ["install", "uninstall", "print-launchd"]) assert.equal(await main([cmd], c.io), 0);
  assert.deepEqual(seen, ["--install", "--uninstall", "--print"]);
  const c2 = capture({ root: path.join(dir, "nowhere"), spawn: () => 0 });
  assert.equal(await main(["install"], c2.io), 1);
  assert.match(c2.err.join("\n"), /not available/);
});

test("usage text is ASCII", () => {
  assert.ok(/^[\x20-\x7e\n]*$/.test(USAGE));
});

test("approvals lists pending approval requests; factory digest prints and --send delivers", async () => {
  const seen = [];
  const load = async (rel) => {
    seen.push(rel);
    if (rel === "lib/config.mjs") return { loadConfig: () => ({ cfg: true }) };
    if (rel === "lib/queue.mjs") return { list: () => [] };
    if (rel === "factory/oversight.mjs") {
      return { pendingApprovals: async ({ config }) => (config.cfg ? [{ repo: REPO, action: "merge", age_hours: 2, request_url: "https://github.com/your-org/your-repo/issues/5", expires_at: "2026-12-10T00:00:00.000Z" }] : []) };
    }
    if (rel === "factory/digest.mjs") {
      return {
        buildDigest: async ({ deps }) => ({ text: `digest text ${deps.config.cfg}\n` }),
        sendDigest: async ({ force }) => ({ sent: force === true, notified: true, commented: false, text: "sent text\n" }),
      };
    }
    throw new Error("unexpected " + rel);
  };
  const c = capture({ load });
  assert.equal(await main(["approvals"], c.io), 0);
  const text = c.out.join("\n");
  assert.match(text, /1 waiting/);
  assert.match(text, /your-org\/your-repo {2}merge {2}2 h old, expires 2026-12-10/);
  assert.match(text, /issues\/5/);
  const d = capture({ load });
  assert.equal(await main(["factory", "digest"], d.io), 0);
  assert.match(d.out.join("\n"), /digest text true/);
  const e = capture({ load });
  assert.equal(await main(["factory", "digest", "--send"], e.io), 0);
  assert.match(e.out.join("\n"), /digest: sent \(notify: yes, comment: no\)/);
});

test("cancel drops a queued task, refuses non-queued ones, and checks the id", () => {
  assert.match(USAGE, /cancel <task-id>/);
  const e = run(["enqueue", REPO, "Cancel me"]);
  assert.equal(e.code, 0, e.err);
  const id = e.out.match(/enqueued (t_\S+)/)[1];
  const c = run(["cancel", id]);
  assert.equal(c.code, 0, c.err);
  assert.match(c.out, new RegExp(`cancelled ${id}`));
  const task = JSON.parse(fs.readFileSync(path.join(stateDir, "queue", `${id}.json`), "utf8"));
  assert.equal(task.status, "skipped");
  assert.equal(task.result.outcome, "cancelled");
  const again = run(["cancel", id]);
  assert.equal(again.code, 1);
  assert.match(again.err, /is skipped, not queued; left unchanged/);
  assert.equal(run(["cancel", "t_nope"]).code, 1);
  assert.equal(run(["cancel", "../x"]).code, 2);
  assert.equal(run(["cancel"]).code, 2);
  assert.equal(run(["cancel", "a", "b"]).code, 2);
});

// ---- decide (lib/owner-decision.mjs)

test("decide: usage errors exit 2; a repo not in the config is refused with one JSON line", () => {
  for (const args of [["decide"], ["decide", REPO, "7"], ["decide", "nope", "7", "approve"], ["decide", REPO, "x", "approve"], ["decide", REPO, "7", "merge"], ["decide", REPO, "7", "approve", "--bogus"]]) {
    assert.equal(run(args).code, 2, args.join(" "));
  }
  const r = run(["decide", "someone/else", "7", "approve", "--dry"]);
  assert.equal(r.code, 1);
  assert.deepEqual(JSON.parse(r.out.trim()), { ok: false, dry: true, repo: "someone/else", pr: 7, action: "approve", error: "someone/else is not in the config" });
  assert.match(USAGE, /decide <owner\/repo> <pr> approve\|retry\|close/);
});

test("decide --dry reads the PR and prints what it would do as one JSON line, writing nothing", async () => {
  const prev = process.env.CLAUDEVIN_CONFIG;
  process.env.CLAUDEVIN_CONFIG = cfgFile;
  const writes = [];
  const github = {
    ghJson: async () => ({ login: "your-login" }),
    getPull: async (repo, n) => ({ number: n, state: "open", labels: [{ name: "hold" }, { name: "cv:needs-owner" }], head: { sha: "f".repeat(40), ref: "claude/x", repo: { full_name: REPO } } }),
    listIssueComments: async () => [],
    commentIssue: async (...a) => writes.push(a),
    removeLabel: async (...a) => writes.push(a),
    updateIssue: async (...a) => writes.push(a),
    deleteBranch: async (...a) => writes.push(a),
  };
  try {
    const c = capture({ github });
    const code = await main(["decide", REPO, "7", "approve", "--note", "looks fine", "--dry"], c.io);
    assert.equal(code, 0, c.err.join("\n"));
    assert.equal(c.out.length, 1);
    const res = JSON.parse(c.out[0]);
    assert.equal(res.ok, true);
    assert.equal(res.dry, true);
    assert.deepEqual(res.labels_removed, ["hold", "cv:needs-owner"]);
    assert.match(res.would_post, /^<!-- claudevin:owner-decision action=approve -->\nOwner approved via the decision page on \d{4}-\d{2}-\d{2}\. looks fine$/);
    assert.deepEqual(writes, []);
    // A gh login outside allowed_actors is refused, as JSON.
    const bad = capture({ github: { ...github, ghJson: async () => ({ login: "stranger" }) } });
    assert.equal(await main(["decide", REPO, "7", "close", "--dry"], bad.io), 1);
    assert.match(JSON.parse(bad.out[0]).error, /not in your-org\/your-repo's allowed_actors/);
  } finally {
    if (prev === undefined) delete process.env.CLAUDEVIN_CONFIG;
    else process.env.CLAUDEVIN_CONFIG = prev;
  }
});

// ---- deploy checks (lib/deploy-check.mjs)

function withTaggedConfig(fn) {
  return async () => {
    const file = path.join(dir, "repos-tagged.json");
    fs.writeFileSync(file, JSON.stringify({ owner_login: "your-login", repos: { [REPO]: { enabled: true, allowed_actors: ["your-login"], label: "claude-agent", pr_tags: { enabled: true } } } }));
    const prev = process.env.CLAUDEVIN_CONFIG;
    const prevState = process.env.CLAUDEVIN_STATE;
    process.env.CLAUDEVIN_CONFIG = file;
    process.env.CLAUDEVIN_STATE = stateDir;
    try {
      await fn();
    } finally {
      if (prev === undefined) delete process.env.CLAUDEVIN_CONFIG;
      else process.env.CLAUDEVIN_CONFIG = prev;
      if (prevState === undefined) delete process.env.CLAUDEVIN_STATE;
      else process.env.CLAUDEVIN_STATE = prevState;
    }
  };
}

function deployWorld() {
  const sha = "c".repeat(40);
  const pr = (number, labels, merged_at, body = "") => ({ number, state: "closed", merged_at, title: `Idea: thing ${number}`, body, labels: labels.map((name) => ({ name })), head: { sha, ref: `claude/x${number}`, repo: { full_name: REPO } }, user: { login: "your-login" } });
  const pulls = [
    pr(2, ["cv:merged"], "2026-12-12T10:00:00Z", "## Agent summary\nTo verify, open it and tap Share.\n"),
    pr(1, ["cv:merged"], "2026-12-11T10:00:00Z"),
  ];
  const comments = { 1: [{ id: 5, user: { login: "your-login" }, body: `<!-- claudevin:verified sha=${sha} kind=tests result=pass -->\nok` }], 2: [] };
  const writes = [];
  const github = {
    ghJson: async () => ({ login: "your-login" }),
    listPulls: async (repo, { state }) => pulls.filter((p) => p.state === state),
    listClosedLabelledPulls: async (repo, label, { keep = () => true } = {}) => pulls.filter((p) => p.state === "closed" && (p.labels || []).some((l) => l.name === label) && keep(p)),
    getPull: async (repo, n) => ({ ...pulls.find((p) => p.number === n), merged: true, changed_files: 1 }),
    getPullFiles: async () => [{ filename: "src/a.js", status: "modified", additions: 2, deletions: 1 }],
    listReviews: async () => [],
    listIssueComments: async (repo, n) => comments[n] || [],
    listIssues: async () => [],
    ensureLabel: async (...a) => writes.push(["ensure", ...a]),
    addLabel: async (...a) => writes.push(["add", ...a]),
    removeLabel: async (...a) => writes.push(["remove", ...a]),
    commentIssue: async (...a) => writes.push(["comment", ...a]),
    createIssue: async (...a) => writes.push(["issue", ...a]),
  };
  return { github, writes, pulls };
}

test("deploy-notes and checked: usage errors exit 2; repos not in the config are refused", () => {
  for (const args of [["deploy-notes"], ["deploy-notes", "nope"], ["deploy-notes", REPO, "--bogus"], ["checked"], ["checked", REPO, "7"], ["checked", REPO, "x", "pass"], ["checked", REPO, "7", "maybe"]]) {
    assert.equal(run(args).code, 2, args.join(" "));
  }
  const r = run(["checked", "someone/else", "7", "pass", "--dry"]);
  assert.equal(r.code, 1);
  assert.deepEqual(JSON.parse(r.out.trim()), { ok: false, dry: true, repo: "someone/else", pr: 7, result: "pass", error: "someone/else is not in the config" });
  const n = run(["deploy-notes", REPO]);
  assert.equal(n.code, 1);
  assert.match(n.err, /pr_tags\.enabled is off/);
  assert.match(USAGE, /deploy-notes <owner\/repo> \[--json\]/);
  assert.match(USAGE, /checked <owner\/repo> <pr> pass\|fail/);
});

test(
  "deploy-notes prints markdown (or --json) split into checks and covered by tests, writing nothing",
  withTaggedConfig(async () => {
    const w = deployWorld();
    const c = capture({ github: w.github });
    assert.equal(await main(["deploy-notes", REPO], c.io), 0, c.err.join("\n"));
    const md = c.out.join("\n");
    assert.match(md, /### Check after deploying \(1\)\n\n- \[ \] #2 Idea: thing 2, merged 2026-12-12 \(not tagged yet\)\n {2}- Try: To verify, open it and tap Share\./);
    assert.match(md, /### Covered by tests \(1\)\n\n- \[ \] #1 /);
    const j = capture({ github: w.github });
    assert.equal(await main(["deploy-notes", REPO, "--json"], j.io), 0);
    const parsed = JSON.parse(j.out[0]);
    assert.deepEqual(parsed.prs.map((p) => [p.number, p.group]), [[1, "covered"], [2, "check"]], "oldest first");
    assert.deepEqual(w.writes, []);
  }),
);

test(
  "deployed prints the outstanding checks of the PRs it just marked",
  withTaggedConfig(async () => {
    const w = deployWorld();
    const c = capture({ github: w.github });
    assert.equal(await main(["deployed", REPO], c.io), 0, c.err.join("\n"));
    const text = c.out.join("\n");
    assert.match(text, /recorded as deployed: #1, #2/);
    assert.match(text, /## Just deployed: your-org\/your-repo/);
    assert.match(text, /### Check after deploying \(1\)[\s\S]*#2 [\s\S]*Try: To verify, open it and tap Share\./);
    assert.deepEqual(w.writes.filter((x) => x[0] !== "ensure").map((x) => [x[0], x[2], x[3]]), [["add", 1, "cv:deployed"], ["remove", 1, "cv:merged"], ["add", 2, "cv:deployed"], ["remove", 2, "cv:merged"]]);
  }),
);

test(
  "checked --dry prints one JSON line and writes nothing",
  withTaggedConfig(async () => {
    const w = deployWorld();
    const c = capture({ github: w.github });
    assert.equal(await main(["checked", REPO, "2", "fail", "--note", "share sheet empty", "--dry"], c.io), 0, c.err.join("\n"));
    const res = JSON.parse(c.out[0]);
    assert.equal(res.ok, true);
    assert.equal(res.issue_created, true);
    assert.equal(res.would_open.title, "Regression after deploy: Idea: thing 2");
    assert.deepEqual(res.labels_added, ["cv:check-failed"]);
    assert.deepEqual(w.writes, []);
  }),
);
