import test from "node:test";
import assert from "node:assert/strict";
import { resolveProvider, runLLM, makeRunner, validateLlmConfig, PROVIDER_NAMES } from "./index.mjs";

const OK = { ok: true, text: "x", costUsd: 0, turns: 1, quota: false };

test("default provider is claude-code when no llm block", () => {
  assert.equal(resolveProvider({}, "implement").provider, "claude-code");
  assert.equal(resolveProvider(undefined, "review").provider, "claude-code");
});

test("role block without provider merges over the default", () => {
  const cfg = { llm: { provider: "openai-compatible", base_url: "http://localhost:11434/v1", model: "big", roles: { review: { model: "small" } } } };
  const r = resolveProvider(cfg, "review");
  assert.equal(r.model, "small");
  assert.equal(r.base_url, "http://localhost:11434/v1");
  assert.equal(r.roles, undefined);
  assert.equal(resolveProvider(cfg, "implement").model, "big");
});

test("role block with another provider stands alone", () => {
  const cfg = { llm: { provider: "openai-compatible", base_url: "http://x/v1", model: "m", roles: { plan: { provider: "claude-code" } } } };
  const r = resolveProvider(cfg, "plan");
  assert.deepEqual(r, { provider: "claude-code" });
});

test("runLLM dispatches by role and drops claude model alias for other providers", async () => {
  const seen = [];
  const providers = {
    "claude-code": { run: async (o) => (seen.push(["cc", o.model, o.role]), OK) },
    "openai-compatible": { run: async (o) => (seen.push(["oa", o.model, o.role]), OK) },
  };
  const config = { llm: { provider: "openai-compatible", base_url: "http://x/v1", model: "m1", roles: { review: { provider: "claude-code" } } } };
  await runLLM({ prompt: "p", model: "sonnet" }, { config, providers });
  await runLLM({ prompt: "p", model: "sonnet", role: "review" }, { config, providers });
  assert.deepEqual(seen, [["oa", "m1", "implement"], ["cc", "sonnet", "review"]]);
});

test("unknown provider is a clear error", async () => {
  await assert.rejects(() => runLLM({ prompt: "p" }, { config: { llm: { provider: "nope" } } }), /unknown llm provider/);
});

test("makeRunner binds config", async () => {
  const providers = { "claude-code": { run: async () => OK } };
  const r = await makeRunner({}, { providers })({ prompt: "p" });
  assert.equal(r.ok, true);
});

test("validateLlmConfig flags missing fields, bad roles and literal keys", () => {
  assert.deepEqual(validateLlmConfig(undefined), []);
  assert.deepEqual(validateLlmConfig({ provider: "claude-code" }), []);
  const p = validateLlmConfig({ provider: "openai-compatible", roles: { bogus: {} }, api_key: "zzz" });
  assert.ok(p.some((x) => /base_url/.test(x)));
  assert.ok(p.some((x) => /model/.test(x)));
  assert.ok(p.some((x) => /bogus/.test(x)));
  assert.ok(p.some((x) => /never put a key/.test(x)));
  assert.ok(PROVIDER_NAMES.includes("command"));
});

test("secrets_from_keychain fills env for non-claude providers only, env wins", async () => {
  let got = null;
  const providers = {
    "openai-compatible": { run: async (o, c, d) => ((got = d.env), OK) },
    "claude-code": { run: async (o, c, d) => ((got = d.env), OK) },
  };
  const llm = { provider: "openai-compatible", base_url: "http://x/v1", model: "m", secrets_from_keychain: { FAKE_KEY: "svc", HAVE: "svc2" } };
  const keychainGet = (svc) => (svc === "svc" ? "from-keychain" : "ignored");
  await runLLM({ prompt: "p" }, { config: { llm }, providers, env: { HAVE: "already" }, keychainGet });
  assert.equal(got.FAKE_KEY, "from-keychain");
  assert.equal(got.HAVE, "already");
  got = "untouched";
  await runLLM({ prompt: "p" }, { config: { llm: { ...llm, provider: "claude-code" } }, providers, env: undefined, keychainGet });
  assert.equal(got, undefined);
  assert.ok(validateLlmConfig({ ...llm, secrets_from_keychain: { A: 1 } }).some((x) => /secrets_from_keychain/.test(x)));
});
