import { test } from "node:test";
import assert from "node:assert/strict";
import { isoWeekKey, periodKey, shouldRunWeekly } from "./schedules.mjs";

test("periodKey: UTC date for daily, ISO week for weekly", () => {
  assert.equal(periodKey("daily", "2026-12-08T23:59:59Z"), "2026-12-08");
  assert.equal(periodKey("daily", "2026-12-09T00:00:00Z"), "2026-12-09");
  assert.equal(periodKey("weekly", "2026-12-08T09:00:00Z"), "2026-W50");
  assert.throws(() => periodKey("hourly", "2026-12-08T09:00:00Z"));
});

test("isoWeekKey basic dates", () => {
  assert.equal(isoWeekKey("2026-12-07T12:00:00Z"), "2026-W50");
  assert.equal(isoWeekKey("2026-01-01T00:00:00Z"), "2026-W01");
});

test("isoWeekKey year boundaries", () => {
  // 2021-01-01 belongs to ISO week 53 of 2020.
  assert.equal(isoWeekKey("2021-01-01T10:00:00Z"), "2020-W53");
  // 2024-12-30 belongs to ISO week 1 of 2025.
  assert.equal(isoWeekKey("2024-12-30T10:00:00Z"), "2025-W01");
  // Sunday ends the week, Monday starts the next.
  assert.equal(isoWeekKey("2026-12-06T23:59:59Z"), "2026-W49");
  assert.equal(isoWeekKey("2026-12-07T00:00:00Z"), "2026-W50");
});

test("isoWeekKey accepts Date and rejects garbage", () => {
  assert.equal(isoWeekKey(new Date("2026-12-07T00:00:00Z")), "2026-W50");
  assert.throws(() => isoWeekKey("not a date"));
});

test("shouldRunWeekly once per ISO week", () => {
  const now = new Date("2026-12-08T09:00:00Z");
  assert.equal(shouldRunWeekly({}, now), true);
  assert.equal(shouldRunWeekly(null, now), true);
  assert.equal(shouldRunWeekly({ wiki_week: "2026-W50" }, now), false);
  assert.equal(shouldRunWeekly({ wiki_week: "2026-W49" }, now), true);
});
