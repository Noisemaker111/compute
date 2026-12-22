import "./compute-pool/test-env.mjs";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import http from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "./compute-pool/fixtures/part-test.mjs"; // split: each compute-*of3.test.mjs stub runs its share of the tests
import { gunzipSync } from "node:zlib";
import { choosePlace } from "../compute-fleet/shared/lease.ts";
import { findVpsNode, localEntry, missingWorkspaceFile, parseColabSessionsFile, parseColabUsage, parseGpuApps, parseRunArgs, parseVpsProbe, pickEnv, pickThread, printStatus, releaseHereUnderLoad, REMOVED_RUN_FLAGS, retryPlan, routeArgs, runWithRetry, withHook, withRepoProfile } from "./compute.mjs";
import { expandEach, substitute, waitSshReady } from "./compute-pool/job.mjs";
import { buildCandidates, gpuCascade, leasedPcCores, leasedVpsCores, mergeRoutingOrder, parseNeed, pcPressure, routingKeyOf, vpsCapacityCores } from "./compute-pool/place.mjs";
import { findDecision, formatWhy, logDecision } from "./compute-pool/decisions.mjs";
import { historyFor, missingTool, needWithHistory, neverStarts, predictSeconds, readCaps } from "./compute-pool/history.mjs";
import { makeRow } from "./compute-pool/ledger.mjs";
import { provenEntry, readProven, recordProof, UNSAFE } from "./compute-pool/proven.mjs";
// rmSync here waits for a remote job's after-exit cleanup before deleting (a plain rmSync raced it: ENOTEMPTY).
import { rmTree as rmSync, settle } from "./compute-pool/fixtures/settle.mjs";
import { commandLine, extractOutputs, MarkerStream, remoteScript, runOverSsh } from "./compute-pool/remote.mjs";
import { gitSnapshot, parseLsFilesEol, parseLsFilesStage, snapshotWorkspace, tarEntries } from "./compute-pool/workspace.mjs";
import { colabSshArgs, startSession } from "./compute-pool/colab.mjs";
import { DEFAULT_GCP } from "./compute-pool/gcp.mjs";
import { catalogLines, filterCatalog, parseCatalogArgs, readImportFile, sortCatalogOffers } from "./compute-pool/catalog.mjs";
import { normalizeCatalogImport } from "../compute-fleet/shared/types.ts";
import { computeStateDir } from "./compute-pool/state-dir.mjs";
import { premise } from "./premise.mjs";
// What each gated test needs from the machine (premise.mjs): where it does not hold, the test is reported not run.
const on_bash = premise("bash", import.meta.url);
const on_os_windows_bash = premise("os=windows,bash", import.meta.url);
const on_os_linux_cmd_python3 = premise("os=linux,cmd:python3", import.meta.url);
const on_os_windows = premise("os=windows", import.meta.url);

// test-env.mjs routes all Compute state files into an empty temp COMPUTE_STATE_DIR (auto-cleaned on exit)
// and sets COMPUTE_ALLOW_REAL_CLOUD=0 so no test ever reads ~/.compute-fleet or spawns real cloud CLIs.
const testFleet = computeStateDir();

const lease = (id, place, extra = {}) => ({ id, place, exclusive: true, ramGb: 0, need: "gpu", thread: "t", host: "pc", pid: 1, cmd: `job ${id}`, startedAt: "2026-12-07T00:00:00Z", ...extra });

const pc = (extra = {}) => ({
  local: true,
  ramFreeGb: 40,
  activeGames: [],
  heavyLocal: [],
  gpuApps: [],
  gpu: { name: "RTX 3070", utilPct: 2, vramUsedMb: 400, vramTotalMb: 8192, tempC: 42 },
  ...extra,
});
const vps = (extra = {}) => ({ reachable: true, cores: 12, load1: 5.3, ramAvailGb: 9.8, diskFreeGb: 131, arkMapsRunning: 6, ...extra });
const vpsNode = { id: "worker-west", label: "vps", online: true, hardware: { hostname: "vps" }, limits: { enabled: true, maxCores: 6, maxRamGb: 18 } };
const colab = (sessions = []) => ({ available: true, sessions });

// ---- the hub's atomic take (compute-fleet/shared/lease.ts) ----

test("an exclusive place held by one lease sends the next job to the following candidate", () => {
  const r = choosePlace([lease("a", "colab:pool-1")], [
    { place: "colab:pool-1", exclusive: true },
    { place: "colab:new", exclusive: false },
  ]);
  assert.equal(r.chosen.place, "colab:new");
  assert.equal(r.skipped[0].holder.id, "a");
});

test("with only one exclusive place, a second job is refused and told who holds it", () => {
  const r = choosePlace([lease("a", "pc:gpu")], [{ place: "pc:gpu", exclusive: true }]);
  assert.equal(r.chosen, null);
  assert.equal(r.skipped[0].holder.cmd, "job a");
});

test("ten simultaneous takes of one GPU yield one lease (the hub applies them one at a time)", () => {
  const held = [];
  let refused = 0;
  for (let i = 0; i < 10; i++) {
    const r = choosePlace(held, [{ place: "pc:gpu", exclusive: true }]);
    if (r.chosen) held.push(lease(`j${i}`, r.chosen.place));
    else refused++;
  }
  assert.equal(held.length, 1);
  assert.equal(refused, 9);
});

test("a shared CPU box takes leases until their RAM reaches its capacity, then overflows", () => {
  const held = [lease("a", "vps", { exclusive: false, ramGb: 6 }), lease("b", "vps", { exclusive: false, ramGb: 6 })];
  const cands = [
    { place: "vps", exclusive: false, ramGb: 8, capacityGb: 18 },
    { place: "colab:new", exclusive: false },
  ];
  assert.equal(choosePlace(held, cands).chosen.place, "colab:new");
  assert.equal(choosePlace(held.slice(1), cands).chosen.place, "vps");
});

// ---- needs and placement ----

test("needs parse from words, never host names", () => {
  assert.deepEqual(parseNeed("cpu:16g"), { text: "cpu:16g", gpu: false, vramGb: 0, card: null, ramGb: 16, disk: false, diskGb: 0, local: false });
  assert.equal(parseNeed("vram=24").vramGb, 24);
  assert.equal(parseNeed("gpu:h100").card, "H100");
  assert.deepEqual([parseNeed("rtx3070").gpu, parseNeed("rtx3070").local], [true, true]);
  assert.throws(() => parseNeed("game-host"), /unknown need/);
  assert.deepEqual(gpuCascade(parseNeed("gpu")), ["L4", "T4", "A100", "H100", "G4"]);
  assert.deepEqual(gpuCascade(parseNeed("gpu:40g")), ["A100", "H100", "G4"]);
});

test("CPU work goes off the local PC first (VPS, then Colab) and to the idle PC only after the off-PC places present; a busy or gaming PC is skipped", () => {
  const { candidates } = buildCandidates(parseNeed("cpu"), { vps: vps(), vpsNode, fleetNodes: [vpsNode], colab: colab(), pc: pc({ cores: 24, cpuPct: 8 }) });
  assert.deepEqual(candidates.map((c) => c.place), ["vps", "colab:new", "pc"]);
  assert.equal(candidates[2].capacityGb, 8, "24 cores: 4 jobs of 2 GB at once, the rest overflow");
  assert.match(candidates[2].why, /^every free remote place is full or down/);
  assert.equal(candidates[0].kind, "ssh");
  assert.deepEqual(candidates[0].limits, { cores: null, ramGb: null, memHighPct: 75, slice: "compute-pool.slice", ioWeight: 50 });
  const busy = buildCandidates(parseNeed("cpu"), { vps: vps(), vpsNode, fleetNodes: [vpsNode], colab: colab(), pc: pc({ cpuPct: 70 }) });
  assert.deepEqual(busy.candidates.map((c) => c.place), ["vps", "colab:new"], "PC is busy: skipped entirely");
  assert.ok(busy.notes.some((n) => /^pc: CPU 70%: 0% left under the 70% whole-PC target/.test(n)), busy.notes.join("; "));
  const tight = buildCandidates(parseNeed("cpu"), { vps: vps(), vpsNode, fleetNodes: [vpsNode], colab: colab(), pc: pc({ ramFreeGb: 9 }) });
  assert.deepEqual(tight.candidates.map((c) => c.place), ["vps", "colab:new"], "under 8 GB to spare: not even as the last resort");
  assert.ok(tight.notes.some((n) => /pc: 9 GB RAM free < 2 GB \+ 8 GB reserved for desktop/.test(n)));
  // With a game open and measured room (24c, CPU 15% + game floor 35% = 50% <= 70%), a 1-core CPU job still fits;
  // when gaming pushes over the 70% target (e.g. CPU 50% + game floor 35% -> 0% left), the PC is skipped.
  const gamingWithRoom = buildCandidates(parseNeed("cpu"), { vps: vps(), vpsNode, fleetNodes: [vpsNode], colab: colab(), pc: pc({ cores: 24, cpuPct: 15, activeGames: [{ name: "Marathon" }] }) });
  assert.deepEqual(gamingWithRoom.candidates.map((c) => c.place), ["vps", "colab:new", "pc"]);
  const gamingOverTarget = buildCandidates(parseNeed("cpu"), { vps: vps(), vpsNode, fleetNodes: [vpsNode], colab: colab(), pc: pc({ cores: 24, cpuPct: 50, activeGames: [{ name: "Marathon" }] }) });
  assert.deepEqual(gamingOverTarget.candidates.map((c) => c.place), ["vps", "colab:new"]);
  assert.ok(gamingOverTarget.notes.some((n) => /the game counted at >= 35%/.test(n)), gamingOverTarget.notes.join("; "));
});

test("six parallel CPU jobs fill the VPS to its RAM capacity first, then spill to prepaid Boat VMs; with Boat refusing, they fill the VPS, then Colab; the owner's idle PC takes none while an off-PC place has room (the hub's take, one at a time)", () => {
  const snap = { vps: vps({ ramAvailGb: 7 }), vpsNode: null, fleetNodes: [], boat: { available: true, billing: boatBilling() }, colab: colab(), pc: pc({ cores: 24, cpuPct: 5 }), now: Date.parse("2026-12-08T04:00:00Z") };
  const take = (s) => {
    const cands = buildCandidates(parseNeed("cpu"), s).candidates.map(({ place, exclusive, ramGb, capacityGb, cores, capacityCores }) => ({ place, exclusive, ramGb, capacityGb, cores, capacityCores }));
    const held = [];
    for (let i = 0; i < 6; i++) {
      const r = choosePlace(held, cands);
      held.push(lease(`j${i}`, r.chosen.place, { exclusive: false, ramGb: r.chosen.ramGb ?? 0, cores: r.chosen.cores }));
    }
    return { cands, held: held.map((l) => l.place) };
  };
  const all = take(snap);
  // vps({ ramAvailGb: 7 }): 7 GB free minus the 2 GB cushion fits two 2 GB jobs; the rest each get their own Boat VM from plan hours.
  assert.deepEqual(all.held, ["vps", "vps", "boat:new", "boat:new", "boat:new", "boat:new"], "the VPS takes jobs until its RAM capacity is leased, then every remaining job gets its own Boat VM from plan hours");
  assert.equal(all.cands.at(-1).place, "pc", "the PC is still listed, behind the off-PC places in this snap (no GCP place here)");
  const noBoat = take({ ...snap, boat: { available: true, billing: boatBilling({ nextStartUsd: 0.03, startsLeftMinute: 0 }) } });
  assert.deepEqual(noBoat.held, ["vps", "vps", "colab:new", "colab:new", "colab:new", "colab:new"], "7 GB free minus the 2 GB cushion fits two jobs");
});

test("a job bigger than the VPS's free RAM overflows to a high-mem Colab CPU session", () => {
  const { candidates, notes } = buildCandidates(parseNeed("cpu:16g"), { vps: vps(), vpsNode, fleetNodes: [vpsNode], colab: colab(), pc: pc({ ramFreeGb: 20 }) });
  assert.equal(candidates[0].place, "colab:new");
  assert.match(notes.join("\n"), /pc: 20 GB RAM free < 16 GB \+ 8 GB reserved for desktop/);
  assert.equal(candidates[0].highMem, true);
  assert.match(notes.join("\n"), /vps: 9.8 GB free < 16 GB/);
});

test("the VPS's own fleet node is the VPS, not a second machine", () => {
  const other = { ...vpsNode, id: "laptop-1", label: "laptop", hardware: { hostname: "laptop" }, telemetry: { ramFreeGb: 10 }, limits: { enabled: true, maxRamGb: 8 } };
  assert.equal(findVpsNode([other, vpsNode]), vpsNode);
  const { candidates } = buildCandidates(parseNeed("cpu"), { vps: vps(), vpsNode, fleetNodes: [vpsNode, other], colab: colab(), pc: pc(), sync: false });
  assert.deepEqual(candidates.map((c) => c.place), ["vps", "fleet:laptop-1", "colab:new", "pc"]);
});

test("GPU work never lands on the local GPU unless asked; a warm pool session comes before a new one", () => {
  const sessions = [
    { name: "qwen4_l4", hardware: "L4" },
    { name: "pool-aa", hardware: "T4" },
    { name: "pool-bb", hardware: "DEFAULT" },
  ];
  const { candidates } = buildCandidates(parseNeed("gpu"), { colab: colab(sessions), pc: pc() });
  assert.deepEqual(candidates.map((c) => c.place), ["colab:pool-aa", "colab:new"]);
  assert.equal(candidates[0].exclusive, true);
  const cpuWork = buildCandidates(parseNeed("cpu"), { vps: vps({ reachable: false }), colab: colab(sessions), pc: pc() });
  assert.deepEqual(cpuWork.candidates.map((c) => c.place), ["colab:pool-bb", "colab:new", "pc"]);
});

test("the 3070 answers at once when busy or while the owner plays, naming what holds it", () => {
  const busy = buildCandidates(parseNeed("rtx3070"), { pc: pc({ gpu: { name: "RTX 3070", utilPct: 52, vramUsedMb: 7000, vramTotalMb: 8192 }, heavyLocal: [{ name: "sample-model", ramGb: 20.5 }] }) });
  assert.equal(busy.candidates.length, 0);
  assert.match(busy.notes[0], /busy.*sample-model/);
  const gamingGpu = buildCandidates(parseNeed("rtx3070"), { pc: pc({ activeGames: [{ name: "Marathon" }] }) });
  assert.equal(gamingGpu.candidates.length, 0);
  assert.match(gamingGpu.notes[0], /game is active \(Marathon\)/);
  // A 1-core local CPU job runs while a game is open when measured room holds; over target it stays off the PC.
  const localWithRoom = buildCandidates(parseNeed("local"), { pc: pc({ cores: 24, cpuPct: 15, activeGames: [{ name: "Marathon" }] }) });
  assert.deepEqual(localWithRoom.candidates.map((c) => c.place), ["pc"]);
  const hereWithRoom = buildCandidates(parseNeed("cpu"), { here: true, pc: pc({ cores: 24, cpuPct: 15, activeGames: [{ name: "Marathon" }] }) });
  assert.deepEqual(hereWithRoom.candidates.map((c) => c.place), ["pc"]);
  const localOverTarget = buildCandidates(parseNeed("local"), { pc: pc({ cores: 24, cpuPct: 50, activeGames: [{ name: "Marathon" }] }) });
  assert.equal(localOverTarget.candidates.length, 0);
  assert.match(localOverTarget.notes[0], /the game counted at >= 35%/);
  const free = buildCandidates(parseNeed("rtx3070"), { pc: pc() });
  assert.deepEqual(free.candidates.map((c) => [c.place, c.exclusive]), [["pc:gpu", true]]);
});

test("while the owner plays: CPU fallback fits when measured room holds, and skips the PC when over the 70% target", () => {
  const room = buildCandidates(parseNeed("cpu"), { vps: vps({ ramAvailGb: 1 }), colab: { available: false }, pc: pc({ cores: 24, cpuPct: 15, activeGames: [{ name: "Marathon" }] }) });
  assert.deepEqual(room.candidates.map((c) => c.place), ["pc"]);
  const tight = buildCandidates(parseNeed("cpu"), { vps: vps({ ramAvailGb: 1 }), colab: { available: false }, pc: pc({ cores: 24, cpuPct: 50, activeGames: [{ name: "Marathon" }] }) });
  assert.equal(tight.candidates.length, 0);
});

// ---- CLI flags ----

test("event flags: --until-*/--fail-on/--stall/--detach parse, validate, and port/http waits run --here", () => {
  const o = parseRunArgs(["--until-log", "Listening on \\d+", "--fail-on", "FATAL|panicked", "--stall", "45", "--", "bun", "run", "dev"]);
  assert.ok(o.untilLog.test("Listening on 5173"));
  assert.ok(o.failOn.test("thread panicked"));
  assert.equal(o.stall, 45);
  assert.equal(o.here, false, "a log wait can run anywhere: the lines stream back");
  assert.deepEqual(o.flags, ["--until-log", "--fail-on", "--stall"]);
  const p = parseRunArgs(["--until-port", "5173", "--detach", "dev.log", "--", "vite"]);
  assert.equal(p.untilPort, 5173);
  assert.equal(p.here, true, "a port wait is on this machine's network");
  assert.ok(path.isAbsolute(p.detach));
  assert.equal(parseRunArgs(["--until-http", "http://127.0.0.1:8787/health", "--", "x"]).here, true);
  assert.throws(() => parseRunArgs(["--fail-on", "(", "--", "x"]), /--fail-on: not a valid regex/);
  assert.throws(() => parseRunArgs(["--until-port", "99999", "--", "x"]), /TCP port/);
  assert.throws(() => parseRunArgs(["--until-http", "localhost:1", "--", "x"]), /http:\/\//);
  assert.throws(() => parseRunArgs(["--stall", "0", "--", "x"]), /--stall/);
  assert.throws(() => parseRunArgs(["--detach", "x.log", "--", "x"]), /--detach leaves a job running once/);
  assert.equal(parseRunArgs(["--cloud", "--until-port", "80", "--", "x"]).here, true, "--cloud is a no-op, so the port wait still runs here");
});

test("run flags: need, outs, sync; removed flags exit with one line naming what to do instead", () => {
  const o = parseRunArgs(["--need", "gpu:24g", "--out", "a.txt", "--out", "b/**", "--no-sync", "--keep", "--", "nvidia-smi", "-L"]);
  assert.equal(o.need.vramGb, 24);
  assert.deepEqual(o.outs, ["a.txt", "b/**"]);
  assert.equal(o.sync, false);
  assert.equal(o.keep, true);
  assert.deepEqual(o.cmdParts, ["nvidia-smi", "-L"]);
  assert.equal(parseRunArgs(["--gpu", "--", "x"]).need.gpu, true);
  assert.equal(parseRunArgs(["--", "x"]).need.text, "cpu");
  assert.throws(() => parseRunArgs(["--host", "vps", "--", "x"]), /unknown flag/);
  for (const [flag, line] of Object.entries(REMOVED_RUN_FLAGS)) {
    assert.throws(() => parseRunArgs([flag, "v", "--", "x"]), (e) => e.message === line && !line.includes("\n") && line.startsWith(flag), flag);
    assert.throws(() => parseRunArgs([`${flag}=v`, "x"]), (e) => e.message === line, `${flag}=v`);
  }
  assert.deepEqual(Object.keys(REMOVED_RUN_FLAGS).sort(), ["--cpu", "--gcp-hours", "--gpu-type", "--keep-warm", "--local-gpu", "--name", "--priority", "--project", "--queue", "--script", "--sync"]);
  // Debug overrides stay out of help but keep working.
  const dbg = parseRunArgs(["--node", "game-host", "--cwd", ".", "--no-warm", "--no-wait", "x"]);
  assert.deepEqual([dbg.node, dbg.noWarm, dbg.noWait, path.isAbsolute(dbg.cwd)], ["game-host", true, true, true]);
  assert.equal(parseRunArgs(["--no-paid", "x"]).noPaid, true, "--no-paid stays: turning GCP off pool-wide is the owner's money call");
  assert.equal(commandLine(["echo", "a b", "$HOME"]), "echo 'a b' '$HOME'");
  assert.equal(commandLine(["echo $HOME && ls"]), "echo $HOME && ls");
  assert.deepEqual(expandEach("3"), ["1", "2", "3"]);
  assert.deepEqual(expandEach("a, b"), ["a", "b"]);
  assert.equal(substitute("out-{}.txt", "b"), "out-b.txt");
});

test("zero-flag CLI: the first non-flag word starts the command; --cloud parses and does nothing; subcommands win", () => {
  const o = parseRunArgs(["--cloud", "--gpu=24", "cargo", "test", "--", "--nocapture"]);
  assert.deepEqual(o.cmdParts, ["cargo", "test", "--", "--nocapture"]);
  assert.equal(o.cloud, false);
  assert.deepEqual(o.flags, ["--gpu"], "--cloud is not recorded: it changed nothing");
  assert.equal(o.need.vramGb, 24);
  assert.equal(parseRunArgs(["--gpu=3070!", "x"]).need.card, "RTX 3070");
  assert.equal(parseRunArgs(["--gpu=h100", "x"]).need.card, "H100");
  assert.throws(() => parseRunArgs(["--gpu=3070", "x"]), /3070!/);
  const noop = (args) => { const { cwd, ...rest } = parseRunArgs(args); return { ...rest, need: rest.need.text }; };
  for (const args of [["--gpu=3070!", "x"], ["--here", "x"], ["--no-paid", "--out", "a", "cargo", "build"], ["x"]]) {
    assert.deepEqual(noop(["--cloud", ...args]), noop(args), `--cloud ${args.join(" ")}`);
  }
  assert.equal(parseRunArgs(["--need", "cpu:16g", "x"]).ramGiven, true);
  assert.equal(parseRunArgs(["x"]).ramGiven, false);
  assert.deepEqual(["cargo", "status", "--json", "--fast", "--each"].map((a) => routeArgs(a === "--each" ? ["--each", "3", "echo", "{}"] : [a]).sub), ["exec", "status", "status", "status", "exec"]);
  assert.equal(routeArgs([]).sub, "status");
  assert.equal(routeArgs(["--help"]).sub, "help");
  assert.equal(routeArgs(["why", "last"]).sub, "why");
  assert.equal(routeArgs(["disk", "--apply", "/srv/ark"]).sub, "disk");
  assert.equal(routeArgs(["migrate", "--from", "vps", "--to", "ubuntu@198.51.100.20", "--dry-run"]).sub, "migrate");
});

test("run and map help ends at the command boundary, including option values and --", () => {
  assert.equal(parseRunArgs(["--here", "-h"]).help, true);
  assert.deepEqual(parseRunArgs(["--each", "2", "node", "--help"]).cmdParts, ["node", "--help"]);
  assert.deepEqual(parseRunArgs(["--out", "--help", "--", "node", "-h"]).cmdParts, ["node", "-h"]);
  assert.deepEqual(parseRunArgs(["--", "--help"]).cmdParts, ["--help"]);
});

premise("os=windows,cmd:pwsh", import.meta.url).gate(test)("installed PowerShell launcher passes literal arguments, stdin and status to Node", (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "compute launcher "));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const entry = path.join(dir, "echo args.mjs");
  writeFileSync(entry, 'import fs from "node:fs"; console.log(JSON.stringify([process.argv.slice(2),fs.readFileSync(0,"utf8").trim()])); process.exitCode=17;');
  const installer = path.resolve(import.meta.dirname, "../scripts/install-launcher.ps1");
  execFileSync("pwsh", ["-NoProfile", "-File", installer, "-BinDir", dir, "-Entry", entry]);
  const args = ["--here", "--", "node", "-e", 'console.log("ok")', "--", "two words", "A&B", "$HOME", "*.mjs", "--help", "", "%PATH%", "it's", "C:\\one two\\"];
  const line = args.map((s) => "'" + s.replaceAll("'", "''") + "'").join(" ");
  const r = spawnSync("pwsh", ["-NoProfile", "-Command", `'payload' | ./compute.exe ${line}; exit $LASTEXITCODE`], { cwd: dir, encoding: "utf8" });
  assert.equal(r.status, 17, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout), [args, "payload"]);
});

test("compute migrate: listed in help, --help prints its flags, bad flags exit 2 before touching any host", () => {
  const cli = path.join(import.meta.dirname, "compute.mjs");
  const run = (...a) => {
    try {
      return { code: 0, out: execFileSync(process.execPath, [cli, ...a], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }) };
    } catch (e) {
      return { code: e.status, out: `${e.stdout ?? ""}${e.stderr ?? ""}` };
    }
  };
  assert.match(run("help", "all").out, /compute migrate --from <ssh-host> --to <user@host>/);
  assert.match(run("help", "migrate").out, /^ {2}compute migrate --from <ssh-host> --to <user@host>/);
  const help = run("migrate", "--help");
  assert.equal(help.code, 0);
  for (const flag of ["--to-key", "--stage", "--dry-run", "--dns-zone", "--update-ssh-config", "--keep-source-running", "--manifest"]) assert.match(help.out, new RegExp(flag));
  const bad = run("migrate", "--from", "vps", "--to", "ubuntu@198.51.100.20", "--wipe");
  assert.equal(bad.code, 2);
  assert.match(bad.out, /unknown flag --wipe/);
  assert.equal(run("migrate", "--from", "vps").code, 2);
  assert.match(run("migrate", "--from", "vps", "--to", "x", "--stage", "copy").out, /pick one of preflight/);
});

test("retry: 69/75/127 exclude the failed place and exit 1 never retries", () => {
  const o = parseRunArgs(["x"]);
  assert.deepEqual(retryPlan({ code: 69, tried: "boat", poolFailure: true }, o).exclude, ["boat"]);
  assert.deepEqual(retryPlan({ code: 127, tried: "vps" }, o).exclude, ["vps"]);
  assert.deepEqual(retryPlan({ code: 75, tried: "pc", yielded: true }, o).exclude, ["pc"]);
  assert.deepEqual(retryPlan({ code: 75, tried: "fleet:gpu", yielded: true }, o).exclude, ["fleet:gpu"]);
  assert.equal(retryPlan({ code: 1, tried: "vps" }, o), null);
  assert.equal(retryPlan({ code: 69, tried: null }, o), null); // nothing ran: no place to avoid
  assert.equal(retryPlan({ code: 75, tried: "pc", yielded: true }, parseRunArgs(["--here", "x"])), null);
  assert.equal(retryPlan({ code: 69, tried: "vps", lost: true }, o), null);
});

test("retry: a 127 for a file missing from the workspace is not a missing tool", () => {
  const o = parseRunArgs(["x"]);
  const file = {
    "bash: .runs/probe-debug.sh: No such file or directory": ".runs/probe-debug.sh", // iss-f88ff796, word for word
    "bash: line 1: ./build.sh: No such file or directory": "./build.sh",
    "/usr/bin/bash: scripts/x.sh: No such file or directory\n": "scripts/x.sh",
    "sh: 1: ./x.sh: not found": "./x.sh",
    "bash: x.sh: No such file or directory\r": "x.sh",
    "bash: C:\\Users\\dev\\AppData\\Local\\Temp\\opencode\\pdbq.sh: No such file or directory": "C:\\Users\\dev\\AppData\\Local\\Temp\\opencode\\pdbq.sh", // public-leak: ok
    "bash: /tmp/pdbq2.sh: No such file or directory": "/tmp/pdbq2.sh",
    "bash: /var/tmp/probe.sh: No such file or directory": "/var/tmp/probe.sh",
  };
  const tool = [
    "bash: bun: command not found",
    "sh: 1: bun: not found", // dash names a missing tool this way
    "bash: /opt/tool/bin/zig: No such file or directory", // absolute: another machine may have it
    "env: 'bun': No such file or directory",
    "timeout: failed to run command 'cargo': No such file or directory",
    "",
  ];
  for (const [stderr, want] of Object.entries(file)) {
    assert.equal(missingWorkspaceFile(stderr), want, stderr);
    assert.equal(retryPlan({ code: 127, tried: "colab:pool-1", stderr }, o), null, stderr);
  }
  for (const stderr of tool) {
    assert.equal(missingWorkspaceFile(stderr), null, stderr);
    assert.deepEqual(retryPlan({ code: 127, tried: "vps", stderr }, o).exclude, ["vps"], stderr);
  }
});

test("a script missing from the workspace exits 127 at the first place: no second place, no tool marked missing", async (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "compute-missing-file-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const caps = path.join(dir, "caps.json");
  const previous = process.env.COMPUTE_CAPS_FILE;
  process.env.COMPUTE_CAPS_FILE = caps;
  t.after(() => {
    if (previous === undefined) delete process.env.COMPUTE_CAPS_FILE;
    else process.env.COMPUTE_CAPS_FILE = previous;
  });
  const ran = [];
  const err = [];
  const providers = [0, 1, 2].map((i) => ({
    id: `fabric-${i}`,
    candidates: () => ({ candidates: [{ place: `fabric-${i}`, kind: "local", why: "local fixture" }], notes: [] }),
  }));
  const result = await runWithRetry(parseRunArgs(["--no-wait", "--cwd", dir, "--", 'printf "%s\\n" "$COMPUTE_PLACE"; bash .runs/nope.sh']), {
    history: false, supervise: false,
    sink: { out: (line) => ran.push(line.replace(/^\[[^\]]+\] /, "").trimEnd()), err: (line) => err.push(line) },
  }, () => ({ extraProviders: providers }));
  assert.equal(result.code, 127);
  assert.deepEqual(ran, ["fabric-0"]);
  assert.ok(err.some((line) => line.includes(".runs/nope.sh: No such file or directory")), err.join("\n"));
  assert.equal(existsSync(caps), false);
});

test("hook install adds one Bash PreToolUse entry, keeps the rest, and only updates its path on a rerun", () => {
  const cur = { model: "opus", hooks: { PreToolUse: [{ matcher: "Edit", hooks: [{ type: "command", command: "lint" }] }] } };
  const once = withHook(cur, "bun C:/a/tools/compute-pool/hook.ts");
  const twice = withHook(once, "bun C:/b/tools/compute-pool/hook.ts");
  assert.equal(twice.hooks.PreToolUse.length, 2);
  assert.equal(twice.hooks.PreToolUse[1].matcher, "Bash");
  assert.equal(twice.hooks.PreToolUse[1].hooks[0].command, "bun C:/b/tools/compute-pool/hook.ts");
  assert.equal(twice.model, "opus");
  assert.equal(cur.hooks.PreToolUse.length, 1); // input untouched
});

// ---- v2 placement: smoothness, --cloud/--here, exclusions, toolchains, history ----

test("local PC is passed over when desktop would feel it: late timers, dropped frames, busy CPU", () => {
  const smooth = (wake, dropped = 0) => ({ ms: 380, wake: { p99: wake }, frames: { ok: true, dropped }, dwm: { live: false } });
  assert.equal(pcPressure(pc({ cpuPct: 10, smooth: smooth(1) })), null);
  assert.match(pcPressure(pc({ cpuPct: 10, smooth: smooth(6) })), /late at p99/);
  assert.match(pcPressure(pc({ cpuPct: 10, smooth: smooth(1, 3) })), /frames dropped/);
  assert.match(pcPressure(pc({ cpuPct: 75, smooth: smooth(1) })), /CPU 75%/);
  // One CPU rule with or without a smoothness sample: the job must fit under the ~70% whole-PC target (pc-budget.mjs).
  assert.equal(pcPressure(pc({ cpuPct: 55 })), null);
  assert.match(pcPressure(pc({ cpuPct: 55, cores: 24 }), null, 6), /CPU 55%.*70% whole-PC target/, "6 more cores of 24 would pass 70%");
  assert.equal(leasedPcCores([{ place: "pc", need: "cpu cores=6 ram=4g" }, { place: "vps", need: "cores=8" }]), 6);
});

test("--cloud never lists the PC, --here only this machine, exclude drops a failed place, Linux places skip Windows commands", () => {
  const snap = { vps: vps({ ramAvailGb: 30, load1: 1 }), colab: { available: false }, pc: pc({ cores: 16, cpuPct: 5 }) };
  const need = parseNeed("cpu");
  assert.deepEqual(buildCandidates(need, snap).candidates.map((c) => c.place), ["vps", "pc"]);
  const cloud = buildCandidates(need, { ...snap, cloud: true });
  assert.ok(!cloud.candidates.some((c) => c.place.startsWith("pc")));
  assert.ok(cloud.notes.some((n) => /never uses the local PC/.test(n)));
  assert.deepEqual(buildCandidates(need, { ...snap, here: true }).candidates.map((c) => c.place), ["pc"]);
  assert.ok(!buildCandidates(need, { ...snap, exclude: ["pc"] }).candidates.some((c) => c.place === "pc"));
  const ps1 = buildCandidates(need, { ...snap, cloud: true, cmd: "pwsh -File build.ps1" });
  assert.ok(!ps1.candidates.some((c) => c.place === "vps"));
  // Boat VMs boot from the configured snapshot (its facts carry cargo); with none they boot plain, which has no cargo.
  const prevSnap = process.env.COMPUTE_BOAT_SNAPSHOT;
  try {
    process.env.COMPUTE_BOAT_SNAPSHOT = "compute-base-v2";
    assert.equal(missingTool("cargo build", "boat", null), null);
    process.env.COMPUTE_BOAT_SNAPSHOT = "none";
    assert.equal(missingTool("cargo build", "boat", null), "it has no cargo");
  } finally {
    if (prevSnap === undefined) delete process.env.COMPUTE_BOAT_SNAPSHOT;
    else process.env.COMPUTE_BOAT_SNAPSHOT = prevSnap;
  }
  assert.equal(missingTool("cargo build", "pc", null), null);
  assert.match(missingTool("./build.cmd", "vps", null), /Windows/);
  assert.match(missingTool("cargo build", "vps", { hosts: { vps: { tools: { cargo: null } } } }), /no cargo/);
});

test("stock Colab and GCP reject missing toolchains before placement, leaving Python and Git eligible", () => {
  const need = parseNeed("cpu");
  const snap = {
    caps: null,
    colab: { available: true, sessions: [{ name: "pool-warm", hardware: "CPU" }] },
    gcp: { available: true },
    pc: pc({ cores: 16, cpuPct: 5 }),
  };
  const cloud = ["colab:pool-warm", "colab:new", "gcp:new"];
  for (const [cmd, tool] of [
    ["bun test", "bun"], ["cargo test", "cargo"], ["go test", "go"], ["node --test", "node"], ["gradle", "java"],
    ["env CI=1 rustc --version", "rustc"], ["kache status", "kache"], ["watch-run run -- git status", "watch-run"],
  ]) {
    const { candidates, notes } = buildCandidates(need, { ...snap, cmd });
    assert.deepEqual(candidates.map((c) => c.place), ["pc"], cmd);
    for (const place of cloud) assert.ok(notes.includes(`${place}: it has no ${tool}`), cmd);
  }
  for (const cmd of ["python3 train.py", "python bench.py", "git status"]) {
    assert.deepEqual(buildCandidates(need, { ...snap, cmd }).candidates.map((c) => c.place), ["colab:pool-warm", "colab:new", "pc", "gcp:new"], cmd);
  }
  const active = buildCandidates(need, { ...snap, cmd: "cd app && bun test", pc: pc({ cores: 24, cpuPct: 50, activeGames: [{ name: "Game" }] }) });
  assert.deepEqual(active.candidates, []);
  assert.ok(active.notes.some((n) => /the game counted at >= 35%/.test(n)), active.notes.join("; "));
  // Over the ~70% whole-PC target (pc-budget.mjs) the PC takes nothing.
  const busy = buildCandidates(need, { ...snap, cmd: "bun test", pc: pc({ cpuPct: 75 }) });
  assert.deepEqual(busy.candidates, []);
  assert.ok(busy.notes.some((note) => note.startsWith("pc: CPU 75%")), busy.notes.join("; "));
});

test("a start-failure mark clears: a later run that got going, 6 h passing, or a slow exit 69 is not a start failure", () => {
  const at = (h) => new Date(Date.now() - h * 3600_000).toISOString();
  const row = (place, exit, ts, extra = {}) => makeRow({ place, cmd: "vp test run", repo: "C:/r", exit, ts, wallMs: 1000, ...extra });
  const never = (rows) => neverStarts(historyFor({ cmd: "vp test run", cwd: null, rows }), "vps");
  assert.match(never([row("vps", 127, at(2)), row("vps", 127, at(1))]), /2 times in a row/);
  assert.equal(never([row("vps", 127, at(3)), row("vps", 127, at(2)), row("vps", 1, at(1))]), null, "a run that started (exit 1) clears it");
  assert.equal(never([row("vps", 127, at(8)), row("vps", 127, at(7))]), null, "older than 6 h: the place is tried again");
  assert.equal(never([row("vps", 69, at(2), { wallMs: 87000, split: { runMs: 86000 } }), row("vps", 69, at(1), { wallMs: 80000, split: { runMs: 79000 } })]), null, "ran 80 s then exited 69: it started");
});

test("history: RAM and cores from past runs, a p50 per place, and a place that never starts is dropped", () => {
  const row = (place, exit, extra = {}) => makeRow({ place, cmd: "cargo build --release", repo: "C:/r", exit, wallMs: 20000, cpuUserS: 120, cpuKernelS: 20, peakRamMb: 5000, ...extra });
  const rows = [row("pc", 0), row("pc", 0, { wallMs: 30000 }), row("pc", 0, { wallMs: 25000 }), row("vps", 127), row("vps", 127)];
  const hist = historyFor({ cmd: "cargo build --release", cwd: null, rows });
  assert.equal(hist.sig, "cargo build --release");
  assert.equal(hist.n, 5);
  assert.equal(hist.byPlace.pc.wallMsP50, 25000);
  assert.ok(hist.cores >= 5);
  const need = needWithHistory(parseNeed("cpu"), hist);
  assert.equal(need.ramGb, Math.ceil((5000 / 1024) * 1.2));
  assert.equal(needWithHistory(parseNeed("cpu:2g"), hist, { ramGiven: true }).ramGb, 2);
  assert.match(neverStarts(hist, "vps"), /failed to start there 2 times/);
  assert.equal(neverStarts(hist, "pc"), null);
  assert.equal(predictSeconds(hist, "pc").s, 25);
  const snap = { vps: vps({ ramAvailGb: 30, load1: 1 }), colab: { available: false }, pc: null, cmd: "cargo build --release", hist };
  const { candidates, notes } = buildCandidates(need, snap);
  assert.ok(!candidates.some((c) => c.place === "vps"));
  assert.ok(notes.some((n) => /failed to start/.test(n)));
});

test("why last and tail last prefer this thread even when another job just finished", async () => {
  const { resolveJob } = await import("./compute-pool/live.mjs");
  const file = path.join(testFleet, "thread-why.jsonl");
  const mine = { id: "cj-aaaa", thread: "mine", cmd: "node.exe -v", executedCmd: "node -v", need: "cpu" };
  const other = { id: "cj-bbbb", thread: "other", cmd: "true", need: "cpu" };
  for (const row of [mine, other]) logDecision(row, file);
  const jobs = [other, mine];
  for (const [thread, expected] of [["mine", mine], ["other", other], [undefined, other]]) {
    assert.equal(findDecision("last", file, thread)?.id, expected.id);
    assert.equal(resolveJob("last", { jobs, thread }).job.id, expected.id);
  }
  assert.equal(findDecision(other.id, file, "mine")?.id, other.id);
  assert.match(formatWhy(mine).join("\n"), /executed: `node -v`/);
});

test("compute why reads back the newest decision or one by id, in plain lines", () => {
  const file = path.join(testFleet, "why.jsonl");
  logDecision({ id: "cj-aaa111", cmd: "echo 1", need: "cpu", hist: { n: 0, sig: "echo" }, candidates: [{ place: "pc", why: "idle" }], chosen: "pc", exit: 0, ms: 1200 }, file);
  logDecision({ id: "cj-bbb222", cmd: "echo 2", need: "cpu", flags: ["--cloud"], hist: { n: 0, sig: "echo" }, passed: ["pc: --cloud never uses the local PC"], candidates: [{ place: "boat", why: "plan hours" }], chosen: "boat:sbx1", exit: 0, ms: 9000 }, file);
  assert.equal(findDecision("last", file).id, "cj-bbb222");
  assert.equal(findDecision("aaa", file).id, "cj-aaa111");
  assert.equal(findDecision("zzz", file), null);
  const lines = formatWhy(findDecision("last", file)).join("\n");
  assert.match(lines, /--cloud/);
  assert.match(lines, /passed over pc: --cloud never uses the local PC/);
  assert.match(lines, /ran on boat:sbx1/);
  const timed = formatWhy({ ...findDecision("last", file), timing: { openMs: 1000, syncMs: 500, depsMs: 4500, runMs: 500, closeMs: 1500 } });
  assert.ok(timed.includes("open 1.0 s, sync 0.5 s, dependencies 4.5 s, command 0.5 s, cleanup 1.5 s, other 1.0 s"));
});

test("prove-remote: two matching proofs make a command proven; a mismatch resets the count", () => {
  const file = path.join(testFleet, "proven.json");
  const one = { repo: "C:/R", sig: "cargo test", match: true, here: {}, cloud: {} };
  assert.equal(recordProof(one, file).matches, 1);
  assert.equal(provenEntry(readProven(file), "c:/r", "cargo test"), null);
  recordProof(one, file);
  assert.ok(provenEntry(readProven(file), "c:/r", "cargo test"));
  recordProof({ ...one, match: false }, file);
  assert.equal(provenEntry(readProven(file), "c:/r", "cargo test"), null);
  assert.ok(UNSAFE.test("npm publish") && UNSAFE.test("git push origin") && UNSAFE.test("rm -rf target") && UNSAFE.test("npm run dev"));
  assert.ok(!UNSAFE.test("cargo build --release") && !UNSAFE.test("cargo test -p engine"));
});

// ---- workspace snapshot ----

test("ls-files parsing: CRLF checkouts go as LF, binaries and eol=crlf files stay", () => {
  const eol = Buffer.from("i/lf    w/crlf  attr/                 \trun.sh\0i/-text w/-text attr/-text           \tlogo.png\0i/lf    w/crlf  attr/text eol=crlf     \tx.bat\0i/      w/lf    attr/                 \tnew file.txt\0");
  assert.deepEqual(parseLsFilesEol(eol), [
    { path: "run.sh", crlfToLf: true },
    { path: "logo.png", crlfToLf: false },
    { path: "x.bat", crlfToLf: false },
    { path: "new file.txt", crlfToLf: false },
  ]);
  const stage = parseLsFilesStage(Buffer.from("100755 abc123 0\tbin/run.sh\x00100644 def456 0\tREADME.md\0"));
  assert.equal(stage.get("bin/run.sh"), true);
  assert.equal(stage.get("README.md"), false);
});

function tarNames(tgz) {
  const tar = gunzipSync(tgz);
  const names = [];
  let pax = null;
  for (let off = 0; off + 512 <= tar.length; ) {
    const h = tar.subarray(off, off + 512);
    if (h.every((b) => b === 0)) break;
    const size = parseInt(h.subarray(124, 135).toString("ascii"), 8);
    const type = String.fromCharCode(h[156]);
    const body = tar.subarray(off + 512, off + 512 + size);
    if (type === "x") pax = /path=(.*)\n/.exec(body.toString("utf8"))[1];
    else {
      names.push({ name: pax ?? h.subarray(0, 100).toString("utf8").replace(/\0.*$/s, ""), data: body.toString("utf8"), mode: parseInt(h.subarray(100, 107).toString("ascii"), 8) });
      pax = null;
    }
    off += 512 + Math.ceil(size / 512) * 512;
  }
  return names;
}

test("the snapshot holds uncommitted and untracked files, not ignored or deleted ones", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "compute-ws-"));
  try {
    const git = (...a) => execFileSync("git", ["-C", dir, "-c", "core.autocrlf=true", "-c", "user.email=t@t", "-c", "user.name=t", ...a], { stdio: "ignore" });
    execFileSync("git", ["init", "-q", dir]);
    writeFileSync(path.join(dir, ".gitignore"), "node_modules/\n*.log\n");
    writeFileSync(path.join(dir, "a.sh"), "echo one\n");
    writeFileSync(path.join(dir, "gone.txt"), "x\n");
    git("add", "-A");
    git("commit", "-qm", "base");
    writeFileSync(path.join(dir, "a.sh"), "echo one\r\necho UNCOMMITTED\r\n");
    writeFileSync(path.join(dir, "untracked.txt"), "new\n");
    writeFileSync(path.join(dir, "debug.log"), "ignored\n");
    mkdirSync(path.join(dir, "node_modules"));
    writeFileSync(path.join(dir, "node_modules", "big.js"), "ignored\n");
    rmSync(path.join(dir, "gone.txt"));
    const long = `${"deep/".repeat(25)}file.txt`;
    mkdirSync(path.join(dir, path.dirname(long)), { recursive: true });
    writeFileSync(path.join(dir, long), "long path\n");
    mkdirSync(path.join(dir, "sub"));

    const ws = snapshotWorkspace(path.join(dir, "sub"));
    assert.equal(ws.rel, "sub");
    const files = tarNames(ws.tgz);
    assert.deepEqual(files.map((f) => f.name).sort(), [".gitignore", "a.sh", long, "untracked.txt"].sort());
    // git sees a.sh with CRLF as a CRLF checkout only if the index has LF: either way bash on Linux must get LF.
    assert.doesNotMatch(files.find((f) => f.name === "a.sh").data, /\r/);
    assert.match(files.find((f) => f.name === "a.sh").data, /UNCOMMITTED/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("our tar is read back by the system tar, long names included", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "compute-tar-"));
  try {
    const long = `${"x".repeat(60)}/${"y".repeat(60)}/out.txt`;
    const tgz = (await import("node:zlib")).gzipSync(tarEntries([{ path: long, data: Buffer.from("hi\n") }, { path: "r.txt", data: Buffer.from("r\n") }]));
    const got = await extractOutputs(tgz, dir);
    assert.deepEqual(got.sort(), [long, "r.txt"].sort());
    assert.equal(readFileSync(path.join(dir, long), "utf8"), "hi\n");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---- the one-connection protocol ----

test("marker stream: output lines, SYNCED, EXIT with code, then raw output bytes", () => {
  const lines = [];
  const events = [];
  const bin = [];
  const ms = new MarkerStream("n1", {
    onLine: (l) => lines.push(l),
    onSynced: () => events.push("synced"),
    onExit: (rc, n) => events.push(`exit ${rc} ${n}`),
    onBinary: (b) => bin.push(b),
  });
  ms.push(Buffer.from("__CW_n1_SYNCED\nhello\n\nwor"));
  ms.push(Buffer.from("ld\nprogress 1\rprogress 2\n\n__CW_n1_EXIT 3 4\nAB"));
  ms.push(Buffer.from("CD"));
  ms.end();
  assert.deepEqual(lines, ["hello", "", "world", "progress 1", "progress 2"]);
  assert.deepEqual(events, ["synced", "exit 3 4"]);
  assert.equal(Buffer.concat(bin).toString(), "ABCD");
});

const gitBash = process.platform === "win32" ? path.join(process.env.ProgramFiles || "C:\\Program Files", "Git", "bin", "bash.exe") : "bash";

on_bash.gate(test)("SSH jobs launch in the fluid pool slice with only explicit caps and delegated I/O weight", async () => {
  for (const [io, cores, ramGb, properties] of [
    [false, null, null, "CPUQuota= CPUWeight= MemoryMax=infinity"],
    [true, 4, 12, "CPUQuota= CPUWeight= MemoryMax=12G IOWeight=10"],
    [false, null, null, null],
  ]) {
    const calls = [];
    const id = `cj-slice${process.pid}-${properties == null ? "down" : Number(io)}`;
    // A real setsid execs the host's systemd-run instead of calling the test function below.
    const systemd = `setsid() { "$@"; }
systemctl() {
  [ "$2" != show-environment ] || return ${properties == null ? 1 : 0}
  printf 'ctl %s\\n' "$*"
}
systemd-run() {
  while [ "$1" != -- ]; do printf 'scope %s\\n' "$1"; shift; done
  shift
  "$@"
}
grep() {
  case "$*" in *cgroup.subtree_control) return ${io ? 0 : 1};; esac
  command grep "$@"
}
`;
    const script = systemd + remoteScript({
      id, nonce: "slice", tarBytes: 0, cmd: "echo payload",
      base: path.join(testFleet, "remote").replace(/\\/g, "/"),
      limits: { cores, ramGb, slice: "compute-pool.slice", cpuWeight: "idle", ioWeight: 10 },
    });
    const result = await runOverSsh({ id, sshArgs: [], script, env: process.env, out: (l) => calls.push(l), err: (l) => calls.push(l), transport: [gitBash, "-c"] });
    if (properties == null) {
      assert.equal(result.code, 69, calls.join("\n"));
      assert.deepEqual(calls, ["compute: user systemd unavailable; could not use the shared pool slice"]);
      continue;
    }
    assert.equal(result.code, 0, calls.join("\n"));
    // The scope is named after the job and its shell's pid, so what is left in it can be killed after the job.
    assert.deepEqual(calls.filter((l) => /^(ctl|scope|payload)/.test(l)).map((l) => l.replace(/^(scope --unit=cw-.+)-\d+$/, "$1-<pid>")), [
      "ctl --user start compute-pool.slice",
      "ctl --user set-property --runtime compute-pool.slice " + properties,
      "scope --user", "scope --scope", "scope --quiet", `scope --unit=cw-${id}-<pid>`, "scope --slice=compute-pool.slice",
      "payload",
    ]);
  }
});

on_bash.gate(test)("the remote script runs end to end: workspace in, live lines and exit code out, --out files back", async () => {
  const ws = (await import("node:zlib")).gzipSync(tarEntries([{ path: "sub/in.txt", data: Buffer.from("from the caller\n") }]));
  const id = `cj-test${process.pid}`;
  // Git Bash has no setsid; the stand-in runs the command in place.
  const script = `command -v setsid >/dev/null || setsid() { "$@"; }\n` + remoteScript({
    id,
    nonce: "abc123",
    tarBytes: ws.length,
    cmd: "cat in.txt; echo to-stderr >&2; echo result > out.txt; mkdir -p d; echo deep > d/x.txt; exit 7",
    rel: "sub",
    outs: ["out.txt", "d/**", "missing.txt"],
    base: (process.platform === "win32" ? os.tmpdir().replace(/\\/g, "/") : os.tmpdir()) + "/compute-proto",
  });
  const out = [];
  const err = [];
  const r = await runOverSsh({ id, sshArgs: [], script, tgz: ws, env: process.env, out: (l) => out.push(l), err: (l) => err.push(l), transport: [gitBash, "-c"] });
  assert.equal(r.code, 7);
  assert.ok(Number.isFinite(r.depsMs) && Number.isFinite(r.commandMs));
  assert.deepEqual(out, ["from the caller"]);
  assert.ok(err.includes("to-stderr"));
  assert.ok(err.some((l) => /--out 'missing.txt' matched nothing/.test(l)));
  const dest = mkdtempSync(path.join(os.tmpdir(), "compute-proto-out-"));
  try {
    assert.deepEqual((await extractOutputs(r.outTgz, dest)).sort(), ["d/x.txt", "out.txt"]);
  } finally {
    rmSync(dest, { recursive: true, force: true });
  }
});

// ---- git workspaces, dependency cache, concurrent jobs (the same remote script, run through a local bash) ----

const sh = (p) => (process.platform === "win32" ? p.replace(/\\/g, "/") : p);

function makeRepo(files, branch = "feat/x") {
  const dir = mkdtempSync(path.join(os.tmpdir(), "compute-repo-"));
  const git = (...a) => execFileSync("git", ["-C", dir, "-c", "user.email=t@t", "-c", "user.name=t", ...a], { stdio: "ignore" });
  execFileSync("git", ["init", "-q", "-b", branch, dir]);
  git("config", "core.autocrlf", "false");
  for (const [p, body] of Object.entries(files)) {
    mkdirSync(path.join(dir, path.dirname(p)), { recursive: true });
    writeFileSync(path.join(dir, p), body);
  }
  git("add", "-A");
  git("commit", "-qm", "base");
  return { dir, git, head: execFileSync("git", ["-C", dir, "rev-parse", "HEAD"], { encoding: "utf8" }).trim() };
}

/** One job of `ws` through the real remote script; returns { code, out, err, packs }. */
async function runRemote(ws, cmd, { cache, env = process.env, nonce = "n0", prelude = "" } = {}) {
  const id = `cj-t${process.pid}${Math.random().toString(36).slice(2, 8)}`;
  const script = `command -v setsid >/dev/null || setsid() { "$@"; }\n${prelude}\n` + remoteScript({
    id,
    nonce,
    tarBytes: ws.tgz.length,
    cmd,
    rel: ws.rel,
    git: ws.head ? { key: ws.key, head: ws.head, branch: ws.branch, origin: ws.origin, user: ws.user, deleted: ws.deleted } : null,
    base: `${sh(cache)}/jobs`,
    cache: sh(cache),
  });
  const out = [];
  const err = [];
  const packs = [];
  const r = await runOverSsh({
    id,
    sshArgs: [],
    script,
    tgz: ws.tgz,
    env,
    out: (l) => out.push(l),
    err: (l) => err.push(l),
    onNeed: (tips) => {
      const { pack } = ws.packFor(tips);
      packs.push({ tips, bytes: pack.length });
      return pack;
    },
    transport: [gitBash, "-c"],
  });
  return { code: r.code, out, err, packs, outTgz: r.outTgz, cpu: r.cpu };
}


on_bash.gate(test)("a git job gets the caller's commit, branch, uncommitted edits and deletions; a repeat sends no objects", async () => {
  const repo = makeRepo({ "a.txt": "base\n", "gone.txt": "x\n", "sub/keep.txt": "k\n" });
  const cache = mkdtempSync(path.join(os.tmpdir(), "compute-cache-"));
  try {
    writeFileSync(path.join(repo.dir, "a.txt"), "edited\n");
    writeFileSync(path.join(repo.dir, "new.txt"), "untracked\n");
    rmSync(path.join(repo.dir, "gone.txt"));
    const ws = await gitSnapshot(path.join(repo.dir, "sub"));
    assert.equal(ws.head, repo.head);
    assert.equal(ws.files, 2); // a.txt and new.txt; nothing unchanged travels as a file
    assert.deepEqual(ws.deleted, ["gone.txt"]);
    const cmd = "git rev-parse HEAD; git rev-parse --short HEAD; git branch --show-current; git status --porcelain; pwd -P | grep -c /sub$; cat ../a.txt";
    const first = await runRemote(ws, cmd, { cache });
    assert.equal(first.code, 0, first.err.join("\n"));
    assert.deepEqual(first.out, [repo.head, repo.head.slice(0, first.out[1].length), "feat/x", " M a.txt", " D gone.txt", "?? new.txt", "1", "edited"]);
    assert.equal(first.packs.length, 1);
    const again = await runRemote(ws, "git log --oneline | wc -l", { cache });
    assert.equal(again.code, 0, again.err.join("\n"));
    assert.deepEqual(again.packs, []); // the store kept HEAD: only the changed files went
    assert.equal(again.out[0].trim(), "1");
    // A new commit sends only its new objects, against the commit the store already has.
    writeFileSync(path.join(repo.dir, "a.txt"), "second\n");
    repo.git("commit", "-qam", "two");
    const next = await runRemote(await gitSnapshot(repo.dir), "git rev-parse HEAD; cat a.txt", { cache });
    assert.deepEqual(next.out.slice(1), ["second"]);
    assert.deepEqual(next.packs[0].tips, [repo.head]);
    assert.ok(next.packs[0].bytes < first.packs[0].bytes);
  } finally {
    settle(cache);
    rmSync(repo.dir, { recursive: true, force: true });
    rmSync(cache, { recursive: true, force: true });
  }
});

on_bash.gate(test)("a git job brings back what it changed without --out, never over a file edited here while it ran", async () => {
  const { applyOutputs } = await import("./compute-pool/remote.mjs");
  const repo = makeRepo({ ".gitignore": "target/\n", "a.txt": "base\n", "b.txt": "b\n", "c.txt": "c\n", "sub/d.txt": "d\n" });
  const cache = mkdtempSync(path.join(os.tmpdir(), "compute-cache-"));
  const kept = mkdtempSync(path.join(os.tmpdir(), "compute-kept-"));
  try {
    writeFileSync(path.join(repo.dir, "a.txt"), "mine\n");
    writeFileSync(path.join(repo.dir, "sub", "d.txt"), "d\r\n"); // a CRLF checkout of an LF blob
    const ws = await gitSnapshot(path.join(repo.dir, "sub"));
    const cmd = "cd ..; cat a.txt; echo job-a > a.txt; echo job-b > b.txt; echo job-c > c.txt; printf 'job-d\\n' > sub/d.txt; echo new > n.txt; mkdir -p target; echo big > target/x; i=0; while [ $i -lt 20000 ]; do i=$((i+1)); done";
    const r = await runRemote(ws, cmd, { cache });
    assert.equal(r.code, 0, r.err.join("\n"));
    assert.deepEqual(r.out, ["mine"]);
    assert.ok(r.cpu && r.cpu.userS > 0, `CPU time comes back: ${JSON.stringify(r.cpu)}`);
    writeFileSync(path.join(repo.dir, "c.txt"), "edited while it ran\n");
    const back = await applyOutputs(r.outTgz, { dest: path.join(repo.dir, "sub"), root: repo.dir, conflictDir: kept });
    assert.deepEqual(back.outs, []);
    assert.deepEqual(back.auto.sort(), ["a.txt", "b.txt", "n.txt", "sub/d.txt"]);
    assert.equal(readFileSync(path.join(repo.dir, "a.txt"), "utf8"), "job-a\n");
    assert.equal(readFileSync(path.join(repo.dir, "n.txt"), "utf8"), "new\n");
    assert.equal(readFileSync(path.join(repo.dir, "sub", "d.txt"), "utf8"), "job-d\r\n", "a CRLF file stays CRLF");
    assert.equal(readFileSync(path.join(repo.dir, "c.txt"), "utf8"), "edited while it ran\n", "the local edit wins");
    assert.deepEqual(back.kept.map((k) => k.path), ["c.txt"]);
    assert.equal(readFileSync(back.kept[0].saved, "utf8"), "job-c\n");
    assert.ok(!existsSync(path.join(repo.dir, "target", "x")), "ignored build output stays remote unless --out names it");
  } finally {
    settle(cache);
    for (const d of [repo.dir, cache, kept]) rmSync(d, { recursive: true, force: true });
  }
});

on_bash.gate(test)("applyOutputs never mutates a checkout mid-merge, mid-rebase, or locked by another writer", async () => {
  const { applyOutputs, gitBusyReason, resolveGitDir } = await import("./compute-pool/remote.mjs");
  const repo = makeRepo({ "bun.lock": "lock-v1\n", "src/a.txt": "base\n" });
  const cache = mkdtempSync(path.join(os.tmpdir(), "compute-cache-"));
  const kept1 = mkdtempSync(path.join(os.tmpdir(), "compute-kept-merge-"));
  const kept2 = mkdtempSync(path.join(os.tmpdir(), "compute-kept-lock-"));
  const wtBase = mkdtempSync(path.join(os.tmpdir(), "compute-wt-"));
  const wtDir = path.join(wtBase, "linked");
  try {
    const ws = await gitSnapshot(repo.dir);
    const r = await runRemote(ws, "echo lock-v2 > bun.lock; echo changed > src/a.txt", { cache });
    assert.equal(r.code, 0, r.err.join("\n"));

    // 1. Active merge in main checkout parks all .cw-auto outputs in conflictDir.
    const mergeHead = path.join(repo.dir, ".git", "MERGE_HEAD");
    writeFileSync(mergeHead, "0123456789abcdef0123456789abcdef01234567\n");
    const backMerge = await applyOutputs(r.outTgz, { dest: repo.dir, root: repo.dir, conflictDir: kept1 });
    assert.deepEqual(backMerge.auto, []);
    assert.deepEqual(backMerge.kept.map((k) => k.path).sort(), ["bun.lock", "src/a.txt"]);
    assert.match(backMerge.kept[0].reason, /MERGE_HEAD/);
    assert.equal(readFileSync(path.join(repo.dir, "bun.lock"), "utf8"), "lock-v1\n");
    rmSync(mergeHead, { force: true });

    // 2. Live compute-writer.lock held by another conversation blocks .cw-auto, while same convId or stale PID passes.
    const lockFile = path.join(repo.dir, ".git", "compute-writer.lock");
    writeFileSync(lockFile, JSON.stringify({ convId: "thread-other", pid: process.pid, updatedAt: new Date().toISOString() }));
    assert.match(gitBusyReason(repo.dir, { callerConvId: "thread-mine" }) ?? "", /thread-other/);
    assert.equal(gitBusyReason(repo.dir, { callerConvId: "thread-other" }), null, "same conversation owns the lock");
    assert.equal(gitBusyReason(repo.dir, { callerConvId: "thread-mine", pidAlive: () => false }), null, "dead PID lock is stale");

    const backLock = await applyOutputs(r.outTgz, { dest: repo.dir, root: repo.dir, conflictDir: kept2, callerConvId: "thread-mine" });
    assert.deepEqual(backLock.auto, []);
    assert.deepEqual(backLock.kept.map((k) => k.path).sort(), ["bun.lock", "src/a.txt"]);
    assert.match(backLock.kept[0].reason, /thread-other/);
    assert.equal(readFileSync(path.join(repo.dir, "bun.lock"), "utf8"), "lock-v1\n");
    rmSync(lockFile, { force: true });

    // 3. Linked git worktree resolves its own per-worktree gitdir independently of the main repo.
    execFileSync("git", ["-C", repo.dir, "worktree", "add", "-b", "wt-lock-test", wtDir], { stdio: "ignore" });
    const wtGitDir = resolveGitDir(wtDir);
    assert.ok(wtGitDir && wtGitDir !== path.join(repo.dir, ".git"), `worktree gitdir is separate: ${wtGitDir}`);
    // A stale REBASE_HEAD (left after a finished conflict rebase) is not a rebase; rebase-merge/ is.
    writeFileSync(path.join(wtGitDir, "REBASE_HEAD"), "0123456789abcdef0123456789abcdef01234567\n");
    assert.equal(gitBusyReason(wtDir), null, "stale REBASE_HEAD alone is not a rebase in progress");
    mkdirSync(path.join(wtGitDir, "rebase-merge"));
    assert.match(gitBusyReason(wtDir) ?? "", /rebase-merge/);
    assert.equal(gitBusyReason(repo.dir), null, "main checkout stays unaffected by linked worktree state");
  } finally {
    try {
      execFileSync("git", ["-C", repo.dir, "worktree", "remove", "--force", wtDir], { stdio: "ignore" });
    } catch {}
    settle(cache);
    for (const d of [repo.dir, cache, kept1, kept2, wtBase]) rmSync(d, { recursive: true, force: true });
  }
});

on_os_windows_bash.gate(test)("two jobs on one repo at once each get their own tree, and both fill the shared store safely", async () => {
  const repo = makeRepo({ "a.txt": "base\n" });
  const cache = mkdtempSync(path.join(os.tmpdir(), "compute-cache-"));
  try {
    writeFileSync(path.join(repo.dir, "a.txt"), "job one\n");
    const one = await gitSnapshot(repo.dir);
    writeFileSync(path.join(repo.dir, "a.txt"), "job two\n");
    const two = await gitSnapshot(repo.dir);
    const cmd = "cat a.txt; echo written-by-$COMPUTE_JOB_ID > a.txt; git diff --stat | tail -1; cat a.txt | cut -c1-11";
    const [r1, r2] = await Promise.all([runRemote(one, cmd, { cache, nonce: "n1" }), runRemote(two, cmd, { cache, nonce: "n2" })]);
    assert.equal(r1.code, 0, r1.err.join("\n"));
    assert.equal(r2.code, 0, r2.err.join("\n"));
    assert.equal(r1.out[0], "job one");
    assert.equal(r2.out[0], "job two");
    assert.equal(r1.out[2], "written-by-");
    assert.equal(r2.out[2], "written-by-");
    // With flock (Linux) each job had its own kept working copy, clean again once its cleanup (on the slot's lock) is
    // done; without (Git Bash) each had a fresh dir, removed.
    const wt = path.join(cache, "wt", one.key);
    if (existsSync(wt)) {
      for (const f of readdirSync(wt).filter((f) => f.endsWith(".lock"))) execFileSync("flock", [path.join(wt, f), "true"]);
      const states = readdirSync(wt).filter((f) => f.endsWith(".state")).map((f) => readFileSync(path.join(wt, f), "utf8").split(" ")[0]);
      assert.deepEqual(states, ["clean", "clean"], "two slots, both clean");
    } else assert.ok(readdirSync(path.join(cache, "jobs")).length === 0, "job dirs are removed");
    const third = await runRemote(one, "cat a.txt", { cache });
    assert.deepEqual([third.out, third.packs], [["job one"], []]);
  } finally {
    settle(cache);
    rmSync(repo.dir, { recursive: true, force: true });
    rmSync(cache, { recursive: true, force: true });
  }
});

test("workspace package shims can run remotely and pnpm store paths stay local", (t) => {
  const cwd = mkdtempSync(path.join(os.tmpdir(), "compute entry "));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  mkdirSync(path.join(cwd, "node_modules/.bin"), { recursive: true });
  writeFileSync(path.join(cwd, "node_modules/.bin/vp"), "");
  const resolve = (...args) => localEntry(parseRunArgs(["--cwd", cwd, "--", ...args]));
  assert.match(resolve("vp test run x").localCmdParts[0], /node_modules\/\.bin\/vp' test run x$/);
  assert.deepEqual(resolve("vp test run x").cmdParts, ["vp test run x"]);
  assert.equal(resolve("vitest", "run").here, false);
  assert.equal(resolve("node", "C:\\work\\node_modules\\.pnpm\\vitest@5_hash\\vitest.mjs").here, true);
  assert.equal(resolve("node ./node_modules/vitest/vitest.mjs run").here, false);
  assert.equal(resolve("pnpm test").here, false);
  assert.equal(localEntry({ ...resolve("vitest run"), cloud: true }).here, false);
});

test("an overloaded host releases portable --here jobs and keeps machine-bound jobs", async (t) => {
  const cwd = mkdtempSync(path.join(os.tmpdir(), "compute-spill-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  mkdirSync(path.join(cwd, ".git"));
  writeFileSync(path.join(cwd, "platform.test.ts"), "// windows-only\n");
  const args = (...rest) => parseRunArgs(["--cwd", cwd, "--here", ...rest]);
  const load = { cpuPct: 99 };
  assert.equal((await releaseHereUnderLoad(args("--", "cargo build"), load, "win32")).cloud, true);
  assert.equal((await releaseHereUnderLoad(args("--", "vp test"), load, "win32")).here, false);
  for (const o of [
    args("--", "bun test platform.test.ts"), args("--", "npm run dev"), args("--", "cargo test -- --help --serve"),
    args("--until-port", "3000", "--", "cargo test"), args("--", "server.exe"),
  ]) assert.equal((await releaseHereUnderLoad(o, load, "win32")).here, true);
  assert.equal((await releaseHereUnderLoad(args("--", "bun test"), { cpuPct: 4 }, "win32")).here, true);
});

test("fast status reports measured CPU and overload without an active game", (t) => {
  const log = t.mock.method(console, "log", () => {});
  printStatus({ pc: { local: true, host: "test", activeGames: [], ramFreeGb: 8, ramTotalGb: 16 } }, 0, { cpuPct: 92 });
  assert.match(log.mock.calls[0].arguments[0], /^PC \(test\): CPU 92% \(overloaded\)/);
});

on_bash.gate(test)("a PC the owner disabled is never chosen, not even once every remote place ran out or on the last try", async () => {
  // Before: runWithRetry passed localFallback ("reserve", then "lastTry" on the fourth try) and placement put the
  // disabled PC back, last and then FIRST; `compute why` said "passed over pc: disabled" and then "then pc:".
  const cmd = 'echo "$COMPUTE_PLACE"; exit 17';
  const out = [], err = [];
  const snap = { pc: pc(), routing: { disabled: ["pc"] }, vps: vps() };
  const rows = [1, 2].map(() => makeRow({ place: "vps", cmd, exit: 127, wallMs: 100 }));
  const result = await runWithRetry(parseRunArgs(["--no-wait", "--no-sync", "--", cmd]), {
    history: { rows }, supervise: false, sink: { out: (s) => out.push(s.replace(/^\[[^\]]+\] /, "").trim()), err: (s) => err.push(s) },
  }, (_, probe) => {
    assert.equal(probe.hop, false);
    assert.equal(probe.tier, "full");
    return snap;
  });
  assert.deepEqual(out, [], "the command ran on the disabled PC");
  assert.equal(result.code, 69);
  assert.doesNotMatch(err.join(""), /falling back to local execution/);
  assert.match(err.join(""), /pc: disabled in Compute routing priority/);
  for (const localFallback of [undefined, "reserve", "lastTry"]) {
    const placed = places(buildCandidates(parseNeed("cpu"), { ...snap, localFallback }));
    assert.deepEqual(placed, ["vps"], `localFallback ${localFallback} chose ${placed}`);
  }
});

on_bash.gate(test)("pnpm remote deps install at the workspace root before a nested command", async () => {
  const repo = makeRepo({ "package.json": "{}", "pnpm-lock.yaml": "lockfileVersion: '9.0'", "pnpm-workspace.yaml": "packages: ['apps/*']", "apps/a/package.json": "{}" });
  const cache = mkdtempSync(path.join(os.tmpdir(), "compute-pnpm-"));
  try {
    const ws = await gitSnapshot(path.join(repo.dir, "apps/a"));
    const prelude = 'pnpm() { test -f pnpm-workspace.yaml && test "$*" = "install --frozen-lockfile" && mkdir -p apps/a/node_modules && echo ready > apps/a/node_modules/marker; }';
    const r = await runRemote(ws, "cat node_modules/marker && echo done > result.txt", { cache, prelude });
    assert.equal(r.code, 0, r.err.join("\n"));
    assert.deepEqual(r.out, ["ready"]);
    const { applyOutputs } = await import("./compute-pool/remote.mjs");
    const back = await applyOutputs(r.outTgz, { dest: path.join(repo.dir, "apps/a"), root: repo.dir, conflictDir: cache });
    assert.deepEqual(back.auto, ["apps/a/result.txt"]);
    const fail = await runRemote(ws, "echo should-not-run", { cache, prelude: "pnpm() { return 1; }" });
    assert.equal(fail.code, 69);
    assert.deepEqual(fail.out, []);
    // A lockfile no box can install (its package is gone from the registry) is not this box's fault: exit 65, not 69, so
    // compute does not try the next box with the same lockfile (2026-12-21: 2-3 boxes a job, 30-87 s of install each).
    const gone = await runRemote(ws, "echo should-not-run", {
      cache,
      prelude: "pnpm() { echo ' ERR_PNPM_FETCH_404  GET https://registry.example/pkg/078ff00: Not Found - 404' >&2; return 1; }",
    });
    assert.equal(gone.code, 65, gone.err.join("\n"));
    assert.deepEqual(gone.out, []);
    assert.match(gone.err.join("\n"), /cannot install on any machine: ERR_PNPM_FETCH_404/);
    assert.equal(retryPlan({ code: 65, poolFailure: false, tried: "boat:bx_1" }, { cmdParts: ["echo"] }), null, "no next box");
    assert.ok(retryPlan({ code: 69, poolFailure: true, tried: "boat:bx_1" }, { cmdParts: ["echo"] }), "a box's own failure still moves on");
  } finally {
    settle(cache);
    for (const d of [repo.dir, cache]) rmSync(d, { recursive: true, force: true });
  }
});

// 2026-12-21: every *.browser.test.tsx run on a Linux box failed with "Executable doesn't exist … chrome-headless-shell".
premise("os=linux,bash", import.meta.url).gate(test)("a job whose packages pin Playwright gets that version's Chromium once per box, its system libraries checked once", async () => {
  const browsersJson = JSON.stringify({ browsers: [
    { name: "chromium", revision: "1248", installByDefault: true },
    { name: "chromium-headless-shell", revision: "1248", installByDefault: true },
    { name: "webkit", revision: "2370", revisionOverrides: { mac14: "2251" } },
  ] }, null, 2);
  const repo = makeRepo({ "package.json": "{}", "pnpm-lock.yaml": "lockfileVersion: '9.0'", "pnpm-workspace.yaml": "packages: ['apps/*']", "apps/a/package.json": "{}" });
  const cache = mkdtempSync(path.join(os.tmpdir(), "compute-pw-"));
  const bin = path.join(cache, "bin");
  const reg = path.join(cache, "ms-playwright");
  const calls = path.join(cache, "calls");
  mkdirSync(bin);
  const store = "node_modules/.pnpm/playwright@1.64.1/node_modules";
  // pnpm's layout: playwright and its playwright-core side by side in the virtual store.
  const install = (core = true) => `pnpm() { mkdir -p ${store}/playwright ${store}/playwright-core && printf '%s\\n' '{' '  "name": "playwright",' '  "version": "1.64.1"' '}' > ${store}/playwright/package.json && : > ${store}/playwright/cli.js && ${core ? `printf '%s' '${browsersJson}' >` : "rm -f"} ${store}/playwright-core/browsers.json; }`;
  // The playwright CLI as a stand-in: install writes what Playwright's would (the markers and the shell binary).
  writeFileSync(path.join(bin, "node"), `#!/bin/sh
case "$1" in */playwright/cli.js) ;; *) exec '${process.execPath}' "$@";; esac
echo "$2 $3" >> '${calls}'
[ "$2" = install ] || exit 0
for d in chromium-1248 chromium_headless_shell-1248; do mkdir -p "$PLAYWRIGHT_BROWSERS_PATH/$d" && : > "$PLAYWRIGHT_BROWSERS_PATH/$d/INSTALLATION_COMPLETE"; done
x="$PLAYWRIGHT_BROWSERS_PATH/chromium_headless_shell-1248/chrome-headless-shell-linux64"
mkdir -p "$x" && printf '#!/bin/sh\\n' > "$x/chrome-headless-shell" && chmod +x "$x/chrome-headless-shell"
`, { mode: 0o755 });
  const lacking = (yes) => writeFileSync(path.join(bin, "ldd"), `#!/bin/sh\n${yes ? 'echo "\tlibnss3.so => not found"' : 'echo "\tlibc.so.6 => /lib/libc.so.6"'}\n`, { mode: 0o755 });
  writeFileSync(path.join(bin, "sudo"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, PLAYWRIGHT_BROWSERS_PATH: reg };
  delete env.PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD;
  const said = (r) => r.err.filter((l) => l.startsWith("compute: browsers:"));
  const callsMade = () => (existsSync(calls) ? readFileSync(calls, "utf8").trim().split("\n") : []);
  try {
    const ws = await gitSnapshot(path.join(repo.dir, "apps/a"));
    lacking(true);
    const first = await runRemote(ws, "echo ran", { cache, env, prelude: install() });
    assert.equal(first.code, 0, first.err.join("\n"));
    assert.deepEqual(first.out, ["ran"], "the command runs whatever the browser step found");
    assert.deepEqual(callsMade(), ["install chromium"]);
    assert.match(said(first)[0], /Playwright 1\.64\.1's chromium-1248 chromium_headless_shell-1248 not on this box, installing it once/);
    assert.match(said(first)[1], /Chromium ready in \d+ ms/);
    assert.match(said(first)[2], /Chromium lacks system libraries here: libnss3\.so\. They did not install/, "no passwordless sudo: it says what is missing");
    // The libraries came later (a bake): the next job checks them again, finds them and says nothing; after that it is stats only.
    lacking(false);
    const second = await runRemote(ws, "echo ran", { cache, env, prelude: install() });
    assert.deepEqual([second.code, second.out, said(second)], [0, ["ran"], []], second.err.join("\n"));
    assert.ok(existsSync(path.join(reg, "chromium_headless_shell-1248", ".compute-libs-ok")));
    lacking(true);
    const third = await runRemote(ws, "echo ran", { cache, env, prelude: install() });
    assert.deepEqual([third.code, said(third)], [0, []], "checked once per browser, not per job");
    assert.deepEqual(callsMade(), ["install chromium"], "installed once per box");
    // A browser gone (Playwright collected it) installs again; Playwright told to skip downloads, or no browsers.json, installs nothing.
    rmSync(path.join(reg, "chromium-1248"), { recursive: true, force: true });
    const skip = await runRemote(ws, "echo ran", { cache, env: { ...env, PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD: "1" }, prelude: install() });
    const bare = await runRemote(ws, "echo ran", { cache, env, prelude: install(false) });
    assert.deepEqual([said(skip), said(bare), callsMade()], [[], [], ["install chromium"]]);
    const again = await runRemote(ws, "echo ran", { cache, env, prelude: install() });
    assert.match(said(again)[0], /Playwright 1\.64\.1's chromium-1248 not on this box/);
    assert.deepEqual(callsMade(), ["install chromium", "install chromium"]);
  } finally {
    settle(cache);
    for (const d of [repo.dir, cache]) rmSync(d, { recursive: true, force: true });
  }
});

on_bash.gate(test)("dependencies install once per lockfile hash and link into each job; a changed lockfile installs again", async () => {
  const repo = makeRepo({ "package.json": '{"name":"t"}\n', "bun.lock": "lock-v1\n", "src/x.txt": "x\n" });
  const cache = mkdtempSync(path.join(os.tmpdir(), "compute-cache-"));
  try {
    // Keep the stand-in in the remote shell so it takes precedence over any installed Bun.
    const prelude = `bun() {
  [ "$1" = --version ] && { echo 9.9.9; return; }
  echo install >> "${sh(cache)}/installs"
  mkdir -p node_modules/fake/.bin-x
  cp bun.lock node_modules/fake/from.txt
}`;
    // From src/ the nearest package.json + lockfile is the repo root's: node_modules lands there.
    const cmd = 'cd "$(git rev-parse --show-toplevel)" && cat node_modules/fake/from.txt && mkdir node_modules/.vite && echo job-cache > node_modules/.vite/x';
    const installs = () => readFileSync(path.join(cache, "installs"), "utf8").trim().split("\n").length;
    const a = await runRemote(await gitSnapshot(path.join(repo.dir, "src")), cmd, { cache, prelude });
    assert.equal(a.code, 0, a.err.join("\n"));
    assert.deepEqual(a.out, ["lock-v1"]);
    assert.ok(a.err.some((l) => /deps: bun.lock cache installed/.test(l)));
    const b = await runRemote(await gitSnapshot(repo.dir), cmd, { cache, prelude });
    assert.equal(b.code, 0, b.err.join("\n"));
    assert.ok(b.err.some((l) => /deps: bun.lock cache hit/.test(l)));
    assert.equal(installs(), 1);
    const [key] = readdirSync(path.join(cache, "deps")).filter((d) => !d.endsWith(".lock"));
    assert.equal(existsSync(path.join(cache, "deps", key, "node_modules", ".vite")), false, "a job's own writes stay in its node_modules");
    writeFileSync(path.join(repo.dir, "bun.lock"), "lock-v2\n");
    const c = await runRemote(await gitSnapshot(repo.dir), cmd, { cache, prelude });
    assert.deepEqual(c.out, ["lock-v2"]);
    assert.equal(installs(), 2);
  } finally {
    settle(cache);
    for (const d of [repo.dir, cache]) rmSync(d, { recursive: true, force: true });
  }
});

test("Colab: every GPU tier is asked at once, the cheapest yes wins, and every other session that came up is stopped", async () => {
  const started = [];
  const stopped = [];
  const answer = {};
  const run = (args) => {
    started.push(args[2]);
    return new Promise((resolve) => (answer[args[args.indexOf("--gpu") + 1]] = (ok, out = ok ? "up" : "HTTP 503 capacity") => resolve({ ok, code: ok ? 0 : 1, out })));
  };
  const stop = async (name) => (stopped.push(name), { ok: true, out: "" });
  let done = false;
  const pending = startSession("pool-1", ["L4", "T4", "A100", "H100"], { run, stop }).then((st) => ((done = true), st));
  // All four requests are out before any answer comes back.
  assert.deepEqual(started, ["pool-1-l4", "pool-1-t4", "pool-1-a100", "pool-1-h100"]);
  const tick = () => new Promise((r) => setImmediate(r));
  answer.A100(true);
  await tick();
  assert.equal(done, false, "a dearer yes waits for the cheaper tiers' answers");
  answer.L4(false);
  answer.T4(true);
  const st = await pending;
  assert.equal(st.tier, "T4");
  assert.equal(st.session, "pool-1-t4");
  answer.H100(true); // came up after the choice: stopped too
  await st.settled;
  assert.deepEqual(stopped.sort(), ["pool-1-a100", "pool-1-h100"]);
  assert.deepEqual(st.tried, [{ tier: "L4", message: "HTTP 503 capacity" }]);
  const solo = startSession("pool-2", ["L4"], { run, stop });
  answer.L4(false);
  const none = await solo;
  assert.deepEqual([none.ok, none.tried[0].tier, started.at(-1)], [false, "L4", "pool-2"]);
});

test("marker stream: HAVE and NEED with the store's commits", () => {
  const got = [];
  const ms = new MarkerStream("q", { onLine: (l) => got.push(l), onHave: () => got.push("have"), onNeed: (t) => got.push(t) });
  ms.push(Buffer.from("__CW_q_NEED \n__CW_q_NEED aaa bbb \n__CW_q_HAVE\n"));
  assert.deepEqual(got, [[], ["aaa", "bbb"], "have"]);
});

// ---- status parsers ----

test("parses Colab usage, sessions.json and the VPS probe", () => {
  const u = parseColabUsage("Compute units balance: 1080.25\nConsumption rate: 14.49 / hr");
  assert.equal(u.balanceCu, 1080.25);
  assert.equal(u.rateCuPerHour, 14.49);
  assert.deepEqual(parseColabSessionsFile(JSON.stringify({ sessions: { qwen4_qpush: { name: "qwen4_qpush", accelerator: "A100", variant: "GPU" } } })), [{ name: "qwen4_qpush", hardware: "A100" }]);
  assert.deepEqual(
    parseColabSessionsFile(JSON.stringify({ sessions: { a: { name: "pool-std", accelerator: "NONE", variant: "DEFAULT", machine_shape: "STANDARD" }, b: { name: "pool-hm", accelerator: "NONE", variant: "DEFAULT", machine_shape: "HIGH_RAM" } } })),
    [{ name: "pool-std", hardware: "DEFAULT" }, { name: "pool-hm", hardware: "DEFAULT", highMem: true }],
  );
  // Warm standard-RAM Colab sessions (~12 GB) are skipped when need.ramGb > 10; Colab is skipped entirely when need.ramGb > 50.
  const colabSnap = {
    colab: { available: true, sessions: [{ name: "pool-std", hardware: "DEFAULT" }, { name: "pool-hm", hardware: "DEFAULT", highMem: true }] },
    gcp: { available: true },
  };
  const r48 = buildCandidates(parseNeed("cpu:48g"), colabSnap);
  assert.deepEqual(r48.candidates.map((c) => c.place), ["colab:pool-hm", "colab:new", "gcp:new"]);
  assert.ok(r48.notes.some((n) => /colab:pool-std: standard-RAM session/.test(n)), r48.notes.join("\n"));
  const r52 = buildCandidates(parseNeed("cpu:52g"), colabSnap);
  assert.deepEqual(r52.candidates.map((c) => c.place), ["gcp:new"]);
  assert.ok(r52.notes.some((n) => /colab: high-RAM CPU sessions have ~51 GB RAM, need 52 GB/.test(n)), r52.notes.join("\n"));
  // A session whose runtime token expired is not warm any more (the CLI refreshes it on every use); one with no expiry is kept.
  const at = (iso) => ({ name: iso ?? "none", accelerator: "NONE", variant: "DEFAULT", token_expires_at: iso });
  const raw = JSON.stringify({ a: at("2026-12-11T20:40:00+00:00"), b: at("2026-12-12T07:42:00Z"), c: at("2026-12-13T02:00:00Z"), d: at(null) });
  assert.deepEqual(parseColabSessionsFile(raw, Date.parse("2026-12-13T01:00:00Z")).map((s) => s.name), ["2026-12-13T02:00:00Z", "none"]);
  const v = parseVpsProbe([
    "OK=1", "CPU_BEFORE=cpu 100 0 0 100", "CPU_AFTER=cpu 170 0 0 130", "LOAD1=0.52", "CORES=12",
    "RAM_MB=48128 41984", "DISK_GB=387 290 25%", "ARK_MAPS=6", "ASA_SERVERS=1", "T3_ACTIVE=active",
    "USER_CPU=400000 100000", "POOL_CPU=max 100000", "POOL_RAM=12884901888", "POOL_IDLE=1", "POOL_MEM=anon 2147483648",
    "CPU_UPTIME_BEFORE=4.20", "CPU_UPTIME_AFTER=4.70", "POOL_STAT_BEFORE=usage_usec 3200000", "POOL_STAT_AFTER=usage_usec 5000000",
    "PSI_cpu=some avg10=67.63 avg60=1.00 avg300=0.33 total=123", "PSI_memory=some avg10=0.00 avg60=0.01 avg300=0.05 total=45",
    "SYSTEM_PSI_cpu=some avg10=2.42 avg60=1.00 avg300=0.33 total=123",
  ].join("\n"));
  assert.equal(v.reachable, true);
  assert.equal(v.ramAvailGb, 41);
  assert.equal(v.arkMapsRunning, 6);
  assert.equal(v.asaServersRunning, 1);
  assert.equal(v.gameServersRunning, 7);
  assert.equal(v.cpuPct, 70);
  assert.equal(v.cgroupQuotaCores, 4);
  assert.equal(v.poolCpuIdle, true);
  assert.equal(v.poolCpuPct, 30);
  assert.equal(v.poolRamUsedGb, 2);
  assert.deepEqual(v.psi, { cpu10: 2.42, mem10: 0, io10: null });
  assert.equal(v.psiSource, "mixed");
  assert.equal(v.cgroupMemMaxGb, 12);
  assert.equal(parseVpsProbe("OK=1\nARK_MAPS=2").gameServersRunning, 2);
});

test("GPU holders: only processes with VRAM (Windows lists every desktop app as N/A)", () => {
  assert.deepEqual(parseGpuApps("1804, [Insufficient Permissions], [N/A]\n4242, C:\\bin\\sample-model.exe, 6800\n"), [{ pid: 4242, name: "sample-model.exe", usedMb: 6800 }]);
});

test("threads go to the linked VPS T3 host when it is up, and spill to Linux fleet when the game host is protected", () => {
  const d = pickThread({
    pc: pc(),
    vps: vps({ t3Active: true, ramAvailGb: 9.8 }),
    t3: { tunnelUp: true, vpsEnvironmentId: "env-test-1234", vpsWorkspaceProjectId: "p" },
  });
  assert.equal(d.target, "vps-t3");
  assert.match(d.how, /env-test-1234/);
  const poolBox = {
    id: "worker-east", label: "pool-box", online: true, caps: ["workspace"],
    hardware: { platform: "linux", cores: 12, ramTotalGb: 47, diskTotalGb: 386 },
    limits: { enabled: true, maxCores: 12, maxRamGb: 42 }, telemetry: { cpuPct: 1, ramFreeGb: 44, diskFreeGb: 238 },
  };
  const dBusy = pickThread({
    pc: pc(),
    vps: vps({ t3Active: true, cpuPct: 95, ramAvailGb: 16 }),
    fleetNodes: [poolBox],
    t3: { tunnelUp: true, vpsEnvironmentId: "env-test-1234", vpsWorkspaceProjectId: "p" },
  });
  assert.equal(dBusy.target, "linux-pool");
  assert.match(dBusy.reason, /game-host protected.*pool-box/i);
  // pickEnv also respects routing priority (boat > pool-box > vps) and the game host's protection.
  const e = pickEnv({ os: "linux", gpu: null, envVerified: false, needs: [] }, {
    vps: vps({ t3Active: true, cpuPct: 25, ramAvailGb: 40 }),
    t3: { tunnelUp: true, vpsEnvironmentId: "env-test-1234", vpsWorkspaceProjectId: "p" },
    fleetNodes: [poolBox],
    routing: { cpuOrder: ["boat", "fleet:worker-east", "colab", "gcp", "vps", "pc"], gpuOrder: [], disabled: [] },
  });
  assert.equal(e.target, "linux-pool");
  assert.equal(e.ready, true);
  assert.match(e.reason, /fleet:worker-east/);
  // Explicit Windows-only commands skip Linux places before running.
  const winOnly = buildCandidates(parseNeed("cpu"), {
    vps: vps({ ramAvailGb: 40 }),
    fleetNodes: [poolBox],
    pc: pc(),
    cmd: "ShooterGame.exe -nullrhi",
  });
  assert.deepEqual(winOnly.candidates.map((c) => c.place), ["pc"]);
  assert.ok(winOnly.notes.some((n) => /vps:.*Windows-only/.test(n)), winOnly.notes.join("\n"));
});

test("placement keeps heavy pool jobs off the active door runner (by cap, role, or hosts.json door-runner fleetNodeId)", () => {
  const mkNode = (over = {}) => ({
    id: "dev-box-door", label: "door-host", online: true, caps: ["workspace"],
    hardware: { platform: "linux", cores: 12, ramTotalGb: 47, diskTotalGb: 386 },
    limits: { enabled: true, maxCores: 12, maxRamGb: 42 }, telemetry: { cpuPct: 5, ramFreeGb: 44, diskFreeGb: 200 },
    ...over,
  });
  const base = { vps: { reachable: false }, pc: null, colab: { available: false }, gcp: { available: false }, boat: { available: false } };
  // Control: an ordinary Linux fleet node is eligible.
  const plain = buildCandidates(parseNeed("cpu"), { ...base, fleetNodes: [mkNode()] });
  assert.deepEqual(plain.candidates.map((c) => c.place), ["fleet:dev-box-door"]);
  // Excluded when worker advertises door-runner cap.
  const byCap = buildCandidates(parseNeed("cpu"), { ...base, fleetNodes: [mkNode({ caps: ["workspace", "door-runner"] })] });
  assert.deepEqual(byCap.candidates, []);
  assert.match(byCap.notes.join("\n"), /serving doors/i);
  // Excluded when hub tags node with role door-runner.
  const byRole = buildCandidates(parseNeed("cpu"), { ...base, fleetNodes: [mkNode({ role: "door-runner" })] });
  assert.deepEqual(byRole.candidates, []);
  assert.match(byRole.notes.join("\n"), /serving doors/i);
  // Excluded when hosts.json says its fleetNodeId holds door-runner (even before the worker restarts).
  const byHost = buildCandidates(parseNeed("cpu"), { ...base, fleetNodes: [mkNode()], doorRunnerNodeIds: ["dev-box-door"] });
  assert.deepEqual(byHost.candidates, []);
  assert.match(byHost.notes.join("\n"), /serving doors/i);
});

test("a job on the RTX 3070 gives the card back mid-run when the owner starts a game or the card runs hot", async () => {
  const { runJob, yieldReason, EXIT_YIELD } = await import("./compute-pool/job.mjs");
  const { parseNeed } = await import("./compute-pool/place.mjs");
  assert.equal(yieldReason({ activeGames: [], gpu: { tempC: 60 } }), null);
  assert.equal(yieldReason({ activeGames: [{ name: "ShooterGame" }], gpu: { tempC: 60 } }), "game started (ShooterGame)");
  assert.match(yieldReason({ activeGames: [], gpu: { tempC: 84 } }), /GPU at 84 C/);
  assert.equal(yieldReason({ activeGames: [], gpu: { tempC: 84 } }, 80, { gpu: false }), null, "heat only stops GPU jobs");
  assert.equal(yieldReason({ activeGames: [{ name: "Marathon" }], cores: 24, cpuPct: 15 }, 80, { gpu: false }), null, "CPU job keeps running while a game has measured room");
  assert.match(yieldReason({ activeGames: [{ name: "Marathon" }], cores: 24, cpuPct: 50 }, 80, { gpu: false }), /game active \(Marathon\).*>= 35%/);
  assert.match(yieldReason({ activeGames: [{ name: "Marathon" }] }, 80, { gpu: false }), /no live whole-PC CPU reading/, "unmeasured CPU while gaming fails closed");
  const snap = { pc: pc({ local: true, activeGames: [], gpu: { name: "RTX 3070", utilPct: 2, vramUsedMb: 800, vramTotalMb: 8192, tempC: 50 } }) };
  let probes = 0;
  const t0 = performance.now();
  const r = await runJob(
    {
      need: parseNeed("rtx3070"),
      cmdParts: process.platform === "win32" ? ["ping", "-n", "61", "127.0.0.1"] : ["sleep", "60"],
      outs: [],
      sync: false,
      cwd: os.tmpdir(),
      label: "yield-test",
      yieldPollMs: 50,
      probePc: async () => (++probes >= 2 ? { activeGames: [{ name: "ShooterGame" }], gpu: { tempC: 50 } } : { activeGames: [], gpu: { tempC: 50 } }),
    },
    snap,
  );
  assert.equal(r.code, EXIT_YIELD);
  assert.equal(r.place, "pc:gpu");
  assert.ok(performance.now() - t0 < 20000, "the job was stopped, not left to run its 60 s");
});

test("rtx3070 ignores idle desktop util at low power (210 MHz Chrome/Discord), but blocks real GPU load", () => {
  const desktopIdle = buildCandidates(parseNeed("rtx3070"), {
    pc: pc({ local: true, gpu: { name: "RTX 3070", utilPct: 36, powerW: 22, vramUsedMb: 900, vramTotalMb: 8192, tempC: 44 } }),
  });
  assert.deepEqual(desktopIdle.candidates.map((c) => c.place), ["pc:gpu"]);

  const realLoad = buildCandidates(parseNeed("rtx3070"), {
    pc: pc({ local: true, gpu: { name: "RTX 3070", utilPct: 36, powerW: 140, vramUsedMb: 900, vramTotalMb: 8192, tempC: 60 } }),
  });
  assert.equal(realLoad.candidates.length, 0);
  assert.match(realLoad.notes[0], /36% util at 140 W/);
});

on_bash.gate(test)("a PC job that finished before the probe and broker reply keeps its exit", async (t) => {
  const { runJob } = await import("./compute-pool/job.mjs");
  const cwd = mkdtempSync(path.join(os.tmpdir(), "compute-late-game-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const { promise, resolve } = Promise.withResolvers();
  const seq = [];
  const server = http.createServer((req, res) => {
    req.resume();
    if (req.url === "/release") {
      seq.push("released after command exit");
      resolve({ activeGames: [{ name: "game" }] });
    }
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ ok: true, ...(req.url === "/release" && { revoked: "game started" }) }));
  });
  await new Promise((ok) => server.listen(0, "127.0.0.1", ok));
  t.after(() => server.close());
  const gpu = { name: "RTX 3070", utilPct: 2, vramUsedMb: 800, vramTotalMb: 8192, tempC: 50 };
  const r = await runJob({
    need: parseNeed("rtx3070"), cmdParts: ["n=0; until [ -f probe ] || [ $n -ge 1500 ]; do n=$((n+1)); sleep 0.02; done"], cwd, outs: [], sync: false,
    gpuBroker: true, gpuBrokerUrl: `http://127.0.0.1:${server.address().port}`,
    supervise: false, yieldPollMs: 10, live: false, sink: { out: () => {}, err: () => {} },
    probePc: () => {
      seq.push("probe started");
      writeFileSync(path.join(cwd, "probe"), "");
      return promise;
    },
  }, { pc: pc({ local: true, activeGames: [], gpu }) });
  assert.deepEqual(seq, ["probe started", "released after command exit"]);
  assert.equal(r.code, 0);
});

// ---- Google Cloud overflow, spend guard and teardown (gcp.mjs) ----


test("gcloud is found on PATH, then in the per-user SDK; the SDK's own Python is used when it is there", async () => {
  const { findGcloud, gcloudArgv } = await import("./compute-pool/gcp.mjs");
  const sdk = "C:\\Users\\j\\AppData\\Local\\Google\\Cloud SDK\\google-cloud-sdk"; // public-leak: ok
  const have = (set) => (p) => set.has(p);
  const userSdk = findGcloud({
    platform: "win32",
    env: { PATH: "C:\\Windows", LOCALAPPDATA: "C:\\Users\\j\\AppData\\Local" }, // public-leak: ok
    exists: have(new Set([`${sdk}\\bin\\gcloud.cmd`, `${sdk}\\platform\\bundledpython\\python.exe`, `${sdk}\\lib\\gcloud.py`])),
  });
  assert.equal(userSdk.bin, `${sdk}\\bin\\gcloud.cmd`);
  assert.deepEqual(gcloudArgv(userSdk, ["config", "list"]), [`${sdk}\\platform\\bundledpython\\python.exe`, `${sdk}\\lib\\gcloud.py`, "config", "list"]);
  const onPath = findGcloud({ platform: "linux", env: { PATH: "/usr/bin:/opt/g/bin", HOME: "/home/j" }, exists: have(new Set(["/opt/g/bin/gcloud"])) }); // public-leak: ok
  assert.deepEqual(gcloudArgv(onPath, ["info"]), ["/opt/g/bin/gcloud", "info"]);
  assert.equal(findGcloud({ platform: "linux", env: { PATH: "/usr/bin" }, exists: () => false }), null);
  const pinned = findGcloud({ platform: "linux", env: { COMPUTE_GCLOUD: "/x/gcloud", PATH: "/opt/g/bin" }, exists: have(new Set(["/x/gcloud", "/opt/g/bin/gcloud"])) });
  assert.equal(pinned.bin, "/x/gcloud");
});

test("GCP comes after Colab for GPU and (with the idle PC ahead of it) CPU work, never with --no-paid, and an extra provider comes after GCP", () => {
  const gcp = { available: true };
  const gpu = buildCandidates(parseNeed("gpu:24g"), { colab: colab(), gcp, pc: pc() });
  assert.deepEqual(gpu.candidates.map((c) => c.place), ["colab:new", "gcp:new"]);
  assert.equal(gpu.candidates[1].machine, "a2-ultragpu-1g"); // only the A100 80GB has 24+ GB among our quota
  assert.equal(buildCandidates(parseNeed("gpu"), { colab: colab(), gcp, pc: pc() }).candidates[1].tier, "T4");
  const cpu = buildCandidates(parseNeed("cpu"), { vps: vps(), colab: colab(), gcp, pc: pc({ cores: 24, cpuPct: 50, activeGames: [{ name: "Marathon" }] }) });
  assert.deepEqual(cpu.candidates.map((c) => c.place), ["vps", "colab:new", "gcp:new"]);
  assert.match(cpu.candidates[2].why, /e2-standard-2, ~\$0\.0\d+\/h from free credit/);
  const noPaid = buildCandidates(parseNeed("gpu"), { colab: colab(), gcp, pc: pc(), noPaid: true });
  assert.deepEqual(noPaid.candidates.map((c) => c.place), ["colab:new"]);
  assert.ok(noPaid.notes.includes("gcp: skipped (--no-paid)"));
  const extra = { id: "extra", candidates: () => ({ candidates: [{ place: "extra:new", exclusive: false, kind: "extra", why: "test" }], notes: [] }) };
  const withExtra = buildCandidates(parseNeed("cpu"), { vps: vps({ reachable: false }), colab: { available: false }, gcp, extraProviders: [extra], pc: pc({ ramFreeGb: 9 }) });
  assert.deepEqual(withExtra.candidates.map((c) => c.place), ["gcp:new", "extra:new"], "a PC with under 8 GB to spare is never offered, and an extra provider comes after GCP");
  const pcLast = buildCandidates(parseNeed("cpu"), { vps: vps({ reachable: false }), colab: { available: false }, gcp, extraProviders: [extra], pc: pc() });
  assert.deepEqual(pcLast.candidates.map((c) => c.place), ["pc", "gcp:new", "extra:new"], "the idle PC goes before a GCP VM that must boot, and the extra provider comes last");
});

test("fleet machines take synced jobs only when their worker can unpack a workspace", () => {
  const node = (id, caps) => ({ id, label: id, online: true, caps, telemetry: { ramFreeGb: 30 }, limits: { enabled: true, maxRamGb: 8 }, hardware: { hostname: id } });
  const r = buildCandidates(parseNeed("cpu"), { vps: vps({ reachable: false }), fleetNodes: [node("old-box", []), node("new-box", ["workspace", "outs"])], colab: { available: false }, sync: true });
  assert.deepEqual(r.candidates.map((c) => c.place), ["fleet:new-box"]);
  assert.ok(r.notes.some((n) => /old-box: runs a worker without workspace sync/.test(n)));
  assert.ok(!r.notes.some((n) => /can't receive a workspace/.test(n)));
});

test("Spot prices: machines from the catalog rates, unknown types priced high, the cheapest machine for a need", async () => {
  const { hourlyUsd, machineFor, specOfMachine, FALLBACK_PRICES } = await import("./compute-pool/gcp.mjs");
  // e2-standard-2: 2 x 0.01309 + 8 x 0.001754 = 0.04021
  assert.ok(Math.abs(hourlyUsd(specOfMachine("e2-standard-2"), FALLBACK_PRICES) - 0.04021) < 1e-4);
  assert.equal(specOfMachine("g2-standard-16").tier, "L4");
  assert.equal(specOfMachine("weird-thing"), null);
  assert.equal(machineFor(parseNeed("cpu:16g")).machine, "e2-standard-8");
  assert.equal(machineFor(parseNeed("gpu:l4")).machine, "g2-standard-8");
  assert.equal(machineFor(parseNeed("gpu:h100")), null);
});

test("spend since the recorded credit comes from the audit log: failed creates are free, running VMs bill to now, gone ones to their delete", async () => {
  const { spendFromAudit, FALLBACK_PRICES, hourlyUsd, specOfMachine } = await import("./compute-pool/gcp.mjs");
  const ins = (op, t, first, extra = {}) => ({
    timestamp: t,
    severity: extra.error ? "ERROR" : "NOTICE",
    operation: { id: op, first, last: !first },
    protoPayload: {
      methodName: "v1.compute.instances.insert",
      resourceName: `projects/p/zones/z/instances/${extra.name || "vm1"}`,
      ...(first ? { request: { machineType: `zones/z/machineTypes/${extra.mt || "e2-standard-2"}`, scheduling: { maxRunDuration: { seconds: "7200" }, provisioningModel: "SPOT" }, disks: [{ initializeParams: { diskSizeGb: "20", diskType: "zones/z/diskTypes/pd-ssd" } }] } } : {}),
      ...(extra.error ? { status: { code: 8 } } : {}),
    },
  });
  const del = (name, t) => ({ timestamp: t, operation: { id: `d-${name}`, first: true }, protoPayload: { methodName: "v1.compute.instances.delete", resourceName: `projects/p/zones/z/instances/${name}` } });
  const entries = [
    ins("a", "2026-12-07T10:00:00Z", true, { name: "fail", mt: "g2-standard-16" }),
    ins("a", "2026-12-07T10:00:05Z", false, { name: "fail", error: true }),
    ins("b", "2026-12-07T10:00:00Z", true, { name: "vm1" }),
    ins("b", "2026-12-07T10:00:10Z", false, { name: "vm1" }),
    del("vm1", "2026-12-07T11:00:10Z"),
    ins("c", "2026-12-07T12:00:00Z", true, { name: "vm2", mt: "g2-standard-8" }),
    ins("c", "2026-12-07T12:00:00Z", false, { name: "vm2" }),
  ];
  const now = Date.parse("2026-12-07T12:30:00Z");
  const s = spendFromAudit(entries, [{ name: "vm2", machine: "g2-standard-8" }], { since: "2026-12-07T09:00:00Z", now });
  assert.deepEqual(s.vms.map((v) => [v.name, v.running, Number(v.hours.toFixed(2))]), [["vm1", false, 1], ["vm2", true, 0.5]]);
  const want = hourlyUsd(specOfMachine("e2-standard-2"), FALLBACK_PRICES, 20) * 1 + hourlyUsd(specOfMachine("g2-standard-8"), FALLBACK_PRICES, 20) * 0.5;
  assert.ok(Math.abs(s.usd - want) < 1e-6);
  // a VM that is gone without a delete entry bills to its max-run cap, not forever
  const capped = spendFromAudit(entries.slice(5), [], { since: "2026-12-07T09:00:00Z", now: Date.parse("2026-12-08T12:00:00Z") });
  assert.equal(Number(capped.vms[0].hours.toFixed(2)), 2);
  // a create with no provisioning model is On-Demand with a pd-standard disk, the API's defaults
  const od = ins("o", "2026-12-07T12:00:00Z", true, { name: "od" });
  delete od.protoPayload.request.scheduling.provisioningModel;
  delete od.protoPayload.request.disks[0].initializeParams.diskType;
  const odSpend = spendFromAudit([od, { ...ins("o", "2026-12-07T12:00:00Z", false, { name: "od" }) }, del("od", "2026-12-07T13:00:00Z")], [], { since: "2026-12-07T09:00:00Z", now });
  const { vmUsdH } = await import("./compute-pool/gcp.mjs");
  assert.ok(Math.abs(odSpend.usd - vmUsdH({ machine: "e2-standard-2", spot: false, disks: [{ type: "pd-standard", sizeGb: 20 }] }).total) < 1e-9);
});

test("a VM's $/h: Spot or On-Demand rates, GPUs in the machine type or attached, disks by type, the external IP; a stopped VM bills only disk", async () => {
  const { vmUsdH, machineSpec, FALLBACK_PRICES: P } = await import("./compute-pool/gcp.mjs");
  // e2-standard-4 Spot, 50 GB pd-balanced, ephemeral IP: the ARK prototype VM, $0.0898/h
  const ark = vmUsdH({ machine: "e2-standard-4", spot: true, disks: [{ type: "pd-balanced", sizeGb: 50 }], externalIp: true });
  assert.ok(Math.abs(ark.compute - (4 * P.core.e2 + 16 * P.ramGb.e2)) < 1e-9);
  assert.ok(Math.abs(ark.disk - (50 * 0.1) / 730) < 1e-9);
  assert.equal(ark.ip, P.ip.spotVmH);
  assert.ok(Math.abs(ark.total - 0.0898) < 5e-4, `ark VM ${ark.total}`);
  const od = vmUsdH({ machine: "e2-standard-4", spot: false, externalIp: true });
  assert.ok(Math.abs(od.compute - (4 * P.onDemand.core.e2 + 16 * P.onDemand.ramGb.e2)) < 1e-9);
  assert.equal(od.ip, P.ip.standardVmH);
  assert.ok(od.compute > ark.compute);
  // g2 carries its L4 in the machine type; n1 only has the cards attached
  assert.deepEqual(machineSpec("g2-standard-24").gpus, [{ tier: "L4", count: 2 }]);
  assert.equal(vmUsdH({ machine: "g2-standard-8" }).gpu, P.gpu.L4);
  assert.equal(vmUsdH({ machine: "n1-standard-4", spot: false, accels: [{ type: "nvidia-tesla-t4", count: 2 }] }).gpu, 2 * P.onDemand.gpu.T4);
  assert.equal(vmUsdH({ machine: "n1-standard-4" }).gpu, 0);
  const stopped = vmUsdH({ machine: "g2-standard-8", disks: [{ type: "pd-ssd", sizeGb: 100 }], externalIp: true, running: false });
  assert.deepEqual([stopped.compute, stopped.gpu, stopped.ip], [0, 0, 0]);
  assert.ok(Math.abs(stopped.total - (100 * 0.17) / 730) < 1e-9);
  // shared-core e2 bills a fraction of a vCPU; unknown types price high
  assert.ok(Math.abs(vmUsdH({ machine: "e2-micro" }).compute - (0.25 * P.core.e2 + 1 * P.ramGb.e2)) < 1e-9);
  assert.equal(vmUsdH({ machine: "zz-mystery-9" }).compute, 5);
});

test("catalog SKUs land in the right price book; commitments, DWS and regional variants are skipped", async () => {
  const { applySku, FALLBACK_PRICES } = await import("./compute-pool/gcp.mjs");
  const book = structuredClone(FALLBACK_PRICES);
  applySku(book, "Spot Preemptible E2 Instance Core running in Americas", 0.011);
  applySku(book, "E2 Instance Core running in Americas", 0.022);
  applySku(book, "N1 Predefined Instance Ram running in Americas", 0.0043);
  applySku(book, "Nvidia L4 GPU attached to Spot Preemptible VMs running in Americas", 0.21);
  applySku(book, "Nvidia L4 GPU running in Americas", 0.56);
  applySku(book, "Balanced PD Capacity", 0.1);
  applySku(book, "External IP Charge on a Spot Preemptible VM", 0.0025);
  applySku(book, "Static Ip Charge", 0.01);
  applySku(book, "Network Internet Data Transfer Out from Americas to Americas", 0.08, 0.12);
  applySku(book, "Commitment v1: E2 Cpu in Americas for 1 Year", 0.001);
  applySku(book, "DWS Defined Duration Nvidia L4 GPU running in Americas", 0.001);
  applySku(book, "E2 Instance Core running in Americas (Regional)", 0.001);
  assert.deepEqual([book.core.e2, book.onDemand.core.e2, book.onDemand.ramGb.n1, book.gpu.L4, book.onDemand.gpu.L4], [0.011, 0.022, 0.0043, 0.21, 0.56]);
  assert.deepEqual([book.diskGbMonth["pd-balanced"], book.ip.spotVmH, book.ip.idleStaticH, book.egressGb], [0.1, 0.0025, 0.01, 0.12]);
});

/** A project with one of everything: Spot and On-Demand VMs, with and without GPUs, pool and not, stopped, plus loose disk, IPs, bucket, snapshot. */
function gcpFixture(now) {
  const ago = (h) => new Date(now - h * 3.6e6).toISOString();
  const vm = (name, machine, extra = {}) => ({
    name, zone: "projects/p/zones/us-central1-a", status: "RUNNING", machineType: `zones/us-central1-a/machineTypes/${machine}`, creationTimestamp: ago(1), lastStartTimestamp: ago(1),
    disks: [{ source: `projects/p/zones/us-central1-a/disks/${name}`, diskSizeGb: "50", boot: true, autoDelete: true }],
    networkInterfaces: [{ networkIP: "10.0.0.2", accessConfigs: [{ natIP: "203.0.113.7" }] }], ...extra,
  });
  const disk = (name, type, sizeGb, users = [name]) => ({ name, zone: "zones/us-central1-a", type: `zones/us-central1-a/diskTypes/${type}`, sizeGb: String(sizeGb), status: "READY", creationTimestamp: ago(1), users: users.map((u) => `projects/p/zones/us-central1-a/instances/${u}`) });
  return {
    instances: [
      vm("render-proto", "e2-standard-4", { scheduling: { provisioningModel: "SPOT", maxRunDuration: { seconds: "7200" }, instanceTerminationAction: "DELETE" }, labels: { "project-tag": "ark" } }),
      vm("pool-abc", "g2-standard-8", { scheduling: { provisioningModel: "SPOT", maxRunDuration: { seconds: "3600" } }, labels: { "compute-pool": "1", job: "cj-abc" }, creationTimestamp: ago(0.5), lastStartTimestamp: ago(0.5) }),
      vm("od-box", "n1-standard-4", { scheduling: { provisioningModel: "STANDARD" }, guestAccelerators: [{ acceleratorType: "projects/p/zones/z/acceleratorTypes/nvidia-tesla-t4", acceleratorCount: 1 }], networkInterfaces: [{ networkIP: "10.0.0.3" }] }),
      vm("parked", "e2-medium", { status: "TERMINATED", scheduling: { preemptible: false } }),
    ],
    disks: [disk("render-proto", "pd-balanced", 50), disk("pool-abc", "pd-balanced", 50), disk("od-box", "pd-ssd", 50), disk("parked", "pd-standard", 50), disk("scratch", "pd-standard", 200, [])],
    addresses: [
      { name: "idle-ip", region: "regions/us-central1", address: "203.0.113.9", addressType: "EXTERNAL", status: "RESERVED", creationTimestamp: ago(1) },
      { name: "used-ip", region: "regions/us-central1", address: "203.0.113.10", addressType: "EXTERNAL", status: "IN_USE", users: ["projects/p/zones/z/instances/od-box"] },
      { name: "inside", region: "regions/us-central1", address: "10.0.0.50", addressType: "INTERNAL", status: "RESERVED" },
    ],
    bucket: { name: "art-bucket", location: "US-CENTRAL1", locationType: "region", storageClass: "STANDARD", timeCreated: ago(1) },
    objects: [[{ size: String(3 * 2 ** 30) }, { size: String(2 ** 30) }], [{ size: String(2 ** 30) }]],
    snapshots: [{ name: "snap-1", storageBytes: String(2 * 2 ** 30), sourceDisk: "zones/z/disks/scratch", creationTimestamp: ago(1) }],
  };
}

/** A fetch that serves gcpFixture() by URL, two pages for the bucket's objects, and a 403 for images. */
function fakeGcpFetch(fx, calls = []) {
  return async (url, init = {}) => {
    calls.push({ url, method: init.method || "GET" });
    const u = new URL(url);
    const json = (status, body) => ({ ok: status < 400, status, text: async () => JSON.stringify(body) });
    const p = u.pathname;
    if (p.endsWith("/aggregated/instances")) return json(200, { items: { "zones/us-central1-a": { instances: fx.instances }, "zones/us-east4-a": { warning: { code: "NO_RESULTS_ON_PAGE" } } } });
    if (p.endsWith("/aggregated/disks")) return json(200, { items: { "zones/us-central1-a": { disks: fx.disks } } });
    if (p.endsWith("/aggregated/addresses")) return json(200, { items: { "regions/us-central1": { addresses: fx.addresses } } });
    if (p.endsWith("/global/addresses")) return json(200, {});
    if (p.endsWith("/global/snapshots")) return json(200, { items: fx.snapshots });
    if (p.endsWith("/global/images")) return json(403, { error: { message: "images: permission denied" } });
    if (p === "/storage/v1/b") return json(200, { items: [fx.bucket] });
    if (p === `/storage/v1/b/${fx.bucket.name}/o`) return u.searchParams.get("pageToken") ? json(200, { items: fx.objects[1] }) : json(200, { items: fx.objects[0], nextPageToken: "p2" });
    if (p.endsWith("/billingInfo")) return json(200, { billingEnabled: true, billingAccountName: "billingAccounts/EXAMPLE-FREE-CREDIT" });
    if (p === "/compute/v1/projects/example-compute-proj") return json(200, { quotas: [{ metric: "GPUS_ALL_REGIONS", usage: 1, limit: 1 }, { metric: "CPUS_ALL_REGIONS", usage: 20, limit: 32 }] });
    if (p === "/v2/entries:list") return json(200, { entries: [] });
    return json(404, { error: { message: `fake fetch: unexpected ${p}` } });
  };
}

test("the live GCP inventory lists every VM, disk, IP, bucket and snapshot with $/h and accrued $, and spend against the credit", async () => {
  const g = await import("./compute-pool/gcp.mjs");
  const P = g.FALLBACK_PRICES;
  const now = Date.parse("2026-12-09T02:00:00Z");
  const fx = gcpFixture(now);
  const calls = [];
  const run = async (args) => (args.join(" ") === "auth print-access-token" ? { ok: true, code: 0, out: "tok\n", err: "" } : { ok: false, code: 1, out: "", err: "only the token comes from gcloud" });
  const cfg = { ...g.DEFAULT_GCP, project: "example-compute-proj", billingAccount: "billingAccounts/EXAMPLE-FREE-CREDIT", creditUsd: 150.00, creditAsOf: new Date(now - 2 * 3.6e6).toISOString(), recorded: true };
  const inv = await g.gcpInventory({ run, fetchImpl: fakeGcpFetch(fx, calls), cfg, prices: P, rows: [], now, officialCredits: null });
  assert.equal(inv.available, true, inv.error);
  assert.ok(calls.every((c) => c.method === "GET" || c.url.endsWith("/v2/entries:list")), "read-only: GETs plus the audit-log query");
  const by = Object.fromEntries(inv.vms.map((v) => [v.name, v]));
  assert.deepEqual(inv.vms.map((v) => v.name), ["od-box", "pool-abc", "render-proto", "parked"], "running first, then by name");
  // Spot, no GPU, not pool, project tag from its label
  const r = by["render-proto"];
  assert.deepEqual([r.spot, r.provisioning, r.pool, r.projectTag, r.gpus.length, r.diskGb, r.externalIp, r.maxRunS, r.terminationAction], [true, "SPOT", false, "ark", 0, 50, true, 7200, "DELETE"]);
  assert.equal(r.disks[0].type, "pd-balanced", "disk type joined from the disk list");
  assert.ok(Math.abs(r.usdH.total - 0.0898) < 5e-4);
  assert.equal(r.uptimeS, 3600);
  assert.ok(Math.abs(r.accruedUsd - r.usdH.total) < 1e-3);
  assert.equal(r.endsAt, new Date(now + 3.6e6).toISOString());
  // Spot pool VM with its L4 in the machine type
  assert.deepEqual([by["pool-abc"].pool, by["pool-abc"].job, by["pool-abc"].gpus], [true, "cj-abc", [{ tier: "L4", count: 1 }]]);
  // On-Demand with an attached T4 and no external IP
  const od = by["od-box"];
  assert.deepEqual([od.spot, od.provisioning, od.gpus, od.usdH.ip, od.ip], [false, "STANDARD", [{ tier: "T4", count: 1 }], 0, null]);
  assert.equal(od.usdH.gpu, P.onDemand.gpu.T4);
  // stopped: no compute, its disk bills on its own
  assert.deepEqual([by.parked.running, by.parked.usdH.compute, by.parked.uptimeS, by.parked.accruedUsd], [false, 0, 0, 0]);
  const disks = Object.fromEntries(inv.disks.map((d) => [d.name, d]));
  assert.deepEqual([disks.scratch.attachedTo, disks.scratch.billedOn, disks.parked.billedOn, disks["od-box"].billedOn], [null, "self", "self", "vm"]);
  assert.ok(Math.abs(disks.scratch.usdMonth - 200 * 0.04) < 1e-9);
  const ips = Object.fromEntries(inv.addresses.map((a) => [a.name, a]));
  assert.deepEqual([ips["idle-ip"].usdH, ips["used-ip"].usdH, ips.inside.usdH], [P.ip.idleStaticH, 0, 0]);
  const [b] = inv.buckets;
  assert.deepEqual([b.name, b.sizeBytes, b.objects, b.complete, b.location], ["art-bucket", 5 * 2 ** 30, 3, true, "us-central1"], "both pages of objects counted");
  assert.ok(Math.abs(b.usdMonth - 5 * 0.02) < 1e-9);
  assert.equal(inv.snapshots[0].sizeGb, 2);
  assert.ok(inv.errors.some((e) => /^images: .*permission denied/.test(e)), "a list that fails is reported, not fatal");
  // burn: running VMs + loose/stopped disks + idle IP + stored bytes
  const want = ["od-box", "pool-abc", "render-proto"].reduce((s, n) => s + by[n].usdH.total, 0) + disks.scratch.usdH + disks.parked.usdH + P.ip.idleStaticH + b.usdH + inv.snapshots[0].usdH;
  assert.ok(Math.abs(inv.burnUsdH - want) < 1e-3, `${inv.burnUsdH} vs ${want}`);
  // spend: every VM from its start (no audit entries yet), loose disk and idle IP for the hour they existed
  assert.ok(Math.abs(inv.spendParts.ips - P.ip.idleStaticH) < 1e-6);
  assert.ok(Math.abs(inv.remainingUsd - (150.00 - inv.spentUsd)) < 0.01);
  assert.deepEqual([inv.gpuQuota, inv.onCreditAccount, inv.billingEnabled], [{ used: 1, limit: 1 }, true, true]);
  const lines = g.gcpInventoryLines(inv, { now }).join("\n");
  for (const want of [/VM render-proto {2}e2-standard-4 Spot/, /VM od-box {2}n1-standard-4 \+ 1xT4 On-Demand/, /\[pool job cj-abc\]/, /disk scratch {2}pd-standard 200 GB {2}unattached/, /IP idle-ip .*idle static IP/, /bucket gs:\/\/art-bucket .*5\.0 GB, 3 objects/, /could not read images/])
    assert.match(lines, want);
  assert.doesNotMatch(lines, /\d\d:\d\d:\d\d|T\d\d:/, "local 12-hour times, no ISO stamps");
});

/**
 * A fetch that serves several projects by name ({ [project]: { instances, disks, audit, buckets } }); a project not in the
 * map answers 404 to everything, the way a deleted project does.
 */
function fakeProjectsFetch(byProject, calls = []) {
  return async (url, init = {}) => {
    const u = new URL(url);
    const p = u.pathname;
    const json = (status, body) => ({ ok: status < 400, status, text: async () => JSON.stringify(body) });
    const proj = p === "/v2/entries:list" ? JSON.parse(init.body).resourceNames[0].split("/")[1] : (/\/projects\/([^/]+)/.exec(p)?.[1] ?? u.searchParams.get("project"));
    calls.push({ url, project: proj, method: init.method || "GET" });
    const fx = byProject[proj];
    if (!fx) return json(404, { error: { message: `The resource 'projects/${proj}' was not found` } });
    if (p.endsWith("/aggregated/instances")) return json(200, { items: { "zones/us-central1-a": { instances: fx.instances || [] } } });
    if (p.endsWith("/aggregated/disks")) return json(200, { items: { "zones/us-central1-a": { disks: fx.disks || [] } } });
    if (p.endsWith("/aggregated/addresses") || /\/global\/(addresses|snapshots|images)$/.test(p)) return json(200, {});
    if (p === "/storage/v1/b") return json(200, { items: fx.buckets || [] });
    if (p.endsWith("/billingInfo")) return json(200, { billingEnabled: true, billingAccountName: "billingAccounts/EXAMPLE-FREE-CREDIT" });
    if (p === `/compute/v1/projects/${proj}`) return json(200, { quotas: [{ metric: "GPUS_ALL_REGIONS", usage: 0, limit: 1 }] });
    if (p === "/v2/entries:list") return json(200, { entries: fx.audit || [] });
    return json(404, { error: { message: `fake fetch: unexpected ${p}` } });
  };
}

test("GCP inventory reads the pool's project plus older watched ones: their VMs, uptime and audit-log spend count against the same credit, tagged by project", async () => {
  const g = await import("./compute-pool/gcp.mjs");
  const P = g.FALLBACK_PRICES;
  const now = Date.parse("2026-12-09T03:11:06Z");
  const ago = (h) => new Date(now - h * 3.6e6).toISOString();
  const run = async (args) => (args.join(" ") === "auth print-access-token" ? { ok: true, code: 0, out: "tok\n", err: "" } : { ok: false, code: 1, out: "", err: "only the token comes from gcloud" });
  // The older project still runs a capped Spot VM started 42 min ago, and ran another for 2 h earlier since the credit was read.
  const insert = (op, name, t, first) => ({
    timestamp: t,
    severity: "NOTICE",
    operation: { id: op, first, last: !first },
    protoPayload: {
      methodName: "v1.compute.instances.insert",
      resourceName: `projects/legacy-proj/zones/us-central1-a/instances/${name}`,
      ...(first ? { request: { machineType: "zones/us-central1-a/machineTypes/e2-standard-4", scheduling: { provisioningModel: "SPOT", maxRunDuration: { seconds: "7200" } }, disks: [{ initializeParams: { diskSizeGb: "50", diskType: "zones/z/diskTypes/pd-balanced" } }], networkInterfaces: [{ accessConfigs: [{}] }] } } : {}),
    },
  });
  const legacy = {
    instances: [{
      name: "ark-proto", zone: "projects/legacy-proj/zones/us-central1-a", status: "RUNNING", machineType: "zones/us-central1-a/machineTypes/e2-standard-4",
      creationTimestamp: ago(0.7), lastStartTimestamp: ago(0.7), labels: { "project-tag": "ark" },
      scheduling: { provisioningModel: "SPOT", maxRunDuration: { seconds: "7200" }, instanceTerminationAction: "DELETE" },
      disks: [{ source: "projects/legacy-proj/zones/us-central1-a/disks/ark-proto", diskSizeGb: "50", boot: true, autoDelete: true }],
      networkInterfaces: [{ networkIP: "10.0.0.2", accessConfigs: [{ natIP: "203.0.113.7" }] }],
    }],
    disks: [{ name: "ark-proto", zone: "zones/us-central1-a", type: "zones/us-central1-a/diskTypes/pd-balanced", sizeGb: "50", status: "READY", creationTimestamp: ago(0.7), users: ["projects/legacy-proj/zones/us-central1-a/instances/ark-proto"] }],
    audit: [
      insert("old", "old-run", ago(10), true), insert("old", "old-run", ago(10), false),
      { timestamp: ago(8), operation: { id: "d-old", first: true }, protoPayload: { methodName: "v1.compute.instances.delete", resourceName: "projects/legacy-proj/zones/us-central1-a/instances/old-run" } },
      insert("ark", "ark-proto", ago(0.7), true), insert("ark", "ark-proto", ago(0.7), false),
    ],
  };
  const calls = [];
  const cfg = { ...g.DEFAULT_GCP, project: "example-compute-proj", billingAccount: "billingAccounts/EXAMPLE-FREE-CREDIT", watchProjects: ["legacy-proj"], creditUsd: 150.00, creditAsOf: ago(18), recorded: true };
  assert.equal(cfg.project, "example-compute-proj", "the pool's own project");
  const inv = await g.gcpInventory({ run, fetchImpl: fakeProjectsFetch({ "example-compute-proj": {}, "legacy-proj": legacy }, calls), cfg, prices: P, rows: [], now, officialCredits: null });
  assert.equal(inv.available, true, inv.error);
  assert.deepEqual([inv.project, inv.watchedProjects, inv.skippedProjects, inv.errors], ["example-compute-proj", ["legacy-proj"], [], []]);
  // billing and quota are the pool project's only; the older project is only listed
  assert.deepEqual([...new Set(calls.filter((c) => /billingInfo|fields=quotas/.test(c.url)).map((c) => c.project))], ["example-compute-proj"]);
  assert.ok(calls.some((c) => c.project === "legacy-proj" && c.url.includes("/aggregated/instances")));
  assert.ok(calls.every((c) => c.method === "GET" || c.url.endsWith("/v2/entries:list")), "read-only");
  const [ark] = inv.vms;
  assert.deepEqual([ark.name, ark.project, ark.projectTag, ark.uptimeS], ["ark-proto", "legacy-proj", "ark", 2520]);
  assert.ok(Math.abs(ark.usdH.total - 0.0898) < 5e-4);
  // spend: the 2 h old-run at its as-created rate + ark-proto's 42 min, both from the older project's audit log
  const rate = g.vmUsdH({ machine: "e2-standard-4", spot: true, disks: [{ type: "pd-balanced", sizeGb: 50 }], externalIp: true }).total;
  const old = inv.spendVms.find((v) => v.name === "old-run");
  assert.deepEqual([old.project, old.running, old.hours], ["legacy-proj", false, 2]);
  assert.ok(Math.abs(inv.spendParts.vms - (2 * rate + 0.7 * ark.usdH.total)) < 1e-3, `${inv.spendParts.vms}`);
  assert.ok(Math.abs(inv.burnUsdH - ark.usdH.total) < 1e-4, "the older project's VM burns the shared credit");
  assert.ok(Math.abs(inv.remainingUsd - (150.00 - inv.spentUsd)) < 0.01);
  assert.ok(inv.spentUsd > 0.24, "historical spend counted");
  const lines = g.gcpInventoryLines(inv, { now }).join("\n");
  assert.match(lines, /^GCP example-compute-proj: /);
  assert.match(lines, /also reading legacy-proj/);
  assert.match(lines, /VM ark-proto {2}e2-standard-4 Spot .* up 42m since .*\$0\.090\/h .*\[legacy-proj, ark\]/);
  // the hub gets each VM's project and its uptime, so an unrolled frame never shows "up 0 ms"
  const live = g.gcpHubPayload(inv).places[0].gcpLive;
  assert.deepEqual([live.project, live.watchedProjects, live.vms[0].project, live.vms[0].uptimeS], ["example-compute-proj", ["legacy-proj"], "legacy-proj", 2520]);
});

test("a watched project that was deleted or can't be read is skipped once; the pool's own project still reads in full", async () => {
  const g = await import("./compute-pool/gcp.mjs");
  const now = Date.parse("2026-12-09T03:11:06Z");
  const run = async (args) => (args.join(" ") === "auth print-access-token" ? { ok: true, code: 0, out: "tok\n", err: "" } : { ok: false, code: 1, out: "", err: "no" });
  const mine = { instances: [{ name: "pool-1", zone: "zones/us-central1-a", status: "RUNNING", machineType: "zones/us-central1-a/machineTypes/e2-standard-2", creationTimestamp: new Date(now - 6e5).toISOString(), lastStartTimestamp: new Date(now - 6e5).toISOString(), scheduling: { provisioningModel: "SPOT" }, labels: { "compute-pool": "1", job: "cj-1" } }] };
  const cfg = { ...g.DEFAULT_GCP, project: "example-compute-proj", billingAccount: "billingAccounts/EXAMPLE-FREE-CREDIT", watchProjects: ["gone-proj"], creditUsd: 150.00, creditAsOf: new Date(now - 3.6e6).toISOString() };
  const inv = await g.gcpInventory({ run, fetchImpl: fakeProjectsFetch({ "example-compute-proj": mine }), cfg, prices: g.FALLBACK_PRICES, rows: [], now, officialCredits: null });
  assert.equal(inv.available, true, inv.error);
  assert.deepEqual(inv.vms.map((v) => [v.name, v.project]), [["pool-1", "example-compute-proj"]]);
  assert.deepEqual([inv.watchedProjects, inv.skippedProjects.map((s) => s.project), inv.errors], [[], ["gone-proj"], []], "one skip, not an error per list");
  assert.match(inv.skippedProjects[0].why, /not found/);
  const lines = g.gcpInventoryLines(inv, { now }).join("\n");
  assert.match(lines, /^GCP example-compute-proj: /);
  assert.match(lines, /skipped gone-proj: .*drop it from watchProjects/);
  assert.doesNotMatch(lines, /\[example-compute-proj/, "the pool's own rows carry no project tag");
  // while the pool project itself failing is still a hard "unavailable"
  const down = await g.gcpInventory({ run, fetchImpl: fakeProjectsFetch({}), cfg, prices: g.FALLBACK_PRICES, rows: [], now, officialCredits: null });
  assert.equal(down.available, false);
});

test("--fast rolls the cached inventory forward: uptime, accrued $, credit, and VMs stop burning at their cap", async () => {
  const g = await import("./compute-pool/gcp.mjs");
  const now = Date.parse("2026-12-09T02:00:00Z");
  const fx = gcpFixture(now);
  const cfg = { ...g.DEFAULT_GCP, creditUsd: 150.00, creditAsOf: new Date(now - 2 * 3.6e6).toISOString() };
  const inv = g.buildInventory({ instances: fx.instances, disks: fx.disks, addresses: fx.addresses }, { cfg, now });
  g.writeGcpStatus(inv);
  const half = g.cachedGcpStatus({ now: now + 0.5 * 3.6e6 });
  assert.equal(half.cached, true);
  assert.equal(half.ageS, 1800);
  const r0 = inv.vms.find((v) => v.name === "render-proto");
  const r1 = half.vms.find((v) => v.name === "render-proto");
  assert.equal(r1.uptimeS, r0.uptimeS + 1800);
  assert.ok(Math.abs(r1.accruedUsd - (r0.accruedUsd + r0.usdH.total / 2)) < 1e-3);
  assert.ok(Math.abs(half.spentUsd - (inv.spentAtProbeUsd + inv.burnUsdH / 2)) < 1e-3, "spent grows by burn x elapsed");
  // 45 min later the pool VM (1 h cap from 0.5 h ago) has deleted itself; the ARK VM (cap in 1 h) still runs
  const later = g.cachedGcpStatus({ now: now + 0.75 * 3.6e6 });
  const pool = inv.vms.find((v) => v.name === "pool-abc");
  assert.equal(later.vms.find((v) => v.name === "pool-abc").pastCap, true);
  assert.ok(Math.abs(later.burnUsdH - (inv.burnUsdH - pool.usdH.total)) < 1e-3);
  assert.ok(Math.abs(later.vms.find((v) => v.name === "pool-abc").accruedUsd - pool.usdH.total) < 1e-3, "accrued stops at the cap");
  assert.match(g.gcpInventoryLines(later, { now: now + 0.75 * 3.6e6 }).join("\n"), /from the .* read \(45m old/);
  rmSync(g.gcpStatusFile(), { force: true });
  assert.equal(g.cachedGcpStatus().available, false);
});

test("compute gcp record up/down writes usage.jsonl and gcp-status.json, and the hub payload carries the VMs, credit and the finished rental", async () => {
  const g = await import("./compute-pool/gcp.mjs");
  const { summarizeUsage } = await import("./compute-pool/cost.mjs");
  const dir = mkdtempSync(path.join(os.tmpdir(), "compute-gcp-record-"));
  const env = { ...process.env, COMPUTE_USAGE_FILE: path.join(dir, "usage.jsonl"), COMPUTE_GCP_STATUS_FILE: path.join(dir, "gcp-status.json") };
  try {
    const t0 = Date.now() - 60_000;
    const cfg = { ...g.DEFAULT_GCP, creditUsd: 150.00, creditAsOf: new Date(t0 - 3.6e6).toISOString() };
    g.writeGcpStatus(g.buildInventory({ instances: [], disks: [] }, { cfg, now: t0 }), env.COMPUTE_GCP_STATUS_FILE);
    const cli = (...a) => JSON.parse(execFileSync(process.execPath, [path.join(import.meta.dirname, "compute.mjs"), "gcp", "record", ...a, "--fast", "--no-push", "--json"], { env, encoding: "utf8" }));
    const up = cli("--event", "up", "--name", "render-1", "--zone", "us-central1-a", "--machine", "g2-standard-8", "--disk-gb", "150", "--project-tag", "ark");
    assert.deepEqual([up.ok, up.refreshed, up.pushed, up.row.kind, up.row.spot], [true, "cache", false, "gcp-up", true]);
    const expectH = g.vmUsdH({ machine: "g2-standard-8", disks: [{ type: "pd-balanced", sizeGb: 150 }], externalIp: true }).total;
    assert.ok(Math.abs(up.row.usdH - expectH) < 1e-4);
    let status = g.readGcpStatus(env.COMPUTE_GCP_STATUS_FILE);
    assert.deepEqual(status.vms.map((v) => [v.name, v.status, v.machine, v.projectTag, v.gpus[0].tier]), [["render-1", "RUNNING", "g2-standard-8", "ark", "L4"]]);
    assert.ok(status.disks.some((d) => d.name === "render-1" && d.sizeGb === 150));
    assert.ok(Math.abs(status.burnUsdH - expectH) < 1e-3);
    const down = cli("--event", "down", "--name", "render-1", "--egress-gb", "2");
    assert.equal(down.row.kind, "gcp-down");
    assert.ok(Math.abs(down.row.usd - (down.row.usdH * down.row.ms) / 3.6e6 - 2 * g.FALLBACK_PRICES.egressGb) < 1e-4, "compute at the up row's rate plus egress");
    assert.equal(down.row.projectTag, "ark", "carried from the up row");
    status = g.readGcpStatus(env.COMPUTE_GCP_STATUS_FILE);
    assert.deepEqual([status.vms.length, status.disks.length, status.burnUsdH], [0, 0, 0], "VM and its boot disk gone");
    assert.ok(status.spentUsd >= down.row.usd - 1e-3, "spend kept what the VM and egress cost");
    const rows = readFileSync(env.COMPUTE_USAGE_FILE, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    assert.deepEqual(rows.map((r) => r.kind), ["gcp-up", "gcp-down"]);
    assert.equal(summarizeUsage(rows, { days: 1 }).gcp.jobs, 1, "the up row is not a job");
    const body = g.gcpHubPayload(status, down.row);
    assert.equal(body.places[0].id, "gcp");
    assert.deepEqual(body.expiring, [{ id: "gcp", remaining: status.remainingUsd, floor: 5 }]);
    assert.deepEqual([body.jobs[0].place, body.jobs[0].placeClass, body.jobs[0].repo, body.jobs[0].usd], ["gcp:render-1", "gcp", "ark", down.row.usd]);
    // --dry-run writes nothing
    const dry = cli("--event", "up", "--name", "render-2", "--zone", "us-central1-a", "--machine", "e2-standard-4", "--dry-run");
    assert.equal(dry.dryRun, true);
    assert.equal(readFileSync(env.COMPUTE_USAGE_FILE, "utf8").trim().split("\n").length, 2);
    assert.ok(dry.payload.places[0].gcpLive.vms.some((v) => v.name === "render-2"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** A fake gcloud: answers by subcommand and records every call. */
function fakeGcloud({ billing = "billingAccounts/EXAMPLE-FREE-CREDIT", listed = [], createFails = 0, audit = [], preempted = () => false } = {}) {
  const calls = [];
  let vms = [...listed];
  let fails = createFails;
  const run = async (args) => {
    calls.push(args);
    const a = args.join(" ");
    const ok = (out) => ({ ok: true, code: 0, out: typeof out === "string" ? out : JSON.stringify(out), err: "" });
    if (a.startsWith("billing projects describe")) return ok({ billingEnabled: true, billingAccountName: billing });
    if (a.startsWith("compute regions describe")) return ok({ quotas: [{ metric: "PREEMPTIBLE_NVIDIA_T4_GPUS", usage: 0, limit: 1 }] });
    if (a.startsWith("compute project-info describe")) return ok({ quotas: [{ metric: "GPUS_ALL_REGIONS", usage: 0, limit: 1 }, { metric: "CPUS_ALL_REGIONS", usage: 0, limit: 32 }] });
    if (a.startsWith("logging read")) return ok(audit);
    if (a.startsWith("compute instances create")) {
      if (fails-- > 0) return { ok: false, code: 1, out: "", err: "ERROR: ZONE_RESOURCE_POOL_EXHAUSTED: stockout" };
      const zone = args.find((x) => x.startsWith("--zone=")).slice(7);
      // What GCP lists for the new VM: its machine, its labels and its cap, as the create asked.
      const flag = (k) => args.find((x) => x.startsWith(`--${k}=`))?.slice(k.length + 3);
      const labels = Object.fromEntries((flag("labels") ?? "").split(",").filter(Boolean).map((kv) => kv.split("=")));
      vms.push({ name: args[3], zone: `zones/${zone}`, status: "RUNNING", machineType: `zones/${zone}/machineTypes/${flag("machine-type") ?? "x"}`, labels, creationTimestamp: new Date().toISOString(), scheduling: { provisioningModel: "SPOT", maxRunDuration: { seconds: String(parseInt(flag("max-run-duration") ?? "0", 10)) } } });
      return ok([{ name: args[3], zone: `zones/${zone}`, networkInterfaces: [{ accessConfigs: [{ natIP: "10.9.8.7" }] }] }]);
    }
    if (a.startsWith("compute instances delete")) {
      vms = vms.filter((v) => v.name !== args[3]);
      return ok("");
    }
    if (a.startsWith("compute instances list") && a.includes("--filter=name=")) {
      const name = args.find((x) => x.startsWith("--filter=name=")).slice(14);
      return ok(vms.filter((v) => v.name === name).map((v) => `${v.name}\t${String(v.zone).split("/").pop()}`).join("\n"));
    }
    if (a.startsWith("compute instances list")) return ok(vms);
    if (a.startsWith("compute operations list")) {
      // GCP's record of a reclaim: one compute.instances.preempted operation per reclaimed VM.
      const name = /instances\/([^$]+)\$/.exec(args.find((x) => x.startsWith("--filter=")) ?? "")?.[1];
      return ok(name && preempted(name) ? `operation-preempt-${name}` : "");
    }
    return { ok: false, code: 1, out: "", err: `fake gcloud: unexpected ${a}` };
  };
  return { run, calls, vms: () => vms };
}

test("the spend guard refuses a job that could take the free credit below the floor, and a project off the credit account", async () => {
  const { openGcp, DEFAULT_GCP, creditGuard } = await import("./compute-pool/gcp.mjs");
  assert.equal(creditGuard({ creditUsd: 0, spentUsd: 0, floorUsd: 5, worstUsd: 1 }).ok, false);
  const testGcpCfg = { ...DEFAULT_GCP, project: "example-compute-proj", billingAccount: "billingAccounts/EXAMPLE-FREE-CREDIT", creditUsd: 53.05, creditAsOf: "2026-12-07T10:00:00Z" };
  const low = fakeGcloud();
  const off = (remainingUsd) => ({ status: "ok", remainingUsd, asOf: new Date().toISOString(), ageMs: 60_000, stale: false });
  const r = await openGcp({ need: parseNeed("gpu:l4"), id: "cj-low", hours: 2, liveJobIds: null, pubKey: "ssh-ed25519 AAA", run: low.run, cfg: { ...testGcpCfg, creditUsd: 6 }, officialCredits: off(6) });
  assert.equal(r.ok, false);
  assert.match(r.reason, /below the \$5 floor: \$6\.00 left.*this job could cost up to \$1\.\d\d/);
  assert.ok(!low.calls.some((c) => c[2] === "create"), "no VM is created when the guard refuses");
  const moved = fakeGcloud({ billing: "billingAccounts/PAID-ACCOUNT" });
  const m = await openGcp({ need: parseNeed("cpu"), id: "cj-moved", hours: 1, liveJobIds: null, pubKey: "k", run: moved.run, cfg: testGcpCfg, officialCredits: off(53.05) });
  assert.match(m.reason, /not on the free-credit billing account \(billingAccounts\/PAID-ACCOUNT\)/);
  assert.ok(!moved.calls.some((c) => c[2] === "create"));
});

test("two GCP launches at once never both pass the $5 floor: the second reads the spend after the first VM exists (tla-scratch gcp-credit.tla.ts)", async () => {
  const { openGcp, DEFAULT_GCP } = await import("./compute-pool/gcp.mjs");
  // Room above the floor for one e2-standard-2 at its 2 h cap (~$0.09), not two.
  const cfg = { ...DEFAULT_GCP, project: "example-compute-proj", billingAccount: "billingAccounts/EXAMPLE-FREE-CREDIT", creditUsd: 5.15, creditAsOf: new Date(Date.now() - 60_000).toISOString() };
  const g = fakeGcloud();
  const open = (id) => openGcp({ need: parseNeed("cpu"), id, hours: 2, liveJobIds: null, pubKey: "k", run: g.run, cfg, officialCredits: { status: "ok", remainingUsd: 5.15, asOf: new Date().toISOString(), ageMs: 60_000, stale: false } });
  // Before: both listed no pool VM and read the same spend, both passed the guard, and both created a VM.
  const [a, b] = await Promise.all([open("cj-aaa111"), open("cj-bbb222")]);
  assert.equal([a, b].filter((r) => r.ok).length, 1, `${a.reason} | ${b.reason}`);
  assert.match([a, b].find((r) => !r.ok).reason, /below the \$5 floor/);
  assert.equal(g.calls.filter((c) => c[2] === "create").length, 1, "two VMs were created on one spend reading");
});

test("a GCP launch takes the hub's budget place too (another machine's launch), and a hub that cannot be reached refuses it", async () => {
  const { gcpBudgetLock, GCP_BUDGET_PLACE } = await import("./compute-pool/gcp.mjs");
  const placed = [];
  let held = false;
  const hub = async () => ({
    async place(job, cands) {
      placed.push(cands);
      if (held) return { type: "full", skipped: [{ place: GCP_BUDGET_PLACE, reason: "held", holder: { id: "cj-other-budget", startedAt: "now" } }] };
      held = true;
      return { type: "placed", lease: { id: job.id }, chosen: cands[0] };
    },
    close() {},
  });
  const lock = gcpBudgetLock({ hubCfg: { hubUrl: "http://hub.invalid", adminToken: "t" }, jobId: "cj-1", open: hub });
  const mine = await lock();
  assert.deepEqual(placed[0], [{ place: GCP_BUDGET_PLACE, exclusive: true }]);
  mine.release();
  // Another machine holds the budget: refused, and this machine's own lock is let go again.
  await assert.rejects(lock(), /another machine is checking the GCP budget/);
  const down = gcpBudgetLock({ hubCfg: { hubUrl: "http://hub.invalid", adminToken: "t" }, jobId: "cj-2", open: hub, hubDown: () => 12 });
  await assert.rejects(down(), /unreachable 12 s ago/);
  const local = await gcpBudgetLock()();
  local.release();
});

test("opening a GCP VM sweeps stopped pool VMs whose job lost its lease, then makes a capped self-deleting Spot VM, trying zones in turn", async () => {
  const { openGcp, DEFAULT_GCP } = await import("./compute-pool/gcp.mjs");
  const g = fakeGcloud({
    createFails: 1,
    listed: [
      { name: "pool-dead", zone: "zones/us-central1-a", status: "TERMINATED", machineType: "zones/z/machineTypes/e2-standard-2", labels: { "compute-pool": "1", job: "cj-dead" } },
      { name: "pool-live", zone: "zones/us-central1-a", status: "RUNNING", machineType: "zones/z/machineTypes/e2-standard-2", labels: { "compute-pool": "1", job: "cj-live" } },
      { name: "model-server-dec", zone: "zones/us-east4-c", status: "RUNNING", machineType: "zones/z/machineTypes/g2-standard-16", labels: {} },
    ],
  });
  const log = [];
  const r = await openGcp({ need: parseNeed("cpu"), id: "cj-abc123", hours: 1.5, liveJobIds: new Set(["cj-live"]), pubKey: "ssh-ed25519 AAA pool", run: g.run, cfg: { ...DEFAULT_GCP, project: "example-compute-proj", billingAccount: "billingAccounts/EXAMPLE-FREE-CREDIT", creditUsd: 53.05, creditAsOf: new Date(Date.now() - 3.6e6).toISOString() }, officialCredits: { status: "ok", remainingUsd: 53.05, asOf: new Date().toISOString(), ageMs: 60_000, stale: false }, log: (l) => log.push(l) });
  assert.equal(r.ok, true, r.reason);
  assert.deepEqual(r.vm, { name: "pool-abc123", zone: "us-central1-b", ip: "10.9.8.7" });
  const deletes = g.calls.filter((c) => c[2] === "delete").map((c) => c[3]);
  assert.deepEqual(deletes, ["pool-dead"], "only the powered-off orphan goes; another job's VM and non-pool VMs stay");
  const creates = g.calls.filter((c) => c[2] === "create");
  assert.equal(creates.length, 2, "the stocked-out zone is skipped for the next");
  const args = creates[1];
  for (const want of ["--provisioning-model=SPOT", "--instance-termination-action=DELETE", "--max-run-duration=5400s", "--machine-type=e2-standard-2", "--project=example-compute-proj"]) assert.ok(args.includes(want), want);
  assert.ok(args.some((a) => a.startsWith("--labels=") && a.includes("compute-pool=1") && a.includes("job=cj-abc123")));
  assert.ok(log.some((l) => /held for running pool VMs/.test(l)), "the other pool VM's worst case is held back from the credit");
});

test("a GCP VM still running a job is never swept as an orphan, whatever the hub's lease list says", async () => {
  // Replays the bad sequence: a job runs on its VM with no hub lease (it started while the hub was down, a hub
  // restart lost its lease, or it reuses a warm VM labelled with the job that made it), and another GCP job opens
  // and sweeps. Only a VM that runs nothing (powered off) or is past its own cap may go.
  const { sweepOrphans, gcpVmIsDone, parseVm } = await import("./compute-pool/gcp.mjs");
  const now = Date.parse("2026-12-20T12:00:00Z");
  const iso = (ms) => new Date(ms).toISOString();
  const vm = (name, job, status, startedMinAgo, capS = 7200) => parseVm({ name, zone: "zones/us-central1-a", status, machineType: "zones/z/machineTypes/e2-standard-2", labels: { "compute-pool": "1", job }, creationTimestamp: iso(now - startedMinAgo * 60e3), scheduling: { provisioningModel: "SPOT", maxRunDuration: { seconds: capS } } }, { now });
  const vms = [
    vm("pool-hubdown", "cj-hubdown", "RUNNING", 30), // started while the hub was down: never had a lease
    vm("pool-warmreuse", "cj-maker", "RUNNING", 50), // a warm VM job cj-next reuses; cj-maker's lease is long gone
    vm("pool-booting", "cj-booting", "PROVISIONING", 1),
    vm("pool-off", "cj-gone", "TERMINATED", 40), // its job's connection broke and it powered itself off
    vm("pool-overdue", "cj-stuck", "RUNNING", 150), // 2 h cap + margin passed: GCP should have deleted it
  ];
  const deleted = [];
  const run = async (args) => (args[2] === "delete" ? (deleted.push(args[3]), { ok: true, out: "" }) : { ok: true, out: "" });
  const warmFile = path.join(mkdtempSync(path.join(os.tmpdir(), "gcp-sweep-")), "gcp-warm.json");
  const gone = await sweepOrphans({ vms, liveJobIds: new Set(["cj-next"]), project: "p", run, warmFile, now });
  assert.deepEqual(gone.sort(), ["pool-off", "pool-overdue"]);
  assert.deepEqual(deleted.sort(), ["pool-off", "pool-overdue"]);
  assert.equal(gcpVmIsDone(vms[0], now), null, "a running VM inside its cap may be serving a job");
  assert.match(gcpVmIsDone(vms[3], now), /TERMINATED/);
});

const fakeSsh = process.platform === "win32" && !existsSync(gitBash) ? null : (home, { readyFails = false, jobDies = false } = {}) => [
  gitBash,
  "-c",
  // Stands in for ssh: drops the ssh options and runs the last argument (the remote command) in a local bash.
  // jobDies: the connection breaks (ssh's 255) as the job starts, as when Google takes the VM away.
  `export HOME=${JSON.stringify(sh(home))}; setsid() { exec "$@"; }; export -f setsid; c="\${@: -1}"; if [[ "$c" == *compute-pool/booted* ]]; then ${readyFails ? "echo boot failed; exit 1" : "echo '4'; echo '15 GB RAM'; exit 0"}; fi; ${jobDies ? "exit 255; " : ""}exec bash -c "$c"`,
  "fake-ssh",
];

on_bash.gate(test)("a GPU job Colab refuses overflows to a GCP Spot VM: workspace in, output live, --out back, VM deleted, receipt logged", async () => {
  const { runJob, openVms } = await import("./compute-pool/job.mjs");
  const { readUsage } = await import("./compute-pool/cost.mjs");
  const cwd = mkdtempSync(path.join(os.tmpdir(), "compute-gcpjob-"));
  const home = mkdtempSync(path.join(os.tmpdir(), "compute-gcphome-"));
  writeFileSync(path.join(cwd, "in.txt"), "from the caller\n");
  const { DEFAULT_GCP } = await import("./compute-pool/gcp.mjs");
  const testGcpCfg = { ...DEFAULT_GCP, project: "example-compute-proj", billingAccount: "billingAccounts/EXAMPLE-FREE-CREDIT", creditUsd: 53.05, creditAsOf: "2026-12-07T10:00:00Z" };
  const g = fakeGcloud();
  const out = [];
  const r = await runJob(
      {
        need: parseNeed("gpu"),
        cmdParts: ["cat in.txt; echo on-gcp; echo result > out.txt"],
        outs: ["out.txt"],
        sync: true,
        cwd,
        label: "gcp-test",
        sink: { out: (l) => out.push(l), err: () => {} },
        colabStart: async () => ({ ok: false, tried: [{ tier: "T4", message: "503 unavailable" }], settled: Promise.resolve() }),
        gcp: { run: g.run, transport: fakeSsh(home), pubKey: "ssh-ed25519 AAA pool", project: "example-compute-proj", cfg: testGcpCfg, officialCredits: { status: "ok", remainingUsd: 53.05, asOf: new Date().toISOString(), ageMs: 60_000, stale: false } },
      },
      { colab: colab(), gcp: { available: true }, pc: null },
    );
  try {
    assert.equal(r.code, 0);
    assert.match(r.place, /^gcp:pool-[0-9a-f]+ \(T4\)$/);
    assert.ok(out.some((l) => l.includes("from the caller")) && out.some((l) => l.includes("on-gcp")));
    assert.deepEqual(r.files, ["out.txt"]);
    assert.equal(readFileSync(path.join(cwd, "out.txt"), "utf8").trim(), "result");
    assert.equal(g.calls.filter((c) => c[2] === "delete").length, 1, "the VM is deleted when the job ends");
    assert.equal(g.vms().length, 0);
    assert.equal(openVms.size, 0);
    assert.match(r.receipt.text, /free credit \(GCP Spot T4\)/);
    const row = readUsage().at(-1);
    assert.equal(row.place, r.place);
    assert.ok(row.usd > 0);
    assert.equal(row.usd, r.receipt.usd, "usage preserves small amounts until display");
  } finally {
    rmSync(cwd, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
});

on_bash.gate(test)("a GCP VM is deleted when its job fails to start and when the job is stopped mid-run", async () => {
  const { runJob, EXIT_POOL } = await import("./compute-pool/job.mjs");
  const home = mkdtempSync(path.join(os.tmpdir(), "compute-gcphome-"));
  const sink = { out: () => {}, err: () => {} };
  const { DEFAULT_GCP } = await import("./compute-pool/gcp.mjs");
  const testGcpCfg = { ...DEFAULT_GCP, project: "example-compute-proj", billingAccount: "billingAccounts/EXAMPLE-FREE-CREDIT", creditUsd: 53.05, creditAsOf: "2026-12-07T10:00:00Z" };
  try {
    const bad = fakeGcloud();
    const r1 = await runJob(
      { need: parseNeed("cpu"), cmdParts: ["true"], outs: [], sync: false, cwd: os.tmpdir(), sink, gcp: { run: bad.run, transport: fakeSsh(home, { readyFails: true }), pubKey: "k", project: "example-compute-proj", cfg: testGcpCfg, officialCredits: { status: "ok", remainingUsd: 53.05, asOf: new Date().toISOString(), ageMs: 60_000, stale: false } } },
      { gcp: { available: true }, colab: { available: false }, pc: null, vps: { reachable: false } },
    );
    assert.equal(r1.code, EXIT_POOL);
    assert.equal(bad.calls.filter((c) => c[2] === "delete").length, 1);
    assert.equal(bad.vms().length, 0);

    const stopped = fakeGcloud();
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 1500);
    const r2 = await runJob(
      { need: parseNeed("cpu"), cmdParts: ["sleep 4"], outs: [], sync: false, cwd: os.tmpdir(), signal: ac.signal, sink, gcp: { run: stopped.run, transport: fakeSsh(home), pubKey: "k", project: "example-compute-proj", cfg: testGcpCfg, officialCredits: { status: "ok", remainingUsd: 53.05, asOf: new Date().toISOString(), ageMs: 60_000, stale: false } } },
      { gcp: { available: true }, colab: { available: false }, pc: null, vps: { reachable: false } },
    );
    assert.equal(r2.code, 130);
    assert.equal(stopped.calls.filter((c) => c[2] === "delete").length, 1);
    assert.equal(stopped.vms().length, 0);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

/**
 * A stand-in for the GCP metadata server's instance/preempted long-poll: each request is held, as Google holds a
 * wait_for_change request, and `reclaim()` answers the first one TRUE (a Spot preemption notice). Later ones stay held.
 */
async function fakePreemptServer() {
  const held = [];
  let reclaimed = false;
  const server = http.createServer((req, res) => {
    held.push(res);
    if (reclaimed && held.length === 1) res.end("TRUE");
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return {
    url: `http://127.0.0.1:${server.address().port}/computeMetadata/v1/instance/preempted`,
    requests: () => held.length,
    reclaim() {
      if (reclaimed) return;
      reclaimed = true;
      held[0]?.end("TRUE");
    },
    close: () => new Promise((r) => (server.closeAllConnections(), server.close(r))),
  };
}

on_bash.gate(test)("a Spot VM Google reclaims mid-run is a 69 marked preempted, not the command's exit; its VM is still deleted", async () => {
  const { runJob, EXIT_POOL } = await import("./compute-pool/job.mjs");
  const { DEFAULT_GCP } = await import("./compute-pool/gcp.mjs");
  const testGcpCfg = { ...DEFAULT_GCP, project: "example-compute-proj", billingAccount: "billingAccounts/EXAMPLE-FREE-CREDIT", creditUsd: 53.05, creditAsOf: "2026-12-07T10:00:00Z" };
  const home = mkdtempSync(path.join(os.tmpdir(), "compute-gcphome-"));
  const meta = await fakePreemptServer();
  try {
    // 1. The notice from the metadata server, while the command runs: the run stops at once, the job is not failed.
    const g = fakeGcloud();
    const out = [];
    const r = await runJob(
      {
        need: parseNeed("cpu"), cmdParts: ["echo started; exec tail -f /dev/null"], outs: [], sync: false, cwd: os.tmpdir(),
        sink: { out: (l) => (out.push(l), /started/.test(l) && meta.reclaim()), err: () => {} },
        gcp: { run: g.run, transport: fakeSsh(home), pubKey: "k", project: "example-compute-proj", cfg: testGcpCfg, officialCredits: { status: "ok", remainingUsd: 53.05, asOf: new Date().toISOString(), ageMs: 60_000, stale: false }, preemptUrl: meta.url },
      },
      { gcp: { available: true }, colab: { available: false }, pc: null, vps: { reachable: false } },
    );
    assert.equal(r.code, EXIT_POOL);
    assert.match(r.preempted?.place ?? "", /^gcp:pool-[0-9a-f]+$/);
    assert.match(r.preempted.how, /into the job/);
    assert.equal(r.preempted.zone, testGcpCfg.zones[0]);
    assert.ok(out.some((l) => l.includes("started")));
    assert.equal(g.calls.filter((c) => c[2] === "delete").length, 1, "the reclaimed VM is deleted like any other");
    assert.equal(g.vms().length, 0);

    // 2. The connection breaks first (no exit marker): GCP's own preempted operation on the VM says what happened.
    const gone = fakeGcloud({ preempted: () => true });
    const r2 = await runJob(
      { need: parseNeed("cpu"), cmdParts: ["true"], outs: [], sync: false, cwd: os.tmpdir(), sink: { out: () => {}, err: () => {} }, gcp: { run: gone.run, transport: fakeSsh(home, { jobDies: true }), pubKey: "k", project: "example-compute-proj", cfg: testGcpCfg, officialCredits: { status: "ok", remainingUsd: 53.05, asOf: new Date().toISOString(), ageMs: 60_000, stale: false } } },
      { gcp: { available: true }, colab: { available: false }, pc: null, vps: { reachable: false } },
    );
    assert.equal(r2.code, EXIT_POOL);
    assert.equal(r2.preempted?.how, "before the job started");
    assert.ok(gone.calls.some((c) => c[1] === "operations" && c.some((a) => a.includes("compute.instances.preempted"))));

    // 3. The same broken connection with no reclaim on record stays what it was: the place could not run it.
    const broken = fakeGcloud();
    const r3 = await runJob(
      { need: parseNeed("cpu"), cmdParts: ["true"], outs: [], sync: false, cwd: os.tmpdir(), sink: { out: () => {}, err: () => {} }, gcp: { run: broken.run, transport: fakeSsh(home, { jobDies: true }), pubKey: "k", project: "example-compute-proj", cfg: testGcpCfg, officialCredits: { status: "ok", remainingUsd: 53.05, asOf: new Date().toISOString(), ageMs: 60_000, stale: false } } },
      { gcp: { available: true }, colab: { available: false }, pc: null, vps: { reachable: false } },
    );
    assert.equal(r3.code, EXIT_POOL);
    assert.equal(r3.preempted, undefined);
  } finally {
    await meta.close();
    rmSync(home, { recursive: true, force: true });
  }
});

on_bash.gate(test)("a reclaimed Spot VM's job is placed again (its zone tried last) and the caller gets the command's own exit code", async () => {
  const { DEFAULT_GCP } = await import("./compute-pool/gcp.mjs");
  const testGcpCfg = { ...DEFAULT_GCP, project: "example-compute-proj", billingAccount: "billingAccounts/EXAMPLE-FREE-CREDIT", creditUsd: 53.05, creditAsOf: "2026-12-07T10:00:00Z" };
  const home = mkdtempSync(path.join(os.tmpdir(), "compute-gcphome-"));
  const flag = sh(path.join(home, "ran-once"));
  const meta = await fakePreemptServer();
  const g = fakeGcloud();
  const notices = [];
  const write = process.stderr.write;
  process.stderr.write = (s, ...rest) => (/compute: /.test(String(s)) ? (notices.push(String(s)), true) : write.call(process.stderr, s, ...rest));
  try {
    // The first run is reclaimed after it starts; the second runs to the end and exits 3.
    const cmd = `if [ -f ${flag} ]; then echo started; exit 3; fi; touch ${flag}; echo started; exec tail -f /dev/null`;
    const result = await runWithRetry(parseRunArgs(["--no-sync", "--no-wait", "--need", "cpu", "--", cmd]), {
      history: false,
      sink: { out: (l) => /started/.test(l) && meta.reclaim(), err: () => {} },
      gcp: { run: g.run, transport: fakeSsh(home), pubKey: "k", project: "example-compute-proj", cfg: testGcpCfg, officialCredits: { status: "ok", remainingUsd: 53.05, asOf: new Date().toISOString(), ageMs: 60_000, stale: false }, preemptUrl: meta.url },
    }, () => ({ gcp: { available: true }, colab: { available: false }, pc: null, vps: { reachable: false }, fleetNodes: [] }));
    assert.equal(result.code, 3, "the caller sees the command's exit code, not the pool's 69");
    const creates = g.calls.filter((c) => c[2] === "create");
    assert.equal(creates.length, 2, "a second Spot VM for the rerun");
    const zone = (c) => c.find((a) => a.startsWith("--zone=")).slice(7);
    assert.equal(zone(creates[0]), testGcpCfg.zones[0]);
    assert.equal(zone(creates[1]), testGcpCfg.zones[1], "the zone that reclaimed the first VM is tried last");
    assert.equal(g.vms().length, 0, "both VMs deleted");
    const lines = notices.join("").split("\n").filter((l) => /reclaimed/.test(l));
    assert.equal(lines.length, 1, notices.join(""));
    assert.match(lines[0], /^compute: gcp:pool-[0-9a-f]+ was reclaimed by Google \(Spot preemption\) .*; rerunning the job from the start$/);
  } finally {
    process.stderr.write = write;
    await meta.close();
    rmSync(home, { recursive: true, force: true });
  }
});

test("receipts: VPS and PC are free, Colab in CU by tier, GCP in free-credit dollars; the ledger sums by provider", async () => {
  const { receipt, summarizeUsage } = await import("./compute-pool/cost.mjs");
  assert.equal(receipt({ place: "vps", billedMs: 3.6e6 }).text, "$0.00 (VPS, $30/mo flat)");
  assert.equal(receipt({ place: "colab:pool-1 (L4)", tier: "L4", billedMs: 1.8e6 }).cu, 2.73 / 2);
  assert.match(receipt({ place: "colab:pool-1 (H100)", tier: "H100", billedMs: 3.6e6 }).text, /rate estimated/);
  const g = receipt({ place: "gcp:pool-1 (e2-standard-2)", billedMs: 90e3, usdH: 0.04 });
  assert.ok(Math.abs(g.usd - 0.001) < 1e-9);
  assert.equal(g.text, "~$0.0010 free credit (GCP Spot)");
  const now = Date.parse("2026-12-08T00:00:00Z");
  const rows = [
    { t: "2026-12-07T23:00:00Z", place: "gcp:pool-1 (T4)", billedMs: 3.6e6, usd: 0.35 },
    { t: "2026-12-07T22:00:00Z", place: "colab:pool-2 (L4)", billedMs: 3.6e6, cu: 2.73 },
    { t: "2026-11-20T00:00:00Z", place: "vps", billedMs: 7.2e6 },
  ];
  const d1 = summarizeUsage(rows, { days: 1, now });
  assert.deepEqual(Object.keys(d1).sort(), ["colab", "gcp"]);
  assert.equal(d1.gcp.usd, 0.35);
  assert.equal(summarizeUsage(rows, { days: 30, now }).vps.hours, 2);
});

// ---- fleet machines: workspace in through the hub, --out files back ----

test("a fleet job streams through the hub: output live, --out bundle back, and a stop cancels it on the machine", async () => {
  const { runOnFleetNode } = await import("./compute-pool/job.mjs");
  const outTgz = (await import("node:zlib")).gzipSync(tarEntries([{ path: "o/r.txt", data: Buffer.from("back\n") }]));
  const b64 = outTgz.toString("base64");
  const lines = [
    { type: "started", jobId: "job-1" },
    { type: "synced" },
    { type: "stdout", data: "hello\nworld\n" },
    { type: "out", data: b64.slice(0, 8) },
    { type: "out", data: b64.slice(8) },
    { type: "exit", code: 3 },
  ];
  const sent = [];
  const fetchImpl = async (url, init) => {
    sent.push({ url, body: JSON.parse(init.body) });
    const enc = new TextEncoder();
    return new Response(new ReadableStream({ start(c) { for (const l of lines) c.enqueue(enc.encode(`${JSON.stringify(l)}\n`)); c.close(); } }), { status: 200 });
  };
  const out = [];
  const p = { out: (l) => out.push(l), err: () => {}, info: () => {} };
  const ws = { tgz: Buffer.from("fake-tgz"), rel: "sub" };
  const r = await runOnFleetNode({ hubUrl: "https://hub.test/", adminToken: "t" }, "box-1", "cj-1", "make", p, undefined, { ws, outs: ["o/**"], fetchImpl });
  assert.equal(r.code, 3);
  assert.deepEqual(out, ["hello", "world"]);
  assert.deepEqual(r.outTgz, outTgz);
  assert.equal(sent[0].url, "https://hub.test/api/nodes/box-1/run");
  assert.deepEqual({ ...sent[0].body, tgz: Buffer.from(sent[0].body.tgz, "base64").toString() }, { cmd: "make", name: "cj-1", kind: "cpu", outs: ["o/**"], rel: "sub", tgz: "fake-tgz" });

  // Stop while the job id is still in flight. Cancel must reach the right
  // machine and keep the original stream open for the worker's final event.
  const ac = new AbortController();
  const calls = [];
  let controller;
  const slow = async (url, init) => {
    calls.push(url);
    const enc = new TextEncoder();
    if (url.endsWith("/cancel")) {
      assert.equal(JSON.parse(init.body).jobId, "job-2");
      controller.enqueue(enc.encode('{"type":"stdout","data":"stopping"}\n{"type":"exit","code":130}\n'));
      controller.close();
      return new Response("{}");
    }
    return new Response(new ReadableStream({
      start(c) {
        controller = c;
        ac.abort();
        assert.equal(init.signal.aborted, false);
        c.enqueue(enc.encode(`${JSON.stringify({ type: "started", jobId: "job-2" })}\n`));
      },
    }));
  };
  const r2 = await runOnFleetNode({ hubUrl: "https://hub.test", adminToken: "t" }, "box-1", "cj-2", "sleep 99", p, ac.signal, { fetchImpl: slow });
  assert.equal(r2.code, 130);
  assert.equal(out.at(-1), "stopping");
  assert.ok(calls.includes("https://hub.test/api/nodes/box-1/cancel"));
});

test("the fleet worker unpacks a sent workspace, runs in its folder, returns --out files and removes the job dir", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "compute-worker-"));
  process.env.COMPUTE_WORKER_DIR = dir;
  const { runWorkerJob, matchOuts } = await import("../compute-fleet/worker-agent/compute-worker.mjs");
  const tgz = (await import("node:zlib")).gzipSync(
    tarEntries([
      { path: "sub/in.txt", data: Buffer.from("from the caller") },
      { path: "sub/mk.js", data: Buffer.from("const fs=require('fs');fs.mkdirSync('o/deep',{recursive:true});fs.writeFileSync('o/r.txt',fs.readFileSync('in.txt','utf8')+'!');fs.writeFileSync('o/deep/x.txt','x');console.log('ran in sub')") },
    ]),
  );
  const msgs = [];
  let done;
  const finished = new Promise((r) => (done = r));
  const ws = { readyState: WebSocket.OPEN, send: (s) => { const m = JSON.parse(s); msgs.push(m); if (m.type === "job_exit") done(); } };
  try {
    runWorkerJob({ jobId: "job-t1", cmd: "node mk.js", rel: "sub", outs: ["o/**", "nope.txt"] }, ws, null, tgz);
    await finished;
    const types = msgs.map((m) => m.type);
    assert.ok(types.indexOf("job_synced") < types.indexOf("job_output"));
    assert.equal(msgs.at(-1).code, 0);
    assert.ok(msgs.some((m) => m.type === "job_chunk" && m.data.includes("ran in sub")));
    assert.ok(msgs.some((m) => m.type === "job_chunk" && /--out 'nope.txt' matched nothing/.test(m.data)));
    const back = Buffer.from(msgs.filter((m) => m.type === "job_output").map((m) => m.data).join(""), "base64");
    const dest = mkdtempSync(path.join(os.tmpdir(), "compute-worker-out-"));
    assert.deepEqual((await extractOutputs(back, dest)).sort(), ["o/deep/x.txt", "o/r.txt"]);
    assert.equal(readFileSync(path.join(dest, "o", "r.txt"), "utf8"), "from the caller!");
    rmSync(dest, { recursive: true, force: true });
    assert.deepEqual(readdirSync(path.join(dir, "work")), [], "the job dir is gone");
    const [files, missed] = matchOuts(path.join(dir, "work"), ["*.none"]);
    assert.deepEqual([files, missed], [[], ["*.none"]]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---- Boat.dev: burst CPU from plan hours already paid, never the wallet ----

const boatBilling = (extra = {}) => ({
  plan: "box_20",
  planEnd: "2030-06-01T14:30:00.000Z",
  planHoursLeft: 500.25,
  planHours: 555.56,
  cancelsAtEnd: true,
  walletUsd: 5,
  keepGoing: false,
  nextStartUsd: 0,
  canStart: true,
  blocked: null,
  startsLeftToday: 200,
  types: { small: true, default: true, large: true, xlarge: false },
  ...extra,
});

test("Boat spend guard: refuses past the deadline, with plan hours used up, or when a start would touch the wallet", async () => {
  const { boatGuard, typeFor, BOAT_TYPES } = await import("./compute-pool/boat.mjs");
  const large = BOAT_TYPES.find((t) => t.type === "large");
  const now = Date.parse("2026-12-08T04:00:00Z");
  const ok = boatGuard(boatBilling(), { spec: large, now });
  assert.equal(ok.ok, true);
  assert.equal(ok.ttlS, 7200);
  assert.equal(ok.worstPlanH, 4, "a 2 h large VM may burn 4 plan hours");

  assert.match(boatGuard(boatBilling(), { spec: large, now: Date.parse("2030-06-01T14:00:00Z") }).reason, /paid Boat period is over/);
  assert.match(boatGuard(boatBilling(), { spec: large, now: Date.parse("2030-07-01T00:00:00Z") }).reason, /wallet is never used/);
  assert.match(boatGuard(boatBilling({ planHoursLeft: 0 }), { spec: large, now }).reason, /plan hours exhausted: 0.0 h left/);
  assert.match(boatGuard(boatBilling({ planHoursLeft: 8.9 }), { spec: large, now }).reason, /plan hours exhausted/, "4 h worst case + 5 h reserve > 8.9 h");
  assert.match(boatGuard(boatBilling({ keepGoing: true }), { spec: large, now }).reason, /keep going/);
  assert.match(boatGuard(boatBilling({ nextStartUsd: 0.03 }), { spec: large, now }).reason, /cost \$0.03 from the wallet/);
  assert.match(boatGuard(boatBilling({ blocked: "past_due" }), { spec: large, now }).reason, /refuses starts \(past_due\)/);
  assert.match(boatGuard(null, { spec: large, now }).reason, /could not read/);

  // Near the end, the VM's life is cut so it can't outlive the deadline; under 10 minutes left refuses.
  const late = boatGuard(boatBilling(), { spec: large, now: Date.parse("2030-06-01T13:00:00Z") });
  assert.equal(late.ttlS, 3600);
  assert.match(boatGuard(boatBilling(), { spec: large, now: Date.parse("2030-06-01T13:55:00Z") }).reason, /under 10 minutes/);

  // Large while the plan has room (its hours expire unused), smaller as it runs low; RAM decides what fits.
  assert.equal(typeFor({ ramGb: 2 }, boatBilling()).type, "large");
  assert.equal(typeFor({ ramGb: 2 }, boatBilling({ planHoursLeft: 30 })).type, "default");
  assert.equal(typeFor({ ramGb: 2 }, boatBilling({ planHoursLeft: 10 })).type, "small");
  assert.equal(typeFor({ ramGb: 6 }, boatBilling({ planHoursLeft: 10 })).type, "default");
  assert.equal(typeFor({ ramGb: 20 }, boatBilling()), null);
  assert.equal(typeFor({ ramGb: 2 }, boatBilling({ types: { small: true, default: true, large: false } })).type, "default");
});

test("boat billing JSON parses into the guard's numbers", async () => {
  const { parseBilling, parseJsonLines } = await import("./compute-pool/boat.mjs");
  const raw = `{"event":"billing.status","limits":{"canStart":true,"keepGoing":{"enabled":false},"nextStartDollars":0,"planIncluded":{"periodEnd":"2030-06-01T14:30:00.000Z","vmHours":555.56,"vmHoursRemaining":500.25},"sandboxPlanKey":"box_20","startBlockedReason":null,"blockedReason":null,"wallet":{"balanceDollars":5},"machineTypes":[{"available":true,"type":"large"},{"available":false,"type":"xlarge"}],"starts":{"day":{"remaining":200}}}}`;
  const b = parseBilling(parseJsonLines(`noise\n${raw}\n`)[0]);
  assert.deepEqual(
    { planEnd: b.planEnd, left: b.planHoursLeft, wallet: b.walletUsd, keep: b.keepGoing, next: b.nextStartUsd, large: b.types.large, xl: b.types.xlarge },
    { planEnd: "2030-06-01T14:30:00.000Z", left: 500.25, wallet: 5, keep: false, next: 0, large: true, xl: false },
  );
});

test("CPU overflow order: VPS, then prepaid Boat, then Colab, then GCP; Boat never takes GPU work and drops out when its guard refuses", () => {
  const snap = { vps: vps(), vpsNode, fleetNodes: [vpsNode], boat: { available: true, billing: boatBilling() }, colab: colab(), gcp: { available: true }, pc: null, now: Date.parse("2026-12-08T04:00:00Z") };
  const order = buildCandidates(parseNeed("cpu"), snap).candidates.map((c) => c.place);
  assert.deepEqual(order, ["vps", "boat:new", "colab:new", "gcp:new"]);
  assert.match(buildCandidates(parseNeed("cpu"), snap).candidates.find((c) => c.place === "boat:new").why, /large VM \(8 vCPU, 16 GB\).*\$0 extra/, "Boat's why names the prepaid VM it would start");
  assert.ok(!buildCandidates(parseNeed("gpu"), snap).candidates.some((c) => c.kind === "boat"));
  const expired = buildCandidates(parseNeed("cpu"), { ...snap, now: Date.parse("2030-06-02T00:00:00Z") });
  assert.ok(!expired.candidates.some((c) => c.kind === "boat"));
  assert.ok(expired.notes.some((n) => /^boat: the paid Boat period is over/.test(n)));
  const noCli = buildCandidates(parseNeed("cpu"), { ...snap, boat: { available: false, error: "boat CLI not installed on this machine" } });
  assert.ok(noCli.notes.includes("boat: boat CLI not installed on this machine"));
});

test("a hub-only worker cannot silently drop a requested stall or spin detector", async () => {
  const { runJob, EXIT_POOL } = await import("./compute-pool/job.mjs");
  const laptop = { ...vpsNode, id: "laptop-1", label: "laptop", hardware: { hostname: "laptop" }, telemetry: { ramFreeGb: 10 }, limits: { enabled: true, maxRamGb: 8 } };
  for (const detector of ["stall", "spin"]) {
    const logs = [];
    const r = await runJob({
      need: parseNeed("cpu"), cmdParts: ["echo ok"], outs: [], cwd: os.tmpdir(), sync: false, dryRun: true,
      history: false, [detector]: 10, sink: { out: () => {}, err: (s) => logs.push(s) },
    }, { fleetNodes: [laptop], vps: vps({ reachable: false }), pc: null });
    assert.equal(r.code, EXIT_POOL, logs.join(""));
    assert.match(logs.join(""), new RegExp("cannot enforce --" + detector));
  }
});

test("remote until-log preserves placement failure and ignores output after stop", async () => {
  const { runJob } = await import("./compute-pool/job.mjs");
  const laptop = { ...vpsNode, id: "laptop-1", label: "laptop", hardware: { hostname: "laptop" }, telemetry: { ramFreeGb: 10 }, limits: { enabled: true, maxRamGb: 8 } };
  const snap = { fleetNodes: [laptop], vps: vps({ reachable: false }), pc: null };
  const ac = new AbortController();
  const opts = {
    need: parseNeed("cpu"), cmdParts: ["make"], outs: [], cwd: os.tmpdir(), sync: false, live: false,
    hubCfg: { hubUrl: "https://hub.test", adminToken: "test" }, history: false, untilLog: "matching line",
    signal: ac.signal, sink: { out: (line) => { if (line.includes("stop here")) ac.abort(); }, err: () => {} },
  };
  const failures = await runJob({ ...opts, fetchImpl: async () => new Response("busy", { status: 409 }) }, snap);
  const setupFailure = await runJob({
    ...opts, fetchImpl: async () => new Response('{"type":"exit","code":69,"poolFailure":true}\n'),
  }, snap);
  const stopped = await runJob({
    ...opts,
    fetchImpl: async (url) => url.endsWith("/cancel") ? new Response("{}") : new Response([
      { type: "started", jobId: "remote-job" },
      { type: "stdout", data: "stop here\nmatching line" },
      { type: "exit", code: 143 },
    ].map((event) => JSON.stringify(event)).join("\n")),
  }, snap);
  assert.deepEqual([failures.code, setupFailure.code, stopped.code], [69, 69, 130]);
  assert.equal(failures.poolFailure, true);
  assert.equal(setupFailure.poolFailure, true);
});

test("local PC sits behind VPS, Boat, fleet and Colab but ahead of GCP for CPU work; first only for --here, local or a Windows-only command", () => {
  const laptop = { ...vpsNode, id: "laptop-1", label: "laptop", hardware: { hostname: "laptop" }, telemetry: { ramFreeGb: 10 }, limits: { enabled: true, maxRamGb: 8 } };
  const snap = { vps: vps(), vpsNode, fleetNodes: [vpsNode, laptop], boat: { available: true, billing: boatBilling() }, colab: colab(), gcp: { available: true }, pc: pc({ cores: 24, cpuPct: 5 }), sync: false, now: Date.parse("2026-12-08T04:00:00Z") };
  const cpu = parseNeed("cpu");
  assert.deepEqual(buildCandidates(cpu, snap).candidates.map((c) => c.place), ["vps", "boat:new", "fleet:laptop-1", "colab:new", "pc", "gcp:new"], "built-in CPU order: VPS, Boat, fleet, Colab, the idle PC, then GCP");
  // Every remote place down: the idle PC is all that's left.
  const down = { ...snap, vps: vps({ reachable: false }), fleetNodes: [], boat: { available: false }, colab: { available: false }, gcp: { available: false } };
  assert.deepEqual(buildCandidates(cpu, down).candidates.map((c) => c.place), ["pc"]);
  // ...but never when gaming pushes it over the 70% target or while the PC is busy.
  assert.deepEqual(buildCandidates(cpu, { ...down, pc: pc({ cores: 24, cpuPct: 50, activeGames: [{ name: "Marathon" }] }) }).candidates, []);
  assert.deepEqual(buildCandidates(cpu, { ...down, pc: pc({ cores: 24, cpuPct: 15, activeGames: [{ name: "Marathon" }] }) }).candidates.map((c) => c.place), ["pc"]);
  assert.deepEqual(buildCandidates(cpu, { ...down, pc: pc({ cpuPct: 70 }) }).candidates, []); // at the 70% whole-PC target
  // --here and --need local run on the PC first, as before.
  assert.deepEqual(buildCandidates(cpu, { ...snap, here: true }).candidates.map((c) => c.place), ["pc"]);
  assert.deepEqual(buildCandidates(parseNeed("local"), snap).candidates.map((c) => c.place), ["pc"]);
  // A Windows-only command can't run on the Linux places, so the PC is its only candidate (fleet machines may be Windows).
  const ps1 = buildCandidates(cpu, { ...snap, fleetNodes: [vpsNode], cmd: "pwsh -File build.ps1" });
  assert.deepEqual(ps1.candidates.map((c) => c.place), ["pc"]);
  // A nearly full RTX 3070 (resident model + desktop) is named when the PC takes a CPU job.
  const full = buildCandidates(cpu, { ...down, pc: pc({ gpu: { name: "RTX 3070", utilPct: 5, vramUsedMb: 7400, vramTotalMb: 8192 } }) });
  assert.match(full.candidates[0].why, /VRAM 90% full \(> 80%\)/);
});

// ---- 2026-12-09 burst: 22 jobs, KS-5 at load 64, prepaid Boat idle, paid GCP Spot VMs ----

const ks5 = (extra = {}) => vps({ cores: 8, cpuPct: 10, psi: { cpu10: 0, mem10: 0, io10: 0 }, load1: 1, ramAvailGb: 40, arkMapsRunning: 6, asaServersRunning: 1, ...extra });
const placesOf = (r) => r.candidates.map((c) => c.place);
const burstNow = Date.parse("2026-12-09T03:53:00Z");
/** The fields job.mjs sends the hub for each candidate. */
const toHub = (cands) => cands.map(({ place, exclusive, ramGb, capacityGb, cores, capacityCores, why }) => ({ place, exclusive, ramGb, capacityGb, cores, capacityCores, why }));
/** The hub's take, one job at a time, as the Durable Object applies them. */
function hubTakes(cands, coresPerJob) {
  const held = [];
  for (const [i, want] of coresPerJob.entries()) {
    const r = choosePlace(held, cands.map((c) => (c.capacityCores != null ? { ...c, cores: want } : c)));
    held.push(lease(`j${i}`, r.chosen.place, { exclusive: false, ramGb: r.chosen.ramGb ?? 0, cores: r.chosen.capacityCores != null ? want : r.chosen.cores }));
  }
  return held.map((l) => l.place);
}

test("simultaneous jobs lease the VPS cores six idle ASE maps and one idle ASA server leave, then overflow", () => {
  const snap = { vps: ks5(), vpsNode: null, fleetNodes: [], boat: { available: true, billing: boatBilling({ nextStartUsd: 0.03, startsLeftMinute: 0 }) }, colab: colab(), gcp: { available: true }, pc: null, now: burstNow };
  const { candidates } = buildCandidates(parseNeed("cpu"), snap);
  const v = candidates.find((c) => c.place === "vps");
  // 8 cores at 10% busy: 7.2 measured free, so the hub may lease 7 whole cores there (fit.mjs room).
  assert.deepEqual({ cores: v.cores, capacityCores: v.capacityCores }, { cores: 1, capacityCores: 7 });
  const placed = hubTakes(toHub(candidates), Array(9).fill(1));
  assert.deepEqual(placed, [...Array(7).fill("vps"), "colab:new", "colab:new"]);
  assert.deepEqual(hubTakes(toHub(candidates), [7, 1, 1]), ["vps", "colab:new", "colab:new"]);
  // Measured cores (history) ride on the candidate, rounded up; the owner slider's maxCores caps the box.
  const hist = buildCandidates({ ...parseNeed("cpu"), cores: 1.3 }, { ...snap, vpsNode: { ...vpsNode, limits: { enabled: true, maxCores: 3, explicitCores: true } } });
  assert.deepEqual((({ cores, capacityCores }) => ({ cores, capacityCores }))(hist.candidates.find((c) => c.place === "vps")), { cores: 2, capacityCores: 3 });
});

test("VPS capacity follows hardware and explicitly set sliders across Fleet Hub reconnects", async () => {
  const { defaultLimits, clampLimits } = await import("../compute-fleet/shared/types.ts");
  const hardware = { cores: 8, ramTotalGb: 48, diskTotalGb: 200, gpuName: null };
  const defaults = defaultLimits(hardware);
  const legacy = clampLimits({}, hardware, { ...defaults, maxCores: 2, maxRamGb: 8 });
  assert.equal(vpsCapacityCores(ks5()), 8);
  assert.equal(vpsCapacityCores(ks5({ cores: 32 })), 32);
  assert.equal(vpsCapacityCores(ks5(), legacy), 8);
  const selected = clampLimits({ maxCores: defaults.maxCores }, hardware, legacy);
  const reconnected = clampLimits({}, hardware, selected);
  assert.equal(vpsCapacityCores(ks5(), reconnected), 4);
  assert.equal(reconnected.explicitRamGb, undefined);
  const capped = clampLimits({ maxRamGb: 14 }, hardware, reconnected);
  assert.equal(capped.explicitRamGb, true);
  assert.equal(vpsCapacityCores(ks5({ cores: 2 }), capped), 2);
});

test("VPS PSI, CPU, live and projected load, leases and low memory overflow to prepaid Boat", () => {
  const snap = {
    vps: ks5(), fleetNodes: [], boat: { available: true, billing: boatBilling() }, now: burstNow,
    routing: { cpuOrder: ["vps", "boat"] },
  };
  const need = parseNeed("cpu");
  const held = [
    lease("old", "vps", { need: "cpu cores=1.1" }),
    lease("new", "vps", { cores: 6, need: "cpu cores=1" }),
    lease("other", "pc", { cores: 8 }),
  ];
  assert.equal(leasedVpsCores(held), 8);
  assert.equal(leasedVpsCores([lease("old", "vps", { need: "cpu" })]), 1);
  for (const [overrides, leases, reason] of [
    [{ psi: { cpu10: 15 } }, [], "PSI cpu 15% >= 15%"],
    [{ psi: { mem10: 5 } }, [], "PSI mem 5% >= 5%"],
    [{ psi: { io10: 20 } }, [], "PSI io 20% >= 20%"],
    [{ cpuPct: 70 }, [], "CPU 70% >= 70%"],
    [{ load1: 8 }, [], "load 8.0 >= 8 pool cores"],
    [{ load1: 7.6 }, [], "load 7.6 + 1 requested > 8.5"],
    [{}, held, "8 cores leased + 1 requested > 8 pool cores"],
    [{ ramAvailGb: 3.9 }, [], "2 GB kept for other programs"],
  ]) {
    const r = buildCandidates(need, { ...snap, vps: ks5(overrides), leases });
    assert.deepEqual(placesOf(r), ["boat:new"]);
    assert.ok(r.notes.some((n) => n.includes(reason)), r.notes.join(" | "));
  }
  const justBelow = ks5({ cpuPct: 69, load1: 7.5, ramAvailGb: 4, psi: { cpu10: 14.99, mem10: 4.99, io10: 19.99 } });
  assert.equal(buildCandidates(need, { ...snap, vps: justBelow, leases: [] }).candidates[0].place, "vps");
  // Just below every threshold but 6.7 cores busy and 6 more leased: still offered, behind Boat, and the note says why.
  const leased = buildCandidates(need, { ...snap, vps: justBelow, leases: held.slice(1) });
  assert.deepEqual(placesOf(leased), ["boat:new", "vps"]);
  assert.ok(leased.notes.some((n) => /^vps: needs 1 cores .*leased 6 to 1 job\(s\)\) -> boat:new first$/.test(n)), leased.notes.join(" | "));
});

test("VPS SSH and --here use the same pool slice and owner limits", () => {
  const snap = { vps: ks5(), vpsNode: { limits: { maxCores: 3, maxRamGb: 24 } } };
  const need = parseNeed("cpu");
  for (const [slider, cores, ramGb] of [[{}, null, null], [{ explicitCores: true, explicitRamGb: true }, 3, 24]]) {
    const withSliders = { ...snap, vpsNode: { limits: { ...snap.vpsNode.limits, ...slider } } };
    const ssh = buildCandidates(need, withSliders).candidates[0];
    const here = buildCandidates(need, { ...withSliders, onVps: true, here: true, vps: ks5({ cpuPct: 100, load1: 20 }) }).candidates[0];
    assert.deepEqual(ssh.limits, { cores, ramGb, memHighPct: 75, slice: "compute-pool.slice", ioWeight: 50 });
    assert.equal(ssh.kind, "ssh");
    assert.deepEqual(here.limits, ssh.limits);
    assert.equal(here.kind, "local");
  }
  const busyMemory = buildCandidates(need, { vps: ks5({ ramAvailGb: 30, poolRamUsedGb: 10 }) }).candidates[0];
  assert.equal(busyMemory.capacityGb, 38);
  assert.equal(busyMemory.limits.ramGb, null);
  assert.equal(buildCandidates(need, { ...snap, pc: pc(), here: true }).candidates[0].limits, undefined);
});

test("busy on-VPS routing spills over first and runs locally in the pool slice (no idle weight, no CPU cap) when no other place fits", async () => {
  const { linuxScopeCommand } = await import("./compute-pool/supervise.mjs");
  const need = parseNeed("os=linux");
  const snap = { onVps: true, vps: ks5({ cpuPct: 100, load1: 32, psi: { cpu10: 25 } }), leases: [] };
  const [fallback] = buildCandidates(need, snap).candidates;
  assert.equal(fallback.kind, "local");
  assert.equal(fallback.capacityCores, undefined);
  const scope = linuxScopeCommand("smoke", ["true"], fallback.limits);
  assert.ok(scope.argv.includes("--slice=compute-pool.slice"));
  assert.ok(scope.setup[1].includes("CPUWeight=") && !scope.setup[1].includes("CPUWeight=idle"));
  assert.deepEqual(placesOf(buildCandidates(need, { ...snap, colab: colab() })), ["colab:new", "vps"]);
  assert.deepEqual(placesOf(buildCandidates(need, { ...snap, cloud: true })), []);
  const out = [];
  const result = await runWithRetry(parseRunArgs(["--no-sync", "--", "printf 'busy VPS payload\\n'"]), {
    history: false, supervise: false, sink: { out: (line) => out.push(line.replace(/^\[[^\]]+\] /, "").trimEnd()), err: () => {} },
  }, () => snap);
  assert.equal(result.code, 0);
  assert.equal(result.place, "vps");
  assert.deepEqual(out, ["busy VPS payload"]);
});

test("the VPS goes ahead of prepaid Boat for CPU work, with and without a hub routing policy, unless the owner ranks Boat first; place.mjs and the dashboard agree", async () => {
  const snap = { vps: ks5(), vpsNode: null, fleetNodes: [], boat: { available: true, billing: boatBilling() }, colab: colab(), gcp: { available: true }, pc: null, now: burstNow };
  assert.deepEqual(placesOf(buildCandidates(parseNeed("cpu"), snap)).slice(0, 2), ["vps", "boat:new"], "no routing policy: the built-in order is applied, not buildRaw's push order");
  assert.deepEqual(placesOf(buildCandidates(parseNeed("cpu"), { ...snap, routing: { cpuOrder: [], gpuOrder: [], disabled: [] } })).slice(0, 2), ["vps", "boat:new"], "empty policy: the same built-in order");
  assert.deepEqual(placesOf(buildCandidates(parseNeed("cpu"), { ...snap, routing: { cpuOrder: ["boat", "vps"], gpuOrder: [], disabled: [] } })).slice(0, 2), ["boat:new", "vps"], "an owner's explicit cpuOrder still wins: Boat ranked first stays first");
  const shared = await import("../compute-fleet/shared/types.ts");
  assert.deepEqual(shared.defaultRoutingKeys("cpu", ["fleet:a"]), ["vps", "boat", "fleet:a", "colab", "pc", "gcp"]);
  const { routingKeys } = await import("./compute.mjs");
  assert.deepEqual(routingKeys("cpu", [vpsNode]), shared.defaultRoutingKeys("cpu", []));
});

test("Boat's free start limits (12/min, 60/hour) read as a start window, not a wallet charge, and still refuses the wallet", async () => {
  const { boatGuard, parseBilling, BOAT_TYPES } = await import("./compute-pool/boat.mjs");
  const large = BOAT_TYPES.find((t) => t.type === "large");
  const b = parseBilling({ limits: { canStart: true, nextStartDollars: 0.03, planIncluded: { periodEnd: "2030-06-01T14:30:00.000Z", vmHours: 555.56, vmHoursRemaining: 537.8 }, starts: { minute: { remaining: 0, limit: 12 }, hour: { remaining: 140 }, day: { remaining: 180 } } } });
  assert.deepEqual([b.startsLeftMinute, b.startsLeftHour, b.startsLimitMinute, b.startsLeftToday], [0, 140, 12, 180]);
  const g = boatGuard(b, { spec: large, now: burstNow });
  assert.equal(g.ok, false);
  assert.equal(g.reason, "Boat 12/min free start burst limit reached (resets in <60s; 538 plan h left); refusing $0.03 wallet overage");
  // Live 2026-12-09 11:2x PM: the minute had room, the hour did not (60/60 used).
  const hour = parseBilling({ limits: { nextStartDollars: 0.03, planIncluded: { vmHoursRemaining: 537 }, starts: { day: { limit: 200, remaining: 129 }, hour: { limit: 60, remaining: 0 }, minute: { limit: 12, remaining: 12 } } } });
  assert.equal(boatGuard(hour, { spec: large, now: burstNow }).reason, "Boat 60/hour free start limit reached (resets within the hour; 537 plan h left); refusing $0.03 wallet overage");
  // A real charge with starts left in every window keeps the wallet reason.
  assert.match(boatGuard({ ...b, startsLeftMinute: 3 }, { spec: large, now: burstNow }).reason, /^the next start would cost \$0.03 from the wallet$/);
  // The placement note names it too, so `compute why` shows it.
  const r = buildCandidates(parseNeed("cpu"), { vps: ks5(), vpsNode: null, fleetNodes: [], boat: { available: true, billing: b }, colab: colab(), gcp: { available: true }, pc: null, now: burstNow });
  assert.ok(r.notes.some((n) => /^boat: Boat 12\/min free start burst limit reached/.test(n)), r.notes.join(" | "));
});

test("remote jobs get `python` -> python3 through a link outside the job dir, which finish() removes", async () => {
  const { PYTHON_SHIM_SH } = await import("./compute-pool/remote.mjs");
  const script = remoteScript({ id: "cj-shim", nonce: "n", tarBytes: 0, cmd: "python x.py" });
  assert.ok(script.includes(PYTHON_SHIM_SH));
  assert.ok(script.indexOf(PYTHON_SHIM_SH) < script.indexOf("CMD="), "the shim is on PATH before the command runs");
  assert.match(script, /finish\(\) \{[^\n]*"\/tmp\/\.cw-pybin-\$J"/);
  assert.ok(!/\$D\/\.cw-bin/.test(script), "never inside the job dir, so it can't come back as a changed file");
});

const python3 = (() => {
  if (process.platform === "win32") return null;
  for (const d of String(process.env.PATH).split(":")) if (d && existsSync(path.join(d, "python3"))) return path.join(d, "python3");
  return null;
})();

on_os_linux_cmd_python3.gate(test)("real bash: a box with python3 but no python runs `python -c ...` exit 0 and leaves no .cw-pybin-* behind", async () => {
  const { symlinkSync } = await import("node:fs");
  // A minimal PATH holding only what this test needs, with no `python` in it. Rebuilding the farm from the
  // host's whole PATH is not hermetic: a version manager activated by the shell (mise) can put its python
  // back on PATH when bash starts, even though the farm skipped every name called `python`.
  const bin = mkdtempSync(path.join(os.tmpdir(), "compute-nopython-"));
  assert.notEqual(path.basename(python3), "python", "the test's python3 must not itself be named python");
  // Only what remote.mjs's script actually calls, plus the harness around it. Anything missing here fails
  // loudly in the run below rather than silently changing the simulation.
  const want = ["bash", "head", "date", "cat", "rm", "mkdir", "ln", "cp", "mv", "grep", "awk", "getconf", "sleep", "stat", "touch", "flock", "tar", "gzip", "sha256sum", "cut", "find", "uname", "dirname", "id", "printenv", "mkfifo", "tee", "true"];
  for (const name of want) {
    // Never link from a version-manager dir: a directory reached through a mise shim can resolve `python`
    // again, and its `python3` is the only one linked explicitly below.
    const src = String(process.env.PATH).split(":").filter(Boolean).find((d) => !d.includes("mise") && existsSync(path.join(d, name)));
    if (src) try { symlinkSync(path.join(src, name), path.join(bin, name)); } catch {}
  }
  try { symlinkSync(python3, path.join(bin, "python3")); } catch {}
  // The child gets only this environment: no inherited PATH, no BASH_ENV/ENV startup file, no mise
  // activation variables, and HOME pointed at the empty farm so no rc hook can re-add a tool dir.
  const env = { PATH: bin, HOME: bin, SHELL: "/bin/bash", LANG: "C.UTF-8", LC_ALL: "C.UTF-8", TERM: "dumb" };
  try {
    assert.equal(execFileSync("bash", ["-c", "command -v python || echo none"], { env, encoding: "utf8" }).trim(), "none", "no python reachable on the minimal PATH, whatever tooling the host has");
    const id = `cj-py${process.pid}`;
    const script = `command -v setsid >/dev/null || setsid() { "$@"; }\n` + remoteScript({ id, nonce: "py123", tarBytes: 0, cmd: `python -c "import sys; print(sys.version_info[0])"`, base: path.join(bin, "jobs") });
    const out = [];
    const err = [];
    const r = await runOverSsh({ id, sshArgs: [], script, tgz: Buffer.alloc(0), env, out: (l) => out.push(l), err: (l) => err.push(l), transport: ["bash", "-c"] });
    assert.equal(r.code, 0, err.join("\n"));
    assert.deepEqual(out, ["3"]);
    assert.equal(existsSync(`/tmp/.cw-pybin-${id}`), false, "finish() removed the shim");
  } finally {
    // The job's lock (bin/jobs) and its cache (HOME=bin) are both under bin, so this waits out its cleanup. 2026-12-12:
    // with the job dir in a shared /tmp/compute-proto, nothing under bin said a cleanup was still writing there.
    rmSync(bin, { recursive: true, force: true });
  }
});

test("one broken command is one issue: different temp paths and flags fold into one id; a pass closes it", async () => {
  const { recordRun } = await import("./compute-pool/issue-log.mjs");
  const ledger = path.join(testFleet, "issues-fold.jsonl");
  const prev = { l: process.env.ISSUES_LEDGER, o: process.env.ISSUES_OFF };
  process.env.ISSUES_LEDGER = ledger;
  delete process.env.ISSUES_OFF;
  try {
    const cwd = process.cwd();
    const a = recordRun({ cmd: "python bench/exposure.py --out /tmp/tmp.a1b2/run1.json --seed 1", cwd, code: 127 });
    const b = recordRun({ cmd: "python3 bench/exposure.py --seed 7 --out /tmp/tmp.zz99/run2.json --n 5", cwd, code: 127 });
    const other = recordRun({ cmd: "python bench/other.py", cwd, code: 1 });
    assert.ok(a.logged && b.logged, JSON.stringify({ a, b }));
    assert.equal(b.logged.id, a.logged.id);
    assert.equal(b.logged.count, 2);
    assert.notEqual(other.logged.id, a.logged.id, "a different script is a different issue");
    const open = () => readFileSync(ledger, "utf8").trim().split("\n").map((l) => JSON.parse(l)).filter((r) => r.status === "open").map((r) => r.id);
    assert.deepEqual(open().sort(), [a.logged.id, other.logged.id].sort());
    // A pass of the same script with other arguments closes it; the other script's issue stays open.
    assert.equal(recordRun({ cmd: "python bench/exposure.py --seed 3", cwd, code: 0 }).resolved, 1);
    assert.deepEqual(open(), [other.logged.id]);
  } finally {
    if (prev.l === undefined) delete process.env.ISSUES_LEDGER;
    else process.env.ISSUES_LEDGER = prev.l;
    if (prev.o !== undefined) process.env.ISSUES_OFF = prev.o;
  }
});

/** A stand-in for the boat CLI: billing, list, new and delete against an in-memory account. */
function fakeBoat(billing = boatBilling()) {
  const sandboxes = [];
  const calls = [];
  // What each VM says when asked whether a job runs on it (boat.mjs boatVmBusy): idle unless listed here.
  const busy = new Set();
  const silent = new Set();
  let n = 0;
  const raw = { limits: { canStart: billing.canStart, keepGoing: { enabled: billing.keepGoing }, nextStartDollars: billing.nextStartUsd, planIncluded: { periodEnd: billing.planEnd, vmHoursRemaining: billing.planHoursLeft }, wallet: { balanceDollars: billing.walletUsd }, machineTypes: [] } };
  const run = async (args) => {
    calls.push(args);
    const ok = (out) => ({ ok: true, code: 0, out, err: "" });
    if (args[0] === "billing") return ok(JSON.stringify(raw));
    if (args[0] === "list") return ok(JSON.stringify({ sandboxes }));
    if (args[0] === "new") {
      const id = `bx_test${++n}`;
      const typeIdx = args.indexOf("--type");
      sandboxes.push({ id, name: args[args.indexOf("--name") + 1], state: "ready", type: typeIdx >= 0 ? args[typeIdx + 1] : null, createdAt: new Date().toISOString() });
      return ok(`${JSON.stringify({ event: "created", id })}\n${JSON.stringify({ event: "ready", id, state: "ready" })}`);
    }
    if (args[0] === "ssh") {
      if (silent.has(args[1]) || !sandboxes.some((s) => s.id === args[1])) return { ok: false, code: 255, out: "", err: "ssh: connect timed out" };
      return ok(busy.has(args[1]) ? "CW_BUSY" : "CW_IDLE");
    }
    if (args[0] === "delete") {
      const i = sandboxes.findIndex((s) => s.id === args[1]);
      if (i >= 0) sandboxes.splice(i, 1);
      return ok(JSON.stringify({ operation: { status: "pending" } }));
    }
    return { ok: false, code: 2, out: "", err: `unknown ${args[0]}` };
  };
  return { run, calls, sandboxes, busy, silent };
}

on_bash.gate(test)("a CPU job on Boat: VM from plan hours, workspace in, output live, --out back, VM deleted, $0 receipt", async () => {
  const { runJob, openBoats } = await import("./compute-pool/job.mjs");
  const cwd = mkdtempSync(path.join(os.tmpdir(), "compute-boatjob-"));
  const home = mkdtempSync(path.join(os.tmpdir(), "compute-boathome-"));
  writeFileSync(path.join(cwd, "in.txt"), "from the caller\n");
  const b = fakeBoat();
  const out = [];
  try {
    const r = await runJob(
      {
        need: parseNeed("cpu"),
        cmdParts: ["cat in.txt; echo on-boat; echo result > out.txt; exit 3"],
        outs: ["out.txt"],
        sync: true,
        noWarm: true,
        cwd,
        sink: { out: (l) => out.push(l), err: () => {} },
        boat: { run: b.run, transport: fakeSsh(home) },
      },
      { vps: { reachable: false }, boat: { available: true, billing: boatBilling() }, colab: { available: false }, gcp: { available: false }, pc: null },
    );
    assert.equal(r.code, 3, "the command's own exit code comes back");
    assert.equal(r.place, "boat:bx_test1 (large)");
    assert.ok(out.some((l) => l.includes("from the caller")) && out.some((l) => l.includes("on-boat")));
    assert.equal(readFileSync(path.join(cwd, "out.txt"), "utf8").trim(), "result");
    const made = b.calls.find((c) => c[0] === "new");
    assert.deepEqual(made.slice(0, 3), ["new", "--type", "large"]);
    assert.ok(made.includes("--no-env") && made[made.indexOf("--ttl") + 1] === "7200", "no stored secrets, capped life");
    assert.equal(b.calls.filter((c) => c[0] === "delete").length, 1);
    assert.equal(b.sandboxes.length, 0, "0 sandboxes left");
    assert.equal(openBoats.size, 0);
    assert.match(r.receipt.text, /^\$0\.00 extra \(Boat large, ~[\d.]+ plan h/);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
});

on_bash.gate(test)("a remote exit 127 learns the missing executable before retrying and falls back to the idle PC", async (t) => {
  const home = mkdtempSync(path.join(os.tmpdir(), "compute-retry-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const caps = path.join(home, "caps.json");
  const previous = process.env.COMPUTE_CAPS_FILE;
  process.env.COMPUTE_CAPS_FILE = caps;
  t.after(() => {
    if (previous === undefined) delete process.env.COMPUTE_CAPS_FILE;
    else process.env.COMPUTE_CAPS_FILE = previous;
  });
  const b = fakeBoat();
  const [shell, flag, shim, label] = fakeSsh(home);
  // The transport executes the actual remote script. Give only the remote shell an empty search path for Bun.
  const transport = [shell, flag, `bun() { PATH=/__compute_missing_tool__ command bun "$@"; }; export -f bun; ${shim}`, label];
  const out = [];
  const err = [];
  const available = {
    boat: { available: true, billing: boatBilling() }, colab: { available: true, sessions: [] },
    gcp: { available: true }, pc: pc({ cores: 16, cpuPct: 5 }),
  };
  const o = parseRunArgs(["--no-sync", "--cwd", home, "--", "bun --version"]);
  let snapshots = 0;
  const result = await runWithRetry(o, {
    boat: { run: b.run, transport },
    supervise: false,
    sink: { out: (line) => out.push(line), err: (line) => err.push(line) },
  }, () => {
    if (++snapshots === 2) assert.equal(readCaps(caps)?.hosts.boat.tools.bun, null);
    return available;
  });
  assert.equal(snapshots, 2);
  assert.equal(result.code, 0);
  assert.equal(result.place, "pc");
  assert.equal(b.calls.filter(([action]) => action === "new").length, 1);
  assert.ok(err.some((line) => line.includes("bun: command not found")));
  assert.ok(err.some((line) => line.includes("gcp:new: it has no bun")));
  assert.ok(out.some((line) => /\d+\.\d+\.\d+/.test(line)));
});

premise("bash", import.meta.url).gate(test)("an already executed command returning 69, 75, or 127 runs once", async () => {
  for (const codes of [[69, 0], [75, 0], [127, 127, 127, 127, 0]]) {
    const out = [];
    const cmd = 'printf "%s\\n" "$COMPUTE_PLACE"; exit "${COMPUTE_PLACE#*:}"';
    // Each adapter is a different place. Include an ordinal even if multiple adapters return the same code.
    const providers = codes.map((code, i) => ({
      id: `fabric-${i}:${code}`,
      candidates: () => ({ candidates: [{ place: `fabric-${i}:${code}`, kind: "local", why: "local fixture" }], notes: [] }),
    }));
    const result = await runWithRetry(parseRunArgs(["--no-wait", "--", cmd]), {
      history: false, supervise: false, sink: { out: (line) => out.push(line.replace(/^\[[^\]]+\] /, "").trimEnd()), err: () => {} },
    }, () => ({ extraProviders: providers }));
    const attempted = providers.slice(0, 1).map((p) => p.id);
    assert.deepEqual(out, attempted);
    assert.equal(result.code, codes[attempted.length - 1]);
  }
});

on_bash.gate(test)("a missing ignored input reruns only the entrypoint that declares safe retries", async (t) => {
  const cwd = mkdtempSync(path.join(os.tmpdir(), "compute-input-retry-"));
  // The fake remote keeps its runs in its own home: inside the workspace, the first attempt's run files vanished while
  // the retry snapshotted them (ENOENT, door run 2026-12-21).
  const home = mkdtempSync(path.join(os.tmpdir(), "compute-input-retry-home-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  mkdirSync(path.join(cwd, ".runs"));
  writeFileSync(path.join(cwd, ".gitignore"), ".runs/\n");
  writeFileSync(path.join(cwd, ".runs", "late.txt"), "arrived on retry");
  const source = [
    "import { readFileSync } from 'node:fs';",
    "console.log(readFileSync(['.runs', 'late.txt'].join('/'), 'utf8'));",
  ].join("\n");
  writeFileSync(path.join(cwd, "safe.mjs"), "// compute: retry-safe\n" + source);
  writeFileSync(path.join(cwd, "once.mjs"), source);
  const git = (...args) => execFileSync("git", ["-C", cwd, "-c", "user.name=Test", "-c", "user.email=test@example.test", ...args], { stdio: "ignore" });
  git("init", "-q");
  git("add", ".");
  git("commit", "-qm", "fixture");
  for (const [script, expectedAttempts, expectedExit] of [["once.mjs", 1, 1], ["safe.mjs", 2, 0]]) {
    let snapshots = 0;
    const out = [];
    const err = [];
    const r = await runWithRetry(parseRunArgs(["--cwd", cwd, "--no-wait", "--", "node", script]), {
      history: false, boat: { run: fakeBoat().run, transport: fakeSsh(home) },
      sink: { out: (line) => out.push(line), err: (line) => err.push(line) },
    }, () => {
      snapshots++;
      return { boat: { available: true, billing: boatBilling() } };
    });
    assert.equal(snapshots, expectedAttempts, err.join(""));
    assert.equal(r.code, expectedExit, err.join(""));
    assert.equal(out.some((line) => line.includes("arrived on retry")), expectedExit === 0);
  }
});

on_bash.gate(test)("profile and CLI artifact globs return files through the remote execution path", async (t) => {
  const cwd = mkdtempSync(path.join(os.tmpdir(), "compute-profile-artifacts-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  writeFileSync(path.join(cwd, "compute.json"), JSON.stringify({ os: "linux", artifacts: ["profile.txt"] }));
  const opts = withRepoProfile(parseRunArgs(["--cwd", cwd, "--out", "cli.txt", "--no-sync", "--", "echo profile > profile.txt; echo cli > cli.txt; echo extra > extra.txt"]));
  const result = await runWithRetry(opts, {
    history: false, boat: { run: fakeBoat().run, transport: fakeSsh(cwd) }, sink: { out: () => {}, err: () => {} },
  }, () => ({ boat: { available: true, billing: boatBilling() } }));
  assert.equal(result.code, 0);
  assert.equal(result.tried, "boat:new");
  assert.equal(readFileSync(path.join(cwd, "profile.txt"), "utf8"), "profile\n");
  assert.equal(readFileSync(path.join(cwd, "cli.txt"), "utf8"), "cli\n");
  assert.equal(existsSync(path.join(cwd, "extra.txt")), false);
});

on_bash.gate(test)("Boat refused at open (deadline passed) creates nothing and overflows to Colab; a stopped Boat job still deletes its VM", async () => {
  const { runJob } = await import("./compute-pool/job.mjs");
  const home = mkdtempSync(path.join(os.tmpdir(), "compute-boathome-"));
  const sink = { out: () => {}, err: () => {} };
  try {
    const spent = fakeBoat(boatBilling({ planHoursLeft: 1 }));
    let colabAsked = false;
    const r1 = await runJob(
      {
        need: parseNeed("cpu"), cmdParts: ["true"], outs: [], sync: false, cwd: os.tmpdir(), sink,
        boat: { run: spent.run, transport: fakeSsh(home) },
        colabStart: async () => ((colabAsked = true), { ok: false, tried: [{ tier: "CPU", message: "no capacity" }], settled: Promise.resolve() }),
      },
      // Placement saw room (stale billing); the live read at open says the hours are gone.
      { vps: { reachable: false }, boat: { available: true, billing: boatBilling() }, colab: colab(), gcp: { available: false }, pc: null },
    );
    assert.equal(r1.code, 69);
    assert.ok(colabAsked, "overflowed to Colab");
    assert.equal(spent.calls.filter((c) => c[0] === "new").length, 0, "no VM was made");

    const live = fakeBoat();
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 1500);
    const r2 = await runJob(
      { need: parseNeed("cpu"), cmdParts: ["sleep 4"], outs: [], sync: false, cwd: os.tmpdir(), signal: ac.signal, sink, boat: { run: live.run, transport: fakeSsh(home) } },
      { vps: { reachable: false }, boat: { available: true, billing: boatBilling() }, colab: { available: false }, gcp: { available: false }, pc: null },
    );
    assert.equal(r2.code, 130);
    assert.equal(live.sandboxes.length, 0, "the stopped job's VM is gone");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("opening Boat sweeps pool sandboxes whose job lost its lease and that run nothing, and leaves everything else alone", async () => {
  const { sweepOrphans } = await import("./compute-pool/boat.mjs");
  const b = fakeBoat();
  b.sandboxes.push({ id: "bx_1", name: "pool-aaaaaa", state: "ready" }, { id: "bx_2", name: "pool-bbbbbb", state: "ready" }, { id: "bx_3", name: "t3-host", state: "ready" });
  const gone = await sweepOrphans({ sandboxes: [...b.sandboxes], liveJobIds: new Set(["cj-bbbbbb"]), run: b.run });
  assert.deepEqual(gone, ["bx_1"]);
  assert.deepEqual(b.sandboxes.map((s) => s.id), ["bx_2", "bx_3"]);
  assert.deepEqual(b.calls.filter((c) => c[0] === "ssh").map((c) => c[1]), ["bx_1"], "the VM itself was asked; the leased one and non-pool ones were not");
});

test("a Boat sandbox still running a job is never swept as an orphan, whatever the hub's lease list says", async () => {
  // Replays the bad sequence: jobs run with no hub lease (started while the hub was down, a hub restart lost the
  // lease, a warm VM reused by a job other than the one named in it) and another Boat job opens and sweeps.
  const { BOAT_WARM_IDLE_S, sweepOrphans, touchWarmSandbox } = await import("./compute-pool/boat.mjs");
  const dir = mkdtempSync(path.join(os.tmpdir(), "compute-boatbusy-"));
  const warmFile = path.join(dir, "boat-warm.json");
  const now = Date.parse("2026-12-10T12:00:00Z");
  const iso = (ms) => new Date(ms).toISOString();
  try {
    const b = fakeBoat();
    b.sandboxes.push(
      { id: "bx_hubdown", name: "pool-aaaaaa", state: "running", createdAt: iso(now - 30 * 60e3), expiresAt: iso(now + 90 * 60e3) },
      { id: "bx_unreachable", name: "pool-bbbbbb", state: "running", createdAt: iso(now - 30 * 60e3), expiresAt: iso(now + 90 * 60e3) },
      { id: "bx_reused_here", name: "pool-warm-large-111111", state: "running", type: "large", createdAt: iso(now - 25 * 60e3) },
      { id: "bx_reused_there", name: "pool-warm-large-222222", state: "running", type: "large", createdAt: iso(now - 25 * 60e3) },
      { id: "bx_expired", name: "pool-cccccc", state: "running", createdAt: iso(now - 3 * 3600e3), expiresAt: iso(now - 60 * 60e3) },
      { id: "bx_stopped", name: "pool-dddddd", state: "stopped" },
    );
    b.busy.add("bx_hubdown").add("bx_reused_there").add("bx_expired");
    b.silent.add("bx_unreachable");
    // A job on this machine took the warm VM 15 min ago (longer than the idle window) and still runs on it.
    touchWarmSandbox("bx_reused_here", now - 15 * 60e3, warmFile, { busyBy: "cj-next" });
    touchWarmSandbox("bx_reused_there", now - (BOAT_WARM_IDLE_S + 60) * 1000, warmFile);
    const log = [];
    const gone = await sweepOrphans({ sandboxes: [...b.sandboxes], liveJobIds: new Set(), livePlaces: new Set(), now, run: b.run, warmStateFile: warmFile, log: (l) => log.push(l) });
    assert.deepEqual(gone.sort(), ["bx_expired", "bx_stopped"], "only what runs nothing, or is past its own expiry, goes");
    assert.deepEqual(b.sandboxes.map((s) => s.id).sort(), ["bx_hubdown", "bx_reused_here", "bx_reused_there", "bx_unreachable"]);
    assert.ok(!b.calls.some((c) => c[0] === "ssh" && c[1] === "bx_reused_here"), "a VM a job here is using is not even asked");
    assert.ok(log.some((l) => /kept pool sandbox pool-aaaaaa .*a job runs on it/.test(l)), log.join("\n"));
    assert.ok(log.some((l) => /kept pool sandbox pool-bbbbbb .*did not say/.test(l)), log.join("\n"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Boat boots the configured warm snapshot; when it's gone the VM boots plain and the log says so", async () => {
  const { openBoat } = await import("./compute-pool/boat.mjs");
  const snapName = "pool-base-v1";
  const warm = fakeBoat();
  const r = await openBoat({ need: parseNeed("cpu"), id: "cj-aaaaaa", liveJobIds: new Set(), run: warm.run, snapshot: snapName });
  assert.equal(r.ok, true);
  assert.equal(r.from, snapName);
  const made = warm.calls.find((c) => c[0] === "new");
  assert.equal(made[made.indexOf("--from") + 1], snapName);

  const b = fakeBoat();
  const run = async (args) => (args[0] === "new" && args.includes("--from") ? { ok: false, code: 1, out: "", err: "snapshot not found" } : b.run(args));
  const log = [];
  const plain = await openBoat({ need: parseNeed("cpu"), id: "cj-bbbbbb", liveJobIds: new Set(), run, snapshot: snapName, log: (l) => log.push(l) });
  assert.equal(plain.ok, true);
  assert.equal(plain.from, null);
  assert.ok(log.some((l) => /snapshot pool-base-v1 did not boot \(snapshot not found\); booting a plain VM/.test(l)));
  assert.equal(b.sandboxes.length, 1, "one VM, the plain one");
});

// ---- Warm Boat VM Reuse (pool-warm-*) ----

test("warm Boat helpers: parseWarmName, isWarmPoolSandbox, listSandboxes timestamps, and boatPlacement fallback", async () => {
  const { BOAT_WARM_PREFIX, BOAT_WARM_TTL_S, BOAT_WARM_IDLE_S, BOAT_MAX_WARM, parseWarmName, isWarmPoolSandbox, listSandboxes } = await import("./compute-pool/boat.mjs");
  const { boatPlacement } = await import("./compute.mjs");
  assert.equal(BOAT_WARM_PREFIX, "pool-warm-");
  assert.equal(BOAT_WARM_TTL_S, 1800);
  assert.equal(BOAT_WARM_IDLE_S, 600);
  assert.equal(BOAT_MAX_WARM, 4);

  assert.deepEqual(parseWarmName("pool-warm-large-a1b2c3"), { type: "large", tag: "a1b2c3" });
  assert.deepEqual(parseWarmName("pool-warm-default-00ff11"), { type: "default", tag: "00ff11" });
  assert.equal(parseWarmName("pool-a1b2c3"), null);
  assert.equal(parseWarmName("t3-host"), null);
  assert.equal(parseWarmName("pool-warm-large-xyz"), null);
  assert.equal(isWarmPoolSandbox({ id: "bx_1", name: "pool-warm-large-a1b2c3" }), true);
  assert.equal(isWarmPoolSandbox({ id: "bx_2", name: "pool-a1b2c3" }), false);

  const listed = await listSandboxes({
    run: async () => ({
      ok: true,
      code: 0,
      err: "",
      out: JSON.stringify({
        sandboxes: [
          { id: "bx_1", name: "pool-warm-large-a1b2c3", state: "ready", type: "large", createdAt: "2026-12-10T10:00:00Z", expiresAt: "2026-12-10T10:30:00Z" },
          { id: "bx_2", name: "pool-warm-small-b2c3d4", status: "running", machineType: "small", created_at: "2026-12-10T10:05:00Z", expires_at: "2026-12-10T10:35:00Z" },
        ],
      }),
    }),
  });
  assert.deepEqual(listed, [
    { id: "bx_1", name: "pool-warm-large-a1b2c3", state: "ready", type: "large", createdAt: "2026-12-10T10:00:00Z", expiresAt: "2026-12-10T10:30:00Z" },
    { id: "bx_2", name: "pool-warm-small-b2c3d4", state: "running", type: "small", createdAt: "2026-12-10T10:05:00Z", expiresAt: "2026-12-10T10:35:00Z" },
  ]);

  // boatPlacement fetches billing + sandboxes in parallel and degrades to sandboxes: [] if list fails.
  const okPlace = await boatPlacement({
    find: () => "/usr/bin/boat",
    billing: async () => ({ ok: true, billing: boatBilling() }),
    list: async () => listed,
  });
  assert.equal(okPlace.available, true);
  assert.equal(okPlace.sandboxes.length, 2);

  const degradedList = await boatPlacement({
    find: () => "/usr/bin/boat",
    billing: async () => ({ ok: true, billing: boatBilling() }),
    list: async () => { throw new Error("network blip"); },
  });
  assert.equal(degradedList.available, true);
  assert.deepEqual(degradedList.sandboxes, []);
});

test("warm Boat VM placement: ordered before boat:new, still offered at 0 starts/day, refused past deadline or <= reserve", async () => {
  const { BOAT_RESERVE_H } = await import("./compute-pool/boat.mjs");
  const sandboxes = [
    { id: "bx_warm1", name: "pool-warm-large-a1b2c3", state: "ready", type: "large" },
    { id: "bx_warm2", name: "pool-warm-small-b2c3d4", state: "running", type: "small" },
    { id: "bx_stopped", name: "pool-warm-large-c3d4e5", state: "stopped", type: "large" },
    { id: "bx_legacy", name: "pool-deadbe", state: "ready", type: "large" },
  ];
  const baseSnap = {
    vps: vps(),
    vpsNode,
    fleetNodes: [vpsNode],
    boat: { available: true, billing: boatBilling(), sandboxes },
    colab: colab(),
    gcp: { available: true },
    pc: null,
    now: Date.parse("2026-12-10T12:00:00Z"),
  };

  // Built-in CPU order puts the VPS first; behind it, warm VMs appear ahead of boat:new; stopped and legacy VMs are skipped.
  const r = buildCandidates(parseNeed("cpu"), baseSnap);
  assert.deepEqual(r.candidates.map((c) => c.place), ["vps", "boat:bx_warm1", "boat:bx_warm2", "boat:new", "colab:new", "gcp:new"]);
  const warm1 = r.candidates.find((c) => c.place === "boat:bx_warm1");
  assert.equal(warm1.exclusive, true);
  assert.equal(warm1.warm, true);
  assert.equal(warm1.sandboxId, "bx_warm1");
  assert.equal(warm1.spec.type, "large");
  assert.equal(warm1.why, "warm Boat large VM bx_warm1 (0 starts, $0 extra)");

  // RAM filtering: cpu:8g skips small (4 GB - 1 = 3 GB < 8 GB) and keeps large (16 GB - 1 = 15 GB).
  const big = buildCandidates(parseNeed("cpu:8g"), baseSnap);
  assert.deepEqual(big.candidates.filter((c) => c.place.startsWith("boat")).map((c) => c.place), ["boat:bx_warm1", "boat:new"], "the large warm VM stays ahead of boat:new");

  // CRITICAL: startsLeftToday === 0 / nextStartUsd: 0.03 blocks boat:new, but STILL offers warm Boat VMs!
  const dailyOut = buildCandidates(parseNeed("cpu"), {
    ...baseSnap,
    boat: { available: true, billing: boatBilling({ startsLeftToday: 0, startsLimitDay: 200, nextStartUsd: 0.03, canStart: false, planHoursLeft: 529.4 }), sandboxes },
  });
  assert.deepEqual(dailyOut.candidates.map((c) => c.place), ["vps", "boat:bx_warm1", "boat:bx_warm2", "colab:new", "gcp:new"], "warm VMs are still offered (behind the VPS) when new starts are blocked");
  assert.ok(!dailyOut.candidates.some((c) => c.place === "boat:new"));

  // Minute burst limit also still offers warm Boat VMs.
  const burstOut = buildCandidates(parseNeed("cpu"), {
    ...baseSnap,
    boat: { available: true, billing: boatBilling({ startsLeftMinute: 0, nextStartUsd: 0.03 }), sandboxes },
  });
  assert.deepEqual(burstOut.candidates.filter((c) => c.place.startsWith("boat")).map((c) => c.place), ["boat:bx_warm1", "boat:bx_warm2"], "warm VMs are still offered when the minute burst limit blocks new starts");
  assert.ok(!burstOut.candidates.some((c) => c.place === "boat:new"));

  // Paid period over: BOTH warm Boat VMs and boat:new are refused.
  const expired = buildCandidates(parseNeed("cpu"), { ...baseSnap, now: Date.parse("2030-06-02T00:00:00Z") });
  assert.ok(!expired.candidates.some((c) => c.kind === "boat"));

  // planHoursLeft <= BOAT_RESERVE_H: BOTH warm Boat VMs and boat:new are refused.
  for (const left of [BOAT_RESERVE_H, BOAT_RESERVE_H - 1, 0]) {
    const low = buildCandidates(parseNeed("cpu"), {
      ...baseSnap,
      boat: { available: true, billing: boatBilling({ planHoursLeft: left }), sandboxes },
    });
    assert.ok(!low.candidates.some((c) => c.kind === "boat"), `expected refusal at ${left} h left`);
  }
});

test("two concurrent jobs take two separate places: exclusive: true lease prevents warm Boat VM collisions", () => {
  const sandboxes = [
    { id: "bx_warm1", name: "pool-warm-large-a1b2c3", state: "ready", type: "large" },
    { id: "bx_warm2", name: "pool-warm-large-b2c3d4", state: "ready", type: "large" },
  ];
  const snap = {
    // VPS unreachable, so the warm VMs are the first places under test rather than sitting behind the VPS.
    vps: vps({ reachable: false }),
    vpsNode,
    fleetNodes: [vpsNode],
    boat: { available: true, billing: boatBilling({ startsLeftToday: 0, nextStartUsd: 0.03 }), sandboxes },
    colab: colab(),
    pc: null,
    now: Date.parse("2026-12-10T12:00:00Z"),
  };
  const cands = buildCandidates(parseNeed("cpu"), snap).candidates.map(({ place, exclusive, ramGb, capacityGb, cores, capacityCores, why }) => ({
    place, exclusive, ramGb, capacityGb, cores, capacityCores, why,
  }));
  const held = [];
  const first = choosePlace(held, cands);
  assert.equal(first.chosen.place, "boat:bx_warm1");
  held.push(lease("j1", first.chosen.place, { exclusive: first.chosen.exclusive }));

  const second = choosePlace(held, cands);
  assert.equal(second.chosen.place, "boat:bx_warm2");
  assert.equal(second.skipped[0].place, "boat:bx_warm1");
  assert.equal(second.skipped[0].reason, "held");
  assert.equal(second.skipped[0].holder.id, "j1");
  held.push(lease("j2", second.chosen.place, { exclusive: second.chosen.exclusive }));

  const third = choosePlace(held, cands);
  assert.equal(third.chosen.place, "colab:new", "both warm VMs held and boat:new blocked -> overflows cleanly to the next place");
});

on_bash.gate(test)("warm Boat lifecycle: job 1 keeps VM warm & records lastUsedMs; job 2 reuses it with 0 boat new calls (even at 0 starts/day)", async () => {
  const { runJob, openBoats } = await import("./compute-pool/job.mjs");
  const { BOAT_WARM_TTL_S, parseWarmName, readWarmState } = await import("./compute-pool/boat.mjs");
  const home = mkdtempSync(path.join(os.tmpdir(), "compute-boatwarm-"));
  const warmFile = path.join(home, "boat-warm.json");
  const b = fakeBoat();
  const prevWarm = process.env.BOAT_WARM;
  delete process.env.BOAT_WARM;
  try {
    // Job 1: boots a new warm Boat VM and keeps it alive on clean exit.
    const err1 = [];
    const out1 = [];
    const r1 = await runJob(
      {
        need: parseNeed("cpu"),
        cmdParts: ["echo job-one"],
        outs: [],
        sync: false,
        cwd: os.tmpdir(),
        sink: { out: (l) => out1.push(l), err: (l) => err1.push(l) },
        boat: { run: b.run, transport: fakeSsh(home), warmStateFile: warmFile },
      },
      { vps: { reachable: false }, boat: { available: true, billing: boatBilling(), sandboxes: [] }, colab: { available: false }, gcp: { available: false }, pc: null },
    );
    assert.equal(r1.code, 0);
    assert.equal(r1.place, "boat:bx_test1 (large)");
    assert.ok(out1.some((l) => l.includes("job-one")));
    const made = b.calls.find((c) => c[0] === "new");
    assert.ok(parseWarmName(made[made.indexOf("--name") + 1]), `expected pool-warm-* name, got ${made[made.indexOf("--name") + 1]}`);
    assert.equal(made[made.indexOf("--ttl") + 1], String(BOAT_WARM_TTL_S));
    assert.equal(b.calls.filter((c) => c[0] === "delete").length, 0, "warm VM kept alive");
    assert.equal(b.sandboxes.length, 1);
    assert.equal(openBoats.size, 0);
    assert.ok(err1.some((l) => l.includes("kept Boat VM bx_test1 warm (reused by next job; auto-reaped after 10m idle or 30m TTL)")), err1.join("\n"));
    const state1 = readWarmState(warmFile);
    assert.ok(Number.isFinite(state1.bx_test1?.lastUsedMs), "lastUsedMs recorded in boat-warm.json");

    // Job 2: reuses the warm VM with 0 `boat new` calls, even when startsLeftToday === 0!
    const out2 = [];
    const err2 = [];
    const r2 = await runJob(
      {
        need: parseNeed("cpu"),
        cmdParts: ["echo job-two"],
        outs: [],
        sync: false,
        cwd: os.tmpdir(),
        sink: { out: (l) => out2.push(l), err: (l) => err2.push(l) },
        boat: { run: b.run, transport: fakeSsh(home), warmStateFile: warmFile },
      },
      {
        vps: { reachable: false },
        boat: { available: true, billing: boatBilling({ startsLeftToday: 0, nextStartUsd: 0.03 }), sandboxes: [...b.sandboxes] },
        colab: { available: false },
        gcp: { available: false },
        pc: null,
      },
    );
    assert.equal(r2.code, 0);
    assert.equal(r2.place, "boat:bx_test1 (large)");
    assert.ok(out2.some((l) => l.includes("job-two")));
    assert.equal(b.calls.filter((c) => c[0] === "new").length, 1, "0 new boat creates for job 2");
    assert.equal(b.calls.filter((c) => c[0] === "delete").length, 0, "still kept warm");
    assert.ok(err2.some((l) => l.includes("reusing warm large VM bx_test1 (0 starts)")));
    const state2 = readWarmState(warmFile);
    assert.ok(state2.bx_test1.lastUsedMs >= state1.bx_test1.lastUsedMs);

    // If > BOAT_MAX_WARM (2) warm VMs exist on exit, the finishing job deletes its VM to stay within cap.
    b.sandboxes.push(
      { id: "bx_extra1", name: "pool-warm-large-111111", state: "ready", type: "large" },
      { id: "bx_extra2", name: "pool-warm-large-222222", state: "ready", type: "large" },
      { id: "bx_extra3", name: "pool-warm-large-333333", state: "ready", type: "large" },
      { id: "bx_extra4", name: "pool-warm-large-444444", state: "ready", type: "large" },
    );
    const r3 = await runJob(
      {
        need: parseNeed("cpu"),
        cmdParts: ["echo job-three"],
        outs: [],
        sync: false,
        cwd: os.tmpdir(),
        sink: { out: () => {}, err: () => {} },
        boat: { run: b.run, transport: fakeSsh(home), warmStateFile: warmFile },
      },
      { vps: { reachable: false }, boat: { available: true, billing: boatBilling(), sandboxes: [...b.sandboxes] }, colab: { available: false }, gcp: { available: false }, pc: null },
    );
    assert.equal(r3.code, 0);
    assert.equal(b.calls.filter((c) => c[0] === "delete").length, 1, "deleted over BOAT_MAX_WARM");
    assert.ok(!b.sandboxes.some((s) => s.id === "bx_test1"));
  } finally {
    if (prevWarm === undefined) delete process.env.BOAT_WARM;
    else process.env.BOAT_WARM = prevWarm;
    rmSync(home, { recursive: true, force: true });
  }
});

on_bash.gate(test)("dead warm Boat VM returns exit 69 (degraded) and runWithRetry retries cleanly on the next place", async () => {
  const { EXIT_POOL } = await import("./compute-pool/job.mjs");
  const home = mkdtempSync(path.join(os.tmpdir(), "compute-boatdead-"));
  const warmFile = path.join(home, "boat-warm.json");
  const b = fakeBoat();
  b.sandboxes.push({ id: "bx_dead", name: "pool-warm-large-dead00", state: "ready", type: "large" });
  const [shExe, shFlag, shBody, shArg0] = fakeSsh(home);
  const routedTransport = [shExe, shFlag, `if [ "$1" = "bx_dead" ]; then echo "sandbox not found" >&2; exit 1; fi; ${shBody}`, shArg0];
  const o = parseRunArgs(["--no-sync", "--cwd", home, "--", "echo recovered"]);
  const out = [];
  const err = [];
  let attempts = 0;
  try {
    const res = await runWithRetry(
      o,
      {
        sink: { out: (l) => out.push(l), err: (l) => err.push(l) },
        boat: { run: b.run, warmStateFile: warmFile, transport: routedTransport },
      },
      () => {
        attempts++;
        return {
          vps: { reachable: false },
          boat: { available: true, billing: boatBilling(), sandboxes: [...b.sandboxes] },
          colab: { available: false },
          gcp: { available: false },
          pc: null,
        };
      },
    );
    assert.equal(attempts, 2, "retried once after dead warm VM");
    assert.equal(res.code, 0);
    assert.ok(out.some((l) => l.includes("recovered")));
    assert.equal(b.calls.filter((c) => c[0] === "delete" && c[1] === "bx_dead").length, 1, "dead warm VM was deleted");
    assert.equal(b.calls.filter((c) => c[0] === "new").length, 1, "retry booted a fresh Boat VM");
    assert.ok(err.some((l) => l.includes("degraded: warm Boat VM bx_dead unreachable")));
    assert.equal(EXIT_POOL, 69);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("sweepOrphans reaps idle, stopped, and excess warm Boat VMs while keeping leased and recently used ones", async () => {
  const { BOAT_WARM_IDLE_S, sweepOrphans, touchWarmSandbox, readWarmState } = await import("./compute-pool/boat.mjs");
  const dir = mkdtempSync(path.join(os.tmpdir(), "compute-boatsweep-"));
  const warmFile = path.join(dir, "boat-warm.json");
  const now = Date.parse("2026-12-10T12:00:00Z");
  try {
    const b = fakeBoat();
    b.sandboxes.push(
      { id: "bx_legacy_dead", name: "pool-aaaaaa", state: "ready", type: "large" },
      { id: "bx_legacy_live", name: "pool-bbbbbb", state: "ready", type: "large" },
      { id: "bx_leased_old", name: "pool-warm-large-111111", state: "ready", type: "large" },
      { id: "bx_stopped", name: "pool-warm-large-222222", state: "stopped", type: "large" },
      { id: "bx_idle_state", name: "pool-warm-large-333333", state: "ready", type: "large" },
      { id: "bx_idle_created", name: "pool-warm-large-444444", state: "ready", type: "large", createdAt: new Date(now - (BOAT_WARM_IDLE_S + 60) * 1000).toISOString() },
      { id: "bx_recent_1", name: "pool-warm-large-555555", state: "ready", type: "large" },
      { id: "bx_recent_2", name: "pool-warm-large-666666", state: "ready", type: "large" },
      { id: "bx_recent_3_oldest", name: "pool-warm-large-777777", state: "ready", type: "large" },
      { id: "bx_other", name: "t3-host", state: "ready", type: "large" },
    );
    touchWarmSandbox("bx_leased_old", now - 3600e3, warmFile);
    touchWarmSandbox("bx_idle_state", now - (BOAT_WARM_IDLE_S + 30) * 1000, warmFile);
    touchWarmSandbox("bx_recent_1", now - 60e3, warmFile);
    touchWarmSandbox("bx_recent_2", now - 120e3, warmFile);
    touchWarmSandbox("bx_recent_3_oldest", now - 300e3, warmFile);

    const gone = await sweepOrphans({
      sandboxes: [...b.sandboxes],
      liveJobIds: new Set(["cj-bbbbbb"]),
      livePlaces: new Set(["boat:bx_leased_old"]),
      maxWarm: 2,
      now,
      run: b.run,
      warmStateFile: warmFile,
    });
    assert.deepEqual(gone.sort(), ["bx_idle_created", "bx_idle_state", "bx_legacy_dead", "bx_recent_3_oldest", "bx_stopped"].sort());
    assert.deepEqual(
      b.sandboxes.map((s) => s.id).sort(),
      ["bx_leased_old", "bx_legacy_live", "bx_other", "bx_recent_1", "bx_recent_2"].sort(),
    );
    const stateAfter = readWarmState(warmFile);
    assert.equal(stateAfter.bx_idle_state, undefined, "reaped warm VM removed from boat-warm.json");
    assert.equal(stateAfter.bx_recent_3_oldest, undefined, "excess warm VM removed from boat-warm.json");
    assert.ok(stateAfter.bx_recent_1, "kept warm VM remains in boat-warm.json");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("warm Boat VM in idle state is offered as a candidate and not swept before the idle timeout", async () => {
  const { isWarmSandboxReady, parseBilling, sweepOrphans, touchWarmSandbox } = await import("./compute-pool/boat.mjs");
  const billing = parseBilling({ limits: { canStart: true, nextStartDollars: 0, activeStates: ["provisioned", "cloning", "ready", "idle", "running"], planIncluded: { periodEnd: "2030-06-01T14:30:00.000Z", vmHoursRemaining: 550 }, wallet: { balanceDollars: 5 }, machineTypes: [] } });
  assert.deepEqual(billing.activeStates, ["provisioned", "cloning", "ready", "idle", "running"]);
  assert.equal(isWarmSandboxReady({ state: "idle" }, billing), true, "billing activeStates makes idle reusable");
  assert.equal(isWarmSandboxReady({ state: "idle" }), true, "fallback set includes idle");
  assert.equal(isWarmSandboxReady({ state: "provisioned" }, billing), false, "booting states are not reusable");
  assert.equal(isWarmSandboxReady({ state: "cloning" }, billing), false);

  const idle = { id: "bx_idle", name: "pool-warm-large-a1b2c3", state: "idle", type: "large" };
  const snap = { vps: { reachable: false }, boat: { available: true, billing: { ...boatBilling(), activeStates: billing.activeStates }, sandboxes: [idle] }, colab: { available: false }, gcp: { available: false }, pc: null, now: Date.parse("2026-12-10T12:00:00Z") };
  const { candidates } = buildCandidates(parseNeed("cpu"), snap);
  assert.equal(candidates[0].place, "boat:bx_idle", "idle warm VM offered ahead of boat:new");

  const dir = mkdtempSync(path.join(os.tmpdir(), "compute-boatidle-"));
  const warmFile = path.join(dir, "boat-warm.json");
  try {
    const b = fakeBoat();
    b.sandboxes.push({ ...idle });
    touchWarmSandbox("bx_idle", Date.parse("2026-12-10T11:59:00Z"), warmFile);
    const gone = await sweepOrphans({ sandboxes: [...b.sandboxes], liveJobIds: new Set(), livePlaces: new Set(), now: Date.parse("2026-12-10T12:00:00Z"), run: b.run, warmStateFile: warmFile });
    assert.deepEqual(gone, [], "idle state alone is not dead");
    assert.equal(b.calls.filter((c) => c[0] === "delete").length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("unknown Boat sandbox state is neither offered nor deleted, explicit dead states still swept", async () => {
  const { BOAT_WARM_IDLE_S, sweepOrphans, touchWarmSandbox } = await import("./compute-pool/boat.mjs");
  const now = Date.parse("2026-12-10T12:00:00Z");
  const sandboxes = [
    { id: "bx_frob", name: "pool-warm-large-111111", state: "frobnicating", type: "large" },
    { id: "bx_frob_old", name: "pool-warm-large-222222", state: "frobnicating", type: "large" },
    { id: "bx_stopped", name: "pool-warm-large-333333", state: "stopped", type: "large" },
    { id: "bx_failed", name: "pool-warm-large-444444", state: "failed", type: "large" },
  ];
  const snap = { vps: { reachable: false }, boat: { available: true, billing: boatBilling({ activeStates: ["ready", "idle", "running"] }), sandboxes }, colab: { available: false }, gcp: { available: false }, pc: null, now };
  const places = buildCandidates(parseNeed("cpu"), snap).candidates.map((c) => c.place);
  assert.ok(!places.some((p) => p.includes("bx_frob")), `unknown state not offered: ${places}`);
  assert.ok(!places.some((p) => p.includes("bx_stopped") || p.includes("bx_failed")), `dead states not offered: ${places}`);

  const dir = mkdtempSync(path.join(os.tmpdir(), "compute-boatfrob-"));
  const warmFile = path.join(dir, "boat-warm.json");
  try {
    const b = fakeBoat();
    b.sandboxes.push(...sandboxes.map((s) => ({ ...s })));
    touchWarmSandbox("bx_frob", now - 60e3, warmFile);
    touchWarmSandbox("bx_frob_old", now - (BOAT_WARM_IDLE_S + 60) * 1000, warmFile);
    const gone = await sweepOrphans({ sandboxes: [...b.sandboxes], liveJobIds: new Set(), livePlaces: new Set(), now, run: b.run, warmStateFile: warmFile });
    assert.deepEqual(gone.sort(), ["bx_failed", "bx_frob_old", "bx_stopped"], "explicit dead + idle-timed-out unknown swept; recent unknown kept");
    assert.ok(b.sandboxes.some((s) => s.id === "bx_frob"), "recent unknown-state VM survives");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

on_bash.gate(test)("Boat jobs that start together never keep more warm VMs than the cap, whatever their placement snapshot says", async () => {
  // Replays the bad sequence: three jobs read the same placement snapshot (no warm VM yet), each makes its own VM, and
  // each decides at its close whether to keep it warm. Counted from the snapshot every one saw itself alone and kept.
  const { runJob } = await import("./compute-pool/job.mjs");
  const { boatMaxWarm, isWarmPoolSandbox } = await import("./compute-pool/boat.mjs");
  const home = mkdtempSync(path.join(os.tmpdir(), "compute-boatcap-"));
  const warmFile = path.join(home, "boat-warm.json");
  const billing = boatBilling({ planHoursLeft: 40 });
  const b = fakeBoat(billing);
  assert.equal(boatMaxWarm(billing.planHoursLeft), 2);
  const snap = { vps: { reachable: false }, boat: { available: true, billing, sandboxes: [] }, colab: { available: false }, gcp: { available: false }, pc: null };
  try {
    const runs = await Promise.all(["one", "two", "three"].map((w) =>
      runJob({ need: parseNeed("cpu"), cmdParts: [`echo job-${w}`], outs: [], sync: false, cwd: os.tmpdir(), sink: { out: () => {}, err: () => {} }, boat: { run: b.run, transport: fakeSsh(home), warmStateFile: warmFile } }, snap),
    ));
    assert.deepEqual(runs.map((r) => r.code), [0, 0, 0]);
    assert.equal(b.calls.filter((c) => c[0] === "new").length, 3, "each job made its own VM");
    const warm = b.sandboxes.filter((x) => isWarmPoolSandbox(x));
    assert.ok(warm.length <= 2, `kept ${warm.length} warm VMs: ${warm.map((x) => x.id)}`);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

on_bash.gate(test)("two consecutive Boat jobs reuse an idle warm VM: one new total, zero Boat CLI calls before the second run, one live count at each close", async () => {
  const { runJob } = await import("./compute-pool/job.mjs");
  const home = mkdtempSync(path.join(os.tmpdir(), "compute-boatidlejob-"));
  const warmFile = path.join(home, "boat-warm.json");
  const b = fakeBoat();
  const activeStates = ["provisioned", "cloning", "ready", "idle", "running"];
  try {
    const start1 = b.calls.length;
    const r1 = await runJob(
      { need: parseNeed("cpu"), cmdParts: ["echo job-one"], outs: [], sync: false, cwd: os.tmpdir(), sink: { out: () => {}, err: () => {} }, boat: { run: b.run, transport: fakeSsh(home), warmStateFile: warmFile } },
      { vps: { reachable: false }, boat: { available: true, billing: boatBilling({ activeStates }), sandboxes: [] }, colab: { available: false }, gcp: { available: false }, pc: null },
    );
    assert.equal(r1.code, 0);
    const job1Calls = b.calls.slice(start1).map((c) => c[0]);
    // The keep-warm cap counts live (the placement snapshot misses VMs that jobs started alongside it made).
    assert.deepEqual(job1Calls, ["billing", "new", "list"], "creating job: live billing + new, and a live count before it keeps its VM warm");
    assert.equal(b.sandboxes[0].state, "ready");
    b.sandboxes[0].state = "idle"; // what `boat list` reports for a kept warm VM between jobs

    const start2 = b.calls.length;
    let callsAtRun = null;
    const r2 = await runJob(
      {
        need: parseNeed("cpu"), cmdParts: ["echo job-two"], outs: [], sync: false, cwd: os.tmpdir(),
        sink: { out: (l) => { if (callsAtRun == null && l.includes("job-two")) callsAtRun = b.calls.length - start2; }, err: () => {} },
        boat: { run: b.run, transport: fakeSsh(home), warmStateFile: warmFile },
      },
      { vps: { reachable: false }, boat: { available: true, billing: boatBilling({ activeStates }), sandboxes: [...b.sandboxes], readAtMs: Date.now() }, colab: { available: false }, gcp: { available: false }, pc: null },
    );
    assert.equal(r2.code, 0);
    assert.equal(r2.place, "boat:bx_test1 (large)", "second job reused the idle warm VM");
    assert.equal(callsAtRun, 0, "zero Boat CLI calls before the second job's run");
    assert.deepEqual(b.calls.slice(start2).map((c) => c[0]), ["list"], "the reuse job's only Boat call is the live count once its run is over");
    assert.equal(b.calls.filter((c) => c[0] === "new").length, 1, "exactly one new across both jobs");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("openBoat reuses a fresh placement snapshot but boatGuard still refuses wallet billing from it", async () => {
  const { openBoat } = await import("./compute-pool/boat.mjs");
  // Guard refusal even with a passed-in snapshot: no live billing read needed, still refused.
  const refused = fakeBoat();
  const r1 = await openBoat({
    need: parseNeed("cpu"), id: "cj-aaaaaa", liveJobIds: new Set(), run: refused.run, snapshot: "none",
    boatSnapshot: { billing: boatBilling({ nextStartUsd: 0.05 }), sandboxes: [], readAtMs: Date.now() },
  });
  assert.equal(r1.ok, false);
  assert.match(r1.reason, /wallet/);
  assert.equal(refused.calls.length, 0, "refused from the snapshot billing without any Boat CLI call");

  // Fresh healthy snapshot: billing + list reads skipped, only `new` runs.
  const fresh = fakeBoat();
  const r2 = await openBoat({
    need: parseNeed("cpu"), id: "cj-bbbbbb", liveJobIds: new Set(), run: fresh.run, snapshot: "none",
    boatSnapshot: { billing: boatBilling(), sandboxes: [], readAtMs: Date.now() },
  });
  assert.equal(r2.ok, true);
  assert.deepEqual(fresh.calls.map((c) => c[0]), ["new"]);

  // Stale snapshot: ignored, live billing read (healthy in the fake) so the open succeeds.
  const stale = fakeBoat();
  const r3 = await openBoat({
    need: parseNeed("cpu"), id: "cj-cccccc", liveJobIds: new Set(), run: stale.run, snapshot: "none",
    boatSnapshot: { billing: boatBilling({ nextStartUsd: 0.05 }), sandboxes: [], readAtMs: Date.now() - 60_000 },
  });
  assert.equal(r3.ok, true, "stale snapshot ignored in favour of live billing");
  assert.deepEqual(stale.calls.map((c) => c[0]), ["billing", "list", "new"]);
});

on_bash.gate(test)("BOAT_WARM=0, low plan hours, and abort delete Boat VMs immediately", async () => {
  const { runJob } = await import("./compute-pool/job.mjs");
  const { readWarmState } = await import("./compute-pool/boat.mjs");
  const home = mkdtempSync(path.join(os.tmpdir(), "compute-boatnowarm-"));
  const warmFile = path.join(home, "boat-warm.json");
  const prevWarm = process.env.BOAT_WARM;
  try {
    // 1) BOAT_WARM=0 -> legacy pool-<id>, TTL 7200, deleted immediately.
    process.env.BOAT_WARM = "0";
    const b1 = fakeBoat();
    const r1 = await runJob(
      { need: parseNeed("cpu"), cmdParts: ["echo no-warm"], outs: [], sync: false, cwd: os.tmpdir(), sink: { out: () => {}, err: () => {} }, boat: { run: b1.run, transport: fakeSsh(home), warmStateFile: warmFile } },
      { vps: { reachable: false }, boat: { available: true, billing: boatBilling(), sandboxes: [] }, colab: { available: false }, gcp: { available: false }, pc: null },
    );
    assert.equal(r1.code, 0);
    const made1 = b1.calls.find((c) => c[0] === "new");
    assert.match(made1[made1.indexOf("--name") + 1], /^pool-[0-9a-f]+$/);
    assert.equal(made1[made1.indexOf("--ttl") + 1], "7200");
    assert.equal(b1.sandboxes.length, 0);

    // 2) Low plan hours (<= BOAT_RESERVE_H + 10) -> legacy pool-<id>, deleted immediately.
    delete process.env.BOAT_WARM;
    const lowBilling = boatBilling({ planHoursLeft: 12 });
    const b2 = fakeBoat(lowBilling);
    const r2 = await runJob(
      { need: parseNeed("cpu"), cmdParts: ["echo low-hours"], outs: [], sync: false, cwd: os.tmpdir(), sink: { out: () => {}, err: () => {} }, boat: { run: b2.run, transport: fakeSsh(home), warmStateFile: warmFile } },
      { vps: { reachable: false }, boat: { available: true, billing: lowBilling, sandboxes: [] }, colab: { available: false }, gcp: { available: false }, pc: null },
    );
    assert.equal(r2.code, 0);
    const made2 = b2.calls.find((c) => c[0] === "new");
    assert.match(made2[made2.indexOf("--name") + 1], /^pool-[0-9a-f]+$/);
    assert.equal(b2.sandboxes.length, 0);

    // 3) Abort mid-job on a warm VM -> deleted immediately and forgotten from boat-warm.json.
    const b3 = fakeBoat();
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 1200);
    const r3 = await runJob(
      { need: parseNeed("cpu"), cmdParts: ["sleep 4"], outs: [], sync: false, cwd: os.tmpdir(), signal: ac.signal, sink: { out: () => {}, err: () => {} }, boat: { run: b3.run, transport: fakeSsh(home), warmStateFile: warmFile } },
      { vps: { reachable: false }, boat: { available: true, billing: boatBilling(), sandboxes: [] }, colab: { available: false }, gcp: { available: false }, pc: null },
    );
    assert.equal(r3.code, 130);
    assert.equal(b3.sandboxes.length, 0, "aborted warm VM deleted immediately");
    assert.deepEqual(readWarmState(warmFile), {});
  } finally {
    if (prevWarm === undefined) delete process.env.BOAT_WARM;
    else process.env.BOAT_WARM = prevWarm;
    rmSync(home, { recursive: true, force: true });
  }
});

// ---- compute cost: balances, and the Cloudflare rows-read alarm ----

test("cost lines: VPS flat monthly, Boat's plan hours and expiry", async () => {
  const { costLines, receipt } = await import("./compute-pool/cost.mjs");
  const { FALLBACK_PRICES } = await import("./compute-pool/gcp.mjs");
  const boat = { available: true, ...boatBilling(), sandboxes: [], guard: { ok: true } };
  const L = costLines({ vps: null, colab: null, gcp: null, boat, gcpPrices: FALLBACK_PRICES, rows: [] });
  assert.ok(L.some((l) => l.startsWith("Remote Linux host: $30/mo flat")));
  assert.ok(L.some((l) => /^Boat\.dev: 500\.3 plan h left \(~250 h of large 8 vCPU\/16 GB\), \$0 extra, Ends Jun 1, 2030 \| wallet \$5\.00 never used/.test(l)));
  const refused = costLines({ boat: { ...boat, guard: { ok: false, reason: "plan hours exhausted" } }, gcpPrices: FALLBACK_PRICES, rows: [] });
  assert.ok(refused.some((l) => l.includes("REFUSING: plan hours exhausted")));
  assert.equal(receipt({ place: "boat:bx_1 (small)", tier: "small", billedMs: 3.6e6, rate: 0.5 }).planH, 0.5);
});

test("Cloudflare: the cycle runs from the 20th; past 25 B rows read is a loud WARNING with $ so far, $/day and the cycle's projection", async () => {
  const { cloudflareCycle, cloudflareLines, rowsBill, sumRows, withBills } = await import("./compute-pool/cost.mjs");
  assert.deepEqual(cloudflareCycle(Date.parse("2026-12-08T04:00:00Z")), { start: "2026-11-20", end: "2026-12-20", days: 30 });
  assert.deepEqual(cloudflareCycle(Date.parse("2026-12-20T00:00:00Z")), { start: "2026-12-20", end: "2027-01-20", days: 31 });
  const now = Date.parse("2026-12-08T04:00:00Z");
  const cycle = cloudflareCycle(now);
  const dos = sumRows([
    { dimensions: { date: "2026-12-06" }, sum: { rowsRead: 170e9 } },
    { dimensions: { date: "2026-12-07" }, sum: { rowsRead: 23e9 } },
  ]);
  const bill = rowsBill(dos, { now, cycle });
  assert.equal(bill.usdSoFar, 168);
  assert.equal(bill.usdPerDay, 23);
  assert.ok(Math.abs(bill.usdProjected - (168 + 23 * 11.833)) < 0.1);
  const cf = { available: true, cycle, dos, d1: sumRows([{ dimensions: { date: "2026-12-07" }, sum: { rowsRead: 0.01e9 } }]), readAt: new Date(now).toISOString() };
  const L = cloudflareLines(cf, { now });
  assert.match(L[0], /^WARNING Cloudflare Durable Objects: 193\.00 B rows read of 25 B included .*~\$168\.00 over so far, burning ~\$23\.00\/day/);
  assert.match(L[1], /^Cloudflare D1: 0\.01 B rows read .*\$0 over$/);
  // Prior spike already fixed (<= $0.25/day now) drops the urgent WARNING so agents stop nagging about old cycles.
  const fixedSpike = cloudflareLines({
    ...cf,
    dos: sumRows([
      { dimensions: { date: "2026-12-01" }, sum: { rowsRead: 193e9 } },
      { dimensions: { date: "2026-12-07" }, sum: { rowsRead: 0.04e9 } },
    ]),
  }, { now });
  assert.match(fixedSpike[0], /^Cloudflare Durable Objects \(prior spike fixed, ~\$0\.04\/day now\):/);
  assert.ok(!fixedSpike[0].startsWith("WARNING"));
  // Under the allowance but on pace to pass it before the cycle ends still warns.
  const pace = cloudflareLines({ ...cf, dos: sumRows([{ dimensions: { date: "2026-12-07" }, sum: { rowsRead: 5e9 } }]) }, { now });
  assert.match(pace[0], /^WARNING .*on pace to pass 25 B before 2026-12-20/);
  assert.match(cloudflareLines({ available: false, error: "no wrangler login" })[0], /unavailable \(no wrangler login\)/);
  // `compute cost --json` carries each bill, so ops-patrol reads it instead of re-deriving pricing; a cached read bills as of its read.
  const billed = withBills(cf, { now });
  assert.equal(billed.dos.bill.usdSoFar, 168);
  assert.equal(billed.d1.bill.usdSoFar, 0);
  assert.equal(withBills({ ...cf, cached: true }, { now: now + 864e5 }).dos.bill.usdPerDay, 23);
  assert.deepEqual(withBills({ available: false, error: "x" }), { available: false, error: "x" });
});

test("Cloudflare probe: wrangler's live token reads GraphQL and caches; --fast with an expired token shows the cache", async () => {
  const { probeCloudflare, parseWranglerToml } = await import("./compute-pool/cost.mjs");
  const dir = mkdtempSync(path.join(os.tmpdir(), "compute-cf-"));
  const now = Date.parse("2026-12-08T04:00:00Z");
  const toml = path.join(dir, "default.toml");
  const cacheFile = path.join(dir, "cloudflare.json");
  writeFileSync(toml, `oauth_token = "tok123"\nexpiration_time = "2026-12-08T05:00:00.000Z"\nrefresh_token = "r"\n`);
  assert.equal(parseWranglerToml(readFileSync(toml, "utf8"), now).expired, false);
  const seen = [];
  const fetchImpl = async (url, init = {}) => {
    seen.push([url, init.headers?.Authorization]);
    if (url.endsWith("/accounts")) return { json: async () => ({ result: [{ id: "acc1" }] }) };
    const body = JSON.parse(init.body);
    assert.deepEqual(body.variables, { a: "acc1", s: "2026-11-20", e: "2026-12-08" });
    return { json: async () => ({ data: { viewer: { accounts: [{ dos: [{ dimensions: { date: "2026-12-07" }, sum: { rowsRead: 30e9 } }], d1: [] }] } } }) };
  };
  try {
    const live = await probeCloudflare({ now, fetchImpl, cacheFile, configFile: toml, refresh: () => null });
    assert.equal(live.available, true);
    assert.equal(live.dos.rows, 30e9);
    assert.ok(seen.every(([, auth]) => auth === "Bearer tok123"));
    writeFileSync(toml, `oauth_token = "tok123"\nexpiration_time = "2026-12-08T03:00:00.000Z"\n`);
    const cached = await probeCloudflare({ fast: true, now, fetchImpl: () => assert.fail("no network on --fast with an expired token"), cacheFile, configFile: toml });
    assert.equal(cached.cached, true);
    assert.equal(cached.dos.rows, 30e9);
    assert.match(cached.note, /expired/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---- fleet machines: the owner's temperature and CPU caps, one-session mode, uninstall ----

test("fleet sliders: GPU temperature clamps to 55..85 C (default 75), CPU cap to 0..100% (default 50; 0% = Gaming / Off, no CPU jobs), old nodes get defaults", async () => {
  const { checkNodeAllowance, clampLimits, defaultLimits, effectiveCpuPct } = await import("../compute-fleet/shared/types.ts");
  const hw = { hostname: "gf-pc", platform: "win32", arch: "x64", cores: 16, ramTotalGb: 32, diskTotalGb: 500, gpuName: "RTX 4070", vramTotalGb: 12 };
  const d = defaultLimits(hw);
  assert.equal(d.maxGpuTempC, 75);
  assert.equal(d.maxCpuPct, 50);
  assert.equal(clampLimits({ maxGpuTempC: 120 }, hw, d).maxGpuTempC, 85);
  assert.equal(clampLimits({ maxGpuTempC: 10 }, hw, d).maxGpuTempC, 55);
  assert.equal(clampLimits({ maxCpuPct: 0 }, hw, d).maxCpuPct, 0, "Rune's Gaming / Off 0% round-trips, not bumped to 5%");
  assert.equal(clampLimits({ maxCpuPct: -5 }, hw, d).maxCpuPct, 0);
  assert.match(checkNodeAllowance({ online: true, hardware: hw, limits: { ...d, maxCpuPct: 0 }, telemetry: null }, { kind: "cpu" }).reason, /CPU slider is at 0%/);
  assert.equal(clampLimits({ maxCpuPct: 300 }, hw, d).maxCpuPct, 100);
  const { maxGpuTempC, maxCpuPct, ...old } = d;
  const upgraded = clampLimits({}, hw, old);
  assert.deepEqual([upgraded.maxGpuTempC, upgraded.maxCpuPct], [75, 50]);
  // The stricter of the cores slider and the CPU % slider wins.
  assert.equal(effectiveCpuPct({ maxCores: 8, maxCpuPct: 25 }, 16), 25);
  assert.equal(effectiveCpuPct({ maxCores: 2, maxCpuPct: 50 }, 16), 13);
  const node = { online: true, hardware: hw, limits: { ...d, gpuMode: "always" }, telemetry: { diskFreeGb: 200, workspaceUsedGb: 0, gpuUtilPct: 0, gpuTempC: 76, activeGame: null } };
  assert.match(checkNodeAllowance(node, { kind: "gpu" }).reason, /76 °C, at or over the owner's 75 °C limit/);
  assert.equal(checkNodeAllowance({ ...node, telemetry: { ...node.telemetry, gpuTempC: 70 } }, { kind: "gpu" }).allowed, true);
  assert.equal(checkNodeAllowance(node, { kind: "cpu" }).allowed, true, "heat only blocks GPU work");
});

test("the fleet worker stops a GPU job the moment the card passes the owner's limit (exit 75), and refuses one while it is hot", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "compute-worker-hot-"));
  process.env.COMPUTE_WORKER_DIR ??= dir;
  process.env.COMPUTE_TEMP_POLL_MS = "100";
  const w = await import("../compute-fleet/worker-agent/compute-worker.mjs");
  assert.equal(w.effectiveCpuPct({ maxCores: 4, maxCpuPct: 30 }, 8), 30);
  assert.equal(w.overTemp({ maxGpuTempC: 70 }, 69), null);
  assert.match(w.overTemp({ maxGpuTempC: 70 }, 70), /70 C, at or over the owner's 70 C limit/);
  assert.match(w.overTemp({}, 80), /75 C limit/, "default 75 C when the hub sent no limit");
  const lim = { enabled: true, maxCores: 2, maxRamGb: 2, maxDiskGb: 5, minFreeDiskGb: 0, gpuMode: "always", maxVramGb: 4, maxGpuTempC: 70, maxCpuPct: 50 };
  const runOnce = (probe) => {
    w.setLimits(lim);
    w.setGpuProbe(probe);
    const msgs = [];
    return new Promise((resolve) => {
      const ws = { readyState: WebSocket.OPEN, send: (s) => { const m = JSON.parse(s); msgs.push(m); if (m.type === "job_exit") resolve(msgs); } };
      w.runWorkerJob({ jobId: `job-hot-${msgs.length}${Math.random().toString(16).slice(2, 6)}`, kind: "gpu", cmd: process.platform === "win32" ? "ping -n 21 127.0.0.1 >nul" : "sleep 20" }, ws, null);
    });
  };
  try {
    let reads = 0;
    const heating = async () => ({ name: "RTX", utilPct: 0, vramUsedGb: 0, vramTotalGb: 12, tempC: ++reads > 1 ? 82 : 50 });
    const t0 = performance.now();
    const hot = await runOnce(heating);
    assert.equal(hot.at(-1).code, 75);
    assert.ok(hot.some((m) => m.type === "job_chunk" && /stopped: GPU at 82 C, at or over the owner's 70 C limit/.test(m.data)));
    assert.ok(performance.now() - t0 < 15000, "stopped long before the 20 s command would end");
    const refused = await runOnce(async () => ({ name: "RTX", utilPct: 0, vramUsedGb: 0, vramTotalGb: 12, tempC: 71 }));
    assert.equal(refused.at(-1).code, 125);
    assert.match(refused.find((m) => m.type === "job_error").message, /Refused by node limits: GPU at 71 C/);
  } finally {
    w.setGpuProbe(null);
    w.setLimits(null);
    delete process.env.COMPUTE_TEMP_POLL_MS;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("install and uninstall scripts: no system-wide installs, one-session mode, and uninstall checks nothing is left", async () => {
  const { renderInstallPs1, renderInstallSh, renderUninstallPs1, renderUninstallSh } = await import("../compute-fleet/worker/installers.ts");
  const hub = "https://compute-fleet.example.workers.dev";
  const ps = renderInstallPs1(hub);
  assert.ok(!/winget/i.test(ps), "Node comes as a portable copy inside the worker folder, never through winget");
  assert.ok(!/Register-ScheduledTask|CurrentVersion\\\\Run/.test(ps), "the installer registers nothing to start with Windows");
  assert.match(ps, /COMPUTE_EPHEMERAL -eq '1'/);
  assert.match(ps, /compute-worker-eph-/);
  assert.match(ps, /finally \{[\s\S]*Remove-Item -Recurse -Force \$dir/);
  const un = renderUninstallPs1(hub);
  for (const step of [/Method Delete/, /taskkill/, /Unregister-ScheduledTask/, /Remove-ItemProperty/, /Remove-Item -LiteralPath \$d -Recurse -Force/, /HistorySavePath/, /no process, no startup entry, no folder left/])
    assert.match(un, step);
  assert.ok(!/^\s*exit\b/m.test(un), "no exit: under irm | iex it would close the owner's window");
  assert.match(renderInstallSh(hub), /--ephemeral/);
  assert.match(renderUninstallSh(hub), /pkill -f 'compute-worker\\.mjs'[\s\S]*rm -rf "\$d"[\s\S]*NOT fully removed/);
});

test("every script route the hub Worker serves is in runWorkerFirst, or the dashboard's index.html answers instead", () => {
  const root = path.join(import.meta.dirname, "..", "compute-fleet");
  const worker = readFileSync(path.join(root, "worker", "index.ts"), "utf8");
  const entry = worker.slice(worker.indexOf("export default"));
  const routes = [...entry.matchAll(/url\.pathname === "([^"]+)"/g)].map((m) => m[1]);
  const first = JSON.parse(/runWorkerFirst: (\[[^\]]*\])/.exec(readFileSync(path.join(root, "alchemy.run.ts"), "utf8"))[1]);
  assert.ok(routes.includes("/uninstall.ps1"));
  const covered = (r) => first.some((p) => (p.endsWith("/*") ? r.startsWith(p.slice(0, -1)) : p === r));
  assert.deepEqual(routes.filter((r) => !covered(r)), [], "add these to runWorkerFirst in compute-fleet/alchemy.run.ts");
});

on_os_windows.gate(test)("uninstall.ps1 run for real: deletes the worker's folders and nothing else, even when Windows can't name the Startup folder", async () => {
  const { renderUninstallPs1 } = await import("../compute-fleet/worker/installers.ts");
  const box = mkdtempSync(path.join(os.tmpdir(), "compute-uninstall-"));
  const home = path.join(box, "home");
  const tmp = path.join(box, "tmp");
  const cwd = path.join(box, "cwd");
  for (const d of [path.join(home, ".compute-worker", "node"), path.join(tmp, "compute-worker-eph-ab12"), path.join(cwd, "compute-fleet"), path.join(tmp, "keep-me")]) mkdirSync(d, { recursive: true });
  writeFileSync(path.join(home, ".compute-worker", "compute-worker.mjs"), "// worker");
  writeFileSync(path.join(cwd, "compute-fleet", "precious.txt"), "not the worker's");
  const script = path.join(box, "u.ps1");
  writeFileSync(script, renderUninstallPs1("https://hub.invalid"));
  try {
    // USERPROFILE pointed elsewhere makes [Environment]::GetFolderPath('Startup') return "" (what broke the first version).
    const out = execFileSync("powershell", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", script], { cwd, env: { ...process.env, USERPROFILE: home, TEMP: tmp, TMP: tmp }, encoding: "utf8" });
    assert.match(out, /no process, no startup entry, no folder left/);
    assert.ok(!existsSync(path.join(home, ".compute-worker")));
    assert.ok(!existsSync(path.join(tmp, "compute-worker-eph-ab12")));
    assert.equal(readFileSync(path.join(cwd, "compute-fleet", "precious.txt"), "utf8"), "not the worker's", "a compute-* folder in the current directory is never touched");
    assert.ok(existsSync(path.join(tmp, "keep-me")));
  } finally {
    rmSync(box, { recursive: true, force: true });
  }
});

test("a CPU job on the owner's idle PC stops the moment he starts a game (exit 75), so the game gets the machine", async () => {
  const { runJob, EXIT_YIELD } = await import("./compute-pool/job.mjs");
  let probes = 0;
  const t0 = performance.now();
  const r = await runJob(
    {
      need: parseNeed("cpu"),
      cmdParts: process.platform === "win32" ? ["ping", "-n", "61", "127.0.0.1"] : ["sleep", "60"],
      outs: [],
      sync: false,
      cwd: os.tmpdir(),
      sink: { out: () => {}, err: () => {} },
      yieldPollMs: 50,
      probePc: async () => (++probes >= 2 ? { activeGames: [{ name: "Marathon" }], gpu: { tempC: 90 } } : { activeGames: [], gpu: { tempC: 90 } }),
    },
    { pc: pc({ cores: 24, cpuPct: 5 }), vps: { reachable: false }, colab: { available: false }, gcp: { available: false } },
  );
  assert.equal(r.place, "pc");
  assert.equal(r.code, EXIT_YIELD);
  assert.ok(probes >= 2, "a hot GPU alone did not stop a CPU job; the game did");
  assert.ok(performance.now() - t0 < 20000);
});

test("a VPS install from a checkout that lacks the box's commit is refused (no silent rollback)", async () => {
  const { installVerdict } = await import("./compute-pool/vps.mjs");
  const a = "a".repeat(40), b = "b".repeat(40);
  assert.equal(installVerdict({ installed: null, head: a }).ok, true, "first install");
  assert.equal(installVerdict({ installed: a, head: a }).ok, true, "same commit");
  assert.equal(installVerdict({ installed: a, head: b, known: true, isAncestor: true }).ok, true, "newer checkout");
  assert.match(installVerdict({ installed: a, head: b, known: true, isAncestor: false }).why, /roll back/);
  assert.match(installVerdict({ installed: a, head: b, known: false }).why, /doesn't have/);
  assert.equal(installVerdict({ installed: a, head: b, known: true, isAncestor: false, force: true }).ok, true, "--force-older");
});

test("the VPS install carries disk hygiene and every local import its files need", async () => {
  const { vpsFiles } = await import("./compute-pool/vps.mjs");
  const tools = import.meta.dirname;
  const files = vpsFiles();
  const bundle = new Set(files);
  // `compute disk` on the VPS runs bun on compute-pool/disk-hygiene.ts, which imports ../cli-kit/run.ts.
  assert.ok(bundle.has("compute-pool/disk-hygiene.ts"), "compute disk needs compute-pool/disk-hygiene.ts on the VPS");
  assert.ok(bundle.has("compute-pool/vps-guard.mjs"), "compute vps-guard needs its implementation on the VPS");
  assert.ok(bundle.has("compute-pool/state-dir.mjs"), "VPS bundle needs compute-pool/state-dir.mjs");
  assert.ok(bundle.has("cli-kit/run.ts"), "disk-hygiene.ts imports ../cli-kit/run.ts");
  const missing = [];
  for (const rel of files) {
    assert.ok(existsSync(path.join(tools, rel)), `${rel} is listed but does not exist`);
    const src = readFileSync(path.join(tools, rel), "utf8");
    for (const m of src.matchAll(/(?:\bfrom\s*|\bimport\s*\(\s*|^\s*import\s+)["'](\.{1,2}\/[^"']+)["']/gm)) {
      const dep = path.posix.normalize(path.posix.join(path.posix.dirname(rel), m[1]));
      if (!bundle.has(dep)) missing.push(`${rel} -> ${m[1]}`);
    }
    // Also catch sibling JSON data files read next to bundled modules (e.g. facts-seed.json, server-catalog-seed.json).
    for (const m of src.matchAll(/["']([^"'\s/\\]+-seed\.json)["']/g)) {
      const dep = path.posix.normalize(path.posix.join(path.posix.dirname(rel), m[1]));
      if (existsSync(path.join(tools, dep)) && !bundle.has(dep)) missing.push(`${rel} -> ${m[1]}`);
    }
  }
  assert.deepEqual(missing, [], "every relative import and seed data file of a bundled file must be bundled too");
});

test("pc-sandbox is skipped by the pool router (T3 sandbox, never a remote pool worker)", () => {
  const { candidates, notes } = buildCandidates(parseNeed("cpu"), {
    vps: { reachable: false },
    colab: { available: false },
    gcp: { available: false },
    boat: { available: false },
    sync: true,
    fleetNodes: [
      { id: "pc-sandbox", label: "Owner's PC (Sandbox)", online: true, caps: [], limits: { enabled: true, maxRamGb: 24 }, telemetry: { ramFreeGb: 20 } },
    ],
  });
  assert.deepEqual(candidates, []);
  assert.ok(!notes.some((n) => n.includes("Owner's PC (Sandbox)")), `unexpected sandbox note: ${notes.join("; ")}`);
});


// ---- routing priority: the owner's CPU / GPU order and the Give app's live sliders (place.mjs applyRouting) ----

const friendHw = { hostname: "friend-pc", platform: "win32", arch: "x64", cores: 16, ramTotalGb: 32, diskTotalGb: 500, gpuName: "RTX 4080", vramTotalGb: 16 };
const friend = (limits = {}, telemetry = {}, extra = {}) => ({
  id: "friend-pc-1a2b",
  label: "Friend PC",
  online: true,
  caps: ["workspace", "outs"],
  hardware: friendHw,
  limits: { enabled: true, maxCores: 12, maxRamGb: 24, maxRamPct: 75, maxCpuPct: 90, maxGpuPct: 100, gpuMode: "always", maxVramGb: 16, maxGpuTempC: 80, autoPauseOnGame: true, profile: "away", ...limits },
  telemetry: { cpuPct: 4, ramFreeGb: 26, diskFreeGb: 300, workspaceUsedGb: 0, gpuUtilPct: 0, vramUsedGb: 0.4, gpuTempC: 41, activeGame: null, activeJobs: [], ...telemetry },
  ...extra,
});
const gcpOn = { available: true };
const gpuSnap = (n, routing) => ({ fleetNodes: [n], vpsNode: null, colab: colab(), gcp: gcpOn, pc: null, routing });
const places = (r) => r.candidates.map((c) => c.place);

test("routing keys: one per place class, fleet keeps its node id; unranked places follow the ranked ones, a last-ranked PC stays last", () => {
  assert.deepEqual(["vps", "fleet:a", "boat:new", "colab:pool-1", "colab:new", "gcp:new", "pc", "pc:gpu"].map(routingKeyOf), ["vps", "fleet:a", "boat", "colab", "colab", "gcp", "pc", "pc"]);
  const defaults = ["vps", "fleet:a", "fleet:b", "boat", "colab", "gcp", "pc"];
  assert.deepEqual(mergeRoutingOrder(defaults, []), defaults);
  assert.deepEqual(mergeRoutingOrder(defaults, ["boat", "vps"]), ["boat", "vps", "fleet:a", "fleet:b", "colab", "gcp", "pc"]);
  assert.deepEqual(mergeRoutingOrder(defaults, ["fleet:gone", "gcp", "gcp"]), ["gcp", "vps", "fleet:a", "fleet:b", "boat", "colab", "pc"]);
  // A machine that joined after the owner saved his order lands above his PC, not below it.
  assert.deepEqual(mergeRoutingOrder(defaults, ["gcp", "vps", "boat", "colab", "pc"]), ["gcp", "vps", "boat", "colab", "fleet:a", "fleet:b", "pc"]);
  assert.deepEqual(mergeRoutingOrder(defaults, ["pc", "vps"]), ["pc", "vps", "fleet:a", "fleet:b", "boat", "colab", "gcp"]);
});

test("the shared TypeScript merge and place.mjs's copy agree (dashboard shows the order the router uses)", async () => {
  const shared = await import("../compute-fleet/shared/types.ts");
  const defaults = shared.defaultRoutingKeys("cpu", ["fleet:a", "fleet:b"]);
  for (const order of [[], ["pc"], ["fleet:b", "boat"], ["gcp", "fleet:a", "nope"], ["colab", "vps", "pc", "gcp"]]) {
    assert.deepEqual(shared.mergeRoutingOrder(defaults, order), mergeRoutingOrder(defaults, order), JSON.stringify(order));
  }
});

test("GPU: a friend's PC with its GPU slider up joins the pool; ranked #1 it goes ahead of Colab and GCP", () => {
  const def = buildCandidates(parseNeed("gpu"), gpuSnap(friend()));
  assert.deepEqual(places(def), ["colab:new", "fleet:friend-pc-1a2b", "gcp:new"], "built-in GPU order: Colab, fleet, GCP");
  const fc = def.candidates.find((c) => c.place === "fleet:friend-pc-1a2b");
  assert.equal(fc.exclusive, true);
  assert.equal(fc.gpu, true);
  assert.match(fc.why, /RTX 4080, 16\.0 GB VRAM allowed/);
  const first = buildCandidates(parseNeed("gpu"), gpuSnap(friend(), { cpuOrder: [], gpuOrder: ["fleet:friend-pc-1a2b"], disabled: [] }));
  assert.deepEqual(places(first), ["fleet:friend-pc-1a2b", "colab:new", "gcp:new"]);
});

test("GPU: Gaming / Off, GPU slider 0%, too hot, or a game up skips the friend's PC with a clear reason and falls to #2", () => {
  const routing = { cpuOrder: [], gpuOrder: ["fleet:friend-pc-1a2b", "gcp", "colab"], disabled: [] };
  const cases = [
    [friend({ enabled: false, profile: "gaming", maxCpuPct: 0, maxGpuPct: 0 }), /fleet Friend PC: paused \(Gaming \/ Off\)/],
    [friend({ maxGpuPct: 0 }), /fleet Friend PC: GPU slider at 0%/],
    [friend({ gpuMode: "off" }), /fleet Friend PC: GPU slider at 0%/],
    [friend({ maxGpuTempC: 70 }, { gpuTempC: 70 }), /fleet Friend PC: GPU at 70 °C, at or over its 70 °C limit/],
    [friend({}, { activeGame: "Marathon" }), /fleet Friend PC: auto-paused \(Marathon\)/],
    [friend({ maxGpuPct: 25 }), null], // 4 GB VRAM allowed: enough for a plain gpu need
  ];
  for (const [n, why] of cases) {
    const r = buildCandidates(parseNeed("gpu"), gpuSnap(n, routing));
    if (!why) {
      assert.equal(places(r)[0], "fleet:friend-pc-1a2b");
      continue;
    }
    assert.deepEqual(places(r), ["gcp:new", "colab:new"], String(why));
    assert.ok(r.notes.some((x) => why.test(x)), `${why} in ${r.notes.join(" | ")}`);
  }
  const small = buildCandidates(parseNeed("gpu:8g"), gpuSnap(friend({ maxGpuPct: 25 }), routing));
  assert.ok(small.notes.some((x) => /GPU slider allows 4\.0 GB VRAM < 8 GB/.test(x)));
  const offline = buildCandidates(parseNeed("gpu"), gpuSnap(friend({}, {}, { online: false }), routing));
  assert.ok(offline.notes.includes("fleet Friend PC: offline"));
  // A game the owner chose not to pause for does not block it.
  assert.equal(places(buildCandidates(parseNeed("gpu"), gpuSnap(friend({ autoPauseOnGame: false }, { activeGame: "Marathon" }), routing)))[0], "fleet:friend-pc-1a2b");
});

test("CPU: the friend's CPU 0%, a game, or a RAM % slider below the need is skipped; the owner's CPU order and disabled list reorder places", () => {
  const snap = (n, routing, vpsExtra = { load1: 0.5 }) => ({ vps: vps(vpsExtra), vpsNode, fleetNodes: [vpsNode, n], boat: { available: true, billing: boatBilling() }, colab: colab(), pc: pc({ cores: 24, cpuPct: 5 }), now: Date.parse("2026-12-08T04:00:00Z"), routing });
  assert.deepEqual(places(buildCandidates(parseNeed("cpu"), snap(friend()))), ["vps", "boat:new", "fleet:friend-pc-1a2b", "colab:new", "pc"], "built-in CPU order: VPS, Boat, fleet, Colab, idle PC");
  assert.deepEqual(places(buildCandidates(parseNeed("cpu"), snap(friend(), { cpuOrder: ["fleet:friend-pc-1a2b", "vps"], gpuOrder: [], disabled: [] }))), ["fleet:friend-pc-1a2b", "vps", "boat:new", "colab:new", "pc"]);
  assert.deepEqual(places(buildCandidates(parseNeed("cpu"), snap(friend(), { cpuOrder: ["boat", "vps"], gpuOrder: [], disabled: [] }))), ["boat:new", "vps", "fleet:friend-pc-1a2b", "colab:new", "pc"]);
  // When the VPS is materially busier than an adjacent idle fleet node (44% vs 4%), load-balancing puts the cooler fleet node first.
  assert.deepEqual(places(buildCandidates(parseNeed("cpu"), snap(friend(), { cpuOrder: ["boat", "vps"], gpuOrder: [], disabled: [] }, {}))), ["boat:new", "fleet:friend-pc-1a2b", "vps", "colab:new", "pc"]);
  const off = buildCandidates(parseNeed("cpu"), snap(friend(), { cpuOrder: [], gpuOrder: [], disabled: ["boat", "pc"] }));
  assert.deepEqual(places(off), ["vps", "fleet:friend-pc-1a2b", "colab:new"]);
  assert.ok(off.notes.includes("boat:new: disabled in Compute routing priority"));
  assert.ok(off.notes.includes("pc: disabled in Compute routing priority"));
  const zero = buildCandidates(parseNeed("cpu"), snap(friend({ maxCpuPct: 0 })));
  assert.ok(!places(zero).includes("fleet:friend-pc-1a2b"));
  assert.ok(zero.notes.includes("fleet Friend PC: CPU slider at 0%"));
  const game = buildCandidates(parseNeed("cpu"), snap(friend({}, { activeGame: "Marathon" })));
  assert.ok(game.notes.includes("fleet Friend PC: auto-paused (Marathon)"));
  // 32 GB * 25% = 8 GB allowed by the RAM % slider, under a 12 GB need even with 26 GB free and a 24 GB RAM slider.
  const ram = buildCandidates(parseNeed("cpu:12g"), snap(friend({ maxRamPct: 25 })));
  assert.ok(ram.notes.includes("fleet Friend PC: RAM slider allows 8 GB < 12 GB"), ram.notes.join(" | "));
  assert.equal(buildCandidates(parseNeed("cpu:6g"), snap(friend({ maxRamPct: 25 }))).candidates.find((c) => c.place === "fleet:friend-pc-1a2b").capacityGb, 8);
});

test("--here and --need local ignore the routing priority (even a disabled PC)", () => {
  const routing = { cpuOrder: ["gcp"], gpuOrder: ["gcp"], disabled: ["pc", "vps"] };
  assert.deepEqual(places(buildCandidates(parseNeed("cpu"), { pc: pc(), here: true, routing })), ["pc"]);
  assert.deepEqual(places(buildCandidates(parseNeed("local"), { pc: pc(), routing })), ["pc"]);
  assert.deepEqual(places(buildCandidates(parseNeed("rtx3070"), { pc: pc(), routing })), ["pc:gpu"]);
});

test("compute priority: set / move / off / on / reset write full orders; bad keys and positions are refused", async () => {
  const { priorityEdit, priorityLines, routingKeys } = await import("./compute.mjs");
  const nodes = [vpsNode, friend(), { ...friend(), id: "pc-sandbox", label: "PC sandbox" }];
  assert.deepEqual(routingKeys("cpu", nodes), ["vps", "boat", "fleet:friend-pc-1a2b", "colab", "pc", "gcp"]);
  assert.deepEqual(routingKeys("gpu", nodes), ["colab", "fleet:friend-pc-1a2b", "gcp", "pc"]);
  const empty = { cpuOrder: [], gpuOrder: [], disabled: [] };
  assert.deepEqual(priorityEdit([], empty, nodes), { show: true });
  assert.deepEqual(priorityEdit(["set", "cpu", "boat", "vps"], empty, nodes).cpuOrder, ["boat", "vps", "fleet:friend-pc-1a2b", "colab", "pc", "gcp"]);
  const moved = priorityEdit(["move", "gpu", "fleet:friend-pc-1a2b", "1"], empty, nodes);
  assert.deepEqual(moved.gpuOrder, ["fleet:friend-pc-1a2b", "colab", "gcp", "pc"]);
  assert.deepEqual(moved.cpuOrder, []);
  assert.deepEqual(priorityEdit(["off", "boat", "pc"], empty, nodes).disabled, ["boat", "pc"]);
  assert.deepEqual(priorityEdit(["on", "pc"], { ...empty, disabled: ["boat", "pc"] }, nodes).disabled, ["boat"]);
  assert.deepEqual(priorityEdit(["reset"], { cpuOrder: ["pc"], gpuOrder: ["gcp"], disabled: ["vps"] }, nodes), empty);
  assert.throws(() => priorityEdit(["set", "cpu", "fleet:pc-sandbox"], empty, nodes), /is not a place/);
  assert.throws(() => priorityEdit(["move", "gpu", "vps", "1"], empty, nodes), /is not a place/);
  assert.throws(() => priorityEdit(["move", "cpu", "vps", "9"], empty, nodes), /position must be 1\.\.6/);
  assert.throws(() => priorityEdit(["set", "ram", "vps"], empty, nodes), /say cpu or gpu/);
  const lines = priorityLines({ ...moved, disabled: ["boat"] }, nodes);
  assert.equal(lines[0], "CPU priority (built-in order):");
  assert.ok(lines.some((l) => /#2 +boat +Boat\.dev  OFF/.test(l)), lines.join("\n"));
  assert.ok(lines.some((l) => /#1 +fleet:friend-pc-1a2b +Friend PC$/.test(l)));
});

// ── compute catalog (tools/compute-pool/catalog.mjs) ─────────────────────────
const offerRow = (id, p = {}) => ({
  id, provider: "Host", plan: id, kind: "bare-metal", region: "us-central", city: "Chicago, IL", pingMs: 12, cpu: "AMD Ryzen 7 7700", cores: 8, threads: 16,
  boostGhz: 5.3, ramGb: 64, storage: "2x 1 TB NVMe", nvme: true, bandwidth: "1 Gbps", monthlyUsd: 80, setupUsd: 0, stock: "in-stock",
  url: "https://example.com/", notes: "", tags: [], checkedAt: "2026-12-09", ...p,
});
const catalogFixture = [
  offerRow("vps", { provider: "Example", plan: "VPS 12", kind: "shared-vps", pingMs: 131, cores: 12, threads: 12, boostGhz: null, ramGb: 48, monthlyUsd: 30, stock: "current", isCurrent: true }),
  offerRow("near", { pingMs: 22, monthlyUsd: 44, setupUsd: 30 }),
  offerRow("hdd", { provider: "OVH", pingMs: 28, nvme: false, storage: "2x 2 TB HDD", monthlyUsd: 35, stock: "hdd-only", boostGhz: 4.5 }),
  offerRow("ded", { kind: "dedicated-vcpu", pingMs: 60, monthlyUsd: 55, stock: "out-of-stock", ramGb: 32, boostGhz: 3.7 }),
  offerRow("far", { pingMs: null, monthlyUsd: 50.5, boostGhz: 5.7, ramGb: 128, stock: "watching", pingMeasured: false }),
];

test("compute catalog: parses list filters, import, add flags/--json and remove; bad flags say what to do", () => {
  assert.deepEqual(parseCatalogArgs([]), { verb: "list", filters: { kinds: [], nvme: false, inStock: false, maxPing: null }, sort: "monthly", json: false });
  assert.deepEqual(parseCatalogArgs(["--bare-metal", "--nvme", "--in-stock", "--max-ping", "30", "--sort", "ping", "--json"]), {
    verb: "list", filters: { kinds: ["bare-metal"], nvme: true, inStock: true, maxPing: 30 }, sort: "ping", json: true,
  });
  assert.equal(parseCatalogArgs(["list", "--dedicated"]).filters.kinds[0], "dedicated-vcpu");
  assert.deepEqual(parseCatalogArgs(["import", "seed.json", "--replace"]), { verb: "import", file: "seed.json", replace: true });
  assert.deepEqual(parseCatalogArgs(["rm", "hetzner-ax42"]), { verb: "remove", id: "hetzner-ax42" });
  const add = parseCatalogArgs(["add", "--provider", "Hetzner", "--plan", "AX42", "--monthly", "49", "--ping", "105", "--ping-estimated", "--nvme", "--ecc", "--tags", "ark, eu", "--current"]);
  assert.deepEqual(add, { verb: "add", offer: { provider: "Hetzner", plan: "AX42", monthlyUsd: 49, pingMs: 105, pingMeasured: false, nvme: true, ramEcc: true, tags: ["ark", "eu"], isCurrent: true } });
  assert.deepEqual(parseCatalogArgs(["add", "--json", '{"provider":"OVH","plan":"KS-5"}', "--monthly", "20"]).offer, { provider: "OVH", plan: "KS-5", monthlyUsd: 20 });
  for (const [bad, msg] of [
    [["--max-ping", "fast"], /--max-ping needs a number/],
    [["--sort", "price"], /--sort takes/],
    [["--wat"], /unknown "--wat"/],
    [["import"], /name the JSON file/],
    [["remove"], /name the offer id/],
    [["add"], /give the offer/],
    [["add", "--monthly", "cheap"], /--monthly must be a number/],
    [["add", "--plan"], /--plan needs a value/],
    [["add", "--json", "[1]"], /--json needs an offer/],
    [["add", "--colour", "red"], /unknown flag --colour/],
    [["add", "AX42"], /every value needs its flag/],
  ]) assert.throws(() => parseCatalogArgs(bad), msg, JSON.stringify(bad));
});

test("compute catalog: filters match the dashboard chips; sorting keeps the current server on top and missing values last", () => {
  const ids = (l) => l.map((o) => o.id);
  assert.deepEqual(ids(filterCatalog(catalogFixture, { kinds: ["bare-metal"] })), ["near", "hdd", "far"]);
  assert.deepEqual(ids(filterCatalog(catalogFixture, { maxPing: 30 })), ["near", "hdd"]);
  assert.deepEqual(ids(filterCatalog(catalogFixture, { maxPing: 30, nvme: true })), ["near"]);
  assert.deepEqual(ids(filterCatalog(catalogFixture, { inStock: true })), ["vps", "near"]);
  assert.deepEqual(ids(sortCatalogOffers(catalogFixture)), ["vps", "hdd", "near", "far", "ded"]);
  assert.deepEqual(ids(sortCatalogOffers(catalogFixture, "ping")), ["vps", "near", "hdd", "ded", "far"]);
  assert.deepEqual(ids(sortCatalogOffers(catalogFixture, "ram")), ["vps", "far", "hdd", "near", "ded"]);
  assert.deepEqual(ids(sortCatalogOffers(catalogFixture, "boost")), ["vps", "far", "near", "hdd", "ded"]);
});

test("compute catalog: the table lines up, marks the current server, deltas, estimated ping and no-NVMe disks", () => {
  const lines = catalogLines(sortCatalogOffers(catalogFixture), 7);
  assert.equal(lines.length, 7);
  assert.match(lines[0], /^ {2}Provider & plan\s+Kind\s+City\s+Ping/);
  assert.match(lines[1], /^\* Example VPS 12\s+shared .*\$30\/mo\s+\$0\s+CURRENT$/);
  assert.match(lines[2], /2x 2 TB HDD !.*\$35\/mo\s+\$0\s+\+\$5\s+HDD only$/);
  assert.match(lines[3], /22 ms.*\$44\/mo\s+\+\$30\s+\+\$14\s+in stock$/);
  assert.match(lines[4], /\s-\s.*5\.7 GHz\s+128 GB.*\$50\.50\/mo/);
  assert.equal(lines[6], "5 of 7 offers; * = current server (Example VPS 12, $30/mo); ! = no NVMe");
  const widths = new Set(lines.slice(0, 6).map((l) => l.indexOf("/mo") >= 0 ? l.lastIndexOf("/mo") : null).filter(Boolean));
  assert.equal(widths.size, 1, "the Monthly column lines up");
  assert.match(catalogLines([], 0)[0], /catalog is empty/);
  assert.match(catalogLines([], 4)[0], /No offer matches these filters \(4 in the catalog\)/);
});

test("compute catalog: an import file is a list or { offers, replace }, and the hub's validator accepts what the CLI sends", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "catalog-"));
  try {
    writeFileSync(path.join(dir, "list.json"), JSON.stringify(catalogFixture));
    writeFileSync(path.join(dir, "obj.json"), JSON.stringify({ offers: catalogFixture.slice(0, 2), replace: true }));
    writeFileSync(path.join(dir, "bad.json"), JSON.stringify({ items: [] }));
    assert.equal(readImportFile(path.join(dir, "list.json")).offers.length, 5);
    assert.deepEqual(readImportFile(path.join(dir, "obj.json")).replace, true);
    assert.throws(() => readImportFile(path.join(dir, "bad.json")), /needs a list of offers/);
    const r = normalizeCatalogImport(readImportFile(path.join(dir, "list.json")));
    assert.equal(r.error, undefined);
    assert.deepEqual(r.offers.map((o) => o.id), ["vps", "near", "hdd", "ded", "far"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("compute catalog: deltas still compare against the current server when a filter hides it", () => {
  const shown = filterCatalog(catalogFixture, { kinds: ["bare-metal"], maxPing: 30 });
  const lines = catalogLines(shown, 5, catalogFixture[0]);
  assert.match(lines[2], /\$35\/mo\s+\$0\s+\+\$5\s+HDD only$/);
  assert.equal(lines.at(-1), "2 of 5 offers; * = current server (Example VPS 12, $30/mo); ! = no NVMe");
});

test("rtx3070 placement: counts VRAM held by a yieldable Tier-2 gpu-broker tenant (Qwen4) as available, and refuses when a Tier-1 holder or the owner's game holds the card", () => {
  const fullVramGpu = { name: "NVIDIA GeForce RTX 3070", utilPct: 0, vramUsedMb: 7680, vramTotalMb: 8192, tempC: 44, powerW: 20 };
  // Without gpu-broker, 0.5 GB free < 1 GB -> rejected
  const noBroker = buildCandidates(parseNeed("rtx3070"), { pc: pc({ gpu: fullVramGpu, gpuBroker: null }) });
  assert.deepEqual(places(noBroker), []);
  assert.ok(noBroker.notes.some((n) => /0\.5 GB VRAM free < 1 GB/.test(n)), noBroker.notes.join(" | "));
  // With gpu-broker reporting model-server (6.5 GB yieldable, no Tier-1 holder, no the owner game) -> picked!
  const withQwen = buildCandidates(parseNeed("rtx3070"), {
    pc: pc({ gpu: fullVramGpu, gpuBroker: { holder: null, ownerGame: null, yieldableTenants: ["model-server"], yieldableVramGb: 6.5 } }),
  });
  assert.deepEqual(places(withQwen), ["pc:gpu"]);
  assert.match(withQwen.candidates[0].why, /yieldable \(model-server\)/);
  // With another Tier-1 job holding the card -> rejected naming the holder
  const held = buildCandidates(parseNeed("rtx3070"), {
    pc: pc({ gpu: fullVramGpu, gpuBroker: { holder: { id: "cj-1", label: "ark-bench", pid: 999 }, ownerGame: null, yieldableTenants: [], yieldableVramGb: 0 } }),
  });
  assert.deepEqual(places(held), []);
  assert.ok(held.notes.some((n) => /held by ark-bench \(pid 999\)/.test(n)), held.notes.join(" | "));
  // With the owner playing -> rejected
  const ownerGame = buildCandidates(parseNeed("rtx3070"), {
    pc: pc({ gpu: fullVramGpu, gpuBroker: { holder: null, ownerGame: { name: "Marathon", pid: 777 }, yieldableTenants: [], yieldableVramGb: 0 } }),
  });
  assert.deepEqual(places(ownerGame), []);
  assert.ok(ownerGame.notes.some((n) => /a game is active \(Marathon\)/.test(n)), ownerGame.notes.join(" | "));
});

test("colab SSH readiness: retries banner-exchange exit 255 with --force and ConnectTimeout=20 (iss-5eeb1585)", async () => {
  const normal = colabSshArgs("pool-l4", "/tmp/kh");
  assert.ok(normal.includes("ConnectTimeout=20"), normal.join(" "));
  const proxy0 = normal[normal.indexOf("-o") + 1];
  assert.match(proxy0, /--proxy-mode -s pool-l4/);
  assert.doesNotMatch(proxy0, /--force/);

  const forced = colabSshArgs("pool-l4", "/tmp/kh", { force: true });
  const proxy1 = forced[forced.indexOf("-o") + 1];
  assert.match(proxy1, /--proxy-mode --force -s pool-l4/);

  const seen = [];
  const dir = mkdtempSync(path.join(os.tmpdir(), "compute-colab-ready-"));
  try {
    const fakeSsh = path.join(dir, "fake-ssh.mjs");
    const countFile = path.join(dir, "count.txt");
    writeFileSync(
      fakeSsh,
      `import { existsSync, readFileSync, writeFileSync } from "node:fs";
const f = ${JSON.stringify(countFile)};
const n = existsSync(f) ? Number(readFileSync(f, "utf8")) + 1 : 1;
writeFileSync(f, String(n));
const args = process.argv.slice(2).join(" ");
if (n === 1) {
  process.stderr.write("Connection timed out during banner exchange\\n");
  process.exit(255);
}
if (!args.includes("--force")) {
  process.stderr.write("expected --force on retry\\n");
  process.exit(2);
}
process.stdout.write("ready\\n");
process.exit(0);
`,
    );
    const r = await waitSshReady(normal, "true", undefined, [process.execPath, fakeSsh], {
      maxAttempts: 4,
      makeArgs: (i) => {
        const a = colabSshArgs("pool-l4", "/tmp/kh", { force: i > 0 });
        seen.push(a);
        return a;
      },
    });
    assert.equal(r.ok, true, r.out);
    assert.equal(r.attempts, 2);
    assert.equal(seen.length, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("GCP default zones span 12 US zones across 5 regions for L4/T4 Spot resilience", () => {
  assert.ok(DEFAULT_GCP.zones.length >= 12, `got ${DEFAULT_GCP.zones.length}`);
  const regions = new Set(DEFAULT_GCP.zones.map((z) => z.replace(/-[a-z]$/, "")));
  for (const r of ["us-central1", "us-east4", "us-east1", "us-west1", "us-south1"]) {
    assert.ok(regions.has(r), `missing region ${r}`);
  }
});

test("COMPUTE_TRACE line: named phases with deltas and what holds the event loop", async () => {
  const { traceLine } = await import("./compute-pool/trace.mjs");
  const line = traceLine({ marks: [["imports", 70.2], ["snapshot", 320.6], ["done", 900]], resources: ["PipeWrap", "PipeWrap", "TCPSocketWrap"] });
  assert.equal(line, "trace: imports 70 | snapshot 321 (+250) | done 900 (+579) | holds: PipeWrap x2, TCPSocketWrap");
  assert.match(traceLine({ marks: [], resources: [] }), /holds: nothing$/);
  // The CLI prints it only when asked.
  const cli = path.join(import.meta.dirname, "compute.mjs");
  const { spawnSync } = await import("node:child_process");
  const traced = spawnSync(process.execPath, [cli, "--help"], { env: { ...process.env, COMPUTE_TRACE: "1" }, encoding: "utf8" });
  assert.equal(traced.status, 0);
  assert.match(traced.stderr, /^compute: trace: imports \d+ \| main \d+ \(\+\d+\) \| done \d+ \(\+\d+\) \| holds: /m);
  const plain = spawnSync(process.execPath, [cli, "--help"], { env: { ...process.env, COMPUTE_TRACE: "" }, encoding: "utf8" });
  assert.doesNotMatch(plain.stderr, /trace:/);
  assert.equal(plain.stdout, traced.stdout);
});
