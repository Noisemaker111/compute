#!/usr/bin/env bun
/**
 * Live & local telemetry wire benchmark for Compute Fleet (`speed` skill Step 2).
 *
 * Measures HTTP boot payload sizes (raw + gzip) and latency for `/api/pool` and `/api/fleet`,
 * subscribes to `/ws/dashboard`, decodes every binary wire frame (`NODE_INDEX`, `TELEMETRY_DELTA`,
 * `CORE_UTIL`, `PROCESS_EVENT`) and text frame, computes inter-tick gap p50/p95/max and steady-state
 * bytes/sec & bytes/min, and compares against the measured pre-Track-1 baseline.
 *
 * Usage:
 *   bun compute-fleet/scripts/telemetry-bench.ts --hub http://127.0.0.1:8787 --token dev-admin-token-local --seconds 12 --simulate-workers
 *   bun compute-fleet/scripts/telemetry-bench.ts --hub https://compute.example.com --token <admin-token> --seconds 15 --json
 */

import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import {
  CoreUtilDeltaEncoder,
  decodeWireFrame,
  encodeTelemetryDelta,
  FRAME_CORE_UTIL,
  FRAME_NODE_INDEX,
  FRAME_PROCESS_EVENT,
  FRAME_TELEMETRY_DELTA,
  TelemetryDeltaEncoder,
  type TelemetrySample,
} from "../shared/telemetry-wire.ts";

/** Measured live production baseline before Track 1 (2026-12-10). */
const BASELINE = {
  poolRawBytes: 29_378,
  poolGzBytes: 5_994,
  poolMs: 158.7,
  fleetRawBytes: 3_247,
  fleetGzBytes: 1_184,
  fleetMs: 116.5,
  bootTotalBytes: 32_625,
  steadyHttpBytesPerMin: 71_000,
  coreUtilJsonBytesPerFrame: 102,
  wsP95GapMs: 3_002,
  coreUpdateLatencyMs: 30_000,
} as const;

interface BucketStats {
  count: number;
  bytes: number;
  minBytes: number;
  maxBytes: number;
}

function emptyBucket(): BucketStats {
  return { count: 0, bytes: 0, minBytes: Number.POSITIVE_INFINITY, maxBytes: 0 };
}

function recordBucket(map: Map<string, BucketStats>, key: string, bytes: number): void {
  let b = map.get(key);
  if (!b) {
    b = emptyBucket();
    map.set(key, b);
  }
  b.count += 1;
  b.bytes += bytes;
  b.minBytes = Math.min(b.minBytes, bytes);
  b.maxBytes = Math.max(b.maxBytes, bytes);
}

function percentile(sortedAsc: number[], p: number): number {
  if (sortedAsc.length === 0) return 0;
  const idx = Math.min(sortedAsc.length - 1, Math.floor(p * (sortedAsc.length - 1)));
  return Number(sortedAsc[idx].toFixed(1));
}

function parseArgs(argv: string[]) {
  const out: Record<string, string | boolean> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("--")) continue;
    const key = a.slice(2);
    const next = argv[i + 1];
    if (next && !next.startsWith("--")) {
      out[key] = next;
      i++;
    } else {
      out[key] = true;
    }
  }
  return out;
}

async function measureHttp(url: string, headers: Record<string, string>) {
  const t0 = performance.now();
  const res = await fetch(url, { headers });
  const text = await res.text();
  const ms = Number((performance.now() - t0).toFixed(1));
  if (!res.ok) throw new Error(`HTTP ${res.status} from ${url}: ${text.slice(0, 200)}`);
  const rawBuf = Buffer.from(text, "utf8");
  const gzBuf = gzipSync(rawBuf);
  let json: unknown = null;
  try {
    json = JSON.parse(text);
  } catch {}
  return { status: res.status, ms, rawBytes: rawBuf.length, gzBytes: gzBuf.length, json };
}

interface SimWorkerHandle {
  close(): void;
  ready: Promise<void>;
  sentFrames: () => { count: number; bytes: number };
}

function startSimulatedWorker(opts: {
  hubUrl: string;
  joinToken: string;
  nodeId: string;
  label: string;
  cores: number;
  physicalCores: number;
  cpuModel: string;
  ramTotalGb: number;
  ramModel: string;
  diskTotalGb: number;
  diskModel: string;
  gpuName: string | null;
  vramTotalGb: number;
  platform: "win32" | "linux";
  seedOffset: number;
}): SimWorkerHandle {
  const wsUrl = `${opts.hubUrl.replace(/^http/, "ws")}/ws/worker?id=${encodeURIComponent(opts.nodeId)}&token=${encodeURIComponent(opts.joinToken)}`;
  const ws = new WebSocket(wsUrl);
  let timer: ReturnType<typeof setInterval> | null = null;
  let closed = false;
  let sentCount = 0;
  let sentBytes = 0;

  const coreUtil = Array.from({ length: opts.cores }, (_, i) => ((i * 7 + opts.seedOffset) % 24) + 2);
  let cpuPct = 14 + (opts.seedOffset % 10);
  let cpuTempC = 48 + (opts.seedOffset % 6);
  let gpuUtilPct = opts.gpuName ? 8 : 0;
  let gpuTempC = opts.gpuName ? 43 : null;
  let vramUsedMb = opts.gpuName ? 1280 : 0;
  let ramFreeMb = Math.round(opts.ramTotalGb * 0.65 * 1024);

  const sampleNow = (): TelemetrySample => ({
    cpuPct,
    cpuTempC,
    gpuUtilPct,
    gpuTempC,
    vramUsedMb,
    ramFreeMb,
    diskFreeGb: Math.round(opts.diskTotalGb * 0.55),
    frameDrops: 0,
    wakeP99TenthsMs: 6,
    activeGame: null,
    workspaceUsedMb: 0,
  });

  const deltaEnc = new TelemetryDeltaEncoder();
  const coreEnc = new CoreUtilDeltaEncoder(2);

  const sendBin = (frame: Uint8Array) => {
    if (ws.readyState !== WebSocket.OPEN) return;
    ws.send(frame);
    sentCount++;
    sentBytes += frame.length;
  };

  let resolved = false;
  let resolveReady!: () => void;
  let rejectReady!: (err: Error) => void;
  const ready = new Promise<void>((res, rej) => {
    resolveReady = res;
    rejectReady = rej;
  });

  // Resolve `ready` on the hub's real `limits` ack to `hello` (event-driven, zero blind sleep).
  ws.addEventListener("message", (ev) => {
    if (resolved || typeof ev.data !== "string") return;
    try {
      const msg = JSON.parse(ev.data) as { type?: string };
      if (msg.type === "limits") {
        resolved = true;
        resolveReady();
      }
    } catch {}
  });

  ws.addEventListener("open", () => {
    const s = sampleNow();
    ws.send(
      JSON.stringify({
        type: "hello",
        nodeId: opts.nodeId,
        label: opts.label,
        hardware: {
          hostname: opts.nodeId,
          platform: opts.platform,
          arch: "x64",
          cores: opts.cores,
          cpuModel: opts.cpuModel,
          physicalCores: opts.physicalCores,
          ramTotalGb: opts.ramTotalGb,
          ramModel: opts.ramModel,
          diskTotalGb: opts.diskTotalGb,
          diskModel: opts.diskModel,
          gpuName: opts.gpuName,
          vramTotalGb: opts.vramTotalGb,
        },
        caps: ["workspace", "outs", "binary-telemetry"],
        telemetry: {
          cpuPct: s.cpuPct,
          cpuTempC: s.cpuTempC,
          coreUtilPct: coreUtil.slice(),
          ramFreeGb: Number((s.ramFreeMb / 1024).toFixed(1)),
          diskFreeGb: s.diskFreeGb,
          workspaceUsedGb: 0,
          gpuUtilPct: s.gpuUtilPct,
          vramUsedGb: Number((s.vramUsedMb / 1024).toFixed(2)),
          gpuTempC: s.gpuTempC,
          frameDrops: 0,
          wakeP99Ms: 0.6,
          activeGame: null,
          activeJobs: [],
          updatedAt: new Date().toISOString(),
        },
      }),
    );
    deltaEnc.encode(0, s);
    coreEnc.seed(coreUtil);

    let tick = 0;
    let lastSentMs = Date.now();
    timer = setInterval(() => {
      if (closed || ws.readyState !== WebSocket.OPEN) return;
      tick++;
      // Realistic mixed 1 Hz load: CPU moves +/-2..3%, 2-4 active cores shift, GPU & RAM drift gently
      cpuPct = Math.max(4, Math.min(92, cpuPct + ((tick + opts.seedOffset) % 3 === 0 ? 3 : -2)));
      if (tick % 3 === 0) cpuTempC = Math.max(40, Math.min(78, cpuTempC + (tick % 6 === 0 ? 1 : -1)));
      if (opts.gpuName) {
        gpuUtilPct = Math.max(2, Math.min(85, gpuUtilPct + (tick % 2 === 0 ? 4 : -3)));
        if (tick % 4 === 0) {
          vramUsedMb = Math.max(900, Math.min(6000, vramUsedMb + (tick % 8 === 0 ? 48 : -32)));
          gpuTempC = Math.max(38, Math.min(72, (gpuTempC ?? 43) + (tick % 8 === 0 ? 1 : -1)));
        }
      }
      if (tick % 2 === 0) ramFreeMb = Math.max(8192, ramFreeMb + (tick % 4 === 0 ? -64 : 64));

      const activeCores = 2 + (tick % 3);
      for (let k = 0; k < activeCores; k++) {
        const idx = (tick * 3 + k + opts.seedOffset) % opts.cores;
        coreUtil[idx] = Math.max(0, Math.min(100, (coreUtil[idx] + 13 + k * 5) % 97));
      }

      const now = Date.now();
      const telFrame = deltaEnc.encode(0, sampleNow());
      if (telFrame) {
        sendBin(telFrame);
        lastSentMs = now;
      } else if (now - lastSentMs >= 15_000) {
        sendBin(encodeTelemetryDelta(0, 0, {}));
        lastSentMs = now;
      }

      const coreFrame = coreEnc.encode(0, coreUtil);
      if (coreFrame) {
        sendBin(coreFrame);
        lastSentMs = now;
      }
    }, 1000);
  });

  ws.addEventListener("close", (ev) => {
    if (!closed) console.error(`[sim-worker ${opts.nodeId}] closed unexpectedly: code=${ev.code} reason=${ev.reason}`);
  });
  ws.addEventListener("error", (ev) => {
    if (!resolved) rejectReady(new Error(`Simulated worker ${opts.nodeId} failed to connect to ${wsUrl}`));
    else if (!closed) console.error(`[sim-worker ${opts.nodeId}] ws error:`, ev);
  });

  return {
    ready,
    sentFrames: () => ({ count: sentCount, bytes: sentBytes }),
    close() {
      closed = true;
      if (timer) clearInterval(timer);
      try {
        ws.close(1000, "bench done");
      } catch {}
    },
  };
}

async function startLocalDevHub(port: number): Promise<{ hubUrl: string; stop(): void; logs(): string }> {
  const fleetDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const child: ChildProcess = spawn("bun", ["scripts/dev-hub.ts", "--port", String(port)], {
    cwd: fleetDir,
    stdio: ["ignore", "pipe", "pipe"],
    shell: process.platform === "win32",
  });
  let logs = "";
  await new Promise<void>((resolve, reject) => {
    let settled = false;
    const done = (err?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(guard);
      if (err) reject(err);
      else resolve();
    };
    const onData = (chunk: Buffer | string) => {
      const s = String(chunk);
      logs += s;
      if (/Ready on http:\/\//i.test(logs)) {
        done();
      }
    };
    const guard = setTimeout(() => {
      try { child.kill(); } catch {}
      done(new Error(`dev-hub did not become ready on port ${port} within 60s:\n${logs.slice(-1500)}`));
    }, 60_000);
    child.stdout?.on("data", onData);
    child.stderr?.on("data", onData);
    child.once("exit", (code) => done(new Error(`dev-hub exited early (${code}):\n${logs.slice(-1500)}`)));
  });
  return {
    hubUrl: `http://127.0.0.1:${port}`,
    logs: () => logs,
    stop() {
      try { child.kill(); } catch {}
    },
  };
}

function loadLiveHubDefaults(): { hubUrl: string; token: string; cfHeaders: Record<string, string> } {
  const stateDir = process.env.COMPUTE_STATE_DIR || path.join(os.homedir(), ".compute-fleet");
  const hubFile = process.env.COMPUTE_HUB_CONFIG || path.join(stateDir, "hub.json");
  let hubUrl = "";
  let token = "";
  const cfHeaders: Record<string, string> = {};
  if (existsSync(hubFile)) {
    try {
      const cfg = JSON.parse(readFileSync(hubFile, "utf8")) as Record<string, string | undefined>;
      if (cfg.hubUrl || cfg.url) hubUrl = String(cfg.hubUrl || cfg.url).replace(/\/$/, "");
      if (cfg.adminToken || cfg.token) token = String(cfg.adminToken || cfg.token);
      if (cfg.cfAccessClientId && cfg.cfAccessClientSecret) {
        cfHeaders["CF-Access-Client-Id"] = String(cfg.cfAccessClientId);
        cfHeaders["CF-Access-Client-Secret"] = String(cfg.cfAccessClientSecret);
      }
    } catch {}
  }
  if (!cfHeaders["CF-Access-Client-Id"]) {
    const envId = process.env.CF_ACCESS_CLIENT_ID?.trim();
    const envSecret = process.env.CF_ACCESS_CLIENT_SECRET?.trim();
    if (envId && envSecret) {
      cfHeaders["CF-Access-Client-Id"] = envId;
      cfHeaders["CF-Access-Client-Secret"] = envSecret;
    } else {
      const svcFile = path.join(os.homedir(), ".config", "cloudflare", "service-token.json");
      if (existsSync(svcFile)) {
        try {
          const parsed = JSON.parse(readFileSync(svcFile, "utf8")) as Record<string, string | undefined>;
          if (parsed.clientId && parsed.clientSecret) {
            cfHeaders["CF-Access-Client-Id"] = String(parsed.clientId).trim();
            cfHeaders["CF-Access-Client-Secret"] = String(parsed.clientSecret).trim();
          }
        } catch {}
      }
    }
  }
  return { hubUrl, token, cfHeaders };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const useDevHub = Boolean(args["dev-hub"]);
  const useLive = Boolean(args.live);
  const devPort = Number(args.port || 18789);
  const liveDefaults = useLive || (!useDevHub && args.hub && !String(args.hub).includes("127.0.0.1")) ? loadLiveHubDefaults() : { hubUrl: "", token: "", cfHeaders: {} };
  const token = String(args.token || (useLive ? liveDefaults.token : "dev-admin-token-local"));
  const joinToken = String(args["join-token"] || "dev-join-token-local");
  const seconds = Math.max(3, Number(args.seconds || 12));
  const simulate = Boolean(args["simulate-workers"]);
  const asJson = Boolean(args.json);
  const runId = `bench-${new Date().toISOString()}`;

  let devHub: { hubUrl: string; stop(): void; logs(): string } | null = null;
  let hubUrl = String(args.hub || (useLive && liveDefaults.hubUrl ? liveDefaults.hubUrl : "http://127.0.0.1:8787")).replace(/\/$/, "");
  const cfHeaders: Record<string, string> = useDevHub ? {} : liveDefaults.cfHeaders;
  const authHeaders: Record<string, string> = { ...cfHeaders, ...(token ? { Authorization: `Bearer ${token}` } : {}) };
  const workers: SimWorkerHandle[] = [];

  try {
    if (useDevHub) {
      devHub = await startLocalDevHub(devPort);
      hubUrl = devHub.hubUrl;
    }
    if (simulate) {
      workers.push(
        startSimulatedWorker({
          hubUrl,
          joinToken,
          nodeId: "pc-sandbox",
          label: "Owner's PC (Sandbox)",
          cores: 24,
          physicalCores: 12,
          cpuModel: "AMD Ryzen 9 5900X",
          ramTotalGb: 64,
          ramModel: "DDR5-5600",
          diskTotalGb: 1863,
          diskModel: "Samsung 990 PRO 2TB",
          gpuName: "NVIDIA GeForce RTX 3070",
          vramTotalGb: 8,
          platform: "win32",
          seedOffset: 1,
        }),
        startSimulatedWorker({
          hubUrl,
          joinToken,
          nodeId: "build-box-bench",
          label: "build-box",
          cores: 8,
          physicalCores: 4,
          cpuModel: "Intel Xeon E-2388G",
          ramTotalGb: 64,
          ramModel: "DDR4-3200 ECC",
          diskTotalGb: 960,
          diskModel: "Micron 7450 PRO NVMe",
          gpuName: null,
          vramTotalGb: 0,
          platform: "linux",
          seedOffset: 7,
        }),
      );
      await Promise.all(workers.map((w) => w.ready));
    }

    // 1. Measure HTTP boot endpoints
    const poolRes = await measureHttp(`${hubUrl}/api/pool`, authHeaders);
    const fleetRes = await measureHttp(`${hubUrl}/api/fleet`, authHeaders);
    const poolData = (poolRes.json ?? {}) as {
      fleetNodes?: Array<{ id: string; telemetryHistory?: unknown[]; telemetry?: { coreUtilPct?: number[] } }>;
      places?: Array<{ id: string; fleetNodeId?: string; telemetryHistory?: unknown[] }>;
    };
    const duplicatedHistPlaces = (poolData.places ?? []).filter((p) => Array.isArray(p.telemetryHistory) && p.telemetryHistory.length > 0).length;

    // 2. Measure live WS stream over `seconds` window
    const wsUrl = `${hubUrl.replace(/^http/, "ws")}/ws/dashboard${token ? `?token=${encodeURIComponent(token)}` : ""}`;
    const ws = Object.keys(cfHeaders).length > 0 ? new WebSocket(wsUrl, { headers: cfHeaders } as unknown as string[]) : new WebSocket(wsUrl);
    ws.binaryType = "arraybuffer";

    const hydrationBuckets = new Map<string, BucketStats>();
    const liveBuckets = new Map<string, BucketStats>();
    let coreFullCount = 0;
    let coreSparseCount = 0;
    let coreSparseBytes = 0;
    let hydrationBytes = 0;
    let hydrationFrames = 0;
    let liveBytes = 0;
    let liveFrames = 0;
    const perSlotLastTickMs = new Map<number, number>();
    const perSlotCoreLastMs = new Map<number, number>();
    const tickGapsMs: number[] = [];
    const coreGapsMs: number[] = [];

    const streamStartMs = await new Promise<number>((resolve, reject) => {
      const guard = setTimeout(() => reject(new Error(`WS connect timeout (${wsUrl})`)), 8000);
      ws.addEventListener("open", () => {
        clearTimeout(guard);
        resolve(performance.now());
      });
      ws.addEventListener("error", () => {
        clearTimeout(guard);
        reject(new Error(`WS error connecting to ${wsUrl}`));
      });
    });

    // First 250 ms after open counts as initial hydration burst; everything after is steady-state live stream.
    const HYDRATION_WINDOW_MS = 250;

    ws.addEventListener("message", (ev) => {
      const now = performance.now();
      const inHydration = now - streamStartMs < HYDRATION_WINDOW_MS;
      const targetMap = inHydration ? hydrationBuckets : liveBuckets;

      if (typeof ev.data === "string") {
        const bytes = Buffer.byteLength(ev.data, "utf8");
        let type = "unknown";
        try {
          const parsed = JSON.parse(ev.data) as { type?: string };
          type = parsed.type || "unknown";
        } catch {}
        recordBucket(targetMap, `text:${type}`, bytes);
        if (inHydration) {
          hydrationBytes += bytes;
          hydrationFrames++;
        } else {
          liveBytes += bytes;
          liveFrames++;
        }
        return;
      }

      const raw = ev.data instanceof ArrayBuffer ? new Uint8Array(ev.data) : new Uint8Array(ev.data as ArrayBufferLike);
      const bytes = raw.length;
      const frame = decodeWireFrame(raw);
      let label = `bin:unknown(0x${(raw[0] ?? 0).toString(16)})`;
      if (frame) {
        if (frame.tag === FRAME_NODE_INDEX) label = "bin:node_index";
        else if (frame.tag === FRAME_TELEMETRY_DELTA) {
          label = "bin:telemetry_delta";
          if (!inHydration) {
            const prev = perSlotLastTickMs.get(frame.nodeSlot);
            if (prev != null) tickGapsMs.push(now - prev);
            perSlotLastTickMs.set(frame.nodeSlot, now);
          }
        } else if (frame.tag === FRAME_CORE_UTIL) {
          label = "bin:core_util";
          if (!inHydration) {
            if (frame.full) coreFullCount++;
            else {
              coreSparseCount++;
              coreSparseBytes += bytes;
            }
            const prevC = perSlotCoreLastMs.get(frame.nodeSlot);
            if (prevC != null) coreGapsMs.push(now - prevC);
            perSlotCoreLastMs.set(frame.nodeSlot, now);
          }
        } else if (frame.tag === FRAME_PROCESS_EVENT) {
          label = "bin:process_event";
        }
      }
      recordBucket(targetMap, label, bytes);
      if (inHydration) {
        hydrationBytes += bytes;
        hydrationFrames++;
      } else {
        liveBytes += bytes;
        liveFrames++;
      }
    });

    ws.addEventListener("close", (ev) => {
      if (ev.code !== 1000) console.error(`[dash-ws] closed unexpectedly: code=${ev.code} reason=${ev.reason}`);
    });

    await new Promise((r) => setTimeout(r, seconds * 1000)); // watch-run: ok (benchmark measurement window)
    const measuredLiveSec = Math.max(0.1, (performance.now() - streamStartMs - HYDRATION_WINDOW_MS) / 1000);
    ws.close(1000, "bench complete");
    if (liveFrames === 0 && workers.length > 0) {
      const afterPool = await measureHttp(`${hubUrl}/api/pool`, authHeaders);
      const afterNodes = ((afterPool.json as { fleetNodes?: Array<{ id: string; telemetry?: { cpuPct: number; updatedAt: string; coreUtilPct?: number[] } }> })?.fleetNodes ?? []).map((n) => ({
        id: n.id,
        cpuPct: n.telemetry?.cpuPct,
        updatedAt: n.telemetry?.updatedAt,
        cores0: n.telemetry?.coreUtilPct?.slice(0, 4),
      }));
      console.error("[diag] liveFrames=0! afterPool nodes:", JSON.stringify(afterNodes));
      if (devHub) console.error("[diag] devHub logs:\n" + devHub.logs().slice(-2000));
    }

    tickGapsMs.sort((a, b) => a - b);
    coreGapsMs.sort((a, b) => a - b);
    const liveBytesPerSec = Number((liveBytes / measuredLiveSec).toFixed(1));
    const liveBytesPerMin = Math.round(liveBytesPerSec * 60);
    const coreBucket = liveBuckets.get("bin:core_util");
    const avgCoreBytes = coreBucket && coreBucket.count > 0 ? Number((coreBucket.bytes / coreBucket.count).toFixed(1)) : 0;
    const avgSparseCoreBytes = coreSparseCount > 0 ? Number((coreSparseBytes / coreSparseCount).toFixed(1)) : 0;
    const textCoreUtilCount = (liveBuckets.get("text:core_util")?.count ?? 0) + (hydrationBuckets.get("text:core_util")?.count ?? 0);

    const stages = [
      { run: runId, stage: "http:/api/pool", ms: poolRes.ms, bytes_in: 0, bytes_out: poolRes.rawBytes, gz_bytes: poolRes.gzBytes, items: poolData.fleetNodes?.length ?? 0 },
      { run: runId, stage: "http:/api/fleet", ms: fleetRes.ms, bytes_in: 0, bytes_out: fleetRes.rawBytes, gz_bytes: fleetRes.gzBytes, items: poolData.fleetNodes?.length ?? 0 },
      { run: runId, stage: "ws:hydration", ms: HYDRATION_WINDOW_MS, bytes_in: 0, bytes_out: hydrationBytes, items: hydrationFrames },
      { run: runId, stage: "ws:live_stream", ms: Math.round(measuredLiveSec * 1000), bytes_in: 0, bytes_out: liveBytes, items: liveFrames, bytes_per_sec: liveBytesPerSec, bytes_per_min: liveBytesPerMin },
    ];

    const summary = {
      run: runId,
      hubUrl,
      simulatedWorkers: workers.length,
      measuredLiveSec: Number(measuredLiveSec.toFixed(2)),
      http: {
        poolRawBytes: poolRes.rawBytes,
        poolGzBytes: poolRes.gzBytes,
        poolMs: poolRes.ms,
        fleetRawBytes: fleetRes.rawBytes,
        fleetGzBytes: fleetRes.gzBytes,
        fleetMs: fleetRes.ms,
        duplicatedHistoryPlaces: duplicatedHistPlaces,
      },
      ws: {
        hydrationFrames,
        hydrationBytes,
        liveFrames,
        liveBytes,
        liveBytesPerSec,
        liveBytesPerMin,
        tickGapP50Ms: percentile(tickGapsMs, 0.5),
        tickGapP95Ms: percentile(tickGapsMs, 0.95),
        tickGapMaxMs: tickGapsMs.length ? Number(tickGapsMs[tickGapsMs.length - 1].toFixed(1)) : 0,
        coreGapP50Ms: percentile(coreGapsMs, 0.5),
        coreGapP95Ms: percentile(coreGapsMs, 0.95),
        avgCoreUtilBytes: avgCoreBytes,
        avgSparseCoreUtilBytes: avgSparseCoreBytes,
        coreFullCount,
        coreSparseCount,
        textCoreUtilCount,
        hydrationByType: Object.fromEntries(hydrationBuckets),
        liveByType: Object.fromEntries(liveBuckets),
      },
      vsBaseline: {
        baselineSteadyHttpBytesPerMin: BASELINE.steadyHttpBytesPerMin,
        steadyWireBytesPerMin: liveBytesPerMin,
        steadyReductionFactor: Number((BASELINE.steadyHttpBytesPerMin / Math.max(1, liveBytesPerMin)).toFixed(1)),
        coreFrameReductionFactor: avgCoreBytes > 0 ? Number((BASELINE.coreUtilJsonBytesPerFrame / avgCoreBytes).toFixed(1)) : null,
        tickCadenceSpeedup: tickGapsMs.length > 0 ? Number((BASELINE.wsP95GapMs / Math.max(1, percentile(tickGapsMs, 0.95))).toFixed(2)) : null,
        coreLatencySpeedup: coreGapsMs.length > 0 ? Number((BASELINE.coreUpdateLatencyMs / Math.max(1, percentile(coreGapsMs, 0.95))).toFixed(1)) : null,
      },
    };

    if (asJson) {
      for (const s of stages) console.log(JSON.stringify(s));
      console.log(JSON.stringify(summary));
      return;
    }

    console.log(`\n=== Compute Fleet Telemetry Benchmark (${hubUrl}) ===`);
    console.log(`HTTP /api/pool : ${poolRes.rawBytes} B raw (${poolRes.gzBytes} B gz) in ${poolRes.ms} ms  [duplicated places telemetryHistory: ${duplicatedHistPlaces}]`);
    console.log(`HTTP /api/fleet: ${fleetRes.rawBytes} B raw (${fleetRes.gzBytes} B gz) in ${fleetRes.ms} ms  [0 steady-state polls needed with WS queue_state]`);
    console.log(`WS Hydration   : ${hydrationFrames} frames, ${hydrationBytes} B`);
    for (const [k, v] of hydrationBuckets) {
      console.log(`  - ${k.padEnd(20)} ${String(v.count).padStart(4)} frames, ${String(v.bytes).padStart(6)} B (avg ${(v.bytes / v.count).toFixed(1)} B)`);
    }
    console.log(`WS Live (${measuredLiveSec.toFixed(1)} s): ${liveFrames} frames, ${liveBytes} B (${liveBytesPerSec} B/s = ${liveBytesPerMin} B/min)`);
    if (workers.length > 0) {
      const totalSent = workers.reduce((acc, w) => {
        const s = w.sentFrames();
        return { count: acc.count + s.count, bytes: acc.bytes + s.bytes };
      }, { count: 0, bytes: 0 });
      console.log(`Sim Workers    : ${workers.length} active, sent ${totalSent.count} binary frames (${totalSent.bytes} B)`);
    }
    for (const [k, v] of liveBuckets) {
      console.log(`  - ${k.padEnd(20)} ${String(v.count).padStart(4)} frames, ${String(v.bytes).padStart(6)} B (avg ${(v.bytes / v.count).toFixed(1)} B, min ${v.minBytes} B, max ${v.maxBytes} B)`);
    }
    console.log(`Live Gaps      : telemetry p50=${summary.ws.tickGapP50Ms} ms p95=${summary.ws.tickGapP95Ms} ms | core_util p50=${summary.ws.coreGapP50Ms} ms p95=${summary.ws.coreGapP95Ms} ms`);
    console.log(`Core Util Frame: avg=${avgCoreBytes} B (sparse avg=${avgSparseCoreBytes} B, ${coreSparseCount} sparse / ${coreFullCount} full, ${textCoreUtilCount} JSON)`);
    console.log(`\nvs Production Baseline:`);
    console.log(`  Steady wire/min : ${BASELINE.steadyHttpBytesPerMin} B/min -> ${liveBytesPerMin} B/min (${summary.vsBaseline.steadyReductionFactor}x smaller)`);
    if (summary.vsBaseline.coreFrameReductionFactor != null) {
      console.log(`  core_util frame : ${BASELINE.coreUtilJsonBytesPerFrame} B JSON -> ${avgCoreBytes} B binary (${summary.vsBaseline.coreFrameReductionFactor}x smaller)`);
    }
    if (summary.vsBaseline.tickCadenceSpeedup != null) {
      console.log(`  Tick gap p95    : ${BASELINE.wsP95GapMs} ms -> ${summary.ws.tickGapP95Ms} ms (${summary.vsBaseline.tickCadenceSpeedup}x faster)`);
    }
    if (summary.vsBaseline.coreLatencySpeedup != null) {
      console.log(`  Per-core update : ${BASELINE.coreUpdateLatencyMs} ms (dropped) -> ${summary.ws.coreGapP95Ms} ms (${summary.vsBaseline.coreLatencySpeedup}x faster)`);
    }
  } finally {
    for (const w of workers) w.close();
    devHub?.stop();
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
