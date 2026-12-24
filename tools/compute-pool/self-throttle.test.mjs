import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync, mkdirSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { scanLines, scanAll, repoKey, taskSites } from "./self-throttle.mjs";
import { winJobLimits } from "./host-guard.mjs";
import { startLines } from "./supervise.mjs";

const row = (rel, text) => ({ rel, line: 1, text });

test("a planted `start /low` in another repo's script fails; the same line in compute's supervisor is compute's own", () => {
  assert.equal(scanLines("jgengine", [row("scripts/gate.cmd", "start /low /wait node scripts/check.mjs")]).length, 1);
  assert.equal(scanLines("compute", [row("tools/compute-supervise-blood/sys_shim.c", "BELOW_NORMAL_PRIORITY_CLASS")]).length, 0);
  assert.equal(scanLines("compute", [row("tools/compute-pool/inputs.mjs", `"nice -n 10 python3 -c"`)]).length, 1, "compute outside its enforcement files is held to the rule too");
  assert.equal(scanLines("compute", [row("tools/compute-pool/host-guard.mjs", 'const cpuPct = envPct(env, "COMPUTE_WIN_CPU_CAP_PCT", dials.cpuCapPct, 10, 100);')]).length, 1, "the pool-job cap is no longer compute's own");
  assert.equal(scanLines("compute", [row("tools/compute-pool/work-split.mjs", '{"cpuPct":100,"workCpuPct":40}')]).length, 1, "the 40% work cap beside T3");
});

test("each mechanism is caught: priority classes, nice, Job Object caps, own cap env", () => {
  const lines = [
    "$p.PriorityClass = 'Idle'",
    "os.setPriority(pid, 19)",
    "RUSTFLAGS=x nice -n 5 cargo build",
    "ControlFlags = JOB_OBJECT_CPU_RATE_CONTROL_ENABLE | JOB_OBJECT_CPU_RATE_CONTROL_HARD_CAP,",
    'Environment.GetEnvironmentVariable("COMPUTE_WIN_CPU_CAP_PCT")',
  ];
  for (const l of lines) assert.equal(scanLines("other", [row("x.ts", l)]).length >= 1, true, l);
});

test("systemd CPU caps are caught: a quota, an idle or numeric weight, systemd-run -p CPU...; an empty reset is not a cap", () => {
  const caps = [
    "CPUQuota=50%",
    "CPUWeight=idle",
    'systemctl("set-property", "--runtime", SLICE, "CPUWeight=1", "IOWeight=1")',
    "systemd-run --user --scope -p CPUQuota=200% -- make",
    '...(has("cpu") ? ["-p", `CPUQuota=${q}%`] : []),',
    '"CPUQuota=" + ceil.cpuQuotaPct + "%",',
  ];
  for (const l of caps) assert.equal(scanLines("other", [row("x.ts", l)]).length, 1, l);
  assert.equal(scanLines("other", [row("x.ts", 'run("systemctl", ["set-property", "--runtime", s, "CPUQuota=", "MemoryMax=infinity"]);')]).length, 0);
  // compute's own game-host share passes (on purpose); the same line in another repo does not
  assert.equal(scanLines("compute", [row("tools/compute-pool/host-share.mjs", "CPUWeight=idle")]).length, 0);
});

test("prose, comments, marked lines and look-alikes pass", () => {
  assert.equal(scanLines("other", [row("docs/PERF.md", "ran under nice -n 19")]).length, 0);
  assert.equal(scanLines("other", [row("x.cs", "// Priority stays Normal: BELOW_NORMAL choked live chats")]).length, 0);
  assert.equal(scanLines("other", [row("x.sh", 'cat "$dir/cpu.max" # self-throttle: ok (reads it for a status line)')]).length, 0);
  assert.equal(scanLines("other", [row("x.rs", "self.before = cpu.max(gpu);")]).length, 0);
});

test("a real repo: clean passes, a planted `start /low` fails, removing it passes again", () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "self-throttle-"));
  const repo = path.join(root, "planted");
  mkdirSync(repo);
  const git = (...a) => execFileSync("git", ["-C", repo, ...a], { encoding: "utf8", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } });
  try {
    git("init", "-q");
    writeFileSync(path.join(repo, "gate.cmd"), "node scripts/check.mjs\n");
    git("add", "-A");
    assert.equal(scanAll([root], []).sites.length, 0);
    writeFileSync(path.join(repo, "gate.cmd"), "start /low /wait node scripts/check.mjs\r\n"); // CRLF, as .cmd files are
    git("add", "-A");
    const planted = scanAll([root], []).sites;
    assert.equal(planted.length, 1);
    assert.equal(planted[0].what, "start /low");
    writeFileSync(path.join(repo, "gate.cmd"), "node scripts/check.mjs\n");
    git("add", "-A");
    assert.equal(scanAll([root], []).sites.length, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("reading a limit, tests, translations, declarations and checkers' regexes pass; writing a limit fails", () => {
  const pass = [
    row("crates/x/src/system.rs", 'cgroup_cpu_cores: cgroup("cpu.max").and_then(|t| parse_cgroup_cpu(&t)),'),
    row("tools/ci/cargo_jobs.py", 'v2 = read(cgroup / "cpu.max")'),
    row("launcher/lang/af.json", '"For example nice -n 5": "Byvoorbeeld nice -n 5",'),
    row("launcher/src/launch_page.rs", '"For example nice -n 5",'),
    row("scripts/gate.test.ts", "expect(run('start /low x')).toThrow()"),
    row("src/enums.rs", "pub const JobObjectCpuRateControlInformation: i64 = 15;"),
    row("launcher/src/rust_toolchain.rs", "const BELOW_NORMAL_PRIORITY_CLASS: u32 = 0x0000_4000;"),
    row("tools/repo-check.mjs", '{ re: /\\bBELOW_NORMAL\\b/, label: "BELOW_NORMAL" },'),
  ];
  for (const r of pass) assert.equal(scanLines("other", [r]).length, 0, r.text);
  const fail = [
    row("launcher/src/rust_toolchain.rs", "cmd.creation_flags(crate::process::CREATE_NO_WINDOW | BELOW_NORMAL_PRIORITY_CLASS);"),
    row("src/stills.rs", "command.creation_flags(0x00004000 | 0x08000000);"),
    row("tools/remote.sh", '"${pin[@]}" nice -n 10 bash -c "$command" 2>&1'),
    row("setup.sh", "echo 200000 100000 > /sys/fs/cgroup/agents/cpu.max"),
  ];
  for (const r of fail) assert.equal(scanLines("other", [r]).length, 1, r.text);
});

test("one checkout per origin; a repo in the exceptions file is listed apart, with its reason", () => {
  assert.equal(repoKey("https://github.com/Noisemaker111/OpenARK.git"), "noisemaker111/openark");
  assert.equal(repoKey("git@github.com:jdx/mr-boxington"), "jdx/mr-boxington");
  const root = mkdtempSync(path.join(os.tmpdir(), "self-throttle-"));
  const env = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" };
  const mk = (dir, origin) => {
    const repo = path.join(root, dir);
    mkdirSync(repo);
    const git = (...a) => execFileSync("git", ["-C", repo, ...a], { encoding: "utf8", env });
    git("init", "-q");
    git("remote", "add", "origin", origin);
    writeFileSync(path.join(repo, "build.sh"), "nice -n 5 cargo build\n");
    git("add", "-A");
  };
  try {
    mk("parked", "https://github.com/Owner/parked.git");
    mk("parked-wt", "https://github.com/Owner/parked.git");
    mk("live", "https://github.com/Owner/live.git");
    const r = scanAll([root], [], { exceptions: [{ repo: "owner/parked", reason: "parked by Jon", owner: "later" }] });
    assert.equal(r.searched, 2, "two checkouts of one origin are one source");
    assert.deepEqual(r.sites.map((s) => s.repo), ["live"]);
    assert.equal(r.excused.length, 1);
    assert.equal(r.excused[0].reason, "parked by Jon");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("compute never hands a job on Jon's PC a CPU cap; a lower priority and low I/O only to a background job", () => {
  const wl = winJobLimits({ totalBytes: 64 * 1024 ** 3, env: { COMPUTE_WIN_CPU_CAP_PCT: "20", COMPUTE_WIN_BELOW_NORMAL: "1", COMPUTE_WIN_BG_IO: "1" }, policy: { hosts: { pc: { cpuCapPct: 35, ramCapPct: 60, threadCapPct: 25 } } } });
  assert.deepEqual(Object.keys(wl), ["ramMb"]);
  const lines = (winLimits) => startLines({ cmdline: "x", cwd: "C:/w", env: {}, baseEnv: {}, winLimits });
  assert.match(lines({ ...wl, cpuPct: 35 }), /^limits 0 \d+ 0 0$/m, "no CPU cap, even when a stale caller passes one");
  const bg = winJobLimits({ totalBytes: 64 * 1024 ** 3, env: {}, background: true });
  assert.deepEqual([bg.belowNormal, bg.bgIo], [true, true]);
  assert.match(lines(bg), /^limits 0 \d+ 1 1$/m);
  assert.deepEqual(Object.keys(winJobLimits({ env: { COMPUTE_WIN_NORMAL_PRIORITY: "1" }, background: true })), ["ramMb"]);
});

test("a scheduled task left at Task Scheduler's default priority 7 starts BelowNormal and fails; Normal, vendor and Windows' own pass", () => {
  const sites = taskSites([
    { name: "Telemetry Tagger", path: "\\", priority: 7, execute: 'conhost.exe --headless "C:\\Users\\x\\python.exe" tagger.py' },
    { name: "vps T3 tunnel", path: "\\", priority: 4, execute: "ssh.exe -N" },
    { name: "NvDriverUpdateCheckDaily", path: "\\", priority: 7, execute: '"C:\\Program Files\\NVIDIA Corporation\\nvcontainer.exe"' },
    { name: "QueueReporting", path: "\\Microsoft\\Windows\\Windows Error Reporting\\", priority: 7, execute: "wermgr.exe" },
    { name: "ROBRUN guard on", path: "\\", priority: 7, execute: "powershell.exe -File guard.ps1" },
  ]);
  assert.deepEqual(sites.map((s) => s.file), ["\\Telemetry Tagger"]);
  assert.match(sites[0].what, /priority 7 \(starts BelowNormal/);
});
