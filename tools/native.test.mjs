// Tests for native.mjs: every C# source belongs to the helper built from it, nothing outside native.mjs decides where a
// helper comes from, a stale exe is rebuilt before it runs, and a rebuild while the old exe still runs swaps it in.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import os from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build, HELPERS } from "./native.mjs";
import { premise } from "./premise.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const onWindows = premise("os=windows", import.meta.url);

onWindows.gate(test)("a built Blood helper is reused on the next supervisor launch", (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "compute-supervisor-copy-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const out = path.join(dir, "supervisor.exe");
  assert.equal(build("win-supervise", out).built, true);
  assert.equal(build("win-supervise", out).built, false);
});

test("every .cs next to a helper (and every .blood/.c in a Blood helper's dir) is compiled into it: a new source cannot be left out of the rebuild rule", () => {
  const listed = new Set(Object.values(HELPERS).flatMap((h) => h.sources));
  for (const dir of new Set(Object.values(HELPERS).map((h) => path.dirname(h.exe)))) {
    const cs = readdirSync(path.join(ROOT, dir)).filter((f) => f.endsWith(".cs")).map((f) => `${dir}/${f}`);
    assert.deepEqual(cs.filter((f) => !listed.has(f)), [], `${dir}: C# files no helper builds (add them to HELPERS in tools/native.mjs)`);
  }
  for (const h of Object.values(HELPERS)) {
    if (h.kind === "blood" && h.dir) {
      const srcDir = h.dir.replace(/\\/g, "/");
      const files = readdirSync(path.join(ROOT, srcDir))
        .filter((f) => !f.startsWith(".") && (f.endsWith(".blood") || f.endsWith(".c")))
        .map((f) => `${srcDir}/${f}`);
      assert.deepEqual(files.filter((f) => !listed.has(f)), [], `${srcDir}: Blood/C files not listed in HELPERS in tools/native.mjs`);
    }
    for (const s of h.sources) assert.ok(existsSync(path.join(ROOT, s)), `${s} is listed but missing`);
  }
});

test("no other code builds a helper or names its exe path: everything goes through nativeExe()", () => {
  // A second copy of the rule is how it drifted (Dec 14): benches checked 2 of pc-probe's 5 sources, latency.ts 3.
  const allowed = new Set(["tools/native.mjs", "tools/compute/build.cmd", "tools/compute-pool/build-supervise.cmd", "tools/compute-pool/supervise.mjs", "tools/compute.mjs", "tools/compute-pool/init.mjs"]);
  const walk = (d) =>
    readdirSync(d, { withFileTypes: true }).flatMap((e) =>
      e.isDirectory() ? (["node_modules", ".git"].includes(e.name) || e.name.startsWith(".") ? [] : walk(path.join(d, e.name))) : /\.(?:[cm]?[jt]s|cmd)$/.test(e.name) && !/\.test\./.test(e.name) ? [path.join(d, e.name)] : [],
    );
  const offenders = [...walk(path.join(ROOT, "tools")), ...walk(path.join(ROOT, "scripts"))]
    .map((f) => path.relative(ROOT, f).replace(/\\/g, "/"))
    .filter((f) => !allowed.has(f))
    .filter((f) => /path\.join\([^)]*"pc-probe\.exe"\)|path\.join\([^)]*"win-supervise\.exe"\)|fresh\(PROBE/.test(readFileSync(path.join(ROOT, f), "utf8")));
  // pc-sandbox is staged without the repo (it keeps its own build.cmd and finds a staged pc-probe.exe first).
  assert.deepEqual(offenders.filter((f) => !f.startsWith("tools/pc-sandbox/")), []);
});

// Exercise a real rebuild without invalidating the live helper used by
// concurrent placements, the desktop and every other test process.
async function probeFixture(t) {
  const root = mkdtempSync(path.join(os.tmpdir(), "compute-native-"));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  mkdirSync(path.join(root, "tools/compute"), { recursive: true });
  for (const file of ["tools/native.mjs", ...HELPERS["pc-probe"].sources]) {
    copyFileSync(path.join(ROOT, file), path.join(root, file));
  }
  const native = await import(pathToFileURL(path.join(root, "tools/native.mjs")).href);
  const exe = native.nativeExe("pc-probe");
  return { root, exe, ...native };
}

onWindows.gate(test)("a source newer than the exe makes it stale, and nativeExe rebuilds it before anyone runs it", async (t) => {
  const { root, nativeExe, staleness } = await probeFixture(t);
  const src = path.join(root, "tools/compute/specs.cs");
  const now = new Date();
  utimesSync(src, now, now);
  assert.match(staleness("pc-probe") ?? "", /older than tools\/compute\/specs\.cs/);
  const exe = nativeExe("pc-probe");
  assert.equal(staleness("pc-probe"), null);
  assert.ok(statSync(exe).mtimeMs >= statSync(src).mtimeMs);
  assert.match(spawnSync(exe, ["specs"], { encoding: "utf8" }).stdout, /"physicalCores":\d+/, "the rebuilt exe has today's subcommands");
});

onWindows.gate(test)("a rebuild while the stale exe still runs (the broker's watcher) moves it aside and puts the new one in place", async (t) => {
  const { root, exe, staleness } = await probeFixture(t);
  const running = spawn(exe, ["watch"], { stdio: ["pipe", "pipe", "ignore"] });
  t.after(() => running.kill());
  await new Promise((r) => running.stdout.once("data", r)); // its first table: it is running
  const now = new Date();
  utimesSync(path.join(root, "tools/compute/watch.cs"), now, now);
  const r = spawnSync(process.execPath, [path.join(root, "tools/native.mjs"), "build", "pc-probe"], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /rebuilt/);
  assert.equal(staleness("pc-probe"), null);
  assert.equal(spawnSync(exe, ["specs"]).status, 0, "the new exe runs while the old one still does");
  running.stdin.end();
  await new Promise((r) => running.on("exit", r));
});
