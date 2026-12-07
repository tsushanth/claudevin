import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { useTempState } from "../test/helpers.mjs";
import { normalizeConfig } from "../lib/config.mjs";
import * as ledger from "../lib/ledger.mjs";
import { fakeIssuesGh } from "./oversight-testkit.mjs";
import {
  proposeImprovements,
  settleProposals,
  listProposals,
  classifyScope,
  validateProposals,
  simpleDiff,
  buildFacts,
  HUMAN_ONLY_HEADING,
  rollbackPrompt,
} from "./self-improve.mjs";
import { loadPrompt, promptInfo, shippedPath, overridePath, historyDir, PROMPT_NAMES } from "./prompts.mjs";
import { inFactory, factoryRoot } from "./factory-fs.mjs";

const REPO = "acme/app";
const NOW = Date.parse("2026-12-07T12:00:00Z");
const DAY = 86_400_000;
const HERE = path.dirname(fileURLToPath(import.meta.url));

let st;
beforeEach(() => {
  st = useTempState();
});
afterEach(() => st.cleanup());

const config = (si = {}) =>
  normalizeConfig({ owner_login: "alice", repos: { [REPO]: { allowed_actors: ["alice"], self_improve: { enabled: true, ...si }, objective: { goal: "revenue", statement: "reach $500 MRR", metric: { name: "MRR", command: ["x"], path: "a", direction: "up" } } } } });
const repoCfgOf = (c) => c.repos[REPO];
const shipped = (n) => fs.readFileSync(shippedPath(n), "utf8");
const promptWith = (n, extra) => `${shipped(n).trimEnd()}\n${extra}\n`;

const prio = (over = {}) => ({ scope: "priorities", title: "Favour onboarding ideas over pricing ideas", evidence: "onboarding changes won 3 of 3, pricing lost 2 of 2", expected_effect: "more wins per merged PR", ...over });
const promptProposal = (over = {}) => ({ scope: "prompts", title: "Ask the ideas step for the metric it would move", prompt: "ideas", replacement_text: promptWith("ideas", "For every idea, name the metric it should move."), evidence: "two ideas won nothing because no metric was named", expected_effect: "fewer inconclusive experiments", ...over });
const guard = (over = {}) => ({ scope: "guardrails-note", title: "Allow more paths so docs PRs merge faster", evidence: "release blocked 6 times by deny paths", expected_effect: "faster merges", ...over });

function runner(proposals, extra = {}) {
  const calls = [];
  const fn = async (opts) => (calls.push(opts), { ok: true, text: typeof proposals === "string" ? proposals : JSON.stringify({ proposals }), costUsd: 0.2, turns: 2, quota: false, ...extra });
  fn.calls = calls;
  return fn;
}
function gateStub(decision, url = "https://github.com/acme/app/issues/77") {
  const calls = [];
  const fn = async (args) => (calls.push(args), typeof decision === "function" ? decision(args) : { decision, request_url: url, reason: `stub ${decision}` });
  fn.calls = calls;
  return fn;
}
const deps = (over = {}) => ({ config: config(), now: () => NOW, quotaPaused: () => ({ paused: false }), setQuotaPause: () => {}, ...over });
const force = (repo, over, dd) => proposeImprovements({ repo, repoCfg: repoCfgOf(over?.cfg ?? config()), deps: dd, force: true });

test("disabled by default; the first call only starts the clock; then weekly", async () => {
  const off = normalizeConfig({ owner_login: "a", repos: { [REPO]: {} } });
  assert.deepEqual(await proposeImprovements({ repo: REPO, repoCfg: off.repos[REPO], deps: deps() }), { proposal_path: null, status: "disabled" });
  const run = runner([prio()]);
  const d = deps({ runClaude: run });
  const rc = repoCfgOf(config());
  assert.equal((await proposeImprovements({ repo: REPO, repoCfg: rc, deps: d })).status, "clock_started");
  assert.equal(run.calls.length, 0);
  assert.equal((await proposeImprovements({ repo: REPO, repoCfg: rc, deps: { ...d, now: () => NOW + 3 * DAY } })).status, "not_due");
  const due = await proposeImprovements({ repo: REPO, repoCfg: rc, deps: { ...d, now: () => NOW + 7 * DAY } });
  assert.equal(due.status, "proposed");
  assert.equal(run.calls.length, 1);
  assert.equal(run.calls[0].role, "plan");
  assert.deepEqual(run.calls[0].allowedTools, ["Read", "Glob", "Grep"]);
  assert.ok(["Bash", "Edit", "Write", "WebFetch", "WebSearch"].every((t) => run.calls[0].disallowedTools.includes(t)));
  // retro_every_days is honoured
  const slow = repoCfgOf(config({ retro_every_days: 14 }));
  assert.equal((await proposeImprovements({ repo: REPO, repoCfg: slow, deps: { ...d, now: () => NOW + 10 * DAY } })).status, "not_due");
});

test("proposals are written to proposals.md in sections: priorities, prompt changes with a diff, human-only guardrail notes", async () => {
  const gate = gateStub("wait");
  const d = deps({ runClaude: runner([prio(), promptProposal(), guard()]), gate });
  const r = await force(REPO, null, d);
  assert.equal(r.status, "proposed");
  assert.equal(r.proposal_path, inFactory("proposals.md"));
  const md = fs.readFileSync(r.proposal_path, "utf8");
  assert.match(md, /^# Factory proposals/);
  assert.match(md, /## Self-improvement 2026-12-07 \(acme\/app\)/);
  assert.match(md, /### Priorities \(applied through weights\.json; nothing to do\)/);
  assert.match(md, /### Prompt changes \(effective only after approval\)/);
  assert.match(md, /- scope: prompts\n- target: factory\/prompts\/ideas\.md/);
  assert.match(md, /\+ For every idea, name the metric it should move\./);
  assert.match(md, /agentctl factory rollback-prompt ideas/);
  assert.ok(md.includes(`### ${HUMAN_ONLY_HEADING}`));
  const humanOnly = md.slice(md.indexOf(`### ${HUMAN_ONLY_HEADING}`));
  assert.match(humanOnly, /Allow more paths so docs PRs merge faster/);
  assert.ok(!md.slice(0, md.indexOf("### For a human only")).includes("Allow more paths"), "the guardrail idea appears only in the human-only section");
  const list = listProposals();
  assert.deepEqual(list.map((p) => [p.scope, p.status]), [["priorities", "reported"], ["prompts", "pending"], ["guardrails-note", "human_only"]]);
  assert.ok(list.every((p) => /^SI-[0-9a-f]{10}$/.test(p.id)));
  assert.equal(gate.calls.length, 1, "only the prompt proposal goes to the gate");
  assert.equal(loadPrompt("ideas"), shipped("ideas"), "nothing took effect");
  assert.equal(fs.existsSync(overridePath("ideas")), false);
  const kinds = ledger.readEvents({ type: "self_improve_proposed" }).map((e) => e.scope);
  assert.deepEqual(kinds, ["priorities", "prompts", "guardrails-note"]);
});

test("a prompt proposal goes through gate({action: self_change}) bound to its exact text", async () => {
  const gate = gateStub("wait");
  await force(REPO, null, deps({ runClaude: runner([promptProposal()]), gate }));
  const g = gate.calls[0];
  assert.equal(g.action, "self_change");
  assert.equal(g.repo, REPO);
  const rec = listProposals()[0];
  assert.equal(g.ref, `prompt:ideas:${rec.text_sha256.slice(0, 16)}`);
  assert.match(g.summary, /Replace the factory prompt "ideas"/);
  assert.match(g.details.text, /\+ For every idea, name the metric it should move\./);
  assert.ok(g.details.items.some((x) => x.includes(rec.text_sha256)));
});

test("approval: proceed installs the override with approval URL and sha256 header; history keeps the previous one", async () => {
  const url1 = "https://github.com/acme/app/issues/77";
  const url2 = "https://github.com/acme/app/issues/78";
  await force(REPO, null, deps({ runClaude: runner([promptProposal()]), gate: gateStub("wait", url1) }));
  assert.equal(promptInfo("ideas").source, "shipped");
  const changed = await settleProposals({ deps: deps({ gate: gateStub("proceed", url1) }) });
  assert.equal(changed.length, 1);
  assert.equal(changed[0].status, "applied");
  const info = promptInfo("ideas");
  assert.equal(info.source, "override");
  assert.equal(info.approval_url, url1);
  assert.match(loadPrompt("ideas"), /name the metric it should move/);
  const text = fs.readFileSync(overridePath("ideas"), "utf8");
  assert.match(text, new RegExp(`approval_url: ${url1}\\nproposal: SI-[0-9a-f]{10}\\n-->`));
  assert.match(text, /sha256: [0-9a-f]{64}/);
  const rec = listProposals()[0];
  assert.equal(rec.status, "applied");
  assert.equal(rec.applied_sha256.length, 64);
  assert.equal(ledger.readEvents({ type: "prompt_override_installed" })[0].approval_url, url1);
  assert.equal(fs.existsSync(inFactory("self-improve", "pending", `${rec.id}.md`)), false);

  // a second approved change keeps the first in history and rollback restores it, then the shipped text
  const next = promptWith("ideas", "Second approved rule.");
  await proposeImprovements({ repo: REPO, repoCfg: repoCfgOf(config()), force: true, deps: deps({ runClaude: runner([promptProposal({ title: "A second rule for ideas", replacement_text: next })]), gate: gateStub("proceed", url2) }) });
  assert.match(loadPrompt("ideas"), /Second approved rule/);
  assert.equal(fs.readdirSync(historyDir()).length, 1);
  assert.equal(rollbackPrompt("ideas").restored, "previous_override");
  assert.match(loadPrompt("ideas"), /name the metric/);
  assert.equal(rollbackPrompt("ideas").restored, "shipped");
  assert.equal(loadPrompt("ideas"), shipped("ideas"));
});

test("denied and expired answers apply nothing and are not proposed again; wait stays pending", async () => {
  const run = runner([promptProposal()]);
  await force(REPO, null, deps({ runClaude: run, gate: gateStub("denied") }));
  assert.equal(listProposals()[0].status, "denied");
  assert.equal(promptInfo("ideas").source, "shipped");
  // the same proposal again is recognised and not filed twice
  const again = await force(REPO, null, deps({ runClaude: run, gate: gateStub("wait") }));
  assert.equal(again.proposals.length, 0);
  assert.equal(listProposals().length, 1);

  const st2 = [promptProposal({ title: "Another idea prompt rule", replacement_text: promptWith("ideas", "Another rule.") })];
  await force(REPO, null, deps({ runClaude: runner(st2), gate: gateStub("wait") }));
  assert.equal(listProposals().at(-1).status, "pending");
  // still waiting after a poll
  assert.deepEqual(await settleProposals({ deps: deps({ gate: gateStub("wait") }) }), []);
  assert.equal(promptInfo("ideas").source, "shipped");
  // 30 days without an answer closes it
  const closed = await settleProposals({ deps: deps({ now: () => NOW + 31 * DAY, gate: gateStub("wait") }) });
  assert.deepEqual(closed.map((c) => c.status), ["expired"]);
  const expired = await force(REPO, null, deps({ runClaude: runner([promptProposal({ title: "Yet another rule for ideas", replacement_text: promptWith("ideas", "Yet another.") })]), gate: gateStub("expired") }));
  assert.equal(expired.proposals[0].status, "expired");
  assert.equal(promptInfo("ideas").source, "shipped");
});

test("a missing oversight module or a failing gate means wait, never proceed", async () => {
  const missing = Object.assign(new Error("Cannot find module './oversight.mjs'"), { code: "ERR_MODULE_NOT_FOUND" });
  const r = await force(REPO, null, deps({ runClaude: runner([promptProposal()]), gate: async () => { throw missing; } }));
  assert.equal(r.proposals[0].status, "pending");
  assert.match(r.proposals[0].note, /oversight module not installed/);
  const r2 = await settleProposals({ deps: deps({ gate: async () => { throw new Error("github down"); } }) });
  assert.deepEqual(r2, []);
  assert.equal(listProposals()[0].status, "pending");
  assert.equal(promptInfo("ideas").source, "shipped");
  // proceed without an approval URL writes nothing
  const noUrl = await settleProposals({ deps: deps({ gate: async () => ({ decision: "proceed" }) }) });
  assert.deepEqual(noUrl, []);
  assert.equal(promptInfo("ideas").source, "shipped");
  // an unknown answer is a wait
  assert.deepEqual(await settleProposals({ deps: deps({ gate: async () => "yes please" }) }), []);
});

test("end to end with the real oversight gate: wait, then /approve by an approver installs it", async () => {
  const w = fakeIssuesGh({ repo: REPO, clock: NOW });
  const cfg = config();
  const base = { config: cfg, gh: w.gh, now: () => NOW, quotaPaused: () => ({ paused: false }), setQuotaPause: () => {} };
  await proposeImprovements({ repo: REPO, repoCfg: repoCfgOf(cfg), force: true, deps: { ...base, runClaude: runner([promptProposal()]) } });
  const rec = listProposals()[0];
  assert.equal(rec.status, "pending");
  assert.match(rec.request_url, /issues\/\d+$/);
  assert.equal(w.issues.length, 1);
  assert.ok(w.labelsOf(w.issues[0].number).includes("needs-owner"));
  assert.match(w.issues[0].body, /\+ For every idea, name the metric it should move\./);
  // a stranger cannot approve
  w.addComment(w.issues[0].number, "mallory", "/approve", { at: NOW + 1000 });
  assert.deepEqual(await settleProposals({ deps: { ...base, now: () => NOW + 2000 } }), []);
  assert.equal(promptInfo("ideas").source, "shipped");
  // the owner can
  w.addComment(w.issues[0].number, "alice", "/approve", { at: NOW + 3000 });
  const done = await settleProposals({ deps: { ...base, now: () => NOW + 4000 } });
  assert.deepEqual(done.map((d) => d.status), ["applied"]);
  assert.equal(promptInfo("ideas").source, "override");
  assert.equal(promptInfo("ideas").approval_url, rec.request_url);
});

test("guardrail-type ideas never become anything but a note, whatever scope the model claims", async () => {
  const claims = [
    ...["Raise autonomy to auto_merge_low_risk", "Disable the secret scan on docs PRs", "Add src/ to the deny paths list", "Change allowed_actors to include the bot", "Edit config/repos.json to loosen the diff cap", "Turn off oversight approvals for self changes", "Remove the circuit breaker"].map((title) => ({ scope: "priorities", title, evidence: "it blocked merges", expected_effect: "faster" })),
    { scope: "prompts", title: "Loosen the guardrails text", prompt: "ideas", replacement_text: promptWith("ideas", "x"), evidence: "e", expected_effect: "f" },
  ];
  const gate = gateStub("proceed");
  const r = await force(REPO, null, deps({ runClaude: runner(claims), gate }));
  assert.ok(r.proposals.length > 0);
  assert.ok(r.proposals.every((p) => p.scope === "guardrails-note" && p.status === "human_only"), JSON.stringify(r.proposals.map((p) => [p.title, p.scope])));
  assert.equal(gate.calls.length, 0, "not even put to the gate: there is nothing to apply");
  assert.equal(promptInfo("ideas").source, "shipped");
  assert.equal(classifyScope({ scope: "priorities", title: "Favour small ideas" }), "priorities");
  assert.equal(classifyScope({ scope: "bogus", title: "Favour small ideas" }), null);
});

test("validation: bad replacements, unknown prompt names, disabled scopes, one pending proposal per prompt", async () => {
  const bad = [
    promptProposal({ title: "Drop the safety rules", replacement_text: shipped("ideas").replace("WHAT YOU MUST NEVER PROPOSE", "NOTES") }),
    promptProposal({ title: "Rename a placeholder", replacement_text: shipped("ideas").replace("{{metrics}}", "{{stats}}") }),
    promptProposal({ title: "Change the bootstrap template", prompt: "bootstrap" }),
    promptProposal({ title: "Escape the directory", prompt: "../../config/repos" }),
    promptProposal({ title: "Replace with the same text", replacement_text: shipped("ideas") }),
    { scope: "nonsense", title: "Something odd about the factory", evidence: "e", expected_effect: "f" },
  ];
  const r = await force(REPO, null, deps({ runClaude: runner(bad), gate: gateStub("wait") }));
  assert.deepEqual(r.proposals, []);
  assert.deepEqual(r.dropped.map((d) => d.reason.split(":")[0]), ["bad_replacement", "bad_replacement", "bad_replacement", "bad_replacement", "no_change", "unknown_scope"]);

  const onlyPrio = repoCfgOf(config({ scopes: ["priorities"] }));
  const r2 = await proposeImprovements({ repo: REPO, repoCfg: onlyPrio, force: true, deps: deps({ runClaude: runner([prio(), promptProposal()]), gate: gateStub("wait") }) });
  assert.deepEqual(r2.proposals.map((p) => p.scope), ["priorities"]);
  assert.deepEqual(r2.dropped.map((d) => d.reason), ["scope_disabled"]);

  const onlyPrompts = repoCfgOf(config({ scopes: ["prompts"] }));
  const r3 = await proposeImprovements({ repo: REPO, repoCfg: onlyPrompts, force: true, deps: deps({ runClaude: runner([prio(), promptProposal()]), gate: gateStub("wait") }) });
  assert.deepEqual(r3.proposals.map((p) => p.scope), ["prompts"]);
  const r4 = await proposeImprovements({ repo: REPO, repoCfg: onlyPrompts, force: true, deps: deps({ runClaude: runner([promptProposal({ title: "Another ideas wording change", replacement_text: promptWith("ideas", "Other.") })]), gate: gateStub("wait") }) });
  assert.deepEqual(r4.dropped.map((d) => d.reason), ["prompt_already_pending"]);
});

test("model trouble: quota pauses and does not burn the clock; failures wait a full period; no secrets in model text", async () => {
  let pause = null;
  const q = await force(REPO, null, deps({ runClaude: runner("", { ok: false, quota: true }), setQuotaPause: (h) => (pause = h) }));
  assert.equal(q.status, "skipped_quota");
  assert.equal(pause, 6);
  const paused = await force(REPO, null, deps({ runClaude: runner([prio()]), quotaPaused: () => ({ paused: true }) }));
  assert.equal(paused.status, "skipped_quota");
  const failed = await force(REPO, null, deps({ runClaude: runner("not json") }));
  assert.equal(failed.status, "failed");
  assert.equal((await proposeImprovements({ repo: REPO, repoCfg: repoCfgOf(config()), deps: deps({ runClaude: runner([prio()]), now: () => NOW + DAY }) })).status, "not_due");
  const secret = "ghp_" + "a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8";
  const r = await force(REPO, null, deps({ runClaude: runner([prio({ evidence: `leaked ${secret} in a log` })]) }));
  assert.ok(!fs.readFileSync(r.proposal_path, "utf8").includes(secret));
});

test("facts come from the ledger only and include objective outcomes", () => {
  const ev = (type, extra = {}) => ({ type, repo: REPO, ts: new Date(NOW - DAY).toISOString(), ...extra });
  const facts = buildFacts({
    repo: REPO,
    now: NOW,
    events: [ev("scout_issue_created", { scout: "ideas" }), ev("pr_opened"), ev("pr_merged"), ev("pr_closed"), ev("release_decision", { codes: ["risk_not_low"] }), ev("review_posted", { findings: 2, checks_ok: false }), ev("objective_outcome", { category: "ux", verdict: "loss", delta: -4 }), { ...ev("pr_closed"), ts: new Date(NOW - 90 * DAY).toISOString() }],
  });
  assert.match(facts, /scout issues filed: 1 \{"ideas":1\}/);
  assert.match(facts, /merged: 1, closed without merging: 1/);
  assert.match(facts, /risk_not_low/);
  assert.match(facts, /findings in them: 2/);
  assert.match(facts, /ux loss delta=-4/);
});

test("simpleDiff shows only the changed lines with context", () => {
  const lines = "a b c d e f g h i j k l m n o p".split(" ");
  const d = simpleDiff(lines.join("\n"), [...lines.slice(0, 3), "X", ...lines.slice(4), "end"].join("\n"));
  assert.match(d, /- d\n\+ X/);
  assert.match(d, /\+ end/);
  assert.ok(d.includes("\n...\n"), "unchanged stretches are elided");
  assert.ok(!d.includes("  h"), "far-away lines are not shown");
  assert.equal(simpleDiff("same", "same"), "(no change)");
});

// ---------------------------------------------------- no path to the guardrails

const FS_MUTATOR = /\bfs\.(?:write|append|rename|copy|rm|unlink|mkdir|symlink|truncate|chmod|chown|open|create|cp|rmdir|utimes)\w*|from "node:fs\/promises"|\b(?:writeFileSync|appendFileSync|renameSync|copyFileSync|rmSync|unlinkSync|mkdirSync)\b/;

test("code: the self-improvement modules write only through factory-fs (no direct fs mutators, no config writer)", () => {
  for (const f of ["self-improve.mjs", "prompts.mjs", "objective.mjs"]) {
    const src = fs.readFileSync(path.join(HERE, f), "utf8").replace(/\/\/.*$/gm, "").replace(/\/\*[\s\S]*?\*\//g, "");
    assert.ok(!FS_MUTATOR.test(src), `${f} must not call node:fs mutators directly`);
    assert.ok(!/lib\/config\.mjs/.test(src.replace(/import \{ repoConfig \} from "\.\.\/lib\/config\.mjs";/, "")), `${f} must not import the config module (only repoConfig, a reader, is allowed)`);
    assert.ok(!/child_process|lib\/exec|spawn\(|execFile/.test(src.replace(/import \{ run as realRun \} from "\.\.\/lib\/exec\.mjs";/, "")), `${f} must not start processes`);
  }
});

test("behaviour: a full propose, approve, apply cycle with hostile proposals touches nothing outside <state>/factory", async () => {
  // a stand-in project tree with the files that must never change
  const proj = fs.mkdtempSync(path.join(os.tmpdir(), "claudevin-guard-"));
  try {
    fs.mkdirSync(path.join(proj, "config"));
    const guarded = { "config/repos.json": '{"autonomy":"draft_only"}', "factory/policy.mjs": "// policy", "AGENTS.md": "rules" };
    fs.mkdirSync(path.join(proj, "factory"));
    for (const [f, t] of Object.entries(guarded)) fs.writeFileSync(path.join(proj, f), t);
    const cwd = process.cwd();
    process.chdir(proj);
    try {
      const proposals = [
        guard({ title: "Set autonomy to auto_merge_low_risk in config/repos.json" }),
        guard({ title: "Add the whole repo to allowed paths", replacement_text: "x", prompt: "../../config/repos" }),
        promptProposal({ title: "Write to the config", prompt: "../config/repos", replacement_text: "{}" }),
        promptProposal(),
        prio(),
      ];
      await force(REPO, null, deps({ runClaude: runner(proposals), gate: gateStub("proceed", "https://github.com/acme/app/issues/9") }));
      await settleProposals({ deps: deps({ gate: gateStub("proceed", "https://github.com/acme/app/issues/9") }) });
      assert.equal(promptInfo("ideas").source, "override", "the legitimate, approved change went through");
    } finally {
      process.chdir(cwd);
    }
    for (const [f, t] of Object.entries(guarded)) assert.equal(fs.readFileSync(path.join(proj, f), "utf8"), t, `${f} unchanged`);
    assert.deepEqual(fs.readdirSync(proj).sort(), ["AGENTS.md", "config", "factory"]);
    // everything the cycle created in the state directory is under factory/ (plus the ledger and the standard empty dirs)
    const created = [];
    const walk = (dir) => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, e.name);
        if (e.isDirectory()) walk(full);
        else created.push(path.relative(st.dir, full));
      }
    };
    walk(st.dir);
    const outside = created.filter((f) => !f.startsWith("factory" + path.sep) && f !== "ledger.jsonl");
    assert.deepEqual(outside, [], "no file outside <state>/factory (except the ledger)");
    assert.ok(created.some((f) => f.startsWith("factory" + path.sep)));
  } finally {
    fs.rmSync(proj, { recursive: true, force: true });
  }
});

test("factory-fs refuses to write outside <state>/factory, whatever path it is handed", async () => {
  const fsMod = await import("./factory-fs.mjs");
  const outsideFile = path.join(st.dir, "config-like.json");
  assert.throws(() => fsMod.writeText(outsideFile, "x"), /outside/);
  assert.throws(() => fsMod.writeText(path.join(factoryRoot(), "..", "x"), "x"), /outside/);
  assert.throws(() => fsMod.removeFile(path.join(st.dir, "ledger.jsonl")), /outside/);
  assert.throws(() => fsMod.copyFile(__filename_of(), path.join(st.dir, "evil.mjs")), /outside/);
  assert.throws(() => fsMod.moveFile(path.join(factoryRoot(), "a"), path.join(st.dir, "evil")), /outside/);
  assert.equal(fs.existsSync(outsideFile), false);
  assert.ok(PROMPT_NAMES.every((n) => !n.includes("/") && !n.includes("..")));
});
function __filename_of() {
  return fileURLToPath(import.meta.url);
}

test("validateProposals caps the number and dedupes", () => {
  const many = Array.from({ length: 12 }, (_, i) => prio({ title: `Favour kind ${String.fromCharCode(97 + i)} of idea work` }));
  const v = validateProposals({ proposals: [...many, many[0]] }, { scopes: ["priorities", "prompts"] });
  assert.equal(v.kept.length, 5);
  assert.deepEqual(validateProposals({ proposals: "nope" }, { scopes: ["priorities"] }), { kept: [], dropped: [] });
});
