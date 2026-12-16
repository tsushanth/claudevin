# PR lifecycle tags

Every open agent PR carries exactly one `cv:<state>` label. The label says which worker acts next, so a person or a
worker can list PRs by state with a plain label filter.

This page describes what exists today: the tags, the tag keeper, the capability label, the handoff of a failed test
to the fix worker, and the tags of merged PRs.

## The tags

| Label | Who acts next | The PR is here when |
| --- | --- | --- |
| `cv:needs-review` | the reviewer | no harness review by an allowed actor exists for the head commit (a new PR, or a new push) |
| `cv:needs-fix` | the fix worker (the author agent) | the review for the head commit has Blocker or Major findings a model can act on, a CI check failed, the PR conflicts with the default branch, or a verification record for the head commit says `fail` |
| `cv:needs-test` | a test worker | the review for the head commit is clean and no verification record exists for the head commit |
| `cv:testing` | a test worker, in progress | a test worker set it as its claim. The tag keeper keeps it while the PR would otherwise be `cv:needs-test` |
| `cv:ready-to-merge` | the merge gate | a verification record by an allowed actor says `pass` for the head commit and nothing above applies |
| `cv:needs-owner` | a person | the PR carries `hold`, `do-not-merge` or `needs-owner`; or something needs fixing and the fix attempts are used up or the fix loop is off for the repo; or the test passed but the merge gate leaves the change to a person (high risk, dependencies, a restricted area, the factory itself), or still counts a review finding the test does not answer. An owner decision answers it (see "Owner decisions") |

Findings that only say "this could not be built or tested" do not send a PR to the fix worker: a model cannot settle
them, a test can. Such a PR goes to `cv:needs-test`.

## The label routes, the record decides

A label can be added by anyone with write access, and it stays on a PR after a new commit is pushed. So nothing merges
on a label. The merge gate (`docs/AUTONOMY.md`) does not read these labels at all: it reads the review and the
verification record for the exact head commit, written by an allowed actor. A `cv:ready-to-merge` label that someone
added by hand merges nothing, and the tag keeper replaces it on its next pass.

## The tag keeper

Part of the router poll (`router/poll.mjs`, `pollPrTags`). Enable it per repo:

```json
"pr_tags": { "enabled": true }
```

It is off by default because it writes labels to the repo. On each poll, for every open PR on an agent branch whose
author is in `allowed_actors` and whose head is in the same repo, it derives the state from facts about the head commit
(`derivePrState` in `lib/pr-state.mjs`, a pure function) and makes the PR carry exactly that one `cv:` label: a missing
label is added, extra ones are removed, a stale one is replaced. Other labels are left alone.

- It only labels. It never enqueues work, merges, marks a PR ready or approves.
- It keeps running while the daily run cap is reached or the quota is paused: labels cost no model run, and test workers
  and the merge gate go on working then.
- A PR is read again when its head commit or `updated_at` changed, and otherwise every 6 hours, to catch what does not
  touch the PR: a CI run that finished, or a conflict that appeared because the default branch moved.
- A PR whose facts cannot be read on this poll (GitHub has not computed mergeability yet, the checks are unreadable)
  keeps its label and is tried again on the next poll (`pr_tags_deferred` in the skipped list).
- At most 40 PRs are relabelled per poll over all repos, so a first run over many open PRs spreads over a few polls
  (`pr_tags_deferred`, `why: write_cap`). A label is created in a repo the first time it is needed there.
- Every change is written to the ledger as `pr_tag_set` with `from`, `to`, `reason` and the head sha.

State is kept in `router.json` under `pr_tags` per repo.

## Capability labels

A test needs a machine that can run it. Name what a repo's tests need:

```json
"pr_tags": { "enabled": true, "test_capability": "android-phone" }
```

While a PR of that repo is `cv:needs-test` or `cv:testing` it also carries `cap:android-phone`, and the tag keeper
removes that label when the PR leaves those states. A test worker lists the open PRs carrying `cv:needs-test` and a
`cap:` label it can serve, so a phone test never lands on a machine without a phone, and a machine becomes useful by
running a worker that declares what it has.

## What a test worker does

A test worker is any scheduled job on a machine with the capability. claudevin does not run it. Per PR it should:

1. Claim: replace `cv:needs-test` with `cv:testing`. The tag keeper keeps that label while the PR still waits for a test.
2. Build and run the head commit.
3. Post a verification record for the exact commit it tested (`bin/verify-record.mjs`, see `docs/AUTONOMY.md`).
4. Move the label: `cv:ready-to-merge` after a pass, `cv:needs-fix` after a fail. If it could not test at all (no
   device, no disk, a timeout, a default branch that does not build either), post no record and put `cv:needs-test`
   back.

The tag keeper corrects the label on its next pass if the worker did not move it, since the record is what counts.

## A failed test goes to the fix worker

With `test_failures` in the fix loop's actions (it is by default) and `pr_tags` on, a `fail` record for the head commit
makes the router enqueue one follow-up task for the author agent. The task quotes the test machine's report inside a
fence. The fix is a new commit, so the PR goes back to `cv:needs-review` and then to `cv:needs-test`, and is tested
again. The attempts count against `review_autofix.max_attempts_per_pr`, and a failed test may use one more
(`extra_attempts_for_test_failures`, default 1); when they are used up the PR goes to
`cv:needs-owner`.

## Owner decisions

A PR in `cv:needs-owner` waits for the owner. The owner answers with `agentctl decide` (run where `gh` is signed in as a
login in the repo's `allowed_actors`, e.g. the Mac mini):

```
agentctl decide <owner/repo> <pr> approve|retry|close [--note "<text>"] [--dry]
```

It posts a decision comment (first line `<!-- claudevin:owner-decision action=approve|retry|close -->`, then "Owner
approved via the decision page on <date>. <note>" or the like), and prints one JSON line. `--dry` reads and prints what
it would do, writing nothing. Running it again with the same action and note posts nothing new. Repos not in the config
are refused. The newest decision by an allowed login counts; it is not bound to a commit.

- `approve`: takes `hold`, `needs-owner` and `cv:needs-owner` off. On a repo at `auto_merge_verified` (the only level
  whose merge gate honours it) the tag keeper then no longer sends the PR to the owner for a restricted area, high risk or review findings the test does not settle (a change to the factory itself
  still goes to the owner). Findings left when the fix attempts are used up are accepted. A PR with findings and
  attempts left still goes to `cv:needs-fix`; once a test passes it is `cv:ready-to-merge`, and the merge gate waives
  what the owner accepted but still needs the passing record, CI and the rest ([AUTONOMY.md](AUTONOMY.md#owner-approval)).
- `retry`: takes the same labels off and grants 2 more fix attempts, beyond whatever the PR had used when the keeper
  first saw the decision (and at least beyond `max_attempts_per_pr` plus the test-failure extra). The keeper records the
  grant in router state (`autofix.grants`, ledger `owner_retry_granted`) and clears the fix loop's memory of that PR, so
  a conflicting, failing or findings PR goes back to `cv:needs-fix` and the fix loop works it again. The keeper and the
  fix loop count the same budget. A second retry needs a new decision (pass a different `--note`).
- `close`: comments "Closed by owner decision. <note>", closes the PR and deletes its branch when it is a `claude/`
  branch of the same repo. A PR already closed gets no second comment.

## Merged and deployed

A closed PR keeps a record of where it ended:

| Label | Meaning |
| --- | --- |
| `cv:merged` | merged, and not recorded as deployed yet. Set by the router on its next poll, whoever merged (the harness or a person) |
| `cv:deployed` | merged, and someone recorded a deploy that includes it |

A merged PR loses its open-state label and its `cap:` label. A PR closed without merging loses every `cv:` label.
So "what is merged but not shipped" is the label filter `cv:merged`.

The harness never deploys a medium-risk change (`docs/AUTONOMY.md`). After you ship the default branch, record it:

```
agentctl deployed <owner/repo>                 every PR merged so far
agentctl deployed <owner/repo> --through 41    PRs merged up to and including #41, for a deploy of an older commit
```

The command only moves labels from `cv:merged` to `cv:deployed` and writes `pr_tag_set` ledger events. It deploys nothing.
