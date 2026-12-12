# Security

This tool lets a language model edit code on your machine and open pull requests as your GitHub account. Read this page before enabling it on a repo.

## Reporting a vulnerability

Please use GitHub private vulnerability reporting: open the repository's Security tab and choose "Report a vulnerability". Do not open a public issue or pull request for a security problem. Include what you saw, how to reproduce it, and the version or commit.

## Threat model

Assets: your GitHub credentials, your local files (SSH keys, cloud credentials, other repos), your Claude plan, and the integrity of the target repos.

The main risk is **prompt injection**: text that the model reads and treats as instructions. Sources of that text:

- **Issue bodies and titles.** Anyone who can open an issue on a public repo can write text that the model would read.
- **Comments, including PR comments.** The same applies to `@claude` comments and review threads.
- **Repo content.** Files, READMEs, test output, dependency code and commit messages can all contain instructions aimed at a model.
- **Tool output.** Test commands and setup commands run repo-controlled code (`npm ci`, `npm test`) with your user's permissions.

### Why `allowed_actors` is mandatory

A task is created only when the issue author, the labelling user, or the commenter is a login listed in the repo's `allowed_actors`. Text from anyone else is not queued and is never put in a prompt. Config loading fails if the list is empty, and the list defaults to your own login only. Do not add logins you do not fully trust, and do not add bot accounts that relay text written by strangers. If you enable the agent on a public repo, this list is the main control between the public internet and a model with write access to a worktree.

Note that even an allowed actor can paste hostile text (for example copying an error message from a web page). The remaining layers below are there for that case.

### Layers that limit the damage

1. **The harness pushes, not the model.** The model works in a throwaway git worktree. It has no GitHub token (the child environment contains only `PATH`, `HOME`, `TERM`, `LANG`, `LC_ALL`, `TMPDIR`, `USER`, `SHELL`). Branches are pushed, and draft PRs created, by the harness code.
2. **Draft PRs only, no merge.** Nothing reaches the default branch without a human merging it.
3. **Path gate.** Changed files are checked against `deny_paths`. Defaults cover `.github/`, env files, `*.pem`, `*.key`, `id_rsa*`. Add your own (deploy config, migrations, lockfiles you do not want touched).
4. **Secret scan.** The diff is scanned for secret patterns before any push.
5. **Size gate.** Diffs over `max_diff_lines` are rejected.
6. **Caps.** Per-run turn cap and timeout, daily run cap, concurrency cap, quota pause.
7. **Human review.** The PR is a draft. Read the diff, including test files and config, before marking it ready.

## What the sandbox does and does not cover

The worker passes Claude Code a settings file with a `sandbox` section and `permissions.deny` rules: writes are limited to the worktree, reads of common credential locations are denied (`~/.ssh`, `~/.aws`, `~/.config/gh`, `~/.claude`, `~/.gnupg`, `~/.netrc`, `~/.mcp.json`, plus `.env*` files through permission rules), and the network allowlist is limited to package registries by default (Gradle, Maven, Google Maven, JitPack, npm, PyPI; see [WORKER.md](WORKER.md#build-and-test-tooling-works-by-default)), with package cache directories (`~/.gradle/caches`, `~/.npm`, `~/.cache/pip`, `~/.cargo/registry`) also writable. Both can be replaced per repo with `sandbox.allowed_hosts` and `sandbox.write_paths`; an empty list means none. The settings ask Claude Code to refuse to run when the sandbox cannot start. The Bash tool is limited to the `allowed_bash` list (a default set of common build and test commands when a repo sets none).

What this does **not** give you:

- It is best effort and depends on Claude Code's own sandbox support on your OS and version. Verify on your machine that it is active and that a run refuses to start without it.
- Reads are not fully isolated. The deny list covers known locations, not everything your user can read. Other repos, browser profiles, shell history and files outside the list may be readable.
- `setup_commands` and `test_commands` run outside the model's tool permissions, as your user, and execute whatever the repo contains. A hostile change in a dependency or test script runs with your permissions.
- Network restrictions apply to the model's sandboxed tools. Your setup and test commands may use the network (for example `npm ci`).
- It does not protect against a malicious or compromised `claude` or `gh` binary.

Recommendations: run on a dedicated machine, VM or user account; use a GitHub account (or fine-grained token) that can only push to the repos you enable; do not enable repos that hold secrets you are not willing to expose to the model.

## Secret scanning is pattern based

The scan looks for known shapes: private key blocks, GitHub tokens (`gh[pousr]_`), Anthropic keys (`sk-ant-`), AWS access key ids (`AKIA`), Slack tokens (`xox[bp]-`), bearer JWTs, and generic `api_key = "..."` assignments. It will miss secrets with no recognisable shape (passwords, custom tokens, split or encoded values) and can flag harmless strings. Matches are redacted in logs. Treat it as a safety net, not a guarantee, and keep real secrets out of the worktree.

## Other notes

- The ledger and queue files may contain issue text and PR URLs. Keep the state directory private (`CLAUDEVIN_STATE`, default `~/.claudevin`).
- The HTML report makes no network requests and escapes all text, but it lists repo names and counts; do not publish it if repo names are private.
- Usage runs on your own Claude login. Do not copy that login or its token into servers or shared systems.
