// Tests for the compute PreToolUse hook (hook.ts): heavy build/test lines move to `compute --` with their cd steps, 2>&1 and read-only filters kept; host-only, unsafe and plumbed lines pass through untouched and fast; the real process fails open.
// compute: any OS (it names ShooterGame.pdb only as fixture text, so it must not be read as a Windows-only test)
// @ts-ignore plain .mjs module
import "./test-env.mjs";
import { expect, test } from "bun:test";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { historyAgg, hookOutput, hostOnly, rewrite, splitLine, whyMove } from "./hook.ts";
import { readProven, recordProof } from "./proven.mjs";
import { logGuardEvent } from "./host-guard.mjs";

const tmp = mkdtempSync(path.join(os.tmpdir(), "compute-hook-"));
const repo = path.join(tmp, "repo");
mkdirSync(path.join(repo, ".git"), { recursive: true });
mkdirSync(path.join(repo, "app"), { recursive: true });
mkdirSync(path.join(repo, "crates", "engine"), { recursive: true });
const outside = path.join(tmp, "not-a-repo");
mkdirSync(outside);
const provenFile = path.join(tmp, "remote-proven.json");
for (let i = 0; i < 2; i++) recordProof({ repo, sig: "make all", match: true, here: {}, cloud: {} }, provenFile);
const proven = readProven(provenFile);
const histFile = path.join(tmp, "fleet", "cmd-history.jsonl");
mkdirSync(path.dirname(histFile), { recursive: true });
const row = (cmd: string, cpuS: number, procs: number, r = repo) => `${JSON.stringify({ v: 2, repo: r, cmd, userS: cpuS, kernelS: 0, procs })}\n`;
writeFileSync(histFile, row("python bench/sweep.py all", 30, 4) + row("python bench/sweep.py all", 20, 4) + row("python tools/tiny.py x", 0.2, 2) + row("bun -e 'heavy()'", 50, 200) +
  // A compound line's cost is the whole line's: it never makes its first word heavy, nor does one run, nor a light tool.
  row("make lint && bun test", 40, 300) + row("make lint && bun test", 40, 300) + row("make once", 90, 9) +
  row("cd /c/x; export MSYS_NO_PATHCONV=1; make wrapped", 12, 4) + row("cd /c/x; export MSYS_NO_PATHCONV=1; make wrapped", 12, 4) +
  row("cp a.txt b.txt", 30, 300) + row("cp a.txt b.txt", 30, 300) +
  // One-off scripts run inside compound lines the averages never read (2026-12-21: `git add -A && node scan.mjs . summary`,
  // 10,733 processes): 2 heavy runs in a row move it; one, or heavy then light, does not.
  row("git add -A && node scan.mjs . summary | head -1 > final.log", 365, 10733) + row("git status && node scan.mjs . lines | sort > /tmp/x", 8, 477) +
  row("git add -A && node once.mjs", 50, 900) +
  row("git add -A && node flip.mjs", 50, 900) + row("git add -A && node flip.mjs", 0.3, 12) +
  // A loop or an if block is control flow, not one command: its cost teaches nothing (a door loop read as `do out=$(door`).
  row("for i in 1 2; do node loop.mjs $i; done", 60, 900) + row("for i in 1 2; do node loop.mjs $i; done", 60, 900));
const seams = { proven, agg: historyAgg(histFile) };
const ev = (command: string, extra = {}) => ({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command, description: "d" }, cwd: repo, ...extra });
const moved = (c: string, cwd = repo) => rewrite(c, cwd, seams);

test("repeated measured PC work teaches the router, remote and wall-only receipts do not", () => {
  const file = path.join(tmp, "measurements", "cmd-history.jsonl");
  for (let n = 0; n < 2; n++) {
    const base = { repo, event: "os-clamp", place: "pc", wallMs: 90000 };
    logGuardEvent({ ...base, cmd: "python local_work.py", userS: 8, kernelS: 1, procs: 2 }, file);
    logGuardEvent({ ...base, cmd: "python idle.py" }, file);
    logGuardEvent({ ...base, cmd: "python other.py", place: "vps", event: "spillover", userS: 20, kernelS: 1 }, file);
  }
  const context = { agg: historyAgg(file), hostLoad: false as const };
  expect(rewrite("python local_work.py", repo, context)).toContain("compute --");
  expect(rewrite("python idle.py", repo, context)).toBeNull();
  expect(rewrite("python other.py", repo, context)).toBeNull();
  expect(rewrite("compute --here -- python local_work.py", repo, context)).toBeNull();
});

test("a coordinator reads local inputs while its ordinary build commands still move", () => {
  const script = path.join(repo, "app", "coordinator.ts");
  writeFileSync(script, "// compute: coordinator — prepares data and submits its own work\n");
  const loaded = { ...seams, hostLoad: { cpuPct: 100, ramUsedPct: 80 } };
  expect(rewrite("bun app/coordinator.ts .runs/sample", repo, loaded)).toBeNull();
  expect(rewrite("cargo test --locked", repo, loaded)).toContain("compute --");
});

test("known heavy build/test/check commands move to compute off-PC first, cd steps, 2>&1 and filters kept outside", () => {
  expect(moved("bun test")).toBe("compute -- 'bun test'");
  // Default normalizerMode is "active": PowerShell/Windows syntax & in-repo paths remap cleanly to POSIX.
  expect(moved('$env:CI="1"; bun.exe test tools\\foo.test.ts | Select-Object -Last 20')).toBe("compute -- 'CI=1 bun test tools/foo.test.ts' | Select-Object -Last 20");
  expect(moved("cargo.exe check --manifest-path crates\\engine\\Cargo.toml")).toBe("compute -- 'cargo check --manifest-path crates/engine/Cargo.toml'");
  expect(moved('"C:\\Users\\alice\\.cargo\\bin\\cargo.exe" test -p mchyper-jvmrt')).toBe("compute -- 'cargo test -p mchyper-jvmrt'"); // public-leak: ok
  expect(moved('& "C:\\Users\\alice\\.cargo\\bin\\cargo.exe" clippy -p mchyper-ir')).toBe("compute -- 'cargo clippy -p mchyper-ir'"); // public-leak: ok
  expect(moved("pnpm --filter @t3tools/web build")).toBe("compute -- 'pnpm --filter @t3tools/web build'");
  expect(moved("vp test run")).toBe("compute -- 'vp test run'");
  // windows-gnu cross-compiles natively on Linux (mingw-w64); only windows-msvc stays Windows-only in os-abstraction.mjs.
  expect(moved("cargo.exe build --target x86_64-pc-windows-gnu")).toBe("compute -- 'cargo build --target x86_64-pc-windows-gnu'");
  expect(moved("cargo.exe build --target x86_64-pc-windows-msvc")).toBeNull();
  expect(moved("node.exe --test tools\\a.test.mjs 2>&1 | Tee-Object out.log")).toBe("compute -- 'node --test tools/a.test.mjs' 2>&1 | Tee-Object out.log");
  // In explicit "log-only" mode, Windows/PowerShell syntax is NOT mutated.
  expect(rewrite('$env:CI="1"; bun.exe test tools\\foo.test.ts | Select-Object -Last 20', repo, { ...seams, normalizerMode: "log-only" })).toBeNull();
  // Linux-only commands typed on Windows automatically move to Linux via compute -- with zero os=linux tag.
  expect(rewrite("ldd target/release/server", repo, { ...seams, platform: "win32" })).toBe("compute -- 'ldd target/release/server'");
  expect(moved("cd app && bun x vitest run test/foo.test.ts 2>&1 | tail -20")).toBe("cd app && compute -- 'bun x vitest run test/foo.test.ts' 2>&1 | tail -20");
  expect(moved("cargo test -p foo")).toBe("compute -- 'cargo test -p foo'");
  expect(moved("go test ./...")).toBe("compute -- 'go test ./...'");
  expect(moved("bun scripts/check.ts")).toBe("compute -- 'bun scripts/check.ts'");
  expect(moved("bun test foo.test.ts 2>&1 | tail -20")).toBe("compute -- 'bun test foo.test.ts' 2>&1 | tail -20");
  expect(moved('cd "crates/engine" && cd .. && CI=1 RUST_LOG=warn cargo build --release 2>&1 | grep -E "error|warning" | head -50')).toBe(
    `cd "crates/engine" && cd .. && compute -- 'CI=1 RUST_LOG=warn cargo build --release' 2>&1 | grep -E "error|warning" | head -50`,
  );
  expect(moved("bun test -t 'it'\"'\"'s fine'")).toBe(`compute -- 'bun test -t '\\''it'\\''"'\\''"'\\''s fine'\\'''`);
  for (const c of ["bun run check", "bun run test:unit", "bun run build", "bun run check-types", "bunx vitest run", "npx vitest", "vitest run", "jest", "npx jest --ci", "cargo clippy --all", "cargo check", "cargo bench", "go build ./cmd/x", "go vet ./...", "./gradlew build", "gradle test", "mvn -q test", "./mvnw verify", "tsc --noEmit", "npx tsc -p .", "vite build", "npm test", "npm run build", "npm run check", "pnpm test", "pnpm build", "pytest -x", "python -m pytest", "node --test tools/x.test.mjs"])
    expect(moved(c)).toBe(`compute -- '${c}'`);
});

test("a heavy tool asked about itself stays here: version, help and tsc's config flags; verbose flags and flags after -- still move", () => {
  for (const c of ["bunx tsc --version", "npx tsc -v", "tsc --showConfig", "tsc --init", "tsc --listFilesOnly", "bun test --help", "cargo test --help", "cargo build -h", "pytest --version", "npx vitest --version", "gradle --version", "mvn --help", "go test -h", "CI=1 bunx tsc --version 2>&1 | head -1"])
    expect(moved(c)).toBeNull();
  for (const c of ["cargo test -v", "pytest -v", "go test -v ./...", "mvn -V test", "cargo test -- --help", "npm test -- --version", "tsc --noEmit -p ."])
    expect(moved(c)).toBe(`compute -- '${c}'`);
});

test("a proven command and a command heavy in this repo's history move too; light or one-liner history does not", () => {
  expect(moved("make all")).toBe("compute -- 'make all'");
  expect(moved("python bench/sweep.py all")).toBe("compute -- 'python bench/sweep.py all'"); // averaged 25 CPU-s
  expect(moved("python tools/tiny.py x")).toBeNull(); // 0.2 CPU-s
  expect(moved("bun -e 'heavy()'")).toBeNull(); // one-liners share a signature, so their history means nothing
  expect(moved("make lint")).toBeNull(); // only ever seen inside a compound line
  expect(moved("make once")).toBeNull(); // one run is not a pattern
  expect(moved("make wrapped")).toBe("compute -- 'make wrapped'"); // the shell wrapper's cd/export is not a compound
  expect(moved("cp a.txt b.txt")).toBeNull();
  expect(moved("node scan.mjs . summary")).toBe("compute -- 'node scan.mjs . summary'"); // its last 2 runs, in compound lines, were heavy
  expect(whyMove("node scan.mjs . summary", repo, seams)).toMatch(/its last 2 runs here were heavy/);
  expect(moved("node once.mjs")).toBeNull(); // one heavy run is not a pattern
  expect(moved("node flip.mjs")).toBeNull(); // its latest run was light
  expect(moved("node loop.mjs 1")).toBeNull();
  expect(moved("do node loop.mjs 1")).toBeNull();
  expect(rewrite("make all", path.join(tmp), seams)).toBeNull(); // outside any git repo: nothing to ship
});

test("portmap stays on the PC: its corpora and notes exist nowhere else", () => {
  expect(hostOnly("portmap show UWorld::Tick")).toBe("portmap");
  expect(hostOnly("cd C:/x && portmap lint --changed")).not.toBeNull();
  expect(hostOnly("cargo test -p portmap")).toBe("portmap"); // whole-word rule: building the small crate stays local too
});

test("door stays on the PC: it lands this checkout and ships the checking to its own runner", () => {
  expect(hostOnly("door")).toBe("door");
  expect(hostOnly("door --no-land")).toBe("door");
  expect(hostOnly("bun test tools/compute-pool/door.test.ts")).toBeNull();
});

test("looking at this PC never leaves it, however busy it is: only heavy work moves (Dec 21: a spilled stat printed a synced copy's mtimes, a spilled ps a Linux process table)", () => {
  const busy = { ...seams, platform: "win32", hostLoad: { cpuPct: 95, ramUsedPct: 80, at: Date.now() } };
  for (const c of [
    "stat ~/Projects/tokens-and-context/AGENTS.md",
    "stat -c '%y %n' tools/door/door.mjs",
    "ps aux",
    "ps -ef",
    "tasklist",
    "du -sh node_modules",
    "wc -l tools/compute.mjs",
    "md5sum package.json",
    "realpath ../x",
    "netstat -ano",
    "uptime",
    "python local_tool.py", // unknown work: it moves once its history says it is heavy, not because the PC is busy
  ]) expect([c, whyMove(c, repo, busy, repo)]).toEqual([c, null]);
  // Heavy work still moves off the busy PC.
  expect(whyMove("bun test", repo, busy, repo)).toBe("known heavy build/test");
  expect(whyMove("python bench/sweep.py all", repo, busy, repo)).toContain("averaged");
});

test("whyMove never moves a host-only command, even on an overloaded PC (Dec 20: `portmap status` spilled and hung)", () => {
  const busy = { ...seams, platform: "win32", hostLoad: { cpuPct: 95, ramUsedPct: 40, at: Date.now() } };
  // Heavy work moves in this setup; host-only lines never do.
  expect(whyMove("bun test", repo, busy, repo)).toBe("known heavy build/test");
  for (const c of ["portmap status", 'portmap note UWorld::Tick "swims"', "portmap show APrimalCharacter::Swim"]) expect([c, whyMove(c, repo, busy, repo)]).toEqual([c, null]);
});

test("host-only, unsafe, plumbed and non-repo lines pass through untouched", () => {
  for (const c of [
    "git status",
    "cd foo && rg bar",
    "bun -e 'console.log(1)'",
    "bun run deploy",
    "node scripts/check.mjs",
    "powershell -NoProfile -Command Get-Process",
    "compute --here bun test",
    "compute -- 'bun test'",
    "bun test &",
    "bun test $ARGS",
    "bun test `ls`",
    "bun test $(ls)",
    "bun test | xargs echo",
    "bun test --watch",
    "vitest -w",
    "bun test C:/Users/x/foo.test.ts", // public-leak: ok
    "bun test /c/Users/x/foo.test.ts",
    "cargo build --target x86_64-pc-windows-msvc.exe",
    "bun test tools/compute-pool/hook.test.ts --here",
    "COMPUTE_HOOK_OFF=1 bun test",
    "ssh build-host 'cargo test'",
    "docker build .",
    "wrangler deploy",
    "npm run dev",
  ])
    expect([c, moved(c)]).toEqual([c, null]);
  expect(moved("bun test", outside)).toBeNull(); // nothing to ship outside a git repo
  expect(hookOutput(ev("bun test"), { ...seams, env: { COMPUTE_JOB_ID: "cj-1" } })).toBe(""); // already inside a pool job
  expect(hookOutput(ev("bun test"), { ...seams, env: { COMPUTE_HOOK_OFF: "1" } })).toBe("");
  expect(hookOutput(ev("bun test", { tool_name: "Edit" }), { ...seams, env: {} })).toBe("");
});

test("compound agent lines route each heavy statement and preserve the caller's shell plumbing", () => {
  expect(moved('cd app; cargo build --locked -p server --release 2>&1 | grep -E "^(error|warning)" | head -20; ls -la target/release/server.exe'))
    .toBe('cd app; compute -- \'cargo build --locked -p server --release\' 2>&1 | grep -E "^(error|warning)" | head -20; ls -la target/release/server.exe');
  expect(moved('cd app; s=$(date +%s); cargo build 2>&1 | tail -1; echo "build $(( $(date +%s)-s ))s"; timeout 1800 ./target/iterate/server.exe --serve'))
    .toBe('cd app; s=$(date +%s); compute -- \'cargo build\' 2>&1 | tail -1; echo "build $(( $(date +%s)-s ))s"; timeout 1800 ./target/iterate/server.exe --serve');
  expect(moved("exec-sift --tail 5 -- cargo build || (time (cargo.exe build --offline))"))
    .toBe("exec-sift --tail 5 -- compute -- 'cargo build' || (time (compute -- 'cargo build --offline'))");
  expect(moved("timeout 600 node --test app/test.mjs; X=1 bun test > log 2>&1\nls log"))
    .toBe("timeout 600 compute -- 'node --test app/test.mjs'; compute -- 'X=1 bun test' > log 2>&1\nls log");
  expect(moved("cat <<'EOF'\ncargo build; bun test\nEOF\nbun test || true"))
    .toBe("cat <<'EOF'\ncargo build; bun test\nEOF\ncompute -- 'bun test' || true");
  expect(moved('FILE=app/test.ts; bun test "$FILE"; echo done'))
    .toBe('FILE=app/test.ts; compute -- \'bun test \'"$(printf \'%q\' "$FILE")"\'\'; echo done');
  expect(moved("echo `ls; cargo build`; cargo check")).toBe("echo `ls; cargo build`; compute -- 'cargo check'");
});

test("splitLine keeps a quoted Windows cd and refuses escapes inside double quotes", () => {
  expect(splitLine('cd "C:\\Users\\x\\app" && bun test')).toEqual({ cds: ["C:\\Users\\x\\app"], body: "bun test", prefix: 'cd "C:\\Users\\x\\app" && ', suffix: "" }); // public-leak: ok
  expect(splitLine('bun test -t "a\\"b"')).toBeNull();
  expect(splitLine("bun test | tail -5 && echo")).toBeNull(); // no && after a pipe
  expect(splitLine("| tail")).toBeNull();
});

test("hook output keeps the other tool inputs and adds Codex's allow only for Codex; passthrough is well under 5 ms", () => {
  const out = JSON.parse(hookOutput(ev("cargo test"), { ...seams, env: {} }));
  expect(out.hookSpecificOutput.updatedInput).toEqual({ command: "compute -- 'cargo test'", description: "d" });
  expect(out.hookSpecificOutput.permissionDecision).toBeUndefined(); // Claude Code keeps its own permission check
  expect(JSON.parse(hookOutput(ev("cargo test"), { ...seams, env: {}, codex: true })).hookSpecificOutput.permissionDecision).toBe("allow");
  const t0 = performance.now();
  for (let i = 0; i < 200; i++) {
    expect(hookOutput(ev("cd crates/engine && git status"), { ...seams, env: {} })).toBe("");
    expect(hookOutput(ev("rg foo src | head"), { ...seams, env: {} })).toBe("");
  }
  const perCall = (performance.now() - t0) / 400;
  // A ratio, not a 5 ms budget: a passthrough decision costs a small part of starting one process, measured now on the
  // same machine (so a loaded PC slows both). A decision that spawned anything would cost at least that process.
  const spawnMs = Math.min(...[0, 1, 2].map(() => {
    const s0 = performance.now();
    Bun.spawnSync([process.execPath, "-e", "0"]);
    return performance.now() - s0;
  }));
  console.log(`passthrough decision: ${perCall.toFixed(3)} ms per call; starting one bun: ${spawnMs.toFixed(1)} ms`);
  expect(perCall).toBeLessThan(spawnMs / 4);
});

// The shape a real `codex exec` turn sent (Codex 0.174, captured 2026-12-08); ids shortened.
const codexEv = (command: string) => ({
  session_id: "s",
  turn_id: "t",
  transcript_path: null,
  cwd: repo,
  hook_event_name: "PreToolUse",
  model: "m",
  permission_mode: "default",
  tool_name: "Bash",
  tool_input: { command },
  tool_use_id: "exec-1",
});

test("Codex: heavy lines come back with allow and Codex's own schema; on Windows the job is pwsh-quoted and quote-hazard bodies stay put", () => {
  const codex = (c: string, platform = "win32", extra: Record<string, unknown> = {}) => {
    const out = hookOutput(codexEv(c), { ...seams, watchRunSsh: true, env: {}, codex: true, platform, ...extra });
    return out ? JSON.parse(out).hookSpecificOutput : null;
  };
  for (const c of ["bun x vitest run", "cargo test", "go test ./...", "bun test"])
    expect(codex(c)).toEqual({ hookEventName: "PreToolUse", permissionDecision: "allow", updatedInput: { command: `compute -- '${c}'` } });
  expect(codex("cd app && bun test -t 'a b' 2>&1 | Select-Object -Last 20")?.updatedInput.command).toBe("cd app && compute -- 'bun test -t ''a b''' 2>&1 | Select-Object -Last 20");
  expect(codex("cd app && bun test -t 'a b' 2>&1 | Select-Object -Last 20", "win32", { normalizerMode: "log-only" })?.updatedInput.command).toBe("cd app && compute -- 'bun test -t ''a b''' 2>&1 | Select-Object -Last 20");
  expect(codex("bun test -t 'a b'", "linux")?.updatedInput.command).toBe(`compute -- 'bun test -t '\\''a b'\\'''`);
  expect(codex('bun test -t "a b"', "linux")?.updatedInput.command).toBe(`compute -- 'bun test -t "a b"'`);
  expect(codex("ssh build-host 'cargo test'")).toEqual({
    hookEventName: "PreToolUse",
    permissionDecision: "allow",
    updatedInput: { command: "watch-run ssh --stall 300s build-host -- 'cargo test'" },
  });
  const encoded = codex('bun test -t "a b"; Get-Content log')?.updatedInput.command;
  expect(Buffer.from(/@compute-shell:([\w-]+)/.exec(encoded)?.[1] ?? "", "base64url").toString()).toBe('bun test -t "a b"');
  expect(encoded.endsWith("; Get-Content log")).toBe(true);
  for (const c of ["git status", "compute --here bun test", "wrangler deploy", "bun run deploy"])
    expect([c, codex(c)]).toEqual([c, null]);
});

test("command guards: ssh remote commands wrap in watch-run ssh (even inside pool jobs), while interactive/piped/tunnel/opt-out pass through", () => {
  const call = (c: string, env: Record<string, string> = {}, platform = "win32") => {
    const out = hookOutput(ev(c), { ...seams, watchRunSsh: true, env, platform });
    return out ? JSON.parse(out).hookSpecificOutput.updatedInput.command : null;
  };
  expect(call('ssh build-host "uptime"')).toBe('MSYS_NO_PATHCONV=1 watch-run ssh --stall 300s build-host -- "uptime"');
  expect(call('ssh build-host "uptime"', {}, "linux")).toBe('watch-run ssh --stall 300s build-host -- "uptime"');
  expect(call('ssh -o StrictHostKeyChecking=no user@34.1.2.3 "ls -la"')).toBe('MSYS_NO_PATHCONV=1 watch-run ssh --stall 300s -o StrictHostKeyChecking=no user@34.1.2.3 -- "ls -la"');
  expect(call('ssh -i ~/.ssh/google_compute_engine user@34.1.2.3 "ls -la"', {}, "linux")).toBe('watch-run ssh --stall 300s -i ~/.ssh/google_compute_engine user@34.1.2.3 -- "ls -la"');
  // Safeguards stay active even inside pool jobs / when compute hook is off:
  expect(call('ssh build-host "uptime"', { COMPUTE_JOB_ID: "cj-1", COMPUTE_HOOK_OFF: "1" })).toBe('MSYS_NO_PATHCONV=1 watch-run ssh --stall 300s build-host -- "uptime"');
  // Opt-out and non-guarded ssh forms pass through untouched:
  expect(call('ssh build-host "uptime"', { COMMAND_GUARDS_OFF: "1" })).toBeNull();
  for (const c of ["ssh build-host", "echo hi | ssh build-host cat", "ssh -N -L 3776:127.0.0.1:3773 build-host"])
    expect([c, call(c)]).toEqual([c, null]);
});

test("history is read incrementally: appended rows count, a half-written last row waits", () => {
  const f = path.join(tmp, "inc", "cmd-history.jsonl");
  mkdirSync(path.dirname(f), { recursive: true });
  writeFileSync(f, row("make slow", 1, 1));
  writeFileSync(path.join(path.dirname(f), "heavy-cache.json"), JSON.stringify({ offset: 0, agg: { stale: [9, 9, 9] } })); // an older cache format is rebuilt
  expect(historyAgg(f)[`${repo.toLowerCase()}\u0000make slow`]).toEqual([1, 1, 1, 0]);
  expect(existsSync(path.join(path.dirname(f), "heavy-cache.json"))).toBe(true);
  appendFileSync(f, row("make slow", 11, 1) + row("make slow", 9, 1).slice(0, 20));
  expect(historyAgg(f)[`${repo.toLowerCase()}\u0000make slow`]).toEqual([2, 12, 2, 1]);
  appendFileSync(f, row("make slow", 9, 1).slice(20));
  expect(historyAgg(f)[`${repo.toLowerCase()}\u0000make slow`]).toEqual([3, 21, 3, 2]);
});

// Its start-up cost against bare bun is hook.perf.test.ts: a timing ratio only holds on a box running nothing else.
test("the real hook process: heavy lines come back rewritten, passthrough prints nothing, bad input fails open", async () => {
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
  const movedRun = await run(JSON.stringify(ev("bun test foo.test.ts 2>&1 | tail -20")));
  expect(JSON.parse(movedRun.out).hookSpecificOutput.updatedInput.command).toBe("compute -- 'bun test foo.test.ts' 2>&1 | tail -20");
  for (const c of ["git status", "bun run deploy"]) expect(await run(JSON.stringify(ev(c)))).toMatchObject({ out: "", code: 0 });
  for (const bad of ["not json", "", "null", '{"tool_name":"Bash","tool_input":{"command":42}}']) expect(await run(bad)).toMatchObject({ out: "", code: 0 });
});

test("from a Windows PC, a command the repo marks Windows-only stays here; the same command on Linux, or unmarked, still moves", () => {
  const w = path.join(tmp, "winrepo");
  const crate = (dir: string, name: string, extra = "") => {
    mkdirSync(path.join(w, dir, "src"), { recursive: true });
    writeFileSync(path.join(w, dir, "Cargo.toml"), `[package]\nname = "${name}"\nversion = "0.1.0"\n${extra}`);
    writeFileSync(path.join(w, dir, "src", "lib.rs"), "pub fn f() {}\n");
  };
  mkdirSync(path.join(w, ".git"), { recursive: true });
  writeFileSync(path.join(w, "Cargo.toml"), `[workspace]\nmembers = ["crates/payload", "crates/server", "crates/symbols", "crates/plain"]\n`);
  crate("crates/payload", "payload", `\n[package.metadata.game-test]\ntest-os = ["windows"]\n`);
  crate("crates/server", "server", `\n[package.metadata.game-test]\ntest-os = ["linux"]\n`);
  crate("crates/symbols", "symbols");
  writeFileSync(path.join(w, "crates", "symbols", "src", "pdb.rs"), `const P: &str = "ShooterGame.pdb";\n`);
  crate("crates/plain", "plain");
  mkdirSync(path.join(w, "tools"), { recursive: true });
  writeFileSync(path.join(w, "tools", "check.ts"), `// gate\nconst pdb = "ShooterGame.pdb";\n`);
  writeFileSync(path.join(w, "tools", "host.test.ts"), `// compute check: this PC\n`);
  writeFileSync(path.join(w, "tools", "plain.test.ts"), `// nothing special\n`);
  // Naming the artifact is not reading it: a test that writes it into a fixture says so (compute: any OS) and still moves.
  writeFileSync(path.join(w, "tools", "fixture.test.ts"), `// compute: any OS (fixture text only)\nconst p = "ShooterGame.pdb";\n`);
  writeFileSync(path.join(w, "package.json"), JSON.stringify({ scripts: { check: "bun tools/check.ts", test: "bun test tools/plain.test.ts" } }));
  const win = (c: string, cwd = w) => {
    const out = hookOutput(ev(c, { cwd }), { ...seams, env: {}, platform: "win32" });
    return out ? JSON.parse(out).hookSpecificOutput.updatedInput.command : null;
  };
  const lin = (c: string) => {
    const out = hookOutput(ev(c, { cwd: w }), { ...seams, env: {}, platform: "linux" });
    return out ? JSON.parse(out).hookSpecificOutput.updatedInput.command : null;
  };
  // Windows-only: stays on the PC, through `compute --here` (a PC slot and the Job Object ceiling), never `compute --`.
  for (const c of ["cargo test -p payload", "cargo test --package symbols", "cargo test", "cargo test --workspace", "bun run check", "bun tools/check.ts", "bun test tools/host.test.ts", "bun test", "bun test tools"])
    expect([c, win(c)]).toEqual([c, `compute --here -- '${c}'`]);
  expect(win("cargo test", path.join(w, "crates", "payload"))).toBe("compute --here -- 'cargo test'");
  expect(win("cargo build --manifest-path crates/symbols/Cargo.toml")).toBe("compute --here -- 'cargo build --manifest-path crates/symbols/Cargo.toml'");
  // A wrapper or a cd does not hide the mark (2026-12-21: `timeout 590 cargo test -p <a test-os windows crate>` went to Linux twice).
  expect(win("timeout 590 cargo test -p payload")).toBe("timeout 590 compute --here -- 'cargo test -p payload'");
  expect(win("cd crates/payload && cargo test 2>&1 | tail -5")).toBe("cd crates/payload && compute --here -- 'cargo test' 2>&1 | tail -5");
  // A light Windows-only command is left exactly as written.
  expect(win("cargo metadata --format-version 1")).toBeNull();
  // Not marked (or marked Linux-fine): still moves.
  for (const c of ["cargo test -p plain", "cargo test -p server", "bun test tools/plain.test.ts", "bun test tools/fixture.test.ts", "npm test"])
    expect([c, win(c)]).toEqual([c, `compute -- '${c}'`]);
  expect(win("cargo test", path.join(w, "crates", "plain"))).toBe("compute -- 'cargo test'");
  // On Linux there is no Windows place to keep it on: the marks change nothing.
  expect(lin("cargo test -p payload")).toBe("compute -- 'cargo test -p payload'");
});

test("a script marked `compute: here` never moves, even when a busy PC spills everything else", () => {
  const w = path.join(tmp, "hererepo");
  mkdirSync(path.join(w, ".git"), { recursive: true });
  mkdirSync(path.join(w, "tools"), { recursive: true });
  writeFileSync(path.join(w, "tools", "install.ts"), `#!/usr/bin/env bun\n// compute: here (writes this machine's global git config)\n`);
  writeFileSync(path.join(w, "tools", "other.ts"), `// nothing special\n`);
  const busy = { ...seams, env: {}, hostLoad: { cpuPct: 95, ramUsedPct: 40, at: Date.now() } };
  const run = (c: string, platform: string) => {
    const out = hookOutput(ev(c, { cwd: w }), { ...busy, platform });
    return out ? JSON.parse(out).hookSpecificOutput.updatedInput.command : null;
  };
  for (const platform of ["win32", "linux"]) {
    expect(run("bun tools/install.ts --global", platform)).toBeNull();
    expect(run("timeout 60 bun tools/install.ts", platform)).toBeNull();
  }
  // An unmarked script with no heavy history stays too (only heavy work moves); a heavy one still moves.
  expect(run("bun tools/other.ts", "win32")).toBeNull();
  expect(run("bun test", "win32")).toBe("compute -- 'bun test'");
});

test("dispatcher subcommands keep separate history signatures and shell fragments are ignored", async () => {
  const { family, signature } = await import("../command-family.ts");
  expect(signature("bun tools/openark.ts mod new compass-strip --kind ui")).toBe("bun openark.ts mod new");
  expect(signature("bun tools/openark.ts mod ui compass-strip")).toBe("bun openark.ts mod ui");
  expect(signature("bun tools/openark.ts mod check spell_book")).toBe("bun openark.ts mod check");
  expect(signature("bun tools/openark.ts mod new compass-strip")).not.toBe(signature("bun tools/openark.ts mod check spell_book"));
  expect(family("done)")).toBe("");
  expect(family("builtin shopt extglob")).toBe("");
  expect(family("{ case ${BASH_VERSINFO-}")).toBe("");
});
