// Pure-part tests for latency.ts: stderr-line parser, stats, budget verdicts, --cli splitting.
import { describe, expect, test } from "bun:test";
import {
  BUDGET_MS,
  READ_COMMANDS,
  budgetForKind,
  jobVerdict,
  lastLines,
  NATIVE_HELPERS,
  nativeHelperProblems,
  overFloorMs,
  parseJobStderr,
  PROBE_FILES,
  probeState,
  realProbeFiles,
  readVerdict,
  splitCommandPrefix,
  stats,
} from "./latency.ts";
import { premise } from "../tools/premise.mjs";

const SAMPLE = `[+   1.5s] compute: history: 1 run(s) of \`echo hi\`; uses ~1 cores
[+   1.5s] compute: passed over pc: --cloud never uses the local PC
[+   1.8s] compute: cj-048698 -> boat:new: new Boat large VM (8 vCPU, 16 GB) from paid plan hours (491 h left), $0 extra (~13.9 s, p50 of 1 run(s) there)
[+   9.5s] compute: boat: large VM bx_6crnbxde (pool-warm-large-048698, from base-image-v1) ready in 6.3 s, TTL 0.5 h
[+  17.8s] compute: connected and synced in 7.9 s; running
[+  18.0s] hi
[+  18.4s] compute: kept Boat VM bx_6crnbxde warm (reused by next job; auto-reaped after 10m idle or 30m TTL)
[+  18.4s] compute: exit 0 on boat:bx_6crnbxde (large) in 18.4 s, dependencies 0.2 s, command 0.0 s
[+  18.4s] compute: receipt: $0.00 extra (Boat large, ~0.009 plan h, worth ~$0.000) for 16.5 s held`;

describe("native helper guard", () => {
  const fs = require("node:fs") as typeof import("node:fs");
  const os = require("node:os") as typeof import("node:os");
  const path = require("node:path") as typeof import("node:path");
  const tree = (t: number) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "latency-helpers-"));
    for (const h of NATIVE_HELPERS) for (const f of h.sources) {
      fs.mkdirSync(path.dirname(path.join(root, f)), { recursive: true });
      fs.writeFileSync(path.join(root, f), "src");
      fs.utimesSync(path.join(root, f), t, t);
    }
    return root;
  };
  const build = (root: string, exe: string, t: number) => {
    fs.mkdirSync(path.dirname(path.join(root, exe)), { recursive: true });
    fs.writeFileSync(path.join(root, exe), "MZ");
    fs.utimesSync(path.join(root, exe), t, t);
  };

  test("a Windows checkout without the built exes refuses to score", () => {
    const root = tree(1_000_000);
    try {
      const p = nativeHelperProblems(root, "win32");
      expect(p.map((l) => l.split(" is missing; build it with ")[0])).toEqual(NATIVE_HELPERS.map((h) => h.exe));
      expect(p.join()).not.toContain("undefined");
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });

  test("an exe older than any of its sources is stale; built after them passes; Linux never needs them", () => {
    const root = tree(1_000_000);
    try {
      for (const h of NATIVE_HELPERS) build(root, h.exe, 2_000_000);
      expect(nativeHelperProblems(root, "win32")).toEqual([]);
      fs.utimesSync(path.join(root, "tools/compute/watch.cs"), 3_000_000, 3_000_000);
      expect(nativeHelperProblems(root, "win32")).toEqual(["tools/compute/pc-probe.exe is older than tools/compute/watch.cs; rebuild it with tools\\compute\\build.cmd"]);
      expect(nativeHelperProblems(root, "linux")).toEqual([]);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });
});

describe("parseJobStderr", () => {
  test("parses the captured sample: place, exit, command time, created", () => {
    const p = parseJobStderr(SAMPLE);
    expect(p.place).toBe("boat:bx_6crnbxde (large)");
    expect(p.exitCode).toBe(0);
    expect(p.totalSeconds).toBe(18.4);
    expect(p.dependenciesSeconds).toBe(0.2);
    expect(p.commandSeconds).toBe(0.0);
    expect(p.commandLabel).toBe("command");
    expect(p.created).toBe(true);
    expect(p.reusedWarm).toBe(false);
  });

  test("parses the worker variant and reusing warm", () => {
    const text = [
      "[+   0.1s] compute: reusing warm vps:game-host",
      "[+   2.0s] compute: exit 0 on vps:game-host in 1.9 s, worker 1.2 s",
    ].join("\n");
    const p = parseJobStderr(text);
    expect(p.place).toBe("vps:game-host");
    expect(p.commandSeconds).toBe(1.2);
    expect(p.commandLabel).toBe("worker");
    expect(p.reusedWarm).toBe(true);
    expect(p.created).toBe(false);
  });

  test("missing exit line leaves fields null", () => {
    const p = parseJobStderr("nothing here\n");
    expect(p.place).toBeNull();
    expect(p.exitCode).toBeNull();
    expect(p.commandSeconds).toBeNull();
  });
});

describe("stats", () => {
  test("min and median, odd and even counts, input not mutated", () => {
    expect(stats([30, 10, 20])).toEqual({ min: 10, median: 20, count: 3 });
    expect(stats([40, 10, 30, 20])).toEqual({ min: 10, median: 25, count: 4 });
    const input = [5, 1, 9];
    stats(input);
    expect(input).toEqual([5, 1, 9]);
    expect(stats([])).toEqual({ min: 0, median: 0, count: 0 });
  });
});

describe("budgets", () => {
  test("budget table matches the spec", () => {
    expect(BUDGET_MS).toEqual({ read: 400, dryRun: 600, jobOverheadWarm: 1500, jobFirstLine: 500, jobExitTail: 150 });
    expect(budgetForKind("read")).toBe(400);
    expect(budgetForKind("dryRun")).toBe(600);
  });

  test("read verdict is ms over the node floor against budget (boundary inclusive)", () => {
    expect(overFloorMs(537, 137)).toBe(400);
    expect(readVerdict("read", 537, 137)).toEqual({ overMs: 400, budgetMs: 400, pass: true });
    expect(readVerdict("read", 538, 137).pass).toBe(false);
    expect(readVerdict("dryRun", 737, 137).pass).toBe(true);
    expect(readVerdict("dryRun", 900, 137).pass).toBe(false);
  });

  test("job overhead = wall - command time; warm budget only bites warm jobs", () => {
    const warm = parseJobStderr("[+ 1.0s] compute: reusing warm place\n[+ 2.0s] compute: exit 0 on vps:x in 1.5 s, command 0.5 s");
    expect(jobVerdict(warm, 1500)).toEqual({ overheadMs: 1000, warm: true, created: false, pass: true });
    expect(jobVerdict(warm, 2500).pass).toBe(false);
    const cold = parseJobStderr(SAMPLE); // command 0.0 s, created, not reused-warm
    const v = jobVerdict(cold, 18400);
    expect(v.overheadMs).toBe(18400);
    expect(v.pass).toBe(true); // cold creation is exempt from the warm budget
    const noCmd = parseJobStderr("no exit line");
    expect(jobVerdict(noCmd, 1000).pass).toBe(false);
  });

  test("first-line and exit-tail budgets bite every job, boundary inclusive", () => {
    const cold = parseJobStderr(SAMPLE);
    const ok = jobVerdict(cold, 1000, { firstLineMs: 500, lastLineMs: 850 });
    expect(ok).toMatchObject({ firstLineMs: 500, exitTailMs: 150, pass: true });
    expect(jobVerdict(cold, 1000, { firstLineMs: 501, lastLineMs: 900 }).pass).toBe(false);
    expect(jobVerdict(cold, 1000, { firstLineMs: 300, lastLineMs: 849 })).toMatchObject({ exitTailMs: 151, pass: false });
    expect(jobVerdict(cold, 1000, { firstLineMs: null, lastLineMs: 900 }).pass).toBe(false);
    // No edges given: the old verdict, unchanged.
    expect(jobVerdict(cold, 1000)).toEqual({ overheadMs: 1000, warm: false, created: true, pass: true });
  });
});

describe("helpers", () => {
  test("lastLines keeps the last 3 non-empty lines", () => {
    expect(lastLines("a\nb\n\nc\nd\ne\n", 3)).toEqual(["c", "d", "e"]);
    expect(lastLines("", 3)).toEqual([]);
  });

  test("splitCommandPrefix honours quotes and keeps Windows paths", () => {
    expect(splitCommandPrefix("node tools/compute.mjs")).toEqual(["node", "tools/compute.mjs"]);
    expect(splitCommandPrefix('node "C:\\Users\\me\\compute.mjs" --flag "a b"')).toEqual([
      "node",
      "C:\\Users\\me\\compute.mjs",
      "--flag",
      "a b",
    ]);
    expect(splitCommandPrefix("")).toEqual([]);
  });

  test("read command list matches the spec (12 commands, 2 dry-runs)", () => {
    expect(READ_COMMANDS.map((c) => c.name)).toEqual([
      "--help",
      "doctor",
      "status --fast",
      "ps",
      "why last",
      "pick cpu",
      "pick env",
      "priority",
      "pc-sandbox status",
      "gpu status",
      "--dry-run -- echo hi",
      "--dry-run --cloud -- cargo check",
    ]);
    expect(READ_COMMANDS.filter((c) => c.kind === "dryRun")).toHaveLength(2);
  });
});

describe("probe state", () => {
  const fs = require("node:fs") as typeof import("node:fs");
  const os = require("node:os") as typeof import("node:os");
  const path = require("node:path") as typeof import("node:path");
  const fakeReal = () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "latency-real-"));
    for (const [, name] of PROBE_FILES) fs.writeFileSync(path.join(dir, name), `{"id":"real-${name}"}\n`);
    return dir;
  };

  test("every probe file is copied into a temp folder and the env points there; tokens and config stay put", () => {
    const real = fakeReal();
    fs.writeFileSync(path.join(real, "hub.json"), "{}");
    const env = { COMPUTE_STATE_DIR: real };
    expect(realProbeFiles(env)).toEqual(Object.fromEntries(PROBE_FILES.map(([k, name]) => [k, path.join(real, name)])));
    const p = probeState(env);
    try {
      expect(Object.keys(p.env).sort()).toEqual(PROBE_FILES.map(([k]) => k).sort());
      for (const [key, name] of PROBE_FILES) {
        expect(path.dirname(p.env[key])).toBe(p.dir);
        expect(fs.readFileSync(p.env[key], "utf8")).toBe(`{"id":"real-${name}"}\n`);
      }
      expect(fs.existsSync(path.join(p.dir, "hub.json"))).toBe(false);
    } finally {
      p.cleanup();
      fs.rmSync(real, { recursive: true, force: true });
    }
    expect(fs.existsSync(p.dir)).toBe(false);
  });

  test("an explicit per-file override is the real file the copy starts from", () => {
    const real = fakeReal();
    const own = path.join(real, "own-ledger.jsonl");
    fs.writeFileSync(own, '{"id":"own"}\n');
    const p = probeState({ COMPUTE_STATE_DIR: real, COMPUTE_LEDGER_FILE: own });
    try {
      expect(fs.readFileSync(p.env.COMPUTE_LEDGER_FILE, "utf8")).toBe('{"id":"own"}\n');
    } finally {
      p.cleanup();
      fs.rmSync(real, { recursive: true, force: true });
    }
  });

  // A failing pool job writes all four rows; with the probe env every one lands in the copies and the real files stay
  // byte-identical. On the owner's Windows PC --here depends on whether a game runs, so this end-to-end run is Linux's.
  premise("os=linux", import.meta.url).gate(test)("a probe job leaves the real ledgers byte-identical and writes its rows to the copies", () => {
    const real = fakeReal();
    const p = probeState({ COMPUTE_STATE_DIR: real });
    try {
      const cli = path.join(import.meta.dir, "..", "tools", "compute.mjs");
      const r = Bun.spawnSync(["node", cli, "--here", "--no-sync", "--", "echo probe; exit 3"], {
        cwd: real,
        env: { ...process.env, COMPUTE_STATE_DIR: real, COMPUTE_ALLOW_REAL_CLOUD: "0", ISSUES_OFF: "", ...p.env },
      });
      expect(r.exitCode).toBe(3);
      for (const [key, name] of PROBE_FILES) {
        expect(fs.readFileSync(path.join(real, name), "utf8")).toBe(`{"id":"real-${name}"}\n`);
        expect(fs.readFileSync(p.env[key], "utf8")).toContain("echo probe; exit 3"); // the issue ledger is rewritten whole, so not a row count
      }
    } finally {
      p.cleanup();
      fs.rmSync(real, { recursive: true, force: true });
    }
  });
});
