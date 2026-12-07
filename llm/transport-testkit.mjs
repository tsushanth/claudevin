// Test helper: a scripted fake `fetch`. No network is ever touched.

/**
 * @typedef {object} Reply
 * @property {number} [status] default 200
 * @property {object} [json] response body (serialised)
 * @property {string} [text] raw response body (used when json is absent)
 * @property {Error} [throws] reject the fetch with this error
 * @property {boolean} [hang] never answer; reject only when the request signal aborts
 */

/**
 * Build a fake fetch. `script` is an array of replies (used in order, the last one repeats)
 * or a function (request, index) => Reply.
 * The returned function has `.requests`: [{url, method, headers (lower-case keys), body (string), json}].
 * @param {Reply[]|((req:object, i:number)=>Reply)} script
 * @returns {Function & {requests: object[]}}
 */
export function fakeFetch(script) {
  const requests = [];
  const fn = async (url, init = {}) => {
    const headers = {};
    for (const [k, v] of Object.entries(init.headers || {})) headers[k.toLowerCase()] = String(v);
    const body = typeof init.body === "string" ? init.body : "";
    let parsed = null;
    try {
      parsed = body ? JSON.parse(body) : null;
    } catch {
      // leave null
    }
    const req = { url: String(url), method: init.method || "GET", headers, body, json: parsed };
    const i = requests.length;
    requests.push(req);
    const reply = typeof script === "function" ? script(req, i) : script[Math.min(i, script.length - 1)];
    if (!reply) throw new Error("fakeFetch: no scripted reply");
    if (reply.throws) throw reply.throws;
    if (reply.hang) {
      return new Promise((_, reject) => {
        const abort = () => reject(Object.assign(new Error("This operation was aborted"), { name: "AbortError" }));
        if (init.signal?.aborted) abort();
        else init.signal?.addEventListener("abort", abort, { once: true });
      });
    }
    const status = reply.status ?? 200;
    const text = reply.json !== undefined ? JSON.stringify(reply.json) : (reply.text ?? "");
    return {
      ok: status >= 200 && status < 300,
      status,
      statusText: String(status),
      headers: { get: (k) => reply.headers?.[String(k).toLowerCase()] ?? null },
      json: async () => JSON.parse(text),
      text: async () => text,
    };
  };
  fn.requests = requests;
  return fn;
}

/** Build an OpenAI style chat completion body. */
export function openaiReply({ content = "", toolCalls, usage, finish } = {}) {
  return {
    id: "cmpl-test",
    choices: [
      {
        index: 0,
        finish_reason: finish ?? (toolCalls?.length ? "tool_calls" : "stop"),
        message: { role: "assistant", content, ...(toolCalls ? { tool_calls: toolCalls } : {}) },
      },
    ],
    usage: usage ?? { prompt_tokens: 10, completion_tokens: 5 },
  };
}

/** A fake secret that secret scanners will not match in source: "sk-" + 30 chars. */
export function fakeSecret(ch = "t") {
  return "sk-" + ch.repeat(30);
}
