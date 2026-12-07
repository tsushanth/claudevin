import test from "node:test";
import assert from "node:assert/strict";
import { useTempState } from "../test/helpers.mjs";
import { normalizeConfig } from "./config.mjs";
import { applyOverrides, readOverrides, writeOverrides, clearOverrides, RATE_KEYS, TURBO_DEFAULTS } from "./overrides.mjs";
import { parseUntil } from "../bin/agentctl.mjs";

const base = () => normalizeConfig({ owner_login: "me", repos: {} });
const later = (h) => new Date(Date.now() + h * 3600_000);

test("no file means unchanged config and default schedule", () => {
  const { cleanup } = useTempState();
  try {
    const c = base();
    assert.equal(c.schedule.poll_seconds, 300);
    assert.equal(c.schedule.worker_seconds, 30);
    assert.equal(applyOverrides(c), c);
  } finally {
    cleanup();
  }
});

test("active overrides raise rates; guardrail fields are untouched", () => {
  const { cleanup } = useTempState();
  try {
    writeOverrides({ until: later(2), values: { ...TURBO_DEFAULTS } });
    const c = applyOverrides(base());
    assert.equal(c.limits.max_concurrent, 3);
    assert.equal(c.limits.max_runs_per_day, 300);
    assert.equal(c.limits.max_turns, 40);
    assert.equal(c.limits.quota_pause_hours, 6);
    assert.equal(c.schedule.poll_seconds, 60);
    assert.equal(c.factory.tick_minutes, 10);
    assert.ok(c.overrides_until);
  } finally {
    cleanup();
  }
});

test("expired overrides are ignored", () => {
  const { cleanup } = useTempState();
  try {
    writeOverrides({ until: later(1), values: { "limits.max_concurrent": 4 } });
    assert.equal(readOverrides(new Date(Date.now() + 2 * 3600_000)), null);
  } finally {
    cleanup();
  }
});

test("values are clamped to the hard ceilings and unknown keys are refused", () => {
  const { cleanup } = useTempState();
  try {
    writeOverrides({ until: later(1), values: { "limits.max_concurrent": 999, "schedule.poll_seconds": 1 } });
    const o = readOverrides();
    assert.equal(o.values["limits.max_concurrent"], RATE_KEYS["limits.max_concurrent"][1]);
    assert.equal(o.values["schedule.poll_seconds"], RATE_KEYS["schedule.poll_seconds"][0]);
    assert.throws(() => writeOverrides({ until: later(1), values: { "limits.max_turns": 5 } }), /not an adjustable rate/);
    assert.throws(() => writeOverrides({ until: later(1), values: { autonomy: 1 } }), /not an adjustable rate/);
    assert.throws(() => writeOverrides({ until: new Date(Date.now() - 1000), values: {} }), /future/);
    clearOverrides();
    assert.equal(readOverrides(), null);
  } finally {
    cleanup();
  }
});

test("parseUntil: HH:MM is today or tomorrow, ISO is taken as is, junk is a usage error", () => {
  const now = new Date(2026, 11, 7, 10, 0, 0);
  assert.equal(parseUntil("23:59", now).getDate(), 7);
  assert.equal(parseUntil("09:00", now).getDate(), 8);
  assert.equal(parseUntil("2026-12-08T05:00:00Z", now).toISOString(), "2026-12-08T05:00:00.000Z");
  assert.throws(() => parseUntil("soon", now), /cannot read --until/);
});
