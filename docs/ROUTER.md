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

## Limits

Before every enqueue the router checks, in order:

1. `quotaPaused()`: skip with `quota_pause`.
2. `max_runs_per_day`: tasks started today plus tasks currently queued; if at or over the cap, skip with `daily_cap`. `review` and `lesson` tasks are not counted, started or queued.

Items skipped for these two reasons are not marked as handled, so the next poll retries them (the `since` watermark is also held back). The daemon applies the same cap again when it claims work.

Priorities (higher is claimed first): comment 7, issue 5, review 4, schedule 3, lesson 2, wiki 1.

## State

`<stateDir>/router.json` (default `~/.claudevin/router.json`), written atomically (temp file then rename). Per repo: `since` watermark, comment watermark, handled comment ids, handled issue labeling events and update stamps, last wiki ISO week, last period per schedule name, seen merged and closed PR numbers, lessons enqueued, reviewed head sha per PR. Lists are capped at 500 entries. Delete the file to start fresh; the first poll then looks back 24 hours for comments and 7 days for merged or closed PRs, and picks up every currently labeled open issue.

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
