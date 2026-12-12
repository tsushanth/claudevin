# Architecture

claudevin is a set of small ESM modules that communicate through files. There is no server and no database. The binding interface between modules is `docs/CONTRACTS.md`.

## System overview

Three loops run on top of the same file-based core. Work enters, becomes a draft pull request, is reviewed, and either merges under a policy or waits for a person.

```
 INTAKE                     BUILD                         REVIEW + RELEASE                 AFTER
 ------                     -----                         ----------------                 -----
 labelled issues  --+                                     claudevin:review comment
 @claude comments --+--> router/poll --> queue --> worker --> draft PR --> (model review +      --> lessons, wiki,
 scouts (tests, CI, |    (5 min)         (files)    (sandboxed  (claude/     deterministic          ledger, digest
  deps, coverage,   |                               claude -p,  branch)      checks)
  TODO, errors)   --+                                tests)                      |
 ideas / objectives |                                                            v
 (factory shards)  -+                                                  release decision (factory/policy)
                                                                         draft_only | auto_merge_low_risk |
                                                                         auto_merge_tested
                                                                          |                 |
                                                                     merge + post-merge   waits for a person
                                                                     check / revert       (held, major finding,
                                                                                           conflict, no tests)
```

Hosts. The router, the worker and four factory shards run as launchd jobs on an always-on Mac (state in `~/.claudevin*`). A second machine with a phone and the Android toolchain (a laptop) does the work the first cannot: Gradle builds, adb device tests, and interactive review sessions. `lib/resources.mjs` checks disk, memory, GitHub rate limit and the phone lock before a step runs and defers instead of failing.

### Loops

1. **Task loop (router, worker).** Intake becomes a task file; the worker runs `claude -p` in a sandboxed worktree, runs `test_commands`, pushes the branch itself and opens a draft PR. The model never holds a GitHub token and never pushes.
2. **Factory loop (shards).** Scouts and the idea generator file issues; the planner and objectives rank them; oversight and `self-improve` look at results and adjust. Per repo caps (open PRs, issues per tick) keep it from flooding a repo. See `FACTORY.md`, `OBJECTIVES.md`, `OVERSIGHT.md`.
3. **Release loop (reviewer + policy).** Every agent PR gets a review comment (`<!-- claudevin:review -->`: deterministic checks plus a model review with Major and Blocker findings, tied to the head commit). `factory/policy.mjs` turns the review, checks and repo autonomy level into a decision with reason codes. The levels are `draft_only`, `auto_merge_low_risk`, `auto_merge_tested` (medium risk, only on hard test evidence, opt-in per repo) and `auto_merge_verified` (medium risk, on a verification record posted by a machine that can build and test, opt-in per repo). See `AUTONOMY.md`.

### Make-mergeable loop (operator side)

A review that blocks a merge used to end in a human reading it. The intended loop keeps the PR moving until it is mergeable or a cap is hit:

```
 PR conflicts with default branch --> follow-up task: merge default branch in (merge commit, no force push)
 review has real Major/Blocker    --> follow-up task: fix those findings on the same branch
 failing tests / checks           --> follow-up task: fix them
 each push                        --> re-review of the new head commit
 clean + mergeable + (device test passes where an app has one)  --> merge under the repo's autonomy level
 caps reached or true contradiction --> surface once to the owner with the reason
```

Router side: a follow-up task is created from a PR comment that mentions `@claude` (already supported) or, once implemented, from claudevin's own review (`review_autofix`, on by default and switched off per repo with `enabled:false`, capped attempts per PR and per day; a `hold` label does not stop it, only the merge policy reads that). Findings that only say "could not build or test" are not sent to the model; they need a build, which only a machine with the toolchain can give. Merge policy is never changed by the loop.

Device verification is an optional step run on the machine that has the phone: build a debug variant, install it side by side (never uninstall or clear data), launch, check logcat for crashes, and look at the changed screen. It follows the phone lock protocol in `RESOURCES.md`.

### Operator console

An optional single page (a private artifact with a small database) shows every open agent PR with its review verdict, the concern behind a major finding, and one-click Yes / No / More context / Add info buttons, plus the owner's waiting items from interactive sessions. The page only writes command documents. A poller in an interactive session on the operator machine reads them every ten minutes, performs merges, closes and notes with its own credentials, writes the result back, and refreshes the PR snapshot. Nothing on the page can act by itself, and a shared (non private) page is ignored. The hourly status email is a separate launchd job on the always-on Mac.

## Process diagram (modules and state)

```
                  +------------------+
 GitHub  <------> |  gh CLI (REST)   |
                  +------------------+
                     ^            ^
                     |            |
   +-----------------+--+      +--+-------------------------------+
   | router/poll.mjs    |      | worker/run-task.mjs              |
   | (every 5 min)      |      |  worktree -> claude -p -> gates  |
   +----------+---------+      |  -> tests -> push -> draft PR    |
              |                +--------------+-------------------+
              | enqueue                       ^ claim
              v                               |
   +------------------------------------------+---+
   |  state dir (CLAUDEVIN_STATE)                  |
   |    queue/<id>.json    work/    locks/         |
   |    ledger.jsonl       knowledge/<repo>/       |
   |    quota_pause_until                          |
   +----------+----------------------+-------------+
              ^                      ^
              |                      |
   +----------+---------+   +--------+-----------+   +-----------------+
   | worker/daemon.mjs  |   | knowledge/         |   | dashboard/      |
   | runOnce loop,      |   |  reviewer, lessons,|   |  report.mjs     |
   | caps, dispatch,    |   |  wiki, store       |   |  static HTML    |
   | fanout tick        |   +--------------------+   +-----------------+
   +--------------------+
              ^
   bin/agentctl.mjs  (thin command dispatch to all of the above)
```

## Modules

- `lib/` core: `paths` (state dir layout), `config` (load and validate), `ledger` (append-only JSONL), `queue` (one JSON file per task, lock file for atomic claims, dedupe keys), `github` (REST wrappers over `gh api`), `guard` (secret scan, path and size gates, quota pause), `exec` (child processes with a scrubbed environment), `ids`.
- `router/poll.mjs` finds new work: labelled issues and `@claude` comments by allowed actors, agent PRs needing review, merged agent PRs needing a lesson, the weekly wiki job, and PR merged or closed events for the ledger. It stores its own cursor in the state dir.
- `worker/daemon.mjs` picks queued tasks, enforces `max_concurrent`, `max_runs_per_day` and the quota pause, requeues stale running tasks, and dispatches by task kind.
- `worker/run-task.mjs` runs one task end to end (see the flow in the README). `worker/claude-runner.mjs` wraps `claude -p`, and `worker/sandbox-settings.mjs` writes the Claude Code settings file.
- `knowledge/` holds the prompt templates, per-repo lessons and wiki, and the read-only PR reviewer.
- `fanout/fanout.mjs` plans a `Subtasks` checklist into child tasks, tracks them by `parent_id`, and posts one summary comment on the parent when all children have finished. The daemon calls `postSummary` whenever a child task finishes, and `tick` can be called as a periodic safety net. Fan-out only enqueues; the queue limits decide how many run at once.
- `dashboard/report.mjs` builds a report from the ledger and queue and renders a self-contained HTML page.
- `bin/agentctl.mjs` is the command line.

## Data

A task is a JSON file `queue/<id>.json` with `kind` (`issue`, `comment`, `scheduled`, `review`, `lesson`, `wiki`, `child`), a `status` (`queued`, `running`, `done`, `failed`, `skipped`), a `dedupe_key`, a `spec`, `limits` and a `result` with an `outcome`. The ledger records what happened: `task_enqueued`, `task_started`, `task_finished`, `pr_opened`, `pr_merged`, `pr_closed`, `review_posted`, `lesson_added`, `wiki_updated`, `quota_pause`, and `fanout_summary` (written once per parent after the summary comment, which makes the comment idempotent).

## Fan-out flow

```
parent issue with "## Subtasks" checklist
        |
        v
 planFanout  -> up to 6 items
        |
        v
 fanOut: enqueue child tasks (parent_id, dedupe_key child:<parent>:<n>),
         parent result outcome = fanned_out
        |
        v
 queue runs children one at a time per repo, each opens its own draft PR
        |
        v
 tick: all children finished and no fanout_summary event yet?
        -> one comment on the parent listing PR links and outcomes
        -> append fanout_summary to the ledger
```

## Design choices

- Files over a database keep the install to "clone and run" and make state easy to inspect.
- The model never gets a GitHub token and never pushes; that removes a whole class of failure.
- Every external call goes through an injectable `deps` argument, so tests need no network and no real `claude`.
