import test, { beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { useTempState } from "../test/helpers.mjs";
import * as queue from "./queue.mjs";
import { appendEvent, runsToday } from "./ledger.mjs";

let state;
beforeEach(() => (state = useTempState()));
afterEach(() => state.cleanup());

const add = (title) => queue.enqueue({ kind: "issue", repo: "a/b", spec: { title, body: "" } });

test("claimNext skips a task whose not_before is in the future and takes it once the time has passed", () => {
  const waiting = add("waiting");
  const other = add("other");
  queue.claimNext();
  queue.requeue(waiting.id, { notBefore: new Date(Date.now() + 60_000) });
  assert.equal(queue.get(waiting.id).attempt, 1);
  assert.ok(queue.get(waiting.id).not_before);
  const next = queue.claimNext();
  assert.equal(next.id, other.id);
  assert.equal(queue.claimNext(), null, "the deferred task is not handed out yet");
  queue.update(waiting.id, { not_before: new Date(Date.now() - 1000).toISOString() });
  assert.equal(queue.claimNext().id, waiting.id);
});

test("requeue without notBefore clears an old one; countAttempt false keeps the counter", () => {
  const t = add("t");
  queue.claimNext();
  queue.requeue(t.id, { notBefore: Date.now() + 3600_000, countAttempt: false });
  assert.equal(queue.get(t.id).attempt, 0);
  assert.equal(queue.claimNext(), null);
  queue.requeue(t.id);
  assert.equal(queue.get(t.id).not_before, null);
  assert.equal(queue.get(t.id).attempt, 1);
  assert.equal(queue.claimNext().id, t.id);
  assert.throws(() => queue.requeue(t.id, { notBefore: "not a date" }), /invalid notBefore/);
});

test("tasks never deferred have no not_before field", () => {
  const t = add("plain");
  assert.equal("not_before" in queue.get(t.id), false);
  queue.claimNext();
  queue.requeue(t.id);
  assert.equal("not_before" in queue.get(t.id), false);
});

test("a deferral that gave the run back lowers runsToday, one after a model run does not", () => {
  appendEvent({ type: "task_started", task_id: "x" });
  appendEvent({ type: "task_started", task_id: "y" });
  assert.equal(runsToday(), 2);
  appendEvent({ type: "task_deferred", task_id: "x", refund_run: true });
  appendEvent({ type: "task_deferred", task_id: "y", refund_run: false });
  assert.equal(runsToday(), 1);
  appendEvent({ type: "task_deferred", task_id: "x", refund_run: true });
  appendEvent({ type: "task_deferred", task_id: "x", refund_run: true });
  assert.equal(runsToday(), 0, "never below zero");
});
