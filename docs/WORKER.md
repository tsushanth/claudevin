# Worker

The worker turns one queued task into a draft pull request. Code: `worker/claude-runner.mjs`,
`worker/sandbox-settings.mjs`, `worker/run-task.mjs`, `worker/daemon.mjs`.

## How a run works

1. `daemon.runOnce` requeues stale running tasks, stops if the quota pause file is active, then claims
   up to `min(max_concurrent - running, max_runs_per_day - runsToday)` tasks (`review` and `lesson` tasks do not use the daily cap and keep running after it is reached, up to 4 times the cap per day) and dispatches by kind:
   `issue|comment|scheduled|child` to `runTask`, `review` to `reviewer.reviewPr`, `lesson` to
   `knowledge.captureLesson`, `wiki` to `knowledge.generateWiki`. Unknown kinds are marked `skipped`.
   After a child task finishes, `fanout.postSummary(parent)` is called if that module exists.
2. `runTask` loads the repo config (not enabled gives `rejected`), re-checks the actor against
   `allowed_actors`, keeps a bare cache clone under `work/_cache/<slug>`, fetches, and creates a worktree
   `work/<task id>` on `claude/<kind>-<yyyymmdd>-<slug>-<id suffix>` from `origin/<default_branch>`.
3. The harness runs `setup_commands` (scrubbed environment), writes sandbox settings outside the worktree,
   builds the prompt (task, `knowledge.getContext`, guardrails) and runs claude headless in the worktree.
4. Quota text on a failed run: `quota_pause_until` is written, the task goes back to `queued` with
   `attempt + 1` (at most 3 attempts), and the result carries `requeued: true` so the daemon does not
   overwrite the queue entry.
5. The harness stages everything, diffs against the base commit and rejects (nothing pushed) when the
   diff is empty (`no_change`), touches a `deny_paths` entry, adds a secret (added lines only), or is over
   the line limit (the smaller of the task and repo limits).
6. One squashed commit is made as `claudevin <noreply@users.noreply.github.com>` with a
   `Co-authored-by: Claude <noreply@anthropic.com>` trailer. Git hooks are disabled for harness git calls.
7. `test_commands` run in the worktree with a scrubbed environment. A failing run still opens the PR; the
   body says "tests failing" and carries the output tail (dropped if it looks like a secret).
8. The harness pushes `HEAD:refs/heads/claude/...` (never forced, never the default branch), creates the
   draft PR, comments on the source issue and appends `pr_opened`. The worktree is removed, the branch kept.

Every comment the harness posts starts with `<!-- claudevin:note -->` on its own line so the
router never re-triggers on it. PR bodies start with `<!-- claudevin:pr -->`.

### Continuing an agent PR

A `comment` task with `spec.continue_branch` (a `claude/...` branch, must already exist on origin) checks
out that branch, runs the model, and pushes the new commit to the same branch (fast-forward). No new PR is
opened and no second `pr_opened` event is written; the harness comments on `spec.pr_number`.

With `spec.merge_default: true` (only honoured together with `continue_branch`; set by the router's review auto-fix,
see [ROUTER.md](ROUTER.md)) the worker first runs `git merge --no-commit --no-ff` of `origin/<default_branch>` into
the worktree. If the branch already contains it the task ends as `no_change`. Conflicts stay in the working tree
for the model to resolve (the harness does the merge, so the model needs no git permission). The gates (deny paths,
secret scan, diff size) then judge the diff against the default branch tip, that is the PR's net change, not the
changes main brought in. Leftover `<<<<<<<` / `>>>>>>>` markers are rejected (`conflict_markers_left`). The result is
committed as a real two-parent merge commit and pushed as a fast-forward; there is no rebase and no force push.

A task with `spec.autofix` set may end with the model's first line `NEEDS-HUMAN: <reason>`. The worker then pushes
nothing, appends `review_autofix_needs_human` to the ledger and posts one `<!-- claudevin:note -->` comment on the PR.

## Resource checks

The worker checks `github` and `disk` before it claims anything and `github` again before the model run;
rate limits, 5xx and network errors defer the task (`not_before`, at most 5 attempts) instead of failing
it; `device_test_commands` run on the attached phone under the phone lock or are skipped. See
[RESOURCES.md](RESOURCES.md).

## Flags used (Claude Code 2.1.330, checked with `claude --help`)

`-p <prompt>`, `--output-format json`, `--max-turns N`, `--permission-mode dontAsk`,
`--allowedTools a,b,c`, `--disallowedTools a,b,c`, `--append-system-prompt`, `--model`, `--settings <file>`,
`--setting-sources project`, `--strict-mcp-config --mcp-config '{"mcpServers":{}}'`,
`--no-session-persistence`.

- `--max-turns` is not listed in `claude --help` of this version but is accepted (the CLI only rejected a
  deliberately bogus flag placed next to it). Whether the turn limit is enforced was not measured.
- `dontAsk` denies anything not pre-approved, so only the allow list can run.
- `--setting-sources project` skips the operator's user settings, which might allow more than intended.
- Tool lists are one comma separated argument each because the flags are variadic.
- Override the binary with `CLAUDE_BIN`.

## JSON output fields (observed once, one tiny local call)

Top level: `type` ("result"), `subtype` ("success"), `is_error`, `result` (final text), `total_cost_usd`,
`num_turns`, `session_id`, `stop_reason`, `terminal_reason`, `api_error_status`, `duration_ms`,
`duration_api_ms`, `permission_denials`, `usage`, `modelUsage`. The runner uses `result`, `is_error`,
`subtype`, `total_cost_usd`, `num_turns`, `session_id` and `api_error_status`.

Quota detection runs only when the run failed (non zero exit, timeout, `is_error`, or a non success
`subtype`), on the result text and stderr (`isQuotaText`) or `api_error_status === 429`. A successful run
that merely mentions rate limits does not pause the agent. The failure wording itself was not observed.

## Sandbox settings

`buildSettings` produces `sandbox.enabled`, `failIfUnavailable`, `autoAllowBashIfSandboxed: false`,
`allowUnsandboxedCommands: false`, `filesystem.allowWrite` (the worktree, the worktree git dir, objects,
refs/heads and logs of the cache, and the package cache directories below), `filesystem.denyRead` and `denyWrite`
(`~/.ssh`, `~/.aws`, `~/.config/gh`, `~/.claude`, `~/.gnupg`, `~/.netrc`, `~/.mcp.json`, keychains, `~/.npmrc`,
`~/.gradle/gradle.properties`, `~/.gradle/init.d`, `~/.cargo/credentials.toml`, `~/.pypirc` and more),
`network.allowedDomains`, and `permissions.deny` rules for those paths and `**/.env*`.

### Build and test tooling works by default

The model's Bash runs inside that sandbox, so a build tool that needs the network or a cache outside the worktree
(Gradle most of all) used to be denied, and reviews then said "the agent's Bash calls were blocked". Three defaults
(`lib/sandbox-defaults.mjs`) fix that without opening anything else. Each applies when the repo does not set its own
value; an explicit empty list in the repo config means "none" and does not fall back.

| Default | Value | Per-repo override |
| --- | --- | --- |
| Network allowlist | `services.gradle.org`, `downloads.gradle.org`, `plugins.gradle.org`, `repo.maven.apache.org`, `repo1.maven.org`, `dl.google.com`, `maven.google.com`, `jitpack.io`, `registry.npmjs.org`, `pypi.org`, `files.pythonhosted.org`. `github.com` is NOT included; add it where a build downloads release assets from it. | `sandbox.allowed_hosts` (exact host names, no scheme, port or wildcard) |
| Writable package caches (outside the worktree) | `~/.gradle/{caches,wrapper,daemon,native,notifications,jdks}`, `~/.npm`, `~/.cache/pip`, `~/.cargo/{registry,git}`. The directories must already exist (run the tool once as the worker's user). | `sandbox.write_paths` (`~/...` paths; a path that is, is inside, or contains a secret location is refused at config load) |
| `allowed_bash` (Claude Code only) | `./gradlew`, `gradle`, `npm test`, `npm run`, `npm ci`, `npm install`, `npx`, `node`, `python -m pytest`, `python3 -m pytest`, `pytest`, `git status`, `git diff`, `git log` | `allowed_bash` |

The `allowed_bash` default applies only when the `implement` provider is Claude Code, whose Bash runs in the OS sandbox. Other providers (see [LLM-AGENT.md](LLM-AGENT.md)) run commands without a sandbox, so they get a shell only from the repo's own list.

Unchanged on purpose: `allowUnsandboxedCommands: false`, `autoAllowBashIfSandboxed: false`, `failIfUnavailable: true`,
every deny-read location (and the new ones above), writes only in the worktree plus the cache dirs, `git push`,
`git remote` and `gh` denied for the model whatever the repo says. Not included: `~/.gradle/init.d` and
`gradle.properties` (a writable init script would run in every later Gradle build), `~/.cargo/credentials.toml`.

```json
"allowed_bash": ["./gradlew", "npm test"],
"sandbox": { "allowed_hosts": ["services.gradle.org", "repo.maven.apache.org"], "write_paths": ["~/.gradle/caches"] }
```

Trade-offs to know about: a writable cache is shared by every run, so a hostile dependency could plant something in
`~/.gradle/caches` or `~/.npm` that a later run (or your own builds) picks up; and `node`, `npm run`, `npx` and
`./gradlew` run whatever the repo contains, with network access to the registries above. Set `write_paths: []` and
`allowed_hosts: []` on a repo you do not trust. These defaults only help on a host that already has the toolchain:
a Mac mini without an Android SDK, Gradle or adb still cannot build Android; do that on the laptop.

Status: the key names were checked against the settings schema strings inside the installed binary. The
file was NOT loaded by a real `claude` run (that would have needed a second model call), and it is
unverified that `--settings` is honoured together with `--setting-sources project`. The sandbox needs OS
support (Seatbelt on macOS, bubblewrap on Linux); with `failIfUnavailable: true` a missing sandbox stops
the run instead of running unsandboxed.

## Known limits

- `setup_commands` and `test_commands` run outside the Claude sandbox, with a scrubbed environment (no
  tokens) but with read access to the operator's home. They execute repo code the model may have edited.
  Only enable repos you trust and keep `test_commands` to your normal test entry points.
- `allowed_bash` entries such as `node` allow arbitrary code inside the sandbox; the default list includes `node`, `npm run` and `npx`, so narrow it for repos you do not fully trust.
- Pushing needs working git credentials for `https://github.com/<repo>.git` (for example `gh auth setup-git`).
- Tests inject `deps` and never call the real model, GitHub or a network.
