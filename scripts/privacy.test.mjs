import test from "node:test";
import assert from "node:assert/strict";
import { inspect, GENERIC_LEAK_RULES } from "./public-audit.mjs";

test("blocks local operations and credential files even when force-added", () => {
  for (const file of ["AGENTS.md", "docs/HISTORY.md", ".env.local", "app/.dev.vars", "compute.json", "nested/hosts.json", "keys/user.pem"]) {
    assert.equal(inspect(file, Buffer.from("{}")), "private-file");
  }
  assert.equal(inspect("image.png", Buffer.from([1, 0, 3])), "unreviewed-binary");
});

test("matches synthetic credentials, machine identifiers and local rules without returning values", () => {
  for (const value of ["ghp_" + "a".repeat(30), "build-box-" + "abcdef", "worker." + "tail1234.ts.net"]) { // public-leak: ok (synthetic fixtures)
    const result = inspect("src/main.ts", Buffer.from(value), GENERIC_LEAK_RULES);
    assert.ok(result && !result.includes(value));
  }
  const rules = [{ id: "local", re: /sample-owner/i }];
  assert.equal(inspect("sample-owner.ts", Buffer.from("ok"), rules), "local");
  assert.equal(inspect("readme.md", Buffer.from("sample-owner"), rules), "local");
  assert.equal(inspect("docs/setup.md", Buffer.from("https://example.com")), null);
});

test("project and repo names pass; a hostname fails", () => {
  const passes = ["Fixes the OpenARK tame summon", "see Noisemaker111/OpenARK and jgengine, mc-hyper, tokens-and-context, t3code-custom"];
  for (const text of passes) assert.equal(inspect("docs/notes.md", Buffer.from(text), GENERIC_LEAK_RULES), null, text);
  assert.equal(inspect("docs/notes.md", Buffer.from("ssh to build." + "tail9f3a.ts.net"), GENERIC_LEAK_RULES), "tailscale-host"); // public-leak: ok (synthetic fixture)
});

test("local rules marked personal never block; machine ones do", async () => {
  const { writeFileSync, mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { execFileSync } = await import("node:child_process");
  const dir = mkdtempSync(join(tmpdir(), "privacy-"));
  const file = join(dir, "rules.json");
  writeFileSync(file, JSON.stringify({ rules: [{ id: "local-context", kind: "personal", source: "openark|jgengine" }, { id: "ip-vps-test", kind: "machine", source: "198\\.51\\.100\\.77" }] }));
  const probe = `import { inspect } from ${JSON.stringify(new URL("./public-audit.mjs", import.meta.url).href)};
console.log(JSON.stringify([inspect("a.md", Buffer.from("OpenARK and jgengine")), inspect("a.md", Buffer.from("at 198.51.100.77"))]));`;
  const out = execFileSync(process.execPath, ["--input-type=module", "-e", probe], { env: { ...process.env, COMPUTE_PRIVACY_RULES: file }, windowsHide: true }).toString();
  assert.deepEqual(JSON.parse(out), [null, "ip-vps-test"]);
});
