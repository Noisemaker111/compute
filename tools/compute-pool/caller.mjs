// A compute run stops when whoever started it is gone, the same way it stops on Ctrl-C.
//
// 2026-12-13: a coding agent cancelled a background `compute --need cpu:16g -- ...` (Claude Code TaskStop). On Windows
// that ends the agent's bash and nothing under it: the `compute` shim's sh.exe and node.exe kept running, no signal
// reached either, and stdout went to a file, so no write ever failed. The job held its GCP VM until someone ran
// `compute stop`. Reproduced on the owner's PC: after TaskStop, sh.exe and node.exe were still alive 20 s later.
//
// The event: the kernel signals a process handle when that process exits. win-supervise.exe --watch-ancestors holds one
// handle per ancestor of this process that is alive now and prints {"t":"gone"} when any of them exits; it exits on
// its own when this process does (it also holds this process's handle), so it never outlives a run. Off Windows a
// killed caller's session hangs up (SIGHUP, which compute.mjs already handles).
import { spawn } from "node:child_process";
import path from "node:path";
import { ensureWinSupervise } from "./supervise.mjs";

/**
 * Calls onGone({ pid, name }) once, if an ancestor of this process exits while it runs. Returns { stop(), ready }:
 * `ready` resolves to the watched ancestors ({ pids, names }) or null when nothing is watched. The watcher never keeps
 * this process alive (unref'd). opts: { pid, platform, exe } are seams for tests.
 */
export function watchCaller(onGone, { pid = process.pid, platform = process.platform, exe, env = process.env } = {}) {
  const none = { stop() {}, ready: Promise.resolve(null) };
  // Git Bash's fork leaves the Windows parent chain broken just above the shim's sh.exe, so the shim names its MSYS
  // ancestors' Windows ids (read from /proc/<pid>/winpid, no process started). Read once and dropped, so the job's own
  // commands do not inherit a caller that is not theirs.
  const extras = String(env.COMPUTE_CALLER_WINPIDS ?? "").split(/\s+/).filter((x) => /^\d+$/.test(x) && Number(x) !== pid);
  delete env.COMPUTE_CALLER_WINPIDS;
  if (platform !== "win32" || env.COMPUTE_WATCH_CALLER === "0") return none;
  const built = exe ? { ok: true, exe } : ensureWinSupervise();
  if (!built.ok) return none;
  const bin = built.exe;
  let child;
  try {
    // cwd: the watcher exits a moment after this process does, so in the caller's folder it pinned that folder past the
    // run (a test removing its temp dir got EPERM under load). Its own exe's folder outlives every run.
    child = spawn(bin, ["--watch-ancestors", String(pid), ...extras], { stdio: ["ignore", "pipe", "ignore"], windowsHide: true, cwd: path.dirname(bin) });
  } catch {
    return none;
  }
  let fired = false;
  let resolveReady;
  const ready = new Promise((r) => (resolveReady = r));
  let buf = "";
  child.on("error", () => resolveReady(null));
  child.on("exit", () => resolveReady(null));
  child.stdout.on("data", (c) => {
    buf += c;
    let nl;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }
      if (msg.t === "watching") resolveReady({ pids: msg.pids, names: msg.names });
      else if (msg.t === "gone" && !fired) {
        fired = true;
        onGone({ pid: msg.pid, name: msg.name });
      }
    }
  });
  child.unref();
  child.stdout.unref?.();
  return {
    ready,
    stop() {
      fired = true;
      try {
        child.kill();
      } catch {}
    },
  };
}
