// Record a deploy on merged PRs (docs/LIFECYCLE.md): cv:merged becomes cv:deployed. This RECORDS that a person or a
// deploy job shipped the default branch; it deploys nothing itself.
import * as realGithub from "./github.mjs";
import { tagFor, TAG_STYLE } from "./pr-state.mjs";

/**
 * Move every closed, merged PR of `repo` that carries cv:merged to cv:deployed.
 * @param {{repo:string, through?:number|null}} input `through`: only PRs merged up to and including this PR's merge
 *   time (for a deploy of an older commit). Omit for everything merged so far.
 * @param {{github?:object, gh?:Function, appendEvent?:Function}} [deps]
 * @returns {Promise<{marked:number[], left:number[], prs:object[]}>} PR numbers moved, cv:merged PRs left alone (merged later
 *   than `through`), and the moved PRs as listed (labels as before the move), for the deploy-check list
 */
export async function markDeployed({ repo, through = null }, deps = {}) {
  const github = deps.github || realGithub;
  const ghDeps = deps.gh ? { gh: deps.gh } : {};
  const closed = await github.listPulls(repo, { state: "closed" }, ghDeps);
  const has = (pr, name) => (pr.labels || []).some((l) => String(l?.name ?? l).toLowerCase() === name);
  const waiting = (closed || []).filter((pr) => pr.merged_at && has(pr, tagFor("merged")));
  let cutoff = Infinity;
  if (through !== null && through !== undefined) {
    const ref = (closed || []).find((pr) => pr.number === Number(through));
    if (!ref || !ref.merged_at) throw new Error(`PR #${through} is not a merged pull request of ${repo}`);
    cutoff = Date.parse(ref.merged_at);
  }
  const marked = [];
  const left = [];
  const prs = [];
  let ensured = false;
  for (const pr of waiting.sort((a, b) => Date.parse(a.merged_at) - Date.parse(b.merged_at))) {
    if (Date.parse(pr.merged_at) > cutoff) {
      left.push(pr.number);
      continue;
    }
    if (!ensured) {
      await github.ensureLabel(repo, { name: tagFor("deployed"), ...TAG_STYLE.deployed }, ghDeps);
      ensured = true;
    }
    await github.addLabel(repo, pr.number, tagFor("deployed"), ghDeps);
    await github.removeLabel(repo, pr.number, tagFor("merged"), ghDeps);
    marked.push(pr.number);
    prs.push(pr);
    deps.appendEvent?.({ type: "pr_tag_set", repo, pr_number: pr.number, head_sha: pr.head?.sha || null, from: [tagFor("merged")], to: "deployed", reason: "recorded as deployed" });
  }
  return { marked, left, prs };
}
