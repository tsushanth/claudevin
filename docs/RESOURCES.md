# Resources

Before a step runs, claudevin checks that what the step needs exists. If something is missing, the step
waits or is deferred and the factory keeps going with other work. It does not fail the task and does not
spend a model run it cannot finish. Code: `lib/resources.mjs`. Used by `worker/daemon.mjs`,
`worker/run-task.mjs` and `agentctl`.

Why: GitHub's limit of 5000 requests per hour was used up once, and 25 tasks ran the model and then failed
at pull request creation with "API rate limit exceeded". The disk of the build machine was nearly full
several times. Device tests must not run when no phone is attached, when another session holds the phone,
or while a call is active.

## What is checked

| Resource | Ok when | If missing, look again after |
| --- | --- | --- |
| `github` | `gh api rate_limit` shows `core.remaining >= min_remaining` (default 300). | The reset time GitHub reports (5 minutes if it cannot be read). |
| `disk` | Free space at the work directory is at least `min_free_gb` (default 2). Uses `fs.statfs`, then `df -Pk`. | 10 minutes. |
| `memory` | Free memory is at least `min_free_percent` (default 15). macOS: `memory_pressure`, then `vm_stat`. Linux: `/proc/meminfo` (`MemAvailable`). | 1 minute. |
| `device` | See below. | Depends on the cause, 30 seconds to 5 minutes. |

Rules that apply to all of them:

- A check never throws. A resource that cannot be read (no `gh`, no `memory_pressure`, no `statfs`) counts as
  ok for `github`, `disk` and `memory`, with the detail "assuming ok". A broken probe must not stop the
  factory. The exception is `github` answering that the rate limit is used up: that is "missing".
- `device` is the opposite: when it cannot tell, it says "missing", because the cost of a wrong guess is a
  test run during a phone call.
- Setting the environment variable `CLAUDEVIN_RESOURCES=off` skips `github`, `disk` and `memory` (for
  example in tests or on a machine where the probes misbehave). It never skips `device`.

### The device check

All of these must hold:

1. `adb devices` lists at least one serial in state `device`, or the serial in `resources.device.serial`.
   Other states (`unauthorized`, `offline`) are reported as "not ready".
2. The phone lock file (default `/tmp/pixel-device.lock`) is free. Its last state line (`IN USE`, `RELEASED`
   or `PAUSED`) is `RELEASED`, or there is none, or it is `IN USE` and older than `max_claim_minutes`
   (default 45) with no `NOTE` since. A `NOTE` line counts as a sign of life and restarts the 45 minutes. A
   `PAUSED` line is a deliberate hold and never goes stale; only a later `RELEASED` frees it. A claim by the
   same session name does not block that session.
3. No call is active: `adb -s <serial> shell dumpsys telephony.registry` shows `mCallState=0` everywhere. If
   the command fails, the check says "missing". A device with no `mCallState` line at all (no telephony)
   has no call to protect and passes.

The check only reads. It runs `adb devices` and `dumpsys telephony.registry`, nothing that changes the
screen, installs, or touches app data. It never writes to the lock file.

## The phone lock protocol

The lock file is shared between every session that uses the phone. It is append only, one line per event:

```
IN USE <session> <HH:MM> <purpose> ETA <minutes>
NOTE <session> <HH:MM> <text>
RELEASED <session> <HH:MM> <text>
```

`withDevice({serial, session, purpose, etaMin, lockFile}, fn)` in `lib/resources.mjs` follows it: it checks
`device` again, appends `IN USE`, runs `fn({serial})`, and appends `RELEASED` in a `finally`, also when `fn`
throws. It never truncates or rewrites the file. If the phone is not available it throws
`DeviceUnavailableError` and writes nothing. If two sessions claim in the same moment, the one whose `IN USE`
line came second writes a `NOTE`, does not run, and does not write `RELEASED` (that would free the other
session's claim). The check and the claim are not one atomic step; the re-read after the claim narrows the
gap but does not close it.

## What happens when something is missing

**Before the worker claims a task.** `runOnce` checks `resources.require_before_claim` (default `github` and
`disk`). If one is missing it returns `{ran: 0, reason: "waiting_for_<name>", retry_after_s}` and claims
nothing, so the tasks stay queued. The log gets one line when the reason changes and one when it clears, not
one per pass. The loop sleeps `min(retry_after_s, 120)` seconds (at least 5) instead of its normal delay.

**Before the model run.** `runTask` checks `github` again, before cloning. If the budget is low the task goes
back to the queue with `not_before` set to the reset, the attempt counter unchanged, and a `task_deferred`
event with `refund_run: true` (the day's run count gets the run back, since nothing ran).

**When a GitHub call fails afterwards.** If PR creation, or any other `gh` or git network step, fails with a
rate limit, a secondary rate limit, an HTTP 5xx or a network error, the task is not marked failed. It goes back
to the queue with `attempt + 1` and a `not_before` (5, 10, 20, 40, 60 minutes by attempt, or GitHub's reset
time if later), and a `task_deferred` event is written with the reason. After 5 attempts in all it fails with
the last error. Errors such as a validation failure (HTTP 422) still fail at once. A retry runs the model
again, because the first run's work is not reused; that cost is why the preflight exists.

**Device tests.** See below. The device step is skipped, never waited for.

## Device tests

A repo can list `device_test_commands` (argv arrays, no shell). They run in the worktree after
`test_commands`, only if those did not fail, with `ANDROID_SERIAL` set to the phone's serial, inside
`withDevice`.

If the phone is not available at that moment, the step is skipped and the task still finishes:

- the PR body starts with `<!-- claudevin:device=skipped -->` (above the first heading, next to the tests
  marker) and the Tests section has a line `Device check: skipped (<reason>)`;
- the PR gets the label `needs-device-check`.

If the commands run, the body carries `<!-- claudevin:device=pass -->` or `<!-- claudevin:device=fail -->`
and the output tail, like the normal tests. A failing device run still opens the draft PR. If the normal tests
failed, the device step is not run and the body says so.

The release policy does not read the device marker today, so a PR with `device=skipped` is treated like any
other. If you want merges blocked until a device check passed, that is a change to the release policy.

## Config

```json
{
  "resources": {
    "github": { "min_remaining": 300 },
    "disk": { "min_free_gb": 2, "path": "/Users/me/.claudevin/work" },
    "memory": { "min_free_percent": 15 },
    "device": { "serial": "R5CT61VZ33V", "lock_file": "/tmp/pixel-device.lock", "max_claim_minutes": 45 },
    "require_before_claim": ["github", "disk"]
  },
  "repos": {
    "me/android-app": {
      "test_commands": [["./gradlew", "testDebugUnitTest"]],
      "device_test_commands": [["./gradlew", "connectedDebugAndroidTest"]]
    }
  }
}
```

| Key | Default | Range |
| --- | --- | --- |
| `resources.github.min_remaining` | 300 | whole number, 0 to 15000 |
| `resources.disk.min_free_gb` | 2 | number, 0 to 10000 |
| `resources.disk.path` | the work directory (`<state>/work`) | absolute path |
| `resources.memory.min_free_percent` | 15 | number, 0 to 90 |
| `resources.device.serial` | none (first phone in state `device`) | adb serial |
| `resources.device.lock_file` | `/tmp/pixel-device.lock` | absolute path |
| `resources.device.max_claim_minutes` | 45 | whole number, 1 to 1440 |
| `resources.require_before_claim` | `["github", "disk"]` | any of `github`, `disk`, `memory`, `device`; `[]` turns the gate off |
| `repos[...].device_test_commands` | `[]` | argv arrays only |

Unknown keys are rejected. Do not put `device` in `require_before_claim` unless you want the whole factory to
stop whenever the phone is unplugged; the per-repo device step already skips by itself.

## Looking at it

```
node bin/agentctl.mjs resources
```

prints one block per resource (ok or missing, what it saw, when to look again) and always exits 0.
`agentctl status` has one line: `resources: ok`, or `resources: waiting for github (resets in 12 min)`.

Deferrals show in the ledger as `task_deferred` events (`task_id`, `reason`, `class`, `attempt`, `not_before`,
`retry_after_s`, `refund_run`).

## Limits

- The GitHub budget is read once per pass and once per task. Several tasks running in parallel can still
  spend the last requests between checks.
- Memory and disk numbers describe the machine, not what one task will use.
- The lock check and claim are not atomic across processes (see above). A session that does not follow the
  protocol can still take the phone.
