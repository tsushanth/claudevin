// Test helper: a tiny in-memory GitHub (issues, comments, labels) behind a fake `gh(args, opts)`.
// Understands the REST calls lib/github.mjs and factory/oversight.mjs make, in both the `--input -`
// JSON form and the `-f key=value` form. Not a test file (no .test. in the name).
//
//   const w = fakeIssuesGh({ repo: "octo/app", login: "claudevin-bot" });
//   w.gh                       pass as deps.gh
//   w.clock                    ms since epoch, advance it to move time (created_at of new items)
//   w.addComment(n, "octo", "/approve", { at })    a human comment (created_at defaults to the clock)
//   w.issues                   the issue objects ({number, title, body, state, labels:[{name}], ...})
//   w.calls                    every call as a joined string
const iso = (ms) => new Date(ms).toISOString();

export function fakeIssuesGh({ repo, login = "claudevin-bot", clock = Date.parse("2026-12-07T12:00:00Z"), pulls = [] } = {}) {
  const w = { repo, login, clock, issues: [], comments: new Map(), calls: [], pulls, failList: false, nextNumber: 1 };
  const ok = (v) => ({ code: 0, stdout: JSON.stringify(v), stderr: "" });
  const labelObjs = (names) => [...new Set(names)].map((name) => ({ name }));

  w.addIssue = (over = {}) => {
    const number = over.number ?? w.nextNumber++;
    if (number >= w.nextNumber) w.nextNumber = number + 1;
    const issue = {
      number,
      title: "t",
      body: "",
      state: "open",
      state_reason: null,
      html_url: `https://github.com/${repo}/issues/${number}`,
      user: { login: w.login },
      created_at: iso(w.clock),
      updated_at: iso(w.clock),
      ...over,
      labels: labelObjs((over.labels || []).map((l) => (typeof l === "string" ? l : l.name))),
    };
    w.issues.push(issue);
    return issue;
  };
  w.addComment = (number, who, body, { at, updated_at } = {}) => {
    const list = w.comments.get(number) || [];
    const created_at = iso(at ?? w.clock);
    const c = { id: 1000 + list.length + number * 100, body, user: { login: who }, created_at, updated_at: updated_at ? iso(updated_at) : created_at };
    list.push(c);
    w.comments.set(number, list);
    return c;
  };
  w.issue = (n) => w.issues.find((i) => i.number === n);
  w.commentsOf = (n) => w.comments.get(n) || [];
  w.labelsOf = (n) => (w.issue(n)?.labels || []).map((l) => l.name);

  w.gh = async (args, opts = {}) => {
    const joined = args.join(" ");
    w.calls.push(joined);
    const method = args[args.indexOf("-X") + 1] || "GET";
    const url = args.find((a) => a.startsWith("repos/")) || "";
    const [pth, query = ""] = url.split("?");
    const q = Object.fromEntries(new URLSearchParams(query));
    const rest = pth.replace(`repos/${repo}`, "");
    const body = () => {
      if (opts.input) return JSON.parse(opts.input);
      const f = {};
      const labels = [];
      for (let i = 0; i < args.length; i++) {
        if (args[i] !== "-f") continue;
        const kv = args[i + 1];
        const eq = kv.indexOf("=");
        const k = kv.slice(0, eq);
        const v = kv.slice(eq + 1);
        if (k === "labels[]") labels.push(v);
        else f[k] = v;
      }
      return { ...f, labels };
    };
    let m;
    if (!pth.startsWith(`repos/${repo}`)) return { code: 1, stdout: "", stderr: `fake: wrong repo in ${joined}` };
    if (rest === "/pulls" && method === "GET") return ok(w.pulls);
    if (rest === "/issues" && method === "GET") {
      if (w.failList) return { code: 1, stdout: "", stderr: "HTTP 500" };
      let list = w.issues;
      if (q.state && q.state !== "all") list = list.filter((i) => i.state === q.state);
      if (q.labels) list = list.filter((i) => i.labels.some((l) => l.name === q.labels));
      if (q.since) list = list.filter((i) => Date.parse(i.updated_at) >= Date.parse(q.since));
      return ok(list);
    }
    if (rest === "/issues" && method === "POST") {
      const b = body();
      return ok(w.addIssue({ title: b.title, body: b.body, labels: b.labels || [] }));
    }
    if (rest === "/labels" && method === "POST") return ok({});
    if ((m = rest.match(/^\/issues\/(\d+)$/))) {
      const issue = w.issue(Number(m[1]));
      if (!issue) return { code: 1, stdout: "", stderr: "HTTP 404 not found" };
      if (method === "GET") return ok(issue);
      if (method === "PATCH") {
        const b = body();
        for (const k of ["state", "state_reason", "title", "body"]) if (b[k] !== undefined) issue[k] = b[k];
        issue.updated_at = iso(w.clock);
        return ok(issue);
      }
    }
    if ((m = rest.match(/^\/issues\/(\d+)\/comments$/))) {
      const n = Number(m[1]);
      if (method === "GET") return ok(w.commentsOf(n));
      if (method === "POST") return ok(w.addComment(n, w.login, body().body));
    }
    if ((m = rest.match(/^\/issues\/(\d+)\/labels$/)) && method === "POST") {
      const issue = w.issue(Number(m[1]));
      issue.labels = labelObjs([...issue.labels.map((l) => l.name), ...body().labels]);
      return ok(issue.labels);
    }
    if ((m = rest.match(/^\/issues\/(\d+)\/labels\/(.+)$/)) && method === "DELETE") {
      const issue = w.issue(Number(m[1]));
      const name = decodeURIComponent(m[2]);
      if (!issue.labels.some((l) => l.name === name)) return { code: 1, stdout: "", stderr: "HTTP 404 Label does not exist" };
      issue.labels = issue.labels.filter((l) => l.name !== name);
      issue.updated_at = iso(w.clock);
      return ok(issue.labels);
    }
    return { code: 1, stdout: "", stderr: `fake: no route for ${joined}` };
  };
  return w;
}

/** A fake `run` that records notify commands: run.calls = [{cmd, args, input}]. */
export function fakeNotify({ code = 0 } = {}) {
  const calls = [];
  const run = async (cmd, args, o = {}) => {
    calls.push({ cmd, args, input: o.input });
    return { code, stdout: "", stderr: "", timedOut: false };
  };
  run.calls = calls;
  return run;
}
