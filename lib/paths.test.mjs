import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { stateDir, ensureDirs, repoSlug } from "./paths.mjs";
import { useTempState } from "../test/helpers.mjs";

test("stateDir honours SWE_AGENT_STATE", () => {
  const t = useTempState();
  try {
    assert.equal(stateDir(), path.resolve(t.dir));
  } finally {
    t.cleanup();
  }
});

test("stateDir defaults under the home directory", () => {
  const prev = process.env.SWE_AGENT_STATE;
  delete process.env.SWE_AGENT_STATE;
  try {
    assert.equal(stateDir(), path.join(os.homedir(), ".claude-swe-agent"));
  } finally {
    if (prev !== undefined) process.env.SWE_AGENT_STATE = prev;
  }
});

test("ensureDirs creates subdirs and returns paths", () => {
  const t = useTempState();
  try {
    const p = ensureDirs();
    for (const k of ["queue", "work", "knowledge", "locks"]) assert.ok(fs.statSync(p[k]).isDirectory(), k);
    assert.equal(p.ledger, path.join(p.root, "ledger.jsonl"));
    assert.equal(p.quotaFile, path.join(p.root, "quota_pause_until"));
    ensureDirs(); // idempotent
  } finally {
    t.cleanup();
  }
});

test("repoSlug converts and validates", () => {
  assert.equal(repoSlug("acme/widgets"), "acme__widgets");
  assert.throws(() => repoSlug("nope"));
  assert.throws(() => repoSlug("a/b/c"));
  assert.throws(() => repoSlug("../x/y z"));
});
