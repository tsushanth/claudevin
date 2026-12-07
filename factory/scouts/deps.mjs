// Scout: dependency freshness and advisories.
// npm: `npm outdated --json` + `npm audit --json`. python: `pip list --outdated --format=json`.
// Findings only for patch/minor bumps and for high/critical advisories, one per package group.
import fs from "node:fs";
import path from "node:path";
import { fence, hashKey, safeTitle, sev, getRun, withWorktree, body } from "./common.mjs";

export const name = "deps";

const CMD_TIMEOUT_MS = 180_000;
const MAX_LIST = 15;

/** Parse "1.2.3" or "v1.2.3-beta" to [major, minor, patch] or null. */
export function parseVersion(v) {
  const m = /^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?/.exec(String(v ?? "").trim());
  if (!m) return null;
  return [Number(m[1]), Number(m[2] || 0), Number(m[3] || 0)];
}

/**
 * "patch" | "minor" | "major" for current -> target, or null when it is not an upgrade.
 */
export function bumpType(current, target) {
  const a = parseVersion(current);
  const b = parseVersion(target);
  if (!a || !b) return null;
  for (let i = 0; i < 3; i++) {
    if (b[i] > a[i]) return i === 0 ? "major" : i === 1 ? "minor" : "patch";
    if (b[i] < a[i]) return null;
  }
  return null;
}

/**
 * Group key for a package: its npm scope, else the part before the first "-" or ".".
 * "react" and "react-dom" share a group; "@types/node" and "@types/jest" share "@types".
 */
export function groupOf(pkg) {
  const n = String(pkg).toLowerCase();
  if (n.startsWith("@") && n.includes("/")) return n.split("/")[0];
  return n.split(/[-._]/)[0] || n;
}

function safePkg(n) {
  return /^[A-Za-z0-9@/_.~-]{1,100}$/.test(String(n)) ? String(n) : null;
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

function parseJsonOut(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function lockedVersion(dir, pkg) {
  const lock = readJson(path.join(dir, "package-lock.json"));
  return lock?.packages?.[`node_modules/${pkg}`]?.version ?? lock?.dependencies?.[pkg]?.version ?? null;
}

async function scanNpm({ dir, run }) {
  const findings = [];

  // Outdated: patch and minor only.
  const o = await run("npm", ["outdated", "--json"], { cwd: dir, timeoutMs: CMD_TIMEOUT_MS, scrubEnv: true });
  const outdated = parseJsonOut(o.stdout) || {};
  const groups = new Map();
  for (const [pkg, info] of Object.entries(outdated)) {
    if (!safePkg(pkg) || !info || typeof info !== "object") continue;
    const current = info.current || lockedVersion(dir, pkg);
    const target = info.wanted;
    const bump = bumpType(current, target);
    if (bump !== "patch" && bump !== "minor") continue;
    const g = groupOf(pkg);
    if (!groups.has(g)) groups.set(g, []);
    groups.get(g).push({ pkg, current, target, bump });
  }
  for (const [g, list] of groups) {
    list.sort((a, b) => a.pkg.localeCompare(b.pkg));
    const lines = list.slice(0, MAX_LIST).map((x) => `${x.pkg}: ${x.current} -> ${x.target} (${x.bump})`);
    if (list.length > MAX_LIST) lines.push(`... and ${list.length - MAX_LIST} more`);
    findings.push({
      key: hashKey("deps-npm", g),
      title: `Update npm dependencies: ${safeTitle(g, 60)} (${list.length} package${list.length === 1 ? "" : "s"})`,
      body: body(
        "These npm packages have patch or minor updates within their declared range. Update the manifest and lockfile for them only, no major upgrades:",
        fence(lines.join("\n"), { max: 1500 }),
      ),
      severity: list.some((x) => x.bump === "minor") ? 2 : 1,
      est_lines: Math.min(120, 10 + 6 * list.length),
    });
  }

  // Audit: high and critical only.
  const a = await run("npm", ["audit", "--json"], { cwd: dir, timeoutMs: CMD_TIMEOUT_MS, scrubEnv: true });
  const audit = parseJsonOut(a.stdout);
  const vulns = audit && audit.vulnerabilities && typeof audit.vulnerabilities === "object" ? audit.vulnerabilities : {};
  const agroups = new Map();
  for (const [pkg, v] of Object.entries(vulns)) {
    if (!safePkg(pkg) || !v) continue;
    if (v.severity !== "high" && v.severity !== "critical") continue;
    const g = groupOf(pkg);
    if (!agroups.has(g)) agroups.set(g, []);
    agroups.get(g).push({ pkg, v });
  }
  for (const [g, list] of agroups) {
    list.sort((x, y) => x.pkg.localeCompare(y.pkg));
    const critical = list.some((x) => x.v.severity === "critical");
    const lines = [];
    for (const { pkg, v } of list.slice(0, MAX_LIST)) {
      const fix = v.fixAvailable;
      const fixText =
        fix === true ? "fix available" : fix && typeof fix === "object"
          ? `fix: ${fix.name}@${fix.version}${fix.isSemVerMajor ? " (major)" : ""}`
          : "no fix listed";
      const titles = (Array.isArray(v.via) ? v.via : [])
        .filter((x) => x && typeof x === "object" && x.title)
        .map((x) => x.title)
        .slice(0, 2)
        .join("; ");
      lines.push(`${pkg} [${v.severity}] ${fixText}${titles ? " - " + titles : ""}`);
    }
    findings.push({
      key: hashKey("deps-npm-audit", g),
      title: `Fix ${critical ? "critical" : "high"} npm advisories: ${safeTitle(g, 60)}`,
      body: body(
        "`npm audit` reports high or critical advisories for these packages. Apply the smallest safe fix (a lockfile update or a patch/minor bump if possible). If the only fix is a major upgrade, say so in the PR instead of doing it:",
        fence(lines.join("\n"), { max: 1800 }),
      ),
      severity: critical ? 5 : 4,
      est_lines: Math.min(120, 15 + 8 * list.length),
    });
  }
  return findings;
}

async function scanPython({ dir, run }) {
  const manifests = ["requirements.txt", "pyproject.toml", "setup.py", "Pipfile"].filter((f) => fs.existsSync(path.join(dir, f)));
  if (!manifests.length) return [];
  const text = manifests.map((f) => fs.readFileSync(path.join(dir, f), "utf8")).join("\n").toLowerCase();
  const r = await run("pip", ["list", "--outdated", "--format=json"], { cwd: dir, timeoutMs: CMD_TIMEOUT_MS, scrubEnv: true });
  const list = parseJsonOut(r.stdout);
  if (!Array.isArray(list)) return [];
  const groups = new Map();
  for (const p of list) {
    if (!p || !safePkg(p.name)) continue;
    if (!text.includes(String(p.name).toLowerCase())) continue; // only packages the repo names itself
    const bump = bumpType(p.version, p.latest_version);
    if (bump !== "patch" && bump !== "minor") continue;
    const g = groupOf(p.name);
    if (!groups.has(g)) groups.set(g, []);
    groups.get(g).push({ pkg: p.name, current: p.version, target: p.latest_version, bump });
  }
  const findings = [];
  for (const [g, items] of groups) {
    items.sort((a, b) => a.pkg.localeCompare(b.pkg));
    const lines = items.slice(0, MAX_LIST).map((x) => `${x.pkg}: ${x.current} -> ${x.target} (${x.bump})`);
    findings.push({
      key: hashKey("deps-pip", g),
      title: `Update Python dependencies: ${safeTitle(g, 60)} (${items.length} package${items.length === 1 ? "" : "s"})`,
      body: body(
        "These Python packages have patch or minor updates available. Update the version pins in the manifest for them only, no major upgrades:",
        fence(lines.join("\n"), { max: 1500 }),
      ),
      severity: items.some((x) => x.bump === "minor") ? 2 : 1,
      est_lines: Math.min(120, 8 + 5 * items.length),
    });
  }
  return findings;
}

/**
 * @param {{repo:string, repoCfg:object, deps:object}} args
 */
export async function scan({ repo, repoCfg, deps }) {
  const run = await getRun(deps);
  return withWorktree(deps, repo, repoCfg, async (dir) => {
    const findings = [];
    if (fs.existsSync(path.join(dir, "package.json"))) findings.push(...(await scanNpm({ dir, run })));
    findings.push(...(await scanPython({ dir, run })));
    return findings.map((f) => ({ ...f, severity: sev(f.severity) }));
  });
}
