// The door runner on GCP: one Spot VM that STOPS (never deletes) when Google preempts it, on a reserved static IP so the
// PC's ssh alias never changes, and that this PC's compute daemon starts again (keepDoorVmUp, the "door vm" timer).
// It is not a pool VM: no compute-pool label, so sweepOrphans and the warm reaper never touch it, and no max-run
// duration. Spend still counts against the free credit through the audit log like every VM in the project.
//
// Config: gcp.json `doorRunner` { name, zone, machine, diskGb, address, user, sshAlias, snapshot } (DOOR_VM_DEFAULTS fill
// the rest).
//   compute gcp door up       reserve the IP, create the VM (from the warm snapshot when there is one; idempotent), start
//                             it when stopped, print the ssh block
//   compute gcp door down     stop it, keep its disk as the warm snapshot, delete the VM, disk and IP: idle costs only
//                             the snapshot (~24 GB, ~$0.04/day)
//   compute gcp door status   its state, IP and $/day
// It stands by while the old runner is still paid for (retired-hosts.mjs fails a running one before the exit window).
// Measured 2026-12-21: c3d-standard-8 Spot $2.09/day + 150 GB pd-balanced $0.49 + the IP on a Spot VM $0.06 = ~$2.64/day
// (the old runner's ~/door alone was ~45 GB: clones, slots and build caches). 150 GB, not 100: after the cutover it also
// holds OpenARK's test host (~41 GB of /srv/ark, cutover-roles.mjs), and a door runner keeps 40 GB free.
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { checkGcpStartGuards, cpuImageArgs, GCP_EXECUTION_DISABLED, GCP_EXECUTION_DISABLED_REASON, gcloudRun, hourlyUsd, listVms, loadGcpConfig, loadPrices, specOfMachine } from "./gcp.mjs";
import { fetchOfficialGcpCredits } from "./gcp-credits.mjs";

export const DOOR_VM_DEFAULTS = {
  name: "door-runner",
  zone: "us-central1-a",
  machine: "c3d-standard-8",
  diskGb: 150,
  address: "door-runner-ip",
  user: "ubuntu", // the old runner's login: a copied runner home keeps every absolute path in its build caches valid
  sshAlias: "gcp-door",
  key: "~/.ssh/gcp_door",
  snapshot: "door-runner-warm",
};
/** States from which `instances start` brings a VM back (a preempted Spot VM with action STOP reads TERMINATED). */
export const DOOR_VM_STOPPED = new Set(["TERMINATED", "STOPPED", "SUSPENDED"]);

export const doorVmConfig = (cfg = loadGcpConfig()) => (cfg.doorRunner ? { ...DOOR_VM_DEFAULTS, ...cfg.doorRunner } : null);
const region = (zone) => zone.replace(/-[a-z]$/, "");
const home = (p) => p.replace(/^~(?=\/|$)/, os.homedir());

/** $/day of the door VM while it runs: Spot machine + disk + the in-use IP on a Spot VM. */
export function doorVmUsdDay(d, prices = loadPrices()) {
  const spec = specOfMachine(d.machine);
  const vmH = spec ? hourlyUsd(spec, { ...prices, diskGbH: 0 }, 0) : NaN;
  const diskH = (d.diskGb * (prices.diskGbMonth?.["pd-balanced"] ?? 0.1)) / 730;
  const ipH = prices.ip?.spotVmH ?? 0.0025;
  return (vmH + diskH + ipH) * 24;
}

/** gcloud argv that creates the door VM (Spot, STOP on preemption, the reserved IP, the warm snapshot or the golden image). */
export function createArgs(d, cfg, { ip, keysFile, fromSnapshot = false }) {
  return [
    "compute", "instances", "create", d.name, `--project=${cfg.project}`, `--zone=${d.zone}`, `--machine-type=${d.machine}`,
    "--provisioning-model=SPOT", "--instance-termination-action=STOP", "--maintenance-policy=TERMINATE",
    `--boot-disk-size=${d.diskGb}GB`, "--boot-disk-type=pd-balanced", "--no-boot-disk-auto-delete",
    ...(fromSnapshot ? [`--source-snapshot=${d.snapshot}`] : cpuImageArgs(cfg)),
    `--address=${ip}`, "--labels=door-runner=1",
    `--metadata-from-file=ssh-keys=${keysFile}`, "--format=json",
  ];
}

/** { status, ip } of the door VM, or { status: "MISSING" }. */
export async function doorVmState({ d, cfg, run = gcloudRun }) {
  const r = await run(["compute", "instances", "describe", d.name, `--zone=${d.zone}`, `--project=${cfg.project}`, "--format=json(status,networkInterfaces[0].accessConfigs[0].natIP,lastStartTimestamp,lastStopTimestamp)"]);
  if (!r.ok) return /not found|was not found/i.test(r.err) ? { status: "MISSING" } : { status: "UNKNOWN", error: r.err.split(/\r?\n/).pop() };
  const j = JSON.parse(r.out);
  return { status: j.status, ip: j.networkInterfaces?.[0]?.accessConfigs?.[0]?.natIP ?? null, lastStart: j.lastStartTimestamp, lastStop: j.lastStopTimestamp };
}

/** Reserve (or read) the static IP; then create the VM if missing, or start it if stopped. Idempotent. Refuses past credit/daily-cap guards. */
export async function doorVmUp({ cfg = loadGcpConfig(), run = gcloudRun, log = console.log, officialCredits, fetchOfficial = fetchOfficialGcpCredits, prices = loadPrices(), now = Date.now() } = {}) {
  const d = doorVmConfig(cfg);
  if (!d) throw new Error("gcp.json has no doorRunner (set { \"doorRunner\": {} } for the defaults)");
  if (GCP_EXECUTION_DISABLED) throw new Error(`refused to start ${d.name}: ${GCP_EXECUTION_DISABLED_REASON}`);
  const official = officialCredits !== undefined ? officialCredits : await fetchOfficial({ cfg, now });
  const vms = await listVms({ run, project: cfg.project }).catch(() => []);
  const alreadyRunning = vms.some((v) => v.name === d.name && v.status === "RUNNING");
  const usdDay = doorVmUsdDay(d, prices);
  const verdict = checkGcpStartGuards({
    cfg,
    official,
    vms,
    proposedStandingUsdDay: alreadyRunning ? 0 : usdDay,
    worstUsd: usdDay / 24,
    now,
  });
  if (!verdict.ok) {
    throw new Error(`refused to start ${d.name}: ${verdict.reason}`);
  }
  const addr = ["compute", "addresses", "describe", d.address, `--region=${region(d.zone)}`, `--project=${cfg.project}`, "--format=value(address)"];
  let a = await run(addr);
  if (!a.ok) {
    const c = await run(["compute", "addresses", "create", d.address, `--region=${region(d.zone)}`, `--project=${cfg.project}`]);
    if (!c.ok) throw new Error(`reserve ${d.address}: ${c.err.split(/\r?\n/).pop()}`);
    a = await run(addr);
  }
  const ip = a.out.trim();
  let s = await doorVmState({ d, cfg, run });
  if (s.status === "MISSING") {
    const pub = readFileSync(home(d.key) + ".pub", "utf8").trim();
    const keysFile = path.join(os.tmpdir(), `door-vm-keys-${process.pid}`);
    writeFileSync(keysFile, `${d.user}:${pub}\n`);
    const fromSnapshot = Boolean(d.snapshot) && (await run(["compute", "snapshots", "describe", d.snapshot, `--project=${cfg.project}`, "--format=value(status)"])).out.trim() === "READY";
    const c = await run(createArgs(d, cfg, { ip, keysFile, fromSnapshot }));
    rmSync(keysFile, { force: true });
    if (!c.ok) throw new Error(`create ${d.name}: ${c.err.split(/\r?\n/).pop()}`);
    log(`created ${d.name} in ${d.zone} (${d.machine} Spot, stops on preemption) from ${fromSnapshot ? `the warm snapshot ${d.snapshot}` : "the golden image (cold: copy the old runner's ~/door, then door seed)"}`);
  } else if (DOOR_VM_STOPPED.has(s.status)) {
    await startDoorVm({ d, cfg, run, log, officialCredits: official, prices, now });
  }
  s = await doorVmState({ d, cfg, run });
  return { ...s, ip, d };
}

/** Stop the VM, replace the warm snapshot with its disk, then delete the VM, the disk and the IP. Idempotent. */
export async function doorVmDown({ cfg = loadGcpConfig(), run = gcloudRun, log = console.log } = {}) {
  const d = doorVmConfig(cfg);
  if (!d) throw new Error("gcp.json has no doorRunner");
  const p = `--project=${cfg.project}`;
  const must = async (args, what) => {
    const r = await run(args);
    if (!r.ok && !/not found|was not found/i.test(r.err)) throw new Error(`${what}: ${r.err.split(/\r?\n/).pop()}`);
    return r;
  };
  if ((await doorVmState({ d, cfg, run })).status !== "MISSING") {
    await must(["compute", "instances", "stop", d.name, `--zone=${d.zone}`, p, "--quiet"], `stop ${d.name}`);
    if (d.snapshot) {
      // The disk outlives a failed snapshot (it is deleted only after), so dropping the old snapshot first loses nothing.
      await must(["compute", "snapshots", "delete", d.snapshot, p, "--quiet"], "drop the old snapshot");
      await must(["compute", "snapshots", "create", d.snapshot, `--source-disk=${d.name}`, `--source-disk-zone=${d.zone}`, `--storage-location=${region(d.zone)}`, "--labels=door-runner=1", p, "--quiet"], "snapshot");
      log(`kept ${d.name}'s disk as the warm snapshot ${d.snapshot}`);
    }
    await must(["compute", "instances", "delete", d.name, `--zone=${d.zone}`, p, "--quiet"], `delete ${d.name}`);
  }
  await must(["compute", "disks", "delete", d.name, `--zone=${d.zone}`, p, "--quiet"], `delete disk ${d.name}`);
  await must(["compute", "addresses", "delete", d.address, `--region=${region(d.zone)}`, p, "--quiet"], `release ${d.address}`);
  log(`${d.name}: VM, disk and IP gone${d.snapshot ? `; ${d.snapshot} kept` : ""}`);
  return { status: "MISSING", d };
}

export async function startDoorVm({ d, cfg, run = gcloudRun, log = console.log, officialCredits, fetchOfficial = fetchOfficialGcpCredits, prices = loadPrices(), now = Date.now() }) {
  if (GCP_EXECUTION_DISABLED) {
    log(`start ${d.name} refused: ${GCP_EXECUTION_DISABLED_REASON}`);
    return false;
  }
  const official = officialCredits !== undefined ? officialCredits : await fetchOfficial({ cfg, now });
  const usdDay = doorVmUsdDay(d, prices);
  const verdict = checkGcpStartGuards({ cfg, official, proposedStandingUsdDay: usdDay, worstUsd: usdDay / 24, now });
  if (!verdict.ok) {
    log(`start ${d.name} refused by spend guard: ${verdict.reason}`);
    return false;
  }
  const r = await run(["compute", "instances", "start", d.name, `--zone=${d.zone}`, `--project=${cfg.project}`, "--async"]);
  log(r.ok ? `started ${d.name} (was stopped)` : `start ${d.name} refused: ${r.err.split(/\r?\n/).pop()}`);
  return r.ok;
}

/** The ~/.ssh/config block for the door VM's alias. */
export const sshBlock = (d, ip) => `Host ${d.sshAlias}\n    HostName ${ip}\n    User ${d.user}\n    IdentityFile ${d.key}\n    IdentitiesOnly yes\n`;

/**
 * One daemon tick: read the VM's state over REST (one access token per ~45 min, the only gcloud spawn) and start it when
 * Google stopped it — ONLY if the official credit + daily-cap spend guards pass. Returns { status, started, refused? } or
 * null when no door VM is configured. `run`, `fetchImpl`, and `fetchOfficial` are test seams.
 */
export function doorVmKeeper({ cfg = loadGcpConfig(), run = gcloudRun, fetchImpl = fetch, log = (l) => console.error(`compute-daemon: ${l}`), now = Date.now, fetchOfficial = fetchOfficialGcpCredits, prices = loadPrices() } = {}) {
  if (GCP_EXECUTION_DISABLED) return null;
  const d = doorVmConfig(cfg);
  if (!d || !cfg.project) return null;
  let token = null;
  let tokenAt = 0;
  const base = `https://compute.googleapis.com/compute/v1/projects/${cfg.project}/zones/${d.zone}/instances/${d.name}`;
  const call = async (url, method = "GET") => {
    if (!token || now() - tokenAt > 45 * 60_000) {
      const t = await run(["auth", "print-access-token"]);
      if (!t.ok) throw new Error(`gcloud auth print-access-token: ${t.err.split(/\r?\n/).pop()}`);
      token = t.out.trim();
      tokenAt = now();
    }
    const res = await fetchImpl(url, { method, headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(15_000) });
    if (res.status === 401) token = null;
    const j = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(`${method} ${d.name}: ${j.error?.message ?? res.status}`);
    return j;
  };
  let busy = false;
  return async function tick() {
    if (busy) return null;
    busy = true;
    try {
      const vm = await call(base);
      if (!DOOR_VM_STOPPED.has(vm.status)) return { status: vm.status, started: false };
      const liveCfg = loadGcpConfig();
      const effectiveCfg = cfg.project ? { ...liveCfg, ...cfg } : liveCfg;
      const official = await fetchOfficial({ cfg: effectiveCfg, fetchImpl, now: now() });
      const usdDay = doorVmUsdDay(d, prices);
      const verdict = checkGcpStartGuards({ cfg: effectiveCfg, official, proposedStandingUsdDay: usdDay, worstUsd: usdDay / 24, now: now() });
      if (!verdict.ok) {
        log(`door vm ${d.name} was ${vm.status}, NOT started (${verdict.reason})`);
        return { status: vm.status, started: false, refused: verdict.reason };
      }
      await call(`${base}/start`, "POST");
      log(`door vm ${d.name} was ${vm.status} (preempted at ${vm.lastStopTimestamp ?? "?"}); asked GCP to start it`);
      return { status: vm.status, started: true };
    } catch (e) {
      return { status: "UNKNOWN", error: e.message, started: false };
    } finally {
      busy = false;
    }
  };
}
