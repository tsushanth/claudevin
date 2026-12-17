# Autonomy

Per repo, `autonomy` is one of four strings. Any other value is a config error. `auto_merge_low_risk` is the base rung; `auto_merge_tested` and `auto_merge_verified` each add a different, stricter rung for medium-risk PRs on top of it. They are siblings: a repo picks one, and one does not include the other.

| Value | Meaning |
| --- | --- |
| `draft_only` (default) | Nothing merges without a human. The factory only records decisions and posts notes. |
| `auto_merge_low_risk` | The harness merges only PRs that pass every gate in `factory/policy.mjs`. |
| `auto_merge_tested` | Everything `auto_merge_low_risk` does, plus a second, much stricter rung for MEDIUM-risk PRs that come with hard test evidence. See [The tested rung](#the-tested-rung-auto_merge_tested). |
| `auto_merge_verified` | Everything `auto_merge_low_risk` does, plus a rung for MEDIUM-risk PRs that carry a verification record posted by a machine that can build and test (a phone, an Android toolchain). See [The verified rung](#the-verified-rung-auto_merge_verified). |

Everything defaults to doing nothing. A repo that never sets `autonomy` never has a PR merged,
marked ready, reverted or deployed by this code.

## What draft_only does

For each open agent PR (same repo, agent branch prefix, allowed author) `releaseTick`:

- records a `release_decision` event (`would_merge` or `blocked`, with the gate codes and reasons)
- posts at most ONE comment per head sha, starting with `<!-- claudevin:note -->`, saying what
  it would have done and why or why not. It waits until the answer is final (no review yet, checks still
  running or a recent push are "not yet", not a verdict)
- never calls `gh pr ready`, never merges, never runs a deploy command

Run in this mode first. Read the notes for a few weeks. Enable autonomy only when "would merge" matches
what you would have merged yourself.

## The gates

`mayAutoMerge` is a pure function. Every failing gate adds a reason; one failing gate blocks.

| Code | Gate |
| --- | --- |
| `autonomy_draft_only` | repo autonomy must be `auto_merge_low_risk` |
| `breaker_tripped` | circuit breaker for the repo must not be tripped |
| `fork_pr` | head branch is in the same repo as the base |
| `author_not_allowed` | PR author is in `allowed_actors` |
| `branch_prefix` | head branch starts with a `reviewer.branch_prefixes` entry and is not the default branch |
| `revert_pr` | revert PRs (`claude/revert-*`) always need a human |
| `base_branch_mismatch`, `pr_not_open`, `bad_head_sha`, `not_mergeable` | targets the default branch, open, valid sha, no conflicts |
| `hold_label` | no `hold` or `do-not-merge` label |
| `changes_requested` | no standing "changes requested" review |
| `risk_not_low` | `classifyRisk` returned `low` |
| `recently_updated`, `clock_unknown` | the PR has not changed in the last 10 minutes (lets CI start) |
| `no_review` | a harness review by an allowed actor exists (the review marker alone is not trusted) |
| `stale_review` | that review is for the CURRENT head sha |
| `review_incomplete` | the review includes a model review (a skipped model review is not clean) |
| `blocker_finding`, `major_finding` | no blocker or major findings |
| `review_checks_failed`, `tests_failed` | deterministic review checks passed; review does not say tests fail |
| `tests_marker_failed` | the worker did not record failing tests |
| `checks_unavailable`, `checks_failing`, `checks_pending` | every check on the head sha succeeded (skipped and neutral count as passing) |
| `no_tests_evidence` | with no checks at all, the worker marker `<!-- claudevin:tests=pass -->` must be present |

(`autonomy_draft_only` also accepts `auto_merge_tested` and `auto_merge_verified`, which include this rung.)

`require_reviewer_clean: false` relaxes only the findings gates (`review_incomplete` through
`tests_failed`). A current review by an allowed actor is still required.

### Risk

`low` needs every file (both names, for a rename) to match `release.low_risk_globs` (default: tests, docs,
markdown), no deny path, no dependency manifest, lockfile, workflow or CI file, and at most
`release.max_low_risk_lines` changed lines. `high` is any deny path, CI file, lockfile, migration,
auth or secret-like path, an incomplete file list, or more than 3x the line cap. Everything else is
`medium`. Only `low` can auto-merge. Test files are code: keep the low-risk globs tight.

### The test marker (worker)

For repos without CI the policy relies on a marker the worker writes at the top of the PR body, right
after `<!-- claudevin:pr -->` and before the first `## ` heading:
`<!-- claudevin:tests=pass -->` or `<!-- claudevin:tests=fail -->`. A marker anywhere else
(for example inside the model's summary) is ignored. Until the worker writes it, repos with no CI never
auto-merge, which is the safe failure.

### Actions jobs that never ran (billing) and `local-ci`

Owner decision 2026-12-17. While the account's GitHub Actions billing is broken, every workflow job "fails" without
running: the check run's conclusion is `failure`, its one annotation says "The job was not started because recent
account payments have failed or your spending limit needs to be increased", and its job has no steps. A local runner on
the mini runs the same steps and reports a commit status with context exactly `local-ci`.

`lib/billing-checks.mjs` flags such a check run only when both hold (the billing annotation AND zero steps); any read
error leaves it a plain failure. In every check gate above and below (and in the deploy notes' "CI passed"), a flagged
run takes the state of the newest `local-ci` status on the same sha: `success` removes it, `pending` makes it pending,
`failure`/`error` make it a failure, and with no `local-ci` status it stays a failure. Every other check run is read as
before. The review auto-fix loop, the tag keeper and the `ci-failures` scout never treat a billing-only failure as
something to fix; a `local-ci` failure is a real failure and is.

## The tested rung (`auto_merge_tested`)

Why it exists: in the first dry runs nearly every PR was medium risk (it touches source, not just tests and docs), so the
low-risk rung merged nothing. This rung lets a medium PR merge, but only on hard evidence, never on the model's say-so.
It is off everywhere by default, per repo opt-in by config only, and no code ever raises a repo to it.

Policy id `auto_merge_tested/v1`, a different id from `auto_merge_low_risk/v1`. A medium-risk PR is routed to this rung;
low-risk PRs still use the low rung, high-risk PRs never auto-merge. `mayAutoMergeTested` is a pure function; every
failing gate adds a code and a reason, and anything unknown or missing blocks.

### Gates (all of them, in addition to every non-risk gate above)

| Code(s) | Gate |
| --- | --- |
| `autonomy_not_tested`, `breaker_tripped` | repo autonomy is `auto_merge_tested` and the breaker is not tripped |
| `risk_not_medium` | `classifyRisk` returned `medium` (it also returns `high` for an unknown or truncated file list) |
| `no_test_commands`, `post_merge_check_missing`, `revert_disabled` | the repo has `test_commands`, `release.post_merge_check` re-runs every one of them on the merge commit, and `revert_on_failure` is true (also a config error at load time) |
| `tests_marker_missing`, `tests_marker_failed` | the worker marker `<!-- claudevin:tests=pass -->` is in the trusted PR header |
| `tests_not_on_head` | the header also carries `<!-- claudevin:tests-sha=<40 hex> -->` and it equals the CURRENT head sha. A later push, or an old PR from before this marker existed, is therefore "not tested" |
| `checks_unavailable`, `checks_failing`, `checks_pending`, `checks_not_success` | every check on the head sha is `success` (skipped and neutral do NOT count here, unlike the low rung) |
| `ci_not_reported` | no check ran on the head sha: allowed only when the repo is known to have NO `.github/workflows` at that sha. A repo that has workflows but shows no check, or where that cannot be read, is blocked |
| `review_incomplete`, `blocker_finding`, `major_finding`, `review_checks_failed`, `tests_failed`, `stale_review`, `no_review` | a harness review by an allowed actor exists for the current head sha, includes the model review, has zero blocker and zero major findings and all deterministic checks passed. `require_reviewer_clean: false` is ignored on this rung, and a missing count counts as a finding |
| `pr_too_old`, `age_unknown` | the PR was created at most `release.tested.max_age_days` (default and maximum 7) days ago |
| `not_mergeable`, `recently_updated`, `clock_unknown` | GitHub says `mergeable: true` (not "unknown"), and nothing changed in the last 10 minutes |
| `diff_too_large`, `too_many_files` | at most `release.tested.max_changed_lines` (default 120, ceiling 400) changed lines and `max_files` (default 5, ceiling 20) files |
| `file_list_incomplete`, `no_files` | the file list matches the PR's own file count and every entry has a name and line counts (fail closed) |
| `sensitive_path` | no file (either name of a rename) is a sensitive path, see below |
| `diff_without_tests`, `tests_weakened`, `tests_disabled`, `no_source_change` | test evidence, see below |
| `owner_category` | `classifyChange` says the PR is not an ordinary change: it touches the factory itself, a restricted area (store listing, pricing, billing, permissions, privacy, dependencies, auth) or carries a needs-owner label |
| `daily_cap_reached`, `daily_cap_unknown` | no medium PR was auto-merged in this repo in the last 24 hours (rolling, counted from `auto_merged` events with this policy id) |

### Sensitive paths (refused outright)

Everything `classifyRisk` calls high (deny paths, CI and workflow files, lockfiles, migrations, auth and secret-like names)
plus: dependency manifests; billing, payment, subscription, purchase, paywall, pricing, Stripe and RevenueCat code;
analytics, telemetry, tracking and crash-reporting code; privacy, consent, GDPR, cookie and legal files; store listing and
release files (`fastlane`, store metadata and screenshots, `release*`, `deploy*`, Android manifest, Info.plist,
entitlements, Xcode project files); permission and build or infra config (Dockerfile, fly.toml, wrangler, Makefile,
gradle, CODEOWNERS, dependabot); hidden files and directories (anything starting with a dot); generated, minified,
vendored and binary files. Matching is by substring on the path with separators removed (so `InAppPurchase.swift` and
`in_app_purchase.py` both hit) plus camelCase-aware tokens for auth and secret names. It is deliberately broad: a false
positive costs one human merge, a miss costs a bad one. `classifyRisk` itself is unchanged, so the low rung behaves
exactly as before.

### Test evidence (conservative rule)

The worker's passing marker proves the repo's suite passed on the head sha. That does not show the suite exercises the
changed code, so the diff must also carry tests. Rule A (default), all of:

1. every changed source file has a changed test file of the same name (`x.mjs` with `x.test.mjs`, `x.spec.*`, `x_test.*`,
   `test_x.*`, `XTest.*`), and every source file is a code file (a changed `.css`, `.json`, `.html` cannot be matched by name);
2. the changed test files add at least 3 lines, at least one added line looks like an assertion (`assert`, `expect`,
   `should`, `toBe`...), and test additions are at least a quarter of the changed source lines;
3. tests are not weakened: no test file is deleted, test files do not lose more lines than they gain, and no added line
   skips, disables or focuses a test (`it.skip`, `.only`, `xit`, `@Ignore`, `pytest.mark.skip`...);
4. there is at least one changed source file (a PR with nothing but tests and docs is the low rung's job).

Rule B is opt-in (`release.tested.counterpart_coverage: true`): when the diff has no tests, a PR still qualifies if EVERY
changed source file has a counterpart test file already in the repo at the head sha (same directory, an adjacent
`test`, `tests` or `__tests__` directory, or for non-generic names a top-level test directory). That is a name match,
not measured coverage; use it only for repos whose suite is organised file-for-file. If the repo file list cannot be
read it counts as no evidence.

### Breaker, revert and deploys

Same machinery as the low rung (post-merge check in a fresh worktree of the merge commit, draft revert PR on failure,
`<state>/factory/breaker.json`, only a human re-arms), with a stricter threshold: ONE medium-rung auto-merge that fails
its post-merge check or is reverted (by the harness or by hand) in 7 days trips the breaker and the whole repo goes back
to `draft_only`. Failures of low-rung merges at this level still need two. The harness never runs `deploy_command`
after a medium-rung merge (it records `deploy_not_for_medium_risk`); a human ships it. Oversight is unchanged: with the
default `approve_key_actions` the merge still waits for `/approve`.

### Dry run and how to enable

With `draft_only` or `auto_merge_low_risk`, every medium-risk PR also gets a `release_decision` event with
`policy: "auto_merge_tested/v1"` (`would_merge` or `blocked`, with codes and the `scope` stats). The existing low-rung
decisions keep their own policy id and the weekly retro and self-improve counts ignore the tested ones. The would-merge
note on the PR gets one extra sentence when the tested rung would also merge it. Count them:

```
grep '"policy":"auto_merge_tested/v1"' <state>/ledger.jsonl | grep -c '"decision":"would_merge"'
```

Enable only after reading those decisions for a while, one repo at a time:

```
"autonomy": "auto_merge_tested",
"test_commands": [["npm", "test"]],
"release": { "post_merge_check": [["npm", "test"]], "revert_on_failure": true, "tested": { "max_changed_lines": 120, "max_files": 5 } }
```

The worker must be the version that writes the `tests-sha` marker, or no PR can qualify. Pushes added to an existing PR
branch do not refresh the marker, so such a PR stays blocked until a human merges it.

## The verified rung (`auto_merge_verified`)

Why it exists: the host that runs the router, worker and release policy (a Mac mini that is always on) cannot build an
Android app or run it on a phone, and a laptop that can may be asleep. A PR should not wait for a person where the person
cannot give anything the machines cannot: the only reason to wait is `draft_only`. So the machine that CAN verify
attaches a **verification record** to the PR, and the policy on the always-on host does the merging. A person is still
needed for what only a person can decide (the owner-category floor below).

It is off everywhere by default and opt-in per repo by config only (`"autonomy": "auto_merge_verified"`). A repo on any
other level never reads a verification record, and nothing here ever raises a repo to this level.

Policy id `auto_merge_verified/v1`. Low-risk PRs still use the low rung (with its own policy id); high-risk PRs never
auto-merge; a medium-risk PR is routed to this rung. `mayAutoMergeVerified` is a pure function; every failing gate adds a
code and a reason, and anything unknown or missing blocks. This level does not also run the tested rung or its dry run.

### The verification record

A PR comment that STARTS with this marker line, followed by free text:

```
<!-- claudevin:verified sha=<full 40 character head sha> kind=<device|tests> result=<pass|fail> -->
Pixel 8, Android 15: install, sign-in, record, playback and export all ok.
```

- `kind=device`: the change ran on a real device. `kind=tests`: the repo's build and tests ran on a machine that can.
- A record that also states the build succeeded (a `kind=tests` pass, or a `kind=device` pass with the line
  `Built with assembleDebug at this sha.` on its own line after the marker) additionally lets the policy forgive
  `build_settled` Major findings, see below.
- The marker alone is never trusted. The comment must be written by an actor in the repo's `allowed_actors`, the same
  trust rule the review marker uses; a marker pasted by anyone else is ignored. A marker that is not the first thing in the
  comment (quoted, or in the middle of text) is not a record.
- It only counts when `sha` equals the PR's CURRENT head sha. A newer push invalidates every earlier record.
- Per `kind`, the newest record for the head sha wins (by comment time): a later `pass` answers an earlier `fail`, a later
  `fail` beats an earlier `pass`. If the latest record of any kind is `fail`, the verification has failed.

### Gates (all of them, in addition to every non-risk gate of the low rung)

| Code(s) | Gate |
| --- | --- |
| `autonomy_not_verified`, `breaker_tripped` | repo autonomy is `auto_merge_verified` and the breaker is not tripped |
| `risk_not_medium` | `classifyRisk` returned `medium`. High risk never merges here (it is handled, and refused, by the low rung as `risk_not_low`) |
| `revert_pr`, `hold_label`, `branch_prefix`, `base_branch_mismatch`, `fork_pr`, `author_not_allowed`, `pr_not_open`, `changes_requested` | same as the low rung: revert PRs never, held PRs never, the head is an agent branch and never the default branch, same-repo author in `allowed_actors` |
| `revert_disabled` | `release.revert_on_failure` is true (also a config error at load time, see below) |
| `no_verification` | no verification record by an allowed actor exists (also: the comments could not be read) |
| `stale_verification` | records exist, but none for the current head sha |
| `verification_failed` | the latest record of some kind for the current head sha says `result=fail` |
| `no_review`, `stale_review`, `review_author_not_allowed`, `review_incomplete`, `review_checks_failed`, `tests_failed` | a harness review by an allowed actor exists for the current head sha, includes the model review, passed its deterministic checks and does not say the tests fail. `require_reviewer_clean: false` is ignored on this rung, and a missing count counts as a finding |
| `blocker_finding` | zero Blocker findings, always. A Blocker is never forgiven, even one that only says "could not build" |
| `major_finding` | zero Major findings, EXCEPT Majors of two forgivable classes (`unverifiable`, `build_settled`), which are forgiven only while a valid record exists (see below). The blocked reason says how many of each were forgiven |
| `checks_unavailable`, `checks_failing`, `checks_pending` | checks are readable, none failing, none still running. Skipped and neutral checks pass. No checks at all is fine: the record is the evidence |
| `tests_marker_failed` | the worker did not record failing tests (the worker's passing marker is not required here) |
| `not_mergeable` | GitHub says `mergeable: true` (not "unknown") |
| `recently_updated`, `clock_unknown` | nothing changed on the PR in the last 10 minutes. A record comment is activity, so a merge follows the record by at least 10 minutes |
| `owner_category` | `classifyChange` says the PR is an ordinary change: it does not touch the factory itself, a restricted area (store listing, pricing, billing, permissions, privacy, dependencies, auth) or carry a needs-owner label. A person decides those, whatever a device showed |

Forgivable Majors, two classes, both only against a valid verification record for the current head sha (no record, a
stale one or a failed one forgives nothing). In both, when the `#### Major (n)` count does not match the bullets that
could be read, nothing counts, and a class never counts a finding the other class already took. Blockers are never
forgiven, and neither class touches any other gate (deterministic checks including deny-listed paths, secret scan and diff
size; CI; mergeability; the owner-category floor; the breaker; `revert_on_failure`).

1. `unverifiable`: the same conservative text heuristic the review auto-fix loop uses (`isUnverifiableFinding` in
   `router/autofix.mjs`: "nothing was compiled or tested", "could not build", "the sandbox blocked the shell") plus one
   rule on top: a bullet longer than 400 characters never counts (a real defect can sit next to the disclaimer).
2. `build_settled`: a finding whose only point is "this was never compiled / assumes this API, signature or type exists",
   which a successful build of exactly this commit answers (example: "Nobody has compiled this. The diff assumes
   `QueueManager.contains(id)` exists with this exact signature ... Run `./gradlew :app:compileDebugKotlin`"). It is
   decided by `isBuildSettledFinding` in `factory/policy.mjs` and is stricter than class 1 in what it demands, and larger
   in length (cap 1000 characters, because these findings are wordy):
   - EVERY sentence must be a "nobody compiled / could not confirm / could not run Gradle" statement, an assumption
     that an API, method, property, signature, type, import or nullability exists, a compile doubt in plain words (a
     missing import, "won't compile", "neither will compile", "only compiles if"), an instruction to run the build or
     check the API or imports, or "the same applies to <files>"; at least one must be of the first three kinds (widened
     2026-12-15 at the owner's request).
   - A finding about a test source file (`src/test/`, `src/androidTest/`) never counts: `assembleDebug` does not compile
     tests. A sentence about anything else ("the cache is never invalidated")
     keeps the finding blocking.
   - No word that claims concrete behaviour or touches a sensitive area may appear anywhere in it: crash, leak, race,
     deadlock, wrong or incorrect result, security, permission, data loss, injection, token, secret, password,
     credential, delete, remove, overwrite, corrupt, infinite loop, regression, null pointer, runtime, exception, stale,
     duplicate, thread, concurrency, memory, auth, login, payment, billing and similar. The list is deliberately broad: a
     false hit costs one human look, a miss costs a bad merge. "fails to compile" is fine.
   - The record must state the build succeeded: a passing `kind=tests` record, or a passing `kind=device` record that
     carries the line `Built with assembleDebug at this sha.` on a line of its own after the marker (the device runner
     writes it only after `assembleDebug` of that exact sha succeeded, then installed, launched and kept the app alive).
     Records without it keep the old behaviour: class 2 forgives nothing and the blocked reason names the missing line.
     The sentence only counts in a record by an allowed actor for the current head sha, from the newest passing record of
     its kind.

The decision reports what was forgiven: the blocked reason reads "(forgiven: 1 only doubt that it builds, settled by the
verified build)", the `release_decision` ledger event carries `forgiven_majors: {unverifiable, build_settled}` and
`build_settled_record`, and the merge comment adds "Forgiven Major findings: n (unverifiable: a, build_settled: b)".

There is deliberately no size cap, sensitive-path scope check, PR age cap, test-in-the-diff rule or one-a-day cap: the
medium risk class already bounds the size (above 3x the low-risk line cap is high risk), the owner-category floor covers
the areas that need a person, and the record covers what the tested rung gets from the worker's marker. The one failure
that does cost something is stricter, like the tested rung: ONE verified merge that fails its post-merge check or is
reverted in 7 days trips the breaker.

### Post-merge, breaker, revert and deploys

A `release.post_merge_check` is optional for this rung; if configured it runs on the merge commit exactly as for the other
rungs. `release.revert_on_failure` must be true: a failed post-merge check opens a draft revert PR (never merged by the
harness). The breaker threshold is ONE for verified merges (they also count toward the usual two). The harness never runs
`deploy_command` after a verified medium-risk merge (it records `deploy_not_for_medium_risk`); a human ships it, and
`agentctl deploy-notes` lists which merged PRs that person must try by hand ([LIFECYCLE.md](LIFECYCLE.md#after-merge-deploy-checks)). Oversight
is unchanged: with the default `approve_key_actions` the merge still waits for `/approve`.

### How a verifier attaches a record

Run this on the machine that did the verification (the one with the phone or toolchain), AFTER it finished, signed in to
`gh` as a user in the repo's `allowed_actors`:

```
node bin/verify-record.mjs <owner/repo> <pr> <device|tests> <pass|fail> "<note>" --sha <head sha you tested>
```

It reads the PR's current head sha and posts the comment above. Pass `--sha` with the commit you actually tested: without
it the record binds to whatever the head is at posting time, so a push between your test and the post would be recorded as
verified. With it the script refuses (exit 1) if the head moved. The script needs no claudevin config, never merges,
labels or approves, and cleans the note (no HTML comments, mentions or control characters). The same comment by hand:

```
gh pr comment 123 --repo owner/name --body $'<!-- claudevin:verified sha=0123456789abcdef0123456789abcdef01234567 kind=device result=pass -->\nPixel 8: ok'
```

### How to enable

```
"autonomy": "auto_merge_verified",
"release": { "revert_on_failure": true, "post_merge_check": [["npm", "test"]] }
```

Config validation refuses the level at load time unless `release.revert_on_failure` is true (it defaults to true). Decisions
are written to the ledger as `release_decision` with `policy: "auto_merge_verified/v1"`, plus `verification` (`none`,
`stale`, `failed`, `valid`) and `verified_kinds`. The weekly retro and self-improve block counts ignore them, like the
tested rung's.

### Owner approval

The owner can answer a PR that waits for a person (`cv:needs-owner`) with an owner decision: a PR comment whose first
line is `<!-- claudevin:owner-decision action=approve|retry|close -->`, written by a login in the repo's
`allowed_actors` (the same list as the verification record). It is PR-level, not bound to a commit, so fix commits
pushed after it keep it. The newest decision comment by an allowed login wins; anyone else's is ignored. Post it with:

```
agentctl decide <owner/repo> <pr> approve|retry|close [--note "<text>"] [--dry]
```

On a repo at `auto_merge_verified`, an `approve` sends the PR through the verified rung whatever its risk, and the rung
then waives what the owner accepted:

| Waived with `approve` | Still required |
| --- | --- |
| risk class (low, medium or high; not unknown) | a passing verification record by an allowed actor for the head sha |
| `restricted_change` (restricted area, dependencies, high risk, a `needs-owner` label) | CI: no failing or pending check, readable checks |
| Blocker and Major review findings | GitHub reports the PR cleanly mergeable |
| a deny-listed path in the review's deterministic checks | no `hold` or `do-not-merge` label, no standing changes-requested review |
| the oversight approval a `restricted_change` merge would ask for | a current, complete harness review (the secret scan and size checks pass) |
| | the repo's autonomy, the circuit breaker, the kill switch, one merge per tick, the settle time |
| | `self_change` and `enable_autonomy` (hard floor): never waived |

A low-risk PR that is approved therefore needs a record too, where it would not on the low rung. An approval changes
nothing at the other autonomy levels. `retry` grants 2 more fix attempts (see [LIFECYCLE.md](LIFECYCLE.md#owner-decisions));
`close` closes the PR and deletes its `claude/` branch. The merge decision carries `owner_decision: "approve"` in the
ledger, and the merge comment says the owner approved it.

## What auto_merge_low_risk does

Per repo and tick, at most one PR is handled:

1. Fetch the PR fresh and evaluate. All gates must pass for the head sha just read.
2. A draft PR is marked ready with `markReady` (the only GraphQL-backed command, `gh pr ready`, because
   GitHub has no REST call for it). The merge happens on a LATER tick against fresh data, because
   marking ready can start CI that did not run on the draft and the settle gate holds the merge until
   it has.
3. Before merging, re-read the PR; if the head sha differs from the evaluated sha, stop
   (`aborted_head_changed`).
4. Merge with REST `PUT /repos/{r}/pulls/{n}/merge` with `merge_method` and the evaluated `sha`, so GitHub
   itself rejects the merge if the head changed in between.
5. Record `auto_merged` and `pr_merged`, then run `release.post_merge_check` in a fresh worktree of the
   merge commit (scrubbed environment, 15 minute timeout per run).
6. On failure with `revert_on_failure`: push `claude/revert-<pr>-<sha>` (never the default branch) and
   open a DRAFT revert PR. Revert PRs are never auto-merged. The operator is notified.
7. Deploy: see below.

The kill switch is checked again right before marking ready and right before the merge.

## Circuit breaker

If 2 distinct auto-merged PRs merged in the last 7 days (1 for the medium-risk rung, see above) were reverted or failed their post-merge check
(`post_merge_check ok=false`, `revert_opened`, or a revert commit found on the default branch), the
repo's effective autonomy becomes `draft_only`: the file `<state>/factory/breaker.json` is written,
`breaker_tripped` is logged and `factory.notify_command` runs. Only a human deleting that file re-arms
it, and only failures after the re-arm count. An unreadable file trips every repo.

## Kill switch

Create `<state>/factory/PAUSE` or run `agentctl pause <hours>`. Release and the loop do nothing and log
`factory_paused`.

## Deploys

`release.deploy_command` is an argv array (no shell). It runs only when ALL of these hold:

- repo autonomy is `auto_merge_low_risk` and the breaker is not tripped (never in `draft_only`)
- the PR was auto-merged this tick and at least one `post_merge_check` command ran and passed
- the worktree is exactly the merge commit AND that commit is an ancestor of the remote default branch

Deployed code must live on the default branch. The harness never deploys from a branch: the deploy
runs from a detached worktree of the merge commit on the default branch, verified as above, and the
operator rule applies to anything deployed by other means too: merge to the default branch first
(through a PR), deploy from the default branch, and keep the deployed tree equal to the remote default
branch. After a deploy the `deploy` ledger event records the merge sha and the output tail (30 minute
timeout; the command gets the normal environment because deploys need credentials, so keep it to a
script you trust). Record the main sha and release id in your own deploy notes.

## Oversight (who must say yes)

Autonomy is what the policy may do; `oversight` (see [OVERSIGHT.md](OVERSIGHT.md)) is whether a person must approve
it first. With the default mode `approve_key_actions`, even a PR that passes every gate waits for an `/approve`
comment on an approval issue before it is marked ready and merged, and a deploy command waits for its own
approval. `info_only` keeps the old behaviour (act, then tell you). Changes to the factory itself and to restricted
areas always wait, except that an owner approval on the PR (see "Owner approval") is the approval for a restricted area. Raising autonomy is a config edit by a human; no code does it.

## Never

The factory never edits `config/repos.json`, never changes its own guardrails, allowlists, deny paths or
autonomy level, never pushes to the default branch, never force-pushes, never merges a high risk PR, never merges a medium risk PR unless the repo opted in to `auto_merge_tested` or `auto_merge_verified` (and then only on that rung's evidence), never merges a revert PR, and never approves a review (reviews are COMMENT only).

## Review auto-fix does not change any of this

The `review_autofix` loop ([ROUTER.md](ROUTER.md#review-auto-fix-make-mergeable-loop), on by default) only enqueues
follow-up tasks that push commits to an existing agent PR branch. It never merges, marks a PR ready, approves, requests
changes, applies a label or edits the autonomy level. Every gate above still runs against the PR's new head sha, with
a fresh review; a fixed PR is merged only if it passes them, exactly like any other. A PR with a `hold`, `do-not-merge` or `needs-owner` label still gets its code fixed (the loop never merges); the label only keeps the merge gate closed, as before.
