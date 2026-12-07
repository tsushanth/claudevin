# Autonomy

Per repo, `autonomy` is one of two strings. Any other value is a config error.

| Value | Meaning |
| --- | --- |
| `draft_only` (default) | Nothing merges without a human. The factory only records decisions and posts notes. |
| `auto_merge_low_risk` | The harness merges only PRs that pass every gate in `factory/policy.mjs`. |

Everything defaults to doing nothing. A repo that never sets `autonomy` never has a PR merged,
marked ready, reverted or deployed by this code.

## What draft_only does

For each open agent PR (same repo, agent branch prefix, allowed author) `releaseTick`:

- records a `release_decision` event (`would_merge` or `blocked`, with the gate codes and reasons)
- posts at most ONE comment per head sha, starting with `<!-- claudevin:note -->`, saying what
  it would have done and why or why not. It waits until the answer is final (no review yet, checks still
  running or a recent push are "not yet", not a verdict)
- never calls `gh pr ready`, never merges, never runs a deploy command

Run in this mode first. Read the notes for a few weeks. Enable autonomy only when "would merge" matches
what you would have merged yourself.

## The gates

`mayAutoMerge` is a pure function. Every failing gate adds a reason; one failing gate blocks.

| Code | Gate |
| --- | --- |
| `autonomy_draft_only` | repo autonomy must be `auto_merge_low_risk` |
| `breaker_tripped` | circuit breaker for the repo must not be tripped |
| `fork_pr` | head branch is in the same repo as the base |
| `author_not_allowed` | PR author is in `allowed_actors` |
| `branch_prefix` | head branch starts with a `reviewer.branch_prefixes` entry and is not the default branch |
| `revert_pr` | revert PRs (`claude/revert-*`) always need a human |
| `base_branch_mismatch`, `pr_not_open`, `bad_head_sha`, `not_mergeable` | targets the default branch, open, valid sha, no conflicts |
| `hold_label` | no `hold` or `do-not-merge` label |
| `changes_requested` | no standing "changes requested" review |
| `risk_not_low` | `classifyRisk` returned `low` |
| `recently_updated`, `clock_unknown` | the PR has not changed in the last 10 minutes (lets CI start) |
| `no_review` | a harness review by an allowed actor exists (the review marker alone is not trusted) |
| `stale_review` | that review is for the CURRENT head sha |
| `review_incomplete` | the review includes a model review (a skipped model review is not clean) |
| `blocker_finding`, `major_finding` | no blocker or major findings |
| `review_checks_failed`, `tests_failed` | deterministic review checks passed; review does not say tests fail |
| `tests_marker_failed` | the worker did not record failing tests |
| `checks_unavailable`, `checks_failing`, `checks_pending` | every check on the head sha succeeded (skipped and neutral count as passing) |
| `no_tests_evidence` | with no checks at all, the worker marker `<!-- claudevin:tests=pass -->` must be present |

`require_reviewer_clean: false` relaxes only the findings gates (`review_incomplete` through
`tests_failed`). A current review by an allowed actor is still required.

### Risk

`low` needs every file (both names, for a rename) to match `release.low_risk_globs` (default: tests, docs,
markdown), no deny path, no dependency manifest, lockfile, workflow or CI file, and at most
`release.max_low_risk_lines` changed lines. `high` is any deny path, CI file, lockfile, migration,
auth or secret-like path, an incomplete file list, or more than 3x the line cap. Everything else is
`medium`. Only `low` can auto-merge. Test files are code: keep the low-risk globs tight.

### The test marker (worker)

For repos without CI the policy relies on a marker the worker writes at the top of the PR body, right
after `<!-- claudevin:pr -->` and before the first `## ` heading:
`<!-- claudevin:tests=pass -->` or `<!-- claudevin:tests=fail -->`. A marker anywhere else
(for example inside the model's summary) is ignored. Until the worker writes it, repos with no CI never
auto-merge, which is the safe failure.

## What auto_merge_low_risk does

Per repo and tick, at most one PR is handled:

1. Fetch the PR fresh and evaluate. All gates must pass for the head sha just read.
2. A draft PR is marked ready with `markReady` (the only GraphQL-backed command, `gh pr ready`, because
   GitHub has no REST call for it). The merge happens on a LATER tick against fresh data, because
   marking ready can start CI that did not run on the draft and the settle gate holds the merge until
   it has.
3. Before merging, re-read the PR; if the head sha differs from the evaluated sha, stop
   (`aborted_head_changed`).
4. Merge with REST `PUT /repos/{r}/pulls/{n}/merge` with `merge_method` and the evaluated `sha`, so GitHub
   itself rejects the merge if the head changed in between.
5. Record `auto_merged` and `pr_merged`, then run `release.post_merge_check` in a fresh worktree of the
   merge commit (scrubbed environment, 15 minute timeout per run).
6. On failure with `revert_on_failure`: push `claude/revert-<pr>-<sha>` (never the default branch) and
   open a DRAFT revert PR. Revert PRs are never auto-merged. The operator is notified.
7. Deploy: see below.

The kill switch is checked again right before marking ready and right before the merge.

## Circuit breaker

If 2 distinct auto-merged PRs merged in the last 7 days were reverted or failed their post-merge check
(`post_merge_check ok=false`, `revert_opened`, or a revert commit found on the default branch), the
repo's effective autonomy becomes `draft_only`: the file `<state>/factory/breaker.json` is written,
`breaker_tripped` is logged and `factory.notify_command` runs. Only a human deleting that file re-arms
it, and only failures after the re-arm count. An unreadable file trips every repo.

## Kill switch

Create `<state>/factory/PAUSE` or run `agentctl pause <hours>`. Release and the loop do nothing and log
`factory_paused`.

## Deploys

`release.deploy_command` is an argv array (no shell). It runs only when ALL of these hold:

- repo autonomy is `auto_merge_low_risk` and the breaker is not tripped (never in `draft_only`)
- the PR was auto-merged this tick and at least one `post_merge_check` command ran and passed
- the worktree is exactly the merge commit AND that commit is an ancestor of the remote default branch

Deployed code must live on the default branch. The harness never deploys from a branch: the deploy
runs from a detached worktree of the merge commit on the default branch, verified as above, and the
operator rule applies to anything deployed by other means too: merge to the default branch first
(through a PR), deploy from the default branch, and keep the deployed tree equal to the remote default
branch. After a deploy the `deploy` ledger event records the merge sha and the output tail (30 minute
timeout; the command gets the normal environment because deploys need credentials, so keep it to a
script you trust). Record the main sha and release id in your own deploy notes.

## Oversight (who must say yes)

Autonomy is what the policy may do; `oversight` (see [OVERSIGHT.md](OVERSIGHT.md)) is whether a person must approve
it first. With the default mode `approve_key_actions`, even a PR that passes every gate waits for an `/approve`
comment on an approval issue before it is marked ready and merged, and a deploy command waits for its own
approval. `info_only` keeps the old behaviour (act, then tell you). Changes to the factory itself and to restricted
areas always wait. Raising autonomy is a config edit by a human; no code does it.

## Never

The factory never edits `config/repos.json`, never changes its own guardrails, allowlists, deny paths or
autonomy level, never pushes to the default branch, never force-pushes, never merges a high or medium
risk PR, never merges a revert PR, and never approves a review (reviews are COMMENT only).
