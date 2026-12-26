// Fast unit tests for orphan process classification and reaping in clean-server.mjs.
import "./test-env.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  ORPHAN_CW_MIN_AGE_MS,
  ORPHAN_STUCK_MIN_AGE_MS,
  classifyOrphanProcess,
  extractCwJobId,
  isProtectedProcessCmd,
  isStuckTmpOrSleepCmd,
  reapOrphanProcesses,
} from "./clean-server.mjs";

test("extractCwJobId parses bash /tmp/cw-*.sh and flock /tmp/cw-* wrappers", () => {
  assert.equal(extractCwJobId("bash /tmp/cw-cj-223ec7.sh"), "cj-223ec7");
  assert.equal(extractCwJobId("/usr/bin/bash /tmp/cw-cj-999.sh"), "cj-999");
  assert.equal(extractCwJobId("flock /tmp/cw-cj-223ec7.main true"), "cj-223ec7");
  assert.equal(extractCwJobId("/usr/bin/flock -n /tmp/cw-cj-abc.lock"), "cj-abc");
  assert.equal(extractCwJobId("bash /tmp/bench_v2.sh"), null);
  assert.equal(extractCwJobId("sleep infinity"), null);
});

test("classifyOrphanProcess reaps inactive cw-* and >2h /tmp/*.sh or sleep infinity, never active jobs or daemons", () => {
  const active = new Set(["cj-active"]);
  // Inactive cw-* orphan past grace window -> reaped
  assert.match(
    classifyOrphanProcess({ ppid: 1, uid: 1000, selfUid: 1000, ageMs: ORPHAN_CW_MIN_AGE_MS, cmd: "bash /tmp/cw-cj-223ec7.sh", activeWorkerJobs: active }),
    /orphaned compute job cj-223ec7/,
  );
  // Active cw-* job -> kept
  assert.equal(
    classifyOrphanProcess({ ppid: 1, uid: 1000, selfUid: 1000, ageMs: ORPHAN_STUCK_MIN_AGE_MS * 2, cmd: "bash /tmp/cw-cj-active.sh", activeWorkerJobs: active }),
    null,
  );
  // Young cw-* job within reconnect grace window -> kept
  assert.equal(
    classifyOrphanProcess({ ppid: 1, uid: 1000, selfUid: 1000, ageMs: 30_000, cmd: "bash /tmp/cw-cj-223ec7.sh", activeWorkerJobs: active }),
    null,
  );
  // Unreachable worker (null) -> only reap cw-* when >= 2h
  assert.equal(
    classifyOrphanProcess({ ppid: 1, uid: 1000, selfUid: 1000, ageMs: ORPHAN_CW_MIN_AGE_MS, cmd: "bash /tmp/cw-cj-223ec7.sh", activeWorkerJobs: null }),
    null,
  );
  assert.match(
    classifyOrphanProcess({ ppid: 1, uid: 1000, selfUid: 1000, ageMs: ORPHAN_STUCK_MIN_AGE_MS, cmd: "bash /tmp/cw-cj-223ec7.sh", activeWorkerJobs: null }),
    /stale compute job cj-223ec7/,
  );

  // >2h /tmp/*.sh and sleep infinity -> reaped; <2h -> kept
  assert.equal(isStuckTmpOrSleepCmd("bash /tmp/bench_v2.sh"), true);
  assert.equal(isStuckTmpOrSleepCmd("/tmp/oneoff.sh"), true);
  assert.equal(isStuckTmpOrSleepCmd("/usr/bin/sleep infinity"), true);
  assert.equal(
    classifyOrphanProcess({ ppid: 1, uid: 1000, selfUid: 1000, ageMs: ORPHAN_STUCK_MIN_AGE_MS, cmd: "bash /tmp/bench_v2.sh", activeWorkerJobs: active }),
    "stuck orphan >2h",
  );
  assert.equal(
    classifyOrphanProcess({ ppid: 1, uid: 1000, selfUid: 1000, ageMs: ORPHAN_STUCK_MIN_AGE_MS, cmd: "sleep infinity", activeWorkerJobs: active }),
    "stuck orphan >2h",
  );
  assert.equal(
    classifyOrphanProcess({ ppid: 1, uid: 1000, selfUid: 1000, ageMs: ORPHAN_STUCK_MIN_AGE_MS - 1000, cmd: "sleep infinity", activeWorkerJobs: active }),
    null,
  );

  // Non-orphan (ppid != 1), different uid, or root (selfUid === 0) -> never reaped
  assert.equal(classifyOrphanProcess({ ppid: 500, uid: 1000, selfUid: 1000, ageMs: ORPHAN_STUCK_MIN_AGE_MS * 5, cmd: "sleep infinity", activeWorkerJobs: active }), null);
  assert.equal(classifyOrphanProcess({ ppid: 1, uid: 1001, selfUid: 1000, ageMs: ORPHAN_STUCK_MIN_AGE_MS * 5, cmd: "sleep infinity", activeWorkerJobs: active }), null);
  assert.equal(classifyOrphanProcess({ ppid: 1, uid: 0, selfUid: 0, ageMs: ORPHAN_STUCK_MIN_AGE_MS * 5, cmd: "sleep infinity", activeWorkerJobs: active }), null);

  // Protected daemons are never touched
  for (const cmd of [
    "/lib/systemd/systemd --user",
    "/usr/local/bin/t3 --serve",
    "/usr/bin/claude --headless",
    "/usr/bin/codex exec",
    "/srv/ark/ShooterGame/Binaries/Linux/ShooterGameServer TheIsland",
    "/usr/local/bin/openark-panel --port 8080",
    "/usr/local/bin/kache-engine",
    "/usr/local/bin/deadbolt",
    "/srv/t3/.local/bin/compute-daemon",
    "/srv/t3/.cache/blood-bins/compute-worker",
    "/usr/local/bin/vigild",
    "/usr/local/bin/ark-stream",
    "/opt/actions-runner/bin/Runner.Listener run",
    "bun run prober.ts",
    "ssh -M -S /tmp/ssh-mux-dev-box dev-box",
  ]) {
    assert.equal(isProtectedProcessCmd(cmd), true, `expected protected: ${cmd}`);
    assert.equal(classifyOrphanProcess({ ppid: 1, uid: 1000, selfUid: 1000, ageMs: ORPHAN_STUCK_MIN_AGE_MS * 10, cmd, activeWorkerJobs: active }), null);
  }
});

test("reapOrphanProcesses scans fake /proc, dry-runs without killing, and sends SIGTERM on apply", async () => {
  const procRoot = fs.mkdtempSync(path.join(os.tmpdir(), "compute-reap-proc-"));
  try {
    const now = Date.now();
    const mkProc = (pid, { ppid, uid, cmd, ageMs }) => {
      const dir = path.join(procRoot, String(pid));
      fs.mkdirSync(dir);
      fs.writeFileSync(path.join(dir, "status"), `Name:\tbash\nPPid:\t${ppid}\nUid:\t${uid}\t${uid}\t${uid}\t${uid}\n`);
      fs.writeFileSync(path.join(dir, "cmdline"), cmd.split(" ").join("\0") + "\0");
      const t = new Date(now - ageMs);
      fs.utimesSync(dir, t, t);
    };
    mkProc(2001, { ppid: 1, uid: 1000, cmd: "bash /tmp/cw-cj-stale.sh", ageMs: 300_000 });
    mkProc(2002, { ppid: 1, uid: 1000, cmd: "bash /tmp/cw-cj-live.sh", ageMs: 300_000 });
    mkProc(2003, { ppid: 1, uid: 1000, cmd: "sleep infinity", ageMs: ORPHAN_STUCK_MIN_AGE_MS + 60_000 });
    mkProc(2004, { ppid: 1, uid: 1000, cmd: "/usr/local/bin/openark-panel --port 8080", ageMs: ORPHAN_STUCK_MIN_AGE_MS * 5 });
    mkProc(2005, { ppid: 999, uid: 1000, cmd: "bash /tmp/bench_v2.sh", ageMs: ORPHAN_STUCK_MIN_AGE_MS * 5 });

    const killed = [];
    const logs = [];
    const activeWorkerJobs = new Set(["cj-live"]);

    const dry = await reapOrphanProcesses({
      home: procRoot,
      apply: false,
      selfUid: 1000,
      selfPid: 9999,
      now,
      procRoot,
      activeWorkerJobs,
      log: (s) => logs.push(s),
      kill: (pid, sig) => killed.push([pid, sig]),
    });
    assert.deepEqual(dry.found.map((o) => o.pid).sort(), [2001, 2003]);
    assert.deepEqual(killed, []);
    assert.ok(logs.some((l) => l.includes("would reap orphan") && l.includes("2001")));

    const applied = await reapOrphanProcesses({
      home: procRoot,
      apply: true,
      selfUid: 1000,
      selfPid: 9999,
      now,
      procRoot,
      activeWorkerJobs,
      kill: (pid, sig) => killed.push([pid, sig]),
    });
    assert.deepEqual(applied.reaped.map((o) => o.pid).sort(), [2001, 2003]);
    assert.deepEqual(killed.sort((a, b) => a[0] - b[0]), [[2001, "SIGTERM"], [2003, "SIGTERM"]]);
  } finally {
    fs.rmSync(procRoot, { recursive: true, force: true });
  }
});
