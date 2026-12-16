# Configuration

Config lives in `config/repos.json` (gitignored). Start from the example:

```
cp config/repos.example.json config/repos.json
node bin/agentctl.mjs config-check
```

Environment variables:

| Variable | Meaning |
| --- | --- |
| `CLAUDEVIN_CONFIG` | Path to a config file, overrides `config/repos.json`. |
| `CLAUDEVIN_STATE` | State directory, default `~/.claudevin`. |
| `CLAUDE_BIN` | Path or name of the Claude Code binary, default `claude`. |

Loading fails with a message naming the bad field if the file is missing, not valid JSON, or has a wrong type.

## Top level

| Field | Default | Meaning |
| --- | --- | --- |
| `owner_login` | required | Your GitHub login. Used as the default `allowed_actors`. |
| `limits` | see below | Global caps. |
| `repos` | `{}` | Map of `"owner/name"` to repo settings. |
| `oversight` | see [OVERSIGHT.md](OVERSIGHT.md) | When a human must approve, and how they are informed: `mode` (`info_only`, `approve_key_actions` default, `approve_all`), `approvers` (default `[owner_login]`), `key_actions`, `approval_timeout_hours` (72), `on_timeout` (`skip` or `ask_again`), `inform_each_action` (true), `digest` (`every_hours` 24, `command`, `also_comment`, `issue_repo`). |
| `resources` | see [RESOURCES.md](RESOURCES.md) | Preflight checks: `github.min_remaining` (300), `disk.min_free_gb` (2) and `disk.path`, `memory.min_free_percent` (15), `device.serial`, `device.lock_file` (`/tmp/pixel-device.lock`), `device.max_claim_minutes` (45), `require_before_claim` (`["github", "disk"]`). Unknown keys are rejected. |

### limits

| Field | Default | Meaning |
| --- | --- | --- |
| `max_concurrent` | 1 | Tasks running at once across all repos. |
| `max_runs_per_day` | 6 | Runs started per local day. Also checked when the router enqueues. `review` and `lesson` tasks (cheap follow-ups to PRs) do not count; they stop at 4 times this number per day. |
| `max_turns` | 40 | Claude turn cap per run. |
| `timeout_min` | 20 | Wall clock limit per run, in minutes. |
| `quota_pause_hours` | 6 | How long to stop starting runs after a usage or rate limit message that states no reset time. When the message states one ("resets Dec 14 at 11am (America/Los_Angeles)"), the pause ends one minute after that time instead. |

## repos["owner/name"]

| Field | Default | Meaning |
| --- | --- | --- |
| `enabled` | true | Set false to keep the entry but ignore the repo. |
| `default_branch` | `main` | Base branch for worktrees and PRs. |
| `label` | `claude-agent` | Issue label that triggers a task. |
| `allowed_actors` | `[owner_login]` | Logins whose issues, labels and comments are acted on. Must not be empty. See [SECURITY.md](SECURITY.md). |
| `setup_commands` | `[]` | Commands run in the worktree before Claude, each as an argv array (no shell), for example `[["npm", "ci"]]`. |
| `test_commands` | `[]` | Commands run after Claude. Output tail goes in the PR body. A failing test still opens a draft PR, marked "tests failing". |
| `device_test_commands` | `[]` | Commands run after `test_commands`, only if those did not fail, on the attached Android phone (`ANDROID_SERIAL` is set) and only when the phone is free; otherwise skipped and the PR gets the label `needs-device-check`. Argv arrays, no shell. See [RESOURCES.md](RESOURCES.md). |
| `allowed_bash` | `./gradlew`, `gradle`, `npm test`, `npm run`, `npm ci`, `npm install`, `npx`, `node`, `python -m pytest`, `python3 -m pytest`, `pytest`, `git status`, `git diff`, `git log` | Bash command prefixes the model may run, inside the sandbox. Setting it replaces the default; `[]` means no Bash at all. The default applies only to the Claude Code provider (other providers run commands without a sandbox and get only what you list). |
| `sandbox.allowed_hosts` | package registries (Gradle, Maven, Google Maven, JitPack, npm, PyPI; see [WORKER.md](WORKER.md#build-and-test-tooling-works-by-default)) | Exact hosts the model's sandboxed commands may reach. `[]` means no network. |
| `sandbox.write_paths` | `~/.gradle/{caches,wrapper,daemon,native,notifications,jdks}`, `~/.npm`, `~/.cache/pip`, `~/.cargo/{registry,git}` | Package caches outside the worktree the sandboxed commands may write. `[]` means none. Secret locations are refused. |
| `deny_paths` | built-in defaults plus yours | Globs (`**`, `*`, trailing `/` for a directory). A change touching one is rejected. Defaults: `.github/`, `**/.env*`, `**/*.pem`, `**/*.key`, `**/id_rsa*`. |
| `max_diff_lines` | 150 | Added plus removed lines allowed. Larger diffs are rejected. |
| `wiki.enabled` | false | Generate a weekly read-only wiki summary kept outside the repo. |
| `wiki.cron` | `weekly` | Schedule keyword; currently once per ISO week. |
| `schedules` | `[]` | Recurring tasks: `[{"name": "deps-cleanup", "title": "...", "body": "...", "every": "daily"\|"weekly"}]`. `name` is a unique slug, `title` and `every` are required, unknown keys are rejected. Each becomes an `issue` task once per UTC day or ISO week. Scheduled tasks count against `max_runs_per_day` like any other task, so too many can crowd out issue work. See [ROUTER.md](ROUTER.md). |
| `reviewer.enabled` | true | Post one comment-only review on the agent's own PRs. |
| `reviewer.branch_prefixes` | `["claude/"]` | Branch prefixes that count as agent PRs for review and lessons. |
| `review_autofix` | `{enabled:true, max_attempts_per_pr:2, extra_attempts_for_test_failures:1, max_per_day:10, only_agent_branches:true, actions:[all]}` | Make-mergeable loop, on by default (`enabled:false` turns it off for a repo): sends Major/Blocker review findings, merge conflicts, failing checks and (with `pr_tags` on) failed verification records on agent PRs back to the author agent as follow-up tasks. Never merges, approves or labels, and ignores `hold` labels (they only matter to the merge policy). See [ROUTER.md](ROUTER.md#review-auto-fix-make-mergeable-loop). |
| `device_verify` | `{enabled:false, command:null}` | Extension point: with `review_autofix` on, a clean PR gets a `device_verify_requested` ledger event for a runner that has a phone. The router never runs the command. `command` is required when enabled. |
| `pr_tags` | `{enabled:false, test_capability:null}` | Tag keeper: the router gives every open agent PR exactly one `cv:<state>` label saying which worker acts next (`cv:needs-review`, `cv:needs-fix`, `cv:needs-test`, `cv:testing`, `cv:ready-to-merge`, `cv:needs-owner`). `test_capability` (for example `"android-phone"`) names what a machine needs to test this repo; a PR waiting for a test then also carries `cap:<test_capability>`. It only labels, and the merge gate does not read the labels. See [LIFECYCLE.md](LIFECYCLE.md). |
| `oversight` | none | Per-repo override of the global `oversight` block (same keys except `digest`; the keys you give win). |
| `objective` | none | Optional stated goal with a metric command, horizon and benchmark. See [OBJECTIVES.md](OBJECTIVES.md). Keys: `goal`, `statement`, `metric` (`name`, `command`, `path`, `direction`, `baseline`, `target`, `noise_floor`), `benchmark` (`name`, `store_url`, `urls`, `snapshot_command`), `horizon_days` (28), `max_active_experiments` (2), `categories`. Unknown keys are rejected. |
| `self_improve` | `{enabled:false, scopes:["priorities","prompts"], retro_every_days:7}` | Weekly self-improvement proposals. Prompt changes need human approval. `guardrails` is rejected as a scope: the factory can never apply changes to its own guardrails. See [OBJECTIVES.md](OBJECTIVES.md). |
| `release.store_release` | false | The `release.deploy_command` ships to an app store; oversight gates it as `release` instead of `deploy`. |
| `autonomy` | `draft_only` | `draft_only`, `auto_merge_low_risk`, `auto_merge_tested` or `auto_merge_verified`. Anything else is a config error. See [AUTONOMY.md](AUTONOMY.md). `auto_merge_tested` is refused at load time unless `test_commands` is non-empty, `release.post_merge_check` contains every `test_commands` entry, and `release.revert_on_failure` is true. `auto_merge_verified` (medium-risk PRs on a verification record posted by a machine that can build and test) is refused unless `release.revert_on_failure` is true; it needs no `test_commands` and its post-merge check is optional. |
| `release.tested` | `{max_changed_lines: 120, max_files: 5, max_age_days: 7, counterpart_coverage: false}` | Knobs of the medium-risk rung (only read at `auto_merge_tested`, and used for the dry run). `max_changed_lines` 1 to 400, `max_files` 1 to 20, `max_age_days` 1 to 7, `counterpart_coverage` opts in to name-based test coverage. They can only tighten the rung; unknown keys are rejected. |

## Fan-out

An issue body with a heading named `Subtasks` followed by a checklist is split into child tasks, up to 6 items. Checked items are ignored. The `claude-fanout` label does the same for a checklist that has no heading.

```
## Subtasks
- [ ] Add the parser
- [ ] Add tests for the parser
- [x] Already done, ignored
```

Each child becomes its own draft PR. When all children finish, one summary comment is posted on the parent issue. Concurrency is still bounded by `max_concurrent` and one task per repo.

## Commands

```
agentctl poll                      one pass over GitHub
agentctl work [--once]             run the worker
agentctl queue [--status s]        list tasks
agentctl enqueue <repo> <title> [--body text]
agentctl cancel <task-id>          drop a queued task (marked skipped; its dedupe key
                                   still blocks the same trigger for 24h)
agentctl report [--out file]       static HTML report
agentctl pause <hours> | resume    manual quota pause
agentctl config-check              validate config, gh login, claude binary
agentctl install | uninstall | print-launchd
agentctl status                    queue counts, runs today, pause, last events
agentctl approvals                 approval requests waiting for a human
agentctl factory digest [--send]   print (or deliver) the digest
```

Exit codes: 0 ok, 1 error, 2 usage.
