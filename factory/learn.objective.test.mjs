import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { useTempState } from "../test/helpers.mjs";
import { computeWeights, categoryWeightFor, writeWeights, weightsFile, OBJECTIVE_WINDOW_DAYS } from "./learn.mjs";
import { readCategoryWeights } from "./objective.mjs";

const NOW = new Date("2026-12-07T12:00:00Z");
const T = (d) => new Date(NOW.getTime() - d * 86400000).toISOString();
const out = (category, verdict, n, ago = 10, repo = "octo/app") => ({ type: "objective_outcome", repo, id: `${category}-${verdict}-${n}`, category, verdict, delta: verdict === "win" ? 5 : -5, ts: T(ago) });
const many = (category, verdict, count, ago) => Array.from({ length: count }, (_, i) => out(category, verdict, i, ago));

test("categoryWeightFor: neutral under 3 outcomes, wins raise, losses lower, inconclusive neutral, clamped", () => {
  assert.equal(categoryWeightFor(0, 0, 0), 1);
  assert.equal(categoryWeightFor(2, 0, 0), 1, "two outcomes are not enough");
  assert.equal(categoryWeightFor(3, 0, 0), 1.5);
  assert.equal(categoryWeightFor(0, 3, 0), 0.2);
  assert.equal(categoryWeightFor(0, 0, 5), 1, "inconclusive alone changes nothing");
  assert.equal(categoryWeightFor(1, 1, 1), 1);
  assert.equal(categoryWeightFor(2, 1, 0), 1.267);
  assert.ok(categoryWeightFor(2, 1, 3) < categoryWeightFor(2, 1, 0), "inconclusive results dilute a win streak");
  for (const [w, l, i] of [[9, 0, 0], [0, 9, 0], [4, 4, 4]]) {
    const v = categoryWeightFor(w, l, i);
    assert.ok(v >= 0.2 && v <= 1.5);
  }
});

test("computeWeights adds byCategory from objective_outcome events and keeps the old keys", () => {
  const events = [...many("onboarding", "win", 3), ...many("pricing", "loss", 3), ...many("ux", "inconclusive", 4), out("growth", "win", 1), out("growth", "win", 2)];
  const w = computeWeights({ events, now: NOW });
  assert.deepEqual(w.byCategory, { growth: 1, onboarding: 1.5, pricing: 0.2, ux: 1 });
  assert.deepEqual(w.stats.byCategory.pricing, { win: 0, loss: 3, inconclusive: 0 });
  assert.deepEqual(Object.keys(w).sort(), ["byCategory", "byKind", "byScout", "stats", "window_days"]);
  assert.equal(w.window_days, 30);
  assert.deepEqual(w.byScout, {});
});

test("objective outcomes use a 60 day window and count once per experiment", () => {
  assert.equal(OBJECTIVE_WINDOW_DAYS, 60);
  const inside = many("ux", "win", 3, 55);
  const outside = many("ux", "loss", 5, 65);
  assert.equal(computeWeights({ events: [...inside, ...outside], now: NOW }).byCategory.ux, 1.5);
  const dup = [...inside, ...inside];
  assert.deepEqual(computeWeights({ events: dup, now: NOW }).stats.byCategory.ux, { win: 3, loss: 0, inconclusive: 0 });
  assert.deepEqual(computeWeights({ events: [{ type: "objective_outcome", repo: "o/a", verdict: "win", ts: T(1) }], now: NOW }).byCategory, {}, "no category, no weight");
});

test("writeWeights stores byCategory next to byScout and byKind; readCategoryWeights reads it", () => {
  const st = useTempState();
  try {
    const w = computeWeights({ events: many("onboarding", "win", 3), now: NOW });
    writeWeights(w, { now: NOW });
    const body = JSON.parse(fs.readFileSync(weightsFile(), "utf8"));
    assert.deepEqual(Object.keys(body).sort(), ["byCategory", "byKind", "byScout", "computed_at", "window_days"]);
    assert.deepEqual(body.byCategory, { onboarding: 1.5 });
    assert.deepEqual(readCategoryWeights(), { onboarding: 1.5 });
  } finally {
    st.cleanup();
  }
});
