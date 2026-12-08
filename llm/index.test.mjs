import test from "node:test";
import assert from "node:assert/strict";
import { resolveProvider, runLLM, makeRunner, validateLlmConfig, PROVIDER_NAMES, ROLES, RESEARCH_ALLOWED_TOOLS, RESEARCH_DISALLOWED_TOOLS, hardenResearch } from "./index.mjs";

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

test("validateLlmConfig accepts a boolean text_tool_calls and flags any other value", () => {
  const base = { provider: "openai-compatible", base_url: "http://localhost:11434/v1", model: "m" };
  assert.deepEqual(validateLlmConfig({ ...base, text_tool_calls: true }), []);
  assert.deepEqual(validateLlmConfig({ ...base, text_tool_calls: false }), []);
  assert.ok(validateLlmConfig({ ...base, text_tool_calls: "yes" }).some((x) => /text_tool_calls/.test(x)));
  assert.ok(validateLlmConfig({ ...base, roles: { implement: { text_tool_calls: 1 } } }).some((x) => /llm\.roles\.implement\.text_tool_calls/.test(x)));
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

test("research is a known role and llm.roles.research validates", () => {
  assert.ok(ROLES.includes("research"));
  assert.deepEqual(validateLlmConfig({ provider: "claude-code", roles: { research: { model: "sonnet" } } }), []);
  assert.deepEqual(
    validateLlmConfig({ provider: "openai-compatible", base_url: "http://x/v1", model: "m", roles: { research: { provider: "claude-code" } } }),
    [],
  );
  assert.ok(validateLlmConfig({ roles: { researchh: {} } }).some((x) => /researchh/.test(x)));
  assert.deepEqual(resolveProvider({ llm: { provider: "openai-compatible", base_url: "http://x/v1", model: "m", roles: { research: { provider: "claude-code" } } } }, "research"), { provider: "claude-code" });
});

test("research role tool lists: read and web only, never write or bash", async () => {
  assert.deepEqual(RESEARCH_ALLOWED_TOOLS, ["Read", "Glob", "Grep", "WebSearch", "WebFetch"]);
  assert.deepEqual(RESEARCH_DISALLOWED_TOOLS, ["Edit", "Write", "Bash"]);
  let seen;
  const providers = { "claude-code": { run: async (o) => ((seen = o), OK) } };
  // a caller that asks for write tools and bash does not get them
  await runLLM(
    { prompt: "p", role: "research", allowWeb: true, allowedTools: ["Read", "Edit", "Write", "Bash(ls:*)", "Bash", "WebFetch", "NotebookEdit"], disallowedTools: ["WebSearch"] },
    { config: {}, providers },
  );
  assert.deepEqual(seen.allowedTools, ["Read", "WebFetch"]);
  for (const t of ["Edit", "Write", "Bash", "NotebookEdit"]) assert.ok(seen.disallowedTools.includes(t), t);
  assert.ok(!seen.disallowedTools.includes("WebSearch") && !seen.disallowedTools.includes("WebFetch"));
  assert.equal(seen.allowWeb, true);
  // defaults when the caller passes nothing
  await runLLM({ prompt: "p", role: "research", allowWeb: true }, { config: {}, providers });
  assert.deepEqual(seen.allowedTools, RESEARCH_ALLOWED_TOOLS);
  // web not requested: no web tools
  await runLLM({ prompt: "p", role: "research" }, { config: {}, providers });
  assert.deepEqual(seen.allowedTools, ["Read", "Glob", "Grep"]);
  assert.equal(seen.allowWeb, false);
});

test("research role gets no web tools from a non claude-code provider", async () => {
  let seen;
  const providers = { "openai-compatible": { run: async (o) => ((seen = o), OK) } };
  const config = { llm: { provider: "openai-compatible", base_url: "http://x/v1", model: "m" } };
  await runLLM({ prompt: "p", role: "research", allowWeb: true, model: "sonnet" }, { config, providers });
  assert.deepEqual(seen.allowedTools, ["Read", "Glob", "Grep"]);
  assert.equal(seen.allowWeb, false);
  assert.equal(seen.model, "m");
  assert.deepEqual(hardenResearch({ allowedTools: ["Bash"] }, true).allowedTools, []);
});

test("other roles are not touched by the research hardening", async () => {
  let seen;
  const providers = { "claude-code": { run: async (o) => ((seen = o), OK) } };
  await runLLM({ prompt: "p", role: "implement", allowedTools: ["Read", "Edit", "Bash(npm test:*)"] }, { config: {}, providers });
  assert.deepEqual(seen.allowedTools, ["Read", "Edit", "Bash(npm test:*)"]);
  assert.equal(seen.allowWeb, undefined);
});
