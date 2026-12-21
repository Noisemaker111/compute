// t3-lag — how fast T3's server answers while agent work saturates its CPU budget (what a chat feels).
//
//   node tools/compute-pool/t3-lag.mjs [--port 3773] [--seconds 10] [--burn <threads>] [--json] [--out <file>]
//
// Hits GET /health on T3's server back to back for --seconds and prints p50/p95/max in ms. With --burn N it starts N
// spinning worker threads in this process, so the load runs where an agent's shell runs (inside T3's guard, born into its
// shell's work job when the work cap is on). Also prints whole-PC CPU from the compute daemon, the guard job's CPU from its
// telemetry and the work cap's last report. --out writes the JSON result to a file.
//
// Where it runs matters: a probe started from an agent's shell sits in that shell's capped job, so it times its own
// throttling, not T3's. To time what the chat feels, start the probe outside every job (Win32_Process Create, as
// scripts/t3-split-proof.ps1 does) and the load from an agent shell.
import { Worker } from "node:worker_threads";
import { openSync, readSync, fstatSync, closeSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const arg = (k, d) => {
  const i = process.argv.indexOf(k);
  return i > 0 ? process.argv[i + 1] : d;
};
const port = Number(arg("--port", 3773));
const seconds = Number(arg("--seconds", 10));
const burn = Number(arg("--burn", 0));
const asJson = process.argv.includes("--json");
const outFile = arg("--out", null);
const fleet = path.join(os.homedir(), ".compute-fleet");
const guardDir = path.join(fleet, "main-t3-guard");

/**
 * Last JSON line (of `type`, if given) in a possibly huge file, reading only its last MB. With { all: true } returns up
 * to `max` matching lines, oldest first, or null when none.
 */
export function lastLine(file, type, { all = false, max = 12 } = {}) {
  const found = [];
  try {
    const fd = openSync(file, "r");
    const size = fstatSync(fd).size;
    const n = Math.min(size, 1 << 20);
    const buf = Buffer.alloc(n);
    readSync(fd, buf, 0, n, size - n);
    closeSync(fd);
    for (const l of buf.toString("utf8").trim().split("\n").reverse()) {
      try {
        const j = JSON.parse(l);
        if (type && j.type !== type) continue;
        if (!all) return j;
        found.push(j);
        if (found.length >= max) break;
      } catch {}
    }
  } catch {}
  return all && found.length ? found.reverse() : null;
}
const readJson = (f) => {
  try {
    return JSON.parse(readFileSync(f, "utf8"));
  } catch {
    return null;
  }
};
const q = (xs, p) => (xs.length ? xs.slice().sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor(p * xs.length))] : null);
const r1 = (x) => (x == null || !Number.isFinite(x) ? null : Math.round(x * 10) / 10);

async function main() {
const workers = Array.from({ length: burn }, () => new Worker("for(;;){}", { eval: true }));
const cores = os.cpus().length;
const lat = [];
const guardCpu = [];
let errors = 0;
let lastTele = 0;
const end = Date.now() + seconds * 1000;
while (Date.now() < end) {
  const t0 = performance.now();
  try {
    const r = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(5000) });
    await r.arrayBuffer();
    lat.push(performance.now() - t0);
  } catch {
    errors++;
  }
  if (Date.now() - lastTele >= 1000) {
    lastTele = Date.now();
    const g = lastLine(path.join(guardDir, "telemetry.jsonl"));
    if (g?.cpuPct != null) guardCpu.push(g.cpuPct / cores);
  }
}
await Promise.all(workers.map((w) => w.terminate()));

const work = lastLine(path.join(guardDir, "work-cap.jsonl"), "work");
const out = {
  burnThreads: burn,
  samples: lat.length,
  errors,
  p50Ms: r1(q(lat, 0.5)),
  p95Ms: r1(q(lat, 0.95)),
  maxMs: r1(Math.max(...lat)),
  guardJobPctOfPc: r1(guardCpu.reduce((a, b) => a + b, 0) / Math.max(1, guardCpu.length)),
  pcCpuPct: readJson(path.join(fleet, "host-load.json"))?.cpuPct ?? null,
  limits: readJson(path.join(guardDir, "limits.json")),
  workCap: work && { workPct: work.workPct ?? work.workCpuPct, placed: work.placed, failed: work.failed, errors: work.errors, groups: work.groups?.length },
};
if (outFile) writeFileSync(outFile, JSON.stringify(out));
console.log(asJson ? JSON.stringify(out) : Object.entries(out).map(([k, v]) => `${k}: ${v && typeof v === "object" ? JSON.stringify(v) : v}`).join("\n"));
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) await main();
