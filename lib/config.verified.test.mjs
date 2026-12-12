// Load-time validation of the autonomy level "auto_merge_verified".
import test from "node:test";
import assert from "node:assert/strict";
import { loadConfig, repoConfig, AUTONOMY_LEVELS } from "./config.mjs";

const load = (repo) => loadConfig({ owner_login: "octo", repos: { "octo/app": repo } });

test("auto_merge_verified is a known autonomy level, and draft_only stays the default", () => {
  assert.ok(AUTONOMY_LEVELS.includes("auto_merge_verified"));
  assert.equal(repoConfig(load({}), "octo/app").autonomy, "draft_only");
});

test("auto_merge_verified loads when revert_on_failure is on (explicitly or by default)", () => {
  assert.equal(repoConfig(load({ autonomy: "auto_merge_verified" }), "octo/app").autonomy, "auto_merge_verified");
  assert.equal(repoConfig(load({ autonomy: "auto_merge_verified", release: { revert_on_failure: true } }), "octo/app").autonomy, "auto_merge_verified");
});

test("auto_merge_verified is refused unless release.revert_on_failure is true", () => {
  assert.throws(() => load({ autonomy: "auto_merge_verified", release: { revert_on_failure: false } }), /auto_merge_verified.*needs: release\.revert_on_failure must be true/);
});

test("auto_merge_verified does not need test_commands or a post-merge check (unlike auto_merge_tested)", () => {
  const r = repoConfig(load({ autonomy: "auto_merge_verified" }), "octo/app");
  assert.deepEqual(r.test_commands, []);
  assert.deepEqual(r.release.post_merge_check, []);
});

test("other levels are unaffected by the new rule, and a wrong spelling is still an error", () => {
  assert.equal(repoConfig(load({ autonomy: "draft_only", release: { revert_on_failure: false } }), "octo/app").autonomy, "draft_only");
  assert.equal(repoConfig(load({ autonomy: "auto_merge_low_risk", release: { revert_on_failure: false } }), "octo/app").autonomy, "auto_merge_low_risk");
  assert.throws(() => load({ autonomy: "auto_merge_verify" }), /autonomy must be one of/);
  assert.throws(() => load({ autonomy: "AUTO_MERGE_VERIFIED" }), /autonomy/);
});
