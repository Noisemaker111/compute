// A running job is never silent (live.mjs): heartbeat lines with CPU/RSS, `compute ps` last-output lines, `compute tail` from another process.
import "./test-env.mjs";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { ago, JobLive, jobLogFile, liveLine, psLines, readLiveJobs, resolveJob, tailJob } from "./live.mjs";
import { MarkerStream, remoteScript, runOverSsh } from "./remote.mjs";
import { premise } from "../premise.mjs";
// What each gated test needs from the machine (premise.mjs): where it does not hold, the test is reported not run.
const on_bash = premise("bash", import.meta.url);
const on_os_linux = premise("os=linux", import.meta.url);
const onWindows = premise("os=windows", import.meta.url);

const COMPUTE = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "compute.mjs");
const gitBash = process.platform === "win32" ? path.join(process.env.ProgramFiles || "C:\\Program Files", "Git", "bin", "bash.exe") : "bash";
// The 60 s execFile timeout is a hang backstop for the CLI under test; each test asserts on its output and exit, not the clock.
const run = (args, env = {}) =>
  new Promise((resolve) => execFile(process.execPath, [COMPUTE, ...args], { env: { ...process.env, ...env }, encoding: "utf8", timeout: 60000 }, (e, stdout, stderr) => resolve({ code: e ? e.code : 0, stdout, stderr })));

/** A JobLive on a hand-driven clock: info() prints through live.print as the real printer does. */
function fakeJob(dir, { heartbeatMs = 60_000 } = {}) {
  let t = Date.parse("2026-12-14T12:00:00Z");
  const beats = [];
  const live = new JobLive({ id: "cj-abc123", cmd: "bash job/run.sh server ShooterGameServer.exe", dir, heartbeatMs, now: () => t, tickMs: 1e9 });
  live.start((l) => {
    beats.push(l);
    live.print(`[+0s] compute: ${l}\n`);
  });
  return { live, beats, at: (ms) => (t = Date.parse("2026-12-14T12:00:00Z") + ms), now: () => t };
}

test("ago reads like a person: seconds, whole minutes, hours and minutes", () => {
  assert.deepEqual([ago(0), ago(59_999), ago(60_000), ago(150_000), ago(3_599_000), ago(3_900_000)], ["0s", "59s", "1m", "2m", "59m", "1h05m"]);
});

test("a job silent for 2.5 minutes gets exactly 2 heartbeat lines with place, elapsed, CPU, RSS and its last line", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "compute-live-"));
  try {
    const { live, beats, at } = fakeJob(dir);
    live.setPlace("colab:pool-364621", { remote: true });
    live.print("[+0s] start\n");
    live.output("start");
    // The remote sampler: 2 cores busy, 1.5 GB resident.
    for (let s = 0; s <= 150; s += 5) {
      at(s * 1000);
      live.stat({ cpuMs: s * 2000, rss: 1.5e9 });
      live.tick();
    }
    assert.equal(beats.length, 2, beats.join("\n"));
    assert.match(beats[0], /^cj-abc123 still running on colab:pool-364621, 1m, job CPU 200% RSS 1\.50 GB \(remote process tree\), last output 1m ago: start$/);
    assert.match(beats[1], /^cj-abc123 still running on colab:pool-364621, 2m, job CPU 200% RSS 1\.50 GB \(remote process tree\), last output 2m ago: start$/);
    // The job speaks: no heartbeat for the next minute.
    at(151_000);
    live.print("[+151s] end\n");
    live.output("end");
    at(200_000);
    live.tick();
    assert.equal(beats.length, 2);
    await live.close(0);
    const log = readFileSync(jobLogFile("cj-abc123", dir), "utf8");
    assert.match(log, /start\n.*still running.*\n.*still running.*\n.*end\n/s, "heartbeats land in the job's log too");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a place that reports no CPU/RSS still gets the heartbeat, saying so, without nesting prior heartbeats", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "compute-live-"));
  try {
    const { live, beats, at } = fakeJob(dir);
    live.setPlace("fleet:box", { remote: true });
    live.note("cj-abc123 -> fleet:box: idle");
    at(60_000);
    live.tick();
    // Even if a caller feeds the printed heartbeat back into note(), minute 2 keeps the real compute line (never nests).
    live.note(beats[0]);
    at(120_000);
    live.tick();
    assert.match(beats[0], /still running on fleet:box, 1m, job CPU\/RSS not reported by this place, no output from the job yet \(last compute line: cj-abc123 -> fleet:box: idle\)$/);
    assert.match(beats[1], /still running on fleet:box, 2m, job CPU\/RSS not reported by this place, no output from the job yet \(last compute line: cj-abc123 -> fleet:box: idle\)$/);
    live.close(0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("compute ps shows each job's last output line with its age, CPU and RSS; a lost runner is not listed as running", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "compute-live-"));
  try {
    const { live, at, now } = fakeJob(dir);
    live.setPlace("colab:pool-364621", { remote: true });
    live.output("start");
    live.stat({ cpuMs: 0, rss: 2e8 });
    at(150_000);
    live.stat({ cpuMs: 150_000, rss: 4.2e8 });
    live.tick();
    const jobs = readLiveJobs({ dir, now: now() });
    assert.equal(jobs[0].status, "running");
    const lease = { id: "cj-abc123", place: "colab:pool-364621", need: "cpu:28g", host: os.hostname(), startedAt: new Date(now() - 150_000).toISOString(), cmd: "bash job/run.sh server ShooterGameServer.exe" };
    const lines = psLines([lease], jobs, now());
    assert.match(lines[0], /cj-abc123 on colab:pool-364621 \| need cpu:28g \| 2\.5 min/);
    assert.match(lines[1], /last output 2m ago: start \| job CPU 100% RSS 0\.42 GB \(remote process tree\) \| compute tail cj-abc123/);
    // Without a lease (hub down or none configured) the running job is still listed.
    assert.match(psLines([], jobs, now()).join("\n"), /cj-abc123 on colab:pool-364621 \| no lease[\s\S]*last output 2m ago: start/);
    // Its runner process is gone without a final state: lost, not running.
    assert.equal(readLiveJobs({ dir, alive: () => false, now: now() })[0].status, "lost");
    assert.deepEqual(psLines([], readLiveJobs({ dir, alive: () => false, now: now() }), now()), []);
    // Even if the OS reused the dead runner's PID, a state file untouched past STALE_LOST_MS is lost (not a 5h ghost).
    assert.equal(readLiveJobs({ dir, alive: () => true, now: now() + 6 * 60_000 })[0].status, "lost");
    assert.deepEqual(psLines([], readLiveJobs({ dir, alive: () => true, now: now() + 6 * 60_000 }), now() + 6 * 60_000), []);
    await live.close(0);
    assert.equal(readLiveJobs({ dir })[0].status, "done");
    assert.match(liveLine({ ...jobs[0], updatedAt: new Date(now() - 120_000).toISOString() }, now()), /\(state 2m old\)/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("compute tail resolves ids, prefixes and last; -n keeps the last lines", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "compute-live-"));
  try {
    const { live } = fakeJob(dir);
    for (const l of ["one", "two", "three"]) live.print(`${l}\n`);
    await live.close(0);
    assert.equal(resolveJob("abc", { dir }).job.id, "cj-abc123");
    assert.equal(resolveJob("last", { dir }).job.id, "cj-abc123");
    assert.match(resolveJob("zzz", { dir }).error, /no job "zzz"/);
    let out = "";
    await tailJob("cj-abc123", { dir, lines: 2, write: (s) => (out += s) });
    assert.equal(out, "two\nthree\n");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** Runs the real remote script over a local bash; `took` is from the job's last line to the stream's end. */
async function samplerRun(tag, { resident = false } = {}) {
  const id = `cj-${tag}${process.pid}`;
  const base = mkdtempSync(path.join(os.tmpdir(), "compute-proto-")).replace(/\\/g, "/");
  const got = `${base}/got`;
  try {
    // The first /proc scan can catch setsid in exec, before the workload has resident pages.
    // Hold a real allocation through one complete sampling interval on Linux. The second
    // STAT following "ready" must have started after the allocation, even if a scan was in flight.
    const setup = resident ? "printf -v payload '%8388608s' x; echo ready; " : "";
    const cmd = `${setup}i=0; while [ ! -e '${got}' ] && [ $i -lt 400 ]; do sleep 0.05; i=$((i+1)); done; echo hi`;
    const script = `command -v setsid >/dev/null || setsid() { "$@"; }\n` + remoteScript({ id, nonce: tag, tarBytes: 0, cmd, base });
    const out = [];
    const seen = [];
    // Timed from the job's last line to the stream's end: shell startup under load is not what this measures.
    let hiAt = null;
    const r = await runOverSsh({
      id, sshArgs: [], script, tgz: Buffer.alloc(0), env: process.env,
      out: (l) => (out.push(l), (hiAt = performance.now())),
      err: () => {},
      onStat: (s) => {
        if (resident && !out.includes("ready")) return;
        seen.push(s);
        if (resident && seen.length < 2) return;
        try { writeFileSync(got, "1"); } catch {}
      },
      transport: [gitBash, "-c"],
    });
    return { r, out, seen, took: performance.now() - hiAt };
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
}

on_bash.gate(test)("the remote sampler reports CPU, I/O and RSS, and its STAT lines never leak into the job's output", async () => {
  const stats = [];
  const ms = new MarkerStream("n1", { onLine: () => {}, onStat: (s) => stats.push(s) });
  ms.push(Buffer.from("__CW_n1_STAT 1200 300 52428800\npartial__CW_n1_STAT 5 6\n"));
  assert.deepEqual(stats, [{ cpuMs: 1200, io: 300, rss: 52428800 }, { cpuMs: 5, io: 6 }]);
  const { r, out, seen } = await samplerRun("st");
  assert.equal(r.code, 0);
  assert.deepEqual(out, ["hi"], "no STAT text leaks into the job's output");
  assert.ok(seen.length >= 1 && seen.every((s) => Number.isFinite(s.rss)), JSON.stringify(seen));
});

// Remote jobs run only on Linux, so the stream-timing promise is a Linux premise: it used to sit behind an
// `if (platform !== "win32")` inside the test above, which then passed on Windows without checking it. Git Bash delivers
// the TERM to a bash in `wait` late under load (5.1 s in a full check), which no remote job ever runs on.
on_os_linux.gate(test)("on Linux, the sampler's 5 s sleep never holds the job's stream open, and real /proc gives a resident RSS", async () => {
  const { r, seen, took } = await samplerRun("sl", { resident: true });
  assert.equal(r.code, 0);
  // Bound by the mechanism, measured from the job's last line: a held stream lasts the sampler's 5 s sleep.
  assert.ok(took < 4200, `the 5 s sampler sleep held the stream after the job's last line: ${took.toFixed(0)} ms`);
  assert.ok(seen.length >= 2 && seen[1].rss >= 8 * 1024 * 1024, JSON.stringify(seen));
});

onWindows.gate(test)("offline stop waits for the Windows job and its detached child to die", async () => {
  const { runJob } = await import("./job.mjs");
  const { parseNeed } = await import("./place.mjs");
  const { pidAlive } = await import("./live.mjs");
  const dir = mkdtempSync(path.join(os.tmpdir(), "offline-stop-"));
  const abort = new AbortController();
  const ready = Promise.withResolvers();
  let id;
  const log = [];
  const script = 'const child=require("node:child_process").spawn(process.execPath,["-e","setInterval(()=>{},60000)"],{detached:true,stdio:"ignore"});child.unref();console.log("READY",process.pid,child.pid);setInterval(()=>{},60000)';
  const job = runJob({
    need: parseNeed("cpu"), cmdParts: ["node", "-e", script], outs: [], sync: false, cwd: dir,
    here: true, history: false, liveDir: path.join(dir, "jobs"), signal: abort.signal, stall: 30,
    sink: {
      out: (s) => { const match = /READY (\d+) (\d+)/.exec(s); if (match) ready.resolve(match.slice(1).map(Number)); },
      err: (s) => { log.push(s); id ??= /(cj-[0-9a-f]{6}) -> /.exec(s)?.[1]; },
    },
  }, { pc: { local: true, ramFreeGb: 40, activeGames: [], heavyLocal: [], gpuApps: [] } });
  try {
    const pids = await Promise.race([ready.promise, job.then(() => assert.fail(log.join("")))]);
    assert.ok(pids.every(pidAlive));
    const stop = await run(["stop", id, "--json"], { COMPUTE_STATE_DIR: dir });
    assert.equal(stop.code, 0, stop.stderr);
    assert.deepEqual(JSON.parse(stop.stdout), { job: id, place: "pc", code: 130 });
    assert.deepEqual(pids.filter(pidAlive), []);
    assert.equal((await job).code, 130);
  } finally {
    abort.abort();
    await job;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a silent local job heartbeats with its process tree's CPU/RSS, and another process can ps and tail it while it runs", async () => {
  const { runJob } = await import("./job.mjs");
  const { parseNeed } = await import("./place.mjs");
  const out = [];
  const err = [];
  let id = null;
  let started;
  const sawStart = new Promise((r) => (started = r));
  const job = runJob(
    {
      need: parseNeed("cpu"),
      cmdParts: ["bash", "-c", "echo start; sleep 4; echo end"],
      outs: [],
      sync: false,
      cwd: os.tmpdir(),
      here: true,
      history: false,
      heartbeatMs: 1200,
      sink: {
        out: (s) => (out.push(s), / start\n$/.test(s) && started()),
        err: (s) => {
          err.push(s);
          id ??= / compute: (cj-[0-9a-f]{6}) -> /.exec(s)?.[1] ?? null;
        },
      },
    },
    { pc: { local: true, ramFreeGb: 40, activeGames: [], heavyLocal: [], gpuApps: [] } },
  );
  await sawStart;
  assert.ok(id, err.join(""));
  // Another process on this machine, the way the owner or a Lead would look: same state dir, no shared memory.
  const follow = run(["tail", id, "-f"]);
  const once = await run(["tail", id]);
  assert.equal(once.code, 0, once.stderr);
  assert.match(once.stdout, / start\n/);
  const psLive = await run(["ps"]);
  assert.equal(psLive.code, 0, psLive.stderr);
  assert.match(psLive.stdout, new RegExp(`${id} on pc \\| no lease[\\s\\S]*last output \\ds ago: start`));
  const r = await job;
  assert.equal(r.code, 0, err.join(""));
  const f = await follow;
  assert.equal(f.code, 0, f.stderr);
  assert.match(f.stdout, / start\n[\s\S]* end\n[\s\S]*compute: .* exited 0 on pc/);
  const beats = err.filter((s) => s.includes(`compute: ${id} still running on pc`));
  assert.ok(beats.length >= 2, `heartbeats: ${beats.length}\n${err.join("")}`);
  // A heartbeat can precede the child's first output during a busy startup.
  assert.match(beats.join(""), /job CPU (\d+|\?)% RSS \d+\.\d\d GB \(process tree\), last output \d+s ago: start/);
  const ps = await run(["ps"]);
  assert.equal(ps.code, 0, ps.stderr);
  assert.doesNotMatch(ps.stdout, new RegExp(id), "a finished job is not listed as running");
});
