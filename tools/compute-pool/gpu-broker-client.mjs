// The `compute run` side of the local GPU broker (tools/gpu-broker/gpu-broker.ts on 127.0.0.1:3778): acquire before a pc:gpu job, point the lease at the spawned command, release after. Fails open: no broker running means the job runs as before.
//
// acquireGpu() sends `wait: true` by default (event-driven FIFO wait queue; pass `wait: false` to fail fast with 409,
// and optional `timeoutMs` for a broker-side 408 wait-timeout). Returns { state: "granted", ms, yielded } |
// { state: "refused", status, reason, detail } | { state: "absent", error }.
// "refused" covers immediate busy responses (409 owner-game/held/queued/already-queued), wait expiry (408 wait-timeout),
// cancellation/exit while waiting (499 client-disconnected, 410 holder-exited), and unload/shutdown errors
// (503 yield-failed/broker-stopping); job.mjs turns non-aborted refusals into exit 75 with the broker's reason.
export const GPU_BROKER_PORT = Number(process.env.COMPUTE_GPU_BROKER_PORT) || 3778;
export const gpuBrokerUrl = () => process.env.COMPUTE_GPU_BROKER_URL || `http://127.0.0.1:${GPU_BROKER_PORT}`;

/** Time to reach a broker that is up (loopback): past this it is treated as not running. */
const CONNECT_MS = 1500;

async function post(url, path, body, ms, signal) {
  const timeout = ms ? AbortSignal.timeout(ms) : undefined;
  const sig = signal && timeout ? AbortSignal.any([signal, timeout]) : (signal ?? timeout);
  const r = await fetch(`${url}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal: sig });
  return { status: r.status, body: await r.json().catch(() => ({})) };
}

/** Is a broker answering? (Its /status is cheap; a refused connection fails at once.) */
export async function brokerUp(url = gpuBrokerUrl()) {
  try {
    const r = await fetch(`${url}/status`, { signal: AbortSignal.timeout(CONNECT_MS) });
    return r.ok;
  } catch {
    return false;
  }
}

/** Reads the broker's /status once (~3 ms on loopback), or null when no broker is running. */
export async function brokerStatus(url = gpuBrokerUrl()) {
  try {
    const r = await fetch(`${url}/status`, { signal: AbortSignal.timeout(CONNECT_MS) });
    if (!r.ok) return null;
    const body = await r.json();
    if (!body || !body.ok) return null;
    const tenants = Array.isArray(body.tenants) ? body.tenants : [];
    const yieldable = tenants.filter((t) => !t.parked && t.reachable !== false);
    const yieldableVramGb = yieldable.reduce((s, t) => s + (Number(t.vramGb) > 0 ? Number(t.vramGb) : 0), 0);
    return {
      holder: body.holder ?? null,
      ownerGame: body.ownerGame ?? Object.entries(body).find(([key]) => key.endsWith("Game"))?.[1] ?? null,
      yieldableTenants: yieldable.map((t) => t.id),
      yieldableVramGb,
    };
  } catch {
    return null;
  }
}

export async function acquireGpu(
  { jobId, label, pid, summary, graceMs, wait, timeoutMs } = {},
  { url = gpuBrokerUrl(), signal } = {},
) {
  if (signal?.aborted) {
    return { state: "refused", status: 499, reason: "client-disconnected", detail: "stopped while waiting for the local GPU" };
  }
  if (!(await brokerUp(url))) return { state: "absent", error: `no GPU broker on ${url}` };
  if (signal?.aborted) {
    return { state: "refused", status: 499, reason: "client-disconnected", detail: "stopped while waiting for the local GPU" };
  }
  const shouldWait = (wait ?? true) === true;
  const payload = { jobId, label, pid, summary, resource: "pc:gpu", graceMs, wait: shouldWait };
  if (shouldWait && timeoutMs !== undefined && timeoutMs !== null) payload.timeoutMs = timeoutMs;
  // No client deadline once the broker answered: it bounds the yield itself (graceMs + its slack per tenant) and any FIFO wait (optional timeoutMs).
  const r = await post(url, "/acquire", payload, undefined, signal).catch((e) =>
    signal?.aborted
      ? { status: 499, body: { reason: "client-disconnected", error: "stopped while waiting for the local GPU" } }
      : { status: 0, body: { error: e.message } },
  );
  if (r.status === 200 && r.body.ok) return { state: "granted", ms: r.body.ms ?? null, yielded: r.body.yielded ?? [] };
  if (r.status === 0) return { state: "absent", error: r.body.error };
  const b = r.body;
  const detail = b.reason === "owner-game"
    ? `a game is active (${b.game?.name ?? b.error ?? "game"})`
    : b.reason === "held"
      ? `${b.holder?.label ?? "another job"} holds the local GPU`
      : b.reason === "queued"
        ? `another job is queued ahead for the local GPU (${b.queueDepth ?? 1} waiting)`
        : b.reason === "wait-timeout"
          ? (b.error ?? (b.waitedMs != null ? `timed out waiting for GPU after ${b.waitedMs} ms` : "timed out waiting for GPU"))
          : b.reason === "yield-failed"
            ? `a resident tenant would not unload (${(b.tenants ?? []).map((t) => `${t.id}: ${t.error}`).join(", ")})`
            : (b.error ?? `broker answered ${r.status}`);
  return { state: "refused", status: r.status, reason: b.reason ?? "error", detail };
}

/** Points the lease at the command's own pid, so the broker's exit watch and a Tier 0 stop hit the job, not compute. */
export async function repointGpu({ jobId, pid }, { url = gpuBrokerUrl() } = {}) {
  return post(url, "/acquire", { jobId, pid, resource: "pc:gpu" }, CONNECT_MS).catch(() => null);
}

/** Returns the revocation reason and whether the broker's termination request succeeded. */
export async function releaseGpu({ jobId }, { url = gpuBrokerUrl() } = {}) {
  const r = await post(url, "/release", { jobId }, 5000).catch(() => null);
  return r ? { revoked: r.body.revoked ?? null, cut: r.body.cut === true, resumed: r.body.resumed ?? [] } : null;
}
