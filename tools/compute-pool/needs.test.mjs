// Declared needs, machine facts and the preflight (needs.mjs, facts.mjs): one schema for --need tokens and compute.json,
// probe parsing, the placement filter, and the preflight run for real in bash against fake machines (a temp HOME with
// or without JDKs, a PATH with or without systemctl).
import "./test-env.mjs";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { buildBakeScript, declaredToolchains, scanRepoToolchains } from "./toolchains.ts";
import { describeFacts, factsFor, factsKey, parseProbe, PROBE_PS1, PROBE_SH, probePs1Args, readSeeds, recordPreflight, saveProbe } from "./facts.mjs";
import { commandPrograms, prepareBlood } from "./history.mjs";
import { commandLineTools, EXIT_PREFLIGHT, LIBRARY_TOOLS, manifestNeedTokens, needsMissing, preflightMissing, preflightScript, withPreflight } from "./needs.mjs";
import { canRepairCommand, missingDependency, recoverableInputs } from "./workspace-inputs.mjs";
import { ALLOWED_TOOLS, isAllowedJava, isAllowedTool, needsProvision, parseProvisionTimings, provisionScript, recordProvisionTiming } from "./provision.mjs";
import { buildCandidates, parseNeed } from "./place.mjs";
import { windowsBash } from "./remote.mjs";
import { buildTaskPlan } from "./tasks.mjs";
import { loadRepoProfile, profileNeedTokens } from "./profile.mjs";
import { premise } from "../premise.mjs";
// The bash probe and preflight run on Linux places (Windows uses PROBE_PS1): a Linux premise, placed there by the check.
const onLinux = premise("os=linux", import.meta.url);
const onWindows = premise("os=windows", import.meta.url);

const GAME_HOST_FACTS = parseProbe(
  ["os linux", "host game-host", "threads 8", "ramGb 62.5", "diskFreeGb 387", "systemdUser 1",
    "jdk 8 /srv/t3/.mmt/jdks/temurin-8-linux-x64/bin/java", "jdk 17 /srv/t3/.mmt/jdks/temurin-17-linux-x64/bin/java",
    "jdk 21 /usr/lib/jvm/java-21-openjdk-amd64/bin/java", "jdk 25 /srv/t3/.mmt/jdks/temurin-25-linux-x64/bin/java",
    "tool bun 1.4.5", "tool cargo 1.99.1", "tool gradle -"].join("\n"),
  { persists: true, source: "test" },
);

test("one schema: --need tokens and compute.json needs parse to the same need; unknown needs are errors", () => {
  const tokens = manifestNeedTokens({ java: [17, 21], systemd: "user", ramGb: 16, diskGb: 20, gpu: { api: "cuda", vramGb: 12 }, tools: { bun: "1.4.5", cargo: "" }, data: ["~/.mmt/packs/atm10-8.7"], quiet: true });
  assert.deepEqual(tokens, ["java=17", "java=21", "systemd=user", "ram=16", "disk=20", "gpu=cuda", "vram=12", "tool=bun@1.4.5", "tool=cargo", "data=~/.mmt/packs/atm10-8.7", "quiet"]);
  const fromManifest = parseNeed(tokens.join(","));
  const fromFlag = parseNeed("java=17+21,systemd=user,ram=16,disk=20,gpu=cuda,vram=12,tool=bun@1.4.5,tool=cargo,data=~/.mmt/packs/atm10-8.7,quiet");
  for (const k of ["java", "systemd", "ramGb", "diskGb", "gpu", "gpuApi", "vramGb", "tools", "data", "quiet"]) assert.deepEqual(fromManifest[k], fromFlag[k], k);
  assert.deepEqual(fromFlag.java, [17, 21]);
  assert.deepEqual(fromFlag.tools, { bun: "1.4.5", cargo: "" });
  assert.equal(parseNeed("data=Data/Big").data[0], "Data/Big", "data paths keep their case");
  assert.throws(() => manifestNeedTokens({ jdk: 17 }), /needs\.jdk is not a need/);
  assert.throws(() => manifestNeedTokens({ java: "17" }), /java must be a JDK major/);
  assert.throws(() => manifestNeedTokens({ systemd: "system" }), /systemd must be "user"/);
  assert.throws(() => manifestNeedTokens({ tools: { bun: "latest" } }), /tools\.bun must be a dotted version/);
  assert.throws(() => manifestNeedTokens({ data: ["../outside"] }), /data must be a list of paths/);
  assert.throws(() => parseNeed("systemd=system"), /systemd=user/);
  assert.throws(() => parseNeed("java=seventeen"), /unknown need/);
  assert.throws(() => parseNeed("javaa=17"), /unknown need/);
});

test("probe parsing: JDK majors and paths, systemd, tools present and missing, persistence", () => {
  assert.deepEqual(GAME_HOST_FACTS.jdks.map((j) => j.major), [8, 17, 21, 25]);
  assert.equal(GAME_HOST_FACTS.systemdUser, true);
  assert.equal(GAME_HOST_FACTS.tools.bun, "1.4.5");
  assert.equal(GAME_HOST_FACTS.tools.gradle, null);
  assert.equal(GAME_HOST_FACTS.threads, 8);
  assert.equal(GAME_HOST_FACTS.diskPersists, true);
  assert.match(describeFacts(GAME_HOST_FACTS), /java 8, 17, 21, 25; systemd user yes; 8 threads, 62.5 GB RAM, 387 GB free \(persists\)/);
  const win = parseProbe("os windows\nthreads 24\nsystemdUser 0\njdk 21 C:\\Program Files\\Eclipse Adoptium\\jdk-21\\bin\\java.exe\ntool cargo 1.99.1\n");
  assert.deepEqual(win.jdks, [{ major: 21, path: "C:\\Program Files\\Eclipse Adoptium\\jdk-21\\bin\\java.exe" }]);
  assert.equal(win.systemdUser, false);
});

onLinux.gate(test)("the bash probe runs here and finds a JDK by its release file without starting it", (t) => {
  const home = mkdtempSync(path.join(os.tmpdir(), "facts-home-"));
  const jdk = path.join(home, ".mmt", "jdks", "temurin-17");
  mkdirSync(path.join(jdk, "bin"), { recursive: true });
  // A java that fails if started: the probe must read `release`, not run it.
  writeFileSync(path.join(jdk, "bin", "java"), "#!/bin/sh\nexit 99\n");
  chmodSync(path.join(jdk, "bin", "java"), 0o755);
  writeFileSync(path.join(jdk, "release"), 'JAVA_VERSION="17.0.21"\n');
  const legacy = path.join(home, ".mmt", "jdks", "temurin-8");
  mkdirSync(path.join(legacy, "bin"), { recursive: true });
  writeFileSync(path.join(legacy, "bin", "java"), "#!/bin/sh\nexit 99\n");
  chmodSync(path.join(legacy, "bin", "java"), 0o755);
  writeFileSync(path.join(legacy, "release"), 'JAVA_VERSION="1.8.0_514"\n');
  const r = spawnSync("bash", ["-s"], { input: PROBE_SH, encoding: "utf8", env: { ...process.env, HOME: home, JAVA_HOME: "" } });
  assert.equal(r.status, 0, r.stderr);
  const f = parseProbe(r.stdout);
  assert.equal(f.os, process.platform === "darwin" ? "darwin" : "linux");
  assert.ok(f.threads > 0);
  for (const [major, dir] of [[17, jdk], [8, legacy]]) assert.ok(f.jdks.some((j) => j.major === major && j.path === path.join(dir, "bin", "java")), `jdk ${major}: ${r.stdout}`);
  assert.equal(typeof f.systemdUser, "boolean");
  assert.ok("git" in f.tools);
});

test("facts: seeds stand in only until a probe or bake measures the key; a failed preflight's lacks apply on top", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "facts-"));
  const seeds = readSeeds();
  for (const key of ["boat-snapshot:*", "boat-snapshot:none", "gcp-image:compute-dev-v1", "gcp-image:stock", "colab"]) assert.ok(seeds[key]?.asOf, `${key} has asOf`);
  assert.equal(factsKey("gcp", { gcpImage: "compute-dev-v1" }), "gcp-image:compute-dev-v1");
  assert.equal(factsKey("gcp", {}), "gcp-image:stock");
  assert.equal(factsKey("boat", { boatSnapshot: "" }), "boat-snapshot:none");
  assert.equal(factsKey("boat", { boatSnapshot: "compute-base-v2" }), "boat-snapshot:compute-base-v2");
  assert.deepEqual(factsFor("boat", { boatSnapshot: "compute-base-v2", dir }).jdks.map((j) => j.major), [25], "a named snapshot nothing probed reads the snapshot seed");
  assert.deepEqual(factsFor("gcp", { gcpImage: "compute-dev-v1", dir }).jdks.map((j) => j.major), [25]);
  assert.equal(factsFor("vps", { dir }), null, "the game-host is probed, never seeded");
  saveProbe("gcp-image:compute-dev-v2", { ...GAME_HOST_FACTS, jdks: [{ major: 8, path: "/usr/lib/jvm/java-8/bin/java" }, { major: 17, path: "/usr/lib/jvm/java-17/bin/java" }] }, dir);
  assert.deepEqual(factsFor("gcp", { gcpImage: "compute-dev-v2", dir }).jdks.map((j) => j.major), [8, 17], "a bake's probe is keyed by image id");
  recordPreflight("colab", ["tool bun"], { dir });
  assert.deepEqual(factsFor("colab", { dir }).lacks, ["tool bun"]);
  saveProbe("colab", parseProbe("os linux\ntool bun 1.4.5\n"), dir);
  assert.equal(factsFor("colab", { dir }).lacks, undefined, "a fresh probe clears what preflights recorded");
});

onWindows.gate(test)("the Windows PowerShell probe runs on Windows and finds real JDKs, tools and GPU", () => {
  const r = spawnSync("powershell.exe", probePs1Args(PROBE_PS1), { encoding: "utf8", windowsHide: true });
  assert.equal(r.status, 0, r.stderr);
  const f = parseProbe(r.stdout, { persists: true, source: "test" });
  assert.equal(f.os, "windows");
  assert.ok(f.threads > 0);
  assert.equal(f.systemdUser, false);
  assert.ok(f.tools.git && /^\d+\.\d+/.test(f.tools.git), `expected git version, got ${JSON.stringify(f.tools)}`);
  assert.ok(f.tools.node && /^\d+\.\d+/.test(f.tools.node), `expected node version, got ${JSON.stringify(f.tools)}`);
  if (f.tools.java) {
    assert.ok(f.jdks.length > 0, `java on PATH (${f.tools.java}) must be reflected in jdks`);
  }
});

test("needsMissing and needsProvision: non-installable constraints refuse; allowed tools fit with a provision cost", () => {
  const need = parseNeed("java=17,systemd=user");
  assert.deepEqual(needsMissing(need, GAME_HOST_FACTS), []);
  assert.deepEqual(needsProvision(need, GAME_HOST_FACTS).items, []);

  // Allowed JDK 17 is provisionable; systemd=user is non-installable and always refuses.
  const colab = readSeeds().colab;
  assert.deepEqual(needsMissing(need, colab), ["systemd user"]);
  assert.deepEqual(needsMissing(need, colab, { allowProvision: false }), ["java 17 (has none)", "systemd user"]);
  assert.equal(needsProvision(need, colab).items.length, 1);
  assert.equal(needsProvision(need, colab).items[0].key, "java=17");
  assert.ok(needsProvision(need, colab).totalSeconds > 0);

  assert.deepEqual(needsMissing(need, readSeeds()["boat-snapshot:*"]), ["systemd user"]);
  assert.deepEqual(needsMissing(need, readSeeds()["gcp-image:compute-dev-v1"]), ["systemd user (never probed)"]);
  assert.match(needsMissing(need, null).join("; "), /^systemd user \(no probed facts/);

  // Allowed tool upgrade (bun >= 1.5) is provisionable; disallowed tool (gradle) or disallowed JDK (java=7) refuses.
  assert.deepEqual(needsMissing(parseNeed("tool=bun@1.5"), GAME_HOST_FACTS), []);
  assert.equal(needsProvision(parseNeed("tool=bun@1.5"), GAME_HOST_FACTS).items[0].key, "tool=bun@1.5");
  assert.deepEqual(needsMissing(parseNeed("tool=gradle"), GAME_HOST_FACTS), ["tool gradle"]);
  assert.deepEqual(needsMissing(parseNeed("java=7"), GAME_HOST_FACTS), ["java 7 (has 8, 17, 21, 25)"]);
  assert.deepEqual(needsMissing(parseNeed("tool=unprobed-thing"), GAME_HOST_FACTS), [], "a tool the probe never looked for is the preflight's to check");
  // A failed preflight recorded in facts.lacks still refuses the place so retries move elsewhere.
  assert.deepEqual(needsMissing(parseNeed("java=17"), { ...GAME_HOST_FACTS, lacks: ["java 17"] }), ["java 17 (has 8, 17, 21, 25)"]);
  assert.deepEqual(needsMissing(parseNeed("cpu"), null), [], "a job that declares nothing is never refused for missing facts");

  // Single allowed-tool catalog checks.
  assert.equal(isAllowedJava(17), true);
  assert.equal(isAllowedJava(7), false);
  assert.equal(isAllowedTool("bun", "1.4.5"), true);
  assert.equal(isAllowedTool("cargo", "1.99.1"), true);
  assert.equal(isAllowedTool("gradle", ""), false);
  assert.ok(ALLOWED_TOOLS.java.allowedMajors.includes(25));
});

const vps = (o = {}) => ({ reachable: true, cores: 8, cpuPct: 10, ramAvailGb: 40, diskFreeGb: 300, load1: 1, ...o });
const colabUp = { available: true, sessions: [] };
const BOAT_BILLING = { plan: "box_20", planEnd: "2030-06-01T14:30:00.000Z", planHoursLeft: 550, planHours: 555, cancelsAtEnd: true, walletUsd: 5, keepGoing: false, nextStartUsd: 0, canStart: true, blocked: null, startsLeftToday: 200, types: { small: true, default: true, large: true, xlarge: false } };
const BASH = (process.platform === "win32" ? windowsBash() : null) || spawnSync("bash", ["-c", "command -v bash"], { encoding: "utf8" }).stdout?.trim() || "bash";

test("placement: allowed tools provision instead of refusing; systemd=user still narrows to game-host/fleet with user systemd", () => {
  const seeds = readSeeds();
  const javaOnly = parseNeed("java=17");
  const javaAndSystemd = parseNeed("java=17,systemd=user");
  const poolBoxNode = {
    id: "worker-east", label: "pool-box", online: true,
    hardware: { platform: "linux", cores: 12, ramTotalGb: 47, diskTotalGb: 200 },
    telemetry: { ramFreeGb: 40, diskFreeGb: 180 },
    limits: { enabled: true, maxCores: 12, maxRamGb: 42, maxCpuPct: 100 },
    caps: ["workspace", "outs"],
    facts: parseProbe("os linux\nhost pool-box\nthreads 12\nramGb 47\ndiskFreeGb 180\nsystemdUser 1\ntool git 2.43.0\n"),
  };

  // --need java=17 places on Boat, GCP, Colab, and pool-box (even with cmd "java -version" on Colab lacking java).
  const fluid = buildCandidates(javaOnly, {
    vps: { reachable: false }, colab: colabUp, pc: null, cmd: "java -version",
    boat: { available: true, billing: BOAT_BILLING, sandboxes: [] }, now: Date.parse("2026-12-14T12:00:00Z"), gcp: { available: true },
    fleetNodes: [poolBoxNode],
    facts: { boat: seeds["boat-snapshot:*"], gcp: seeds["gcp-image:compute-dev-v1"], colab: seeds.colab },
  });
  assert.deepEqual(fluid.candidates.map((c) => c.place), ["boat:new", "fleet:worker-east", "colab:new"]);
  for (const c of fluid.candidates) {
    assert.equal(c.provision?.[0]?.key, "java=17", c.place);
    assert.ok(c.provisionS > 0, c.place);
    assert.match(c.why, /will provision java 17/, c.place);
  }

  // --need java=17,systemd=user STILL narrows strictly to game-host and pool-box (both have systemdUser: true).
  const narrowed = buildCandidates(javaAndSystemd, {
    vps: vps(), colab: colabUp, pc: null,
    boat: { available: true, billing: BOAT_BILLING, sandboxes: [] }, now: Date.parse("2026-12-14T12:00:00Z"), gcp: { available: true },
    fleetNodes: [poolBoxNode],
    facts: { vps: GAME_HOST_FACTS, boat: seeds["boat-snapshot:*"], gcp: seeds["gcp-image:compute-dev-v1"], colab: seeds.colab },
  });
  assert.deepEqual(narrowed.candidates.map((c) => c.place), ["vps", "fleet:worker-east"]);
  assert.equal(narrowed.candidates[0].provision, undefined, "game-host already has java 17");
  assert.equal(narrowed.candidates[1].provision?.[0]?.key, "java=17", "pool-box has systemd=user and will provision java 17");
  assert.ok(narrowed.notes.some((n) => /^boat:new: lacks systemd user$/.test(n)), narrowed.notes.join("\n"));
  assert.ok(narrowed.notes.some((n) => /^gcp: .*permanently disabled in code/i.test(n)), narrowed.notes.join("\n"));
  assert.ok(narrowed.notes.some((n) => /^colab:new: lacks systemd user$/.test(n)), narrowed.notes.join("\n"));

  // A job with no declared needs places as before, facts or not.
  assert.deepEqual(buildCandidates(parseNeed("cpu"), { vps: vps(), colab: colabUp, pc: null, facts: { colab: seeds.colab } }).candidates.map((c) => c.place), ["vps", "colab:new"]);
});

/** Runs a preflight in bash with HOME and PATH of a fake machine; returns { code, ms, missing }. */
function runPreflight(script, { home, path: p }) {
  const t0 = performance.now();
  // stdin from /dev/null, not Node's default socketpair: Debian's bash takes a socket on stdin for "run by sshd" and
  // sources /etc/bash.bashrc, which on Boat prepends /usr/local/cargo/bin and broke the fake machine's PATH.
  const r = spawnSync(BASH, ["-c", `${script}\necho RAN`], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: { HOME: home, PATH: p, JAVA_HOME: "" } });
  return { code: r.status, ms: performance.now() - t0, missing: preflightMissing(r.stderr), stderr: r.stderr, ran: r.stdout.includes("RAN") };
}

onLinux.gate(test)("preflight: fails before the command starts on a machine lacking java 17 and user systemd, naming both; passes where both exist", (t) => {
  const need = parseNeed("java=17,systemd=user");
  const script = preflightScript(need);
  const bare = mkdtempSync(path.join(os.tmpdir(), "pf-bare-"));
  const bin = path.join(bare, "bin");
  mkdirSync(bin);
  for (const tool of ["sed", "awk", "sort", "cut", "tr", "readlink", "dirname", "id", "cat"]) {
    const real = spawnSync("bash", ["-c", `command -v ${tool}`], { encoding: "utf8" }).stdout.trim();
    if (real) writeFileSync(path.join(bin, tool), `#!/bin/sh\nexec ${real} "$@"\n`, { mode: 0o755 });
  }
  const miss = runPreflight(script, { home: bare, path: bin });
  assert.equal(miss.code, EXIT_PREFLIGHT, miss.stderr);
  assert.equal(miss.ran, false, "the long command never starts");
  assert.deepEqual(miss.missing, ["java 17", "systemd user"]);
  // "Fast" is the event above: the long command never started. The time is logged, not judged (a 10 s budget was load).
  t.diagnostic(`preflight refused in ${miss.ms} ms`);

  // A machine with JDK 17 (release file) and a systemctl that answers for --user.
  const good = mkdtempSync(path.join(os.tmpdir(), "pf-good-"));
  const jdk = path.join(good, ".mmt", "jdks", "temurin-17");
  mkdirSync(path.join(jdk, "bin"), { recursive: true });
  writeFileSync(path.join(jdk, "bin", "java"), "#!/bin/sh\nexit 99\n", { mode: 0o755 });
  writeFileSync(path.join(jdk, "release"), 'JAVA_VERSION="17.0.21"\n');
  writeFileSync(path.join(bin, "systemctl"), '#!/bin/sh\n[ "$1" = --user ] && [ "$2" = show-environment ]\n', { mode: 0o755 });
  const ok = runPreflight(script, { home: good, path: bin });
  assert.equal(ok.code, 0, ok.stderr);
  assert.equal(ok.ran, true);
  assert.equal(ok.stderr, "");
});

onLinux.gate(test)("preflight: tools with minimum versions, data after setup, and a job that declares nothing", (t) => {
  const home = mkdtempSync(path.join(os.tmpdir(), "pf-tools-"));
  const bin = path.join(home, "bin");
  mkdirSync(bin);
  for (const tool of ["grep", "head", "sort", "printf"]) {
    const real = spawnSync("bash", ["-c", `command -v ${tool}`], { encoding: "utf8" }).stdout.trim();
    if (real) writeFileSync(path.join(bin, tool), `#!/bin/sh\nexec ${real} "$@"\n`, { mode: 0o755 });
  }
  writeFileSync(path.join(bin, "bun"), "#!/bin/sh\necho 1.4.5\n", { mode: 0o755 });
  const r = runPreflight(preflightScript(parseNeed("tool=bun@1.5,tool=cargo,data=~/pack")), { home, path: bin });
  assert.equal(r.code, EXIT_PREFLIGHT);
  assert.match(r.stderr, /missing tool bun >= 1\.5 \(has 1\.4\.5\)/);
  assert.match(r.stderr, /missing tool cargo \(not on PATH\)/);
  assert.match(r.stderr, /missing data ~\/pack \(not found after setup\)/);
  assert.deepEqual(r.missing, ["tool bun >= 1.5", "tool cargo"], "data is the job's own setup, not the place's");
  mkdirSync(path.join(home, "pack"));
  assert.equal(runPreflight(preflightScript(parseNeed("tool=bun@1.4,data=~/pack")), { home, path: bin }).code, 0);

  // No declared needs: the tools the command line names, unless the command changes its own PATH or installs first.
  assert.deepEqual(commandLineTools("cargo test && bun x", commandPrograms("cargo test && bun x")), ["cargo", "bun"]);
  assert.deepEqual(commandLineTools("./gradlew build", commandPrograms("./gradlew build")), []);
  assert.deepEqual(commandLineTools("export PATH=$HOME/.bun/bin:$PATH && bun test", commandPrograms("export PATH=$HOME/.bun/bin:$PATH && bun test")), []);
  assert.deepEqual(commandLineTools("curl -fsSL https://bun.sh/install | bash && bun test", commandPrograms("curl -fsSL https://bun.sh/install | bash && bun test")), []);
  assert.equal(withPreflight("echo hi", parseNeed("cpu")), "echo hi", "nothing to check: the command as typed");
  const derived = runPreflight(withPreflight("cargo build", parseNeed("cpu"), { tools: ["cargo"] }), { home, path: bin });
  assert.equal(derived.code, EXIT_PREFLIGHT);
  assert.deepEqual(derived.missing, ["tool cargo"]);
});

// 2026-12-21: openssl-sys builds failed on a pool box without libssl-dev, and nothing recorded or routed around it.
const OPENSSL_SYS_FAILURES = [
  "error: failed to run custom build command for `openssl-sys v0.9.104`\n\nCaused by:\n  process didn't exit successfully",
  "  Could not find openssl via pkg-config:\n  pkg-config exited with status code 1",
  "  Package openssl was not found in the pkg-config search path.\n  Perhaps you should add the directory containing `openssl.pc'",
];

test("libssl-dev: an openssl-sys build failure names it; the preflight checks it as a package; a recorded lack refuses the place", () => {
  for (const stderr of OPENSSL_SYS_FAILURES) {
    assert.deepEqual(missingDependency(stderr).tools, ["libssl-dev"], stderr);
    // Not installable by compute: the retry declares it, excludes the failed place and records its lack (compute.mjs).
    assert.deepEqual(recoverableInputs(stderr, "", os.tmpdir(), { PATH: "" }).requiredTools, ["libssl-dev"]);
  }
  assert.deepEqual(missingDependency("error: failed to run custom build command for `ring v0.17.8`").tools, []);
  assert.equal(isAllowedTool("libssl-dev"), false);
  assert.equal(canRepairCommand("cargo build --release", { code: 101, tried: "vps", stderr: OPENSSL_SYS_FAILURES[0] }), true);

  const need = parseNeed("tool=libssl-dev");
  const script = preflightScript(need);
  assert.ok(script.includes(LIBRARY_TOOLS["libssl-dev"]), script);
  assert.ok(!script.includes("command -v 'libssl-dev'"), "a package is not a program on PATH");
  assert.deepEqual(needsMissing(need, { lacks: ["tool libssl-dev"] }), ["tool libssl-dev"]);
  assert.deepEqual(needsMissing(need, { tools: {} }), []);
  const lacking = buildCandidates(need, { vps: vps(), pc: null, colab: { available: false }, gcp: { available: false }, facts: { vps: { lacks: ["tool libssl-dev"] } } });
  assert.ok(!lacking.candidates.some((c) => c.place === "vps"), lacking.candidates.map((c) => c.place).join(", "));
  assert.ok(lacking.notes.some((n) => /^vps: lacks tool libssl-dev$/.test(n)), lacking.notes.join("\n"));
});

onLinux.gate(test)("preflight: tool=libssl-dev passes where pkg-config knows openssl and fails, naming it, where it does not", () => {
  const home = mkdtempSync(path.join(os.tmpdir(), "pf-ssl-"));
  const bin = path.join(home, "bin");
  mkdirSync(bin);
  writeFileSync(path.join(bin, "pkg-config"), '#!/bin/sh\n[ "$1" = --exists ] && [ "$2" = openssl ] && [ -n "$HAS_SSL" ]\n', { mode: 0o755 });
  writeFileSync(path.join(bin, "dpkg"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  const script = preflightScript(parseNeed("tool=libssl-dev"));
  const miss = runPreflight(script, { home, path: bin });
  assert.equal(miss.code, EXIT_PREFLIGHT, miss.stderr);
  assert.deepEqual(miss.missing, ["tool libssl-dev"]);
  const r = spawnSync(BASH, ["-c", `${script}\necho RAN`], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: { HOME: home, PATH: bin, HAS_SSL: "1" } });
  assert.equal(r.status, 0, r.stderr);
});

test("compute.json: task needs, setup and out; repo needs; the toolchains bake list gets every declared JDK", () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "needs-repo-"));
  mkdirSync(path.join(root, ".git"));
  mkdirSync(path.join(root, "scripts"));
  writeFileSync(path.join(root, "scripts", "setup.sh"), "echo setup\n");
  const manifest = {
    needs: { tools: { bun: "1.4.5" } },
    tasks: {
      "chunk-ab": { needs: { java: [17, 21], systemd: "user", ramGb: 16 }, setup: "scripts/setup.sh", out: ["results/*.jsonl"], steps: ["tools/job.sh chunk-ab"] },
      legacy: { needs: { java: 8 }, steps: ["true"] },
    },
  };
  writeFileSync(path.join(root, "compute.json"), JSON.stringify(manifest));
  const [batch] = buildTaskPlan(root, manifest.tasks["chunk-ab"]);
  assert.equal(batch.need, "cpu,java=17,java=21,systemd=user,ram=16");
  assert.equal(batch.setup, "scripts/setup.sh");
  assert.deepEqual(batch.outs, ["results/*.jsonl"]);
  assert.throws(() => buildTaskPlan(root, { setup: "curl x | bash", steps: ["true"] }), /setup must be the path of a script/);
  assert.throws(() => buildTaskPlan(root, { setup: "scripts/nope.sh", steps: ["true"] }), /setup script not found/);
  assert.throws(() => buildTaskPlan(root, { needs: { jdk: 17 }, steps: ["true"] }), /needs\.jdk is not a need/);
  assert.deepEqual(profileNeedTokens(loadRepoProfile(root)), ["tool=bun@1.4.5"]);
  const wrapped = withPreflight("tools/job.sh chunk-ab", parseNeed(batch.need), { setup: batch.setup });
  assert.ok(
    wrapped.indexOf("cw_ensure_jdk 17") < wrapped.indexOf("bash ./scripts/setup.sh") &&
    wrapped.indexOf("bash ./scripts/setup.sh") < wrapped.indexOf("cw_pf=0") &&
    wrapped.indexOf("cw_pf=0") < wrapped.indexOf("tools/job.sh"),
    "provision, then setup, then preflight, then the command",
  );
  assert.deepEqual(declaredToolchains(JSON.stringify(manifest)).sort(), [["bun", "1.4.5"], ["jdk@17", "17"], ["jdk@21", "21"], ["jdk@8", "8"]].sort());
  // The fleet union of declared needs reaches the bake: every JDK major side by side, each verified by the same scan.
  const repo = scanRepoToolchains(root, { files: ["compute.json"] });
  assert.deepEqual(Object.keys(repo.tools).filter((t) => t.startsWith("jdk@")).sort(), ["jdk@17", "jdk@21", "jdk@8"]);
  const script = buildBakeScript(["jdk@8", "jdk@17", "jdk@21"], "gcp");
  for (const m of [8, 17, 21]) {
    assert.match(script, new RegExp(`apt_install openjdk-${m}-jdk-headless`));
    assert.match(script, new RegExp(`^jdk ${m}$`, "m"));
  }
});

test("provision: uses existing JDK in place (need 17 runs 17 even when 25 is on PATH), never copies", () => {
  assert.ok(BASH, "bash must be available");
  const home = mkdtempSync(path.join(os.tmpdir(), "pv-inplace-"));
  const store = path.join(home, "store");
  const jdk25 = path.join(home, "jdk25");
  const jdk17 = path.join(home, ".mmt", "jdks", "temurin-17");
  mkdirSync(path.join(jdk25, "bin"), { recursive: true });
  mkdirSync(path.join(jdk17, "bin"), { recursive: true });
  writeFileSync(path.join(jdk25, "release"), 'JAVA_VERSION="25.0.5"\n');
  writeFileSync(path.join(jdk25, "bin", "java"), '#!/bin/sh\necho "openjdk version \\"25.0.5\\"" >&2\n', { mode: 0o755 });
  writeFileSync(path.join(jdk17, "release"), 'JAVA_VERSION="17.0.14"\n');
  writeFileSync(path.join(jdk17, "bin", "java"), '#!/bin/sh\necho "openjdk version \\"17.0.14\\"" >&2\n', { mode: 0o755 });
  if (process.platform === "win32") {
    // Git Bash checks -x on files with #!/bin/sh; keep system PATH so awk/sed/dirname work.
    chmodSync(path.join(jdk25, "bin", "java"), 0o755);
    chmodSync(path.join(jdk17, "bin", "java"), 0o755);
  }
  const wrapped = withPreflight('printf "HOME=%s\\nJDK17=%s\\n"; java -version 2>&1', parseNeed("java=17"));
  const r = spawnSync(BASH, ["-c", wrapped], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      ...process.env,
      HOME: home,
      JAVA_HOME: "",
      LOCALAPPDATA: path.join(home, "no-local"),
      COMPUTE_TOOL_STORE: store,
      PATH: `${path.join(jdk25, "bin")}${path.delimiter}${process.env.PATH ?? ""}`,
    },
  });
  assert.equal(r.status, 0, `stderr:\n${r.stderr}\nstdout:\n${r.stdout}`);
  assert.match(r.stdout, /17\.0\.14/, `expected activated java 17, got:\n${r.stdout}`);
  assert.match(r.stderr, /compute: provision: java=17 \(in-place,/);
  assert.equal(parseProvisionTimings(r.stderr)[0]?.how, "in-place");
});

onLinux.gate(test)("provision: installs missing allowed JDK once into shared store, then reuses cached on second run", async () => {
  const home = mkdtempSync(path.join(os.tmpdir(), "pv-cold-"));
  const store = path.join(home, "store");
  const pkgSrc = path.join(home, "pkg-src", "jdk-17.0.14+7");
  mkdirSync(path.join(pkgSrc, "bin"), { recursive: true });
  writeFileSync(path.join(pkgSrc, "release"), 'JAVA_VERSION="17.0.14"\n');
  writeFileSync(path.join(pkgSrc, "bin", "java"), '#!/bin/sh\necho "openjdk version \\"17.0.14\\"" >&2\n', { mode: 0o755 });
  const archive = path.join(home, "temurin-17.tar.gz");
  const tarRes = spawnSync("tar", ["-czf", archive, "-C", path.join(home, "pkg-src"), "jdk-17.0.14+7"], { encoding: "utf8" });
  assert.equal(tarRes.status, 0, tarRes.stderr);

  const wrapped = withPreflight("java -version 2>&1", parseNeed("java=17"));
  const env = {
    ...process.env,
    HOME: home,
    JAVA_HOME: "",
    COMPUTE_TOOL_STORE: store,
    COMPUTE_TEMURIN_URL_TEMPLATE: `file://${archive}`,
  };
  const cold = spawnSync(BASH, ["-c", wrapped], { encoding: "utf8", env });
  assert.equal(cold.status, 0, `cold stderr:\n${cold.stderr}\nstdout:\n${cold.stdout}`);
  assert.match(cold.stdout, /17\.0\.14/);
  assert.match(cold.stderr, /compute: provision: java=17 \(installed,/);

  // Second run: archive deleted so any re-download would fail — proves shared store reuse!
  const warm = spawnSync(BASH, ["-c", wrapped], { encoding: "utf8", env: { ...env, COMPUTE_TEMURIN_URL_TEMPLATE: "file:///nonexistent" } });
  assert.equal(warm.status, 0, `warm stderr:\n${warm.stderr}`);
  assert.match(warm.stdout, /17\.0\.14/);
  assert.match(warm.stderr, /compute: provision: java=17 \(cached,/);

  // Provision timing history updates estimateProvisionSeconds.
  const histFile = path.join(home, "prov-hist.json");
  recordProvisionTiming("boat", "java=17", 4.2, histFile);
  const est = needsProvision(parseNeed("java=17"), { jdks: [], tools: {} }, { cls: "boat", history: JSON.parse(await import("node:fs").then((fs) => fs.readFileSync(histFile, "utf8"))) });
  assert.equal(est.totalSeconds, 4.2);
  assert.equal(est.items[0].estFrom, "history");
});

test("provision: tool=cargo heals missing default rustup toolchain and installs missing clippy component", () => {
  assert.ok(BASH, "bash must be available");
  const home = mkdtempSync(path.join(os.tmpdir(), "pv-rust-"));
  const bin = path.join(home, "bin");
  const state = path.join(home, "state");
  mkdirSync(bin, { recursive: true });
  mkdirSync(state, { recursive: true });
  const statePosix = state.replace(/\\/g, "/");
  // Simulate a fresh Boat/Colab worker where rustup has 1.99.1 installed, NO default toolchain is set,
  // and clippy is missing until `rustup component add clippy` runs.
  writeFileSync(
    path.join(bin, "rustc"),
    `#!/bin/sh
if [ -n "$RUSTUP_TOOLCHAIN" ] || [ -f "${statePosix}/default" ]; then
  echo "rustc 1.99.1 (test)"
  exit 0
fi
echo "error: rustup could not choose a version of rustc to run" >&2
exit 1
`,
    { mode: 0o755 },
  );
  writeFileSync(
    path.join(bin, "cargo"),
    `#!/bin/sh
if [ -z "$RUSTUP_TOOLCHAIN" ] && [ ! -f "${statePosix}/default" ]; then
  echo "error: rustup could not choose a version of cargo to run" >&2
  exit 1
fi
if [ "$1" = "clippy" ]; then
  if [ -f "${statePosix}/clippy" ]; then
    echo "clippy 0.1.99 (test)"
    exit 0
  fi
  echo "error: 'cargo-clippy' is not installed" >&2
  exit 1
fi
echo "cargo 1.99.1 (test)"
`,
    { mode: 0o755 },
  );
  writeFileSync(
    path.join(bin, "rustup"),
    `#!/bin/sh
case "$1 $2" in
  "toolchain list") echo "1.99.1-x86_64-unknown-linux-gnu" ;;
  "default "*) printf '%s\\n' "$2" > "${statePosix}/default" ;;
  "component add")
    for a in "$@"; do [ "$a" = "clippy" ] && : > "${statePosix}/clippy"; done
    ;;
esac
`,
    { mode: 0o755 },
  );
  if (process.platform === "win32") {
    for (const f of ["rustc", "cargo", "rustup"]) chmodSync(path.join(bin, f), 0o755);
  }
  const wrapped = withPreflight("rustc --version && cargo clippy --version", parseNeed("tool=cargo"));
  const r = spawnSync(BASH, ["-c", wrapped], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      ...process.env,
      HOME: home,
      RUSTUP_TOOLCHAIN: "",
      COMPUTE_TOOL_STORE: path.join(home, "store"),
      PATH: `${bin}${path.delimiter}${process.env.PATH ?? ""}`,
    },
  });
  assert.equal(r.status, 0, `stderr:\n${r.stderr}\nstdout:\n${r.stdout}`);
  assert.match(r.stdout, /rustc 1\.99\.1/);
  assert.match(r.stdout, /clippy 0\.1\.99/);
  assert.equal(existsSync(path.join(state, "default")), true, "default toolchain was persisted");
  assert.equal(existsSync(path.join(state, "clippy")), true, "clippy component was installed");

  // Also works when `cargo` is auto-detected from the command line without explicitly declaring --need tool=cargo.
  const autoWrapped = withPreflight("cargo clippy --version", parseNeed("quiet,os=linux"), { tools: ["cargo"] });
  assert.match(autoWrapped, /cw_ensure_rust/, "auto-detected cargo still triggers cw_ensure_rust");
  assert.match(autoWrapped, /cargo clippy --version/, "preflight checks clippy readiness");
});

test("compute --file loads a CRLF script file cleanly and rejects trailing commands", async () => {
  const { parseRunArgs } = await import("../compute.mjs");
  const dir = mkdtempSync(path.join(os.tmpdir(), "compute-file-"));
  const file = path.join(dir, "check.sh");
  writeFileSync(file, "set -euo pipefail\r\ncargo check\r\ncargo clippy -- -D warnings\r\n");
  const parsed = parseRunArgs(["--need", "quiet,os=linux,tool=cargo", "--file", file]);
  assert.deepEqual(parsed.cmdParts, ["set -euo pipefail\ncargo check\ncargo clippy -- -D warnings\n"]);
  assert.throws(() => parseRunArgs(["--file", file, "--", "echo", "hi"]), /--file cannot be combined/);
});

test("remote Blood work fetches locked packages on the worker before invoking the compiler", () => {
  for (const cmd of ["blood check", "timeout 280 blood test", "time blood build -o bin", "blood lint && blood test"]) {
    assert.equal(prepareBlood(cmd), "if [ -f package.lock ]; then blood pkg fetch >/dev/null || exit $?; fi\n" + cmd);
  }
  for (const cmd of ["echo blood check", "blood --version", "blood pkg fetch && blood test", "bun test"]) {
    assert.equal(prepareBlood(cmd), cmd);
  }
});
