import test from "node:test";
import assert from "node:assert/strict";
import { markDeployed } from "./pr-deploy.mjs";

function fakeGithub(pulls) {
  const calls = [];
  return {
    calls,
    listPulls: async (repo, { state }) => pulls.filter((p) => p.state === state),
    listClosedLabelledPulls: async (repo, label, { keep = () => true } = {}) => pulls.filter((p) => p.state === "closed" && (p.labels || []).some((l) => l.name === label) && keep(p)),
    getPull: async (repo, n) => {
      calls.push(`get ${n}`);
      const p = pulls.find((x) => x.number === n);
      if (!p) throw new Error("HTTP 404");
      return p;
    },
    ensureLabel: async (repo, { name }) => void calls.push(`ensure ${name}`),
    addLabel: async (repo, n, l) => void calls.push(`add ${n} ${l}`),
    removeLabel: async (repo, n, l) => void calls.push(`remove ${n} ${l}`),
  };
}
const pr = (number, merged_at, labels, state = "closed") => ({ number, state, merged_at, labels: labels.map((name) => ({ name })), head: { sha: "s" + number } });

test("markDeployed moves every merged PR carrying cv:merged to cv:deployed, and nothing else", async () => {
  const gh = fakeGithub([
    pr(1, "2026-12-10T10:00:00Z", ["cv:merged"]),
    pr(2, "2026-12-11T10:00:00Z", ["cv:merged", "bug"]),
    pr(3, "2026-12-12T10:00:00Z", ["cv:deployed"]),
    pr(4, null, ["cv:merged"]), // closed without merging: a stray label, not a merge
    pr(5, "2026-12-12T11:00:00Z", []),
    pr(6, null, ["cv:merged"], "open"),
  ]);
  const events = [];
  const r = await markDeployed({ repo: "acme/widgets" }, { github: gh, appendEvent: (e) => events.push(e) });
  assert.deepEqual({ marked: r.marked, left: r.left }, { marked: [1, 2], left: [] });
  assert.deepEqual(r.prs.map((p) => p.number), [1, 2], "the moved PRs are returned for the deploy-check list");
  assert.deepEqual(gh.calls, ["ensure cv:deployed", "add 1 cv:deployed", "remove 1 cv:merged", "add 2 cv:deployed", "remove 2 cv:merged"]);
  assert.deepEqual(events.map((e) => [e.pr_number, e.to]), [[1, "deployed"], [2, "deployed"]]);
});

test("markDeployed --through stops at that PR's merge time; an unknown or unmerged PR is an error; nothing waiting writes nothing", async () => {
  const pulls = [pr(1, "2026-12-10T10:00:00Z", ["cv:merged"]), pr(2, "2026-12-11T10:00:00Z", ["cv:merged"]), pr(3, "2026-12-12T10:00:00Z", ["cv:merged"]), pr(4, null, [])];
  const gh = fakeGithub(pulls);
  const t = await markDeployed({ repo: "acme/widgets", through: 2 }, { github: gh });
  assert.deepEqual({ marked: t.marked, left: t.left }, { marked: [1, 2], left: [3] });
  await assert.rejects(markDeployed({ repo: "acme/widgets", through: 99 }, { github: gh }), /not a merged pull request/);
  await assert.rejects(markDeployed({ repo: "acme/widgets", through: 4 }, { github: gh }), /not a merged pull request/);
  const none = fakeGithub([pr(1, "2026-12-10T10:00:00Z", ["cv:deployed"])]);
  assert.deepEqual(await markDeployed({ repo: "acme/widgets" }, { github: none }), { marked: [], left: [], prs: [] });
  assert.deepEqual(none.calls, []);
});

test("markDeployed reads only the PRs labelled cv:merged; a --through PR outside that list is fetched by number", async () => {
  const pulls = [pr(1, "2026-12-10T10:00:00Z", ["cv:merged"]), pr(2, "2026-12-11T10:00:00Z", ["cv:deployed"]), pr(3, "2026-12-12T10:00:00Z", ["cv:merged"])];
  const gh = fakeGithub(pulls);
  gh.listPulls = async () => {
    throw new Error("the whole closed history must not be listed");
  };
  const r = await markDeployed({ repo: "acme/widgets", through: 2 }, { github: gh });
  assert.deepEqual({ marked: r.marked, left: r.left }, { marked: [1], left: [3] });
  assert.ok(gh.calls.includes("get 2"));
});
