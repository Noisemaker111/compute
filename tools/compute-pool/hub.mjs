// Fleet hub client for the pool: node list, routing priority, the server catalog, the lease registry every machine can reach, and the lease socket a job holds while it runs.
//
// The hub is the compute-fleet Cloudflare Worker (FleetHub Durable Object, compute-fleet/worker/index.ts). Its URL
// and admin token live in ~/.compute-fleet/hub.json. A job opens /ws/lease, sends `place` with its ordered
// candidates and gets back the place it holds; the lease ends when the socket closes, so a crashed runner never
// leaves a stale one. If the hub drops (a deploy restarts it), the socket reconnects and re-takes the same place.
// A hub that doesn't answer within LEASE_CONNECT_MS (connect) or LEASE_PLACE_MS (place) is marked down for HUB_DOWN_MS
// (~/.compute-fleet/hub-down), so the next jobs skip it at once and run without a lease instead of waiting on it.
// A vps job takes its lease on the box itself (box-lease.mjs) and only reports to the hub, off its critical path
// (reportLease): the dashboard still shows it, and the hub keeps deciding GPUs, Colab and fleet machines.
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { statePath } from "./state-dir.mjs";

export const hubConfigFile = () => process.env.COMPUTE_HUB_CONFIG || statePath("hub.json");
export const HUB_CONFIG = statePath("hub.json");
export const SERVICE_TOKEN_CONFIG = path.join(os.homedir(), ".config", "cloudflare", "service-token.json");
export const LEASE_CONNECT_MS = 3000;
export const LEASE_PLACE_MS = 8000;
export const HUB_DOWN_MS = 60_000;
const hubDownFile = () => process.env.COMPUTE_HUB_DOWN_FILE || statePath("hub-down");

/** Seconds since the hub was last found down, if that was under HUB_DOWN_MS ago; else null. */
export function hubDownRecently(now = Date.now()) {
  try {
    const age = now - statSync(hubDownFile()).mtimeMs;
    return age < HUB_DOWN_MS ? Math.round(age / 1000) : null;
  } catch {
    return null;
  }
}
export function markHubDown(why = "") {
  try {
    mkdirSync(path.dirname(hubDownFile()), { recursive: true });
    writeFileSync(hubDownFile(), `${new Date().toISOString()} ${why}\n`);
  } catch {}
}

export function loadServiceToken(cfg = null, file = SERVICE_TOKEN_CONFIG) {
  const envId = process.env.CF_ACCESS_CLIENT_ID?.trim();
  const envSecret = process.env.CF_ACCESS_CLIENT_SECRET?.trim();
  if (envId && envSecret) return { clientId: envId, clientSecret: envSecret };
  if (cfg?.cfAccessClientId && cfg?.cfAccessClientSecret) {
    return { clientId: cfg.cfAccessClientId, clientSecret: cfg.cfAccessClientSecret };
  }
  if (!existsSync(file)) return null;
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8"));
    return parsed?.clientId && parsed?.clientSecret
      ? { clientId: String(parsed.clientId).trim(), clientSecret: String(parsed.clientSecret).trim() }
      : null;
  } catch {
    return null;
  }
}

export function serviceTokenHeaders(cfg = null, file) {
  const tok = loadServiceToken(cfg, file);
  return tok ? { "CF-Access-Client-Id": tok.clientId, "CF-Access-Client-Secret": tok.clientSecret } : {};
}

export function loadHubConfig(file = hubConfigFile()) {
  if (process.env.COMPUTE_HUB_URL && process.env.COMPUTE_HUB_TOKEN)
    return { hubUrl: process.env.COMPUTE_HUB_URL, adminToken: process.env.COMPUTE_HUB_TOKEN };
  if (!existsSync(file)) return null;
  try {
    const cfg = JSON.parse(readFileSync(file, "utf8"));
    return cfg?.hubUrl && cfg?.adminToken ? cfg : null;
  } catch {
    return null;
  }
}

export async function hubFetch(cfg, urlPath, init = {}, serviceTokenFile) {
  const res = await fetch(`${cfg.hubUrl.replace(/\/$/, "")}${urlPath}`, {
    ...init,
    headers: {
      ...serviceTokenHeaders(cfg, serviceTokenFile),
      Authorization: `Bearer ${cfg.adminToken}`,
      "Content-Type": "application/json",
      ...(init.headers || {}),
    },
    signal: init.signal ?? AbortSignal.timeout(5000),
  });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {}
  if (!res.ok) throw Object.assign(new Error(`hub ${urlPath}: HTTP ${res.status} ${json?.error || text.slice(0, 120)}`), { status: res.status });
  return json;
}

/** the owner's routing priority ({ cpuOrder, gpuOrder, disabled, updatedAt }), or null from a hub too old to have one. */
export async function getRouting(cfg, init = {}) {
  try {
    return await hubFetch(cfg, "/api/routing", init);
  } catch (e) {
    if (/HTTP 404/.test(e.message)) return null;
    throw e;
  }
}

export async function putRouting(cfg, policy) {
  const { cpuOrder = [], gpuOrder = [], disabled = [] } = policy;
  return hubFetch(cfg, "/api/routing", { method: "PUT", body: JSON.stringify({ cpuOrder, gpuOrder, disabled }) });
}

export async function getGuardPolicy(cfg, { signal } = {}) {
  try {
    return await hubFetch(cfg, "/api/guard-policy", { signal });
  } catch (e) {
    if (/HTTP 404/.test(e.message)) return null;
    throw e;
  }
}

export async function putGuardPolicy(cfg, policy) {
  const { normalizerMode, hosts, pinnedLocal } = policy;
  return hubFetch(cfg, "/api/guard-policy", { method: "PUT", body: JSON.stringify({ normalizerMode, hosts, pinnedLocal }) });
}

export async function postGuardMetrics(cfg, metrics, { signal } = {}) {
  try {
    return await hubFetch(cfg, "/api/guard-metrics", { method: "POST", body: JSON.stringify(metrics), signal });
  } catch (e) {
    if (/HTTP 404/.test(e.message)) return null;
    throw e;
  }
}

/** Server catalog (admin): every hosting offer we researched, current server first then cheapest. */
export async function listCatalog(cfg) {
  return (await hubFetch(cfg, "/api/catalog")).offers || [];
}

/** Adds or updates one offer (same id = update); the hub validates it and answers { offer, created }. */
export async function putOffer(cfg, offer) {
  return hubFetch(cfg, "/api/catalog", { method: "POST", body: JSON.stringify(offer) });
}

export async function removeOffer(cfg, id) {
  return hubFetch(cfg, `/api/catalog/${encodeURIComponent(id)}`, { method: "DELETE" });
}

/** Bulk upsert; replace also drops offers not in the list. Answers { imported, added, updated, removed, total }. */
export async function importCatalog(cfg, offers, replace = false) {
  return hubFetch(cfg, "/api/catalog/import", { method: "POST", body: JSON.stringify({ offers, replace }), signal: AbortSignal.timeout(20_000) });
}

export async function listLeases(cfg) {
  return (await hubFetch(cfg, "/api/leases")).leases || [];
}

export async function stopLease(cfg, id) {
  return hubFetch(cfg, `/api/leases/${encodeURIComponent(id)}/stop`, { method: "POST", body: "{}" });
}

/**
 * Open a lease socket. Returns { place(job, candidates) -> {type:'placed'|'full',...}, update(fields), close(), onStop(fn) }.
 */
export async function openLease(cfg, { connectMs = LEASE_CONNECT_MS, placeMs = LEASE_PLACE_MS, signal } = {}) {
  const wsUrl = `${cfg.hubUrl.replace(/^http/, "ws").replace(/\/$/, "")}/ws/lease?token=${encodeURIComponent(cfg.adminToken)}`;
  let ws;
  let closedByUs = false;
  let stopHandler = null;
  let lastPlace = null; // { job, candidate } to re-take after a hub restart
  const waiters = [];

  const wsHeaders = serviceTokenHeaders(cfg);
  const connect = () =>
    new Promise((resolve, reject) => {
      if (signal?.aborted) return reject(new Error("lease socket: cancelled"));
      const sock = Object.keys(wsHeaders).length ? new WebSocket(wsUrl, { headers: wsHeaders }) : new WebSocket(wsUrl);
      // A caller that no longer needs the socket (its job already ended) drops it mid-connect, so it never holds the process open.
      const onAbort = () => {
        clearTimeout(timer);
        reject(new Error("lease socket: cancelled"));
        try {
          sock.close();
        } catch {}
      };
      const timer = setTimeout(() => {
        signal?.removeEventListener("abort", onAbort);
        reject(new Error(`lease socket: no answer in ${connectMs} ms`));
        try {
          sock.close();
        } catch {}
      }, connectMs);
      signal?.addEventListener("abort", onAbort, { once: true });
      sock.addEventListener("open", () => (clearTimeout(timer), signal?.removeEventListener("abort", onAbort), resolve(sock)), { once: true });
      sock.addEventListener("error", (e) => (clearTimeout(timer), signal?.removeEventListener("abort", onAbort), reject(new Error(`lease socket: ${e.message || "connect failed"}`))), { once: true });
      sock.addEventListener("message", (ev) => {
        let msg;
        try {
          msg = JSON.parse(String(ev.data));
        } catch {
          return;
        }
        if (msg.type === "stop") {
          stopHandler?.();
          return;
        }
        waiters.shift()?.(msg);
      });
      sock.addEventListener("close", () => {
        while (waiters.length) waiters.shift()({ type: "error", error: "hub closed the lease socket" });
        if (closedByUs || ws !== sock) return;
        // The hub restarted (deploy) or the network blipped: take the same place again on a new socket.
        connect()
          .then((s) => {
            ws = s;
            if (lastPlace) s.send(JSON.stringify({ type: "place", job: lastPlace.job, candidates: [{ ...lastPlace.candidate, exclusive: false }] }));
            waiters.push(() => {});
          })
          .catch(() => {});
      });
    });

  ws = await connect();
  const request = (msg) =>
    new Promise((resolve) => {
      waiters.push(resolve);
      ws.send(JSON.stringify(msg));
    });

  return {
    async place(job, candidates) {
      let timer;
      const res = await Promise.race([
        request({ type: "place", job, candidates }),
        new Promise((_, reject) => (timer = setTimeout(() => reject(new Error(`the hub did not place the job in ${placeMs} ms`)), placeMs))),
      ]).finally(() => clearTimeout(timer));
      if (res.type === "placed") lastPlace = { job: { ...job, id: res.lease.id }, candidate: { ...res.chosen } };
      return res;
    },
    async update(fields) {
      if (lastPlace && fields.place) lastPlace.candidate.place = fields.place;
      return request({ type: "update", ...fields });
    },
    onStop(fn) {
      stopHandler = fn;
    },
    close() {
      closedByUs = true;
      try {
        ws.close(1000, "done");
      } catch {}
    },
  };
}

/**
 * Tell the hub about a job whose place was already taken elsewhere (the vps lease on the box itself, box-lease.mjs),
 * without making the job wait: the socket opens in the background and places the one candidate with no capacity, so
 * the hub always takes it. The dashboard and `compute ps` show the job and `compute stop` reaches it, exactly as a
 * hub-placed job; other jobs' hub placement counts its cores. Returns the lease interface at once
 * ({ update, onStop, close, ready }); `ready` resolves to the hub's answer, or null when the hub could not be reached
 * (then the hub is marked down like any failed lease, so the next jobs skip it).
 */
export function reportLease(cfg, job, candidate, { connectMs = LEASE_CONNECT_MS, placeMs = LEASE_PLACE_MS, open = openLease } = {}) {
  const ac = new AbortController();
  let lease = null;
  let closed = false;
  let stopHandler = null;
  const pending = [];
  const { capacityCores, capacityGb, ...free } = candidate;
  const ready = open(cfg, { connectMs, placeMs, signal: ac.signal })
    .then(async (l) => {
      if (closed) return (l.close(), null);
      lease = l;
      l.onStop(() => stopHandler?.());
      const res = await l.place(job, [{ ...free, exclusive: false }]);
      for (const f of pending.splice(0)) await l.update(f);
      return res;
    })
    .catch((e) => {
      if (!closed) markHubDown(e.message);
      return null;
    });
  return {
    ready,
    update(fields) {
      if (lease) return lease.update(fields);
      pending.push(fields);
      return Promise.resolve({ type: "queued" });
    },
    onStop(fn) {
      stopHandler = fn;
    },
    close() {
      closed = true;
      ac.abort();
      lease?.close();
    },
  };
}
