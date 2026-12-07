---
name: Agent task
about: A small, well specified task for the agent (only works if you are in allowed_actors)
title: ""
labels: claude-agent
assignees: ""
---

<!--
The label above must match `label` in your config. Only issues opened or
labelled by a login in `allowed_actors` are picked up. Everything else is
ignored and never shown to the model.
-->

## Goal

One or two sentences: what should be true when this is done.

## Where to look

Files, directories, or functions that matter. Say what to leave alone.

## Done when

- [ ] Behaviour described above works
- [ ] Existing tests pass, new tests cover the change
- [ ] Diff stays small (the agent rejects diffs over the configured limit)

## Subtasks (optional)

<!--
List up to 6 independent items to split this into separate draft PRs. Delete
this section for a single PR. Checked items are ignored.
-->

- [ ] First independent piece
- [ ] Second independent piece
