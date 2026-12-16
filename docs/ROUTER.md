# Router

The router turns trusted GitHub events into queue tasks. It runs once every 5 minutes (`agentctl poll`, scheduled by launchd or a systemd timer) and talks to GitHub through `gh api` (REST only).

Code: `router/poll.mjs` (`pollOnce(deps)`), `router/schedules.mjs`, `router/install-launchd.mjs`.

## What it watches

For every enabled repo in `config/repos.json`:

| Event | Task kind | Dedupe key |
|-------|-----------|------------|
| Open issue with the repo `label`, applied by an allowed actor, written by an allowed author | `issue` | `issue:<repo>#<n>:<updated_at>` |
| Issue or PR comment from an allowed actor containing `@claude` | `comment` | `comment:<repo>#<comment id>` |
| Open PR on a `reviewer.branch_prefixes` branch, not yet reviewed at its head sha | `review` | `review:<repo>#<pr>:<head sha>` |
| PR on those branches merged since the last poll | `lesson` (plus ledger `pr_merged`) | `lesson:<repo>#<pr>` |
| PR on those branches closed without merging | ledger `pr_closed` only | n/a |
| Open agent PR conflicting with the default branch (`review_autofix`, on by default) | `comment` with `spec.merge_default` | `autoconflict:<repo>#<pr>:<base sha>` |
| Open agent PR whose latest claudevin review is for the head sha and has Blocker or Major findings, or whose CI failed on the head (`review_autofix`, on by default) | `comment` | `autofix:<repo>#<pr>:<head sha>` |
| `wiki.cron` is `weekly`, once per ISO week | `wiki` | `wiki:<repo>:<YYYY-Www>` |
| Entry in the repo's `schedules`, once per UTC day (`daily`) or ISO week (`weekly`) | `issue` with `source.type: "schedule"` | `schedule:<repo>:<name>:<YYYY-MM-DD or YYYY-Www>` |

Scheduled task title and body come only from the owner's config file. They share `max_runs_per_day` and the quota pause with all other work; a deferred schedule is retried on the next poll in the same period.

Comments on an agent PR (head branch with a configured prefix, same repo) become `comment` tasks with `source.type: "pr"` and `spec.continue_branch` set to the PR branch, so the worker continues on that branch instead of starting a new one. `@claude` comments on a PR that is not an agent PR are skipped (`not_agent_pr`).

## Security rules

Only content authored by a login in the repo's `allowed_actors` (case-insensitive) is ever used.

- Labeled issues: the router reads the issue events and checks who applied the label. If the latest `labeled` event for the label is by someone not allowed, the issue is skipped with `actor_not_allowed`. If the issue author is not allowed, it is skipped with `issue_author_not_allowed`, because the title and body are untrusted text.
- Comments: the comment author must be allowed and the body must contain the token `@claude` (case-insensitive, word boundary, so `@claude-bot` and `me@claude.com` do not count). A comment from an allowed actor on a stranger's issue uses only the comment text; the issue title and body are left out.
- Review and lesson tasks require the PR head to be a branch in the same repo (no fork PRs, since a fork can use any branch name) and the PR author to be allowed. This means the GitHub account that opens the agent's PRs must be listed in `allowed_actors`.
- Skip records carry logins and ids, never bodies.
- Comments and reviews that contain a marker starting with `<!-- claudevin:` are treated as the harness's own output and never trigger work. The reviewer must put `<!-- claudevin:review -->` in every review body; the router uses it to know a PR was reviewed at a given sha. Other worker comments (such as the "PR opened" note) should start with `<!-- claudevin:note -->` so they cannot loop.
- Re-labeling is handled per labeling event: the harness commenting on an issue bumps `updated_at` but does not create a new task. A new `labeled` event by an allowed actor does.

## Review auto-fix (make-mergeable loop)

On by default for every enabled repo; set `review_autofix.enabled` to `false` in a repo's entry to turn it off. With it off, a review with Major findings, a conflict or a red check only blocks the release gate
and waits for a human. With the loop on the router sends those problems back to the agent that wrote
the PR, so the PR gets itself into a mergeable state. It is a loop, bounded by caps:

1. **Conflicts** (`conflicts`). GitHub reports the PR as not mergeable with the default branch. The router enqueues
   one `comment` task with `spec.merge_default: true` and `spec.continue_branch` set to the PR branch. The worker
   merges `origin/<default branch>` into the PR branch itself (a real merge commit, never a rebase, never a force
   push), leaves any conflicts in the working tree, and the model resolves them keeping the intent of both sides,
   runs the repo's tests where they exist, and the worker pushes the merge commit (a fast-forward of the PR branch).
   The size gate (`max_diff_lines`) limits what the merge adds to the PR, not the PR's whole net change: the PR's
   changed lines before the merge are measured first and the limit is that number plus `max_diff_lines`. A PR that
   grew past `max_diff_lines` through follow-ups can therefore still be merged up to date.
   Dedupe key `autoconflict:<repo>#<pr>:<base branch sha>`: one attempt per base sha.
2. **Review findings** (`review_findings`). The LATEST claudevin review (marker `<!-- claudevin:review -->`, written
   by an allowed actor) is for the CURRENT head sha and lists Blocker or Major findings. The task title is
   `Address review findings on PR #N`; the body quotes the Major/Blocker bullets inside a fenced block (truncated,
   HTML comments removed, `@mentions` neutralised, dropped entirely if they match a secret pattern) followed by
   instructions: fix only those items, keep the PR's goal, add or adjust a test where sensible, do not widen scope.
   Findings that only say the change could not be compiled, built, run or tested (`isUnverifiableFinding` in
   `router/autofix.mjs`, for example "Nothing has been compiled or tested because the agent's Bash calls were
   blocked") are skipped: no edit can fix a limit of the review environment. Minor and Nit findings are never sent.
   Dedupe key `autofix:<repo>#<pr>:<head sha>`.
3. **Failing checks** (`failing_checks`). A CI check run or commit status on the head sha failed. This is bundled
   into the findings task for the same head sha, so one head gets one attempt. When the repo's reviewer is enabled the
   router waits for the review of the head sha first; while CI is still pending and nothing else is wrong it waits.
   The worker's own "tests failing" statement in the PR body counts only before the first fix attempt (a follow-up
   push does not rewrite the PR body); after that only live CI results count. Deterministic review check failures
   (deny-listed paths, secret scan, diff size) are not sent: the worker enforces the same gates on its own pushes, so
   it could not fix them.

After a fix is pushed the head sha changes, the normal review flow reviews it, and the loop looks again. It ends when
the PR is clean (current review has no Blocker or Major finding, no conflict, no failing check), when only
unverifiable findings are left, or when a cap is hit. At the cap the router writes the ledger events
`review_autofix_skipped` (`max_attempts_reached`) and `review_autofix_needs_human`, and posts ONE note on the PR
(`<!-- claudevin:note -->`, no mentions) so the owner hears about it once.

If the model decides a finding is wrong or two sides of a conflict truly contradict, it replies with a first line
starting `NEEDS-HUMAN:`. The worker then pushes nothing, writes `review_autofix_needs_human` to the ledger with the
reason and posts one note on the PR.

What it never does: merge, mark ready, approve, request changes, label, force-push or rebase. Merge rules stay exactly
as in [AUTONOMY.md](AUTONOMY.md); a PR the loop fixed still needs the same gates (and, at `draft_only`, a human).

Config (per repo, all keys optional; the block can be left out entirely):

```json
"review_autofix": {
  "enabled": true,
  "max_attempts_per_pr": 2,
  "extra_attempts_for_test_failures": 1,
  "max_per_day": 10,
  "only_agent_branches": true,
  "actions": ["review_findings", "conflicts", "failing_checks", "test_failures"]
}
```

| Key | Default | Meaning |
| --- | --- | --- |
| `enabled` | `true` | `false` turns the loop off for this repo. Nothing below does anything while it is false. |
| `max_attempts_per_pr` | `2` | Fix tasks ever enqueued for one PR, all actions together (1 to 5). A conflict fix plus a findings fix uses both. |
| `extra_attempts_for_test_failures` | `1` | Attempts beyond `max_attempts_per_pr` that a failed verification record (`test_failures`) may still use, because a failed test on a real device or toolchain is new evidence after the review-driven fixes (0 to 3). |
| `max_per_day` | `10` | Fix tasks per repo per UTC day (1 to 100). Retried the next day. |
| `only_agent_branches` | `true` | Only PRs whose head branch matches `reviewer.branch_prefixes`. `false` also looks at other same-repo PRs by an allowed author, but the worker can only continue `claude/` branches, so others are skipped (`branch_not_continuable`). |
| `actions` | all three | Narrow the loop, for example `["review_findings"]`. |

To turn it off for one repo, set `"review_autofix": { "enabled": false }` in that repo's entry in `config/repos.json`;
the router re-reads the config on every poll. Fix tasks are normal `comment` tasks: they count against
`max_runs_per_day` and honour the quota pause. A PR labelled `hold`, `do-not-merge` or `needs-owner` is fixed like any
other: the loop never merges, so those labels only matter to the merge policy (AUTONOMY.md), which is unchanged.

### One-time backfill

`agentctl autofix-backfill [--repo owner/name] [--dry]` scans ALL currently open agent PRs of the enabled repos (or one
repo) and enqueues, through the same code path and dedupe keys as the poll, the follow-up tasks for PRs that already
need one: a current review with real Major/Blocker findings, a conflict with the default branch, or failing checks.
`max_attempts_per_pr` still applies; `max_per_day` is ignored for this run (and the run does not count against it);
the global `max_runs_per_day` and the quota pause still apply, and PRs deferred by them are retried by the normal poll.
It prints one line per PR (`enqueued`, `would_enqueue`, `skipped` with the reason, `deferred`, `clean`) and a summary.
`--dry` shows what would be enqueued and changes nothing. Running it twice enqueues nothing the second time (a fix
queued or running for the PR, the dedupe keys and the loop's own seen-list all stop a repeat). Do not run it at the
same moment as `agentctl poll`, which also writes `router.json`.

Safety: the review text is output about an untrusted diff, so it is quoted, never trusted as owner instructions. A
review only counts when its author is in `allowed_actors` (anyone can paste the marker into a review comment). The
PR must be in the same repo, by an allowed author. A fix task runs with the same sandbox, deny paths, diff cap and
secret scan as any other task; for a merge task the gates judge the PR's net change against the default branch.

Ledger events: `review_autofix_enqueued` (with `action`, `task_id`, `attempt`), `review_autofix_skipped` (with
`reason`: `only_unverifiable_findings`, `max_attempts_reached`, `max_per_day_reached`,
`branch_not_continuable`, `secret_in_findings`; there is no hold-label skip), `review_autofix_needs_human`.

### Device verification hook (extension point)

```json
"device_verify": { "enabled": false, "command": "./scripts/verify-on-phone.sh" }
```

When `review_autofix.enabled` and `device_verify.enabled` are both true, a PR that the loop finds clean for a head
sha gets one ledger event `device_verify_requested` (`pr_number`, `head_sha`, `branch`, `command`). The router never
runs `command`: the machine that has the phone (the laptop, not a host without adb) is expected to read the ledger and
run it. Nothing consumes the event yet. A repo on `auto_merge_verified` can close the loop: after the run, that machine
posts a verification record with `bin/verify-record.mjs` and the release policy merges on it (see
[AUTONOMY.md](AUTONOMY.md#the-verified-rung-auto_merge_verified)).

## Limits

Before every enqueue the router checks, in order:

1. `quotaPaused()`: skip with `quota_pause`.
2. `max_runs_per_day`: tasks started today plus tasks currently queued; if at or over the cap, skip with `daily_cap`. `review` and `lesson` tasks are not counted, started or queued.

Items skipped for these two reasons are not marked as handled, so the next poll retries them (the `since` watermark is also held back). The daemon applies the same cap again when it claims work.

Priorities (higher is claimed first): comment 7, issue 5, review 4, schedule 3, lesson 2, wiki 1.

## PR state tags

With `pr_tags.enabled` on a repo, each poll also makes every open agent PR carry exactly one `cv:<state>` label, derived from the review, verification records, checks and fix attempts for the head commit. With `pr_tags.test_capability` set, a PR waiting for a test also carries `cap:<capability>`. It only labels. See [LIFECYCLE.md](LIFECYCLE.md). Skip reasons: `pr_tags_deferred` (facts not readable yet, or the per-poll write cap), `pr_tags_error`.

The fix loop's `test_failures` action depends on it: when the tag keeper has seen a verification record that says `fail` for the head commit, the loop enqueues one follow-up task (dedupe `autofix:<repo>#<pr>:<head sha>:test`) whose text quotes the test machine's report inside a fence. It counts against the same `max_attempts_per_pr` and `max_per_day` as the other actions. Without `pr_tags` on the repo the action does nothing.

## State

`<stateDir>/router.json` (default `~/.claudevin/router.json`), written atomically (temp file then rename). Per repo: `since` watermark, comment watermark, handled comment ids, handled issue labeling events and update stamps, last wiki ISO week, last period per schedule name, seen merged and closed PR numbers, lessons enqueued, reviewed head sha per PR, and (review auto-fix) attempts per PR, today's count, and the head and base shas already handled. Lists are capped at 500 entries. Delete the file to start fresh; the first poll then looks back 24 hours for comments and 7 days for merged or closed PRs, and picks up every currently labeled open issue.

## Skip reasons

`actor_not_allowed`, `issue_author_not_allowed`, `no_label_event`, `not_agent_pr`, `fork_pr`, `target_closed`, `bad_issue_url`, `quota_pause`, `daily_cap`, `duplicate`, `error` (a gh call failed for one repo; the others still run).

## Scheduling

macOS:

```
node router/install-launchd.mjs --print       # show both plists
node router/install-launchd.mjs --install     # write ~/Library/LaunchAgents and load them
node router/install-launchd.mjs --uninstall
```

Options: `--repo-dir`, `--node`, `--state-dir`. Two jobs are created: `com.claudevin.router` (every 300 s) and `com.claudevin.worker` (RunAtLoad, KeepAlive, ThrottleInterval 30). The plists set `PATH` to the directory of the node binary plus common Homebrew and system directories, and contain no secrets. `gh` and `claude` must already be logged in as the same user; launchd agents can use the login keychain only while that user is logged in.

Linux: see `docs/systemd/` for a user service (worker) and timer (router poll).

## Testing

`node --test router/*.test.mjs`. The tests run the real `lib/` modules against a temp state directory with only the `gh` process faked.
