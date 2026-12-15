// Concurrent Tear model test for the real pc-sandbox FluidController, stepFluidCpuPct, and Daemon fluid/limits coordination (tools/pc-sandbox/pc-sandbox.ts).
// Uses an in-memory fake Supervisor and SmoothnessProbe callback so zero real processes or pc-probe binaries are launched.
import { assert, choice, expect, host, test, type Choice } from "@anomaly/tear/mbt";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  Daemon,
  FLUID_BUSY_CPU_PCT,
  FLUID_GAME_FLOOR_PCT,
  SmoothnessProbe,
  type FluidState,
  type Supervisor,
  type SupervisorEvent,
  type Tick,
} from "./pc-sandbox.ts";

const MANUAL_CEILINGS = [10, 15, 40, 60, 80] as const;
const IDLE_CPU_SAMPLES = [0, 5, 14] as const;
const BUSY_CPU_SAMPLES = [15, 45, 85] as const;

type Act =
  | { op: "setManualCeiling"; pct: number }
  | { op: "clearManualCeiling" }
  | { op: "gameStart" }
  | { op: "gameStop" }
  | { op: "smoothnessDegraded"; sandboxCpuPct: number }
  | { op: "smoothnessClear"; sandboxCpuPct: number };

type Reply = {
  op: Act["op"];
  fluid: FluidState;
  stateLimitCpuPct: number;
  kernelCpuPct: number;
  activeGame: string | null;
};

interface Snap {
  fluid: FluidState;
  stateLimitCpuPct: number;
  kernelCpuPct: number;
  activeGame: string | null;
}

class FluidHarness {
  readonly dir: string;
  readonly daemon: Daemon;
  readonly tick: Tick;
  private clockMs = 10_000;
  private nextSmoothPayload = JSON.stringify({
    smooth: { wake: { p99: 0.7 }, frames: { ok: true, dropped: 0 }, dwm: { live: false, dropped: 0 } },
  });
  private prevNoSmooth: string | undefined;
  private prevNoGpu: string | undefined;

  constructor() {
    this.prevNoSmooth = process.env.PC_SANDBOX_NO_SMOOTH_PROBE;
    this.prevNoGpu = process.env.PC_SANDBOX_NO_GPU_PROBE;
    delete process.env.PC_SANDBOX_NO_SMOOTH_PROBE;
    process.env.PC_SANDBOX_NO_GPU_PROBE = "1";

    this.dir = mkdtempSync(path.join(os.tmpdir(), "tear-pc-fluid-"));
    const stateFile = path.join(this.dir, "pc-sandbox.json");
    this.daemon = new Daemon(
      {
        host: "127.0.0.1",
        port: 3999,
        baseDir: path.join(this.dir, "base"),
        limits: { cpuPct: 100, ramMb: 16384 },
        noHub: true,
        noWall: true,
      },
      stateFile,
    );
    this.daemon.autoPauseOnGame = true;

    const events = new EventTarget();
    this.tick = {
      type: "tick",
      t: 0,
      active: 2,
      total: 2,
      cpuPct: 3,
      commitMb: 512,
      wsMb: 512,
      peakMb: 512,
      limits: { cpuPct: 100, ramMb: 16384 },
      suspended: false,
      procs: [],
    };
    const fakeSup: Supervisor = {
      pid: 1234,
      rootPid: Promise.resolve(5678),
      events,
      last: { tick: this.tick, wall: null, user: null },
      exited: new Promise(() => {}),
      exitEvent: new Promise(() => {}),
      send: (cmd) => {
        if (cmd.cmd === "limits") {
          const ev: SupervisorEvent = {
            type: "limits",
            ok: true,
            cpuPct: Number(cmd.cpuPct),
            ramMb: Number(cmd.ramMb),
            err: 0,
          };
          this.tick.limits = { cpuPct: ev.cpuPct, ramMb: ev.ramMb };
          queueMicrotask(() => events.dispatchEvent(Object.assign(new Event("limits"), { data: ev })));
        }
      },
      next: (type) =>
        new Promise((resolve) => {
          const on = (e: Event) => {
            events.removeEventListener(type, on);
            resolve((e as Event & { data: SupervisorEvent }).data as never);
          };
          events.addEventListener(type, on);
        }),
    };
    this.daemon.sup = fakeSup;
    this.daemon.smooth = new SmoothnessProbe({
      exe: "pc-probe.exe",
      everyMs: 1000,
      run: async () => {
        // Async microtask hop mirrors real pc-probe execution so concurrent applyLimits/fluidTick interleave.
        await Promise.resolve();
        return this.nextSmoothPayload;
      },
    });
  }

  private nextClock(): number {
    this.clockMs += 10_000;
    return this.clockMs;
  }

  async apply(a: Act): Promise<Reply> {
    switch (a.op) {
      case "setManualCeiling": {
        await this.daemon.applyLimits({ cpuPct: a.pct }, { fromHub: true });
        break;
      }
      case "clearManualCeiling": {
        await this.daemon.applyLimits({ cpuPct: 100 }, { fromHub: true });
        break;
      }
      case "gameStart": {
        this.daemon.game.latest = "ArkAscended";
        await this.daemon.fluidTick(this.nextClock());
        break;
      }
      case "gameStop": {
        this.daemon.game.latest = null;
        this.nextSmoothPayload = JSON.stringify({
          smooth: { wake: { p99: 0.7 }, frames: { ok: true, dropped: 0 }, dwm: { live: false, dropped: 0 } },
        });
        await this.daemon.fluidTick(this.nextClock());
        break;
      }
      case "smoothnessDegraded": {
        this.tick.cpuPct = a.sandboxCpuPct;
        this.nextSmoothPayload = JSON.stringify({
          smooth: { wake: { p99: 6.5 }, frames: { ok: true, dropped: 3 }, dwm: { live: true, dropped: 1 } },
        });
        await this.daemon.fluidTick(this.nextClock());
        break;
      }
      case "smoothnessClear": {
        this.tick.cpuPct = a.sandboxCpuPct;
        this.nextSmoothPayload = JSON.stringify({
          smooth: { wake: { p99: 0.7 }, frames: { ok: true, dropped: 0 }, dwm: { live: false, dropped: 0 } },
        });
        await this.daemon.fluidTick(this.nextClock());
        break;
      }
    }
    return {
      op: a.op,
      fluid: this.daemon.fluid.state(),
      stateLimitCpuPct: this.daemon.state.limits.cpuPct,
      kernelCpuPct: this.tick.limits.cpuPct,
      activeGame: this.daemon.game.latest,
    };
  }

  snapshot(): Snap {
    return {
      fluid: this.daemon.fluid.state(),
      stateLimitCpuPct: this.daemon.state.limits.cpuPct,
      kernelCpuPct: this.tick.limits.cpuPct,
      activeGame: this.daemon.game.latest,
    };
  }

  close(): void {
    if (this.prevNoSmooth === undefined) delete process.env.PC_SANDBOX_NO_SMOOTH_PROBE;
    else process.env.PC_SANDBOX_NO_SMOOTH_PROBE = this.prevNoSmooth;
    if (this.prevNoGpu === undefined) delete process.env.PC_SANDBOX_NO_GPU_PROBE;
    else process.env.PC_SANDBOX_NO_GPU_PROBE = this.prevNoGpu;
    rmSync(this.dir, { recursive: true, force: true });
  }
}

interface ModelState {
  curStep: number;
  prevCeiling: number;
  prevEffective: number;
  prevGameActive: boolean;
  roundActions: Act[];
}

const fluid = host<FluidHarness, Act, Reply, Snap>({
  open: () => new FluidHarness(),
  act: (app, a) => app.apply(a),
  observe: (app) => app.snapshot(),
  close: (app) => app.close(),
});

export default test<Act, ModelState, { fluid: typeof fluid }>({
  id: "pc-sandbox-fluid",
  maxSteps: 16,
  concurrency: 2,
  hosts: { fluid },
  state: () => ({
    curStep: -1,
    prevCeiling: 100,
    prevEffective: 100,
    prevGameActive: false,
    roundActions: [],
  }),
  choices(w): Choice<Act>[] {
    const snap = w.snapshots.fluid;
    const items: Choice<Act>[] = [
      choice<Act>({ op: "clearManualCeiling" }, 2),
      ...MANUAL_CEILINGS.map((pct) => choice<Act>({ op: "setManualCeiling", pct }, 1)),
      ...IDLE_CPU_SAMPLES.map((sandboxCpuPct) => choice<Act>({ op: "smoothnessDegraded", sandboxCpuPct }, 2)),
      ...BUSY_CPU_SAMPLES.map((sandboxCpuPct) => choice<Act>({ op: "smoothnessDegraded", sandboxCpuPct }, 2)),
      ...IDLE_CPU_SAMPLES.map((sandboxCpuPct) => choice<Act>({ op: "smoothnessClear", sandboxCpuPct }, 2)),
      ...BUSY_CPU_SAMPLES.map((sandboxCpuPct) => choice<Act>({ op: "smoothnessClear", sandboxCpuPct }, 2)),
    ];
    if (snap.activeGame) {
      items.push(choice<Act>({ op: "gameStop" }, 4));
    } else {
      items.push(choice<Act>({ op: "gameStart" }, 3));
    }
    return items;
  },
  act(w, a) {
    if (w.state.curStep !== w.step) {
      const prev = w.snapshots.fluid;
      w.state.curStep = w.step;
      w.state.prevCeiling = prev.fluid.ceilingCpuPct;
      w.state.prevEffective = prev.fluid.effectiveCpuPct;
      w.state.prevGameActive = prev.activeGame !== null;
      w.state.roundActions = [];
    }
    w.state.roundActions.push(a);
    w.hosts.fluid.send(a);
  },
  check(w) {
    const snap = w.snapshots.fluid;
    const { ceilingCpuPct, effectiveCpuPct } = snap.fluid;
    const actions = w.state.roundActions;

    // 1. effectiveCpuPct ALWAYS satisfies 1 <= effectiveCpuPct <= ceilingCpuPct <= 100 (and matches kernel cap).
    assert(
      effectiveCpuPct >= 1 && effectiveCpuPct <= ceilingCpuPct && ceilingCpuPct <= 100,
      "cpu-pct-bounds",
      `bounds violated: effective=${effectiveCpuPct}, ceiling=${ceilingCpuPct}`,
    );
    expect(snap.kernelCpuPct, "cpu-pct-bounds").toEqual(effectiveCpuPct);

    // 2. Manual ceiling is NEVER mutated/overwritten by automatic fluid ticks.
    const hadCeilingAction = actions.some((a) => a.op === "setManualCeiling" || a.op === "clearManualCeiling");
    if (!hadCeilingAction) {
      expect(ceilingCpuPct, "manual-ceiling-preserved").toEqual(w.state.prevCeiling);
      expect(snap.stateLimitCpuPct, "manual-ceiling-preserved").toEqual(w.state.prevCeiling);
    } else {
      expect(snap.stateLimitCpuPct, "manual-ceiling-preserved").toEqual(ceilingCpuPct);
    }

    // 3. While gaming (autoPauseOnGame: true), effectiveCpuPct === Math.min(15, ceilingCpuPct).
    if (snap.activeGame !== null) {
      const expectedFloor = Math.min(FLUID_GAME_FLOOR_PCT, ceilingCpuPct);
      expect(effectiveCpuPct, "gaming-floor-enforced").toEqual(expectedFloor);
      expect(snap.kernelCpuPct, "gaming-floor-enforced").toEqual(expectedFloor);
    }

    // 4. When sandboxCpuPct < 15 (sandbox idle), smoothness degradation NEVER throttles effectiveCpuPct.
    const allIdleDegraded =
      actions.length > 0 &&
      actions.every((a) => a.op === "smoothnessDegraded" && a.sandboxCpuPct < FLUID_BUSY_CPU_PCT);
    if (allIdleDegraded && !w.state.prevGameActive && snap.activeGame === null) {
      assert(
        effectiveCpuPct >= w.state.prevEffective,
        "no-idle-false-backoff",
        `idle degraded check throttled effectiveCpuPct from ${w.state.prevEffective} to ${effectiveCpuPct}`,
      );
    }

    // 5. Repeated clear checks monotonically recover back to ceilingCpuPct.
    const allClear = actions.length > 0 && actions.every((a) => a.op === "smoothnessClear");
    if (allClear && !w.state.prevGameActive && snap.activeGame === null) {
      assert(
        effectiveCpuPct >= w.state.prevEffective,
        "monotone-recovery",
        `clear check dropped effectiveCpuPct from ${w.state.prevEffective} to ${effectiveCpuPct}`,
      );
      if (w.state.prevEffective < ceilingCpuPct) {
        assert(
          effectiveCpuPct > w.state.prevEffective && effectiveCpuPct <= ceilingCpuPct,
          "monotone-recovery",
          `clear check did not step up toward ceiling=${ceilingCpuPct} (prev=${w.state.prevEffective}, now=${effectiveCpuPct})`,
        );
      }
    }
  },
});
