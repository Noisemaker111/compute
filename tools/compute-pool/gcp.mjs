// Google Cloud for the pool: Spot VMs in the configured GCP project paid only from free credit, plus the live inventory of everything rented
// there and in any older project still listed in gcp.json `watchProjects` (read-only, tagged with its project, skipped once it is gone).
//
// Live inventory (`compute gcp ps|sync`, `compute status|cost`): one access token, then parallel read-only REST GETs list every VM
// (Spot or On-Demand, GPUs, disks, uptime, $/h, $ so far, when it deletes itself), disk, static IP, bucket, snapshot and image,
// priced from the catalog; cached atomically in ~/.compute-fleet/gcp-status.json so `--fast` rolls it forward without a read.
// `compute gcp record --event up|down` is how other tools (ARK's gcp-node deploy) log a VM they rent: a usage.jsonl row, a
// refreshed cache and a push of the inventory to the hub (POST /api/pool/snapshot, place id "gcp", field gcpLive).
//
// Spend guard: Google exposes no API for a promotional credit balance, so the credit is a recorded figure
// (~/.compute-fleet/gcp.json, `compute gcp credit <usd>` after reading the Billing console) and spend since that
// moment is rebuilt from the project's own Admin Activity audit log (every VM insert/delete/preempt, whoever made it,
// priced with Google's live Spot catalog). A job is refused unless credit - spent - its worst case (price x
// max-run-duration) stays above a floor. Every VM is Spot with --max-run-duration and --instance-termination-action=DELETE,
// so even a killed runner can't bill past its cap; the job deletes it on exit, error or Ctrl-C, verifies it is gone,
// and every GCP open first sweeps pool VMs (label compute-pool=1) whose hub lease is gone.
// gcloud runs through the SDK's bundled Python (gcloud.cmd mangles quoted arguments under cmd); the job reaches the
// VM with plain ssh and the pool key in instance metadata, so it uses the same warm/marker protocol as the VPS and Colab.
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { readConfig } from "./config.mjs";
import { assertCloudAllowed, statePath } from "./state-dir.mjs";
import { openLease } from "./hub.mjs";
import { localLock, withLocalLock } from "./local-lock.mjs";
import { warmDrops } from "./warm-cap.mjs";
import { fetchOfficialGcpCredits, formatCreditAge, gcpCreditMaxAgeMs, officialCreditSummary } from "./gcp-credits.mjs";

export const gcpConfigFile = () => process.env.COMPUTE_GCP_CONFIG || statePath("gcp.json");
export const gcpPricesFile = () => statePath("gcp-prices.json");
export const GCP_CONFIG = statePath("gcp.json");
export const GCP_PRICES = statePath("gcp-prices.json");
export const GCP_USER = "pool";

/** Default GCP pool settings (zero hardcoded personal project or billing account; configured via config.json / gcp.json / env). */
export const DEFAULT_GCP = {
  // Where pool VMs are made and billing and quota are checked (set via `compute init --gcp-project <id>` or gcp.json).
  project: "",
  // Optional extra projects on the same credit: read for inventory and spend only, never written to.
  watchProjects: [],
  // Optional billing account guard (e.g. "billingAccounts/<account-id>"): when set, projects on any other account are refused.
  billingAccount: "",
  creditUsd: 0,
  creditAsOf: "",
  floorUsd: 5,
  maxHours: 2,
  region: "us-central1",
  zones: [
    "us-central1-a", "us-central1-b", "us-central1-c", "us-central1-f",
    "us-east4-a", "us-east4-c",
    "us-east1-b", "us-east1-c", "us-east1-d",
    "us-west1-a", "us-west1-b",
    "us-south1-a",
  ],
};

// Rates from Google's Cloud Billing Catalog (Compute 6F81-5844-456A, us-central1), read 2026-12-08; refreshed into
// GCP_PRICES by refreshPrices() (`compute gcp prices`). core/ramGb/gpu are Spot; onDemand holds the Standard rates.
// diskGbH (pd-ssd for every disk) is only the pool's own over-counting guard rate; the live inventory prices each disk
// by its type (diskGbMonth). IPs: an external IP on a running VM bills per hour (half on Spot), a reserved static IP
// nobody uses bills more. Egress is the first (dearest) Americas tier; GCS (service 95FF-2EF5-5EA1) is not refreshed.
export const FALLBACK_PRICES = {
  asOf: "2026-12-08",
  source: "Cloud Billing Catalog, us-central1",
  core: { e2: 0.01309, n1: 0.01698, g2: 0.01495, a2: 0.01897 },
  ramGb: { e2: 0.001754, n1: 0.002275, g2: 0.001751, a2: 0.002542 },
  gpu: { T4: 0.21, L4: 0.3352, A100: 2.3568 },
  diskGbH: 0.17 / 730,
  onDemand: {
    core: { e2: 0.02181159, n1: 0.031611, g2: 0.024988212, a2: 0.031611 },
    ramGb: { e2: 0.00292353, n1: 0.004237, g2: 0.002927448, a2: 0.004237 },
    gpu: { T4: 0.35, L4: 0.560040239, A100: 3.92808 },
  },
  diskGbMonth: { "pd-standard": 0.04, "pd-balanced": 0.1, "pd-ssd": 0.17, "hyperdisk-balanced": 0.08 },
  snapshotGbMonth: 0.05,
  imageGbMonth: 0.05,
  ip: { standardVmH: 0.005, spotVmH: 0.0025, idleStaticH: 0.01 },
  egressGb: 0.12,
  gcsGbMonth: { STANDARD: 0.02, NEARLINE: 0.01, COLDLINE: 0.004, ARCHIVE: 0.0012 },
  gcsMultiRegionGbMonth: { STANDARD: 0.026, NEARLINE: 0.01, COLDLINE: 0.007, ARCHIVE: 0.0024 },
};

// Machines the pool asks for. GPU tiers cheapest first; quota on 2026-12-07 was 1 GPU across all regions.
export const GCP_GPUS = [
  { tier: "T4", vramGb: 15, machine: "n1-standard-4", family: "n1", vcpu: 4, ramGb: 15, accel: "nvidia-tesla-t4" },
  { tier: "L4", vramGb: 22, machine: "g2-standard-8", family: "g2", vcpu: 8, ramGb: 32 },
  { tier: "A100", vramGb: 80, machine: "a2-ultragpu-1g", family: "a2", vcpu: 12, ramGb: 170 },
];
export const GCP_CPUS = [
  { machine: "e2-standard-2", family: "e2", vcpu: 2, ramGb: 8 },
  { machine: "e2-standard-4", family: "e2", vcpu: 4, ramGb: 16 },
  { machine: "e2-standard-8", family: "e2", vcpu: 8, ramGb: 32 },
  { machine: "e2-standard-16", family: "e2", vcpu: 16, ramGb: 64 },
  { machine: "e2-highmem-16", family: "e2", vcpu: 16, ramGb: 128 },
];
const CPU_IMAGE = ["--image-family=ubuntu-2404-lts-amd64", "--image-project=ubuntu-os-cloud"];
const GPU_IMAGE = ["--image-family=pytorch-2-9-cu129-ubuntu-2404-nvidia-580", "--image-project=deeplearning-platform-release"];

/** Default name of the baked compute-dev golden CPU image in cfg.project (`compute toolchains bake gcp --apply`). */
export const GCP_GOLDEN_IMAGE_DEFAULT = "compute-dev-v1";
export const GCP_IMAGE_NAME_RE = /^[a-z](?:[-a-z0-9]{0,61}[a-z0-9])?$/;

/** Active golden CPU image name from COMPUTE_GCP_IMAGE or ~/.compute-fleet/gcp.json `cpuImage`, or null when using stock Ubuntu. */
export function activeGcpCpuImage(cfg, env = process.env) {
  if (env?.COMPUTE_GCP_IMAGE !== undefined) {
    const v = String(env.COMPUTE_GCP_IMAGE).trim();
    return !v || v.toLowerCase() === "none" ? null : v;
  }
  const c = cfg ?? loadGcpConfig();
  const v = typeof c?.cpuImage === "string" ? c.cpuImage.trim() : "";
  return !v || v.toLowerCase() === "none" ? null : v;
}

/** gcloud image flags for a CPU VM: custom golden image when configured (unless overridden with `image: null`), else stock Ubuntu 24.04. */
export function cpuImageArgs(cfg, { image, env = process.env } = {}) {
  const img = image !== undefined ? image : activeGcpCpuImage(cfg, env);
  return img ? [`--image=${img}`, `--image-project=${cfg.project}`] : CPU_IMAGE;
}

/** Where gcloud lives: COMPUTE_GCLOUD, PATH, then the per-user and machine-wide SDK installs. Returns { bin, sdk, python } or null. */
export function findGcloud({ env = process.env, platform = process.platform, exists = existsSync } = {}) {
  const win = platform === "win32";
  const sep = win ? ";" : ":";
  const join = win ? path.win32.join : path.posix.join;
  const names = win ? ["gcloud.cmd", "gcloud.exe"] : ["gcloud"];
  const tries = [env.COMPUTE_GCLOUD];
  for (const dir of String(env.PATH || env.Path || "").split(sep).filter(Boolean)) for (const n of names) tries.push(join(dir, n));
  if (win) {
    if (env.LOCALAPPDATA) tries.push(join(env.LOCALAPPDATA, "Google", "Cloud SDK", "google-cloud-sdk", "bin", "gcloud.cmd"));
    for (const pf of [env["ProgramFiles(x86)"], env.ProgramFiles].filter(Boolean)) tries.push(join(pf, "Google", "Cloud SDK", "google-cloud-sdk", "bin", "gcloud.cmd"));
  } else {
    tries.push("/usr/lib/google-cloud-sdk/bin/gcloud", "/usr/local/google-cloud-sdk/bin/gcloud", "/snap/bin/gcloud");
    if (env.HOME) tries.push(join(env.HOME, "google-cloud-sdk", "bin", "gcloud"));
  }
  const bin = tries.filter(Boolean).find((p) => exists(p));
  if (!bin) return null;
  const sdk = (win ? path.win32 : path.posix).dirname((win ? path.win32 : path.posix).dirname(bin));
  const python = win ? join(sdk, "platform", "bundledpython", "python.exe") : null;
  const lib = join(sdk, "lib", "gcloud.py");
  return python && exists(python) && exists(lib) ? { bin, sdk, python, lib } : { bin, sdk, python: null, lib: null };
}

/** argv for one gcloud call: the bundled Python form when there is one, else the binary itself. */
export function gcloudArgv(gc, args) {
  return gc.python ? [gc.python, gc.lib, ...args] : [gc.bin, ...args];
}

/** Run gcloud to completion (no wall-clock timeout; stops on abort). Returns { ok, code, out, err }. */
export async function gcloudRun(args, { gc, signal, input } = {}) {
  assertCloudAllowed("gcloud", Array.isArray(args) ? args.join(" ") : String(args ?? ""));
  const resolvedGc = gc === undefined ? findGcloud() : gc;
  if (!resolvedGc) return { ok: false, code: 127, out: "", err: "gcloud not installed (see tools/compute-pool/gcp.mjs findGcloud)" };
  const [exe, ...rest] = gcloudArgv(resolvedGc, args);
  return new Promise((resolve) => {
    const child = spawn(exe, rest, { windowsHide: true, stdio: [input ? "pipe" : "ignore", "pipe", "pipe"], env: { ...process.env, CLOUDSDK_CORE_DISABLE_PROMPTS: "1" } });
    let out = "";
    let err = "";
    child.stdout.on("data", (c) => (out += c));
    child.stderr.on("data", (c) => (err += c));
    if (input) child.stdin.end(input);
    const onAbort = () => child.kill();
    signal?.addEventListener("abort", onAbort, { once: true });
    child.on("close", (code) => {
      signal?.removeEventListener("abort", onAbort);
      resolve({ ok: code === 0, code: code ?? 1, out: out.trim(), err: err.trim() });
    });
    child.on("error", (e) => resolve({ ok: false, code: 127, out: "", err: e.message }));
  });
}

export function loadGcpConfig(file = gcpConfigFile()) {
  const userGcp = readConfig().gcp;
  let saved = {};
  try {
    if (existsSync(file)) saved = JSON.parse(readFileSync(file, "utf8"));
  } catch {}
  const fromConfig = {
    ...(userGcp.project ? { project: userGcp.project } : {}),
    ...(userGcp.watchedProjects?.length ? { watchProjects: userGcp.watchedProjects } : {}),
    ...(userGcp.creditUsd ? { creditUsd: userGcp.creditUsd } : {}),
    ...(userGcp.floorUsd != null ? { floorUsd: userGcp.floorUsd } : {}),
  };
  const envProject = process.env.COMPUTE_GCP_PROJECT?.trim();
  return {
    ...DEFAULT_GCP,
    ...fromConfig,
    ...saved,
    ...(envProject ? { project: envProject } : {}),
    recorded: existsSync(file) || Boolean(userGcp.project),
  };
}

export function saveGcpConfig(patch, file = gcpConfigFile()) {
  const cur = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify({ ...cur, ...patch }, null, 2)}\n`);
}

export function loadPrices(file = gcpPricesFile()) {
  try {
    if (existsSync(file)) return withFallbacks(JSON.parse(readFileSync(file, "utf8")));
  } catch {}
  return FALLBACK_PRICES;
}

/** A saved (maybe older, partial) price book with every missing rate filled from FALLBACK_PRICES. */
function withFallbacks(book) {
  const out = { ...FALLBACK_PRICES, ...book };
  for (const k of ["core", "ramGb", "gpu", "diskGbMonth", "ip", "gcsGbMonth", "gcsMultiRegionGbMonth"]) out[k] = { ...FALLBACK_PRICES[k], ...(book[k] || {}) };
  out.onDemand = {};
  for (const k of ["core", "ramGb", "gpu"]) out.onDemand[k] = { ...FALLBACK_PRICES.onDemand[k], ...(book.onDemand?.[k] || {}) };
  return out;
}

/** $/h for a machine spec ({ family, vcpu, ramGb, tier? }) plus diskGb of disk. */
export function hourlyUsd(spec, prices = FALLBACK_PRICES, diskGb = 0) {
  const core = prices.core[spec.family] ?? 0.04;
  const ram = prices.ramGb[spec.family] ?? 0.005;
  const gpu = spec.tier ? (prices.gpu[spec.tier] ?? 4) : 0;
  return spec.vcpu * core + spec.ramGb * ram + gpu + diskGb * prices.diskGbH;
}

/** Machine spec from a GCE machine-type name, for pricing VMs found in the audit log or listed live. Unknown types price high. */
export function specOfMachine(name) {
  const known = [...GCP_GPUS, ...GCP_CPUS].find((m) => m.machine === name);
  if (known) return known;
  // Shared-core e2 bills as a fraction of a vCPU.
  const shared = { "e2-micro": [0.25, 1], "e2-small": [0.5, 2], "e2-medium": [1, 4] }[name];
  if (shared) return { family: "e2", vcpu: shared[0], ramGb: shared[1] };
  const m = /^([a-z0-9]+)-(standard|highmem|highcpu|ultragpu|highgpu|megagpu)-(\d+)g?$/.exec(name || "");
  if (!m) return null;
  const n = Number(m[3]);
  const perCore = { standard: 4, highmem: 8, highcpu: 1 }[m[2]];
  if (m[1] === "g2") return { family: "g2", vcpu: n, ramGb: n * 4, tier: "L4", gpuCount: n >= 96 ? 8 : n >= 48 ? 4 : n >= 24 ? 2 : 1 };
  if (m[1] === "a2" && m[2] === "megagpu") return { family: "a2", vcpu: 96, ramGb: 1360, tier: "A100", gpuCount: 16 };
  if (m[1] === "a2") return { family: "a2", vcpu: 12 * n, ramGb: (m[2] === "ultragpu" ? 170 : 85) * n, tier: "A100", gpuCount: n };
  if (!perCore) return null;
  return { family: m[1], vcpu: n, ramGb: n * perCore };
}

/** GPU tier for a GCE accelerator type; unknown cards keep their type name and price high. */
const ACCEL_TIER = { "nvidia-tesla-t4": "T4", "nvidia-l4": "L4", "nvidia-a100-80gb": "A100", "nvidia-tesla-a100": "A100" };
export const accelTier = (type) => ACCEL_TIER[type] ?? (["T4", "L4", "A100"].includes(String(type).toUpperCase()) ? String(type).toUpperCase() : type);

/**
 * The machine as billed: { family, vcpu, ramGb, gpus: [{ tier, count }] }, or null for a type we can't price.
 * g2/a2 carry their GPUs in the machine type; n1 only has the cards attached (accels: [{ type, count }]).
 */
export function machineSpec(machine, accels = []) {
  const s = specOfMachine(machine);
  if (!s) return null;
  let gpus = s.family === "g2" || s.family === "a2" ? [{ tier: s.tier, count: s.gpuCount ?? 1 }] : [];
  if (accels?.length) gpus = accels.map((a) => ({ tier: accelTier(a.type), count: Number(a.count) || 1 }));
  return { family: s.family, vcpu: s.vcpu, ramGb: s.ramGb, gpus };
}

/** $/month for one persistent disk { type, sizeGb }; unknown types price as pd-ssd (the dearest). */
export function diskUsdMonth(d, prices = FALLBACK_PRICES) {
  const rates = { ...FALLBACK_PRICES.diskGbMonth, ...(prices.diskGbMonth || {}) };
  return Number(d.sizeGb || 0) * (rates[d.type] ?? rates["pd-ssd"]);
}

/**
 * What one VM costs per hour, split { compute, gpu, disk, ip, total }: Spot or On-Demand rates, its attached disks by
 * type, and its external IP. A VM that isn't running bills only its disks. Unknown machine types price high ($5/h Spot,
 * $8/h On-Demand) so the guard over-counts rather than under-counts.
 */
export function vmUsdH({ machine, spot = true, accels = [], disks = [], externalIp = false, running = true }, prices = FALLBACK_PRICES) {
  const spec = machineSpec(machine, accels);
  const book = spot ? prices : (prices.onDemand ?? FALLBACK_PRICES.onDemand);
  const fb = spot ? { core: 0.04, ram: 0.005, gpu: 4, vm: 5 } : { core: 0.07, ram: 0.009, gpu: 6, vm: 8 };
  let compute = spec ? spec.vcpu * (book.core?.[spec.family] ?? fb.core) + spec.ramGb * (book.ramGb?.[spec.family] ?? fb.ram) : fb.vm;
  let gpu = spec ? spec.gpus.reduce((s, g) => s + g.count * (book.gpu?.[g.tier] ?? fb.gpu), 0) : 0;
  if (!running) compute = gpu = 0;
  const disk = disks.reduce((s, d) => s + diskUsdMonth(d, prices) / 730, 0);
  const ipRates = { ...FALLBACK_PRICES.ip, ...(prices.ip || {}) };
  const ip = running && externalIp ? (spot ? ipRates.spotVmH : ipRates.standardVmH) : 0;
  return { compute, gpu, disk, ip, total: compute + gpu + disk + ip };
}

/** The machine a need runs on: cheapest GPU tier with the VRAM (or the named card), or the smallest e2 with the RAM. */
export function machineFor(need) {
  if (need.gpu) {
    if (need.card) return GCP_GPUS.find((g) => g.tier === need.card) ?? null;
    return GCP_GPUS.find((g) => g.vramGb >= (need.vramGb || 0)) ?? null;
  }
  return GCP_CPUS.find((m) => m.ramGb - 1 >= need.ramGb) ?? null;
}

/**
 * Spend since `since`, rebuilt from audit-log entries (gcloud logging read --format=json) and the live VM list.
 * Each VM bills from its successful insert to its delete/preempt, else to now while it is listed, else to its
 * max-run-duration cap. Returns { usd, vms: [{ name, machine, hours, usd, running }] }.
 */
export function spendFromAudit(entries, listed, { since, now = Date.now(), prices = FALLBACK_PRICES } = {}) {
  const ops = new Map();
  const ends = new Map();
  const starts = new Map();
  for (const e of entries || []) {
    const p = e.protoPayload || {};
    const name = String(p.resourceName || "").split("/").pop();
    const t = Date.parse(e.timestamp);
    if (/instances\.insert$/.test(p.methodName || "")) {
      const op = ops.get(e.operation?.id) || {};
      if (e.operation?.first && p.request) {
        const q = p.request;
        op.name = name;
        op.machine = String(q.machineType || "").split("/").pop();
        op.maxRunS = Number(q.scheduling?.maxRunDuration?.seconds || 0);
        // The API default is On-Demand (STANDARD) with a pd-standard boot disk; gcloud's create sends both explicitly.
        op.spot = q.scheduling?.provisioningModel === "SPOT" || q.scheduling?.preemptible === true;
        op.disks = (q.disks || []).map((d) => ({ type: String(d.initializeParams?.diskType || "pd-standard").split("/").pop(), sizeGb: Number(d.initializeParams?.diskSizeGb || 10) }));
        op.accels = (q.guestAccelerators || []).map((a) => ({ type: String(a.acceleratorType || "").split("/").pop(), count: a.acceleratorCount || 1 }));
        op.externalIp = (q.networkInterfaces || []).some((n) => (n.accessConfigs || []).length > 0);
      }
      if (e.operation?.last) {
        op.done = t;
        op.failed = e.severity === "ERROR" || Boolean(p.status?.code);
      }
      op.name ??= name;
      ops.set(e.operation?.id, op);
    } else if (/instances\.(delete|preempted|stop)$/.test(p.methodName || "")) {
      const prev = ends.get(name) ?? [];
      prev.push(t);
      ends.set(name, prev);
    } else if (/instances\.start$/.test(p.methodName || "") && e.operation?.last && e.severity !== "ERROR") {
      // A stopped VM started again (the Spot door runner after a preemption) bills again from here.
      const prev = starts.get(name) ?? [];
      prev.push(t);
      starts.set(name, prev);
    }
  }
  const sinceMs = Date.parse(since);
  const vms = [];
  const seen = new Set();
  for (const op of ops.values()) {
    if (!op.done || op.failed) continue;
    const running = (listed || []).some((v) => v.name === op.name);
    // Billed spans: from the insert (and each later start) to the next stop, preempt or delete; the last open span
    // runs to now while the VM is listed, else to its max-run-duration cap.
    const stops = (ends.get(op.name) || []).filter((t) => t >= op.done).sort((a, b) => a - b);
    const begins = [op.done, ...(starts.get(op.name) || []).filter((t) => t > op.done)].sort((a, b) => a - b);
    const open = running ? now : Math.min(now, op.maxRunS ? op.done + op.maxRunS * 1000 : now);
    const evs = [...begins.map((t) => [t, 1]), ...stops.map((t) => [t, 0])].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    let ms = 0;
    let from = null;
    for (const [t, up] of evs) {
      if (up && from == null) from = t;
      else if (!up && from != null) (ms += Math.max(0, t - Math.max(from, sinceMs))), (from = null);
    }
    if (from != null) ms += Math.max(0, open - Math.max(from, sinceMs));
    // A VM still listed bills at its live rate; one that is gone at the rate its create request implies.
    const live = (listed || []).find((v) => v.name === op.name && v.usdH);
    const rate = live && running ? live.usdH.total : vmUsdH({ machine: op.machine, spot: op.spot, accels: op.accels, disks: op.disks, externalIp: op.externalIp }, prices).total;
    const hours = ms / 3.6e6;
    vms.push({ name: op.name, machine: op.machine, hours, usd: hours * rate, running });
    seen.add(op.name);
  }
  // VMs that were already up before `since` and still are bill from `since`.
  for (const v of listed || []) {
    if (seen.has(v.name)) continue;
    const spec = specOfMachine(v.machine);
    const rate = v.usdH ? v.usdH.total : spec ? hourlyUsd(spec, prices, 10) : 5;
    const hours = Math.max(0, now - Math.max(Date.parse(v.created) || sinceMs, sinceMs)) / 3.6e6;
    vms.push({ name: v.name, machine: v.machine, hours, usd: hours * rate, running: true });
  }
  return { usd: vms.reduce((s, v) => s + v.usd, 0), vms };
}

/**
 * The spend guard. When `official` (from the customize hub `/api/usage/gcp-credits`) is supplied — which every live
 * start path MUST supply — missing, unreachable, stale, $0, or below-floor readings all refuse so real money is never
 * charged. Returns { ok, reason, remainingUsd, worstUsd }.
 */
export function creditGuard({ official, creditUsd, spentUsd = 0, floorUsd = 5, worstUsd = 0, now = Date.now(), maxAgeMs }) {
  if (official !== undefined) {
    if (!official || official.status === "unknown") {
      return {
        ok: false,
        reason: `GCP free credit is unknown (${official?.reason || "customize hub /api/usage/gcp-credits unavailable"}) — refusing to start anything on Google`,
        remainingUsd: null,
        worstUsd,
      };
    }
    const asOfMs = official.asOf ? Date.parse(official.asOf) : NaN;
    const ageMs = Number.isFinite(asOfMs) ? Math.max(0, now - asOfMs) : (official.ageMs ?? null);
    const stale = official.status === "stale" || Boolean(official.stale) || (maxAgeMs > 0 && (ageMs == null || ageMs > maxAgeMs));
    if (stale) {
      return {
        ok: false,
        reason: `GCP free credit reading is stale (${formatCreditAge(ageMs)}) — refusing to start anything on Google`,
        remainingUsd: null,
        worstUsd,
      };
    }
    if (typeof official.remainingUsd !== "number" || !Number.isFinite(official.remainingUsd)) {
      return {
        ok: false,
        reason: "GCP free credit balance is unknown — refusing to start anything on Google",
        remainingUsd: null,
        worstUsd,
      };
    }
    const remainingUsd = official.remainingUsd - spentUsd;
    if (!(official.remainingUsd > 0)) {
      return {
        ok: false,
        reason: `GCP free credit is $${official.remainingUsd.toFixed(2)} (official billing, ${formatCreditAge(ageMs)}) — refusing to start so real money is not charged`,
        remainingUsd,
        worstUsd,
      };
    }
    if (remainingUsd - worstUsd < floorUsd) {
      return {
        ok: false,
        reason: `free credit would fall below the $${floorUsd} floor: $${remainingUsd.toFixed(2)} left (official billing, ${formatCreditAge(ageMs)}), this job could cost up to $${worstUsd.toFixed(2)}`,
        remainingUsd,
        worstUsd,
      };
    }
    return {
      ok: true,
      reason: `$${remainingUsd.toFixed(2)} free credit left (official billing, ${formatCreditAge(ageMs)}), job capped at $${worstUsd.toFixed(2)}`,
      remainingUsd,
      worstUsd,
    };
  }
  const remainingUsd = creditUsd - spentUsd;
  if (!(creditUsd > 0)) return { ok: false, reason: "no free GCP credit recorded (`compute gcp credit <usd>` after reading the Billing console)", remainingUsd, worstUsd };
  if (remainingUsd - worstUsd < floorUsd)
    return {
      ok: false,
      reason: `free credit would fall below the $${floorUsd} floor: $${remainingUsd.toFixed(2)} left, this job could cost up to $${worstUsd.toFixed(2)}`,
      remainingUsd,
      worstUsd,
    };
  return { ok: true, reason: `$${remainingUsd.toFixed(2)} free credit left, job capped at $${worstUsd.toFixed(2)}`, remainingUsd, worstUsd };
}

/**
 * The owner's GCP day cap (gcp.json `dailyCapUsd`; unset or 0 = none): standing VMs (running, no compute-pool label: the
 * door runner, cloud T3 worker) at a full day of their live rate, plus any proposed standing VM being started, plus pool
 * VMs' spend over the last 24 h, the running ones' holds and this job's worst case. Returns { ok, reason, dayUsd }.
 */
export function dailyCapGuard({ capUsd, vms = [], proposedStandingUsdDay = 0, poolDayUsd = 0, reservedUsd = 0, worstUsd = 0 }) {
  if (!(capUsd > 0)) return { ok: true, reason: "no GCP day cap set", dayUsd: 0 };
  const standing = vms.filter((v) => v.labels?.["compute-pool"] !== "1" && BILLING_STATES.has(v.status) && v.usdH).reduce((s, v) => s + v.usdH.total * 24, 0);
  const day = standing + proposedStandingUsdDay + poolDayUsd + reservedUsd + worstUsd;
  const proposedPart = proposedStandingUsdDay > 0 ? `, $${proposedStandingUsdDay.toFixed(2)}/day proposed VM` : "";
  const parts = `$${standing.toFixed(2)}/day standing VMs${proposedPart}, $${poolDayUsd.toFixed(2)} pool spend in the last 24 h, $${reservedUsd.toFixed(2)} held, this job up to $${worstUsd.toFixed(2)}`;
  return day > capUsd ? { ok: false, reason: `over GCP's $${capUsd}/day cap: ${parts}`, dayUsd: r2(day) } : { ok: true, reason: `within GCP's $${capUsd}/day cap (${parts})`, dayUsd: r2(day) };
}

/** Hard kill-switch: Google Cloud execution is permanently disabled in code so no routing setting or caller can start VMs. */
export const GCP_EXECUTION_DISABLED = true;
export const GCP_EXECUTION_DISABLED_REASON = "Google Cloud compute is permanently disabled in code (no free credit; owner stopped all GCP spend)";

/**
 * Single authoritative pre-start guard for EVERY GCP VM launch (pool jobs, door-runner, cloud T3 worker):
 * permanently refuses when GCP_EXECUTION_DISABLED is true; otherwise checks official credit reading + dailyCapUsd.
 */
export function checkGcpStartGuards({ cfg = {}, official, vms = [], poolDayUsd = 0, reservedUsd = 0, unbilledUsd = 0, proposedStandingUsdDay = 0, worstUsd = 0, now = Date.now() }) {
  if (GCP_EXECUTION_DISABLED) {
    return { ok: false, blockedBy: "disabled", reason: GCP_EXECUTION_DISABLED_REASON, credit: null, daily: null };
  }
  const credit = creditGuard({
    official,
    spentUsd: reservedUsd + unbilledUsd,
    floorUsd: cfg.floorUsd ?? 5,
    worstUsd,
    now,
    maxAgeMs: gcpCreditMaxAgeMs(cfg),
  });
  if (!credit.ok) return { ok: false, blockedBy: "credit", reason: credit.reason, credit, daily: null };
  const daily = dailyCapGuard({
    capUsd: cfg.dailyCapUsd ?? 0,
    vms,
    proposedStandingUsdDay,
    poolDayUsd,
    reservedUsd,
    worstUsd,
  });
  if (!daily.ok) return { ok: false, blockedBy: "daily-cap", reason: daily.reason, credit, daily };
  return { ok: true, blockedBy: null, reason: `${credit.reason}; ${daily.reason}`, credit, daily };
}

/** VMs in the project: [{ name, zone, status, machine, created, labels, ip }]. */
export async function listVms({ run = gcloudRun, project, signal } = {}) {
  const r = await run(["compute", "instances", "list", "--format=json", `--project=${project}`], { signal });
  if (!r.ok) throw new Error(`gcloud instances list: ${(r.err || r.out).split(/\r?\n/).pop()}`);
  return JSON.parse(r.out || "[]").map((i) => parseVm(i, { prices: loadPrices() }));
}

function vmRow(i) {
  return {
    name: i.name,
    zone: String(i.zone || "").split("/").pop(),
    status: i.status,
    machine: String(i.machineType || "").split("/").pop(),
    created: i.creationTimestamp,
    labels: i.labels || {},
    ip: i.networkInterfaces?.[0]?.accessConfigs?.[0]?.natIP ?? null,
  };
}

/** Admin Activity audit-log entries for every VM insert/delete/preempt/stop since the recorded credit. */
export async function readAudit({ run = gcloudRun, cfg, signal } = {}) {
  const filter = `protoPayload.methodName:"compute.instances." AND timestamp>="${cfg.creditAsOf}"`;
  const days = Math.max(1, Math.ceil((Date.now() - Date.parse(cfg.creditAsOf)) / 864e5) + 1);
  const r = await run(["logging", "read", filter, `--freshness=${days}d`, "--format=json", "--limit=2000", `--project=${cfg.project}`], { signal });
  if (!r.ok) throw new Error(`gcloud logging read: ${(r.err || r.out).split(/\r?\n/).pop()}`);
  return JSON.parse(r.out || "[]");
}

/** Spend since the recorded credit, from the audit log. */
export async function readSpend({ run = gcloudRun, cfg, prices, listed, signal } = {}) {
  return spendFromAudit(await readAudit({ run, cfg, signal }), listed, { since: cfg.creditAsOf, prices });
}

/** One catalog SKU into the price book (pure; exported for tests). usd: the last tier's unit price; first: the first paid (dearest) tier. */
export function applySku(book, d, usd, first = usd) {
  let m;
  if (/DWS|Commitment|Sole Tenancy|Custom|Reserved|Extended|Regional/i.test(d)) return;
  if ((m = /^(Spot Preemptible )?([A-Z][A-Z0-9]*)(?: Predefined| AMD)? Instance (Core|Ram) running in /.exec(d))) {
    const into = m[1] ? book : book.onDemand;
    (m[3] === "Core" ? into.core : into.ramGb)[m[2].toLowerCase()] = usd;
  } else if ((m = /^Nvidia (?:Tesla )?(T4|L4|A100 80GB) GPU (attached to Spot Preemptible|running in )/.exec(d))) {
    (m[2].startsWith("attached") ? book.gpu : book.onDemand.gpu)[m[1] === "A100 80GB" ? "A100" : m[1]] = usd;
  } else if (d === "Storage PD Capacity") book.diskGbMonth["pd-standard"] = usd;
  else if (d === "Balanced PD Capacity") book.diskGbMonth["pd-balanced"] = usd;
  else if (d === "SSD backed PD Capacity") {
    book.diskGbMonth["pd-ssd"] = usd;
    book.diskGbH = usd / 730;
  } else if (/^Hyperdisk Balanced Capacity/.test(d)) book.diskGbMonth["hyperdisk-balanced"] = usd;
  else if (d === "External IP Charge on a Standard VM") book.ip.standardVmH = usd;
  else if (d === "External IP Charge on a Spot Preemptible VM") book.ip.spotVmH = usd;
  else if (d === "Static Ip Charge") book.ip.idleStaticH = usd;
  else if (/^Network (?:Internet )?Data Transfer Out from Americas to Americas$/.test(d)) book.egressGb = first;
}

/** Refresh every rate the inventory uses from the Billing Catalog into GCP_PRICES (about 7 s). Returns the price book. */
export async function refreshPrices({ run = gcloudRun, project = DEFAULT_GCP.project, region = DEFAULT_GCP.region, file = gcpPricesFile() } = {}) {
  const tok = await run(["auth", "print-access-token"]);
  if (!tok.ok) throw new Error(`gcloud auth print-access-token: ${tok.err}`);
  const book = { asOf: new Date().toISOString().slice(0, 10), source: `Cloud Billing Catalog, ${region}`, core: {}, ramGb: {}, gpu: {}, diskGbH: FALLBACK_PRICES.diskGbH, onDemand: { core: {}, ramGb: {}, gpu: {} }, diskGbMonth: {}, ip: {} };
  const unit = (r) => (r ? Number(r.units || 0) + (r.nanos || 0) / 1e9 : null);
  let page = "";
  do {
    const res = await fetch(`https://cloudbilling.googleapis.com/v1/services/6F81-5844-456A/skus?pageSize=5000&currencyCode=USD${page ? `&pageToken=${page}` : ""}`, {
      headers: { Authorization: `Bearer ${tok.out}`, "x-goog-user-project": project },
    });
    const j = await res.json();
    if (!res.ok) throw new Error(`billing catalog: ${j.error?.message?.slice(0, 160) || res.status}`);
    for (const s of j.skus || []) {
      const d = s.description || "";
      // IP charges are listed as global; everything else must be this region's.
      if (!s.serviceRegions?.includes(region) && !(s.serviceRegions?.includes("global") && /IP Charge|Static Ip/.test(d))) continue;
      const tiers = s.pricingInfo?.[0]?.pricingExpression?.tieredRates || [];
      const usd = unit(tiers.at(-1)?.unitPrice);
      if (usd == null) continue;
      applySku(book, d, usd, unit(tiers.find((t) => unit(t.unitPrice) > 0)?.unitPrice) ?? usd);
    }
    page = j.nextPageToken;
  } while (page);
  const full = withFallbacks(book);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(full, null, 2)}\n`);
  return full;
}

/** Quota left for the need's machine: { ok, why }. Quotas come from `regions describe` + `project-info describe`. */
export function quotaFits(spec, regionQuotas, projectQuotas) {
  const find = (qs, metric) => (qs || []).find((x) => x.metric === metric) ?? null;
  const left = (qs, metric) => {
    const q = find(qs, metric);
    return q ? Number(q.limit) - Number(q.usage) : null;
  };
  if (spec.tier) {
    const qAll = find(projectQuotas, "GPUS_ALL_REGIONS");
    if (qAll && Number(qAll.limit) < 1)
      return { ok: false, why: "GPUS_ALL_REGIONS quota is 0 on this project" };
    const all = left(projectQuotas, "GPUS_ALL_REGIONS");
    if (all != null && all < 1) return { ok: false, why: `the project's ${qAll?.limit ?? 1}-GPU quota is in use` };
    const metric = { T4: "PREEMPTIBLE_NVIDIA_T4_GPUS", L4: "PREEMPTIBLE_NVIDIA_L4_GPUS", A100: "PREEMPTIBLE_NVIDIA_A100_80GB_GPUS" }[spec.tier];
    const qReg = find(regionQuotas, metric);
    if (qReg && Number(qReg.limit) < 1) return { ok: false, why: `${metric} quota is 0 in this region` };
    const r = left(regionQuotas, metric);
    if (r != null && r < 1) return { ok: false, why: `no ${metric} quota left` };
  }
  const cpus = left(projectQuotas, "CPUS_ALL_REGIONS");
  if (cpus != null && cpus < spec.vcpu) return { ok: false, why: `${cpus} vCPUs of quota left < ${spec.vcpu}` };
  return { ok: true, why: "" };
}

const BOOT = String.raw`#!/bin/bash
# compute pool: mark the VM ready once boot (and on GPU images the driver install) is done.
mkdir -p /var/lib/compute-pool && touch /var/lib/compute-pool/booted
`;

/**
 * Create a Spot VM for the need, trying zones in turn. Returns { ok, vm, tried, spec, usdH } or { ok:false, tried }.
 * vm: { name, zone, ip }.
 */
export async function createVm({ name, spec, cfg, hours, labels, pubKey, image, run = gcloudRun, signal, log = () => {}, prices = FALLBACK_PRICES }) {
  if (GCP_EXECUTION_DISABLED) {
    return { ok: false, tried: [{ zone: "-", message: GCP_EXECUTION_DISABLED_REASON }] };
  }
  const dir = mkdtempSync(path.join(os.tmpdir(), "compute-gcp-"));
  const tried = [];
  try {
    writeFileSync(path.join(dir, "startup.sh"), BOOT);
    writeFileSync(path.join(dir, "ssh-keys"), `${GCP_USER}:${pubKey.trim()}\n`);
    const diskGb = spec.tier ? 150 : 20;
    const labelArg = Object.entries(labels).map(([k, v]) => `${k}=${String(v).toLowerCase().replace(/[^a-z0-9_-]/g, "-").slice(0, 63)}`).join(",");
    const zones = cfg.zones.filter((z) => !spec.tier || spec.tier !== "A100" || /^us-central1|^us-east4/.test(z));
    const imageFlags = spec.tier ? GPU_IMAGE : cpuImageArgs(cfg, { image });
    for (const zone of zones) {
      if (signal?.aborted) break;
      const args = [
        "compute", "instances", "create", name, `--project=${cfg.project}`, `--zone=${zone}`, `--machine-type=${spec.machine}`,
        "--provisioning-model=SPOT", "--instance-termination-action=DELETE", `--max-run-duration=${Math.round(hours * 3600)}s`,
        "--maintenance-policy=TERMINATE", `--boot-disk-size=${diskGb}GB`, "--boot-disk-type=pd-balanced",
        ...imageFlags,
        ...(spec.accel ? [`--accelerator=type=${spec.accel},count=1`] : []),
        `--labels=${labelArg}`,
        `--metadata-from-file=startup-script=${path.join(dir, "startup.sh")},ssh-keys=${path.join(dir, "ssh-keys")}`,
        ...(spec.tier ? ["--metadata=install-nvidia-driver=True"] : []),
        "--format=json",
      ];
      const t0 = performance.now();
      const r = await run(args, { signal });
      const secs = ((performance.now() - t0) / 1000).toFixed(1);
      if (r.ok) {
        const row = vmRow(JSON.parse(r.out)[0] || {});
        log(`gcp: ${name} is up in ${zone} (${spec.machine}${spec.tier ? ` + ${spec.tier}` : ""}, Spot ~$${hourlyUsd(spec, prices, diskGb).toFixed(3)}/h, deletes itself after ${hours} h) in ${secs} s`);
        return { ok: true, vm: { name, zone, ip: row.ip }, tried, usdH: hourlyUsd(spec, prices, diskGb) };
      }
      const msg = (r.err || r.out).split(/\r?\n/).filter(Boolean).pop() || `exit ${r.code}`;
      tried.push({ zone, message: msg });
      log(`gcp: ${zone} refused in ${secs} s: ${msg.slice(0, 160)}`);
      // A failed create can still leave a half-made VM in that zone; delete it before trying the next.
      if (!/ZONE_RESOURCE_POOL_EXHAUSTED|does not have enough resources|not available in zone|stockout|Quota|QUOTA/i.test(msg))
        await deleteVm({ name, zone, project: cfg.project, run }).catch(() => {});
    }
    return { ok: false, tried };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Delete a VM and confirm it is gone. Returns { ok, gone, out }. */
export async function deleteVm({ name, zone, project, run = gcloudRun }) {
  const r = await run(["compute", "instances", "delete", name, `--zone=${zone}`, `--project=${project}`, "--quiet"]);
  const left = await run(["compute", "instances", "list", `--filter=name=${name}`, "--format=value(name)", `--project=${project}`]);
  const gone = left.ok && !left.out.trim();
  return { ok: r.ok || gone, gone, out: (r.err || r.out).slice(-300) };
}

/** Delete every VM with this name in any zone (a create stopped mid-request may still have made one). Returns names deleted. */
export async function deleteByName({ name, project, run = gcloudRun }) {
  const r = await run(["compute", "instances", "list", `--filter=name=${name}`, "--format=value(name,zone.basename())", `--project=${project}`]);
  const rows = r.out.split(/\r?\n/).map((l) => l.trim().split(/\s+/)).filter((p) => p[0] === name && p[1]);
  for (const [, zone] of rows) await deleteVm({ name, zone, project, run });
  return rows.map(([n, z]) => `${n} (${z})`);
}

/**
 * What a pool VM runs once its job's connection is gone (remote.mjs endHost): power off at once. A caller killed with no
 * handler running leaves nothing on this side to delete the VM; powered off it stops billing for vCPU and RAM and the
 * ephemeral IP goes (only its 20 GB disk bills, ~$0.003/h, until the next GCP job's sweep deletes it: its lease is
 * gone). A guest shutdown stops a Spot VM rather than deleting it whatever its termination action (tried 2026-12-13 on
 * an e2-standard-2: RUNNING -> TERMINATED, still listed), and the default scopes give the VM no right to delete itself.
 * `--force --force` skips the orderly shutdown: the VM is thrown away, and an orderly one took 70 s to reach STOPPING.
 * Only a machine whose own metadata server names it `name` powers off, so no other box (a test's local bash, a VPS
 * reached by mistake) ever runs it.
 */
export function gcpEndHost(name) {
  if (!/^pool-[a-z0-9-]+$/.test(name)) throw new Error(`not a pool VM name: ${name}`);
  return `[ "$(curl -sf -H 'Metadata-Flavor: Google' http://metadata.google.internal/computeMetadata/v1/instance/name)" = ${name} ] && sudo -n systemctl poweroff --force --force`;
}
/** Where a Spot VM learns it is being reclaimed (TRUE ~30 s before it goes); remote.mjs long-polls it. */
export const GCP_PREEMPTED_URL = "http://metadata.google.internal/computeMetadata/v1/instance/preempted";

/**
 * Whether Google reclaimed this Spot VM (a compute.instances.preempted operation on it), asked once when its job's
 * connection broke with no exit marker. false when gcloud cannot say.
 */
export async function wasPreempted({ name, zone, project, run = gcloudRun, signal }) {
  const r = await run(["compute", "operations", "list", `--project=${project}`, `--zones=${zone}`, `--filter=operationType=compute.instances.preempted AND targetLink~/instances/${name}$`, "--format=value(name)"], { signal }).catch(() => null);
  return Boolean(r?.ok && r.out.trim());
}

/** Zones in config order with the ones just reclaimed tried last: a Spot reclaim says that zone is short now. */
export function zonesAvoiding(zones, avoid = []) {
  const bad = new Set(avoid);
  return [...zones.filter((z) => !bad.has(z)), ...zones.filter((z) => bad.has(z))];
}

/** Fire-and-forget delete that outlives this process (second Ctrl-C). */
export function deleteVmDetached({ name, zone, project, gc }) {
  assertCloudAllowed("gcloud", `compute instances delete ${name}`);
  const resolvedGc = gc === undefined ? findGcloud() : gc;
  if (!resolvedGc) return;
  const [exe, ...rest] = gcloudArgv(resolvedGc, ["compute", "instances", "delete", name, `--zone=${zone}`, `--project=${project}`, "--quiet"]);
  const child = spawn(exe, rest, { detached: true, stdio: "ignore", windowsHide: true });
  child.unref();
}

/** Max warm CPU Spot VMs kept briefly between back-to-back jobs (CPU only — GPU VMs always delete immediately). */
export const GCP_MAX_WARM = 1;
/** Idle timeout before a warm CPU Spot VM powers itself off and deletes (7 min = ~$0.005 on e2-standard-2). */
export const GCP_WARM_IDLE_S = 420;
/** Hard max age for a warm GCP VM (90 min, safely inside GCP's 2h --max-run-duration auto-delete). */
export const GCP_WARM_MAX_AGE_S = 5400;
export const gcpWarmStateFile = () => process.env.COMPUTE_GCP_WARM_FILE || statePath("gcp-warm.json");

export function readGcpWarm(file = gcpWarmStateFile()) {
  try {
    if (!existsSync(file)) return {};
    const p = JSON.parse(readFileSync(file, "utf8"));
    return p && typeof p === "object" && !Array.isArray(p) ? p : {};
  } catch {
    return {};
  }
}

export function writeGcpWarm(state, file = gcpWarmStateFile()) {
  const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2, 6)}.tmp`;
  try {
    mkdirSync(path.dirname(file), { recursive: true });
    const body = `${JSON.stringify(state, null, 2)}\n`;
    writeFileSync(tmp, body);
    try {
      renameSync(tmp, file);
    } catch {
      writeFileSync(file, body);
      rmSync(tmp, { force: true });
    }
  } catch {
    try { rmSync(tmp, { force: true }); } catch {}
  }
}

export function touchGcpWarm(vm, extra = {}, { file = gcpWarmStateFile(), now = Date.now() } = {}) {
  if (!vm?.name) return {};
  const st = readGcpWarm(file);
  const prev = st[vm.name] && typeof st[vm.name] === "object" ? st[vm.name] : {};
  st[vm.name] = {
    ...prev,
    name: vm.name,
    zone: vm.zone,
    project: vm.project,
    ip: vm.ip,
    machine: vm.machine ?? prev.machine ?? extra.spec?.machine ?? null,
    ramGb: extra.spec?.ramGb ?? prev.ramGb ?? 8,
    vcpu: extra.spec?.vcpu ?? prev.vcpu ?? 2,
    usdH: extra.usdH ?? prev.usdH ?? 0.045,
    createdMs: prev.createdMs ?? now,
    lastUsedMs: now,
    busyBy: null,
    busyAtMs: null,
  };
  writeGcpWarm(st, file);
  return st;
}

export function markGcpWarmBusy(name, jobId, { file = gcpWarmStateFile(), now = Date.now() } = {}) {
  if (!name) return;
  const st = readGcpWarm(file);
  if (!st[name]) return;
  st[name] = { ...st[name], lastUsedMs: now, busyBy: jobId || "job", busyAtMs: now };
  writeGcpWarm(st, file);
}

export function forgetGcpWarm(name, { file = gcpWarmStateFile() } = {}) {
  if (!name) return;
  const st = readGcpWarm(file);
  if (name in st) {
    delete st[name];
    writeGcpWarm(st, file);
  }
}

/** Active warm CPU GCP VMs eligible for instant 0s-boot reuse (excludes busy, expired, or expired-idle VMs). */
export function liveWarmGcpVms({ leases = null, now = Date.now(), file = gcpWarmStateFile(), idleS = GCP_WARM_IDLE_S, maxAgeS = GCP_WARM_MAX_AGE_S } = {}) {
  if (GCP_EXECUTION_DISABLED) return [];
  if (process.env.COMPUTE_GCP_WARM === "0") return [];
  const st = readGcpWarm(file);
  const out = [];
  for (const v of Object.values(st)) {
    if (!v?.name || !v.ip || !v.zone || !v.project) continue;
    if (v.busyBy && v.busyAtMs && now - v.busyAtMs < 2 * 3600_000) continue;
    if (Array.isArray(leases) && leases.some((l) => l.place === `gcp:${v.name}`)) continue;
    if (v.lastUsedMs && now - v.lastUsedMs > idleS * 1000) continue;
    if (v.createdMs && now - v.createdMs > maxAgeS * 1000) continue;
    out.push(v);
  }
  return out.sort((a, b) => (b.lastUsedMs ?? 0) - (a.lastUsedMs ?? 0));
}

/**
 * Reap idle or expired warm GCP VMs from gcp-warm.json + GCP itself so nothing ever lingers past GCP_WARM_IDLE_S. A VM a
 * job runs on is never reaped, not even over GCP_MAX_WARM (warm-cap.mjs). The choice and its removal from gcp-warm.json
 * happen at once under a lock, so no other reaper here decides from the same entries and no job picks one being let
 * go; the deletes run after.
 */
export async function reapIdleGcpWarm({ maxWarm = GCP_MAX_WARM, idleS = GCP_WARM_IDLE_S, maxAgeS = GCP_WARM_MAX_AGE_S, keepName = null, run = gcloudRun, log = () => {}, file = gcpWarmStateFile(), now = Date.now() } = {}) {
  const drop = await withLocalLock(`gcp-warm-reap:${path.resolve(file)}`, () => {
    const st = readGcpWarm(file);
    const out = warmDrops(Object.values(st).filter((v) => v?.name), { key: "name", keep: keepName, maxWarm, idleS, maxAgeS, now });
    for (const v of out) delete st[v.name];
    if (out.length) writeGcpWarm(st, file);
    return out;
  });
  for (const v of drop) {
    const r = await deleteVm({ name: v.name, zone: v.zone, project: v.project, run }).catch(() => ({ gone: false }));
    log(r.gone ? `gcp: reaped idle warm VM ${v.name}` : `gcp: cleared warm entry ${v.name}`);
  }
  return drop.map((v) => v.name);
}

/** GCP states in which a VM runs nothing (a guest poweroff leaves a Spot VM TERMINATED, still listed). */
export const GCP_STOPPED = new Set(["TERMINATED", "STOPPED", "SUSPENDED"]);
/** Past its own max-run-duration by this much, a VM GCP should have deleted serves no job (24 h is openGcp's longest cap). */
export const GCP_PAST_CAP_MARGIN_MS = 10 * 60_000;

/** Why a lease-less pool VM can no longer be serving a job ("stopped", "past its cap"), or null when it may be. */
export function gcpVmIsDone(v, now = Date.now()) {
  if (GCP_STOPPED.has(v.status)) return `it is ${v.status}`;
  const end = Date.parse(v.endsAt ?? "");
  const created = Date.parse(v.created ?? "");
  const cap = Number.isFinite(end) ? end : Number.isFinite(created) ? created + 24 * 3600e3 : NaN;
  return Number.isFinite(cap) && now > cap + GCP_PAST_CAP_MARGIN_MS ? "it is past its max run duration" : null;
}

/**
 * Delete pool VMs whose job is over. A job with no hub lease is not a job that is over: one that started while the
 * hub was down, or whose lease a hub restart lost, still runs on its VM. So a pool VM whose job holds no lease goes
 * only when it runs nothing (stopped: once its job's connection is gone it powers itself off, gcpEndHost, and a warm VM
 * powers off when idle) or is past its own cap. A running one is left alone: it ends itself.
 */
export async function sweepOrphans({ vms, liveJobIds, project, run = gcloudRun, log = () => {}, warmFile = gcpWarmStateFile(), now = Date.now() }) {
  const orphans = vms
    .filter((v) => v.labels?.["compute-pool"] === "1" && !liveJobIds.has(v.labels.job))
    .map((v) => ({ v, why: gcpVmIsDone(v, now) }))
    .filter((o) => o.why);
  await Promise.all(
    orphans.map(async ({ v, why }) => {
      const r = await deleteVm({ name: v.name, zone: v.zone, project, run });
      forgetGcpWarm(v.name, { file: warmFile });
      log(r.gone ? `gcp: deleted orphan pool VM ${v.name} (job ${v.labels.job} has no lease and ${why})` : `gcp: could not delete orphan ${v.name}: ${r.out}`);
    }),
  );
  return orphans.map((o) => o.v.name);
}

/** ssh options + destination for a pool VM. */
export function gcpSshArgs(ip, key, knownHostsFile) {
  return [
    "-i", key, "-o", "IdentitiesOnly=yes", "-o", "StrictHostKeyChecking=no", "-o", `UserKnownHostsFile=${knownHostsFile}`,
    "-o", "BatchMode=yes", "-o", "LogLevel=ERROR", "-o", "ConnectTimeout=15", "-o", "ConnectionAttempts=40",
    "-o", "ServerAliveInterval=15", "-o", "ServerAliveCountMax=8", `${GCP_USER}@${ip}`,
  ];
}

/** The command that returns once the VM finished booting (and, on GPU images, once the driver answers). */
export function readyCommand(gpu) {
  return `systemctl is-system-running --wait >/dev/null 2>&1; test -f /var/lib/compute-pool/booted${gpu ? " && nvidia-smi -L" : ""} && nproc && free -g | awk '/^Mem:/{print $2 " GB RAM"}'`;
}

/** The lock name a GCP launch holds from its spend check through its create (local-lock.mjs; the hub's place of the same name). */
export const GCP_BUDGET_LOCK = "gcp-budget";
export const GCP_BUDGET_PLACE = "gcp:budget";

/**
 * The lock a GCP launch holds from its spend reading through its create, so two launches never both pass the floor on
 * one reading. This machine's own lock first (launches here wait their turn, woken by the holder's release), then, with
 * a hub configured, an exclusive hub lease on GCP_BUDGET_PLACE for a launch on another machine. The hub has no queue, so
 * a budget another machine holds refuses this launch, and a configured hub that cannot be reached refuses it too: only
 * the hub could rule out another machine's launch. With no hub configured there is only this machine.
 * Returns ({ signal, onWait }) => Promise<{ release() }>, the shape openGcp's budgetLock takes.
 */
export function gcpBudgetLock({ hubCfg = null, jobId = "", open, hubDown = () => null } = {}) {
  return async ({ signal, onWait } = {}) => {
    const local = await localLock(GCP_BUDGET_LOCK, { signal, onWait });
    if (!hubCfg) return local;
    let lease = null;
    try {
      const down = hubDown();
      if (down != null) throw new Error(`the hub was unreachable ${down} s ago, and only it can rule out a launch on another machine`);
      lease = await (open ?? openLease)(hubCfg, { signal });
      const res = await lease.place(
        { id: `${jobId || "gcp"}-budget`, need: "gcp budget", cores: 0, host: os.hostname(), pid: process.pid, cmd: "GCP spend check and VM create" },
        [{ place: GCP_BUDGET_PLACE, exclusive: true }],
      );
      if (res.type !== "placed") {
        const h = res.skipped?.find((s) => s.place === GCP_BUDGET_PLACE)?.holder;
        throw new Error(`another machine is checking the GCP budget right now${h ? ` (${h.id}, since ${h.startedAt})` : ""}; try again in a minute`);
      }
    } catch (e) {
      lease?.close();
      local.release();
      throw e;
    }
    return {
      release() {
        lease.close();
        local.release();
      },
    };
  };
}

/**
 * Everything before a job gets a VM: billing account, orphan sweep, quota, then, under the budget lock, a fresh VM
 * list and spend reading, the spend guard and the create. Two launches with one reading between them could each pass
 * the floor that only one fits above, so the lock is held from the reading until the new VM is listed.
 * liveJobIds: Set of job ids holding hub leases (null when the hub is unreachable: no sweep).
 * budgetLock: ({ signal, onWait }) => Promise<{ release() }> (gcpBudgetLock; default: this machine's lock only).
 * Returns { ok, vm?, usdH?, spec?, reason }.
 */
export async function openGcp({ need, id, hours, liveJobIds, host = os.hostname(), pubKey, image, run = gcloudRun, cfg = loadGcpConfig(), prices = loadPrices(), signal, log = () => {}, avoidZones = [], budgetLock = gcpBudgetLock(), officialCredits, fetchOfficial = fetchOfficialGcpCredits }) {
  if (GCP_EXECUTION_DISABLED) return { ok: false, reason: GCP_EXECUTION_DISABLED_REASON };
  if (!cfg.project) return { ok: false, reason: "GCP project is not configured (run `compute init --gcp-project <id>` or set COMPUTE_GCP_PROJECT)" };
  const spec = machineFor(need);
  if (!spec) return { ok: false, reason: need.gpu ? `no GCP GPU we have quota for matches "${need.text}" (T4, L4, A100 80GB)` : `no e2 machine has ${need.ramGb} GB RAM` };
  hours = Math.max(0.1, Math.min(Number(hours) || cfg.maxHours, 24));
  const t0 = performance.now();
  const [listed, billing, region, proj] = await Promise.all([
    listVms({ run, project: cfg.project, signal }),
    run(["billing", "projects", "describe", cfg.project, "--format=json"], { signal }),
    run(["compute", "regions", "describe", cfg.region, `--project=${cfg.project}`, "--format=json(quotas)"], { signal }),
    run(["compute", "project-info", "describe", `--project=${cfg.project}`, "--format=json(quotas)"], { signal }),
  ]);
  const b = billing.ok ? JSON.parse(billing.out) : {};
  if (!b.billingEnabled || (cfg.billingAccount && b.billingAccountName !== cfg.billingAccount))
    return { ok: false, reason: `${cfg.project} is not on the free-credit billing account (${b.billingAccountName || billing.err.slice(0, 120) || "none"}); refusing to spend` };
  if (liveJobIds) await sweepOrphans({ vms: listed, liveJobIds, project: cfg.project, run, log });
  const quota = quotaFits(spec, region.ok ? JSON.parse(region.out).quotas : [], proj.ok ? JSON.parse(proj.out).quotas : []);
  if (!quota.ok) return { ok: false, reason: `GCP quota: ${quota.why}` };
  let lock;
  try {
    lock = await budgetLock({ signal, onWait: () => log("gcp: another launch is checking the budget and creating its VM; waiting for it (one at a time, so two never both pass the floor)") });
  } catch (e) {
    return { ok: false, reason: `GCP budget lock: ${e.message}` };
  }
  try {
    // Read under the lock: every VM an earlier launch made is listed now, held back at its own cap.
    const [vms, official] = await Promise.all([
      listVms({ run, project: cfg.project, signal }),
      officialCredits !== undefined ? Promise.resolve(officialCredits) : fetchOfficial({ cfg, signal }),
    ]);
    const dayAgo = new Date(Date.now() - 864e5).toISOString();
    const auditSince = official?.asOf && official.asOf < dayAgo ? official.asOf : dayAgo;
    const entries = await readAudit({ run, cfg: { ...cfg, creditAsOf: auditSince }, signal });
    const diskGb = spec.tier ? 150 : 20;
    const usdH = hourlyUsd(spec, prices, diskGb);
    // Pool VMs still running may bill up to their own cap: hold that back too.
    const reserved = vms.filter((v) => v.labels?.["compute-pool"] === "1").reduce((s, v) => s + (specOfMachine(v.machine) ? hourlyUsd(specOfMachine(v.machine), prices, 20) : 5) * cfg.maxHours, 0);
    const poolDayUsd = spendFromAudit(entries, vms, { since: dayAgo, prices }).vms.filter((v) => v.name.startsWith("pool-")).reduce((s, v) => s + v.usd, 0);
    const unbilledUsd = official?.asOf ? spendFromAudit(entries, vms, { since: official.asOf, prices }).total : 0;
    const verdict = checkGcpStartGuards({ cfg, official, vms, poolDayUsd, reservedUsd: reserved, unbilledUsd, worstUsd: usdH * hours });
    log(`gcp: ${verdict.ok ? "" : "refused: "}${verdict.reason}${reserved ? ` ($${reserved.toFixed(2)} held for running pool VMs)` : ""}; checked in ${((performance.now() - t0) / 1000).toFixed(1)} s`);
    if (!verdict.ok) return { ok: false, reason: verdict.reason };
    const name = `pool-${id.replace(/^cj-/, "")}`;
    const c = await createVm({ name, spec, cfg: avoidZones.length ? { ...cfg, zones: zonesAvoiding(cfg.zones, avoidZones) } : cfg, hours, pubKey, image, run, signal, log, prices, labels: { "compute-pool": "1", job: id, host } });
    if (!c.ok) return { ok: false, reason: `no zone had a Spot ${spec.machine}${spec.tier ? ` + ${spec.tier}` : ""} (${c.tried.map((t) => `${t.zone}: ${t.message.slice(0, 50)}`).join("; ")})`, tried: c.tried };
    return { ok: true, vm: c.vm, usdH: c.usdH, spec, hours, project: cfg.project, reason: verdict.reason };
  } finally {
    lock.release();
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// Live inventory: everything rented in the project, priced per hour, plus spend against the free credit.
//
// One `gcloud auth print-access-token` (the only Python spawn), then plain REST calls in parallel: every VM, disk, static
// IP, bucket, snapshot and custom image, the billing account, quotas and the audit log. The result is cached in
// gcp-status.json with probedAt; liveGcpStatus() rolls uptime, accrued $ and the credit forward from the cache with no
// network, which is what `--fast` and the dashboard use between probes.

export const gcpStatusFile = () => process.env.COMPUTE_GCP_STATUS_FILE || statePath("gcp-status.json");
const usageFileDefault = () => process.env.COMPUTE_USAGE_FILE || statePath("usage.jsonl");

/** VM states Google bills compute for (a VM shutting down or suspending still bills until it is TERMINATED/SUSPENDED). */
export const BILLING_STATES = new Set(["RUNNING", "STOPPING", "SUSPENDING"]);

const last = (s) => String(s || "").split("/").pop();
const r4 = (n) => Math.round(n * 1e4) / 1e4;
const r2 = (n) => Math.round(n * 100) / 100;
const GIB = 2 ** 30;

/** Months-to-hours as Google bills storage: 730 h a month. */
const perH = (usdMonth) => usdMonth / 730;

/** A token from gcloud, then GETs/POSTs with it. fetchImpl is injected by tests. */
export async function gcpApi({ run = gcloudRun, fetchImpl = fetch, project, signal } = {}) {
  const tok = await run(["auth", "print-access-token"], { signal });
  if (!tok.ok) throw new Error(`gcloud auth print-access-token: ${(tok.err || tok.out).split(/\r?\n/).pop()}`);
  const headers = { Authorization: `Bearer ${tok.out.trim()}`, "x-goog-user-project": project, "Content-Type": "application/json" };
  const call = async (url, body) => {
    const res = await fetchImpl(url, body ? { method: "POST", headers, body: JSON.stringify(body), signal } : { headers, signal });
    const text = await res.text();
    let j;
    try {
      j = text ? JSON.parse(text) : {};
    } catch {
      j = { error: { message: text.slice(0, 160) } };
    }
    if (!res.ok) throw new Error(`${new URL(url).hostname.split(".")[0]} ${new URL(url).pathname.split("/").slice(-2).join("/")}: ${String(j.error?.message || res.status).slice(0, 160)}`);
    return j;
  };
  /** Every item over all pages; aggregated lists ({ items: { "zones/x": { key: [...] } } }) are flattened. */
  const all = async (url, key, { body, maxPages = 50 } = {}) => {
    const out = [];
    let token = "";
    for (let p = 0; p < maxPages; p++) {
      const sep = url.includes("?") ? "&" : "?";
      const j = body ? await call(url, { ...body, ...(token ? { pageToken: token } : {}) }) : await call(`${url}${token ? `${sep}pageToken=${encodeURIComponent(token)}` : ""}`);
      const items = j[key] ?? j.items;
      if (Array.isArray(items)) out.push(...items);
      else if (items && typeof items === "object") for (const scoped of Object.values(items)) out.push(...(scoped[key] || []));
      token = j.nextPageToken;
      if (!token) return { items: out, complete: true };
    }
    return { items: out, complete: false };
  };
  return { call, all };
}

/**
 * One VM as billed. i: a Compute API instance (REST or `gcloud ... --format=json`, same shape). diskTypes: { diskName:
 * type } from the disk list (an instance only names its disks). Returns the row `compute gcp ps` and the dashboard show.
 */
export function parseVm(i, { prices = FALLBACK_PRICES, diskTypes = {}, now = Date.now() } = {}) {
  const sch = i.scheduling || {};
  const spot = sch.provisioningModel === "SPOT" || sch.preemptible === true;
  const labels = i.labels || {};
  const machine = last(i.machineType);
  const accels = (i.guestAccelerators || []).map((a) => ({ type: last(a.acceleratorType), count: Number(a.acceleratorCount) || 1 }));
  const disks = (i.disks || []).map((d) => {
    const name = last(d.source) || d.deviceName;
    return { name, type: diskTypes[name] ?? null, sizeGb: Number(d.diskSizeGb || 0), boot: Boolean(d.boot), autoDelete: Boolean(d.autoDelete) };
  });
  const nic = i.networkInterfaces?.[0] || {};
  const ip = (i.networkInterfaces || []).flatMap((n) => n.accessConfigs || []).find((c) => c.natIP)?.natIP ?? null;
  const running = BILLING_STATES.has(i.status);
  // A disk whose type we couldn't read prices as pd-ssd (the dearest), so the total over- rather than under-counts.
  const usdH = vmUsdH({ machine, spot, accels, disks: disks.map((d) => ({ type: d.type ?? "pd-ssd", sizeGb: d.sizeGb })), externalIp: Boolean(ip), running }, prices);
  const spec = machineSpec(machine, accels);
  const lastStart = i.lastStartTimestamp || i.creationTimestamp || null;
  const maxRunS = Number(sch.maxRunDuration?.seconds || 0) || null;
  const endsAt = sch.terminationTime || (maxRunS && lastStart ? new Date(Date.parse(lastStart) + maxRunS * 1000).toISOString() : null);
  const row = {
    name: i.name,
    zone: last(i.zone),
    status: i.status,
    running,
    machine,
    provisioning: spot ? "SPOT" : "STANDARD",
    spot,
    pool: labels["compute-pool"] === "1",
    job: labels.job ?? null,
    projectTag: labels["project-tag"] ?? labels.project ?? null,
    labels,
    created: i.creationTimestamp ?? null,
    lastStart,
    maxRunS,
    endsAt,
    terminationAction: sch.instanceTerminationAction ?? null,
    vcpu: spec?.vcpu ?? null,
    ramGb: spec?.ramGb ?? null,
    gpus: spec?.gpus ?? accels.map((a) => ({ tier: accelTier(a.type), count: a.count })),
    accels,
    disks,
    diskGb: disks.reduce((s, d) => s + d.sizeGb, 0),
    externalIp: Boolean(ip),
    ip,
    internalIp: nic.networkIP ?? null,
    usdH: { compute: r4(usdH.compute), gpu: r4(usdH.gpu), disk: r4(usdH.disk), ip: r4(usdH.ip), total: r4(usdH.total) },
  };
  return { ...row, ...vmClock(row, now) };
}

/** Uptime and accrued $ for this run of a VM at `now`, stopping at its max-run-duration cap. */
export function vmClock(v, now = Date.now()) {
  if (!v.running || !v.lastStart) return { uptimeS: 0, accruedUsd: 0, pastCap: false };
  const end = v.endsAt ? Math.min(now, Date.parse(v.endsAt)) : now;
  const uptimeS = Math.max(0, (end - Date.parse(v.lastStart)) / 1000);
  return { uptimeS: Math.round(uptimeS), accruedUsd: r4((v.usdH.total * uptimeS) / 3600), pastCap: Boolean(v.endsAt && now > Date.parse(v.endsAt)) };
}

/** One persistent disk: { name, zone, type, sizeGb, status, created, users, attachedTo, usdMonth, usdH }. */
export function parseDisk(d, prices = FALLBACK_PRICES) {
  const row = { name: d.name, zone: last(d.zone || d.region), type: last(d.type), sizeGb: Number(d.sizeGb || 0), status: d.status ?? null, created: d.creationTimestamp ?? null, users: (d.users || []).map(last) };
  const usdMonth = diskUsdMonth(row, prices);
  return { ...row, attachedTo: row.users[0] ?? null, usdMonth: r4(usdMonth), usdH: r4(perH(usdMonth)) };
}

/**
 * One reserved address. A static external IP bills idleStaticH while nothing uses it; once a VM uses it, it bills as
 * that VM's external IP (counted on the VM). Internal addresses are free.
 */
export function parseAddress(a, prices = FALLBACK_PRICES) {
  const ipRates = { ...FALLBACK_PRICES.ip, ...(prices.ip || {}) };
  const external = (a.addressType || "EXTERNAL") === "EXTERNAL";
  const inUse = a.status === "IN_USE";
  return {
    name: a.name,
    region: a.region ? last(a.region) : "global",
    address: a.address ?? null,
    type: external ? "EXTERNAL" : "INTERNAL",
    status: a.status ?? null,
    inUse,
    users: (a.users || []).map(last),
    created: a.creationTimestamp ?? null,
    usdH: external && !inUse ? ipRates.idleStaticH : 0,
    note: !external ? "internal, free" : inUse ? "billed on the VM using it" : "idle static IP",
  };
}

/** One bucket with its size: { name, location, storageClass, created, sizeBytes, objects, complete, usdMonth, usdH }. */
export function parseBucket(b, { sizeBytes = 0, objects = 0, complete = true } = {}, prices = FALLBACK_PRICES) {
  const storageClass = b.storageClass || b.default_storage_class || "STANDARD";
  const locationType = String(b.locationType || b.location_type || "region").toLowerCase();
  const rates = locationType === "region" ? { ...FALLBACK_PRICES.gcsGbMonth, ...(prices.gcsGbMonth || {}) } : { ...FALLBACK_PRICES.gcsMultiRegionGbMonth, ...(prices.gcsMultiRegionGbMonth || {}) };
  const usdMonth = (sizeBytes / GIB) * (rates[storageClass] ?? rates.STANDARD);
  return {
    name: b.name,
    location: String(b.location || "").toLowerCase(),
    locationType,
    storageClass,
    created: b.timeCreated || b.creation_time || null,
    sizeBytes,
    objects,
    complete,
    usdMonth: r4(usdMonth),
    usdH: r4(perH(usdMonth)),
  };
}

/** A disk snapshot or custom image, billed by stored bytes. kind: "snapshot" | "image". */
export function parseStored(x, kind, prices = FALLBACK_PRICES) {
  const bytes = Number(kind === "snapshot" ? x.storageBytes : x.archiveSizeBytes) || 0;
  const rate = kind === "snapshot" ? (prices.snapshotGbMonth ?? FALLBACK_PRICES.snapshotGbMonth) : (prices.imageGbMonth ?? FALLBACK_PRICES.imageGbMonth);
  const usdMonth = (bytes / GIB) * rate;
  return { name: x.name, kind, sizeGb: r2(bytes / GIB), source: last(x.sourceDisk) || null, created: x.creationTimestamp ?? null, usdMonth: r4(usdMonth), usdH: r4(perH(usdMonth)) };
}

/** `gcloud storage ls -l -r gs://b/**` ends "TOTAL: N objects, B bytes (…)": { objects, sizeBytes } or null. */
export function parseStorageLsTotal(text) {
  const m = /TOTAL:\s*([\d,]+)\s+objects?,\s*([\d,]+)\s+bytes/i.exec(String(text || ""));
  return m ? { objects: Number(m[1].replace(/,/g, "")), sizeBytes: Number(m[2].replace(/,/g, "")) } : null;
}

/** Hours of `since`..`now` a resource made at `created` has existed. */
const hoursSince = (created, sinceMs, now) => Math.max(0, now - Math.max(Date.parse(created) || sinceMs, sinceMs)) / 3.6e6;

/** gcp-down rows' egress since the recorded credit (egress has no audit trail; `compute gcp record` is its only source). */
export function egressSince(rows, since) {
  const t0 = Date.parse(since);
  return (rows || []).filter((r) => r.kind === "gcp-down" && Date.parse(r.t) >= t0).reduce((s, r) => s + (Number(r.egressUsd) || 0), 0);
}

function readUsageRows(file = usageFileDefault()) {
  try {
    return readFileSync(file, "utf8").split(/\r?\n/).filter(Boolean).map((l) => {
      try {
        return JSON.parse(l);
      } catch {
        return null;
      }
    }).filter(Boolean);
  } catch {
    return [];
  }
}

/**
 * One project's rows, spend and burn (pure). r: that project's raw lists; every row is tagged with `project`. VMs, disks
 * and audit entries are matched by name inside the project only, so two projects may reuse a name.
 */
function projectParts(r, { project, since, now, prices }) {
  const sinceMs = Date.parse(since);
  const tag = (x) => ({ ...x, project });
  const disks = (r.disks || []).map((d) => tag(parseDisk(d, prices)));
  const diskTypes = Object.fromEntries(disks.map((d) => [d.name, d.type]));
  const vms = (r.instances || []).map((i) => tag(parseVm(i, { prices, diskTypes, now })));
  const addresses = (r.addresses || []).map((a) => tag(parseAddress(a, prices)));
  const buckets = (r.buckets || []).map(({ bucket, size }) => tag(parseBucket(bucket, size, prices)));
  const snapshots = (r.snapshots || []).map((x) => tag(parseStored(x, "snapshot", prices)));
  const images = (r.images || []).map((x) => tag(parseStored(x, "image", prices)));
  const billingVms = new Set(vms.filter((v) => v.running).map((v) => v.name));
  // A disk is on a running VM's bill; any other disk (loose, or on a stopped VM) bills on its own.
  for (const d of disks) d.billedOn = d.users.some((u) => billingVms.has(u)) ? "vm" : "self";
  const spend = spendFromAudit(r.audit || [], vms, { since, now, prices });
  const looseDisks = disks.filter((d) => d.billedOn === "self");
  const idleIps = addresses.filter((a) => a.usdH > 0);
  const stored = [...buckets, ...snapshots, ...images];
  return {
    vms, disks, addresses, buckets, snapshots, images,
    spendVms: spend.vms.map((v) => ({ ...v, project, hours: r4(v.hours), usd: r4(v.usd) })),
    spend: {
      vms: spend.usd,
      disks: looseDisks.reduce((s, d) => s + d.usdH * hoursSince(d.created, sinceMs, now), 0),
      ips: idleIps.reduce((s, a) => s + a.usdH * hoursSince(a.created, sinceMs, now), 0),
      storage: stored.reduce((s, x) => s + x.usdH * hoursSince(x.created, sinceMs, now), 0),
    },
    burn: {
      vms: vms.filter((v) => v.running).reduce((s, v) => s + v.usdH.total, 0),
      disks: looseDisks.reduce((s, d) => s + d.usdH, 0),
      ips: idleIps.reduce((s, a) => s + a.usdH, 0),
      storage: stored.reduce((s, x) => s + x.usdH, 0),
    },
  };
}

/**
 * Turn raw API lists into the inventory (pure; exported for tests). raw: { instances, disks, addresses, buckets:
 * [{ bucket, size }], snapshots, images, billing, quotas, audit, rows } for cfg.project, plus watched: [{ project,
 * instances, disks, addresses, buckets, snapshots, images, audit }] for older projects on the same credit and skipped:
 * [{ project, why }] for watched projects that could not be read. Spend since cfg.creditAsOf, over every project =
 * audit-log VM spend (each VM at its live or as-created rate, its disks and IP included) + disks nobody running uses +
 * idle static IPs + stored bytes + recorded egress. Burn = what all of that bills per hour now.
 */
export function buildInventory(raw, { cfg, prices = FALLBACK_PRICES, now = Date.now(), probeMs = 0, errors = [] }) {
  const since = cfg.creditAsOf;
  const parts = [{ ...raw, project: cfg.project }, ...(raw.watched || [])].map((r) => projectParts(r, { project: r.project, since, now, prices }));
  const all = (k) => parts.flatMap((p) => p[k]);
  const sum = (k, f) => r4(parts.reduce((s, p) => s + p[k][f], 0));
  // Running first, then the pool's own project before older ones, then by name.
  const vms = all("vms").sort((a, b) => Number(b.running) - Number(a.running) || Number(b.project === cfg.project) - Number(a.project === cfg.project) || a.name.localeCompare(b.name));
  const [disks, addresses, buckets, snapshots, images] = ["disks", "addresses", "buckets", "snapshots", "images"].map(all);
  const spendParts = { vms: sum("spend", "vms"), disks: sum("spend", "disks"), ips: sum("spend", "ips"), storage: sum("spend", "storage"), egress: r4(egressSince(raw.rows, since)) };
  const burnParts = { vms: sum("burn", "vms"), disks: sum("burn", "disks"), ips: sum("burn", "ips"), storage: sum("burn", "storage") };
  const spentAtProbeUsd = Object.values(spendParts).reduce((s, n) => s + n, 0);
  const b = raw.billing || {};
  const q = (m) => (raw.quotas || []).find((x) => x.metric === m);
  const inv = {
    version: 2,
    available: true,
    project: cfg.project,
    watchedProjects: (raw.watched || []).map((w) => w.project),
    skippedProjects: raw.skipped || [],
    probedAt: new Date(now).toISOString(),
    probeMs: Math.round(probeMs),
    billingEnabled: Boolean(b.billingEnabled),
    billingAccount: b.billingAccountName ?? null,
    onCreditAccount: cfg.billingAccount ? b.billingAccountName === cfg.billingAccount : Boolean(b.billingEnabled),
    creditUsd: cfg.creditUsd,
    creditAsOf: cfg.creditAsOf,
    creditRecorded: Boolean(cfg.recorded),
    officialCredits: raw.officialCredits ?? null,
    creditMaxAgeMs: gcpCreditMaxAgeMs(cfg),
    floorUsd: cfg.floorUsd,
    maxHours: cfg.maxHours,
    spentAtProbeUsd: r4(spentAtProbeUsd),
    spendParts,
    burnParts,
    vms,
    disks,
    addresses,
    buckets,
    snapshots,
    images,
    spendVms: all("spendVms"),
    gpuQuota: q("GPUS_ALL_REGIONS") ? { used: q("GPUS_ALL_REGIONS").usage, limit: q("GPUS_ALL_REGIONS").limit } : null,
    cpuQuota: q("CPUS_ALL_REGIONS") ? { used: q("CPUS_ALL_REGIONS").usage, limit: q("CPUS_ALL_REGIONS").limit } : null,
    prices,
    errors,
  };
  return liveGcpStatus(inv, now);
}

/**
 * The cached inventory rolled forward to `now` with no network: each running VM's uptime and accrued $ (stopping at
 * its max-run cap), what the project has burnt since the probe, credit left, and hours until the floor at this burn.
 */
export function liveGcpStatus(inv, now = Date.now()) {
  if (!inv?.available) return inv;
  const t0 = Date.parse(inv.probedAt);
  const vms = (inv.vms || []).map((v) => ({ ...v, ...vmClock(v, now) }));
  // VMs bill until now or their cap; everything else bills straight through.
  const vmBurnt = vms.filter((v) => v.running).reduce((s, v) => s + (v.usdH.total * Math.max(0, Math.min(now, v.endsAt ? Date.parse(v.endsAt) : now) - t0)) / 3.6e6, 0);
  const otherH = (inv.burnParts?.disks ?? 0) + (inv.burnParts?.ips ?? 0) + (inv.burnParts?.storage ?? 0);
  const spentUsd = inv.spentAtProbeUsd + vmBurnt + (otherH * Math.max(0, now - t0)) / 3.6e6;
  const burnUsdH = vms.filter((v) => v.running && !v.pastCap).reduce((s, v) => s + v.usdH.total, 0) + otherH;
  // Official credit balance comes from the customize hub (/api/usage/gcp-credits), never extrapolated from a stale manual read.
  let officialCredits = inv.officialCredits ?? null;
  if (officialCredits && officialCredits.asOf) {
    const asOfMs = Date.parse(officialCredits.asOf);
    if (Number.isFinite(asOfMs)) {
      const ageMs = Math.max(0, now - asOfMs);
      const maxAgeMs = inv.creditMaxAgeMs || gcpCreditMaxAgeMs();
      const stale = officialCredits.status === "stale" || Boolean(officialCredits.stale) || ageMs > maxAgeMs;
      officialCredits = {
        ...officialCredits,
        ageMs,
        stale,
        status: officialCredits.status === "unknown" ? "unknown" : stale ? "stale" : "ok",
        remainingUsd: stale || officialCredits.status === "unknown" ? null : officialCredits.remainingUsd,
      };
    }
  }
  const hasOfficial = officialCredits?.status === "ok" && typeof officialCredits.remainingUsd === "number";
  const remainingUsd = officialCredits ? (hasOfficial ? officialCredits.remainingUsd : null) : (inv.creditUsd - spentUsd);
  const usableUsd = remainingUsd != null ? Math.max(0, remainingUsd - (inv.floorUsd ?? 0)) : 0;
  return {
    ...inv,
    officialCredits,
    vms,
    now: new Date(now).toISOString(),
    ageS: Math.max(0, Math.round((now - t0) / 1000)),
    spentUsd: r4(spentUsd),
    remainingUsd: remainingUsd != null ? r2(remainingUsd) : null,
    usableUsd: r2(usableUsd),
    burnUsdH: r4(burnUsdH),
    hoursToFloor: remainingUsd != null && burnUsdH > 0 ? Math.round((usableUsd / burnUsdH) * 10) / 10 : null,
  };
}

/** Bucket size from the JSON API's object list: { sizeBytes, objects, complete } (stops after maxPages x 1000 objects). */
async function bucketSize(api, name, maxPages = 20) {
  const { items, complete } = await api.all(`https://storage.googleapis.com/storage/v1/b/${encodeURIComponent(name)}/o?fields=items(size),nextPageToken&maxResults=1000`, "items", { maxPages });
  return { sizeBytes: items.reduce((s, o) => s + Number(o.size || 0), 0), objects: items.length, complete };
}

/**
 * Every list one project has (read-only). The VM list must load (it throws otherwise); any other list that fails is
 * reported in errors[] (prefixed with `label`) and counted as empty.
 */
async function readProject(api, project, { since, errors, label = "" }) {
  const C = `https://compute.googleapis.com/compute/v1/projects/${project}`;
  const soft = (what, p, fallback) => p.catch((e) => (errors.push(`${label}${what}: ${e.message}`), fallback));
  const auditFilter = `protoPayload.methodName:"compute.instances." AND timestamp>="${since}"`;
  const [instances, disks, addresses, globalAddresses, bucketList, snapshots, images, audit] = await Promise.all([
    api.all(`${C}/aggregated/instances?returnPartialSuccess=true`, "instances"),
    soft("disks", api.all(`${C}/aggregated/disks?returnPartialSuccess=true`, "disks"), { items: [] }),
    soft("addresses", api.all(`${C}/aggregated/addresses?returnPartialSuccess=true`, "addresses"), { items: [] }),
    soft("global addresses", api.all(`${C}/global/addresses`, "items"), { items: [] }),
    soft("buckets", api.all(`https://storage.googleapis.com/storage/v1/b?project=${project}&fields=items(name,location,locationType,storageClass,timeCreated),nextPageToken`, "items"), { items: [] }),
    soft("snapshots", api.all(`${C}/global/snapshots`, "items"), { items: [] }),
    soft("images", api.all(`${C}/global/images`, "items"), { items: [] }),
    soft("audit log", api.all("https://logging.googleapis.com/v2/entries:list", "entries", { body: { resourceNames: [`projects/${project}`], filter: auditFilter, orderBy: "timestamp asc", pageSize: 1000 } }), { items: [] }),
  ]);
  const buckets = await Promise.all(bucketList.items.map(async (bucket) => ({ bucket, size: await soft(`bucket ${bucket.name}`, bucketSize(api, bucket.name), { sizeBytes: 0, objects: 0, complete: false }) })));
  if (!instances.complete) errors.push(`${label}instances: more than 50 pages, list cut short`);
  return { project, instances: instances.items, disks: disks.items, addresses: [...addresses.items, ...globalAddresses.items], buckets, snapshots: snapshots.items, images: images.items, audit: audit.items };
}

/**
 * The full live inventory (read-only: GETs plus one audit-log query per project) of cfg.project and every project in
 * cfg.watchProjects. Returns buildInventory()'s shape, or { available: false, error } when gcloud or cfg.project's VM
 * list is unreachable. A watched project whose VM list fails (deleted, 403, 404) is skipped and named in skippedProjects;
 * other lists that fail land in errors[].
 */
export async function gcpInventory({ run = gcloudRun, gc = findGcloud(), fetchImpl = fetch, cfg = loadGcpConfig(), prices = loadPrices(), rows, now, signal, officialCredits, fetchOfficial = fetchOfficialGcpCredits } = {}) {
  if (!cfg.project) return { available: false, error: "GCP project not configured (run `compute init --gcp-project <id>`)" };
  if (!gc && run === gcloudRun) return { available: false, error: "gcloud not installed on this machine" };
  const t0 = performance.now();
  try {
    const api = await gcpApi({ run, fetchImpl, project: cfg.project, signal });
    const C = `https://compute.googleapis.com/compute/v1/projects/${cfg.project}`;
    const errors = [];
    const soft = (what, p, fallback) => p.catch((e) => (errors.push(`${what}: ${e.message}`), fallback));
    const watch = [...new Set(cfg.watchProjects || [])].filter((p) => p && p !== cfg.project);
    const officialP = officialCredits !== undefined ? Promise.resolve(officialCredits) : fetchOfficial({ cfg, fetchImpl, now: now ?? Date.now(), signal });
    const [main, billing, project, official, ...watched] = await Promise.all([
      readProject(api, cfg.project, { since: cfg.creditAsOf, errors }),
      soft("billing", api.call(`https://cloudbilling.googleapis.com/v1/projects/${cfg.project}/billingInfo`), {}),
      soft("quotas", api.call(`${C}?fields=quotas`), {}),
      officialP,
      // A watched project's other errors only count once its VM list loaded; a deleted one is one skip, not ten errors.
      ...watch.map(async (p) => {
        const own = [];
        try {
          const r = await readProject(api, p, { since: cfg.creditAsOf, errors: own, label: `${p} ` });
          errors.push(...own);
          return r;
        } catch (e) {
          return { project: p, skipped: String(e.message).slice(0, 160) };
        }
      }),
    ]);
    return buildInventory(
      {
        ...main,
        billing,
        quotas: project.quotas,
        officialCredits: official,
        watched: watched.filter((w) => !w.skipped),
        skipped: watched.filter((w) => w.skipped).map((w) => ({ project: w.project, why: w.skipped })),
        rows: rows ?? readUsageRows(),
      },
      { cfg, prices, now: now ?? Date.now(), probeMs: performance.now() - t0, errors },
    );
  } catch (e) {
    return { available: false, project: cfg.project, error: String(e.message).slice(0, 200) };
  }
}

export function readGcpStatus(file = gcpStatusFile()) {
  try {
    const s = JSON.parse(readFileSync(file, "utf8"));
    return s?.version === 2 ? s : null;
  } catch {
    return null;
  }
}

export function writeGcpStatus(inv, file = gcpStatusFile()) {
  mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(inv, null, 2)}\n`);
  renameSync(tmp, file);
}

/** Probe live and cache the result (only a successful probe replaces the cache). */
export async function probeGcpLive(opts = {}) {
  const inv = await gcpInventory(opts);
  if (inv.available) writeGcpStatus(inv, opts.file);
  return inv;
}

/** The cached inventory rolled forward to now, or { available: false } when there is none yet. */
export function cachedGcpStatus({ file = gcpStatusFile(), now = Date.now() } = {}) {
  const s = readGcpStatus(file);
  if (!s) return { available: false, error: "not probed yet (run `compute gcp sync`)" };
  return { ...liveGcpStatus(s, now), cached: true };
}

/** Back-compat for callers of the old probe: the live inventory, cached. */
export const probeGcp = (opts) => probeGcpLive(opts);

// ---------------------------------------------------------------------------------------------------------------------
// `compute gcp record`: deploy scripts that make or delete VMs outside the pool (ARK's gcp-node) report each one here.

/** The usage row for a VM coming up. a: { name, zone, machine, diskGb, diskType, spot, gpu: "L4:1", projectTag }. */
export function gcpUpRow(a, { prices = FALLBACK_PRICES, now = Date.now(), host = os.hostname() } = {}) {
  const accels = gpuAccels(a.gpu);
  const usdH = vmUsdH({ machine: a.machine, spot: a.spot !== false, accels, disks: [{ type: a.diskType || "pd-balanced", sizeGb: Number(a.diskGb) || 10 }], externalIp: a.externalIp !== false }, prices);
  const t = new Date(now).toISOString();
  return {
    t,
    kind: "gcp-up",
    id: `gcp-${a.name}-${now}`,
    place: `gcp:${a.name}`,
    tier: "gcp",
    need: accels.length ? "gpu" : "cpu",
    zone: a.zone,
    machine: a.machine,
    spot: a.spot !== false,
    diskGb: Number(a.diskGb) || 10,
    diskType: a.diskType || "pd-balanced",
    gpu: a.gpu || null,
    usdH: r4(usdH.total),
    projectTag: a.projectTag || null,
    host,
    cmd: `gcp up ${a.name}`,
  };
}

/** "L4", "L4:2" or "nvidia-l4:1" into [{ type, count }]. */
function gpuAccels(gpu) {
  if (!gpu) return [];
  const [type, n] = String(gpu).split(":");
  return [{ type, count: Number(n) || 1 }];
}

/**
 * The usage row for a VM going down: billed from its last up row (else the cached VM's last start), at the up row's
 * rate (else the cached VM's), plus egress. rows: the usage ledger; status: the cached inventory (may be null).
 */
export function gcpDownRow(a, { rows = [], status = null, prices = FALLBACK_PRICES, now = Date.now(), host = os.hostname() } = {}) {
  const up = [...rows].reverse().find((r) => r.kind === "gcp-up" && r.place === `gcp:${a.name}`);
  const cached = status?.vms?.find((v) => v.name === a.name);
  const startedAt = up?.t ?? cached?.lastStart ?? null;
  const ms = startedAt ? Math.max(0, now - Date.parse(startedAt)) : 0;
  const usdH = a.machine ? gcpUpRow(a, { prices, now }).usdH : (up?.usdH ?? cached?.usdH?.total ?? 0);
  const egressGb = Number(a.egressGb) || 0;
  const egressUsd = egressGb * (prices.egressGb ?? FALLBACK_PRICES.egressGb);
  const computeUsd = (usdH * ms) / 3.6e6;
  return {
    t: new Date(now).toISOString(),
    kind: "gcp-down",
    id: `gcp-${a.name}-${now}`,
    place: `gcp:${a.name}`,
    tier: "gcp",
    need: (a.gpu ?? up?.gpu ?? cached?.gpus?.length) ? "gpu" : "cpu",
    code: 0,
    ms,
    billedMs: ms,
    usd: r4(computeUsd + egressUsd),
    cu: 0,
    zone: a.zone ?? up?.zone ?? cached?.zone ?? null,
    machine: a.machine ?? up?.machine ?? cached?.machine ?? null,
    spot: a.machine ? a.spot !== false : (up?.spot ?? cached?.spot ?? true),
    usdH: r4(usdH),
    egressGb,
    egressUsd: r4(egressUsd),
    startedAt,
    projectTag: a.projectTag ?? up?.projectTag ?? cached?.projectTag ?? null,
    host,
    cmd: `gcp ${a.name}`,
  };
}

/**
 * Apply an up/down row to the cached inventory when a live probe isn't possible: roll the cache forward to the event,
 * then add or remove the VM (and the boot disk that dies with it). Returns the new status.
 */
export function applyGcpEvent(status, row, prices = FALLBACK_PRICES) {
  const now = Date.parse(row.t);
  const cur = liveGcpStatus(status, now);
  let vms = cur.vms.filter((v) => v.name !== row.place.slice(4));
  let disks = cur.disks || [];
  const name = row.place.slice(4);
  if (row.kind === "gcp-up") {
    const machineType = `zones/${row.zone}/machineTypes/${row.machine}`;
    const vm = parseVm(
      {
        name,
        zone: `zones/${row.zone}`,
        status: "RUNNING",
        machineType,
        creationTimestamp: row.t,
        lastStartTimestamp: row.t,
        scheduling: { provisioningModel: row.spot ? "SPOT" : "STANDARD" },
        labels: row.projectTag ? { "project-tag": row.projectTag } : {},
        guestAccelerators: gpuAccels(row.gpu).map((g) => ({ acceleratorType: g.type, acceleratorCount: g.count })),
        disks: [{ source: name, diskSizeGb: String(row.diskGb), boot: true, autoDelete: true }],
        networkInterfaces: [{ accessConfigs: [{ natIP: "recorded" }] }],
      },
      { prices, diskTypes: { [name]: row.diskType }, now },
    );
    vms = [vm, ...vms];
    disks = [...disks.filter((d) => d.name !== name), { ...parseDisk({ name, zone: row.zone, type: row.diskType, sizeGb: String(row.diskGb), creationTimestamp: row.t, users: [name], status: "READY" }, prices), billedOn: "vm" }];
  } else {
    const gone = (status.vms || []).find((v) => v.name === name);
    const dies = new Set((gone?.disks || []).filter((d) => d.autoDelete).map((d) => d.name));
    disks = disks.filter((d) => !dies.has(d.name));
  }
  const spentUsd = cur.spentUsd + (row.kind === "gcp-down" ? Number(row.egressUsd) || 0 : 0);
  const next = { ...cur, probedAt: row.t, spentAtProbeUsd: spentUsd, vms, disks, recordedEvent: { kind: row.kind, name, t: row.t } };
  return liveGcpStatus(next, now);
}

/**
 * What `compute gcp record` posts to the hub (`POST /api/pool/snapshot`): the gcp place with the live inventory
 * (gcpLive), the credit as an expiring balance, and a finished job for a VM that went down so the daily chart counts it.
 */
export function gcpHubPayload(inv, downRow = null) {
  const live = {
    probedAt: inv.probedAt,
    // spentUsd, remainingUsd and each VM's accruedUsd are rolled to this moment; the hub rolls on from here.
    asOf: inv.now ?? inv.probedAt,
    project: inv.project,
    creditUsd: inv.creditUsd,
    creditAsOf: inv.creditAsOf,
    floorUsd: inv.floorUsd,
    spentAtProbeUsd: inv.spentAtProbeUsd,
    spentUsd: inv.spentUsd,
    remainingUsd: inv.remainingUsd,
    burnUsdH: inv.burnUsdH,
    burnParts: inv.burnParts,
    spendParts: inv.spendParts,
    onCreditAccount: inv.onCreditAccount,
    watchedProjects: inv.watchedProjects ?? [],
    // Each row names its GCP project; the dashboard tags rows outside `project`.
    vms: (inv.vms || []).map((v) => ({
      name: v.name, project: v.project ?? inv.project, zone: v.zone, status: v.status, running: v.running, machine: v.machine, spot: v.spot, pool: v.pool,
      projectTag: v.projectTag, gpus: v.gpus, diskGb: v.diskGb, lastStart: v.lastStart, endsAt: v.endsAt, usdH: v.usdH.total, accruedUsd: v.accruedUsd,
      // Uptime as of asOf, so a frame the hub has not rolled forward yet still shows the real uptime, not 0.
      uptimeS: v.uptimeS, pastCap: v.pastCap,
    })),
    disks: (inv.disks || []).map((d) => ({ name: d.name, project: d.project ?? inv.project, zone: d.zone, type: d.type, sizeGb: d.sizeGb, attachedTo: d.attachedTo, billedOn: d.billedOn, usdMonth: d.usdMonth })),
    addresses: (inv.addresses || []).map((a) => ({ name: a.name, project: a.project ?? inv.project, region: a.region, address: a.address, inUse: a.inUse, usdH: a.usdH, note: a.note })),
    buckets: (inv.buckets || []).map((b) => ({ name: b.name, project: b.project ?? inv.project, location: b.location, storageClass: b.storageClass, sizeBytes: b.sizeBytes, objects: b.objects, usdMonth: b.usdMonth })),
    snapshots: (inv.snapshots || []).length,
    images: (inv.images || []).length,
  };
  const body = {
    updatedAt: inv.now ?? inv.probedAt,
    places: [{ id: "gcp", gcpLive: live }],
    expiring: [{ id: "gcp", remaining: inv.remainingUsd, floor: inv.floorUsd }],
  };
  if (downRow)
    body.jobs = [{ id: downRow.id, ts: downRow.startedAt ?? downRow.t, cmd: downRow.cmd, place: downRow.place, placeClass: "gcp", repo: downRow.projectTag || "gcp", wallMs: downRow.ms, billedMs: downRow.billedMs, usd: downRow.usd, exitCode: 0 }];
  return body;
}

// ---------------------------------------------------------------------------------------------------------------------
// Text for `compute gcp ps`, `compute status` and `compute cost`.

/** "8:28 PM" today, else "Dec 7, 10:54 PM", local time. */
export function localTime(iso, now = Date.now()) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "?";
  const day = (x) => x.toLocaleDateString("en-US");
  const time = d.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" });
  return day(d) === day(new Date(now)) ? time : `${d.toLocaleDateString("en-US", { month: "short", day: "numeric" })}, ${time}`;
}
const dur = (s) => (s >= 3600 ? `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m` : `${Math.floor(s / 60)}m`);
const money = (n) => `$${n < 0.1 && n > 0 ? n.toFixed(3) : n.toFixed(2)}`;
const gb = (bytes) => (bytes >= GIB ? `${(bytes / GIB).toFixed(1)} GB` : `${(bytes / 2 ** 20).toFixed(1)} MB`);

/** Every rented thing with $/h and accrued $, then spend; inv from gcpInventory() or cachedGcpStatus(). */
export function gcpInventoryLines(inv, { now = Date.now() } = {}) {
  if (!inv) return ["GCP: not probed"];
  if (!inv.available) return [`GCP: ${inv.error || "unavailable"}`];
  const L = [];
  const gpuQuotaText = inv.gpuQuota ? ` | GPU quota ${inv.gpuQuota.used}/${inv.gpuQuota.limit}${inv.gpuQuota.limit === 0 ? " (0 GPUs approved)" : ""}` : "";
  const off = inv.officialCredits;
  const creditPart = off
    ? (off.status === "ok" && typeof off.remainingUsd === "number"
        ? `${money(off.remainingUsd)} credit left (${formatCreditAge(off.ageMs)}; ${money(inv.usableUsd)} above the $${inv.floorUsd} floor)`
        : `credit unknown (${off.status === "stale" ? `stale, ${formatCreditAge(off.ageMs)}` : (off.reason || "hub unavailable")}; starts refused)`)
    : `${money(inv.remainingUsd)} of ${money(inv.creditUsd)} credit left (${money(inv.usableUsd)} above the $${inv.floorUsd} floor)`;
  L.push(
    `GCP ${inv.project}: ${creditPart}${gpuQuotaText} | burning ${money(inv.burnUsdH)}/h${inv.hoursToFloor != null ? ` (~${inv.hoursToFloor} h to the floor)` : ""}${inv.onCreditAccount ? "" : " | NOT on the free-credit billing account"}`,
  );
  if (inv.cached) L.push(`  from the ${localTime(inv.probedAt, now)} read (${dur(inv.ageS)} old; uptime and $ rolled forward)`);
  if (inv.watchedProjects?.length) L.push(`  also reading ${inv.watchedProjects.join(", ")} (older project${inv.watchedProjects.length > 1 ? "s" : ""}, read-only; spend counts against the same credit)`);
  for (const s of inv.skippedProjects || []) L.push(`  skipped ${s.project}: ${s.why} (gone? drop it from watchProjects in ~/.compute-fleet/gcp.json)`);
  // Rows from a watched project carry its name; rows in the pool's own project don't.
  const other = (x) => (x.project && x.project !== inv.project ? x.project : null);
  const suffix = (x) => (other(x) ? `  [${other(x)}]` : "");
  const vms = inv.vms || [];
  if (!vms.length) L.push("  VMs: none");
  for (const v of vms) {
    const gpu = (v.gpus || []).map((g) => `${g.count}x${g.tier}`).join("+");
    const tag = [other(v), v.pool ? `pool job ${v.job}` : null, v.projectTag].filter(Boolean).join(", ");
    const life = v.running ? `up ${dur(v.uptimeS)} since ${localTime(v.lastStart, now)}${v.endsAt ? `, ${v.pastCap ? "past its cap at" : "deletes itself at"} ${localTime(v.endsAt, now)}` : ", no time cap"}` : `created ${localTime(v.created, now)}`;
    L.push(`  VM ${v.name}  ${v.machine}${gpu ? ` + ${gpu}` : ""} ${v.spot ? "Spot" : "On-Demand"}  ${v.zone}  ${v.status}  ${life}  ${money(v.usdH.total)}/h  ${money(v.accruedUsd)} so far${tag ? `  [${tag}]` : ""}`);
  }
  const disks = inv.disks || [];
  for (const d of disks) L.push(`  disk ${d.name}  ${d.type} ${d.sizeGb} GB  ${d.attachedTo ? `on ${d.attachedTo}` : "unattached"}  $${d.usdMonth.toFixed(2)}/mo (${money(d.usdH)}/h${d.billedOn === "vm" ? ", in the VM's rate" : ""})${suffix(d)}`);
  const addrs = inv.addresses || [];
  for (const a of addrs) L.push(`  IP ${a.name}  ${a.address ?? "?"}  ${a.region}  ${a.note}${a.usdH ? `  ${money(a.usdH)}/h` : ""}${suffix(a)}`);
  for (const b of inv.buckets || []) L.push(`  bucket gs://${b.name}  ${b.location} ${b.storageClass}  ${gb(b.sizeBytes)}, ${b.objects}${b.complete ? "" : "+"} objects  $${b.usdMonth.toFixed(2)}/mo${suffix(b)}`);
  for (const x of [...(inv.snapshots || []), ...(inv.images || [])]) L.push(`  ${x.kind} ${x.name}  ${x.sizeGb} GB  $${x.usdMonth.toFixed(2)}/mo${suffix(x)}`);
  const none = [!disks.length && "disks", !addrs.length && "static IPs", !(inv.buckets || []).length && "buckets", !(inv.snapshots || []).length && !(inv.images || []).length && "snapshots or images"].filter(Boolean);
  if (none.length) L.push(`  no ${none.join(", no ")}`);
  const p = inv.spendParts || {};
  L.push(`  spent ${money(inv.spentUsd)} since ${localTime(inv.creditAsOf, now)} (VMs ${money(p.vms ?? 0)}, loose disks ${money(p.disks ?? 0)}, idle IPs ${money(p.ips ?? 0)}, storage ${money(p.storage ?? 0)}, egress ${money(p.egress ?? 0)}, plus ${money(Math.max(0, inv.spentUsd - inv.spentAtProbeUsd))} since the read)`);
  for (const e of inv.errors || []) L.push(`  could not read ${e}`);
  return L;
}
