// Layer-0 env-gate proof: manifestDigest LF determinism, parseVerifyJson fail-closed cases, probeLocalEnvVerify (real + mock), and evaluateEnvGate.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { evaluateEnvGate, manifestDigest, parseVerifyJson, probeLocalEnvVerify } from "./env-gate.mjs";

function makeTempDir(t) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "compute-env-gate-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("manifestDigest is deterministic, LF-normalized, trimmed, and returns null when missing", (t) => {
  const dir = makeTempDir(t);
  const lf = path.join(dir, "lf.toml");
  const crlf = path.join(dir, "crlf.toml");
  const changed = path.join(dir, "changed.toml");

  writeFileSync(lf, '[tools]\nbun = "1.4.5"\nnode = "24.24.0"\n', "utf8");
  writeFileSync(crlf, '  \r\n[tools]\r\nbun = "1.4.5"\r\nnode = "24.24.0"\r\n\r\n  ', "utf8");
  writeFileSync(changed, '[tools]\nbun = "1.4.6"\nnode = "24.24.0"\n', "utf8");

  const dLf = manifestDigest(lf);
  const dCrlf = manifestDigest(crlf);
  const dChanged = manifestDigest(changed);

  assert.match(dLf ?? "", /^sha256:[0-9a-f]{16}$/);
  assert.equal(dLf, dCrlf);
  assert.notEqual(dLf, dChanged);
  assert.equal(manifestDigest(path.join(dir, "does-not-exist.toml")), null);
});

test("parseVerifyJson parses passing and failing verify.ts --json payloads and fails closed on corruption", () => {
  const passingJson = JSON.stringify({
    ok: true,
    passed: 2,
    total: 2,
    platform: "linux-x64",
    manifest: "/opt/compute-env/mise.toml",
    results: [
      { name: "python", ok: true, path: "/usr/bin/python", got: "3.12.16", want: "= 3.12.16" },
      { name: "bun", ok: true, path: "/usr/bin/bun", got: "1.4.5", want: "= 1.4.5" },
    ],
  });
  const pass = parseVerifyJson(passingJson, 0);
  assert.equal(pass.ok, true);
  assert.equal(pass.passed, 2);
  assert.equal(pass.total, 2);
  assert.deepEqual(pass.failed, []);
  assert.equal(pass.raw.platform, "linux-x64");

  // Non-zero exit code forces ok=false even if JSON claimed ok=true.
  const nonZero = parseVerifyJson(passingJson, 1);
  assert.equal(nonZero.ok, false);
  assert.equal(nonZero.passed, 2);
  assert.equal(nonZero.total, 2);

  // Failing tool list extracted from results array.
  const failingJson = JSON.stringify({
    ok: false,
    passed: 1,
    total: 3,
    results: [
      { name: "bun", ok: true, path: "/usr/bin/bun", got: "1.4.5", want: "= 1.4.5" },
      { name: "python", ok: false, path: null, got: null, want: "= 3.12.16", problem: "not found on PATH" },
      { name: "cargo", ok: false, path: null, got: null, want: "= 1.99.1", problem: "not found on PATH" },
    ],
  });
  const fail = parseVerifyJson(failingJson, 1);
  assert.equal(fail.ok, false);
  assert.equal(fail.passed, 1);
  assert.equal(fail.total, 3);
  assert.deepEqual(fail.failed, ["python", "cargo"]);

  // Inconsistent payload claiming ok=true while passed < total fails closed.
  const lying = parseVerifyJson(
    JSON.stringify({ ok: true, passed: 1, total: 2, results: [{ name: "bun", ok: true }, { name: "go", ok: false }] }),
    0,
  );
  assert.equal(lying.ok, false);
  assert.deepEqual(lying.failed, ["go"]);

  // Corrupt JSON, empty output, zero total, missing fields all fail closed.
  for (const bad of ["", "not json", "[]", "null", "{}", JSON.stringify({ ok: true, passed: 0, total: 0, results: [] }), JSON.stringify({ ok: true, passed: 1, total: 1 })]) {
    const r = parseVerifyJson(bad, 0);
    assert.equal(r.ok, false, `expected fail-closed for: ${bad}`);
  }
});

test("probeLocalEnvVerify handles missing files, passing/failing fake runners, and runner exceptions without throwing", async (t) => {
  const emptyDir = makeTempDir(t);
  const missing = await probeLocalEnvVerify({ envDir: emptyDir });
  assert.equal(missing.ok, false);
  assert.equal(missing.digest, null);
  assert.match(missing.reason ?? "", /mise\.toml not found/);

  // Manifest present, verify.ts missing
  const dir = makeTempDir(t);
  writeFileSync(path.join(dir, "mise.toml"), '[tools]\nbun = "1.4.5"\n', "utf8");
  const expectedDigest = manifestDigest(path.join(dir, "mise.toml"));
  const noVerify = await probeLocalEnvVerify({ envDir: dir });
  assert.equal(noVerify.ok, false);
  assert.equal(noVerify.digest, expectedDigest);
  assert.match(noVerify.reason ?? "", /verify\.ts not found/);

  // Both present: fake runner succeeds
  writeFileSync(path.join(dir, "verify.ts"), "// stub\n", "utf8");
  const seenCalls = [];
  const pass = await probeLocalEnvVerify({
    envDir: dir,
    bunBin: "/fake/bun",
    run: async (cmd, args) => {
      seenCalls.push([cmd, args]);
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          ok: true,
          passed: 17,
          total: 17,
          results: Array.from({ length: 17 }, (_, i) => ({ name: `tool-${i}`, ok: true })),
        }),
        stderr: "",
      };
    },
  });
  assert.equal(pass.ok, true);
  assert.equal(pass.digest, expectedDigest);
  assert.equal(pass.passed, 17);
  assert.equal(pass.total, 17);
  assert.deepEqual(pass.failed, []);
  assert.equal(seenCalls[0][0], "/fake/bun");
  assert.ok(seenCalls[0][1].includes("--json"));

  // Fake runner returns failing verify.ts exit 1 with structured JSON
  const fail = await probeLocalEnvVerify({
    envDir: dir,
    run: () => ({
      exitCode: 1,
      stdout: JSON.stringify({
        ok: false,
        passed: 15,
        total: 17,
        results: [
          { name: "python", ok: false, problem: "not found on PATH" },
          { name: "go", ok: false, problem: "got 1.22.0, manifest pins 1.27.5" },
        ],
      }),
      stderr: "",
    }),
  });
  assert.equal(fail.ok, false);
  assert.equal(fail.digest, expectedDigest);
  assert.equal(fail.passed, 15);
  assert.equal(fail.total, 17);
  assert.deepEqual(fail.failed, ["python", "go"]);
  assert.match(fail.reason ?? "", /python, go/);

  // Runner throws: never throws out of probeLocalEnvVerify
  const crashed = await probeLocalEnvVerify({
    envDir: dir,
    run: () => {
      throw new Error("spawn EACCES");
    },
  });
  assert.equal(crashed.ok, false);
  assert.match(crashed.reason ?? "", /EACCES/);
});

test("probeLocalEnvVerify runs a real verifier with the selected manifest", async (t) => {
  const envDir = makeTempDir(t);
  const manifest = path.join(envDir, "mise.toml");
  writeFileSync(manifest, "[tools]\n");
  writeFileSync(path.join(envDir, "verify.ts"), `
    import { existsSync } from "node:fs";
    const [flag, file, format] = process.argv.slice(2);
    if (flag !== "--manifest" || !existsSync(file) || format !== "--json") process.exit(2);
    console.log(JSON.stringify({ ok: true, passed: 1, total: 1, failed: [] }));
  `);
  const res = await probeLocalEnvVerify({ envDir });
  assert.equal(res.digest, manifestDigest(manifest));
  assert.match(res.digest ?? "", /^sha256:[0-9a-f]{16}$/);
  assert.ok(res.total > 0, `expected verify.ts to check some tools, got ${res.total}`);
  assert.equal(res.passed + res.failed.length, res.total, `passed + failed must equal total: ${JSON.stringify(res)}`);
  assert.equal(res.ok, res.failed.length === 0, `ok must match failed.length === 0: ${JSON.stringify(res)}`);
  assert.ok(!Number.isNaN(Date.parse(res.checkedAt)));
});

test("evaluateEnvGate enforces pass/fail/missing/digest-mismatch deterministically", () => {
  assert.deepEqual(evaluateEnvGate(null), { ok: false, reason: "env/verify.ts not reported" });
  assert.deepEqual(evaluateEnvGate(undefined), { ok: false, reason: "env/verify.ts not reported" });

  const failedWithTools = evaluateEnvGate({
    ok: false,
    digest: "sha256:0123456789abcdef",
    passed: 15,
    total: 17,
    failed: ["python", "cargo"],
    checkedAt: "2026-12-10T00:00:00Z",
  });
  assert.equal(failedWithTools.ok, false);
  assert.match(failedWithTools.reason ?? "", /^env\/verify\.ts failed \(python, cargo\)$/);

  const failedWithReason = evaluateEnvGate({
    ok: false,
    digest: null,
    passed: 0,
    total: 0,
    failed: [],
    checkedAt: "2026-12-10T00:00:00Z",
    reason: "mise.toml not found",
  });
  assert.equal(failedWithReason.ok, false);
  assert.match(failedWithReason.reason ?? "", /^env\/verify\.ts failed \(mise\.toml not found\)$/);

  const verified = {
    ok: true,
    digest: "sha256:0123456789abcdef",
    passed: 17,
    total: 17,
    failed: [],
    checkedAt: "2026-12-10T00:00:00Z",
  };
  assert.deepEqual(evaluateEnvGate(verified), { ok: true, reason: null });
  assert.deepEqual(evaluateEnvGate(verified, "sha256:0123456789abcdef"), { ok: true, reason: null });

  const mismatch = evaluateEnvGate(verified, "sha256:fedcba9876543210");
  assert.equal(mismatch.ok, false);
  assert.match(mismatch.reason ?? "", /^manifest digest mismatch \(got sha256:0123456789abcdef, want sha256:fedcba9876543210\)$/);
});
