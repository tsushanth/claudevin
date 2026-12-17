// GitHub Actions jobs that never ran because of the account's billing (owner decision 2026-12-17).
//
// While the account's Actions billing is broken, every workflow job "fails" without running: the check run has
// conclusion failure, one annotation "The job was not started because recent account payments have failed or your
// spending limit needs to be increased", and its job has no steps. That is not a test result. A local runner on the
// mini (`local-ci`) runs the same workflow steps and reports them as a commit status with context `local-ci`.
//
// markBillingBlocked() flags such check runs (`billing_blocked: true`). factory/policy.mjs normalizeChecks() then lets
// the local-ci status stand in for them: local-ci success -> the billing run is dropped, pending -> pending,
// failure/error -> failure, no local-ci status -> failure. Every other check run is unchanged. The fix loop and the
// CI scout never treat a billing-only failure as work (its `billing` flag on the normalized check).

export const LOCAL_CI_CONTEXT = "local-ci";
export const BILLING_BLOCKED_RE = /recent account payments have failed|spending limit needs to be increased/i;

// A completed check run never changes, so the answer is cached per repo and check run id for the process lifetime.
const cache = new Map();
export function clearBillingCache() {
  cache.clear();
}

function isCandidate(run) {
  if (!run || run.status !== "completed" || run.conclusion !== "failure") return false;
  if (run.app && run.app.slug && run.app.slug !== "github-actions") return false;
  const n = Number(run.output?.annotations_count);
  return Number.isFinite(n) ? n > 0 : true; // unknown count: ask
}

/**
 * Is this failed check run a GitHub Actions job that was not started because of billing? Both must hold: an
 * annotation with the billing message, and the job (same id as the check run) has zero steps. Any read error -> false
 * (the run stays a failure).
 * @param {string} repo owner/name
 * @param {object} run a check run from `commits/{sha}/check-runs`
 * @param {(path:string)=>Promise<any>} getJson GET of a REST path, parsed
 */
export async function isBillingBlocked(repo, run, getJson) {
  if (!isCandidate(run) || run.id === undefined || run.id === null) return false;
  const key = `${repo}#${run.id}`;
  if (cache.has(key)) return cache.get(key);
  let answer = false;
  try {
    const anns = await getJson(`repos/${repo}/check-runs/${run.id}/annotations?per_page=50`);
    const list = (Array.isArray(anns) ? anns : [anns]).flat().filter(Boolean);
    if (list.some((a) => BILLING_BLOCKED_RE.test(String(a.message || "")))) {
      const job = await getJson(`repos/${repo}/actions/jobs/${run.id}`);
      answer = Boolean(job) && Array.isArray(job.steps) && job.steps.length === 0;
    }
  } catch {
    return false; // not cached: a read error may clear next time
  }
  cache.set(key, answer);
  return answer;
}

/** Flags billing-blocked runs in place (`billing_blocked: true`) and returns the same array. */
export async function markBillingBlocked(repo, runs, getJson) {
  for (const run of Array.isArray(runs) ? runs : []) {
    if (await isBillingBlocked(repo, run, getJson)) run.billing_blocked = true;
  }
  return runs;
}

/** GET helper for code that holds a `ghJson(args, deps)` function. */
export const ghGetter = (ghJson, deps) => (p) => ghJson(["api", "-X", "GET", p], deps);
