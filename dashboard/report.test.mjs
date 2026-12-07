import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildReport, renderHtml, writeReport, mergeRate, esc, CAPTION } from "./report.mjs";

const NOW = new Date("2026-12-07T12:00:00Z");
const R1 = "your-org/your-repo";
const R2 = "your-org/other-repo";

const events = [
  { ts: "2026-12-07T01:00:00Z", type: "task_started", task_id: "a", repo: R1 },
  { ts: "2026-12-07T02:00:00Z", type: "task_started", task_id: "b", repo: R1 },
  { ts: "2026-12-05T02:00:00Z", type: "task_started", task_id: "c", repo: R2 },
  { ts: "2026-11-01T02:00:00Z", type: "task_started", task_id: "old", repo: R2 },
  { ts: "2026-12-07T01:10:00Z", type: "task_finished", task_id: "a", repo: R1, outcome: "pr_opened", cost_usd: 0.5, turns: 10 },
  { ts: "2026-12-07T02:10:00Z", type: "task_finished", task_id: "b", repo: R1, outcome: "no_change", cost_usd: 0.25, turns: 20 },
  { ts: "2026-12-05T02:10:00Z", type: "task_finished", task_id: "c", repo: R2, outcome: "failed", cost_usd: 0, turns: 3 },
  { ts: "2026-12-07T01:11:00Z", type: "pr_opened", task_id: "a", repo: R1, pr_url: "u1", pr_number: 1 },
  { ts: "2026-12-07T01:12:00Z", type: "pr_opened", task_id: "a", repo: R1, pr_url: "u1", pr_number: 1 },
  { ts: "2026-12-07T03:00:00Z", type: "pr_merged", repo: R1, pr_number: 1 },
  { ts: "2026-12-07T04:00:00Z", type: "pr_merged", repo: R1, pr_number: 1 },
  { ts: "2026-12-07T05:00:00Z", type: "pr_closed", repo: R1, pr_number: 2 },
  { ts: "2026-12-07T05:00:00Z", type: "pr_closed", repo: R2, pr_number: 9 },
  { ts: "2026-12-07T05:00:00Z", type: "pr_merged", repo: R2, pr_number: 9 },
];

test("mergeRate is merged over merged plus closed, null when zero", () => {
  assert.equal(mergeRate(0, 0), null);
  assert.equal(mergeRate(1, 3), 0.25);
  assert.equal(mergeRate(0, 2), 0);
});

test("buildReport aggregates per repo and per day", () => {
  const rep = buildReport({ events, tasks: [{ status: "queued" }, { status: "running" }, { status: "done" }], now: NOW });
  const r1 = rep.perRepo.find((r) => r.repo === R1);
  assert.equal(r1.runs, 2);
  assert.equal(r1.prs, 1);
  assert.equal(r1.merged, 1);
  assert.equal(r1.closed, 1);
  assert.equal(r1.mergeRate, 0.5);
  assert.equal(r1.costUsd, 0.75);
  assert.equal(r1.avgTurns, 15);
  assert.equal(r1.noChange, 1);
  const r2 = rep.perRepo.find((r) => r.repo === R2);
  assert.equal(r2.failed, 1);
  assert.equal(r2.merged, 1, "merged wins over closed for the same PR");
  assert.equal(r2.closed, 0);
  assert.equal(rep.totals.runs, 4);
  assert.equal(rep.totals.queued, 1);
  assert.equal(rep.totals.running, 1);
  assert.equal(rep.last14Days.length, 14);
  assert.equal(rep.last14Days.at(-1).date, "2026-12-07");
  assert.equal(rep.last14Days.at(-1).runs, 2);
  assert.equal(rep.last14Days.find((d) => d.date === "2026-12-05").runs, 1);
  assert.equal(rep.last14Days.reduce((s, d) => s + d.runs, 0), 3, "old run is outside the window");
});

test("renderHtml is self-contained and accessible", () => {
  const html = renderHtml(buildReport({ events, tasks: [], now: NOW }));
  assert.match(html, /<!doctype html>/i);
  assert.ok(html.includes(CAPTION));
  assert.match(html, /<html lang="en">/);
  assert.match(html, /<svg[^>]*role="img"/);
  assert.match(html, /prefers-color-scheme: dark/);
  assert.match(html, /<th scope="col">Merge rate<\/th>/);
  assert.ok(!/<script/i.test(html));
  assert.ok(!/(https?:)?\/\/[a-z0-9.-]+\.[a-z]{2,}/i.test(html.replace(/your-org\/[a-z-]+/g, "")), "no external urls");
  assert.ok(!/<link\b|@import|src=|url\(/i.test(html));
  assert.match(html, /<td class="num rate">50%<\/td>/);
});

test("merge rate shows a dash with no outcomes", () => {
  const html = renderHtml(buildReport({ events: [events[0]], tasks: [], now: NOW }));
  assert.match(html, /<td class="num rate">-<\/td>/);
});

test("renderHtml escapes repo names and text", () => {
  const evil = `<img src=x onerror=alert(1)>"&`;
  const html = renderHtml(buildReport({ events: [{ ts: "2026-12-07T01:00:00Z", type: "task_started", repo: evil }], now: NOW }));
  assert.ok(!html.includes(evil));
  assert.ok(html.includes(esc(evil)));
  assert.ok(!html.includes("<img"));
});

test("empty report renders", () => {
  const html = renderHtml(buildReport({ now: NOW }));
  assert.match(html, /No runs recorded yet/);
});

test("html is ASCII only", () => {
  assert.ok(/^[\x00-\x7f]*$/.test(renderHtml(buildReport({ events, now: NOW }))));
});

test("writeReport writes the file using injected sources", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "report-"));
  try {
    const out = await writeReport(path.join(dir, "sub", "r.html"), { readEvents: () => events, list: () => [], now: NOW });
    assert.ok(fs.existsSync(out));
    assert.match(fs.readFileSync(out, "utf8"), /claude-swe-agent report/);
    const def = await writeReport(undefined, { readEvents: () => [], list: () => [], stateDir: () => dir, now: NOW });
    assert.equal(def, path.join(dir, "report.html"));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
