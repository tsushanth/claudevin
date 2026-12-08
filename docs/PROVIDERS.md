# Model providers

By default every model call goes through the Claude Code CLI on your own plan: no API key, OS sandbox, the strongest safety story. The `llm` block in `config/repos.json` swaps the backend, for the whole harness or per role.

```
"llm": { "provider": "claude-code" }
```

Providers: `claude-code` (default), `openai-compatible`, `anthropic-api`, `command`.

Rules that hold for every provider:

- Keys are never written in the config. Name an environment variable with `api_key_env` (or `pass_env` for `command`). `secrets_from_keychain` can fill that variable from the macOS Keychain.
- Keys are sent only in the request header, and are stripped from error messages, results and logs.
- Plain `http://` is refused unless the host is `localhost`, `127.0.0.1`, `::1` or `*.local`, or you set `allow_insecure_http: true`.
- A rate limit, quota or out-of-credits answer (HTTP 429, 402 with credit wording, or a body that says "rate limit" or "quota") pauses the run queue the same way a Claude usage limit does.
- Every provider returns the same result shape as `runClaude`, so the harness gates (`deny_paths`, secret scan, diff cap, draft PR only) apply unchanged.

## Claude Code (default)

Uses your Claude plan. Nothing to configure.

```json
{ "llm": { "provider": "claude-code" } }
```

## OpenRouter

```json
{
  "llm": {
    "provider": "openai-compatible",
    "base_url": "https://openrouter.ai/api/v1",
    "api_key_env": "OPENROUTER_API_KEY",
    "model": "anthropic/claude-sonnet-4.5",
    "temperature": 0.2,
    "max_output_tokens": 8192,
    "request_timeout_ms": 180000,
    "openrouter": { "http_referer": "https://example.org/my-agent", "title": "claudevin", "provider_order": ["anthropic"] }
  }
}
```

The `openrouter` block is optional. It maps to the `HTTP-Referer` and `X-Title` headers and the `provider.order` request field. For OpenRouter hosts the harness asks for usage accounting, so `costUsd` in the result is the real billed cost.

## Ollama

```json
{
  "llm": {
    "provider": "openai-compatible",
    "base_url": "http://localhost:11434/v1",
    "model": "qwen2.5-coder:32b",
    "request_timeout_ms": 600000
  }
}
```

No key needed. Pick a model that supports tool calling; one without it cannot drive the agent loop. Local models are slow, so raise `request_timeout_ms`.

### Models that write tool calls as text (`text_tool_calls`)

Some small models (qwen2.5-coder at 7B and below behind Ollama, for example) answer with the tool call as plain text, such as `{"name": "read_file", "arguments": {...}}`, instead of the structured `tool_calls` field. The agent loop then sees a reply with no tool calls, takes it for the final answer and ends the run at turn 1 with no change. Setting `"text_tool_calls": true` on an `openai-compatible` block (or on one role block) makes the transport read such a reply as a tool call. It is off by default and changes nothing for existing configs.

A reply counts as a tool call only when the whole reply is one of these forms and nothing else:

- a JSON object `{"name": ..., "arguments": {...}}` or `{"tool": ..., "input": {...}}` (`parameters` and `args` also work, and `arguments` may be a JSON string);
- a JSON array of such objects;
- one or more fenced blocks (three backticks, optionally `json`) that each hold one of the above;
- one or more Qwen style `<tool_call>{...}</tool_call>` blocks, with optional prose before the first one.

Everything else stays a plain answer: a tool name that was not offered on this request (so a read-only role can never get a write tool this way), malformed or truncated JSON, a reply cut off by the output limit, extra keys, one bad item in an array, and JSON quoted inside prose. Accepted calls go through the same agent loop as structured ones, with the same argument checks, path confinement, command allowlist and size caps. The flag adds no capability and relaxes no check.

```json
{ "llm": { "provider": "openai-compatible", "base_url": "http://localhost:11434/v1", "model": "qwen2.5-coder:7b", "text_tool_calls": true } }
```

## vLLM, LM Studio, llama.cpp server

Any server that implements `POST /chat/completions` with `tools`.

```json
{
  "llm": {
    "provider": "openai-compatible",
    "base_url": "http://localhost:8000/v1",
    "model": "Qwen/Qwen2.5-Coder-32B-Instruct",
    "api_key_env": "LOCAL_LLM_KEY",
    "headers": { "X-Team": "swe-agent" }
  }
}
```

LM Studio listens on `http://localhost:1234/v1`, llama.cpp server on `http://localhost:8080/v1`. A server on another machine over plain http needs `"allow_insecure_http": true`; prefer an https reverse proxy.

## OpenAI

```json
{
  "llm": {
    "provider": "openai-compatible",
    "base_url": "https://api.openai.com/v1",
    "api_key_env": "OPENAI_API_KEY",
    "model": "gpt-4.1"
  }
}
```

## Anthropic API key

Opt in only. It is never selected automatically and needs a key from the Anthropic Console, billed per token (unlike the plan used by `claude-code`).

```json
{
  "llm": {
    "provider": "anthropic-api",
    "api_key_env": "ANTHROPIC_API_KEY",
    "model": "claude-sonnet-4-5",
    "max_output_tokens": 8192,
    "cost_per_mtok": { "input": 3, "output": 15 }
  }
}
```

`base_url` defaults to `https://api.anthropic.com`. `cost_per_mtok` (USD per million tokens) is optional and only used to fill `costUsd`; without it cost is reported as 0.

## External CLI (aider, codex, opencode, goose, ...)

```json
{
  "llm": {
    "provider": "command",
    "command": "aider",
    "args": ["--yes-always", "--no-auto-commits", "--model", "{model}", "--message", "{prompt}"],
    "model": "openrouter/anthropic/claude-sonnet-4.5",
    "pass_env": ["OPENROUTER_API_KEY"],
    "timeout_ms": 1200000
  }
}
```

- `{prompt}`, `{model}` and `{max_turns}` are substituted in each argument. Arguments are passed as an argv array, never through a shell.
- `prompt_via` is `"arg"` when any argument contains `{prompt}`, otherwise `"stdin"`. Set it explicitly to override.
- The harness `systemAppend` text is put in front of the prompt, since a CLI has no separate system prompt.
- The child runs in the task worktree with the scrubbed base environment (`PATH`, `HOME`, `TERM`, `LANG`, `LC_ALL`, `TMPDIR`, `USER`, `SHELL`) plus only the variables named in `pass_env`. GitHub token names are refused.
- `ok` means exit code 0 and no timeout. `text` is the last 4 KB of stdout. Cost and turns are reported as 0.

**The harness has no control over what the external agent does.** It cannot limit which files it reads, which commands it runs or whether it uses the network. Safety rests entirely on the gates that run after the run: `deny_paths`, the secret scan, the diff cap and draft-PR-only. For that reason the read-only roles (`review`, `lesson`, `wiki`, `plan`) are refused with an error unless you set `"allow_readonly_roles": true`; only do that if you accept that the CLI may modify the worktree during those roles. Run it only on repos and machines where that risk is acceptable.

## Per-role overrides

`llm.roles.<role>` for `implement`, `review`, `lesson`, `wiki`, `plan`, `research`. A role block without `provider` is merged over the top-level block, so you can change just the model. A role block with a different `provider` stands alone.

```json
{
  "llm": {
    "provider": "openai-compatible",
    "base_url": "https://openrouter.ai/api/v1",
    "api_key_env": "OPENROUTER_API_KEY",
    "model": "anthropic/claude-sonnet-4.5",
    "roles": {
      "review": { "model": "meta-llama/llama-3.3-70b-instruct" },
      "wiki": { "model": "meta-llama/llama-3.3-70b-instruct" },
      "plan": { "provider": "claude-code" }
    }
  }
}
```

## The research role (web access)

The `ideas` scout (`docs/IDEAS.md`) calls the model with role `research`. It is read-only by construction: `runLLM` forces the allow list to `Read, Glob, Grep` plus, only for the `claude-code` provider, `WebSearch` and `WebFetch`, and always denies `Edit`, `Write`, `Bash` and `NotebookEdit`, whatever the caller passes. The model runs in a fresh empty temp directory with the default branch checked out beside it, read-only (`--add-dir`). Other providers cannot add a second directory, so they work in the read-only worktree itself, with write tools not offered.

**Web tools exist only for the `claude-code` provider.** `openai-compatible`, `anthropic-api` and `command` have no web tools, so the model there sees only the metrics, the issue history and the repository. For those providers feed competitor data yourself: set `scouts.ideas.competitors.snapshot_command` to a command that prints the competitor page text as JSON (the harness runs it, capped at 128 KB). When that option is set the model gets no web tools even on `claude-code`, so the competitor input is the same everywhere and reproducible.

The `command` provider refuses the `research` role unless `allow_readonly_roles: true`, like the other read-only roles. To run research on Claude Code while everything else uses another provider: `"roles": { "research": { "provider": "claude-code" } }`.

## What differs between providers

| | claude-code | openai-compatible / anthropic-api | command |
| --- | --- | --- | --- |
| Who runs the tools | Claude Code | the harness's own agent loop | the external CLI |
| OS sandbox | yes (sandbox settings) | no | no |
| File and command confinement | CLI permission rules plus sandbox | path checks and a command allowlist without a shell; weaker than an OS sandbox | none |
| Read-only roles enforced | yes (tool allow list) | yes (no write tools offered) | no, refused by default |
| Cost | your plan quota | per token (real cost on OpenRouter) | whatever the CLI bills; reported as 0 |
| Quota pause | yes | yes (429, credit and quota wording) | yes (output text matching) |
| Needs a key | no | usually | usually, via `pass_env` |

Quality warning: small local models are much worse at multi-file changes than the frontier models. Expect more failed runs, more diffs rejected by the size cap, and a lower merge rate. Try one low-risk repo first, keep `max_diff_lines` low, and review every draft PR.
