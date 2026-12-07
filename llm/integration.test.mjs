// End to end through the router: openai-compatible provider -> real agent loop -> real tools,
// with a fake HTTP endpoint. Proves a non-Claude model can edit a file and be reported like runClaude does.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runLLM } from "./index.mjs";
import { fakeFetch, openaiReply, fakeSecret } from "./transport-testkit.mjs";

test("openai-compatible provider edits a file through the router", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "claudevin-int-"));
  fs.writeFileSync(path.join(dir, "a.txt"), "hello old world\n");
  const key = fakeSecret();
  const fetch = fakeFetch([
    { json: openaiReply({ toolCalls: [{ id: "c1", type: "function", function: { name: "edit_file", arguments: JSON.stringify({ path: "a.txt", old_text: "old", new_text: "new" }) } }] }) },
    { json: openaiReply({ content: "Changed old to new." }) },
  ]);
  const config = {
    llm: { provider: "openai-compatible", base_url: "https://openrouter.ai/api/v1", model: "some/model", api_key_env: "TEST_ROUTER_KEY" },
  };
  const r = await runLLM(
    { role: "implement", prompt: "change old to new", cwd: dir, maxTurns: 5, timeoutMs: 10_000, model: "sonnet", allowedTools: ["Read", "Edit", "Write", "Glob", "Grep"], disallowedTools: [] },
    { config, fetch, env: { TEST_ROUTER_KEY: key } },
  );
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(fs.readFileSync(path.join(dir, "a.txt"), "utf8"), "hello new world\n");
  assert.match(r.text, /Changed/);
  assert.equal(fetch.requests[0].json.model, "some/model", "claude alias must not leak to another provider");
  assert.equal(fetch.requests[0].headers.authorization, `Bearer ${key}`);
  assert.ok(!JSON.stringify(r).includes(key), "key never appears in the result");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("review role gets read-only tools only", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "claudevin-int-"));
  const fetch = fakeFetch([{ json: openaiReply({ content: "ok" }) }]);
  const config = { llm: { provider: "openai-compatible", base_url: "http://localhost:11434/v1", model: "m" } };
  const r = await runLLM(
    { role: "review", prompt: "review", cwd: dir, maxTurns: 3, timeoutMs: 5000, allowedTools: ["Read", "Glob", "Grep"], disallowedTools: [] },
    { config, fetch, env: {} },
  );
  assert.equal(r.ok, true);
  const names = fetch.requests[0].json.tools.map((t) => t.function.name).sort();
  assert.deepEqual(names, ["glob", "grep", "read_file"]);
  fs.rmSync(dir, { recursive: true, force: true });
});
