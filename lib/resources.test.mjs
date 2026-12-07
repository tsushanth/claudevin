import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { tempDir, fakeGh } from "../test/helpers.mjs";
import { checkResource, checkAll, describeResources, withDevice, parseLock, classifyTransient, firstWait, waitingText, nextDelayMs, DeviceUnavailableError } from "./resources.mjs";

const NOW = new Date(2026, 11, 7, 12, 0, 0); // local time, so the HH:MM lock lines work in any time zone
const nowFn = () => new Date(NOW);
const epoch = (d) => Math.floor(d.getTime() / 1000);

const rate = (remaining, resetDate) => fakeGh({ "api rate_limit": { resources: { core: { limit: 5000, remaining, reset: resetDate ? epoch(resetDate) : undefined } } } });

// ---- github
test("github: ok when enough requests are left", async () => {
  const r = await checkResource("github", { min_remaining: 300 }, { gh: rate(4000, new Date(NOW.getTime() + 600_000)), now: nowFn });
  assert.equal(r.ok, true);
  assert.equal(r.reason, null);
  assert.match(r.detail, /4000/);
});

test("github: low budget is missing and retry_after_s comes from the reset time", async () => {
  const r = await checkResource("github", { min_remaining: 300 }, { gh: rate(12, new Date(NOW.getTime() + 12 * 60_000)), now: nowFn });
  assert.equal(r.ok, false);
  assert.equal(r.name, "github");
  assert.ok(r.retry_after_s >= 12 * 60 && r.retry_after_s <= 12 * 60 + 5, String(r.retry_after_s));
  assert.match(r.detail, /resets in 12 min/);
  assert.equal(waitingText(r), "github (resets in 12 min)");
});

test("github: default minimum is 300 and an unreadable reset falls back to 5 minutes", async () => {
  const r = await checkResource("github", {}, { gh: rate(299), now: nowFn });
  assert.equal(r.ok, false);
  assert.equal(r.retry_after_s, 300);
  assert.match(r.detail, /unknown/);
  assert.equal((await checkResource("github", {}, { gh: rate(300), now: nowFn })).ok, true);
});

test("github: gh failing for another reason does not block, a rate-limit answer does", async () => {
  const off = await checkResource("github", {}, { gh: async () => ({ code: 1, stdout: "", stderr: "dial tcp: lookup api.github.com" }), now: nowFn });
  assert.equal(off.ok, true);
  assert.match(off.detail, /assuming ok/);
  const limited = await checkResource("github", {}, { gh: async () => ({ code: 1, stdout: "", stderr: "API rate limit exceeded" }), now: nowFn });
  assert.equal(limited.ok, false);
  assert.equal(limited.retry_after_s, 300);
});

test("the off switch skips github, disk and memory but never the phone", async () => {
  const gh = rate(0);
  const r = await checkResource("github", {}, { gh, env: { CLAUDEVIN_RESOURCES: "off" } });
  assert.equal(r.ok, true);
  assert.equal(gh.calls.length, 0);
  const dev = await checkResource("device", {}, { env: { CLAUDEVIN_RESOURCES: "off" }, run: async () => ({ code: 0, stdout: "List of devices attached\n\n", stderr: "" }) });
  assert.equal(dev.ok, false);
});

// ---- disk
test("disk: free space above and below the minimum", async () => {
  const fsFake = (gb) => ({ existsSync: () => true, statfsSync: () => ({ bavail: gb * 1024, bsize: 1024 * 1024 }) });
  const ok = await checkResource("disk", { min_free_gb: 2, path: "/work" }, { fs: fsFake(50) });
  assert.equal(ok.ok, true);
  assert.equal(ok.free_gb, 50);
  const low = await checkResource("disk", { min_free_gb: 2, path: "/work" }, { fs: fsFake(1) });
  assert.equal(low.ok, false);
  assert.equal(low.reason, "disk_low");
  assert.ok(low.retry_after_s > 0);
  assert.match(low.detail, /1 GB free at \/work, need 2/);
});

test("disk: falls back to df when statfs is not there, and unreadable counts as ok", async () => {
  const run = async (cmd, args) => {
    assert.equal(cmd, "df");
    return { code: 0, stdout: "Filesystem 1024-blocks Used Available Capacity Mounted on\n/dev/x 1000000000 900000000 1048576 99% /\n", stderr: "" };
  };
  const low = await checkResource("disk", { min_free_gb: 2, path: "/work" }, { fs: { existsSync: () => true }, run });
  assert.equal(low.ok, false);
  assert.equal(low.free_gb, 1);
  const unknown = await checkResource("disk", { path: "/work" }, { fs: { existsSync: () => true }, run: async () => ({ code: 1, stdout: "", stderr: "" }) });
  assert.equal(unknown.ok, true);
});

test("disk: a work dir that does not exist yet is measured at its nearest existing parent", async () => {
  const seen = [];
  const fsFake = { existsSync: (p) => p === "/state", statfsSync: (p) => (seen.push(p), { bavail: 10 * 1024, bsize: 1024 * 1024 }) };
  const r = await checkResource("disk", { path: "/state/work/deeper" }, { fs: fsFake });
  assert.equal(r.ok, true);
  assert.deepEqual(seen, ["/state"]);
});

// ---- memory
test("memory: unknown is ok on every platform", async () => {
  assert.equal((await checkResource("memory", {}, { platform: "win32" })).ok, true);
  const r = await checkResource("memory", {}, { platform: "darwin", run: async () => ({ code: 1, stdout: "", stderr: "nope" }) });
  assert.equal(r.ok, true);
  assert.match(r.detail, /not readable/);
  const broken = await checkResource("memory", {}, { platform: "linux", readFile: () => { throw new Error("no /proc"); } });
  assert.equal(broken.ok, true);
});

test("memory: macOS memory_pressure and Linux /proc/meminfo", async () => {
  const mac = (pct) => async (cmd) => ({ code: 0, stdout: `The system has 8589934592 (524288 pages)\nSystem-wide memory free percentage: ${pct}%\n`, stderr: "" });
  assert.equal((await checkResource("memory", { min_free_percent: 15 }, { platform: "darwin", run: mac(40) })).ok, true);
  const low = await checkResource("memory", { min_free_percent: 15 }, { platform: "darwin", run: mac(9) });
  assert.equal(low.ok, false);
  assert.equal(low.free_percent, 9);
  const meminfo = "MemTotal:       8000000 kB\nMemFree: 100 kB\nMemAvailable:    400000 kB\n";
  const lin = await checkResource("memory", { min_free_percent: 15 }, { platform: "linux", readFile: () => meminfo });
  assert.equal(lin.ok, false);
  assert.equal(lin.free_percent, 5);
});

test("memory: falls back to vm_stat when memory_pressure has no number", async () => {
  const run = async (cmd) =>
    cmd === "memory_pressure"
      ? { code: 1, stdout: "", stderr: "" }
      : { code: 0, stdout: "Mach Virtual Memory Statistics: (page size of 16384 bytes)\nPages free:                               100.\nPages active:                             600.\nPages inactive:                           100.\nPages speculative:                        0.\nPages wired down:                         200.\nPages occupied by compressor:             0.\n", stderr: "" };
  const r = await checkResource("memory", { min_free_percent: 15 }, { platform: "darwin", run });
  assert.equal(r.ok, true);
  assert.equal(r.free_percent, 20);
});

// ---- device
const DEVICES = "List of devices attached\nR5CT61VZ33V\tdevice\n\n";
function fakeAdb({ devices = DEVICES, call = "  mCallState=0\n  mCallState=0\n", callCode = 0, missing = false } = {}) {
  const calls = [];
  const run = async (cmd, args) => {
    calls.push([cmd, ...args]);
    if (missing) return { code: 127, stdout: "", stderr: "spawn adb ENOENT" };
    if (args[0] === "devices") return { code: 0, stdout: devices, stderr: "" };
    if (args.includes("dumpsys")) return { code: callCode, stdout: call, stderr: callCode ? "error: closed" : "" };
    return { code: 1, stdout: "", stderr: "unexpected adb command" };
  };
  run.calls = calls;
  return run;
}
function lockFile(lines) {
  const dir = tempDir("claudevin-lock-");
  const file = path.join(dir, "pixel.lock");
  if (lines !== null) fs.writeFileSync(file, lines.join("\n") + "\n");
  return { file, dir };
}
const dev = (over, opts = {}) => checkResource("device", opts, { now: nowFn, ...over });

test("device: adb missing", async () => {
  const { file } = lockFile(null);
  const r = await dev({ run: fakeAdb({ missing: true }) }, { lock_file: file });
  assert.equal(r.ok, false);
  assert.equal(r.reason, "no_adb");
});

test("device: no phone attached, or attached but not ready", async () => {
  const { file } = lockFile(null);
  const none = await dev({ run: fakeAdb({ devices: "List of devices attached\n\n" }) }, { lock_file: file });
  assert.equal(none.reason, "no_device");
  const unauth = await dev({ run: fakeAdb({ devices: "List of devices attached\nR5CT61VZ33V\tunauthorized\n" }) }, { lock_file: file });
  assert.equal(unauth.reason, "device_not_ready");
  const wrong = await dev({ run: fakeAdb() }, { lock_file: file, serial: "OTHER" });
  assert.equal(wrong.reason, "no_device");
});

test("device: phone ok, lock file absent, no call", async () => {
  const { file } = lockFile(null);
  const run = fakeAdb();
  const r = await dev({ run }, { lock_file: file });
  assert.equal(r.ok, true, r.detail);
  assert.equal(r.serial, "R5CT61VZ33V");
  // only read-only adb commands, and nothing was written to the lock
  assert.deepEqual(run.calls, [["adb", "devices"], ["adb", "-s", "R5CT61VZ33V", "shell", "dumpsys", "telephony.registry"]]);
  assert.equal(fs.existsSync(file), false);
});

test("device: a lock whose last state is RELEASED is free", async () => {
  const { file } = lockFile(["IN USE a 11:50 x ETA 5", "RELEASED a 11:55 done"]);
  assert.equal((await dev({ run: fakeAdb() }, { lock_file: file })).ok, true);
});

test("device: lock held by a peer blocks, and the phone is not queried for calls", async () => {
  const { file } = lockFile(["RELEASED a 11:00", "IN USE peer-session 11:50 checks ETA 20"]);
  const run = fakeAdb();
  const r = await dev({ run }, { lock_file: file });
  assert.equal(r.ok, false);
  assert.equal(r.reason, "lock_held");
  assert.equal(r.lock_holder, "peer-session");
  assert.ok(r.retry_after_s >= 30 && r.retry_after_s <= 300);
  assert.ok(!run.calls.some((c) => c.includes("dumpsys")));
  // the same session may re-enter its own claim
  assert.equal((await dev({ run: fakeAdb() }, { lock_file: file, session: "peer-session" })).ok, true);
});

test("device: a claim older than 45 minutes with no NOTE is stale, a recent NOTE keeps it alive", async () => {
  const stale = lockFile(["IN USE ghost 10:30 checks ETA 20"]);
  const r = await dev({ run: fakeAdb() }, { lock_file: stale.file });
  assert.equal(r.ok, true, r.detail);
  const alive = lockFile(["IN USE busy 10:30 checks ETA 90", "NOTE busy 11:45 still on it"]);
  const r2 = await dev({ run: fakeAdb() }, { lock_file: alive.file });
  assert.equal(r2.ok, false);
  assert.equal(r2.reason, "lock_held");
  const custom = lockFile(["IN USE ghost 11:30 checks ETA 20"]);
  assert.equal((await dev({ run: fakeAdb() }, { lock_file: custom.file, max_claim_minutes: 20 })).ok, true);
});

test("device: PAUSED is held and never goes stale", async () => {
  const { file } = lockFile(["PAUSED owner 06:00 owner is using the phone"]);
  const r = await dev({ run: fakeAdb() }, { lock_file: file });
  assert.equal(r.ok, false);
  assert.equal(r.reason, "lock_paused");
});

test("device: an active call blocks; unreadable call state blocks; no telephony is fine", async () => {
  const { file } = lockFile(null);
  const ringing = await dev({ run: fakeAdb({ call: "  mCallState=0\n  mCallState=2\n" }) }, { lock_file: file });
  assert.equal(ringing.ok, false);
  assert.equal(ringing.reason, "call_active");
  const broken = await dev({ run: fakeAdb({ callCode: 1 }) }, { lock_file: file });
  assert.equal(broken.reason, "call_state_unreadable");
  const tablet = await dev({ run: fakeAdb({ call: "no telephony here" }) }, { lock_file: file });
  assert.equal(tablet.ok, true);
});

test("parseLock: time after midnight counts as yesterday, odd lines are ignored", () => {
  const p = parseLock("garbage\nIN USE s 23:50 x\n", new Date(2026, 11, 7, 0, 10));
  assert.equal(p.state, "IN USE");
  assert.equal(Math.round((new Date(2026, 11, 7, 0, 10) - p.activity_at) / 60000), 20);
  assert.equal(parseLock("", NOW).state, null);
});

// ---- withDevice
test("withDevice appends IN USE, runs fn, appends RELEASED, never truncates", async () => {
  const { file } = lockFile(["RELEASED old 09:00 earlier session"]);
  const out = await withDevice({ session: "claudevin-t1", purpose: "device tests", etaMin: 12, lockFile: file }, async ({ serial }) => {
    const mid = fs.readFileSync(file, "utf8").trim().split("\n");
    assert.equal(mid.at(-1), "IN USE claudevin-t1 12:00 device tests ETA 12");
    return `ran on ${serial}`;
  }, { run: fakeAdb(), now: nowFn });
  assert.equal(out, "ran on R5CT61VZ33V");
  assert.deepEqual(fs.readFileSync(file, "utf8").trim().split("\n"), ["RELEASED old 09:00 earlier session", "IN USE claudevin-t1 12:00 device tests ETA 12", "RELEASED claudevin-t1 12:00"]);
});

test("withDevice appends RELEASED even when fn throws, and adds a newline if the file lacks one", async () => {
  const dir = tempDir("claudevin-lock-");
  const file = path.join(dir, "l");
  fs.writeFileSync(file, "RELEASED old 09:00"); // no trailing newline
  await assert.rejects(withDevice({ session: "s1", purpose: "p", lockFile: file }, async () => { throw new Error("boom"); }, { run: fakeAdb(), now: nowFn }), /boom/);
  assert.deepEqual(fs.readFileSync(file, "utf8").split("\n"), ["RELEASED old 09:00", "IN USE s1 12:00 p ETA 15", "RELEASED s1 12:00", ""]);
});

test("withDevice writes nothing when the phone is not available", async () => {
  const { file } = lockFile(["IN USE peer 11:55 x ETA 10"]);
  const before = fs.readFileSync(file, "utf8");
  let ran = false;
  await assert.rejects(
    withDevice({ session: "s1", purpose: "p", lockFile: file }, async () => { ran = true; }, { run: fakeAdb(), now: nowFn }),
    (err) => err instanceof DeviceUnavailableError && err.reason === "lock_held",
  );
  assert.equal(ran, false);
  assert.equal(fs.readFileSync(file, "utf8"), before);
});

test("withDevice: when two sessions claim at the same moment, the later one steps back without releasing the first", async () => {
  const { file } = lockFile(["RELEASED old 09:00"]);
  const adb = fakeAdb();
  // the peer's claim lands between our check and our write
  let injected = false;
  const run = async (cmd, args) => {
    const r = await adb(cmd, args);
    if (args.includes("dumpsys") && !injected) {
      injected = true;
      fs.appendFileSync(file, "IN USE peer 11:59 p ETA 5\n");
    }
    return r;
  };
  let ran = false;
  await assert.rejects(withDevice({ session: "late", purpose: "p", lockFile: file }, async () => { ran = true; }, { run, now: nowFn }), DeviceUnavailableError);
  assert.equal(ran, false);
  const lines = fs.readFileSync(file, "utf8").trim().split("\n");
  assert.ok(lines.some((l) => l.startsWith("NOTE late ")));
  assert.ok(!lines.some((l) => l.startsWith("RELEASED late")), "must not release the peer's claim");
  assert.equal(parseLock(lines.join("\n"), NOW).session, "late");
});

// ---- checkAll, describe, helpers
test("checkAll runs the named checks and reports ok only if all are ok", async () => {
  const fsFake = { existsSync: () => true, statfsSync: () => ({ bavail: 100 * 1024, bsize: 1024 * 1024 }) };
  const good = await checkAll(["github", "disk"], { github: { min_remaining: 10 } }, { gh: rate(500), fs: fsFake, now: nowFn });
  assert.equal(good.ok, true);
  assert.deepEqual(good.results.map((r) => r.name), ["github", "disk"]);
  const bad = await checkAll(["github", "disk"], { github: { min_remaining: 10000 } }, { gh: rate(500, new Date(NOW.getTime() + 90_000)), fs: fsFake, now: nowFn });
  assert.equal(bad.ok, false);
  const w = firstWait(bad);
  assert.equal(w.name, "github");
  assert.ok(w.retry_after_s >= 90);
  assert.equal(firstWait(good), null);
});

test("unknown resource names are reported, not thrown", async () => {
  const r = await checkResource("toaster", {}, {});
  assert.equal(r.ok, false);
  assert.equal(r.reason, "unknown_resource");
});

test("describeResources lists all four with state ok or missing", async () => {
  const { file } = lockFile(null);
  const fsFake = { existsSync: () => true, statfsSync: () => ({ bavail: 100 * 1024, bsize: 1024 * 1024 }) };
  const list = await describeResources({
    config: { resources: { device: { lock_file: file } } },
    gh: rate(10, new Date(NOW.getTime() + 60_000)),
    fs: fsFake,
    now: nowFn,
    platform: "win32",
    run: fakeAdb({ devices: "List of devices attached\n\n" }),
  });
  assert.deepEqual(list.map((r) => [r.name, r.state]), [["github", "missing"], ["disk", "ok"], ["memory", "ok"], ["device", "missing"]]);
});

test("classifyTransient", () => {
  assert.equal(classifyTransient("gh api repos/a/b/pulls failed (code 1): gh: API rate limit exceeded for user ID 1. (HTTP 403)").kind, "rate_limit");
  assert.equal(classifyTransient("You have exceeded a secondary rate limit").kind, "secondary_rate_limit");
  assert.equal(classifyTransient("gh: Bad Gateway (HTTP 502)").kind, "server_error");
  assert.equal(classifyTransient("fatal: unable to access 'https://github.com/a/b.git/': Could not resolve host: github.com").kind, "network");
  assert.equal(classifyTransient("read ECONNRESET").kind, "network");
  assert.equal(classifyTransient("Validation Failed: head is invalid (HTTP 422)"), null);
  assert.equal(classifyTransient("git push failed: remote rejected"), null);
  assert.equal(classifyTransient(""), null);
});

test("nextDelayMs sleeps min(retry, 120 s) while waiting, and the normal delay otherwise", () => {
  assert.equal(nextDelayMs(undefined, 30_000), 30_000);
  assert.equal(nextDelayMs(45, 30_000), 45_000);
  assert.equal(nextDelayMs(3000, 30_000), 120_000);
  assert.equal(nextDelayMs(1, 30_000), 5_000);
});
