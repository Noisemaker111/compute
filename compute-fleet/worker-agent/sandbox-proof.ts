// sandbox-proof — live proof of the worker's Linux job sandbox: runs real jobs through compute-worker.mjs's runJob in a
// throwaway /tmp state dir and checks 0 ghost processes (a `setsid -f sleep` that escapes its parent) after a normal
// exit, a cancel and a worker stop, plus a byte-identical copy-on-write store with timed overlay mounts.
// Usage (Linux host with the worker's prerequisites, e.g. `ssh t3-host`):  bun worker-agent/sandbox-proof.ts [--json]
// Exit 0 = every check passed. Everything it makes lives in one mkdtemp dir that is removed at exit.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

if (process.platform !== "linux") {
  console.error("sandbox-proof: Linux only (Windows is proven by worker-agent/sandbox.test.ts)");
  process.exit(2);
}

const root = mkdtempSync(path.join(os.tmpdir(), "cw-sandbox-proof-"));
process.env.COMPUTE_WORKER_DIR = root;
const tag = 3000 + (process.pid % 900); // ghost `sleep` durations unique to this run, so pgrep never sees anyone else's
const t0 = performance.now();
const log = (s: string) => console.log(`[${((performance.now() - t0) / 1000).toFixed(2)}s] ${s}`);

const mountMs: number[] = [];
const origLog = console.log.bind(console);
console.log = (...a: unknown[]) => {
  const m = /mount ([\d.]+) ms\)/.exec(String(a[0]));
  if (m) mountMs.push(Number(m[1]));
  origLog(...a);
};

const W = await import("./compute-worker.mjs");
const results: { check: string; ok: boolean; detail: string }[] = [];
const check = (name: string, ok: boolean, detail = "") => {
  results.push({ check: name, ok, detail });
  log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` (${detail})` : ""}`);
};

function ghosts(secs: number) {
  try {
    return Number(execFileSync("pgrep", ["-u", String(process.getuid?.()), "-fc", `^sleep ${secs}$`], { encoding: "utf8" }).trim());
  } catch {
    return 0; // pgrep exits 1 when nothing matches
  }
}

function manifest(dir: string) {
  const h = createHash("sha256");
  const walk = (rel: string) => {
    for (const e of readdirSync(path.join(dir, rel), { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) walk(r);
      else h.update(r).update("\0").update(readFileSync(path.join(dir, r))).update("\0");
    }
  };
  walk("");
  return h.digest("hex");
}

function scopes(prefix: string) {
  try {
    return execFileSync("systemctl", ["--user", "list-units", "--plain", "--no-legend", "--all", `${prefix}*`], { encoding: "utf8" }).trim().split("\n").filter(Boolean).length;
  } catch {
    return -1;
  }
}

function fakeHub() {
  const msgs: Record<string, unknown>[] = [];
  const waiters: { pred: (m: Record<string, unknown>) => boolean; resolve: () => void }[] = [];
  return {
    msgs,
    ws: {
      readyState: 1,
      send(s: string) {
        const m = JSON.parse(s);
        msgs.push(m);
        for (const w of [...waiters]) if (w.pred(m)) (waiters.splice(waiters.indexOf(w), 1), w.resolve());
      },
    },
    waitFor(pred: (m: Record<string, unknown>) => boolean) {
      if (msgs.some(pred)) return Promise.resolve();
      return new Promise<void>((resolve) => waiters.push({ pred, resolve }));
    },
    text(jobId: string, stream: string) {
      return msgs.filter((m) => m.jobId === jobId && m.type === "job_chunk" && m.stream === stream).map((m) => m.data).join("");
    },
    exit(jobId: string) {
      return msgs.find((m) => m.jobId === jobId && m.type === "job_exit")?.code;
    },
  };
}

try {
  if (globalThis.WebSocket?.OPEN !== 1) throw new Error("runtime has no WebSocket global");
  await W.initSandbox();
  const info = W.sandboxInfo();
  log(`host: ${JSON.stringify(info)}`);
  check("systemd user manager available for job scopes", info.hasUserSystemd);

  // Negative control: the same escape outside any sandbox really does leave a ghost, so the 0s below mean something.
  execFileSync("bash", ["-c", `setsid -f sleep ${tag + 20}`], { stdio: "ignore" });
  const control = ghosts(tag + 20);
  execFileSync("pkill", ["-u", String(process.getuid?.()), "-f", `^sleep ${tag + 20}$`]);
  check("negative control: an unsandboxed setsid child survives its parent", control === 1, `${control} ghost, then killed`);
  W.setLimits({ enabled: true, maxCores: 2, maxCpuPct: 100, maxRamGb: 2, gpuMode: "off", maxVramGb: 0, minFreeDiskGb: 1, maxDiskGb: 10 });

  // A shared read-only store: 2,000 small sources plus two 32 MB artifacts.
  const store = path.join(root, "store", "proof-repo");
  mkdirSync(path.join(store, "src"), { recursive: true });
  for (let i = 0; i < 2000; i++) writeFileSync(path.join(store, "src", `f${String(i).padStart(4, "0")}.txt`), `${"x".repeat(4090)}${i}\n`);
  for (let i = 0; i < 2; i++) writeFileSync(path.join(store, `big${i}.bin`), Buffer.alloc(32 * 1024 * 1024, i + 1));
  const before = manifest(store);
  log(`store: 2,002 files, sha256 ${before.slice(0, 16)}`);

  const workDir = path.join(root, "work");
  const leftoverDirs = () => (existsSync(workDir) ? readdirSync(workDir).length : 0);
  const mountsLeft = () => readFileSync("/proc/self/mountinfo", "utf8").split("\n").filter((l) => l.includes(root)).length;

  // 1. Normal exit: the command returns while its `setsid -f` child would sleep on.
  {
    const hub = fakeHub();
    const jobId = "proof-exit";
    const cmd = [
      `setsid -f sleep ${tag}`,
      "echo edited >> src/f0001.txt",
      "rm src/f0002.txt",
      "echo new > new.txt",
      "cat big0.bin > /dev/null",
      "echo tail >> big1.bin",
      `test "$(head -c 4 src/f0003.txt)" = xxxx && echo store-visible`,
    ].join(" && ");
    const ts = performance.now();
    const entry = await W.runWorkerJob({ jobId, name: "proof-repo", cmd }, hub.ws);
    await entry.done;
    const ms = performance.now() - ts;
    check("normal exit: job saw the store through the overlay", hub.text(jobId, "stdout").includes("store-visible"), hub.text(jobId, "stderr").trim().slice(0, 200));
    check("normal exit: exit code 0", hub.exit(jobId) === 0, `code ${hub.exit(jobId)}`);
    check("normal exit: leftover setsid child was stopped and reported", /stopped 1 process/.test(hub.text(jobId, "stderr")), hub.text(jobId, "stderr").trim());
    check("normal exit: 0 ghost processes", ghosts(tag) === 0, `${ghosts(tag)} alive, job ${ms.toFixed(0)} ms end to end`);
    check("normal exit: store byte-identical after edits, deletes and a big-file append", manifest(store) === before);
    check("normal exit: overlay unmounted and job dir wiped", mountsLeft() === 0 && leftoverDirs() === 0, `${mountsLeft()} mounts, ${leftoverDirs()} dirs`);
  }

  // 2. Cancel: the job and its escaped child are both still running when the hub cancels.
  {
    const hub = fakeHub();
    const jobId = "proof-cancel";
    const entry = await W.runWorkerJob({ jobId, name: "proof-repo", cmd: `setsid -f sleep ${tag + 1}; echo ready; sleep ${tag + 2}` }, hub.ws);
    await hub.waitFor((m) => m.jobId === jobId && m.type === "job_chunk" && String(m.data).includes("ready"));
    check("cancel: ghost and job alive before cancel", ghosts(tag + 1) === 1 && ghosts(tag + 2) === 1, `${ghosts(tag + 1)} + ${ghosts(tag + 2)}`);
    const ts = performance.now();
    await W.cancelJob(jobId);
    await entry.done;
    check("cancel: exit 130", hub.exit(jobId) === 130, `code ${hub.exit(jobId)}`);
    check("cancel: 0 ghost processes", ghosts(tag + 1) + ghosts(tag + 2) === 0, `teardown ${(performance.now() - ts).toFixed(0)} ms`);
    check("cancel: overlay unmounted and job dir wiped", mountsLeft() === 0 && leftoverDirs() === 0);
  }

  // 3. Worker stop: two jobs running, both with escaped children.
  {
    const hub = fakeHub();
    for (const k of [3, 4]) {
      W.runWorkerJob({ jobId: `proof-stop-${k}`, name: k === 3 ? "proof-repo" : "no-store", cmd: `setsid -f sleep ${tag + k}; echo ready; sleep ${tag + 10 + k}` }, hub.ws);
    }
    await Promise.all([3, 4].map((k) => hub.waitFor((m) => m.jobId === `proof-stop-${k}` && String(m.data ?? "").includes("ready"))));
    const ts = performance.now();
    await W.stopAllJobs();
    const alive = [3, 4, 13, 14].reduce((n, k) => n + ghosts(tag + k), 0);
    check("worker stop: 0 ghost processes across 2 jobs", alive === 0, `teardown ${(performance.now() - ts).toFixed(0)} ms`);
    check("worker stop: no job scopes left", scopes(info.scopePrefix) === 0, `${scopes(info.scopePrefix)} units`);
    check("worker stop: overlays unmounted and job dirs wiped", mountsLeft() === 0 && leftoverDirs() === 0);
  }

  check("store byte-identical after all jobs", manifest(store) === before);
  if (info.overlayKind) {
    // Bare mount/unmount cost of a 2,002-file store, 10 times.
    const bare: number[] = [];
    for (let i = 0; i < 10; i++) {
      const d = mkdtempSync(path.join(root, "m-"));
      const p = { lower: store, upper: `${d}/u`, work: `${d}/w`, merged: `${d}/m` };
      for (const x of [p.upper, p.work, p.merged]) mkdirSync(x);
      const [f, a] = W.overlayMountArgv(info.overlayKind, p);
      const s = performance.now();
      execFileSync(f, a);
      bare.push(performance.now() - s);
      const [uf, ua] = W.overlayUnmountArgv(info.overlayKind, p.merged);
      execFileSync(uf, ua);
      rmSync(d, { recursive: true, force: true });
    }
    bare.sort((a, b) => a - b);
    check("overlay mount p50 under 50 ms", bare[5] < 50, `bare mount p50 ${bare[5].toFixed(1)} ms, max ${bare[9].toFixed(1)} ms; in-job mounts ${mountMs.map((x) => x.toFixed(1)).join(", ")} ms`);
  } else {
    check("copy-on-write store available on this host", false, "no kernel overlay (not root) and no fuse-overlayfs");
  }
} catch (err) {
  check("proof ran to the end", false, (err as Error).stack ?? String(err));
} finally {
  await W.stopAllJobs().catch(() => {});
  rmSync(root, { recursive: true, force: true });
  log(`cleanup: ${existsSync(root) ? `could not remove ${root}` : `removed ${root}`}`);
}

const failed = results.filter((r) => !r.ok);
if (process.argv.includes("--json")) origLog(JSON.stringify({ results, mountMs }, null, 2));
log(failed.length ? `${failed.length} of ${results.length} checks FAILED` : `all ${results.length} checks passed`);
process.exit(failed.length ? 1 : 0);
