#!/usr/bin/env bun
// gpu-broker — the one owner of the local GPU (`pc:gpu`): owner's games (Tier 0), on-demand GPU jobs (Tier 1, `compute run --need rtx3070`, launch tests) and resident tenants (Tier 2) hand the card over by events, with no polling clock, no priorities and no name-kill lists.
//
// Usage: bun tools/gpu-broker/gpu-broker.ts <command>   (or `compute gpu <command>`)
//   serve [--port 3778] [--state-file F] [--log F]   run the Bun broker here (loopback HTTP on 127.0.0.1)
//   start [same flags]   launch `serve` detached headless (prefers installed native Blood gpu-broker.exe, falls back to Bun) and wait until it answers
//   stop                 stop the running broker (its watcher exits with it; parked tenants are resumed on next start)
//   status [--json]      what holds the card, tenants, parked tenants, the owner's game, last latencies
//   install | uninstall  per-user logon entry (HKCU Run, no admin) that runs `serve` headless (prefers Blood gpu-broker.exe, falls back to Bun)
// Port: --port or COMPUTE_GPU_BROKER_PORT (default 3778). Tenants: --state-file or COMPUTE_GPU_BROKER_STATE (default
// ~/.compute-fleet/gpu-tenants.json). The running broker's pid/port: ~/.compute-fleet/gpu-broker.json.
//
// Tiers:
//   0  the owner's own game, by process ancestry (games.ts): a visible game nothing agent/Compute/lease-owned started. It always
//      wins at once: urgent yield to every loaded tenant, the Tier 1 job's process tree is stopped, and when the last of
//      the owner's games exits, parked tenants get resume. Seen through `pc-probe watch` (watch.cs): a snapshot on every
//      foreground-window change, and a kernel wait on each game PID for its exit.
//   1  POST /acquire {jobId,label,pid,summary?,resource?,graceMs?,wait?,timeoutMs?}: without wait, returns 409 when a game
//      is active, another job holds the card, or a queued waiter is ahead; with wait:true, parks in a strict FIFO queue
//      (optional one-shot timeoutMs -> 408 wait-timeout) and wakes on release, holder exit, or owner-game exit with zero
//      polling timers and no tenant resume/yield ping-pong between queued jobs. Otherwise every loaded tenant gets POST
//      yieldUrl {reason:"job:<label>",summary,urgent:false,graceMs} and the lease is granted when they answered. Calling
//      /acquire again with the same jobId moves the watched pid (compute run leases first, then points it at the command
//      it spawned). The lease ends on POST /release {jobId} or the instant the watched pid exits (crash without /release
//      included); if waiters are queued the next live waiter gets the card directly, else parked tenants get POST
//      resumeUrl {reason:"card-free",previousHolder:label}. Waiters whose client disconnects (499) or whose pid exits
//      (410) are dropped cleanly without blocking the queue. An acquire that ends without a grant (410 requester exited,
//      499 client disconnected, 503 a tenant would not unload) resumes at once every tenant it had yielded unless a live
//      waiter is taking the parked card. The granted lease (pid + creation time) is persisted: a restarted broker restores
//      it while that process still runs and resumes nothing until it exits.
//   2  POST /tenants/register {id,resource,tier:"resident",vramGb,yieldUrl,resumeUrl,statusUrl}, DELETE /tenants/:id.
//      Persisted; at boot each tenant's statusUrl is probed once, and a tenant this broker had parked is resumed if the
//      card is free (so a broker restart never leaves a model unloaded). A resume answered busy (409/423/429/503: VRAM
//      still draining, an unleased app on the card) stays pending (`resumePending` in /status) and is retried when the
//      card reads free (nvidia-smi VRAM vs the tenant's vramGb; woken at once by a watched exit, else 0.5 s doubling to
//      2 s; every 15th busy look asks the tenant anyway), until it answers 200, unregisters, or a game / lease takes the card.
//   GET /status. Loopback only; any request with an Origin header (a browser page) gets 403.
// Engine safety (GPU temperature, RAM floors, WDDM spill) stays inside each tenant, not here.
import { execFile, spawn, spawnSync, type ChildProcess } from "node:child_process";
import { appendFileSync, copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, watch, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { AgentMemory, classify, type Game, isAgentRoot, type Proc, type ProcRow, rowToProc } from "./games.ts";
import { nativeExe } from "../native.mjs";

const HOME = os.homedir();
const FLEET_DIR = process.env.COMPUTE_STATE_DIR ? path.resolve(process.env.COMPUTE_STATE_DIR) : path.join(HOME, ".compute-fleet");
export const DEFAULT_PORT = 3778;
export const DEFAULT_STATE = path.join(FLEET_DIR, "gpu-tenants.json");
export const RUNTIME_FILE = path.join(FLEET_DIR, "gpu-broker.json");
export const DEFAULT_LOG = path.join(FLEET_DIR, "gpu-broker.log");
// The repo's pc-probe.exe is rebuilt first when any of its sources is newer (tools/native.mjs).
export const PROBE_EXE = process.env.COMPUTE_PC_PROBE_EXE || nativeExe("pc-probe");
export const RESOURCE = "pc:gpu";
/** Time a tenant gets on top of graceMs to unload and answer the yield. */
export const YIELD_SLACK_MS = 15_000;
const STATUS_PROBE_MS = 3_000;
const RESUME_MS = 10_000;

// ---------- the watcher: pc-probe watch ----------

export interface Watcher {
  /** Called with every process table (start, each foreground change, each snap()). */
  onProcs(cb: (procs: Proc[], why: string) => void): void;
  onExit(cb: (pid: number) => void): void;
  /** A fresh table now. */
  snap(): Promise<Proc[]>;
  watch(pid: number): void;
  unwatch(pid: number): void;
  close(): void;
}

/** Private copy of pc-probe.exe so rebuilding tools/compute/pc-probe.exe never collides with a running broker. */
export function prepareProbeExeCopy(exe = PROBE_EXE): string {
  const st = statSync(exe);
  const dir = path.join(os.tmpdir(), "compute-gpu-broker");
  mkdirSync(dir, { recursive: true });
  const copy = path.join(dir, `pc-probe-${Math.round(st.mtimeMs)}-${st.size}.exe`);
  if (!existsSync(copy)) copyFileSync(exe, copy);
  return copy;
}

/**
 * Runs a private copy of pc-probe.exe (`watch` mode) so rebuilding pc-probe.exe never collides with a running broker.
 */
export class ProbeWatcher implements Watcher {
  private child: ChildProcess;
  private procCbs: Array<(p: Proc[], why: string) => void> = [];
  private exitCbs: Array<(pid: number) => void> = [];
  private waiting: Array<(p: Proc[]) => void> = [];
  private buf = "";
  readonly ready: Promise<Proc[]>;

  constructor(exe = PROBE_EXE) {
    const copy = prepareProbeExeCopy(exe);
    this.child = spawn(copy, ["watch"], { stdio: ["pipe", "pipe", "ignore"], windowsHide: true });
    this.ready = new Promise((resolve, reject) => {
      this.waiting.push(resolve);
      this.child.once("error", reject);
      this.child.once("exit", (code) => reject(new Error(`pc-probe watch exited (${code})`)));
    });
    this.child.stdout!.setEncoding("utf8");
    this.child.stdout!.on("data", (chunk: string) => {
      this.buf += chunk;
      let i: number;
      while ((i = this.buf.indexOf("\n")) >= 0) {
        const line = this.buf.slice(0, i).trim();
        this.buf = this.buf.slice(i + 1);
        if (line) this.line(line);
      }
    });
  }

  private line(line: string) {
    let ev: { ev: string; why?: string; procs?: ProcRow[]; pid?: number };
    try {
      ev = JSON.parse(line);
    } catch {
      return;
    }
    if (ev.ev === "procs" && ev.procs) {
      const procs = ev.procs.map(rowToProc);
      for (const w of this.waiting.splice(0)) w(procs);
      for (const cb of this.procCbs) cb(procs, ev.why ?? "?");
    } else if (ev.ev === "exit" && typeof ev.pid === "number") for (const cb of this.exitCbs) cb(ev.pid);
  }

  onProcs(cb: (p: Proc[], why: string) => void) {
    this.procCbs.push(cb);
  }
  onExit(cb: (pid: number) => void) {
    this.exitCbs.push(cb);
  }
  snap(): Promise<Proc[]> {
    return new Promise((resolve) => {
      this.waiting.push(resolve);
      this.child.stdin!.write("snap\n");
    });
  }
  watch(pid: number) {
    this.child.stdin!.write(`watch ${pid}\n`);
  }
  unwatch(pid: number) {
    this.child.stdin!.write(`unwatch ${pid}\n`);
  }
  close() {
    try {
      this.child.stdin!.end();
    } catch {}
    this.child.kill();
  }
}

// ---------- state ----------

export type Tenant = {
  id: string;
  resource: string;
  tier: "resident";
  vramGb: number | null;
  yieldUrl: string;
  resumeUrl: string;
  statusUrl: string | null;
  registeredAt: string;
  /** Set while this broker has the tenant unloaded; persisted so a restart resumes it. */
  parked: { reason: string; summary: string | null; since: string } | null;
  /** Live only: what the last call to the tenant said. */
  reachable?: boolean | null;
  lastError?: string | null;
  /** Live only: resumeUrl answered busy (409/503) and the broker retries when the card reads free. */
  resumePending?: boolean;
  lastResumeStatus?: number | null;
};
/** `created` is the watched pid's creation time (Unix ms from pc-probe, 0 unknown): with the pid it names the process across a broker restart. */
export type Lease = { tier: 1; id: string; label: string; pid: number; created: number; summary: string | null; since: string; graceMs: number; granted: boolean; revoked: string | null };
export type AcquireRequest = { jobId?: string; label?: string; pid?: number; summary?: string; resource?: string; graceMs?: number; wait?: boolean; timeoutMs?: number };
export type AcquireResult = { status: number; body: unknown };
export type PublicWaiter = { position: number; jobId: string; label: string; pid: number; summary: string | null; since: string; timeoutMs: number | null };
type Waiter = {
  id: string;
  label: string;
  pid: number;
  created: number;
  summary: string | null;
  graceMs: number;
  since: string;
  timeoutMs: number | null;
  signal?: AbortSignal;
  onAbort?: () => void;
  timer?: ReturnType<typeof setTimeout>;
  done: boolean;
  resolve: (r: AcquireResult) => void;
};
/** Does the card read free enough to load the given tenants? Production: nvidia-smi VRAM; tests inject their own. */
export type CardProbe = (tenants: Tenant[]) => Promise<{ free: boolean; why: string }>;
type OwnerGame = Game & { since: string };
export type BrokerEvent = { t: string; what: string };

export type BrokerOptions = {
  port?: number;
  stateFile?: string;
  logFile?: string | null;
  watcher: Watcher;
  /** Extra game library folders (tests point one at a temp dir). */
  extraLibraries?: string[];
  /** Stops a revoked Tier 1 job's process tree (default: taskkill /T /F). */
  killTree?: (pid: number) => boolean | void;
  fetchImpl?: typeof fetch;
  /** Card-free check for retrying a resume a tenant refused as busy (default: nvidiaSmiCardProbe). */
  cardProbe?: CardProbe;
  /** Retry backoff between card-free looks while a resume is pending (default 1 s doubling to 30 s; process exits still wake at once). */
  resumeRetry?: { minMs: number; maxMs: number };
  /** Delay before reloading parked Tier 2 tenants after a lease/game ends, cancelled if another lease or game arrives (default 0; live daemon uses 20 s to prevent RAM/VRAM ping-pong). */
  resumeSettleMs?: number;
};

const now = () => new Date().toISOString();
/** Tenant answers that mean "not yet, the card is still busy": keep the resume pending and retry. */
const BUSY_STATUSES = new Set([409, 423, 429, 503]);
/** While the probe reads busy, the tenant is still asked on every Nth look (the probe only saves it from spam). */
const RETRY_ASK_ANYWAY = 15;

/** Reads VRAM with nvidia-smi (~60 ms): free when every pending tenant's vramGb fits in what is unused; unknown sizes defer to the tenant. */
export const nvidiaSmiCardProbe: CardProbe = (tenants) =>
  new Promise((resolve) => {
    execFile("nvidia-smi", ["--query-gpu=memory.used,memory.total", "--format=csv,noheader,nounits"], { windowsHide: true, timeout: 5000 }, (err, out) => {
      if (err) return resolve({ free: true, why: `nvidia-smi unavailable (${err.message.split("\n")[0]}); the tenant decides` });
      const [used, total] = String(out).split(/\r?\n/)[0].split(",").map((s) => Number(s.trim()));
      if (!(total > 0)) return resolve({ free: true, why: "nvidia-smi gave no VRAM numbers; the tenant decides" });
      const needMb = Math.max(0, ...tenants.map((t) => (t.vramGb ? t.vramGb * 1024 : 0)));
      const freeMb = total - used;
      resolve({ free: freeMb >= needMb, why: `${used} of ${total} MB VRAM in use, ${freeMb} MB free, ${Math.round(needMb)} MB needed` });
    });
  });

function defaultKillTree(pid: number) {
  if (process.platform === "win32") return spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" }).status === 0;
  try {
    return process.kill(pid, "SIGKILL");
  } catch {
    return false;
  }
}

function pidAlive(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

const isLoopbackHost = (h: string | null) => !!h && /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i.test(h);

export class GpuBroker {
  readonly stateFile: string;
  private logFile: string | null;
  private watcher: Watcher;
  private fetchImpl: typeof fetch;
  private killTree: (pid: number) => boolean | void;
  private extraLibraries: string[];
  private memory = new AgentMemory();
  private server: ReturnType<typeof Bun.serve> | null = null;
  tenants = new Map<string, Tenant>();
  holder: Lease | null = null;
  ownerGames = new Map<number, OwnerGame>();
  /** Games on screen that an agent, Compute or a lease started (not Tier 0), from the last process table. */
  agentGames: Array<{ pid: number; name: string; why: string }> = [];
  events: BrokerEvent[] = [];
  metrics: { lastYieldToGrantMs: number | null; lastExitToResumeMs: number | null; lastUrgentYieldMs: number | null; lastRetryResumeMs: number | null } = {
    lastYieldToGrantMs: null,
    lastExitToResumeMs: null,
    lastUrgentYieldMs: null,
    lastRetryResumeMs: null,
  };
  private port: number;
  private cardProbe: CardProbe;
  private retryMs: { minMs: number; maxMs: number };
  private resumeSettleMs: number;
  private settleTimer: ReturnType<typeof setTimeout> | null = null;
  /** A granted lease read from the state file, checked against the first process table at boot. */
  private persistedHolder: Lease | null = null;
  private retry: { loop: Promise<void> | null; kick: (() => void) | null; previousHolder: string; foreign: Set<number>; inFlight: Promise<unknown> | null } = {
    loop: null,
    kick: null,
    previousHolder: "",
    foreign: new Set(),
    inFlight: null,
  };
  /** In-flight resume calls (direct or retried), so a new Tier 0 game or Tier 1 acquire can wait for them and re-yield. */
  private activeResumes = new Set<Promise<unknown>>();
  private resumingTenants = new Set<Tenant>();
  /** Strict FIFO queue of Tier 1 acquire requests waiting with `wait: true`. */
  private waiters: Waiter[] = [];
  private drainingQueue = false;
  private lastHolderLabel = "";
  private stopped = false;

  constructor(o: BrokerOptions) {
    this.port = o.port ?? DEFAULT_PORT;
    this.stateFile = o.stateFile ?? DEFAULT_STATE;
    this.logFile = o.logFile === undefined ? DEFAULT_LOG : o.logFile;
    this.watcher = o.watcher;
    this.fetchImpl = o.fetchImpl ?? fetch;
    this.killTree = o.killTree ?? defaultKillTree;
    this.extraLibraries = o.extraLibraries ?? [];
    this.cardProbe = o.cardProbe ?? nvidiaSmiCardProbe;
    this.retryMs = o.resumeRetry ?? { minMs: 1_000, maxMs: 30_000 };
    this.resumeSettleMs = Math.max(0, o.resumeSettleMs ?? 0);
    this.load();
  }

  get url() {
    return `http://127.0.0.1:${this.server?.port ?? this.port}`;
  }

  private log(what: string) {
    const e = { t: now(), what };
    this.events.push(e);
    if (this.events.length > 50) this.events.shift();
    if (this.logFile) {
      try {
        appendFileSync(this.logFile, `${e.t} ${what}\n`);
      } catch {}
    }
  }

  // ----- persistence -----
  private load() {
    if (!existsSync(this.stateFile)) return;
    try {
      const j = JSON.parse(readFileSync(this.stateFile, "utf8")) as { tenants?: Tenant[]; holder?: Lease | null };
      for (const t of j.tenants ?? []) this.tenants.set(t.id, { ...t, reachable: null, lastError: null, resumePending: false, lastResumeStatus: null });
      if (j.holder && typeof j.holder.pid === "number" && j.holder.granted) this.persistedHolder = { ...j.holder, created: j.holder.created ?? 0, revoked: null };
    } catch (e) {
      this.log(`state file ${this.stateFile} unreadable (${(e as Error).message}); starting with no tenants`);
    }
  }
  /** Tenants, plus the granted Tier 1 lease so a broker restart never resumes a tenant onto a card a running job holds. */
  private save() {
    mkdirSync(path.dirname(this.stateFile), { recursive: true });
    const tenants = [...this.tenants.values()].map(({ reachable: _r, lastError: _e, resumePending: _p, lastResumeStatus: _s, ...t }) => t);
    const holder = this.holder?.granted ? this.holder : null;
    const tmp = `${this.stateFile}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify({ resource: RESOURCE, tenants, holder }, null, 2));
    renameSync(tmp, this.stateFile);
  }
  /** Ends the current lease (whatever ended it) and persists that. */
  private clearHolder() {
    const h = this.holder;
    this.holder = null;
    if (h?.granted) this.save();
    return h;
  }

  // ----- lifecycle -----
  async start() {
    this.watcher.onProcs((procs) => this.onProcs(procs));
    this.watcher.onExit((pid) => this.onExit(pid));
    this.server = Bun.serve({ hostname: "127.0.0.1", port: this.port, fetch: (req) => this.handle(req) });
    this.log(`broker up on ${this.url} (${this.tenants.size} tenant(s) from ${this.stateFile})`);
    // Boot: one fresh look at the machine (is the owner playing?), then one probe per persisted tenant; no polling after.
    // (Every table, snap() included, reaches onProcs through the watcher callback before snap() resolves.)
    await this.watcher.snap();
    await Promise.all([...this.tenants.values()].map((t) => this.bootProbe(t)));
    return this;
  }
  async stop() {
    this.stopped = true;
    this.cancelResumeSettle();
    this.retry.kick?.();
    this.failAllWaiters({ status: 503, body: { ok: false, reason: "broker-stopping", error: "gpu-broker stopped" } });
    this.server?.stop(true);
    this.watcher.close();
  }

  private needsWatch(pid: number) {
    return this.holder?.pid === pid || this.ownerGames.has(pid) || this.retry.foreign.has(pid) || this.waiters.some((w) => w.pid === pid);
  }

  private unwatchIfUnused(pid: number) {
    if (!this.needsWatch(pid)) this.watcher.unwatch(pid);
  }

  /** Boot, first process table: a persisted lease whose pid (with the same creation time) still runs is restored and its
   * exit watched; one whose process is gone is dropped, so the parked tenants are resumed by the boot probes. */
  private restoreHolder(procs: Proc[]) {
    const h = this.persistedHolder;
    if (!h) return;
    this.persistedHolder = null;
    const p = procs.find((x) => x.pid === h.pid);
    const same = p && (!h.created || !p.created || p.created === h.created);
    if (same) {
      this.holder = h;
      this.watcher.watch(h.pid); // already gone by now -> an exit event at once ends it like any lease
      this.log(`boot: tier 1 lease ${h.label} (pid ${h.pid}) still running; restored, parked tenants wait for its exit`);
    } else {
      this.log(`boot: tier 1 lease ${h.label} (pid ${h.pid}) ended while the broker was down${p ? " (pid reused)" : ""}; cleared`);
      this.save();
    }
  }

  private async bootProbe(t: Tenant) {
    if (!t.statusUrl) return;
    try {
      const r = await this.fetchImpl(t.statusUrl, { signal: AbortSignal.timeout(STATUS_PROBE_MS) });
      t.reachable = r.ok;
      const body = (await r.json().catch(() => null)) as { loaded?: boolean; state?: string } | null;
      this.log(`boot: ${t.id} statusUrl answered ${r.status}${body?.state ? ` (${body.state})` : ""}`);
      const unloaded = body?.loaded === false || /park|yield|unload/i.test(body?.state ?? "");
      if (!t.parked && unloaded && this.cardFree()) this.log(`boot: ${t.id} is unloaded on its own; left as is`);
      if (t.parked && !unloaded && body) {
        t.parked = null; // it came back by itself
        this.save();
      }
    } catch (e) {
      t.reachable = false;
      t.lastError = (e as Error).message;
      this.log(`boot: ${t.id} statusUrl unreachable (${t.lastError})`);
    }
    if (t.parked && t.reachable && this.cardFree()) await this.resume(t, `broker-restart (parked for ${t.parked.reason})`);
  }

  /** A fresh process table now (acquire does this itself; tests use it for windows that never take the foreground). */
  async rescan() {
    await this.watcher.snap();
  }

  cardFree() {
    return !this.holder && this.ownerGames.size === 0;
  }

  // ----- Tier 0: the owner's games -----
  private onProcs(procs: Proc[]) {
    this.restoreHolder(procs); // first table only: before classifying, so the restored lease's own game is not the owner's
    const leasePids = new Set<number>(this.holder ? [this.holder.pid] : []);
    const { owner, agent } = classify(procs, { leasePids, extraLibraries: this.extraLibraries, memory: this.memory });
    this.agentGames = agent.map((g) => ({ pid: g.pid, name: g.name, why: g.why }));
    if (this.retry.loop) this.watchForeignGames();
    const fresh = owner.filter((g) => !this.ownerGames.has(g.pid));
    if (!fresh.length) return;
    for (const g of fresh) {
      this.ownerGames.set(g.pid, { ...g, since: now() });
      this.watcher.watch(g.pid);
      this.log(`tier 0: The PC owner started ${g.name} (pid ${g.pid}${g.path ? `, ${g.path}` : ""})`);
    }
    const names = [...this.ownerGames.values()].map((g) => g.name).join(", ");
    if (this.holder) {
      const h = this.clearHolder()!;
      h.revoked = `The PC owner started ${names}`;
      this.unwatchIfUnused(h.pid);
      this.log(`tier 0: stopping tier 1 job ${h.label} (pid ${h.pid} tree)`);
      this.revokedLeases.set(h.id, { revoked: h.revoked, cut: this.killTree(h.pid) === true });
    }
    this.cancelResumeSettle();
    this.retry.kick?.(); // a pending resume retry ends: the card is the owner's
    const why = { reason: `owner:${fresh[0].name}`, summary: `The PC owner started ${names}`, urgent: true, graceMs: 0 };
    const yieldLoaded = () => Promise.all([...this.tenants.values()].filter((t) => !t.parked).map((t) => this.yieldTenant(t, why, { autoResumeIfFree: true })));
    const t0 = performance.now();
    void yieldLoaded().then(async () => {
      this.metrics.lastUrgentYieldMs = Math.round(performance.now() - t0);
      // Any resume that was already on the wire (direct or retried) may load its tenant after all: send it away too.
      while (this.retry.inFlight || this.activeResumes.size > 0) {
        const pending: Promise<unknown>[] = [...this.activeResumes];
        if (this.retry.inFlight) pending.push(this.retry.inFlight);
        await Promise.all(pending);
        if (this.ownerGames.size) await yieldLoaded();
        else break;
      }
    });
  }

  private onExit(pid: number) {
    const tExit = performance.now();
    this.retry.foreign.delete(pid);
    this.retry.kick?.(); // any watched exit (a foreign GPU holder included) is a reason to look at the card again
    this.dropWaitersByPid(pid);
    const g = this.ownerGames.get(pid);
    if (g) {
      this.ownerGames.delete(pid);
      this.log(`tier 0: ${g.name} (pid ${pid}) exited`);
      if (this.cardFree()) void this.afterCardFree(`owner:${g.name}`, tExit);
      return;
    }
    if (this.holder && this.holder.pid === pid) {
      const h = this.clearHolder()!;
      this.log(`tier 1: ${h.label} (pid ${pid}) exited; lease ended without /release`);
      if (this.cardFree()) void this.afterCardFree(h.label, tExit);
    }
  }

  // ----- calls to tenants -----
  private async yieldTenant(
    t: Tenant,
    body: { reason: string; summary: string | null; urgent: boolean; graceMs: number },
    o: { autoResumeIfFree?: boolean } = {},
  ): Promise<"parked" | "down" | "refused"> {
    try {
      const r = await this.fetchImpl(t.yieldUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(body.graceMs + YIELD_SLACK_MS),
      });
      t.reachable = true;
      if (!r.ok) {
        t.lastError = `yield answered ${r.status}`;
        this.log(`${t.id}: yield refused (${r.status})`);
        return "refused";
      }
      if (this.tenants.get(t.id) !== t) return "parked";
      t.parked = { reason: body.reason, summary: body.summary, since: now() };
      t.lastError = null;
      this.save();
      this.log(`${t.id}: yielded (${body.reason}${body.urgent ? ", urgent" : ""})`);
      // If the card became free while this background yield was on the wire, resume instead of stranding the tenant.
      if (o.autoResumeIfFree && !this.stopped && this.cardFree() && this.tenants.get(t.id) === t) {
        void this.scheduleResumeAll(body.reason);
      }
      return "parked";
    } catch (e) {
      const err = e as Error & { code?: string };
      if (err.name === "TimeoutError") {
        t.lastError = `yield timed out after ${body.graceMs + YIELD_SLACK_MS} ms`;
        this.log(`${t.id}: ${t.lastError}`);
        return "refused";
      }
      // Nothing listening: the tenant is not running, so it holds no VRAM.
      t.reachable = false;
      t.lastError = err.message;
      this.log(`${t.id}: not running (${err.message}); nothing to yield`);
      return "down";
    }
  }

  private async resume(t: Tenant, previousHolder: string): Promise<boolean> {
    if (this.stopped || !this.cardFree() || this.tenants.get(t.id) !== t || !t.parked || this.resumingTenants.has(t)) {
      return false;
    }
    this.resumingTenants.add(t);
    const run = (async (): Promise<boolean> => {
      try {
        const r = await this.fetchImpl(t.resumeUrl, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ reason: "card-free", previousHolder }),
          signal: AbortSignal.timeout(RESUME_MS),
        });
        if (this.tenants.get(t.id) !== t) return false;
        t.reachable = true;
        t.lastResumeStatus = r.status;
        if (!r.ok) {
          t.lastError = `resume answered ${r.status}`;
          if (BUSY_STATUSES.has(r.status) && this.cardFree() && !this.stopped && this.tenants.get(t.id) === t) {
            // Busy, not broken (the leaving engine is still freeing VRAM, or an unleased app holds it): retry when the card reads free.
            t.resumePending = true;
            this.log(`${t.id}: resume answered ${r.status} (card still busy); stays parked, retried when the card reads free`);
            this.startResumeRetry(previousHolder);
          } else this.log(`${t.id}: resume refused (${r.status}); stays parked`);
          return false;
        }
        t.parked = null;
        t.resumePending = false;
        t.lastError = null;
        this.save();
        this.log(`${t.id}: resumed (previous holder ${previousHolder})`);
        return true;
      } catch (e) {
        t.reachable = false;
        t.lastError = (e as Error).message;
        this.log(`${t.id}: resume failed (${t.lastError}); stays parked until the next card-free or its own register`);
        return false;
      } finally {
        this.resumingTenants.delete(t);
      }
    })();
    this.activeResumes.add(run);
    try {
      return await run;
    } finally {
      this.activeResumes.delete(run);
    }
  }

  private cancelResumeSettle() {
    if (this.settleTimer) {
      clearTimeout(this.settleTimer);
      this.settleTimer = null;
    }
  }

  private async scheduleResumeAll(previousHolder: string, tFreed = performance.now()): Promise<string[]> {
    this.cancelResumeSettle();
    if (this.resumeSettleMs <= 0) return this.resumeAll(previousHolder, tFreed);
    const parked = [...this.tenants.values()].filter((t) => t.parked);
    if (!parked.length) return [];
    this.log(`card free after ${previousHolder}; waiting ${Math.round(this.resumeSettleMs / 1000)} s before resuming ${parked.map((t) => t.id).join(", ")} (cancelled if another GPU job arrives)`);
    this.settleTimer = setTimeout(() => {
      this.settleTimer = null;
      if (!this.stopped && this.cardFree()) void this.resumeAll(previousHolder, performance.now());
    }, this.resumeSettleMs);
    return [];
  }

  private async resumeAll(previousHolder: string, tFreed = performance.now()) {
    const parked = [...this.tenants.values()].filter((t) => t.parked);
    const ok = await Promise.all(parked.map((t) => this.resume(t, previousHolder)));
    if (ok.some(Boolean)) this.metrics.lastExitToResumeMs = Math.round(performance.now() - tFreed);
    return parked.filter((_, i) => ok[i]).map((t) => t.id);
  }

  // ----- resume retry: a tenant answered busy while the card was ours to give -----
  private pendingTenants() {
    return [...this.tenants.values()].filter((t) => t.parked && t.resumePending);
  }

  /** Resolves when no resume retry is running (tests; `/status` shows the same as tenants' resumePending). */
  resumeRetryIdle(): Promise<void> {
    return this.retry.loop ?? Promise.resolve();
  }

  private startResumeRetry(previousHolder: string) {
    this.retry.previousHolder = previousHolder;
    if (this.retry.loop) return;
    this.watchForeignGames();
    this.retry.loop = this.resumeRetryLoop().finally(() => {
      this.retry.loop = null;
      this.retry.kick = null;
      for (const pid of this.retry.foreign) this.unwatchIfUnused(pid);
      this.retry.foreign.clear();
    });
  }

  /** Games an agent started without a lease may be what still holds VRAM: their exits wake the retry at once. */
  private watchForeignGames() {
    for (const g of this.agentGames) {
      if (this.retry.foreign.has(g.pid) || g.pid === this.holder?.pid || this.ownerGames.has(g.pid)) continue;
      this.retry.foreign.add(g.pid);
      this.watcher.watch(g.pid);
    }
  }

  /**
   * One look at the card per wake: a watched exit wakes it at once, otherwise a backoff of retryMs.minMs doubling to
   * maxMs (bounded: at most one resume per maxMs, however wrong the probe). Ends when every pending tenant answered 200,
   * was unregistered, or the card was taken (Tier 0 game, Tier 1 lease), which kicks it awake to stop.
   */
  private async resumeRetryLoop() {
    const tStart = performance.now();
    let delay = this.retryMs.minMs;
    let looks = 0;
    const done = () => {
      const pending = this.pendingTenants();
      if (!pending.length || this.stopped) return true;
      if (this.cardFree()) return false;
      for (const t of pending) t.resumePending = false; // still parked: the next card-free (release, exit) resumes it
      this.log(`resume retry stopped: ${this.holder ? `tier 1 ${this.holder.label}` : "the owner's game"} took the card; ${pending.map((t) => t.id).join(", ")} stay parked until it is free`);
      return true;
    };
    while (!done()) {
      await new Promise<void>((go) => {
        const timer = setTimeout(go, delay);
        this.retry.kick = () => {
          clearTimeout(timer);
          go();
        };
      });
      this.retry.kick = null;
      if (done()) return;
      const pending = this.pendingTenants();
      const probe = await this.cardProbe(pending);
      looks++;
      if (done()) return;
      delay = Math.min(delay * 2, this.retryMs.maxMs);
      // The tenant has the last word: a probe that never reads free (a stated vramGb above what the desktop leaves) must
      // not strand it, so every RETRY_ASK_ANYWAY-th busy look asks it anyway (~30 s at the 2 s cap).
      const askAnyway = !probe.free && looks % RETRY_ASK_ANYWAY === 0;
      if (!probe.free && !askAnyway) continue;
      this.log(`${probe.free ? "card reads free" : "card still reads busy, asking anyway"} (${probe.why}) after ${looks} look(s); retrying resume of ${pending.map((t) => t.id).join(", ")}`);
      const run = Promise.all(pending.map((t) => this.resume(t, this.retry.previousHolder)));
      this.retry.inFlight = run;
      const ok = await run.finally(() => (this.retry.inFlight = null));
      if (ok.some(Boolean)) this.metrics.lastRetryResumeMs = Math.round(performance.now() - tStart);
    }
  }

  // ----- Tier 1 & FIFO wait queue -----
  private revokedLeases = new Map<string, { revoked: string; cut: boolean }>();

  private publicWaiters(): PublicWaiter[] {
    return this.waiters.map((w, i) => ({
      position: i + 1,
      jobId: w.id,
      label: w.label,
      pid: w.pid,
      summary: w.summary,
      since: w.since,
      timeoutMs: w.timeoutMs,
    }));
  }

  private removeWaiter(w: Waiter, o: { keepWatch?: boolean } = {}): boolean {
    if (w.done) return false;
    w.done = true;
    const idx = this.waiters.indexOf(w);
    if (idx >= 0) this.waiters.splice(idx, 1);
    if (w.timer) {
      clearTimeout(w.timer);
      w.timer = undefined;
    }
    if (w.signal && w.onAbort) {
      w.signal.removeEventListener("abort", w.onAbort);
      w.onAbort = undefined;
    }
    if (!o.keepWatch) this.unwatchIfUnused(w.pid);
    return true;
  }

  private dropWaitersByPid(pid: number) {
    const dead = this.waiters.filter((w) => w.pid === pid);
    for (const w of dead) {
      if (!this.removeWaiter(w)) continue;
      this.log(`tier 1: queued waiter ${w.label} (pid ${pid}) exited; removed from queue (${this.waiters.length} still waiting)`);
      w.resolve({ status: 410, body: { ok: false, reason: "holder-exited", error: `pid ${pid} exited while waiting` } });
    }
  }

  private failAllWaiters(res: AcquireResult) {
    const body = res.body && typeof res.body === "object" ? (res.body as Record<string, unknown>) : null;
    for (const w of [...this.waiters]) {
      if (!this.removeWaiter(w)) continue;
      w.resolve({ status: res.status, body: body ? { ...body } : res.body });
    }
  }

  private enqueueWaiter(
    req: { id: string; label: string; pid: number; created: number; summary: string | null; graceMs: number; timeoutMs: number | null },
    signal?: AbortSignal,
  ): Promise<AcquireResult> {
    if (signal?.aborted) {
      return Promise.resolve({ status: 499, body: { ok: false, reason: "client-disconnected", error: "client disconnected before queueing" } });
    }
    const tQueued = performance.now();
    return new Promise<AcquireResult>((resolve) => {
      const waiter: Waiter = {
        ...req,
        since: now(),
        signal,
        done: false,
        resolve,
      };
      if (signal) {
        waiter.onAbort = () => {
          if (!this.removeWaiter(waiter)) return;
          this.log(`tier 1: queued waiter ${waiter.label} (pid ${waiter.pid}) disconnected; removed from queue (${this.waiters.length} still waiting)`);
          waiter.resolve({ status: 499, body: { ok: false, reason: "client-disconnected", error: "client disconnected while waiting" } });
        };
        signal.addEventListener("abort", waiter.onAbort, { once: true });
      }
      if (waiter.timeoutMs !== null && waiter.timeoutMs > 0) {
        waiter.timer = setTimeout(() => {
          if (!this.removeWaiter(waiter)) return;
          const waitedMs = Math.round(performance.now() - tQueued);
          this.log(`tier 1: queued waiter ${waiter.label} (pid ${waiter.pid}) timed out after ${waitedMs} ms (${this.waiters.length} still waiting)`);
          waiter.resolve({ status: 408, body: { ok: false, reason: "wait-timeout", waitedMs, error: `timed out waiting for GPU after ${waitedMs} ms` } });
        }, waiter.timeoutMs);
      }
      this.waiters.push(waiter);
      this.watcher.watch(waiter.pid);
      this.log(`tier 1: queued ${waiter.label} (pid ${waiter.pid}) at position ${this.waiters.length}`);
    });
  }

  private afterCardFree(previousHolder: string, tFreed = performance.now()): Promise<string[]> {
    this.lastHolderLabel = previousHolder;
    if (this.stopped || !this.cardFree()) return Promise.resolve([]);
    if (this.waiters.length > 0 || this.drainingQueue) {
      if (!this.drainingQueue) {
        this.log(`card free after ${previousHolder}; waking next queued GPU waiter (${this.waiters[0].label}, ${this.waiters.length} waiting)`);
        this.drainQueue();
      }
      return Promise.resolve([]);
    }
    return this.scheduleResumeAll(previousHolder, tFreed);
  }

  private drainQueue() {
    if (this.stopped || this.drainingQueue || !this.cardFree() || this.waiters.length === 0) return;
    this.drainingQueue = true;
    void this.runDrainQueue();
  }

  private async runDrainQueue() {
    try {
      while (!this.stopped && this.cardFree() && this.waiters.length > 0) {
        const next = this.waiters[0];
        if (next.done) {
          this.waiters.shift();
          continue;
        }
        // Fresh look before granting: the owner may have started a game right as the previous holder ended.
        const procs = await this.watcher.snap();
        if (this.stopped) return;
        if (!this.cardFree()) return; // owner game took the card during snap(); waiter stays at #1
        if (next.done || this.waiters[0] !== next) continue; // waiter exited / disconnected / timed out during snap()
        const badPid = checkLeasePid(procs, next.pid);
        if (badPid) {
          this.removeWaiter(next);
          next.resolve({ status: 400, body: { ok: false, reason: "bad-request", error: badPid } });
          continue;
        }
        this.removeWaiter(next, { keepWatch: true });
        next.created = procs.find((p) => p.pid === next.pid)?.created ?? next.created;
        const lease: Lease = {
          tier: 1,
          id: next.id,
          label: next.label,
          pid: next.pid,
          created: next.created,
          summary: next.summary,
          since: now(),
          graceMs: next.graceMs,
          granted: false,
          revoked: null,
        };
        this.log(`tier 1: dequeued ${next.label} (pid ${next.pid}); ${this.waiters.length} still waiting`);
        const res = await this.grantLease(lease, { t0: performance.now(), signal: next.signal });
        next.resolve(res);
        if ((res.status === 410 || res.status === 499) && this.cardFree() && this.waiters.length > 0) continue;
        if (res.status === 503 && this.cardFree() && this.waiters.length > 0) this.failAllWaiters(res);
        return;
      }
      if (!this.stopped && this.cardFree() && this.waiters.length === 0) {
        void this.scheduleResumeAll(this.lastHolderLabel || "queue-empty");
      }
    } finally {
      this.drainingQueue = false;
      if (!this.stopped && this.cardFree() && this.waiters.length > 0) this.drainQueue();
    }
  }

  private async grantLease(lease: Lease, o: { t0: number; signal?: AbortSignal }): Promise<AcquireResult> {
    this.holder = lease; // reserved now, so another acquire during the yield sees the card as held
    this.watcher.watch(lease.pid);
    this.cancelResumeSettle();
    this.retry.kick?.(); // a pending resume retry stops: the card is this job's
    // Wait for any resume (direct or retried) already on the wire so that tenant is yielded below instead of loading onto our card.
    while (this.retry.inFlight || this.activeResumes.size > 0) {
      const pending: Promise<unknown>[] = [...this.activeResumes];
      if (this.retry.inFlight) pending.push(this.retry.inFlight);
      await Promise.all(pending);
    }
    const loaded = [...this.tenants.values()].filter((t) => !t.parked);
    const results = await Promise.all(loaded.map((t) => this.yieldTenant(t, { reason: `job:${lease.label}`, summary: lease.summary, urgent: false, graceMs: lease.graceMs })));
    /** Not granted after all: put back every tenant this acquire unloaded unless a queued waiter or the owner's game holds the card. */
    const abort = async (status: number, body: Record<string, unknown>): Promise<AcquireResult> => {
      if (this.holder === lease) this.holder = null;
      if (!lease.revoked) this.unwatchIfUnused(lease.pid);
      if ((status === 410 || status === 499) && this.cardFree() && this.waiters.length > 0) {
        this.log(`tier 1: ${lease.label} not granted (${status}); handing parked card directly to queued waiter ${this.waiters[0].label}`);
        if (!this.drainingQueue) this.drainQueue();
        return { status, body: { ok: false, ...body, resumed: [] } };
      }
      const back = loaded.filter((t, i) => results[i] === "parked" && t.parked && this.tenants.get(t.id) === t);
      const ok = this.cardFree() ? await Promise.all(back.map((t) => this.resume(t, lease.label))) : [];
      const resumed = back.filter((_, i) => ok[i]).map((t) => t.id);
      if (resumed.length) this.log(`tier 1: ${lease.label} not granted (${status}); resumed ${resumed.join(", ")} it had yielded`);
      const result: AcquireResult = { status, body: { ok: false, ...body, resumed } };
      if (status === 503 && this.cardFree() && this.waiters.length > 0 && !this.drainingQueue) {
        this.failAllWaiters(result);
      }
      return result;
    };
    if (lease.revoked) return abort(409, { reason: "owner-game", error: lease.revoked });
    if (this.holder !== lease) return abort(410, { reason: "holder-exited", error: `pid ${lease.pid} exited before the lease was granted` });
    if (o.signal?.aborted) return abort(499, { reason: "client-disconnected", error: "client disconnected before the lease was granted" });
    const refused = loaded.filter((_, i) => results[i] === "refused");
    if (refused.length) return abort(503, { reason: "yield-failed", tenants: refused.map((t) => ({ id: t.id, error: t.lastError })) });
    lease.granted = true;
    this.save();
    this.metrics.lastYieldToGrantMs = Math.round(performance.now() - o.t0);
    const yielded = loaded.filter((_, i) => results[i] === "parked").map((t) => t.id);
    this.log(`tier 1: granted ${lease.label} (pid ${lease.pid}) in ${this.metrics.lastYieldToGrantMs} ms${yielded.length ? `; yielded ${yielded.join(", ")}` : ""}`);
    return { status: 200, body: { ok: true, lease, yielded, ms: this.metrics.lastYieldToGrantMs } };
  }

  async acquire(b: AcquireRequest, signal?: AbortSignal): Promise<AcquireResult> {
    const t0 = performance.now();
    if (!b.jobId || typeof b.pid !== "number" || !(b.pid > 0)) return { status: 400, body: { ok: false, reason: "bad-request", error: "need jobId and pid" } };
    if (b.resource && b.resource !== RESOURCE) return { status: 400, body: { ok: false, reason: "bad-request", error: `only ${RESOURCE}` } };
    const wait = b.wait === true;
    let timeoutMs: number | null = null;
    if (wait && b.timeoutMs !== undefined) {
      if (typeof b.timeoutMs !== "number" || !Number.isFinite(b.timeoutMs) || b.timeoutMs < 0) {
        return { status: 400, body: { ok: false, reason: "bad-request", error: "timeoutMs must be a non-negative finite number" } };
      }
      timeoutMs = b.timeoutMs;
    }
    if (this.holder?.id === b.jobId && this.holder.granted) {
      // Same job again: move the watched pid (compute run leases with its own pid, then names the command it spawned).
      const h = this.holder;
      if (h.pid !== b.pid) {
        const procs = await this.watcher.snap();
        if (this.holder !== h) return { status: 410, body: { ok: false, reason: "holder-exited", error: `lease ${h.id} ended meanwhile` } };
        const prevPid = h.pid;
        h.pid = b.pid;
        h.created = procs.find((p) => p.pid === b.pid)?.created ?? 0;
        this.watcher.watch(b.pid);
        this.unwatchIfUnused(prevPid);
        this.save();
        this.log(`tier 1: ${h.label} now watching pid ${b.pid}`);
      }
      return { status: 200, body: { ok: true, lease: h, repointed: true } };
    }
    if (this.waiters.some((w) => w.id === b.jobId)) {
      return { status: 409, body: { ok: false, reason: "already-queued", error: `jobId ${b.jobId} is already waiting in the queue` } };
    }
    // A fresh look before deciding: the owner may have started a game since the last foreground change.
    const procs = await this.watcher.snap();
    const badPid = checkLeasePid(procs, b.pid);
    if (badPid) return { status: 400, body: { ok: false, reason: "bad-request", error: badPid } };
    if (this.waiters.some((w) => w.id === b.jobId)) {
      return { status: 409, body: { ok: false, reason: "already-queued", error: `jobId ${b.jobId} is already waiting in the queue` } };
    }
    if (signal?.aborted) {
      return { status: 499, body: { ok: false, reason: "client-disconnected", error: "client disconnected before acquiring" } };
    }
    const label = b.label || b.jobId;
    const graceMs = Math.max(0, Number(b.graceMs ?? 15_000));
    const created = procs.find((p) => p.pid === b.pid)?.created ?? 0;
    const busy = this.ownerGames.size > 0 || this.holder !== null || this.drainingQueue || this.waiters.length > 0;
    if (busy) {
      if (!wait) {
        if (this.ownerGames.size) {
          const g = [...this.ownerGames.values()][0];
          return { status: 409, body: { ok: false, reason: "owner-game", game: { pid: g.pid, name: g.name, since: g.since } } };
        }
        if (this.holder) return { status: 409, body: { ok: false, reason: "held", holder: this.publicHolder() } };
        return { status: 409, body: { ok: false, reason: "queued", queueDepth: this.waiters.length, waiters: this.publicWaiters() } };
      }
      if (timeoutMs === 0) {
        return { status: 408, body: { ok: false, reason: "wait-timeout", waitedMs: 0, error: "timed out waiting for GPU" } };
      }
      return this.enqueueWaiter({ id: b.jobId, label, pid: b.pid, created, summary: b.summary ?? null, graceMs, timeoutMs }, signal);
    }
    const lease: Lease = { tier: 1, id: b.jobId, label, pid: b.pid, created, summary: b.summary ?? null, since: now(), graceMs, granted: false, revoked: null };
    return this.grantLease(lease, { t0, signal });
  }

  async release(b: { jobId?: string }): Promise<{ status: number; body: unknown }> {
    const revoked = b.jobId ? this.revokedLeases.get(b.jobId) : undefined;
    if (revoked) {
      this.revokedLeases.delete(b.jobId!);
      return { status: 200, body: { ok: true, ...revoked } };
    }
    if (!this.holder || this.holder.id !== b.jobId) return { status: 404, body: { ok: false, reason: "not-held" } };
    const h = this.clearHolder()!;
    this.unwatchIfUnused(h.pid);
    this.log(`tier 1: ${h.label} released`);
    const resumed = this.cardFree() ? await this.afterCardFree(h.label) : [];
    return { status: 200, body: { ok: true, revoked: null, resumed } };
  }

  // ----- Tier 2 -----
  async register(b: Partial<Tenant>): Promise<{ status: number; body: unknown }> {
    if (!b.id || !b.yieldUrl || !b.resumeUrl) return { status: 400, body: { ok: false, error: "need id, yieldUrl, resumeUrl" } };
    if ((b.resource ?? RESOURCE) !== RESOURCE) return { status: 400, body: { ok: false, error: `only ${RESOURCE}` } };
    const prev = this.tenants.get(b.id);
    const t: Tenant = {
      id: b.id,
      resource: RESOURCE,
      tier: "resident",
      vramGb: typeof b.vramGb === "number" ? b.vramGb : null,
      yieldUrl: b.yieldUrl,
      resumeUrl: b.resumeUrl,
      statusUrl: b.statusUrl ?? null,
      registeredAt: now(),
      parked: prev?.parked ?? null,
      reachable: true,
      lastError: null,
      resumePending: false,
      lastResumeStatus: prev?.lastResumeStatus ?? null,
    };
    this.tenants.set(t.id, t);
    this.save();
    this.log(`tier 2: ${t.id} registered${t.vramGb ? ` (${t.vramGb} GB VRAM)` : ""}`);
    // A tenant that (re)starts while the card is taken is told to stand aside right away.
    if (!this.cardFree() && !t.parked) {
      const why = this.holder ? { reason: `job:${this.holder.label}`, summary: this.holder.summary, urgent: false, graceMs: this.holder.graceMs } : { reason: `owner:${[...this.ownerGames.values()][0].name}`, summary: "Owner is gaming", urgent: true, graceMs: 0 };
      void this.yieldTenant(t, why, { autoResumeIfFree: true });
    } else if (this.cardFree() && t.parked) void this.resume(t, "register");
    return { status: 200, body: { ok: true, tenant: t, cardFree: this.cardFree() } };
  }

  unregister(id: string) {
    const had = this.tenants.delete(id);
    if (had) {
      this.save();
      this.log(`tier 2: ${id} unregistered`);
    }
    return { status: had ? 200 : 404, body: { ok: had } };
  }

  private publicHolder() {
    if (this.holder) {
      const h = this.holder;
      return { tier: 1, id: h.id, label: h.label, pid: h.pid, summary: h.summary, since: h.since, granted: h.granted };
    }
    const g = [...this.ownerGames.values()][0];
    return g ? { tier: 0, id: "owner", label: g.name, pid: g.pid, summary: `Owner is gaming (${g.name})`, since: g.since } : null;
  }

  status() {
    const tenants = [...this.tenants.values()];
    const waiters = this.publicWaiters();
    return {
      ok: true,
      resource: RESOURCE,
      pid: process.pid,
      url: this.url,
      holder: this.publicHolder(),
      queueDepth: waiters.length,
      waiters,
      tenants,
      parked: tenants.filter((t) => t.parked).map((t) => ({ id: t.id, reason: t.parked!.reason, summary: t.parked!.summary, since: t.parked!.since, resumePending: !!t.resumePending })),
      agentGames: this.agentGames,
      ownerGame: this.ownerGames.size ? [...this.ownerGames.values()].map((g) => ({ pid: g.pid, name: g.name, path: g.path, since: g.since })) : null,
      metrics: this.metrics,
      events: this.events.slice(-20),
    };
  }

  async handle(req: Request): Promise<Response> {
    const json = (status: number, body: unknown) => Response.json(body, { status });
    // Local apps only: a browser page (any Origin) or a DNS-rebound host name never gets in.
    if (req.headers.get("origin")) return json(403, { ok: false, error: "browser requests are refused (local apps only)" });
    if (!isLoopbackHost(req.headers.get("host"))) return json(403, { ok: false, error: "loopback host only" });
    const u = new URL(req.url);
    const body = async () => (await req.json().catch(() => ({}))) as Record<string, unknown>;
    try {
      if (req.method === "GET" && u.pathname === "/status") return json(200, this.status());
      if (req.method === "POST" && u.pathname === "/acquire") {
        const b = (await body()) as AcquireRequest;
        if (typeof b.pid === "number" && b.pid === process.pid) return json(400, { ok: false, reason: "bad-request", error: "pid is the broker" });
        // Parked FIFO waiters stay open past Bun's default 10 s idle timeout until an event wakes them or they abort.
        if (b.wait === true) this.server?.timeout(req, 0);
        const r = await this.acquire(b, req.signal);
        return json(r.status, r.body);
      }
      if (req.method === "POST" && u.pathname === "/release") {
        const r = await this.release((await body()) as { jobId?: string });
        return json(r.status, r.body);
      }
      if (req.method === "POST" && u.pathname === "/tenants/register") {
        const r = await this.register((await body()) as Partial<Tenant>);
        return json(r.status, r.body);
      }
      const m = /^\/tenants\/([^/]+)$/.exec(u.pathname);
      if (req.method === "DELETE" && m) {
        const r = this.unregister(decodeURIComponent(m[1]));
        return json(r.status, r.body);
      }
      return json(404, { ok: false, error: "no such route" });
    } catch (e) {
      return json(500, { ok: false, error: (e as Error).message });
    }
  }
}

/** Refuses a lease pid that is an agent/Compute root itself (stopping its tree on Tier 0 would kill the agent). */
export function checkLeasePid(procs: Proc[], pid: number): string | null {
  const p = procs.find((x) => x.pid === pid);
  if (p && isAgentRoot(p.name)) return `pid ${pid} is ${p.name}; lease the job's own process instead`;
  return null;
}

// ---------- CLI ----------

function flag(argv: string[], name: string): string | undefined {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv[i + 1] : undefined;
}
const portFrom = (argv: string[]) => Number(flag(argv, "port") ?? process.env.COMPUTE_GPU_BROKER_PORT ?? DEFAULT_PORT);
const stateFrom = (argv: string[]) => path.resolve(flag(argv, "state-file") ?? process.env.COMPUTE_GPU_BROKER_STATE ?? DEFAULT_STATE);
const quoteArg = (a: string) => (/[\s"]/.test(a) ? `"${a.replace(/"/g, '\\"')}"` : a);
const RUN_KEY = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run";
const RUN_VALUE = "compute-gpu-broker";

export type ServeCommandPlan = {
  runtime: "blood" | "bun";
  argv: string[];
};

/**
 * Finds the installed standalone Blood `gpu-broker` binary (`~/.local/bin/gpu-broker.exe` on Windows,
 * `~/.local/bin/gpu-broker` on POSIX) or `COMPUTE_GPU_BROKER_EXE`. Returns null when absent or when
 * `COMPUTE_GPU_BROKER_RUNTIME=bun` forces the Bun fallback.
 */
export function resolveNativeBrokerExe(env: Record<string, string | undefined> = process.env, platform: NodeJS.Platform = process.platform): string | null {
  if (env.COMPUTE_GPU_BROKER_RUNTIME?.toLowerCase() === "bun") return null;
  const override = env.COMPUTE_GPU_BROKER_EXE?.trim();
  if (override) return existsSync(override) ? path.resolve(override) : null;
  const home = (platform === "win32" ? env.USERPROFILE || env.HOME : env.HOME || env.USERPROFILE) || HOME;
  const binName = platform === "win32" ? "gpu-broker.exe" : "gpu-broker";
  const installed = path.join(home, ".local", "bin", binName);
  return existsSync(installed) ? installed : null;
}

/**
 * Builds the `serve` command line for `start` and `install`: prefers the standalone Blood binary
 * (forwarding exact `--state-file`, `--log`, and `--probe-exe` parity), falling back cleanly to Bun
 * when the native binary is absent.
 */
export function buildServeCommand(
  rest: string[],
  o: {
    nativeExe?: string | null;
    probeExe?: string | null;
    stateFile?: string;
    logFile?: string;
    scriptPath?: string;
    bunExecPath?: string;
  } = {},
): ServeCommandPlan {
  const nativeExe = o.nativeExe !== undefined ? o.nativeExe : resolveNativeBrokerExe();
  if (nativeExe) {
    const args: string[] = ["serve", ...rest];
    if (flag(rest, "state-file") === undefined) args.push("--state-file", o.stateFile ?? stateFrom(rest));
    if (flag(rest, "log") === undefined) args.push("--log", o.logFile ?? DEFAULT_LOG);
    if (!rest.includes("--no-probe") && flag(rest, "probe-exe") === undefined) {
      const probe = o.probeExe !== undefined ? o.probeExe : existsSync(PROBE_EXE) ? prepareProbeExeCopy(PROBE_EXE) : null;
      if (probe) args.push("--probe-exe", probe);
    }
    return { runtime: "blood", argv: [nativeExe, ...args] };
  }
  return {
    runtime: "bun",
    argv: [o.bunExecPath ?? process.execPath, o.scriptPath ?? path.join(import.meta.dir, "gpu-broker.ts"), "serve", ...rest],
  };
}

function writeRuntimeFile(info: { pid: number; port: number; url: string; stateFile: string; runtime: "blood" | "bun" }) {
  mkdirSync(FLEET_DIR, { recursive: true });
  const tmp = `${RUNTIME_FILE}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify({ ...info, startedAt: now() }, null, 2));
  renameSync(tmp, RUNTIME_FILE);
}

/** Resolves when the launched broker answers `/status` (or writes its runtime file), or fails the moment its launcher process exits. */
function waitStarted(launcherPid: number, port: number, o: { stateFile: string; runtime: "blood" | "bun" }): Promise<number> {
  return new Promise((resolve) => {
    let done = false;
    const finish = (code: number, msg: string) => {
      if (done) return;
      done = true;
      w.close();
      clearInterval(live);
      (code ? console.error : console.log)(msg);
      resolve(code);
    };
    const check = async (): Promise<boolean> => {
      if (done) return true;
      try {
        const s = await getStatus(port);
        if (!s?.ok || typeof s.pid !== "number") return false;
        writeRuntimeFile({ pid: s.pid, port, url: s.url, stateFile: o.stateFile, runtime: o.runtime });
        finish(0, `gpu-broker ready on ${s.url} (pid ${s.pid}, ${o.runtime}), ${s.tenants.length} tenant(s)`);
        return true;
      } catch {
        return false;
      }
    };
    mkdirSync(FLEET_DIR, { recursive: true });
    const w = watch(FLEET_DIR, (_e, f) => f && String(f) === path.basename(RUNTIME_FILE) && void check());
    // Liveness, not a deadline: a broker that died during startup ends the wait at once.
    const live = setInterval(async () => {
      if (await check()) return;
      if (!pidAlive(launcherPid)) {
        if (await check()) return;
        finish(1, `gpu-broker (pid ${launcherPid}) exited during startup; see ${DEFAULT_LOG}`);
      }
    }, 150);
    void check();
  });
}

async function getStatus(port: number) {
  const r = await fetch(`http://127.0.0.1:${port}/status`, { signal: AbortSignal.timeout(2000) });
  return (await r.json()) as ReturnType<GpuBroker["status"]>;
}

export async function main(argv: string[]): Promise<number> {
  const [cmd = "status", ...rest] = argv;
  const port = portFrom(rest);
  switch (cmd) {
    case "serve": {
      mkdirSync(FLEET_DIR, { recursive: true });
      const watcher = new ProbeWatcher();
      await watcher.ready;
      const broker = new GpuBroker({ port, stateFile: stateFrom(rest), logFile: flag(rest, "log") ?? DEFAULT_LOG, watcher, resumeSettleMs: 20_000 });
      try {
        await broker.start();
      } catch (e) {
        watcher.close();
        console.error(`gpu-broker: could not listen on 127.0.0.1:${port} (${(e as Error).message})`);
        return 1;
      }
      writeRuntimeFile({ pid: process.pid, port, url: broker.url, stateFile: broker.stateFile, runtime: "bun" });
      console.log(`gpu-broker: ${broker.url} owns ${RESOURCE} (${broker.tenants.size} tenant(s))`);
      return new Promise<number>(() => {}); // serve until stopped
    }
    case "start": {
      try {
        const s = await getStatus(port);
        console.log(`gpu-broker already running (pid ${s.pid}) on ${s.url}`);
        return 0;
      } catch {}
      const stateFile = stateFrom(rest);
      const plan = buildServeCommand(rest, { stateFile });
      const conhost = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "conhost.exe");
      const launchArgv = process.platform === "win32" && existsSync(conhost) ? [conhost, "--headless", ...plan.argv] : plan.argv;
      const line = launchArgv.map(quoteArg).join(" ");
      const ps = [
        "$ErrorActionPreference='Stop'",
        "$si = New-CimInstance -ClassName Win32_ProcessStartup -ClientOnly -Property @{ShowWindow=[uint16]0}",
        "$r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{CommandLine=$env:GB_CMD; CurrentDirectory=$env:USERPROFILE; ProcessStartupInformation=$si}",
        "if ($r.ReturnValue -ne 0) { throw ('Win32_Process.Create returned ' + $r.ReturnValue) }",
        "$r.ProcessId",
      ].join("; ");
      const r = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", ps], { encoding: "utf8", windowsHide: true, env: { ...process.env, GB_CMD: line } });
      const pid = Number(r.stdout.trim());
      if (r.status !== 0 || !pid) throw new Error(`could not launch the broker: ${(r.stderr || r.stdout).trim()}`);
      return waitStarted(pid, port, { stateFile, runtime: plan.runtime });
    }
    case "stop": {
      let pid: number | null = null;
      try {
        pid = (await getStatus(port)).pid;
      } catch {
        console.log("gpu-broker is not running");
        return 0;
      }
      defaultKillTree(pid);
      console.log(`gpu-broker stopped (pid ${pid}); parked tenants are resumed on the next start`);
      return 0;
    }
    case "status": {
      let s: ReturnType<GpuBroker["status"]>;
      try {
        s = await getStatus(port);
      } catch {
        if (rest.includes("--json")) console.log(JSON.stringify({ ok: false, running: false }));
        else console.log(`gpu-broker: not running on 127.0.0.1:${port} (start it with \`compute gpu start\`)`);
        return rest.includes("--json") ? 0 : 3;
      }
      if (rest.includes("--json")) {
        console.log(JSON.stringify(s, null, 2));
        return 0;
      }
      const h = s.holder;
      const at = (iso: string) => new Date(iso).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit", second: "2-digit" });
      console.log(`gpu-broker on ${s.url} (pid ${s.pid}): ${h ? `held by tier ${h.tier} ${h.label} (pid ${h.pid}) since ${at(h.since)}` : "card free"}`);
      if (s.waiters?.length) {
        console.log(`  queue (${s.queueDepth} waiting): ${s.waiters.map((w) => `#${w.position} ${w.label} (pid ${w.pid}) since ${at(w.since)}`).join("; ")}`);
      }
      for (const t of s.tenants) console.log(`  tenant ${t.id}${t.vramGb ? ` ${t.vramGb} GB` : ""}: ${t.parked ? `parked (${t.parked.reason}) since ${at(t.parked.since)}${t.resumePending ? `, resume pending (answered ${t.lastResumeStatus}; retried when the card reads free)` : ""}` : "loaded"}${t.lastError ? `  [${t.lastError}]` : ""}`);
      const m = s.metrics;
      console.log(`  last yield->grant ${m.lastYieldToGrantMs ?? "-"} ms, exit->resume ${m.lastExitToResumeMs ?? "-"} ms, urgent yield ${m.lastUrgentYieldMs ?? "-"} ms, busy->retried resume ${m.lastRetryResumeMs ?? "-"} ms`);
      for (const e of s.events.slice(-5)) console.log(`  ${at(e.t)}  ${e.what}`);
      return 0;
    }
    case "install": {
      const conhost = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "conhost.exe");
      const plan = buildServeCommand(rest, { probeExe: existsSync(PROBE_EXE) ? PROBE_EXE : null });
      const value = [conhost, "--headless", ...plan.argv].map(quoteArg).join(" ");
      const r = spawnSync("reg.exe", ["add", RUN_KEY, "/v", RUN_VALUE, "/t", "REG_SZ", "/d", value, "/f"], { encoding: "utf8", windowsHide: true });
      if (r.status !== 0) throw new Error(`reg add failed: ${r.stderr || r.stdout}`);
      console.log(`gpu-broker (${plan.runtime}) will start at logon (${RUN_KEY}\\${RUN_VALUE}):\n  ${value}`);
      return 0;
    }
    case "uninstall": {
      const r = spawnSync("reg.exe", ["delete", RUN_KEY, "/v", RUN_VALUE, "/f"], { encoding: "utf8", windowsHide: true });
      console.log(r.status === 0 ? "gpu-broker logon entry removed" : "gpu-broker logon entry was not installed");
      return 0;
    }
    default:
      console.error("usage: gpu-broker <serve|start|stop|status|install|uninstall> [--port N] [--state-file F]  (see the top of gpu-broker.ts)");
      return 2;
  }
}

if (import.meta.main) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (e) => {
      console.error(`gpu-broker: ${(e as Error).message}`);
      process.exit(1);
    },
  );
}
