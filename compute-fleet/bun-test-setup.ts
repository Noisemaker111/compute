// The unit tests run on Bun's own runner. It reads `vitest` imports, but lacks three helpers the worker tests use.
import { execFileSync } from "node:child_process";
import { jest, setSystemTime, vi } from "bun:test";

// Tests assert local clock text ("3:38 PM"): one zone everywhere, so a UTC runner reads what the owner's PC reads.
process.env.TZ = "America/New_York";
execFileSync("node", ["scripts/bundle-agent.mjs"], { cwd: import.meta.dirname, stdio: ["ignore", "ignore", "inherit"] });

const flush = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
};

Object.assign(vi, {
  setSystemTime,
  getTimerCount: (vi as { getTimerCount?: () => number }).getTimerCount ?? jest.getTimerCount,
  // One millisecond at a time, so a timer scheduled by a promise callback fires inside the same advance.
  advanceTimersByTimeAsync: async (ms: number) => {
    await flush();
    for (let t = 0; t < ms; t++) {
      vi.advanceTimersByTime(1);
      if (t % 1000 === 999) await flush();
    }
    await flush();
  },
});
