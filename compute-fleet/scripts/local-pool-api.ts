// Local stand-in for the hub's GET /api/pool on :8787 so `bun run dev` shows the dashboard with this PC's real GCP
// inventory (the `compute gcp ps` cache, ~/.compute-fleet/gcp-status.json) run through the real buildPoolSummary.
// Read-only: never pushes to the hub. Usage: bun scripts/local-pool-api.ts [--port 8787], then `bun run dev`.
import { buildPoolSummary, emptyHistory, type StoredPoolSnapshot } from "../worker/pool";

const port = Number(process.argv[process.argv.indexOf("--port") + 1]) || 8787;
const g = await import("../../tools/compute-pool/gcp.mjs" as string);

function snapshot(): StoredPoolSnapshot | null {
  const inv = g.cachedGcpStatus();
  if (!inv?.available) {
    console.log(`local-pool-api: no GCP cache (${inv?.error ?? "?"}); the GCP card shows its baseline`);
    return null;
  }
  const body = g.gcpHubPayload(inv);
  return { updatedAt: body.updatedAt, places: { gcp: { ...body.places[0], updatedAt: body.updatedAt } }, expiring: { gcp: { ...body.expiring[0], id: "gcp" } }, capabilities: {} };
}

Bun.serve({
  port,
  hostname: "127.0.0.1",
  fetch(req) {
    const url = new URL(req.url);
    if (url.pathname !== "/api/pool") return new Response("not served locally", { status: 404 });
    const summary = buildPoolSummary({ hubUrl: url.origin, joinToken: "local", fleetNodes: [], leases: [], snapshot: snapshot(), history: emptyHistory() });
    return Response.json(summary);
  },
});
console.log(`local-pool-api: GET http://127.0.0.1:${port}/api/pool from the local GCP cache`);
