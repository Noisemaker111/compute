// The compute PreToolUse hook runs before every agent shell call, so its process must cost close to bun's own start-up.
// A wall-time ratio, so it runs alone: the door skips *.perf.test.ts (it runs tests in parallel), the after-land suite
// (scripts/check.mjs) runs it with nothing else on the box.
// @ts-ignore plain .mjs module
import "./test-env.mjs";
import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const tmp = mkdtempSync(path.join(os.tmpdir(), "compute-hook-perf-"));
const repo = path.join(tmp, "repo");
mkdirSync(path.join(repo, ".git"), { recursive: true });
mkdirSync(path.join(repo, "app"), { recursive: true });
const histFile = path.join(tmp, "fleet", "cmd-history.jsonl");
mkdirSync(path.dirname(histFile), { recursive: true });
writeFileSync(histFile, "");
const provenFile = path.join(tmp, "remote-proven.json");
const ev = (command: string) => ({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command, description: "d" }, cwd: repo });

test("the real hook process costs close to bun's own start-up", async () => {
  const run = async (stdin: string) => {
    const t0 = performance.now();
    const p = Bun.spawn(["bun", path.join(import.meta.dir, "hook.ts")], {
      stdin: new TextEncoder().encode(stdin),
      stdout: "pipe",
      env: { ...process.env, COMPUTE_PROVEN_FILE: provenFile, COMPUTE_CMD_HISTORY: histFile, COMPUTE_JOB_ID: "", COMPUTE_HOOK_OFF: "" },
    });
    const out = await new Response(p.stdout).text();
    return { out, code: await p.exited, ms: performance.now() - t0 };
  };
  await run("{}"); // warm bun's transpile cache so the timings below are what every later call costs
  // A ratio, not a 100 ms budget: the hook process costs about 1.5x a bare `bun -e 0` (59 vs 39 ms idle, 2026-12-14),
  // timed in turns with it so load slows both alike; a hook that spawned git or read all history would not fit in 2.5x.
  const bare = async () => {
    const s0 = performance.now();
    await Bun.spawn([process.execPath, "-e", "0"], { stdout: "ignore" }).exited;
    return performance.now() - s0;
  };
  const hookMs: number[] = [];
  const bareMs: number[] = [];
  for (let i = 0; i < 3; i++) {
    const timed = await run(JSON.stringify(ev("cd app && bun x vitest run 2>&1 | tail -20")));
    expect(timed.out).toContain("compute --");
    hookMs.push(timed.ms);
    bareMs.push(await bare());
  }
  console.log(`hook process: ${Math.min(...hookMs).toFixed(0)} ms; bare bun: ${Math.min(...bareMs).toFixed(0)} ms`);
  expect(Math.min(...hookMs)).toBeLessThan(2.5 * Math.min(...bareMs));
});
