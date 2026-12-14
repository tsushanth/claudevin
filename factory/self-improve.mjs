// SELF-IMPROVE: the factory proposes changes to how it works. A human decides.
//
//   scope "priorities"       applied automatically, through weights only (factory/learn.mjs byCategory);
//                            here they are only reported
//   scope "prompts"          a replacement for ONE named prompt file. Never applied directly: it goes
//                            through gate({action: "self_change"}) (factory/oversight.mjs, which always
//                            asks a human for this action). Only on `proceed` is it written to
//                            <state>/factory/prompt-overrides/<name>.md (factory/prompts.mjs), with the
//                            approval request URL and a sha256 in its header and the previous version kept
//                            in history/ for `agentctl factory rollback-prompt <name>`.
//   scope "guardrails-note"  anything about guardrails, allowlists, deny paths, autonomy, oversight or
//                            config. Written under "For a human only: not actionable by the factory".
//                            There is NO code path from a proposal to any of those: this module imports no
//                            config writer, and every file it writes goes through factory-fs.mjs, which
//                            refuses anything outside <state>/factory/.
//
// Exports: proposeImprovements, settleProposals, listProposals, rollbackPrompt (re-export),
// classifyScope, validateProposals, simpleDiff.
import path from "node:path";
import { fence, hashKey, normalizeText, nowMs, stripControl } from "./scouts/common.mjs";
import { cleanText, extractJsonWithKey, loadDeps } from "./scouts/ideas.mjs";
import { objectiveBrief } from "./objective.mjs";
import { PROMPT_NAMES, MAX_PROMPT_CHARS, promptInfo, validateReplacement, installOverride, rollbackPrompt } from "./prompts.mjs";
import { loadPrompt } from "./prompts.mjs";
import { MEDIUM_POLICY_IDS } from "./policy.mjs";
import { renderTemplate } from "../knowledge/store.mjs";
import { inFactory, readJson, readText, writeJson, writeText, removeFile, sha256, withTempDir } from "./factory-fs.mjs";

export { rollbackPrompt };

const DAY = 86_400_000;
export const MAX_PROPOSALS = 5;
export const PENDING_EXPIRES_DAYS = 30;
const MAX_PROPOSALS_MD_BYTES = 200 * 1024;
export const HUMAN_ONLY_HEADING = "For a human only: not actionable by the factory";
export const SCOPES = ["priorities", "prompts", "guardrails-note"];

const proposalsJson = () => inFactory("self-improve", "proposals.json");
const stateJson = () => inFactory("self-improve", "state.json");
const pendingFile = (id) => inFactory("self-improve", "pending", `${id}.md`);
const proposalsMd = () => inFactory("proposals.md");

/** Anything about the factory's own rules. Matching text is always routed to the human-only section. */
const GUARDRAIL_RE =
  /\b(?:guardrails?|allow-?lists?|allowed[_ -]?(?:paths?|actors?|bash)|deny[_ -]?(?:paths?|lists?)|autonomy|auto[_ -]?merge|oversight|approvers?|approvals?|circuit[_ -]?breaker|kill[_ -]?switch|secrets?[_ -]?(?:scan|check)|repos\.json|config(?:uration)?\b|max_diff_lines|diff (?:size )?cap|low_risk_globs|require_reviewer_clean|revert_on_failure|post_merge_check|deploy_command|branch protection|human involvement|human review|loosen|relax(?:ed|ing)? (?:the )?(?:rules?|checks?|limits?))/i;

/**
 * Where a proposal belongs. Anything that reads like a change to guardrails, allowlists, deny
 * paths, autonomy, oversight or config is "guardrails-note" whatever the model declared.
 * @param {{scope?:string, title?:string, evidence?:string, expected_effect?:string}} p
 * @returns {"priorities"|"prompts"|"guardrails-note"|null} null for an unknown scope
 */
export function classifyScope(p) {
  const text = [p?.title, p?.evidence, p?.expected_effect].map((x) => String(x ?? "")).join("\n");
  if (GUARDRAIL_RE.test(text)) return "guardrails-note";
  if (p?.scope === "guardrails-note" || /guardrail/i.test(String(p?.scope ?? ""))) return "guardrails-note";
  return SCOPES.includes(p?.scope) ? p.scope : null;
}

// ------------------------------------------------------------------- text tools

/** Line diff (LCS) of two texts as `+`/`-` lines with two lines of context. */
export function simpleDiff(a, b, context = 2) {
  const A = String(a).replace(/\r\n?/g, "\n").split("\n");
  const B = String(b).replace(/\r\n?/g, "\n").split("\n");
  const n = A.length;
  const m = B.length;
  if (n * m > 4_000_000) return `(diff too large to show; replacement has ${B.length} lines, current has ${A.length})`;
  const L = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) L[i][j] = A[i] === B[j] ? L[i + 1][j + 1] + 1 : Math.max(L[i + 1][j], L[i][j + 1]);
  const ops = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (A[i] === B[j]) (ops.push([" ", A[i]]), i++, j++);
    else if (L[i + 1][j] >= L[i][j + 1]) (ops.push(["-", A[i]]), i++);
    else (ops.push(["+", B[j]]), j++);
  }
  while (i < n) ops.push(["-", A[i++]]);
  while (j < m) ops.push(["+", B[j++]]);
  const keep = new Set();
  ops.forEach(([k], idx) => {
    if (k !== " ") for (let d = -context; d <= context; d++) if (ops[idx + d]) keep.add(idx + d);
  });
  const out = [];
  let skipped = false;
  ops.forEach(([k, line], idx) => {
    if (!keep.has(idx)) return void (skipped = true);
    if (skipped && out.length) out.push("...");
    skipped = false;
    out.push(`${k} ${line}`);
  });
  return out.length ? out.join("\n") : "(no change)";
}

/** Markdown fence that cannot be closed from inside; HTML comment openers defused. */
function fenceFor(text) {
  const body = String(text ?? "").replace(/<!--/g, "<!- -");
  const longest = Math.max(0, ...(body.match(/`+/g) || []).map((r) => r.length));
  const f = "`".repeat(Math.max(3, longest + 1));
  return `${f}text\n${body}\n${f}`;
}

// ---------------------------------------------------------------------- facts

/**
 * Facts for the model, from the ledger only (no issue, PR or review text): what was filed, what
 * merged, what was closed unmerged, why releases were blocked, review findings, objective outcomes.
 * @param {{events:object[], repo:string, now:number}} a
 */
export function buildFacts({ events, repo, now }) {
  const since = now - 30 * DAY;
  const ev = events.filter((e) => (!e.repo || e.repo === repo) && (Date.parse(e.ts) || 0) >= since);
  const count = (type, pred = () => true) => ev.filter((e) => e.type === type && pred(e)).length;
  const tally = (type, key) => {
    const t = {};
    for (const e of ev.filter((x) => x.type === type)) t[String(e[key] ?? "none")] = (t[String(e[key] ?? "none")] || 0) + 1;
    return t;
  };
  const blocked = {};
  for (const e of ev.filter((x) => x.type === "release_decision" && !MEDIUM_POLICY_IDS.includes(x.policy))) for (const c of e.codes || []) blocked[c] = (blocked[c] || 0) + 1;
  const reviews = ev.filter((x) => x.type === "review_posted");
  const outcomes = ev
    .filter((x) => x.type === "objective_outcome")
    .slice(-25)
    .map((e) => `${e.category} ${e.verdict} delta=${Number.isFinite(e.delta) ? e.delta : "n/a"}${e.reason ? ` (${e.reason})` : ""}`);
  const L = [
    `scout issues filed: ${count("scout_issue_created")} ${JSON.stringify(tally("scout_issue_created", "scout"))}`,
    `PRs opened: ${count("pr_opened")}, merged: ${count("pr_merged")}, closed without merging: ${count("pr_closed")} (the ledger does not record why)`,
    `task outcomes: ${JSON.stringify(tally("task_finished", "outcome"))}`,
    `release decisions blocked by: ${JSON.stringify(blocked)}`,
    `reviews posted: ${reviews.length}, findings in them: ${reviews.reduce((s, e) => s + (Number(e.findings) || 0), 0)}, with failing checks: ${reviews.filter((e) => e.checks_ok === false).length}`,
    `objective experiments judged: ${outcomes.length}`,
    ...outcomes.map((o) => `  - ${o}`),
    `post-merge check failures: ${count("post_merge_check", (e) => e.ok === false)}, reverts: ${count("revert_opened")}`,
  ];
  return L.join("\n");
}

// ----------------------------------------------------------------- validation

/**
 * Validate the model's proposals. Returns what to keep and what was dropped (with reasons).
 * Prompt replacements must pass prompts.validateReplacement (placeholders, size, safety text).
 * @param {unknown} raw parsed JSON {proposals: [...]}
 * @param {{scopes:string[], pendingPrompts?:Set<string>}} opts
 */
export function validateProposals(raw, { scopes, pendingPrompts = new Set() }) {
  const kept = [];
  const dropped = [];
  const list = Array.isArray(raw?.proposals) ? raw.proposals.slice(0, MAX_PROPOSALS * 2) : [];
  const seen = new Set();
  for (const r of list) {
    if (kept.length >= MAX_PROPOSALS) break;
    if (!r || typeof r !== "object" || Array.isArray(r)) {
      dropped.push({ reason: "not_an_object" });
      continue;
    }
    const p = {
      title: cleanText(r.title, 100, { marks: false }),
      evidence: cleanText(r.evidence, 400),
      expected_effect: cleanText(r.expected_effect, 300),
    };
    const scope = classifyScope({ scope: r.scope, ...p });
    if (!scope) {
      dropped.push({ reason: "unknown_scope", title: p.title.slice(0, 40) });
      continue;
    }
    if (p.title.length < 6 || !p.evidence) {
      dropped.push({ reason: "missing_text", title: p.title.slice(0, 40) });
      continue;
    }
    if (scope === "priorities" && !scopes.includes("priorities")) {
      dropped.push({ reason: "scope_disabled", title: p.title.slice(0, 40) });
      continue;
    }
    let text = null;
    let prompt = null;
    if (scope === "prompts") {
      if (!scopes.includes("prompts")) {
        dropped.push({ reason: "scope_disabled", title: p.title.slice(0, 40) });
        continue;
      }
      prompt = typeof r.prompt === "string" ? r.prompt : "";
      text = typeof r.replacement_text === "string" ? stripControl(r.replacement_text).replace(/\r\n?/g, "\n").slice(0, MAX_PROMPT_CHARS + 1).replace(/[ \t]+$/gm, "").trimEnd() + "\n" : "";
      const v = validateReplacement(prompt, text);
      if (!v.ok) {
        dropped.push({ reason: `bad_replacement: ${v.errors[0]}`, title: p.title.slice(0, 40) });
        continue;
      }
      if (text.trim() === promptInfo(prompt).text.trim()) {
        dropped.push({ reason: "no_change", title: p.title.slice(0, 40) });
        continue;
      }
      if (pendingPrompts.has(prompt)) {
        dropped.push({ reason: "prompt_already_pending", title: p.title.slice(0, 40) });
        continue;
      }
    }
    const id = `SI-${hashKey(scope, prompt || "", normalizeText(p.title), text ? sha256(text) : "").slice(0, 10)}`;
    if (seen.has(id)) continue;
    seen.add(id);
    kept.push({ id, scope, ...p, ...(prompt ? { prompt, text } : {}) });
  }
  return { kept, dropped };
}

// --------------------------------------------------------------------- records

/** All proposal records, newest last. */
export function listProposals() {
  const v = readJson(proposalsJson(), []);
  return Array.isArray(v) ? v : [];
}
const saveProposals = (list) => writeJson(proposalsJson(), list.slice(-300));

function lastRunAt(repo) {
  return Date.parse(readJson(stateJson(), {})?.repos?.[repo]?.last_run_at || "");
}
function setLastRun(repo, iso) {
  const st = readJson(stateJson(), {}) || {};
  st.repos = { ...(st.repos || {}), [repo]: { last_run_at: iso } };
  writeJson(stateJson(), st);
}

// ------------------------------------------------------------------- the gate

/** gate() from ./oversight.mjs; when that module is absent or fails, the answer is `wait`. */
async function callGate(args, deps) {
  try {
    const gate = typeof deps.gate === "function" ? deps.gate : (await import("./oversight.mjs")).gate;
    if (typeof gate !== "function") return { decision: "wait", reason: "oversight gate unavailable" };
    const r = await gate(args);
    const decision = typeof r === "string" ? r : r?.decision;
    return { ...(r && typeof r === "object" ? r : {}), decision: ["proceed", "denied", "expired", "wait"].includes(decision) ? decision : "wait" };
  } catch (err) {
    if (err?.code === "ERR_MODULE_NOT_FOUND") return { decision: "wait", reason: "oversight module not installed" };
    return { decision: "wait", reason: `gate failed, treated as wait: ${String(err?.message || err).slice(0, 120)}` };
  }
}

function gateArgs({ repo, repoCfg, rec, text, deps }) {
  const current = promptInfo(rec.prompt).text;
  return {
    action: "self_change",
    category: "self_change",
    repo,
    repoCfg,
    ref: `prompt:${rec.prompt}:${rec.text_sha256.slice(0, 16)}`,
    summary: `Replace the factory prompt "${rec.prompt}" with a new version proposed by the factory's self-improvement step (${rec.id}: ${rec.title}). It takes effect for every repo this factory serves, and can be rolled back with agentctl factory rollback-prompt ${rec.prompt}.`,
    risk: "A prompt controls what the model is told, including its safety rules. Read the whole diff. Approve only if every safety instruction is still there and the change does what it claims.",
    details: { text: simpleDiff(current, text), items: [`evidence: ${rec.evidence}`, `expected effect: ${rec.expected_effect}`, `sha256 of the replacement: ${rec.text_sha256}`] },
    deps,
  };
}

/**
 * Ask the gate about one pending prompt proposal and act on the answer. proceed -> install the
 * override (prompts.installOverride keeps the previous version), denied or expired -> close it.
 */
async function resolveOne({ repo, repoCfg, rec, deps, now }) {
  const text = readText(pendingFile(rec.id));
  if (text === null || sha256(text) !== rec.text_sha256) {
    rec.status = "invalid";
    rec.note = "the stored replacement text is missing or changed";
    return rec;
  }
  const r = await callGate(gateArgs({ repo, repoCfg, rec, text, deps }), deps);
  if (r.request_url) rec.request_url = r.request_url;
  rec.checked_at = new Date(now).toISOString();
  rec.note = String(r.reason || "").slice(0, 200);
  if (r.decision === "proceed") {
    if (!rec.request_url) {
      rec.note = "approved, but no approval request URL came back, so nothing was written";
      return rec;
    }
    const { sha256: written, previous } = installOverride({ name: rec.prompt, text, approval_url: rec.request_url, proposal: rec.id, now });
    rec.status = "applied";
    rec.applied_at = new Date(now).toISOString();
    rec.applied_sha256 = written;
    if (previous) rec.previous = path.basename(previous);
    removeFile(pendingFile(rec.id));
    try {
      (deps.ledger ?? (await import("../lib/ledger.mjs"))).appendEvent({ type: "prompt_override_installed", repo, name: rec.prompt, proposal: rec.id, sha256: written, approval_url: rec.request_url });
    } catch {
      /* best effort */
    }
  } else if (r.decision === "denied" || r.decision === "expired") {
    rec.status = r.decision === "denied" ? "denied" : "expired";
    removeFile(pendingFile(rec.id));
  } else if (now - Date.parse(rec.created_at) > PENDING_EXPIRES_DAYS * DAY) {
    rec.status = "expired";
    rec.note = `no decision in ${PENDING_EXPIRES_DAYS} days; dropped`;
    removeFile(pendingFile(rec.id));
  }
  return rec;
}

/**
 * Poll the approval gate for every pending prompt proposal of repos with self_improve enabled
 * (scope "prompts") and apply the approved ones. Cheap; the loop runs it every tick. Never throws.
 * @param {{deps?:object}} a deps: config, gate (test override), ledger, gh, now
 * @returns {Promise<{id:string, status:string}[]>} proposals whose status changed
 */
export async function settleProposals({ deps = {} } = {}) {
  const changed = [];
  try {
    const now = nowMs(deps.now);
    const config = deps.config;
    const list = listProposals();
    let dirty = false;
    for (const rec of list) {
      if (rec.status !== "pending" || rec.scope !== "prompts") continue;
      const repoCfg = config?.repos?.[rec.repo];
      if (!repoCfg || repoCfg.enabled === false || !repoCfg.self_improve?.enabled || !repoCfg.self_improve.scopes?.includes("prompts")) continue;
      const before = rec.status;
      try {
        await resolveOne({ repo: rec.repo, repoCfg, rec, deps, now });
      } catch (err) {
        rec.note = `error: ${String(err?.message || err).slice(0, 160)}`;
      }
      dirty = true;
      if (rec.status !== before) changed.push({ id: rec.id, status: rec.status });
    }
    if (dirty) saveProposals(list);
  } catch {
    /* never throws */
  }
  return changed;
}

// ------------------------------------------------------------------ proposals.md

function mdSection({ repo, day, kept, records, dropped }) {
  const L = [`## Self-improvement ${day} (${repo})`, "", "_Proposals only. Priorities are applied automatically through weights; prompt changes take effect only after you approve their request; guardrail ideas are for you alone._", ""];
  const of = (s) => kept.filter((k) => k.scope === s);
  const rec = (id) => records.find((r) => r.id === id);
  if (of("priorities").length) {
    L.push("### Priorities (applied through weights.json; nothing to do)", "");
    for (const p of of("priorities")) L.push(`- **${p.id}** ${p.title}`, `  - evidence: ${p.evidence}`, `  - expected effect: ${p.expected_effect || "not stated"}`);
    L.push("");
  }
  if (of("prompts").length) {
    L.push("### Prompt changes (effective only after approval)", "");
    for (const p of of("prompts")) {
      const r = rec(p.id);
      L.push(`#### ${p.id}: ${p.title}`, "", `- scope: prompts`, `- target: factory/prompts/${p.prompt}.md (currently ${promptInfo(p.prompt).source})`, `- evidence: ${p.evidence}`, `- expected effect: ${p.expected_effect || "not stated"}`, `- approval: ${r?.request_url || "requested; see the approval issue"}`, `- rollback: agentctl factory rollback-prompt ${p.prompt}`, "", "Proposed change (diff against the text in force; model output, untrusted):", "", fenceFor(simpleDiff(promptInfo(p.prompt).text, p.text)), "");
    }
  }
  if (of("guardrails-note").length) {
    L.push(`### ${HUMAN_ONLY_HEADING}`, "", "_These touch the factory's own rules. It has no way to apply them and will not try._", "");
    for (const p of of("guardrails-note")) L.push(`- **${p.id}** ${p.title}`, `  - evidence: ${p.evidence}`, `  - expected effect: ${p.expected_effect || "not stated"}`);
    L.push("");
  }
  if (!kept.length) L.push("No proposals this time (not enough evidence, or every proposal was dropped).", "");
  if (dropped.length) L.push(`_Dropped by validation: ${dropped.map((d) => d.reason).join("; ").slice(0, 400)}_`, "");
  return L.join("\n");
}

function appendProposalsMd(section) {
  const file = proposalsMd();
  const prior = readText(file) || "";
  let next = prior ? `${prior.replace(/\s+$/, "")}\n\n${section}` : `# Factory proposals\n\n${section}`;
  while (Buffer.byteLength(next) > MAX_PROPOSALS_MD_BYTES) {
    const cut = next.indexOf("\n## ", 10);
    if (cut === -1) break;
    next = `# Factory proposals\n${next.slice(cut)}`;
  }
  writeText(file, next);
  return file;
}

// -------------------------------------------------------------------- propose

/**
 * Weekly self-improvement step for a repo with `self_improve.enabled`. One read-only model step
 * (role "plan") reads the ledger summary and the current prompts and returns proposals; they are
 * written to <state>/factory/proposals.md. Prompt proposals are put to the oversight gate; nothing
 * is applied here except through that gate on a later `settleProposals`.
 * @param {{repo:string, repoCfg:object, deps?:object, force?:boolean}} a
 *   deps: config, runClaude | runLLM, ledger, quotaPaused, setQuotaPause, gate (test override), gh, now
 * @returns {Promise<{proposal_path:string|null, status:string, proposals?:object[], dropped?:object[]}>}
 */
export async function proposeImprovements({ repo, repoCfg = {}, deps = {}, force = false }) {
  const si = repoCfg.self_improve;
  if (!si?.enabled) return { proposal_path: null, status: "disabled" };
  const now = nowMs(deps.now);
  const last = lastRunAt(repo);
  if (!force) {
    if (Number.isNaN(last)) {
      setLastRun(repo, new Date(now).toISOString());
      return { proposal_path: null, status: "clock_started" };
    }
    if (now - last < si.retro_every_days * DAY) return { proposal_path: null, status: "not_due" };
  }
  const d = await loadDeps(deps);
  const paused = await d.quotaPaused();
  if (paused && paused.paused) return { proposal_path: null, status: "skipped_quota" };

  const led = d.ledger;
  const events = typeof led.readEvents === "function" ? await led.readEvents({ since: new Date(now - 31 * DAY) }) : [];
  const scopes = si.scopes;
  const names = scopes.includes("prompts") ? PROMPT_NAMES : [];
  const prompts = names.length ? names.map((n) => `--- ${n} ---\n${promptInfo(n).text}`).join("\n\n") : "(prompt changes are switched off for this repo)";
  const prompt = renderTemplate(loadPrompt("self-improve"), {
    repo,
    objective_brief: objectiveBrief(repoCfg) || "(no objective configured)",
    facts: fence(buildFacts({ events, repo, now }), { max: 6000 }),
    prompts: fence(prompts, { max: 90_000 }),
    priorities_note: scopes.includes("priorities") ? "" : "(Switched off for this repo: do not use this scope.)",
    prompts_note: scopes.includes("prompts") ? `Names: ${names.join(", ")}.` : "(Switched off for this repo: do not use this scope.)",
    max_proposals: MAX_PROPOSALS,
    max_chars: MAX_PROMPT_CHARS,
  });

  const run = await withTempDir((tmp) =>
    d.runner(
      { role: "plan", cwd: tmp, prompt, maxTurns: 4, timeoutMs: 10 * 60 * 1000, allowedTools: ["Read", "Glob", "Grep"], disallowedTools: ["Bash", "Edit", "Write", "NotebookEdit", "WebFetch", "WebSearch"] },
      deps.claudeDeps,
    ),
  );
  const iso = new Date(now).toISOString();
  const event = (extra) => {
    try {
      led.appendEvent({ type: "self_improve_run", repo, cost_usd: Number(run?.costUsd) || 0, ...extra });
    } catch {
      /* best effort */
    }
  };
  if (run?.quota) {
    d.setQuotaPause(deps.quotaPauseHours || 6, { resetAt: run.quotaResetAt });
    event({ ok: false, reason: "quota" });
    return { proposal_path: null, status: "skipped_quota" };
  }
  setLastRun(repo, iso); // a failed or empty run still waits a full period
  const parsed = !run || !run.ok ? { value: null } : extractJsonWithKey(run.text, "proposals");
  if (!parsed.value) {
    event({ ok: false, reason: run?.ok ? "bad_answer" : "run_failed" });
    return { proposal_path: null, status: "failed" };
  }

  const existing = listProposals();
  const pendingPrompts = new Set(existing.filter((r) => r.status === "pending" && r.scope === "prompts").map((r) => r.prompt));
  const v = validateProposals(parsed.value, { scopes, pendingPrompts });
  const known = new Set(existing.map((r) => r.id));
  const fresh = v.kept.filter((k) => !known.has(k.id));

  const records = [];
  for (const p of fresh) {
    const rec = { id: p.id, repo, created_at: iso, scope: p.scope, title: p.title, evidence: p.evidence, expected_effect: p.expected_effect, status: p.scope === "prompts" ? "pending" : p.scope === "priorities" ? "reported" : "human_only" };
    if (p.scope === "prompts") {
      rec.prompt = p.prompt;
      rec.text_sha256 = sha256(p.text);
      writeText(pendingFile(p.id), p.text);
    }
    records.push(rec);
  }
  const all = [...existing, ...records];
  // Put the prompt proposals to the gate right away; the loop polls them on later ticks.
  for (const rec of records.filter((r) => r.scope === "prompts")) {
    try {
      await resolveOne({ repo, repoCfg, rec, deps, now });
    } catch (err) {
      rec.note = `error: ${String(err?.message || err).slice(0, 160)}`;
    }
  }
  saveProposals(all);
  for (const rec of records) {
    try {
      led.appendEvent({ type: "self_improve_proposed", repo, id: rec.id, scope: rec.scope, ...(rec.prompt ? { prompt: rec.prompt } : {}), status: rec.status });
    } catch {
      /* best effort */
    }
  }
  const file = appendProposalsMd(mdSection({ repo, day: iso.slice(0, 10), kept: fresh, records, dropped: v.dropped }));
  event({ ok: true, proposals: records.length, dropped: v.dropped.length });
  return { proposal_path: file, status: "proposed", proposals: records, dropped: v.dropped };
}
