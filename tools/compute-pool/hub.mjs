// Fleet hub client for the pool: node list, routing priority, the server catalog, the lease registry every machine can reach, and the lease socket a job holds while it runs.
//
// The hub is the compute-fleet Cloudflare Worker (FleetHub Durable Object, compute-fleet/worker/index.ts). Its URL
// and admin token live in ~/.compute-fleet/hub.json. A job opens /ws/lease, sends `place` with its ordered
// candidates and gets back the place it holds; the lease ends when the job closes the socket. The hub keeps leases in
// storage: if the socket drops (a deploy restarts the hub, the network blips), the hub holds the lease for its runner
// and the runner takes it back as it was, retrying until it lands (openLease); a lease nobody takes back goes after
// the hub grace, so a crashed runner leaves none for long.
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
    // A machine's owner link carries its control token; only the dashboard uses it, so no command ever holds or prints one.
    json = JSON.parse(text, (k, v) => (k === "ownerUrl" ? undefined : v));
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

/** A hub that says it answers pings (`heartbeat` in its placed answer) is pinged this often on a lease socket. */
export const LEASE_PING_MS = 20_000;
/** No answer from the hub for this long: the socket is dead even if it never said so (a half-open connection). */
export const LEASE_SILENT_MS = 45_000;
/**
 * Out of touch with the hub this long, a job on an exclusive place is told its lease is lost (job.mjs stops it): the
 * hub lets a dropped lease go LEASE_ORPHAN_GRACE_MS (10 min, compute-fleet/worker/index.ts) after the drop, and by
 * then no job may still run there under it. Counted from when the runner last SENT something the hub answered, which
 * is never later than when the hub heard it.
 */
export const LEASE_HOLD_MS = 8 * 60_000;
/** Re-take after a dropped lease socket: first wait, doubling up to the last, until it lands or the job ends. */
export const LEASE_RETAKE_MS = [1000, 15_000];

/**
 * Open a lease socket. Returns { place(job, candidates) -> {type:'placed'|'full',...}, update(fields), close(),
 * onStop(fn), onLost(fn) }.
 *
 * Once placed, the lease is the job's until close(). If the socket drops without close() (the hub restarted or was
 * deployed, the network blipped, or no answer for LEASE_SILENT_MS), it takes the same lease back on a new socket,
 * exactly as it was (same place, same exclusivity: `place` with resume), retrying LEASE_RETAKE_MS[0] to [1] apart
 * until it lands. The hub keeps the lease for it meanwhile. onLost(fn) hears ({ reason, exclusive }) when the lease is
 * gone for good: the hub let it go and another job holds the place, or (exclusive only) the hub has not answered for
 * LEASE_HOLD_MS.
 */
export async function openLease(cfg, { connectMs = LEASE_CONNECT_MS, placeMs = LEASE_PLACE_MS, signal, pingMs = LEASE_PING_MS, silentMs = LEASE_SILENT_MS, holdMs = LEASE_HOLD_MS, retakeMs = LEASE_RETAKE_MS, socket } = {}) {
  const wsUrl = `${cfg.hubUrl.replace(/^http/, "ws").replace(/\/$/, "")}/ws/lease?token=${encodeURIComponent(cfg.adminToken)}`;
  const wsHeaders = serviceTokenHeaders(cfg);
  const makeSocket = socket ?? (() => (Object.keys(wsHeaders).length ? new WebSocket(wsUrl, { headers: wsHeaders }) : new WebSocket(wsUrl)));
  let ws;
  let closedByUs = false;
  let stopHandler = null;
  let lostHandler = null;
  let lastPlace = null; // { job, candidate }: the lease to take back on a new socket
  let beats = false; // the hub answers pings and keeps a dropped lease for its runner
  let confirmedAt = 0; // when we sent the last message the hub answered while it held our lease
  let retaking = null; // the running re-take, while the socket is down
  let lost = false;
  let pending = null; // update fields that came while the socket was down
  let pinger = null;

  const stopPinging = () => {
    clearInterval(pinger);
    pinger = null;
  };
  const connect = () =>
    new Promise((resolve, reject) => {
      if (signal?.aborted) return reject(new Error("lease socket: cancelled"));
      const sock = makeSocket();
      sock.waiters = [];
      sock.heardAt = Date.now();
      sock.pingAt = null;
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
        sock.heardAt = Date.now();
        if (msg.type === "stop") {
          stopHandler?.();
          return;
        }
        if (msg.type === "pong") {
          if (sock.pingAt != null && sock === ws && lastPlace) confirmedAt = Math.max(confirmedAt, sock.pingAt);
          sock.pingAt = null;
          return;
        }
        sock.waiters.shift()?.(msg);
      });
      sock.addEventListener("close", () => {
        while (sock.waiters.length) sock.waiters.shift()({ type: "error", error: "hub closed the lease socket" });
        if (closedByUs || ws !== sock) return;
        stopPinging();
        if (lastPlace && !lost) retake();
      });
    });
  const request = (sock, msg) =>
    new Promise((resolve) => {
      sock.waiters.push(resolve);
      sock.send(JSON.stringify(msg));
    });
  const withDeadline = (p, ms, what) => {
    let timer;
    return Promise.race([p, new Promise((_, reject) => (timer = setTimeout(() => reject(new Error(what)), ms)))]).finally(() => clearTimeout(timer));
  };
  // Pings only a hub that answers them; silence past silentMs drops the socket, which takes the lease back.
  const startPinging = (sock) => {
    stopPinging();
    if (!beats || !pingMs) return;
    pinger = setInterval(() => {
      if (sock !== ws || closedByUs) return stopPinging();
      if (Date.now() - sock.heardAt > silentMs) {
        stopPinging();
        ws = null; // a socket that never says it closed: its close, if it ever comes, is not acted on twice
        try {
          sock.close();
        } catch {}
        if (lastPlace && !lost) retake();
        return;
      }
      if (sock.pingAt == null) {
        sock.pingAt = Date.now();
        try {
          sock.send(JSON.stringify({ type: "ping" }));
        } catch {}
      }
    }, pingMs);
    pinger.unref?.();
  };
  const loseIt = (reason) => {
    if (lost) return;
    lost = true;
    stopPinging();
    lostHandler?.({ reason, exclusive: Boolean(lastPlace?.candidate.exclusive) });
  };
  const nap = (ms) =>
    new Promise((resolve) => {
      const t = setTimeout(resolve, ms);
      t.unref?.();
    });
  // Takes the lease back, as it was, until that lands, the job ends (close), or the lease is lost.
  const retake = () =>
    (retaking ??= (async () => {
      let wait = retakeMs[0];
      try {
        while (!closedByUs && !lost) {
          if (beats && lastPlace.candidate.exclusive && Date.now() - confirmedAt > holdMs) {
            loseIt(`the hub has not answered for ${Math.round((Date.now() - confirmedAt) / 1000)} s, and it lets go of a lease it has not heard from in 10 min`);
            return;
          }
          let sock = null;
          try {
            sock = await connect();
            if (closedByUs) return void sock.close(1000, "done");
            ws = sock;
            const sentAt = Date.now();
            const res = await withDeadline(request(sock, { type: "place", resume: true, job: lastPlace.job, candidates: [lastPlace.candidate] }), placeMs, "no answer to the re-take");
            if (res.type === "placed") {
              confirmedAt = sentAt;
              beats = res.heartbeat === true;
              startPinging(sock);
              if (pending) {
                const fields = pending;
                pending = null;
                await request(sock, { type: "update", ...fields });
              }
              return;
            }
            if (res.type === "full") {
              const by = (res.skipped || []).find((x) => x.place === lastPlace.candidate.place)?.holder?.id;
              loseIt(`the hub let it go and ${by ? `job ${by}` : "another job"} holds ${lastPlace.candidate.place} now`);
              closedByUs = true;
              sock.close(1000, "lost");
              return;
            }
          } catch {}
          // This socket did not take it back: drop it (its close is not this loop's to act on) and try again.
          if (sock && ws === sock) ws = null;
          try {
            sock?.close();
          } catch {}
          await nap(wait);
          wait = Math.min(wait * 2, retakeMs[1]);
        }
      } finally {
        retaking = null;
      }
    })());

  ws = await connect();

  return {
    async place(job, candidates) {
      const sentAt = Date.now();
      const res = await withDeadline(request(ws, { type: "place", job, candidates }), placeMs, `the hub did not place the job in ${placeMs} ms`);
      if (res.type === "placed") {
        lastPlace = { job: { ...job, id: res.lease.id }, candidate: { ...res.chosen, exclusive: res.lease.exclusive ?? res.chosen.exclusive } };
        confirmedAt = sentAt;
        beats = res.heartbeat === true;
        startPinging(ws);
      }
      return res;
    },
    async update(fields) {
      if (lastPlace && fields.place) lastPlace.candidate.place = fields.place;
      const queue = () => ((pending = { ...pending, ...fields }), { type: "queued" });
      if (retaking || !ws) return queue();
      const res = await request(ws, { type: "update", ...fields });
      // Sent as the socket dropped: it goes with the lease once that is taken back.
      return res.type === "error" && lastPlace && !closedByUs && !lost ? queue() : res;
    },
    onStop(fn) {
      stopHandler = fn;
    },
    onLost(fn) {
      lostHandler = fn;
    },
    close() {
      closedByUs = true;
      stopPinging();
      try {
        ws?.close(1000, "done");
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
  let lostHandler = null;
  const pending = [];
  const { capacityCores, capacityGb, ...free } = candidate;
  const ready = open(cfg, { connectMs, placeMs, signal: ac.signal })
    .then(async (l) => {
      if (closed) return (l.close(), null);
      lease = l;
      l.onStop(() => stopHandler?.());
      l.onLost?.((info) => lostHandler?.(info));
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
    onLost(fn) {
      lostHandler = fn;
    },
    close() {
      closed = true;
      ac.abort();
      lease?.close();
    },
  };
}
