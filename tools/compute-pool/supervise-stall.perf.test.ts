// Wall-clock proof that --stall is deadlock detection only: a quiet CPU burn and a quiet disk writer run to completion
// under --stall 1.5, and a true deadlock is torn down. Each case races a 1.5 s stall clock against the box, so it runs
// alone: the door skips *.perf.test.ts and the after-land suite (scripts/check.mjs) runs it. Its disk case failed in the
// door and after landing on 2026-12-21, and was read as one slow fsync firing the stall; every failure that left its
// message (11 of 12 runs beside a `dd conv=fsync` writer on a door runner) was the old 3 MB I/O floor instead, and in 36 runs
// there the stall never fired. The pure stall-clock rules stay in supervise.tests.ts.
// @ts-ignore plain .mjs module
import "./test-env.mjs";
import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { EXIT, supervise } from "./supervise.mjs";

const IS_WIN = process.platform === "win32";
const NODE = (Bun.which("node") ?? "node").replace(/\\/g, "/"); // child workloads run on real Node (its idle loop is truly flat)
const tmp = mkdtempSync(path.join(os.tmpdir(), "supervise-stall-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));
const js = (code: string) => `"${NODE}" -e ${JSON.stringify(code).replace(/\$/g, "\\$")}`;
/** Whether `pid` still runs. A zombie does not: a killed grandchild is reparented to init (PID 1), which reaps it on its
 * own time, and until then signal 0 still answers. Under load init lagged past supervise's return and the ghost tests
 * failed on dead processes (a VPS, load 25 on 12 cores: `Z`, ppid 1). */
const alive = (pid: number) => {
  if (IS_WIN) return !/No tasks/i.test(spawnSync("tasklist", ["/FI", `PID eq ${pid}`, "/NH"], { encoding: "utf8" }).stdout);
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  if (process.platform !== "linux") return true;
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    return !/^[ZX]/.test(stat.slice(stat.lastIndexOf(")") + 2));
  } catch {
    return false; // reaped between the signal and the read
  }
};

const run = async (opts: Record<string, unknown>): Promise<any> => supervise({ cwd: tmp, out: () => {}, err: () => {}, ...opts });

describe("--stall is deadlock detection only", () => {
  test("a silent CPU burn (0 bytes out for 3 s) with --stall 1.5 runs to completion", async () => {
    const r = await run({ cmd: js("const t=Date.now();while(Date.now()-t<3000){}"), stall: 1.5 });
    expect(r.reason).toBe("exit");
    expect(r.code).toBe(0);
    expect(r.out).toBe(0);
    expect(r.ms).toBeGreaterThan(3000);
    console.log(`quiet CPU burn: exit 0 after ${r.ms.toFixed(0)} ms, tree CPU ${r.cpuMs.toFixed(0)} ms, 0 B output`);
  });

  test("silent disk I/O with little CPU (0 bytes out for 3 s) with --stall 1.5 runs to completion", async () => {
    // The writer counts its own 64 KiB blocks, and the test asserts the supervisor saw every byte of them: its I/O signal
    // is the writer's own bytes, not the disk's speed. The old floor (3 MB in the 3 s) was the disk's speed, and failed
    // 11 of 12 runs beside one `dd conv=fsync` writer on a 12-core door runner (load ~30), where each fsync took 250-800 ms.
    // No fsync per block: a thread blocked in fsync uses no CPU and moves no byte counter, so to --stall it is a tree
    // with no progress (as it should be: the detector sees bytes written, not the device). With an fsync per block, the
    // longest flat stretch beside that dd reached 1.0 s of the 1.5 s window: the test raced the shared disk's fsync
    // tail against the clock instead of testing the I/O signal. Page-cache writes still go to the file every 40 ms.
    // After its last block the writer writes the count and waits for `go`, which the test writes once a supervisor
    // sample holds that many bytes; it exits anyway after 1.2 s, so a supervisor that never counts them fails here.
    const f = path.join(tmp, "io.bin").replace(/\\/g, "/");
    const [countFile, goFile] = [`${f}.blocks`, `${f}.go`];
    const writer = `const fs=require('fs');const b=Buffer.alloc(65536,1);const fd=fs.openSync('${f}','w');const t=Date.now();let n=0;const i=setInterval(()=>{fs.writeSync(fd,b);n++;if(Date.now()-t>3000){clearInterval(i);fs.closeSync(fd);fs.writeFileSync('${countFile}',String(n));const w=Date.now();const g=setInterval(()=>{if(fs.existsSync('${goFile}')||Date.now()-w>1200)clearInterval(g)},20)}},40)`;
    let blocks = 0;
    let longestFlat = 0;
    let moved = 0; // when a sample last saw CPU or I/O move
    let prev: { cpuMs: number; io: number } | null = null;
    const r = await run({
      cmd: js(writer),
      stall: 1.5,
      onEvent: (e: any) => {
        if (e.t !== "stat") return;
        // The longest stretch the stall clock saw CPU and I/O both flat (output is 0 throughout): the margin under 1.5 s.
        const now = performance.now();
        if (prev && e.cpuMs === prev.cpuMs && e.io === prev.io) longestFlat = Math.max(longestFlat, now - moved);
        else moved = now;
        prev = { cpuMs: e.cpuMs, io: e.io };
        if (!blocks && existsSync(countFile)) blocks = Number(readFileSync(countFile, "utf8"));
        if (blocks && e.io >= blocks * 65536 && !existsSync(goFile)) writeFileSync(goFile, "");
      },
    });
    expect(r.reason).toBe("exit");
    expect(r.code).toBe(0);
    expect(r.out).toBe(0);
    expect(r.ms).toBeGreaterThan(3000);
    expect(blocks).toBeGreaterThan(0);
    expect(r.io).toBeGreaterThanOrEqual(blocks * 65536);
    console.log(`quiet disk writer: exit 0 after ${r.ms.toFixed(0)} ms, ${blocks} blocks written, tree CPU ${r.cpuMs.toFixed(0)} ms, I/O ${(r.io / 1e6).toFixed(1)} MB, longest flat ${longestFlat.toFixed(0)} ms of the 1500 ms stall`);
  });

  test("a true deadlock (0 CPU, 0 I/O, 0 output) with --stall 1.5 is torn down with exit 124 and the numbers", async () => {
    const r = await run({ cmd: js("setTimeout(()=>{},30000)"), stall: 1.5 });
    expect(r.code).toBe(EXIT.stall);
    expect(r.reason).toBe("stall");
    expect(r.detail).toMatch(/no progress for 1\.\d s \(--stall 1\.5\): CPU, I\/O and output all flat/);
    // Events, not a budget: it fired only after 1.5 s flat, and long before the job's own 30 s sleep would have ended.
    expect(r.firedMs).toBeGreaterThanOrEqual(1500);
    expect(r.ms).toBeLessThan(30_000);
    expect(r.survivors).toBe(0);
    for (const p of r.procs.filter((p: any) => /node|bun/i.test(p.name))) expect(alive(p.pid)).toBe(false);
    console.log(`deadlock: exit 124 at ${r.firedMs.toFixed(0)} ms (stall 1.5 s), ${r.detail}`);
  });

});
