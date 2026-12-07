# claude-swe-agent

A small, self-hosted harness that turns a GitHub issue (or an `@claude` comment) into a tested **draft pull request**. It drives the Claude Code CLI (`claude -p`) in a throwaway git worktree on your own machine, then the harness itself, not the model, pushes the branch and opens the draft PR. You review and merge. It never merges.

- Zero npm dependencies. Node 22 or newer, ESM, `node:test`.
- State is plain files (JSON and JSONL) under `~/.claude-swe-agent` (override with `SWE_AGENT_STATE`).
- GitHub access is REST only, through the `gh` CLI.

## How it relates to Devin

Devin is a commercial, hosted software engineering agent. This project is a small self-hosted alternative for one narrow job. It is not a clone and it is not trying to match Devin feature for feature.

What it does:

- Watches labelled issues and `@claude` comments from people you list, and queues a task for each.
- Runs Claude Code in an isolated worktree, runs your setup and test commands, and opens a draft PR with the test output in the body.
- Posts one non-blocking review comment on its own PRs (never approves or requests changes).
- Learns short lessons from its merged PRs and builds a small per-repo wiki that is fed back into later prompts.
- Splits an issue with a `Subtasks` checklist into up to six child tasks and posts one summary comment when they finish.
- Writes a static HTML report with a merge rate per repo.
- Pauses itself when Claude reports a usage limit.

What it does not do:

- No hosted UI, no cloud machine, no browser, no desktop, no interactive chat session with the agent.
- No Slack or other chat front end. GitHub issues and comments are the only inputs.
- No GitLab or other hosts. GitHub only.
- It does not merge, approve, deploy, or push to your default branch.
- It does not run many tasks at once on one repo. One task per repo at a time.
- It does not keep long-running sessions or resume a conversation. Each task is a fresh run with a turn cap and a timeout.

## Quickstart

1. Install Node 22 or newer.
2. Install the GitHub CLI and sign in: `gh auth login`. The account needs push access to the repos you enable, because the harness pushes branches and opens PRs as that account.
3. Install the Claude Code CLI and sign in with `claude`. Confirm that `claude -p "say hi"` works in a terminal.
4. Copy the example config and edit it:

   ```
   cp config/repos.example.json config/repos.json
   ```

   Set `owner_login`, then list each repo under `repos` with `allowed_actors`, your test commands, and any paths that must never be touched. See [docs/CONFIG.md](docs/CONFIG.md).
5. Check the setup:

   ```
   node bin/agentctl.mjs config-check
   ```

   Each repo prints OK or FAIL, and the `gh` login and the `claude` binary are checked too.
6. Install the background jobs (macOS launchd; a systemd example is in `docs/systemd/`):

   ```
   node bin/agentctl.mjs install
   ```

   Or run by hand: `node bin/agentctl.mjs poll` then `node bin/agentctl.mjs work --once`.
7. Create a test task without touching GitHub:

   ```
   node bin/agentctl.mjs enqueue your-org/your-repo "Add a README badge" --body "Optional details"
   node bin/agentctl.mjs status
   ```

Other commands: `queue`, `report --out report.html`, `pause <hours>`, `resume`, `uninstall`, `print-launchd`.

## How a task flows

```
 GitHub issue (label) or "@claude" comment
              |
              v
   router/poll.mjs  --- actor in allowed_actors? --- no --> skipped, never read by the model
              |
             yes
              v
     queue/<id>.json  (status: queued)
              |
              v
   worker/daemon.mjs  --- quota paused? daily cap? concurrency cap? --> wait
              |
              v
   worker/run-task.mjs
     1. fetch repo, create worktree on branch claude/<kind>-<date>-<slug>
     2. run setup_commands
     3. claude -p in the worktree (turn cap, timeout, scrubbed environment)
     4. diff gates: no change? deny_paths? secret patterns? too large?  --> rejected, nothing pushed
     5. run test_commands, keep the output tail
     6. commit, then the harness runs git push and creates the DRAFT PR
     7. comment the PR link on the issue, record pr_opened in the ledger
              |
              v
   You review and merge (or close). The router records merged or closed,
   the reviewer comments on the PR, and a merged PR can become a lesson.
```

## Safety model

- **Draft PRs only.** The harness never merges, never pushes to the default branch, never force-pushes.
- **Owner-only triggers.** A task is created only when the actor is in the repo's `allowed_actors`. Text written by anyone else is never given to the model.
- **The harness pushes, not the model.** The model gets file tools and a narrow Bash allowlist. It has no GitHub token: the environment is scrubbed down to a few basic variables.
- **Gates before any push.** Changed files are checked against `deny_paths` (workflows, env files and keys by default), the diff is scanned for secret patterns, and the diff size is capped (`max_diff_lines`). A failed gate means no push.
- **Quota pause.** Daily run cap, concurrency cap, per-run turn cap and timeout. If Claude output looks like a usage or rate limit, new runs stop until the pause ends.
- **No merge, ever.**

Read [docs/SECURITY.md](docs/SECURITY.md) for the threat model, including what the sandbox does not cover.

## Config reference

See [docs/CONFIG.md](docs/CONFIG.md). Architecture notes are in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Cost and terms

The harness runs through your own Claude Code CLI login, on your own plan. It does not read or store an API key. You are responsible for staying within the terms of your Claude plan and Anthropic's current usage terms for how you use it: check them for your situation. If you build a product or service that offers this to other people, use API-key authentication instead of a personal login. Runs count against your plan's usage limits, which is why the daily cap and quota pause exist.

## Limitations

- It needs a machine that stays on and awake, with your `gh` and `claude` logins.
- GitHub only.
- One task per repo at a time.
- The sandbox is best effort. Writes are limited to the worktree, but reads are not fully isolated, and the model can read files your user account can read unless the settings block them. Do not point it at repos that hold secrets you are not willing to expose to the model.
- Secret scanning is pattern based and will miss secrets that do not look like known formats.
- Quality varies with the task. Small, well specified issues work best. Judge it by merge rate, not by PRs opened.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md). Security reports go through GitHub private vulnerability reporting, see [docs/SECURITY.md](docs/SECURITY.md).

## License

MIT, see [LICENSE](LICENSE).
