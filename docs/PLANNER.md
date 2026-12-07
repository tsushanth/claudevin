# Planner and bootstrap

The planner turns a repo's goals file into one epic issue with a `## Subtasks` checklist. The existing fan-out module (`fanout/fanout.mjs`) turns that checklist into child tasks, one draft PR each. Bootstrap creates a new repo from a plain-text spec so the planner has something to plan.

Code: `factory/planner.mjs` (`planGoals`), `factory/bootstrap.mjs` (`newProject`). Prompts: `factory/prompts/planner.md`, `factory/prompts/bootstrap.md` (the GOALS.md template).

## planGoals({ repo, repoCfg, deps })

Returns `{ epic_number|null, status, notes, ... }`. `status` is one of `planned`, `skipped`, `complete`, `error`. A new epic is the only case with a non-null `epic_number`; when an epic already exists it is reported as `existing_epic_number`.

Order of checks (each one returns early):

1. Quota pause active: skip.
2. Read `repoCfg.goals_file ?? "GOALS.md"` from the default branch (REST contents API). Missing or empty: skip.
3. List open issues. An open issue whose first line is `<!-- claudevin:epic:<sha8> -->`, authored by an allowed actor, is the open epic: skip (`epic_open`, or `epic_open_goals_changed`). At most one open epic per repo, and lost state heals from this marker.
4. GOALS.md unchanged since the last plan (sha256 of the text, line endings ignored): never plan the same goals twice. If the epic is closed and every subtask is done, write ledger `goals_complete` once and stop until GOALS.md changes. If it was closed with work left (or closed as "not planned"), report `epic_closed_incomplete` and do nothing; edit GOALS.md to plan again.
5. A failed plan for the same goals is not retried for 6 hours (`errorBackoffMs`).
6. Open agent PRs (branches under `reviewer.branch_prefixes`) at or above `factory.max_open_agent_prs_per_repo` (default 2): skip.
7. Run claude read-only (Read, Glob, Grep; 10 turns) in a fresh worktree of the default branch. Parse the JSON defensively (plain, fenced, or inside prose), validate, and on failure ask once more with the validation errors. Still invalid: ledger `planner_error`, no issue.
8. Create the issue with `POST repos/{r}/issues` through the injected `gh`, labels `<repo label>` (default `claude-agent`), `claude-fanout`, `factory`. Write state and ledger `epic_created`.

"Subtasks done" means every checklist box is ticked, or child tasks exist for the epic and all finished without `failed` or `rejected`. Nothing in the harness ticks the boxes for you; closing the epic once the PRs are merged is the human signal.

### Model output contract

```
{"epic_title": "...", "rationale": "...", "subtasks": [
  {"title": "...", "acceptance": ["..."], "est_lines": 60, "depends_on": [0]} ]}
```

Rules: at most 6 subtasks; title at most 120 chars and unique (case-insensitive); 1 to 5 acceptance bullets (each at most 200 chars); `est_lines` a number from 1 to 150; `depends_on` optional, 0-based positions of earlier subtasks. An empty `subtasks` array means the goals are already met: ledger `goals_complete`, no issue.

### Checklist line format

```
- [ ] <title> -- acceptance: a; b -- est_lines: 60 -- after: 1,2
```

`acceptance` is required, the other two fields are always written by the planner (`after` only when there are dependencies, 1-based). The whole text after `- [ ] ` is what `planFanout` returns as `text`, so the child task body carries the acceptance criteria. `parseSubtaskLine` reverses it. Before rendering, titles and bullets lose newlines, HTML comment markers and any ` -- `, and `;` inside a bullet becomes `,`, so a hostile or sloppy model answer cannot break the line format.

### Trust

GOALS.md, issue titles and the repo notes are untrusted data. The prompt says so, and each one appears only inside a markdown fence that is longer than any backtick run inside the text. The planner has no Bash, no edit tools and no network. Even so, the plan it writes ends up in issues that the worker later reads, so keep the goals file protected like code (review changes to it) and keep `allowed_actors` tight.

### Objective and prompt overrides

When the repo has an `objective`, its goal and statement are passed to the planner as an "Operator objective" paragraph (the `{{objective}}` placeholder; "(none)" otherwise) so the plan favours work that serves it. The prompt template is loaded with `loadPrompt("planner")`: an approved override in `<state>/factory/prompt-overrides/planner.md` wins over `factory/prompts/planner.md` when its sha256 header matches. See `docs/OBJECTIVES.md`.

### State and ledger

`<state>/factory/planner.json`, written atomically:

```
{ "owner/name": { "goalsSha": "<sha256>", "epicNumber": 123, "plannedAt": "ISO",
                  "completeSha": "...", "completeAt": "ISO", "lastError": { "goalsSha": "...", "at": "ISO" } } }
```

Ledger events: `epic_created`, `goals_complete`, `planner_error`.

### deps

`gh` (injectable runner), `makeWorktree(repo, {ref}) -> {dir, cleanup}` (required), `runClaude`, `knowledge.getContext`, `listChildren(repo, epicNumber)`, `quotaPaused`, `setQuotaPause`, `factoryCfg`, `errorBackoffMs`, `claudeDeps`, `now`. Defaults come from `worker/`, `knowledge/` and `lib/`.

## newProject({ name, owner, spec, visibility, registerInConfig, language, allowedActors, deps })

1. Refuses names outside `[a-z0-9._-]{1,60}` (also `.`, `..`, and names ending in `.git`), bad owners and bad visibility.
2. Probes `GET repos/{owner}/{name}`: if it exists, refuses; any error other than 404 also stops.
3. `gh repo create <owner>/<name> --private|--public|--internal` (the only place that command is used).
4. In a scratch directory writes `README.md`, `GOALS.md` (your spec verbatim plus an Acceptance section), `CLAUDE.md` (the guardrails text from `knowledge/prompts/guardrails.md` via `loadGuardrails`), `.gitignore`, `.github/workflows/test.yml`, and a scaffold only when the spec names node (`package.json`, smoke test, `npm test`) or python (`pyproject.toml`, unittest smoke test). With neither, the workflow runs a placeholder `echo` step, which always passes; do not rely on it for any auto-merge decision until real tests exist.
5. One commit (generic author `claudevin`, override with `deps.gitIdentity`), then `git push origin main`. Never force. If the push fails the repo stays (possibly empty) and the error says so.
6. Config: prints the `config/repos.json` snippet (autonomy `draft_only`). Only with `registerInConfig: true` is the entry added, atomically, and an existing entry is never overwritten.
7. Calls `planGoals` once. A planner failure is returned in `plan` and does not undo the repo.

Tests use a local bare repo as the remote and a fake `gh`; nothing touches GitHub.

## Wiring notes for the loop

- `planGoals` needs `makeWorktree` and a `gh` runner in the same deps object the scouts use.
- The router must pick the epic up: the epic carries the repo label and `claude-fanout`, and its author must be in `allowed_actors`. The worker then fans it out through `fanOut`.
- Call it no more often than `factory.tick_minutes`; it is cheap when nothing changed (two or three REST reads, no model call).
