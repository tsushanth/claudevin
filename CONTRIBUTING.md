# Contributing

Thanks for helping. This project is deliberately small. Please keep it that way.

## Ground rules

- Node 22 or newer, ESM, **zero npm dependencies**. Do not add a package.
- Public repo: no personal names, emails, org names, absolute home paths, or private repo names in code, tests, docs or fixtures. Use placeholders such as `your-org/your-repo`. Use `os.homedir()`, never a literal home path.
- No secrets and no network in tests. Inject fakes through `deps`. Never call the real `claude` or the real GitHub, and never write outside a temp dir.
- Plain text: ASCII in code comments and messages, no em dashes, no emojis.
- Small files, named exports, JSDoc on exported functions, no classes unless needed.
- REST only for GitHub (`gh api ...`). No GraphQL.
- Safety properties are not negotiable in a PR: draft PRs only, never merge, never push to the default branch, the harness (not the model) pushes, owner-only triggers.

## Layout

```
lib/        paths, config, ledger, queue, github, guard, exec, ids
worker/     claude runner, run-task, daemon
router/     poll, launchd installer
knowledge/  lessons, wiki, reviewer, prompt templates
fanout/     split an issue into child tasks, post one summary
dashboard/  static HTML report
bin/        agentctl
docs/       architecture, config, security
```

Each module has a `*.test.mjs` next to it using `node:test` and `node:assert/strict`. The shared contracts are in `docs/CONTRACTS.md`; read it before changing a module boundary.

## Running tests

```
npm test
```

or directly:

```
node --test --test-concurrency=1
```

`npm test` runs the globs listed in `package.json`. Make sure that list also includes `bin/*.test.mjs`, otherwise the CLI tests are skipped. To run only some areas:

```
node --test fanout/*.test.mjs dashboard/*.test.mjs bin/*.test.mjs
```

Tests that touch state use `test/helpers.mjs` (`useTempState()` points `SWE_AGENT_STATE` at a temp dir; `fakeGh()` stands in for the `gh` CLI).

## Pull requests

- Keep a PR to one change. Add or update tests with it.
- Describe what changed and why, and how you tested it.
- If you change behaviour that a user sees (config fields, commands, safety checks), update `README.md` and the relevant file in `docs/`.
- Security issues: do not open a public issue. Use GitHub private vulnerability reporting, see `docs/SECURITY.md`.

## Using the agent on this repo

If you enable the agent on a fork of this repo, remember that it will be reading issue text. Only list people you trust in `allowed_actors`.
