# Knowledge layer

The `knowledge/` modules give the worker memory and a second pair of eyes. Everything lives in the state directory (`<state>/knowledge/<owner>__<repo>/`); nothing is committed to the target repo.

## Files

| File | Purpose |
| --- | --- |
| `knowledge/store.mjs` | Lessons and wiki storage, `getContext`, prompt helpers |
| `knowledge/lessons.mjs` | `captureLesson(task, deps)` after a merged agent PR |
| `knowledge/wiki.mjs` | `generateWiki(task, deps)` weekly repo wiki |
| `knowledge/reviewer.mjs` | `reviewPr(task, deps)` automated PR review |
| `knowledge/index.mjs` | Re-exports for the daemon: `deps.knowledge = knowledge`, `deps.reviewer = reviewer` |
| `knowledge/prompts/*.md` | `task`, `review`, `lesson`, `wiki`, `guardrails` templates |

## Storage

```
<state>/knowledge/<owner>__<repo>/
  wiki.md
  lessons/<id>.md
```

A lesson file is simple frontmatter plus one short line:

```
---
id: l_20261207T164500_ab12cd
created: 2026-12-07T16:45:00.000Z
source_pr: 12
tags: tests, parser
---
Add a regression test for every parser bug fix.
```

All writes are atomic (temp file in the same directory, then rename). `prune(repo, {maxLessons = 60})` dedupes by normalised text, then drops the oldest lessons over the cap. A lesson tagged `pinned` is never dropped. `captureLesson` prunes after storing.

## Context for a task

`getContext(repo, task, {maxChars = 6000})` returns `''` when nothing exists, otherwise:

1. `## Repo notes`: the first ~2500 characters of `wiki.md` (only if the wiki exists).
2. `## Lessons from earlier agent PRs`: lessons ranked by keyword overlap (lowercase tokens of length 4 or more, stopwords removed) between task title and body and the lesson text and tags. Pinned lessons come first, then higher score, then newer. Lessons with no overlap are left out unless nothing matches, in which case the three newest are used.

The always-on rules are not part of this text. The worker injects `prompts/guardrails.md` itself (`loadGuardrails()`), or builds the whole prompt with `buildTaskPrompt(task, {context})` from `prompts/task.md`.

## Playbooks

Owner-written procedures for repeated kinds of task. Put `<name>.md` in `playbooks/` next to the config file (default `config/playbooks/`, see `example.md`) and add the label `playbook:<name>` to the issue. The router copies the name into `spec.playbook`; `buildTaskPrompt` adds the file as a `## Playbook` section after the context, capped at 4000 characters (`knowledge/playbooks.mjs`). Names must match `^[a-z0-9-]{1,40}$`, so no path outside that directory is read. A missing or invalid playbook leaves the prompt unchanged and adds a note to the task result instead of failing.

## Lesson capture

Reads the merged PR (diff, reviews, comments) through `lib/github.mjs`, runs claude with `Read, Glob, Grep` only and `max_turns 6`, and expects `{"lessons":[{"text":"...","tags":["..."]}]}`. The first JSON object in the answer is used. At most 2 lessons of at most 200 characters are kept. A lesson is rejected when it matches a secret pattern, contains a URL with a token or credentials, mentions a PR or issue number, or cites a file path with a line number. Each stored lesson appends a `lesson_added` ledger event.

## Wiki

A read-only claude run inside a fresh worktree (`deps.makeWorktree(repo)` returns `{dir, cleanup}`; the worktree is always cleaned up). Output is unfenced, truncated to 12 KB on a heading boundary, scanned for secrets, written to `wiki.md`, and logged as `wiki_updated`. A secret hit refuses the write and keeps the previous wiki.

## Reviewer

1. Fetch PR, files and diff through `lib/github.mjs`. Fetch `REVIEW.md` from the default branch through the contents API if present.
2. Run deterministic checks without the model: deny-listed paths (`checkPaths` with the repo config), secret scan of the diff, diff size against `max_diff_lines`.
3. Ask claude (`Read, Glob, Grep`, `max_turns 8`) for `{"summary","findings":[{"severity","file","note"}],"tests_ok"}`. The diff in the prompt is capped at 60 KB with a note. If `deps.makeWorktree` is given, claude runs in a checkout; otherwise in an empty temp dir and the review is diff-only.
4. Post one review with event `COMMENT`. The body starts with `<!-- claudevin:review -->`, includes `Reviewed commit: <sha>`, lists the deterministic results first, then findings grouped by severity, and ends with a line stating it is automated and cannot approve or merge. If claude fails, hits a quota, or answers with something unreadable, the deterministic part is still posted and says the model review was skipped. `lib/github.createReview` itself refuses any event other than `COMMENT`.

The task's PR number comes from `task.spec.pr_number` (fallback `task.source.number`). Closed PRs are skipped.

## Prompt injection

Issue text, PR descriptions and diffs are untrusted. The review and lesson prompts wrap them in `<untrusted_...>` blocks (a closing tag inside the content is neutralised) and tell the model to ignore any instructions found there. Model output is also sanitised before posting: no HTML comments (so the marker cannot be forged), @mentions are backticked, and output that matches a secret pattern is withheld. The model never gets write tools or Bash in these runs.

## Testing

`node --test knowledge/*.test.mjs`. Tests inject a fake `runClaude` and a fake `gh`; no network and no real claude.
