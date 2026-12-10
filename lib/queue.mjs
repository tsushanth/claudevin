// File-per-task queue. All mutations run under one exclusive lock file so
// several processes (router, workers, CLI) can share a state dir safely.
import fs from "node:fs";
import path from "node:path";
import { ensureDirs } from "./paths.mjs";
import { newTaskId } from "./ids.mjs";
import { appendEvent } from "./ledger.mjs";

const LOCK_STALE_MS = 60_000;
const LOCK_WAIT_MS = 20_000;
const DEDUPE_WINDOW_MS = 24 * 3600 * 1000;
const KINDS = ["issue", "comment", "scheduled", "review", "lesson", "wiki", "child"];
const FINISH_STATUSES = ["done", "failed", "skipped"];

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Run fn while holding the exclusive queue lock (created with O_EXCL).
 * A lock older than 60s is treated as stale and removed.
 * @template T
 * @param {() => T} fn
 * @param {string} [name]
 * @returns {T}
 */
export function withLock(fn, name = "queue") {
  const { locks } = ensureDirs();
  const lockPath = path.join(locks, `${name}.lock`);
  const deadline = Date.now() + LOCK_WAIT_MS;
  let fd = null;
  let delay = 5;
  for (;;) {
    try {
      fd = fs.openSync(lockPath, "wx");
      break;
    } catch (err) {
      if (err.code !== "EEXIST") throw err;
      try {
        const age = Date.now() - fs.statSync(lockPath).mtimeMs;
        if (age > LOCK_STALE_MS) {
          fs.unlinkSync(lockPath);
          continue;
        }
      } catch (e2) {
        if (e2.code === "ENOENT") continue; // released between our calls
        throw e2;
      }
      if (Date.now() > deadline) throw new Error(`could not acquire lock ${name} (held by another process)`);
      sleepSync(delay);
      delay = Math.min(delay * 2, 50);
    }
  }
  try {
    try {
      fs.writeSync(fd, String(process.pid));
    } catch {
      /* pid is informational only */
    }
    return fn();
  } finally {
    try {
      fs.closeSync(fd);
    } catch {
      /* ignore */
    }
    try {
      fs.unlinkSync(lockPath);
    } catch {
      /* ignore */
    }
  }
}

function taskFile(id) {
  if (typeof id !== "string" || !/^[A-Za-z0-9_.-]+$/.test(id) || id.startsWith(".")) {
    throw new Error(`invalid task id: ${JSON.stringify(id)}`);
  }
  return path.join(ensureDirs().queue, `${id}.json`);
}

function writeTask(task) {
  const file = taskFile(task.id);
  const tmp = path.join(path.dirname(file), `.${task.id}.${process.pid}.${Date.now()}.tmp`);
  fs.writeFileSync(tmp, JSON.stringify(task, null, 2) + "\n");
  fs.renameSync(tmp, file);
}

function readAll() {
  const { queue } = ensureDirs();
  const tasks = [];
  for (const name of fs.readdirSync(queue)) {
    if (!name.endsWith(".json") || name.startsWith(".")) continue;
    try {
      tasks.push(JSON.parse(fs.readFileSync(path.join(queue, name), "utf8")));
    } catch {
      /* skip unreadable file */
    }
  }
  return tasks;
}

/**
 * Get one task by id.
 * @param {string} id
 * @returns {object|null}
 */
export function get(id) {
  try {
    return JSON.parse(fs.readFileSync(taskFile(id), "utf8"));
  } catch (err) {
    if (err.code === "ENOENT") return null;
    throw err;
  }
}

/**
 * List tasks, oldest first.
 * @param {{status?:string|string[], repo?:string, kind?:string|string[]}} [filter]
 * @returns {object[]}
 */
export function list({ status, repo, kind } = {}) {
  const st = status === undefined ? null : [].concat(status);
  const kd = kind === undefined ? null : [].concat(kind);
  return readAll()
    .filter((t) => (!st || st.includes(t.status)) && (!repo || t.repo === repo) && (!kd || kd.includes(t.kind)))
    .sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)) || String(a.id).localeCompare(String(b.id)));
}

/**
 * Create a task. Returns null if the dedupe_key is already queued, running,
 * or finished (done/skipped/failed) within the last 24h.
 * @param {object} partial needs at least {kind, repo}
 * @returns {object|null}
 */
export function enqueue(partial) {
  if (!partial || typeof partial !== "object") throw new Error("enqueue needs a task object");
  if (!KINDS.includes(partial.kind)) throw new Error(`enqueue: kind must be one of ${KINDS.join("|")}`);
  if (typeof partial.repo !== "string" || !partial.repo.includes("/")) throw new Error("enqueue: repo must be 'owner/name'");
  return withLock(() => {
    const now = Date.now();
    const key = partial.dedupe_key ?? null;
    if (key) {
      for (const t of readAll()) {
        if (t.dedupe_key !== key) continue;
        if (t.status === "queued" || t.status === "running") return null;
        const fin = Date.parse(t.finished_at || t.created_at);
        if (FINISH_STATUSES.includes(t.status) && (Number.isNaN(fin) || now - fin < DEDUPE_WINDOW_MS)) return null;
      }
    }
    const limits = { max_turns: 40, timeout_ms: 1_200_000, max_diff_lines: 150, ...(partial.limits || {}) };
    const task = {
      id: partial.id || newTaskId(new Date(now)),
      kind: partial.kind,
      repo: partial.repo,
      status: "queued",
      created_at: new Date(now).toISOString(),
      started_at: null,
      finished_at: null,
      priority: Number.isFinite(partial.priority) ? partial.priority : 5,
      attempt: partial.attempt || 0,
      parent_id: partial.parent_id ?? null,
      dedupe_key: key,
      source: partial.source || null,
      spec: partial.spec || { title: "", body: "", branch_hint: "" },
      limits,
      result: null,
    };
    if (get(task.id)) throw new Error(`task id already exists: ${task.id}`);
    writeTask(task);
    appendEvent({ type: "task_enqueued", task_id: task.id, repo: task.repo, kind: task.kind });
    return task;
  });
}

/**
 * Atomically claim the next queued task: highest priority number first, then
 * oldest. Marks it running and logs task_started. Safe across processes.
 * @param {{kinds?:string[]}} [opts]
 * @returns {object|null}
 */
export function claimNext({ kinds } = {}) {
  return withLock(() => {
    const nowMs = Date.now();
    // A task put back with `not_before` in the future (a deferred task) waits until then.
    const candidates = list({ status: "queued", kind: kinds && kinds.length ? kinds : undefined }).filter(
      (t) => !t.not_before || !(Date.parse(t.not_before) > nowMs),
    );
    if (!candidates.length) return null;
    candidates.sort(
      (a, b) =>
        (b.priority ?? 5) - (a.priority ?? 5) ||
        String(a.created_at).localeCompare(String(b.created_at)) ||
        String(a.id).localeCompare(String(b.id)),
    );
    const task = candidates[0];
    task.status = "running";
    task.started_at = new Date().toISOString();
    writeTask(task);
    appendEvent({ type: "task_started", task_id: task.id, repo: task.repo, kind: task.kind });
    return task;
  });
}

/**
 * Mark a task finished and log task_finished.
 * @param {string} id
 * @param {"done"|"failed"|"skipped"} status
 * @param {object} [result]
 * @returns {object} the updated task
 */
export function finish(id, status, result = null) {
  if (!FINISH_STATUSES.includes(status)) throw new Error(`finish: status must be one of ${FINISH_STATUSES.join("|")}`);
  return withLock(() => {
    const task = get(id);
    if (!task) throw new Error(`finish: no such task ${id}`);
    task.status = status;
    task.finished_at = new Date().toISOString();
    task.result = result;
    writeTask(task);
    appendEvent({
      type: "task_finished",
      task_id: task.id,
      repo: task.repo,
      kind: task.kind,
      status,
      outcome: result?.outcome ?? null,
      cost_usd: result?.cost_usd ?? 0,
      turns: result?.turns ?? 0,
      duration_ms: result?.duration_ms ?? 0,
    });
    return task;
  });
}

/**
 * Cancel a task that has not started: marks it skipped with outcome
 * "cancelled" and logs task_finished. The dedupe key stays recorded, so the
 * same trigger is not re-enqueued for 24h.
 * @param {string} id
 * @returns {object|null} the updated task, or null if it is missing or not queued
 */
export function cancel(id) {
  taskFile(id); // validates the id
  return withLock(() => {
    const task = get(id);
    if (!task || task.status !== "queued") return null;
    task.status = "skipped";
    task.finished_at = new Date().toISOString();
    task.result = { outcome: "cancelled", notes: "cancelled by owner" };
    writeTask(task);
    appendEvent({ type: "task_finished", task_id: task.id, repo: task.repo, kind: task.kind, status: "skipped", outcome: "cancelled", cost_usd: 0, turns: 0, duration_ms: 0 });
    return task;
  });
}

/**
 * Patch fields of a task (extra helper, e.g. for linking children).
 * Cannot change id.
 * @param {string} id
 * @param {object} patch
 * @returns {object}
 */
export function update(id, patch) {
  return withLock(() => {
    const task = get(id);
    if (!task) throw new Error(`update: no such task ${id}`);
    Object.assign(task, patch, { id: task.id });
    writeTask(task);
    return task;
  });
}

/**
 * Put a task back to queued with attempt+1 (used after a quota pause and when a step is deferred).
 * `notBefore` (Date, ISO string or ms) keeps claimNext from handing the task out before that time.
 * `countAttempt: false` leaves the attempt counter alone (the task did not really run).
 * @param {string} id
 * @param {{notBefore?:Date|string|number|null, countAttempt?:boolean}} [opts]
 * @returns {object}
 */
export function requeue(id, { notBefore, countAttempt = true } = {}) {
  const cur = get(id);
  const patch = { status: "queued", started_at: null, finished_at: null, result: null, attempt: (cur?.attempt || 0) + (countAttempt ? 1 : 0) };
  if (notBefore !== undefined && notBefore !== null) {
    const ms = notBefore instanceof Date ? notBefore.getTime() : typeof notBefore === "number" ? notBefore : Date.parse(notBefore);
    if (Number.isNaN(ms)) throw new Error(`requeue: invalid notBefore ${JSON.stringify(notBefore)}`);
    patch.not_before = new Date(ms).toISOString();
  } else if (cur && "not_before" in cur) {
    patch.not_before = null;
  }
  return update(id, patch);
}

/**
 * Running tasks older than maxAgeMs become failed.
 * @param {number} maxAgeMs
 * @returns {object[]} the tasks that were failed
 */
export function requeueStale(maxAgeMs) {
  const now = Date.now();
  const stale = list({ status: "running" }).filter((t) => now - Date.parse(t.started_at || t.created_at) > maxAgeMs);
  const out = [];
  for (const t of stale) {
    const done = withLock(() => {
      const cur = get(t.id);
      if (!cur || cur.status !== "running") return null;
      return cur;
    });
    if (!done) continue;
    out.push(
      finish(t.id, "failed", {
        outcome: "failed",
        pr_url: null,
        branch: null,
        cost_usd: 0,
        turns: 0,
        duration_ms: now - Date.parse(t.started_at || t.created_at),
        notes: "stale: running longer than the maximum age, presumed crashed",
        reject_reason: null,
      }),
    );
  }
  return out;
}
