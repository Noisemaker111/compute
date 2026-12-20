// Server catalog on the hub: admin-only CRUD + import under catalog:<id>, strict validation, one baseline, warm reads touch no storage.
import { describe, expect, it } from "vitest";
import { normalizeCatalogImport, normalizeServerOffer, offerSlug, type ServerOffer } from "../shared/types";
import worker, { FleetHub, type Env } from "./index";

function makeEnv(overrides: Partial<Env> = {}): Env {
  return {
    ASSETS: { fetch: async () => new Response("asset") } as unknown as Fetcher,
    FLEET_HUB: { idFromName: () => "global", get: () => ({ fetch: async () => new Response("{}") }) } as unknown as DurableObjectNamespace,
    ADMIN_TOKEN: "admin-secret",
    JOIN_TOKEN: "join-secret",
    CF_ACCESS_AUD: "test-aud-123",
    CF_ACCESS_TEAM_DOMAIN: "https://team.example.cloudflareaccess.com",
    ...overrides,
  };
}

function makeStorage() {
  const store = new Map<string, unknown>();
  const stats = { get: 0, list: 0, put: 0, delete: 0 };
  const storage = {
    async get<T>(key: string): Promise<T | undefined> {
      stats.get++;
      return store.get(key) as T | undefined;
    },
    async put(key: string, val: unknown): Promise<void> {
      stats.put++;
      store.set(key, structuredClone(val));
    },
    async delete(key: string): Promise<boolean> {
      stats.delete++;
      return store.delete(key);
    },
    async list<T>(opts?: { prefix?: string }): Promise<Map<string, T>> {
      stats.list++;
      const out = new Map<string, T>();
      for (const [k, v] of store) if (!opts?.prefix || k.startsWith(opts.prefix)) out.set(k, structuredClone(v) as T);
      return out;
    },
  };
  return { store, stats, state: { storage } as unknown as DurableObjectState };
}

const BASE = "https://compute.example.com/api/catalog";
const auth = { Authorization: "Bearer admin-secret", "Content-Type": "application/json" };
const call = (hub: FleetHub, path: string, method = "GET", body?: unknown, headers: Record<string, string> = auth) =>
  hub.fetch(new Request(`${BASE}${path}`, { method, headers, body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body) }));

const offer = (o: Partial<ServerOffer> = {}): Partial<ServerOffer> => ({
  provider: "Example Host",
  plan: "Ryzen 7 64G",
  kind: "bare-metal",
  region: "us-central",
  city: "Chicago, IL",
  pingMs: 12,
  cpu: "AMD Ryzen 7 7700",
  cores: 8,
  threads: 16,
  boostGhz: 5.3,
  ramGb: 64,
  storage: "2x 1 TB NVMe",
  nvme: true,
  bandwidth: "1 Gbps unmetered",
  monthlyUsd: 79,
  setupUsd: 0,
  stock: "in-stock",
  url: "https://example.com/ryzen-7",
  notes: "",
  tags: ["ark"],
  checkedAt: "2026-12-09",
  ...o,
});

describe("ServerOffer validation", () => {
  it("fills plain defaults and a slug id; keeps optional flags only when set", () => {
    const r = normalizeServerOffer({ ...offer(), setupUsd: undefined, threads: undefined, tags: undefined, notes: undefined, stock: undefined, checkedAt: undefined }, "2026-12-09T15:00:00Z");
    expect("offer" in r).toBe(true);
    if (!("offer" in r)) return;
    expect(r.offer).toMatchObject({ id: "example-host-ryzen-7-64g", threads: 8, setupUsd: 0, tags: [], notes: "", stock: "watching", checkedAt: "2026-12-09" });
    expect("isCurrent" in r.offer).toBe(false);
    expect(offerSlug("OVH / Kimsufi", "KS-LE-B (2025)")).toBe("ovh-kimsufi-ks-le-b-2025");
  });

  it("rejects unknown fields, bad enums, http links, out-of-range numbers and bad dates", () => {
    for (const bad of [
      { ...offer(), price: 5 },
      offer({ kind: "cloud" as never }),
      offer({ region: "mars" as never }),
      offer({ stock: "maybe" as never }),
      offer({ url: "http://example.com" }),
      offer({ url: "not a url" }),
      offer({ monthlyUsd: -1 }),
      offer({ cores: 2.5 }),
      offer({ pingMs: "fast" as never }),
      offer({ checkedAt: "yesterday" }),
      offer({ id: "Has Spaces" }),
      offer({ provider: "" }),
      offer({ tags: "ark" as never }),
      [],
    ]) {
      const r = normalizeServerOffer(bad);
      expect("error" in r, JSON.stringify(bad)).toBe(true);
    }
  });

  it("import takes { offers, replace } or a bare list and names the bad offer's index", () => {
    expect(normalizeCatalogImport([offer()])).toMatchObject({ replace: false, offers: [{ id: "example-host-ryzen-7-64g" }] });
    expect(normalizeCatalogImport({ offers: [offer()], replace: true })).toMatchObject({ replace: true });
    expect(normalizeCatalogImport({ offers: [offer(), offer({ monthlyUsd: -5, plan: "B" })] })).toEqual({ error: expect.stringMatching(/^offers\[1\]: monthlyUsd/) });
    expect(normalizeCatalogImport({ offers: [offer(), offer()] })).toEqual({ error: expect.stringContaining("appears twice") });
    expect(normalizeCatalogImport({ offers: [offer({ isCurrent: true }), offer({ plan: "B", isCurrent: true })] })).toEqual({ error: "only one offer can be isCurrent" });
  });
});

describe("FleetHub /api/catalog", () => {
  it("is admin only: guests, the join token and View cookies get 401; the Worker wants an Access JWT", async () => {
    const { state } = makeStorage();
    const hub = new FleetHub(state, makeEnv());
    for (const path of ["", "/import", "/some-id"]) {
      expect((await call(hub, path, "GET", undefined, {})).status).toBe(401);
      expect((await call(hub, path, "POST", offer(), { Authorization: "Bearer join-secret" })).status).toBe(401);
      expect((await call(hub, path, "GET", undefined, { Cookie: `cf_view_session=${"a".repeat(64)}` })).status).toBe(401);
    }
    expect((await call(hub, "", "GET", undefined, { "X-CF-Verified-User": "owner@example.com" })).status).toBe(200);
    expect((await worker.fetch(new Request(BASE, { headers: { Authorization: "Bearer admin-secret" } }), makeEnv())).status).toBe(401);
  });

  it("adds, edits, deletes; a fresh hub on the same storage loads it; warm reads touch storage zero times", async () => {
    const { state, stats, store } = makeStorage();
    const hub = new FleetHub(state, makeEnv());
    const add = await call(hub, "", "POST", offer());
    expect(add.status).toBe(201);
    const { offer: saved } = (await add.json()) as { offer: ServerOffer };
    expect(saved.id).toBe("example-host-ryzen-7-64g");
    expect(store.has("catalog:example-host-ryzen-7-64g")).toBe(true);
    expect((await call(hub, "", "POST", offer({ monthlyUsd: 75 }))).status).toBe(200); // same id: upsert

    const patched = await call(hub, `/${saved.id}`, "PATCH", { stock: "out-of-stock", notes: "Sold out at 5 PM", pingMs: null });
    expect(patched.status).toBe(200);
    expect(((await patched.json()) as { offer: ServerOffer }).offer).toMatchObject({ stock: "out-of-stock", notes: "Sold out at 5 PM", pingMs: null, monthlyUsd: 75 });
    expect((await call(hub, `/${saved.id}`, "PATCH", { id: "other" })).status).toBe(400);
    expect((await call(hub, `/${saved.id}`, "PATCH", { stock: "gone" })).status).toBe(400);
    expect((await call(hub, "/no-such", "PATCH", { stock: "in-stock" })).status).toBe(404);

    const reads = stats.get + stats.list;
    for (let i = 0; i < 3; i++) expect((await call(hub, "")).status).toBe(200);
    expect((await call(hub, `/${saved.id}`)).status).toBe(200);
    expect(stats.get + stats.list).toBe(reads);

    const again = new FleetHub(state, makeEnv());
    const list = (await (await call(again, "")).json()) as { offers: ServerOffer[] };
    expect(list.offers).toHaveLength(1);
    expect(list.offers[0]).toMatchObject({ stock: "out-of-stock", monthlyUsd: 75 });

    const del = await call(again, `/${saved.id}`, "DELETE");
    expect(await del.json()).toEqual({ deleted: saved.id, total: 0 });
    expect(store.has(`catalog:${saved.id}`)).toBe(false);
    expect((await call(again, `/${saved.id}`, "DELETE")).status).toBe(404);
  });

  it("imports with a count summary, replace drops offers not in the file, a bad file writes nothing", async () => {
    const { state, store } = makeStorage();
    const hub = new FleetHub(state, makeEnv());
    await call(hub, "", "POST", offer({ id: "old-one", plan: "Old" }));
    const res = await call(hub, "/import", "POST", [offer({ plan: "A", monthlyUsd: 50 }), offer({ plan: "B", monthlyUsd: 40 })]);
    expect(await res.json()).toEqual({ imported: 2, added: 2, updated: 0, removed: 0, total: 3 });

    const before = [...store.keys()].sort();
    const bad = await call(hub, "/import", "POST", { offers: [offer({ plan: "C" }), offer({ plan: "D", url: "ftp://x" })] });
    expect(bad.status).toBe(400);
    expect(((await bad.json()) as { error: string }).error).toMatch(/^offers\[1\]: url/);
    expect([...store.keys()].sort()).toEqual(before);

    const rep = await call(hub, "/import", "POST", { offers: [offer({ plan: "A", monthlyUsd: 45 })], replace: true });
    expect(await rep.json()).toEqual({ imported: 1, added: 0, updated: 1, removed: 2, total: 1 });
    expect([...store.keys()].filter((k) => k.startsWith("catalog:"))).toEqual(["catalog:example-host-a"]);
    expect((await call(hub, "/import", "GET")).status).toBe(405);
    expect((await call(hub, "/import", "POST", "not json")).status).toBe(400);
  });

  it("keeps one baseline: marking a new current server clears the old one; the list puts it first", async () => {
    const { state } = makeStorage();
    const hub = new FleetHub(state, makeEnv());
    await call(hub, "/import", "POST", [offer({ plan: "Cheap", monthlyUsd: 10 }), offer({ plan: "VPS 12", monthlyUsd: 30, isCurrent: true, stock: "current" })]);
    let list = ((await (await call(hub, "")).json()) as { offers: ServerOffer[] }).offers;
    expect(list.map((o) => o.plan)).toEqual(["VPS 12", "Cheap"]);
    await call(hub, "/example-host-cheap", "PATCH", { isCurrent: true });
    list = ((await (await call(hub, "")).json()) as { offers: ServerOffer[] }).offers;
    expect(list.filter((o) => o.isCurrent).map((o) => o.plan)).toEqual(["Cheap"]);
    await call(hub, "/example-host-cheap", "PATCH", { isCurrent: false });
    list = ((await (await call(hub, "")).json()) as { offers: ServerOffer[] }).offers;
    expect(list.some((o) => o.isCurrent)).toBe(false);
  });

  it("tells every open dashboard the new catalog and drops dead sockets", async () => {
    const { state } = makeStorage();
    const hub = new FleetHub(state, makeEnv());
    const got: string[] = [];
    const dead = { send: () => { throw new Error("closed"); } };
    const sockets = (hub as unknown as { dashboardSockets: Set<unknown> }).dashboardSockets;
    sockets.add({ send: (m: string) => got.push(m) });
    sockets.add(dead);
    await call(hub, "", "POST", offer());
    expect(JSON.parse(got[0])).toMatchObject({ type: "catalog", offers: [{ id: "example-host-ryzen-7-64g" }] });
    expect(sockets.has(dead)).toBe(false);
    await call(hub, "/example-host-ryzen-7-64g", "DELETE");
    expect(JSON.parse(got[1])).toEqual({ type: "catalog", offers: [] });
  });
});
