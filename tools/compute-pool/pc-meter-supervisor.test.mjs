// The PC meter's supervisor (pc-meter-supervisor.mjs): a meter that exits is logged with why and started again; the
// file Ops sizes workers from says the PC is unknown the moment the meter dies; and a meter started from an agent shell
// refuses to run, because that session's kill-on-close job takes it down when the session ends (2026-12-21 12:52:47Z).
import "./test-env.mjs";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { markPcDown, readFleetPc } from "./fleet-load.mjs";
import { buildDaemonCommand, buildSupervisorCommand, meterTaskScript, resolveNativeDaemonExe, superviseMeter, unsupervisedFromAgent } from "./pc-meter-supervisor.mjs";

/** A fake meter process: stdout/stderr emitters, exit(code, signal), kill(). */
function fakeChild(pid) {
  const c = new EventEmitter();
  c.pid = pid;
  c.stdout = new EventEmitter();
  c.stderr = new EventEmitter();
  c.killed = false;
  c.kill = () => ((c.killed = true), c.emit("exit", null, "SIGTERM"), true);
  return c;
}

/** A clock and timer queue the test drives by hand. */
function harness() {
  let t = 0;
  const timers = [];
  const children = [];
  const exits = [];
  const sup = superviseMeter({
    spawnChild: () => (children.push(fakeChild(100 + children.length)), children.at(-1)),
    onExit: (row) => exits.push(row),
    setTimer: (fn, ms) => (timers.push({ fn, ms }), timers.length),
    clearTimer: () => {},
    now: () => t,
  });
  return {
    sup, children, exits, timers,
    advance: (ms) => (t += ms),
    fire: () => timers.shift().fn(),
  };
}

test("a meter that exits is logged with its exit code and last output, and started again a second later", () => {
  const h = harness();
  assert.equal(h.children.length, 1, "starts the meter at once");
  h.advance(2 * 3600_000);
  h.children[0].stderr.emit("data", Buffer.from("file:///compute-daemon.mjs:300\nTypeError: boom\n"));
  h.children[0].emit("exit", 1, null);
  assert.equal(h.exits.length, 1);
  assert.equal(h.exits[0].pid, 100);
  assert.equal(h.exits[0].code, 1);
  assert.equal(h.exits[0].upS, 7200);
  assert.match(h.exits[0].tail, /TypeError: boom/);
  assert.equal(h.exits[0].nextInS, 1);
  assert.deepEqual(h.timers.map((x) => x.ms), [1000]);
  h.fire();
  assert.equal(h.children.length, 2, "a new meter after the delay");
});

test("a meter that keeps dying fast backs off, doubling to a 10-minute ceiling, and one healthy run resets the delay", () => {
  const h = harness();
  const delays = [];
  for (let i = 0; i < 12; i++) {
    h.advance(500);
    h.children.at(-1).emit("exit", 1, null);
    delays.push(h.timers[0].ms);
    h.fire();
  }
  assert.deepEqual(delays, [1000, 2000, 4000, 8000, 16000, 32000, 64000, 128000, 256000, 512000, 600000, 600000]);
  h.advance(5 * 60_000);
  h.children.at(-1).emit("exit", null, "SIGKILL");
  assert.equal(h.timers[0].ms, 1000, "a meter that ran a while is restarted at once again");
  assert.equal(h.exits.at(-1).signal, "SIGKILL");
});

test("stop() ends the meter and starts no new one", () => {
  const h = harness();
  h.sup.stop();
  assert.equal(h.children[0].killed, true);
  assert.equal(h.timers.length, 0);
});

test("the meter's death empties the PC part of fleet-load.json and says why, so a reader sees unknown, not the last reading", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "fleet-down-"));
  const file = path.join(dir, "fleet-load.json");
  const at = Date.parse("2026-12-21T12:52:47Z");
  writeFileSync(file, JSON.stringify({ at, pc: { cpuPct: 6, cores: 24, at }, runners: [{ name: "runner-a", state: "up" }], runnersAt: at }));
  assert.equal(readFleetPc(file, { now: at }).cpuPct, 6);
  markPcDown(file, { at: "2026-12-21T12:53:00.000Z", pid: 55124, code: 1, signal: null, why: "exit 1" });
  const f = JSON.parse(readFileSync(file, "utf8"));
  assert.equal(f.pc, null);
  assert.deepEqual(f.meterDown, { at: "2026-12-21T12:53:00.000Z", pid: 55124, code: 1, signal: null, why: "exit 1" });
  assert.equal(f.runners[0].name, "runner-a", "the runner rows stay, with their own age");
  assert.equal(readFleetPc(file, { now: at + 1000 }), null);
  markPcDown(path.join(dir, "missing", "fleet-load.json"), { at: "x" }); // never throws
});

test("a meter started from an agent shell refuses to run; one the supervisor started runs", () => {
  assert.match(unsupervisedFromAgent({ CC_BASH_WORK_JOB: "Local\\compute-work-1-2" }), /session/);
  assert.match(unsupervisedFromAgent({ CLAUDECODE: "1" }), /compute top start/);
  assert.equal(unsupervisedFromAgent({ CLAUDECODE: "1", COMPUTE_PC_METER_SUPERVISED: "4242" }), null);
  assert.equal(unsupervisedFromAgent({ CLAUDECODE: "1", COMPUTE_PC_METER_ANYWHERE: "1" }), null);
  assert.equal(unsupervisedFromAgent({}), null);
});

test("the scheduled task starts the supervisor at logon and re-checks every 10 minutes, one instance, Normal priority, no time limit", () => {
  const s = meterTaskScript({ name: "compute-pc-meter", conhost: "C:\\Windows\\System32\\conhost.exe", node: "C:\\node\\node.exe", script: "C:\\compute\\tools\\compute-pool\\pc-meter-supervisor.mjs" });
  assert.match(s, /-AtLogOn/);
  assert.match(s, /-RepetitionInterval \(New-TimeSpan -Minutes 10\)/);
  assert.match(s, /-MultipleInstances IgnoreNew/);
  assert.match(s, /-Priority 4\b/);
  assert.match(s, /-ExecutionTimeLimit \(\[TimeSpan\]::Zero\)/);
  assert.match(s, /--headless/);
  assert.match(s, /pc-meter-supervisor\.mjs/);
});

test("launcher prefers installed Blood compute-daemon binary and falls back to Node when absent or COMPUTE_DAEMON_RUNTIME=node", () => {
  const fakeHome = mkdtempSync(path.join(os.tmpdir(), "cd-home-"));
  try {
    assert.equal(resolveNativeDaemonExe({ USERPROFILE: fakeHome }, "win32"), null);
    assert.deepEqual(
      buildDaemonCommand({ env: { USERPROFILE: fakeHome }, platform: "win32", nodeExecPath: "C:\\node\\node.exe", scriptPath: "C:\\repo\\compute-daemon.mjs", probeExe: "C:\\repo\\pc-probe.exe" }),
      { runtime: "node", cmd: "C:\\node\\node.exe", args: ["C:\\repo\\compute-daemon.mjs"] },
    );

    const binDir = path.join(fakeHome, ".local", "bin");
    mkdirSync(binDir, { recursive: true });
    const winExe = path.join(binDir, "compute-daemon.exe");
    writeFileSync(winExe, "stub");
    assert.equal(resolveNativeDaemonExe({ USERPROFILE: fakeHome }, "win32"), winExe);
    assert.equal(resolveNativeDaemonExe({ USERPROFILE: fakeHome, COMPUTE_DAEMON_RUNTIME: "node" }, "win32"), null);
    assert.deepEqual(
      buildDaemonCommand({ env: { USERPROFILE: fakeHome }, platform: "win32", probeExe: "C:\\repo\\pc-probe.exe" }),
      { runtime: "blood", cmd: winExe, args: ["--probe-exe", "C:\\repo\\pc-probe.exe"] },
    );
    assert.deepEqual(
      buildDaemonCommand({ env: { USERPROFILE: fakeHome }, platform: "win32", probeExe: null }),
      { runtime: "blood", cmd: winExe, args: [] },
    );

    const linuxBin = path.join(binDir, "compute-daemon");
    writeFileSync(linuxBin, "stub");
    assert.equal(resolveNativeDaemonExe({ HOME: fakeHome }, "linux"), linuxBin);
    assert.deepEqual(
      buildDaemonCommand({ env: { HOME: fakeHome }, platform: "linux", probeExe: null }),
      { runtime: "blood", cmd: linuxBin, args: [] },
    );

    assert.deepEqual(
      buildSupervisorCommand({
        env: { USERPROFILE: fakeHome },
        platform: "win32",
        nodeExecPath: "C:\\node\\node.exe",
        supervisorScript: "C:\\repo\\pc-meter-supervisor.mjs",
        daemonScript: "C:\\repo\\compute-daemon.mjs",
        probeExe: "C:\\repo\\pc-probe.exe",
      }),
      { runtime: "blood", cmd: winExe, args: ["--supervise", "--probe-exe", "C:\\repo\\pc-probe.exe", "--node-script", "C:\\repo\\compute-daemon.mjs"] },
    );
    assert.deepEqual(
      buildSupervisorCommand({
        env: { USERPROFILE: fakeHome, COMPUTE_DAEMON_RUNTIME: "node" },
        platform: "win32",
        nodeExecPath: "C:\\node\\node.exe",
        supervisorScript: "C:\\repo\\pc-meter-supervisor.mjs",
        daemonScript: "C:\\repo\\compute-daemon.mjs",
        probeExe: "C:\\repo\\pc-probe.exe",
      }),
      { runtime: "node", cmd: "C:\\node\\node.exe", args: ["C:\\repo\\pc-meter-supervisor.mjs"] },
    );

    const nativeTask = meterTaskScript({
      name: "compute-pc-meter",
      conhost: "C:\\Windows\\System32\\conhost.exe",
      cmd: winExe,
      args: ["--supervise", "--probe-exe", "C:\\repo\\pc-probe.exe"],
    });
    assert.match(nativeTask, /--headless/);
    assert.match(nativeTask, /compute-daemon\.exe --supervise --probe-exe/);
    assert.doesNotMatch(nativeTask, /pc-meter-supervisor\.mjs/);
  } finally {
    rmSync(fakeHome, { recursive: true, force: true });
  }
});
