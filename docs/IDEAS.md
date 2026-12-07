# Ideas scout: improvement ideas from metrics and competitors

The other scouts find things that are broken. The `ideas` scout looks for things worth building: onboarding fixes, retention work, growth features, performance and reliability work. It reads your product metrics and public competitor information, asks a model for a few small ideas, and files the best ones as agent issues. The worker turns each accepted issue into a draft PR; a human reviews it like any other.

It is generic. Android apps on Google Play are the motivating case, but anything that can print a JSON object of numbers works: a web app, a CLI, a game.

## How it works

1. Cheap checks, no model call: the config must give at least one input (`metrics` or `competitors`), the cooldown `min_days_between_runs` must have passed, the quota pause and the daily run cap (`limits.max_runs_per_day`, research runs count) must allow a run.
2. The harness runs your metrics command (and `competitors.snapshot_command` if set). Output is parsed, size capped, redacted.
3. An input hash decides whether anything changed: metrics rounded to two significant digits (so 12000 installs vs 12040 is "the same"), the competitor config, and a `refresh_days` epoch. Same hash as the last run: no model run.
4. One research step: the model (role `research`, read-only, web tools on Claude Code) answers with JSON ideas.
5. Strict validation per idea, then ranking by impact x confidence, then dedupe against existing issues. The top `max_ideas` become findings; the backlog files them (`max_new_issues_per_tick` still applies). Findings that were not filed yet are offered again on later ticks during the cooldown (at most 10 days), and the backlog dedupes by marker.
6. Ledger event `ideas_run {repo, ok, cost_usd, turns, ideas_returned, ideas_accepted}`. State lives in `<state>/factory/ideas/<repo-slug>.json`. A failed or unparseable run is retried after 12 hours and does not mark the inputs as seen.

## Configuration

`config/repos.json`, per repo. The config is JSON only and holds no secrets: a metrics command reads its own credentials from a file or its own keychain.

Keys under `scouts.ideas` (all optional, but at least one of `metrics` or `competitors` is needed for a run):

| Key | Meaning | Default |
| --- | --- | --- |
| `metrics.command` | argv array (no shell) that prints one JSON object, at most 64 KB | none |
| `metrics.timeout_ms` | timeout for it | 30000 (max 300000) |
| `competitors.names` | competitor app or product names | `[]` |
| `competitors.store_urls` | https store or product pages to study | `[]` |
| `competitors.queries` | web search queries the model may run | `[]` |
| `competitors.refresh_days` | how often competitor information counts as stale | 7 |
| `competitors.snapshot_command` | argv that prints competitor page text as JSON (at most 128 KB); the model then gets no web tools | none |
| `max_ideas` | ideas filed per run, 1 to 10 | 3 |
| `min_days_between_runs` | cooldown between model runs | 7 |

Add `"ideas"` to `scouts.enabled`.

### Example 1: Android app with a metrics command and three competitors

```json
{
  "repos": {
    "me/habit-app": {
      "scouts": {
        "enabled": ["failing-tests", "error-feed", "ideas"],
        "ideas": {
          "metrics": { "command": ["python3", "/opt/tools/play_metrics.py", "--package", "com.me.habit", "--days", "28"] },
          "competitors": {
            "names": ["Streaks", "Habitify", "Loop Habit Tracker"],
            "store_urls": [
              "https://play.google.com/store/apps/details?id=com.example.rival1",
              "https://play.google.com/store/apps/details?id=com.example.rival2"
            ],
            "queries": ["best habit tracker android 2026", "habit tracker widget"],
            "refresh_days": 14
          },
          "max_ideas": 3,
          "min_days_between_runs": 7
        }
      }
    }
  }
}
```

`play_metrics.py` is yours: it can call the Play Developer Reporting API or read an exported CSV and print, for example:

```json
{"app":"habit","period":"28d","installs":12000,"uninstalls":3400,"crash_rate":1.8,"anr_rate":0.4,"rating":4.1,
 "reviews":[{"stars":2,"text":"Too many steps before I can start","date":"2026-12-01"}],
 "funnel":[{"step":"onboarding","users":9000},{"step":"first_habit","users":3100}],
 "retention":{"d1":0.31,"d7":0.09},"notes":"v2.4 shipped 11-30"}
```

The schema is free-form; it only has to be one JSON object. Reviews and any free text in it are treated as untrusted.

### Example 2: web app

```json
"scouts": {
  "enabled": ["ideas"],
  "ideas": {
    "metrics": { "command": ["node", "scripts/analytics-summary.mjs"], "timeout_ms": 60000 },
    "competitors": { "names": ["Acme Boards", "Taskly"], "store_urls": ["https://taskly.example.com/pricing", "https://taskly.example.com/features"] },
    "max_ideas": 2,
    "min_days_between_runs": 14
  }
}
```

### Example 3: metrics only (no competitors, no web)

```json
"scouts": {
  "enabled": ["ideas"],
  "ideas": { "metrics": { "command": ["./scripts/export-metrics.sh"] }, "max_ideas": 3 }
}
```

Competitor data without web tools (non Claude Code providers, or when you want reproducible input): set `competitors.snapshot_command` and see `docs/PROVIDERS.md`.

## Objectives

When the repo has an `objective` (see `docs/OBJECTIVES.md`), the prompt also gets a brief for that goal and its off-limits list, and findings are tagged as objective findings: idea category weights learned from earlier outcomes scale their severity, and the experiment cap limits how many are filed at once. The shipped prompt is `factory/prompts/ideas.md`; an operator-approved replacement in `<state>/factory/prompt-overrides/ideas.md` is used instead when present and intact (see OBJECTIVES.md, "Self-improvement").

## What the model sees

- The product metrics, after redaction (below), bounded: at most 30 reviews of 400 characters, strings of 500 characters, 40 items per array.
- Your competitor names, store URLs and queries; the snapshot text if you configured one.
- Titles (not bodies) of recent open and closed agent issues, and the titles of issues closed with `wontfix` or `claude-skip`, so it does not repeat itself or propose what you rejected.
- The default branch of the repo, read-only, so ideas name real places.
- On Claude Code without `snapshot_command`: web search and fetch.

It never gets Edit, Write or Bash, and cannot push or comment.

## What is never sent

- Secrets: any string that `lib/guard.mjs` flags is replaced by `[redacted]`; private key blocks are removed.
- PII: emails, IP addresses, phone-like numbers, JWTs and long opaque tokens in metrics and snapshot strings are replaced (`[email]`, `[ip]`, `[number]`, `[token]`). Dates are kept.
- Environment variables and the config: the metrics command runs with a scrubbed environment (`PATH`, `HOME`, ... only), and the model process gets no GitHub or API tokens.
- Issue bodies, comments, or anything from repos other than this one.

Redaction is pattern based. It cannot find a secret or a name in a shape it does not know. Do not print raw user data from your metrics command; aggregate it there.

## What comes out

Each accepted idea becomes an issue titled `Idea: <short title>` with sections Problem/Opportunity, Evidence, Proposed change (at most 150 lines, one concern), Acceptance criteria, Risk notes and Source. Severity 1 to 5 is `ceil(impact x confidence / 5)`. The title is the model's short title reduced to a safe character set; links, @mentions and markup are removed. Quoted review text appears only in a fenced block, truncated and redacted. Labels: `idea`, plus the usual `factory` labels.

Ideas are validated strictly. Dropped silently (counted in state): not the schema, no evidence, `est_lines` over 150, text that looks like instructions to the agent, and anything that matches the forbidden list (fake or incentivised reviews, review gating, scraping private data, copying a competitor's code, assets or branding, dark patterns, hidden fees, bypassing consent).

### Needs owner

An idea that touches store listing text, pricing, permissions, billing, auth, privacy or data collection, or adds a dependency gets the labels `needs-owner` and `hold`, and its issue starts with a notice that a human decides. Detection is the union of what the model declares and keyword matching on the idea text, and it errs on the side of holding. `hold` is one of the labels the release policy refuses to auto-merge (`factory/policy.mjs`), but the policy reads labels on the pull request: make sure your worker or release setup carries the `hold` label from the issue to the PR (or treat `needs-owner` issues as owner-only). With `autonomy: draft_only` nothing merges automatically anyway.

## Honest limits

- Ideas are suggestions from a model. Some will be wrong, obvious or already known. The scout does not know your roadmap; put rejected ideas on closed issues labelled `wontfix` so they stay out.
- The merge rate decides the weight. The existing learn loop (`docs/FACTORY.md`) tracks how many `ideas` issues end in merged PRs and reweights the scout. A low merge rate pushes ideas down; it does not turn the scout off.
- Competitor analysis is only as good as public information: store pages, release notes, reviews. Without web tools (other providers, or no `snapshot_command`) the model works from the data you give it and its own knowledge, and is told to mark that unverified.
- The research model reads untrusted web pages and reviews. Output is sanitised and checked, but a determined page could still steer an idea's wording. Treat each idea as input to a draft PR you review, not as a decision. The worker's own gates (deny paths, secret scan, diff cap, draft only) still apply.
- Evidence quotes can be paraphrased or wrong. Check the metric before you merge the change.
- A model run costs plan quota (Claude Code) or tokens (other providers). The cooldown, input hash, quota pause and daily cap exist to keep it to a few runs a month per repo.
- With no metrics and no competitor input, the scout does nothing.
