import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { tempDir } from "../test/helpers.mjs";
import { newProject, isValidName, detectLanguage, buildFiles, configEntry } from "./bootstrap.mjs";

const GIT_ENV = { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" };
const git = (cwd, ...args) => execFileSync("git", args, { cwd, env: { ...process.env, ...GIT_ENV }, encoding: "utf8" });

/** Fake gh with a local bare repo standing in for the GitHub remote. */
function makeWorld({ existing = [] } = {}) {
  const root = tempDir("bootstrap-world-");
  const world = { root, existing: new Set(existing), created: [], calls: [], bare: (repo) => path.join(root, repo.replace("/", "__") + ".git") };
  world.gh = async (args) => {
    world.calls.push(args.join(" "));
    if (args[0] === "api") {
      const repo = args[args.length - 1].replace(/^repos\//, "");
      return world.existing.has(repo) ? { code: 0, stdout: "{}", stderr: "" } : { code: 1, stdout: "", stderr: "gh: Not Found (HTTP 404)" };
    }
    if (args[0] === "repo" && args[1] === "create") {
      const repo = args[2];
      execFileSync("git", ["init", "--bare", "-q", "-b", "main", world.bare(repo)], { env: { ...process.env, ...GIT_ENV } });
      world.existing.add(repo);
      world.created.push({ repo, args });
      return { code: 0, stdout: `https://github.com/${repo}\n`, stderr: "" };
    }
    return { code: 1, stdout: "", stderr: `unexpected gh call: ${args.join(" ")}` };
  };
  return world;
}

function baseDeps(world, extra = {}) {
  const logs = [];
  const plans = [];
  return {
    logs,
    plans,
    deps: {
      gh: world.gh,
      gitEnv: GIT_ENV,
      remoteUrl: (repo) => world.bare(repo),
      log: (l) => logs.push(l),
      loadGuardrails: () => "Rules for this run (always apply):\n- be careful",
      planGoals: async (a) => {
        plans.push(a);
        return { epic_number: 1, status: "planned", notes: "ok" };
      },
      ...extra,
    },
  };
}

const show = (world, repo, file) => git(world.bare(repo), "show", `main:${file}`);
const tree = (world, repo) => git(world.bare(repo), "ls-tree", "-r", "--name-only", "main").trim().split("\n");

test("name validation", () => {
  for (const ok of ["a", "my-app", "my.app_2", "x".repeat(60)]) assert.equal(isValidName(ok), true, ok);
  for (const bad of ["", "Bad", "a/b", "sp ace", "x".repeat(61), ".", "..", "a;b", "repo.git", "\u00fcn", 5, null]) {
    assert.equal(isValidName(bad), false, String(bad));
  }
});

test("newProject refuses bad names and options before touching gh", async () => {
  const world = makeWorld();
  const { deps } = baseDeps(world);
  for (const name of ["Bad", "a/b", "", "x".repeat(61), ".."]) {
    await assert.rejects(newProject({ name, owner: "acme", spec: "s", deps }), /invalid name/);
  }
  await assert.rejects(newProject({ name: "ok", owner: "bad owner", spec: "s", deps }), /invalid owner/);
  await assert.rejects(newProject({ name: "ok", owner: "acme", spec: "  ", deps }), /spec/);
  await assert.rejects(newProject({ name: "ok", owner: "acme", spec: "s", visibility: "world", deps }), /visibility/);
  assert.equal(world.calls.length, 0);
});

test("newProject refuses to overwrite an existing repo and never calls gh repo create", async () => {
  const world = makeWorld({ existing: ["acme/taken"] });
  const { deps, plans } = baseDeps(world);
  await assert.rejects(newProject({ name: "taken", owner: "acme", spec: "something", deps }), /already exists/);
  assert.equal(world.created.length, 0);
  assert.equal(plans.length, 0);
});

test("newProject: a non-404 error while probing is not treated as free", async () => {
  const world = makeWorld();
  const { deps } = baseDeps(world, { gh: async () => ({ code: 1, stdout: "", stderr: "HTTP 500 server error" }) });
  await assert.rejects(newProject({ name: "ok", owner: "acme", spec: "s", deps }), /could not check/);
});

test("newProject without a language: files, push to main, snippet printed not applied, planner called once", async () => {
  const world = makeWorld();
  const cfgFile = path.join(tempDir("bootstrap-cfg-"), "repos.json");
  const original = JSON.stringify({ owner_login: "acme", repos: {} });
  fs.writeFileSync(cfgFile, original);
  const { deps, logs, plans } = baseDeps(world, { configFile: cfgFile });
  const spec = "A tiny recipe manager.\n\nIt stores recipes and prints a shopping list.";
  const r = await newProject({ name: "recipes", owner: "acme", spec, deps });

  assert.equal(r.repo, "acme/recipes");
  assert.equal(r.repo_url, "https://github.com/acme/recipes");
  assert.equal(r.language, null);
  assert.equal(r.registered, false);
  assert.deepEqual(world.created[0].args.slice(0, 4), ["repo", "create", "acme/recipes", "--private"]);

  const files = tree(world, "acme/recipes");
  assert.deepEqual(files, [".github/workflows/test.yml", ".gitignore", "CLAUDE.md", "GOALS.md", "README.md"]);
  const goals = show(world, "acme/recipes", "GOALS.md");
  assert.ok(goals.includes(spec), "spec appears verbatim");
  assert.match(goals, /## Acceptance/);
  const claudeMd = show(world, "acme/recipes", "CLAUDE.md");
  assert.match(claudeMd, /Rules for this run \(always apply\):\n- be careful/);
  assert.match(show(world, "acme/recipes", ".gitignore"), /node_modules\//);
  const wf = show(world, "acme/recipes", ".github/workflows/test.yml");
  assert.match(wf, /Placeholder test step/);
  assert.match(wf, /run: 'echo "no tests yet"'/);
  assert.match(show(world, "acme/recipes", "README.md"), /^# recipes\n\nA tiny recipe manager\./);

  // single commit, generic author, no operator identity
  assert.equal(git(world.bare("acme/recipes"), "rev-list", "--count", "main").trim(), "1");
  assert.equal(git(world.bare("acme/recipes"), "log", "-1", "--format=%an <%ae>", "main").trim(), "claudevin <claudevin@users.noreply.github.com>");

  // config not touched, snippet printed
  assert.equal(fs.readFileSync(cfgFile, "utf8"), original);
  assert.ok(logs.join("\n").includes('"acme/recipes"'));
  assert.ok(r.config_snippet["acme/recipes"].allowed_actors.includes("acme"));
  assert.equal(r.config_snippet["acme/recipes"].autonomy, "draft_only");

  // planner called once with the new repo
  assert.equal(plans.length, 1);
  assert.equal(plans[0].repo, "acme/recipes");
  assert.equal(r.plan.status, "planned");

  // scratch checkout is gone and generated text is plain ASCII
  for (const f of files) assert.ok(/^[\x00-\x7f]*$/.test(show(world, "acme/recipes", f)), f);
});

test("language scaffold only when the spec names node or python", () => {
  assert.equal(detectLanguage("a recipe manager"), null);
  assert.equal(detectLanguage("A CLI written in Node.js"), "node");
  assert.equal(detectLanguage("use python 3 and pip"), "python");
  assert.equal(detectLanguage("python backend with a node frontend"), "python");
  assert.equal(detectLanguage("a go service"), null);
  const none = buildFiles({ name: "x", spec: "s", language: null, guardrails: "g" });
  assert.equal("package.json" in none, false);
  assert.equal("pyproject.toml" in none, false);
});

test("newProject with a node spec adds package.json, smoke test and a real test step", async () => {
  const world = makeWorld();
  const { deps } = baseDeps(world);
  const r = await newProject({ name: "nodeapp", owner: "acme", spec: "A command line tool in Node.", visibility: "public", deps });
  assert.equal(r.language, "node");
  assert.ok(world.created[0].args.includes("--public"));
  const pkg = JSON.parse(show(world, "acme/nodeapp", "package.json"));
  assert.equal(pkg.name, "nodeapp");
  assert.equal(pkg.scripts.test, "node --test");
  assert.ok(tree(world, "acme/nodeapp").includes("test/smoke.test.mjs"));
  const wf = show(world, "acme/nodeapp", ".github/workflows/test.yml");
  assert.match(wf, /actions\/setup-node@v4/);
  assert.match(wf, /run: npm test/);
  assert.deepEqual(r.config_snippet["acme/nodeapp"].test_commands, [["npm", "test"]]);
  assert.equal(tree(world, "acme/nodeapp").includes("pyproject.toml"), false);
});

test("newProject with a python spec adds pyproject.toml and a unittest smoke test", async () => {
  const world = makeWorld();
  const { deps } = baseDeps(world);
  const r = await newProject({ name: "pyapp", owner: "acme", spec: "A Python library for dates.", deps });
  assert.equal(r.language, "python");
  assert.match(show(world, "acme/pyapp", "pyproject.toml"), /name = "pyapp"/);
  assert.ok(tree(world, "acme/pyapp").includes("tests/test_smoke.py"));
  assert.match(show(world, "acme/pyapp", ".github/workflows/test.yml"), /run: python -m unittest discover -s tests/);
  assert.deepEqual(r.config_snippet["acme/pyapp"].test_commands, [["python", "-m", "unittest", "discover", "-s", "tests"]]);
});

test("explicit language null overrides detection", async () => {
  const world = makeWorld();
  const { deps } = baseDeps(world);
  const r = await newProject({ name: "plain", owner: "acme", spec: "Docs about node graphs", language: null, deps });
  assert.equal(r.language, null);
  assert.equal(tree(world, "acme/plain").includes("package.json"), false);
});

test("registerInConfig true writes the entry atomically and keeps existing entries", async () => {
  const world = makeWorld();
  const dir = tempDir("bootstrap-cfg-");
  const cfgFile = path.join(dir, "repos.json");
  fs.writeFileSync(cfgFile, JSON.stringify({ owner_login: "acme", repos: { "acme/old": { enabled: true } } }));
  const { deps, logs } = baseDeps(world, { configFile: cfgFile });
  const r = await newProject({ name: "newone", owner: "acme", spec: "something", registerInConfig: true, allowedActors: ["alice", "bob"], deps });
  assert.equal(r.registered, true);
  const cfg = JSON.parse(fs.readFileSync(cfgFile, "utf8"));
  assert.deepEqual(Object.keys(cfg.repos).sort(), ["acme/newone", "acme/old"]);
  assert.deepEqual(cfg.repos["acme/newone"].allowed_actors, ["alice", "bob"]);
  assert.deepEqual(fs.readdirSync(dir), ["repos.json"], "no temp file left behind");
  assert.ok(logs.some((l) => l.startsWith("Registered acme/newone")));
});

test("a planner failure does not lose the created repo", async () => {
  const world = makeWorld();
  const { deps } = baseDeps(world, {
    planGoals: async () => {
      throw new Error("boom");
    },
  });
  const r = await newProject({ name: "survivor", owner: "acme", spec: "x", deps });
  assert.equal(r.plan.status, "error");
  assert.match(r.plan.notes, /boom/);
  assert.equal(r.repo, "acme/survivor");
});

test("a push failure reports the half-created repo and cleans the scratch dir", async () => {
  const world = makeWorld();
  const scratch = tempDir("bootstrap-scratch-");
  const { deps } = baseDeps(world, { remoteUrl: () => path.join(scratch, "does", "not", "exist.git"), tmpRoot: scratch });
  await assert.rejects(newProject({ name: "halfway", owner: "acme", spec: "x", deps }), /was created and may be empty/);
  assert.deepEqual(fs.readdirSync(scratch), []);
});

test("configEntry never raises autonomy or widens deny paths", () => {
  const e = configEntry({ repo: "a/b", language: null, allowedActors: ["a"] });
  assert.equal(e.autonomy, "draft_only");
  assert.ok(e.deny_paths.includes(".github/"));
  assert.deepEqual(e.test_commands, []);
});
