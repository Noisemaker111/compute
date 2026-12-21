import { test } from "node:test";
import assert from "node:assert/strict";
import { judgeGuardFiles } from "./guard-files.mjs";

test("rotated logs under their caps pass", () => {
  const v = judgeGuardFiles([{ name: "telemetry.jsonl", mb: 12 }, { name: "telemetry.jsonl.1", mb: 32 }, { name: "work-cap.jsonl", mb: 3 }, { name: "limits.json", mb: 0.001 }, { name: "work-cap.exe", mb: 2 }]);
  assert.equal(v.ok, true, v.problems.join("; "));
});

test("the never-rotated 1.2 GB telemetry file fails", () => {
  const v = judgeGuardFiles([{ name: "telemetry.jsonl", mb: 1181 }]);
  assert.equal(v.ok, false);
  assert.match(v.problems.join(), /telemetry\.jsonl is 1181 MB/);
  assert.match(v.problems.join(), /folder holds 1181 MB/);
});

test("many small files past the folder cap fail", () => {
  const files = Array.from({ length: 10 }, (_, i) => ({ name: `old-${i}.jsonl`, mb: 30 }));
  assert.equal(judgeGuardFiles(files).ok, false);
});
