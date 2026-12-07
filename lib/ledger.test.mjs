import test, { beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { appendEvent, readEvents, runsToday } from "./ledger.mjs";
import { ensureDirs } from "./paths.mjs";
import { useTempState } from "../test/helpers.mjs";

let t;
beforeEach(() => {
  t = useTempState();
});
afterEach(() => t.cleanup());

test("appendEvent adds ts and readEvents returns it", () => {
  const ev = appendEvent({ type: "task_enqueued", task_id: "t1", repo: "a/b" });
  assert.match(ev.ts, /^\d{4}-\d\d-\d\dT/);
  const all = readEvents();
  assert.equal(all.length, 1);
  assert.equal(all[0].task_id, "t1");
});

test("appendEvent rejects events without a type", () => {
  assert.throws(() => appendEvent({ repo: "a/b" }));
});

test("readEvents filters by type, repo and since", () => {
  appendEvent({ type: "task_started", repo: "a/b", ts: "2026-01-01T00:00:00.000Z" });
  appendEvent({ type: "task_started", repo: "a/c" });
  appendEvent({ type: "pr_opened", repo: "a/b" });
  assert.equal(readEvents({ type: "task_started" }).length, 2);
  assert.equal(readEvents({ type: ["task_started", "pr_opened"], repo: "a/b" }).length, 2);
  assert.equal(readEvents({ repo: "a/c" }).length, 1);
  assert.equal(readEvents({ since: "2026-06-01T00:00:00Z" }).length, 2);
  assert.equal(readEvents({ since: new Date("2026-06-01") }).length, 2);
});

test("readEvents tolerates a corrupt line and a missing file", () => {
  assert.deepEqual(readEvents(), []);
  appendEvent({ type: "x" });
  fs.appendFileSync(ensureDirs().ledger, "{not json\n");
  appendEvent({ type: "y" });
  assert.equal(readEvents().length, 2);
});

test("runsToday counts task_started since local midnight, optional repo", () => {
  const midnight = new Date();
  midnight.setHours(0, 0, 0, 0);
  const yesterday = new Date(midnight.getTime() - 3600_000).toISOString();
  appendEvent({ type: "task_started", repo: "a/b", ts: yesterday });
  appendEvent({ type: "task_started", repo: "a/b" });
  appendEvent({ type: "task_started", repo: "a/c" });
  appendEvent({ type: "task_finished", repo: "a/b" });
  assert.equal(runsToday(), 2);
  assert.equal(runsToday("a/b"), 1);
  assert.equal(runsToday("a/zzz"), 0);
});
