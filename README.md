# claudevin

An open source **software factory**: an autonomous engineer that continuously builds, maintains and improves your software.

It finds work (failing tests, broken CI, outdated dependencies, coverage gaps, error reports, your goals file, ideas from metrics and competitors), turns it into small tasks, implements each one as a tested **draft pull request** in an isolated git worktree, reviews its own PRs, merges only what your policy allows, checks the result after the merge, and learns which kinds of work actually get merged.

It runs on your own machine, on your own Claude Code plan by default (no API key). The model backend is replaceable: OpenRouter, Ollama, vLLM, LM Studio, OpenAI-compatible servers, the Anthropic API, or any command-line agent.

> claudevin is an independent project. It is not affiliated with, endorsed by or sponsored by Anthropic or Cognition.

- Zero npm dependencies. Node 22 or newer, ESM, `node:test`.
- State is plain files (JSON and JSONL) under `~/.claudevin` (override with `CLAUDEVIN_STATE`).
- GitHub access is REST only, through the `gh` CLI.
- Safe by default: draft PRs only, nothing merges unless you raise a repo's autonomy level.

## The loop

```
 GOALS.md (you write) --> planner --> epic issue with a Subtasks checklist --+
 scouts: tests, CI, deps, coverage, TODO debt, error feed, ideas ------------+--> issues
 issues / @claude comments from people you list -----------------------------+
                                                                              v
            router --> worker (draft PR, tests run by the harness) --> reviewer (comment only)
                                                                              v
                       release policy: risk class, gates, settle time, one merge per repo per tick
                                                                              v
                  merge (only if autonomy allows) --> post-merge check --> revert PR on failure
                                                                              v
                                 [optional] your deploy command, only after a green check
                                                                              v
            learn: merge rate per scout and task kind reweights what is proposed next;
                   weekly proposals for a human (it never edits its own guardrails)
```

## What it does

- **Scouts** file issues: `failing-tests`, `ci-failures`, `deps` (patch and minor bumps, high and critical advisories), `coverage-gaps`, `todo-debt`, `error-feed` (any JSON feed or command), and `ideas` (improvement ideas from your metrics and from competitor research) and `feature-parity` (gaps against a named benchmark app). See [docs/SCOUTS.md](docs/SCOUTS.md) and [docs/IDEAS.md](docs/IDEAS.md).
- **Planner** turns `GOALS.md` into one epic with up to six small subtasks, and **bootstrap** creates a brand new repo from a spec. See [docs/PLANNER.md](docs/PLANNER.md).
- **Worker** runs the model in a worktree with a turn cap and a timeout, runs your setup and test commands, checks the diff (deny paths, secret patterns, size cap), then the harness itself pushes the branch and opens the draft PR.
- **Reviewer** posts one non-blocking review comment on each PR it opened.
- **Release policy** classifies each PR as low, medium or high risk and decides what may merge. See [docs/AUTONOMY.md](docs/AUTONOMY.md) and [docs/FACTORY.md](docs/FACTORY.md).
- **Knowledge**: short lessons from merged PRs and a per-repo wiki, fed back into later prompts.
- **Dashboard**: a static HTML report with merge rate per repo and per scout.

## Autonomy ladder

Set per repo with `autonomy`:

| Level | What happens |
| --- | --- |
| `draft_only` (default) | Everything stops at a draft PR. The factory only records and comments what it would have merged, so you can watch its judgment before trusting it. |
| `auto_merge_low_risk` | The harness merges PRs that pass every gate: low risk (tests, docs, markdown only), small diff, an allowed author, a clean current review, passing checks, no `hold` label, settle time elapsed. Deploys run only through your own `deploy_command`, only after a green post-merge check. |
| `auto_merge_tested` | Everything above, plus medium-risk PRs (source changes) that carry hard evidence: the worker's tests passed on this exact commit, all CI checks succeeded, the diff brings its own tests, it is small (120 lines, 5 files by default), touches no sensitive path (billing, analytics, privacy, auth, dependencies, CI, store or release files), is under 7 days old, and is the repo's only medium merge in 24 hours. One failed post-merge check trips the breaker. Never deploys. Dry-run decisions are recorded under `auto_merge_tested/v1` while a repo is still on a lower level. See [docs/AUTONOMY.md](docs/AUTONOMY.md). |
| `auto_merge_verified` | An alternative to `auto_merge_tested` (opt-in per repo, off by default): everything `auto_merge_low_risk` does, plus medium-risk PRs that carry a verification record, a PR comment `<!-- claudevin:verified sha=<head sha> kind=<device\|tests> result=pass -->` posted by an allowed actor from a machine that can build and test (a phone, an Android toolchain; `bin/verify-record.mjs`). The record must be for the current head sha, the review must have no Blocker and no Major findings other than ones that only say the work could not be built or tested, checks must not fail, and high risk, revert, held and restricted-area PRs never merge. One failed post-merge check trips the breaker, and it never deploys. See [docs/AUTONOMY.md](docs/AUTONOMY.md#the-verified-rung-auto_merge_verified). |

Kill switches: `agentctl pause <hours>`, and `touch ~/.claudevin/factory/PAUSE` for the factory loop.

## Objectives

Optionally give a repo a stated objective (revenue, user acquisition, feature parity, retention, quality or your own) and a metric command. The factory then aims its ideas at that goal, measures whether each merged change moved the number, reweights what it proposes from the results, and once a week proposes changes to its own prompts. Prompt changes take effect only after a human approves them; guardrails, allowlists, deny paths, autonomy, oversight and config are never changed by the factory. See [docs/OBJECTIVES.md](docs/OBJECTIVES.md), including its limits (small user counts make most results inconclusive).

## Human oversight

Separate from autonomy, `oversight` sets how much a person is involved: `info_only` (it acts and tells you),
`approve_key_actions` (the default: merges, releases and deploys wait for your `/approve` comment on a GitHub
issue) or `approve_all`. Changes to the factory itself, and anything touching pricing, billing, permissions,
privacy, dependencies, auth or store listings, always need your approval in every mode. A periodic digest tells you
what happened and what is waiting. See [docs/OVERSIGHT.md](docs/OVERSIGHT.md).

## Model backends

Default: Claude Code (`claude -p`) signed in with your own plan. Nothing else to configure. To swap it, add an `llm` block to `config/repos.json`:

```json
{
  "llm": {
    "provider": "openai-compatible",
    "base_url": "https://openrouter.ai/api/v1",
    "api_key_env": "OPENROUTER_API_KEY",
    "model": "your/model",
    "roles": { "review": { "model": "a/cheaper-model" } }
  }
}
```

Providers: `claude-code`, `openai-compatible`, `anthropic-api`, `command`. Roles: `implement`, `review`, `lesson`, `wiki`, `plan`, `research`. Keys are only ever named by environment variable (or read from the macOS Keychain), never stored in the config. See [docs/PROVIDERS.md](docs/PROVIDERS.md) and [docs/LLM-AGENT.md](docs/LLM-AGENT.md) for the capability and safety differences. Short version: only Claude Code runs inside an OS-level sandbox; other providers use a confined tool set, and small local models merge noticeably less often.

## Quickstart

1. Install Node 22 or newer, the GitHub CLI (`gh auth login`) and Claude Code (`claude`, signed in). The GitHub account needs push access to the repos you enable.
2. Copy and edit the config:

   ```
   cp config/repos.example.json config/repos.json
   ```

   Set `owner_login`, list each repo with `allowed_actors`, test commands and paths that must never be touched. See [docs/CONFIG.md](docs/CONFIG.md).
3. Check the setup:

   ```
   node bin/agentctl.mjs config-check
   ```

4. Try it by hand:

   ```
   node bin/agentctl.mjs enqueue your-org/your-repo "Add a README badge"
   node bin/agentctl.mjs work --once
   node bin/agentctl.mjs status
   ```

5. Run it continuously (macOS launchd; systemd examples in `docs/systemd/`):

   ```
   node bin/agentctl.mjs install
   ```

   This installs the router (every 5 minutes), the worker and the factory tick (hourly).

Other commands: `poll`, `queue`, `report --out report.html`, `pause <hours>`, `resume`, `factory [--once]`, `factory status`, `factory digest [--send]`, `approvals`, `new <name> --spec-file <file>`, `uninstall`, `print-launchd`.

## Safety model

- **Draft PRs by default; merges only by explicit policy.** The harness never force-pushes and never pushes to the default branch.
- **Owner-only triggers.** Work is created only from actors in the repo's `allowed_actors`. Text from anyone else is never given to the model. Web pages, store listings, reviews, error text and metrics are treated as untrusted data, fenced and truncated.
- **The harness pushes, not the model.** The model has no GitHub token and a scrubbed environment (no `GH_TOKEN`, no `ANTHROPIC_*`, no provider keys).
- **Gates before any push.** `deny_paths` (workflows, env files and keys by default), secret pattern scan on added lines, diff size cap.
- **Limits.** Daily run cap, concurrency cap, per-run turn cap and timeout, quota pause when the model reports a usage limit, a circuit breaker on reverts.
- **Steps check their resources first.** Before a task is claimed or a model run starts, the worker checks the GitHub API budget and free disk; device tests also need the attached phone to be free. If something is missing the task waits and the factory carries on. See [docs/RESOURCES.md](docs/RESOURCES.md).
- **A human can be in the loop.** Merges, deploys and releases can require your `/approve`, and edits to the factory's own rules always do. See [docs/OVERSIGHT.md](docs/OVERSIGHT.md).
- **It cannot loosen its own rules.** The learn loop may reweight what it proposes; changes to guardrails, allowlists, autonomy or config are only ever written as proposals for a human.

Read [docs/SECURITY.md](docs/SECURITY.md) for the threat model, including what the sandbox does not cover.

## How it differs from Devin and similar hosted agents

Hosted agents give you a managed machine, a web UI and chat front ends. claudevin is the opposite trade: self-hosted, GitHub issues and PRs as the only interface, a policy you can read, your own model plan or provider, and open source. It has no browser or desktop environment, no chat UI, no GitLab support, and it does not keep long-running sessions: each task is a fresh run with a turn cap and a timeout.

## Cost and terms

By default it runs through your own Claude Code login on your own plan. It does not read or store an API key. You are responsible for staying within the terms of your Claude plan and Anthropic's current usage terms for how you use it. If you build a product or service that offers this to other people, use API-key authentication instead of a personal login. Runs count against your plan's usage limits, which is why the daily cap and quota pause exist. Other providers cost whatever they charge.

## Limitations

- It needs a machine that stays on and awake, with your `gh` and `claude` logins.
- GitHub only.
- The sandbox is best effort. With Claude Code, writes are limited to the worktree but reads are not fully isolated; with other providers there is no OS sandbox at all, so run the worker in a container or VM for those. Do not point it at repos that hold secrets you are not willing to expose to the model.
- Secret scanning is pattern based and misses secrets without a known format.
- Quality varies with the task. Small, well specified work succeeds most; judge it by merge rate, not by PRs opened.
- Auto-merge is only as good as your tests. A repo with no tests never auto-merges.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md). Report security problems through GitHub private vulnerability reporting, see [docs/SECURITY.md](docs/SECURITY.md).

## License

MIT, see [LICENSE](LICENSE).
