// Built-in defaults for what the model's sandboxed Bash may reach and run (docs/WORKER.md, "Sandbox settings").
// A repo can replace each of them in its config: `allowed_bash`, `sandbox.allowed_hosts`, `sandbox.write_paths`.
// An explicit empty list in the repo config means "none", it does not fall back to these.
// No imports on purpose: lib/config.mjs and worker/sandbox-settings.mjs both read this file.

/**
 * Package registries and toolchain hosts. Exact host names only (no wildcards), HTTPS package downloads only.
 * github.com is deliberately absent: add it per repo if a build downloads release assets from it.
 */
export const DEFAULT_ALLOWED_HOSTS = Object.freeze([
  "services.gradle.org",
  "downloads.gradle.org",
  "plugins.gradle.org",
  "repo.maven.apache.org",
  "repo1.maven.org",
  "dl.google.com",
  "maven.google.com",
  "jitpack.io",
  "registry.npmjs.org",
  "pypi.org",
  "files.pythonhosted.org",
]);

/**
 * Package caches the sandboxed tools may write, relative to the home directory (written "~/..." in config).
 * They sit outside the worktree so downloads survive between runs. Deliberately narrow: ~/.gradle/init.d and
 * ~/.gradle/gradle.properties, ~/.npmrc, ~/.cargo/credentials.toml and ~/.pypirc stay unwritable (and unreadable).
 * The directories must already exist (run the tool once as the worker's user); the harness does not create them.
 */
export const DEFAULT_WRITE_PATHS = Object.freeze([
  "~/.gradle/caches",
  "~/.gradle/wrapper",
  "~/.gradle/daemon",
  "~/.gradle/native",
  "~/.gradle/notifications",
  "~/.gradle/jdks",
  "~/.npm",
  "~/.cache/pip",
  "~/.cargo/registry",
  "~/.cargo/git",
]);

/**
 * Command prefixes the model may run through Bash (each becomes `Bash(<prefix>:*)`). Build and test entry points
 * plus read-only git. `node`, `npm run` and `npx` run repo code: that is the point, and it stays inside the sandbox
 * (writes limited to the worktree and the caches above, secret locations unreadable, network limited to the hosts above).
 * `git push`, `git remote` and `gh` are denied everywhere regardless (worker/claude-runner.mjs).
 */
export const DEFAULT_ALLOWED_BASH = Object.freeze([
  "./gradlew",
  "gradle",
  "npm test",
  "npm run",
  "npm ci",
  "npm install",
  "npx",
  "node",
  "python -m pytest",
  "python3 -m pytest",
  "pytest",
  "git status",
  "git diff",
  "git log",
]);

/** Extra secret locations the sandbox must never read or write, on top of worker/sandbox-settings.mjs defaultDenyReads. */
export const EXTRA_DENY_READS = Object.freeze([".pypirc", ".cargo/credentials.toml", ".cargo/credentials", ".m2/settings.xml", ".config/pip", ".pip/pip.conf", ".gradle/init.d", ".gradle/init.gradle"]);
