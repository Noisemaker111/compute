// Concurrent Tear model test for the real RTX 3070 GpuBroker (tools/gpu-broker/gpu-broker.ts).
// Injects only an in-memory Watcher, in-memory tenant fetchImpl, and killTree spy so no real GPU process or port is touched.
import { assert, choice, expect, host, test, type Choice } from "@anomaly/tear/mbt";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Proc } from "./games.ts";
import { GpuBroker, type Watcher } from "./gpu-broker.ts";

const JOB_IDS = ["job-a", "job-b", "job-c"] as const;
const JOB_PIDS: Record<(typeof JOB_IDS)[number], number> = { "job-a": 5001, "job-b": 5002, "job-c": 5003 };
const GAME_NAMES = ["cs2.exe", "eldenring.exe"] as const;
const GAME_PIDS: Record<(typeof GAME_NAMES)[number], number> = { "cs2.exe": 7001, "eldenring.exe": 7002 };
const TENANT_NAMES = ["model-server", "whisper"] as const;

type JobId = (typeof JOB_IDS)[number];
type GameName = (typeof GAME_NAMES)[number];
type TenantName = (typeof TENANT_NAMES)[number];

type Act =
  | { op: "acquire"; jobId: JobId }
  | { op: "release"; jobId: JobId | "unknown-job" }
  | { op: "ownerGameStart"; name: GameName }
  | { op: "ownerGameStop"; name: GameName }
  | { op: "registerTenant"; name: TenantName; resident: boolean }
  | { op: "unregisterTenant"; name: TenantName }
  | { op: "checkStatus" };

type Reply =
  | { op: "acquire"; jobId: JobId; status: number; ok: boolean; reason: string | null; repointed: boolean }
  | { op: "release"; jobId: string; status: number; ok: boolean; revoked: string | null }
  | { op: "ownerGameStart"; name: GameName; started: boolean }
  | { op: "ownerGameStop"; name: GameName; stopped: boolean }
  | { op: "registerTenant"; name: TenantName; resident: boolean; status: number; ok: boolean }
  | { op: "unregisterTenant"; name: TenantName; status: number; ok: boolean }
  | { op: "checkStatus"; holderTier: number | null; holderId: string | null; ownerGameCount: number; tenantCount: number };

interface Snap {
  holder: { tier: number; id: string; pid: number; granted?: boolean } | null;
  ownerGames: string[];
  tenants: Array<{ id: string; parked: boolean; parkedReason: string | null; mockParked: boolean }>;
  killedPids: number[];
  resumedAfterUnregister: string[];
}

class FakeWatcher implements Watcher {
  private procCbs: Array<(procs: Proc[], why: string) => void> = [];
  private exitCbs: Array<(pid: number) => void> = [];
  private procs: Proc[] = [
    { pid: 4, ppid: 0, name: "System", created: 1, visible: false, path: null },
    { pid: 100, ppid: 4, name: "explorer.exe", created: 2, visible: true, path: "C:\\Windows\\explorer.exe" },
    { pid: 5001, ppid: 100, name: "worker-job-a.exe", created: 100, visible: false, path: null },
    { pid: 5002, ppid: 100, name: "worker-job-b.exe", created: 101, visible: false, path: null },
    { pid: 5003, ppid: 100, name: "worker-job-c.exe", created: 102, visible: false, path: null },
  ];
  watched = new Set<number>();

  onProcs(cb: (procs: Proc[], why: string) => void): void {
    this.procCbs.push(cb);
  }
  onExit(cb: (pid: number) => void): void {
    this.exitCbs.push(cb);
  }
  async snap(): Promise<Proc[]> {
    // Async hop mirrors real pc-probe IPC so concurrent actions can interleave across awaits.
    await Promise.resolve();
    const copy = this.procs.map((p) => ({ ...p }));
    for (const cb of this.procCbs) cb(copy, "snap");
    return copy;
  }
  watch(pid: number): void {
    this.watched.add(pid);
  }
  unwatch(pid: number): void {
    this.watched.delete(pid);
  }
  close(): void {
    this.watched.clear();
  }

  addOwnerGame(name: GameName): boolean {
    const pid = GAME_PIDS[name];
    if (this.procs.some((p) => p.pid === pid)) return false;
    this.procs.push({
      pid,
      ppid: 100,
      name,
      created: 200 + pid,
      visible: true,
      path: `C:\\Steam\\steamapps\\common\\${name}\\${name}`,
    });
    const copy = this.procs.map((p) => ({ ...p }));
    for (const cb of this.procCbs) cb(copy, "fg");
    return true;
  }

  removeOwnerGame(name: GameName): boolean {
    const pid = GAME_PIDS[name];
    const idx = this.procs.findIndex((p) => p.pid === pid);
    if (idx < 0) return false;
    this.procs.splice(idx, 1);
    if (this.watched.has(pid)) {
      this.watched.delete(pid);
      for (const cb of this.exitCbs) cb(pid);
    }
    return true;
  }
}

class BrokerHarness {
  readonly dir: string;
  readonly watcher = new FakeWatcher();
  readonly broker: GpuBroker;
  readonly killedPids: number[] = [];
  readonly mockParked = new Map<string, boolean>();
  readonly registeredNow = new Set<string>();
  readonly resumedAfterUnregister: string[] = [];
  private inFlight = new Set<Promise<unknown>>();

  constructor() {
    this.dir = mkdtempSync(path.join(os.tmpdir(), "tear-gpu-broker-"));
    const stateFile = path.join(this.dir, "gpu-tenants.json");
    const fetchImpl = (async (input: RequestInfo | URL, _init?: RequestInit) => {
      const p = (async () => {
        const u = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
        const parts = u.pathname.split("/").filter(Boolean); // ["tenants", name, "yield"|"resume"|"status"]
        const name = parts[1];
        const endpoint = parts[2];
        const registeredAtDispatch = this.registeredNow.has(name);
        // Yield a microtask so concurrent rounds genuinely interleave during HTTP yield/resume.
        await Promise.resolve();
        if (endpoint === "yield") {
          this.mockParked.set(name, true);
          return Response.json({ ok: true });
        }
        if (endpoint === "resume") {
          if (!registeredAtDispatch) {
            this.resumedAfterUnregister.push(name);
          }
          this.mockParked.set(name, false);
          return Response.json({ ok: true });
        }
        if (endpoint === "status") {
          const parked = this.mockParked.get(name) ?? false;
          return Response.json({ loaded: !parked, state: parked ? "parked" : "loaded" });
        }
        return Response.json({ ok: false }, { status: 404 });
      })();
      this.inFlight.add(p);
      try {
        return await p;
      } finally {
        this.inFlight.delete(p);
      }
    }) as typeof fetch;

    this.broker = new GpuBroker({
      port: 0,
      stateFile,
      logFile: null,
      watcher: this.watcher,
      killTree: (pid) => {
        this.killedPids.push(pid);
      },
      fetchImpl,
      cardProbe: async () => ({ free: true, why: "mock-free" }),
      resumeSettleMs: 0,
    });
  }

  async init(): Promise<this> {
    await this.broker.start();
    return this;
  }

  async settle(): Promise<void> {
    // Wait for background fire-and-forget yield/resume promises initiated by onProcs/onExit/register.
    for (let i = 0; i < 20; i++) {
      if (this.inFlight.size > 0) {
        await Promise.all([...this.inFlight]);
      }
      await Promise.resolve();
      if (this.inFlight.size === 0) break;
    }
    await this.broker.resumeRetryIdle();
  }

  async apply(a: Act): Promise<Reply> {
    switch (a.op) {
      case "acquire": {
        const r = await this.broker.acquire({
          jobId: a.jobId,
          label: a.jobId,
          pid: JOB_PIDS[a.jobId],
          graceMs: 100,
        });
        const body = r.body as { ok?: boolean; reason?: string; repointed?: boolean };
        return {
          op: "acquire",
          jobId: a.jobId,
          status: r.status,
          ok: Boolean(body.ok),
          reason: body.reason ?? null,
          repointed: Boolean(body.repointed),
        };
      }
      case "release": {
        const r = await this.broker.release({ jobId: a.jobId });
        const body = r.body as { ok?: boolean; revoked?: string | null };
        return {
          op: "release",
          jobId: a.jobId,
          status: r.status,
          ok: Boolean(body.ok),
          revoked: body.revoked ?? null,
        };
      }
      case "ownerGameStart": {
        const started = this.watcher.addOwnerGame(a.name);
        return { op: "ownerGameStart", name: a.name, started };
      }
      case "ownerGameStop": {
        const stopped = this.watcher.removeOwnerGame(a.name);
        return { op: "ownerGameStop", name: a.name, stopped };
      }
      case "registerTenant": {
        const wasRegistered = this.registeredNow.has(a.name);
        this.registeredNow.add(a.name);
        if (!wasRegistered) this.mockParked.set(a.name, false);
        const r = await this.broker.register({
          id: a.name,
          resource: "pc:gpu",
          tier: "resident",
          vramGb: a.resident ? 6.5 : 2.0,
          yieldUrl: `http://127.0.0.1:9999/tenants/${a.name}/yield`,
          resumeUrl: `http://127.0.0.1:9999/tenants/${a.name}/resume`,
          statusUrl: `http://127.0.0.1:9999/tenants/${a.name}/status`,
        });
        const body = r.body as { ok?: boolean };
        return { op: "registerTenant", name: a.name, resident: a.resident, status: r.status, ok: Boolean(body.ok) };
      }
      case "unregisterTenant": {
        this.registeredNow.delete(a.name);
        const r = this.broker.unregister(a.name);
        const body = r.body as { ok?: boolean };
        return { op: "unregisterTenant", name: a.name, status: r.status, ok: Boolean(body.ok) };
      }
      case "checkStatus": {
        const st = this.broker.status();
        return {
          op: "checkStatus",
          holderTier: st.holder?.tier ?? null,
          holderId: st.holder?.id ?? null,
          ownerGameCount: st.ownerGame?.length ?? 0,
          tenantCount: st.tenants.length,
        };
      }
    }
  }

  async snapshot(): Promise<Snap> {
    await this.settle();
    const st = this.broker.status();
    return {
      holder: st.holder
        ? {
            tier: st.holder.tier,
            id: st.holder.id,
            pid: st.holder.pid,
            ...("granted" in st.holder ? { granted: st.holder.granted } : {}),
          }
        : null,
      ownerGames: (st.ownerGame ?? []).map((g) => g.name).sort(),
      tenants: st.tenants
        .map((t) => ({
          id: t.id,
          parked: Boolean(t.parked),
          parkedReason: t.parked?.reason ?? null,
          mockParked: this.mockParked.get(t.id) ?? false,
        }))
        .sort((a, b) => a.id.localeCompare(b.id)),
      killedPids: [...this.killedPids],
      resumedAfterUnregister: [...this.resumedAfterUnregister],
    };
  }

  async close(): Promise<void> {
    await this.settle();
    await this.broker.stop();
    rmSync(this.dir, { recursive: true, force: true });
  }
}

interface ModelState {
  curStep: number;
  roundAcquireGrants: string[];
  roundHadOwnerGameBefore: boolean;
  roundHadOwnerGameStart: boolean;
  roundHadOwnerGameStop: boolean;
  roundTier1HolderBefore: string | null;
  roundReleasedPrevHolder: boolean;
  roundHadUnknownReleaseOnly: boolean;
  roundOps: string[];
}

const broker = host<BrokerHarness, Act, Reply, Snap>({
  open: async () => await new BrokerHarness().init(),
  act: (app, a) => app.apply(a),
  observe: (app) => app.snapshot(),
  close: (app) => app.close(),
});

export default test<Act, ModelState, { broker: typeof broker }>({
  id: "gpu-broker",
  maxSteps: 14,
  concurrency: 2,
  hosts: { broker },
  state: () => ({
    curStep: -1,
    roundAcquireGrants: [],
    roundHadOwnerGameBefore: false,
    roundHadOwnerGameStart: false,
    roundHadOwnerGameStop: false,
    roundTier1HolderBefore: null,
    roundReleasedPrevHolder: false,
    roundHadUnknownReleaseOnly: false,
    roundOps: [],
  }),
  choices(w): Choice<Act>[] {
    const snap = w.snapshots.broker;
    const activeGames = new Set(snap.ownerGames);
    const activeTenants = new Set(snap.tenants.map((t) => t.id));
    const items: Choice<Act>[] = [
      choice<Act>({ op: "acquire", jobId: "job-a" }, 3),
      choice<Act>({ op: "acquire", jobId: "job-b" }, 3),
      choice<Act>({ op: "acquire", jobId: "job-c" }, 2),
      choice<Act>({ op: "release", jobId: "job-a" }, 2),
      choice<Act>({ op: "release", jobId: "job-b" }, 2),
      choice<Act>({ op: "release", jobId: "unknown-job" }, 1),
      choice<Act>({ op: "checkStatus" }, 1),
    ];

    for (const g of GAME_NAMES) {
      if (activeGames.has(g)) {
        items.push(choice<Act>({ op: "ownerGameStop", name: g }, 3));
      } else {
        items.push(choice<Act>({ op: "ownerGameStart", name: g }, 2));
      }
    }

    for (const t of TENANT_NAMES) {
      if (activeTenants.has(t)) {
        items.push(choice<Act>({ op: "unregisterTenant", name: t }, 1));
        items.push(choice<Act>({ op: "registerTenant", name: t, resident: true }, 1));
      } else {
        items.push(choice<Act>({ op: "registerTenant", name: t, resident: true }, 3));
        items.push(choice<Act>({ op: "registerTenant", name: t, resident: false }, 1));
      }
    }
    return items;
  },
  act(w, a) {
    if (w.state.curStep !== w.step) {
      const prev = w.snapshots.broker;
      w.state.curStep = w.step;
      w.state.roundAcquireGrants = [];
      w.state.roundHadOwnerGameBefore = prev.ownerGames.length > 0;
      w.state.roundHadOwnerGameStart = false;
      w.state.roundHadOwnerGameStop = false;
      w.state.roundTier1HolderBefore = prev.holder?.tier === 1 ? prev.holder.id : null;
      w.state.roundReleasedPrevHolder = false;
      w.state.roundHadUnknownReleaseOnly = true;
      w.state.roundOps = [];
    }
    w.state.roundOps.push(a.op);
    if (a.op === "ownerGameStart") w.state.roundHadOwnerGameStart = true;
    if (a.op === "ownerGameStop") w.state.roundHadOwnerGameStop = true;
    if (a.op === "release" && a.jobId === w.state.roundTier1HolderBefore) {
      w.state.roundReleasedPrevHolder = true;
    }
    if (!(a.op === "release" && a.jobId === "unknown-job") && a.op !== "checkStatus") {
      w.state.roundHadUnknownReleaseOnly = false;
    }
    w.hosts.broker.send(a);
  },
  reply(w, sent, raw) {
    const r = raw as Reply;
    if (sent.action.op === "acquire" && r.op === "acquire") {
      if (r.ok && !r.repointed) {
        w.state.roundAcquireGrants.push(r.jobId);
      }
      // If a different Tier-1 job already held the card before this round and wasn't released,
      // another job MUST NOT steal or double-hold the card.
      if (
        w.state.roundTier1HolderBefore !== null &&
        r.jobId !== w.state.roundTier1HolderBefore &&
        !w.state.roundReleasedPrevHolder &&
        !w.state.roundHadOwnerGameStart
      ) {
        assert(
          !r.ok && r.status === 409,
          "no-double-tier1-holder",
          `Tier-1 acquire(${r.jobId}) succeeded (${r.status}) while ${w.state.roundTier1HolderBefore} still held the card`,
        );
      }
      // If a the owner game was already running before this round and no ownerGameStop happened in this round,
      // Tier-1 acquire MUST be refused with 409.
      if (w.state.roundHadOwnerGameBefore && !w.state.roundHadOwnerGameStop) {
        assert(
          !r.ok && r.status === 409,
          "owner-game-preempts-all",
          `Tier-1 acquire(${r.jobId}) returned ${r.status} (ok=${r.ok}) while the owner's game was active`,
        );
      }
    }
    if (sent.action.op === "release" && r.op === "release") {
      assert(
        r.status === 200 || r.status === 404,
        "idempotent-release",
        `release(${r.jobId}) returned unexpected status ${r.status}`,
      );
      if (r.jobId === "unknown-job") {
        assert(
          r.status === 404 && !r.ok,
          "idempotent-release",
          `release(unknown-job) should return 404, got ${r.status}`,
        );
      }
    }
  },
  check(w) {
    const snap = w.snapshots.broker;

    // 1. Never two simultaneous distinct Tier-1 holders granted in one round.
    const distinctGrants = [...new Set(w.state.roundAcquireGrants)];
    assert(
      distinctGrants.length <= 1,
      "no-double-tier1-holder",
      `multiple Tier-1 jobs granted in one round: ${distinctGrants.join(", ")}`,
    );

    // 2. When Tier-0 (the owner's game) is active: no Tier-1 holder, holder is Tier 0, and all registered tenants are parked.
    if (snap.ownerGames.length > 0) {
      assert(
        snap.holder !== null && snap.holder.tier === 0,
        "owner-game-preempts-all",
        `the owner games active (${snap.ownerGames.join(", ")}) but holder is ${JSON.stringify(snap.holder)}`,
      );
      for (const t of snap.tenants) {
        assert(
          t.parked && t.mockParked,
          "owner-game-preempts-all",
          `the owner games active (${snap.ownerGames.join(", ")}) but tenant ${t.id} is not parked (broker.parked=${t.parked}, mockParked=${t.mockParked})`,
        );
      }
    }

    // 3. When a Tier-1 job holds the card, all registered tenants must be parked.
    if (snap.holder !== null && snap.holder.tier === 1) {
      for (const t of snap.tenants) {
        assert(
          t.parked && t.mockParked,
          "no-double-tier1-holder",
          `Tier-1 holder ${snap.holder.id} active but tenant ${t.id} is not parked (broker.parked=${t.parked}, mockParked=${t.mockParked})`,
        );
      }
    }

    // 4. When completely idle (no Tier-0, no Tier-1), registered Tier-2 tenants are resumed cleanly.
    if (snap.ownerGames.length === 0 && snap.holder === null) {
      for (const t of snap.tenants) {
        assert(
          !t.parked && !t.mockParked,
          "idle-resumes-registered-tenants",
          `card is idle but registered tenant ${t.id} is still parked (broker.parked=${t.parked}, reason=${t.parkedReason}, mockParked=${t.mockParked})`,
        );
      }
    }

    // 5. Unregistered tenants are never resumed after unregistering.
    expect(snap.resumedAfterUnregister, "unregistered-never-resumed").toEqual([]);

    // 6. Idempotent release: an unknown release never corrupts or clears the current Tier-1 holder.
    if (w.state.roundHadUnknownReleaseOnly && w.state.roundTier1HolderBefore !== null) {
      assert(
        snap.holder !== null && snap.holder.tier === 1 && snap.holder.id === w.state.roundTier1HolderBefore,
        "idempotent-release",
        `unknown release corrupted holder: expected ${w.state.roundTier1HolderBefore}, got ${JSON.stringify(snap.holder)}`,
      );
    }
    if (snap.holder !== null && snap.holder.tier === 1) {
      assert(
        (JOB_IDS as readonly string[]).includes(snap.holder.id),
        "idempotent-release",
        `holder id corrupted: ${snap.holder.id}`,
      );
    }
  },
});
