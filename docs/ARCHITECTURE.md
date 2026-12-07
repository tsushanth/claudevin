# Architecture

claude-swe-agent is a set of small ESM modules that communicate through files. There is no server and no database. The binding interface between modules is `docs/CONTRACTS.md`.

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
   |  state dir (SWE_AGENT_STATE)                  |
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
