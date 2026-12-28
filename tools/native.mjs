// native: the one place that knows compute's built Windows helpers, what each is built from, and when a built copy is
// stale. Every caller that runs a helper gets its path from nativeExe(), which rebuilds it first when any source (or this
// list) is newer than the exe, so no test and no command ever runs an old binary.
//
//   node tools/native.mjs build <name|all> [--out <exe>]   build when stale (the build.cmd scripts call this)
//   node tools/native.mjs status                           each helper: fresh, or why it is stale
//
// Why (Dec 14): after a merge pc-probe.exe was older than procs.cs, so pc-top.test ran an exe without `cpu` and failed
// until someone rebuilt it by hand; win-supervise.exe was stale earlier the same day. The freshness rule lived in three
// copies (build-supervise.cmd, latency.ts, the benches' fresh()) and pc-probe's build.cmd had none; each copy listed its
// own sources and two had already drifted (procs.cs, specs.cs missing).
//
// A rebuild compiles to a temp file next to the exe and renames it into place. A running exe cannot be overwritten on
// Windows but can be renamed, so a stale exe that the GPU broker or a compute job still runs is moved aside
// (<exe>.old-<pid>), and the next start runs the new one. Two processes rebuilding at once both end with a fresh exe.
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, readdirSync, renameSync, rmSync, statSync, utimesSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SELF = fileURLToPath(import.meta.url);
const ROOT = path.resolve(path.dirname(SELF), "..");
const CSC = path.join(process.env.WINDIR || "C:\\Windows", "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe");

/** Each helper: its exe and the sources compiled into it (repo-relative). The only list; add a source here. */
export const HELPERS = {
  "pc-probe": {
    kind: "csc",
    exe: "tools/compute/pc-probe.exe",
    sources: ["tools/compute/pc-probe.cs", "tools/compute/smooth.cs", "tools/compute/watch.cs", "tools/compute/console-guard.cs", "tools/compute/procs.cs", "tools/compute/specs.cs", "tools/compute/run-job.cs"],
  },
  "trash-reaper": {
    kind: "blood",
    exe: "tools/compute/trash-reaper.exe",
    dir: "tools/trash-reaper-blood",
    sources: [
      "tools/trash-reaper-blood/package.blood",
      "tools/trash-reaper-blood/main.blood",
      "tools/trash-reaper-blood/toss.blood",
      "tools/trash-reaper-blood/drain.blood",
      "tools/trash-reaper-blood/sys_shim.blood",
      "tools/trash-reaper-blood/sys_shim.c",
      "tools/trash-reaper-blood/trash_reaper_tests.blood",
    ],
  },
  "pc-job": {
    kind: "blood",
    exe: "tools/pc-job-blood/pc-job.exe",
    dir: "tools/pc-job-blood",
    sources: [
      "tools/pc-job-blood/package.blood",
      "tools/pc-job-blood/frames.blood",
      "tools/pc-job-blood/frames_tests.blood",
      "tools/pc-job-blood/games.blood",
      "tools/pc-job-blood/games_tests.blood",
      "tools/pc-job-blood/job.blood",
      "tools/pc-job-blood/job_tests.blood",
      "tools/pc-job-blood/main.blood",
      "tools/pc-job-blood/playing.blood",
      "tools/pc-job-blood/receiver.blood",
      "tools/pc-job-blood/server.blood",
      "tools/pc-job-blood/win32.blood",
    ],
  },
  "win-supervise": {
    kind: "blood",
    exe: "tools/compute-pool/win-supervise.exe",
    dir: "tools/compute-supervise-blood",
    sources: [
      "tools/compute-supervise-blood/package.blood",
      "tools/compute-supervise-blood/b64.blood",
      "tools/compute-supervise-blood/direct.blood",
      "tools/compute-supervise-blood/json_util.blood",
      "tools/compute-supervise-blood/main.blood",
      "tools/compute-supervise-blood/rotating_log.blood",
      "tools/compute-supervise-blood/sieve.blood",
      "tools/compute-supervise-blood/stack.blood",
      "tools/compute-supervise-blood/supervise_tests.blood",
      "tools/compute-supervise-blood/sys_shim.blood",
      "tools/compute-supervise-blood/sys_shim.c",
    ],
  },
};

const abs = (rel) => path.join(ROOT, rel);
const mtime = (f) => (existsSync(f) ? statSync(f).mtimeMs : -1);

/** Why `name`'s exe (or `out`) cannot be trusted to be its current source, or null when it is fresh. */
export function staleness(name, out = abs(HELPERS[name].exe)) {
  const h = HELPERS[name];
  if (!existsSync(out)) return `${h.exe} is not built`;
  const built = mtime(out);
  const newer = [...h.sources, path.relative(ROOT, SELF)].find((s) => mtime(abs(s)) > built);
  return newer ? `${h.exe} is older than ${newer.replace(/\\/g, "/")}` : null;
}

/** Compiles `name` to `out` when it is stale: a temp file renamed into place (moving a running stale exe aside). */
export function build(name, out = abs(HELPERS[name].exe)) {
  const h = HELPERS[name];
  if (!h) throw new Error(`native: unknown helper "${name}" (known: ${Object.keys(HELPERS).join(", ")})`);
  if (!staleness(name, out)) return { built: false, exe: out };
  // Leftovers of earlier swaps: removable once nothing runs them.
  for (const f of readdirSync(path.dirname(out))) {
    if (!f.startsWith(`${path.basename(out)}.old-`)) continue;
    try {
      rmSync(path.join(path.dirname(out), f), { force: true });
    } catch {} // still running: the next build removes it
  }
  const tmp = `${out}.${process.pid}.tmp.exe`;
  try {
    if (h.kind === "blood") {
      const dirAbs = abs(h.dir);
      const blood = process.platform === "win32" ? "blood.exe" : "blood";
      execFileSync(blood, ["build", "--release", "-o", tmp], { cwd: dirAbs, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
      const now = new Date();
      utimesSync(tmp, now, now);
    } else {
      execFileSync(CSC, ["/nologo", "/optimize+", "/target:exe", "/platform:x64", `/out:${tmp}`, ...h.sources.map(abs)], { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    }
  } catch (e) {
    rmSync(tmp, { force: true });
    throw new Error(`native: ${h.exe} did not compile:\n${String(e.stdout ?? "")}${String(e.stderr ?? "")}`.trim());
  }
  try {
    renameSync(tmp, out);
  } catch {
    // The exe runs (the broker's watcher, a job's supervisor): move it aside, then put the new one in its place.
    try {
      renameSync(out, `${out}.old-${process.pid}-${Date.now()}`);
    } catch {}
    try {
      renameSync(tmp, out);
    } catch (e) {
      rmSync(tmp, { force: true });
      if (staleness(name, out)) throw new Error(`native: could not put the rebuilt ${h.exe} in place: ${e.message}`);
      // Another process put a fresh one there first.
    }
  }
  return { built: true, exe: out };
}

/**
 * The path of helper `name`, rebuilt first when stale (Windows only; elsewhere the path, which nothing runs). Costs a few
 * stat calls when fresh. A failed build throws: running the old binary is what this exists to prevent.
 */
export function nativeExe(name) {
  const exe = abs(HELPERS[name].exe);
  if (process.platform !== "win32" || process.env.COMPUTE_NATIVE_NO_BUILD === "1") return exe;
  return build(name, exe).exe;
}

if (process.argv[1] && path.resolve(process.argv[1]) === SELF) {
  const [cmd, which, ...rest] = process.argv.slice(2);
  const outAt = rest.indexOf("--out");
  const out = outAt >= 0 ? path.resolve(rest[outAt + 1]) : undefined;
  if (cmd === "build") {
    for (const name of which === "all" ? Object.keys(HELPERS) : [which]) {
      const r = build(name, out);
      console.log(`${HELPERS[name].exe}: ${r.built ? "rebuilt" : "up to date"}`);
    }
  } else if (cmd === "status") {
    for (const name of Object.keys(HELPERS)) console.log(`${name}: ${staleness(name) ?? "fresh"}`);
  } else {
    console.error("usage: node tools/native.mjs build <name|all> [--out <exe>] | status");
    process.exit(2);
  }
}
