import test from "node:test";
import assert from "node:assert/strict";
import { inspect, GENERIC_LEAK_RULES, trackedMachineFindings } from "./public-audit.mjs";
import { localRules } from "../tools/local-rules.mjs";
import { premise } from "../tools/premise.mjs";

test("blocks local operations and credential files even when force-added", () => {
  for (const file of ["AGENTS.md", "docs/HISTORY.md", ".env.local", "app/.dev.vars", "compute.json", "nested/hosts.json", "keys/user.pem"]) {
    assert.equal(inspect(file, Buffer.from("{}")), "private-file");
  }
  assert.equal(inspect("image.png", Buffer.from([1, 0, 3])), "unreviewed-binary");
});

test("matches synthetic credentials, machine identifiers and local rules without returning values", () => {
  for (const value of ["ghp_" + "a".repeat(30), "worker." + "tail1234.ts.net"]) { // public-leak: ok (synthetic fixtures)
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
  const { delimiter, join } = await import("node:path");
  const { execFileSync } = await import("node:child_process");
  const dir = mkdtempSync(join(tmpdir(), "privacy-"));
  const file = join(dir, "rules.json");
  writeFileSync(file, JSON.stringify({ rules: [{ id: "local-context", kind: "personal", source: "openark|jgengine" }, { id: "ip-vps-test", kind: "machine", source: "198\\.51\\.100\\.77" }] }));
  // public-leak's rules.json sits beside it: both files are read, as the door reads them.
  const boxFile = join(dir, "public-leak-rules.json");
  writeFileSync(boxFile, JSON.stringify({ rules: [{ id: "box-name", kind: "machine", source: "\\bsample-box\\b", flags: "i" }] }));
  const probe = `import { inspect } from ${JSON.stringify(new URL("./public-audit.mjs", import.meta.url).href)};
console.log(JSON.stringify([inspect("a.md", Buffer.from("OpenARK and jgengine")), inspect("a.md", Buffer.from("at 198.51.100.77")), inspect("a.md", Buffer.from("ssh Sample-Box"))]));`;
  const rulesEnv = [file, join(dir, "missing.json"), boxFile].join(delimiter);
  const out = execFileSync(process.execPath, ["--input-type=module", "-e", probe], { env: { ...process.env, COMPUTE_PRIVACY_RULES: rulesEnv }, windowsHide: true }).toString();
  assert.deepEqual(JSON.parse(out), [null, "ip-vps-test", "box-name"]);
});

// The repo is public: no tracked file may name one of the owner's machines. Code names them by role (game-host,
// pool-box, door-runner; tools/compute-pool/machines.mjs) and the real names live in the untracked machines.json.
// The rules exist only on the owner's PC, so elsewhere (a contributor's clone, the door's runner) this reports "not run"
// and the check hands it to the PC's lane.
premise("machine-rules", import.meta.url).gate(test)("no tracked file names one of the owner's machines (local machine rules)", () => {
  const found = trackedMachineFindings(localRules());
  assert.deepEqual(found, [], `name the machine by its role (tools/compute-pool/machines.mjs); its real name belongs in machines.json:\n${found.map((f) => `  ${f.where} [${f.rule}]`).join("\n")}`);
});

test("trackedMachineFindings reports where and which rule, never the matching text", () => {
  const found = trackedMachineFindings([{ id: "probe", re: /trackedMachineFindings reports where/ }]);
  assert.ok(found.some((f) => f.where.startsWith("scripts/privacy.test.mjs:") && f.rule === "probe"), JSON.stringify(found));
  for (const f of found) assert.deepEqual(Object.keys(f).sort(), ["rule", "where"]);
});
