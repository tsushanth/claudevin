// Resource preflight in runTask: deferral on rate limits, github preflight, device test step.
import test, { beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { useTempState } from "../test/helpers.mjs";
import { loadConfig } from "../lib/config.mjs";
import { readEvents, runsToday } from "../lib/ledger.mjs";
import * as queue from "../lib/queue.mjs";
import { runTask, MAX_DEFER_ATTEMPTS } from "./run-task.mjs";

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
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "swe-run-res-"));
  remote = path.join(tmp, "remote.git");
  git(tmp, "init", "--bare", "-b", "main", remote);
  const seed = path.join(tmp, "seed");
  git(tmp, "clone", "--quiet", remote, seed);
  git(seed, "checkout", "-q", "-b", "main");
  fs.writeFileSync(path.join(seed, "app.js"), "export const a = 1;\n");
  git(seed, "add", "-A");
  git(seed, "commit", "-q", "-m", "seed");
  git(seed, "push", "-q", "origin", "main");
});
afterEach(() => {
  state.cleanup();
  fs.rmSync(tmp, { recursive: true, force: true });
});

function makeConfig(repo = {}, resources = {}) {
  return loadConfig({
    owner_login: "owner",
    limits: { max_concurrent: 1, max_runs_per_day: 6, max_turns: 5, timeout_min: 2, quota_pause_hours: 6 },
    resources,
    repos: { [REPO]: { enabled: true, default_branch: "main", allowed_actors: ["owner"], test_commands: [["node", "-e", "process.exit(0)"]], max_diff_lines: 20, ...repo } },
  });
}

function enqueueClaimed(attempt = 0) {
  const t = queue.enqueue({ kind: "issue", repo: REPO, attempt, spec: { title: "Fix it", body: "b", branch_hint: "fix-it" }, source: { type: "issue", number: 12, actor: "owner" } });
  return queue.claimNext() && queue.get(t.id);
}

function fakeGithub({ createError } = {}) {
  const calls = { pulls: [], labels: [], ensured: [], comments: [] };
  return {
    calls,
    async getIssue() {
      return { labels: [] };
    },
    async addLabel(repo, number, label) {
      calls.labels.push({ number, label });
      return {};
    },
    async ensureLabel(repo, spec) {
      calls.ensured.push(spec.name);
      return true;
    },
    async createDraftPull(repo, args) {
      if (createError) throw new Error(createError);
      calls.pulls.push(args);
      return { number: 7, html_url: `https://github.com/${repo}/pull/7` };
    },
    async commentIssue(repo, number, body) {
      calls.comments.push(body);
      return {};
    },
  };
}

function claude() {
  const fn = async (opts) => {
    fn.calls.push(opts);
    fs.writeFileSync(path.join(opts.cwd, "app.js"), "export const a = 2;\n");
    return { ok: true, text: "done", costUsd: 0.05, turns: 3, quota: false };
  };
  fn.calls = [];
  return fn;
}

const okCheck = async (name) => ({ name, ok: true, reason: null, retry_after_s: null, detail: "fake" });
const baseDeps = (over = {}) => ({
  config: makeConfig(),
  remoteUrl: () => remote,
  github: fakeGithub(),
  checkResource: okCheck,
  knowledge: { getContext: () => "" },
  now: () => new Date(),
  runClaude: claude(),
  ...over,
});

// ---- deferral

test("a rate-limited PR creation puts the task back with not_before and logs task_deferred", async () => {
  const task = enqueueClaimed();
  const d = baseDeps({ github: fakeGithub({ createError: "gh api repos/acme/widgets/pulls failed (code 1): gh: API rate limit exceeded for user ID 1. (HTTP 403)" }) });
  const res = await runTask(task, d);
  assert.equal(res.requeued, true);
  assert.equal(res.outcome, "failed");
  assert.equal(res.cost_usd, 0.05, "the spent model run is still reported");
  const after = queue.get(task.id);
  assert.equal(after.status, "queued");
  assert.equal(after.attempt, 1);
  assert.ok(Date.parse(after.not_before) > Date.now() + 200_000, "waits at least the first backoff");
  assert.equal(queue.claimNext(), null, "not claimable before not_before");
  const [ev] = readEvents({ type: "task_deferred" });
  assert.equal(ev.task_id, task.id);
  assert.equal(ev.class, "rate_limit");
  assert.match(ev.reason, /rate limit/);
  assert.equal(ev.attempt, 1);
  assert.equal(ev.refund_run, false, "the model ran, so the run counts");
  assert.equal(ev.not_before, after.not_before);
  assert.equal(readEvents({ type: "task_finished" }).length, 0, "a deferred task is not finished");
});

test("5xx and network errors are deferred too; other errors still fail", async () => {
  for (const [err, cls] of [["gh: Bad Gateway (HTTP 502)", "server_error"], ["fatal: unable to access: Could not resolve host: github.com", "network"]]) {
    const t = enqueueClaimed();
    const res = await runTask(t, baseDeps({ github: fakeGithub({ createError: err }) }));
    assert.equal(res.requeued, true, err);
    assert.equal(readEvents({ type: "task_deferred" }).at(-1).class, cls);
    queue.update(t.id, { status: "done" }); // out of the way for the next round
  }
  const t = enqueueClaimed();
  const res = await runTask(t, baseDeps({ github: fakeGithub({ createError: "Validation Failed: head invalid (HTTP 422)" }) }));
  assert.equal(res.requeued, undefined);
  assert.equal(res.outcome, "failed");
  assert.equal(queue.get(t.id).status, "running", "left for the daemon to finish as failed");
});

test("deferral stops after 5 attempts in all", async () => {
  assert.equal(MAX_DEFER_ATTEMPTS, 5);
  const err = "gh: API rate limit exceeded (HTTP 403)";
  const t3 = enqueueClaimed(3);
  const r3 = await runTask(t3, baseDeps({ github: fakeGithub({ createError: err }) }));
  assert.equal(r3.requeued, true, "the fourth attempt (attempt counter 3) is still deferred");
  assert.equal(queue.get(t3.id).attempt, 4);
  queue.update(t3.id, { status: "running" });
  const r4 = await runTask(queue.get(t3.id), baseDeps({ github: fakeGithub({ createError: err }) }));
  assert.equal(r4.requeued, undefined, "attempt 5 of 5 fails for good");
  assert.equal(r4.outcome, "failed");
  assert.match(r4.notes, /gave up after 5 attempts/);
  assert.equal(queue.get(t3.id).attempt, 4);
});

test("backoff grows with the attempt number", async () => {
  const err = "gh: API rate limit exceeded (HTTP 403)";
  const waits = [];
  for (const attempt of [0, 2]) {
    const t = enqueueClaimed(attempt);
    await runTask(t, baseDeps({ github: fakeGithub({ createError: err }) }));
    waits.push(readEvents({ type: "task_deferred" }).at(-1).retry_after_s);
    queue.update(t.id, { status: "done" });
  }
  assert.ok(waits[1] > waits[0], waits.join(","));
});

test("a rate-limit deferral waits at least until GitHub's reset when the budget can be read", async () => {
  const t = enqueueClaimed();
  // the preflight passes once, then the budget reads as used up
  let n = 0;
  const d = baseDeps({
    github: fakeGithub({ createError: "API rate limit exceeded" }),
    checkResource: async (name) => (++n === 1 ? okCheck(name) : { name, ok: false, reason: "rate_limit_low", retry_after_s: 2400, detail: "0 left" }),
  });
  await runTask(t, d);
  assert.equal(readEvents({ type: "task_deferred" }).at(-1).retry_after_s, 2400);
});

test("github preflight: a nearly used-up budget defers the task before any model run", async () => {
  const task = enqueueClaimed();
  const runClaude = claude();
  const d = baseDeps({ runClaude, checkResource: async (name) => ({ name, ok: false, reason: "rate_limit_low", retry_after_s: 600, detail: "12 requests left, need 300; resets in 10 min" }) });
  const res = await runTask(task, d);
  assert.equal(runClaude.calls.length, 0, "no model run");
  assert.equal(res.requeued, true);
  assert.equal(res.cost_usd, 0);
  const after = queue.get(task.id);
  assert.equal(after.status, "queued");
  assert.equal(after.attempt, 0, "a wait for the budget is not an attempt");
  assert.ok(Date.parse(after.not_before) > Date.now() + 500_000);
  const [ev] = readEvents({ type: "task_deferred" });
  assert.equal(ev.class, "preflight");
  assert.equal(ev.refund_run, true);
  assert.equal(runsToday(), 0, "task_started minus the refund");
  assert.deepEqual(fs.readdirSync(path.join(state.dir, "work")).filter((n) => n !== "_cache" && n !== "_settings"), [], "nothing cloned into a worktree");
});

// ---- device step

const devDeps = (extra = {}, repo = {}) =>
  baseDeps({
    config: makeConfig({ device_test_commands: [["./gradlew", "connectedCheck"]], ...repo }, { device: { serial: null, lock_file: path.join(tmp, "pixel.lock"), max_claim_minutes: 45 } }),
    ...extra,
  });

const makeRunCmd = (devExit = 0) => {
  const fn = async (cmd, args, o) => {
    fn.calls.push({ cmd, args, env: o.env, cwd: o.cwd });
    if (cmd === "./gradlew") return { code: devExit, stdout: devExit ? "FAILED on phone" : "BUILD OK", stderr: "", timedOut: false };
    return { code: 0, stdout: "ok", stderr: "", timedOut: false };
  };
  fn.calls = [];
  return fn;
};

test("device not available: step skipped, PR body says so, label added, task still succeeds", async () => {
  const task = enqueueClaimed();
  const runCmd = makeRunCmd();
  const d = devDeps({
    runCmd,
    checkResource: async (name) => (name === "device" ? { name, ok: false, reason: "no_device", retry_after_s: 120, detail: "no phone attached (adb devices is empty)" } : okCheck(name)),
  });
  const res = await runTask(task, d);
  assert.equal(res.outcome, "pr_opened", res.notes);
  assert.match(res.notes, /device skipped/);
  assert.ok(!runCmd.calls.some((c) => c.cmd === "./gradlew"), "device commands did not run");
  const body = d.github.calls.pulls[0].body;
  assert.match(body, /<!-- claudevin:device=skipped -->/);
  assert.match(body, /Device check: skipped \(no_device: no phone attached/);
  assert.ok(body.indexOf("claudevin:device=skipped") < body.indexOf("## "), "marker sits above the first heading");
  assert.ok(body.indexOf("Device check") > body.indexOf("## Tests"), "line is in the Tests section");
  assert.deepEqual(d.github.calls.labels, [{ number: 7, label: "needs-device-check" }]);
  assert.deepEqual(d.github.calls.ensured, ["needs-device-check"]);
});

test("device available: commands run inside the phone lock with ANDROID_SERIAL, PR body carries pass", async () => {
  const task = enqueueClaimed();
  const runCmd = makeRunCmd();
  const lock = path.join(tmp, "pixel.lock");
  const seenLock = [];
  const fakeAdb = async (cmd, args) => {
    if (args[0] === "devices") return { code: 0, stdout: "List of devices attached\nR5CT61VZ33V\tdevice\n", stderr: "" };
    if (args.includes("dumpsys")) return { code: 0, stdout: "mCallState=0\n", stderr: "" };
    return { code: 1, stdout: "", stderr: "" };
  };
  const wrapped = async (c, a, o) => {
    if (c === "./gradlew") seenLock.push(fs.readFileSync(lock, "utf8").trim().split("\n").at(-1));
    return runCmd(c, a, o);
  };
  const { checkResource: realCheck } = await import("../lib/resources.mjs");
  // real device preflight and real withDevice, with a fake adb and a temp lock file
  const d = devDeps({ runCmd: wrapped, resourceDeps: { run: fakeAdb }, checkResource: (name, opts, deps) => (name === "device" ? realCheck(name, opts, deps) : okCheck(name)) });
  const res = await runTask(task, d);
  assert.equal(res.outcome, "pr_opened", res.notes);
  const gradle = runCmd.calls.find((c) => c.cmd === "./gradlew");
  assert.equal(gradle.env.ANDROID_SERIAL, "R5CT61VZ33V");
  assert.match(seenLock[0], new RegExp(`^IN USE claudevin-${task.id} \\d\\d:\\d\\d device tests for acme/widgets`));
  const lines = fs.readFileSync(lock, "utf8").trim().split("\n");
  assert.equal(lines.length, 2);
  assert.match(lines[1], /^RELEASED claudevin-/);
  const body = d.github.calls.pulls[0].body;
  assert.match(body, /<!-- claudevin:device=pass -->/);
  assert.match(body, /Device check: passing/);
  assert.deepEqual(d.github.calls.labels, []);
});

test("device tests that fail are reported like tests, and the lock is still released", async () => {
  const task = enqueueClaimed();
  const lock = path.join(tmp, "pixel.lock");
  const d = devDeps({
    runCmd: makeRunCmd(1),
    checkResource: okCheck,
    withDevice: async (o, fn) => {
      fs.appendFileSync(lock, "IN USE x\n");
      try {
        return await fn({ serial: "SER1" });
      } finally {
        fs.appendFileSync(lock, "RELEASED x\n");
      }
    },
  });
  const res = await runTask(task, d);
  assert.equal(res.outcome, "pr_opened");
  assert.match(res.notes, /device fail/);
  const body = d.github.calls.pulls[0].body;
  assert.match(body, /<!-- claudevin:device=fail -->/);
  assert.match(body, /Device check: \*\*failing\*\*/);
  assert.match(body, /FAILED on phone/);
  assert.equal(fs.readFileSync(lock, "utf8").trim().split("\n").at(-1), "RELEASED x");
});

test("a phone claimed by someone else between the check and the claim also skips", async () => {
  const task = enqueueClaimed();
  const { DeviceUnavailableError } = await import("../lib/resources.mjs");
  const d = devDeps({
    runCmd: makeRunCmd(),
    checkResource: okCheck,
    withDevice: async () => {
      throw new DeviceUnavailableError({ reason: "lock_held", retry_after_s: 60, detail: "claimed by peer" });
    },
  });
  const res = await runTask(task, d);
  assert.match(res.notes, /device skipped/);
  assert.match(d.github.calls.pulls[0].body, /skipped \(lock_held: claimed by peer\)/);
  assert.equal(d.github.calls.labels[0].label, "needs-device-check");
});

test("device tests do not run when the normal tests failed, and repos without them are untouched", async () => {
  const runCmd = makeRunCmd();
  let asked = 0;
  const d = devDeps({ runCmd, checkResource: async (n) => (n === "device" && asked++, okCheck(n)) }, { test_commands: [["node", "-e", "process.exit(1)"]] });
  d.runCmd = async (c, a, o) => (c === "node" ? { code: 1, stdout: "", stderr: "red", timedOut: false } : runCmd(c, a, o));
  const res = await runTask(enqueueClaimed(), d);
  assert.equal(res.outcome, "pr_opened");
  assert.equal(asked, 0);
  assert.match(d.github.calls.pulls[0].body, /Device check: not run \(the normal tests failed\)/);
  assert.doesNotMatch(d.github.calls.pulls[0].body, /claudevin:device=/);

  const plain = baseDeps();
  const r2 = await runTask(enqueueClaimed(), plain);
  assert.equal(r2.outcome, "pr_opened");
  assert.doesNotMatch(plain.github.calls.pulls[0].body, /Device check|claudevin:device/);
});
