# The factory loop

The execution layer (router, worker, reviewer, knowledge) turns one issue into one draft PR. The
factory layer decides what to work on, whether the result is good enough to ship, and what to do
differently next time.

```
 GOALS.md --> planner --> epic issue --+
 scouts (tests, CI, deps, ...) --------+--> issues labeled for the agent
                                       v
          router -> worker (draft PR) -> reviewer -> RELEASE (policy gate)
                                       v
        merge only if autonomy allows -> post-merge check -> revert PR on failure -> deploy
                                       v
        LEARN: merge rate per scout and task kind -> weights.json -> what scouts propose next
```

Files owned by the release side: `factory/policy.mjs`, `factory/release.mjs`, `factory/learn.mjs`,
`factory/loop.mjs`. Scouts (`factory/backlog.mjs`, `factory/scouts/`) and the planner
(`factory/planner.mjs`, `factory/bootstrap.mjs`) are documented in `docs/SCOUTS.md` and `docs/PLANNER.md`.

## One tick

`node factory/loop.mjs --once` (or `tick(buildTickDeps())` from code) runs, in order:

1. kill switch check (see below); a paused factory logs `factory_paused` and does nothing
2. lock (`<state>/factory/tick.lock`); a second concurrent tick is a no-op. A lock older than 2 hours or
   owned by a dead process is taken over
3. scouts: `runScouts(deps)` from `factory/backlog.mjs`
4. planner: `planGoals({repo, repoCfg, deps})` per enabled repo, at most once per `factory.tick_minutes`
5. release: `releaseTick(deps)` (the policy gate, see `docs/AUTONOMY.md`)
6. learn: `computeWeights` then `writeWeights`
7. weekly retro (the first tick only starts the clock)

The kill switch is re-checked between steps. A step that throws is logged as a `factory_error` ledger
event and the next step still runs. `tick` never throws. Scouts and planner are imported lazily, so a
missing module is reported as `skipped: module_missing` instead of failing the tick.

`node factory/loop.mjs` without `--once` repeats every `factory.tick_minutes` until SIGINT or SIGTERM.
Run it under launchd or systemd like the router; the integrator wires that (`bin/agentctl`).

## Kill switch

Either of these stops the release step, the loop and every later step in the current tick:

- the file `<state>/factory/PAUSE` exists (create it with `touch`, remove it to resume)
- the quota pause set by `agentctl pause <hours>` is active

Each stop is logged as `factory_paused` with the reason (`pause_file` or `quota_pause`).

## State files (all under `<state>/factory/`)

| File | Written by | Meaning |
| --- | --- | --- |
| `PAUSE` | the operator | kill switch |
| `breaker.json` | release | circuit breaker tripped for the repos listed; only a human deleting it re-arms |
| `tick.lock` | loop | one tick at a time |
| `loop.json` | loop | planner throttle per repo, last retro time |
| `weights.json` | learn | `{byScout, byKind, window_days, computed_at}`; scouts read `byScout` |
| `proposals.md` | learn | weekly retro text for a human; never applied automatically |
| `planner.json` | planner | planner state |

The factory never edits `config/repos.json`, its own guardrails, allowlists, deny paths or autonomy level.

## Ledger events written here

| Event | Fields (besides `ts`, `repo`) |
| --- | --- |
| `release_decision` | `pr_number, head_sha, decision` (`would_merge`, `blocked`, `mark_ready`, `merge`, `aborted_head_changed`), `mode, risk, policy, codes[], reasons[]` |
| `release_note` | `pr_number, head_sha` (one note posted per head sha) |
| `auto_merged` | `pr_number, head_sha, merge_sha, method, policy` |
| `pr_merged` | the router's fields plus `merge_sha, auto: true` (dashboards count a PR once) |
| `post_merge_check` | `pr_number, merge_sha, ok` (`null` when no check is configured), `tail` |
| `revert_opened` / `revert_failed` | `pr_number, revert_pr_number, branch` / `message` |
| `pr_reverted` | `pr_number, revert_commit` (a revert found on the default branch) |
| `deploy` | `pr_number, merge_sha, ok, code, command, on_default_branch, tail` or `skipped` |
| `breaker_tripped` | `prs[]` |
| `ideas_run` | `ok, cost_usd, turns, ideas_returned, ideas_accepted` (one per research step of the `ideas` scout; counts toward the daily run cap) |
| `factory_paused`, `factory_error`, `factory_tick`, `factory_notify`, `retro_written` | small bookkeeping events |

## Learning: the event join

`computeWeights({events, tasks, now})` looks at the last 30 days of outcomes.

- A scout filed the issue: `scout_issue_created {repo, issue_number, scout}`.
- The worker opened a PR for it: `pr_opened {repo, pr_number, task_id}`. The issue number comes from
  `pr_opened.source_number` when present, otherwise from the queue task `task_id` (`source.type ===
  "issue"`, `source.number`). The loop passes `queue.list()` as `tasks`, so the join works with today's
  worker. Adding `source_number` to the worker's `pr_opened` event would make the ledger self-contained.
- The outcome: `pr_merged` or `pr_closed {repo, pr_number}` (merged wins, duplicates count once).
- Task kind: `task_enqueued {task_id, kind}`.

Per scout and per kind: `weight = clamp(0.2 + 1.3 * mergeRate, 0.2, 1.5)` when there are at least 3
outcomes, otherwise 1. Open PRs have no outcome and are not counted.

## Retro

Once a week the loop writes a section to `<state>/factory/proposals.md`: ledger facts for the week and,
when the plan is not paused, a short model summary with proposed changes (read-only tools, facts only,
no issue or PR text). The output is scanned for secrets and stripped of HTML comments. Nothing in it is
applied automatically.

## Integrator notes

- Call `tick(buildTickDeps())` from `agentctl` (for example `agentctl factory [--once]`), and render a
  launchd or systemd unit that runs `node factory/loop.mjs`.
- The worker must put the test marker in the PR body header for auto-merge to work in repos without CI.
  See `docs/AUTONOMY.md`.
