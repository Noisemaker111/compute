// The PC meter: `pc-probe cpu` answers folded into per-minute process-family buckets with an agent split (pc-top.mjs).
// The fold is checked on answers in the probe's own line format; the probe itself is checked on this real PC (Windows).
import "./test-env.mjs";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import test from "node:test";
import { familyOf, formatPcHour, PC_PROBE, PcMeter, pcHourReport, probeCopy } from "./pc-top.mjs";
import { topCommand } from "./top.mjs";
import { premise } from "../premise.mjs";

const S = 1e7; // one CPU-second in the probe's 100 ns units
// sys = [idle, kernel (includes idle), user] summed over all CPUs.
const frame = (t, busyS, idleS, up = [], gone = []) => ({ t, sys: [idleS * S, (idleS + busyS / 2) * S, (busyS / 2) * S], up, gone });

test("Antigravity's compiler is agent work while the T3 desktop stays separate", () => {
  const m = new PcMeter({ cores: 4, minuteTicks: 1 });
  m.apply(frame(0, 0, 0, [
    [1, 0, "T3 Code (Nightly).exe", 1, 0, 0],
    [2, 1, "agy.exe", 2, 0, 0],
    [3, 2, "pwsh.exe", 3, 0, 0],
    [4, 3, "cargo.exe", 4, 0, 0],
  ]));
  m.apply(frame(1000, 3, 1, [
    [1, 0, "T3 Code (Nightly).exe", 1, S, 0],
    [5, 4, "rustc.exe", 5, 2 * S, 0],
  ]));
  assert.equal(m.ring[0].agentS, 2);
  assert.equal(m.ring[0].otherS, 1);
});

test("the first answer is the baseline; later ones split CPU by family and agent tree, and a minute closes into the ring", () => {
  const m = new PcMeter({ cores: 4, minuteTicks: 2, buckets: 3 });
  // claude.exe (agent root) -> bash.exe -> cargo.exe; explorer.exe -> chrome.exe is the owner's.
  assert.equal(m.apply(frame(0, 100, 1000, [
    [10, 4, "claude.exe", 1000, 5 * S, 300e6], [11, 10, "bash.exe", 2000, 0, 5e6], [12, 11, "cargo.exe", 3000, 1 * S, 50e6],
    [20, 4, "explorer.exe", 500, 9 * S, 100e6], [21, 20, "chrome.exe", 600, 30 * S, 900e6],
  ])), null, "baseline counts nothing, so lifetime CPU of old processes is never billed to the first minute");
  // 1 s later: cargo burned 1.5 s, chrome 0.5 s, and a rustc born under cargo already burned 0.8 s (its whole life counts).
  m.apply(frame(1000, 103, 1001, [[12, 11, "cargo.exe", 3000, 2.5 * S, 60e6], [21, 20, "chrome.exe", 600, 30.5 * S, 900e6], [30, 12, "rustc.exe", 1500_000, 0.8 * S, 400e6]]));
  assert.equal(m.ring.length, 0);
  // Tick 2 closes the minute: rustc exited (gone) after burning more we never saw; chrome's pid 21 now names a newer process.
  m.apply(frame(2000, 106, 1002, [[21, 20, "chrome.exe", 1_900_000, 0.2 * S, 100e6], [12, 11, "cargo.exe", 3000, 3 * S, 60e6]], [30]));
  assert.equal(m.ring.length, 1);
  const b = m.ring[0];
  assert.equal(b.busyS, 6);
  assert.deepEqual(b.fam.cargo, [2, 0, 60e6]);
  assert.deepEqual(b.fam.rustc, [0.8, 0, 400e6], "a child of an agent's cargo is agent work, peak RAM from its live tick");
  assert.deepEqual(b.fam.chrome, [0, 0.7, 900e6], "0.5 s from the old chrome + 0.2 s, the whole life of the new process on a reused pid");
  assert.equal(b.agentS, 2.8);
  assert.equal(b.otherS, 0.7);
  assert.equal(b.unseenS, 2.5, "the kernel's total minus what was seen: short-lived processes and last slices");
  assert.equal(m.procs.has(30), false);
  // The ring keeps only the newest `buckets` minutes.
  for (let i = 3; i < 12; i++) m.apply(frame(i * 1000, 106 + i, 1002 + i));
  assert.equal(m.ring.length, 3);
});

test("a child keeps its agent label after its agent parent exits, and a reused parent pid does not adopt older children", () => {
  const m = new PcMeter({ cores: 2, minuteTicks: 100 });
  m.apply(frame(0, 0, 0, [[10, 4, "codex.exe", 100, 0, 0], [50, 4, "svchost.exe", 100, 0, 0]]));
  m.apply(frame(1000, 1, 1, [[11, 10, "node.exe", 200, 0.1 * S, 0]]));
  m.apply(frame(2000, 2, 2, [[11, 10, "node.exe", 200, 0.5 * S, 0]], [10])); // codex exits, node lives on
  assert.equal(m.procs.get(11).agent, true);
  // pid 60's parent id 50 is svchost, made before it: not agent. pid 61 names parent 10, which is gone: decided by its own name.
  m.apply(frame(3000, 3, 3, [[60, 50, "conhost.exe", 300, 0, 0], [61, 10, "git.exe", 300, 0, 0]]));
  assert.equal(m.procs.get(60).agent, false);
  assert.equal(m.procs.get(61).agent, false);
  // A pid reused by a process newer than its child is not the child's parent.
  m.apply(frame(4000, 4, 4, [[70, 4, "claude.exe", 900, 0, 0], [71, 70, "bash.exe", 400, 0, 0]]));
  assert.equal(m.procs.get(71).agent, false);
  assert.equal(familyOf("RUSTC.EXE"), "rustc");
});

test("the hour report averages the minutes, ranks families, and the text names totals, the agent split and the families", () => {
  const hist = {
    kind: "win", cores: 16,
    ring: [
      { t0: 0, t1: 60_000, secs: 60, busyS: 240, agentS: 180, otherS: 50, unseenS: 10, fam: { rustc: [150, 0, 2e9], chrome: [0, 40, 3e9], node: [30, 10, 1e9] } },
      { t0: 60_000, t1: 120_000, secs: 60, busyS: 120, agentS: 0, otherS: 115, unseenS: 5, fam: { chrome: [0, 115, 3.5e9] } },
    ],
    open: null,
  };
  const r = pcHourReport(hist);
  assert.equal(r.busyCores, 3);
  assert.equal(r.agentCores, 1.5);
  assert.deepEqual(r.families.map((f) => f.name), ["chrome", "rustc", "node", "(unseen short-lived)"]);
  assert.equal(r.families[0].peakWs, 3.5e9);
  assert.equal(Math.round(r.peakMinutePct), 25);
  const text = formatPcHour(r);
  assert.match(text, /^pc: last 2 min, CPU 19% of 16 logical cores on average \(3\.0 cores busy\), busiest minute 25%/);
  assert.match(text, /agent work 1\.5 cores \(9%\), everything else 1\.4 cores \(9%\)/);
  assert.match(text, /\n {2}rustc\s+1\.3\s+8%\s+100%\s+1\.9\n/);
  assert.equal(pcHourReport({ cores: 4, ring: [], open: null }), null);
});

test("`compute top` on Windows reads the PC meter and says how to start it when it is not running", async () => {
  const errs = [];
  const orig = console.error;
  console.error = (s) => errs.push(String(s));
  const prev = process.env.COMPUTE_PC_DAEMON_PORT;
  process.env.COMPUTE_PC_DAEMON_PORT = "1"; // nothing listens on port 1
  try {
    const code = await topCommand([], { isLinuxBox: false, sshHost: "never", spawnSsh: () => assert.fail("the PC view never goes to ssh"), platform: "win32" });
    assert.equal(code, 3);
    assert.match(errs.join("\n"), /PC meter is not running.*compute top start/);
  } finally {
    console.error = orig;
    if (prev == null) delete process.env.COMPUTE_PC_DAEMON_PORT;
    else process.env.COMPUTE_PC_DAEMON_PORT = prev;
  }
});

premise("os=windows", import.meta.url).gate(test)("pc-probe cpu on this PC: its own row has the right parent, and a real CPU burn under an agent root lands in that family", async () => {
  const probe = spawn(probeCopy(), ["cpu"], { stdio: ["pipe", "pipe", "ignore"], windowsHide: true });
  const lines = [];
  let buf = "";
  let want = null;
  probe.stdout.setEncoding("utf8");
  probe.stdout.on("data", (c) => {
    buf += c;
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      lines.push(JSON.parse(buf.slice(0, i)));
      buf = buf.slice(i + 1);
      want?.();
    }
  });
  const ask = () => new Promise((resolve) => ((want = () => ((want = null), resolve(lines.at(-1)))), probe.stdin.write("s\n")));
  try {
    const m = new PcMeter({ minuteTicks: 1000, agentRoots: new Set([`${process.execPath.split(/[\\/]/).pop().toLowerCase()}`]) });
    const first = await ask();
    m.apply(first);
    const me = first.up.find((r) => r[0] === process.pid);
    assert.ok(me, "this test's own process is in the first answer");
    assert.equal(me[1], process.ppid);
    assert.match(me[2], /^(node|bun)(\.exe)?$/i);
    assert.ok(Math.abs(me[3] - (Date.now() - performance.now())) < 5000, "created time is this process's start");
    // A child of this process (an "agent" here: node is the root) burns ~400 ms of CPU and exits; the next tick sees it.
    // Events, not a guessed sleep: the child says when it has burned 400 ms of its own CPU (a 900 ms wait on a 1.5 s
    // wall-clock spin got too little CPU on a loaded PC), is sampled while alive, then let go by closing its stdin.
    const burn = "const t=process.cpuUsage();for(;;){for(let i=0;i<1e6;i++);if(process.cpuUsage(t).user>=400000)break}console.log('burned');process.stdin.resume();process.stdin.on('end',()=>process.exit(0))";
    const child = spawn(process.execPath, ["-e", burn], { stdio: ["pipe", "pipe", "ignore"] });
    await new Promise((r) => child.stdout.once("data", r));
    m.apply(await ask());
    child.stdin.end();
    await new Promise((r) => child.on("exit", r));
    const b = m.open;
    const fam = b.fam[familyOf(me[2])];
    assert.ok(fam && fam[0] > 0.2, `agent CPU for ${familyOf(me[2])}: ${JSON.stringify(fam)}`);
    assert.ok(b.busyS >= fam[0] - 0.05, "the kernel's busy total covers what the families saw");
  } finally {
    probe.stdin.end();
  }
});

test("the saturation check fails on the real 2026-12-21 01:35-01:48 minutes, and only when remote cores sat idle", async () => {
  const { saturationVerdict } = await import("./pc-top.mjs");
  // [UTC minute, PC CPU %, agent work %] from the PC meter while six workers started gates at once.
  const real = [["01:35", 71, 16], ["01:36", 91, 32], ["01:37", 92, 32], ["01:38", 100, 47], ["01:39", 100, 44], ["01:40", 83, 27], ["01:41", 92, 38], ["01:42", 88, 27], ["01:43", 74, 16], ["01:44", 87, 32], ["01:45", 78, 26], ["01:46", 85, 26], ["01:47", 72, 17], ["01:48", 61, 2]];
  const r = { minutes: real.map(([t, pct, agentPct]) => ({ t: Date.parse(`2026-12-21T${t}:00Z`), pct, agentPct })) };
  const fail = saturationVerdict(r, { remoteIdleCores: 15.8, ceilingPct: 35 });
  assert.equal(fail.ok, false);
  assert.deepEqual(fail.bad.map((m) => new Date(m.t).toISOString().slice(11, 16)), ["01:38", "01:39", "01:41"]);
  // Nowhere else to go: not a placement failure.
  assert.equal(saturationVerdict(r, { remoteIdleCores: 2, ceilingPct: 35 }).ok, true);
  // A busy PC whose agent work stayed under the ceiling (a game, Defender): not one either.
  const capped = { minutes: r.minutes.map((m) => ({ ...m, agentPct: Math.min(m.agentPct, 35) })) };
  assert.equal(saturationVerdict(capped, { remoteIdleCores: 15.8, ceilingPct: 35 }).ok, true);
  assert.equal(saturationVerdict({ minutes: [] }, { remoteIdleCores: 15.8, ceilingPct: 35 }), null);
});

test("PcMeter tracks per-family I/O bytes and the check fails on old ettin-serve (1,259 GB/d read) and passes on today's (33 GB/d)", async () => {
  const { saturationVerdict } = await import("./pc-top.mjs");
  const GiB = 1024 ** 3;
  const bytesForGBd = (gbd, secs) => Math.round((gbd * GiB * secs) / 86400);

  // Old ettin-serve numbers (2026-12-21 baseline before fix): 1,259.3 GB/day reads over 60 s.
  const oldMeter = new PcMeter({ cores: 24, minuteTicks: 1 });
  oldMeter.apply(frame(0, 0, 0, [[42, 4, "ettin-serve.exe", 100, 0, 1e8, 0, 0]]));
  oldMeter.apply(frame(60_000, 8.5, 1431.5, [[42, 4, "ettin-serve.exe", 100, 8.5 * S, 1e8, bytesForGBd(1259.3, 60), bytesForGBd(0.1, 60)]]));
  const oldReport = pcHourReport(oldMeter.history());
  const oldVerdict = saturationVerdict(oldReport, { remoteIdleCores: 0, ceilingPct: 35 });
  assert.equal(oldVerdict.ok, false, "must fail even when PC CPU is low and remote idle cores are 0");
  assert.equal(oldVerdict.ioBad.length, 1);
  assert.equal(oldVerdict.ioBad[0].name, "ettin-serve");
  assert.equal(oldVerdict.ioBad[0].kind, "read");
  assert.match(oldVerdict.lines.join("\n"), /helper I\/O culprit: ettin-serve read 1259\.\d GB\/day \(limit 100 GB\/day\)/);

  // Today's ettin-serve numbers (post-upgrade live measurement): 33.2 GB/day reads over 60 s.
  const newMeter = new PcMeter({ cores: 24, minuteTicks: 1 });
  newMeter.apply(frame(0, 0, 0, [[42, 4, "ettin-serve.exe", 100, 0, 1e8, 0, 0]]));
  newMeter.apply(frame(60_000, 2.5, 1437.5, [[42, 4, "ettin-serve.exe", 100, 2.5 * S, 1e8, bytesForGBd(33.2, 60), 0]]));
  const newReport = pcHourReport(newMeter.history());
  const newVerdict = saturationVerdict(newReport, { remoteIdleCores: 0, ceilingPct: 35 });
  assert.equal(newVerdict.ok, true);
  assert.equal(newVerdict.ioBad.length, 0);
});
