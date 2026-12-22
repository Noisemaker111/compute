// A compute run whose caller is gone stops, and a place that exists for one job ends itself once that job is over and
// its client is gone, however the client died (2026-12-13: an agent's TaskStop left `compute --need cpu:16g` and its GCP VM running).
import "./test-env.mjs";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, watch, writeFileSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { rmTree } from "./fixtures/settle.mjs";
import { formatWhy } from "./decisions.mjs";
import { gcpEndHost } from "./gcp.mjs";
import { QUIET_KINDS, buildCandidates, parseNeed, quietMissing } from "./place.mjs";
import { premise } from "../premise.mjs";
// What each gated test needs from the machine (premise.mjs): where it does not hold, the test is reported not run.
// A job outlives its connection only where flock is (every Linux place; Git Bash has none).
const on_bash_cmd_flock = premise("bash,cmd:flock", import.meta.url);
const on_os_windows = premise("os=windows", import.meta.url);

const HERE = import.meta.dirname;
const gitBash = process.platform === "win32" ? path.join(process.env.ProgramFiles || "C:\\Program Files", "Git", "bin", "bash.exe") : "bash";
const sh = (p) => (process.platform === "win32" ? p.replace(/\\/g, "/") : p);

/** Resolves once `file` exists (fs.watch on its folder: the event, not a poll). */
function fileAppears(file) {
  return new Promise((resolve) => {
    const w = watch(path.dirname(file), () => existsSync(file) && (w.close(), resolve()));
    if (existsSync(file)) (w.close(), resolve());
  });
}

/** Resolves with the first stdout line of `child` matching `re`. */
function lineFrom(stream, re) {
  return new Promise((resolve) => {
    let buf = "";
    stream.on("data", (c) => {
      buf += c;
      const hit = buf.split("\n").find((l) => re.test(l));
      if (hit) resolve(hit);
    });
  });
}

const alive = (pid) => {
  try {
    execFileSync(gitBash, ["-c", `kill -0 ${pid}`], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
};

// Test timeouts in this file are hang backstops only: every wait inside ends on an event (exit, line, port, file), and pass/fail comes from those events, never from the clock.
// 2026-12-14 (S2): a job outlives its connection so a dropped ssh loses nothing (the caller reconnects and collects).
// The guardrail kept from 2026-12-13: a place that exists only for the job never waits for a caller that is gone; it
// ends itself once the job is over, with no collect attached. (Before, the command was killed at once instead.)
on_bash_cmd_flock.gate(test)("a client killed with no handler running: its remote command runs to its end, then the place runs its end (a GCP VM powers off)", { timeout: 60000 }, async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "compute-orphan-"));
  try {
    const client = spawn(process.execPath, [path.join(HERE, "fixtures", "orphan-client.mjs"), gitBash, sh(dir)], { stdio: ["ignore", "pipe", "inherit"] });
    await lineFrom(client.stdout, /^started$/);
    const jobPid = readFileSync(path.join(dir, "job.pid"), "utf8").trim();
    assert.ok(alive(jobPid), "the job runs while its client does");
    const ended = fileAppears(path.join(dir, "ended"));
    // SIGKILL: no handler of the client's runs. Its end of the connection just closes.
    client.kill("SIGKILL");
    await new Promise((r) => client.once("exit", r));
    assert.ok(alive(jobPid), "the job runs on after its client is gone");
    assert.equal(existsSync(path.join(dir, "ended")), false, "the place stays while its job runs");
    writeFileSync(path.join(dir, "go"), "go\n");
    await ended;
    assert.equal(readFileSync(path.join(dir, "finished"), "utf8").trim(), "finished", "the job ran to its end");
    assert.equal(readFileSync(path.join(dir, "ended"), "utf8").trim(), "ended", "then the place ran its endHost, no collect being attached");
    assert.equal(alive(jobPid), false);
  } finally {
    // The killed client's bash still runs its own cleanup of `${dir}/jobs` after writing "ended", and nothing here
    // can wait on that orphan's exit; Windows refuses the delete until it lets go (EPERM). rmSync's own retry is for that.
    rmTree(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  }
});

test("a GCP VM only powers off if its own metadata server names it, and only a pool VM name is accepted", () => {
  const cmd = gcpEndHost("pool-1a2b3c");
  assert.match(cmd, /computeMetadata\/v1\/instance\/name\)" = pool-1a2b3c \] && sudo -n systemctl poweroff --force --force$/);
  assert.throws(() => gcpEndHost("t3; reboot"), /not a pool VM name/);
});

on_os_windows.gate(test)("compute stops when the process that started it is killed with no signal, or when an MSYS ancestor the shim named is", { timeout: 60000 }, async () => {
  for (const viaShim of [false, true]) {
    const server = net.createServer();
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    const conn = new Promise((r) => server.once("connection", r));
    // viaShim: the ancestor that dies is not on the Windows parent chain at all, only in COMPUTE_CALLER_WINPIDS, as
    // Git Bash's fork leaves it (the shim reads it from /proc/<pid>/winpid).
    const anchor = viaShim ? spawn(process.execPath, ["-e", "process.stdin.resume()"], { stdio: ["pipe", "ignore", "ignore"] }) : null;
    const env = { ...process.env, ...(anchor && { COMPUTE_CALLER_WINPIDS: ` ${anchor.pid}` }) };
    const parent = spawn(process.execPath, [path.join(HERE, "fixtures", "caller-parent.mjs"), path.join(HERE, "fixtures", "caller-leaf.mjs"), String(server.address().port)], { stdio: "ignore", env });
    const sock = await conn;
    sock.on("error", () => {});
    const ready = await lineFrom(sock, /^ready /);
    const victim = anchor ?? parent;
    assert.ok(JSON.parse(ready.slice(6)).pids.includes(victim.pid), ready);
    const gone = lineFrom(sock, /^gone /);
    victim.kill("SIGKILL");
    const g = JSON.parse((await gone).slice(5));
    assert.equal(g.pid, victim.pid, `${viaShim ? "the shim-named ancestor" : "the parent"} is the one reported gone`);
    if (anchor) parent.kill("SIGKILL");
    server.close();
  }
});

test("--need quiet only takes a machine to itself; with no route to one it fails naming what is missing, never the shared box", () => {
  assert.equal(parseNeed("cpu:16g,quiet").quiet, true);
  const vps = { reachable: true, cores: 8, ramAvailGb: 40, diskFreeGb: 200, cpuPct: 5, load1: 0.5 };
  // The VPS itself, with no gcloud, Boat or Colab CLI on it (2026-12-14: a timed benchmark ran on the shared box).
  const onBox = { onVps: true, vps, boat: { available: false }, colab: { available: false }, gcp: { available: false, error: "gcloud not installed on this machine" }, fleetNodes: [], vpsNode: { id: "game-host" } };
  const loud = buildCandidates(parseNeed("cpu:16g"), onBox);
  assert.equal(loud.candidates[0]?.place, "vps", "without quiet the box still takes it");
  const quiet = buildCandidates(parseNeed("cpu:16g,quiet"), onBox);
  assert.deepEqual(quiet.candidates, []);
  assert.deepEqual(quiet.queueTargets, [], "nor does the FleetHub queue send it to a shared machine");
  assert.ok(quiet.notes.some((n) => /^vps: shared with other work/.test(n)), quiet.notes.join("\n"));
  assert.match(quietMissing(parseNeed("cpu:16g,quiet"), quiet.notes), /no route from here to a machine of its own \(.*gcp: Google Cloud compute is permanently disabled in code/);
  // With Boat reachable, a quiet job lands on a VM of its own (never GCP while disabled in code).
  const fromPc = buildCandidates(parseNeed("cpu:8g,quiet"), {
    vps,
    gcp: { available: true },
    colab: { available: false },
    boat: { available: true, billing: { planEnd: "2030-06-01T14:30:00Z", planHoursLeft: 100, walletUsd: 0, keepGoing: false, nextStartUsd: 0, canStart: true, types: { small: true, default: true, large: true } } },
  });
  assert.ok(fromPc.candidates.length && fromPc.candidates.every((c) => QUIET_KINDS.has(c.kind) && c.kind !== "gcp"), JSON.stringify(fromPc.candidates.map((c) => c.place)));
  // `compute why` says it both ways: a quiet job ran alone, and a job on a shared box names the word for timing.
  const why = (d) => formatWhy({ id: "cj-1", ts: "t", cmd: "bench", hist: { n: 0, sig: "bench" }, ms: 1000, exit: 0, ...d }).join("\n");
  assert.match(why({ need: "cpu:16g,quiet", chosen: "gcp:pool-1 (e2-highmem-4)" }), /need quiet: only a machine the job has to itself/);
  assert.match(why({ need: "cpu:16g", chosen: "vps" }), /shared with other work, so its timings are not comparable; `--need quiet`/);
  assert.doesNotMatch(why({ need: "cpu", chosen: "gcp:pool-2 (e2-standard-2)" }), /shared with other work/);
});
