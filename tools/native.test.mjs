// Tests for native.mjs: every C# source belongs to the helper built from it, nothing outside native.mjs decides where a
// helper comes from, a stale exe is rebuilt before it runs, and a rebuild while the old exe still runs swaps it in.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync, utimesSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { HELPERS, nativeExe, staleness } from "./native.mjs";
import { premise } from "./premise.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const onWindows = premise("os=windows", import.meta.url);

test("every .cs next to a helper is compiled into it: a new source cannot be left out of the rebuild rule", () => {
  const listed = new Set(Object.values(HELPERS).flatMap((h) => h.sources));
  for (const dir of new Set(Object.values(HELPERS).map((h) => path.dirname(h.exe)))) {
    const cs = readdirSync(path.join(ROOT, dir)).filter((f) => f.endsWith(".cs")).map((f) => `${dir}/${f}`);
    assert.deepEqual(cs.filter((f) => !listed.has(f)), [], `${dir}: C# files no helper builds (add them to HELPERS in tools/native.mjs)`);
  }
  for (const h of Object.values(HELPERS)) for (const s of h.sources) assert.ok(existsSync(path.join(ROOT, s)), `${s} is listed but missing`);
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

onWindows.gate(test)("a source newer than the exe makes it stale, and nativeExe rebuilds it before anyone runs it", () => {
  const src = path.join(ROOT, "tools/compute/specs.cs");
  const now = new Date();
  utimesSync(src, now, now);
  assert.match(staleness("pc-probe") ?? "", /older than tools\/compute\/specs\.cs/);
  const exe = nativeExe("pc-probe");
  assert.equal(staleness("pc-probe"), null);
  assert.ok(statSync(exe).mtimeMs >= statSync(src).mtimeMs);
  assert.match(spawnSync(exe, ["specs"], { encoding: "utf8" }).stdout, /"physicalCores":\d+/, "the rebuilt exe has today's subcommands");
});

onWindows.gate(test)("a rebuild while the stale exe still runs (the broker's watcher) moves it aside and puts the new one in place", async () => {
  const exe = nativeExe("pc-probe");
  const running = spawn(exe, ["watch"], { stdio: ["pipe", "pipe", "ignore"] });
  await new Promise((r) => running.stdout.once("data", r)); // its first table: it is running
  const now = new Date();
  utimesSync(path.join(ROOT, "tools/compute/watch.cs"), now, now);
  const r = spawnSync(process.execPath, [path.join(ROOT, "tools/native.mjs"), "build", "pc-probe"], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /rebuilt/);
  assert.equal(staleness("pc-probe"), null);
  assert.equal(spawnSync(exe, ["specs"]).status, 0, "the new exe runs while the old one still does");
  running.stdin.end();
  await new Promise((r) => running.on("exit", r));
});
