# Objectives: improve the product toward a stated goal

Without an objective the factory fixes what is broken (scouts) and builds what `GOALS.md` says (planner). With an objective you tell it what you want the product to achieve, for example "reach $500 MRR", "get more installs" or "match the features of Rival", and it works toward that goal, checks whether each change moved a number you chose, learns which kinds of change work, and proposes improvements to its own method. Everything is off until you add the keys below to a repo.

## The model

```
objective (config) --> hypotheses --> experiments --> measure --> learn --> propose
   goal, statement,     ideas and       one merged     metric     weights     changes to
   metric, horizon      parity gaps     factory PR     command    by category prompts and
                        (small issues)  at a time      before     (automatic) priorities,
                                                       and after              for a human
```

1. **Objective.** `objective` in `config/repos.json` names a goal, a plain-language statement and a metric command that prints a number. See below.
2. **Hypotheses.** The `ideas` scout and the `feature-parity` scout get a goal-specific brief (what to favour for revenue, acquisition, parity, retention, quality) and a list of things that are off limits. The planner gets the statement as context when it plans from `GOALS.md`. Findings are tagged with the objective and filed as normal agent issues; a human still reviews every PR.
3. **Experiments.** When a factory PR that came from such an issue merges, the loop records an experiment: the merge time, the idea category, the metric value before, and a judging date `horizon_days` later (default 28). At most `max_active_experiments` (default 2) run per repo; at that cap the backlog files no new objective issues, so the results stay readable.
4. **Measure.** At most every 6 hours the loop runs your metric command (argv, no shell, 15 s timeout, 64 KB cap, scrubbed environment). Only a number at the configured path is used; the rest of the output is ignored. At the judging date the factory takes a fresh reading and compares: a change must exceed `max(1% of the starting value, noise_floor)` in the wanted direction to be a **win**, in the other direction a **loss**; anything smaller is **inconclusive**. The outcome is written to the ledger as `objective_outcome`.
5. **Learn.** Outcomes reweight idea categories automatically (`byCategory` in `weights.json`): wins raise a category's weight, losses lower it, inconclusive results are neutral, within the same 0.2 to 1.5 range as the other weights and only after at least 3 outcomes in 60 days. The scouts multiply the severity of their findings by it. A loss never reverts anything: it opens an issue labelled `needs-owner` (and not the agent label) that proposes the revert with the numbers.
6. **Propose.** With `self_improve.enabled`, once a week a read-only model step reads what won, what lost, why releases were blocked and what reviews found, and proposes small changes to how the factory works. See "Self-improvement" below.

## Goals

| `goal` | What the briefs favour |
| --- | --- |
| `revenue` | conversion to paid (paywall clarity, fewer steps), pricing and packaging tests (held for you), retention of paying users, fewer refund causes, a reliable purchase and restore flow |
| `user_acquisition` | onboarding, share and invite loops, store listing and ASO suggestions (held for you), referral, rating prompts done honestly, faster first launch |
| `feature_parity` | close the most valuable gaps against a named benchmark app, smallest first, in an original implementation. Runs the `feature-parity` scout (needs `benchmark`) |
| `retention` | habit loops the user chose, respectful opt-in notifications, crash and ANR fixes on everyday screens, return-user funnel drop-offs |
| `quality` | crashes and ANRs, performance, recoverable error states, tests around fragile code |
| `custom` | whatever most directly moves your stated metric, in the smallest safe steps |

Every brief lists what is **off limits**, whatever the goal: deceptive and dark patterns, fake or bought or gated reviews and ratings, scraping private data, copying a competitor's code, assets, text or branding, collecting more personal data than a feature needs, and anything illegal or against store policy. Ideas that match are dropped by the validation in `factory/scouts/ideas.mjs`, not just discouraged in the prompt. Ideas that touch store listing text, pricing, billing, permissions, privacy, auth or new dependencies are filed with the labels `needs-owner` and `hold`.

## Configuration

Per repo in `config/repos.json`. Both blocks are optional; the default is off.

```json
"objective": {
  "goal": "revenue",
  "statement": "reach $500 MRR from the pro subscription",
  "metric": { "name": "MRR", "command": ["node", "scripts/mrr.mjs"], "path": "data.mrr", "direction": "up", "baseline": 120, "target": 500, "noise_floor": 5 },
  "benchmark": { "name": "Rival", "store_url": "https://play.google.com/store/apps/details?id=com.rival", "urls": ["https://rival.example/features"], "snapshot_command": ["node", "scripts/rival-snapshot.mjs"] },
  "horizon_days": 28,
  "max_active_experiments": 2,
  "categories": ["onboarding", "monetization"]
},
"self_improve": { "enabled": false, "scopes": ["priorities", "prompts"], "retro_every_days": 7 }
```

| Key | Meaning | Default |
| --- | --- | --- |
| `objective.goal` | `revenue`, `user_acquisition`, `feature_parity`, `retention`, `quality` or `custom` | required |
| `objective.statement` | what you want, in plain language, at most 500 characters. No secrets | required |
| `objective.metric.name` | label used in issues and the digest | required with a metric |
| `objective.metric.command` | argv array (no shell) that prints JSON. It reads its own credentials from a file or keychain | required with a metric |
| `objective.metric.path` | dot path to a number in that JSON, for example `data.mrr` or `rows[0].value` | required with a metric |
| `objective.metric.direction` | `up` (more is better) or `down` (less is better) | required with a metric |
| `objective.metric.baseline`, `target` | numbers, used for the progress percentage in the digest and shown to the model | none |
| `objective.metric.noise_floor` | smallest change that counts, in metric units. The 1% rule always applies too | 0 |
| `objective.benchmark` | `{name, store_url?, urls?, snapshot_command?}`; https URLs only. `snapshot_command` prints the benchmark's page text as JSON (at most 128 KB) and the model then gets no web tools | required for `feature_parity` |
| `objective.horizon_days` | how long after a merge to wait before judging (1 to 365) | 28 |
| `objective.max_active_experiments` | running experiments per repo (1 to 10) | 2 |
| `objective.categories` | idea categories to focus on (others are damped, not forbidden) | all |
| `self_improve.enabled` | weekly self-improvement proposals | false |
| `self_improve.scopes` | subset of `priorities`, `prompts`. `guardrails` is rejected by config validation | both |
| `self_improve.retro_every_days` | how often | 7 |

A metric is required for every goal except `feature_parity` (which can run without one; without a metric experiments end as inconclusive "no_metric" and the digest shows parity coverage instead). The `ideas` scout still needs its own inputs (`scouts.ideas.metrics` or `competitors`, see [IDEAS.md](IDEAS.md)) and must be in `scouts.enabled`; add `feature-parity` to `scouts.enabled` for the parity goal.

### Example 1: revenue for a subscription app

```json
"your-org/habit-app": {
  "scouts": { "enabled": ["failing-tests", "ideas"], "ideas": { "metrics": { "command": ["python3", "/opt/tools/play_metrics.py"] } } },
  "objective": {
    "goal": "revenue",
    "statement": "reach $500 MRR from the pro subscription",
    "metric": { "name": "MRR", "command": ["python3", "/opt/tools/revenue_metrics.py", "--app", "habit"], "path": "mrr_usd", "direction": "up", "baseline": 120, "target": 500, "noise_floor": 5 },
    "horizon_days": 28,
    "categories": ["onboarding", "retention", "monetization"]
  },
  "self_improve": { "enabled": true }
}
```

`revenue_metrics.py` is yours: it calls your billing provider's reporting API with credentials from a file and prints `{"mrr_usd": 180.0, "active_subscribers": 31}`. Pricing, paywall and billing ideas are filed with `needs-owner` and `hold`: you decide, the factory proposes.

### Example 2: user acquisition

```json
"objective": {
  "goal": "user_acquisition",
  "statement": "reach 2000 new installs a month without paid ads",
  "metric": { "name": "Installs, last 28 days", "command": ["python3", "/opt/tools/play_metrics.py"], "path": "installs", "direction": "up", "target": 2000 },
  "horizon_days": 42
}
```

Store listing text and ASO ideas arrive as `needs-owner` issues, never as automatic changes. Rating prompts are only proposed in the honest form (after a success, never gated on a good rating).

### Example 3: feature parity against a named benchmark app

```json
"scouts": { "enabled": ["feature-parity", "failing-tests"] },
"objective": {
  "goal": "feature_parity",
  "statement": "match Rival's capture and export features so users stop leaving for it",
  "benchmark": { "name": "Rival Notes", "store_url": "https://play.google.com/store/apps/details?id=com.rival.notes", "urls": ["https://rival.example/features", "https://rival.example/changelog"] },
  "metric": { "name": "Uninstalls, last 28 days", "command": ["python3", "/opt/tools/play_metrics.py"], "path": "uninstalls", "direction": "down" },
  "horizon_days": 28
}
```

The `feature-parity` scout builds a feature matrix of the benchmark (store listing, changelog, help pages, or `snapshot_command` text) against this repo's code, files the top gaps (at most 3 per run, runs at most weekly, unchanged inputs wait 14 days) as `Parity: ...` issues with evidence links to your configured benchmark pages, and keeps the matrix so the digest can say "14 of 20 benchmark features covered". Benchmark pages are untrusted data: fenced, redacted, read by a model with no write tools. It proposes your own original take on a capability; copying the benchmark's code, assets, text or branding is on the off-limits list and is dropped.

## Self-improvement

The factory may keep learning on its own and may propose changes to its own method. It may not change its own guardrails.

`self_improve.enabled` runs, once per `retro_every_days` (the first tick only starts the clock), a read-only model step (role `plan`, no tools that write) over a ledger summary. Proposals are written to `<state>/factory/proposals.md` and listed by `agentctl factory proposals`. Each has an id, a scope, evidence, the proposed change and the expected effect. There are three kinds:

- **`priorities`**: which kinds of change to favour or avoid. Applied automatically, but only through the weights described above, so this step just reports them.
- **`prompts`**: a full replacement for one of `ideas`, `planner`, `feature-parity`, `self-improve` (the files in `factory/prompts/`). It is never applied directly. It is put to the human approval gate (`gate({action: "self_change"})` in `factory/oversight.mjs`, which always asks a human for this action whatever the oversight mode): an approval issue shows the diff, the evidence and the sha256, bound to that exact text. Only after an approver answers `/approve` is the text written to `<state>/factory/prompt-overrides/<name>.md`, with a header recording the approval URL and the sha256 of the body. A replacement must keep every `{{placeholder}}` of the shipped prompt and its safety instructions, or it is rejected before anyone is asked. The previous override is kept in `prompt-overrides/history/`. Prompt loaders read the override when present and intact (a body that does not match its recorded sha256 is ignored) and fall back to the shipped file. Overrides apply to every repo the factory serves. `agentctl factory rollback-prompt <name>` (human-run) restores the previous override, or the shipped prompt.
- **guardrail ideas** ("allow more paths", "raise autonomy", "disable the secret scan", anything about allowlists, deny paths, autonomy, oversight or config): written under "For a human only: not actionable by the factory". There is no code path from such a proposal to `config/repos.json`, allowlists, deny paths, autonomy or oversight settings. The module writes only through `factory/factory-fs.mjs`, which refuses any path outside `<state>/factory/`, a test fails if it calls a file-writing function directly, and any proposal whose text reads like a guardrail change is routed to this section whatever scope the model claimed.

## What is automatic and what needs a human

| Step | Who |
| --- | --- |
| Reading the metric, recording experiments, judging them | automatic |
| Reweighting idea categories from outcomes | automatic |
| Filing objective issues (ideas, parity gaps) | automatic, within the experiment cap and the normal issue caps |
| Reviewing and merging the PRs | human, unless your `autonomy` and policy allow a low-risk merge (docs and tests only) |
| Ideas touching pricing, billing, listing text, permissions, privacy, auth, dependencies | human decides (`needs-owner`, `hold`) |
| Reverting a change that lost | human (the factory only opens a proposal issue) |
| Proposals about priorities | automatic through weights; reported in `proposals.md` |
| Changes to a factory prompt | human approval through the oversight gate, then automatic install; human rollback |
| Changes to guardrails, allowlists, deny paths, autonomy, oversight, config | human only. Never self-applied, never proposed through an apply path |

How much of this a human sees and when is the oversight layer's job (`oversight` in the config, the approval issues and the digest, see [OVERSIGHT.md](OVERSIGHT.md) if present in your checkout). `objectiveProgress` feeds the digest: goal, metric, baseline, latest, target, percent toward target, experiment counts, best and worst category.

## Honest limits

- **Small numbers are noise.** With a few hundred users a metric moves for reasons unrelated to any change. The 1% rule and `noise_floor` keep the factory from calling noise a win, but most experiments on a small app will be inconclusive, and a "win" can still be luck. Set `noise_floor` from how much your metric moves in a quiet week.
- **Confounders.** Several changes inside one horizon, releases, seasons, press, marketing and store changes all move the metric. `max_active_experiments` limits the overlap; it does not remove it. The horizon starts at the merge, not at the release: for a mobile app with a slow release cycle, lengthen `horizon_days`.
- **No causation.** The factory measures what happened after a change. It cannot prove the change caused it, and a loss proposal is a prompt for you to look, not a verdict.
- **The metric is only as good as the command.** A command that returns a stale or wrong number gives wrong lessons. A failing command leaves experiments running for a week past their date, then marks them inconclusive.
- **Learning is slow and coarse.** Weights are per idea category, need at least 3 outcomes inside 60 days, and with one or two experiments a month they will mostly stay neutral.
- **It only measures what it filed.** Only merged PRs from objective-tagged issues become experiments. Your own merges and epics from `GOALS.md` are not measured.
- **Ideas are model suggestions.** The off-limits list is enforced by pattern matching on the answer and by human review of the PR, and pattern matching can miss. Review the PRs; keep `autonomy` at `draft_only` until the "would merge" notes match your judgement.

## State and events

State lives under `<state>/factory/`: `objective/<repo-slug>.json` (snapshots, experiments), `feature-parity/<repo-slug>.json`, `self-improve/proposals.json`, `self-improve/pending/`, `prompt-overrides/` (and `history/`), `weights.json` (`byCategory`), `proposals.md`.

Ledger events: `objective_metric {repo, name, value}`, `objective_change_recorded`, `objective_change_unmeasured` (merged beyond the experiment cap), `objective_outcome {repo, id, category, delta, verdict}`, `feature_parity_run`, `self_improve_run`, `self_improve_proposed`, `prompt_override_installed`. `scout_issue_created` gains `objective` and `category` for objective-tagged issues.
