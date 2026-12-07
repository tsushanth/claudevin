// Static HTML report built from the ledger and queue. Self-contained: inline
// CSS, inline SVG, no scripts, no external requests.
import fs from "node:fs";
import path from "node:path";

export const CAPTION = "Judge this by merge rate, not by PRs opened.";

/**
 * Merge rate = merged / (merged + closed unmerged). Null when the
 * denominator is zero (rendered as "-").
 * @param {number} merged
 * @param {number} closed
 * @returns {number|null}
 */
export function mergeRate(merged, closed) {
  const d = merged + closed;
  return d === 0 ? null : merged / d;
}

function dayKey(d) {
  return d.toISOString().slice(0, 10);
}

function emptyRepo(repo) {
  return {
    repo,
    runs: 0,
    prs: 0,
    merged: 0,
    closed: 0,
    mergeRate: null,
    costUsd: 0,
    avgTurns: 0,
    noChange: 0,
    rejected: 0,
    failed: 0,
    _turns: 0,
    _finished: 0,
  };
}

/**
 * Aggregate ledger events (and optionally queue tasks) into a report.
 * Days are UTC calendar days. PR merged and closed events are de-duplicated
 * per PR so a repeated poll cannot inflate the rate.
 * @param {{events?:object[], tasks?:object[], now?:Date|string|number}} input
 * @returns {{generatedAt:string, perRepo:object[], totals:object, last14Days:{date:string, runs:number}[]}}
 */
export function buildReport({ events = [], tasks = [], now = new Date() } = {}) {
  const nowDate = new Date(now);
  const repos = new Map();
  const get = (name) => {
    const key = name || "(unknown)";
    if (!repos.has(key)) repos.set(key, emptyRepo(key));
    return repos.get(key);
  };

  const days = [];
  const dayIndex = new Map();
  for (let i = 13; i >= 0; i--) {
    const d = new Date(Date.UTC(nowDate.getUTCFullYear(), nowDate.getUTCMonth(), nowDate.getUTCDate() - i));
    dayIndex.set(dayKey(d), days.length);
    days.push({ date: dayKey(d), runs: 0 });
  }

  const seenPr = new Set();
  const prState = new Map();
  const prKey = (ev) => `${ev.type}|${ev.repo}|${ev.pr_number ?? ev.pr_url ?? ev.task_id ?? ""}`;

  for (const ev of events) {
    if (!ev || typeof ev.type !== "string") continue;
    switch (ev.type) {
      case "task_started": {
        get(ev.repo).runs += 1;
        const t = Date.parse(ev.ts);
        if (!Number.isNaN(t)) {
          const idx = dayIndex.get(dayKey(new Date(t)));
          if (idx !== undefined) days[idx].runs += 1;
        }
        break;
      }
      case "task_finished": {
        const r = get(ev.repo);
        r.costUsd += Number(ev.cost_usd) || 0;
        r._turns += Number(ev.turns) || 0;
        r._finished += 1;
        if (ev.outcome === "no_change") r.noChange += 1;
        else if (ev.outcome === "rejected") r.rejected += 1;
        else if (ev.outcome === "failed") r.failed += 1;
        break;
      }
      case "pr_opened": {
        if (ev.pr_number === undefined && !ev.pr_url && !ev.task_id) {
          get(ev.repo).prs += 1;
          break;
        }
        const k = prKey(ev);
        if (seenPr.has(k)) break;
        seenPr.add(k);
        get(ev.repo).prs += 1;
        break;
      }
      case "pr_merged":
      case "pr_closed": {
        const id = ev.pr_number ?? ev.pr_url ?? ev.task_id;
        if (id === undefined || id === null || id === "") {
          get(ev.repo)[ev.type === "pr_merged" ? "merged" : "closed"] += 1;
          break;
        }
        // One final state per PR; merged wins over closed.
        const k = `${ev.repo ?? ""}|${id}`;
        if (ev.type === "pr_merged" || prState.get(k) !== "pr_merged") prState.set(k, ev.type);
        break;
      }
      default:
        break;
    }
  }

  for (const [k, type] of prState) {
    const repo = k.slice(0, k.indexOf("|"));
    get(repo)[type === "pr_merged" ? "merged" : "closed"] += 1;
  }

  let queued = 0;
  let running = 0;
  for (const t of tasks) {
    if (t?.status === "queued") queued += 1;
    else if (t?.status === "running") running += 1;
  }

  const perRepo = [...repos.values()]
    .map((r) => {
      const out = { ...r };
      out.mergeRate = mergeRate(r.merged, r.closed);
      out.avgTurns = r._finished ? Math.round((r._turns / r._finished) * 10) / 10 : 0;
      out.costUsd = Math.round(r.costUsd * 10000) / 10000;
      delete out._turns;
      delete out._finished;
      return out;
    })
    .sort((a, b) => b.runs - a.runs || a.repo.localeCompare(b.repo));

  const totals = perRepo.reduce(
    (t, r) => {
      for (const k of ["runs", "prs", "merged", "closed", "costUsd", "noChange", "rejected", "failed"]) t[k] += r[k];
      return t;
    },
    { runs: 0, prs: 0, merged: 0, closed: 0, costUsd: 0, noChange: 0, rejected: 0, failed: 0 },
  );
  totals.costUsd = Math.round(totals.costUsd * 10000) / 10000;
  totals.mergeRate = mergeRate(totals.merged, totals.closed);
  totals.queued = queued;
  totals.running = running;

  return { generatedAt: nowDate.toISOString(), perRepo, totals, last14Days: days };
}

/**
 * Escape text for HTML element and attribute context.
 * @param {unknown} v
 * @returns {string}
 */
export function esc(v) {
  return String(v ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function pct(rate) {
  return rate === null || rate === undefined ? "-" : `${Math.round(rate * 100)}%`;
}

function usd(n) {
  return `$${(Number(n) || 0).toFixed(2)}`;
}

function chartSvg(days) {
  const w = 640;
  const h = 200;
  const padL = 32;
  const padB = 28;
  const padT = 12;
  const max = Math.max(1, ...days.map((d) => d.runs));
  const plotH = h - padB - padT;
  const slot = (w - padL - 8) / days.length;
  const barW = Math.max(4, slot - 6);
  const total = days.reduce((s, d) => s + d.runs, 0);
  const bars = days
    .map((d, i) => {
      const bh = d.runs === 0 ? 0 : Math.max(2, (d.runs / max) * plotH);
      const x = padL + i * slot + (slot - barW) / 2;
      const y = padT + plotH - bh;
      const label = d.date.slice(5);
      const showLabel = i % 2 === 1 || days.length < 8;
      return (
        `<g><title>${esc(d.date)}: ${d.runs} run(s)</title>` +
        `<rect class="bar" x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${barW.toFixed(1)}" height="${bh.toFixed(1)}" rx="2"/>` +
        (d.runs > 0 ? `<text class="val" x="${(x + barW / 2).toFixed(1)}" y="${(y - 3).toFixed(1)}" text-anchor="middle">${d.runs}</text>` : "") +
        (showLabel ? `<text class="tick" x="${(x + barW / 2).toFixed(1)}" y="${h - 10}" text-anchor="middle">${esc(label)}</text>` : "") +
        `</g>`
      );
    })
    .join("");
  return (
    `<svg viewBox="0 0 ${w} ${h}" width="100%" role="img" aria-labelledby="chart-title chart-desc" preserveAspectRatio="xMidYMid meet">` +
    `<title id="chart-title">Runs per day, last 14 days</title>` +
    `<desc id="chart-desc">Bar chart of runs started per day over the last 14 days. ${total} run(s) in total, at most ${max} in one day.</desc>` +
    `<line class="axis" x1="${padL}" y1="${padT + plotH}" x2="${w - 4}" y2="${padT + plotH}"/>` +
    `<text class="tick" x="${padL - 6}" y="${padT + 4}" text-anchor="end">${max}</text>` +
    `<text class="tick" x="${padL - 6}" y="${padT + plotH}" text-anchor="end">0</text>` +
    bars +
    `</svg>`
  );
}

/**
 * Render the report as one self-contained HTML document. All dynamic text is
 * escaped. No scripts, fonts, images, or links to other origins.
 * @param {ReturnType<typeof buildReport>} report
 * @returns {string}
 */
export function renderHtml(report) {
  const t = report.totals;
  const rows = report.perRepo
    .map(
      (r) =>
        `<tr><th scope="row">${esc(r.repo)}</th>` +
        `<td class="num">${r.runs}</td><td class="num">${r.prs}</td><td class="num">${r.merged}</td><td class="num">${r.closed}</td>` +
        `<td class="num rate">${esc(pct(r.mergeRate))}</td><td class="num">${esc(usd(r.costUsd))}</td><td class="num">${r.avgTurns}</td>` +
        `<td class="num">${r.noChange}</td><td class="num">${r.rejected}</td><td class="num">${r.failed}</td></tr>`,
    )
    .join("");
  const empty = report.perRepo.length === 0 ? `<tr><td colspan="11">No runs recorded yet.</td></tr>` : "";
  const tile = (label, value) => `<div class="tile"><div class="tv">${esc(value)}</div><div class="tl">${esc(label)}</div></div>`;
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<title>claude-swe-agent report</title>
<style>
:root {
  color-scheme: light dark;
  --bg: #ffffff;
  --surface: #f5f6f8;
  --text: #1a1d21;
  --muted: #565d68;
  --border: #d3d7de;
  --accent: #1f5fbf;
  --focus: #1f5fbf;
}
@media (prefers-color-scheme: dark) {
  :root {
    --bg: #14161a;
    --surface: #1d2025;
    --text: #e8eaed;
    --muted: #a3a9b3;
    --border: #3a3f47;
    --accent: #6ea8fe;
    --focus: #6ea8fe;
  }
}
* { box-sizing: border-box; }
body { margin: 0; padding: 24px; background: var(--bg); color: var(--text); font: 16px/1.5 system-ui, -apple-system, "Segoe UI", sans-serif; }
main { max-width: 960px; margin: 0 auto; }
h1 { font-size: 1.5rem; margin: 0 0 4px; }
h2 { font-size: 1.1rem; margin: 32px 0 8px; }
.caption { color: var(--muted); margin: 0 0 20px; }
.tiles { display: grid; grid-template-columns: repeat(auto-fit, minmax(130px, 1fr)); gap: 12px; }
.tile { background: var(--surface); border: 1px solid var(--border); border-radius: 8px; padding: 12px; }
.tv { font-size: 1.5rem; font-weight: 600; }
.tl { color: var(--muted); font-size: 0.875rem; }
.chart { background: var(--surface); border: 1px solid var(--border); border-radius: 8px; padding: 12px; }
svg .bar { fill: var(--accent); }
svg .axis { stroke: var(--border); stroke-width: 1; }
svg text { fill: var(--muted); font: 11px system-ui, sans-serif; }
svg .val { fill: var(--text); }
.scroll { overflow-x: auto; }
table { border-collapse: collapse; width: 100%; min-width: 640px; }
caption { text-align: left; color: var(--muted); padding-bottom: 6px; }
th, td { border-bottom: 1px solid var(--border); padding: 6px 8px; text-align: left; }
thead th { background: var(--surface); font-weight: 600; }
td.num { text-align: right; font-variant-numeric: tabular-nums; }
td.rate { font-weight: 600; }
tbody th { font-weight: 500; word-break: break-all; }
footer { color: var(--muted); font-size: 0.875rem; margin-top: 32px; }
:focus-visible { outline: 2px solid var(--focus); outline-offset: 2px; }
</style>
</head>
<body>
<main>
<h1>claude-swe-agent report</h1>
<p class="caption">${esc(CAPTION)} Merge rate is merged PRs divided by merged plus closed-unmerged PRs. A dash means none of those have happened yet.</p>
<section aria-labelledby="totals-h">
<h2 id="totals-h">Totals</h2>
<div class="tiles">
${tile("Runs", t.runs)}${tile("Draft PRs opened", t.prs)}${tile("Merged", t.merged)}${tile("Closed unmerged", t.closed)}${tile("Merge rate", pct(t.mergeRate))}${tile("Cost (USD)", usd(t.costUsd))}${tile("Queued", t.queued ?? 0)}${tile("Running", t.running ?? 0)}
</div>
</section>
<section aria-labelledby="chart-h">
<h2 id="chart-h">Runs per day, last 14 days</h2>
<div class="chart">${chartSvg(report.last14Days)}</div>
</section>
<section aria-labelledby="repo-h">
<h2 id="repo-h">By repository</h2>
<div class="scroll" tabindex="0" role="region" aria-label="Per repository table">
<table>
<caption>Per repository totals. Merge rate is merged / (merged + closed unmerged).</caption>
<thead><tr><th scope="col">Repository</th><th scope="col">Runs</th><th scope="col">PRs</th><th scope="col">Merged</th><th scope="col">Closed</th><th scope="col">Merge rate</th><th scope="col">Cost</th><th scope="col">Avg turns</th><th scope="col">No change</th><th scope="col">Rejected</th><th scope="col">Failed</th></tr></thead>
<tbody>${rows}${empty}</tbody>
</table>
</div>
</section>
<footer>Generated ${esc(report.generatedAt)}. Days are UTC. This page makes no network requests.</footer>
</main>
</body>
</html>
`;
}

/**
 * Build the report from the live ledger and queue and write it as HTML.
 * @param {string} [outFile] default: <state dir>/report.html
 * @param {{readEvents?:Function, list?:Function, stateDir?:Function, now?:Date}} [deps]
 * @returns {Promise<string>} the absolute path written
 */
export async function writeReport(outFile, deps = {}) {
  const readEvents = deps.readEvents ?? (await import("../lib/ledger.mjs")).readEvents;
  const list = deps.list ?? (await import("../lib/queue.mjs")).list;
  const events = await readEvents({});
  const tasks = await list({});
  const report = buildReport({ events, tasks, now: deps.now ?? new Date() });
  let target = outFile;
  if (!target) {
    const stateDir = deps.stateDir ?? (await import("../lib/paths.mjs")).stateDir;
    target = path.join(stateDir(), "report.html");
  }
  target = path.resolve(target);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, renderHtml(report));
  return target;
}
