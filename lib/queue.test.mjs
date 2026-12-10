import test, { beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { enqueue, claimNext, finish, list, get, requeueStale, requeue, update, withLock, cancel } from "./queue.mjs";
import { readEvents } from "./ledger.mjs";
import { ensureDirs } from "./paths.mjs";
import { run } from "./exec.mjs";
import { useTempState } from "../test/helpers.mjs";

let t;
beforeEach(() => {
  t = useTempState();
});
afterEach(() => t.cleanup());

const base = (o = {}) => ({ kind: "issue", repo: "a/b", spec: { title: "T", body: "B", branch_hint: "x" }, ...o });

test("enqueue fills defaults and logs task_enqueued", () => {
  const task = enqueue(base({ dedupe_key: "k1" }));
  assert.match(task.id, /^t_\d{8}T\d{6}_[0-9a-f]{4}$/);
  assert.equal(task.status, "queued");
  assert.equal(task.priority, 5);
  assert.equal(task.attempt, 0);
  assert.equal(task.parent_id, null);
  assert.deepEqual(task.limits, { max_turns: 40, timeout_ms: 1200000, max_diff_lines: 150 });
  assert.equal(task.result, null);
  assert.deepEqual(get(task.id), task);
  assert.equal(readEvents({ type: "task_enqueued" }).length, 1);
});

test("enqueue validates input", () => {
  assert.throws(() => enqueue({ kind: "nope", repo: "a/b" }));
  assert.throws(() => enqueue({ kind: "issue", repo: "ab" }));
  assert.throws(() => enqueue(null));
});

test("limits can be overridden per task", () => {
  const task = enqueue(base({ limits: { max_turns: 5 } }));
  assert.equal(task.limits.max_turns, 5);
  assert.equal(task.limits.timeout_ms, 1200000);
});

test("dedupe: queued, running and recently finished block; old finished does not", () => {
  const a = enqueue(base({ dedupe_key: "k" }));
  assert.ok(a);
  assert.equal(enqueue(base({ dedupe_key: "k" })), null, "queued");
  claimNext();
  assert.equal(enqueue(base({ dedupe_key: "k" })), null, "running");
  finish(a.id, "done", { outcome: "no_change" });
  assert.equal(enqueue(base({ dedupe_key: "k" })), null, "done within 24h");
  for (const st of ["failed", "skipped"]) {
    const x = enqueue(base({ dedupe_key: "k-" + st }));
    claimNext();
    finish(x.id, st, { outcome: "failed" });
    assert.equal(enqueue(base({ dedupe_key: "k-" + st })), null, st);
  }
  // age the finished task beyond 24h
  const old = get(a.id);
  old.finished_at = new Date(Date.now() - 25 * 3600_000).toISOString();
  fs.writeFileSync(path.join(ensureDirs().queue, `${a.id}.json`), JSON.stringify(old));
  assert.ok(enqueue(base({ dedupe_key: "k" })), "old finished task no longer blocks");
});

test("tasks without a dedupe_key are never deduped", () => {
  assert.ok(enqueue(base()));
  assert.ok(enqueue(base()));
});

test("claimNext orders by priority then age and marks running", async () => {
  const lo = enqueue(base({ priority: 1 }));
  await new Promise((r) => setTimeout(r, 5));
  const hi1 = enqueue(base({ priority: 9 }));
  await new Promise((r) => setTimeout(r, 5));
  const hi2 = enqueue(base({ priority: 9 }));
  const c1 = claimNext();
  assert.equal(c1.id, hi1.id);
  assert.equal(c1.status, "running");
  assert.ok(c1.started_at);
  assert.equal(claimNext().id, hi2.id);
  assert.equal(claimNext().id, lo.id);
  assert.equal(claimNext(), null);
  assert.equal(readEvents({ type: "task_started" }).length, 3);
});

test("claimNext filters by kinds", () => {
  enqueue(base({ kind: "issue" }));
  const r = enqueue(base({ kind: "review" }));
  assert.equal(claimNext({ kinds: ["review"] }).id, r.id);
  assert.equal(claimNext({ kinds: ["review"] }), null);
  assert.equal(claimNext({ kinds: ["issue"] }).kind, "issue");
});

test("finish writes result and logs task_finished", () => {
  const task = enqueue(base());
  claimNext();
  const res = { outcome: "pr_opened", pr_url: "u", cost_usd: 0.5, turns: 7, duration_ms: 1234 };
  const done = finish(task.id, "done", res);
  assert.equal(done.status, "done");
  assert.ok(done.finished_at);
  assert.deepEqual(get(task.id).result, res);
  const ev = readEvents({ type: "task_finished" })[0];
  assert.equal(ev.task_id, task.id);
  assert.equal(ev.outcome, "pr_opened");
  assert.equal(ev.cost_usd, 0.5);
  assert.equal(ev.turns, 7);
  assert.equal(ev.duration_ms, 1234);
  assert.throws(() => finish("t_missing", "done", {}));
  assert.throws(() => finish(task.id, "queued", {}));
});

test("list filters and orders oldest first; get returns null for unknown", async () => {
  const a = enqueue(base({ repo: "a/b" }));
  await new Promise((r) => setTimeout(r, 5));
  const b = enqueue(base({ repo: "a/c", kind: "review" }));
  assert.deepEqual(list().map((x) => x.id), [a.id, b.id]);
  assert.deepEqual(list({ repo: "a/c" }).map((x) => x.id), [b.id]);
  assert.deepEqual(list({ kind: "review" }).map((x) => x.id), [b.id]);
  assert.deepEqual(list({ status: "running" }), []);
  assert.equal(get("t_nope"), null);
  assert.throws(() => get("../etc/passwd"));
});

test("requeueStale fails old running tasks only", () => {
  const old = enqueue(base());
  const fresh = enqueue(base());
  claimNext();
  claimNext();
  const o = get(old.id);
  o.started_at = new Date(Date.now() - 3 * 3600_000).toISOString();
  fs.writeFileSync(path.join(ensureDirs().queue, `${old.id}.json`), JSON.stringify(o));
  const out = requeueStale(3600_000);
  assert.deepEqual(out.map((x) => x.id), [old.id]);
  assert.equal(get(old.id).status, "failed");
  assert.equal(get(old.id).result.outcome, "failed");
  assert.equal(get(fresh.id).status, "running");
});

test("requeue and update helpers", () => {
  const task = enqueue(base());
  claimNext();
  const r = requeue(task.id);
  assert.equal(r.status, "queued");
  assert.equal(r.attempt, 1);
  assert.equal(r.started_at, null);
  assert.equal(update(task.id, { priority: 8, id: "evil" }).priority, 8);
  assert.equal(get(task.id).id, task.id);
});

test("no temp files are left behind in queue/", () => {
  enqueue(base());
  claimNext();
  const left = fs.readdirSync(ensureDirs().queue).filter((n) => !n.endsWith(".json"));
  assert.deepEqual(left, []);
});

test("stale lock (older than 60s) is recovered", () => {
  const lock = path.join(ensureDirs().locks, "queue.lock");
  fs.writeFileSync(lock, "99999");
  const past = new Date(Date.now() - 120_000);
  fs.utimesSync(lock, past, past);
  assert.ok(enqueue(base()));
  assert.equal(fs.existsSync(lock), false);
});

test("withLock is exclusive and released after errors", () => {
  assert.throws(() =>
    withLock(() => {
      throw new Error("boom");
    }), /boom/);
  assert.equal(fs.existsSync(path.join(ensureDirs().locks, "queue.lock")), false);
  assert.equal(withLock(() => 42), 42);
});

test("claimNext is atomic across processes: every task claimed exactly once", { timeout: 60000 }, async () => {
  const N = 24;
  for (let i = 0; i < N; i++) enqueue(base({ priority: i % 3 }));
  const here = path.dirname(fileURLToPath(import.meta.url));
  const script = `
    import { claimNext } from ${JSON.stringify(path.join(here, "queue.mjs"))};
    const ids = [];
    for (;;) { const t = claimNext(); if (!t) break; ids.push(t.id); }
    console.log(JSON.stringify(ids));
  `;
  const results = await Promise.all(
    Array.from({ length: 5 }, () =>
      run(process.execPath, ["--input-type=module", "-e", script], { env: { ...process.env, CLAUDEVIN_STATE: t.dir }, timeoutMs: 50000 }),
    ),
  );
  const all = [];
  for (const r of results) {
    assert.equal(r.code, 0, r.stderr);
    all.push(...JSON.parse(r.stdout.trim().split("\n").pop()));
  }
  assert.equal(all.length, N);
  assert.equal(new Set(all).size, N, "no task claimed twice");
  assert.equal(list({ status: "running" }).length, N);
  assert.equal(readEvents({ type: "task_started" }).length, N);
});

test("concurrent enqueue with the same dedupe_key across processes yields one task", { timeout: 60000 }, async () => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const script = `
    import { enqueue } from ${JSON.stringify(path.join(here, "queue.mjs"))};
    const t = enqueue({ kind: "issue", repo: "a/b", dedupe_key: "same" });
    console.log(t ? "made" : "dup");
  `;
  const results = await Promise.all(
    Array.from({ length: 5 }, () =>
      run(process.execPath, ["--input-type=module", "-e", script], { env: { ...process.env, CLAUDEVIN_STATE: t.dir }, timeoutMs: 50000 }),
    ),
  );
  const made = results.filter((r) => r.stdout.trim() === "made").length;
  assert.equal(made, 1, results.map((r) => r.stderr).join(""));
  assert.equal(list().length, 1);
});

test("cancel skips a queued task only; claimNext no longer returns it", () => {
  const a = enqueue(base({ dedupe_key: "c1" }));
  const c = cancel(a.id);
  assert.equal(c.status, "skipped");
  assert.deepEqual(c.result, { outcome: "cancelled", notes: "cancelled by owner" });
  assert.ok(c.finished_at);
  assert.equal(claimNext(), null);
  assert.equal(readEvents({ type: "task_finished" }).at(-1).outcome, "cancelled");
  assert.equal(enqueue(base({ dedupe_key: "c1" })), null, "dedupe key still blocks for 24h");
  assert.equal(cancel(a.id), null);
  const b = enqueue(base({ dedupe_key: "c2" }));
  claimNext();
  assert.equal(cancel(b.id), null);
  assert.equal(get(b.id).status, "running");
  assert.equal(cancel("t_missing"), null);
  assert.throws(() => cancel("../x"), /invalid task id/);
});
