// A local pool job's ledger row carries what the job really cost: the supervisor's whole-tree accounting (Windows Job
// Object, Linux cgroup scope) for pc and pc:gpu alike. Before this, every place:"pc" row had cpuUserS null, so routing by
// history could not see what PC jobs cost. Real processes, a real supervisor; only the placement snapshot is given.
import "./test-env.mjs";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { runJob } from "./job.mjs";
import { parseNeed } from "./place.mjs";
import { premise } from "../premise.mjs";

const pc = { local: true, cores: 16, cpuPct: 5, ramFreeGb: 40, ramTotalGb: 64, diskFreeGb: 200, activeGames: [], agentGames: [], gpuApps: [], heavyLocal: [], gpu: null };
const snap = { vps: { reachable: false, error: "test" }, vpsNode: null, fleetNodes: [], leases: [], pc, boat: { available: false }, colab: { available: false }, gcp: { available: false } };

// Whole-tree accounting is a Job Object on Windows and a systemd user scope on Linux; without one there is nothing to
// check (the test used to return early there and pass).
premise(process.platform === "win32" ? "os=windows" : "os=linux,systemd-user", import.meta.url).gate(test)("a --here job writes a ledger row with its tree's CPU, process count and peak RAM", async (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "compute-job-cost-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const node = process.execPath.replace(/\\/g, "/");
  // A child that burns 700 ms of its own CPU and exits before the root does, plus the root's own burn. CPU time, not
  // wall time: a 700 ms wall-clock spin on a loaded PC got less than 700 ms of CPU, and the >= 1.2 s check failed.
  const burn = "const t=process.cpuUsage();for(;;){for(let i=0;i<1e6;i++);if(process.cpuUsage(t).user>=700000)break}";
  const cmd = `"${node}" -e "${burn}" && "${node}" -e "${burn}"`;
  const r = await runJob(
    {
      need: parseNeed("cpu"), cmdParts: [cmd], outs: [], sync: false, cwd: dir, here: true, history: false,
      sink: { out: () => {}, err: () => {} }, hubCfg: null,
      ledgerFile: path.join(dir, "ledger.jsonl"), decisionsFile: path.join(dir, "decisions.jsonl"), usageFile: path.join(dir, "usage.jsonl"),
    },
    snap,
  );
  assert.equal(r.code, 0);
  const row = JSON.parse(readFileSync(path.join(dir, "ledger.jsonl"), "utf8").trim().split("\n").at(-1));
  assert.equal(row.place, process.platform === "win32" ? "pc" : row.place);
  assert.ok(row.cpuUserS + row.cpuKernelS >= 1.2, `cpu ${row.cpuUserS}+${row.cpuKernelS} s should cover both 700 ms burns`);
  // Windows counts every process the job ever had (TotalProcesses); cgroup v2 keeps no such counter, so Linux counts the
  // processes its stat samples saw.
  assert.ok(row.procs >= (process.platform === "win32" ? 3 : 1), `procs ${row.procs}: bash and both node processes`);
  assert.ok(row.cpuUserS <= row.wallMs / 1000 * os.cpus().length);
  if (process.platform === "win32") assert.ok(row.peakRamMb > 1, `peakRamMb ${row.peakRamMb}`);
  t.diagnostic(`ledger row: cpuUserS ${row.cpuUserS}, cpuKernelS ${row.cpuKernelS}, procs ${row.procs}, peakRamMb ${row.peakRamMb}, wallMs ${row.wallMs}`);
});
