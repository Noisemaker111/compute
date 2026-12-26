import assert from "node:assert/strict";
import http from "node:http";
import { test } from "node:test";
import { hubFetch } from "./hub.mjs";

test("a machine's owner link never reaches a command", async () => {
  const srv = http.createServer((_q, r) => r.end(JSON.stringify({ nodes: [{ id: "a", ownerUrl: "https://h/node/a?token=secret" }] })));
  await new Promise((ok) => srv.listen(0, "127.0.0.1", ok));
  try {
    assert.deepEqual(await hubFetch({ hubUrl: `http://127.0.0.1:${srv.address().port}`, adminToken: "t" }, "/api/fleet"), { nodes: [{ id: "a" }] });
  } finally {
    srv.close();
  }
});
