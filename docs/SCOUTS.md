# Scouts

Scouts are the factory's eyes. Each one looks at a repo, read-only, and reports
findings: small, concrete problems worth an agent run. `factory/backlog.mjs`
turns the best findings into GitHub issues carrying the agent label, and the
normal router, worker and reviewer take it from there.

Scouts never edit a repo, never push, never comment. The only writes the backlog
makes are new issues, best-effort labels and ledger events.

## Scouts

| Name | Looks at | One finding per | Severity |
| --- | --- | --- | --- |
| `failing-tests` | runs `test_commands` in a fresh worktree of the default branch | failing test command | 5 (4 if it timed out) |
| `ci-failures` | latest completed workflow runs (not PR runs) and non-Actions check runs on the default branch | failing workflow or check | 4 |
| `deps` | npm: `npm outdated --json`, `npm audit --json`; python: `pip list --outdated --format=json` | package group (scope or name family) | 1-2 for patch/minor, 4 high, 5 critical |
| `coverage-gaps` | exported functions that no test file mentions, ranked by `git log` churn (180 days) | source file, top 5 | 1-4 by churn |
| `todo-debt` | TODO/FIXME/HACK comments older than 90 days by `git blame` | file, top 5 | 1-2 |
| `error-feed` | a JSON feed of recurring errors | feed entry above a count threshold, top 5 | 1-5 by count |
| `ideas` | product metrics and competitor information, one model research step per refresh (see `docs/IDEAS.md`) | improvement idea, top `max_ideas` (default 3) | 1-5 by impact x confidence |
| `feature-parity` | the `objective.benchmark` app (store page, changelog, your snapshot command) against this repo's code, one model research step per refresh (see `docs/OBJECTIVES.md`) | missing benchmark feature, top 3 per run | 1-5 by value x confidence |

Notes on behaviour:

- `deps` files patch and minor bumps only (computed from the installed or locked
  version to npm's `wanted`, or pip's latest) plus high and critical advisories.
  Major upgrades are never proposed. The pip check lists the operator's Python
  environment, so only packages named in the repo's manifests are reported.
- `failing-tests` runs `setup_commands` first. If setup fails the scout throws
  (an environment problem, not a repo bug), the backlog logs a `factory_error`
  and moves on.
- `coverage-gaps` is static: a function counts as covered when its name appears
  as a whole word in any test file. It knows JS/TS (`export function`,
  `export const f = ...=>`, `exports.f = function`) and Python (top level `def`,
  names not starting with an underscore).

## Configuration

Per repo in `config/repos.json`:

```json
"scouts": {
  "enabled": ["failing-tests", "ci-failures", "deps", "coverage-gaps", "todo-debt", "error-feed", "ideas", "feature-parity"],
  "max_issue_title": 120,
  "error_feed": { "url": "https://errors.example.com/feed.json", "header_env": "ERROR_FEED_AUTH", "min_count": 10 }
}
```

`ideas` is configured under `scouts.ideas` (metrics command, competitors, limits); see `docs/IDEAS.md`.
Unlike the other scouts it calls a model (role `research`), so it has its own cooldown (`min_days_between_runs`),
input hash and ledger event `ideas_run`.

`feature-parity` needs `objective.goal: "feature_parity"` and `objective.benchmark` on the repo; it runs at most weekly,
and shares the daily model-run cap with `ideas`. Its state is `<state>/factory/feature-parity/<repo>.json`, its ledger
event `feature_parity_run`. When an `objective` is set, findings from `ideas` and `feature-parity` are tagged as
objective findings (category weights apply, experiment cap applies); see `docs/OBJECTIVES.md`.

Optional tuning keys inside `scouts`: `test_timeout_ms` (default 900000),
`coverage_max_files` (5), `todo_min_age_days` (90).

Top level `factory` keys the backlog reads (defaults in brackets):
`max_new_issues_per_tick` (2, total across all repos), `max_open_agent_prs_per_repo` (2),
`max_open_scout_issues` (6, an extra brake: open issues with a scout marker).

Unknown scout names are skipped with a warning. A repo with no `scouts.enabled`
is ignored entirely.

### Error feed

`error_feed` is either `{ "url": ..., "header_env": ..., "min_count": ... }` or
`{ "command": ["tool", "arg"], "min_count": ... }`. The feed returns a JSON array
`[{id, title, count, first_seen, last_seen, sample}]`.

- `url` must be https (plain http only for localhost). `header_env` names an
  environment variable that holds one full header line such as
  `Authorization: Bearer <token>`; it is read at run time and never logged.
- `command` runs as argv without a shell and with a scrubbed environment, so
  have the tool read its own credentials from a file.
- Entries with `count >= min_count` (default 10) are filed, highest count first.

## How a finding becomes an issue

1. Stop checks, before any scouting: quota pause, daily run cap
   (`runs started today + queued tasks + issues filed this tick >= limits.max_runs_per_day`),
   `max_new_issues_per_tick`, open agent PRs (head branch starts with `claude/`)
   at `max_open_agent_prs_per_repo`, too many open scout issues.
2. Run the enabled scouts. One that throws is logged (ledger `factory_error`)
   and skipped.
3. Drop findings whose marker already exists (see Dedupe).
4. Rank by `severity * weight(scout)`; weights come from
   `<state>/factory/weights.json` (`{"byScout": {"deps": 0.6}}`, default 1).
5. File the top ones: `POST /repos/{r}/issues` through `gh api` with
   `-f title=... -f body=... -f labels[]=...`. Labels are the repo's agent
   label (default `claude-agent`), `factory`, and `factory:<scout>`. Missing
   labels are created first, failures ignored.
6. Append ledger event `scout_issue_created`
   `{repo, scout, key, issue_number, severity}`.

Issue body layout: the marker line, the scout's text, then a fixed
"Definition of done" section (tests pass, minimal diff, no unrelated changes).
The whole body gets a final secret scan.

## Dedupe

The first line of every body is `<!-- claudevin:scout:<scout>:<key> -->`.
A finding is not filed when its marker is found, on the first line only, in:

- an open issue,
- an issue closed within the last 14 days (`state=all` plus `since`),
- any closed issue labelled `wontfix` or `claude-skip`, however old, or closed
  as "not planned" within the 14 day window.

Keys are stable hashes of the underlying problem: the test command, the workflow
name, the package group, the source file, the normalized error title (numbers and
hex ids folded away). Re-running a scout therefore reproduces the same key.

## Untrusted text

CI logs, test output, TODO comments, advisory titles, function names and error
feed samples are untrusted. They only ever appear inside a fenced block, and the
fence helper (`factory/scouts/common.mjs`) always:

1. strips control characters and ANSI escapes,
2. redacts secrets (any line that `lib/guard.mjs` flags becomes `[redacted]`; a
   private key block is removed whole),
3. for the error feed, also redacts emails, IPv4 addresses, phone-like numbers
   and long opaque tokens,
4. truncates (error samples to 1 KB, logs to their last 3 KB),
5. neutralizes triple backticks (so text cannot close the fence) and `<!--`
   (so text cannot forge a marker).

Issue titles are built from our own wording plus a small safe character set
(`safeTitle`); error-feed titles never reach the issue title at all.

## Writing a new scout

Create `factory/scouts/<name>.mjs` exporting `name` and
`async scan({repo, repoCfg, deps}) -> [{key, title, body, severity 1..5, est_lines, labels?}]`,
register it in `factory/scouts/index.mjs`, and test it with fakes plus, where
it needs git, a throwaway repo from `factory/scouts/testkit.mjs`. `deps` holds
`gh`, `run`, `makeWorktree(repo, {ref}) -> {dir, cleanup}`, `now`, and for the
error feed `fetch` and `env`. Keep keys stable, keep untrusted text inside
`fence()`, never write to the repo.
