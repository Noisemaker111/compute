// Run bundles: a remote job's log, exit and packed outputs when nobody was attached to take them (tools/compute-pool/
// runs.mjs). A place that goes with its job (a GCP or Boat VM) uploads its run dir before it goes, with a token that
// can write only that job's bundle; a compute-daemon that collected a job whose owner died uploads with the owner's
// admin token. `compute collect <id>` reads it back from anywhere. Kept 14 days (the run dirs' own prune age).
//   POST /api/runs/<id>/token   owner: a per-job upload token { token, uploadPath, expiresAt }
//   PUT  /api/run-upload/<id>   the job's token, or owner: the bundle (application/gzip, <= RUN_MAX_BYTES)
//   GET  /api/runs/<id>         owner: the bundle
//   GET  /api/runs              owner: { runs: [{ id, bytes, at, by }] }
// Stored in FleetHub's storage as chunks under run:<id>:<n> (each well under a storage value's limit) and meta under
// runmeta:<id>; expired bundles and tokens are dropped on the next write (no timer).
import { sha256Hex } from "./pair";

/** The largest bundle kept (tools/compute-pool/remote.mjs RUN_BUNDLE_MAX_BYTES; a test holds them equal). */
export const RUN_MAX_BYTES = 32 * 1024 * 1024;
export const RUN_TTL_MS = 14 * 24 * 3600 * 1000;
export const RUN_CHUNK_BYTES = 120_000;
const PUT_BATCH = 128;
const JOB_ID = /^cj-[a-z0-9]{4,32}$/;
export const RUN_UPLOAD_PREFIX = "/api/run-upload/";

export interface RunStore {
  get<T>(key: string): Promise<T | undefined>;
  put(entries: Record<string, unknown>): Promise<void>;
  delete(keys: string[]): Promise<number>;
  list<T>(options: { prefix: string }): Promise<Map<string, T>>;
}
export interface RunMeta {
  id: string;
  bytes: number;
  chunks: number;
  at: number;
  exp: number;
  by: "place" | "owner";
}
interface RunToken {
  hash: string;
  exp: number;
}

const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } });

function bearer(req: Request): string {
  const a = req.headers.get("Authorization") || "";
  return a.startsWith("Bearer ") ? a.slice(7).trim() : "";
}

function newToken(): string {
  const b = new Uint8Array(32);
  crypto.getRandomValues(b);
  return `cr_${btoa(String.fromCharCode(...b)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")}`;
}

async function dropRun(store: RunStore, id: string, meta?: RunMeta): Promise<void> {
  const m = meta ?? (await store.get<RunMeta>(`runmeta:${id}`));
  const keys = [`runmeta:${id}`];
  for (let i = 0; i < (m?.chunks ?? 0); i++) keys.push(`run:${id}:${i}`);
  for (let i = 0; i < keys.length; i += PUT_BATCH) await store.delete(keys.slice(i, i + PUT_BATCH));
}

/** Bundles and tokens past their time, dropped on a write. */
async function sweep(store: RunStore, now: number): Promise<void> {
  for (const [key, m] of await store.list<RunMeta>({ prefix: "runmeta:" })) if (m.exp <= now) await dropRun(store, key.slice(8), m);
  const gone = [...(await store.list<RunToken>({ prefix: "runtok:" }))].filter(([, t]) => t.exp <= now).map(([k]) => k);
  if (gone.length) await store.delete(gone);
}

/**
 * The run routes, or null for any other path. `admin` says the caller is the owner (admin token, or an Access-verified
 * owner where the Worker checked one); `body` is the request body the Worker already read (capped at RUN_MAX_BYTES).
 */
export async function handleRuns(req: Request, url: URL, store: RunStore, { admin, body, now = Date.now() }: { admin: boolean; body?: ArrayBuffer | Uint8Array | null; now?: number }): Promise<Response | null> {
  const p = url.pathname;
  if (req.method === "GET" && p === "/api/runs") {
    if (!admin) return json({ error: "Unauthorized" }, 401);
    const runs = [...(await store.list<RunMeta>({ prefix: "runmeta:" })).values()].filter((m) => m.exp > now).map(({ id, bytes, at, by }) => ({ id, bytes, at: new Date(at).toISOString(), by }));
    return json({ runs });
  }
  const tok = /^\/api\/runs\/([^/]+)\/token$/.exec(p);
  if (tok && req.method === "POST") {
    if (!admin) return json({ error: "Unauthorized" }, 401);
    const id = tok[1];
    if (!JOB_ID.test(id)) return json({ error: "not a job id" }, 400);
    await sweep(store, now);
    const token = newToken();
    const exp = now + RUN_TTL_MS;
    await store.put({ [`runtok:${id}`]: { hash: await sha256Hex(token), exp } satisfies RunToken });
    return json({ token, uploadPath: `${RUN_UPLOAD_PREFIX}${id}`, expiresAt: new Date(exp).toISOString() });
  }
  if (p.startsWith(RUN_UPLOAD_PREFIX) && req.method === "PUT") {
    const id = p.slice(RUN_UPLOAD_PREFIX.length);
    if (!JOB_ID.test(id)) return json({ error: "not a job id" }, 400);
    let by: RunMeta["by"] | null = admin ? "owner" : null;
    const presented = bearer(req);
    if (!by && presented) {
      const t = await store.get<RunToken>(`runtok:${id}`);
      if (t && t.exp > now && t.hash === (await sha256Hex(presented))) by = "place";
    }
    if (!by) return json({ error: "Unauthorized" }, 401);
    if (body == null) return json({ error: `Bundle over ${RUN_MAX_BYTES} bytes` }, 413);
    const bytes = body instanceof Uint8Array ? body : new Uint8Array(body);
    if (bytes.byteLength === 0) return json({ error: "Empty bundle" }, 400);
    if (bytes.byteLength > RUN_MAX_BYTES) return json({ error: `Bundle over ${RUN_MAX_BYTES} bytes` }, 413);
    await sweep(store, now);
    await dropRun(store, id);
    const chunks = Math.ceil(bytes.byteLength / RUN_CHUNK_BYTES);
    let batch: Record<string, unknown> = {};
    for (let i = 0; i < chunks; i++) {
      batch[`run:${id}:${i}`] = bytes.slice(i * RUN_CHUNK_BYTES, (i + 1) * RUN_CHUNK_BYTES);
      if (Object.keys(batch).length === PUT_BATCH) {
        await store.put(batch);
        batch = {};
      }
    }
    if (Object.keys(batch).length) await store.put(batch);
    // Meta last: a reader never sees a bundle whose chunks are not all there.
    const meta: RunMeta = { id, bytes: bytes.byteLength, chunks, at: now, exp: now + RUN_TTL_MS, by };
    await store.put({ [`runmeta:${id}`]: meta });
    return json({ ok: true, id, bytes: meta.bytes, by });
  }
  const one = /^\/api\/runs\/([^/]+)$/.exec(p);
  if (one && req.method === "GET") {
    if (!admin) return json({ error: "Unauthorized" }, 401);
    const id = one[1];
    if (!JOB_ID.test(id)) return json({ error: "not a job id" }, 400);
    const meta = await store.get<RunMeta>(`runmeta:${id}`);
    if (!meta || meta.exp <= now) return json({ error: "No bundle for this job" }, 404);
    const out = new Uint8Array(meta.bytes);
    let at = 0;
    for (let i = 0; i < meta.chunks; i++) {
      const c = await store.get<Uint8Array | ArrayBuffer>(`run:${id}:${i}`);
      if (!c) return json({ error: `Bundle chunk ${i} missing` }, 500);
      const u = c instanceof Uint8Array ? c : new Uint8Array(c);
      out.set(u, at);
      at += u.byteLength;
    }
    return new Response(out, { headers: { "Content-Type": "application/gzip", "X-Run-By": meta.by, "X-Run-At": new Date(meta.at).toISOString() } });
  }
  return null;
}
