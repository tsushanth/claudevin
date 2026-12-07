import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { useTempState } from "../test/helpers.mjs";
import { generateWiki, truncateMarkdown, unfence, WIKI_MAX_BYTES } from "./wiki.mjs";
import { readWiki, repoKnowledgeDir } from "./store.mjs";
import { readEvents } from "../lib/ledger.mjs";

const REPO = "acme/widgets";
const task = { id: "t_w", kind: "wiki", repo: REPO };

function withState(fn) {
  return async () => {
    const st = useTempState();
    try {
      await fn();
    } finally {
      st.cleanup();
    }
  };
}

function fakeWorktree() {
  const state = { cleaned: 0 };
  return {
    state,
    makeWorktree: async () => ({ dir: "/nonexistent/fake-worktree", cleanup: async () => { state.cleaned += 1; } }),
  };
}

test("truncateMarkdown leaves small docs alone and cuts big ones at a heading", () => {
  assert.equal(truncateMarkdown("# a\n\nbody\n"), "# a\n\nbody\n");
  const section = (n) => `## Section ${n}\n\n${"line of text\n".repeat(300)}\n`;
  const big = `# Title\n\n${section(1)}${section(2)}${section(3)}${section(4)}`;
  assert.ok(Buffer.byteLength(big) > WIKI_MAX_BYTES);
  const cut = truncateMarkdown(big);
  assert.ok(Buffer.byteLength(cut) <= WIKI_MAX_BYTES);
  assert.ok(cut.trimEnd().endsWith("line of text"), "ends at the end of a section");
  assert.ok(!/## Section \d\s*$/.test(cut), "no dangling heading");
});

test("truncateMarkdown is byte-aware for multibyte text", () => {
  const doc = `# t\n\n${"\u00e9".repeat(20000)}`;
  const cut = truncateMarkdown(doc, 1000);
  assert.ok(Buffer.byteLength(cut) <= 1000);
  assert.ok(!cut.includes("\uFFFD"));
});

test("unfence strips a wrapping code fence only", () => {
  assert.equal(unfence("```markdown\n# a\ntext\n```"), "# a\ntext");
  assert.equal(unfence("# a\n```js\nx\n```\nmore"), "# a\n```js\nx\n```\nmore");
});

test("generateWiki writes wiki.md atomically, truncated, logs the event, cleans up", withState(async () => {
  const wt = fakeWorktree();
  let seen;
  const big = `# widgets\n\n${Array.from({ length: 6 }, (_, i) => `## Part ${i}\n\n${"fact about the repo\n".repeat(200)}`).join("\n")}`;
  const res = await generateWiki(task, {
    ...wt,
    runClaude: async (opts) => {
      seen = opts;
      return { ok: true, text: big, costUsd: 0.1, turns: 9 };
    },
  });
  assert.equal(res.outcome, "wiki_updated");
  assert.equal(seen.cwd, "/nonexistent/fake-worktree");
  assert.deepEqual(seen.allowedTools, ["Read", "Glob", "Grep"]);
  assert.equal(wt.state.cleaned, 1);
  const wiki = readWiki(REPO);
  assert.ok(Buffer.byteLength(wiki) <= WIKI_MAX_BYTES + 1);
  assert.ok(wiki.startsWith("# widgets"));
  const dir = repoKnowledgeDir(REPO);
  assert.deepEqual(fs.readdirSync(dir).filter((n) => n.endsWith(".tmp")), []);
  assert.ok(fs.existsSync(path.join(dir, "wiki.md")));
  assert.equal(readEvents({ type: "wiki_updated" }).length, 1);
  assert.ok(!res.notes.includes(path.sep + "Users" + path.sep));
}));

test("generateWiki refuses output with secrets and does not overwrite the old wiki", withState(async () => {
  const wt = fakeWorktree();
  const ok = await generateWiki(task, { ...wt, runClaude: async () => ({ ok: true, text: `# widgets\n\n${"good text. ".repeat(30)}` }) });
  assert.equal(ok.outcome, "wiki_updated");
  const before = readWiki(REPO);
  const bad = await generateWiki(task, {
    ...wt,
    runClaude: async () => ({ ok: true, text: `# widgets\n\n${"filler text. ".repeat(30)}\nGH token ghp_${"c".repeat(36)}\n` }),
  });
  assert.equal(bad.outcome, "rejected");
  assert.equal(readWiki(REPO), before);
  assert.equal(wt.state.cleaned, 2);
}));

test("generateWiki handles quota and failures without writing", withState(async () => {
  const wt = fakeWorktree();
  let paused = 0;
  const q = await generateWiki(task, { ...wt, runClaude: async () => ({ ok: false, quota: true, text: "" }), setQuotaPause: (h) => { paused = h; } });
  assert.equal(q.outcome, "failed");
  assert.ok(paused > 0);
  const f = await generateWiki(task, { ...wt, runClaude: async () => ({ ok: false, text: "" }) });
  assert.equal(f.outcome, "failed");
  const e = await generateWiki(task, { ...wt, runClaude: async () => ({ ok: true, text: "tiny" }) });
  assert.equal(e.outcome, "failed");
  assert.equal(readWiki(REPO), null);
  const none = await generateWiki(task, { runClaude: async () => ({ ok: true, text: "x" }) });
  assert.equal(none.outcome, "failed");
}));
