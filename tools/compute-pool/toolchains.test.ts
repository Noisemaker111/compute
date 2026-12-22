// Tests for toolchains.ts (repo manifest scan, fleet union, target matrix, bake script + apply flows) and capabilities.mjs's honest probing.
// Run: bun test tools/compute-pool/toolchains.test.ts
// @ts-ignore plain .mjs module
import "./test-env.mjs";
import { beforeEach, afterEach, afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
// @ts-ignore plain .mjs module
import { TOOLCHAINS, toolchains } from "./capabilities.mjs";
// @ts-ignore plain .mjs module
import { activeGcpCpuImage, cpuImageArgs, createVm, DEFAULT_GCP, GCP_GOLDEN_IMAGE_DEFAULT, loadGcpConfig, saveGcpConfig } from "./gcp.mjs";
// @ts-ignore plain .mjs module
import { factsFor, PROBE_SH, readSeeds } from "./facts.mjs";
// @ts-ignore plain .mjs module
import { missingTool, placeTools } from "./history.mjs";
import {
  bakeBoat, bakeGcp, bakeList, bakeVps, boatTarget, buildBakeScript, CLANG_CL_MIN_MAJOR, buildMatrix, cellStatus, cli, CORE_TOOLS, fleetUnion, gcpTarget, javaVersion,
  loadPinnedEnv, normVersion, OCI_IMAGE_DEFAULT, ociProbeScript, parseCargo, parseEnvVerifyJson, parseGoMod, parseGradle, parseMise, parseMiseVars, parseOciProbe, parsePackageJson, parsePom, parseProperties, parsePyproject, parseRemoteProbe,
  parseRustToolchain, probeOci, remoteProbeScript, scanRepoToolchains, status, unionWithPinnedEnv, verifyBakeOutput,
  type EnvManifest, type Exec, type FleetUnion, type GcpRunner, type GcpSshRunner, type MissingEntry, type Target,
} from "./toolchains.ts";
import { premise } from "../premise.mjs";
const onBash = premise("bash", import.meta.url);

const tmp = mkdtempSync(path.join(os.tmpdir(), "toolchains-test-"));
const originalEnv = { ...process.env };
const sshConfig = { COMPUTE_VPS_ALIAS: "vps", COMPUTE_VPS_LOGIN: "builder", COMPUTE_VPS_JOB_ALIAS: "build-host" };
beforeEach(() => Object.assign(process.env, sshConfig));
afterEach(() => {
  for (const key of Object.keys(sshConfig)) {
    if (originalEnv[key] === undefined) delete process.env[key];
    else process.env[key] = originalEnv[key];
  }
});
afterAll(() => rmSync(tmp, { recursive: true, force: true }));
function repo(name: string, files: Record<string, string>) {
  const dir = path.join(tmp, name);
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    writeFileSync(path.join(dir, rel), text);
  }
  return dir;
}

describe("capabilities.mjs probes honestly", () => {
  test("python has no python3 alias; python3 and the core CLIs are probed by their own names", () => {
    expect(TOOLCHAINS.python).toEqual({ args: ["--version"] });
    expect(TOOLCHAINS.python.alt).toBeUndefined();
    expect(TOOLCHAINS.python3).toEqual({ args: ["--version"] });
    for (const t of ["rustc", "rg", "jq", "watch-run", "git", "zstd", "rsync"]) expect(TOOLCHAINS[t]?.args).toEqual(["--version"]);
    const src = readFileSync(path.join(import.meta.dir, "capabilities.mjs"), "utf8");
    expect(src).not.toMatch(/alt:\s*[^\n]*python3/);
    expect(src).not.toMatch(/t\.alt/);
  });
  test("watch-run answering without a number is present, a missing tool is null", async () => {
    expect(TOOLCHAINS["watch-run"].parse("watch-run - event-based process supervisor")).toBe("present");
    expect((await toolchains(["no-such-tool-xyz"]))["no-such-tool-xyz"]).toBeNull();
  });
});

describe("manifest parsers", () => {
  test("versions", () => {
    expect(normVersion("v24.1.0")).toBe("24.1.0");
    expect(normVersion(">=3.11,<4")).toBe("3.11");
    expect(normVersion("stable")).toBeUndefined();
    expect(normVersion("latest")).toBeUndefined();
    expect(javaVersion("temurin-25.0.1")).toBe("25");
    expect(javaVersion("1.8")).toBe("8");
  });
  test("mise.toml [tools]: strings, arrays, inline tables, backend keys", () => {
    const m = parseMise(`[env]\nFOO = "1"\n[tools]\ngo = "1.24"\njava = "25"\npython = ["3.12", "3.11"]\nbun = { version = "1.4" }\nrust = "stable" # comment\n"cargo:kache" = "latest"\n[settings]\nx = 1\n`);
    expect(m).toEqual({ go: "1.24", java: "25", python: "3.12", bun: "1.4", rust: "stable", "cargo:kache": "latest" });
  });
  test("rust-toolchain.toml / legacy file / Cargo.toml", () => {
    expect(parseRustToolchain(`[toolchain]\nchannel = "1.99.1"\n`)).toBe("1.99.1");
    expect(parseRustToolchain(`[toolchain]\nchannel = "stable"\n`)).toBeUndefined();
    expect(parseRustToolchain("1.85.0\n")).toBe("1.85.0");
    expect(parseCargo(`[package]\nname = "x"\nrust-version = "1.80"\n`)).toBe("1.80");
  });
  test("go.mod: toolchain line wins over go line", () => {
    expect(parseGoMod("module x\n\ngo 1.24.0\n\ntoolchain go1.24.7\n")).toBe("1.24.7");
    expect(parseGoMod("module x\n\ngo 1.23\n")).toBe("1.23");
  });
  test("package.json packageManager and engines", () => {
    expect(parsePackageJson(`{"packageManager":"bun@1.4.3"}`)).toEqual({ pm: "bun", bun: "1.4.3" });
    expect(parsePackageJson(`{"packageManager":"pnpm@9.1.0","engines":{"node":">=20"}}`)).toEqual({ pm: "pnpm", node: "20" });
    expect(parsePackageJson("not json")).toEqual({});
  });
  test("pyproject requires-python", () => expect(parsePyproject(`[project]\nrequires-python = ">=3.11"\n`)).toBe("3.11"));
  test("gradle: JavaLanguageVersion, VERSION_N, project.x from gradle.properties, jvmToolchain; pom release", () => {
    expect(parseGradle(`java { toolchain { languageVersion = JavaLanguageVersion.of(25) } }`)).toBe("25");
    expect(parseGradle(`sourceCompatibility = JavaVersion.VERSION_21`)).toBe("21");
    expect(parseGradle(`kotlin { jvmToolchain(17) }`)).toBe("17");
    const props = parseProperties("# c\njava_version=21\n");
    expect(parseGradle(`languageVersion = JavaLanguageVersion.of(project.java_version as int)\nsourceCompatibility = JavaVersion.toVersion(project.java_version)`, props)).toBe("21");
    expect(parsePom(`<properties><maven.compiler.release>21</maven.compiler.release></properties>`)).toBe("21");
  });
});

describe("repo scan and fleet union", () => {
  const rustGo = repo("rust-go", {
    "Cargo.toml": `[package]\nrust-version = "1.80"\n`,
    "rust-toolchain.toml": `[toolchain]\nchannel = "1.99.1"\n`,
    "go.mod": "module x\n\ngo 1.24.0\n\ntoolchain go1.24.7\n",
    "bench/run.py": "print(1)\n",
    "node_modules/dep/package.json": `{"engines":{"node":">=99"}}`,
    "vendor/lib/pyproject.toml": `requires-python = ">=3.99"`,
  });
  const web = repo("web", {
    "package.json": `{"packageManager":"bun@1.4.2"}`,
    "bun.lock": "{}",
    "apps/a/package.json": `{"name":"a"}`,
    "pyproject.toml": `[project]\nrequires-python = ">=3.11"\n`,
    "build.gradle.kts": `kotlin { jvmToolchain(21) }`,
    ".java-version": "25\n",
    "scripts/x.mjs": "",
  });
  const mised = repo("mised", {
    "package.json": `{"packageManager":"bun@1.4.5"}`,
    "bun.lock": "{}",
    "mise.toml": `[tools]\nbun = "1.4"\ngo = "1.25"\njava = "temurin-21"\n`,
  });
  const r1 = scanRepoToolchains(rustGo);
  const r2 = scanRepoToolchains(web);
  const r3 = scanRepoToolchains(mised);

  test("Rust, Go, Python scripts; vendored and node_modules manifests ignored", () => {
    expect(Object.keys(r1.tools)).toEqual(["python", "python3", "go", "cargo", "rustc", "rust@1.99.1", "kache"]);
    expect(r1.tools.go.minVersion).toBe("1.24.7");
    expect(r1.tools.cargo.minVersion).toBe("1.80");
    expect(r1.tools.python.sources).toEqual(["bench/*.py"]);
    expect(r1.tools.python.minVersion).toBeUndefined(); // vendor/ pyproject is not this repo's need
    expect(r1.tools.node).toBeUndefined(); // node_modules/ is not either
  });
  test("bun repo: bun from lock + packageManager, nested package.json without hints stays bun, java max of gradle + .java-version", () => {
    expect(r2.tools.bun.minVersion).toBe("1.4.2");
    expect(r2.tools.node.sources).toEqual(["scripts/*.mjs"]);
    expect(r2.tools.python.minVersion).toBe("3.11");
    expect(r2.tools.java.minVersion).toBe("25");
  });
  test("a root mise.toml overrides what the manifests infer", () => {
    expect(r3.tools.bun.minVersion).toBe("1.4"); // packageManager said 1.4.5; mise is the repo's own pin
    expect(r3.tools.bun.sources).toContain("mise.toml");
    expect(r3.tools.go.minVersion).toBe("1.25");
    expect(r3.tools.java.minVersion).toBe("21");
  });
  test("union: strictest minimum, every repo, core CLIs, deterministic", () => {
    const u = fleetUnion([r3, r1, r2]);
    expect(u.tools.go).toEqual({ repos: ["mised", "rust-go"], sources: ["mised:mise.toml", "rust-go:go.mod"], minVersion: "1.25" });
    expect(u.tools.java.minVersion).toBe("25");
    expect(u.tools.bun.minVersion).toBe("1.4.2");
    for (const t of CORE_TOOLS) expect(u.tools[t].sources).toEqual(["core"]);
    expect(Object.keys(u.tools).slice(-6)).toEqual(CORE_TOOLS);
    expect(JSON.stringify(fleetUnion([r2, r1, r3]))).toBe(JSON.stringify(u));
  });
});

const union: FleetUnion = fleetUnion([
  { repo: "monitor", dir: "/v", tools: { go: { minVersion: "1.24.7", sources: ["go.mod"] }, java: { minVersion: "21", sources: ["pom.xml"] }, bun: { minVersion: "1.4.3", sources: ["bun.lock"] } } },
  { repo: "mmt", dir: "/m", tools: { python: { sources: ["bench/*.py"] }, python3: { sources: ["bench/*.py"] }, "rust@1.99.1": { minVersion: "1.99.1", sources: ["app/rust-toolchain.toml"] }, cargo: { sources: ["Cargo.toml"] } } },
]);
const NAMES = Object.keys(union.tools);
const ALL_PRESENT: Record<string, string> = { python: "Python 3.12.3", python3: "Python 3.12.3", go: "go version go1.27.5 linux/amd64", bun: "1.4.5", cargo: "cargo 1.100.1 (x)", rustc: "rustc 1.100.1 (x)", java: 'openjdk version "25.0.1" 2026-10-21', git: "git version 2.43.0", rg: "ripgrep 14.1.0", jq: "jq-1.7", "watch-run": "watch-run (Linux) - event-based", zstd: "*** Zstandard CLI (64-bit) v1.5.5 ***", rsync: "rsync  version 3.2.8  protocol version 31" };
const probeOut = (have: Record<string, string>, rustup = "1.99.1-x86_64-unknown-linux-gnu,1.100.1-x86_64-unknown-linux-gnu (default),") =>
  `${Object.entries(have).map(([t, v]) => `${t}\t/usr/bin/${t}\t${v}`).join("\n")}\n#rustup\t${rustup}\n`;

describe("targets and matrix", () => {
  test("remote probe: each name as itself, a python3-only box reports python: null", () => {
    const script = remoteProbeScript(["python", "python3", "java", "rust@1.99.1"]);
    expect(script).toContain("p 'python' '--version' &");
    expect(script).toContain("p 'java' '-version' &");
    expect(script).not.toContain("rust@");
    const { tools } = parseRemoteProbe("python\t\t\npython3\t/usr/bin/python3\tPython 3.12.3\njava\t/usr/bin/java\topenjdk version \"21.0.13.1\"\n#rustup\t1.99.1-x86_64-unknown-linux-gnu,\n", ["python", "python3", "java", "rust@1.99.1", "rust@1.80.0"]);
    expect(tools).toEqual({ python: null, python3: "3.12.3", java: "21", "rust@1.99.1": "1.99.1", "rust@1.80.0": null });
  });
  test("boat: the recorded 'python' is python3; bare python missing; unrecorded tools unknown", () => {
    const b = boatTarget(["python", "python3", "go", "rustc", "rg", "jdk@25", "jdk@17"], { facts: { source: "test", asOf: "2026-12-14", jdks: [{ major: 25 }], tools: { python: null, python3: "3", go: "1.27.5", rustc: "1.100.1" } }, snapshot: "pool-base-v1" });
    expect(b.tools).toEqual({ python: null, python3: "3", go: "1.27.5", rustc: "1.100.1", rg: undefined, "jdk@25": "25", "jdk@17": null });
    expect(b.label).toBe("Boat pool-base-v1");
    expect(b.notes.python).toMatch(/python3/);
  });
  test("gcp: the plain image's packages, everything else missing", () => {
    expect(gcpTarget(["python3", "jq", "go", "python", "jdk@17"], { image: null }).tools).toEqual({ python3: "3.12.3", jq: "1.7.1", go: null, python: null, "jdk@17": null });
  });
  test("cell status ok / missing / old / unknown", () => {
    expect(cellStatus("1.24.7", "1.27.5")).toBe("ok");
    expect(cellStatus("25", "21")).toBe("old");
    expect(cellStatus(undefined, null)).toBe("missing");
    expect(cellStatus("1", undefined)).toBe("unknown");
    expect(cellStatus("1.0", "present")).toBe("ok");
  });
  test("matrix rows + missing list", () => {
    const vps: Target = { id: "vps", label: "OVH KS-5", source: "", notes: {}, tools: { ...Object.fromEntries(NAMES.map((n) => [n, "9.9.9"])), go: null, java: "17" } };
    const { rows, missing } = buildMatrix(union, [vps]);
    expect(missing.map((m) => `${m.tool}:${m.status}`)).toEqual(["go:missing", "java:old"]);
    expect(rows.find((r) => r.tool === "go")).toMatchObject({ status: "missing", neededBy: ["monitor"], minVersion: "1.24.7" });
    expect(rows.find((r) => r.tool === "rg")).toMatchObject({ status: "ok", neededBy: ["core"] });
  });
  test("status --json schema from a real repo scan and a fake ssh", async () => {
    const dir = repo("status-repo", { "go.mod": "module x\ngo 1.24\n", "bench/a.py": "" });
    const hosts: string[] = [];
    const exec: Exec = async (host) => (hosts.push(host), { code: 0, out: probeOut({ ...ALL_PRESENT, go: "" }).replace("go\t/usr/bin/go\t\n", "go\t\t\n"), err: "" });
    const r = await status({ roots: [dir], exec, local: false });
    expect(Object.keys(r)).toEqual(expect.arrayContaining(["scannedAt", "union", "targets", "missing"]));
    expect(hosts).toEqual(["build-host"]);
    expect(r.targets.map((t) => t.id)).toEqual(["vps", "boat", "gcp"]);
    expect(r.missing.filter((m) => m.target === "vps")).toEqual([{ target: "vps", tool: "go", status: "missing", have: null, need: "1.24", neededBy: ["status-repo"] }]);
    expect(JSON.parse(JSON.stringify(r)).union.tools.go.minVersion).toBe("1.24");
  });
});

describe("bake script: Windows cross builds", () => {
  // 2026-12-20: a Windows caller's `cargo build -p horizon-ctl` cross-built on vps stopped in the MSVC headers because
  // vps's clang-cl was Ubuntu's clang 18; the headers cargo-xwin fetches need clang-cl >= 19.
  test("a fleet that builds Rust gets cargo-xwin and clang-cl >= 19 with lld-link and llvm-lib", () => {
    const s = buildBakeScript(["cargo"], "vps");
    expect(s).toContain(`clang-cl >= ${CLANG_CL_MIN_MAJOR}`);
    expect(s).toContain(`[ "$cl_major" -lt ${CLANG_CL_MIN_MAJOR} ]`);
    expect(s).toContain("apt_install clang-20 lld-20 llvm-20");
    for (const t of ["clang /usr/local/bin/clang-cl", "lld-link /usr/local/bin/lld-link", "llvm-lib /usr/local/bin/llvm-lib"]) expect(s).toContain(`/usr/lib/llvm-20/bin/${t}`);
    expect(s).toContain("have cargo-xwin || ");
  });
  test("a fleet without Rust gets no cross toolchain", () => {
    expect(buildBakeScript(["go"], "vps")).not.toContain("cargo-xwin");
  });
  test("a fleet that builds Rust gets pkg-config + libssl-dev (openssl-sys), and the verification checks libssl-dev", () => {
    const s = buildBakeScript(["cargo"], "vps");
    expect(s).toContain("apt_install build-essential pkg-config libssl-dev");
    expect(s).toContain("dpkg -s libssl-dev >/dev/null 2>&1; then echo \"  ok libssl-dev\"; else echo \"  MISSING libssl-dev\"; BAD=$((BAD+1))");
    const go = buildBakeScript(["go"], "vps");
    expect(go).not.toContain("libssl-dev");
  });
});

describe("bake script", () => {
  const missing: MissingEntry[] = [
    { target: "vps", tool: "go", status: "missing", have: null, need: "1.24.7", neededBy: ["monitor"] },
    { target: "gcp", tool: "rg", status: "missing", have: null, neededBy: ["core"] },
  ];
  test("only this target's missing tools; deterministic; python -> python3 link; verifies every union tool", () => {
    const s = buildBakeScript(missing, "vps", { union, verifyUser: "t3" });
    expect(s).toBe(buildBakeScript(missing, "vps", { union, verifyUser: "t3" }));
    expect(s).toContain("# To install: go\n");
    expect(s).toContain('https://go.dev/dl/go1.27.5.linux-$(dpkg --print-architecture).tar.gz');
    expect(s).toContain("ln -sf /usr/local/go/bin/go /usr/local/bin/go");
    expect(s).not.toContain("ripgrep");
    expect(s).toContain('ln -sf "$(command -v python3)" /usr/local/bin/python');
    for (const t of NAMES.filter((n) => !n.startsWith("rust@"))) expect(s).toMatch(new RegExp(`^chk ${t} `, "m"));
    expect(s).toContain("pin 1.99.1");
    expect(s).toContain("chk go '1.24.7' 'version'");
    expect(s).toContain("sudo -n -H -u t3 bash -l /tmp/compute-toolchains-verify.sh");
    expect(s).toContain('echo "TOOLCHAINS_VERIFY bad=$BAD"');
    expect(bakeList(missing, "vps")).toEqual(["go"]);
  });
  test("the rust wrappers are bash and pass on cargo's CARGO_BIN_EXE_<bin-name> (dash drops a name with a hyphen)", () => {
    const s = buildBakeScript(["cargo"], "vps");
    expect(s).not.toContain("printf '#!/bin/sh\\nexport RUSTUP_HOME");
    const line = s.split("\n").find((l) => l.includes("printf '#!/bin/bash\\nexport RUSTUP_HOME"));
    expect(line).toBeTruthy();
    // The wrapper is refreshed outside the install guard, so a box that already had rust gets it too.
    expect(s).toContain('[ "$(head -n1 "$RP/bin/$b" 2>/dev/null)" = "#!/bin/bash" ] && continue');
    if (process.platform !== "linux") return;
    // The real wrapper, pointed at env instead of /usr/local/cargo/bin/<b>: a hyphenated variable reaches the program.
    const dir = mkdtempSync(path.join(os.tmpdir(), "rust-wrapper-"));
    try {
      const w = path.join(dir, "env");
      const render = line!.trim().replace("/usr/local/cargo/bin/%s", "/usr/bin/%s").replace('| $SUDO tee "$RP/bin/$b" >/dev/null', `> '${w}'`);
      expect(spawnSync("bash", ["-c", `b=env; ${render}; chmod 755 '${w}'`]).status).toBe(0);
      const out = spawnSync(w, [], { env: { ...process.env, "CARGO_BIN_EXE_horizon-launcher": "/t/x" }, encoding: "utf8" }).stdout;
      expect(out).toContain("CARGO_BIN_EXE_horizon-launcher=/t/x");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  test("whole-union bake: every install is behind a check of its tool", () => {
    const s = buildBakeScript(union, "boat", { payloads: { "watch-run": "#!/usr/bin/env node\nconsole.log(1)\n" } });
    expect(buildBakeScript(["node"], "gcp")).toContain("setup_24.x");
    for (const needle of ["openjdk-21-jdk-headless","bun-v1.4.5", "go1.27.5", "sh.rustup.rs", "rustup toolchain install 1.99.1", "apt_install ripgrep", "apt_install jq", "apt_install zstd", "apt_install rsync", "/usr/local/lib/watch-run/watch-run.mjs"]) expect(s).toContain(needle);
    // Every network fetch or package install sits inside a guard (if ! / have X || / grep -q ... ||).
    const lines = s.split("\n");
    let depth = 0;
    for (const l of lines) {
      if (/^\s*if /.test(l)) depth++;
      if (/^\s*fi$/.test(l)) depth--;
      if (/curl -fsSL|curl --proto|apt_install (?!ca-certificates tar)|rustup toolchain install/.test(l) && !/^\s*(apt_install\(\)|apt_install ca-certificates tar)/.test(l))
        expect(depth > 0 || /^(have \S+ \|\||.*grep -q .* \|\|)/.test(l.trim())).toBe(true);
    }
  });

  // Run the real script under bash with stub tools: when everything is present it installs nothing and verifies clean; when go is
  // missing it goes for the go.dev tarball. Stubs log every installer call (apt-get, curl, sudo, rustup install).
  const bash = [process.env.COMPUTE_TEST_BASH, "C:/Program Files/Git/usr/bin/bash.exe", "C:/Program Files/Git/bin/bash.exe", "/bin/bash", "/usr/bin/bash"].find((p) => p && existsSync(p));
  function stubs(without: string[] = []) {
    const dir = mkdtempSync(path.join(tmp, "stubs-"));
    const log = path.join(dir, "installer.log").replace(/\\/g, "/");
    const put = (name: string, body: string) => {
      writeFileSync(path.join(dir, name), `#!/bin/sh\n${body}\n`);
      chmodSync(path.join(dir, name), 0o755);
    };
    const cross = { "clang-cl": "Ubuntu clang version 20.1.2 (0ubuntu1)", "lld-link": "Ubuntu LLD 20.1.2", "llvm-lib": "llvm-lib 20.1.2", "cargo-xwin": "cargo-xwin-xwin 0.24.2" };
    for (const [t, v] of Object.entries({ ...ALL_PRESENT, ...cross })) if (!without.includes(t)) put(t, `echo '${v.replace(/'/g, "")}'`);
    put("rustup", `case "$1 $2" in "toolchain list") echo 1.99.1-x86_64-unknown-linux-gnu;; *) echo "rustup $*" >> '${log}'; exit 1;; esac`);
    put("dpkg", `[ "$1" = "--print-architecture" ] && echo amd64; exit 0`);
    put("id", `echo 1000`);
    for (const t of ["apt-get", "curl", "sudo"]) put(t, `echo "${t} $*" >> '${log}'; exit 1`);
    return { dir, log };
  }
  const run = (script: string, dir: string) => {
    const file = path.join(dir, "bake.sh");
    writeFileSync(file, script);
    // Keep PATH isolated to stubs + bash's own coreutils dir (Windows `;` delimiter, no host dev toolchains or System32 sort.exe).
    const env: Record<string, string | undefined> = { ...process.env };
    delete env.Path;
    delete env.PATH;
    const coreDir = path.dirname(bash!);
    env.PATH = process.platform === "win32" ? `${dir};${coreDir}` : `${dir}:${coreDir}:/bin`;
    env.COMPUTE_RUST_PREFIX = dir.replace(/\\/g, "/"); // not the machine's /usr/local (its rust wrappers)
    return spawnSync(bash!, [file.replace(/\\/g, "/")], { encoding: "utf8", env });
  };
  onBash.gate(test)("idempotent: with every tool present the script runs no installer and verifies 0 bad", () => {
    const { dir, log } = stubs();
    const r = run(buildBakeScript(union, "boat"), dir);
    expect(r.stdout).toContain("TOOLCHAINS_VERIFY bad=0");
    expect(r.status).toBe(0);
    expect(existsSync(log) ? readFileSync(log, "utf8") : "").toBe("");
  }, 60_000); // Hang backstop for the many Git Bash subprocesses. Assertions use the verifier result.
  onBash.gate(test)("clang-cl 18: installs LLVM 20 for Windows cross builds (the stubbed apt failure stops the script)", () => {
    const { dir, log } = stubs(["clang-cl"]);
    writeFileSync(path.join(dir, "clang-cl"), "#!/bin/sh\necho 'Ubuntu clang version 18.1.3 (1ubuntu1)'\n");
    chmodSync(path.join(dir, "clang-cl"), 0o755);
    writeFileSync(path.join(dir, "dpkg"), '#!/bin/sh\n[ "$1" = "--print-architecture" ] && { echo amd64; exit 0; }\ncase "$2" in clang-20|lld-20|llvm-20) exit 1;; esac\nexit 0\n');
    // sudo logs every call; let the index refresh through so the install itself is what fails.
    writeFileSync(path.join(dir, "sudo"), `#!/bin/sh\necho "sudo $*" >> '${log}'\ncase "$*" in *"apt-get update"*) exit 0;; esac\nexit 1\n`);
    const r = run(buildBakeScript(["cargo"], "vps"), dir);
    expect(readFileSync(log, "utf8")).toMatch(/apt-get .*install .*clang-20 lld-20 llvm-20/);
    expect(r.status).not.toBe(0);
  }, 60_000);
  // 2026-12-21: a pool box without libssl-dev failed every openssl-sys build ("Could not find openssl via pkg-config").
  onBash.gate(test)("libssl-dev: a Rust bake installs it and the final verification fails while dpkg -s libssl-dev fails", () => {
    const { dir, log } = stubs();
    writeFileSync(path.join(dir, "dpkg"), '#!/bin/sh\n[ "$1" = "--print-architecture" ] && { echo amd64; exit 0; }\n[ "$2" = libssl-dev ] && exit 1\nexit 0\n');
    chmodSync(path.join(dir, "dpkg"), 0o755);
    // sudo "succeeds" without changing dpkg's answer, so only the verification can catch the still-missing package.
    writeFileSync(path.join(dir, "sudo"), `#!/bin/sh\necho "sudo $*" >> '${log}'\nexit 0\n`);
    chmodSync(path.join(dir, "sudo"), 0o755);
    const r = run(buildBakeScript(union, "boat"), dir);
    expect(readFileSync(log, "utf8")).toMatch(/apt-get .*install .*libssl-dev/);
    expect(r.stdout).toContain("MISSING libssl-dev");
    expect(r.status).not.toBe(0);
  }, 60_000);
  onBash.gate(test)("missing go: fetches the go.dev tarball (and the failed fetch stops the script non-zero)", () => {
    const { dir, log } = stubs(["go"]);
    const r = run(buildBakeScript(["go"], "vps", { union }), dir);
    expect(readFileSync(log, "utf8")).toContain("curl -fsSL https://go.dev/dl/go1.27.5.linux-amd64.tar.gz");
    expect(r.status).not.toBe(0);
  });
});

describe("bake runners", () => {
  test("bake vps dry run (the CLI default) only probes: no sudo, no installs", async () => {
    const dir = repo("dry-repo", { "go.mod": "module x\ngo 1.24\n" });
    const scripts: string[] = [];
    const exec: Exec = async (host, script) => (scripts.push(`${host}\n${script}`), { code: 0, out: probeOut({ ...ALL_PRESENT }).replace(/^go\t.*$/m, "go\t\t"), err: "" });
    const logs: string[] = [];
    const orig = console.log;
    console.log = (...a: unknown[]) => logs.push(a.join(" "));
    try {
      expect(await cli(["bake", "vps", "--root", dir], { exec })).toBe(0);
    } finally {
      console.log = orig;
    }
    expect(scripts.length).toBe(1);
    expect(scripts[0].startsWith("build-host\n")).toBe(true);
    expect(scripts[0]).not.toMatch(/sudo|apt-get|curl/);
    const out = logs.join("\n");
    expect(out).toContain("go MISSING (need >=1.24)");
    expect(out).toContain("# To install: go");
    expect(out).toContain("dry run: nothing changed");
  });
  test("bake vps --apply: script over ssh to the VPS, then a fresh probe decides", async () => {
    const calls: { host: string; script: string }[] = [];
    let after = probeOut(ALL_PRESENT);
    const exec: Exec = async (host, script) => (calls.push({ host, script }), host === "vps" ? { code: 0, out: "== go\nTOOLCHAINS_VERIFY bad=0\n", err: "" } : { code: 0, out: after, err: "" });
    const missing: MissingEntry[] = [{ target: "vps", tool: "go", status: "missing", have: null, need: "1.24.7", neededBy: ["monitor"] }];
    const ok = await bakeVps({ union, missing, exec, log: () => {} });
    expect(calls.map((c) => c.host)).toEqual(["vps", "build-host"]);
    expect(calls[0].script).toContain("go1.27.5");
    expect(calls[0].script).toContain("sudo -n -H -u builder bash -l");
    expect(ok).toMatchObject({ ok: true, ran: true, remaining: [] });
    after = probeOut({ ...ALL_PRESENT, go: "" }).replace(/^go\t.*$/m, "go\t\t");
    const bad = await bakeVps({ union, missing, exec, log: () => {} });
    expect(bad.ok).toBe(false);
    expect(bad.remaining.map((m) => m.tool)).toEqual(["go"]);
    expect((await bakeVps({ union, missing: [], exec, log: () => {} })).ran).toBe(false);
  });

  const billing = (over: Record<string, unknown> = {}) =>
    JSON.stringify({ limits: { sandboxPlanKey: "box_20", planIncluded: { periodEnd: "2030-06-01T14:31:57Z", vmHoursRemaining: 300, vmHours: 550 }, canStart: true, nextStartDollars: 0, keepGoing: { enabled: false }, machineTypes: [{ type: "small" }], ...over } });
  function boat(opts: { verify?: string; billingOver?: Record<string, unknown> } = {}) {
    const calls: string[][] = [];
    let deleted = false;
    const run = async (args: string[], o: { input?: string } = {}) => {
      calls.push(args);
      const a = args.join(" ");
      if (a.startsWith("billing")) return { ok: true, code: 0, out: billing(opts.billingOver), err: "" };
      if (a.startsWith("new")) return { ok: true, code: 0, out: `{"id":"sb-1"}\n{"event":"ready","id":"sb-1"}`, err: "" };
      if (a.startsWith("ssh") && o.input === PROBE_SH) return { ok: true, code: 0, out: "os linux\nthreads 4\njdk 8 /usr/lib/jvm/java-8-openjdk-amd64/bin/java\njdk 17 /usr/lib/jvm/java-17-openjdk-amd64/bin/java\ntool java 25.0.1\n", err: "" };
      if (a.startsWith("ssh")) return { ok: true, code: 0, out: `${o.input?.includes("TOOLCHAINS_VERIFY") ? (opts.verify ?? "TOOLCHAINS_VERIFY bad=0") : ""}`, err: "" };
      if (a.startsWith("snapshot")) return { ok: true, code: 0, out: "{}", err: "" };
      if (a.startsWith("delete")) return (deleted = true), { ok: true, code: 0, out: "{}", err: "" };
      if (a.startsWith("list")) return { ok: true, code: 0, out: JSON.stringify({ sandboxes: deleted ? [] : [{ id: "sb-1", name: "bake", state: "running" }] }), err: "" };
      return { ok: false, code: 1, out: "", err: `unexpected ${a}` };
    };
    return { calls, run };
  }
  const now = Date.parse("2026-12-10T04:00:00Z");
  test("bake boat --apply: guard, temp VM from the snapshot, bake, verify, save v2, delete", async () => {
    process.env.COMPUTE_FACTS_DIR = mkdtempSync(path.join(tmp, "facts-"));
    try {
    const b = boat();
    const r = await bakeBoat({ union, run: b.run, from: "pool-base-v1", now, log: () => {} });
    expect(r).toMatchObject({ ok: true, id: "sb-1", snapshot: "compute-base-v2" });
    const verbs = b.calls.map((c) => c[0]);
    expect(verbs).toEqual(["billing", "new", "ssh", "ssh", "snapshot", "delete", "list"]);
    // The bake probed the temp VM and saved its facts under the new snapshot's id.
    expect(factsFor("boat", { boatSnapshot: "compute-base-v2" }).jdks.map((j: { major: number }) => j.major)).toEqual([8, 17]);
    expect(b.calls[1]).toEqual(expect.arrayContaining(["--type", "small", "--from", "pool-base-v1", "--no-env"]));
    expect(b.calls[3][1]).toBe("sb-1");
    expect(b.calls[4]).toEqual(["snapshot", "sb-1", "compute-base-v2", "--json"]);
    } finally {
      delete process.env.COMPUTE_FACTS_DIR;
    }
  });
  test("bake boat: verify failure saves no snapshot and still deletes the VM", async () => {
    const b = boat({ verify: "  MISSING kache\nTOOLCHAINS_VERIFY bad=1" });
    const r = await bakeBoat({ union, run: b.run, now, log: () => {} });
    expect(r.ok).toBe(false);
    expect(b.calls.map((c) => c[0])).toEqual(["billing", "new", "ssh", "delete", "list"]);
  });
  test("bake boat: the guard refuses wallet mode before any VM exists", async () => {
    const b = boat({ billingOver: { keepGoing: { enabled: true } } });
    const r = await bakeBoat({ union, run: b.run, now, log: () => {} });
    expect(r.ok).toBe(false);
    expect(r.reason).toMatch(/wallet/);
    expect(b.calls.map((c) => c[0])).toEqual(["billing"]);
  });

  const sampleEnv: EnvManifest = {
    file: "/home/u/compute/env/mise.toml", // public-leak: ok
    raw: `[tools]\nbun = "1.4.5"\nnode = "24.24.0"\npython = "3.12.16"\njava = "temurin-25.0.5.1+2.0.LTS"\ngo = "1.27.5"\njq = "1.8.2"\nripgrep = "16.0.0"\n[vars]\nrust_toolchain = "1.99.1"\nkache_version = "2.5.1"\nmise_version = "2026.12.5"\n`,
    tools: { bun: "1.4.5", node: "24.24.0", python: "3.12.16", java: "temurin-25.0.5.1+2.0.LTS", go: "1.27.5", jq: "1.8.2", ripgrep: "16.0.0" },
    vars: { rust_toolchain: "1.99.1", kache_version: "2.5.1", mise_version: "2026.12.5" },
    verifyTs: "console.log('17/17 ok');\n",
    watchRun: "#!/usr/bin/env node\nconsole.log('watch-run');\n",
    jsonShape: "console.log('json-shape');\n",
  };

  test("compute/env/mise.toml pins load when present and fall back cleanly when absent", () => {
    const fakeHome = mkdtempSync(path.join(tmp, "home-"));
    expect(loadPinnedEnv(fakeHome)).toBeNull();
    mkdirSync(path.join(fakeHome, ".compute-fleet", "env"), { recursive: true });
    mkdirSync(path.join(fakeHome, ".compute-fleet", "tools", "watch-run"), { recursive: true });
    writeFileSync(path.join(fakeHome, ".compute-fleet", "env", "mise.toml"), sampleEnv.raw);
    writeFileSync(path.join(fakeHome, ".compute-fleet", "env", "verify.ts"), sampleEnv.verifyTs!);
    writeFileSync(path.join(fakeHome, ".compute-fleet", "tools", "watch-run", "watch-run-linux.mjs"), sampleEnv.watchRun!);
    writeFileSync(path.join(fakeHome, ".compute-fleet", "tools", "json-shape.ts"), sampleEnv.jsonShape!);
    const loaded = loadPinnedEnv(fakeHome)!;
    expect(loaded).not.toBeNull();
    expect(parseMiseVars(sampleEnv.raw)).toEqual({ rust_toolchain: "1.99.1", kache_version: "2.5.1", mise_version: "2026.12.5" });
    expect(loaded.tools.bun).toBe("1.4.5");
    expect(loaded.vars.rust_toolchain).toBe("1.99.1");
    expect(loaded.verifyTs).toContain("17/17 ok");
    const merged = unionWithPinnedEnv(union, loaded);
    expect(merged.tools.node.minVersion).toBe("24.24.0");
    expect(merged.tools.java.minVersion).toBe("25");
    expect(merged.tools.kache.minVersion).toBe("2.5.1");
    expect(merged.tools.mise.minVersion).toBe("2026.12.5");
    expect(unionWithPinnedEnv(union, null)).toBe(union);

    const script = buildBakeScript(merged, "gcp", { env: loaded, display: true });
    expect(script).toContain("mise-v2026.12.5-linux-x64-musl");
    expect(script).toContain("/opt/compute-env/mise.toml");
    expect(script).toContain("kache-x86_64-unknown-linux-musl.tar.gz");
    expect(script).toContain("/usr/local/bin/watch-run");
    expect(script).toContain("bun /opt/compute-env/verify.ts --manifest /opt/compute-env/mise.toml");
    expect(script).toMatch(/^apt_install ca-certificates curl git .*\bpkg-config libssl-dev\b/m);
    expect(script).toContain("MISSING libssl-dev");
    expect(script).toContain('ENV_VERIFY ok=1');
    expect(script).toContain('TOOLCHAINS_VERIFY bad=$BAD');
    expect(verifyBakeOutput(0, "ENV_VERIFY ok=1\nTOOLCHAINS_VERIFY bad=0", true)).toBe(true);
    expect(verifyBakeOutput(0, "ENV_VERIFY ok=0\nTOOLCHAINS_VERIFY bad=0", true)).toBe(false);
    expect(verifyBakeOutput(0, "TOOLCHAINS_VERIFY bad=0", true)).toBe(false);
    expect(verifyBakeOutput(1, "ENV_VERIFY ok=1\nTOOLCHAINS_VERIFY bad=0", true)).toBe(false);
  });

  test("bake boat --apply gated on env/verify.ts: fails without snapshotting when ENV_VERIFY fails, succeeds when both pass", async () => {
    const failBoat = boat({ verify: "ENV_VERIFY ok=0\nTOOLCHAINS_VERIFY bad=0" });
    const bad = await bakeBoat({ union, run: failBoat.run, env: sampleEnv, now, log: () => {} });
    expect(bad.ok).toBe(false);
    expect(failBoat.calls.map((c) => c[0])).toEqual(["billing", "new", "ssh", "delete", "list"]);

    const okBoat = boat({ verify: "ENV_VERIFY ok=1\nTOOLCHAINS_VERIFY bad=0" });
    const ok = await bakeBoat({ union, run: okBoat.run, env: sampleEnv, now, log: () => {} });
    expect(ok).toMatchObject({ ok: true, id: "sb-1", snapshot: "compute-base-v2" });
    expect(okBoat.calls.map((c) => c[0])).toEqual(["billing", "new", "ssh", "ssh", "snapshot", "delete", "list"]);
  });

  const testGcpBase = { ...DEFAULT_GCP, project: "example-compute-proj", billingAccount: "billingAccounts/EXAMPLE-FREE-CREDIT", creditAsOf: "2026-12-07T10:00:00Z" };

  function fakeGcp(opts: { billing?: string; imageFails?: boolean; leftoverDisk?: boolean } = {}) {
    const calls: string[][] = [];
    let vms: any[] = [];
    let diskGone = !opts.leftoverDisk;
    const run: GcpRunner = async (args) => {
      calls.push(args);
      const a = args.join(" ");
      if (a.startsWith("billing projects describe"))
        return { ok: true, code: 0, out: JSON.stringify({ billingEnabled: true, billingAccountName: opts.billing ?? testGcpBase.billingAccount }), err: "" };
      if (a.startsWith("compute regions describe")) return { ok: true, code: 0, out: JSON.stringify({ quotas: [] }), err: "" };
      if (a.startsWith("compute project-info describe")) return { ok: true, code: 0, out: JSON.stringify({ quotas: [{ metric: "CPUS_ALL_REGIONS", limit: 24, usage: 0 }] }), err: "" };
      if (a.startsWith("logging read")) return { ok: true, code: 0, out: "[]", err: "" };
      if (a.startsWith("compute instances create")) {
        const name = args[3];
        const zone = args.find((x) => x.startsWith("--zone="))!.slice(7);
        const machine = args.find((x) => x.startsWith("--machine-type="))!.slice(15);
        const row = { name, zone: `zones/${zone}`, status: "RUNNING", machineType: `zones/${zone}/machineTypes/${machine}`, networkInterfaces: [{ accessConfigs: [{ natIP: "34.1.2.3" }] }] };
        vms.push(row);
        return { ok: true, code: 0, out: JSON.stringify([row]), err: "" };
      }
      if (a.startsWith("compute instances stop")) return { ok: true, code: 0, out: "{}", err: "" };
      if (a.startsWith("compute images create")) {
        if (opts.imageFails) return { ok: false, code: 1, out: "", err: "image already exists" };
        return { ok: true, code: 0, out: "{}", err: "" };
      }
      if (a.startsWith("compute instances delete")) {
        const name = args[3];
        vms = vms.filter((v) => v.name !== name);
        return { ok: true, code: 0, out: "", err: "" };
      }
      if (a.startsWith("compute instances list") && a.includes("--filter=name=")) {
        const name = args.find((x) => x.startsWith("--filter=name="))!.slice(14);
        return { ok: true, code: 0, out: vms.filter((v) => v.name === name).map((v) => v.name).join("\n"), err: "" };
      }
      if (a.startsWith("compute instances list")) return { ok: true, code: 0, out: JSON.stringify(vms), err: "" };
      if (a.startsWith("compute disks list")) {
        const name = args.find((x) => x.startsWith("--filter=name="))!.slice(14);
        return { ok: true, code: 0, out: diskGone ? "" : name, err: "" };
      }
      if (a.startsWith("compute disks delete")) {
        diskGone = true;
        return { ok: true, code: 0, out: "", err: "" };
      }
      return { ok: false, code: 1, out: "", err: `unexpected gcloud ${a}` };
    };
    return { calls, run, vms: () => vms, diskGone: () => diskGone };
  }

  test("bake gcp dry run (CLI default) prints script and touches no gcloud", async () => {
    const dir = repo("gcp-dry-repo", { "go.mod": "module x\ngo 1.24\n" });
    const g = fakeGcp();
    const logs: string[] = [];
    const orig = console.log;
    console.log = (...a: unknown[]) => logs.push(a.join(" "));
    try {
      expect(await cli(["bake", "gcp", "--root", dir], { gcpRun: g.run, pinnedEnv: sampleEnv })).toBe(0);
    } finally {
      console.log = orig;
    }
    expect(g.calls).toEqual([]);
    const out = logs.join("\n");
    expect(out).toContain("dry run: nothing changed");
    expect(out).toContain(`--apply --image ${GCP_GOLDEN_IMAGE_DEFAULT}`);
    expect(out).toContain("/opt/compute-env/verify.ts");
  });

  test("bake gcp --apply: spend guard, e2-standard-4 Spot VM, verify, stop, image create, save cpuImage, delete VM + leftover disk", async () => {
    // Its own facts folder: the probed facts it saves must not stand in for the golden image's seed in later tests.
    process.env.COMPUTE_FACTS_DIR = mkdtempSync(path.join(tmp, "facts-"));
    try {
    const g = fakeGcp({ leftoverDisk: true });
    const sshCalls: { ip: string; command: string; input?: string }[] = [];
    const sshRun: GcpSshRunner = async (ip, command, o = {}) => {
      sshCalls.push({ ip, command, input: o.input });
      if (command.includes("compute-pool/booted")) return { ok: true, code: 0, out: "4\n15 GB RAM", err: "" };
      if (o.input === PROBE_SH) return { ok: true, code: 0, out: "os linux\nsystemdUser 1\njdk 21 /usr/lib/jvm/java-21-openjdk-amd64/bin/java\n", err: "" };
      return { ok: true, code: 0, out: "17/17 tools pass\nENV_VERIFY ok=1\nTOOLCHAINS_VERIFY bad=0", err: "" };
    };
    const cfgFile = path.join(tmp, "gcp-bake-ok.json");
    writeFileSync(cfgFile, JSON.stringify({ project: testGcpBase.project, billingAccount: testGcpBase.billingAccount, creditUsd: 50, creditAsOf: testGcpBase.creditAsOf, cpuImage: "old-image" }));
    const freshOfficial = { status: "ok", remainingUsd: 50, asOf: new Date().toISOString(), ageMs: 60_000, stale: false };
    const res = await bakeGcp({
      union,
      env: sampleEnv,
      cfg: loadGcpConfig(cfgFile),
      officialCredits: freshOfficial,
      configFile: cfgFile,
      run: g.run,
      sshRun,
      pubKey: "ssh-ed25519 AAA test",
      now,
      log: () => {},
    });
    expect(res).toMatchObject({ ok: true, image: GCP_GOLDEN_IMAGE_DEFAULT, project: testGcpBase.project });
    const createCall = g.calls.find((c) => c[2] === "create")!;
    expect(createCall).toEqual(expect.arrayContaining(["--machine-type=e2-standard-4", "--provisioning-model=SPOT", "--image-family=ubuntu-2404-lts-amd64", "--image-project=ubuntu-os-cloud"]));
    expect(sshCalls.length).toBe(3);
    expect(sshCalls[1].input).toContain("ENV_VERIFY ok=1");
    expect(sshCalls[2].input).toBe(PROBE_SH);
    // Facts keyed by the image id: the image's own JDKs and systemd, not a hand-typed list.
    const baked = factsFor("gcp", { gcpImage: GCP_GOLDEN_IMAGE_DEFAULT });
    expect(baked.jdks.map((j: { major: number }) => j.major)).toEqual([21]);
    expect(baked.systemdUser).toBe(true);
    expect(g.calls.some((c) => c.slice(0, 3).join(" ") === "compute instances stop")).toBe(true);
    const imgCall = g.calls.find((c) => c.slice(0, 3).join(" ") === "compute images create")!;
    expect(imgCall).toEqual(expect.arrayContaining([GCP_GOLDEN_IMAGE_DEFAULT, `--source-disk=${res.vm!.name}`, `--source-disk-zone=${res.vm!.zone}`, "--force"]));
    expect(JSON.parse(readFileSync(cfgFile, "utf8")).cpuImage).toBe(GCP_GOLDEN_IMAGE_DEFAULT);
    expect(g.vms()).toEqual([]);
    expect(g.diskGone()).toBe(true);
    expect(g.calls.some((c) => c.slice(0, 3).join(" ") === "compute disks delete")).toBe(true);
    } finally {
      delete process.env.COMPUTE_FACTS_DIR;
    }
  });

  test("bake gcp --apply: spend guard refuses before creating any VM", async () => {
    const g = fakeGcp();
    const res = await bakeGcp({
      union,
      cfg: { ...testGcpBase, creditUsd: 4, floorUsd: 5 },
      officialCredits: { status: "ok", remainingUsd: 4, asOf: new Date().toISOString(), ageMs: 60_000, stale: false },
      run: g.run,
      pubKey: "ssh-ed25519 AAA test",
      now,
      log: () => {},
    });
    expect(res.ok).toBe(false);
    expect(res.reason).toMatch(/floor/);
    expect(g.calls.some((c) => c[2] === "create")).toBe(false);
  });

  test("bake gcp --apply: verify failure or image failure saves no cpuImage and still deletes VM + disk", async () => {
    const cfgFile = path.join(tmp, "gcp-bake-fail.json");
    writeFileSync(cfgFile, JSON.stringify({ project: testGcpBase.project, billingAccount: testGcpBase.billingAccount, creditUsd: 50, creditAsOf: testGcpBase.creditAsOf }));
    const g1 = fakeGcp({ leftoverDisk: true });
    const badVerify: GcpSshRunner = async (_ip, command) =>
      command.includes("compute-pool/booted")
        ? { ok: true, code: 0, out: "4\n15 GB RAM", err: "" }
        : { ok: false, code: 1, out: "ENV_VERIFY ok=0\nTOOLCHAINS_VERIFY bad=2", err: "" };
    const freshOfficial = { status: "ok", remainingUsd: 50, asOf: new Date().toISOString(), ageMs: 60_000, stale: false };
    const r1 = await bakeGcp({ union, env: sampleEnv, cfg: loadGcpConfig(cfgFile), officialCredits: freshOfficial, configFile: cfgFile, run: g1.run, sshRun: badVerify, pubKey: "ssh-ed25519 AAA", now, log: () => {} });
    expect(r1.ok).toBe(false);
    expect(g1.calls.some((c) => c.slice(0, 3).join(" ") === "compute images create")).toBe(false);
    expect(JSON.parse(readFileSync(cfgFile, "utf8")).cpuImage).toBeUndefined();
    expect(g1.vms()).toEqual([]);
    expect(g1.diskGone()).toBe(true);

    const g2 = fakeGcp({ imageFails: true, leftoverDisk: true });
    const okVerify: GcpSshRunner = async (_ip, command) =>
      command.includes("compute-pool/booted")
        ? { ok: true, code: 0, out: "4\n15 GB RAM", err: "" }
        : { ok: true, code: 0, out: "ENV_VERIFY ok=1\nTOOLCHAINS_VERIFY bad=0", err: "" };
    const r2 = await bakeGcp({ union, env: sampleEnv, cfg: loadGcpConfig(cfgFile), officialCredits: freshOfficial, configFile: cfgFile, run: g2.run, sshRun: okVerify, pubKey: "ssh-ed25519 AAA", now, log: () => {} });
    expect(r2.ok).toBe(false);
    expect(r2.reason).toMatch(/images create/);
    expect(JSON.parse(readFileSync(cfgFile, "utf8")).cpuImage).toBeUndefined();
    expect(g2.vms()).toEqual([]);
    expect(g2.diskGone()).toBe(true);
  });
});

describe("GCP golden image placement & createVm", () => {
  test("activeGcpCpuImage switches placeTools('gcp') from the stock image's facts to the golden image's (with caps overlay)", () => {
    const prevImg = process.env.COMPUTE_GCP_IMAGE;
    const prevCfg = process.env.COMPUTE_GCP_CONFIG;
    const cfgFile = path.join(tmp, "gcp-place-cfg.json");
    writeFileSync(cfgFile, JSON.stringify({ project: DEFAULT_GCP.project }));
    try {
      delete process.env.COMPUTE_GCP_IMAGE;
      process.env.COMPUTE_GCP_CONFIG = cfgFile;
      expect(activeGcpCpuImage()).toBeNull();
      const stock = placeTools("gcp", null);
      expect(stock.bun).toBe(false);
      expect(stock.cargo).toBe(false);
      expect(stock.go).toBe(false);
      expect(stock.java).toBe(false);
      expect(stock.node).toBe(false);
      expect(stock.python3).toBe(true);
      expect(missingTool("cargo test", "gcp", null)).toBe("it has no cargo");
      expect(Object.keys(readSeeds()["gcp-image:stock"].tools)).toContain("bun");

      // Enable golden image via gcp.json cpuImage
      saveGcpConfig({ cpuImage: GCP_GOLDEN_IMAGE_DEFAULT }, cfgFile);
      expect(activeGcpCpuImage()).toBe(GCP_GOLDEN_IMAGE_DEFAULT);
      const golden = placeTools("gcp", null);
      for (const tool of ["bun", "node", "python", "python3", "cargo", "rustc", "kache", "java", "go", "git", "rg", "jq", "watch-run", "zstd", "rsync"]) {
        expect(readSeeds()[`gcp-image:${GCP_GOLDEN_IMAGE_DEFAULT}`].tools[tool]).toBeTruthy();
        expect(golden[tool]).toBe(true);
      }
      expect(missingTool("cargo test && bun test && go test ./...", "gcp", null)).toBeNull();
      // caps.json probe / exit 127 learning still overlays the golden baseline
      expect(missingTool("cargo test", "gcp", { hosts: { gcp: { tools: { cargo: null } } } })).toBe("it has no cargo");
      // gcpTarget also reflects the golden image when configured
      expect(gcpTarget(["bun", "cargo", "go", "python"]).label).toBe(`GCP ${GCP_GOLDEN_IMAGE_DEFAULT}`);
      expect(gcpTarget(["bun", "cargo", "go", "python"]).tools.bun).toBe("1.4.5");

      // COMPUTE_GCP_IMAGE overrides gcp.json (including "none" to revert to stock)
      process.env.COMPUTE_GCP_IMAGE = "compute-dev-v2";
      expect(activeGcpCpuImage()).toBe("compute-dev-v2");
      process.env.COMPUTE_GCP_IMAGE = "none";
      expect(activeGcpCpuImage()).toBeNull();
      expect(placeTools("gcp", null).bun).toBe(false);
    } finally {
      if (prevImg === undefined) delete process.env.COMPUTE_GCP_IMAGE;
      else process.env.COMPUTE_GCP_IMAGE = prevImg;
      if (prevCfg === undefined) delete process.env.COMPUTE_GCP_CONFIG;
      else process.env.COMPUTE_GCP_CONFIG = prevCfg;
    }
  });

  test("createVm boots --image=<cpuImage> --image-project=<project> for CPU jobs when configured, and stock or GPU otherwise", async () => {
    const calls: string[][] = [];
    const run = async (args: string[]) => {
      calls.push(args);
      return { ok: true, code: 0, out: JSON.stringify([{ name: args[3], zone: "zones/us-central1-a", networkInterfaces: [{ accessConfigs: [{ natIP: "1.2.3.4" }] }] }]), err: "" };
    };
    const cfg = { ...DEFAULT_GCP, project: "example-compute-proj", cpuImage: "compute-dev-v1" };
    expect(cpuImageArgs(cfg, { env: {} })).toEqual(["--image=compute-dev-v1", "--image-project=example-compute-proj"]);
    expect(cpuImageArgs(DEFAULT_GCP, { env: {} })).toEqual(["--image-family=ubuntu-2404-lts-amd64", "--image-project=ubuntu-os-cloud"]);

    await createVm({ name: "pool-cpu", spec: { machine: "e2-standard-4", family: "e2", vcpu: 4, ramGb: 16 }, cfg, hours: 1, labels: { "compute-pool": "1" }, pubKey: "ssh-ed25519 AAA", run });
    expect(calls[0]).toEqual(expect.arrayContaining(["--image=compute-dev-v1", "--image-project=example-compute-proj"]));
    expect(calls[0]).not.toContain("--image-family=ubuntu-2404-lts-amd64");

    await createVm({ name: "pool-gpu", spec: { tier: "T4", machine: "n1-standard-4", family: "n1", vcpu: 4, ramGb: 15, accel: "nvidia-tesla-t4" }, cfg, hours: 1, labels: { "compute-pool": "1" }, pubKey: "ssh-ed25519 AAA", run });
    expect(calls[1]).toEqual(expect.arrayContaining(["--image-family=pytorch-2-9-cu129-ubuntu-2404-nvidia-580", "--image-project=deeplearning-platform-release"]));
  });

  test("OCI image (compute-dev:latest) & env/verify.ts --json gate: parses verdicts, rejects failing pins, and gates CLI oci", async () => {
    const passJson = JSON.stringify({
      ok: true,
      passed: 2,
      total: 2,
      platform: "linux-x64",
      results: [
        { name: "bun", ok: true, got: "1.4.5", want: "1.4.5" },
        { name: "rustc", ok: true, got: "1.99.1", want: "1.99.1" },
      ],
    });
    const failJson = JSON.stringify({
      ok: false,
      passed: 1,
      total: 2,
      platform: "linux-x64",
      results: [
        { name: "bun", ok: true, got: "1.4.5", want: "1.4.5" },
        { name: "kache", ok: false, got: null, want: "2.5.1", problem: "not found on PATH" },
      ],
    });
    expect(parseEnvVerifyJson(`== step\n${passJson}\nENV_VERIFY ok=1`)).toEqual({ ok: true, passed: 2, total: 2, failed: [], platform: "linux-x64" });
    expect(parseEnvVerifyJson(failJson)).toEqual({ ok: false, passed: 1, total: 2, failed: ["kache (not found on PATH)"], platform: "linux-x64" });
    // Even if ENV_VERIFY ok=1 appeared, a failing JSON verdict fails verifyBakeOutput.
    expect(verifyBakeOutput(0, `${failJson}\nENV_VERIFY ok=1\nTOOLCHAINS_VERIFY bad=0`, true)).toBe(false);
    expect(verifyBakeOutput(0, `${passJson}\nENV_VERIFY ok=1\nTOOLCHAINS_VERIFY bad=0`, true)).toBe(true);

    expect(ociProbeScript()).toContain(OCI_IMAGE_DEFAULT);
    expect(ociProbeScript()).toContain("verify.ts --manifest /opt/compute-env/mise.toml --json");

    const okProbe = parseOciProbe(`OCI_DOCKER=1\nOCI_PRESENT=1\nOCI_META=sha256:4046269d21e1 3280000000 2026-12-15T10:00:00Z\nOCI_VERIFY_BEGIN\n${passJson}\nOCI_VERIFY_END\n`, { host: "t3" });
    expect(okProbe).toMatchObject({ ok: true, image: OCI_IMAGE_DEFAULT, host: "t3", docker: true, present: true, sizeBytes: 3280000000 });
    const badProbe = parseOciProbe(`OCI_DOCKER=1\nOCI_PRESENT=1\nOCI_META=sha256:4046269d21e1 3280000000 2026-12-15T10:00:00Z\nOCI_VERIFY_BEGIN\n${failJson}\nOCI_VERIFY_END\n`, { host: "t3" });
    expect(badProbe.ok).toBe(false);
    expect(badProbe.error).toContain("kache");
    expect(parseOciProbe("OCI_DOCKER=0\n").error).toContain("docker unavailable");
    expect(parseOciProbe("OCI_DOCKER=1\nOCI_PRESENT=0\n").error).toContain("not present");

    const okExec: Exec = async () => ({ code: 0, out: `OCI_DOCKER=1\nOCI_PRESENT=1\nOCI_META=sha256:4046269d21e1 3280000000 2026-12-15T10:00:00Z\nOCI_VERIFY_BEGIN\n${passJson}\nOCI_VERIFY_END\n`, err: "" });
    const res = await probeOci({ host: "t3", exec: okExec });
    expect(res.ok).toBe(true);
    expect(await cli(["oci", "--host", "t3", "--json"], { exec: okExec })).toBe(0);
    const failExec: Exec = async () => ({ code: 0, out: `OCI_DOCKER=1\nOCI_PRESENT=0\n`, err: "" });
    expect(await cli(["oci", "--host", "t3"], { exec: failExec })).toBe(1);
  });
});
