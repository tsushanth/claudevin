# Human oversight

Oversight decides **when a human must say yes before the factory acts, and how the human is kept informed**.
It is a separate setting from autonomy:

- `autonomy` (per repo: `draft_only` | `auto_merge_low_risk` | `auto_merge_tested` | `auto_merge_verified`, see [AUTONOMY.md](AUTONOMY.md)) decides what the
  release policy is *allowed* to do.
- `oversight` decides whether a person must approve each of those actions first, and how they hear about them.

You can combine them freely. `auto_merge_low_risk` with the default oversight means: the policy finds a PR it may
merge, then asks you to `/approve` it before it merges.

> **Upgrade note.** The default oversight mode is `approve_key_actions`. A repo that already runs
> `auto_merge_low_risk` will now wait for an approval before every merge and deploy. To keep the old behaviour set
> `"oversight": {"mode": "info_only"}` (see example 1 below).

## The three modes

Set `oversight.mode` globally and, optionally, per repo (the per-repo key wins).

| | `info_only` | `approve_key_actions` (default) | `approve_all` |
| --- | --- | --- | --- |
| Who decides | the factory | a human, for key actions; the factory for the rest | a human, for everything except draft PRs |
| Merge, release, deploy, spend | factory acts, then tells you (one line each, `inform_each_action`) | wait for `/approve` | wait for `/approve` |
| Restricted change | wait for `/approve` | wait for `/approve` | wait for `/approve` |
| Self change, enable autonomy | wait for `/approve` | wait for `/approve` | wait for `/approve` |
| Filing issues | factory files them | factory files them | held with the label `awaiting-approval` until one batched `/approve` |
| Starting work on an issue | factory | factory | only after the issue is approved (the router skips `awaiting-approval`) |
| Opening a PR | factory (always a draft) | factory (always a draft) | factory (always a draft), you are told |
| What you are told | the daily digest, one notice per key action taken, the approval requests that the hard floor raises | the digest, plus every approval request as a GitHub issue | the digest, every approval request, a notice per draft PR |

"Key actions" is the list `oversight.key_actions`, default
`["merge", "release", "deploy", "restricted_change", "self_change", "spend", "enable_autonomy"]`. The names
`open_pr`, `file_issue` and `start_task` are accepted in the list but only mean something in `approve_all`, where
every action is covered anyway (`open_pr` is the one exception, see below). In `approve_key_actions` you can narrow
the list, for example `["deploy", "release"]` to approve only deploys and store releases.

Why draft PRs are never held in `approve_all`: opening a draft PR is reversible (close it) and changes nothing on
the default branch. The gates that matter (marking it ready, merging, deploying) still need your yes. You are told
about each one instead.

### What the actions mean

| Action | Wired in | What it covers |
| --- | --- | --- |
| `merge` | `factory/release.mjs` | marking a draft PR ready and merging it, one request per PR head sha |
| `deploy` | `factory/release.mjs` | `release.deploy_command` |
| `release` | `factory/release.mjs` | the same command when the repo sets `release.store_release: true` (an app store release) |
| `restricted_change` | category of a PR | store listing text, pricing, billing, permissions, privacy or data collection, new dependencies, auth, anything labelled `hold` or `needs-owner`, or classed high risk by the release policy |
| `self_change` | category of a PR | anything that edits the factory itself (see the hard floor) |
| `enable_autonomy` | not raised by code | raising a repo's autonomy. Code never does this, see below |
| `spend` | `gate()` for callers | new spending. Nothing in this repo spends money; other layers call `gate({action: "spend"})` |
| `open_pr`, `file_issue`, `start_task` | worker, backlog, router | only meaningful in `approve_all` |

## The hard floor

**This part is code, not configuration.** It holds in every mode, whatever `key_actions` says:

- `self_change` and `enable_autonomy` **always require approval**, even in `info_only`. Self change means a change
  that edits the factory's own prompts, rules, allowlists, deny paths, autonomy level, oversight settings, config,
  or scout and policy code. The release step classifies a PR as a self change when it touches `factory/**`,
  `config/**`, `knowledge/prompts/**`, `lib/guard.*`, `lib/config.*`, `lib/overrides.*`,
  `worker/sandbox-settings.*` or any `repos.json` (`SELF_CHANGE_GLOBS` in `factory/policy.mjs`).
- `restricted_change` always requires approval too, in `info_only` as well. These are the same categories the
  release policy marks `hold` or `needs-owner`; the check reuses `factory/policy.mjs` and the restricted-area
  patterns of the ideas scout (`factory/scouts/ideas.mjs`).
- Unknown actions, unknown categories and an unknown mode fail closed: approval required.
- The factory never writes `config/repos.json` or the `oversight` block, and nothing in the code can raise autonomy.
  Raising autonomy, loosening oversight, adding yourself or someone else to `approvers`: those are config edits
  made by a human. A test scans the code base for writes to `repos.json`.
- If GitHub cannot be read, the gate answers `wait`. It never proceeds on a guess.

## The approval flow

Every other code path calls one function, `gate()` in `factory/oversight.mjs`. If approval is needed it finds or
creates the **approval request**: an issue in the same repo labelled `claudevin-approval` and `needs-owner`.

1. The first body line is `<!-- claudevin:approval:<id> -->`. The id is a hash of the repo, the action and the exact
   reference (for a merge, `pr#<number>@<head sha>`), so asking twice finds the same issue and a **new commit needs
   a new approval**.
2. The body says in plain language what will happen, the risk, why approval is needed, links, the expiry time and
   the exact commands. Anything that came from outside (PR titles, issue bodies, model text) sits only inside a
   fenced block, truncated and with secrets redacted.
3. You answer with a **comment on that issue whose first line is exactly**:

   ```
   /approve
   ```

   or

   ```
   /deny
   ```

   Only comments by a login in `approvers` count (default: `owner_login`). Comments by anyone else are ignored and
   noted once. A comment is ignored too when it is dated before the request, after it expired, or has been edited.
   Anything after the first line is free text. If an approver sent both, `/deny` wins.
4. On `/approve` the factory proceeds and closes the issue with the comment "applied". On `/deny` the action is
   dropped, the issue is closed, the PR gets the label `claudevin-denied`, and that exact reference is never asked
   again. A request closed by hand without an answer counts as a denial.
5. If nobody answers within `approval_timeout_hours` (default 72): with `on_timeout: "skip"` (default) the action
   is dropped and recorded (`approval_expired`) and **never proceeds by itself**, a later `/approve` is too late;
   with `"ask_again"` the factory comments on the same issue, restarts the clock and keeps waiting.

Labels are not used as an answer, because GitHub's REST API does not say who added a label.

Ledger events (see [FACTORY.md](FACTORY.md)): `approval_requested`, `approval_granted`, `approval_denied`,
`approval_expired`, `approval_renewed`, `approval_ignored`, `action_informed`, plus `batch_proposed` and
`batch_resolved` for `approve_all`, and `deploy_pending` and `deploy_dropped` for deploys.

### Deploys wait too

A deploy needs a green post-merge check and, when `deploy` (or `release`) is a key action, an approval. If the
approval is not there yet the factory records `deploy_pending`, does nothing this tick, and on later ticks reads
the answer and runs the deploy from a fresh worktree of the merge commit, with the same checks as always (the merge
commit must be on the default branch). A denied or expired deploy is dropped (`deploy_dropped`).

### approve_all and batches

In `approve_all` the issues the scouts file get the label `awaiting-approval`, and the factory opens ONE approval
issue per tick that lists the new issues (titles as plain text, bodies in a fenced untrusted block). `/approve`
approves all listed issues: the label is removed and the router picks them up. `/deny` or an expiry closes them as
not planned. The router skips any issue carrying `awaiting-approval` (reason `awaiting_approval` in its skipped
list), so you can also put that label on any issue yourself to keep the agent away from it. The worker double
checks the label before starting a task in `approve_all`.

## Configuring

Everything lives in `config/repos.json`. Global block `oversight`, optional per-repo `oversight` (same keys except
`digest`; per-repo keys win).

| Key | Default | Meaning |
| --- | --- | --- |
| `mode` | `approve_key_actions` | `info_only`, `approve_key_actions` or `approve_all` |
| `approvers` | `[owner_login]` | GitHub logins whose `/approve` and `/deny` count. Must not be empty |
| `key_actions` | the seven above | any of `merge release deploy restricted_change self_change spend enable_autonomy open_pr file_issue start_task` |
| `approval_timeout_hours` | `72` | how long a request stays open |
| `on_timeout` | `skip` | `skip` drops the action, `ask_again` renews the request |
| `inform_each_action` | `true` | in `info_only`, one line per key action taken (and in `approve_all`, per draft PR) |
| `digest.every_hours` | `24` | how often the digest goes out |
| `digest.command` | `null` | argv of a notify command (message on stdin). `null` reuses `factory.notify_command` |
| `digest.also_comment` | `false` | also comment the digest on a pinned issue labelled `claudevin-digest` (created in `digest.issue_repo`, default the first enabled repo) |
| `digest.issue_repo` | `null` | repo for the pinned digest issue |
| `repos[...].release.store_release` | `false` | the deploy command ships to an app store: gated as `release` |

### Example 1: solo owner, side project, `info_only`

You trust the policy, want no friction, and want to hear about it afterwards. Pair it with `draft_only`, or with
`auto_merge_low_risk` (docs and tests only) so "acts first, tells you later" stays low stakes.

```json
{
  "owner_login": "you",
  "factory": { "notify_command": ["./notify.sh"] },
  "oversight": { "mode": "info_only" },
  "repos": { "you/side-project": { "autonomy": "auto_merge_low_risk" } }
}
```

You still get approval requests for anything that touches the factory itself or a restricted area.

### Example 2: the default, `approve_key_actions`

Nothing to write: omit `oversight`. Merges, releases and deploys wait for your `/approve`. To approve only deploys
and store releases:

```json
{
  "owner_login": "you",
  "oversight": { "mode": "approve_key_actions", "key_actions": ["deploy", "release", "restricted_change", "self_change", "enable_autonomy", "spend"], "approvers": ["you", "cofounder"], "approval_timeout_hours": 48, "on_timeout": "ask_again" },
  "repos": { "you/app": { "autonomy": "auto_merge_low_risk", "release": { "deploy_command": ["./ship.sh"], "post_merge_check": [["npm", "test"]] } } }
}
```

### Example 3: `approve_all` for a new repo

A brand new repo where you want to see every step before it is trusted, while other repos keep their mode:

```json
{
  "owner_login": "you",
  "oversight": { "mode": "approve_key_actions" },
  "repos": {
    "you/established": { "autonomy": "auto_merge_low_risk" },
    "you/brand-new": { "autonomy": "draft_only", "oversight": { "mode": "approve_all", "approval_timeout_hours": 24 } }
  }
}
```

## The digest

Once per `digest.every_hours` the factory tick sends one plain-text digest through the notify command
(`digest.command`, else `factory.notify_command`) and, if `also_comment` is on, as a comment on a pinned issue.
It contains: approvals waiting for you (with links), per repo the issues filed, PRs opened, merged, closed
unmerged and reverted, runs, turns and cost since the last digest, an objectives section when the objective layer
provides one, and the next three queued tasks. Secrets are redacted and titles are sanitized. The latest text is
also kept in `<state>/factory/last-digest.txt`. If a configured channel fails, the clock does not advance and the
next tick tries again.

```
agentctl approvals              list the requests waiting for you
agentctl factory digest         print the digest now
agentctl factory digest --send  deliver it now (ignores the cadence)
```

## Limits (read these)

- **An approval is a GitHub comment.** It is exactly as trustworthy as the approver's GitHub account and as the
  repo's permissions. Anyone who can post as an approver (a stolen token, a shared account) can approve. Turn on
  2FA for approver accounts, keep `approvers` short, and note that someone with write access to the repo can
  already merge without the factory. The request issue is found by its label and marker, so a label-less look-alike
  does nothing.
- **`info_only` means the factory acts first and tells you later.** There is nothing to stop a bad merge except
  the release policy itself. Pair `info_only` with `draft_only` or with low-risk-only autonomy, and keep the
  circuit breaker.
- **Notices are best effort.** If the notify command fails, the action still happens (in `info_only`) and the
  ledger records `notified: false`.
- **Oversight gates the factory's own actions, it does not sandbox the model.** It controls merges, deploys and
  similar steps taken by this code. It does not limit what the model can do inside its worktree or read; see
  [SECURITY.md](SECURITY.md).
- **Classification is conservative but heuristic.** Restricted areas are found by path and word patterns in the PR
  title and file names; a change can be restricted without matching them. Anything the policy rates high risk is
  already held.
- **Time is the GitHub clock for comments and the local clock for expiry.** Large skew between them can move the
  deadline by that much.
- A request exists only for actions that reach `gate()`. `spend` and `enable_autonomy` have no caller in this repo;
  they are there for the layers that need them, and `enable_autonomy` is a promise that code never raises autonomy.
