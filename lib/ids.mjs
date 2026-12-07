import crypto from "node:crypto";

/**
 * New task id like "t_20261207T164500_ab12" (UTC timestamp plus 4 hex chars).
 * @param {Date|number|string} [now]
 * @returns {string}
 */
export function newTaskId(now = new Date()) {
  const d = now instanceof Date ? now : new Date(now);
  const stamp = d.toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "");
  return `t_${stamp}_${crypto.randomBytes(2).toString("hex")}`;
}
