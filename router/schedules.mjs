// Small scheduling helpers for the router. Pure functions, no I/O.

/**
 * ISO 8601 week key for a date, computed in UTC. Example: "2026-W50".
 * @param {Date|string|number} date
 * @returns {string}
 */
export function isoWeekKey(date) {
  const d = new Date(date);
  if (Number.isNaN(d.getTime())) throw new Error("isoWeekKey: invalid date");
  const t = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  // Shift to the Thursday of this week; its year is the ISO year.
  const dayNum = t.getUTCDay() || 7;
  t.setUTCDate(t.getUTCDate() + 4 - dayNum);
  const isoYear = t.getUTCFullYear();
  const yearStart = Date.UTC(isoYear, 0, 1);
  const week = Math.ceil(((t.getTime() - yearStart) / 86400000 + 1) / 7);
  return `${isoYear}-W${String(week).padStart(2, "0")}`;
}

/**
 * True when the weekly job has not yet run in the ISO week of `now`.
 * `state` is the per-repo router state; it records `wiki_week`.
 * @param {{wiki_week?: string|null}|null|undefined} state
 * @param {Date|string|number} now
 * @returns {boolean}
 */
export function shouldRunWeekly(state, now) {
  return (state?.wiki_week ?? null) !== isoWeekKey(now);
}

/**
 * Period key for a recurring schedule: "YYYY-MM-DD" (UTC) for daily, the ISO week key for weekly.
 * @param {"daily"|"weekly"} every
 * @param {Date|string|number} now
 * @returns {string}
 */
export function periodKey(every, now) {
  if (every === "weekly") return isoWeekKey(now);
  if (every !== "daily") throw new Error(`periodKey: unknown frequency ${JSON.stringify(every)}`);
  const d = new Date(now);
  if (Number.isNaN(d.getTime())) throw new Error("periodKey: invalid date");
  return d.toISOString().slice(0, 10);
}
