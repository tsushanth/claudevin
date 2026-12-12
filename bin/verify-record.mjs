#!/usr/bin/env node
// verify-record: post a verification record on a pull request, for the `auto_merge_verified` autonomy level
// (docs/AUTONOMY.md, "The verified rung"). Run it on the machine that did the verification (the one with the phone
// or the Android toolchain) AFTER the build or test run, signed in to `gh` as an account in the repo's allowed_actors.
//
//   node bin/verify-record.mjs <owner/repo> <pr> <device|tests> <pass|fail> "<note>" [--sha <full head sha>]
//
// The comment starts with `<!-- claudevin:verified sha=<head> kind=<kind> result=<result> -->` and the note follows.
// The record binds to the PR head sha. Without --sha that is the head at the moment of posting, so pass --sha with the
// commit you actually tested: the script then refuses (exit 1) if the PR head has moved since.
// This script needs no claudevin config and never merges, labels or approves anything.
// Exit codes: 0 posted, 1 error, 2 usage.
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import * as githubLib from "../lib/github.mjs";
import { renderVerificationMarker, VERIFICATION_KINDS, VERIFICATION_RESULTS } from "../factory/policy.mjs";

export const USAGE = `usage: verify-record <owner/repo> <pr-number> <${VERIFICATION_KINDS.join("|")}> <${VERIFICATION_RESULTS.join("|")}> "<note>" [--sha <full head sha>]

Posts the verification record comment for the PR's CURRENT head commit. Run it as a GitHub user that is in the repo's
allowed_actors, after the verification finished. --sha pins the commit you tested: the script refuses if the head moved.`;

const MAX_NOTE = 1500;

/** Make the free text safe to post: printable ASCII, no HTML comments (cannot fake a marker), no live mentions. */
export function cleanNote(text, max = MAX_NOTE) {
  const t = String(text ?? "")
    .replace(/[^\x20-\x7e\n]/g, "?")
    .replace(/<!--|-->/g, "")
    .replace(/@/g, "(at)")
    .replace(/[ \t]+/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return t.length > max ? `${t.slice(0, max - 3)}...` : t;
}

/**
 * @param {string[]} argv arguments after the script name
 * @param {{github?:object, gh?:Function, out?:(s:string)=>void, err?:(s:string)=>void}} [deps] injectable for tests
 * @returns {Promise<number>} exit code
 */
export async function main(argv, deps = {}) {
  const out = deps.out ?? ((s) => process.stdout.write(`${s}\n`));
  const err = deps.err ?? ((s) => process.stderr.write(`${s}\n`));
  const github = deps.github ?? githubLib;
  const ghDeps = { gh: deps.gh };

  const positional = [];
  let pinned = null;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--sha" || a.startsWith("--sha=")) {
      pinned = a === "--sha" ? argv[++i] : a.slice(6);
    } else if (a === "--help" || a === "-h") {
      out(USAGE);
      return 0;
    } else if (a.startsWith("--")) {
      err(`unknown option: ${a}\n\n${USAGE}`);
      return 2;
    } else {
      positional.push(a);
    }
  }
  const [repo, prArg, kind, result, ...noteParts] = positional;
  if (!repo || !prArg || !kind || !result) {
    err(USAGE);
    return 2;
  }
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) {
    err(`invalid repo ${JSON.stringify(repo)}: expected owner/name`);
    return 2;
  }
  const number = Number(prArg);
  if (!Number.isInteger(number) || number <= 0) {
    err(`invalid pull request number ${JSON.stringify(prArg)}`);
    return 2;
  }
  if (!VERIFICATION_KINDS.includes(kind)) {
    err(`kind must be one of: ${VERIFICATION_KINDS.join(", ")} (got ${JSON.stringify(kind)})`);
    return 2;
  }
  if (!VERIFICATION_RESULTS.includes(result)) {
    err(`result must be one of: ${VERIFICATION_RESULTS.join(", ")} (got ${JSON.stringify(result)})`);
    return 2;
  }
  if (pinned !== null && !/^[0-9a-f]{40}$/i.test(String(pinned))) {
    err("--sha must be the full 40 character commit sha");
    return 2;
  }

  try {
    const pr = await github.getPull(repo, number, ghDeps);
    const sha = String(pr?.head?.sha || "").toLowerCase();
    if (!/^[0-9a-f]{40}$/.test(sha)) throw new Error(`could not read the head sha of ${repo}#${number}`);
    if (pr.state !== "open" || pr.merged === true) throw new Error(`${repo}#${number} is not open; nothing to verify`);
    if (pinned !== null && String(pinned).toLowerCase() !== sha) {
      throw new Error(`the PR head is ${sha.slice(0, 10)}, not the ${String(pinned).slice(0, 10)} you verified: it moved, so verify the new head and run this again`);
    }
    const note = cleanNote(noteParts.join(" ")) || "(no note)";
    const body = `${renderVerificationMarker({ sha, kind, result })}\nVerification by ${kind}: ${result.toUpperCase()} for ${sha.slice(0, 10)}.\n\n${note}`;
    const posted = await github.commentIssue(repo, number, body, ghDeps);
    out(`posted ${kind} ${result} record for ${repo}#${number} at ${sha}${posted?.html_url ? `: ${posted.html_url}` : ""}`);
    return 0;
  } catch (e) {
    err(`verify-record: ${String(e?.message ?? e)}`);
    return 1;
  }
}

function isMain() {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMain()) {
  main(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
