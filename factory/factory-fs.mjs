// The only way the objective, self-improvement and prompt-override code touches the disk.
//
// Every write, copy, move and delete goes through the helpers here, and every helper refuses a
// path that is not inside <state>/factory/. That is the structural guarantee behind "the factory
// never changes its own guardrails, allowlists, deny paths, autonomy, oversight settings or
// config": those live in config/repos.json (outside the state directory) and nothing in the
// self-improvement modules has a way to write there. A test scans those modules and fails if they
// call node:fs mutators directly.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { stateDir } from "../lib/paths.mjs";

/** <state>/factory */
export const factoryRoot = () => path.join(stateDir(), "factory");

function realOfNearest(p) {
  let cur = p;
  for (;;) {
    try {
      return path.join(fs.realpathSync(cur), path.relative(cur, p));
    } catch {
      const up = path.dirname(cur);
      if (up === cur) return p;
      cur = up;
    }
  }
}

/**
 * Absolute path of `parts` under <state>/factory. Throws when the result escapes that directory
 * (`..`, absolute parts, or a symlink leading out).
 * @param {...string} parts
 * @returns {string}
 */
export function inFactory(...parts) {
  const root = path.resolve(factoryRoot());
  const abs = path.resolve(root, ...parts.map(String));
  if (abs !== root && !abs.startsWith(root + path.sep)) throw new Error(`refusing a path outside ${root}: ${abs}`);
  const realRoot = realOfNearest(root);
  const real = realOfNearest(abs);
  if (real !== realRoot && !real.startsWith(realRoot + path.sep)) throw new Error(`refusing a path that leaves ${root} through a link: ${abs}`);
  return abs;
}

function inside(file) {
  const root = path.resolve(factoryRoot());
  return inFactory(path.relative(root, path.resolve(String(file))));
}

/** Atomic write of text. */
export function writeText(file, text) {
  const abs = inside(file);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  const tmp = `${abs}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  fs.writeFileSync(tmp, String(text), "utf8");
  fs.renameSync(tmp, abs);
  return abs;
}

/** File text or null when absent/unreadable. Reads are not restricted. */
export function readText(file) {
  try {
    return fs.readFileSync(String(file), "utf8");
  } catch {
    return null;
  }
}

/** JSON file or the fallback. */
export function readJson(file, fallback = null) {
  const t = readText(file);
  if (t === null) return fallback;
  try {
    return JSON.parse(t);
  } catch {
    return fallback;
  }
}

export function writeJson(file, value) {
  return writeText(file, JSON.stringify(value, null, 2) + "\n");
}

export function removeFile(file) {
  const abs = inside(file);
  fs.rmSync(abs, { force: true });
  return abs;
}

export function copyFile(src, dst) {
  const to = inside(dst);
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.copyFileSync(String(src), to);
  return to;
}

export function moveFile(src, dst) {
  const from = inside(src);
  const to = inside(dst);
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.renameSync(from, to);
  return to;
}

/** File names in a directory (sorted), or []. */
export function listFiles(dir) {
  try {
    return fs.readdirSync(String(dir)).sort();
  } catch {
    return [];
  }
}

export function exists(file) {
  return fs.existsSync(String(file));
}

export const sha256 = (text) => crypto.createHash("sha256").update(String(text), "utf8").digest("hex");

/**
 * Run `fn(dir)` with an empty scratch directory in the OS temp dir (an empty cwd for a read-only
 * model step) and delete it afterwards. It never touches anything else.
 */
export async function withTempDir(fn, prefix = "claudevin-scratch-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  try {
    return await fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
