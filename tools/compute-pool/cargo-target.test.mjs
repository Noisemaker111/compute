// A Windows caller's cargo build keeps its target on a Linux place: the rewrite (cargo-target.mjs), the placement skip of
// Linux places without the cross toolchain (place.mjs / history.mjs crossMissing), and the build products coming back
// through the real remote script (remote.mjs) run by a local bash. No network.
import "./test-env.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { cargoForPlace, configBuild, hostTriple } from "./cargo-target.mjs";
// rmSync here waits for a remote job's after-exit cleanup before deleting (a plain rmSync raced it: ENOTEMPTY).
import { rmTree as rmSync } from "./fixtures/settle.mjs";
import { crossMissing } from "./history.mjs";
import { runJob } from "./job.mjs";
import { buildCandidates, parseNeed } from "./place.mjs";
import { applyOutputs, remoteScript, runOverSsh } from "./remote.mjs";
import { gitSnapshot } from "./workspace.mjs";
import { premise } from "../premise.mjs";
// What each gated test needs from the machine (premise.mjs): where it does not hold, the test is reported not run.
const on_bash = premise("bash", import.meta.url);

const MSVC = "x86_64-pc-windows-msvc";
const cwd = path.resolve(os.tmpdir(), "cargo-target-repo");
const none = () => null;
const at = (cmd, extra = {}) => cargoForPlace(cmd, { hostTriple: MSVC, placeOs: "linux", cwd, env: {}, readFile: none, cargoHome: null, ...extra });

test("compile-only subcommands with no --target build for the caller's triple with cargo-xwin", () => {
  for (const sub of ["check", "build", "clippy", "doc", "rustc"]) {
    const r = at(`cargo ${sub} --manifest-path installer/Cargo.toml`);
    assert.equal(r.cmd, `cargo xwin ${sub} --target ${MSVC} --manifest-path installer/Cargo.toml`);
    assert.deepEqual(r.needs, [{ tool: "cargo-xwin", target: MSVC }]);
    assert.equal(r.whole, true);
  }
  assert.equal(at("cargo b").cmd, `cargo xwin build --target ${MSVC}`);
  assert.equal(at("cargo c -p x").cmd, `cargo xwin check --target ${MSVC} -p x`);
});

test("ENV=VAL prefixes, cargo +toolchain and global options keep their meaning", () => {
  assert.equal(at("RUSTFLAGS='-D warnings' cargo build").cmd, `RUSTFLAGS='-D warnings' cargo xwin build --target ${MSVC}`);
  assert.equal(at("cargo +nightly check").cmd, `cargo +nightly xwin check --target ${MSVC}`);
  assert.equal(at("cargo --locked -q build --release").cmd, `cargo xwin build --target ${MSVC} --locked -q --release`);
  assert.equal(at("cargo --color always build").cmd, `cargo xwin build --target ${MSVC} --color always`);
});

test("an explicit --target: msvc uses the cross toolchain as typed, windows-gnu and linux stay as they are", () => {
  for (const t of [`--target ${MSVC}`, `--target=${MSVC}`, "--target aarch64-pc-windows-msvc"]) {
    const r = at(`cargo build ${t} --manifest-path a/Cargo.toml`);
    assert.equal(r.cmd, `cargo xwin build ${t} --manifest-path a/Cargo.toml`);
    assert.equal(r.builds[0].local, `${t.split(/[ =]/)[1]}/debug`);
  }
  assert.equal(at("cargo build --target x86_64-pc-windows-gnu"), null);
  assert.equal(at("cargo build --target=x86_64-unknown-linux-gnu"), null);
});

test("test, run, bench and nextest with no --target stay native", () => {
  for (const c of ["cargo test --lib", "cargo run", "cargo bench", "cargo nextest run", "cargo t", "cargo fmt --check"]) assert.equal(at(c), null, c);
});

test("several segments: only the compile segments change", () => {
  const r = at("cd installer && cargo check && cargo test");
  assert.equal(r.cmd, `cd installer && cargo xwin check --target ${MSVC} && cargo test`);
  assert.equal(r.whole, false);
  const piped = at("cargo build 2>&1 | tail -5");
  assert.equal(piped.cmd, `cargo xwin build --target ${MSVC} 2>&1 | tail -5`);
  assert.equal(piped.whole, true);
  assert.equal(piped.builds[0].dir, ".");
  assert.equal(at("cd installer && cargo build").builds[0].dir, "installer");
  assert.equal(at("npm ci; cargo build").whole, false);
});

test("an uncertain parse is left untouched", () => {
  for (const c of [
    "bash -c 'cargo build'",
    "timeout 600 cargo build",
    "cargo build $(echo --release)",
    "(cd x && cargo build)",
    "cargo build &",
    "cargo -C x build",
    "cargo build --target $T",
    "cargo build --target x86_64-pc-windows-msvc --target x86_64-unknown-linux-gnu",
    "CARGO_BUILD_TARGET=x86_64-pc-windows-msvc cargo build",
    "cargo build --config build.target=\"x\"",
    "cargo build --target my-target.json",
    "cargo build --manifest-path C:/x/Cargo.toml",
    "cargo build 'unclosed",
    "cd $HOME && cargo build",
  ]) assert.equal(at(c), null, c);
});

test("Windows place, Linux caller and gnu caller: unchanged", () => {
  assert.equal(at("cargo build", { placeOs: "windows" }), null);
  assert.equal(at("cargo build", { hostTriple: "x86_64-unknown-linux-gnu" }), null);
  assert.equal(at("cargo build", { hostTriple: "x86_64-pc-windows-gnu" }), null);
  assert.equal(at("cargo build", { hostTriple: null }), null);
});

test(".cargo/config.toml build.target is the target; a non-msvc one is cargo's own business", () => {
  const cfg = (text) => (f) => (f === path.join(cwd, ".cargo", "config.toml") ? text : null);
  const r = at("cargo build", { readFile: cfg(`[build]\ntarget = "${MSVC}"\n`) });
  assert.equal(r.cmd, `cargo xwin build --target ${MSVC}`);
  assert.equal(r.builds[0].local, `${MSVC}/debug`); // a configured target writes under <triple>/, as a typed one does
  assert.equal(at("cargo build", { readFile: cfg('build.target = "wasm32-unknown-unknown"') }), null);
  assert.equal(at("cargo build", { readFile: cfg('[build]\ntarget = ["a", "b"]') }), null);
  assert.deepEqual(configBuild('[target.x]\nrustflags = ["-L", "x"]\n[build]\nrustc-wrapper = "kache"\ntarget-dir = "out"'), { targetDir: "out" });
});

test("build products: where a local build puts them (profile, typed target, target dir)", () => {
  assert.deepEqual(at("cargo build --release -p a").builds[0], { dir: ".", manifest: null, typedTargetDir: null, localTargetDir: null, sub: `${MSVC}/release`, local: "release" });
  assert.equal(at("cargo build --profile fast").builds[0].local, "fast");
  assert.equal(at("cargo rustc --profile=test").builds[0].local, "debug");
  assert.equal(at("cargo build --target-dir out").builds[0].localTargetDir, path.join(cwd, "out"));
  assert.equal(at("cargo build", { env: { CARGO_TARGET_DIR: "D:/t" } }).builds[0].localTargetDir, path.resolve(cwd, "D:/t"));
  assert.deepEqual(at("cargo check").builds, []);
  assert.deepEqual(at("cargo clippy -- -D warnings").builds, []);
});

test("hostTriple reads rustup's default host, else asks rustc", () => {
  assert.equal(hostTriple({ home: "/h", env: {}, readFile: () => 'version = "12"\ndefault_host_tuple = "x86_64-pc-windows-msvc"\n' }), MSVC);
  assert.equal(hostTriple({ home: "/h", env: {}, readFile: () => { throw new Error("no"); }, rustc: () => "rustc 1\nhost: aarch64-pc-windows-msvc\n" }), "aarch64-pc-windows-msvc");
});

// ---- placement ----

const vpsProbe = (tools, rustTargets) => ({ hosts: { vps: { tools, rustTargets } } });
const capable = vpsProbe({ cargo: "1.99", "cargo-xwin": "0.24.2" }, [MSVC, "x86_64-unknown-linux-gnu"]);
const reachableVps = { reachable: true, cores: 16, load1: 1, ramAvailGb: 40, ramTotalGb: 64, diskFreeGb: 200 };
const idlePc = (extra = {}) => ({ local: true, cores: 16, cpuPct: 5, ramFreeGb: 40, diskFreeGb: 200, activeGames: [], gpuApps: [], heavyLocal: [], gpu: null, ...extra });
const off = { available: false, error: "off" };
const snap = (extra = {}) => ({ vps: reachableVps, fleetNodes: [], boat: off, colab: off, gcp: off, pc: idlePc(), thisHost: "pc", ...extra });
const needs = [{ tool: "cargo-xwin", target: MSVC }];

test("crossMissing: only a probe that saw cargo-xwin and the target counts", () => {
  assert.equal(crossMissing(needs, "vps", capable), null);
  assert.match(crossMissing(needs, "vps", vpsProbe({ cargo: "1" }, [MSVC])), /no cargo-xwin to build for x86_64-pc-windows-msvc/);
  assert.match(crossMissing(needs, "vps", vpsProbe({ "cargo-xwin": "0.24" }, ["x86_64-unknown-linux-gnu"])), /no Rust x86_64-pc-windows-msvc target/);
  assert.match(crossMissing(needs, "boat", capable), /never probed/);
});

test("a Linux place without the cross toolchain is skipped with a reason; vps with it is offered first", () => {
  const without = buildCandidates(parseNeed("cpu"), snap({ cross: needs, caps: vpsProbe({ cargo: "1" }, []) }));
  assert.deepEqual(without.candidates.map((c) => c.place), ["pc"]);
  assert.ok(without.notes.some((n) => /^vps: it has no cargo-xwin/.test(n)), without.notes.join("\n"));
  const withIt = buildCandidates(parseNeed("cpu"), snap({ cross: needs, caps: capable }));
  assert.deepEqual(withIt.candidates.map((c) => c.place), ["vps", "pc"]);
  // A game on the PC and no capable Linux place: nothing can take it, so the job is refused with the reasons.
  const gaming = buildCandidates(parseNeed("cpu"), snap({ cross: needs, caps: vpsProbe({}, []), pc: idlePc({ activeGames: [{ name: "ShooterGame" }] }) }));
  assert.deepEqual(gaming.candidates, []);
  assert.ok(gaming.notes.some((n) => /pc: a game is active/.test(n)));
  // A Linux fleet machine is skipped too; a Windows one runs the command as typed.
  const node = (id, platform) => ({ id, label: id, online: true, caps: [], hardware: { hostname: id, platform, cores: 8, ramTotalGb: 32 }, limits: { enabled: true, maxRamGb: 16 }, telemetry: { ramFreeGb: 20 } });
  const fleet = buildCandidates(parseNeed("cpu"), snap({ cross: needs, caps: capable, pc: null, fleetNodes: [node("lin", "linux"), node("win", "win32")] }));
  assert.deepEqual(fleet.candidates.map((c) => c.place), ["vps", "fleet:win"]);
  // A Linux fleet machine never goes through `compute caps`: its own report (facts tools + worker Rust targets) counts.
  const crossLin = { ...node("xlin", "linux"), facts: { tools: { "cargo-xwin": "0.24.2", cargo: "1.99.1" } }, capabilities: { os: "linux", crossTargets: [MSVC] } };
  const noTarget = { ...node("ylin", "linux"), facts: { tools: { "cargo-xwin": "0.24.2" } }, capabilities: { os: "linux", crossTargets: [] } };
  const reported = buildCandidates(parseNeed("cpu"), snap({ cross: needs, caps: vpsProbe({}, []), pc: null, fleetNodes: [crossLin, noTarget] }));
  assert.deepEqual(reported.candidates.map((c) => c.place), ["fleet:xlin"]);
  assert.ok(reported.notes.some((n) => /^fleet:ylin: it has no Rust x86_64-pc-windows-msvc target/.test(n)), reported.notes.join("\n"));
});

test("runJob places a Windows caller's cargo build only where it can be cross-built (dry run, seams)", async () => {
  const sink = { out: () => {}, err: () => {} };
  const job = (caps, s = snap()) => runJob({ need: parseNeed("cpu"), cmdParts: ["cargo build --manifest-path installer/Cargo.toml"], outs: [], sync: false, cwd: os.tmpdir(), dryRun: true, history: { rows: [], caps }, hostTriple: MSVC, sink, decisionsFile: path.join(os.tmpdir(), `ct-dec-${process.pid}.jsonl`) }, s);
  assert.equal((await job(capable)).place, "vps");
  assert.equal((await job(vpsProbe({}, []))).place, "pc");
  assert.equal((await job(vpsProbe({}, []), snap({ pc: idlePc({ activeGames: [{ name: "ShooterGame" }] }) }))).code, 69);
  // A test runs natively on Linux whatever the probe says.
  const t = await runJob({ need: parseNeed("cpu"), cmdParts: ["cargo test --lib"], outs: [], sync: false, cwd: os.tmpdir(), dryRun: true, history: { rows: [], caps: vpsProbe({}, []) }, hostTriple: MSVC, sink }, snap());
  assert.equal(t.place, "vps");
  // Explicit os=linux NEVER hijacks cargo build / clippy into Windows cargo-xwin.
  const linBuild = await runJob({ need: parseNeed("os=linux"), cmdParts: ["cargo build --release"], outs: [], sync: false, cwd: os.tmpdir(), dryRun: true, history: { rows: [], caps: vpsProbe({}, []) }, hostTriple: MSVC, sink }, snap());
  assert.equal(linBuild.place, "vps");
  // The os=linux that --inputs adds is only a place: a Windows caller's build there still cross-builds, so a Linux
  // place without cargo-xwin is passed over and one with it is used.
  const pinned = (caps) => runJob({ need: parseNeed("os=linux"), placeOnlyLinux: true, cmdParts: ["cargo build --release"], outs: [], sync: false, cwd: os.tmpdir(), dryRun: true, history: { rows: [], caps }, hostTriple: MSVC, sink }, snap({ pc: null }));
  assert.equal((await pinned(capable)).place, "vps");
  assert.equal((await pinned(vpsProbe({}, []))).code, 69);
  // Clippy may run natively. Build outputs must match the caller even for a portable manifest.
  const crossDir = mkdtempSync(path.join(os.tmpdir(), "ct-crossplat-"));
  try {
    writeFileSync(path.join(crossDir, "Cargo.toml"), '[package]\nname = "server"\nversion = "0.1.0"\nedition = "2024"\n');
    const clippy = await runJob({ need: parseNeed("cpu"), cmdParts: ["cargo clippy --all-targets"], outs: [], sync: false, cwd: crossDir, dryRun: true, history: { rows: [], caps: vpsProbe({}, []) }, hostTriple: MSVC, sink }, snap());
    assert.equal(clippy.place, "vps");
    const build = await runJob({ need: parseNeed("cpu"), cmdParts: ["cargo build --release"], outs: [], sync: false, cwd: crossDir, dryRun: true, history: { rows: [], caps: vpsProbe({}, []) }, hostTriple: MSVC, sink }, snap());
    assert.equal(build.place, "pc");
    const capableBuild = await runJob({ need: parseNeed("cpu"), cmdParts: ["cargo build --release"], outs: [], sync: false, cwd: crossDir, dryRun: true, history: { rows: [], caps: capable }, hostTriple: MSVC, sink }, snap());
    assert.equal(capableBuild.place, "vps");
    writeFileSync(path.join(crossDir, "Cargo.toml"), '[package]\nname = "win-installer"\n[target.\'cfg(windows)\'.dependencies]\nwindows-sys = "0.59"\n');
    const winBuild = await runJob({ need: parseNeed("cpu"), cmdParts: ["cargo build --release"], outs: [], sync: false, cwd: crossDir, dryRun: true, history: { rows: [], caps: vpsProbe({}, []) }, hostTriple: MSVC, sink }, snap());
    assert.equal(winBuild.place, "pc");
  } finally {
    rmSync(crossDir, { recursive: true, force: true });
  }
});

// ---- build products back through the real remote script ----

const gitBash = process.platform === "win32" ? path.join(process.env.ProgramFiles || "C:\\Program Files", "Git", "bin", "bash.exe") : "bash";
const sh = (p) => (process.platform === "win32" ? p.replace(/\\/g, "/") : p);
// A stand-in cargo: `locate-project` answers like cargo for a crate that is its own workspace, `xwin build` writes an
// .exe and a .dll where cargo-xwin would, plus files that must not come back.
const FAKE_CARGO = String.raw`cargo() {
  if [ "$1" = locate-project ]; then
    m=Cargo.toml; while [ $# -gt 0 ]; do [ "$1" = --manifest-path ] && m=$2; shift; done
    echo "$PWD/$(dirname "$m")/Cargo.toml" | sed 's,/\./,/,'; return 0
  fi
  [ "$1" = xwin ] || { echo "fake cargo: not cross-built: $*" >&2; return 3; }
  t= p=debug; shift 2
  while [ $# -gt 0 ]; do case $1 in --target) t=$2; shift;; --release) p=release;; esac; shift; done
  d="$CARGO_TARGET_DIR/$t/$p"; mkdir -p "$d/deps"
  printf 'MZfake-exe' > "$d/app.exe"; printf 'MZfake-dll' > "$d/helper.dll"; echo pdb > "$d/app.pdb"; echo dep > "$d/deps/app-1234.exe"
}
export -f cargo`;

async function crossBuild(typed, empty = false) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "ct-repo-"));
  const cache = mkdtempSync(path.join(os.tmpdir(), "ct-cache-"));
  const git = (...a) => execFileSync("git", ["-C", dir, "-c", "user.email=t@t", "-c", "user.name=t", ...a], { stdio: "ignore" });
  try {
    execFileSync("git", ["init", "-q", "-b", "main", dir]);
    mkdirSync(path.join(dir, "installer", "src"), { recursive: true });
    writeFileSync(path.join(dir, "Cargo.toml"), "[workspace]\nexclude = [\"installer\"]\n");
    writeFileSync(path.join(dir, "installer", "Cargo.toml"), "[workspace]\n[package]\nname = \"app\"\n");
    writeFileSync(path.join(dir, ".gitignore"), "target/\n");
    git("add", "-A");
    git("commit", "-qm", "base");
    const plan = cargoForPlace(`cargo build${typed ? ` --target ${MSVC}` : ""} --manifest-path installer/Cargo.toml`, { hostTriple: MSVC, placeOs: "linux", cwd: dir, env: {}, readFile: none, cargoHome: null });
    const ws = await gitSnapshot(dir);
    const id = `cj-ct${process.pid}${typed ? "t" : "n"}`;
    const fake = empty ? FAKE_CARGO.replace("mkdir -p", "return 0; mkdir -p") : FAKE_CARGO;
    const script = `command -v setsid >/dev/null || setsid() { "$@"; }\n${fake}\n` + remoteScript({
      id, nonce: "ct1", tarBytes: ws.tgz.length, cmd: plan.cmd, rel: ws.rel, builds: plan.builds,
      git: { key: ws.key, head: ws.head, branch: ws.branch, deleted: ws.deleted }, base: `${sh(cache)}/jobs`, cache: sh(cache),
    });
    const err = [];
    const r = await runOverSsh({ id, sshArgs: [], script, tgz: ws.tgz, env: process.env, out: () => {}, err: (l) => err.push(l), onNeed: (tips) => ws.packFor(tips).pack, transport: [gitBash, "-c"] });
    if (empty) {
      assert.equal(r.code, 1, err.join("\n"));
      assert.ok(err.some((line) => line.includes("without any Windows .exe or .dll artifacts")));
      return;
    }
    assert.equal(r.code, 0, err.join("\n"));
    assert.ok(err.some((l) => /compute: cargo: bringing back 2 build product\(s\)/.test(l)), err.join("\n"));
    const back = await applyOutputs(r.outTgz, { dest: dir, root: dir, builds: plan.builds, conflictDir: path.join(cache, "kept") });
    const out = path.join(dir, "installer", "target", ...(typed ? [MSVC, "debug"] : ["debug"]));
    assert.deepEqual(back.built.map((b) => b.path).sort(), [path.join(out, "app.exe"), path.join(out, "helper.dll")]);
    assert.equal(readFileSync(path.join(out, "app.exe"), "latin1").slice(0, 2), "MZ");
    assert.ok(!existsSync(path.join(out, "app.pdb")) && !existsSync(path.join(out, "deps")));
    assert.deepEqual(back.outs, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(cache, { recursive: true, force: true });
  }
}

on_bash.gate(test)("a cross-built cargo build brings its .exe/.dll back to <target>/debug when no --target was typed", () => crossBuild(false));
on_bash.gate(test)("a cross-built cargo build brings its .exe/.dll back to <target>/<triple>/debug when --target was typed", () => crossBuild(true));
on_bash.gate(test)("an artifact build that exits zero with no Windows outputs makes Compute fail", () => crossBuild(false, true));
