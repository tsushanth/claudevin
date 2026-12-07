#!/usr/bin/env node
// Render, install and remove the launchd agents for claudevin.
//   node router/install-launchd.mjs [--print]      print both plists (default)
//   node router/install-launchd.mjs --install      write to ~/Library/LaunchAgents and bootstrap
//   node router/install-launchd.mjs --uninstall    bootout and remove
// Options: --repo-dir <dir> --node <path> --state-dir <dir>
// Nothing here embeds credentials: gh and claude use their own stored logins.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

export const ROUTER_LABEL = "com.claudevin.router";
export const WORKER_LABEL = "com.claudevin.worker";
export const FACTORY_LABEL = "com.claudevin.factory";

const SECRET_KEY_RE = /(token|secret|password|passwd|api[_-]?key|credential|auth)/i;

/**
 * Escape text for use inside XML element content.
 * @param {string} s
 * @returns {string}
 */
export function xmlEscape(s) {
  return String(s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

/**
 * Directories put on PATH for the jobs: the node binary's directory, then common
 * Homebrew and system locations.
 * @param {string} nodePath
 * @returns {string}
 */
export function buildPath(nodePath) {
  const dirs = [path.dirname(nodePath), "/opt/homebrew/bin", "/opt/homebrew/sbin", "/usr/local/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"];
  return [...new Set(dirs)].join(":");
}

const s = (v) => `<string>${xmlEscape(v)}</string>`;

/**
 * Render one launchd plist.
 * @param {string} label
 * @param {string[]} programArgs
 * @param {{intervalSec?:number, keepAlive?:boolean, throttle?:number, workingDir:string, logDir:string, envVars?:Object<string,string>}} opts
 *   intervalSec -> StartInterval. keepAlive -> RunAtLoad + KeepAlive.
 * @returns {string}
 */
export function renderPlist(label, programArgs, { intervalSec, keepAlive, throttle, nice, workingDir, logDir, envVars = {} } = {}) {
  if (!label || !Array.isArray(programArgs) || !programArgs.length) throw new Error("renderPlist: label and programArgs are required");
  if (!workingDir || !logDir) throw new Error("renderPlist: workingDir and logDir are required");
  for (const k of Object.keys(envVars)) {
    if (SECRET_KEY_RE.test(k)) throw new Error(`renderPlist: refusing to embed ${k} (no secrets in plists)`);
  }
  const env = { ...envVars };
  if (!env.PATH) env.PATH = buildPath(programArgs[0]);
  const out = ["<?xml version=\"1.0\" encoding=\"UTF-8\"?>", "<!DOCTYPE plist PUBLIC \"-//Apple//DTD PLIST 1.0//EN\" \"http://www.apple.com/DTDs/PropertyList-1.0.dtd\">", "<plist version=\"1.0\">", "<dict>"];
  out.push(`  <key>Label</key>\n  ${s(label)}`);
  out.push(`  <key>ProgramArguments</key>\n  <array>\n${programArgs.map((a) => `    ${s(a)}`).join("\n")}\n  </array>`);
  out.push(`  <key>WorkingDirectory</key>\n  ${s(workingDir)}`);
  out.push(`  <key>EnvironmentVariables</key>\n  <dict>\n${Object.entries(env).map(([k, v]) => `    <key>${xmlEscape(k)}</key>\n    ${s(v)}`).join("\n")}\n  </dict>`);
  if (intervalSec) out.push(`  <key>StartInterval</key>\n  <integer>${Math.trunc(intervalSec)}</integer>`);
  if (keepAlive) out.push("  <key>RunAtLoad</key>\n  <true/>\n  <key>KeepAlive</key>\n  <true/>");
  if (throttle) out.push(`  <key>ThrottleInterval</key>\n  <integer>${Math.trunc(throttle)}</integer>`);
  // Low priority so a shared machine (for example a Mac mini running other jobs) is not starved.
  if (nice) out.push(`  <key>Nice</key>\n  <integer>${Math.trunc(nice)}</integer>\n  <key>ProcessType</key>\n  <string>Background</string>`);
  out.push(`  <key>StandardOutPath</key>\n  ${s(path.join(logDir, `${label}.out.log`))}`);
  out.push(`  <key>StandardErrorPath</key>\n  ${s(path.join(logDir, `${label}.err.log`))}`);
  out.push("</dict>", "</plist>", "");
  return out.join("\n");
}

/**
 * Render both plists.
 * @param {{repoDir:string, nodePath:string, stateDir:string}} p
 * @returns {{router:{label:string, plist:string}, worker:{label:string, plist:string}}}
 */
export function renderAll({ repoDir, nodePath, stateDir }) {
  const logDir = path.join(stateDir, "logs");
  const envVars = { PATH: buildPath(nodePath), CLAUDEVIN_STATE: stateDir };
  // Non-secret pass-through: a custom claude binary (for example a multi-account wrapper) and a config path.
  for (const k of ["CLAUDE_BIN", "CLAUDEVIN_CONFIG"]) if (process.env[k]) envVars[k] = process.env[k];
  const nice = Number(process.env.CLAUDEVIN_NICE ?? 10);
  const common = { workingDir: repoDir, logDir, envVars, ...(nice > 0 ? { nice } : {}) };
  return {
    router: {
      label: ROUTER_LABEL,
      plist: renderPlist(ROUTER_LABEL, [nodePath, path.join(repoDir, "bin", "agentctl.mjs"), "poll", "--loop"], { ...common, keepAlive: true, throttle: 30 }),
    },
    worker: {
      label: WORKER_LABEL,
      plist: renderPlist(WORKER_LABEL, [nodePath, path.join(repoDir, "worker", "daemon.mjs")], { ...common, keepAlive: true, throttle: 30 }),
    },
    // The factory loop: scouts, planner, release policy, learning, every factory.tick_minutes (re-read each cycle); a lock file makes overlap safe.
    factory: {
      label: FACTORY_LABEL,
      plist: renderPlist(FACTORY_LABEL, [nodePath, path.join(repoDir, "bin", "agentctl.mjs"), "factory"], { ...common, keepAlive: true, throttle: 30 }),
    },
  };
}

function parseArgs(argv) {
  const o = { mode: "print" };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--install") o.mode = "install";
    else if (a === "--uninstall") o.mode = "uninstall";
    else if (a === "--print") o.mode = "print";
    else if (a === "--repo-dir") o.repoDir = argv[++i];
    else if (a === "--node") o.nodePath = argv[++i];
    else if (a === "--state-dir") o.stateDir = argv[++i];
    else throw new Error(`unknown argument: ${a}`);
  }
  return o;
}

function launchAgentsDir() {
  return path.join(os.homedir(), "Library", "LaunchAgents");
}

/**
 * CLI entry. Returns the process exit code.
 * @param {string[]} argv
 * @param {{out?:(s:string)=>void, exec?:Function}} [io]
 * @returns {number}
 */
export function main(argv = process.argv.slice(2), io = {}) {
  const out = io.out || ((t) => process.stdout.write(t));
  const exec = io.exec || ((cmd, args) => execFileSync(cmd, args, { stdio: "pipe" }));
  const o = parseArgs(argv);
  const repoDir = path.resolve(o.repoDir || path.join(path.dirname(fileURLToPath(import.meta.url)), ".."));
  const nodePath = o.nodePath || process.execPath;
  const stateDir = path.resolve(o.stateDir || process.env.CLAUDEVIN_STATE || path.join(os.homedir(), ".claudevin"));
  const all = renderAll({ repoDir, nodePath, stateDir });
  const jobs = [all.router, all.worker, all.factory];

  if (o.mode === "print") {
    for (const j of jobs) out(`<!-- ${j.label} -->\n${j.plist}\n`);
    return 0;
  }
  if (process.platform !== "darwin" && !io.exec) throw new Error("launchd is only available on macOS; see docs/systemd for Linux");
  const uid = typeof process.getuid === "function" ? process.getuid() : 0;
  const domain = `gui/${uid}`;
  const dir = launchAgentsDir();

  if (o.mode === "install") {
    fs.mkdirSync(dir, { recursive: true });
    fs.mkdirSync(path.join(stateDir, "logs"), { recursive: true });
    for (const j of jobs) {
      const file = path.join(dir, `${j.label}.plist`);
      fs.writeFileSync(file, j.plist);
      try {
        exec("launchctl", ["bootout", `${domain}/${j.label}`]); // idempotent reinstall
      } catch {
        // not loaded yet
      }
      exec("launchctl", ["bootstrap", domain, file]);
      out(`installed ${j.label}\n`);
    }
    return 0;
  }

  for (const j of jobs) {
    const file = path.join(dir, `${j.label}.plist`);
    try {
      exec("launchctl", ["bootout", `${domain}/${j.label}`]);
    } catch {
      // not loaded
    }
    fs.rmSync(file, { force: true });
    out(`removed ${j.label}\n`);
  }
  return 0;
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url))) {
  try {
    process.exit(main());
  } catch (err) {
    process.stderr.write(`install-launchd: ${err.message}\n`);
    process.exit(1);
  }
}
