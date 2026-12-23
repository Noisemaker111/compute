// Proof for the game-host guard: kernel counters, live game detection and durable systemd units.
import "./test-env.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { cpuPctBetween, cpuStatusBetween, DOOR_BIN_DEST, DOOR_BUN_EXEC, doorStatus, findAbandonedZombies, installDoorBinary, ioDelegated, parseCgroupLimits, parseGameServices, parsePsi, poolSliceIsSet, poolSystemdArgs, readCgroupStatus, readCpuTicks, readPsi, renderGuardUnits, resolveDoorBinary, slicePath } from "./vps-guard.mjs";

test("aggregate /proc/stat CPU delta excludes guest double-counting and includes I/O wait in idle", () => {
  const before = readCpuTicks("cpu 100 10 30 100 20 1 2 3 10 4\ncpu0 1 2 3 4");
  const after = readCpuTicks("cpu 150 20 40 120 30 1 2 3 50 15");
  assert.deepEqual(before, { total: 266, idle: 120 });
  assert.equal(cpuPctBetween(before, after), 70);
  assert.equal(cpuPctBetween(after, after), null);
  assert.equal(cpuPctBetween(after, before), null);
  assert.equal(readCpuTicks("cpu0 1 0 1 0"), null);
  const sample = { host: before, ms: 100, poolUsec: 2_000_000 };
  assert.deepEqual(cpuStatusBetween(sample, { host: after, ms: 200, poolUsec: 2_400_000 }, 8), { cpuPct: 70, poolCpuPct: 50 });
  assert.equal(cpuStatusBetween(sample, { host: after, ms: 200, poolUsec: 100_000 }, 8).poolCpuPct, null);
});

test("systemd service rows distinguish running ASE instances and ASA server services", () => {
  assert.deepEqual(parseGameServices([
    "ark-map@island.service loaded active running The Island",
    "ark-map@center.service loaded active running The Center",
    "asa-wave9-server.service loaded active running ASA",
    "asa-archive.service loaded active running Backup",
  ].join("\n")), { arkMapsRunning: 2, asaServersRunning: 1, gameServersRunning: 3 });
  assert.deepEqual(parseGameServices(""), { arkMapsRunning: 0, asaServersRunning: 0, gameServersRunning: 0 });
});

test("kernel readings report pressure, idle mode and aggregate limits from game-host cgroup paths", (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), "compute-cgroup-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const user = path.join(root, "user.slice", "user-993.slice");
  const manager = path.join(user, "user@993.service");
  const pool = path.join(manager, "compute.slice", "compute-pool.slice");
  const pressureRoot = path.join(root, "pressure");
  mkdirSync(pool, { recursive: true });
  mkdirSync(pressureRoot);
  const some = (avg10) => `some avg10=${avg10} avg60=1.08 avg300=0.41 total=18072301`;
  const full = "full avg10=0.19 avg60=0.43 avg300=0.11 total=143009";
  writeFileSync(path.join(pressureRoot, "cpu"), `${some("15.24")}\n${full}\n`);
  writeFileSync(path.join(pressureRoot, "memory"), `${some("0.00")}\n${full}\n`);
  writeFileSync(path.join(pressureRoot, "io"), `${some("20.17")}\n${full}\n`);
  writeFileSync(path.join(user, "cpu.max"), "350000 100000\n");
  writeFileSync(path.join(user, "memory.max"), "max\n");
  writeFileSync(path.join(pool, "cpu.max"), "800000 100000\n");
  writeFileSync(path.join(pool, "memory.max"), "12884901888\n");
  writeFileSync(path.join(pool, "cpu.idle"), "1\n");
  writeFileSync(path.join(pool, "memory.stat"), "anon 4294967296\nfile 10737418240\nshmem 1073741824\n");
  assert.deepEqual(readCgroupStatus({ root, uid: 993, pressureRoot }), {
    cgroupQuotaCores: 3.5, cgroupMemMaxGb: 12,
    cgroupLimits: { user: { cores: 3.5, ramGb: null }, pool: { cores: 8, ramGb: 12 } },
    poolCpuIdle: true, poolRamUsedGb: 5,
    psi: { cpu10: 15.24, mem10: 0, io10: 20.17 }, psiSource: "host",
  });
  assert.equal(ioDelegated(993, root), false);
  writeFileSync(path.join(manager, "cgroup.subtree_control"), "cpu io memory pids\n");
  assert.equal(ioDelegated(993, root), true);
  writeFileSync(path.join(pool, "cpu.idle"), "0\n");
  assert.equal(readCgroupStatus({ root, uid: 993, pressureRoot }).poolCpuIdle, false);
  assert.equal(readCgroupStatus({ root, uid: 994, pressureRoot }).cgroupQuotaCores, null);
  assert.deepEqual(parseCgroupLimits("max 100000", "max"), { cores: null, ramGb: null });
  assert.deepEqual(parseCgroupLimits("400000 0", "0"), { cores: null, ramGb: 0 });
  assert.equal(parsePsi(full), null);
  assert.equal(parsePsi(some("malformed")), null);
  assert.equal(parsePsi(""), null);
});

test("system.slice pressure takes precedence and falls back per resource when unavailable", (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), "compute-psi-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const system = path.join(root, "system.slice");
  const host = path.join(root, "proc-pressure");
  mkdirSync(system);
  mkdirSync(host);
  const psi = (avg10) => `some avg10=${avg10} avg60=0.00 avg300=0.00 total=100\n`;
  for (const [name, value] of Object.entries({ cpu: 67.63, memory: 8.2, io: 25.17 }))
    writeFileSync(path.join(host, name), psi(value));
  writeFileSync(path.join(system, "cpu.pressure"), psi(2.42));
  writeFileSync(path.join(system, "memory.pressure"), psi(0));
  assert.deepEqual(readPsi(root, host), { psi: { cpu10: 2.42, mem10: 0, io10: 25.17 }, psiSource: "mixed" });
  writeFileSync(path.join(system, "io.pressure"), psi(0));
  assert.deepEqual(readPsi(root, host), { psi: { cpu10: 2.42, mem10: 0, io10: 0 }, psiSource: "system.slice" });
});

test("durable units enforce the 70% CPU / 75% MemoryHigh / 80% MemoryMax / no-swap / IOWeight=50 ceiling with protected game weights", () => {
  const args = { uid: 993, io: true, cores: 8 };
  const units = renderGuardUnits(args);
  assert.deepEqual(Object.keys(units), [
    "/etc/systemd/system/user-993.slice.d/50-compute-guard.conf", "/etc/systemd/user/compute-pool.slice", "/etc/systemd/user/compute.slice",
    "/etc/systemd/system/ssh.service.d/50-compute-guard.conf", "/etc/systemd/system/system-ark\\x2dmap.slice.d/50-compute-guard.conf",
    "/etc/systemd/system/compute.slice", "/etc/systemd/system/compute-pool.slice",
    "/etc/systemd/system/compute-builds.service", "/etc/systemd/system/compute-door.service",
  ]);
  assert.equal(units["/etc/systemd/system/user-993.slice.d/50-compute-guard.conf"], "[Slice]\nCPUWeight=20\nIOWeight=20\n");
  assert.equal(units["/etc/systemd/user/compute-pool.slice"], "[Unit]\nDescription=Compute pool jobs\n\n[Slice]\nCPUWeight=idle\nCPUQuota=560%\nMemoryHigh=75%\nMemoryMax=80%\nMemorySwapMax=0\nIOWeight=50\n");
  assert.equal(units["/etc/systemd/system/ssh.service.d/50-compute-guard.conf"], "[Service]\nCPUWeight=10000\nIOWeight=10000\nMemoryMin=256M\n");
  assert.equal(units["/etc/systemd/system/system-ark\\x2dmap.slice.d/50-compute-guard.conf"], "[Slice]\nCPUWeight=10000\nIOWeight=10000\n");
  assert.throws(() => renderGuardUnits({ ...args, uid: 0 }), /non-root T3 UID/);
  assert.equal(renderGuardUnits({ uid: 993, cores: 8 })["/etc/systemd/user/compute-pool.slice"], "[Unit]\nDescription=Compute pool jobs\n\n[Slice]\nCPUWeight=idle\nCPUQuota=560%\nMemoryHigh=75%\nMemoryMax=80%\nMemorySwapMax=0\n");
});

test("the build door's pool is idle at the cgroup root, and its holder is the delegated subtree the door writes into", () => {
  const units = renderGuardUnits({ uid: 993, cores: 8 });
  // compute.slice is a child of the root: idle there ranks builds below system.slice and user.slice as a whole.
  assert.equal(slicePath("compute-pool.slice").split("/")[0], "compute.slice");
  assert.match(units["/etc/systemd/system/compute.slice"], /^CPUWeight=idle$/m);
  assert.match(units["/etc/systemd/system/compute.slice"], /^CPUQuota=560%$/m);
  assert.match(units["/etc/systemd/system/compute.slice"], /^MemoryHigh=75%$/m);
  assert.match(units["/etc/systemd/system/compute.slice"], /^MemoryMax=80%$/m);
  assert.match(units["/etc/systemd/system/compute.slice"], /^MemorySwapMax=0$/m);
  assert.match(units["/etc/systemd/system/compute.slice"], /^IOWeight=50$/m);
  assert.match(units["/etc/systemd/user/compute.slice"], /^CPUWeight=idle$/m);
  const holder = units["/etc/systemd/system/compute-builds.service"];
  for (const line of ["Slice=compute-pool.slice", "Delegate=yes", "DelegateSubgroup=holder"]) assert.match(holder, new RegExp("^" + line + "$", "m"));
  const door = units["/etc/systemd/system/compute-door.service"];
  assert.match(door, /^ExecStart=\/usr\/local\/bin\/compute-door$/m);
  assert.doesNotMatch(door, /^Slice=/m); // the door itself stays in system.slice at normal weight
  const fallbackDoor = renderGuardUnits({ uid: 993, cores: 8, doorExecStart: DOOR_BUN_EXEC })["/etc/systemd/system/compute-door.service"];
  assert.match(fallbackDoor, /^ExecStart=\/usr\/local\/bin\/bun \/usr\/local\/lib\/compute\/door\.ts$/m);
  assert.deepEqual(doorStatus({ active: "active\n", mirrors: JSON.stringify({ "t3-x-1a2b": { origin: "/user.slice/x", moved: 3, since: 1 } }) }),
    { door: "active", pools: [{ name: "t3-x-1a2b", origin: "/user.slice/x", moved: 3 }] });
  assert.deepEqual(doorStatus({ mirrors: "garbage" }), { door: "unknown", pools: [] });
});

test("resolveDoorBinary prefers Blood binary (env > staged > installed) and falls back to Bun when absent or unhealthy", () => {
  const home = "/srv/t3";
  const staged = path.join(home, ".cache", "blood-bins", "compute-door");
  const envBin = "/opt/custom/compute-door";
  assert.deepEqual(
    resolveDoorBinary({ home, env: { COMPUTE_DOOR_BIN: envBin }, probe: (p) => p === envBin || p === staged }),
    { kind: "blood", src: envBin, dest: DOOR_BIN_DEST, execStart: DOOR_BIN_DEST },
  );
  assert.deepEqual(
    resolveDoorBinary({ home, env: {}, probe: (p) => p === staged || p === DOOR_BIN_DEST }),
    { kind: "blood", src: staged, dest: DOOR_BIN_DEST, execStart: DOOR_BIN_DEST },
  );
  assert.deepEqual(
    resolveDoorBinary({ home, env: {}, probe: (p) => p === DOOR_BIN_DEST }),
    { kind: "blood", src: DOOR_BIN_DEST, dest: DOOR_BIN_DEST, execStart: DOOR_BIN_DEST },
  );
  const fallback = resolveDoorBinary({ home, env: {}, probe: () => false });
  assert.equal(fallback.kind, "bun");
  assert.equal(fallback.execStart, DOOR_BUN_EXEC);
});

test("installDoorBinary writes atomically without leaving temp files behind", (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "compute-door-install-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const src = path.join(dir, "staged-door");
  const dest = path.join(dir, "bin", "compute-door");
  writeFileSync(src, "ELF-mock-blood-binary-v1");
  installDoorBinary(src, dest);
  assert.equal(readFileSync(dest, "utf8"), "ELF-mock-blood-binary-v1");
  writeFileSync(src, "ELF-mock-blood-binary-v2");
  installDoorBinary(src, dest);
  assert.equal(readFileSync(dest, "utf8"), "ELF-mock-blood-binary-v2");
  assert.deepEqual(readdirSync(path.dirname(dest)), ["compute-door"]);
});

test("compute exposes the VPS guard subcommand and validates flags before probing", () => {
  const cli = path.resolve(import.meta.dirname, "../compute.mjs");
  const help = execFileSync(process.execPath, [cli, "vps-guard", "--help"], { encoding: "utf8" });
  assert.equal(help.trim(), "Usage: compute vps-guard [--status | --dry-run | --apply]");
  assert.throws(() => execFileSync(process.execPath, [cli, "vps-guard", "--apply", "--dry-run"], { stdio: "pipe" }),
    (err) => err.status === 2 && String(err.stderr).includes(help.trim()));
});

test("slice unit names map to systemd's nested cgroup dirs", () => {
  assert.equal(slicePath("app.slice"), "app.slice");
  assert.equal(slicePath("compute-pool.slice"), "compute.slice/compute-pool.slice");
  assert.equal(slicePath("a-b-c.slice"), "a.slice/a-b.slice/a-b-c.slice");
});

test("the pool slice is set only when its live cgroup files differ from what poolSystemdArgs would write", () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "slice-set-"));
  const dir = path.join(root, "user.slice", "user-1000.slice", "user@1000.service", "compute.slice", "compute-pool.slice");
  const at = { root, uid: 1000 };
  const base = { cores: null, ramGb: null, slice: "compute-pool.slice", cpuWeight: "idle", ioWeight: 10 };
  // What systemd writes for poolSystemdArgs(limits): CPUQuota -> cpu.max, CPUWeight=idle -> cpu.idle, MemoryMax -> memory.max.
  const kernel = (limits, io) => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, "cpu.max"), limits.cores == null ? "max 100000\n" : `${limits.cores * 100000} 100000\n`);
    writeFileSync(path.join(dir, "cpu.idle"), limits.cpuWeight === "idle" ? "1\n" : "0\n");
    writeFileSync(path.join(dir, "cpu.weight"), limits.cpuWeight === "idle" ? "0\n" : `${limits.cpuWeight}\n`);
    writeFileSync(path.join(dir, "memory.max"), limits.ramGb == null ? "max\n" : `${limits.ramGb * 1024 ** 3}\n`);
    if (io) writeFileSync(path.join(dir, "io.weight"), `default ${limits.ioWeight}\n`);
  };
  try {
    assert.equal(poolSliceIsSet(base, false, at), false, "a slice that is not running is set");
    const cases = [base, { ...base, cores: 7 }, { ...base, cores: 6.5, ramGb: 44 }, { ...base, cpuWeight: 50 }];
    for (const limits of cases) {
      kernel(limits, true);
      assert.equal(poolSliceIsSet(limits, true, at), true, JSON.stringify(limits));
      assert.equal(poolSliceIsSet(limits, false, at), true);
      // Every other case's values differ in at least one property the set-property call writes.
      for (const other of cases) if (other !== limits) assert.equal(poolSliceIsSet(other, true, at), false, `${JSON.stringify(other)} on ${JSON.stringify(limits)}`);
      assert.equal(poolSliceIsSet({ ...limits, ioWeight: 20 }, true, at), false, "io weight differs");
      assert.ok(poolSystemdArgs(limits, true).set.length > 3);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("findAbandonedZombies targets only old abandoned test-client scopes and never daemons, active sessions, or game servers", () => {
  const scopes = [
    {
      scope: "session-5636.scope",
      subState: "abandoned",
      ageMs: 22 * 3600_000,
      procs: [
        { pid: 4192050, cmd: "Xvfb :99 -screen 0 854x480x24" },
        { pid: 4192053, cmd: "/srv/t3/.mmt/jdks/temurin-21/bin/java -Djava.library.path=/tmp/mchyper-real-client/natives net.minecraft.client.main.Main --username RealClientTest" },
      ],
    },
    {
      scope: "session-29.scope",
      subState: "abandoned",
      ageMs: 90 * 3600_000,
      procs: [
        { pid: 6319, cmd: "/usr/local/bin/kache-engine daemon run" },
        { pid: 1688521, cmd: "/srv/t3/.local/bin/deadbolt daemon" },
      ],
    },
    {
      scope: "session-6020.scope",
      subState: "running",
      ageMs: 20 * 60_000,
      procs: [{ pid: 9999, cmd: "Xvfb :103 -screen 0 854x480x24" }],
    },
    {
      scope: "session-6021.scope",
      subState: "abandoned",
      ageMs: 30_000, // too fresh (< 5m)
      procs: [{ pid: 9998, cmd: "Xvfb :104 -screen 0 854x480x24" }],
    },
  ];
  const found = findAbandonedZombies(scopes);
  assert.deepEqual(found.map((x) => x.pid), [4192050, 4192053]);
});
