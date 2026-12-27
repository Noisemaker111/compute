// One pool job end to end (place, lease, open, sync, run, pull --out back, close, receipt) and `compute map`'s fan-out of many at once.
//
// Opening an elastic place can fail (Boat's spend guard, Colab out of capacity); the job then overflows to the next
// elastic candidate (Colab, then a GCP Spot VM from free credit) on the same lease. A Boat or GCP VM is deleted in the
// finally block whatever happened, and openVms / openBoats let compute.mjs fire a detached delete if the owner hits Ctrl-C twice. Every job ends with a receipt line
// (time and estimated $ or CU) that is also appended to the usage ledger (cost.mjs).
//
// Every step prints one line with its time. Exit code is the command's own; 69 means the pool could not run it,
// with the reason on a `compute: degraded:` line; 130 means it was stopped (Ctrl-C or `compute stop`); 75 means a job on
// the owner's PC gave it back mid-run (a game started, or for pc:gpu the card passed 80 C): rerun it and it goes elsewhere.
// A GCP Spot VM Google reclaims mid-job (its preemption notice from the metadata server, or, when the connection broke
// first, GCP's own preempted operation on it) is a 69 with `preempted` on the result: the CLI places the job again
// (compute.mjs retryPlan) and the caller only ever sees the rerun's exit code. A GCP VM powers itself off once its job's
// connection is gone (gcp.mjs gcpEndHost), so a caller killed with no handler running leaves no VM billing compute.
// A pc:gpu job also leases the local GPU from the GPU broker (tools/gpu-broker, 127.0.0.1:3778) when it runs: resident
// tenants unload before the command starts and load again the moment it exits; by default acquireGpu waits in the
// broker's event-driven FIFO queue (pass opts.gpuWait: false to fail fast with exit 75, or opts.gpuWaitTimeoutMs to
// bound the wait). No broker running: the job runs as before. (opts.gpuBroker: the CLI turns it on, so library callers
// and tests never touch the live broker unless they ask, with opts.gpuBrokerUrl for a test broker.)
//
// Router v2: before placing, the job reads its own history (history.mjs: RAM, cores, toolchain, time per place) and
// puts its cores in the lease need text; after, it writes a ledger v2 row (ledger.mjs, with sync/run split and remote
// CPU seconds) and a decision row (decisions.mjs, read by `compute why`). A git job's changed files come back without
// --out (remote.mjs applyOutputs); a file edited here while the job ran is kept and the job's copy saved beside it.
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  clearColabBackoff, clearColabBusy, colabEnv, colabSshArgs, ensurePoolKey, forgetColabWarm,
  isCapacityError, localSessions, markColabBusy, POOL_KEY, reapIdleColabWarm, recordColabBackoff, startSession,
  stopSession, touchColabWarm,
} from "./colab.mjs";
import {
  BOAT_MAX_WARM, BOAT_RESERVE_H, boatMaxWarm, boatRun, boatVmBusy, boatWarmIdleS, boatWarmStateFile, boatWarmTtlS,
  deleteSandbox, findBoat, forgetWarmSandbox, isSandboxDead, isWarmPoolSandbox,
  listSandboxes, markWarmJobBusy, openBoat, releaseWarmJob,
} from "./boat.mjs";
import {
  deleteSandbox as deleteInstaboxSandbox,
  findInstabox,
  instaboxRun,
  openInstabox,
  resolveInstaboxApiKey,
  suspendSandbox as suspendInstaboxSandbox,
} from "./instabox.mjs";
import { debitCapacity } from "./capacity.mjs";
import { appendUsage, receipt } from "./cost.mjs";
import { mark } from "./trace.mjs";
import {
  deleteByName, deleteVm, forgetGcpWarm, gcpBudgetLock, GCP_WARM_IDLE_S, gcpEndHost, GCP_PREEMPTED_URL,
  gcpHubPayload, gcpInventory, gcpSshArgs, gcloudRun, loadGcpConfig, loadPrices, markGcpWarmBusy,
  openGcp, readyCommand, reapIdleGcpWarm, touchGcpWarm, wasPreempted, writeGcpStatus,
} from "./gcp.mjs";
import { decisionsFile, logDecision } from "./decisions.mjs";
import { prepareBlood, commandPrograms, placeFactsNow, historyFor, needWithHistory, readCaps } from "./history.mjs";
import { commandLineTools, EXIT_PREFLIGHT, hasDeclaredNeeds, withPreflight } from "./needs.mjs";
import { parseProvisionTimings, recordProvisionTiming } from "./provision.mjs";
import { hubDownRecently, hubFetch, listLeases, markHubDown, openLease, reportLease, serviceTokenHeaders } from "./hub.mjs";
import { hubOnlyVpsUse, localHolder, muxHolder, takeBoxLease } from "./box-lease.mjs";
import { appendLedger, repoOf } from "./ledger.mjs";
import { acquireGpu, releaseGpu, repointGpu } from "./gpu-broker-client.mjs";
import { buildCandidates, nodeOs, PC_CORES_PER_JOB, pcPressure, quietMissing } from "./place.mjs";
import { PC_TARGET_PCT, pcOverTarget } from "./pc-budget.mjs";
import { readFleetPc } from "./fleet-load.mjs";
import { localSlot, tryLocalSlot } from "./local-lock.mjs";
import { giveBack, lendSecondRunner, startKeepers } from "./colab-runner.mjs";
import { cargoForPlace, hostTriple } from "./cargo-target.mjs";
import { logGuardEvent, normalizerMode, readHostLoad, winJobLimits } from "./host-guard.mjs";
import { normalizeForLinux } from "./os-abstraction.mjs";
import { recordRunAsync } from "./issue-log.mjs";
import { applyOutputs, commandLine, normalizeRemoteShellCmd, remoteScript, runLocal, runOverSsh, shQuote, windowsBash } from "./remote.mjs";
import { holdOwnership } from "./owner-watch.mjs";
import { runUploadToken } from "./runs.mjs";
import { ensureWinSupervise, EXIT as SUP_EXIT, Liveness, OutputSieve, SpinDetector, supervise, toRegex, tryDirectExec, windowsCommandLine } from "./supervise.mjs";
import { assertCloudAllowed, isRealCloudBlocked, statePath } from "./state-dir.mjs";
import { inputHost, readInputs, syncInputs } from "./inputs.mjs";
import { gitSnapshot, snapshotWorkspace, workspaceRoot } from "./workspace.mjs";
import { workspaceInputs } from "./workspace-inputs.mjs";
import { JobLive } from "./live.mjs";

export const EXIT_POOL = 69;
/** GCP VMs this process has open: { name, zone, project }. compute.mjs deletes them detached on a hard exit. */
export const openVms = new Set();
/** Boat sandbox ids this process has open; compute.mjs deletes them detached on a hard exit. */
export const openBoats = new Set();
export const openInstaboxes = new Set();
/** Largest workspace sent to a fleet machine through the hub (Workers take request bodies up to 100 MB; base64 adds a third). */
export const FLEET_MAX_WORKSPACE = 64e6;
/** A job on the local GPU stopped mid-run because a game started or the card ran hot (EX_TEMPFAIL: rerun later). */
export const EXIT_YIELD = 75;
export const PC_GPU_MAX_TEMP_C = 80;

/**
 * Why a running job on the local PC must give it back now, or null. `pc` is the PC snapshot (probePc).
 * GPU jobs always yield to an active game or hot card. CPU jobs keep running while a game is open if measured room
 * holds under the 70% whole-PC target (the game counted at its >= 35% floor) and desktop frames stay smooth; they
 * yield immediately if room runs out or the PC reading is unavailable while a game is open.
 */
export function yieldReason(pc, maxTempC = PC_GPU_MAX_TEMP_C, { gpu = true, cores = 1 } = {}) {
  if (gpu) {
    if (pc?.activeGames?.length) return `game started (${pc.activeGames.map((g) => g.name).join(", ")})`;
    const t = Number(pc?.gpu?.tempC);
    if (Number.isFinite(t) && t > maxTempC) return `GPU at ${t} C (limit ${maxTempC} C)`;
    return null;
  }
  if (!pc?.activeGames?.length) return null;
  const pressure = pcPressure(pc, null, cores);
  return pressure ? `game active (${pc.activeGames.map((g) => g.name).join(", ")}): ${pressure}` : null;
}

const secs = (ms) => `${(ms / 1000).toFixed(1)} s`;
/** Places that get the caller's tree as git HEAD plus changed files (a fleet machine gets every file instead). */
// "door" is a Colab runner (colab-runner.mjs): plain ssh through its tunnel; its keeper starts it, no job does.
// The runner keeps its tools under its own home, and a plain ssh shell does not look there.
const DOOR_PATH = 'export PATH="$HOME/.blood/bin:$HOME/.bun/bin:$HOME/.cargo/bin:$HOME/door/.bin:$HOME/.local/bin:$PATH"\n';
const SNAPSHOT_KINDS = new Set(["ssh", "colab", "gcp", "boat", "instabox", "door"]);
export const timedGitSnapshot = (cwd, ts = performance.now()) => gitSnapshot(cwd).then((ws) => ({ ws, ms: performance.now() - ts }));
const predictText = (c) => (c.predict ? ` (~${c.predict.s.toFixed(1)} s, ${c.predict.from})` : "");

/** One line on how the local PC felt when the job was placed, for `compute why`. */
function describePc(pc) {
  if (!pc?.local) return null;
  const games = pc.activeGames?.length ? `, playing ${pc.activeGames.map((g) => g.name).join(", ")}` : "";
  const s = pc.smooth;
  const feel = pcPressure(pc) ?? (s?.wake ? `smooth (timer p99 ${s.wake.p99} ms, ${s.frames?.dropped ?? "?"} frames dropped)` : "idle by CPU%");
  return `${feel}, CPU ${pc.cpuPct ?? "?"}%, ${pc.ramFreeGb} GB RAM free${games}`;
}

/**
 * Who takes a vps candidate's lease on the box (box-lease.mjs), or null to leave it to the hub as before: over the
 * standing ssh-mux connection from another machine, as a local child on the box itself. opts.boxLease is the seam:
 * false turns it off, a function is the holder. Off when real resources are blocked (COMPUTE_ALLOW_REAL_CLOUD=0, the
 * test runs: the box's lease directory is live state) or the mux is turned off.
 */
export function boxHolderFor(c, opts = {}, { platform = process.platform, env = process.env } = {}) {
  if (opts.boxLease === false || c?.place !== "vps") return null;
  if (typeof opts.boxLease === "function") return opts.boxLease;
  if (isRealCloudBlocked(env)) return null;
  if (c.kind === "local") return platform === "linux" ? localHolder : null;
  if (c.kind !== "ssh" || !c.ssh || env.COMPUTE_SSH_MUX === "0") return null;
  return muxHolder(c.ssh);
}

/** The local slots (local-lock.mjs tryLocalSlot) a pool job on the owner's PC holds while it runs there. */
export const PC_SLOT_LOCK = "pc-slot";

/**
 * How many heavy jobs that must run on the owner's PC (--here, or pinned there) run at once: the cores one job's Job
 * Object ceiling allows, against the PC_CORES_PER_JOB a build takes, at least one. 24 cores at a 35% ceiling: one.
 * Two at 35% each plus a game and Defender is the 100% the owner saw; one is not.
 */
export function pcHeavySlots(cores = os.cpus().length, targetPct = PC_TARGET_PCT) {
  return Math.max(1, Math.floor((cores * targetPct) / 100 / PC_CORES_PER_JOB));
}

/**
 * Waits until a job of `cores` cores fits under the whole-PC target (pcOverTarget), re-reading the daemon's PC reading
 * every `sleepMs`. Resolves null once it fits, or a note when there is no fresh reading (a broken measurement: the job
 * goes ahead and says so, it is never failed for it). Rejects when `signal` aborts.
 */
export async function waitPcRoom({ cores = PC_CORES_PER_JOB, signal, read = readFleetPc, sleepMs = 5_000, onWait = () => {} } = {}) {
  let told = false;
  for (;;) {
    if (signal?.aborted) throw new Error("aborted");
    const pc = read();
    if (!pc) return `no live whole-PC reading (is compute-daemon running?), started without the ${PC_TARGET_PCT}% check`;
    const why = pcOverTarget(pc, cores);
    if (!why) return null;
    if (!told) onWait(why);
    told = true;
    await new Promise((res, rej) => {
      const t = setTimeout(res, sleepMs);
      signal?.addEventListener?.("abort", () => (clearTimeout(t), rej(new Error("aborted"))), { once: true });
    });
  }
}

/**
 * How the box admits a vps candidate, so a job on vps is always counted by the box's own flock (box-lease.mjs):
 * "inline" in the job's own remote START (an ssh job: no separate trip, and no ssh-mux needed, so COMPUTE_SSH_MUX=0
 * still admits), "holder" on a lease holder (boxHolderFor, or the snapshot's hop), or null when nothing asks the box
 * (box leases turned off, or a test run that blocks real resources and gave no hop). Only a job with a way here may
 * carry lease=box on its hub lease: box admission skips such hub leases because it counts their files instead.
 */
export function boxAdmission(c, opts = {}, { hop = null, platform = process.platform, env = process.env } = {}) {
  if (opts.boxLease === false || c?.place !== "vps") return null;
  if (typeof opts.boxLease === "function") return "holder";
  if (c.kind === "ssh" && opts.inlineBoxLease !== false && (hop || (c.ssh && !isRealCloudBlocked(env)))) return "inline";
  return boxHolderFor(c, opts, { platform, env }) || hop ? "holder" : null;
}

/** HEAD + changed files when the folder is a git repo with a commit, else every file. */
export const takeSnapshot = async (cwd) => (await gitSnapshot(cwd)) ?? snapshotWorkspace(cwd);

function describeWorkspace(ws, ms) {
  const gz = `${(ws.tgz.length / 1e6).toFixed(2)} MB gz`;
  if (!ws.head) return `workspace ${ws.files} files, ${(ws.bytes / 1e6).toFixed(1)} MB -> ${gz} (${secs(ms)})`;
  return `workspace git ${ws.head.slice(0, 9)}${ws.branch ? ` on ${ws.branch}` : ""} + ${ws.files} changed and ${ws.deleted.length} deleted files, ${gz} (${secs(ms)})`;
}

/**
 * `quiet` ({ held: [] }, set by the CLI for a caller that is not a terminal): the command's stdout and stderr pass
 * through exactly as it wrote them, with no time stamp, and compute's own lines are held instead of printed, so a
 * coding agent sees the same output it would see running the command itself (`| tail -5` shows the test summary,
 * not a receipt). The CLI prints the held lines only when the pool, not the command, is why the job failed.
 * `info(line, true)` always prints: it is for lines the caller must act on (a file kept instead of overwritten).
 * tee(text) also gets every line, quiet or not (the job's live log, live.mjs).
 */
function makePrinter(label, sink = null, quiet = null, tee = null) {
  if (quiet && !sink && !label) {
    return {
      out: (line) => (tee?.(`${line}\n`), process.stdout.write(`${line}\n`)),
      err: (line) => {
        tee?.(`${line}\n`);
        // Provisioning runs inside the job, after SSH's setup marker. Keep
        // its timing receipts in the log, but surface errors from any tool.
        if (line.startsWith("compute: provision: ") && parseProvisionTimings(line).length) quiet.held.push(`${line}\n`);
        else process.stderr.write(`${line}\n`);
      },
      info: (line, always = false) => (tee?.(`compute: ${line}\n`), always ? process.stderr.write(`compute: ${line}\n`) : quiet.held.push(`compute: ${line}\n`)),
    };
  }
  const t0 = performance.now();
  const stamp = () => {
    const s = ((performance.now() - t0) / 1000).toFixed(1).padStart(6);
    return label ? `[${label} +${s}s]` : `[+${s}s]`;
  };
  const put = (to, text) => {
    tee?.(text);
    to(text);
  };
  return {
    out: (line) => put(sink?.out ?? ((s) => process.stdout.write(s)), `${stamp()} ${line}\n`),
    err: (line) => put(sink?.err ?? ((s) => process.stderr.write(s)), `${stamp()} ${line}\n`),
    info: (line) => put(sink?.err ?? ((s) => process.stderr.write(s)), `${stamp()} compute: ${line}\n`),
  };
}

/**
 * opts: { need, cmdParts, outs, sync, cwd, keep, dryRun, label, signal, hubCfg, workspace?, noPaid, gcpHours, usageFile?,
 *   cloud?, here?, exclude?, ramGiven?, flags?, retryOf?, history? (false skips it; or { rows, caps } as a test seam),
 *   ledgerFile?, decisionsFile?, conflictDir?, gcp? (test seam: { open, run, transport }), boat? (test seam: { open, run, transport }),
 *   untilLog?, untilPort?, untilHttp?, failOn?, stall? (s), detach? (log file), supervise? (false: the old unsupervised local run),
 *   issueLog? (the CLI turns it on: a failure goes to Compute's issue ledger, issue-log.mjs), issueWarm? (issueLogWarm: Bun already
 *   loaded run.ts, so that write costs a few ms), repro?, task? { commands, sig }, gitSnap? (a timedGitSnapshot already
 *   started beside placement), prestart? (Windows: a win-supervise.exe started beside placement, supervise.mjs) }
 * snap: { vps, vpsNode, fleetNodes, colab, pc, onVps, boxHop? (box-lease.mjs openBoxHop: step 1 takes the vps lease on it) }
 * Returns { id, code, place, tried (the candidate place it ran on, for a retry to exclude), ms, files, kept, receipt, sup },
 * plus the stderr tail on exit 127 for capability discovery.
 *
 * Never silent (live.mjs): every printed line also goes to the job's live log (`compute tail <id>`), its state file
 * (`compute ps`) is rewritten every few seconds, and each minute without a printed line prints a heartbeat with the
 * process tree's CPU and RSS and the last output line. opts.heartbeatMs (test seam) shortens the minute; opts.live
 * false turns the files off (dry runs never write them).
 *
 * Event-driven ends (supervise.mjs): a local job runs inside a Job Object / cgroup scope, so its whole tree goes the
 * moment its root exits, and --until-log/--until-port/--until-http/--fail-on/--stall end it on the event itself. Off
 * this machine, --until-log and --fail-on match the streamed lines here and stop the remote job; --stall reads the
 * remote process group's CPU and I/O from STAT markers (remote.mjs). --until-port/--until-http always run --here.
 */
export async function runJob(opts, snap) {
  mark("job");
  const id = `cj-${randomBytes(3).toString("hex")}`;
  const live = opts.dryRun || opts.live === false ? null : new JobLive({ id, cmd: commandLine(opts.cmdParts), label: opts.label, heartbeatMs: opts.heartbeatMs, dir: opts.liveDir });
  let r = null;
  try {
    r = await runJobLive(opts, snap, id, live);
    return r;
  } finally {
    await live?.close(r?.code ?? 1, r?.place ?? undefined);
  }
}

async function runJobLive(opts, snap, id, live) {
  const p0 = makePrinter(opts.label, opts.sink, opts.quiet, live && ((s) => live.print(s)));
  const t0 = performance.now();
  const cmd = commandLine(opts.cmdParts);
  // A Bash script can contain arbitrary data (including here-documents).
  // Only adapt a command line where token boundaries are known.
  const literalScript = Boolean(opts.scriptFile) || cmd.includes("\n");
  const normMode = literalScript ? "off" : normalizerMode();
  const repoRoot = repoOf(opts.cwd);
  const linuxNorm = normMode === "off"
    ? { cmd, changed: false, changes: [] }
    : normalizeForLinux(cmd, { cwd: opts.cwd, repoRoot, homeDir: os.homedir() });
  const linuxCmd = literalScript ? cmd : normalizeRemoteShellCmd(normMode === "active" ? linuxNorm.cmd : cmd);
  // Build products are for the caller. Checks may run natively unless the caller requests Windows.
  const explicitWinTarget = /--target(?:=|\s+)\S*windows/i.test(linuxCmd);
  const host = literalScript || opts.need?.os === "linux" ? null : (/\bcargo\b/.test(linuxCmd) ? (opts.hostTriple ?? (process.platform === "win32" ? hostTriple() : null)) : null);
  const cross = host ? cargoForPlace(linuxCmd, {
    hostTriple: host, placeOs: "linux", cwd: opts.cwd,
    artifactsOnly: !explicitWinTarget && opts.need?.os !== "windows", trackArtifacts: true,
  }) : null;
  let crossUsed = null;
  // The last lines of output ride along in an issue's `how`.
  const tail = [];
  const stderr = [];
  const keep = (lines, line) => (lines.push(line), lines.length > 40 && lines.shift());
  const p = {
    ...p0,
    out: (l) => (keep(tail, l), live?.output(l), p0.out(l)),
    err: (l) => (keep(tail, l), keep(stderr, l), live?.output(l), p0.err(l)),
    info: (l, always) => (live?.note(l), p0.info(l, always)),
  };
  // A heartbeat always prints, even for a quiet (agent) caller: silence is what it exists to end.
  // Print through p0.info (not p.info) so a heartbeat never overwrites live.lastInfo and nests itself on the next minute.
  live?.start((l) => p0.info(l, true));
  const requested = opts.requestedCmd ?? cmd;
  const decision = { id, cmd: requested.slice(0, 300), cwd: opts.cwd, need: opts.need.text, flags: opts.flags ?? [], retryOf: opts.retryOf ?? null };
  const recordCommand = (actual) => {
    if (actual !== requested) decision.executedCmd = actual.slice(0, 300);
    return actual;
  };
  const logTo = opts.decisionsFile ?? decisionsFile();
  // The box hop placementSnapshot started (box-lease.mjs): step 1 takes the vps lease on it; any other way out lets it go.
  const hop = snap.boxHop ?? null;
  const hist = opts.history === false ? null : opts.hist ?? historyFor({ cmd, sig: opts.task?.sig, cwd: opts.cwd, rows: opts.history?.rows });
  const need = needWithHistory(opts.need, hist, { ramGiven: opts.ramGiven });
  // The preflight (needs.mjs): the task's setup script, then a check of the declared needs (or, for a job that declares
  // none, the tools its command line names) on the target, before the command; a miss exits 78 in about a second and
  // names each need. Bash places only (cmd.exe on a PC without Git Bash runs the command as typed).
  const taskCommands = opts.task?.commands?.join("\n");
  const preflighted = (c, bash = true, toolsFrom = c, ready = "") => !bash || opts.preflight === false ? c : withPreflight(c, need, {
    setup: opts.task?.setup ?? null,
    tools: opts.task?.setup ? [] : commandLineTools(taskCommands ?? toolsFrom, commandPrograms(taskCommands ?? toolsFrom)),
    ready,
  });
  let queueTargets = [];
  let waiting = [];
  /** Room is all that is missing: the CLI asks again until there is some. */
  const taken = (why) => {
    waiting = [{ place: "every place that can take it", why: `is taken: ${why}` }];
    return degraded(`every place is taken: ${why}`, null, true, { record: Boolean(opts.noWait) });
  };
  const degraded = (why, failedPlace = null, waitable = true, { record = true } = {}) => {
    hop?.drop();
    p.info(`degraded: ${why}`);
    if (!opts.dryRun && record) logDecision({ ...decision, exit: EXIT_POOL, exitWhy: why, ms: Math.round(performance.now() - t0) }, logTo);
    return { id, code: EXIT_POOL, poolFailure: true, place: null, tried: failedPlace, ms: performance.now() - t0, files: [], kept: [], waiting, queueTargets: waitable ? queueTargets : [], queueNeed: need };
  };

  // History: the RAM and cores this command used before, where it ran ok, and which toolchains it needs.
  const caps = opts.history === false ? null : (opts.history?.caps ?? readCaps());
  if (hist?.n) p.info(`history: ${hist.n} run(s) of \`${hist.sig}\`${need.ramGb !== opts.need.ramGb ? `; asking ${need.ramGb} GB RAM` : ""}${need.cores ? `; uses ~${need.cores} cores` : ""}`);
  let leases = snap.leases;
  if (leases == null && opts.hubCfg && hubDownRecently() == null &&
      (snap.vps?.reachable || (need.cores && snap.pc?.local && !opts.cloud)))
    leases = await listLeases(opts.hubCfg).catch(() => []);
  const placement = buildCandidates(need, {
    ...snap, sync: opts.sync, noPaid: opts.noPaid, cloud: opts.cloud, here: opts.here, exclude: opts.exclude, queueExclude: opts.queueExclude,
    cmd, cwd: opts.cwd, routingCommands: opts.task?.commands, hist, caps, leases, facts: snap.facts ?? (opts.history === false ? null : placeFactsNow()), thisHost: os.hostname(), cross: cross?.needs,
  });
  const { notes } = placement;
  const candidates = placement.candidates.filter((c) => {
    if (opts.inputFile && (!inputHost(c) || opts.fetchImpl)) {
      notes.push(c.place + ": input bundles require a locally configured SSH connection");
      return false;
    }
    if (!(opts.stall || opts.spin) || c.kind !== "fleet" || (c.ssh && !opts.fetchImpl)) return true;
    notes.push(`${c.place} cannot enforce ${opts.stall ? "--stall" : "--spin"} without process samples over SSH`);
    return false;
  });
  queueTargets = opts.inputFile ? [] : placement.queueTargets ?? [];
  decision.hist = hist;
  decision.pc = describePc(snap.pc);
  decision.candidates = candidates.map(({ place, why, predict }) => ({ place, why, predict: predict ?? null }));
  decision.passed = notes;
  // Each place's fit verdict (fit.mjs): the job's expected cores and RAM against what the machine had free.
  if (placement.fit?.length) decision.fit = placement.fit;
  if (cross) decision.cross = { target: cross.target, linuxCmd: cross.cmd.slice(0, 300) };
  decision.overflow = [];
  for (const n of notes) p.info(`passed over ${n}`);
  // Busy, not unable: the CLI asks again until one has room (compute.mjs runWithRetry).
  if (!candidates.length) waiting = placement.waiting ?? [];
  if (!candidates.length) return degraded(`no place can take need "${need.text}"${quietMissing(need, notes)}`, null, true, { record: !snap.deferredPlaces?.length && (!waiting.length || Boolean(opts.noWait)) });
  // Only vps was looked at (Boat, the PC and fleet machines were deferred because vps comes first): if vps cannot take
  // it, nothing tried, so the CLI probes every place in order instead of falling to whatever else was in this snapshot.
  // The same when vps is first only because nothing else was looked at and the job does not fit it (fit.mjs), or when it
  // is only a busy box's own idle-slice fallback (game host share full, host-share.mjs): Boat comes first then.
  const vpsFirst = candidates[0].place === "vps" && candidates[0].fit !== false && !candidates[0].pressureFallback;
  // Internal tier-1 handoff: compute.mjs immediately re-probes the deferred places (boat/pc/fleet), so do not record a fake exit-69 failure row.
  if (snap.deferredPlaces?.length && !vpsFirst && !opts.dryRun)
    return degraded(`vps cannot take it now (${notes.find((n) => n.startsWith("vps")) ?? "not a candidate"})`, null, true, { record: false });
  if (opts.dryRun) {
    hop?.drop();
    p.info(`requested: ${requested}`);
    if (cmd !== requested) p.info(`workspace command: ${cmd}`);
    if (linuxCmd !== cmd) p.info(`Linux command: ${linuxCmd}`);
    if (cross) p.info(`Linux cross-build: ${cross.cmd}`);
    candidates.forEach((c, i) => p.info(`${i === 0 ? "would use" : "then"} ${c.place}: ${c.why}${predictText(c)}`));
    if (snap.deferredPlaces?.length) p.info(`not probed (vps is first and has room): ${snap.deferredPlaces.join(", ")}`);
    return { id, code: 0, place: candidates[0].place, tried: candidates[0].place, ms: performance.now() - t0, files: [], kept: [] };
  }

  startKeepers(); // a Colab runner nobody keeps (this machine restarted) starts beside this job
  // The git snapshot only reads the caller's tree, so when a place that takes one is in the running it starts now (or
  // already started beside placement: opts.gitSnap) and its git calls overlap taking and opening the place. The full
  // snapshot (no git) stays at step 3: it is real work.
  let gitSnap = null;
  const usesSshTransport = (c) => SNAPSHOT_KINDS.has(c.kind) || (c.kind === "fleet" && Boolean(c.ssh) && !opts.fetchImpl);
  if (opts.sync && !opts.workspace && candidates.some(usesSshTransport)) {
    gitSnap = opts.gitSnap ?? timedGitSnapshot(opts.cwd);
    gitSnap.catch(() => {}); // awaited at step 3; a job placed elsewhere never asks
  }

  // 1. Take a place. vps answers for itself: the box admits every job that runs there under its own flock
  // (box-lease.mjs), in the job's remote START over ssh, or on a lease holder (the hop placement already opened, a
  // child on the box itself), and the hub only hears about it in the background. A --here job is this machine's own, so
  // it never waits on the hub either. Every other place is chosen and taken atomically by the hub, so two runners never
  // share one GPU.
  let lease = null;
  let chosen = candidates[0];
  let hubCandidates = candidates;
  // The hub sums RAM and cores against each candidate's capacityGb/capacityCores (shared/lease.ts); cores also ride
  // in the need text so the next job on this PC counts them (place.mjs leasedPcCores). lease=box marks a job that holds
  // (or, placed on vps, will hold) the box lease, so box admission does not count it twice (box-lease.mjs hubOnlyVpsUse).
  const leaseNeed = (box) => [need.text, need.cores ? `cores=${need.cores}` : "", need.ramGb !== opts.need.ramGb ? `ram=${need.ramGb}g` : "", box ? "lease=box" : ""].filter(Boolean).join(" ");
  const leaseJob = (box) => ({ id, need: leaseNeed(box), cores: need.cores ? Math.ceil(need.cores) : 1, thread: process.env.T3CODE_THREAD_ID || "", host: os.hostname(), pid: process.pid, cmd });
  const asCandidate = ({ place, exclusive, ramGb, capacityGb, cores, capacityCores, why }) => ({ place, exclusive, ramGb, capacityGb, cores, capacityCores, why });
  const boxWay = (c) => boxAdmission(c, opts, { hop });
  const boxSpec = (c) => {
    const extra = hubOnlyVpsUse(leases);
    return { id, cores: c.cores, ramGb: c.ramGb, capacityCores: c.capacityCores, capacityGb: c.capacityGb, extraCores: extra.cores, extraGb: extra.gb };
  };
  // A holder's answer: { type: "placed" | "full" } from the box, or { type: "unanswered" } when it said nothing usable
  // (lease lock busy for 5 s, no answer in BOX_LEASE_ANSWER_MS, the hop already closed). A hop takes once.
  const takeBox = async (c) => {
    try {
      return await (hop ? hop.take(boxSpec(c)) : takeBoxLease(boxSpec(c), { holder: boxHolderFor(c, opts) }));
    } catch (e) {
      return { type: "unanswered", reason: e.message };
    }
  };
  const boxRefusal = (got) => (got.type === "full" ? `vps ${got.reason}` : `vps: the box did not answer (${got.reason})`);
  const withBox = (box, hub) => ({
    update: (fields) => hub?.update(fields) ?? Promise.resolve(null),
    onStop: (fn) => hub?.onStop(fn),
    onLost: (fn) => hub?.onLost?.(fn),
    close() {
      box.release();
      hub?.close();
    },
  });
  const downFor = opts.hubCfg ? hubDownRecently() : null;
  // A job over ssh to the VPS folds its box admission straight into remoteScript START instead of spending a separate ~45 ms
  // `hop.take()` RTT before shipping the script/workspace (and needs no ssh-mux for it). Local vps (--here on the box)
  // and custom test holders take it on a holder first.
  let inlineBoxLease = null;
  const hopViewMs = hop?.ms ?? null;
  let box = null;
  const firstWay = boxWay(candidates[0]);
  if (firstWay === "inline") {
    inlineBoxLease = boxSpec(candidates[0]);
    hop?.drop();
  } else if (firstWay === "holder") {
    const got = await takeBox(candidates[0]);
    if (got.type === "placed") box = got;
    else {
      // Full, or no answer: either way the box did not admit this job, so it never runs on vps. Asked with vps still in
      // the running, the hub could put it there with no box lease while another runner's box lease is still being
      // reported, and box admission skips hub leases marked lease=box: counted by neither.
      const why = boxRefusal(got);
      p.info(`overflow: ${why}`);
      decision.overflow.push(why);
      hubCandidates = candidates.filter((c) => c.place !== "vps");
      // Nothing but vps, or only vps was looked at: waitable, with no place tried, so the CLI re-probes the other places
      // in order or waits for room.
      if (!hubCandidates.length || snap.deferredPlaces?.length) return taken(why);
      chosen = hubCandidates[0];
    }
  }
  // The owner's PC is his first: never more pool jobs on it than its slots (place.mjs pcSlots), hub or no hub. The hub
  // counts them against the candidate's capacity, but a job that runs without a lease (hub down) is counted by nothing
  // there, so every runner on this machine first takes one of the PC's slots here (local-lock.mjs: free again the
  // moment its holder lets go or dies). With none free the PC is not a candidate.
  let pcSlot = null;
  const pcCand = hubCandidates.find((c) => c.place === "pc" && c.pcSlots);
  if (pcCand) {
    let slotErr = null;
    pcSlot = await (opts.takePcSlot ?? tryLocalSlot)(PC_SLOT_LOCK, pcCand.pcSlots).catch((e) => ((slotErr = e.message), null));
    if (!pcSlot) {
      const why = slotErr ? `pc: could not count its pool jobs (${slotErr})` : `pc: all ${pcCand.pcSlots} of its pool job slot(s) are taken by jobs on this machine`;
      p.info(`overflow: ${why}`);
      decision.overflow.push(why);
      hubCandidates = hubCandidates.filter((c) => c !== pcCand);
      if (!hubCandidates.length) {
        box?.release();
        return taken(decision.overflow.join("; "));
      }
      if (chosen === pcCand) chosen = hubCandidates[0];
    }
  }
  // A heavy job that has to run on this PC (--here or pinned by its repo's marks: compute.mjs withPcAdmission) queues
  // for a PC slot instead of starting beside every other one. The wait ends on a holder's release or death.
  if (opts.pcAdmit && !pcSlot && chosen.place === "pc") {
    const slots = opts.pcHeavySlots ?? pcHeavySlots();
    const waitFrom = performance.now();
    try {
      pcSlot = await (opts.waitPcSlot ?? localSlot)(PC_SLOT_LOCK, slots, {
        signal: opts.signal,
        onWait: () => p.info(`queued: the PC runs ${slots} heavy job(s) at a time and all are taken; this one starts when one ends`, true),
      });
    } catch (e) {
      box?.release();
      return degraded(`stopped while queued for a PC slot (${e.message})`, null, false);
    }
    // Holding a slot, it also waits for room under the whole-PC target (pc-budget.mjs; the game first). The daemon
    // rewrites the reading every 5 s; with no fresh reading the job starts and says the measurement is missing.
    try {
      const over = await waitPcRoom({ cores: opts.need?.cores || PC_CORES_PER_JOB, signal: opts.signal, read: opts.readPcLoad, sleepMs: opts.pcRoomPollMs, onWait: (why) => p.info(`queued: ${why}; starts when the PC is back under target`, true) });
      if (over) p.info(`pc room: ${over}`, true);
    } catch (e) {
      pcSlot.release?.();
      box?.release();
      return degraded(`stopped while queued for room on the PC (${e.message})`, null, false);
    }
    const waited = Math.round(performance.now() - waitFrom);
    decision.pcSlot = { slot: pcSlot.slot, of: slots, waitedMs: waited };
    if (waited >= 1000) p.info(`pc slot ${pcSlot.slot + 1} of ${slots} taken after ${secs(waited)} queued`, true);
  }
  // Only a job the box will admit on vps is lease=box on the hub; any other vps lease is one box admission counts.
  const hubVps = hubCandidates.find((c) => c.place === "vps");
  const hubBoxTag = Boolean(hubVps && boxWay(hubVps));
  if (inlineBoxLease) {
    // Admission runs inside remoteScript START; onLeased reports to the hub in the background and full overflows cleanly.
  } else if (box) {
    decision.lease = { by: "box", ms: Math.round(box.ms), jobs: box.jobs, usedCores: box.usedCores, ...(box.viewMs != null && { hopMs: Math.round(box.viewMs) }) };
    p.info(`vps lease taken on the box in ${Math.round(box.ms)} ms (${box.jobs} other pool job(s) there, ${box.usedCores} cores)`);
    const report = opts.hubCfg && downFor == null ? (opts.reportLease ?? reportLease)(opts.hubCfg, leaseJob(true), asCandidate(chosen)) : null;
    lease = withBox(box, report);
  } else if (opts.here && opts.hubCfg && downFor == null) {
    // --here: nothing else can be chosen and nothing on the hub can refuse this machine its own job (a GPU job's card is
    // the GPU broker's to give, step 4), so the hub is told in the background like a box lease, never waited on.
    lease = (opts.reportLease ?? reportLease)(opts.hubCfg, leaseJob(false), asCandidate(chosen));
  } else if (downFor != null) p.info(`lease registry was unreachable ${downFor} s ago; running without a lease`);
  else if (opts.hubCfg) {
    try {
      lease = await (opts.openLease ?? openLease)(opts.hubCfg);
      const res = await lease.place(leaseJob(hubBoxTag), hubCandidates.map(asCandidate));
      if (res.type !== "placed") {
        lease.close();
        pcSlot?.release();
        const held = [...decision.overflow, ...(res.skipped || []).map((s) => `${s.place} ${s.reason}${s.holder ? ` by ${s.holder.id} (${s.holder.cmd.slice(0, 60)}, since ${s.holder.startedAt})` : ""}`)];
        return held.length ? taken(held.join("; ")) : degraded(`every place is taken: ${res.error || "no answer"}`);
      }
      chosen = hubCandidates.find((c) => c.place === res.chosen.place) ?? chosen;
      for (const s of res.skipped || []) p.info(`overflow: ${s.place} ${s.reason}${s.holder ? ` by ${s.holder.id} (${s.holder.cmd.slice(0, 60)})` : ""}`);
    } catch (e) {
      p.info(`lease registry unreachable (${e.message}); running without a lease`);
      markHubDown(e.message);
      lease?.close();
      lease = null;
    }
  } else p.info("no lease registry configured (~/.compute-fleet/hub.json); running without a lease");
  // A PC slot is held for as long as the job runs on the PC (closed with the lease); placed elsewhere it goes now.
  if (pcSlot && chosen.place !== "pc") pcSlot.release();
  else if (pcSlot) lease = withBox(pcSlot, lease);
  // The hub (or a hub-less run) put the job on vps without the box having been asked: the box still has the last word,
  // and a box that does not admit it (full, or no answer) keeps it off vps.
  if (!box && !inlineBoxLease && chosen.place === "vps") {
    const way = boxWay(chosen);
    if (way === "inline") {
      inlineBoxLease = boxSpec(chosen);
      hop?.drop();
    } else if (way === "holder") {
      const got = await takeBox(chosen);
      if (got.type !== "placed") {
        lease?.close();
        return degraded(boxRefusal(got), chosen.place);
      }
      box = got;
      decision.lease = { by: "box", ms: Math.round(box.ms), jobs: box.jobs, usedCores: box.usedCores };
      lease = withBox(box, lease);
    }
  }
  // The hop now holds this job's vps lease, or it is not needed: a drop after a take changes nothing.
  hop?.drop();
  const ac = new AbortController();
  if (chosen.kind === "local") live?.listenForStop(() => {
    p.info("stop requested locally");
    ac.abort();
  });
  live?.setPlace(chosen.place, { remote: chosen.kind !== "local" });
  p.info(`${id} -> ${chosen.place}: ${chosen.why}${predictText(chosen)}`);
  const onOuterAbort = () => ac.abort();
  if (opts.signal?.aborted) onOuterAbort();
  opts.signal?.addEventListener("abort", onOuterAbort, { once: true });
  lease?.onStop(() => {
    p.info("stop requested through the hub");
    ac.abort();
  });
  // The hub keeps a lease across its restarts and the runner takes it back (hub.mjs openLease); when that fails for
  // good the job hears it here. On an exclusive place (a GPU, a warm VM) another job may be there now, so it stops.
  lease?.onLost?.((info) => {
    decision.leaseLost = info.reason;
    p.info(`LEASE LOST on ${chosen.place}: ${info.reason}${info.exclusive ? "; stopping, since this place takes one job at a time" : "; the job goes on, but the hub no longer counts it"}`);
    if (info.exclusive) ac.abort();
  });
  // The event flags, handed to the local supervisor as is; off this machine (remoteWatch) they are matched here.
  const events = { untilLog: opts.untilLog, untilPort: opts.untilPort, untilHttp: opts.untilHttp, failOn: opts.failOn, stall: opts.stall, spin: opts.spin, detach: opts.detach, sift: opts.sift, directExec: opts.directExec };
  const useRemoteSift = chosen.kind !== "local" && Boolean(opts.sift) && opts.sift !== false && process.env.COMPUTE_SIFT !== "0";
  const remoteSieve = useRemoteSift ? new OutputSieve() : null;
  let fired = null; // a remote job ended by an event: { code, reason, detail }
  const remoteWatch = remoteEvents(events, (f) => {
    if (fired || ac.signal.aborted) return;
    fired = f;
    p.info(`${f.reason}: ${f.detail}`);
    ac.abort();
  });

  let session = null;
  let tier = null;
  let ownSession = false;
  let borrowed = false; // the second Colab runner gave its place to this job
  let colabReused = false;
  let colabDead = false;
  let colabExtras = null;
  let knownHostsDir = null;
  let vm = null; // the GCP VM we opened or reused
  let vmName = null; // set while a create is in flight, so a stop mid-create still deletes it
  let gcpProject = null;
  let gcpSpec = null;
  let gcpReused = false;
  let gcpDead = false;
  let usdH = null;
  let heldFrom = null; // when the elastic place we opened started billing
  let heldMs = null;
  let sbx = null; // the Boat sandbox in use (new or reused)
  let ibSbx = null; // the InstaBox sandbox in use
  let boatRate = null;
  let boatWarm = false; // keep warm on clean exit when warm mode is on
  let boatReused = false; // reused an existing warm Boat VM (0 starts)
  let boatDead = false; // warm VM failed to answer ssh before syncing
  let cleanExit = false;
  const boatRunFn = opts.boat?.run ?? boatRun;
  const instaboxRunFn = opts.instabox?.run ?? instaboxRun;
  const warmStateFile = opts.boat?.warmStateFile ?? boatWarmStateFile();
  const warmEnabled = process.env.BOAT_WARM !== "0" && !opts.noWarm;
  let result = { code: 1, syncMs: null, runMs: null, outTgz: null };
  let yielded = null;
  let preempted = null; // { place, zone, how, ms }: Google reclaimed the Spot VM; the caller places the job again
  let outputAt = null; // { place, runDir?, kept? }: where output that did not come back lives (remote.mjs runOverSsh)
  let files = [];
  let inputs = null;
  let kept = [];
  let openMs = null;
  let closeStart;
  let readyMs = null;
  const tOpen = performance.now();
  try {
    // 2. Open the place.
    if (chosen.kind === "boat") {
      if (chosen.warm) {
        const planLeft = snap.boat?.billing?.planHoursLeft;
        sbx = { id: chosen.sandboxId, name: chosen.sandboxName ?? "" };
        openBoats.add(sbx.id);
        boatReused = true;
        boatWarm = warmEnabled && (planLeft == null || planLeft > BOAT_RESERVE_H + 10);
        heldFrom = Date.now();
        tier = chosen.spec?.type ?? null;
        boatRate = chosen.spec?.rate ?? 1;
        // busyJobs: an orphan sweep and exiting peers leave a shared warm VM alone while any job runs on it.
        markWarmJobBusy(sbx.id, id, heldFrom, warmStateFile, { type: tier, name: sbx.name });
        live?.setPlace(`boat:${sbx.id}`);
        p.info(`boat: reusing warm ${tier ? `${tier} ` : ""}VM ${sbx.id} (0 starts)`);
        await lease?.update({ place: `boat:${sbx.id}`, detail: chosen.spec ? `warm ${chosen.spec.type} ${chosen.spec.vcpu} vCPU/${chosen.spec.ramGb} GB` : "warm" });
      } else {
        let liveJobIds = null;
        let livePlaces = null;
        if (opts.hubCfg) {
          const ls = await listLeases(opts.hubCfg).catch(() => null);
          if (ls) {
            liveJobIds = new Set(ls.map((l) => l.id));
            livePlaces = new Set(ls.map((l) => l.place));
          }
        }
        const ts = Date.now();
        // Reuse the placement snapshot's billing/list when fresh (openBoat still runs boatGuard on it);
        // missing/stale readAtMs falls back to live reads inside openBoat. Absent on the warm-reuse path above,
        // which makes zero Boat CLI calls before the ssh run.
        const boatSnapshot = snap.boat?.billing || Array.isArray(snap.boat?.sandboxes)
          ? { billing: snap.boat.billing, sandboxes: snap.boat.sandboxes, readAtMs: snap.boat.readAtMs ?? snap.now }
          : undefined;
        const o = await (opts.boat?.open ?? openBoat)({
          need: opts.need,
          id,
          warm: warmEnabled,
          liveJobIds,
          livePlaces,
          run: boatRunFn,
          signal: ac.signal,
          log: p.info,
          warmStateFile,
          boatSnapshot,
        });
        if (o.ok) {
          sbx = o.sandbox;
          openBoats.add(sbx.id);
          boatWarm = Boolean((o.warm ?? isWarmPoolSandbox(o.sandbox)) && warmEnabled);
          heldFrom = ts;
          tier = o.spec.type;
          boatRate = o.spec.rate;
          live?.setPlace(`boat:${sbx.id}`);
          await lease?.update({ place: `boat:${sbx.id}`, detail: `${o.spec.type} ${o.spec.vcpu} vCPU/${o.spec.ramGb} GB` });
        } else {
          const next = opts.absorb || ac.signal.aborted ? null : candidates.slice(candidates.indexOf(chosen) + 1).find((c) => c.kind === "instabox" || c.kind === "colab" || c.kind === "gcp");
          if (!next) return degraded(`Boat: ${o.reason}`, chosen.place);
          p.info(`overflow: Boat ${o.reason}; trying ${next.place}: ${next.why}`);
          decision.overflow.push(`Boat ${o.reason}`);
          chosen = next;
          live?.setPlace(chosen.place);
          await lease?.update({ place: chosen.place, detail: "overflow from Boat" });
        }
      }
    }
    if (chosen.kind === "instabox") {
      const ts = Date.now();
      const instaboxSnapshot = snap.instabox?.usage
        ? { usage: snap.instabox.usage, readAtMs: snap.instabox.readAtMs ?? snap.now }
        : undefined;
      const o = await (opts.instabox?.open ?? openInstabox)({
        need: opts.need,
        id,
        run: instaboxRunFn,
        signal: ac.signal,
        log: p.info,
        instaboxSnapshot,
      });
      if (o.ok) {
        ibSbx = o.sandbox;
        openInstaboxes.add(ibSbx.id);
        heldFrom = ts;
        tier = o.spec ? `${o.spec.vcpus}c/${o.spec.ramGb}G` : "4c/8G";
        live?.setPlace(`instabox:${ibSbx.id}`);
        await lease?.update({ place: `instabox:${ibSbx.id}`, detail: `${tier} (${o.from ? `snapshot:${o.from}` : "universal"})` });
      } else {
        const next = opts.absorb || ac.signal.aborted ? null : candidates.slice(candidates.indexOf(chosen) + 1).find((c) => c.kind === "colab" || c.kind === "gcp");
        if (!next) return degraded(`InstaBox: ${o.reason}`, chosen.place);
        p.info(`overflow: InstaBox ${o.reason}; trying ${next.place}: ${next.why}`);
        decision.overflow.push(`InstaBox ${o.reason}`);
        chosen = next;
        live?.setPlace(chosen.place);
        await lease?.update({ place: chosen.place, detail: "overflow from InstaBox" });
      }
    }
    if (chosen.kind === "colab") {
      if (chosen.warm) {
        session = chosen.session;
        colabReused = true;
        tier = opts.need.gpu ? null : "CPU";
        markColabBusy(session, id);
        live?.setPlace(`colab:${session}`);
        p.info(`colab: reusing warm session ${session} (0s boot)`);
      }
      else {
        const ts = Date.now();
        borrowed = !opts.colabStart && (await lendSecondRunner());
        const start = () => (opts.colabStart ?? startSession)(`pool-${id.slice(3)}`, chosen.tiers, { highMem: chosen.highMem, signal: ac.signal, log: p.info });
        let st = await start();
        // Colab counts a session that just ended for up to a minute more.
        for (let i = 0; borrowed && !st.ok && i < 6 && !ac.signal.aborted; i++) {
          await new Promise((ok) => setTimeout(ok, 15_000));
          st = await start();
        }
        colabExtras = st.settled; // the tiers that lost the race are stopped as their answers come in
        if (!st.ok) {
          if (!opts.colabStart) {
            for (const t of st.tried || []) {
              if (isCapacityError(t.message)) recordColabBackoff(t.tier, t.message);
            }
          }
          const why = `Colab has no capacity for ${chosen.tiers.join(", ")} (${st.tried.map((t) => `${t.tier}: ${t.message.slice(0, 60)}`).join("; ")})`;
          const next = opts.absorb || ac.signal.aborted ? null : candidates.slice(candidates.indexOf(chosen) + 1).find((c) => c.kind === "gcp");
          if (!next) return degraded(why, chosen.place);
          p.info(`overflow: ${why}; trying ${next.place}: ${next.why}`);
          chosen = next;
          live?.setPlace(chosen.place);
          await lease?.update({ place: chosen.place, detail: "overflow from Colab" });
        } else {
          if (!opts.colabStart) clearColabBackoff(st.tier);
          session = st.session;
          ownSession = true;
          tier = st.tier;
          heldFrom = ts;
          markColabBusy(session, id);
          live?.setPlace(`colab:${session}`);
          await lease?.update({ place: `colab:${session}`, detail: st.tier });
        }
      }
    }
    if (chosen.kind === "gcp") {
      if (chosen.warm && chosen.vm) {
        vm = { ...chosen.vm };
        gcpProject = vm.project;
        gcpSpec = { machine: vm.machine, ramGb: vm.ramGb, vcpu: vm.vcpu, tier: null };
        gcpReused = true;
        heldFrom = Date.now();
        usdH = chosen.usdH ?? vm.usdH ?? 0.045;
        tier = vm.machine ?? "e2-standard-2";
        markGcpWarmBusy(vm.name, id);
        live?.setPlace(`gcp:${vm.name}`);
        p.info(`gcp: reusing warm Spot VM ${vm.name} (${vm.machine ?? "CPU"} in ${vm.zone}, 0s boot)`);
        await lease?.update({ place: `gcp:${vm.name}`, detail: `warm ${vm.machine ?? "CPU"} ${vm.zone}` });
      } else {
        let liveJobIds = null;
        if (opts.hubCfg) liveJobIds = await listLeases(opts.hubCfg).then((ls) => new Set(ls.map((l) => l.id)), () => null);
        vmName = `pool-${id.replace(/^cj-/, "")}`;
        gcpProject = opts.gcp?.project ?? loadGcpConfig().project;
        heldFrom = Date.now();
        const o = await (opts.gcp?.open ?? openGcp)({
          need: opts.need,
          id,
          hours: opts.gcpHours,
          liveJobIds,
          pubKey: opts.gcp?.pubKey ?? (ensurePoolKey(), readFileSync(`${POOL_KEY}.pub`, "utf8")),
          run: opts.gcp?.run ?? gcloudRun,
          ...(opts.gcp?.cfg ? { cfg: opts.gcp.cfg } : opts.gcp?.project ? { cfg: { ...loadGcpConfig(), project: opts.gcp.project } } : {}),
          ...(opts.gcp?.officialCredits !== undefined ? { officialCredits: opts.gcp.officialCredits } : {}),
          signal: ac.signal,
          log: p.info,
          avoidZones: opts.gcpAvoidZones ?? [],
          // One launch at a time from its spend reading to its create: this machine's lock, and the hub's for others.
          budgetLock: opts.gcp?.budgetLock ?? gcpBudgetLock({ hubCfg: opts.hubCfg, jobId: id, open: opts.openLease, hubDown: hubDownRecently }),
        });
        if (!o.ok) return degraded(`GCP: ${o.reason}`, chosen.place);
        vm = { ...o.vm, project: o.project };
        gcpSpec = o.spec;
        openVms.add(vm);
        usdH = o.usdH;
        tier = o.spec.tier ?? o.spec.machine;
        live?.setPlace(`gcp:${vm.name}`);
        await lease?.update({ place: `gcp:${vm.name}`, detail: `${o.spec.machine} ${vm.zone} ~$${o.usdH.toFixed(3)}/h` });
      }
    }

    openMs = performance.now() - tOpen;
    // 3. Workspace.
    const useFleetSsh = chosen.kind === "fleet" && Boolean(chosen.ssh) && !opts.fetchImpl;
    const remote = SNAPSHOT_KINDS.has(chosen.kind) || useFleetSsh;
    let ws = null;
    let remoteCwd = "";
    let commandStarted = null;
    let remoteCmd = cross?.cmd ?? linuxCmd;
    const collectInputs = async (cache, inline = false) => {
      if (!ws || literalScript) return null;
      try {
        return await workspaceInputs(ws, opts.cwd, remoteCmd, { ...opts.repairInputs, cache, inline, signal: ac.signal });
      } catch (error) {
        p.err("compute: could not prepare command inputs: " + error.message);
        return { error };
      }
    };
    if (remote && opts.sync) {
      // ms is the snapshot's own time; started early, it may already be done by now.
      const g = opts.workspace ? { ws: opts.workspace, ms: 0 } : await (gitSnap ?? timedGitSnapshot(opts.cwd));
      const ts = performance.now();
      ws = g.ws ?? snapshotWorkspace(opts.cwd);
      inputs = await collectInputs(inputHost(chosen));
      if (inputs?.error) return degraded(inputs.error.message, chosen.place, false);
      p.info(describeWorkspace(ws, g.ms + performance.now() - ts));
    } else if (chosen.kind === "fleet" && !useFleetSsh && opts.sync) {
      // A fleet machine without direct SSH keeps no git store, so it gets every file (ignored ones left out) in one bundle.
      const ts = performance.now();
      ws = workspaceRoot(opts.cwd);
      inputs = await collectInputs(false, true);
      if (inputs?.error) return degraded(inputs.error.message, chosen.place, false);
      ws = snapshotWorkspace(opts.cwd, { workspace: ws, inputs });
      p.info(describeWorkspace(ws, performance.now() - ts));
      if (ws.tgz.length > FLEET_MAX_WORKSPACE) return degraded(`workspace is ${(ws.tgz.length / 1e6).toFixed(0)} MB gz, over the ${FLEET_MAX_WORKSPACE / 1e6} MB a fleet machine takes through the hub`, chosen.place, false);
    }
    remoteCmd = inputs?.cmd ?? remoteCmd;
    // A fresh runner also needs the packages when a project script invokes Blood indirectly.
    const workerCommand = (line) => {
      recordCommand(line);
      if (chosen.kind === "door") return prepareBlood(line, true);
      return ws ? prepareBlood(line) : line;
    };
    const remoteOuts = [...new Set([...opts.outs, ...(inputs?.outs ?? [])])];
    if (inputs?.count) p.info(`command inputs: ${inputs.count} file(s)${inputs.siblings ? " including sibling working files" : ""}`);

    // 4. Run.
    if (chosen.kind === "local") {
      const cmd = commandLine(opts.localCmdParts ?? opts.cmdParts);
      recordCommand(cmd);
      // On the local PC the job yields mid-run: a game starting (or, on the GPU, a hot card) stops it; the place check only ran at start.
      let watch = null;
      const yieldAc = new AbortController();
      let yieldRequest = null;
      let gpu = null;
      let repointed = null;
      if (chosen.place === "pc:gpu" && opts.gpuBroker) {
        const label = opts.label ?? cmd.slice(0, 60);
        gpu = await acquireGpu({ jobId: id, label, pid: process.pid, summary: cmd.slice(0, 200), graceMs: opts.gpuGraceMs, wait: opts.gpuWait, timeoutMs: opts.gpuWaitTimeoutMs }, { url: opts.gpuBrokerUrl, signal: ac.signal });
        if (gpu.state === "granted") p.info(`gpu broker: RTX 3070 leased in ${gpu.ms ?? "?"} ms${gpu.yielded.length ? `; ${gpu.yielded.join(", ")} unloaded for it` : ""}`);
        else if (gpu.state === "absent") p.info(`gpu broker not running (${gpu.error}); running without it`);
        else if (!ac.signal.aborted) {
          yielded = `RTX 3070 busy: ${gpu.detail}`;
          p.info(`stopped: ${yielded} (exit ${EXIT_YIELD}; rerun and it goes to the next place)`);
        }
      }
      if (gpu?.state === "refused") {
        // Nothing ran.
      } else if ((chosen.place === "pc:gpu" || chosen.place === "pc") && opts.probePc) {
        const onGpu = chosen.place === "pc:gpu";
        const every = opts.yieldPollMs ?? 3000;
        let busy = false;
        watch = setInterval(async () => {
          if (busy || ac.signal.aborted || yieldAc.signal.aborted) return;
          busy = true;
          try {
            const why = yieldReason(await opts.probePc({ watch: true, gpu: onGpu }), Number(process.env.COMPUTE_GPU_MAX_TEMP_C) || PC_GPU_MAX_TEMP_C, { gpu: onGpu, cores: need.cores || 1 });
            if (why && watch && !ac.signal.aborted) {
              yieldRequest = why;
              yieldAc.abort();
            }
          } catch {}
          busy = false;
        }, every);
      }
      try {
        if (gpu?.state !== "refused") {
          const onSpawn = gpu?.state === "granted" ? (pid) => (repointed = repointGpu({ jobId: id, pid }, { url: opts.gpuBrokerUrl })) : undefined;
          const env = { ...process.env, COMPUTE_JOB_ID: id, COMPUTE_PLACE: chosen.place };
          const winLimits = process.platform === "win32" ? winJobLimits({ env }) : null;
          const built = opts.supervise === false ? { ok: false, error: "supervise: false" } : process.platform === "win32" ? ensureWinSupervise() : { ok: true };
          if (!built.ok && (events.stall || events.spin)) return degraded(`cannot enforce ${events.stall ? "--stall" : "--spin"} without a supervisor (${built.error})`, chosen.place, false);
          if (!built.ok && opts.supervise !== false) p.info(`supervisor unavailable (${built.error}); running unsupervised`);
          if (built.ok) {
            if (winLimits) p.info(`os-clamp: Job Object kill-on-close, RAM ${winLimits.ramMb} MB; normal priority, no CPU cap`);
            const onEvent = (ev) => ev.t === "stat" && live?.stat(ev);
            // Direct-exec fast path for local jobs with no declared needs/setup: skip bash preflight wrapping so simple
            // commands launch straight via CreateProcess/execvp (0 ms pwsh/bash boot).
            const directCandidate = !hasDeclaredNeeds(need) && !opts.task?.setup && opts.directExec !== false && Boolean(tryDirectExec(cmd, { cwd: opts.cwd, env }));
            const localCmd = directCandidate ? cmd : preflighted(cmd, process.platform !== "win32" || Boolean(windowsBash()));
            const r = await supervise({ cmd: localCmd, cwd: opts.cwd, env, limits: chosen.limits ?? null, winLimits, signal: ac.signal, yieldSignal: yieldAc.signal, out: p.out, err: p.err, onSpawn, onEvent, info: p.info, prestart: opts.prestart, ...events });
            // The kernel's whole-tree accounting (Job Object / cgroup) is the job's cost, pc and pc:gpu alike.
            const cpu = r.acct?.userS != null ? { userS: r.acct.userS, sysS: r.acct.kernelS } : null;
            result = { code: r.code, yielded: r.yielded, poolFailure: r.reason === "cgroup-setup", syncMs: 0, runMs: r.ms, outTgz: null, sup: r, cpu, acct: r.acct, winLimits };
            describeSupervised(r, p.info);
          } else result = await runLocal({ cmd: preflighted(cmd, process.platform !== "win32" || Boolean(windowsBash())), cwd: opts.cwd, env, signal: ac.signal, yieldSignal: yieldAc.signal, out: p.out, err: p.err, onSpawn });
          if (result.yielded) {
            yielded = yieldRequest;
            p.info(`stopped: ${yielded}; yielding ${chosen.place} to its owner (exit ${EXIT_YIELD})`);
          }
        }
      } finally {
        clearInterval(watch);
        watch = null;
        if (gpu?.state === "granted") {
          await repointed;
          const rel = await releaseGpu({ jobId: id }, { url: opts.gpuBrokerUrl });
          const brokerExit = process.platform === "win32" ? result.code === 1 : result.sup?.rootExit === 137 || result.signal === "SIGKILL";
          if (!ac.signal.aborted && rel?.revoked && rel.cut && brokerExit && (!result.sup || result.sup.reason === "exit")) {
            yielded = rel.revoked;
            p.info(`stopped: ${rel.revoked}; yielding the local GPU to its owner (exit ${EXIT_YIELD})`);
          } else if (rel?.revoked) p.info(`gpu broker: ${rel.revoked}`);
          else p.info(`gpu broker: RTX 3070 released${rel?.resumed?.length ? `; ${rel.resumed.join(", ")} loading again` : ""}`);
        }
      }
    } else if (chosen.kind === "fleet" && !useFleetSsh) {
      const fleetNode = (snap.fleetNodes || []).find((n) => n.id === chosen.nodeId);
      const fleetBash = nodeOs(fleetNode) !== "windows";
      if (fleetBash && cross?.builds.length) return degraded("this worker cannot return Windows build products without SSH", chosen.place);
      if (fleetBash && linuxNorm.changes.length) p.info(`os-normalize [${normMode}] (${linuxNorm.changes.join(", ")}): ${linuxNorm.cmd.slice(0, 200)}`);
      const fleetCmd = fleetBash ? remoteCmd : windowsCommandLine(opts.cmdParts);
      const launch = preflighted(fleetBash ? workerCommand(fleetCmd) : recordCommand(fleetCmd), fleetBash, fleetCmd);
      const binPath = fleetBash && inputs?.bin.length ? `export PATH="$PWD"/${shQuote(path.posix.relative(ws.remoteRel, ".compute-bin"))}:"$PATH"\n` : "";
      result = await runOnFleetNode(opts.hubCfg, chosen.nodeId, id, binPath + launch, { ...p, out: remoteWatch.out(p.out), err: remoteWatch.out(p.err) }, ac.signal, { ws, outs: remoteOuts, fetchImpl: opts.fetchImpl, kind: chosen.gpu ? "gpu" : "cpu" });
    } else {
      const nonce = randomBytes(8).toString("hex");
      let sshArgs;
      let env = process.env;
      const cwdMarker = `__CW_${nonce}_CWD `;
      const startMarker = `__CW_${nonce}_COMMAND`;
      commandStarted = opts.preflight === false ? null : false;
      const noteErr = (l) => {
        if (l.startsWith(cwdMarker)) { remoteCwd = l.slice(cwdMarker.length); return true; }
        if (l === startMarker) { commandStarted = true; return true; }
        return false;
      };
      let errLine = p.err;
      let transport = {};
      if (chosen.kind === "boat") {
        // `boat ssh <id>` carries stdin through untouched; its own exit line for a non-zero command is noise (the marker has the code).
        sshArgs = [sbx.id];
        env = { ...process.env, BOAT_NO_UPDATE: "1" };
        transport = { transport: opts.boat?.transport ?? [findBoat() ?? "boat", "ssh"] };
        errLine = (l) => (/^\{"error":"ssh command exited with status/.test(l) ? null : p.err(l));
      } else if (chosen.kind === "instabox") {
        sshArgs = [ibSbx.id, "--no-paste", "--"];
        const apiKey = resolveInstaboxApiKey();
        env = {
          ...process.env,
          ...(apiKey ? { INSTABOX_API_KEY: apiKey } : {}),
          INSTABOX_NO_UPDATE_CHECK: "1",
          INSTABOX_NO_TELEMETRY: "1",
          INSTABOX_QUIET: "1",
        };
        transport = { transport: opts.instabox?.transport ?? [findInstabox() ?? "instabox", "ssh"] };
      } else if (chosen.kind === "colab") {
        knownHostsDir = mkdtempSync(path.join(os.tmpdir(), "compute-kh-"));
        const kh = path.join(knownHostsDir, "known_hosts").replace(/\\/g, "/");
        sshArgs = colabSshArgs(session, kh);
        env = colabEnv();
        if (opts.colab?.transport) transport = { transport: opts.colab.transport };
        const tr = performance.now();
        const ready = await waitSshReady(sshArgs, "true", ac.signal, opts.colab?.transport, {
          env,
          maxAttempts: colabReused ? 2 : 5,
          makeArgs: (i) => colabSshArgs(session, kh, { force: i > 0 }),
        });
        readyMs = performance.now() - tr;
        if (!ready.ok) {
          if (colabReused) {
            colabDead = true;
            forgetColabWarm(session);
          }
          return degraded(`Colab ${session} never answered ssh: ${ready.out.slice(-200)}`, chosen.place);
        }
        if (ready.attempts > 1) p.info(`colab: ${session} ssh ready after ${ready.attempts} attempts (${secs(performance.now() - tr)})`);
      } else if (chosen.kind === "gcp") {
        knownHostsDir = mkdtempSync(path.join(os.tmpdir(), "compute-kh-"));
        sshArgs = gcpSshArgs(vm.ip, POOL_KEY.replace(/\\/g, "/"), path.join(knownHostsDir, "known_hosts").replace(/\\/g, "/"));
        if (!gcpReused) {
          const tr = performance.now();
          const ready = await waitSshReady(sshArgs, readyCommand(Boolean(opts.need.gpu)), ac.signal, opts.gcp?.transport);
          readyMs = performance.now() - tr;
          if (!ready.ok) {
            // A Spot VM reclaimed while it booted is not a place that cannot run the job: the caller places it again.
            if (!ac.signal.aborted && (await wasPreempted({ name: vm.name, zone: vm.zone, project: vm.project, run: opts.gcp?.run ?? gcloudRun }))) {
              preempted = { place: `gcp:${vm.name}`, zone: vm.zone, how: "while it booted", ms: performance.now() - t0 };
              return { ...degraded(`GCP Spot VM ${vm.name} was reclaimed by Google ${preempted.how}`, chosen.place), preempted };
            }
            return degraded(`GCP VM ${vm.name} never answered ssh: ${ready.out.slice(-200)}`, chosen.place);
          }
          p.info(`gcp: ${vm.name} booted and reachable in ${secs(performance.now() - tr)} (${ready.out.split(/\r?\n/).filter(Boolean).join(", ")})`);
        } else {
          readyMs = 0;
        }
      } else if (chosen.kind === "door") sshArgs = chosen.sshArgs;
      else sshArgs = ["-o", "BatchMode=yes", "-o", "ServerAliveInterval=15", "-o", "ServerAliveCountMax=8", chosen.ssh];
      if (linuxNorm.changes.length) p.info(`os-normalize [${normMode}] (${linuxNorm.changes.join(", ")}): ${linuxNorm.cmd.slice(0, 200)}`);
      if (cross) {
        crossUsed = cross;
        p.info(`cargo: ${chosen.place} runs Linux, so it builds for this PC's target ${cross.target} with ${cross.needs[0].tool}: ${cross.cmd.slice(0, 200)}`);
      }
      // A place that goes with its job sends a run dir nobody collected to the Fleet Hub before it goes, with a token
      // that can write only this job's copy (runs.mjs; `compute collect <id>` reads it from anywhere).
      let upload = opts.upload ?? null;
      if (!upload && opts.hubCfg && ["gcp", "boat", "instabox", "colab"].includes(chosen.kind)) {
        upload = await runUploadToken(opts.hubCfg, id).catch((e) => {
          p.info(`hub: no upload token for ${id} (${e.message}); if nobody collects this job, its output goes with ${chosen.place}`, true);
          return null;
        });
      }
      if (opts.inputFile || inputs?.files.size) {
        if (!inputHost(chosen)) throw Error("Refusing to transfer inputs to an unconfigured host");
        const start = performance.now();
        const pinned = opts.inputFile ? readInputs(opts.inputFile) : new Map();
        for (const [hash, file] of inputs?.files ?? []) pinned.set(hash, file);
        const transfer = await syncInputs(pinned, sshArgs, ac.signal, p.info);
        decision.inputs = { ...transfer, ms: Math.round(performance.now() - start) };
      }
      const script = remoteScript({
        upload,
        startAck: true,
        // Boat, Colab and GCP machines end with their job; anywhere else its caller has this long to come back after a dropped connection.
        graceS: ["door", "ssh", "fleet"].includes(chosen.kind) ? 10 : 0,
        id,
        nonce,
        tarBytes: ws?.tgz.length ?? 0,
        cmd: (chosen.kind === "door" ? DOOR_PATH : "") + (opts.inputFile ? 'export COMPUTE_INPUTS="$HOME/.cache/compute-pool/inputs-v1"\n' : "") +
          preflighted(workerCommand(remoteCmd), true, crossUsed ? linuxCmd : remoteCmd, `printf '%s\\n' ${shQuote(startMarker)} >&2`),
        builds: crossUsed?.builds ?? [],
        inputs,
        reportCwd: Boolean(ws),
        rel: ws?.rel ?? "",
        outs: remoteOuts,
        limits: chosen.limits ?? null,
        git: ws?.head ? { key: ws.key, head: ws.head, branch: ws.branch, origin: ws.origin, user: ws.user, deleted: ws.deleted, named: ws.name?.(remoteCmd) ?? [] } : null,
        stat: Boolean(events.stall || events.spin),
        ...(inlineBoxLease ? { boxLease: inlineBoxLease } : {}),
        // A holder's vps lease dies with this process (the mux cancels the holder); the job's supervisor takes it over.
        ...(box && chosen.place === "vps" ? { boxLeaseHeld: true } : {}),
        // A GCP VM exists for this job alone: it powers itself off once the job's connection is gone, and says when
        // Google reclaims it (gcp.mjs gcpEndHost, GCP_PREEMPTED_URL). A test transport gets neither unless it asks.
        ...(chosen.kind === "gcp" && {
          endHost: opts.gcp?.endHost ?? (opts.gcp?.transport ? "" : gcpEndHost(vm.name)),
          preemptUrl: opts.gcp?.preemptUrl ?? (opts.gcp?.transport ? "" : GCP_PREEMPTED_URL),
        }),
      });
      const onStat = (s) => (live?.stat(s), remoteWatch.stat(s));
      const onLeased = inlineBoxLease
        ? (info) => {
            decision.lease = { by: "remote-start", ms: Math.round(info.ms), jobs: info.jobs, usedCores: info.usedCores, ...(hopViewMs != null && { hopMs: Math.round(hopViewMs) }) };
            p.info(`vps lease taken in remote START in ${Math.round(info.ms)} ms (${info.jobs} other pool job(s) there, ${info.usedCores} cores)`);
            // A job the hub placed on vps already holds its hub lease (lease=box); only a job the hub never saw reports.
            if (!lease && opts.hubCfg && downFor == null) {
              lease = (opts.reportLease ?? reportLease)(opts.hubCfg, leaseJob(true), asCandidate(chosen));
              lease?.onStop(() => {
                p.info("stop requested through the hub");
                ac.abort();
              });
            }
          }
        : undefined;
      const onSynced = (ms) => p.info(`connected${ws ? " and synced" : ""} in ${secs(ms)}; running`);
      const onHave = () => p.info(`git: ${ws.head.slice(0, 9)} already on ${chosen.place}, sending only changed files`);
      const onNeed = (tips) => {
        const tp = performance.now();
        const { objects, pack } = ws.packFor(tips);
        p.info(`git: ${chosen.place} lacks ${ws.head.slice(0, 9)}; sending ${objects} objects, ${(pack.length / 1e6).toFixed(2)} MB (packed in ${secs(performance.now() - tp)})`);
        return pack;
      };
      if (chosen.kind === "gcp" && opts.gcp?.transport) transport = { transport: opts.gcp.transport };
      // The run alone stops on a reclaim notice (the job, its VM delete and the receipt still follow).
      const runAc = new AbortController();
      const onJobAbort = () => runAc.abort();
      ac.signal.addEventListener("abort", onJobAbort, { once: true });
      if (ac.signal.aborted) runAc.abort();
      let notice = false;
      const onPreempted = () => {
        if (notice || ac.signal.aborted) return;
        notice = true;
        p.info(`gcp: Google is reclaiming Spot VM ${vm?.name ?? chosen.place} (preemption notice); stopping this run to place it again`);
        runAc.abort();
      };
      // The job lives exactly as long as this compute: this machine's compute-daemon holds it, and if this process
      // dies before release (SIGKILL included) the daemon stops the job and collects its output (owner-watch.mjs).
      // A test transport is a place the daemon cannot reach, so it is held only through the opts.owner seam.
      const faked = Boolean(opts.gcp?.transport || opts.boat?.transport || opts.instabox?.transport || opts.colab?.transport);
      let hold = null;
      if (chosen.kind !== "door" && (opts.owner || (!faked && !isRealCloudBlocked()))) {
        const ownerPlace = chosen.kind === "gcp" ? { kind: "gcp", ip: vm.ip } : chosen.kind === "boat" ? { kind: "boat", sbx: sbx.id, del: !boatWarm } : chosen.kind === "colab" ? { kind: "colab", session } : { kind: "vps", host: chosen.ssh };
        const cache = script.match(/^C="([^"]*)"$/m)?.[1];
        hold = await holdOwnership({ id, nonce, cache, place: opts.owner?.place ?? ownerPlace, label: `${chosen.place}: ${cmd.slice(0, 80)}` }, opts.owner?.port ? { port: opts.owner.port } : {});
        if (!hold.held) p.info(`${hold.why}: if this compute is killed, its job on ${chosen.place} runs to its end${upload ? " and its output goes to the Fleet Hub" : ""}`, true);
      }
      try {
        // A dropped connection reconnects to collect the job (remote.mjs); a Spot VM Google reclaimed has nothing left to reach.
        let reclaimed = null;
        const canReconnect = chosen.kind === "gcp" ? async () => !(notice || (reclaimed ??= await wasPreempted({ name: vm.name, zone: vm.zone, project: vm.project, run: opts.gcp?.run ?? gcloudRun }))) : undefined;
        const remoteOut = remoteSieve ? (l) => (keep(tail, l), live?.output(l), remoteSieve.pushLine(l)) : p.out;
        const remoteErr = remoteSieve ? (l) => (keep(tail, l), keep(stderr, l), live?.output(l), remoteSieve.pushLine(l)) : errLine;
        const watchedErr = remoteWatch.out(remoteErr);
        const tgz = inputs?.tgz ? Buffer.concat([ws.tgz, inputs.tgz]) : ws?.tgz;
        result = await runOverSsh({ id, sshArgs, script, tgz, env, signal: runAc.signal, out: remoteWatch.out(remoteOut), err: (l) => { if (!noteErr(l)) watchedErr(l); }, info: p.info, onStat, onSynced, onHave, onNeed, onPreempted, onLeased, canReconnect, ...transport });
        if (remoteSieve) {
          const sum = remoteSieve.summary(fired?.code ?? result.code ?? 1, result.runMs ?? performance.now() - t0);
          for (const sl of sum.trimEnd().split("\n")) p0.out(sl);
        }
        if (reclaimed) result.preemptedSeen = true;
        // Collected, stopped, or given up as unreachable: this compute is done with the job (on a throw it stays held,
        // so the daemon still takes it when this process ends).
        hold?.release();
      } finally {
        ac.signal.removeEventListener("abort", onJobAbort);
      }
      if (result.boxFull) {
        const full = `${chosen.place} ${result.boxFull}`;
        p.info(`overflow: ${full}`);
        decision.overflow.push(full);
        return degraded(full, snap.deferredPlaces?.length ? null : chosen.place);
      }
      // The connection broke before the command's exit marker: ask GCP once whether it reclaimed the VM.
      if (chosen.kind === "gcp" && !ac.signal.aborted && (notice || result.preemptedSeen || (!result.exited && (await wasPreempted({ name: vm.name, zone: vm.zone, project: vm.project, run: opts.gcp?.run ?? gcloudRun }))))) {
        preempted = { place: `gcp:${vm.name}`, zone: vm.zone, how: result.syncMs == null ? "before the job started" : `${secs(performance.now() - t0)} into the job`, ms: performance.now() - t0 };
      }
      if (chosen.kind === "boat" && boatReused && !ac.signal.aborted && result.syncMs == null && result.runMs == null && result.code !== 0) {
        boatDead = true;
        return degraded(`warm Boat VM ${sbx.id} unreachable (ssh exit ${result.transportCode ?? result.code})`, chosen.place);
      }
      if (chosen.kind === "door" && !ac.signal.aborted && !result.exited && result.code !== 0) {
        // The session died, before the job or under it: this job starts over elsewhere.
        return degraded(`the Colab session went away ${result.syncMs == null ? "before the job started" : `${secs(performance.now() - t0)} into the job`} (ssh exit ${result.transportCode ?? result.code})`, chosen.place);
      }
      if (chosen.kind === "colab" && colabReused && !ac.signal.aborted && result.syncMs == null && result.runMs == null && result.code !== 0) {
        colabDead = true;
        forgetColabWarm(session);
        return degraded(`warm Colab session ${session} unreachable/busy (ssh exit ${result.transportCode ?? result.code})`, chosen.place);
      }
      if (chosen.kind === "gcp" && gcpReused && !ac.signal.aborted && !preempted && result.syncMs == null && result.runMs == null && result.code !== 0) {
        gcpDead = true;
        forgetGcpWarm(vm.name);
        return degraded(`warm GCP VM ${vm.name} unreachable (ssh exit ${result.transportCode ?? result.code})`, chosen.place);
      }
      if (result.transportCode === 255 && result.syncMs == null && !preempted) p.info("degraded: ssh could not reach the place");
      // Where the full output lives when it did not all come back: a run dir never collected, paths auto-back left.
      if (result.runDir) p.info(`job ${id}'s log, exit and outputs were not collected; they are in ${result.runDir} on ${chosen.place}${upload ? ", which sends them to the Fleet Hub before it goes: `compute collect " + id + "`" : vm || sbx ? " (deleted with it)" : ""}`, true);
      if (result.reattached) p.info(`reconnected ${result.reattached.length} time(s) after the connection dropped: ${result.reattached.map((r) => `${r.reached ? (r.exited ? "collected" : "reached") : "unreachable"} in ${secs(r.ms)}`).join(", ")}`);
      outputAt = result.runDir || result.kept ? { place: chosen.place, ...(result.runDir && { runDir: result.runDir }), ...(result.kept && { kept: result.kept }) } : null;
    }
    result.remoteCwd = remoteCwd;
    result.commandStarted = commandStarted;

    // 5. Bring --out files and the files a git job changed back.
    let buildProducts = 0;
    if (result.outTgz?.length) {
      const dest = ws ? path.join(ws.root, ws.rel) : opts.cwd;
      const conflictDir = opts.conflictDir ?? statePath("kept", id);
      const back = await applyOutputs(result.outTgz, { dest, root: ws?.root ?? dest, conflictDir, builds: crossUsed?.builds ?? [] });
      files = [...back.outs, ...back.auto];
      kept = back.kept;
      buildProducts = back.built.length;
      const list = (xs) => `${xs.slice(0, 8).join(", ")}${xs.length > 8 ? ", ..." : ""}`;
      if (back.outs.length) p.info(`pulled back ${back.outs.length} --out file(s), ${(result.outTgz.length / 1e3).toFixed(1)} KB gz: ${list(back.outs)}`);
      if (back.auto.length) p.info(`brought back ${back.auto.length} file(s) the job changed: ${list(back.auto)}`);
      if (back.built.length) p.info(`brought back ${back.built.length} build product(s) where a build on this PC puts them: ${list(back.built.map((b) => `${path.relative(opts.cwd, b.path)} (${(b.bytes / 1e6).toFixed(1)} MB)`))}`);
      for (const k of kept) {
        p.info(k.reason ? `kept your checkout untouched (${k.reason}); the job's copy of ${k.path} is at ${k.saved}` : `kept your edit of ${k.path} (changed here while the job ran); the job's copy is at ${k.saved}`, true);
      }
    }
    if (result.code === 0 && crossUsed?.builds.length && buildProducts === 0) {
      p.info("cargo succeeded remotely but no Windows build product was written locally; see the build and output diagnostics above", true);
      result.code = 1;
    }
    cleanExit = true;
  } finally {
    closeStart = performance.now();
    // 6. Close: keep CPU Colab runtimes warm (up to COLAB_MAX_WARM, 10m idle reap); stop paid GPU runtimes immediately unless --keep.
    if (session) {
      clearColabBusy(session, id);
      const isCpuColab = !opts.need.gpu && (tier === "CPU" || (!tier && colabReused));
      const keepColabWarm = isCpuColab && cleanExit && !ac.signal.aborted && !colabDead && !borrowed && !opts.noWarm && process.env.COMPUTE_COLAB_WARM !== "0";
      if (keepColabWarm) {
        touchColabWarm(session, { tier: "CPU", highMem: Boolean(chosen.highMem) });
        p.info(`kept Colab CPU session ${session} warm (0.26 CU/h; reused by next job, auto-reaped after 10m idle)`);
        if (!opts.colab?.transport) await reapIdleColabWarm({ keepSession: session, log: p.info }).catch(() => {});
      } else if (ownSession) {
        if (opts.keep) p.info(`kept Colab session ${session} warm (--keep); the next --need job reuses it, \`colab stop -s ${session}\` ends it`);
        else {
          const ts = performance.now();
          const r = await stopSession(session);
          forgetColabWarm(session);
          p.info(r.ok ? `stopped Colab session ${session} (${secs(performance.now() - ts)})` : `could not stop Colab session ${session}: ${r.out.slice(0, 160)}`);
        }
      }
    }
    if (borrowed) giveBack();
    // Keep at most GCP_MAX_WARM=1 healthy CPU Spot VM warm for 7m idle (with VM-side self-poweroff + client reap);
    // paid GPU VMs, aborted/preempted/dead runs, and mock unit tests always delete immediately.
    const gcpRun = opts.gcp?.run ?? gcloudRun;
    let gcpTouched = false;
    if (vm) {
      const gcpWarmEligible =
        !opts.need.gpu &&
        !gcpSpec?.tier &&
        cleanExit &&
        !ac.signal.aborted &&
        !preempted &&
        !gcpDead &&
        !opts.noWarm &&
        process.env.COMPUTE_GCP_WARM !== "0" &&
        (opts.gcp?.warm === true || (!opts.gcp?.open && !opts.gcp?.run));
      if (gcpWarmEligible) {
        openVms.delete(vm);
        touchGcpWarm(vm, { spec: gcpSpec, usdH });
        // Arm VM-side idle self-poweroff so even a dead client never leaks billing past GCP_WARM_IDLE_S (7m).
        if (!opts.gcp?.transport) {
          const nullKh = process.platform === "win32" ? "NUL" : "/dev/null";
          const armArgs = gcpSshArgs(vm.ip, POOL_KEY.replace(/\\/g, "/"), nullKh);
          const arm = spawn("ssh", [...armArgs, `nohup sh -c 'sleep ${GCP_WARM_IDLE_S} && sudo -n poweroff' </dev/null >/dev/null 2>&1 & echo $! > /tmp/.cw-idle.pid`], { stdio: "ignore", windowsHide: true });
          arm.unref();
        }
        p.info(`kept GCP Spot CPU VM ${vm.name} warm (0s boot on next job; auto-poweroff after ${Math.round(GCP_WARM_IDLE_S / 60)}m idle)`);
        await reapIdleGcpWarm({ keepName: vm.name, run: gcpRun, log: p.info }).catch(() => {});
      } else {
        if (opts.keep && !gcpWarmEligible) p.info("--keep does not keep GPU or unhealthy GCP VMs; deleting");
        const ts = performance.now();
        const r = await deleteVm({ name: vm.name, zone: vm.zone, project: vm.project, run: gcpRun });
        openVms.delete(vm);
        forgetGcpWarm(vm.name);
        gcpTouched = true;
        p.info(r.gone ? `deleted GCP VM ${vm.name} (${secs(performance.now() - ts)}); 0 left from this job` : `could NOT confirm GCP VM ${vm.name} is gone (${r.out}); it deletes itself at its max-run-duration, and the next GCP job sweeps it`);
      }
    } else if (vmName && gcpProject) {
      const gone = await deleteByName({ name: vmName, project: gcpProject, run: gcpRun }).catch(() => []);
      if (gone.length) {
        gcpTouched = true;
        p.info(`deleted GCP VM left by a stopped create: ${gone.join(", ")}`);
      }
    }
    if (gcpTouched && opts.hubCfg && !opts.gcp?.open && !opts.gcp?.run && hubDownRecently() == null) {
      // Refresh live GCP inventory + push to Fleet Hub so deleted pool VMs never linger as stale ghosts on the dashboard.
      try {
        const inv = await gcpInventory();
        writeGcpStatus(inv);
        await hubFetch(opts.hubCfg, "/api/pool/snapshot", { method: "POST", body: JSON.stringify(gcpHubPayload(inv)) });
      } catch {}
    }
    // Keep a healthy warm Boat VM alive (up to BOAT_MAX_WARM) so subsequent jobs reuse it with 0 starts; delete immediately on abort, BOAT_WARM=0, low hours, or dead SSH.
    if (sbx) {
      let keepWarm = boatWarm && cleanExit && !boatDead && !ac.signal.aborted; // no-warm-cache: ok (Boat free-start rate-limit VM reuse; avoids paid start overage)
      let overMax = false;
      let uncounted = null;
      if (keepWarm) { // no-warm-cache: ok (Boat free-start rate-limit VM reuse)
        // Count from a live `boat list`, never the placement snapshot: jobs that started together each saw the
        // others' VMs missing from theirs, and each kept its own past the cap. Every warm VM that is not dead counts,
        // busy or idle, booting or ready, this job's own too. Keeping one does not change the list, so each job that
        // ends counts every VM the others kept, on any machine, and the kept ones never pass the cap. No list, no keep.
        try {
          const sandboxes = await listSandboxes({ run: boatRunFn });
          const activeWarm = sandboxes.filter((s) => isWarmPoolSandbox(s) && !isSandboxDead(s));
          if (!activeWarm.some((s) => s.id === sbx.id)) activeWarm.push(sbx);
          const maxWarm = boatMaxWarm(snap.boat?.billing?.planHoursLeft);
          if (activeWarm.length > maxWarm) {
            keepWarm = false; // no-warm-cache: ok (Boat free-start rate-limit VM reuse)
            overMax = true;
          }
        } catch (e) {
          keepWarm = false; // no-warm-cache: ok (Boat free-start rate-limit VM reuse)
          uncounted = e.message;
        }
      }
      if (keepWarm) { // no-warm-cache: ok (Boat free-start rate-limit VM reuse)
        openBoats.delete(sbx.id);
        const remaining = releaseWarmJob(sbx.id, id, Date.now(), warmStateFile, { type: tier, name: sbx.name });
        p.info(`kept Boat VM ${sbx.id} warm (${remaining.length ? `${remaining.length} peer job(s) still active` : "reused by next job"}; auto-reaped after ${Math.round(boatWarmIdleS() / 60)}m idle or ${Math.round(boatWarmTtlS() / 60)}m TTL)`);
      } else {
        const remaining = boatWarm || boatReused ? releaseWarmJob(sbx.id, id, Date.now(), warmStateFile, { type: tier, name: sbx.name }) : [];
        const peerBusy = remaining.length > 0 || (boatReused && !boatDead && (await boatVmBusy(sbx, { run: boatRunFn }).catch(() => "unknown")) !== "idle");
        if (peerBusy) {
          openBoats.delete(sbx.id);
          p.info(`kept shared Boat VM ${sbx.id} alive (another job is still running on it)`);
        } else {
          if (opts.keep && !overMax && !uncounted && !ac.signal.aborted && !boatDead) p.info("--keep does not keep Boat VMs when warm mode is off or plan hours are low; deleting");
          const ts = performance.now();
          const r = await deleteSandbox({ id: sbx.id, run: boatRunFn });
          openBoats.delete(sbx.id);
          forgetWarmSandbox(sbx.id, warmStateFile);
          const whyDel = overMax ? ` (over BOAT_MAX_WARM=${BOAT_MAX_WARM})` : uncounted ? ` (could not count warm VMs: ${uncounted})` : boatDead ? " (unreachable warm VM)" : "";
          p.info(r.gone ? `deleted Boat VM ${sbx.id}${whyDel} (${secs(performance.now() - ts)}); 0 left from this job` : `could NOT confirm Boat VM ${sbx.id} is gone (${r.out}); its TTL ends it, and the next Boat job sweeps it`);
        }
      }
    }
    if (ibSbx) {
      const ts = performance.now();
      if (opts.keep && cleanExit && !ac.signal.aborted) {
        const r = await suspendInstaboxSandbox({ id: ibSbx.id, run: instaboxRunFn });
        openInstaboxes.delete(ibSbx.id);
        p.info(r.ok ? `paused InstaBox VM ${ibSbx.id} to $0/h idle (--keep, ${secs(performance.now() - ts)})` : `could NOT pause InstaBox VM ${ibSbx.id} (${r.out}); auto-suspend will pause it when idle`);
      } else {
        const r = await deleteInstaboxSandbox({ id: ibSbx.id, run: instaboxRunFn });
        openInstaboxes.delete(ibSbx.id);
        p.info(r.gone ? `deleted InstaBox VM ${ibSbx.id} (${secs(performance.now() - ts)}); 0 left from this job` : `could NOT confirm InstaBox VM ${ibSbx.id} is gone (${r.out}); auto-suspend pauses it at $0/h`);
      }
    }
    if (heldFrom) heldMs = Date.now() - heldFrom;
    await colabExtras;
    if (knownHostsDir) rmSync(knownHostsDir, { recursive: true, force: true });
    lease?.close();
    opts.signal?.removeEventListener("abort", onOuterAbort);
    mark("closed");
  }
  if (chosen.kind !== "local" && result.exited && !fired && !ac.signal.aborted && !preempted) fired = remoteWatch.close(result.code);
  // A reclaimed Spot VM is the pool's failure, never the command's: 69 with `preempted`, which the CLI reruns.
  const code = yielded ? EXIT_YIELD : preempted ? EXIT_POOL : fired ? fired.code : ac.signal.aborted ? 130 : result.code;
  if (preempted) p.info(`degraded: GCP Spot VM ${preempted.place.slice(4)} was reclaimed by Google ${preempted.how} (not the command's failure)`);
  const sup = result.sup ?? (fired ? { reason: fired.reason, detail: fired.detail } : null);
  const where = session ? `colab:${session}${tier ? ` (${tier})` : ""}` : vm ? `gcp:${vm.name} (${tier})` : sbx ? `boat:${sbx.id} (${tier})` : ibSbx ? `instabox:${ibSbx.id} (${tier})` : chosen.place;
  const ms = performance.now() - t0;
  const billedMs = heldMs ?? (session ? (result.runMs ?? 0) : ms);
  const rc = receipt({ place: where, tier, billedMs, usdH, rate: boatRate });
  const runMs = result.commandMs ?? result.runMs;
  const timing = { openMs, readyMs, syncMs: result.syncMs, depsMs: result.depsMs, runMs, closeMs: performance.now() - closeStart };
  p.info(`exit ${code} on ${where} in ${secs(ms)}${result.depsMs != null ? `, dependencies ${secs(result.depsMs)}` : ""}${runMs != null ? `, ${result.commandMs != null || chosen.kind === "local" ? "command" : "worker"} ${secs(runMs)}` : ""}`);
  p.info(`receipt: ${rc.text} for ${secs(billedMs)} held`);
  mark("receipt");
  const exitWhy = yielded ?? (preempted ? `Spot VM reclaimed ${preempted.how}` : null) ?? (sup?.detail && sup.reason !== "exit" ? `${sup.reason}: ${sup.detail}` : code === 130 ? "stopped" : code === 127 ? "command not found there" : null);
  try {
    const wallMs = Math.round(ms);
    const r0 = (v) => (v == null ? null : Math.round(v));
    const split = Object.fromEntries(Object.entries(timing).map(([key, value]) => [key, r0(value)]));
    const sum = Object.values(split).reduce((a, b) => a + (b ?? 0), 0);
    const acct = result.acct ?? {};
    appendLedger(
      {
        id, place: where.split(" ")[0], cmd, sig: opts.task?.sig, cwd: opts.cwd, need: opts.need.text, wallMs, split: sum <= wallMs ? split : null,
        cpuUserS: result.cpu?.userS ?? null, cpuKernelS: result.cpu?.sysS ?? null, procs: acct.procs, peakRamMb: acct.peakRamMb, ioReadMb: acct.ioReadMb, ioWriteMb: acct.ioWriteMb, exit: code,
      },
      opts.ledgerFile,
    );
  } catch (e) {
    p.info(`ledger row not written (${e.message})`);
  }
  mark("ledger");
  logDecision({ ...decision, chosen: where, exit: code, exitWhy, ms: Math.round(ms), timing, ...(code !== 0 && { tail: failureTail(tail, stderr) }), ...(outputAt && { outputAt }) }, logTo);
  mark("decision");
  appendUsage(
    { t: new Date().toISOString(), id, place: where, tier: tier ?? null, need: opts.need.text, code, ms: Math.round(ms), billedMs: Math.round(billedMs), usd: rc.usd, cu: rc.cu ?? null, host: os.hostname(), cmd: cmd.slice(0, 120) },
    opts.usageFile,
  );
  // The capacity ledger's row for this place loses the units the job drew (capacity.mjs; only when it has that row).
  if (!opts.dryRun) debitCapacity(where, rc);
  // Record OS-clamp, spillover, and os-normalize (both active and log-only) rows cleanly in cmd-history.jsonl.
  if (!opts.dryRun && opts.live !== false && (!isRealCloudBlocked() || opts.cmdHistoryFile)) {
    const hl = readHostLoad();
    const isLocal = chosen.kind === "local";
    const evKind = isLocal ? (result?.winLimits || chosen.limits ? "os-clamp" : null) : "spillover";
    if (evKind) {
      logGuardEvent({
        event: evKind,
        repo: repoOf(opts.cwd),
        cwd: opts.cwd,
        cmd,
        place: where.split(" ")[0],
        reason: chosen.why,
        limits: result?.winLimits ?? chosen.limits ?? undefined,
        // The routing hook needs measured local cost, never wait time or a
        // remote machine's CPU. Do not learn from a truncated shell line.
        ...(isLocal && chosen.place === "pc" && cmd.length <= 300 && result.cpu ? {
          userS: result.cpu.userS, kernelS: result.cpu.sysS, procs: result.acct?.procs,
        } : {}),
        hostLoad: hl ? { cpuPct: hl.cpuPct, ramUsedPct: hl.ramUsedPct } : undefined,
        wallMs: ms,
        exit: code,
      }, opts.cmdHistoryFile);
    }
    if (!isLocal && linuxNorm.changes.length > 0) {
      logGuardEvent({
        event: "os-normalize",
        mode: normMode,
        repo: repoOf(opts.cwd),
        cwd: opts.cwd,
        cmd,
        normalizedCmd: linuxNorm.cmd,
        changes: linuxNorm.changes,
        place: where.split(" ")[0],
        reason: normMode === "active" ? `rewritten (${linuxNorm.changes.join(", ")})` : `log-only dry match (${linuxNorm.changes.join(", ")})`,
        wallMs: ms,
        exit: code,
      }, opts.cmdHistoryFile);
    }
  }
  mark("usage");
  // Leases and the RTX 3070 are already released above; a real failure goes to Compute's issue ledger, a pass closes its issue.
  // A Spot reclaim is Google's, not the command's: the rerun is what passes or fails.
  if (opts.issueLog && !preempted) {
    const rec = await recordRunAsync({ cmd, cwd: opts.cwd, code, reason: sup?.reason ?? "exit", detail: sup?.detail ?? null, place: where, tail, repro: opts.repro }, { dryRun: opts.dryRun, warm: opts.issueWarm });
    if (rec.logged) p.info(`issue ${rec.logged.id} logged (${rec.logged.count > 1 ? `seen ${rec.logged.count} times` : "new"}): \`issues list\` shows it`);
    else if (rec.resolved) p.info(`${rec.resolved} earlier issue(s) of this command now pass; marked fixed`);
    else if (rec.error) p.info(`issue ledger not written (${rec.error})`);
    mark("issues");
  }
  if (opts.history !== false && !opts.dryRun && stderr.length) {
    const cls = chosen.place.split(":")[0];
    for (const pv of parseProvisionTimings(stderr.join("\n"))) {
      if (pv.how === "installed") {
        try { recordProvisionTiming(cls, pv.key, pv.seconds); } catch {}
      }
    }
  }
  return { id, code, place: where, tried: chosen.place, ms, files, kept, receipt: rc, queueTargets, queueNeed: need, ...(code === EXIT_POOL && (preempted || result.poolFailure) && { poolFailure: true }), ...(result.lost && !preempted && { lost: true }), ...(code === EXIT_YIELD && (yielded || result.yielded) && { yielded: true }), ...(preempted && { preempted }), ...(outputAt && { outputAt }), cross: crossUsed && { target: crossUsed.target, whole: crossUsed.whole }, ...(code !== 0 && { stderr: stderr.join("\n"), remoteCwd: result.remoteCwd, outTgz: Boolean(result.outTgz), commandExited: chosen.kind === "local" || Boolean(result.exited), commandStarted: result.commandStarted }) };
}

/** A line that names a failure in the usual tools' words (rustc, tsc, bun/node test runners, pytest, shells). */
const ERROR_LINE = /\berror\b|\bfail(?:ed|ure|s)?\b|\bpanicked\b|\bexception\b|\bTraceback\b|not found|cannot |\bTS\d{4}\b|✗|✖|×/i;
const ANSI = /\x1b\[[0-9;?]*[A-Za-z]/g;

/**
 * The last 3 lines that say why a job failed, for its decision row: before this, a failure kept no output of its own
 * (the issue ledger keeps one tail per command fingerprint), so 86 of 100 failures in a day could only be classed by
 * the command's shape. Error-looking lines first, else the last stderr lines, else the last lines of any output.
 */
export function failureTail(tail, stderr = []) {
  const clean = (xs) => xs.map((l) => String(l ?? "").replace(ANSI, "").trimEnd()).filter((l) => l.trim());
  const all = clean(tail);
  const errs = all.filter((l) => ERROR_LINE.test(l));
  const pick = errs.length ? errs : clean(stderr).length ? clean(stderr) : all;
  return pick.slice(-3).map((l) => l.slice(0, 300));
}

/** One line on how a supervised local job ended, when it was anything but a plain exit with nothing left over. */
function describeSupervised(r, info) {
  if (r.reason !== "exit") info(`${r.reason}${r.detail ? `: ${r.detail}` : ""}`);
  if (r.detached) info(`left running detached (supervisor pid ${r.detached.pid}); output goes to ${r.detached.log}; the job ends when its command exits`);
  else if (r.teardownMs != null && (r.seen > 1 || r.survivors)) info(`tree of ${r.seen} process(es) torn down in ${r.teardownMs.toFixed(2)} ms, ${r.survivors} left`);
}

/**
 * --until-log / --fail-on / --stall for a job that runs elsewhere: lines are matched as they stream in, STAT markers
 * (remote.mjs) feed the stall clock. fire({ code, reason, detail }) stops the job; out(sink) wraps a line sink.
 */
export function remoteEvents({ untilLog, failOn, stall, spin, spinCpuPct = 80 }, fire) {
  const until = untilLog instanceof RegExp ? untilLog : toRegex("--until-log", untilLog);
  const fail = failOn instanceof RegExp ? failOn : toRegex("--fail-on", failOn);
  const live = stall ? new Liveness(stall * 1000) : null;
  const spinDet = spin ? new SpinDetector(spin * 1000, spinCpuPct) : null;
  let done = false;
  const hit = (f) => {
    if (done) return;
    done = true;
    fire(f);
  };
  return {
    out: (sink) => (line) => {
      if (line == null) return sink(line);
      const n = Buffer.byteLength(line) + 1;
      live?.output(n);
      spinDet?.output(n);
      sink(line);
      if (done) return;
      if (fail?.test(line)) hit({ code: SUP_EXIT.failOn, reason: "fail-on", detail: `--fail-on ${fail} matched: ${line.slice(0, 300)}` });
      else if (until?.test(line)) hit({ code: 0, reason: "until-log", detail: `--until-log ${until} matched: ${line.slice(0, 300)}` });
    },
    stat: (s) => {
      const sp = spinDet?.sample(s);
      if (sp) hit({ code: SUP_EXIT.stall, reason: "spin-loop", detail: `sustained ${sp.cpuPct.toFixed(0)}% CPU with 0 output for ${(sp.streakMs / 1000).toFixed(1)} s (--spin ${spin}): totals CPU ${sp.cpuMs.toFixed(0)} ms, output ${sp.out} B` });
      const st = live?.sample(s);
      if (st) hit({ code: SUP_EXIT.stall, reason: "stall", detail: `no progress for ${(st.flatMs / 1000).toFixed(1)} s (--stall ${stall}): the remote process group's CPU, I/O and output all flat; totals CPU ${st.cpuMs.toFixed(0)} ms, I/O ${st.io} B, output ${st.out} B` });
    },
    /** Once the job is over: a job that waited for --until-log and ended without it is a 126 ({ code, reason, detail }), else null. */
    close: (rc) => {
      if (done || !until) return null;
      done = true;
      return { code: SUP_EXIT.beforeEvent, reason: "exited-before-event", detail: `the command exited (code ${rc}) before --until-log ${until}` };
    },
  };
}

/**
 * Run on a fleet machine through the hub. With a workspace, the bundle rides in the request (base64) and the
 * machine unpacks it into its job dir; --out files come back as `out` chunks before `exit`. Stopping the job
 * asks the hub to cancel it on the machine. Returns { code, runMs, outTgz }.
 */
export async function runOnFleetNode(cfg, nodeId, name, cmd, p, signal, { ws = null, outs = [], fetchImpl = fetch, kind = "cpu", hostAccess = false } = {}) {
  const t0 = performance.now();
  const base = cfg.hubUrl.replace(/\/$/, "");
  const headers = { ...serviceTokenHeaders(cfg), "Content-Type": "application/json", Authorization: `Bearer ${cfg.adminToken}` };
  const body = { cmd, name, kind, outs, rel: ws?.remoteRel ?? ws?.rel ?? "", ...(hostAccess ? { hostAccess: true } : {}) };
  if (ws) body.tgz = ws.tgz.toString("base64");
  let jobId = null;
  if (signal?.aborted) return { code: 130, runMs: null, outTgz: null };
  // Keep reading after a stop, including one that races the hub's first
  // "started" message. Aborting the HTTP stream immediately loses the job id.
  const stream = new AbortController();
  let backstop, cancellation, exited = false, yielded = false, poolFailure = false;
  const cancel = () => {
    backstop ??= setTimeout(() => stream.abort(), 30_000);
    if (!jobId || cancellation || exited) return;
    cancellation = fetchImpl(`${base}/api/nodes/${encodeURIComponent(nodeId)}/cancel`, {
      method: "POST", headers, body: JSON.stringify({ jobId }), signal: AbortSignal.timeout(10_000),
    }).then((r) => {
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
    }).catch((e) => {
      p.info(`fleet: could not send stop for ${jobId} (${e.message})`);
      stream.abort();
    });
  };
  signal?.addEventListener("abort", cancel, { once: true });
  const cleanup = () => {
    clearTimeout(backstop);
    signal?.removeEventListener("abort", cancel);
    if (signal?.aborted && !exited) p.info(`fleet: exit unconfirmed for ${jobId ?? name} on ${nodeId}`);
  };
  let resp;
  try {
    resp = await fetchImpl(`${base}/api/nodes/${encodeURIComponent(nodeId)}/run`, { method: "POST", headers, body: JSON.stringify(body), signal: stream.signal });
  } catch (e) {
    cleanup();
    if (signal?.aborted) return { code: 130, runMs: null, outTgz: null };
    p.info(`fleet: hub connection failed (${e.message}); start and exit are unconfirmed for ${name} on ${nodeId}`, true);
    return { code: EXIT_POOL, lost: true, runMs: null, outTgz: null };
  }
  if (!resp.ok) {
    cleanup();
    const refused = resp.status >= 400 && resp.status < 500 && resp.status !== 408;
    const detail = (await resp.text().catch(() => "")).slice(0, 160);
    if (refused) p.info(`degraded: fleet node refused (${resp.status}) ${detail}`);
    else p.info(`fleet: start and exit are unconfirmed for ${name} on ${nodeId} (HTTP ${resp.status})`, true);
    return { code: EXIT_POOL, poolFailure: refused, lost: !refused, runMs: null, outTgz: null };
  }
  let code = 1;
  const outChunks = [];
  let buf = "";
  const dec = new TextDecoder();
  const handle = (line) => {
    let ev;
    try {
      ev = JSON.parse(line);
    } catch {
      return;
    }
    if (ev.type === "started") {
      jobId = ev.jobId;
      if (signal?.aborted) cancel();
    }
    else if (ev.type === "synced") p.info(`fleet: workspace unpacked on the machine (${secs(performance.now() - t0)}); running`);
    else if (ev.type === "stdout") String(ev.data).split(/\r?\n/).filter(Boolean).forEach(p.out);
    else if (ev.type === "stderr") String(ev.data).split(/\r?\n/).filter(Boolean).forEach(p.err);
    else if (ev.type === "out") outChunks.push(Buffer.from(String(ev.data), "base64"));
    else if (ev.type === "error") p.err(ev.message || "remote error");
    else if (ev.type === "exit") {
      exited = !ev.error;
      code = Number(ev.code ?? 1);
      yielded = exited && code === EXIT_YIELD && ev.yielded === true;
      poolFailure = exited && ev.poolFailure === true;
    }
  };
  try {
    for await (const chunk of resp.body) {
      buf += dec.decode(chunk, { stream: true });
      let nl;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (line) handle(line);
      }
    }
    if (buf.trim()) handle(buf.trim());
  } catch (e) {
    if (!signal?.aborted) p.info(`fleet: the hub's stream broke (${e.message})`);
  } finally {
    await cancellation;
    cleanup();
  }
  if (!exited && !signal?.aborted) p.info(`fleet: exit unconfirmed for ${jobId ?? name} on ${nodeId}`, true);
  return { code: signal?.aborted ? 130 : exited ? code : EXIT_POOL, exited: exited && !yielded && !poolFailure, poolFailure, yielded, lost: !exited, runMs: performance.now() - t0, outTgz: outChunks.length ? Buffer.concat(outChunks) : null };
}

/**
 * Wait until a fresh VM answers ssh and its ready command succeeds. ssh itself retries the connection
 * (ConnectionAttempts); an auth refusal right after boot (the guest agent has not written the key yet) gets
 * another ssh, up to 6. Returns { ok, out }.
 */
export async function waitSshReady(sshArgs, command, signal, transport, { env, maxAttempts = 6, makeArgs } = {}) {
  const direct = transport ?? ["ssh"];
  if (transport === undefined) {
    const raw = (sshArgs || []).filter((a) => typeof a === "string" && a && !a.startsWith("-")).at(-1) ?? "";
    const host = raw.includes("@") ? raw.slice(raw.lastIndexOf("@") + 1) : raw;
    if (host !== "localhost" && host !== "127.0.0.1" && host !== "::1" && host !== "[::1]") {
      assertCloudAllowed("ssh", Array.isArray(sshArgs) ? sshArgs.join(" ") : "");
    }
  }
  let out = "";
  let attempts = 0;
  for (let i = 0; i < maxAttempts && !signal?.aborted; i++) {
    attempts = i + 1;
    const args = makeArgs ? makeArgs(i) : sshArgs;
    const r = await new Promise((resolve) => {
      const child = spawn(direct[0], [...direct.slice(1), ...args, command], { stdio: ["ignore", "pipe", "pipe"], windowsHide: true, ...(env ? { env } : {}) });
      let o = "";
      child.stdout.on("data", (c) => (o += c));
      child.stderr.on("data", (c) => (o += c));
      const onAbort = () => child.kill();
      signal?.addEventListener("abort", onAbort, { once: true });
      child.on("close", (code) => {
        signal?.removeEventListener("abort", onAbort);
        resolve({ code, o });
      });
      child.on("error", (e) => resolve({ code: 127, o: e.message }));
    });
    out = r.o.trim();
    if (r.code === 0) return { ok: true, out, attempts };
    if (r.code !== 255) return { ok: false, out, attempts };
  }
  return { ok: false, out, attempts };
}

/** Items for `compute map --each`: a file of lines, a comma list, or a count N (1..N). */
export function expandEach(spec, readFile) {
  if (/^\d+$/.test(spec)) return Array.from({ length: Number(spec) }, (_, i) => String(i + 1));
  const fromFile = readFile?.(spec);
  if (fromFile != null) return fromFile.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  return spec.split(",").map((s) => s.trim()).filter(Boolean);
}

export const substitute = (s, item) => String(s).split("{}").join(item);

/** Run every item at once, each on its own lease; prints a summary and returns the worst exit code. */
export async function runMap(opts, items, snap) {
  const t0 = performance.now();
  const ws = opts.sync ? await takeSnapshot(opts.cwd) : null;
  const results = await Promise.all(
    items.map((item) =>
      runJob(
        {
          ...opts,
          label: item,
          workspace: ws,
          cmdParts: opts.cmdParts.map((c) => substitute(c, item)),
          ...(opts.requestedCmd && { requestedCmd: substitute(opts.requestedCmd, item) }),
          outs: opts.outs.map((o) => substitute(o, item)),
        },
        snap,
      ).then((r) => ({ item, ...r })),
    ),
  );
  process.stderr.write(`compute map: ${items.length} items in ${secs(performance.now() - t0)}\n`);
  for (const r of results) process.stderr.write(`  ${r.item}: exit ${r.code} on ${r.place ?? "-"} in ${secs(r.ms)}${r.files.length ? `, ${r.files.length} file(s) back` : ""}\n`);
  const bad = results.find((r) => r.code !== 0);
  return bad ? bad.code : 0;
}
