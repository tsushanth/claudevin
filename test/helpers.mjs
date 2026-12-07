// Test helpers shared by every module's tests.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * Create a temp dir, point SWE_AGENT_STATE at it, and return a cleanup that
 * restores the previous value and deletes the dir.
 * @returns {{dir:string, cleanup:()=>void}}
 */
export function useTempState() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "swe-agent-test-"));
  const prev = process.env.SWE_AGENT_STATE;
  process.env.SWE_AGENT_STATE = dir;
  return {
    dir,
    cleanup() {
      if (prev === undefined) delete process.env.SWE_AGENT_STATE;
      else process.env.SWE_AGENT_STATE = prev;
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}
export { useTempState as tempState };

/**
 * Plain temp dir (not touching the env).
 * @returns {string}
 */
export function tempDir(prefix = "swe-agent-tmp-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

/**
 * Fake `gh(args, {input})`. `routes` is an object, a Map, or an array of
 * [pattern, response] pairs. A pattern matches when it equals the args joined
 * by a space, or is contained in it (longest pattern wins); a RegExp pattern
 * is tested against the joined string. A response is one of: a function
 * (args, opts) returning any of these, {code, stdout, stderr}, a string
 * (used as stdout), or any other value (JSON-encoded as stdout).
 * The returned function has `.calls` ([{args, input, joined}]).
 * @param {object|Map|Array} routes
 * @returns {Function}
 */
export function fakeGh(routes = {}) {
  const entries = routes instanceof Map ? [...routes] : Array.isArray(routes) ? routes : Object.entries(routes);
  const calls = [];
  async function gh(args, opts = {}) {
    const joined = args.join(" ");
    calls.push({ args, input: opts.input, joined });
    let hit = entries.find(([p]) => p === joined);
    if (!hit) {
      hit = entries
        .filter(([p]) => (p instanceof RegExp ? p.test(joined) : joined.includes(p)))
        .sort((a, b) => String(b[0]).length - String(a[0]).length)[0];
    }
    if (!hit) return { code: 1, stdout: "", stderr: `fakeGh: no route for: ${joined}` };
    let res = hit[1];
    if (typeof res === "function") res = await res(args, opts);
    if (typeof res === "string") return { code: 0, stdout: res, stderr: "" };
    if (res && typeof res === "object" && !Array.isArray(res) && "code" in res) {
      return { code: res.code, stdout: res.stdout ?? "", stderr: res.stderr ?? "" };
    }
    return { code: 0, stdout: JSON.stringify(res), stderr: "" };
  }
  gh.calls = calls;
  return gh;
}
