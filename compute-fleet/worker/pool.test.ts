import { describe, expect, it } from "vitest";
import { defaultLimits, type FleetNode, type GcpLive } from "../shared/types";
import {
  buildPoolSummary,
  classifyProcess,
  cleanRepoName,
  emptyHistory,
  emptyTelemetryRing,
  isBackgroundProcess,
  MAX_STORED_JOBS,
  MAX_TELEMETRY_POINTS,
  mergeJobHistory,
  missingToolchainsFromTools,
  normalizeFinishedJob,
  parseSandboxProcess,
  pushTelemetryPoint,
  summarizeJobCmd,
  type StoredPoolSnapshot,
  TELEMETRY_FINE_MAX,
  telemetryHistoryOf,
  telemetryPointFrom,
} from "./pool";

const nowMs = Date.parse("2026-12-08T22:00:00Z");

const devBoxNode: FleetNode = {
  id: "worker-box",
  label: "build-box",
  online: true,
  connectedAt: "2026-12-08T10:00:00Z",
  lastSeenAt: "2026-12-08T21:59:55Z",
  hardware: {
    hostname: "build-box",
    platform: "linux",
    arch: "x64",
    cores: 12,
    ramTotalGb: 47,
    diskTotalGb: 386,
    gpuName: null,
    vramTotalGb: 0,
  },
  telemetry: {
    cpuPct: 25,
    ramFreeGb: 26,
    diskFreeGb: 46,
    workspaceUsedGb: 0,
    gpuUtilPct: 0,
    vramUsedGb: 0,
    gpuTempC: null,
    activeGame: null,
    activeJobs: [],
    updatedAt: "2026-12-08T21:59:55Z",
  },
  limits: { ...defaultLimits({ hostname: "build-box", platform: "linux", arch: "x64", cores: 12, ramTotalGb: 47, diskTotalGb: 386, gpuName: null, vramTotalGb: 0 }), maxCores: 8, maxRamGb: 20 },
  loadHistory: [18, 22, 25],
  ownerUrl: "https://compute.example.com/node/worker-box?token=abc",
};

it("retains the fleet capability contract and the snapshot's benchmark metrics on a place", () => {
  const node: FleetNode = { ...devBoxNode, capabilities: {
    os: "linux", gpuApis: ["vulkan"], gpuSoftware: true, crossTargets: ["x86_64-pc-windows-gnu"],
  } };
  const snapshot: StoredPoolSnapshot = {
    updatedAt: new Date(nowMs).toISOString(), expiring: {}, capabilities: {},
    places: { vps: { id: "vps", capabilities: { diskReadMBs: 800, os: "windows", gpuApis: ["cuda"] } } },
  };
  const summary = buildPoolSummary({ hubUrl: "https://compute.example.com", joinToken: "", fleetNodes: [node], snapshot, history: emptyHistory(), leases: [], nowMs });
  expect(summary.places.find((place) => place.id === "vps")?.capabilities).toEqual({ ...node.capabilities, diskReadMBs: 800 });
});

describe("live GCP inventory on the GCP row", () => {
  it("takes the payload `compute gcp sync|record` pushes and rolls VM accrual, spend and credit forward to now, stopping at each VM's cap", async () => {
    // The real CLI builds the payload, so this pins the contract between tools/compute-pool/gcp.mjs and the hub.
    const g = await import("../../tools/compute-pool/gcp.mjs" as string);
    const t0 = nowMs - 3.6e6;
    const ago = (h: number) => new Date(t0 - h * 3.6e6).toISOString();
    const raw = {
      instances: [
        {
          name: "render-1",
          zone: "zones/us-central1-a",
          status: "RUNNING",
          machineType: "zones/us-central1-a/machineTypes/e2-standard-4",
          lastStartTimestamp: ago(0.5),
          creationTimestamp: ago(0.5),
          scheduling: { provisioningModel: "SPOT", maxRunDuration: { seconds: "7200" }, instanceTerminationAction: "DELETE" },
          labels: { "project-tag": "ark" },
          disks: [{ source: "zones/us-central1-a/disks/render-1", diskSizeGb: "50", boot: true }],
          networkInterfaces: [{ accessConfigs: [{ natIP: "203.0.113.7" }] }],
        },
      ],
      disks: [
        { name: "render-1", zone: "zones/us-central1-a", type: "diskTypes/pd-balanced", sizeGb: "50", users: ["instances/render-1"], creationTimestamp: ago(0.5) },
        { name: "scratch", zone: "zones/us-central1-a", type: "diskTypes/pd-standard", sizeGb: "200", users: [], creationTimestamp: ago(0.5) },
      ],
      addresses: [{ name: "idle-ip", region: "regions/us-central1", address: "203.0.113.9", addressType: "EXTERNAL", status: "RESERVED", creationTimestamp: ago(0.5) }],
    };
    const inv = g.buildInventory(raw, { cfg: { ...g.DEFAULT_GCP, creditUsd: 153.05, creditAsOf: ago(1) }, now: t0 });
    const payload = g.gcpHubPayload(inv);
    const place = payload.places[0];
    // What the hub's POST /api/pool/snapshot stores
    const snapshot = { updatedAt: payload.updatedAt, places: { gcp: { ...place, updatedAt: payload.updatedAt } }, expiring: { gcp: { ...payload.expiring[0] } }, capabilities: {} };
    const at = (ms: number) => buildPoolSummary({ hubUrl: "h", joinToken: "j", fleetNodes: [], leases: [], snapshot, history: emptyHistory(), nowMs: ms });

    const vmH = inv.vms[0].usdH.total;
    const otherH = inv.burnParts.disks + inv.burnParts.ips + inv.burnParts.storage;
    expect(otherH).toBeGreaterThan(0); // loose disk + idle IP bill on their own

    const s = at(nowMs);
    const gcp = s.places.find((p) => p.id === "gcp")!;
    const live = gcp.gcpLive!;
    expect(live.vms.map((v) => [v.name, v.machine, v.spot, v.projectTag, v.pastCap])).toEqual([["render-1", "e2-standard-4", true, "ark", false]]);
    expect(live.vms[0].accruedUsd).toBeCloseTo(inv.vms[0].accruedUsd + vmH, 3);
    expect(live.vms[0].uptimeS).toBe(5400);
    expect(live.spentUsd).toBeCloseTo(inv.spentUsd + vmH + otherH, 3);
    expect(live.burnUsdH).toBeCloseTo(vmH + otherH, 4);
    expect(live.ageS).toBe(3600);
    expect(live.disks.map((d) => [d.name, d.billedOn])).toEqual([["render-1", "vm"], ["scratch", "self"]]);
    expect(live.addresses[0]).toMatchObject({ name: "idle-ip", inUse: false });
    expect(gcp.status).toBe("busy");
    expect(gcp.statusDetail).toMatch(/^1 VM running · \$0\.\d{3}\/h$/);
    const exp = s.expiring.find((e) => e.id === "gcp")!;
    expect(exp.remaining).toBeCloseTo(153.05 - live.spentUsd, 2);
    expect(gcp.billingSummary).toBe(`$${exp.remaining.toFixed(2)} credit`);

    // 2 h later the VM's 2 h cap (from 1.5 h before the push) has passed: it stops accruing and leaves the burn
    const later = at(nowMs + 2 * 3.6e6).places.find((p) => p.id === "gcp")!.gcpLive!;
    expect(later.vms[0].pastCap).toBe(true);
    expect(later.vms[0].accruedUsd).toBeCloseTo(inv.vms[0].accruedUsd + vmH * 1.5, 3);
    expect(later.burnUsdH).toBeCloseTo(otherH, 4);
  });

  it("without a pushed inventory the GCP row keeps its baseline and no gcpLive", () => {
    const s = buildPoolSummary({ hubUrl: "h", joinToken: "j", fleetNodes: [], leases: [], snapshot: null, history: emptyHistory(), nowMs });
    const gcp = s.places.find((p) => p.id === "gcp")!;
    expect(gcp.gcpLive).toBeUndefined();
    expect(gcp.billingSummary).toBe("$0.00 credit");
  });

  it("prunes expired self-deleting pool-* Spot VMs and their boot disks past their cap while keeping manual VMs", () => {
    const t0 = Date.parse("2026-12-10T03:52:00Z");
    const cap = "2026-12-10T05:52:00Z";
    const inv: GcpLive = {
      probedAt: new Date(t0).toISOString(),
      asOf: new Date(t0).toISOString(),
      project: "example-compute",
      creditUsd: 150,
      creditAsOf: "2026-12-08T00:00:00Z",
      floorUsd: 5,
      spentAtProbeUsd: 5,
      spentUsd: 5,
      remainingUsd: 145,
      burnUsdH: 0.045,
      vms: [
        { name: "pool-18b03c", zone: "us-central1-a", status: "RUNNING", running: true, machine: "e2-standard-2", spot: true, pool: true, projectTag: null, gpus: [], diskGb: 10, lastStart: new Date(t0).toISOString(), endsAt: cap, usdH: 0.045, accruedUsd: 0.01 },
        { name: "pool-1f09b9", zone: "us-central1-a", status: "STAGING", running: false, machine: "e2-standard-2", spot: true, pool: true, projectTag: null, gpus: [], diskGb: 10, lastStart: null, endsAt: cap, usdH: 0.045, accruedUsd: 0 },
        { name: "manual-box", zone: "us-central1-a", status: "RUNNING", running: true, machine: "e2-standard-2", spot: false, pool: false, projectTag: null, gpus: [], diskGb: 20, lastStart: new Date(t0).toISOString(), endsAt: cap, usdH: 0.08, accruedUsd: 0.02 },
      ],
      disks: [
        { name: "pool-18b03c", zone: "us-central1-a", type: "pd-balanced", sizeGb: 10, attachedTo: "pool-18b03c", billedOn: "vm", usdMonth: 1 },
        { name: "pool-1f09b9", zone: "us-central1-a", type: "pd-balanced", sizeGb: 10, attachedTo: "pool-1f09b9", billedOn: "vm", usdMonth: 1 },
        { name: "manual-box", zone: "us-central1-a", type: "pd-balanced", sizeGb: 20, attachedTo: "manual-box", billedOn: "vm", usdMonth: 2 },
      ],
      addresses: [],
      buckets: [],
      snapshots: 0,
      images: 1,
    };
    const snap: StoredPoolSnapshot = { updatedAt: inv.probedAt, places: { gcp: { id: "gcp", gcpLive: inv } }, expiring: {}, capabilities: {} };
    // 10 hours later (well past 2h cap + 5m grace): both pool-* ghosts and their disks are pruned; manual-box remains warned.
    const later = buildPoolSummary({ hubUrl: "h", joinToken: "j", fleetNodes: [], leases: [], snapshot: snap, history: emptyHistory(), nowMs: t0 + 10 * 3.6e6 });
    const gcp = later.places.find((p) => p.id === "gcp")!.gcpLive!;
    expect(gcp.vms.map((v) => v.name)).toEqual(["manual-box"]);
    expect(gcp.vms[0].pastCap).toBe(true);
    expect(gcp.disks.map((d) => d.name)).toEqual(["manual-box"]);
  });
});

describe("unified pool summary & trends", () => {
  it("merges build-box fleet node into the VPS row without duplicating and accounts for held cores", () => {
    const summary = buildPoolSummary({
      hubUrl: "https://compute.example.com",
      joinToken: "join-token",
      fleetNodes: [devBoxNode],
      leases: [
        {
          id: "cj-1",
          place: "boat:bx_1 (large)",
          exclusive: false,
          ramGb: 16,
          cores: 8,
          need: "cpu",
          thread: "t1",
          host: "my-pc",
          pid: 1,
          cmd: "bun run prove",
          repo: "appforgutters",
          why: "Boat large: 550 h expiring, PC held",
          startedAt: "2026-12-08T21:55:00Z",
        },
      ],
      snapshot: null,
      history: emptyHistory(),
      nowMs,
    });

    // Only one VPS row, backed by worker-box
    const vpsRows = summary.places.filter((p) => p.kind === "vps");
    expect(vpsRows).toHaveLength(1);
    expect(vpsRows[0].fleetNodeId).toBe("worker-box");
    expect(vpsRows[0].cpuCoresHeldForJon).toBe(4); // 12 total - 8 allowed
    expect(vpsRows[0].loadHistory).toEqual([18, 22, 25]);

    // Running job picks up lease metadata and reason
    expect(summary.runningJobs).toHaveLength(1);
    expect(summary.runningJobs[0].repo).toBe("appforgutters");
    expect(summary.runningJobs[0].reason).toContain("550 h expiring");

    // Resource totals always sum cleanly (inUse + free + heldForJon == total)
    for (const r of [summary.resources.cpu, summary.resources.ram, summary.resources.vram]) {
      expect(r.total).toBeGreaterThan(0);
      expect(Math.abs(r.inUse + r.free + r.heldForJon - r.total)).toBeLessThan(0.5);
    }

    // Expiring balances include Boat, Colab, GCP
    expect(summary.expiring.map((e) => e.id)).toEqual(["boat", "colab", "gcp"]);
    const boat = summary.expiring[0];
    expect(boat.remaining).toBe(0);
  });

  it("computes missing toolchains only when missing or outdated", () => {
    expect(
      missingToolchainsFromTools({ bun: "1.4.3", node: "24.13.1", cargo: "1.99.0", kache: "0.3.0", java: 21, python: "3.14" }),
    ).toEqual([]);
    expect(
      missingToolchainsFromTools({ bun: "1.3.14", node: "24.0.0", cargo: null, kache: null, java: 11, python: "3.12" }),
    ).toEqual(["cargo", "kache", "java21"]);
  });

  it("aggregates 30-day trends, p50/p90/p99 command timings, and archives evicted jobs past ring buffer cap", () => {
    const incoming = Array.from({ length: MAX_STORED_JOBS + 20 }, (_, i) => ({
      id: `job-${i}`,
      ts: new Date(nowMs - (i % 10) * 864e5 - i * 1000).toISOString(),
      repo: i % 2 === 0 ? "4thwall" : "ark-render",
      cmd: i % 2 === 0 ? "bun run check" : "cargo build --release",
      place: i % 3 === 0 ? "boat:bx_1 (large)" : "vps",
      wallMs: 2000 + (i % 10) * 1000,
      billedMs: 360_000, // 0.1 h each
      exitCode: 0,
    }));

    const hist = mergeJobHistory(emptyHistory(), incoming, nowMs);
    expect(hist.jobs.length).toBe(MAX_STORED_JOBS);
    expect(Object.keys(hist.archivedDays).length).toBeGreaterThan(0);

    const summary = buildPoolSummary({
      hubUrl: "https://compute.example.com",
      joinToken: "join-token",
      fleetNodes: [],
      leases: [],
      snapshot: null,
      history: hist,
      nowMs,
    });

    expect(summary.trends.days).toHaveLength(30);
    // All 270 jobs (250 retained + 20 archived) counted in 30-day totals!
    expect(summary.trends.totalJobs30d).toBe(MAX_STORED_JOBS + 20);
    expect(summary.trends.topCommands.length).toBeGreaterThanOrEqual(2);
    const firstCmd = summary.trends.topCommands[0];
    expect(firstCmd.p50Ms).toBeLessThanOrEqual(firstCmd.p90Ms);
    expect(firstCmd.p90Ms).toBeLessThanOrEqual(firstCmd.p99Ms);
  });
});

const inline = (src: string) => `bun -e "await import('data:text/javascript;base64,${Buffer.from(src).toString("base64")}')"`;

describe("repo attribution and command summaries", () => {
  it("never defaults an unknown command to 4thwall", () => {
    expect(cleanRepoName(null, "conhost.exe (1 MB)")).toBe("pool");
    expect(cleanRepoName(undefined, "")).toBe("pool");
    expect(cleanRepoName("-", "some-unknown-tool --flag")).toBe("pool");
    expect(cleanRepoName("unknown", "x", "pc-sandbox")).toBe("pc-sandbox");
    // Finished jobs with no repo and an unknown command land in "pool" too.
    expect(normalizeFinishedJob({ ts: new Date(nowMs).toISOString(), cmd: "make", place: "vps", wallMs: 1 }).repo).toBe("pool");
  });

  it("keeps explicit repos and maps known commands to their project", () => {
    expect(cleanRepoName("C:\\Users\\alice\\appforgutters\\", "x")).toBe("appforgutters");
    const cases: Array<[string, string]> = [
      ["bun run .stress/cpu.ts", "stress"],
      ["bun run afg:prove", "appforgutters"],
      ["cargo build -p shootergame-render", "ark-render"],
      ["bun test vigil/core", "vigil"],
      ["cargo run -p jgengine", "jgengine"],
      ["./gradlew build", "modding-accelerator"],
      ["bun bench/cloud-run.test.ts", "modding-accelerator"],
      ["llama-server -m q.gguf", "qwen4"],
      ["python strata-poly/bench.py", "qwen4"],
      ["bun tools/rob-run/sim.ts", "robrun"],
      ["bun test tools/pc-sandbox/pc-sandbox.test.ts", "compute"],
      ["sync-harness --check", "4thwall"],
      ["T3 Code (Nightly).exe", "t3-sandbox"],
      ["claude.exe", "claude"],
      ["codex.exe", "codex"],
      ["kache-engine.exe", "kache"],
    ];
    for (const [cmd, want] of cases) expect(cleanRepoName(null, cmd), cmd).toBe(want);
    // "dark", "market" or "sparkle" are not ARK.
    expect(cleanRepoName(null, "bun run dark-mode-sparkle")).toBe("pool");
  });

  it("reads the project out of a base64 inline script", () => {
    const cmd = inline('import { run } from "./bench/run-tests.ts";\nawait run({ quick: true });');
    expect(cleanRepoName(null, cmd)).toBe("modding-accelerator");
    expect(summarizeJobCmd(cmd)).toBe("bun inline script (bench/run-tests.ts)");
    expect(summarizeJobCmd(inline("console.log(1+1)"))).toBe("bun inline script");
  });

  it("condenses shell one-liners and long commands to one line of <= 90 chars", () => {
    expect(summarizeJobCmd(`sh -c 'mkdir -p /tmp/x; echo start; cd /srv/ark-render && cargo test --release'`)).toBe("cargo test --release");
    expect(summarizeJobCmd(`bash -lc "set -e; export A=1; bun run check"`)).toBe("bun run check");
    const long = summarizeJobCmd(`node ${"very/long/path/".repeat(12)}script.mjs --flag`);
    expect(long.length).toBeLessThanOrEqual(90);
    expect(long.endsWith("…")).toBe(true);
    expect(summarizeJobCmd("bun run check")).toBe("bun run check");
  });

  it("gives pc-sandbox processes friendly names with their memory", () => {
    expect(summarizeJobCmd("T3 Code (Nightly).exe (409 MB)")).toBe("T3 Sandbox Server (409 MB)");
    expect(summarizeJobCmd("claude.exe (12 MB)")).toBe("Claude Code agent (12 MB)");
    expect(summarizeJobCmd("kache-engine.exe (11 MB)")).toBe("Kache build cache (11 MB)");
    expect(summarizeJobCmd("powershell.exe (60 MB)")).toBe("PowerShell (60 MB)");
    expect(parseSandboxProcess("T3 Code (Nightly).exe (409 MB)")).toEqual({ name: "T3 Code (Nightly).exe", memoryMb: 409 });
    expect(parseSandboxProcess("bun run check")).toBeNull();
  });

  it("classifies processes into shell, server, agent and build", () => {
    for (const n of ["conhost.exe", "cmd.exe", "bash.exe", "sh.exe", "timeout.exe", "tail.exe", "grep.exe", "ssh.exe", "git.exe", "find.exe", "sed.exe", "awk.exe", "cygpath.exe", "msys2.exe"]) {
      expect(classifyProcess(n), n).toBe("shell");
      expect(isBackgroundProcess(n, 4), n).toBe(true);
    }
    expect(classifyProcess("T3 Code (Nightly).exe")).toBe("server");
    for (const n of ["claude.exe", "codex.exe", "opencode.exe", "antigravity.exe"]) expect(classifyProcess(n), n).toBe("agent");
    for (const n of ["cargo.exe", "rustc.exe", "kache-engine.exe", "java.exe", "javac.exe", "gradle", "bun.exe", "node.exe", "go.exe", "python.exe", "msbuild.exe", "csc.exe"]) {
      expect(classifyProcess(n), n).toBe("build");
    }
    // PowerShell is a shell helper only while tiny.
    expect(isBackgroundProcess("powershell.exe", 60)).toBe(true);
    expect(isBackgroundProcess("powershell.exe", 900)).toBe(false);
  });
});

describe("pc-sandbox running jobs", () => {
  const sandboxNode = (cpuPct: number, procs: string[]): FleetNode => ({
    id: "pc-sandbox",
    label: "Owner's PC (Sandbox)",
    online: true,
    connectedAt: "2026-12-08T10:00:00Z",
    lastSeenAt: "2026-12-08T21:59:55Z",
    caps: ["binary-telemetry", "pc-sandbox"],
    hardware: { hostname: "DESKTOP-TEST", platform: "win32", arch: "x64", cores: 24, ramTotalGb: 64, diskTotalGb: 1863, gpuName: "NVIDIA GeForce RTX 3070", vramTotalGb: 8 },
    telemetry: {
      cpuPct,
      ramFreeGb: 40,
      diskFreeGb: 500,
      workspaceUsedGb: 0,
      gpuUtilPct: 3,
      vramUsedGb: 1,
      gpuTempC: 41,
      activeGame: null,
      activeJobs: procs.map((cmd, i) => ({ jobId: `w-${100 + i}`, name: "pc-sandbox", kind: "cpu", cmd, startedAt: new Date(nowMs - i * 1000).toISOString() })),
      updatedAt: "2026-12-08T21:59:55Z",
    },
    limits: { ...defaultLimits({ hostname: "DESKTOP-TEST", platform: "win32", arch: "x64", cores: 24, ramTotalGb: 64, diskTotalGb: 1863, gpuName: null, vramTotalGb: 8 }), maxCores: 24 },
    loadHistory: [0],
  });
  const summarize = (node: FleetNode) =>
    buildPoolSummary({ hubUrl: "h", joinToken: "j", fleetNodes: [node], leases: [], snapshot: null, history: emptyHistory(), nowMs }).runningJobs;

  it("idle sandbox: 6 conhost helpers and the server hold 0 cores and are never labelled 4thwall", () => {
    const jobs = summarize(sandboxNode(0, [...Array.from({ length: 6 }, () => "conhost.exe (1 MB)"), "bash.exe (6 MB)", "T3 Code (Nightly).exe (409 MB)"]));
    expect(jobs).toHaveLength(8);
    expect(jobs.reduce((s, j) => s + j.cores, 0)).toBe(0);
    expect(jobs.some((j) => j.repo === "4thwall")).toBe(false);
    const conhost = jobs.find((j) => j.cmd.startsWith("conhost"))!;
    expect(conhost).toMatchObject({ category: "shell", isBackground: true, cores: 0, procMemoryMb: 1, repo: "pc-sandbox", displayCmd: "Console host (1 MB)" });
    const server = jobs.find((j) => j.cmd.startsWith("T3 Code"))!;
    expect(server).toMatchObject({ category: "server", isBackground: false, repo: "t3-sandbox", displayCmd: "T3 Sandbox Server (409 MB)", ramGb: 0.4 });
    // Background helpers sort after real processes.
    expect(jobs[0].isBackground).toBe(false);
    expect(jobs[jobs.length - 1].isBackground).toBe(true);
  });

  it("busy sandbox: only the measured CPU share is spread across non-background processes", () => {
    // 25% of 24 cores = 6 busy cores over 2 real processes; shells still 0.
    const jobs = summarize(sandboxNode(25, ["conhost.exe (1 MB)", "cmd.exe (4 MB)", "T3 Code (Nightly).exe (409 MB)", "cargo.exe (300 MB)"]));
    expect(jobs.reduce((s, j) => s + j.cores, 0)).toBe(6);
    expect(jobs.filter((j) => j.isBackground).every((j) => j.cores === 0)).toBe(true);
    expect(jobs.find((j) => j.cmd.startsWith("cargo"))).toMatchObject({ category: "build", cores: 3 });
    // 5% of 24 = 1.2 -> 1 core in total, to the biggest process only.
    const light = summarize(sandboxNode(5, ["claude.exe (120 MB)", "node.exe (80 MB)"]));
    expect(light.reduce((s, j) => s + j.cores, 0)).toBe(1);
    expect(light.find((j) => j.cmd.startsWith("claude"))).toMatchObject({ category: "agent", repo: "claude", cores: 1 });
  });

  it("real fleet worker jobs keep core counts capped by the node's maxCores", () => {
    const node: FleetNode = {
      ...devBoxNode,
      telemetry: {
        ...devBoxNode.telemetry!,
        activeJobs: [
          { jobId: "w-1", name: "ark-render", kind: "cpu", cmd: "cargo build --release", startedAt: "2026-12-08T21:58:00Z", cores: 16 },
          { jobId: "w-2", name: "w-2", kind: "cpu", cmd: "make", startedAt: "2026-12-08T21:59:00Z" },
        ],
      },
    };
    const jobs = summarize(node);
    expect(jobs.find((j) => j.id === "w-1")).toMatchObject({ repo: "ark-render", cores: 8, category: "build", isBackground: false });
    expect(jobs.find((j) => j.id === "w-2")).toMatchObject({ repo: "pool", cores: 4 });
  });

  it("the VPS baseline is generic and neutral without hardcoded personal provider names", () => {
    const vps = buildPoolSummary({ hubUrl: "h", joinToken: "j", fleetNodes: [], leases: [], snapshot: null, history: emptyHistory(), nowMs }).places.find((p) => p.id === "vps")!;
    expect(vps).toMatchObject({ statusDetail: "Remote Linux · flat monthly", cpuCoresTotal: 8, ramTotalGb: 64, missingToolchains: [] });
    expect(JSON.stringify(vps)).not.toContain("Cloud-box");
  });

  it("keeps telemetryHistory on fleetNodes ONLY without duplicating 180-point arrays onto places", () => {
    const history180 = Array.from({ length: 180 }, (_, i) => ({
      t: nowMs - (180 - i) * 10_000,
      cpuPct: 10 + (i % 40),
      ramUsedGb: 22.4,
      cpuTempC: 52,
      gpuUtilPct: null,
      gpuTempC: null,
      vramUsedGb: null,
    }));
    const nodeWithHist: FleetNode = { ...devBoxNode, telemetryHistory: history180 };
    const summary = buildPoolSummary({
      hubUrl: "h",
      joinToken: "j",
      fleetNodes: [nodeWithHist],
      leases: [],
      snapshot: null,
      history: emptyHistory(),
      nowMs,
    });
    expect(summary.fleetNodes[0].telemetryHistory).toHaveLength(180);
    const vpsPlace = summary.places.find((p) => p.fleetNodeId === devBoxNode.id)!;
    expect(vpsPlace.telemetryHistory).toBeUndefined();
    // Optional null fields on GPU-less place are omitted for leaner JSON
    expect("gpuTempC" in vpsPlace).toBe(false);
    expect("cpuTempC" in vpsPlace).toBe(false);
  });
});

describe("multi-metric telemetry history ring", () => {
  const hw = { hostname: "h", platform: "win32", arch: "x64", cores: 24, ramTotalGb: 64, diskTotalGb: 1, gpuName: "RTX 3070", vramTotalGb: 8 };
  const tel = (cpuPct: number) => ({ cpuPct, cpuTempC: null, ramFreeGb: 40.25, diskFreeGb: 1, workspaceUsedGb: 0, gpuUtilPct: 7, vramUsedGb: 1.234, gpuTempC: 44, activeGame: null, activeJobs: [], updatedAt: "" });

  it("builds a point with RAM used = total - free and nulls GPU fields on a GPU-less machine", () => {
    expect(telemetryPointFrom(hw, tel(12), 1000)).toEqual({ t: 1000, cpuPct: 12, ramUsedGb: 23.8, cpuTempC: null, gpuUtilPct: 7, gpuTempC: 44, vramUsedGb: 1.23 });
    const noGpu = telemetryPointFrom({ ...hw, gpuName: null, vramTotalGb: 0 }, { ...tel(5), gpuTempC: null }, 1);
    expect(noGpu).toMatchObject({ gpuUtilPct: null, vramUsedGb: null, gpuTempC: null });
  });

  it("throttles 3 s ticks to one point per 10 s and keeps 15 min fine + 8 h coarse, time-sorted and <= 180 points", () => {
    const ring = emptyTelemetryRing();
    const t0 = Date.parse("2026-12-10T00:00:00Z");
    let accepted = 0;
    // 3 s ticks for 10 hours.
    for (let t = t0; t <= t0 + 10 * 3.6e6; t += 3000) if (pushTelemetryPoint(ring, telemetryPointFrom(hw, tel(Math.round((t - t0) / 3.6e6) * 10), t))) accepted++;
    expect(ring.fine).toHaveLength(TELEMETRY_FINE_MAX);
    expect(ring.coarse).toHaveLength(96);
    for (let i = 1; i < ring.fine.length; i++) expect(ring.fine[i].t - ring.fine[i - 1].t).toBeGreaterThanOrEqual(10_000);
    expect(accepted).toBeLessThan((10 * 3600) / 9);
    const hist = telemetryHistoryOf(ring);
    expect(hist.length).toBeLessThanOrEqual(MAX_TELEMETRY_POINTS);
    for (let i = 1; i < hist.length; i++) expect(hist[i].t).toBeGreaterThan(hist[i - 1].t);
    expect(hist[hist.length - 1].t).toBe(ring.fine[ring.fine.length - 1].t);
    // Covers well past the 15-minute fine window.
    expect(hist[hist.length - 1].t - hist[0].t).toBeGreaterThan(7 * 3.6e6);
  });
});
