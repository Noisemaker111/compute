// `compute guard`: inspect, hand-dial, sync, and hardware-calibrate host ceilings and spillover thresholds.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  collectGuardMetrics,
  defaultGuardPolicy,
  defaultHostDials,
  GUARD_CALIBRATION_STATE,
  GUARD_NORMALIZER_MODES,
  linuxCpuQuotaPct,
  localHostKey,
  readGuardPolicy,
  winRamCapMb,
  writeGuardPolicy,
} from "./host-guard.mjs";
import { getGuardPolicy, loadHubConfig, postGuardMetrics, putGuardPolicy } from "./hub.mjs";
import { canonicalHostKey } from "./machines.mjs";
import { isRealCloudBlocked, statePath } from "./state-dir.mjs";
import { supervise } from "./supervise.mjs";
import { nativeExe } from "../native.mjs";

const USAGE = [
  "Usage: compute guard [status|set|reset|sync|calibrate] [flags]",
  "  compute guard [status] [--json]               Show active dials, live host load, and 48 h measured latencies",
  "  compute guard set [--host pc|vps|pool-box|cloud] [--cpu-cap N] [--ram-cap N] [--spill-cpu N] [--spill-ram N] [--threads N] [--normalizer off|log-only|active] [--pin-local <cmd>] [--unpin-local <cmd>]",
  "  compute guard reset                           Reset dials to defaults (normalizerMode=active)",
  "  compute guard sync                            Pull dials from hub and push real 48 h measurements to hub",
  "  compute guard calibrate [--caps 50,65,75,85,100] [--ms 2000] [--json]  Sweep real multi-core burn vs desktop smoothness",
].join("\n");

function parseNumFlag(args, flag, lo, hi) {
  const i = args.indexOf(flag);
  if (i < 0) return undefined;
  const n = Number(args[i + 1]);
  if (!Number.isFinite(n) || n < lo || n > hi) {
    throw new Error(`${flag} must be a number between ${lo} and ${hi}`);
  }
  return Math.round(n);
}

function parseStrFlag(args, flag) {
  const i = args.indexOf(flag);
  if (i < 0) return undefined;
  const v = args[i + 1];
  if (!v || v.startsWith("--")) throw new Error(`${flag} requires a value`);
  return v;
}

function fmtMs(ms) {
  if (ms == null) return "—";
  return ms < 1000 ? `${Math.round(ms)} ms` : `${(ms / 1000).toFixed(1)} s`;
}

function printStatus(policy, metrics) {
  const updated = !policy.updatedAt || policy.updatedAt.startsWith("1970-") ? "defaults" : policy.updatedAt;
  console.log(`Host guard policy (normalizer: ${policy.normalizerMode}, updated: ${updated})`);
  for (const [hk, d] of Object.entries(policy.hosts)) {
    const hl = metrics.hostLoads?.[hk];
    const live = hl ? ` | live CPU ${hl.cpuPct ?? "?"}%, RAM ${hl.ramUsedPct ?? "?"}%` : "";
    console.log(`  ${hk.padEnd(8)} cap CPU=${d.cpuCapPct}% RAM=${d.ramCapPct}% | spill CPU=${d.spillCpuPct}% RAM=${d.spillRamPct}% | threads=${d.threadCapPct}%${live}`);
  }
  if (policy.pinnedLocal.length) console.log(`  pinned local: ${policy.pinnedLocal.join(", ")}`);
  console.log(`\nMeasured last ${metrics.windowHours} h (${metrics.totalJobs} jobs, ${metrics.clampedCount} clamped, ${metrics.spilledCount} spilled, ${metrics.normalizedCount} normalizer hits, ${metrics.envFailCount} env failures):`);
  for (const p of metrics.byPlace) {
    console.log(`  ${p.place.padEnd(8)} jobs=${String(p.jobs).padStart(4)} envFail=${String(p.envFailed).padStart(2)} sync_p50=${fmtMs(p.syncP50Ms).padStart(7)} wall_p50=${fmtMs(p.wallP50Ms).padStart(7)} wall_p95=${fmtMs(p.wallP95Ms).padStart(7)}`);
  }
  if (metrics.calibration?.points?.length) {
    console.log(`\nLast hardware calibration (${metrics.calibration.host}, ${metrics.calibration.at}):`);
    for (const pt of metrics.calibration.points) {
      const smooth = pt.wakeP99Ms != null ? ` wake_p99=${pt.wakeP99Ms.toFixed(1)}ms drops=${pt.droppedFrames ?? 0}` : "";
      console.log(`  cap=${String(pt.capPct).padStart(3)}% -> actual_host_cpu=${pt.actualHostCpuPct.toFixed(1).padStart(5)}%${smooth} (${pt.wallS.toFixed(2)}s)`);
    }
  }
}

/** Measures live Windows desktop smoothness mid-burn via pc-probe.exe --smooth-ms 270; null off Windows or if missing. */
function sampleWinSmoothness() {
  if (process.platform !== "win32") return null;
  try {
    const exe = nativeExe("pc-probe");
    if (!exe || !existsSync(exe)) return null;
    const out = execFileSync(exe, ["--smooth-ms", "270"], { encoding: "utf8", timeout: 2000, windowsHide: true });
    const j = JSON.parse(out.trim());
    return {
      wakeP99Ms: j?.smooth?.wake?.p99 ?? null,
      droppedFrames: j?.smooth?.frames?.dropped ?? null,
    };
  } catch {
    return null;
  }
}

/** Runs a real multi-core burn sweep across `caps` (e.g. [50, 65, 75, 85, 100]) to calibrate actual host CPU vs smoothness. */
export async function runCalibration({ caps = [50, 65, 75, 85, 100], burnMs = 2000 } = {}) {
  const cores = os.cpus().length;
  const workers = Math.max(2, cores);
  const points = [];
  const child = `const e=Date.now()+${burnMs};let x=0;while(Date.now()<e)x=(x+1)|0;`;
  const parent = `const cp=require('child_process');Promise.all(Array.from({length:${workers}},()=>new Promise(r=>cp.spawn(process.execPath,['-e',${JSON.stringify(child)}],{stdio:'ignore'}).on('exit',r)))).then(()=>console.log('CAL_OK'));`;

  for (const capPct of caps) {
    let smooth = null;
    const timer = setTimeout(() => {
      smooth = sampleWinSmoothness();
    }, Math.min(800, Math.floor(burnMs * 0.45)));
    try {
      const winLimits = process.platform === "win32"
        ? { cpuPct: capPct, ramMb: winRamCapMb(os.totalmem(), 60), belowNormal: false, bgIo: false }
        : null;
      const linuxLimits = process.platform !== "win32" && capPct < 100
        ? { cores: null, cpuQuotaPct: linuxCpuQuotaPct(cores, capPct), ramGb: null, memHighPct: 75, slice: "compute-pool.slice", cpuWeight: "idle", ioWeight: 50 }
        : null;
      const r = await supervise({
        ...(process.platform === "win32"
          ? { cmdline: `"${process.execPath}" -e ${JSON.stringify(parent)}` }
          : { argv: [process.execPath, "-e", parent] }),
        cwd: process.cwd(),
        winLimits,
        limits: linuxLimits,
      });
      const cpuS = (r.acct?.userS ?? 0) + (r.acct?.kernelS ?? 0);
      const wallS = Math.max(0.1, r.ms / 1000);
      const actualHostCpuPct = Math.min(100, Number(((cpuS / (wallS * cores)) * 100).toFixed(1)));
      points.push({
        capPct,
        actualHostCpuPct,
        wakeP99Ms: smooth?.wakeP99Ms != null ? Number(smooth.wakeP99Ms.toFixed(2)) : null,
        droppedFrames: smooth?.droppedFrames ?? null,
        wallS: Number(wallS.toFixed(2)),
      });
    } finally {
      clearTimeout(timer);
    }
  }
  const cal = { host: os.hostname(), at: new Date().toISOString(), points };
  try {
    const f = statePath(GUARD_CALIBRATION_STATE);
    mkdirSync(path.dirname(f), { recursive: true });
    writeFileSync(f, JSON.stringify(cal, null, 2) + "\n");
  } catch {}
  return cal;
}

export async function guardCommand(args) {
  if (args.includes("--help") || args.includes("-h")) {
    console.log(USAGE);
    return 0;
  }
  const json = args.includes("--json");
  const sub = args[0] && !args[0].startsWith("-") ? args[0] : "status";
  const rest = sub === args[0] ? args.slice(1) : args;
  const hubCfg = isRealCloudBlocked() ? null : loadHubConfig();

  try {
    if (sub === "status" || sub === "show") {
      const policy = readGuardPolicy();
      const metrics = collectGuardMetrics();
      if (json) console.log(JSON.stringify({ policy, metrics }, null, 2));
      else printStatus(policy, metrics);
      return 0;
    }

    if (sub === "reset") {
      const def = defaultGuardPolicy();
      let saved = writeGuardPolicy(def);
      if (hubCfg) {
        const remote = await putGuardPolicy(hubCfg, saved).catch(() => null);
        if (remote) saved = writeGuardPolicy(remote);
      }
      if (json) console.log(JSON.stringify(saved, null, 2));
      else console.log(`Guard policy reset to defaults (normalizer: ${saved.normalizerMode}).`);
      return 0;
    }

    if (sub === "set") {
      const cur = readGuardPolicy();
      const host = canonicalHostKey(parseStrFlag(rest, "--host") || localHostKey());
      const next = {
        normalizerMode: cur.normalizerMode,
        hosts: { ...cur.hosts },
        pinnedLocal: [...cur.pinnedLocal],
      };
      const mode = parseStrFlag(rest, "--normalizer");
      if (mode !== undefined) {
        if (!GUARD_NORMALIZER_MODES.includes(mode)) throw new Error(`--normalizer must be one of ${GUARD_NORMALIZER_MODES.join(", ")}`);
        next.normalizerMode = mode;
      }
      const d = { ...(next.hosts[host] ?? defaultHostDials(host)) };
      const cpuCap = parseNumFlag(rest, "--cpu-cap", 30, 100);
      const ramCap = parseNumFlag(rest, "--ram-cap", 30, 100);
      const spillCpu = parseNumFlag(rest, "--spill-cpu", 40, 100);
      const spillRam = parseNumFlag(rest, "--spill-ram", 40, 100);
      const threads = parseNumFlag(rest, "--threads", 25, 100);
      if (cpuCap !== undefined) d.cpuCapPct = cpuCap;
      if (ramCap !== undefined) d.ramCapPct = ramCap;
      if (spillCpu !== undefined) d.spillCpuPct = spillCpu;
      if (spillRam !== undefined) d.spillRamPct = spillRam;
      if (threads !== undefined) d.threadCapPct = threads;
      next.hosts[host] = d;
      const pin = parseStrFlag(rest, "--pin-local");
      if (pin) next.pinnedLocal = [...new Set([...next.pinnedLocal, pin])];
      const unpin = parseStrFlag(rest, "--unpin-local");
      if (unpin) next.pinnedLocal = next.pinnedLocal.filter((x) => x !== unpin);
      let saved = writeGuardPolicy({ ...next, updatedAt: new Date().toISOString() });
      if (hubCfg) {
        const remote = await putGuardPolicy(hubCfg, saved).catch(() => null);
        if (remote) saved = writeGuardPolicy(remote);
      }
      if (json) console.log(JSON.stringify(saved, null, 2));
      else console.log(`Saved guard dials for ${host}: CPU=${d.cpuCapPct}% RAM=${d.ramCapPct}% spill=${d.spillCpuPct}%/${d.spillRamPct}% threads=${d.threadCapPct}% normalizer=${saved.normalizerMode}`);
      return 0;
    }

    if (sub === "sync") {
      let policy = readGuardPolicy();
      if (hubCfg) {
        const remote = await getGuardPolicy(hubCfg).catch(() => null);
        if (remote) policy = writeGuardPolicy(remote);
      }
      const metrics = collectGuardMetrics();
      const pushed = hubCfg ? await postGuardMetrics(hubCfg, metrics).catch(() => null) : null;
      if (json) console.log(JSON.stringify({ policy, pushed: Boolean(pushed), metrics }, null, 2));
      else console.log(`Guard synced (${policy.normalizerMode}); pushed ${metrics.totalJobs} jobs (${metrics.envFailCount} env failures) to hub: ${pushed ? "ok" : "local-only"}`);
      return 0;
    }

    if (sub === "calibrate") {
      const capsRaw = parseStrFlag(rest, "--caps");
      const caps = capsRaw ? capsRaw.split(",").map((x) => Number(x.trim())).filter((n) => Number.isFinite(n) && n >= 25 && n <= 100) : [50, 65, 75, 85, 100];
      const burnMs = parseNumFlag(rest, "--ms", 500, 10_000) ?? 2000;
      if (!json) console.log(`Calibrating ${os.hostname()} (${os.cpus().length} cores) across CPU caps [${caps.join("%, ")}%] (${burnMs} ms each)...`);
      const cal = await runCalibration({ caps, burnMs });
      const metrics = collectGuardMetrics({ calibration: cal });
      if (hubCfg) await postGuardMetrics(hubCfg, metrics).catch(() => null);
      if (json) console.log(JSON.stringify(cal, null, 2));
      else {
        for (const pt of cal.points) {
          const smooth = pt.wakeP99Ms != null ? ` wake_p99=${pt.wakeP99Ms.toFixed(1)}ms drops=${pt.droppedFrames ?? 0}` : "";
          console.log(`  cap=${String(pt.capPct).padStart(3)}% -> actual_host_cpu=${pt.actualHostCpuPct.toFixed(1).padStart(5)}%${smooth} (${pt.wallS.toFixed(2)}s)`);
        }
      }
      return 0;
    }

    console.error(`compute guard: unknown subcommand "${sub}"\n${USAGE}`);
    return 2;
  } catch (e) {
    console.error(`compute guard: ${e.message}`);
    return 2;
  }
}
