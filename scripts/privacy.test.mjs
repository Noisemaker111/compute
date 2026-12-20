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
  for (const value of ["ghp_" + "a".repeat(30), "build-box-" + "abcdef", "billingAccounts/" + ["ABC123", "ABC123", "ABC123"].join("-")]) {
    const result = inspect("src/main.ts", Buffer.from(value), GENERIC_LEAK_RULES);
    assert.ok(result && !result.includes(value));
  }
  const rules = [{ id: "local", re: /sample-owner/i }];
  assert.equal(inspect("sample-owner.ts", Buffer.from("ok"), rules), "local");
  assert.equal(inspect("readme.md", Buffer.from("sample-owner"), rules), "local");
  assert.equal(inspect("docs/setup.md", Buffer.from("https://example.com")), null);
});
