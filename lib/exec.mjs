// Process helpers. No shell is ever used.
import { spawn } from "node:child_process";

/** Per-stream output cap for run(), in bytes. */
export const MAX_OUTPUT = 5 * 1024 * 1024;
const ENV_KEEP = ["PATH", "HOME", "TERM", "LANG", "LC_ALL", "TMPDIR", "USER", "SHELL"];

/**
 * Minimal environment for untrusted child processes: only a fixed allowlist
 * of variables from the current env, plus `extra`. Tokens never pass through.
 * @param {Record<string,string>} [extra]
 * @returns {Record<string,string>}
 */
export function scrubbedEnv(extra = {}) {
  const env = {};
  for (const k of ENV_KEEP) {
    if (process.env[k] !== undefined) env[k] = process.env[k];
  }
  return { ...env, ...extra };
}

/**
 * Run a command without a shell.
 * With scrubEnv, the child gets scrubbedEnv(env): only the allowlisted ambient
 * variables plus `env` as explicit extras. Without it, `env` (default
 * process.env) is passed as is.
 * On timeout the whole process group gets SIGTERM, then SIGKILL after 5s.
 * Output is capped at 5 MB per stream (excess is dropped); stdoutTruncated / stderrTruncated say when that happened.
 * @param {string} cmd
 * @param {string[]} [args]
 * @param {{cwd?:string, env?:Record<string,string>, timeoutMs?:number, input?:string, scrubEnv?:boolean}} [opts]
 * @returns {Promise<{code:number, stdout:string, stderr:string, timedOut:boolean, stdoutTruncated:boolean, stderrTruncated:boolean}>}
 */
export function run(cmd, args = [], opts = {}) {
  const { cwd, env, timeoutMs, input, scrubEnv } = opts;
  const childEnv = scrubEnv ? scrubbedEnv(env || {}) : env || process.env;
  return new Promise((resolve) => {
    let settled = false;
    let timedOut = false;
    let killTimer = null;
    let timeoutTimer = null;
    const out = { stdout: [], stderr: [], so: 0, se: 0, stdoutCut: false, stderrCut: false };

    let child;
    try {
      child = spawn(cmd, args, {
        cwd,
        env: childEnv,
        shell: false,
        detached: process.platform !== "win32",
        stdio: ["pipe", "pipe", "pipe"],
      });
    } catch (err) {
      resolve({ code: 127, stdout: "", stderr: String(err.message || err), timedOut: false, stdoutTruncated: false, stderrTruncated: false });
      return;
    }

    const finish = (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutTimer);
      clearTimeout(killTimer);
      resolve({
        code,
        stdout: Buffer.concat(out.stdout).toString("utf8"),
        stderr: Buffer.concat(out.stderr).toString("utf8"),
        timedOut,
        stdoutTruncated: out.stdoutCut,
        stderrTruncated: out.stderrCut,
      });
    };

    const collect = (key, sizeKey) => (chunk) => {
      const room = MAX_OUTPUT - out[sizeKey];
      if (chunk.length > room) out[`${key}Cut`] = true;
      if (room <= 0) return;
      const piece = chunk.length > room ? chunk.subarray(0, room) : chunk;
      out[key].push(piece);
      out[sizeKey] += piece.length;
    };
    child.stdout.on("data", collect("stdout", "so"));
    child.stderr.on("data", collect("stderr", "se"));

    const killGroup = (sig) => {
      try {
        if (process.platform !== "win32") process.kill(-child.pid, sig);
        else child.kill(sig);
      } catch {
        try {
          child.kill(sig);
        } catch {
          /* already gone */
        }
      }
    };

    child.on("error", (err) => {
      if (!out.stderr.length) out.stderr.push(Buffer.from(String(err.message || err)));
      finish(127);
    });
    child.on("close", (code, signal) => {
      finish(code === null ? (signal ? 128 : 1) : code);
    });

    child.stdin.on("error", () => {});
    if (input !== undefined && input !== null) child.stdin.end(input);
    else child.stdin.end();

    if (timeoutMs && timeoutMs > 0) {
      timeoutTimer = setTimeout(() => {
        timedOut = true;
        killGroup("SIGTERM");
        killTimer = setTimeout(() => {
          killGroup("SIGKILL");
          // If the process still does not report closing, give up on it.
          setTimeout(() => finish(137), 1000).unref();
        }, 5000);
        killTimer.unref?.();
      }, timeoutMs);
    }
  });
}
