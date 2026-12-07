import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { useTempState, tempDir } from "../test/helpers.mjs";
import { loadConfig } from "../lib/config.mjs";
import * as ledger from "../lib/ledger.mjs";
import { tick, buildTickDeps, acquireLock, createMakeWorktree, LOCK_STALE_MS, main } from "./loop.mjs";
import { factoryDir, pauseFile } from "./release.mjs";
import { weightsFile } from "./learn.mjs";

const NOW = new Date("2026-12-07T12:00:00Z");
const cfgWith = (tick_minutes = 60) =>
  loadConfig({ owner_login: "octo", factory: { tick_minutes }, repos: { "octo/app": {}, "octo/other": {} } });

function fakes(over = {}) {
  const calls = [];
  const deps = {
    config: cfgWith(),
    now: () => NOW,
    quotaPaused: () => ({ paused: false, until: null }),
    runScouts: async () => (calls.push("scouts"), { created: [], skipped: [] }),
    planGoals: async ({ repo }) => (calls.push(`plan:${repo}`), { epic_number: null, notes: "none" }),
    releaseTick: async () => (calls.push("release"), { actions: [] }),
    sendDigest: async () => ({ sent: false, reason: "stubbed" }),
    queue: { list: () => [] },
    ...over,
  };
  return { deps, calls };
}
const events = (type) => ledger.readEvents({ type });

test("tick runs scouts, planner per repo, release, learn in order and writes weights", async () => {
  const st = useTempState();
  try {
    const { deps, calls } = fakes();
    const s = await tick(deps);
    assert.deepEqual(calls, ["scouts", "plan:octo/app", "plan:octo/other", "release"]);
    assert.deepEqual(s.ran, ["scouts", "planner", "release", "learn", "retro", "digest"]);
    assert.deepEqual(s.errors, []);
    assert.ok(fs.existsSync(weightsFile()));
    assert.equal(s.planned.length, 2);
    assert.equal(events("factory_tick").length, 1);
    assert.equal(fs.existsSync(path.join(factoryDir(), "tick.lock")), false, "lock released");
  } finally {
    st.cleanup();
  }
});

test("planner is throttled to once per tick_minutes per repo", async () => {
  const st = useTempState();
  try {
    const { deps, calls } = fakes();
    await tick(deps);
    calls.length = 0;
    const s = await tick({ ...deps, now: () => new Date(NOW.getTime() + 10 * 60_000) });
    assert.equal(calls.filter((c) => c.startsWith("plan:")).length, 0);
    assert.equal(s.skipped.filter((x) => x.reason === "throttled").length, 2);
    await tick({ ...deps, now: () => new Date(NOW.getTime() + 61 * 60_000) });
    assert.equal(calls.filter((c) => c.startsWith("plan:")).length, 2);
  } finally {
    st.cleanup();
  }
});

test("a failing step is logged as factory_error and the rest still run", async () => {
  const st = useTempState();
  try {
    const { deps, calls } = fakes({
      runScouts: async () => {
        throw new Error("scout exploded");
      },
      planGoals: async ({ repo }) => {
        if (repo === "octo/app") throw new Error("plan exploded");
        calls.push(`plan:${repo}`);
        return {};
      },
    });
    const s = await tick(deps);
    assert.deepEqual(calls, ["plan:octo/other", "release"]);
    assert.deepEqual(s.errors.map((e) => e.step), ["scouts", "planner"]);
    const logged = events("factory_error");
    assert.equal(logged.length, 2);
    assert.match(logged[0].message, /scout exploded/);
    assert.ok(s.ran.includes("release") && s.ran.includes("learn"));
  } finally {
    st.cleanup();
  }
});

test("tick never throws", async () => {
  const st = useTempState();
  try {
    const boom = { get repos() { throw new Error("bad config"); }, factory: {} };
    const s = await tick({ ...fakes().deps, config: boom });
    assert.ok(s.errors.length >= 1);
    const s2 = await tick({ ...fakes().deps, ledger: { appendEvent() { throw new Error("ledger down"); }, readEvents() { throw new Error("ledger down"); } } });
    assert.ok(Array.isArray(s2.errors));
  } finally {
    st.cleanup();
  }
});

test("kill switch: the PAUSE file stops the tick before any step", async () => {
  const st = useTempState();
  try {
    fs.mkdirSync(factoryDir(), { recursive: true });
    fs.writeFileSync(pauseFile(), "");
    const { deps, calls } = fakes();
    const s = await tick(deps);
    assert.equal(s.paused, true);
    assert.deepEqual(calls, []);
    assert.deepEqual(s.ran, []);
    assert.equal(events("factory_paused")[0].reason, "pause_file");
    assert.equal(fs.existsSync(weightsFile()), false);
  } finally {
    st.cleanup();
  }
});

test("kill switch: the quota pause stops the tick; a pause set mid-tick stops the next step", async () => {
  const st = useTempState();
  try {
    const a = fakes({ quotaPaused: () => ({ paused: true, until: "2026-12-08T00:00:00Z" }) });
    const s = await tick(a.deps);
    assert.equal(s.paused, true);
    assert.deepEqual(a.calls, []);
    assert.equal(events("factory_paused")[0].reason, "quota_pause");

    const b = fakes();
    b.deps.runScouts = async () => {
      b.calls.push("scouts");
      fs.writeFileSync(pauseFile(), "");
      return {};
    };
    const s2 = await tick(b.deps);
    assert.deepEqual(b.calls, ["scouts"]);
    assert.equal(s2.paused, true);
    assert.deepEqual(s2.ran, ["scouts"]);
  } finally {
    st.cleanup();
  }
});

test("two ticks at once: the second is a no-op", async () => {
  const st = useTempState();
  try {
    let release;
    const gate = new Promise((r) => (release = r));
    const slow = fakes();
    slow.deps.runScouts = async () => {
      slow.calls.push("scouts");
      await gate;
      return {};
    };
    const first = tick(slow.deps);
    await new Promise((r) => setTimeout(r, 30));
    const second = await tick(fakes().deps);
    assert.equal(second.locked, true);
    assert.deepEqual(second.ran, []);
    release();
    const done = await first;
    assert.ok(done.ran.includes("release"));
    const third = await tick(fakes().deps);
    assert.notEqual(third.locked, true);
  } finally {
    st.cleanup();
  }
});

test("acquireLock takes over a stale or dead-owner lock but not a live one", () => {
  const st = useTempState();
  try {
    const rel = acquireLock(NOW);
    assert.ok(rel);
    assert.equal(acquireLock(NOW), null, "held by this live process");
    rel();
    const file = path.join(factoryDir(), "tick.lock");
    fs.writeFileSync(file, JSON.stringify({ pid: process.pid, ts: new Date(NOW.getTime() - LOCK_STALE_MS - 1000).toISOString() }));
    const rel2 = acquireLock(NOW);
    assert.ok(rel2, "stale lock is taken over");
    rel2();
    fs.writeFileSync(file, JSON.stringify({ pid: 2 ** 22 + 12345, ts: NOW.toISOString() }));
    const rel3 = acquireLock(NOW);
    assert.ok(rel3, "dead owner is taken over");
    rel3();
    fs.writeFileSync(file, "garbage");
    assert.equal(acquireLock(new Date()), null, "fresh unreadable lock is respected");
  } finally {
    st.cleanup();
  }
});

test("weekly retro: the first tick starts the clock, a later one runs it", async () => {
  const st = useTempState();
  try {
    let retroCalls = 0;
    const { deps } = fakes({ retro: async () => (retroCalls++, { file: "f", model_status: "not_requested" }) });
    const s1 = await tick(deps);
    assert.ok(s1.skipped.some((x) => x.step === "retro" && x.reason === "clock_started"));
    const s2 = await tick({ ...deps, now: () => new Date(NOW.getTime() + 3 * 86400000) });
    assert.ok(s2.skipped.some((x) => x.step === "retro" && x.reason === "not_due"));
    assert.equal(retroCalls, 0);
    const s3 = await tick({ ...deps, now: () => new Date(NOW.getTime() + 8 * 86400000) });
    assert.equal(retroCalls, 1);
    assert.equal(s3.retro.model_status, "not_requested");
  } finally {
    st.cleanup();
  }
});

test("real wiring with no repos runs without network (lazy imports resolve)", async () => {
  const st = useTempState();
  try {
    const s = await tick({ config: loadConfig({ owner_login: "octo" }), now: () => NOW, quotaPaused: () => ({ paused: false }) });
    assert.deepEqual(s.errors, []);
    assert.deepEqual(s.skipped.filter((x) => x.reason === "module_missing"), []);
    assert.ok(s.ran.includes("scouts") && s.ran.includes("planner") && s.ran.includes("release"));
  } finally {
    st.cleanup();
  }
});

test("buildTickDeps assembles real dependencies without side effects", () => {
  const st = useTempState();
  try {
    const cfg = loadConfig({ owner_login: "octo", repos: { "octo/app": {} } });
    const d = buildTickDeps({ config: cfg });
    for (const k of ["gh", "github", "ledger", "guard", "queue", "run", "runCmd", "git", "runClaude", "makeWorktree", "now", "quotaPaused", "setQuotaPause"]) {
      assert.ok(d[k], k);
    }
    assert.equal(d.config, cfg);
    assert.equal(d.factoryCfg, cfg.factory);
    assert.ok(d.now() instanceof Date);
    assert.equal(fs.readdirSync(st.dir).length, 0, "no state written");
  } finally {
    st.cleanup();
  }
});

test("main rejects unknown arguments", async () => {
  assert.equal(await main(["--bogus"]), 2);
});

test("createMakeWorktree makes a detached worktree of a branch or a sha from a local repo", { skip: spawnSync("git", ["--version"]).status !== 0 }, async () => {
  const st = useTempState();
  const src = tempDir("loop-src-");
  try {
    const g = (args, cwd = src) => spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "init.defaultBranch=main", ...args], { cwd, encoding: "utf8" });
    g(["init", "--quiet"]);
    fs.writeFileSync(path.join(src, "a.txt"), "one\n");
    g(["add", "."]);
    g(["commit", "--quiet", "-m", "one"]);
    const sha = g(["rev-parse", "HEAD"]).stdout.trim();
    const make = createMakeWorktree({ workDir: path.join(st.dir, "work"), remoteUrl: () => src });
    const byBranch = await make("octo/app", { ref: "main" });
    assert.equal(fs.readFileSync(path.join(byBranch.dir, "a.txt"), "utf8"), "one\n");
    assert.equal(g(["rev-parse", "HEAD"], byBranch.dir).stdout.trim(), sha);
    assert.equal(g(["symbolic-ref", "-q", "HEAD"], byBranch.dir).status, 1, "detached");
    const bySha = await make("octo/app", { ref: sha });
    assert.equal(g(["rev-parse", "HEAD"], bySha.dir).stdout.trim(), sha);
    await byBranch.cleanup();
    await bySha.cleanup();
    assert.equal(fs.existsSync(byBranch.dir), false);
    await assert.rejects(() => make("octo/app", { ref: "--upload-pack=x" }), /unsafe ref/);
    await assert.rejects(() => make("octo/app", { ref: "a/../b" }), /unsafe ref/);
  } finally {
    fs.rmSync(src, { recursive: true, force: true });
    st.cleanup();
  }
});

test("digest step: runs last, gets the tick's deps, and an error becomes a factory_error without stopping anything", async () => {
  const st = useTempState();
  try {
    const seen = [];
    const ok = fakes({ sendDigest: async (d) => (seen.push(Object.keys(d).includes("config") && typeof d.now === "function"), { sent: true }) });
    const s = await tick(ok.deps);
    assert.equal(s.ran.at(-1), "digest");
    assert.deepEqual(seen, [true]);
    assert.deepEqual(s.digest, { sent: true, reason: null });
    assert.deepEqual(s.errors, []);

    const bad = fakes({ sendDigest: async () => ({ sent: false, reason: "error: boom" }) });
    const s2 = await tick(bad.deps);
    assert.equal(s2.errors.length, 1);
    assert.equal(s2.errors[0].step, "digest");
    assert.ok(events("factory_error").some((e) => e.step === "digest" && /boom/.test(e.message)));
    assert.ok(s2.ran.includes("release") && s2.ran.includes("learn"));

    const thrown = fakes({ sendDigest: async () => { throw new Error("kaput"); } });
    const s3 = await tick(thrown.deps);
    assert.equal(s3.errors.at(-1).step, "digest");
    assert.ok(!s3.ran.includes("digest"));

    const quiet = fakes({ sendDigest: async () => ({ sent: false, reason: "not_due" }) });
    assert.deepEqual((await tick(quiet.deps)).errors, []);
  } finally {
    st.cleanup();
  }
});
