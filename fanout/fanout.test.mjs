import { test } from "node:test";
import assert from "node:assert/strict";
import { planFanout, fanOut, gather, postSummary, tick, summaryBody, MAX_SUBTASKS } from "./fanout.mjs";

function fakes(initial = []) {
  const tasks = new Map(initial.map((t) => [t.id, t]));
  const events = [];
  const comments = [];
  let n = 0;
  const queue = {
    enqueue(p) {
      if ([...tasks.values()].some((t) => t.dedupe_key === p.dedupe_key)) return null;
      const t = { id: `t_${++n}`, status: "queued", result: null, ...p };
      tasks.set(t.id, t);
      return t;
    },
    list({ status, kind, repo } = {}) {
      return [...tasks.values()].filter((t) => (!status || t.status === status) && (!kind || t.kind === kind) && (!repo || t.repo === repo));
    },
    get: (id) => tasks.get(id) ?? null,
    finish(id, status, result) {
      Object.assign(tasks.get(id), { status, result });
    },
  };
  const ledger = {
    appendEvent: (e) => events.push(e),
    readEvents: ({ type, repo } = {}) => events.filter((e) => (!type || e.type === type) && (!repo || e.repo === repo)),
  };
  const github = { commentIssue: async (repo, number, body) => comments.push({ repo, number, body }) };
  return { deps: { queue, ledger, github }, tasks, events, comments };
}

const parentTask = (body, extra = {}) => ({
  id: "t_parent",
  kind: "issue",
  repo: "your-org/your-repo",
  status: "running",
  priority: 5,
  source: { type: "issue", number: 7, url: "https://github.com/your-org/your-repo/issues/7", actor: "someone" },
  spec: { title: "Big change", body },
  ...extra,
});

test("planFanout reads unchecked items under a Subtasks heading", () => {
  const body = "Intro\n\n## Subtasks\n- [ ] add parser\n- [x] already done\n- [ ] add tests\n\n## Notes\n- [ ] not a subtask\n";
  const plan = planFanout(parentTask(body));
  assert.deepEqual(plan.map((p) => p.text), ["add parser", "add tests"]);
  assert.deepEqual(plan.map((p) => p.index), [0, 1]);
});

test("planFanout caps at 6 and returns nothing without heading or label", () => {
  const items = Array.from({ length: 9 }, (_, i) => `- [ ] item ${i}`).join("\n");
  assert.equal(planFanout(parentTask(`### Subtasks\n${items}`)).length, MAX_SUBTASKS);
  assert.deepEqual(planFanout(parentTask(items)), []);
});

test("planFanout uses the claude-fanout label when there is no heading", () => {
  const t = parentTask("- [ ] one\n- [ ] two", { spec: { title: "x", body: "- [ ] one\n- [ ] two", labels: ["claude-fanout"] } });
  assert.equal(planFanout(t).length, 2);
});

test("planFanout ignores checklists inside code fences and non-checklist bullets", () => {
  const body = "## Subtasks\n```\n- [ ] in fence\n```\n- plain bullet\n- [ ] real\n";
  assert.deepEqual(planFanout(parentTask(body)).map((p) => p.text), ["real"]);
});

test("fanOut enqueues children with parent_id and dedupe keys", async () => {
  const f = fakes([parentTask("## Subtasks\n- [ ] first thing\n- [ ] second thing")]);
  const parent = f.tasks.get("t_parent");
  const result = await fanOut(parent, { ...f.deps, finishParent: true });
  assert.equal(result.outcome, "fanned_out");
  const kids = f.deps.queue.list({ kind: "child" });
  assert.equal(kids.length, 2);
  assert.deepEqual(kids.map((k) => k.dedupe_key), ["child:t_parent:0", "child:t_parent:1"]);
  assert.ok(kids.every((k) => k.parent_id === "t_parent" && k.repo === parent.repo && k.source.number === 7));
  assert.equal(parent.status, "done");
  assert.equal(parent.result.outcome, "fanned_out");
  // Re-running does not duplicate children.
  const again = await fanOut(parent, f.deps);
  assert.equal(f.deps.queue.list({ kind: "child" }).length, 2);
  assert.match(again.notes, /already queued/);
});

test("fanOut with nothing to plan does not enqueue", async () => {
  const f = fakes([parentTask("no list here")]);
  const result = await fanOut(f.tasks.get("t_parent"), f.deps);
  assert.equal(result.outcome, "no_change");
  assert.equal(f.deps.queue.list({ kind: "child" }).length, 0);
});

test("gather counts done, failed and pending and collects PR urls", async () => {
  const f = fakes([
    parentTask("x"),
    { id: "c1", kind: "child", parent_id: "t_parent", status: "done", dedupe_key: "child:t_parent:0", spec: { title: "a" }, result: { outcome: "pr_opened", pr_url: "https://github.com/your-org/your-repo/pull/1" } },
    { id: "c2", kind: "child", parent_id: "t_parent", status: "done", dedupe_key: "child:t_parent:1", spec: { title: "b" }, result: { outcome: "rejected" } },
    { id: "c3", kind: "child", parent_id: "t_parent", status: "running", dedupe_key: "child:t_parent:2", spec: { title: "c" }, result: null },
    { id: "c4", kind: "child", parent_id: "other", status: "queued", dedupe_key: "child:other:0", spec: { title: "z" } },
  ]);
  const g = await gather("t_parent", f.deps);
  assert.deepEqual([g.total, g.done, g.failed, g.pending, g.finished], [3, 1, 1, 1, false]);
  assert.deepEqual(g.prUrls, ["https://github.com/your-org/your-repo/pull/1"]);
});

function finishedFamily() {
  return fakes([
    parentTask("x"),
    { id: "c1", kind: "child", parent_id: "t_parent", status: "done", dedupe_key: "child:t_parent:0", spec: { title: "a" }, result: { outcome: "pr_opened", pr_url: "https://github.com/your-org/your-repo/pull/1" } },
    { id: "c2", kind: "child", parent_id: "t_parent", status: "done", dedupe_key: "child:t_parent:1", spec: { title: "b" }, result: { outcome: "no_change" } },
  ]);
}

test("postSummary comments once and is idempotent via the ledger", async () => {
  const f = finishedFamily();
  const parent = f.tasks.get("t_parent");
  const first = await postSummary(parent, f.deps);
  assert.equal(first.posted, true);
  assert.equal(f.comments.length, 1);
  assert.equal(f.comments[0].number, 7);
  assert.match(f.comments[0].body, /pull\/1/);
  assert.equal(f.events.filter((e) => e.type === "fanout_summary").length, 1);
  const second = await postSummary(parent, f.deps);
  assert.equal(second.posted, false);
  assert.equal(second.reason, "already_posted");
  assert.equal(f.comments.length, 1);
});

test("postSummary waits while any child is pending", async () => {
  const f = finishedFamily();
  f.tasks.get("c2").status = "queued";
  const r = await postSummary(f.tasks.get("t_parent"), f.deps);
  assert.deepEqual([r.posted, r.reason], [false, "pending"]);
  assert.equal(f.comments.length, 0);
});

test("postSummary does not record the event when the comment fails", async () => {
  const f = finishedFamily();
  f.deps.github.commentIssue = async () => {
    throw new Error("boom");
  };
  await assert.rejects(postSummary(f.tasks.get("t_parent"), f.deps), /boom/);
  assert.equal(f.events.length, 0);
});

test("tick posts for finished parents, skips summarised and unfinished ones", async () => {
  const f = finishedFamily();
  const out = await tick(f.deps);
  assert.deepEqual(out.posted, ["t_parent"]);
  const out2 = await tick(f.deps);
  assert.deepEqual(out2.posted, []);
  assert.equal(f.comments.length, 1);
});

test("summaryBody is plain ASCII text and lists outcomes", async () => {
  const f = finishedFamily();
  const g = await gather("t_parent", f.deps);
  const body = summaryBody(f.tasks.get("t_parent"), g);
  assert.match(body, /1\. a: pr_opened/);
  assert.match(body, /2\. b: no_change/);
  assert.ok(/^[\x20-\x7e\n]*$/.test(body));
});

test("works against the real queue and ledger in a temp state dir", async () => {
  const { useTempState } = await import("../test/helpers.mjs");
  const queue = await import("../lib/queue.mjs");
  const ledger = await import("../lib/ledger.mjs");
  const st = useTempState();
  try {
    const comments = [];
    const github = { commentIssue: async (repo, n, body) => comments.push({ repo, n, body }) };
    const parent = queue.enqueue({
      kind: "issue",
      repo: "your-org/your-repo",
      dedupe_key: "issue:your-org/your-repo#7:x",
      source: { type: "issue", number: 7, actor: "someone" },
      spec: { title: "Big", body: "## Subtasks\n- [ ] one\n- [ ] two" },
    });
    const claimed = queue.claimNext();
    assert.equal(claimed.id, parent.id);
    const res = await fanOut(parent, { github, finishParent: true });
    assert.equal(res.outcome, "fanned_out");
    assert.equal(queue.get(parent.id).status, "done");
    const kids = queue.list({ kind: "child" });
    assert.equal(kids.length, 2);
    assert.equal((await postSummary(parent, { github })).reason, "pending");
    for (const k of kids) {
      queue.claimNext();
      queue.finish(k.id, "done", { outcome: "pr_opened", pr_url: `https://github.com/your-org/your-repo/pull/${k.id.length}` });
    }
    assert.equal((await tick({ github })).posted.length, 1);
    assert.equal((await tick({ github })).posted.length, 0);
    assert.equal(comments.length, 1);
    assert.equal(ledger.readEvents({ type: "fanout_summary" }).length, 1);
  } finally {
    st.cleanup();
  }
});
