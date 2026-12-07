import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { makeTools, parseCommand, checkCommand } from "./tools.mjs";

function tmp() {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "llm-tools-")));
}
function repo(extra = {}) {
  const dir = tmp();
  fs.mkdirSync(path.join(dir, "src"));
  fs.writeFileSync(path.join(dir, "src", "a.js"), "line one\nline two\nconst x = 1;\n");
  fs.writeFileSync(path.join(dir, "README.md"), "hello\n");
  for (const [k, v] of Object.entries(extra)) fs.writeFileSync(path.join(dir, k), v);
  return dir;
}
const names = (t) => t.specs.map((s) => s.name).sort();

test("readonly mode exposes only read tools; edit adds write tools; run_command needs allowedBash", async () => {
  const dir = repo();
  const ro = makeTools({ cwd: dir, mode: "readonly", allowedBash: ["npm test"] });
  assert.deepEqual(names(ro), ["glob", "grep", "read_file"]);
  const w = await ro.call("write_file", { path: "x.txt", content: "hi" });
  assert.equal(w.ok, false);
  assert.match(w.output, /unknown tool/);
  assert.equal(fs.existsSync(path.join(dir, "x.txt")), false);
  const rc = await ro.call("run_command", { command: "npm test" });
  assert.equal(rc.ok, false);

  const ed = makeTools({ cwd: dir, mode: "edit" });
  assert.deepEqual(names(ed), ["edit_file", "glob", "grep", "read_file", "write_file"]);
  const ed2 = makeTools({ cwd: dir, mode: "edit", allowedBash: ["node --version"] });
  assert.ok(names(ed2).includes("run_command"));
});

test("read_file numbers lines, supports offset and limit", async () => {
  const t = makeTools({ cwd: repo(), mode: "readonly" });
  const r = await t.call("read_file", { path: "src/a.js" });
  assert.equal(r.ok, true);
  assert.match(r.output, /^1\tline one\n2\tline two\n3\tconst x = 1;/);
  const p = await t.call("read_file", { path: "src/a.js", offset: 2, limit: 1 });
  assert.match(p.output, /^2\tline two\n/);
  assert.match(p.output, /continue with offset=3/);
});

test("paths outside cwd are refused: .., absolute, symlink to outside", async () => {
  const dir = repo();
  const outside = tmp();
  fs.writeFileSync(path.join(outside, "secret.txt"), "outside data");
  fs.symlinkSync(outside, path.join(dir, "link"));
  fs.symlinkSync(path.join(outside, "secret.txt"), path.join(dir, "filelink"));
  const t = makeTools({ cwd: dir, mode: "edit" });
  for (const p of ["../x", "src/../../x", path.join(outside, "secret.txt"), "/etc/hosts", "link/secret.txt", "filelink"]) {
    const r = await t.call("read_file", { path: p });
    assert.equal(r.ok, false, p);
    assert.match(r.output, /outside the working directory/, p);
  }
  // writes never follow a symlink out
  for (const p of ["link/new.txt", "filelink"]) {
    const r = await t.call("write_file", { path: p, content: "pwned" });
    assert.equal(r.ok, false, p);
  }
  assert.equal(fs.existsSync(path.join(outside, "new.txt")), false);
  assert.equal(fs.readFileSync(path.join(outside, "secret.txt"), "utf8"), "outside data");
  // dangling symlink
  fs.symlinkSync(path.join(outside, "missing.txt"), path.join(dir, "dangling"));
  const d = await t.call("write_file", { path: "dangling", content: "x" });
  assert.equal(d.ok, false);
  assert.equal(fs.existsSync(path.join(outside, "missing.txt")), false);
});

test("absolute path inside cwd is allowed", async () => {
  const dir = repo();
  const t = makeTools({ cwd: dir, mode: "readonly" });
  const r = await t.call("read_file", { path: path.join(dir, "README.md") });
  assert.equal(r.ok, true);
});

test("symlink inside cwd to a file inside cwd works; symlink to .env inside cwd is refused", async () => {
  const dir = repo({ ".env": "A=1\n" });
  fs.symlinkSync(path.join(dir, "README.md"), path.join(dir, "ok-link"));
  fs.symlinkSync(path.join(dir, ".env"), path.join(dir, "innocent"));
  const t = makeTools({ cwd: dir, mode: "readonly" });
  assert.equal((await t.call("read_file", { path: "ok-link" })).ok, true);
  assert.equal((await t.call("read_file", { path: "innocent" })).ok, false);
});

test("secret files and .git are refused for read and write", async () => {
  const dir = repo({ ".env": "A=1\n", ".env.local": "B=2\n", "cert.pem": "x", "server.key": "x", id_rsa: "x", "id_rsa.pub": "x" });
  fs.mkdirSync(path.join(dir, ".git"));
  fs.writeFileSync(path.join(dir, ".git", "config"), "[core]\n");
  fs.mkdirSync(path.join(dir, "sub", ".git"), { recursive: true });
  const t = makeTools({ cwd: dir, mode: "edit" });
  for (const p of [".env", ".env.local", "cert.pem", "server.key", "id_rsa", "id_rsa.pub", ".git/config", "sub/.git/x", ".GIT/config"]) {
    assert.equal((await t.call("read_file", { path: p })).ok, false, `read ${p}`);
    assert.equal((await t.call("write_file", { path: p, content: "x" })).ok, false, `write ${p}`);
    assert.equal((await t.call("edit_file", { path: p, old_text: "a", new_text: "b" })).ok, false, `edit ${p}`);
  }
  assert.equal(fs.readFileSync(path.join(dir, ".env"), "utf8"), "A=1\n");
  // glob and grep do not reveal them
  const g = await t.call("glob", { pattern: "**/*" });
  assert.doesNotMatch(g.output, /\.env|\.pem|\.key|id_rsa|\.git/);
  const gr = await t.call("grep", { pattern: "A=1|B=2|\\[core\\]" });
  assert.equal(gr.output, "(no matches)");
});

test("home secret locations are refused", async () => {
  const home = tmp();
  fs.mkdirSync(path.join(home, ".ssh"));
  fs.writeFileSync(path.join(home, ".ssh", "known_hosts"), "host");
  fs.mkdirSync(path.join(home, ".aws"));
  fs.writeFileSync(path.join(home, ".aws", "credentials"), "x");
  fs.writeFileSync(path.join(home, "notes.txt"), "fine");
  const t = makeTools({ cwd: home, mode: "edit", homeDir: home });
  assert.equal((await t.call("read_file", { path: ".ssh/known_hosts" })).ok, false);
  assert.equal((await t.call("read_file", { path: ".aws/credentials" })).ok, false);
  assert.equal((await t.call("write_file", { path: ".ssh/authorized_keys", content: "k" })).ok, false);
  assert.equal((await t.call("read_file", { path: "notes.txt" })).ok, true);
});

test("write_file creates dirs, enforces size; edit_file uniqueness", async () => {
  const dir = repo();
  const t = makeTools({ cwd: dir, mode: "edit" });
  const w = await t.call("write_file", { path: "new/deep/f.txt", content: "abc abc" });
  assert.equal(w.ok, true);
  assert.equal(fs.readFileSync(path.join(dir, "new/deep/f.txt"), "utf8"), "abc abc");
  const big = await t.call("write_file", { path: "big.txt", content: "x".repeat(512 * 1024 + 1) });
  assert.equal(big.ok, false);
  assert.equal(fs.existsSync(path.join(dir, "big.txt")), false);

  const dup = await t.call("edit_file", { path: "new/deep/f.txt", old_text: "abc", new_text: "z" });
  assert.equal(dup.ok, false);
  assert.match(dup.output, /2 times/);
  assert.equal(fs.readFileSync(path.join(dir, "new/deep/f.txt"), "utf8"), "abc abc");
  const none = await t.call("edit_file", { path: "new/deep/f.txt", old_text: "nope", new_text: "z" });
  assert.equal(none.ok, false);
  const all = await t.call("edit_file", { path: "new/deep/f.txt", old_text: "abc", new_text: "$&z", replace_all: true });
  assert.equal(all.ok, true);
  assert.equal(fs.readFileSync(path.join(dir, "new/deep/f.txt"), "utf8"), "$&z $&z");
  const one = await t.call("edit_file", { path: "src/a.js", old_text: "const x = 1;", new_text: "const x = 2;" });
  assert.equal(one.ok, true);
  assert.match(fs.readFileSync(path.join(dir, "src/a.js"), "utf8"), /const x = 2;/);
});

test("glob supports ** and *, grep skips binary, node_modules and .git", async () => {
  const dir = repo();
  fs.mkdirSync(path.join(dir, "node_modules/pkg"), { recursive: true });
  fs.writeFileSync(path.join(dir, "node_modules/pkg/i.js"), "const x = 1;");
  fs.writeFileSync(path.join(dir, "bin.dat"), Buffer.from([0, 1, 2, 99, 111, 110, 115, 116, 32, 120]));
  fs.mkdirSync(path.join(dir, "src/deep"));
  fs.writeFileSync(path.join(dir, "src/deep/b.js"), "const x = 3;\n");
  const t = makeTools({ cwd: dir, mode: "readonly" });
  const g = await t.call("glob", { pattern: "src/**/*.js" });
  assert.deepEqual(g.output.split("\n"), ["src/a.js", "src/deep/b.js"]);
  const g2 = await t.call("glob", { pattern: "*.md" });
  assert.equal(g2.output, "README.md");
  const gr = await t.call("grep", { pattern: "const x" });
  assert.deepEqual(gr.output.split("\n"), ["src/a.js:3:const x = 1;", "src/deep/b.js:1:const x = 3;"]);
  const gr2 = await t.call("grep", { pattern: "const x", path: "src/deep" });
  assert.equal(gr2.output, "src/deep/b.js:1:const x = 3;");
  const gr3 = await t.call("grep", { pattern: "const x", glob: "src/*.js" });
  assert.equal(gr3.output, "src/a.js:3:const x = 1;");
  assert.equal((await t.call("grep", { pattern: "(" })).ok, false);
});

test("glob and grep caps", async () => {
  const dir = tmp();
  for (let i = 0; i < 230; i++) fs.writeFileSync(path.join(dir, `f${i}.txt`), "match\n");
  fs.writeFileSync(path.join(dir, "many.log"), "match\n".repeat(150));
  const t = makeTools({ cwd: dir, mode: "readonly", limits: { maxOutputBytes: 1e6 } });
  const g = await t.call("glob", { pattern: "*.txt" });
  assert.equal(g.output.split("\n").filter((l) => l.endsWith(".txt")).length, 200);
  assert.match(g.output, /list truncated/);
  const gr = await t.call("grep", { pattern: "match", path: "many.log" });
  assert.equal(gr.output.split("\n").filter((l) => l.startsWith("many.log")).length, 100);
  assert.match(gr.output, /stopped after 100/);
});

test("tool output is truncated to 16 KB with a notice", async () => {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, "big.txt"), Array.from({ length: 5000 }, (_, i) => `row ${i}`).join("\n"));
  const t = makeTools({ cwd: dir, mode: "readonly" });
  const r = await t.call("read_file", { path: "big.txt", limit: 5000 });
  assert.ok(Buffer.byteLength(r.output) <= 16 * 1024 + 200);
  assert.match(r.output, /continue with offset=\d+/);
  const g = makeTools({ cwd: dir, mode: "readonly", limits: { maxOutputBytes: 100 } });
  const r2 = await g.call("grep", { pattern: "row" });
  assert.match(r2.output, /output truncated/);
  assert.ok(Buffer.byteLength(r2.output) < 200);
});

test("parseCommand: quotes and metacharacters", () => {
  assert.deepEqual(parseCommand("npm test -- --grep 'a b'"), ["npm", "test", "--", "--grep", "a b"]);
  assert.deepEqual(parseCommand('node -x "" y'), ["node", "-x", "", "y"]);
  for (const bad of ["a | b", "a && b", "a; b", "a > f", "a < f", "a `b`", "a $(b)", "a (b)", "a\nb", "a & b"]) {
    assert.throws(() => parseCommand(bad), /shell operators/, bad);
  }
  assert.throws(() => parseCommand("a 'b"), /unterminated/);
  assert.throws(() => parseCommand("   "), /non-empty/);
});

test("checkCommand: allowlist is whole-token prefix, deny list wins", () => {
  const allowed = ["npm test", "node --test", "pytest", "git"];
  assert.equal(checkCommand(["npm", "test"], allowed).ok, true);
  assert.equal(checkCommand(["npm", "test", "--", "-x"], allowed).ok, true);
  assert.equal(checkCommand(["npm", "testing"], allowed).ok, false);
  assert.equal(checkCommand(["npm", "install"], allowed).ok, false);
  assert.equal(checkCommand(["pytestx"], allowed).ok, false);
  assert.equal(checkCommand(["node", "--test", "a.mjs"], allowed).ok, true);
  assert.equal(checkCommand(["node"], allowed).ok, false);
  for (const argv of [
    ["git", "push", "origin", "x"],
    ["git", "-C", ".", "push"],
    ["git", "remote", "add", "o", "u"],
    ["git", "config", "user.name", "x"],
  ]) {
    assert.equal(checkCommand(argv, allowed).ok, false, argv.join(" "));
  }
  assert.equal(checkCommand(["git", "status"], allowed).ok, true);
  for (const argv of [["gh", "pr"], ["curl", "x"], ["wget", "x"], ["ssh", "h"], ["scp", "a"], ["nc", "h"], ["sudo", "ls"], ["rm", "-rf", "x"], ["/usr/bin/curl", "x"]]) {
    assert.equal(checkCommand(argv, [argv[0], "rm", "sudo", "nc"]).ok, false, argv.join(" "));
  }
  assert.equal(checkCommand(["rm", "-fr", "x"], ["rm"]).ok, false);
  assert.equal(checkCommand(["rm", "-r", "-f", "x"], ["rm"]).ok, false);
  assert.equal(checkCommand(["npm", "test"], allowed, ["npm test"]).ok, false);
});

test("run_command executes allowed commands without a shell, with a scrubbed env", async () => {
  const dir = repo();
  fs.writeFileSync(path.join(dir, "show.mjs"), "console.log(JSON.stringify(Object.keys(process.env)));\nconsole.log(process.argv.slice(2).join('|'));\n");
  const leak = "GITHUB" + "_TOKEN";
  const prev = process.env[leak];
  process.env[leak] = "not-a-real-value";
  try {
    const t = makeTools({ cwd: dir, mode: "edit", allowedBash: ["node show.mjs", "node --version"], env: { MY_FLAG: "1", EXTRA_API_KEY: "zzz", OPENAI_THING: "zzz" } });
    const r = await t.call("run_command", { command: "node show.mjs 'a b' $HOME" });
    assert.equal(r.ok, true, r.output);
    assert.match(r.output, /exit code: 0/);
    assert.match(r.output, /MY_FLAG/);
    assert.doesNotMatch(r.output, /GITHUB_TOKEN|EXTRA_API_KEY|OPENAI_THING|ANTHROPIC/);
    assert.match(r.output, /a b\|\$HOME/); // no expansion
    assert.equal((await t.call("run_command", { command: "node --version" })).ok, true);
    assert.equal((await t.call("run_command", { command: "node show.mjs | cat" })).ok, false);
    assert.equal((await t.call("run_command", { command: "node -e 1" })).ok, false);
    assert.match((await t.call("run_command", { command: "ls" })).output, /not in the allowed list/);
    assert.equal((await t.call("run_command", { command: "curl http://example.invalid" })).ok, false);
  } finally {
    if (prev === undefined) delete process.env[leak];
    else process.env[leak] = prev;
  }
});

test("run_command reports non-zero exit, tails output, uses the injected runner", async () => {
  const dir = repo();
  let seen;
  const run = async (cmd, args, o) => {
    seen = { cmd, args, o };
    return { code: 3, stdout: "a".repeat(20000) + "END", stderr: "bad", timedOut: false };
  };
  const t = makeTools({ cwd: dir, mode: "edit", allowedBash: ["pytest"], limits: { commandTimeoutMs: 555, maxOutputBytes: 1e6 }, run });
  const r = await t.call("run_command", { command: "pytest -q" });
  assert.equal(r.ok, false);
  assert.match(r.output, /exit code: 3/);
  assert.match(r.output, /END/);
  assert.match(r.output, /earlier bytes omitted/);
  assert.match(r.output, /\[stderr\]\nbad/);
  assert.equal(seen.cmd, "pytest");
  assert.deepEqual(seen.args, ["-q"]);
  assert.equal(seen.o.timeoutMs, 555);
  assert.equal(seen.o.cwd, dir);
  assert.equal(seen.o.scrubEnv, true);
  const to = makeTools({ cwd: dir, mode: "edit", allowedBash: ["pytest"], run: async () => ({ code: 137, stdout: "", stderr: "", timedOut: true }) });
  const tr = await to.call("run_command", { command: "pytest" });
  assert.equal(tr.ok, false);
  assert.match(tr.output, /timed out/);
});

test("bad arguments never throw", async () => {
  const t = makeTools({ cwd: repo(), mode: "edit", allowedBash: ["node"] });
  for (const [n, a] of [["read_file", null], ["read_file", {}], ["read_file", { path: 5 }], ["read_file", { path: "README.md", offset: "x" }], ["write_file", { path: "a" }], ["edit_file", { path: "README.md", old_text: "", new_text: "" }], ["glob", []], ["nope", {}], ["run_command", {}], ["read_file", { path: "nonexistent" }], ["read_file", { path: "src" }]]) {
    const r = await t.call(n, a);
    assert.equal(r.ok, false, `${n} ${JSON.stringify(a)}`);
    assert.match(r.output, /^error: /);
  }
});
