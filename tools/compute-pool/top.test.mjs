// compute top reads a real-shaped cgroup v2 tree and names the top consumers from kernel counter deltas.
import "./test-env.mjs";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  buildReport, formatReport, historyRates, historySample, loginOf, parseIoBytes, parseProcStatLine, parseTopArgs, pushHistory,
  readUsers, snapshot, unitLabel, walkCgroups,
} from "./top.mjs";

function tree(t) {
  const root = mkdtempSync(path.join(os.tmpdir(), "compute-top-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const put = (rel, files) => {
    mkdirSync(path.join(root, rel), { recursive: true });
    for (const [f, v] of Object.entries(files)) writeFileSync(path.join(root, rel, f), v);
  };
  return { root, put };
}

const cg = (usec, mem, io = 0, swap = 0) => ({
  "cpu.stat": `usage_usec ${usec}\nuser_usec 1\n`, "memory.current": String(mem), "memory.swap.current": String(swap),
  "io.stat": `259:0 rbytes=${io} wbytes=0 rios=1 wios=0\n`, "cpu.pressure": "some avg10=3.50 avg60=1 avg300=0 total=1\n", "cpu.weight": "100",
});

// Windows paths turn the backslash of systemd's \x2d escape into a separator; Linux keeps it literally.
const ESC = process.platform === "win32" ? "-" : String.raw`\x2d`;
const MAP = `system.slice/system-ark${ESC}map.slice/ark-map@TheIsland.service`;
const BUILD = "user.slice/user-993.slice/user@993.service/compute.slice/compute-pool.slice/run-r1.scope";
const SSH = "user.slice/user-1000.slice/session-4.scope";

function layout(put, k) {
  put("system.slice", cg(1e6 * k * 1.2, 20e9));
  put(`system.slice/system-ark${ESC}map.slice`, cg(1e6 * k * 1.1, 18e9));
  put(MAP, cg(1e6 * k * 1.1, 18e9));
  put("system.slice/ssh.service", cg(1000 * k, 8e6));
  put("user.slice", cg(1e6 * k * 6, 30e9));
  put("user.slice/user-993.slice", cg(1e6 * k * 6, 29e9, 50e6 * k));
  put("user.slice/user-993.slice/user@993.service", cg(1e6 * k * 6, 29e9));
  put(BUILD, cg(1e6 * k * 6, 29e9, 50e6 * k, 2e9));
  put("user.slice/user-1000.slice", cg(1000 * k, 50e6));
  put(SSH, cg(1000 * k, 50e6));
}

test("the cgroup walk finds logins and units, descending through each login's systemd --user manager", (t) => {
  const { root, put } = tree(t);
  layout(put, 1);
  const w = walkCgroups(root);
  assert.deepEqual(w.logins.sort(), ["system.slice", "user.slice/user-1000.slice", "user.slice/user-993.slice"]);
  assert.deepEqual(w.units.sort(), [BUILD, "system.slice/ssh.service", MAP, SSH].sort());
});

test("builds the door caught show as their own login and one row per origin, its holder hidden", (t) => {
  const { root, put } = tree(t);
  layout(put, 1);
  const pool = "compute.slice/compute-pool.slice/compute-builds.service";
  put(pool + "/holder", cg(10, 1e6));
  put(pool + "/t3-vps-load-proof.service-1a2b", cg(1e6 * 30, 8e9));
  const w = walkCgroups(root);
  assert.ok(w.logins.includes("compute.slice"));
  assert.ok(w.units.includes(pool + "/t3-vps-load-proof.service-1a2b"));
  assert.ok(!w.units.some((u) => u.endsWith("/holder") || u.endsWith("compute-builds.service")));
  assert.equal(loginOf(pool + "/t3-vps-load-proof.service-1a2b"), "compute-pool");
  assert.equal(unitLabel(pool + "/t3-vps-load-proof.service-1a2b"), "t3-vps-load-proof.service-1a2b (pool)");
});

test("names: logins from /etc/passwd, units without escapes, user units marked", () => {
  const users = readUsers("root:x:0:0::/root:/bin/bash\nt3:x:993:993::/srv/t3:/bin/bash\nubuntu:x:1000:1000::/home/ubuntu:/bin/bash\n");
  assert.equal(loginOf(BUILD, users), "t3");
  assert.equal(loginOf(MAP, users), "system");
  assert.equal(loginOf("user.slice/user-5.slice", users), "uid 5");
  assert.equal(unitLabel(String.raw`system.slice/system-ark\x2dmap.slice/ark-map@TheIsland.service`), "ark-map@TheIsland.service");
  assert.equal(unitLabel(BUILD), "run-r1.scope (user)");
  assert.equal(unitLabel(SSH), "session-4.scope");
});

test("a 1 s window ranks the build login and its job scope first, with cores from cpu.stat deltas", (t) => {
  const { root, put } = tree(t);
  layout(put, 1);
  const a = { ...snapshot({ root, procs: false }), t: 0, procs: new Map() };
  layout(put, 2);
  const b = { ...snapshot({ root, procs: false }), t: 1000, procs: new Map() };
  const host = { load: [9.5, 8, 7], running: 9, blocked: 1, psi: { cpu: 40, memory: 2, io: 5 }, memTotal: 64e9, memAvailable: 10e9, swapTotal: 16e9, swapUsed: 2e9 };
  const r = buildReport(a, b, { host, users: { 993: "t3", 1000: "ubuntu" }, cores: 8, history: null, detail: () => ({}) });
  assert.equal(r.logins[0].name, "t3");
  assert.equal(r.logins[0].cores, 6);
  assert.equal(r.logins[0].ioBps, 50e6);
  const units = [...r.units].sort((p, q) => q.cores - p.cores);
  assert.equal(units[0].rel, BUILD);
  assert.equal(units[0].login, "t3");
  assert.equal(units[0].swap, 2e9);
  assert.equal(units[1].name, "ark-map@TheIsland.service");
  const text = formatReport(r, { label: "vps" });
  assert.match(text, /^vps: load 9\.5 8\.0 7\.0/);
  assert.match(text, /t3\s+6\.0\s+75%/);
  assert.match(text, /t3 +run-r1\.scope \(user\)\s+6\.0/);
  assert.match(text, /compute-daemon did not answer/);
  const warming = buildReport(a, b, { host, users: {}, cores: 8, history: [{ t: 0, cg: {} }], detail: () => ({}) });
  assert.match(formatReport(warming), /has 1\)/);
});

test("the hour ring averages cumulative counters, counts units born mid-hour and survives counter resets", () => {
  const ring = [];
  const s = (t, cg) => ({ t, cg });
  pushHistory(ring, s(0, { a: [0, 0, 1e9, 0] }));
  pushHistory(ring, s(60_000, { a: [60e6, 600, 2e9, 0], b: [30e6, 0, 5e9, 1e9] }));
  pushHistory(ring, s(120_000, { a: [5e6, 1200, 1e9, 0], b: [90e6, 0, 3e9, 0] }));
  const h = historyRates(ring);
  assert.equal(h.secs, 120);
  assert.equal(h.cg.a.cores, (60e6 + 5e6) / 1e6 / 120);
  assert.equal(h.cg.b.cores, 90e6 / 1e6 / 120);
  assert.equal(h.cg.b.peakMem, 5e9);
  assert.equal(h.cg.b.peakSwap, 1e9);
  assert.equal(historyRates(ring.slice(0, 1)), null);
  const big = [];
  for (let i = 0; i < 100; i++) pushHistory(big, s(i, {}), 61);
  assert.equal(big.length, 61);
  assert.equal(big[0].t, 39);
});

test("history samples keep only cumulative counters and memory", () => {
  const snap = { t: 5, logins: ["x"], units: [], cg: { x: { cpuUsec: 1, ioBytes: 2, mem: 3, swap: 4, cpuPsi: 9, weight: 100 } } };
  assert.deepEqual(historySample(snap), { t: 5, cg: { x: [1, 2, 3, 4] } });
});

test("/proc/<pid>/stat parsing keeps a comm with spaces and parentheses", () => {
  const fields = ["R", ...Array.from({ length: 10 }, () => "0"), "150", "50", ...Array.from({ length: 8 }, () => "0"), "2560"];
  assert.deepEqual(parseProcStatLine(`42 (rustc (worker) 1) ${fields.join(" ")}`), { comm: "rustc (worker) 1", state: "R", ticks: 200, rssPages: 2560 });
  assert.equal(parseIoBytes("8:0 rbytes=10 wbytes=5 rios=1\n8:16 rbytes=1 wbytes=0"), 16);
  assert.equal(parseIoBytes(""), null);
});

test("args: host, window and json", () => {
  assert.deepEqual(parseTopArgs(["vps", "--window", "5", "--json"]), { host: "vps", window: 5, units: 12, json: true, help: false });
  assert.throws(() => parseTopArgs(["--window", "0"]), /--window/);
  assert.throws(() => parseTopArgs(["--bogus"]), /unknown argument/);
});
