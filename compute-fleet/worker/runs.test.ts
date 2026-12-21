import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { handleRuns, RUN_CHUNK_BYTES, RUN_MAX_BYTES, RUN_TTL_MS, type RunStore } from "./runs";

/** DurableObjectStorage's get/put/delete/list over a Map, with put's 128-key batch limit and a value-size limit. */
function memStore() {
  const m = new Map<string, unknown>();
  const store: RunStore = {
    async get<T>(k: string) {
      return m.get(k) as T | undefined;
    },
    async put(entries) {
      const keys = Object.keys(entries);
      if (keys.length > 128) throw new Error("put: over 128 keys");
      for (const k of keys) {
        const v = entries[k];
        if (v instanceof Uint8Array && v.byteLength > 128 * 1024) throw new Error("put: value over 128 KiB");
        m.set(k, v instanceof Uint8Array ? v.slice() : structuredClone(v));
      }
    },
    async delete(keys) {
      let n = 0;
      for (const k of keys) if (m.delete(k)) n++;
      return n;
    },
    async list<T>({ prefix }: { prefix: string }) {
      return new Map([...m].filter(([k]) => k.startsWith(prefix))) as Map<string, T>;
    },
  };
  return { store, m };
}

const at = (p: string) => new URL(`https://hub.test${p}`);
const call = (store: RunStore, method: string, p: string, o: { admin?: boolean; bearer?: string; body?: Uint8Array; now?: number } = {}) =>
  handleRuns(new Request(at(p), { method, headers: o.bearer ? { Authorization: `Bearer ${o.bearer}` } : {} }), at(p), store, { admin: o.admin ?? false, body: o.body, now: o.now });

/**
 * Byte-for-byte equality in one native compare. toEqual walks a 240 KB Uint8Array element by element: ~0.9 s of CPU
 * on an idle box, the whole cost of this file, which passed vitest's 5 s timeout once after-land ran it under the
 * runner's low after-land CPU weight (compute#18). On a mismatch it names the first differing byte.
 */
function expectSameBytes(got: Uint8Array, want: Uint8Array) {
  expect(got.byteLength).toBe(want.byteLength);
  if (Buffer.compare(got, want) === 0) return;
  const i = got.findIndex((b, j) => b !== want[j]);
  expect({ index: i, got: got[i] }).toEqual({ index: i, got: want[i] });
}

describe("run bundles", () => {
  it("the limit is the one the remote script packs to", () => {
    const remote = readFileSync(join(import.meta.dirname, "..", "..", "tools", "compute-pool", "remote.mjs"), "utf8");
    const m = /export const RUN_BUNDLE_MAX_BYTES = ([\d *]+);/.exec(remote);
    expect(m && m[1].split("*").reduce((a, b) => a * Number(b.trim()), 1)).toBe(RUN_MAX_BYTES);
  });

  it("a job's token uploads only its own bundle; the owner reads it back byte for byte, across chunks", async () => {
    const { store } = memStore();
    const now = Date.parse("2026-12-14T20:00:00Z");
    expect((await call(store, "POST", "/api/runs/cj-1a2b3c/token", { now }))!.status).toBe(401);
    const t = (await (await call(store, "POST", "/api/runs/cj-1a2b3c/token", { admin: true, now }))!.json()) as { token: string; uploadPath: string };
    expect(t.uploadPath).toBe("/api/run-upload/cj-1a2b3c");
    const body = new Uint8Array(RUN_CHUNK_BYTES * 2 + 17).map((_, i) => (i * 7) % 251);
    expect((await call(store, "PUT", "/api/run-upload/cj-1a2b3c", { body, now }))!.status).toBe(401);
    expect((await call(store, "PUT", "/api/run-upload/cj-1a2b3c", { bearer: "cr_wrong", body, now }))!.status).toBe(401);
    expect((await call(store, "PUT", "/api/run-upload/cj-999999", { bearer: t.token, body, now }))!.status).toBe(401);
    const put = await call(store, "PUT", "/api/run-upload/cj-1a2b3c", { bearer: t.token, body, now });
    expect(await put!.json()).toMatchObject({ ok: true, bytes: body.byteLength, by: "place" });
    expect((await call(store, "GET", "/api/runs/cj-1a2b3c", { now }))!.status).toBe(401);
    const got = await call(store, "GET", "/api/runs/cj-1a2b3c", { admin: true, now });
    expect(got!.headers.get("X-Run-By")).toBe("place");
    expectSameBytes(new Uint8Array(await got!.arrayBuffer()), body);
    const list = (await (await call(store, "GET", "/api/runs", { admin: true, now }))!.json()) as { runs: unknown[] };
    expect(list.runs).toEqual([{ id: "cj-1a2b3c", bytes: body.byteLength, at: "2026-12-14T20:00:00.000Z", by: "place" }]);
  });

  it("the owner may upload without a token; a new upload replaces the old one, chunks and all", async () => {
    const { store, m } = memStore();
    await call(store, "PUT", "/api/run-upload/cj-abcdef", { admin: true, body: new Uint8Array(RUN_CHUNK_BYTES * 3) });
    await call(store, "PUT", "/api/run-upload/cj-abcdef", { admin: true, body: new Uint8Array([1, 2, 3]) });
    expect([...m.keys()].filter((k) => k.startsWith("run:cj-abcdef:"))).toEqual(["run:cj-abcdef:0"]);
    const got = await call(store, "GET", "/api/runs/cj-abcdef", { admin: true });
    expect(new Uint8Array(await got!.arrayBuffer())).toEqual(new Uint8Array([1, 2, 3]));
  });

  it("a bundle over the limit, an empty one, or a name that is not a job id is refused", async () => {
    const { store } = memStore();
    expect((await call(store, "PUT", "/api/run-upload/cj-abcdef", { admin: true, body: undefined }))!.status).toBe(413);
    expect((await call(store, "PUT", "/api/run-upload/cj-abcdef", { admin: true, body: new Uint8Array(0) }))!.status).toBe(400);
    expect((await call(store, "PUT", "/api/run-upload/..%2Fnode", { admin: true, body: new Uint8Array(1) }))!.status).toBe(400);
    expect((await call(store, "GET", "/api/runs/cj-nothere", { admin: true }))!.status).toBe(404);
    expect(await call(store, "GET", "/api/fleet", { admin: true })).toBeNull();
  });

  it("after 14 days a bundle and its token are gone, dropped by the next write", async () => {
    const { store, m } = memStore();
    const now = Date.parse("2026-12-01T00:00:00Z");
    const t = (await (await call(store, "POST", "/api/runs/cj-old111/token", { admin: true, now }))!.json()) as { token: string; uploadPath: string };
    await call(store, "PUT", "/api/run-upload/cj-old111", { bearer: t.token, body: new Uint8Array(10), now });
    const later = now + RUN_TTL_MS + 1;
    expect((await call(store, "GET", "/api/runs/cj-old111", { admin: true, now: later }))!.status).toBe(404);
    expect((await call(store, "PUT", "/api/run-upload/cj-old111", { bearer: t.token, body: new Uint8Array(10), now: later }))!.status).toBe(401);
    await call(store, "POST", "/api/runs/cj-new222/token", { admin: true, now: later });
    expect([...m.keys()].filter((k) => k.includes("cj-old111"))).toEqual([]);
  });
});
