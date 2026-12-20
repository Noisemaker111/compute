// Universal Queue (`compute queue ...`) and Remote GPU Service Leasing (`compute gpu-lease ...`) client for FleetHub.
// Talks to FleetHub's /api/queue and /api/gpu-leases REST routes and manages loopback SSH tunnels for remote GPU services.
import { spawn } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { hubConfigFile, hubFetch, loadHubConfig, serviceTokenHeaders } from "./hub.mjs";
import { repoOf } from "./ledger.mjs";
import { parseNeed } from "./place.mjs";
import { commandLine } from "./remote.mjs";
import { assertCloudAllowed, isRealCloudBlocked } from "./state-dir.mjs";

export const QUEUE_PRIORITIES = ["high", "normal", "low"];
export const QUEUE_KINDS = ["cpu", "gpu", "disk"];
const QUEUE_WAIT_MS = 25_000;
const TERMINAL_JOB_STATUS = new Set(["succeeded", "failed", "cancelled"]);

export function needsQueueTarget(need) {
  return Boolean(need.local || need.card);
}

export function queueHubAllowed(cfg) {
  if (!isRealCloudBlocked()) return true;
  const url = URL.parse(cfg.hubUrl);
  return Boolean(url && ["http:", "https:"].includes(url.protocol) &&
    (url.hostname === "localhost" || url.hostname === "[::1]" || url.hostname.startsWith("127.") && /^\d+\.\d+\.\d+\.\d+$/.test(url.hostname)));
}

function queueFetch(cfg, route, init) {
  if (!queueHubAllowed(cfg)) assertCloudAllowed("FleetHub queue");
  return hubFetch(cfg, route, { ...init, redirect: "error" });
}

const QUEUE_USAGE = [
  "Usage:",
  "  compute queue [ls] [--kind cpu|gpu|disk] [--json]",
  "  compute queue add [--need cpu|gpu|disk:20g] [--priority high|normal|low] [--node <id>] [--max-retries N] [--cwd <dir>] [--json] [--] <cmd...>",
  "  compute queue cancel <id> [--json]",
  "  compute queue promote <id> [--json]",
  "  compute queue retry <id> [--json]",
].join("\n");

const GPU_LEASE_USAGE = [
  "Usage:",
  "  compute gpu-lease [ls] [--json]",
  "  compute gpu-lease start --port <localPort> [--remote-port <p>] [--vram <gb>] [--node <id>] [--ssh <host>] [--dry-run] [--json] [--] <serviceCmd...>",
  "  compute gpu-lease yield <id> [--json]",
  "  compute gpu-lease stop <id> [--json]",
].join("\n");

/** Converts a parseNeed() object, need string, or pre-shaped queue need into the FleetHub /api/queue `need` payload. */
export function needToQueueNeed(need = "cpu") {
  if (need && typeof need === "object" && QUEUE_KINDS.includes(need.kind)) {
    const out = { kind: need.kind };
    if (need.cores != null) out.cores = Number(need.cores);
    if (need.ramGb != null) out.ramGb = Number(need.ramGb);
    if (need.gpu != null) out.gpu = Boolean(need.gpu);
    if (need.vramGb != null && Number(need.vramGb) > 0) out.vramGb = Number(need.vramGb);
    if (need.diskGb != null && Number(need.diskGb) > 0) out.diskGb = Number(need.diskGb);
    if (need.os && need.os !== "any") out.os = String(need.os);
    if (need.gpuApi) out.gpuApi = String(need.gpuApi);
    if (need.requireEnvVerified || need.envVerified) out.requireEnvVerified = true;
    if (need.crossTarget) out.crossTarget = String(need.crossTarget);
    return out;
  }
  const parsed = typeof need === "string" ? parseNeed(need) : need ?? parseNeed("cpu");
  const kind = parsed.gpu ? "gpu" : parsed.disk ? "disk" : "cpu";
  const out = {
    kind,
    ramGb: Number(parsed.ramGb) || 2,
    gpu: Boolean(parsed.gpu),
  };
  if (parsed.cores != null && Number(parsed.cores) > 0) out.cores = Number(parsed.cores);
  if (parsed.vramGb != null && Number(parsed.vramGb) > 0) out.vramGb = Number(parsed.vramGb);
  if (parsed.diskGb != null && Number(parsed.diskGb) > 0) out.diskGb = Number(parsed.diskGb);
  if (parsed.os && parsed.os !== "any") out.os = String(parsed.os);
  if (parsed.gpuApi) out.gpuApi = String(parsed.gpuApi);
  if (parsed.requireEnvVerified || parsed.envVerified) out.requireEnvVerified = true;
  if (parsed.crossTarget) out.crossTarget = String(parsed.crossTarget);
  return out;
}

function parsePort(flag, raw) {
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > 65535) {
    throw new Error(`${flag} takes a TCP port (1..65535), got "${raw}"`);
  }
  return n;
}

function splitFlag(arg) {
  const eq = arg.indexOf("=");
  if (arg.startsWith("--") && eq > 0) return [arg.slice(0, eq), arg.slice(eq + 1)];
  return [arg, null];
}

// ---- FleetHub REST helpers ----

export async function listQueue(cfg, { kind = null, signal } = {}) {
  const qs = kind ? `?kind=${encodeURIComponent(kind)}` : "";
  const data = await queueFetch(cfg, `/api/queue${qs}`, signal ? { signal } : {});
  const allJobs = Array.isArray(data?.jobs) ? data.jobs : [];
  const jobs = kind ? allJobs.filter((j) => (j?.need?.kind ?? j?.kind) === kind) : allJobs;
  const summary = data?.summary ?? {
    queued: jobs.filter((j) => j.status === "queued").length,
    running: jobs.filter((j) => j.status === "running").length,
    cpu: jobs.filter((j) => (j?.need?.kind ?? j?.kind) === "cpu").length,
    gpu: jobs.filter((j) => (j?.need?.kind ?? j?.kind) === "gpu").length,
    disk: jobs.filter((j) => (j?.need?.kind ?? j?.kind) === "disk").length,
  };
  return { jobs, summary };
}

/** Enqueues one job onto FleetHub (`POST /api/queue`). Used by `compute queue add`. */
export async function enqueueJob({
  cfg = loadHubConfig(),
  cmd = null,
  cmdParts = null,
  cwd = process.cwd(),
  repo = undefined,
  need = "cpu",
  priority = "normal",
  maxRetries = undefined,
  requestedBy = os.hostname(),
  targetNodeId = undefined,
  signal = undefined,
} = {}) {
  if (!cfg) throw new Error(`fleet hub not configured (${hubConfigFile()} missing)`);
  const cmdStr = typeof cmd === "string" && cmd.trim()
    ? cmd.trim()
    : Array.isArray(cmdParts) && cmdParts.length
      ? commandLine(cmdParts)
      : "";
  if (!cmdStr) throw new Error("command is required");
  if (!QUEUE_PRIORITIES.includes(priority)) {
    throw new Error(`--priority takes ${QUEUE_PRIORITIES.join(", ")}, got "${priority}"`);
  }
  const parsedNeed = typeof need === "string" ? parseNeed(need) : need;
  if (parsedNeed && needsQueueTarget(parsedNeed) && !targetNodeId) throw new Error("this need requires a compatible queue target node");
  const resolvedRepo = repo !== undefined ? repo : cwd ? repoOf(cwd) : null;
  const body = {
    cmd: cmdStr,
    ...(cwd ? { cwd } : {}),
    ...(resolvedRepo ? { repo: resolvedRepo } : {}),
    need: needToQueueNeed(need),
    priority,
    ...(maxRetries != null ? { maxRetries } : {}),
    ...(requestedBy ? { requestedBy } : {}),
    ...(targetNodeId ? { targetNodeId } : {}),
  };
  return queueFetch(cfg, "/api/queue", {
    method: "POST",
    body: JSON.stringify(body),
    ...(signal ? { signal } : {}),
  });
}

// Existing hubs publish queue_state on changes. Read once after subscribing to cover jobs that finished before open.
function waitOnQueueEvents(cfg, id, signal) {
  signal?.throwIfAborted();
  const url = new URL("/ws/dashboard", cfg.hubUrl);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  url.searchParams.set("token", cfg.adminToken);
  const sock = new WebSocket(url, { headers: serviceTokenHeaders(cfg) });
  const read = new AbortController();
  return new Promise((resolve, reject) => {
    const finish = (error, job) => {
      clearTimeout(connect);
      signal?.removeEventListener("abort", abort);
      read.abort();
      sock.close();
      if (error) reject(error);
      else resolve(job);
    };
    const abort = () => finish(signal.reason);
    const interrupted = (detail) => Object.assign(new Error(`queue ${id}: ${detail}`), { code: "QUEUE_EVENTS_INTERRUPTED" });
    const connect = setTimeout(() => finish(interrupted("event stream did not connect")), 5000);
    const receive = (jobs) => {
      const job = jobs?.find((item) => item.id === id);
      if (TERMINAL_JOB_STATUS.has(job?.status)) finish(null, job);
    };
    signal?.addEventListener("abort", abort, { once: true });
    sock.addEventListener("open", async () => {
      clearTimeout(connect);
      try {
        const { jobs } = await listQueue(cfg, { signal: AbortSignal.any([read.signal, AbortSignal.timeout(5000)]) });
        if (!jobs.some((job) => job.id === id)) throw new Error(`queue ${id}: job missing from the queue`);
        receive(jobs);
      } catch (error) {
        if (!read.signal.aborted) finish(error);
      }
    }, { once: true });
    sock.addEventListener("message", ({ data }) => {
      if (typeof data !== "string") return;
      let msg;
      try { msg = JSON.parse(data); } catch { return; }
      if (msg?.type === "queue_state") receive(msg.queue?.jobs);
    });
    const disconnect = () => {
      if (!read.signal.aborted) finish(interrupted("event stream disconnected"));
    };
    sock.addEventListener("error", disconnect, { once: true });
    sock.addEventListener("close", disconnect, { once: true });
  });
}

/** Wait on server events and emit each new part of the rolling output tail once. */
export async function waitQueueJob(cfg, id, { signal, onOutput } = {}) {
  if (!id) throw new Error("queue wait requires a job id");
  let previous = [];
  let previousText = "";
  let backoffMs = 250;
  for (;;) {
    signal?.throwIfAborted();
    const timeout = AbortSignal.timeout(QUEUE_WAIT_MS + 5000);
    let update;
    try {
      update = await queueFetch(cfg, `/api/queue/${encodeURIComponent(id)}/wait?timeoutMs=${QUEUE_WAIT_MS}`, {
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
    } catch (error) {
      signal?.throwIfAborted();
      if ([404, 405, 501].includes(error.status)) {
        try {
          return await waitOnQueueEvents(cfg, id, signal);
        } catch (eventError) {
          error = eventError;
        }
      }
      signal?.throwIfAborted();
      const transient = error instanceof TypeError || error.name === "TimeoutError" || error.name === "AbortError" ||
        error.code === "QUEUE_EVENTS_INTERRUPTED" || error.status === 408 || error.status === 429 || error.status >= 500;
      if (!transient) throw error;
      await delay(backoffMs, undefined, { signal });
      backoffMs = Math.min(backoffMs * 2, 5000);
      continue;
    }
    backoffMs = 250;
    const job = update?.job ?? update;
    const output = update?.outputTail ?? job?.outputTail;
    if (output != null && onOutput) {
      const tail = Array.isArray(output) ? output.map((line) => String(line).endsWith("\n") ? String(line) : `${line}\n`)
        : String(output).split(/(?<=\n)/).filter(Boolean);
      const text = tail.join("");
      let fresh;
      if (text.startsWith(previousText)) fresh = text.slice(previousText.length);
      else {
        let overlap = Math.min(previous.length, tail.length);
        while (overlap > 0 && !tail.slice(0, overlap).every((line, i) => line === previous[previous.length - overlap + i])) overlap--;
        fresh = tail.slice(overlap).join("");
      }
      if (fresh) onOutput(fresh);
      previous = tail;
      previousText = text;
    }
    if (update?.done === true || TERMINAL_JOB_STATUS.has(job?.status)) return job;
    if (update && update.done !== false && !["queued", "running"].includes(job?.status)) {
      throw new Error(`queue ${id}: invalid wait response`);
    }
  }
}

export async function enqueueAndWait({ onQueued, onOutput, cfg = loadHubConfig(), signal, ...opts } = {}) {
  signal?.throwIfAborted();
  const { job } = await enqueueJob({ ...opts, cfg, signal });
  if (!job?.id) throw new Error("queue did not return a job id");
  try {
    onQueued?.(job);
    return await waitQueueJob(cfg, job.id, { signal, onOutput });
  } catch (error) {
    if (!signal?.aborted) throw error;
    try {
      await cancelQueueJob(cfg, job.id);
    } catch (cancelError) {
      throw new Error(`${error.message}; could not confirm cancellation of ${job.id} (${cancelError.message})`, { cause: error });
    }
    throw error;
  }
}

export async function cancelQueueJob(cfg, id, { signal } = {}) {
  return queueFetch(cfg, `/api/queue/${encodeURIComponent(id)}/cancel`, {
    method: "POST",
    body: "{}",
    ...(signal ? { signal } : {}),
  });
}

export async function promoteQueueJob(cfg, id, { signal } = {}) {
  return queueFetch(cfg, `/api/queue/${encodeURIComponent(id)}/promote`, {
    method: "POST",
    body: "{}",
    ...(signal ? { signal } : {}),
  });
}

export async function retryQueueJob(cfg, id, { signal } = {}) {
  return queueFetch(cfg, `/api/queue/${encodeURIComponent(id)}/retry`, {
    method: "POST",
    body: "{}",
    ...(signal ? { signal } : {}),
  });
}

export async function listGpuLeases(cfg, { signal } = {}) {
  const data = await hubFetch(cfg, "/api/gpu-leases", signal ? { signal } : {});
  return { leases: Array.isArray(data?.leases) ? data.leases : [] };
}

export async function createGpuLease(cfg, body, { signal } = {}) {
  return hubFetch(cfg, "/api/gpu-leases", {
    method: "POST",
    body: JSON.stringify(body),
    ...(signal ? { signal } : {}),
  });
}

export async function yieldGpuLease(cfg, id, { signal } = {}) {
  return hubFetch(cfg, `/api/gpu-leases/${encodeURIComponent(id)}/yield`, {
    method: "POST",
    body: "{}",
    ...(signal ? { signal } : {}),
  });
}

export async function stopGpuLease(cfg, id, { signal } = {}) {
  return hubFetch(cfg, `/api/gpu-leases/${encodeURIComponent(id)}`, {
    method: "DELETE",
    ...(signal ? { signal } : {}),
  });
}

// ---- Queue CLI ----

const QUEUE_VERBS = {
  ls: "ls",
  list: "ls",
  add: "add",
  cancel: "cancel",
  promote: "promote",
  retry: "retry",
  help: "help",
};

/** Pure argument parser for `compute queue ...`. */
export function parseQueueArgs(argv = []) {
  const a0 = argv[0];
  if (a0 === "--help" || a0 === "-h" || a0 === "help") return { verb: "help" };
  const hasVerb = Boolean(a0 && QUEUE_VERBS[a0]);
  const verb = hasVerb ? QUEUE_VERBS[a0] : "ls";
  const rest = hasVerb ? argv.slice(1) : argv;
  if (rest.includes("--help") || rest.includes("-h")) return { verb: "help" };

  if (verb === "ls") {
    let kind = null;
    let json = false;
    for (let i = 0; i < rest.length; i++) {
      const [f, inline] = splitFlag(rest[i]);
      const val = () => {
        if (inline != null) return inline;
        if (i + 1 >= rest.length) throw new Error(`${f} needs a value`);
        return rest[++i];
      };
      if (f === "--kind") {
        kind = val().toLowerCase();
        if (!QUEUE_KINDS.includes(kind)) throw new Error(`--kind takes ${QUEUE_KINDS.join(", ")}, got "${kind}"`);
      } else if (f === "--json") {
        json = true;
      } else {
        throw new Error(`unknown "${rest[i]}"; use ls, add, cancel, promote or retry`);
      }
    }
    return { verb: "ls", kind, json };
  }

  if (verb === "cancel" || verb === "promote" || verb === "retry") {
    let id = null;
    let json = false;
    for (let i = 0; i < rest.length; i++) {
      const a = rest[i];
      if (a === "--json") json = true;
      else if (a.startsWith("-")) throw new Error(`unknown flag ${a}`);
      else if (!id) id = a;
      else throw new Error(`unexpected argument "${a}"`);
    }
    if (!id) throw new Error(`compute queue ${verb} needs a job <id>`);
    return { verb, id, json };
  }

  // verb === "add"
  const needParts = [];
  let priority = "normal";
  let node = null;
  let maxRetries = null;
  let cwd = process.cwd();
  let json = false;
  let cmdParts = [];
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a === "--") {
      cmdParts = rest.slice(i + 1);
      break;
    }
    if (!a.startsWith("-") || a === "-") {
      cmdParts = rest.slice(i);
      break;
    }
    const [f, inline] = splitFlag(a);
    const val = () => {
      if (inline != null) return inline;
      if (i + 1 >= rest.length) throw new Error(`${f} needs a value`);
      return rest[++i];
    };
    if (f === "--need") needParts.push(val());
    else if (f === "--priority") {
      priority = val().toLowerCase();
      if (!QUEUE_PRIORITIES.includes(priority)) {
        throw new Error(`--priority takes ${QUEUE_PRIORITIES.join(", ")}, got "${priority}"`);
      }
    } else if (f === "--node") node = val();
    else if (f === "--max-retries") {
      const raw = val();
      const n = Number(raw);
      if (!Number.isInteger(n) || n < 0 || n > 100) throw new Error(`--max-retries takes an integer 0..100, got "${raw}"`);
      maxRetries = n;
    } else if (f === "--cwd") cwd = path.resolve(val());
    else if (f === "--json") json = true;
    else throw new Error(`unknown flag ${f}`);
  }
  if (!cmdParts.length) throw new Error("compute queue add needs a command after --");
  const needText = needParts.join(",") || "cpu";
  return {
    verb: "add",
    need: parseNeed(needText),
    priority,
    node,
    maxRetries,
    cwd,
    json,
    cmdParts,
  };
}

export function formatQueueLines(jobs, summary) {
  const lines = [];
  if (summary) {
    lines.push(
      `Queue: ${summary.queued ?? 0} queued, ${summary.running ?? 0} running (cpu: ${summary.cpu ?? 0}, gpu: ${summary.gpu ?? 0}, disk: ${summary.disk ?? 0})`,
    );
  }
  if (!jobs.length) {
    lines.push("Queue is empty.");
    return lines;
  }
  for (const j of jobs) {
    const kind = j.need?.kind ?? j.kind ?? "cpu";
    const extras = [
      j.need?.vramGb ? `${j.need.vramGb}g vram` : null,
      j.need?.diskGb ? `${j.need.diskGb}g disk` : null,
      j.need?.ramGb && kind === "cpu" ? `${j.need.ramGb}g ram` : null,
    ].filter(Boolean).join(", ");
    const node = j.assignedNodeId || j.nodeId || j.targetNodeId || "-";
    const cmd = String(j.cmd || "").slice(0, 72);
    lines.push(
      `  ${j.id} | ${String(j.status || "queued").padEnd(9)} | ${kind.padEnd(4)} | ${(j.priority || "normal").padEnd(6)} | node:${node}${extras ? ` | ${extras}` : ""} | ${cmd}`,
    );
  }
  return lines;
}

/** Runs `compute queue ...` and returns a process exit code. */
export async function runQueueCli(argv, opts = {}) {
  const out = opts.out ?? ((line) => console.log(line));
  const err = opts.err ?? ((line) => console.error(line));
  let parsed;
  try {
    parsed = parseQueueArgs(argv);
  } catch (e) {
    err(`compute queue: ${e.message}`);
    return 2;
  }
  if (parsed.verb === "help") {
    out(QUEUE_USAGE);
    return 0;
  }
  const cfg = opts.hubCfg !== undefined ? opts.hubCfg : loadHubConfig();
  if (!cfg) {
    err(`compute queue: fleet hub not configured (${hubConfigFile()} missing).`);
    return 69;
  }
  try {
    if (parsed.verb === "ls") {
      const res = await listQueue(cfg, { kind: parsed.kind, signal: opts.signal });
      if (parsed.json) out(JSON.stringify(res, null, 2));
      else for (const line of formatQueueLines(res.jobs, res.summary)) out(line);
      return 0;
    }
    if (parsed.verb === "add") {
      const res = await enqueueJob({
        cfg,
        cmdParts: parsed.cmdParts,
        cwd: opts.cwd ?? parsed.cwd,
        repo: opts.repo,
        need: parsed.need,
        priority: parsed.priority,
        maxRetries: parsed.maxRetries ?? undefined,
        requestedBy: opts.requestedBy ?? os.hostname(),
        targetNodeId: parsed.node ?? undefined,
        signal: opts.signal,
      });
      if (parsed.json) out(JSON.stringify(res, null, 2));
      else {
        const job = res.job ?? {};
        const kind = job.need?.kind ?? needToQueueNeed(parsed.need).kind;
        out(`Queued ${job.id ?? "?"} (${kind}, priority ${job.priority ?? parsed.priority}): ${res.dispatched ? "dispatched" : "waiting"} — ${job.cmd ?? commandLine(parsed.cmdParts)}`);
      }
      return 0;
    }
    if (parsed.verb === "cancel") {
      const res = await cancelQueueJob(cfg, parsed.id, { signal: opts.signal });
      if (parsed.json) out(JSON.stringify(res, null, 2));
      else out(`Cancelled ${res.job?.id ?? parsed.id} (status: ${res.job?.status ?? "cancelled"}).`);
      return 0;
    }
    if (parsed.verb === "promote") {
      const res = await promoteQueueJob(cfg, parsed.id, { signal: opts.signal });
      if (parsed.json) out(JSON.stringify(res, null, 2));
      else out(`Promoted ${res.job?.id ?? parsed.id} (priority: ${res.job?.priority ?? "high"}, ${res.dispatched ? "dispatched" : "queued"}).`);
      return 0;
    }
    if (parsed.verb === "retry") {
      const res = await retryQueueJob(cfg, parsed.id, { signal: opts.signal });
      if (parsed.json) out(JSON.stringify(res, null, 2));
      else out(`Retried ${res.job?.id ?? parsed.id} (status: ${res.job?.status ?? "queued"}, ${res.dispatched ? "dispatched" : "queued"}).`);
      return 0;
    }
    return 2;
  } catch (e) {
    err(`compute queue: ${e.message}`);
    return 1;
  }
}

// ---- GPU Service Lease CLI ----

const LEASE_VERBS = {
  ls: "ls",
  list: "ls",
  start: "start",
  yield: "yield",
  stop: "stop",
  rm: "stop",
  delete: "stop",
  help: "help",
};

/** Pure argument parser for `compute gpu-lease ...`. */
export function parseGpuLeaseArgs(argv = []) {
  const a0 = argv[0];
  if (a0 === "--help" || a0 === "-h" || a0 === "help") return { verb: "help" };
  const hasVerb = Boolean(a0 && LEASE_VERBS[a0]);
  const verb = hasVerb ? LEASE_VERBS[a0] : "ls";
  const rest = hasVerb ? argv.slice(1) : argv;
  if (rest.includes("--help") || rest.includes("-h")) return { verb: "help" };

  if (verb === "ls") {
    let json = false;
    for (const a of rest) {
      if (a === "--json") json = true;
      else throw new Error(`unknown "${a}"; use ls, start, yield or stop`);
    }
    return { verb: "ls", json };
  }

  if (verb === "yield" || verb === "stop") {
    let id = null;
    let json = false;
    for (const a of rest) {
      if (a === "--json") json = true;
      else if (a.startsWith("-")) throw new Error(`unknown flag ${a}`);
      else if (!id) id = a;
      else throw new Error(`unexpected argument "${a}"`);
    }
    if (!id) throw new Error(`compute gpu-lease ${verb} needs a lease <id>`);
    return { verb, id, json };
  }

  // verb === "start"
  let localPort = null;
  let remotePort = null;
  let vramGb = null;
  let node = null;
  let ssh = null;
  let dryRun = false;
  let json = false;
  let cmdParts = [];
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a === "--") {
      cmdParts = rest.slice(i + 1);
      break;
    }
    if (!a.startsWith("-") || a === "-") {
      cmdParts = rest.slice(i);
      break;
    }
    const [f, inline] = splitFlag(a);
    const val = () => {
      if (inline != null) return inline;
      if (i + 1 >= rest.length) throw new Error(`${f} needs a value`);
      return rest[++i];
    };
    if (f === "--port") localPort = parsePort("--port", val());
    else if (f === "--remote-port") remotePort = parsePort("--remote-port", val());
    else if (f === "--vram") {
      const raw = val().replace(/g$/i, "");
      const n = Number(raw);
      if (!Number.isFinite(n) || n <= 0) throw new Error(`--vram takes GB > 0, got "${raw}"`);
      vramGb = n;
    } else if (f === "--node") node = val();
    else if (f === "--ssh") ssh = val();
    else if (f === "--dry-run") dryRun = true;
    else if (f === "--json") json = true;
    else throw new Error(`unknown flag ${f}`);
  }
  if (localPort == null) throw new Error("compute gpu-lease start needs --port <localPort>");
  if (!cmdParts.length) throw new Error("compute gpu-lease start needs a service command after --");
  return {
    verb: "start",
    localPort,
    remotePort: remotePort ?? localPort,
    vramGb,
    node,
    ssh,
    dryRun,
    json,
    cmdParts,
  };
}

/** Canonical argv for `ssh` loopback port forwarding. */
export function gpuLeaseTunnelArgs({ localPort, remotePort = localPort, sshHost }) {
  return [
    "-N",
    "-o", "ExitOnForwardFailure=yes",
    "-o", "ServerAliveInterval=15",
    "-o", "ServerAliveCountMax=3",
    "-L", `127.0.0.1:${localPort}:127.0.0.1:${remotePort}`,
    sshHost,
  ];
}

/** Human-readable tunnel command for display/logs. */
export function formatTunnelCommand({ localPort, remotePort = localPort, sshHost }) {
  return `ssh -N -L 127.0.0.1:${localPort}:127.0.0.1:${remotePort} ${sshHost}`;
}

/**
 * Spawns and manages an SSH loopback tunnel until it exits or `signal` / SIGINT / SIGTERM fires.
 * Refuses to spawn real SSH when COMPUTE_ALLOW_REAL_CLOUD=0 (unless a test passes `spawnImpl`).
 */
export function runGpuLeaseTunnel({ localPort, remotePort = localPort, sshHost, signal = null, spawnImpl = null } = {}) {
  if (!spawnImpl && isRealCloudBlocked()) {
    return Promise.resolve({ skipped: true, code: 0, reason: "COMPUTE_ALLOW_REAL_CLOUD=0" });
  }
  const args = gpuLeaseTunnelArgs({ localPort, remotePort, sshHost });
  return new Promise((resolve) => {
    const child = (spawnImpl ?? spawn)("ssh", args, {
      stdio: ["ignore", "inherit", "inherit"],
      windowsHide: true,
    });
    let stopped = false;
    let settled = false;
    const teardown = () => {
      if (stopped) return;
      stopped = true;
      try {
        child.kill("SIGTERM");
      } catch {}
    };
    const cleanupListeners = () => {
      signal?.removeEventListener("abort", teardown);
      process.off("SIGINT", teardown);
      process.off("SIGTERM", teardown);
    };
    const done = (result) => {
      if (settled) return;
      settled = true;
      cleanupListeners();
      resolve(result);
    };
    if (signal?.aborted) teardown();
    else signal?.addEventListener("abort", teardown, { once: true });
    process.once("SIGINT", teardown);
    process.once("SIGTERM", teardown);
    child.once("close", (code, sig) => done({ skipped: false, stopped, code: stopped ? 0 : (code ?? 1), signal: sig ?? null }));
    child.once("error", (e) => done({ skipped: false, stopped, code: 1, error: e.message }));
  });
}

export function formatGpuLeaseLines(leases) {
  if (!leases.length) return ["No active or queued GPU service leases."];
  return leases.map((l) => {
    const ports = l.remotePort && l.remotePort !== l.localPort ? `${l.localPort}->${l.remotePort}` : `${l.localPort}`;
    const vram = l.vramGb ? ` | ${l.vramGb}g vram` : "";
    const reason = l.waitingReason ? ` (${l.waitingReason})` : "";
    return `  ${l.id} | ${String(l.status || "queued").padEnd(8)} | node:${l.nodeId || "-"} | from:${l.lesseeHost || "-"} | port:${ports}${vram}${reason} | ${String(l.serviceCmd || "").slice(0, 64)}`;
  });
}

/** Runs `compute gpu-lease ...` and returns a process exit code. */
export async function runGpuLeaseCli(argv, opts = {}) {
  const out = opts.out ?? ((line) => console.log(line));
  const err = opts.err ?? ((line) => console.error(line));
  let parsed;
  try {
    parsed = parseGpuLeaseArgs(argv);
  } catch (e) {
    err(`compute gpu-lease: ${e.message}`);
    return 2;
  }
  if (parsed.verb === "help") {
    out(GPU_LEASE_USAGE);
    return 0;
  }

  if (parsed.verb === "start" && parsed.dryRun) {
    const request = {
      ...(parsed.node ? { nodeId: parsed.node } : {}),
      lesseeHost: opts.lesseeHost ?? os.hostname(),
      serviceCmd: commandLine(parsed.cmdParts),
      localPort: parsed.localPort,
      remotePort: parsed.remotePort,
      ...(parsed.vramGb != null ? { vramGb: parsed.vramGb } : {}),
    };
    const tunnelCmd = parsed.ssh
      ? formatTunnelCommand({ localPort: parsed.localPort, remotePort: parsed.remotePort, sshHost: parsed.ssh })
      : null;
    if (parsed.json) {
      out(JSON.stringify({ dryRun: true, request, tunnelCmd }, null, 2));
    } else {
      out(`Dry run — would request GPU lease on port ${request.localPort} (remote ${request.remotePort}): ${request.serviceCmd}`);
      if (tunnelCmd) out(`Tunnel command: ${tunnelCmd}`);
    }
    return 0;
  }

  const cfg = opts.hubCfg !== undefined ? opts.hubCfg : loadHubConfig();
  if (!cfg) {
    err(`compute gpu-lease: fleet hub not configured (${hubConfigFile()} missing).`);
    return 69;
  }

  try {
    if (parsed.verb === "ls") {
      const res = await listGpuLeases(cfg, { signal: opts.signal });
      if (parsed.json) out(JSON.stringify(res, null, 2));
      else for (const line of formatGpuLeaseLines(res.leases)) out(line);
      return 0;
    }

    if (parsed.verb === "yield") {
      const res = await yieldGpuLease(cfg, parsed.id, { signal: opts.signal });
      if (parsed.json) out(JSON.stringify(res, null, 2));
      else out(`Yielded GPU lease ${res.lease?.id ?? parsed.id} (status: ${res.lease?.status ?? "yielded"}).`);
      return 0;
    }

    if (parsed.verb === "stop") {
      const res = await stopGpuLease(cfg, parsed.id, { signal: opts.signal });
      if (parsed.json) out(JSON.stringify(res, null, 2));
      else out(`Stopped GPU lease ${res.lease?.id ?? parsed.id} (status: ${res.lease?.status ?? "stopped"}).`);
      return 0;
    }

    // verb === "start"
    const body = {
      ...(parsed.node ? { nodeId: parsed.node } : {}),
      lesseeHost: opts.lesseeHost ?? os.hostname(),
      serviceCmd: commandLine(parsed.cmdParts),
      localPort: parsed.localPort,
      remotePort: parsed.remotePort,
      ...(parsed.vramGb != null ? { vramGb: parsed.vramGb } : {}),
    };
    const res = await createGpuLease(cfg, body, { signal: opts.signal });
    const lease = res.lease ?? {};
    const activated = Boolean(res.activated);
    const tunnelCmd = parsed.ssh
      ? formatTunnelCommand({ localPort: parsed.localPort, remotePort: parsed.remotePort, sshHost: parsed.ssh })
      : null;

    if (parsed.json) {
      const payload = {
        ...res,
        ...(tunnelCmd
          ? {
              tunnel: {
                cmd: tunnelCmd,
                skipped: isRealCloudBlocked() && !opts.spawnTunnel,
                ...(isRealCloudBlocked() && !opts.spawnTunnel ? { reason: "COMPUTE_ALLOW_REAL_CLOUD=0" } : {}),
              },
            }
          : {}),
      };
      out(JSON.stringify(payload, null, 2));
      return 0;
    }

    if (activated) {
      out(`GPU lease ${lease.id ?? "?"} activated on node ${lease.nodeId ?? "auto"} (localhost:${parsed.localPort} -> remote:${parsed.remotePort}).`);
    } else {
      const reason = lease.waitingReason || "waiting for GPU capacity";
      out(`GPU lease ${lease.id ?? "?"} queued (${reason}).`);
    }

    if (tunnelCmd) {
      if (isRealCloudBlocked() && !opts.spawnTunnel) {
        out(`Tunnel skipped (COMPUTE_ALLOW_REAL_CLOUD=0); would run: ${tunnelCmd}`);
        return 0;
      }
      if (!activated) {
        out(`Tunnel command once active: ${tunnelCmd}`);
        return 0;
      }
      out(`Starting loopback tunnel: ${tunnelCmd} (Ctrl-C to stop and release lease)`);
      const t = await runGpuLeaseTunnel({
        localPort: parsed.localPort,
        remotePort: parsed.remotePort,
        sshHost: parsed.ssh,
        signal: opts.signal,
        spawnImpl: opts.spawnTunnel,
      });
      if (t.stopped && lease.id) {
        try {
          await stopGpuLease(cfg, lease.id);
          out(`Released GPU lease ${lease.id}.`);
        } catch {}
      }
      return t.code;
    }
    return 0;
  } catch (e) {
    err(`compute gpu-lease: ${e.message}`);
    return 1;
  }
}
