# PR lifecycle tags

Every open agent PR carries exactly one `cv:<state>` label. The label says which worker acts next, so a person or a
worker can list PRs by state with a plain label filter.

This page describes what exists today (the tags and the tag keeper). Workers that pick PRs up by tag, the handoff of a
failed test to the fix worker, and the tags of merged PRs are planned and not built yet.

## The tags

| Label | Who acts next | The PR is here when |
| --- | --- | --- |
| `cv:needs-review` | the reviewer | no harness review by an allowed actor exists for the head commit (a new PR, or a new push) |
| `cv:needs-fix` | the fix worker (the author agent) | the review for the head commit has Blocker or Major findings a model can act on, a CI check failed, the PR conflicts with the default branch, or a verification record for the head commit says `fail` |
| `cv:needs-test` | a test worker | the review for the head commit is clean and no verification record exists for the head commit |
| `cv:testing` | a test worker, in progress | a test worker set it as its claim. The tag keeper keeps it while the PR would otherwise be `cv:needs-test` |
| `cv:ready-to-merge` | the merge gate | a verification record by an allowed actor says `pass` for the head commit and nothing above applies |
| `cv:needs-owner` | a person | the PR carries `hold`, `do-not-merge` or `needs-owner`; or something needs fixing and the fix attempts are used up or the fix loop is off for the repo |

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
- A PR is read again when its head commit or `updated_at` changed, and otherwise every 6 hours, to catch what does not
  touch the PR: a CI run that finished, or a conflict that appeared because the default branch moved.
- A PR whose facts cannot be read on this poll (GitHub has not computed mergeability yet, the checks are unreadable)
  keeps its label and is tried again on the next poll (`pr_tags_deferred` in the skipped list).
- At most 40 PRs are relabelled per poll over all repos, so a first run over many open PRs spreads over a few polls
  (`pr_tags_deferred`, `why: write_cap`). A label is created in a repo the first time it is needed there.
- Every change is written to the ledger as `pr_tag_set` with `from`, `to`, `reason` and the head sha.

State is kept in `router.json` under `pr_tags` per repo.
