// The `compute run` side of the local GPU broker (tools/gpu-broker/gpu-broker.ts on 127.0.0.1:3778): acquire before a pc:gpu job, point the lease at the spawned command, release after. Fails open: no broker running means the job runs as before.
//
// acquire() returns { state: "granted", ms, yielded } | { state: "refused", status, reason, detail } | { state: "absent", error }.
// "refused" covers an active game (409 owner-game), another GPU job holding the card (409 held) and a tenant that would not
// unload (503 yield-failed); job.mjs turns those into exit 75 (rerun later or elsewhere) with the broker's reason.
export const GPU_BROKER_PORT = Number(process.env.COMPUTE_GPU_BROKER_PORT) || 3778;
export const gpuBrokerUrl = () => process.env.COMPUTE_GPU_BROKER_URL || `http://127.0.0.1:${GPU_BROKER_PORT}`;

/** Time to reach a broker that is up (loopback): past this it is treated as not running. */
const CONNECT_MS = 1500;

async function post(url, path, body, ms) {
  const r = await fetch(`${url}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal: ms ? AbortSignal.timeout(ms) : undefined });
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

export async function acquireGpu({ jobId, label, pid, summary, graceMs }, { url = gpuBrokerUrl() } = {}) {
  if (!(await brokerUp(url))) return { state: "absent", error: `no GPU broker on ${url}` };
  // No client deadline once the broker answered: it bounds the yield itself (graceMs + its slack per tenant).
  const r = await post(url, "/acquire", { jobId, label, pid, summary, resource: "pc:gpu", graceMs }).catch((e) => ({ status: 0, body: { error: e.message } }));
  if (r.status === 200 && r.body.ok) return { state: "granted", ms: r.body.ms ?? null, yielded: r.body.yielded ?? [] };
  if (r.status === 0) return { state: "absent", error: r.body.error };
  const b = r.body;
  const detail = b.reason === "owner-game" ? `a game is active (${b.game?.name ?? b.error ?? "game"})` : b.reason === "held" ? `${b.holder?.label ?? "another job"} holds the local GPU` : b.reason === "yield-failed" ? `a resident tenant would not unload (${(b.tenants ?? []).map((t) => `${t.id}: ${t.error}`).join(", ")})` : (b.error ?? `broker answered ${r.status}`);
  return { state: "refused", status: r.status, reason: b.reason ?? "error", detail };
}

/** Points the lease at the command's own pid, so the broker's exit watch and a Tier 0 stop hit the job, not compute. */
export async function repointGpu({ jobId, pid }, { url = gpuBrokerUrl() } = {}) {
  return post(url, "/acquire", { jobId, pid, resource: "pc:gpu" }, CONNECT_MS).catch(() => null);
}

/** Returns { revoked } (the Tier 0 reason when a game took the card mid-run, else null), or null if the broker is gone. */
export async function releaseGpu({ jobId }, { url = gpuBrokerUrl() } = {}) {
  const r = await post(url, "/release", { jobId }, 5000).catch(() => null);
  return r ? { revoked: r.body.revoked ?? null, resumed: r.body.resumed ?? [] } : null;
}
