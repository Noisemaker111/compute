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
  "win-supervise": {
    kind: "cargo",
    exe: "tools/compute-pool/win-supervise.exe",
    manifest: "tools/compute-supervise/Cargo.toml",
    bin: "compute-supervise",
    sources: [
      "tools/compute-supervise/Cargo.toml",
      "tools/compute-supervise/src/main.rs",
      "tools/compute-supervise/src/b64.rs",
      "tools/compute-supervise/src/direct.rs",
      "tools/compute-supervise/src/sieve.rs",
      "tools/compute-supervise/src/stack.rs",
      "tools/compute-supervise/src/symbol.rs",
      "tools/compute-supervise/src/win_job.rs",
      "tools/compute-supervise/src/work_cap.rs",
      "tools/compute-supervise/src/rotating_log.rs",
      "tools/compute-supervise/src/win_stack.rs",
      "tools/compute-supervise/src/linux_sup.rs",
      "tools/compute-supervise/src/linux_stack.rs",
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
    if (h.kind === "cargo") {
      const manifestAbs = abs(h.manifest);
      const cargo = process.platform === "win32" ? "cargo.exe" : "cargo";
      const env = { ...process.env, CARGO_BUILD_JOBS: process.env.CARGO_BUILD_JOBS || "4" };
      execFileSync(cargo, ["build", "--release", "--manifest-path", manifestAbs, "--bin", h.bin], { stdio: ["ignore", "pipe", "pipe"], windowsHide: true, env });
      const targetDir = process.env.CARGO_TARGET_DIR ? path.resolve(process.env.CARGO_TARGET_DIR) : path.join(path.dirname(manifestAbs), "target");
      const builtBin = path.join(targetDir, "release", `${h.bin}${process.platform === "win32" ? ".exe" : ""}`);
      copyFileSync(builtBin, tmp);
      // Windows preserves the cached Cargo artifact's mtime. Record when this
      // copy was validated, or a newer build manifest triggers Cargo on every call.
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
