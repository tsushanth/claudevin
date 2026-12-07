import test from "node:test";
import assert from "node:assert/strict";
import { newTaskId } from "./ids.mjs";

test("newTaskId format", () => {
  const id = newTaskId(new Date("2026-12-07T16:45:00.123Z"));
  assert.match(id, /^t_20261207T164500_[0-9a-f]{4}$/);
});

test("newTaskId is unique-ish and default works", () => {
  const ids = new Set(Array.from({ length: 200 }, () => newTaskId()));
  assert.ok(ids.size > 150);
  assert.match(newTaskId(), /^t_\d{8}T\d{6}_[0-9a-f]{4}$/);
});
