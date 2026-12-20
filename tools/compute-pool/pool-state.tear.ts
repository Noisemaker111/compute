// Concurrent Tear model test for real Compute pool state boundaries:
// - tools/compute-pool/boat.mjs (boatWarmGuard, touchWarmSandbox, forgetWarmSandbox, sweepOrphans)
// - tools/compute-pool/place.mjs (buildCandidates, parseNeed)
// - tools/compute-pool/remote.mjs (gitBusyReason)
// Runs completely isolated in a per-trial temp directory with an in-memory Boat CLI runner and fake PID check (zero live VMs or ~/.compute-fleet writes).
import { assert, choice, expect, host, test, type Choice } from "@anomaly/tear/mbt";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  BOAT_DEADLINE,
  BOAT_MAX_WARM,
  BOAT_RESERVE_H,
  BOAT_WARM_IDLE_S,
  boatWarmGuard,
  forgetWarmSandbox,
  readWarmState,
  sweepOrphans,
  touchWarmSandbox,
} from "./boat.mjs";
import { buildCandidates, parseNeed } from "./place.mjs";
import { gitBusyReason } from "./remote.mjs";

const BASE_NOW = Date.parse("2026-12-10T12:00:00Z");
const TEST_PLAN_END = "2030-06-01T14:30:00Z";
const PAST_DEADLINE_NOW = Date.parse(TEST_PLAN_END) + 60_000;
const LIVE_WRITER_PID = 42424;
const CONV_IDS = ["conv-a", "conv-b"] as const;
const LOW_RESERVE_HOURS = [0, 3, BOAT_RESERVE_H] as const;

type ConvId = (typeof CONV_IDS)[number];

interface WarmSandbox {
  id: string;
  name: string;
  state: "ready" | "stopped";
  type: "default" | "large";
  createdAt: string;
}

type Act =
  | { op: "openWarm"; kind: "default" | "large" }
  | { op: "touchWarm"; id: string }
  | { op: "leaseWarm"; id: string }
  | { op: "releaseWarm"; id: string; forget: boolean }
  | { op: "sweep"; advanceIdle: boolean }
  | { op: "placeAtZeroDailyStarts" }
  | { op: "placePastDeadline" }
  | { op: "placeLowReserve"; hoursLeft: number }
  | { op: "setMergeHead" }
  | { op: "clearMergeHead" }
  | { op: "acquireWriterLock"; convId: ConvId }
  | { op: "releaseWriterLock" }
  | { op: "checkBusy"; callerConvId: ConvId | null };

type Reply =
  | { op: "openWarm"; id: string }
  | { op: "touchWarm"; id: string; ok: boolean }
  | { op: "leaseWarm"; id: string; leased: boolean }
  | { op: "releaseWarm"; id: string; released: boolean }
  | { op: "sweep"; deleted: string[] }
  | { op: "placeAtZeroDailyStarts"; warmGuardOk: boolean; places: string[]; readyWarmIds: string[] }
  | { op: "placePastDeadline"; warmGuardOk: boolean; places: string[] }
  | { op: "placeLowReserve"; hoursLeft: number; warmGuardOk: boolean; places: string[] }
  | { op: "setMergeHead" }
  | { op: "clearMergeHead" }
  | { op: "acquireWriterLock"; convId: ConvId }
  | { op: "releaseWriterLock" }
  | { op: "checkBusy"; callerConvId: ConvId | null; reason: string | null };

interface Snap {
  sandboxes: WarmSandbox[];
  leasedIds: string[];
  warmStateKeys: string[];
  hasMergeHead: boolean;
  writerLockConvId: string | null;
  busyChecks: {
    convA: string | null;
    convB: string | null;
    anon: string | null;
  };
}

function makeBilling(overrides: Record<string, unknown> = {}) {
  return {
    plan: "box_20",
    planEnd: TEST_PLAN_END,
    planHoursLeft: 200,
    planHours: 500,
    cancelsAtEnd: true,
    walletUsd: 5,
    keepGoing: false,
    nextStartUsd: 0,
    canStart: true,
    blocked: null,
    startsLeftToday: 100,
    startsLeftMinute: 10,
    startsLeftHour: 50,
    startsLimitMinute: 12,
    startsLimitHour: 60,
    startsLimitDay: 200,
    types: { small: true, default: true, large: true },
    ...overrides,
  };
}

class PoolStateHarness {
  readonly dir: string;
  readonly warmStateFile: string;
  readonly repoDir: string;
  readonly gitDir: string;
  readonly sandboxes = new Map<string, WarmSandbox>();
  readonly leased = new Set<string>();
  private nextVm = 1;
  private boatNowMs = BASE_NOW;
  private lockNowMs = BASE_NOW;
  private prevGcpImage: string | undefined;

  constructor() {
    this.prevGcpImage = process.env.COMPUTE_GCP_IMAGE;
    process.env.COMPUTE_GCP_IMAGE = "none";

    this.dir = mkdtempSync(path.join(os.tmpdir(), "tear-pool-state-"));
    this.warmStateFile = path.join(this.dir, "boat-warm.json");
    this.repoDir = path.join(this.dir, "repo");
    this.gitDir = path.join(this.repoDir, ".git");
    mkdirSync(this.gitDir, { recursive: true });
    writeFileSync(path.join(this.gitDir, "HEAD"), "ref: refs/heads/main\n");
  }

  private fakeBoatRun = async (args: string[]) => {
    // Async hop mirrors real boat CLI subprocesses so concurrent rounds can interleave.
    await Promise.resolve();
    if (args[0] === "delete") {
      const id = args[1];
      this.sandboxes.delete(id);
      return { ok: true, code: 0, out: JSON.stringify({ deleted: id }), err: "" };
    }
    if (args[0] === "list") {
      return {
        ok: true,
        code: 0,
        out: JSON.stringify({ sandboxes: [...this.sandboxes.values()] }),
        err: "",
      };
    }
    // `boat ssh <id> <check>`: the sweep asks the VM itself whether a job runs on it (boat.mjs boatVmBusy). A job runs
    // on a VM exactly while it is leased here.
    if (args[0] === "ssh") {
      const id = args[1];
      if (!this.sandboxes.has(id)) return { ok: false, code: 255, out: "", err: `no sandbox ${id}` };
      return { ok: true, code: 0, out: this.leased.has(id) ? "CW_BUSY" : "CW_IDLE", err: "" };
    }
    return { ok: false, code: 1, out: "", err: `unexpected args: ${args.join(" ")}` };
  };

  private buildSnapForPlace(billing: ReturnType<typeof makeBilling>, now: number) {
    return {
      now,
      pc: null,
      vps: { reachable: false, error: "offline in test" },
      colab: { available: false, error: "off" },
      gcp: { available: false, error: "off" },
      boat: {
        available: true,
        billing,
        sandboxes: [...this.sandboxes.values()].map((s) => ({ ...s })),
      },
    };
  }

  async apply(a: Act): Promise<Reply> {
    switch (a.op) {
      case "openWarm": {
        this.boatNowMs += 1_000;
        const n = this.nextVm++;
        const hex = n.toString(16).padStart(6, "0");
        const id = `sbx-${hex}`;
        const name = `pool-warm-${a.kind}-${hex}`;
        const sbx: WarmSandbox = {
          id,
          name,
          state: "ready",
          type: a.kind,
          createdAt: new Date(this.boatNowMs).toISOString(),
        };
        this.sandboxes.set(id, sbx);
        touchWarmSandbox(id, this.boatNowMs, this.warmStateFile, { type: a.kind, name });
        return { op: "openWarm", id };
      }
      case "touchWarm": {
        this.boatNowMs += 1_000;
        if (!this.sandboxes.has(a.id)) return { op: "touchWarm", id: a.id, ok: false };
        touchWarmSandbox(a.id, this.boatNowMs, this.warmStateFile);
        return { op: "touchWarm", id: a.id, ok: true };
      }
      case "leaseWarm": {
        if (!this.sandboxes.has(a.id) || this.leased.has(a.id)) {
          return { op: "leaseWarm", id: a.id, leased: false };
        }
        this.leased.add(a.id);
        this.boatNowMs += 1_000;
        touchWarmSandbox(a.id, this.boatNowMs, this.warmStateFile);
        return { op: "leaseWarm", id: a.id, leased: true };
      }
      case "releaseWarm": {
        const had = this.leased.delete(a.id);
        if (had && a.forget) {
          this.sandboxes.delete(a.id);
          forgetWarmSandbox(a.id, this.warmStateFile);
        } else if (had && this.sandboxes.has(a.id)) {
          this.boatNowMs += 1_000;
          touchWarmSandbox(a.id, this.boatNowMs, this.warmStateFile);
        }
        return { op: "releaseWarm", id: a.id, released: had };
      }
      case "sweep": {
        const sweepNow = a.advanceIdle ? this.boatNowMs + (BOAT_WARM_IDLE_S + 10) * 1000 : this.boatNowMs + 500;
        if (a.advanceIdle) this.boatNowMs = sweepNow;
        const livePlaces = new Set([...this.leased].map((id) => `boat:${id}`));
        const deleted = await sweepOrphans({
          sandboxes: [...this.sandboxes.values()].map((s) => ({ ...s })),
          liveJobIds: new Set(),
          livePlaces,
          isLeased: (s: { id: string }) => this.leased.has(s.id),
          now: sweepNow,
          run: this.fakeBoatRun,
          maxWarm: BOAT_MAX_WARM,
          idleS: BOAT_WARM_IDLE_S,
          warmStateFile: this.warmStateFile,
        });
        return { op: "sweep", deleted };
      }
      case "placeAtZeroDailyStarts": {
        const billing = makeBilling({
          startsLeftToday: 0,
          nextStartUsd: 0.05,
        });
        const warmGuard = boatWarmGuard(billing, { now: this.boatNowMs });
        const readyWarmIds = [...this.sandboxes.values()]
          .filter((s) => s.state === "ready")
          .map((s) => s.id)
          .sort();
        const { candidates } = buildCandidates(parseNeed("cpu"), this.buildSnapForPlace(billing, this.boatNowMs));
        return {
          op: "placeAtZeroDailyStarts",
          warmGuardOk: warmGuard.ok,
          places: candidates.map((c: { place: string }) => c.place),
          readyWarmIds,
        };
      }
      case "placePastDeadline": {
        const billing = makeBilling();
        const warmGuard = boatWarmGuard(billing, { now: PAST_DEADLINE_NOW });
        const { candidates } = buildCandidates(parseNeed("cpu"), this.buildSnapForPlace(billing, PAST_DEADLINE_NOW));
        return {
          op: "placePastDeadline",
          warmGuardOk: warmGuard.ok,
          places: candidates.map((c: { place: string }) => c.place),
        };
      }
      case "placeLowReserve": {
        const billing = makeBilling({ planHoursLeft: a.hoursLeft });
        const warmGuard = boatWarmGuard(billing, { now: this.boatNowMs });
        const { candidates } = buildCandidates(parseNeed("cpu"), this.buildSnapForPlace(billing, this.boatNowMs));
        return {
          op: "placeLowReserve",
          hoursLeft: a.hoursLeft,
          warmGuardOk: warmGuard.ok,
          places: candidates.map((c: { place: string }) => c.place),
        };
      }
      case "setMergeHead": {
        writeFileSync(path.join(this.gitDir, "MERGE_HEAD"), "0123456789abcdef0123456789abcdef01234567\n");
        return { op: "setMergeHead" };
      }
      case "clearMergeHead": {
        rmSync(path.join(this.gitDir, "MERGE_HEAD"), { force: true });
        return { op: "clearMergeHead" };
      }
      case "acquireWriterLock": {
        this.lockNowMs += 1_000;
        const lock = {
          convId: a.convId,
          pid: LIVE_WRITER_PID,
          startedAt: new Date(this.lockNowMs).toISOString(),
          updatedAt: new Date(this.lockNowMs).toISOString(),
        };
        writeFileSync(path.join(this.gitDir, "compute-writer.lock"), JSON.stringify(lock));
        return { op: "acquireWriterLock", convId: a.convId };
      }
      case "releaseWriterLock": {
        rmSync(path.join(this.gitDir, "compute-writer.lock"), { force: true });
        return { op: "releaseWriterLock" };
      }
      case "checkBusy": {
        const reason = gitBusyReason(this.repoDir, {
          callerConvId: a.callerConvId,
          nowMs: this.lockNowMs,
          pidAlive: (pid: number) => pid === LIVE_WRITER_PID,
        });
        return { op: "checkBusy", callerConvId: a.callerConvId, reason };
      }
    }
  }

  snapshot(): Snap {
    const lockPath = path.join(this.gitDir, "compute-writer.lock");
    let writerLockConvId: string | null = null;
    if (existsSync(lockPath)) {
      try {
        writerLockConvId = JSON.parse(readFileSync(lockPath, "utf8")).convId ?? null;
      } catch {}
    }
    const check = (callerConvId: string | null) =>
      gitBusyReason(this.repoDir, {
        callerConvId,
        nowMs: this.lockNowMs,
        pidAlive: (pid: number) => pid === LIVE_WRITER_PID,
      });

    return {
      sandboxes: [...this.sandboxes.values()].sort((a, b) => a.id.localeCompare(b.id)),
      leasedIds: [...this.leased].sort(),
      warmStateKeys: Object.keys(readWarmState(this.warmStateFile)).sort(),
      hasMergeHead: existsSync(path.join(this.gitDir, "MERGE_HEAD")),
      writerLockConvId,
      busyChecks: {
        convA: check("conv-a"),
        convB: check("conv-b"),
        anon: check(null),
      },
    };
  }

  close(): void {
    if (this.prevGcpImage === undefined) delete process.env.COMPUTE_GCP_IMAGE;
    else process.env.COMPUTE_GCP_IMAGE = this.prevGcpImage;
    rmSync(this.dir, { recursive: true, force: true });
  }
}

interface ModelState {
  curStep: number;
  leasedBeforeRound: string[];
  roundActions: Act[];
  roundSweepDeleted: string[];
}

const pool = host<PoolStateHarness, Act, Reply, Snap>({
  open: () => new PoolStateHarness(),
  act: (app, a) => app.apply(a),
  observe: (app) => app.snapshot(),
  close: (app) => app.close(),
});

export default test<Act, ModelState, { pool: typeof pool }>({
  id: "compute-pool-state",
  maxSteps: 16,
  concurrency: 2,
  hosts: { pool },
  state: () => ({
    curStep: -1,
    leasedBeforeRound: [],
    roundActions: [],
    roundSweepDeleted: [],
  }),
  choices(w): Choice<Act>[] {
    const snap = w.snapshots.pool;
    const leased = new Set(snap.leasedIds);
    const items: Choice<Act>[] = [
      choice<Act>({ op: "openWarm", kind: "default" }, 3),
      choice<Act>({ op: "openWarm", kind: "large" }, 2),
      choice<Act>({ op: "sweep", advanceIdle: false }, 3),
      choice<Act>({ op: "sweep", advanceIdle: true }, 1),
      choice<Act>({ op: "placeAtZeroDailyStarts" }, 3),
      choice<Act>({ op: "placePastDeadline" }, 2),
      ...LOW_RESERVE_HOURS.map((hoursLeft) => choice<Act>({ op: "placeLowReserve", hoursLeft }, 1)),
      choice<Act>({ op: "checkBusy", callerConvId: "conv-a" }, 2),
      choice<Act>({ op: "checkBusy", callerConvId: "conv-b" }, 2),
      choice<Act>({ op: "checkBusy", callerConvId: null }, 1),
    ];

    for (const s of snap.sandboxes) {
      items.push(choice<Act>({ op: "touchWarm", id: s.id }, 1));
      if (leased.has(s.id)) {
        items.push(choice<Act>({ op: "releaseWarm", id: s.id, forget: false }, 2));
        items.push(choice<Act>({ op: "releaseWarm", id: s.id, forget: true }, 1));
      } else {
        items.push(choice<Act>({ op: "leaseWarm", id: s.id }, 2));
      }
    }

    if (snap.hasMergeHead) {
      items.push(choice<Act>({ op: "clearMergeHead" }, 2));
    } else {
      items.push(choice<Act>({ op: "setMergeHead" }, 2));
    }

    if (snap.writerLockConvId) {
      items.push(choice<Act>({ op: "releaseWriterLock" }, 2));
    }
    for (const convId of CONV_IDS) {
      items.push(choice<Act>({ op: "acquireWriterLock", convId }, 2));
    }

    return items;
  },
  act(w, a) {
    if (w.state.curStep !== w.step) {
      w.state.curStep = w.step;
      w.state.leasedBeforeRound = [...w.snapshots.pool.leasedIds];
      w.state.roundActions = [];
      w.state.roundSweepDeleted = [];
    }
    w.state.roundActions.push(a);
    w.hosts.pool.send(a);
  },
  reply(w, sent, raw) {
    const r = raw as Reply;

    if (sent.action.op === "sweep" && r.op === "sweep") {
      w.state.roundSweepDeleted.push(...r.deleted);
    }

    // 1. 0 starts/day blocks boat:new while STILL offering ready pool-warm-* VMs.
    if (sent.action.op === "placeAtZeroDailyStarts" && r.op === "placeAtZeroDailyStarts") {
      assert(r.warmGuardOk, "warm-bypasses-daily-cap", "boatWarmGuard unexpectedly refused at 0 starts/day with healthy reserve");
      assert(
        !r.places.includes("boat:new"),
        "warm-bypasses-daily-cap",
        `boat:new was offered despite 0 starts/day (places=${r.places.join(", ")})`,
      );
      for (const id of r.readyWarmIds) {
        assert(
          r.places.includes(`boat:${id}`),
          "warm-bypasses-daily-cap",
          `ready warm VM boat:${id} was NOT offered at 0 starts/day (places=${r.places.join(", ")})`,
        );
      }
    }

    // 2. Past paid deadline OR planHoursLeft <= BOAT_RESERVE_H refuses BOTH boat:new and warm VMs.
    if (sent.action.op === "placePastDeadline" && r.op === "placePastDeadline") {
      assert(!r.warmGuardOk, "never-spend-wallet-or-past-deadline", "boatWarmGuard allowed reuse past BOAT_DEADLINE");
      const boatPlaces = r.places.filter((p) => p.startsWith("boat:"));
      expect(boatPlaces, "never-spend-wallet-or-past-deadline").toEqual([]);
    }
    if (sent.action.op === "placeLowReserve" && r.op === "placeLowReserve") {
      assert(
        !r.warmGuardOk,
        "never-spend-wallet-or-past-deadline",
        `boatWarmGuard allowed reuse at planHoursLeft=${r.hoursLeft} <= ${BOAT_RESERVE_H}`,
      );
      const boatPlaces = r.places.filter((p) => p.startsWith("boat:"));
      expect(boatPlaces, "never-spend-wallet-or-past-deadline").toEqual([]);
    }
  },
  check(w) {
    const snap = w.snapshots.pool;
    const actions = w.state.roundActions;
    const hadSweep = actions.some((a) => a.op === "sweep");
    const hadOpen = actions.some((a) => a.op === "openWarm");
    const releasedIds = new Set(
      actions
        .filter((a): a is Extract<Act, { op: "releaseWarm" }> => a.op === "releaseWarm")
        .map((a) => a.id),
    );

    // 3. sweepOrphans never deletes a leased warm VM and trims excess unleased warm VMs down to BOAT_MAX_WARM.
    if (hadSweep) {
      const deletedSet = new Set(w.state.roundSweepDeleted);
      for (const id of w.state.leasedBeforeRound) {
        if (releasedIds.has(id)) continue;
        assert(
          !deletedSet.has(id),
          "sweep-respects-leases-and-cap",
          `sweepOrphans deleted leased warm VM ${id}`,
        );
        assert(
          snap.sandboxes.some((s) => s.id === id),
          "sweep-respects-leases-and-cap",
          `leased warm VM ${id} disappeared after sweep`,
        );
      }
      if (!hadOpen && releasedIds.size === 0) {
        const leasedNow = new Set(snap.leasedIds);
        const unleasedWarmCount = snap.sandboxes.filter((s) => !leasedNow.has(s.id)).length;
        assert(
          unleasedWarmCount <= BOAT_MAX_WARM,
          "sweep-respects-leases-and-cap",
          `sweep left ${unleasedWarmCount} unleased warm VMs (> BOAT_MAX_WARM=${BOAT_MAX_WARM})`,
        );
      }
    }

    // 4. gitBusyReason ALWAYS returns non-null when MERGE_HEAD exists or another convId holds a live compute-writer.lock,
    // and returns null for the lock's own convId (when no MERGE_HEAD).
    if (snap.hasMergeHead) {
      assert(
        snap.busyChecks.convA !== null && snap.busyChecks.convB !== null && snap.busyChecks.anon !== null,
        "checkout-guard-sound",
        `MERGE_HEAD exists but gitBusyReason returned null (${JSON.stringify(snap.busyChecks)})`,
      );
    } else if (snap.writerLockConvId === "conv-a") {
      expect(snap.busyChecks.convA, "checkout-guard-sound").toEqual(null);
      assert(
        snap.busyChecks.convB !== null && snap.busyChecks.anon !== null,
        "checkout-guard-sound",
        `conv-a holds writer lock but other callers were not blocked (${JSON.stringify(snap.busyChecks)})`,
      );
    } else if (snap.writerLockConvId === "conv-b") {
      expect(snap.busyChecks.convB, "checkout-guard-sound").toEqual(null);
      assert(
        snap.busyChecks.convA !== null && snap.busyChecks.anon !== null,
        "checkout-guard-sound",
        `conv-b holds writer lock but other callers were not blocked (${JSON.stringify(snap.busyChecks)})`,
      );
    } else {
      expect(snap.busyChecks.convA, "checkout-guard-sound").toEqual(null);
      expect(snap.busyChecks.convB, "checkout-guard-sound").toEqual(null);
      expect(snap.busyChecks.anon, "checkout-guard-sound").toEqual(null);
    }
  },
});
