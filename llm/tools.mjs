// Sandboxed tools for the own agent loop (llm/agent-loop.mjs).
//
// There is NO OS-level sandbox here. File tools are confined by path checks and
// run_command by an allowlist without a shell. See docs/LLM-AGENT.md.
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { run as realRun, scrubbedEnv } from "../lib/exec.mjs";

export const DEFAULT_LIMITS = Object.freeze({
  maxReadBytes: 64 * 1024, // per read_file call
  maxWriteBytes: 512 * 1024, // per file written or edited
  maxOutputBytes: 16 * 1024, // total output of any one tool call
  commandOutputTail: 8 * 1024, // per stream of run_command
  commandTimeoutMs: 120000,
  maxGlobResults: 200,
  maxGrepMatches: 100,
  maxWalkEntries: 20000,
  maxGrepFileBytes: 1024 * 1024,
  maxLineChars: 2000,
});

const SKIP_DIRS = new Set(["node_modules", ".git"]);
// Directories under the home directory that are never readable or writable.
const HOME_SECRET_DIRS = [".ssh", ".aws", ".config/gh", ".claude", ".gnupg", ".netrc", ".mcp.json"];
const SECRET_NAME_RES = [/^\.env/i, /\.pem$/i, /\.key$/i, /^id_(rsa|dsa|ecdsa|ed25519)/i, /^\.netrc$/i];
// Extra variable names that never reach a command, whatever the caller passes.
const SECRET_ENV_RE = /^(GH_TOKEN|GITHUB_TOKEN|ANTHROPIC_|OPENAI_|OPENROUTER_)|TOKEN|SECRET|PASSWORD|API_?KEY/i;

/** Commands that are refused even when allowlisted. Matched as a token sequence at any position. */
export const BASE_DENY_COMMANDS = [
  "git push",
  "git remote",
  "git config",
  "gh",
  "curl",
  "wget",
  "ssh",
  "scp",
  "nc",
  "rm -rf",
  "sudo",
];

const SHELL_META_RE = /[|&;<>`()\n\r\0]/;

class ToolError extends Error {}

function inside(root, p) {
  const rel = path.relative(root, p);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function truncateHead(text, maxBytes) {
  const buf = Buffer.from(String(text), "utf8");
  if (buf.length <= maxBytes) return String(text);
  return `${buf.subarray(0, maxBytes).toString("utf8")}\n[output truncated: ${buf.length - maxBytes} more bytes omitted]`;
}

function tailText(text, maxBytes) {
  const buf = Buffer.from(String(text), "utf8");
  if (buf.length <= maxBytes) return String(text);
  return `[...${buf.length - maxBytes} earlier bytes omitted]\n${buf.subarray(buf.length - maxBytes).toString("utf8")}`;
}

function isBinary(buf) {
  return buf.subarray(0, 8000).includes(0);
}

function secretName(name) {
  return SECRET_NAME_RES.some((re) => re.test(name));
}

/**
 * Split a command string into argv. Whitespace separates tokens, single and double
 * quotes group, there is no escaping and no expansion. Throws ToolError on bad input.
 * @param {string} s
 * @returns {string[]}
 */
export function parseCommand(s) {
  if (typeof s !== "string" || !s.trim()) throw new ToolError("command must be a non-empty string");
  if (SHELL_META_RE.test(s)) throw new ToolError("shell operators are not allowed (no pipes, redirects, substitution, parentheses, ';', '&', backticks or newlines); there is no shell");
  const argv = [];
  let cur = "";
  let has = false;
  let quote = null;
  for (const c of s) {
    if (quote) {
      if (c === quote) quote = null;
      else cur += c;
    } else if (c === "'" || c === '"') {
      quote = c;
      has = true;
    } else if (/\s/.test(c)) {
      if (has) argv.push(cur);
      cur = "";
      has = false;
    } else {
      cur += c;
      has = true;
    }
  }
  if (quote) throw new ToolError("unterminated quote in command");
  if (has) argv.push(cur);
  if (!argv.length) throw new ToolError("empty command");
  return argv;
}

function baseTokens(argv) {
  return argv.map((t) => (t.includes("/") ? path.basename(t) : t));
}

function hasSequence(tokens, seq) {
  for (let i = 0; i + seq.length <= tokens.length; i++) {
    if (seq.every((t, j) => tokens[i + j] === t)) return true;
  }
  return false;
}

/**
 * Decide whether an argv may run.
 * @param {string[]} argv
 * @param {string[]} allowedBash entries like "npm test"
 * @param {string[]} [denyCommands]
 * @returns {{ok:boolean, reason?:string}}
 */
export function checkCommand(argv, allowedBash, denyCommands = []) {
  const tokens = baseTokens(argv);
  for (const d of [...BASE_DENY_COMMANDS, ...denyCommands]) {
    const seq = String(d).trim().split(/\s+/).filter(Boolean);
    if (seq.length && hasSequence(tokens, seq)) return { ok: false, reason: `command is denied (${seq.join(" ")})` };
  }
  // git with push/remote/config anywhere, even after options such as -C or -c.
  if (tokens[0] === "git" && tokens.some((t) => t === "push" || t === "remote" || t === "config")) {
    return { ok: false, reason: "command is denied (git push/remote/config)" };
  }
  // rm with recursive and force flags in any spelling.
  if (tokens[0] === "rm") {
    const flags = argv.slice(1).filter((a) => /^-/.test(a));
    const joined = flags.join("");
    if (/r/i.test(joined.replace(/--/g, "")) && /f/.test(joined.replace(/--/g, "")) || flags.some((f) => f === "--recursive" || f === "--force")) {
      return { ok: false, reason: "command is denied (rm -rf)" };
    }
  }
  const allowed = (allowedBash || []).some((entry) => {
    const seq = String(entry).trim().split(/\s+/).filter(Boolean);
    return seq.length > 0 && argv.length >= seq.length && seq.every((t, i) => argv[i] === t);
  });
  if (!allowed) return { ok: false, reason: "command is not in the allowed list" };
  return { ok: true };
}

function globToRegExp(pattern) {
  let g = String(pattern).replace(/\\/g, "/").replace(/^(\.\/)+/, "").replace(/^\/+/, "");
  const anyDepth = !g.includes("/");
  let re = "";
  let braces = 0;
  for (let i = 0; i < g.length; i++) {
    const c = g[i];
    if (c === "*") {
      if (g[i + 1] === "*") {
        if (g[i + 2] === "/") {
          re += "(?:.*/)?";
          i += 2;
        } else {
          re += ".*";
          i += 1;
        }
      } else re += "[^/]*";
    } else if (c === "?") re += "[^/]";
    else if (c === "{") {
      braces++;
      re += "(?:";
    } else if (c === "}" && braces > 0) {
      braces--;
      re += ")";
    } else if (c === "," && braces > 0) re += "|";
    else re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  while (braces-- > 0) re += ")";
  return new RegExp(`^${anyDepth ? "(?:.*/)?" : ""}${re}$`);
}

function isPlainObject(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function needString(args, key, { allowEmpty = false } = {}) {
  const v = args[key];
  if (typeof v !== "string" || (!allowEmpty && v === "")) throw new ToolError(`${key} must be a ${allowEmpty ? "" : "non-empty "}string`);
  return v;
}

function optInt(args, key, min, max) {
  const v = args[key];
  if (v === undefined || v === null) return undefined;
  if (!Number.isInteger(v) || v < min || v > max) throw new ToolError(`${key} must be an integer between ${min} and ${max}`);
  return v;
}

/**
 * Build the tool set for one run.
 * @param {object} o
 * @param {string} o.cwd working directory; every path is confined to it
 * @param {"readonly"|"edit"} o.mode
 * @param {string[]} [o.allowedBash] allowed command prefixes; run_command exists only in edit mode and only when non-empty
 * @param {string[]} [o.denyCommands] extra denied commands
 * @param {Record<string,string>} [o.env] extra environment for commands (secret-looking names are dropped)
 * @param {object} [o.limits] overrides of DEFAULT_LIMITS
 * @param {Function} [o.run] command runner, default lib/exec.mjs run (for tests)
 * @param {string} [o.homeDir] default os.homedir() (for tests)
 * @returns {{specs:{name:string,description:string,parameters:object}[], call:(name:string,args:any)=>Promise<{ok:boolean,output:string}>}}
 */
export function makeTools({ cwd, mode = "readonly", allowedBash = [], denyCommands = [], env = {}, limits = {}, run = realRun, homeDir } = {}) {
  if (typeof cwd !== "string" || !cwd) throw new Error("makeTools: cwd is required");
  if (mode !== "readonly" && mode !== "edit") throw new Error('makeTools: mode must be "readonly" or "edit"');
  const L = { ...DEFAULT_LIMITS, ...limits };
  const cwdAbs = path.resolve(cwd);
  const home = homeDir || os.homedir();
  const bashList = (allowedBash || []).map((s) => String(s).trim()).filter(Boolean);
  const canEdit = mode === "edit";
  const canRun = canEdit && bashList.length > 0;
  let cwdReal = null;
  const homeSecrets = new Set();

  async function init() {
    if (cwdReal) return;
    cwdReal = await fs.realpath(cwdAbs);
    for (const rel of HOME_SECRET_DIRS) {
      const p = path.join(home, rel);
      homeSecrets.add(p);
      try {
        homeSecrets.add(await fs.realpath(p));
      } catch {
        /* does not exist */
      }
    }
  }

  function checkSensitive(root, abs, shown) {
    const rel = path.relative(root, abs);
    const parts = rel.split(path.sep).filter(Boolean);
    if (parts.some((s) => s.toLowerCase() === ".git")) throw new ToolError(`access to .git is not allowed: ${shown}`);
    if (parts.length && secretName(parts[parts.length - 1])) throw new ToolError(`refusing to access a secret file: ${shown}`);
    for (const h of homeSecrets) {
      if (inside(h, abs)) throw new ToolError(`access to a protected location is not allowed: ${shown}`);
    }
  }

  /** Resolve a model-supplied path to a real absolute path inside cwd, or throw. */
  async function confine(p) {
    await init();
    if (typeof p !== "string" || !p || p.includes("\0")) throw new ToolError("path must be a non-empty string");
    let lexical = path.resolve(cwdReal, p);
    // An absolute path that names cwd through an unresolved symlink (for example /tmp on macOS).
    if (path.isAbsolute(p) && !inside(cwdReal, lexical) && inside(cwdAbs, path.resolve(p))) {
      lexical = path.join(cwdReal, path.relative(cwdAbs, path.resolve(p)));
    }
    if (!inside(cwdReal, lexical)) throw new ToolError(`path is outside the working directory: ${p}`);
    checkSensitive(cwdReal, lexical, p);
    let cur = lexical;
    const tail = [];
    let real;
    for (;;) {
      try {
        real = await fs.realpath(cur);
        break;
      } catch (e) {
        if (e.code === "ELOOP") throw new ToolError(`too many symlinks: ${p}`);
        if (e.code !== "ENOENT" && e.code !== "ENOTDIR") throw new ToolError(`cannot resolve path ${p}: ${e.code || e.message}`);
        let dangling = false;
        try {
          await fs.lstat(cur);
          dangling = true;
        } catch {
          /* really absent */
        }
        if (dangling) throw new ToolError(`path is a broken symlink: ${p}`);
        const parent = path.dirname(cur);
        if (parent === cur) throw new ToolError(`cannot resolve path: ${p}`);
        tail.unshift(path.basename(cur));
        cur = parent;
      }
    }
    const target = tail.length ? path.join(real, ...tail) : real;
    if (!inside(cwdReal, target)) throw new ToolError(`path is outside the working directory (symlink escape): ${p}`);
    checkSensitive(cwdReal, target, p);
    return target;
  }

  const rel = (abs) => path.relative(cwdReal, abs) || ".";

  async function readText(abs, shown) {
    const st = await fs.stat(abs).catch(() => null);
    if (!st) throw new ToolError(`file not found: ${shown}`);
    if (!st.isFile()) throw new ToolError(`not a regular file: ${shown}`);
    if (st.size > 5 * 1024 * 1024) throw new ToolError(`file is too large to read (${st.size} bytes): ${shown}; use grep`);
    const buf = await fs.readFile(abs);
    if (isBinary(buf)) throw new ToolError(`binary file, not shown: ${shown}`);
    return buf.toString("utf8");
  }

  async function writeBytes(abs, content) {
    await fs.mkdir(path.dirname(abs), { recursive: true });
    // O_NOFOLLOW: even a symlink swapped in after the check cannot be followed.
    const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_TRUNC | (fs.constants.O_NOFOLLOW ?? 0);
    const fh = await fs.open(abs, flags, 0o644);
    try {
      await fh.writeFile(content, "utf8");
    } finally {
      await fh.close();
    }
  }

  async function* walk(startAbs) {
    let visited = 0;
    const stack = [startAbs];
    while (stack.length) {
      const dir = stack.pop();
      let entries;
      try {
        entries = await fs.readdir(dir, { withFileTypes: true });
      } catch {
        continue;
      }
      entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
      const dirs = [];
      for (const e of entries) {
        if (++visited > L.maxWalkEntries) return;
        if (e.isSymbolicLink()) continue; // never follow links while walking
        const full = path.join(dir, e.name);
        if (e.isDirectory()) {
          if (!SKIP_DIRS.has(e.name)) dirs.push(full);
        } else if (e.isFile() && !secretName(e.name)) {
          yield full;
        }
      }
      for (let i = dirs.length - 1; i >= 0; i--) stack.push(dirs[i]);
    }
  }

  const impl = {
    async read_file(args) {
      const abs = await confine(needString(args, "path"));
      const offset = optInt(args, "offset", 1, 1e9) ?? 1;
      const limit = optInt(args, "limit", 1, 1e6) ?? 2000;
      const lines = (await readText(abs, args.path)).split("\n");
      if (lines.length && lines[lines.length - 1] === "") lines.pop();
      if (offset > lines.length && lines.length) throw new ToolError(`offset ${offset} is past the end of the file (${lines.length} lines)`);
      // Leave room for the continuation notice so the central output cap never cuts it off.
      const budget = Math.max(64, Math.min(L.maxReadBytes, L.maxOutputBytes) - 100);
      let out = "";
      let n = offset;
      for (; n < offset + limit && n <= lines.length; n++) {
        let line = lines[n - 1];
        if (line.length > L.maxLineChars) line = `${line.slice(0, L.maxLineChars)} [line truncated]`;
        const piece = `${n}\t${line}\n`;
        if (Buffer.byteLength(out) + Buffer.byteLength(piece) > budget) {
          if (!out) out = piece.slice(0, budget);
          out += `[truncated at ${budget} bytes: continue with offset=${n}]\n`;
          return out;
        }
        out += piece;
      }
      if (n <= lines.length) out += `[more lines follow: continue with offset=${n}]\n`;
      return out || "(empty file)\n";
    },

    async write_file(args) {
      const content = needString(args, "content", { allowEmpty: true });
      if (Buffer.byteLength(content) > L.maxWriteBytes) throw new ToolError(`content is too large (max ${L.maxWriteBytes} bytes)`);
      const abs = await confine(needString(args, "path"));
      const st = await fs.stat(abs).catch(() => null);
      if (st && !st.isFile()) throw new ToolError(`not a regular file: ${args.path}`);
      await writeBytes(abs, content);
      return `wrote ${Buffer.byteLength(content)} bytes to ${rel(abs)}`;
    },

    async edit_file(args) {
      const oldText = needString(args, "old_text");
      const newText = needString(args, "new_text", { allowEmpty: true });
      const replaceAll = args.replace_all === true;
      if (args.replace_all !== undefined && typeof args.replace_all !== "boolean") throw new ToolError("replace_all must be a boolean");
      const abs = await confine(needString(args, "path"));
      const text = await readText(abs, args.path);
      let count = 0;
      for (let i = text.indexOf(oldText); i !== -1; i = text.indexOf(oldText, i + oldText.length)) count++;
      if (count === 0) throw new ToolError("old_text was not found in the file");
      if (count > 1 && !replaceAll) throw new ToolError(`old_text occurs ${count} times; add surrounding context to make it unique or set replace_all`);
      const next = text.split(oldText).join(newText);
      if (Buffer.byteLength(next) > L.maxWriteBytes) throw new ToolError(`result would be too large (max ${L.maxWriteBytes} bytes)`);
      await writeBytes(abs, next);
      return `edited ${rel(abs)} (${count} replacement${count === 1 ? "" : "s"})`;
    },

    async glob(args) {
      const pattern = needString(args, "pattern");
      await init();
      const re = globToRegExp(pattern);
      const found = [];
      let more = false;
      for await (const f of walk(cwdReal)) {
        const r = rel(f).split(path.sep).join("/");
        if (re.test(r)) {
          if (found.length >= L.maxGlobResults) {
            more = true;
            break;
          }
          found.push(r);
        }
      }
      if (!found.length) return "(no matches)";
      return found.join("\n") + (more ? `\n[more than ${L.maxGlobResults} matches, list truncated; narrow the pattern]` : "");
    },

    async grep(args) {
      const pattern = needString(args, "pattern");
      let re;
      try {
        re = new RegExp(pattern, args.ignore_case === true ? "i" : "");
      } catch (e) {
        throw new ToolError(`invalid regular expression: ${e.message}`);
      }
      const globRe = args.glob !== undefined && args.glob !== null ? globToRegExp(needString(args, "glob")) : null;
      const startAbs = args.path !== undefined && args.path !== null ? await confine(needString(args, "path")) : (await init(), cwdReal);
      const st = await fs.stat(startAbs).catch(() => null);
      if (!st) throw new ToolError(`path not found: ${args.path}`);
      const files = st.isFile() ? [startAbs] : null;
      const matches = [];
      let more = false;
      const scan = async (f) => {
        const r = rel(f).split(path.sep).join("/");
        if (globRe && !globRe.test(r)) return;
        const fst = await fs.stat(f).catch(() => null);
        if (!fst || fst.size > L.maxGrepFileBytes) return;
        const buf = await fs.readFile(f).catch(() => null);
        if (!buf || isBinary(buf)) return;
        const lines = buf.toString("utf8").split("\n");
        for (let i = 0; i < lines.length; i++) {
          if (re.test(lines[i].slice(0, L.maxLineChars))) {
            if (matches.length >= L.maxGrepMatches) {
              more = true;
              return;
            }
            matches.push(`${r}:${i + 1}:${lines[i].slice(0, 300)}`);
          }
        }
      };
      if (files) {
        // A single named file is searched even when its name is on the skip lists, except secrets (confine refused those).
        await scan(startAbs);
      } else {
        for await (const f of walk(startAbs)) {
          await scan(f);
          if (more) break;
        }
      }
      if (!matches.length) return "(no matches)";
      return matches.join("\n") + (more ? `\n[stopped after ${L.maxGrepMatches} matches; narrow the search]` : "");
    },

    async run_command(args) {
      const argv = parseCommand(needString(args, "command"));
      const verdict = checkCommand(argv, bashList, denyCommands);
      if (!verdict.ok) throw new ToolError(verdict.reason);
      await init();
      const extras = {};
      for (const [k, v] of Object.entries(env || {})) {
        if (!SECRET_ENV_RE.test(k) && typeof v === "string") extras[k] = v;
      }
      const res = await run(argv[0], argv.slice(1), {
        cwd: cwdReal,
        env: scrubbedEnv(extras),
        scrubEnv: true,
        timeoutMs: L.commandTimeoutMs,
      });
      const parts = [`exit code: ${res.code}${res.timedOut ? " (timed out)" : ""}`];
      if (res.stdout) parts.push(`[stdout]\n${tailText(res.stdout, L.commandOutputTail)}`);
      if (res.stderr) parts.push(`[stderr]\n${tailText(res.stderr, L.commandOutputTail)}`);
      return { ok: res.code === 0 && !res.timedOut, output: parts.join("\n") };
    },
  };

  const pathProp = { type: "string", description: "Path relative to the repository root." };
  const SPECS = {
    read_file: {
      name: "read_file",
      description: "Read a text file with numbered lines. Use offset (1-based line) and limit to page through long files.",
      parameters: {
        type: "object",
        properties: { path: pathProp, offset: { type: "integer", description: "First line to show, 1-based." }, limit: { type: "integer", description: "Maximum number of lines." } },
        required: ["path"],
      },
    },
    write_file: {
      name: "write_file",
      description: "Create or overwrite a text file with the given content. Parent directories are created.",
      parameters: { type: "object", properties: { path: pathProp, content: { type: "string" } }, required: ["path", "content"] },
    },
    edit_file: {
      name: "edit_file",
      description: "Replace old_text with new_text in a file. old_text must occur exactly once unless replace_all is true.",
      parameters: {
        type: "object",
        properties: { path: pathProp, old_text: { type: "string" }, new_text: { type: "string" }, replace_all: { type: "boolean" } },
        required: ["path", "old_text", "new_text"],
      },
    },
    glob: {
      name: "glob",
      description: "List files matching a glob pattern such as src/**/*.js. A pattern without a slash matches file names at any depth. Maximum 200 results.",
      parameters: { type: "object", properties: { pattern: { type: "string" } }, required: ["pattern"] },
    },
    grep: {
      name: "grep",
      description: "Search file contents with a JavaScript regular expression. Returns path:line:text, maximum 100 matches. Skips binary files, node_modules and .git.",
      parameters: {
        type: "object",
        properties: {
          pattern: { type: "string" },
          path: { type: "string", description: "File or directory to search, default the repository root." },
          glob: { type: "string", description: "Only search files whose path matches this glob." },
          ignore_case: { type: "boolean" },
        },
        required: ["pattern"],
      },
    },
    run_command: {
      name: "run_command",
      description: `Run one allowed command without a shell (no pipes, redirects or substitution). Allowed command prefixes: ${bashList.join(", ")}.`,
      parameters: { type: "object", properties: { command: { type: "string" } }, required: ["command"] },
    },
  };

  const names = ["read_file", "glob", "grep"];
  if (canEdit) names.push("write_file", "edit_file");
  if (canRun) names.push("run_command");
  const specs = names.map((n) => SPECS[n]);
  const enabled = new Set(names);

  async function call(name, args) {
    try {
      if (!enabled.has(name)) throw new ToolError(`unknown tool: ${String(name).slice(0, 60)}`);
      if (!isPlainObject(args)) throw new ToolError("arguments must be a JSON object");
      const r = await impl[name](args);
      const res = typeof r === "string" ? { ok: true, output: r } : r;
      return { ok: res.ok, output: truncateHead(res.output, L.maxOutputBytes) };
    } catch (e) {
      const msg = e instanceof ToolError ? e.message : `${e?.code || "failed"}: ${String(e?.message || e).replaceAll(cwdAbs, ".")}`;
      return { ok: false, output: truncateHead(`error: ${msg}`, L.maxOutputBytes) };
    }
  }

  return { specs, call };
}
