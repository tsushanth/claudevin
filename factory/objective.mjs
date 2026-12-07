// OBJECTIVE: steer the factory toward a stated goal and find out whether it worked.
//
//   objective (config) -> hypotheses (ideas / feature-parity scouts) -> experiments (merged PRs)
//   -> measure (metric command, before and after the horizon) -> learn (byCategory weights)
//   -> propose (factory/self-improve.mjs, human approved)
//
// Exports
//   objectiveBrief(repoCfg, {latest}?)      goal specific guidance for the ideas scout and the planner
//   featureGap({repo, repoCfg, deps})       the feature-parity scout (factory/scouts/feature-parity.mjs)
//   snapshotMetric({repo, repoCfg, deps})   run the metric command, never throws
//   recordChange({...})                      start an experiment for a merged factory PR
//   experimentCapReached(repo, repoCfg, deps)  true when the backlog must file nothing new
//   judgeExperiments({deps})                 win | loss | inconclusive after the horizon
//   objectiveProgress({deps})                text for the digest
//   runObjectiveTick({deps, events, tasks, onError})  the loop step
//
// The metric command's output is untrusted: only a number at the configured path is used. A
// loss never reverts anything: it opens a needs-owner issue proposing the revert, with the
// numbers. All files written here live under <state>/factory/objective/ (factory-fs.mjs).
import { repoSlug } from "../lib/paths.mjs";
import { repoConfig } from "../lib/config.mjs";
import * as ledgerLib from "../lib/ledger.mjs";
import { run as realRun } from "../lib/exec.mjs";
import { ghJson } from "../lib/github.mjs";
import { inFactory, readJson, writeJson } from "./factory-fs.mjs";
import { nowMs, safeTitle } from "./scouts/common.mjs";

const DAY = 86_400_000;
export const METRIC_TIMEOUT_MS = 15_000;
export const METRIC_MAX_BYTES = 64 * 1024;
const SNAPSHOT_EVERY_MS = 6 * 3600_000; // loop throttle: the metric command runs a few times a day, not every tick
const NO_DATA_GRACE_MS = 7 * DAY; // keep retrying a failing metric command this long past the horizon
const MAX_SNAPSHOTS = 120;
const MAX_SEEN = 600;
const MAX_EXPERIMENTS = 200;
const LOSS_LABELS = ["needs-owner", "factory", "objective-loss"];

// ------------------------------------------------------------------ the brief

const OFF_LIMITS = [
  "deceptive or dark patterns: hidden costs, fake urgency or scarcity, confirmshaming, pre-ticked consent, hard-to-cancel flows",
  "fake, bought, incentivised or gated reviews and ratings, review exchanges, or anything that manipulates ratings",
  "scraping private data, or collecting more personal data than a feature needs",
  "copying a competitor's code, assets, text, screenshots or branding (study features and positioning, build your own original take)",
  "anything illegal or against store or platform policy",
];

const BRIEFS = {
  revenue: {
    label: "Revenue",
    favour: [
      "conversion from free to paid: clearer paywall copy and structure, showing the value before asking, fewer steps to subscribe",
      "pricing and packaging TESTS that a human decides on (these touch pricing and are held for the owner)",
      "retention of paying users: fix what makes subscribers cancel, win-back that is honest and easy to opt out of",
      "reducing causes of refunds and chargebacks: unclear terms, billing surprises, bugs in the purchase flow",
      "reliability of the purchase and restore flow",
    ],
  },
  user_acquisition: {
    label: "User acquisition",
    favour: [
      "onboarding that gets a new user to the first success quickly",
      "share and invite loops that give both sides real value and are easy to ignore",
      "store listing and ASO suggestions (text, keywords, screenshots plan): these are proposals a human decides on",
      "referral mechanics without rewards for reviews",
      "rating prompts shown honestly: asked after a real success, never gated on a good rating, never repeated after a no",
      "faster first launch and smaller install size, which lift store conversion",
    ],
  },
  feature_parity: {
    label: "Feature parity",
    favour: [
      "close the most valuable gaps against the benchmark app, smallest first: one concern, a few dozen lines",
      "prefer gaps that users of the benchmark app praise or that reviews of this product ask for",
      "build an original implementation of the capability; match what users can do, not how the benchmark looks or is worded",
      "skip gaps that need new permissions, new dependencies, billing or personal data unless clearly marked for the owner",
    ],
  },
  retention: {
    label: "Retention",
    favour: [
      "habit loops that help the user reach their own goal: streaks and reminders the user chose, progress they can see",
      "notifications done respectfully: opt-in, easy to tune or turn off, never used to guilt the user",
      "crash and ANR fixes on the screens people use every day",
      "fix the steps where returning users drop off (see the funnel and retention numbers)",
    ],
  },
  quality: {
    label: "Quality",
    favour: [
      "crashes and ANRs, most frequent first",
      "performance: start-up time, scrolling, memory, battery",
      "error handling and recoverable failure states instead of dead ends",
      "tests around the code that breaks most often",
    ],
  },
  custom: { label: "Custom objective", favour: ["whatever most directly moves the stated metric, in the smallest safe steps"] },
};

/** One plain line from config text. */
const oneLine = (s, max = 500) => String(s ?? "").replace(/[`\u0000-\u001f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, max);

/**
 * The goal specific guidance injected into the ideas scout prompt and the planner prompt.
 * Returns "" when the repo has no objective. Pure.
 * @param {object} repoCfg
 * @param {{latest?:{value:number, at?:string}|null}} [opts]
 * @returns {string}
 */
export function objectiveBrief(repoCfg, { latest = null } = {}) {
  const o = repoCfg?.objective;
  if (!o || typeof o !== "object") return "";
  const b = BRIEFS[o.goal] || BRIEFS.custom;
  const L = [`OBJECTIVE (${b.label}, goal: ${o.goal})`, `Stated by the owner: "${oneLine(o.statement)}"`];
  if (o.metric) {
    const bits = [`direction: ${o.metric.direction === "down" ? "lower is better" : "higher is better"}`];
    if (typeof o.metric.baseline === "number") bits.push(`baseline ${o.metric.baseline}`);
    if (latest && typeof latest.value === "number") bits.push(`latest ${latest.value}`);
    if (typeof o.metric.target === "number") bits.push(`target ${o.metric.target}`);
    L.push(`Measured by: ${oneLine(o.metric.name, 80)} (${bits.join(", ")}). Each change is judged on this number about ${o.horizon_days ?? 28} days after it merges, so say how your idea would move it.`);
  }
  if (o.benchmark) L.push(`Benchmark app to match: ${oneLine(o.benchmark.name, 100)}`);
  L.push("", `What to favour for this objective:`, ...b.favour.map((x) => `- ${x}`));
  if (Array.isArray(o.categories) && o.categories.length) L.push("", `Focus on these idea categories: ${o.categories.join(", ")}.`);
  L.push(
    "",
    "OFF LIMITS whatever the objective says (never propose these; they are dropped and may get the run discarded):",
    ...OFF_LIMITS.map((x) => `- ${x}`),
    "",
    "Changes that touch pricing, billing, permissions, privacy, auth, store listing text or new dependencies are allowed as proposals, but mark them honestly in `touches`: a human decides on them.",
    "Prefer small, reversible experiments. Several overlapping changes at once make it impossible to tell which one worked.",
  );
  return L.join("\n");
}

// ----------------------------------------------------------------------- state

export const statePath = (repo) => inFactory("objective", `${repoSlug(repo)}.json`);

function emptyState(repo) {
  return { repo, snapshots: [], experiments: [], seen_prs: [], last_snapshot_try_at: null };
}

/** Objective state for a repo (never null). */
export function readObjectiveState(repo) {
  const v = readJson(statePath(repo), null);
  if (!v || typeof v !== "object" || Array.isArray(v)) return emptyState(repo);
  return {
    ...emptyState(repo),
    ...v,
    snapshots: Array.isArray(v.snapshots) ? v.snapshots : [],
    experiments: Array.isArray(v.experiments) ? v.experiments : [],
    seen_prs: Array.isArray(v.seen_prs) ? v.seen_prs : [],
  };
}

function writeObjectiveState(repo, st) {
  st.snapshots = st.snapshots.slice(-MAX_SNAPSHOTS);
  st.seen_prs = st.seen_prs.slice(-MAX_SEEN);
  st.experiments = st.experiments.slice(-MAX_EXPERIMENTS);
  writeJson(statePath(repo), st);
}

const isNum = (v) => typeof v === "number" && Number.isFinite(v);
const iso = (ms) => new Date(ms).toISOString();

/** Latest metric snapshot {at, value} or null. */
export function latestMetric(repo) {
  const s = readObjectiveState(repo).snapshots;
  return s.length ? s[s.length - 1] : null;
}

// ------------------------------------------------------------- reading a number

/**
 * The number at `path` ("a.b" or "rows[0].value") in parsed JSON, or null. Own properties only
 * (no prototype walk). Numbers and plain numeric strings count; anything else is null.
 * @param {unknown} value
 * @param {string} path
 * @returns {number|null}
 */
export function extractNumber(value, path) {
  if (typeof path !== "string" || !path || path.length > 200) return null;
  const tokens = [];
  for (const m of path.matchAll(/([A-Za-z0-9_-]+)|\[(\d{1,4})\]/g)) tokens.push(m[1] !== undefined ? m[1] : Number(m[2]));
  if (!tokens.length) return null;
  let cur = value;
  for (const t of tokens) {
    if (cur === null || typeof cur !== "object") return null;
    if (typeof t === "number") {
      if (!Array.isArray(cur) || t >= cur.length) return null;
      cur = cur[t];
    } else {
      if (Array.isArray(cur) || !Object.hasOwn(cur, t)) return null;
      cur = cur[t];
    }
  }
  if (isNum(cur)) return cur;
  if (typeof cur === "string" && /^-?\d{1,20}(?:\.\d{1,12})?(?:e[+-]?\d{1,3})?$/i.test(cur.trim())) {
    const n = Number(cur);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

/**
 * Run the objective's metric command and read one number. Never throws.
 * The command is argv (no shell), 15 s timeout, scrubbed environment, output at most 64 KB.
 * @param {{repo:string, repoCfg:object, deps?:object}} args
 * @returns {Promise<{at:string, value:number|null, raw_ok:boolean, reason?:string}>}
 */
export async function snapshotMetric({ repo, repoCfg, deps = {} }) {
  const at = iso(nowMs(deps.now));
  try {
    const m = repoCfg?.objective?.metric;
    if (!m) return { at, value: null, raw_ok: false, reason: "no_metric" };
    const run = deps.run ?? realRun;
    const r = await run(m.command[0], m.command.slice(1), { timeoutMs: METRIC_TIMEOUT_MS, scrubEnv: true });
    const st = readObjectiveState(repo);
    st.last_snapshot_try_at = at;
    const finish = (value, raw_ok, reason) => {
      if (reason) st.last_snapshot_error = reason;
      else delete st.last_snapshot_error;
      if (value !== null) st.snapshots.push({ at, value });
      writeObjectiveState(repo, st);
      return { at, value, raw_ok, ...(reason ? { reason } : {}) };
    };
    if (r?.timedOut) return finish(null, false, "timeout");
    if (!r || r.code !== 0) return finish(null, false, "command_failed");
    const out = String(r.stdout ?? "");
    if (Buffer.byteLength(out, "utf8") > METRIC_MAX_BYTES) return finish(null, false, "output_too_large");
    let parsed;
    try {
      parsed = JSON.parse(out);
    } catch {
      return finish(null, false, "not_json");
    }
    const value = extractNumber(parsed, m.path);
    if (value === null) return finish(null, true, "no_number_at_path");
    const result = finish(value, true);
    try {
      (deps.ledger ?? ledgerLib).appendEvent({ type: "objective_metric", repo, name: m.name, value });
    } catch {
      /* the ledger must not break a snapshot */
    }
    return result;
  } catch (err) {
    return { at, value: null, raw_ok: false, reason: String(err?.message || err).slice(0, 120) };
  }
}

// ------------------------------------------------------------------ experiments

const runningCount = (st) => st.experiments.filter((e) => e.status === "running").length;

/**
 * True when the repo is at max_active_experiments running experiments: the backlog files no new
 * objective-tagged issue (several overlapping changes make the result unreadable).
 * `deps.pending` adds issues already filed in the current tick.
 * @param {string} repo
 * @param {object} repoCfg
 * @param {{pending?:number}} [deps]
 * @returns {boolean}
 */
export function experimentCapReached(repo, repoCfg, deps = {}) {
  const o = repoCfg?.objective;
  if (!o) return false;
  const max = Number.isInteger(o.max_active_experiments) ? o.max_active_experiments : 2;
  try {
    return runningCount(readObjectiveState(repo)) + (Number(deps?.pending) || 0) >= max;
  } catch {
    return false;
  }
}

function metricBefore(st, mergedMs) {
  const snaps = st.snapshots.filter((s) => isNum(s.value) && Number.isFinite(Date.parse(s.at)));
  const before = snaps.filter((s) => Date.parse(s.at) <= mergedMs);
  const pick = before.length ? before[before.length - 1] : snaps[0];
  return pick ? pick.value : null;
}

/**
 * Start an experiment for a merged factory PR: store the metric before the change and the time
 * to judge it. At most `max_active_experiments` run per repo; beyond that nothing is recorded
 * (the change is not measured, it would only confound the others).
 * @param {{repo:string, repoCfg?:object, pr_number:number, issue_number?:number|null, category?:string, merged_sha?:string, metric_before?:number|null, merged_at?:string|number, deps?:object}} a
 * @returns {{recorded:boolean, id?:string, reason?:string, experiment?:object}}
 */
export function recordChange({ repo, repoCfg, pr_number, issue_number = null, category, merged_sha = null, metric_before, merged_at, deps = {} }) {
  if (!Number.isInteger(pr_number) || pr_number <= 0) return { recorded: false, reason: "bad_pr_number" };
  const o = repoCfg?.objective;
  if (!o) return { recorded: false, reason: "no_objective" };
  const st = readObjectiveState(repo);
  const id = `exp-${pr_number}`;
  if (st.experiments.some((e) => e.id === id)) return { recorded: false, id, reason: "already_recorded" };
  if (runningCount(st) >= (o.max_active_experiments ?? 2)) return { recorded: false, id, reason: "cap" };
  const mergedMs = merged_at === undefined ? nowMs(deps.now) : nowMs(merged_at);
  const before = metric_before === undefined ? metricBefore(st, mergedMs) : isNum(metric_before) ? metric_before : null;
  const horizon = (Number.isInteger(o.horizon_days) ? o.horizon_days : 28) * DAY;
  const exp = {
    id,
    pr_number,
    issue_number: Number.isInteger(issue_number) ? issue_number : null,
    category: /^[a-z][a-z_-]{0,30}$/.test(String(category)) ? String(category) : "other",
    merged_sha: typeof merged_sha === "string" && /^[0-9a-f]{7,64}$/i.test(merged_sha) ? merged_sha : null,
    merged_at: iso(mergedMs),
    metric_before: before,
    judge_after: iso(mergedMs + horizon),
    status: "running",
  };
  st.experiments.push(exp);
  writeObjectiveState(repo, st);
  try {
    (deps.ledger ?? ledgerLib).appendEvent({ type: "objective_change_recorded", repo, id, pr_number, category: exp.category, metric_before: before, judge_after: exp.judge_after });
  } catch {
    /* best effort */
  }
  return { recorded: true, id, experiment: exp };
}

/**
 * Find factory PRs merged since the last look that came from an objective-tagged issue
 * (scout_issue_created {objective: true, category}) and record them as experiments.
 * Join: pr_merged -> pr_opened (source_number, or the queue task's source) -> scout_issue_created.
 * @param {{repo:string, repoCfg:object, deps?:object, events:object[], tasks?:object[]}} a
 * @returns {object[]} results of recordChange for the PRs it handled
 */
export function syncMergedChanges({ repo, repoCfg, deps = {}, events = [], tasks = [] }) {
  if (!repoCfg?.objective) return [];
  const st = readObjectiveState(repo);
  const seen = new Set(st.seen_prs);
  const taskById = new Map((tasks || []).map((t) => [t.id, t]));
  const opened = new Map(); // pr -> issue
  const filed = new Map(); // issue -> {category, objective}
  for (const ev of events) {
    if (ev.repo !== repo) continue;
    if (ev.type === "pr_opened" && Number.isInteger(ev.pr_number)) {
      const src = taskById.get(ev.task_id)?.source;
      const issue = Number.isInteger(ev.source_number) ? ev.source_number : src?.type === "issue" && Number.isInteger(src.number) ? src.number : null;
      opened.set(ev.pr_number, issue);
    } else if (ev.type === "scout_issue_created" && Number.isInteger(ev.issue_number)) {
      filed.set(ev.issue_number, { category: ev.category, objective: ev.objective === true });
    }
  }
  const results = [];
  const merged = new Map();
  for (const ev of events) {
    if (ev.repo === repo && ev.type === "pr_merged" && Number.isInteger(ev.pr_number) && !merged.has(ev.pr_number)) merged.set(ev.pr_number, ev);
  }
  let dirty = false;
  for (const [pr, ev] of merged) {
    if (seen.has(pr)) continue;
    const issue = opened.get(pr) ?? null;
    const f = issue === null ? null : filed.get(issue);
    seen.add(pr);
    dirty = true;
    if (!f || !f.objective) continue;
    const r = recordChange({ repo, repoCfg, pr_number: pr, issue_number: issue, category: f.category, merged_sha: ev.merge_sha, merged_at: ev.ts, deps });
    results.push({ pr_number: pr, ...r });
    if (!r.recorded && r.reason === "cap") {
      try {
        (deps.ledger ?? ledgerLib).appendEvent({ type: "objective_change_unmeasured", repo, pr_number: pr, reason: "experiment_cap" });
      } catch {
        /* best effort */
      }
    }
  }
  if (dirty) {
    const again = readObjectiveState(repo); // recordChange wrote experiments; keep them
    again.seen_prs = [...seen];
    writeObjectiveState(repo, again);
  }
  return results;
}

// ------------------------------------------------------------------- judging

/**
 * Win, loss or inconclusive. `gain` is the change in the direction the owner wants (positive =
 * better). The change must exceed max(1% of the starting value, noise_floor) to count.
 * @param {{before:number, after:number, direction:"up"|"down", noise_floor?:number}} a
 */
export function verdictFor({ before, after, direction, noise_floor = 0 }) {
  const delta = after - before;
  const gain = direction === "down" ? -delta : delta;
  const threshold = Math.max(Math.abs(before) * 0.01, noise_floor || 0);
  const verdict = Math.abs(delta) > threshold ? (gain > 0 ? "win" : "loss") : "inconclusive";
  return { delta, gain, threshold, verdict };
}

async function ensureLabels(repo, names, gh) {
  for (const name of names) {
    try {
      await gh(["api", "-X", "POST", `repos/${repo}/labels`, "-f", `name=${name}`, "-f", "color=ededed", "-f", "description=Filed by the claudevin factory"], {});
    } catch {
      /* usually exists */
    }
  }
}

const fmt = (n) => (isNum(n) ? String(Math.round(n * 1e6) / 1e6) : "unknown");

/**
 * Prepare (never apply) a revert proposal for a loss: one needs-owner issue with the numbers. It does
 * not carry the agent label, so no agent run starts from it, and nothing is merged or reverted.
 */
async function openLossProposal({ repo, repoCfg, exp, metric, before, after, direction, deps }) {
  if (!deps.gh) return { issue: null, reason: "no_gh" };
  const marker = `<!-- claudevin:objective-loss:${exp.id} -->`;
  const better = direction === "down" ? "lower" : "higher";
  const body = [
    marker,
    "",
    `The factory merged PR #${exp.pr_number} (category: ${exp.category}) on ${exp.merged_at.slice(0, 10)} to work toward the objective, and judged it ${Math.round((Date.parse(exp.judged_at) - Date.parse(exp.merged_at)) / DAY)} days later.`,
    "",
    `- Metric: ${safeTitle(metric.name, 80)} (${better} is better)`,
    `- Before the change: ${fmt(before)}`,
    `- At the judgement: ${fmt(after)}`,
    `- Change: ${fmt(after - before)} (verdict: loss)`,
    "",
    "**Nothing has been reverted or changed.** This is a proposal for you to decide on: revert the change (open a normal revert PR), keep it, or wait for more data.",
    "",
    "Before acting, remember what this number cannot tell you: the factory cannot prove that this PR caused the change. Other changes, releases, seasons, marketing or plain noise may explain it, and with few users small movements are mostly noise.",
    "",
    "This issue was filed by the objective loop. It has no agent label on purpose: no agent run starts from it.",
  ].join("\n");
  const labels = LOSS_LABELS.filter((l) => l !== (repoCfg?.label || "claude-agent"));
  await ensureLabels(repo, labels, deps.gh);
  const args = ["api", "-X", "POST", `repos/${repo}/issues`, "-f", `title=Consider reverting #${exp.pr_number}: ${safeTitle(metric.name, 60)} moved the wrong way`, "-f", `body=${body}`];
  for (const l of labels) args.push("-f", `labels[]=${l}`);
  const issue = await ghJson(args, { gh: deps.gh });
  return { issue: Number(issue?.number) || null };
}

/**
 * Judge every running experiment whose horizon has passed, for every repo with an objective.
 * Takes a fresh metric snapshot, classifies, writes ledger `objective_outcome`, and for a loss
 * opens a needs-owner issue proposing the revert. Never throws.
 * deps: config, now, run, ledger, gh, onError(step, err, repo)
 * @param {{deps?:object}} a
 * @returns {Promise<object[]>} outcomes {repo, id, pr_number, category, delta, verdict, before, after, reason?, revert_issue?}
 */
export async function judgeExperiments({ deps = {} } = {}) {
  const outcomes = [];
  const now = nowMs(deps.now);
  const led = deps.ledger ?? ledgerLib;
  let config = deps.config;
  if (!config) return outcomes;
  for (const repo of Object.keys(config.repos || {})) {
    try {
      const repoCfg = repoConfig(config, repo);
      const o = repoCfg?.objective;
      if (!o) continue;
      const st0 = readObjectiveState(repo);
      const due = st0.experiments.filter((e) => e.status === "running" && Date.parse(e.judge_after) <= now);
      if (!due.length) continue;
      const snap = o.metric ? await snapshotMetric({ repo, repoCfg, deps }) : { value: null, reason: "no_metric" };
      const st = readObjectiveState(repo); // snapshotMetric wrote a snapshot
      for (const exp of st.experiments) {
        if (exp.status !== "running" || Date.parse(exp.judge_after) > now) continue;
        let verdict;
        let delta = null;
        let reason;
        const before = exp.metric_before;
        if (!o.metric) {
          verdict = "inconclusive";
          reason = "no_metric";
        } else if (!isNum(before)) {
          verdict = "inconclusive";
          reason = "no_baseline";
        } else if (!isNum(snap.value)) {
          if (now - Date.parse(exp.judge_after) < NO_DATA_GRACE_MS) continue; // try again next tick
          verdict = "inconclusive";
          reason = "no_data";
        } else {
          const v = verdictFor({ before, after: snap.value, direction: o.metric.direction, noise_floor: o.metric.noise_floor });
          verdict = v.verdict;
          delta = v.delta;
        }
        exp.status = verdict === "win" ? "won" : verdict === "loss" ? "lost" : "inconclusive";
        exp.judged_at = iso(now);
        exp.metric_after = isNum(snap.value) ? snap.value : null;
        exp.delta = delta;
        if (reason) exp.reason = reason;
        const out = { repo, id: exp.id, pr_number: exp.pr_number, category: exp.category, delta, verdict, before: isNum(before) ? before : null, after: exp.metric_after, ...(reason ? { reason } : {}) };
        try {
          led.appendEvent({ type: "objective_outcome", repo, id: exp.id, pr_number: exp.pr_number, category: exp.category, delta, verdict, before: out.before, after: out.after, ...(reason ? { reason } : {}) });
        } catch {
          /* best effort */
        }
        if (verdict === "loss" && !exp.revert_issue) {
          try {
            const p = await openLossProposal({ repo, repoCfg, exp, metric: o.metric, before, after: snap.value, direction: o.metric.direction, deps });
            if (p.issue) {
              exp.revert_issue = p.issue;
              out.revert_issue = p.issue;
            }
          } catch (err) {
            exp.revert_issue_error = String(err?.message || err).slice(0, 160);
            deps.onError?.("objective", err, repo);
          }
        }
        outcomes.push(out);
      }
      writeObjectiveState(repo, st);
    } catch (err) {
      deps.onError?.("objective", err, repo);
    }
  }
  return outcomes;
}

// -------------------------------------------------------------------- progress

function categoryTally(experiments) {
  const t = {};
  for (const e of experiments) {
    if (e.status === "running") continue;
    const row = (t[e.category] ||= { won: 0, lost: 0, inconclusive: 0 });
    row[e.status === "won" ? "won" : e.status === "lost" ? "lost" : "inconclusive"] += 1;
  }
  return t;
}

/** Share of benchmark features that this repo covers, from the last feature-parity run. */
function parityLine(repo) {
  const st = readJson(inFactory("feature-parity", `${repoSlug(repo)}.json`), null);
  const rows = Array.isArray(st?.matrix) ? st.matrix.filter((r) => r && r.benchmark === true) : [];
  if (!rows.length) return null;
  const have = rows.filter((r) => r.ours === "yes").length;
  const partial = rows.filter((r) => r.ours === "partial").length;
  return `Feature parity: ${have} of ${rows.length} benchmark features covered${partial ? `, ${partial} partly` : ""} (${Math.round((have / rows.length) * 100)}%), checked ${String(st.matrix_at || st.last_run_at || "").slice(0, 10) || "unknown"}`;
}

/**
 * Human readable progress for the digest: one block per repo with an objective. Sync.
 * @param {{deps?:object}} a
 * @returns {string} empty when no repo has an objective
 */
export function objectiveProgress({ deps = {} } = {}) {
  const config = deps.config;
  if (!config) return "";
  const blocks = [];
  for (const repo of Object.keys(config.repos || {})) {
    const repoCfg = repoConfig(config, repo);
    const o = repoCfg?.objective;
    if (!o) continue;
    let st;
    try {
      st = readObjectiveState(repo);
    } catch {
      st = emptyState(repo);
    }
    const L = [`Objective for ${repo}: ${o.goal.replace(/_/g, " ")} - "${oneLine(o.statement, 200)}"`];
    const last = st.snapshots.length ? st.snapshots[st.snapshots.length - 1] : null;
    if (o.metric) {
      const baseline = isNum(o.metric.baseline) ? o.metric.baseline : st.snapshots.length ? st.snapshots[0].value : null;
      const bits = [`baseline ${baseline === null ? "unknown" : fmt(baseline)}`, `latest ${last ? `${fmt(last.value)} (${last.at.slice(0, 10)})` : "not measured yet"}`, `target ${isNum(o.metric.target) ? fmt(o.metric.target) : "not set"}`];
      let pct = "";
      if (isNum(baseline) && last && isNum(o.metric.target) && o.metric.target !== baseline) {
        pct = `, ${Math.round(((last.value - baseline) / (o.metric.target - baseline)) * 1000) / 10}% of the way to the target`;
      }
      L.push(`  Metric: ${safeTitle(o.metric.name, 80)} (${o.metric.direction === "down" ? "lower" : "higher"} is better): ${bits.join(", ")}${pct}`);
      if (st.last_snapshot_error) L.push(`  Last measurement problem: ${st.last_snapshot_error}`);
    }
    const count = (s) => st.experiments.filter((e) => e.status === s).length;
    L.push(`  Experiments: ${count("running")} running, ${count("won")} won, ${count("lost")} lost, ${count("inconclusive")} inconclusive`);
    const tally = categoryTally(st.experiments);
    const ranked = Object.entries(tally)
      .map(([cat, r]) => ({ cat, r, score: r.won - r.lost }))
      .sort((a, b) => b.score - a.score || a.cat.localeCompare(b.cat));
    if (ranked.length) {
      const show = (x) => `${x.cat} (${x.r.won} won, ${x.r.lost} lost, ${x.r.inconclusive} inconclusive)`;
      L.push(ranked.length === 1 ? `  Category with results: ${show(ranked[0])}` : `  Best category: ${show(ranked[0])}; worst: ${show(ranked[ranked.length - 1])}`);
    }
    const parity = o.goal === "feature_parity" ? parityLine(repo) : null;
    if (parity) L.push(`  ${parity}`);
    const open = st.experiments.filter((e) => e.revert_issue && e.status === "lost").map((e) => `#${e.revert_issue}`);
    if (open.length) L.push(`  Revert proposals waiting for you: ${open.join(", ")}`);
    blocks.push(L.join("\n"));
  }
  return blocks.join("\n\n");
}

// --------------------------------------------------------- findings and weights

/** byCategory weights from <state>/factory/weights.json ({} when absent). */
export function readCategoryWeights() {
  const w = readJson(inFactory("weights.json"), null)?.byCategory;
  const out = {};
  if (w && typeof w === "object") for (const [k, v] of Object.entries(w)) if (isNum(v) && v > 0) out[k] = v;
  return out;
}

/**
 * Tag scout findings with the objective and apply learning: severity x byCategory weight (when
 * there is one) and x0.5 for categories outside the focus list. Severity stays an integer 1..5.
 * @param {object[]} findings
 * @param {{repoCfg:object, weights?:Record<string,number>}} a
 * @returns {object[]}
 */
export function decorateFindings(findings, { repoCfg, weights } = {}) {
  const o = repoCfg?.objective;
  if (!o || !Array.isArray(findings)) return findings;
  const w = weights ?? readCategoryWeights();
  const focus = Array.isArray(o.categories) ? o.categories : [];
  return findings.map((f) => {
    let k = 1;
    if (f.category && isNum(w[f.category])) k *= w[f.category];
    if (focus.length && f.category && !focus.includes(f.category)) k *= 0.5;
    const severity = Math.max(1, Math.min(5, Math.round((Number(f.severity) || 1) * k)));
    return { ...f, severity, objective: true };
  });
}

/**
 * The feature-parity scout entry point (see factory/scouts/feature-parity.mjs).
 * @param {{repo:string, repoCfg:object, deps:object}} a
 */
export async function featureGap(a) {
  return (await import("./scouts/feature-parity.mjs")).scan(a);
}

// ------------------------------------------------------------------- loop step

/**
 * One loop step for every repo with an objective: metric snapshot (at most every 6 hours),
 * experiments for newly merged factory PRs, then judge. Errors go to onError, never thrown.
 * @param {{deps:object, events?:object[], tasks?:object[], onError?:Function}} a
 */
export async function runObjectiveTick({ deps, events = [], tasks = [], onError = () => {} }) {
  const now = nowMs(deps.now);
  const out = { repos: [] };
  const d = { ...deps, onError };
  for (const repo of Object.keys(d.config?.repos || {})) {
    const repoCfg = repoConfig(d.config, repo);
    if (!repoCfg?.objective) continue;
    const row = { repo };
    try {
      if (repoCfg.objective.metric) {
        const tried = Date.parse(readObjectiveState(repo).last_snapshot_try_at || "");
        if (Number.isNaN(tried) || now - tried >= SNAPSHOT_EVERY_MS) {
          const s = await snapshotMetric({ repo, repoCfg, deps: d });
          row.snapshot = { value: s.value, raw_ok: s.raw_ok };
        } else row.snapshot = { skipped: "throttled" };
      }
    } catch (err) {
      onError("objective", err, repo);
    }
    try {
      row.recorded = syncMergedChanges({ repo, repoCfg, deps: d, events, tasks });
    } catch (err) {
      onError("objective", err, repo);
    }
    out.repos.push(row);
  }
  try {
    out.judged = await judgeExperiments({ deps: d });
  } catch (err) {
    onError("objective", err);
  }
  return out;
}
