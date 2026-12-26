// Proof for the game host share: cgroup classes, the rolling split, the admission verdict, the drop-ins and placement.
import "./test-env.mjs";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  gameUids, hostShareLines, hostShareRuntimeArgs, hostShareState, hostShareVerdict, hostSplitBetween, movedOff, passwdLogins,
  readHostShareFull, readHostUsage, renderHostShareUnits, rollingSplit,
} from "./host-share.mjs";
import { buildCandidates, parseNeed } from "./place.mjs";

const PASSWD = "root:x:0:0::/root:/bin/bash\nt3:x:993:993::/srv/t3:/bin/bash\nark:x:997:997::/srv/ark:/bin/bash\nubuntu:x:1000:1000::/home/ubuntu:/bin/bash\n";
const logins = passwdLogins(PASSWD);

/** A fake cgroup tree: { "rel/path": usage_usec | { usec, idle, weight } }; dirs are implied by the paths. */
function fakeFs(tree, root = "/cg") {
  const files = new Map();
  const dirs = new Map();
  const addDir = (rel) => {
    const parts = rel.split("/");
    for (let i = 1; i <= parts.length; i++) {
      const parent = parts.slice(0, i - 1).join("/");
      const kids = dirs.get(parent) ?? new Set();
      kids.add(parts[i - 1]);
      dirs.set(parent, kids);
    }
  };
  for (const [rel, v] of Object.entries(tree)) {
    addDir(rel);
    const o = typeof v === "number" ? { usec: v } : v;
    files.set(`${root}/${rel}/cpu.stat`, `usage_usec ${o.usec}\nuser_usec 0`);
    if (o.idle != null) files.set(`${root}/${rel}/cpu.idle`, o.idle ? "1" : "0");
    if (o.weight != null) files.set(`${root}/${rel}/cpu.weight`, String(o.weight));
  }
  return {
    read: (f) => files.get(f) ?? "",
    readdir: (d) => {
      const rel = d === root ? "" : d.slice(root.length + 1);
      const k = dirs.get(rel) ?? (files.has(`${d}/cpu.stat`) ? new Set() : null);
      if (!k) throw new Error("ENOENT " + d);
      return [...k];
    },
  };
}

/** The VPS of Dec 14 20:44Z, scaled to seconds: game, testmaps, two MC servers and an agent, and the door's pool. */
function box(t, { mc = 3, testmaps = 2, maps = 1.5 } = {}) {
  const s = (cores) => Math.round(cores * t * 1e6);
  return {
    "system.slice": s(maps + 0.2 + 0.15),
    "system.slice/system-ark\\x2dmap.slice": s(maps),
    "system.slice/system-ark\\x2dmap.slice/ark-map@TheIsland.service": s(maps),
    "system.slice/asa-wave9-server.service": s(0.15),
    "system.slice/caddy.service": s(0.2),
    "user.slice": s(mc + testmaps + 0.8),
    "user.slice/user-993.slice": { usec: s(mc + 0.8), idle: true, weight: 0 },
    "user.slice/user-993.slice/user@993.service/app.slice/mchyper-server-a.service": s(mc / 2),
    "user.slice/user-993.slice/user@993.service/app.slice/mchyper-server-b.service": s(mc / 2),
    "user.slice/user-993.slice/user@993.service/app.slice/app-t3code.slice/app-t3code-agents.slice/app-t3code-agents-x.slice/t3code-claude-1.scope": s(0.8),
    "user.slice/user-997.slice": { usec: s(testmaps), idle: false, weight: 100 },
    "user.slice/user-997.slice/user@997.service/app.slice/ark-test-h106.service": s(testmaps),
    "user.slice/user-1000.slice": { usec: 0, idle: false, weight: 100 },
    "compute.slice": { usec: s(0.5), idle: true, weight: 0 },
    "compute.slice/compute-pool.slice/compute-builds.service": s(0.5),
  };
}
const reading = (t, opts) => ({ ...readHostUsage({ root: "/cg", logins, fs: fakeFs(box(t, opts)) }), ms: t * 1000 });

test("the cgroup tree splits into game, measurement, system and idle-slice cores, with the busiest units named", () => {
  const split = hostSplitBetween(reading(100), reading(110), 8, { logins });
  assert.equal(split.windowS, 10);
  assert.deepEqual([split.gameCores, split.measureCores, split.systemCores, split.idleCores], [1.7, 2, 0.2, 4.3]);
  assert.deepEqual(split.gameUnits, [{ unit: "ark-map@TheIsland.service", cores: 1.5 }, { unit: "asa-wave9-server.service", cores: 0.2 }]);
  assert.deepEqual(split.measureUnits, [{ unit: "ark:ark-test-h106.service", cores: 2 }]);
  assert.deepEqual(split.idleUnits.map((u) => u.unit), ["t3:mchyper-server-a.service", "t3:mchyper-server-b.service", "t3:t3code-claude-1.scope", "compute-builds.service"]);
  // ubuntu's login slice is not idle-weight yet: status says so and names the fix.
  assert.deepEqual(split.notIdle, ["user-1000.slice"]);
  assert.match(hostShareLines(split).join("\n"), /NOT idle-weight yet: user-1000\.slice \(run: sudo compute vps-guard --apply\)/);
});

test("admission: non-game work fits only in the cores games, testmaps and services leave, never by load average", () => {
  const split = hostSplitBetween(reading(100), reading(110), 8, { logins });
  // 8 - 1.7 game - 2 measurement - 0.2 system - 1 headroom = 3.1 cores; idle work already uses 4.3.
  const full = hostShareVerdict(split, 2);
  assert.equal(full.full, true);
  assert.equal(full.share, 3.1);
  assert.match(full.reason, /^game host share full: non-game work 4\.3 \+ 2 requested > 3\.1 cores left/);
  const quiet = hostSplitBetween(reading(100, { mc: 0.5 }), reading(110, { mc: 0.5 }), 8, { logins });
  assert.equal(hostShareVerdict(quiet, 1).full, false);
  assert.equal(hostShareVerdict(null, 1), null, "no split (older daemon): the caller keeps its own checks");
});

test("the daemon's rolling window judges the last 10 s and keeps memory bounded", () => {
  const w = [];
  assert.equal(rollingSplit(w, reading(0), 8, { logins }), null);
  let split;
  for (let t = 1; t <= 30; t++) split = rollingSplit(w, reading(t), 8, { logins });
  assert.ok(w.length <= 12, `window holds ${w.length} readings`);
  assert.equal(split.windowS, 10);
  assert.equal(split.idleCores, 4.3);
});

test("drop-ins: every login slice idle-weight by default, the game logins at normal weight, running slices set at once", () => {
  assert.deepEqual(gameUids(logins), [997]);
  const units = renderHostShareUnits([997]);
  assert.match(units["/etc/systemd/system/user-.slice.d/60-compute-host-share.conf"], /^\[Slice\]\nCPUWeight=idle$/m);
  assert.match(units["/etc/systemd/system/user-997.slice.d/60-compute-host-share.conf"], /^\[Slice\]\nCPUWeight=100$/m);
  // 60- sorts after compute's 50-compute-guard.conf (CPUWeight=20) and set-property's 50-CPUWeight.conf, so it wins.
  assert.ok("60-compute-host-share.conf" > "50-compute-guard.conf" && "60-compute-host-share.conf" > "50-CPUWeight.conf");
  assert.throws(() => renderHostShareUnits([0]), /non-root/);
  assert.deepEqual(hostShareRuntimeArgs(["user-993.slice", "user-997.slice", "user-1000.slice"], [997]), [
    ["set-property", "--runtime", "user-993.slice", "CPUWeight=idle"],
    ["set-property", "--runtime", "user-1000.slice", "CPUWeight=idle"],
  ]);
});

const ks5 = (hostSplit) => ({ reachable: true, cores: 8, cpuPct: 85, load1: 15, ramAvailGb: 40, diskFreeGb: 500, psi: { cpu10: 60, mem10: 0, io10: 0 }, hostSplit });

test("placement: a full game host share sends heavy work to Boat/Colab first with the reason, and a free share a box with live games takes nothing above its core count", () => {
  const need = parseNeed("cpu");
  const fullSplit = hostSplitBetween(reading(100), reading(110), 8, { logins });
  const off = buildCandidates(need, { vps: ks5(fullSplit), colab: { available: true, sessions: [] }, leases: [] });
  assert.ok(!off.candidates.some((c) => c.place === "vps"));
  assert.ok(off.notes.some((n) => /^vps: game host share full: non-game work 4\.3 \+ \d+ requested > 3\.1 cores left/.test(n)), off.notes.join("\n"));
  // On the box itself the vps stays the very last fallback, and the note still says why it was passed over.
  const onBox = buildCandidates(need, { onVps: true, vps: ks5(fullSplit), colab: { available: true, sessions: [] }, leases: [] });
  assert.ok(!onBox.candidates.some((c) => c.place === "vps"));
  assert.ok(onBox.notes.some((n) => /^vps: game host share full/.test(n)));
  // A free share is not enough at load 15: more runnable work than cores reaches the players.
  const quiet = hostSplitBetween(reading(100, { mc: 0.5 }), reading(110, { mc: 0.5 }), 8, { logins });
  const kept = buildCandidates(need, { vps: ks5(quiet), leases: [] });
  assert.ok(!kept.candidates.some((c) => c.place === "vps"), kept.notes.join("\n"));
  const calm = buildCandidates(need, { vps: { ...ks5(quiet), load1: 5 }, leases: [] });
  assert.match(calm.candidates.at(-1).why, /cores left by games/);
});

test("the daemon's state file tells the shell hook to move heavy work only while fresh and full", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "host-share-"));
  try {
    const file = path.join(dir, "host-share.json");
    const full = hostShareState(hostSplitBetween(reading(100), reading(110), 8, { logins }), 1_000_000);
    assert.equal(full.full, true);
    writeFileSync(file, JSON.stringify(full));
    assert.match(readHostShareFull(file, 1_000_000 + 5_000), /^game host share full: non-game work 4\.3 \+ 1 requested > 3\.1 cores left/);
    assert.equal(readHostShareFull(file, 1_000_000 + 31_000), null, "stale: the daemon is down, nothing moves on its word");
    writeFileSync(file, JSON.stringify(hostShareState(hostSplitBetween(reading(100, { mc: 0.5 }), reading(110, { mc: 0.5 }), 8, { logins }), 1_000_000)));
    assert.equal(readHostShareFull(file, 1_000_000), null);
    assert.equal(readHostShareFull(path.join(dir, "missing.json")), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("status lists the jobs moved off the box by the share, newest first, never the ones that stayed", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "host-share-"));
  try {
    const file = path.join(dir, "decisions.jsonl");
    const row = (id, chosen, passed) => JSON.stringify({ ts: `2026-12-14T21:0${id}:00Z`, id: `cj-${id}`, cmd: "cargo build --release", chosen, passed });
    writeFileSync(file, [
      row(1, "boat:new", ["vps: game host share full: non-game work 4.3 + 2 requested > 3.1 cores left"]),
      row(2, "vps", ["vps: game host share full: x"]),
      row(3, "boat:new", ["colab: CLI not available"]),
      "not json",
      row(4, "gcp:new", ["vps: game host share full: y"]),
    ].join("\n"));
    assert.deepEqual(movedOff(file).map((m) => [m.id, m.to]), [["cj-4", "gcp:new"], ["cj-1", "boat:new"]]);
    assert.deepEqual(movedOff(path.join(dir, "missing.jsonl")), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
