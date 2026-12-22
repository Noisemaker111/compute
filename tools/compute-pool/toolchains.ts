#!/usr/bin/env bun
// Toolchains: every runtime and CLI the owner's repos need, read from the manifests they already carry, unioned across the fleet and checked against what each sandbox target really has, so a job never dies with exit 127 or fetches a toolchain on demand.
//   bun tools/compute-pool/toolchains.ts [status] [--json] [--root <repo>]... [--host <ssh-alias>] [--no-vps]   matrix: Tool | Needed by | Local PC | OVH KS-5 | Boat | GCP | Status
//   bun tools/compute-pool/toolchains.ts scan [--json] [--root <repo>]...                               the fleet union only
//   bun tools/compute-pool/toolchains.ts bake <vps|boat|gcp> [--apply] [--snapshot <name>] [--image <name>]  dry run by default: what is missing there + the exact script
// Manifests read (no custom format): ~/.compute-fleet/env/mise.toml (when present, unified compute-dev pins + verify.ts gate), mise.toml/.mise.toml/.tool-versions (a repo-root one overrides what the rest infer), rust-toolchain(.toml)/Cargo.toml,
// go.mod, package.json (engines, packageManager) + bun.lock(b), pyproject.toml/requirements.txt/.python-version/*.py under bench|tools|scripts,
// *.mjs under tools|scripts, build.gradle(.kts)/pom.xml/.java-version, compute.json needs (repo and task: java majors as jdk@<major>, tools with minimum versions). CORE_TOOLS are always in the union. Default repos: ~/Projects/*.
// Targets: local = capabilities.mjs toolchains() live; vps = one `ssh -o BatchMode=yes t3 bash -s` probe, each name as itself (no aliases);
// boat and gcp = facts.mjs facts of the snapshot / image their VMs boot from (a bake probes them; facts-seed.json until then). jdk@<major> rows: every JDK major a repo declares (compute.json needs.java), all baked side by side.
// bake --apply: vps runs the script over ssh to the VPS (sudo) and re-probes it over the pool login; boat is boatGuard-gated (never the wallet), boots a temp VM from the
// current snapshot, bakes + verifies (0 bad + env/verify.ts when present), saves --snapshot (default compute-base-v2), deletes the VM;
// gcp is spend-guarded via openGcp, boots a temp e2-standard-4 Spot VM from stock Ubuntu, bakes + verifies, stops it, creates --image (default compute-dev-v1), records cpuImage in gcp.json, and deletes the temp VM + disk in finally.
// Tests: tools/compute-pool/toolchains.test.ts.
import { execFile, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
// @ts-ignore plain .mjs modules without declarations
import { BOAT_SNAPSHOT, BOAT_TYPES, boatGuard, deleteSandbox, findBoat, parseJsonLines, readBilling } from "./boat.mjs";
import { readConfig, configuredBoatSnapshot, configuredVpsLogin, configuredVpsAlias } from "./config.mjs";
// @ts-ignore plain .mjs modules without declarations
import { TOOLCHAINS, toolchains } from "./capabilities.mjs";
// @ts-ignore plain .mjs modules without declarations
import { ensurePoolKey, POOL_KEY } from "./colab.mjs";
// @ts-ignore plain .mjs modules without declarations
import { activeGcpCpuImage, deleteVm, GCP_EXECUTION_DISABLED, GCP_EXECUTION_DISABLED_REASON, GCP_GOLDEN_IMAGE_DEFAULT, GCP_IMAGE_NAME_RE, gcpSshArgs, gcloudRun, loadGcpConfig, openGcp, readyCommand, saveGcpConfig } from "./gcp.mjs";
// @ts-ignore plain .mjs module
import { assertCloudAllowed } from "./state-dir.mjs";
// @ts-ignore plain .mjs module
import { factsFor, factsKey, PROBE_SH, parseProbe, saveProbe } from "./facts.mjs";
// @ts-ignore plain .mjs module
import { applyNeedToken, JDK_SCAN_SH, manifestNeedTokens } from "./needs.mjs";

// ---------- versions ----------

/** The version a manifest asks for, as dotted digits; undefined for "latest", "stable", "lts", "system", "nightly…" or nothing. */
export function normVersion(raw: unknown): string | undefined {
  const s = String(raw ?? "").trim().replace(/^["']|["']$/g, "");
  if (!s || /^(latest|stable|lts|system|nightly|beta|ref:|path:|prefix:)/i.test(s)) return undefined;
  return /(\d+(?:\.\d+)*)/.exec(s)?.[1];
}

/** A Java version as its major: "1.8" -> "8", "temurin-25.0.1" -> "25", "21" -> "21". */
export function javaVersion(raw: unknown): string | undefined {
  const v = normVersion(raw);
  if (!v) return undefined;
  const [a, b] = v.split(".");
  return a === "1" && b ? b : a;
}

/** -1, 0 or 1 comparing dotted numeric versions ("1.24" vs "1.24.0" is equal). */
export function cmpVersion(a: string, b: string): number {
  const x = a.split(".").map(Number);
  const y = b.split(".").map(Number);
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const d = (x[i] || 0) - (y[i] || 0);
    if (d) return d < 0 ? -1 : 1;
  }
  return 0;
}

export const maxVersion = (a?: string, b?: string) => (!a ? b : !b ? a : cmpVersion(a, b) >= 0 ? a : b);

// ---------- what a repo needs ----------

/** CLIs every sandbox needs whatever the repo: the pool's own plumbing. */
export const CORE_TOOLS = ["git", "rg", "jq", "watch-run", "zstd", "rsync"];
/** Display and bake order; anything else (rust@<pin>) sorts after its toolchain. */
export const TOOL_ORDER = ["python", "python3", "go", "bun", "node", "cargo", "rustc", "rust@", "kache", "java", "jdk@", "mise", "json-shape", ...CORE_TOOLS];
/** What a manifest's tool name means on PATH. */
const ALIASES: Record<string, string[]> = {
  rust: ["cargo", "rustc"], cargo: ["cargo"], rustc: ["rustc"], python: ["python", "python3"], python3: ["python", "python3"], golang: ["go"], go: ["go"],
  nodejs: ["node"], node: ["node"], bun: ["bun"], java: ["java"], ripgrep: ["rg"], rg: ["rg"],
};
const RUST_TOOLS = ["cargo", "rustc", "kache"];

export type Need = { minVersion?: string; sources: string[] };
export type RepoToolchain = { repo: string; dir: string; tools: Record<string, Need> };
export type UnionTool = { minVersion?: string; repos: string[]; sources: string[] };
export type FleetUnion = { tools: Record<string, UnionTool>; repos: RepoToolchain[] };

function addNeed(tools: Record<string, Need>, tool: string, source: string, version?: string) {
  const n = (tools[tool] ??= { sources: [] });
  if (!n.sources.includes(source)) n.sources.push(source);
  n.minVersion = maxVersion(n.minVersion, version);
}

/** One section (`[tools]` or `[vars]`) of a mise.toml: { key: value } (string, array's first, or { version = "..." }). */
export function parseMiseSection(text: string, section: string): Record<string, string> {
  const out: Record<string, string> = {};
  let inSection = false;
  for (const raw of String(text).split(/\r?\n/)) {
    const line = raw.replace(/\s+#.*$/, "").trim();
    if (/^\[/.test(line)) {
      inSection = line === `[${section}]`;
      continue;
    }
    if (!inSection) continue;
    const m = /^"?([^"=]+?)"?\s*=\s*(.+)$/.exec(line);
    if (!m) continue;
    const v = m[2].trim();
    const val = /^\[/.test(v) ? (/["']([^"']*)["']/.exec(v)?.[1] ?? "") : /^\{/.test(v) ? (/version\s*=\s*["']([^"']*)["']/.exec(v)?.[1] ?? "") : v.replace(/^["']|["']$/g, "");
    out[m[1].trim()] = val;
  }
  return out;
}

/** `[tools]` of a mise.toml: { go: "1.24", rust: "stable", ... } (string, array's first, or { version = "..." }). */
export const parseMise = (text: string): Record<string, string> => parseMiseSection(text, "tools");

/** `[vars]` of a mise.toml: { rust_toolchain: "1.99.1", kache_version: "2.5.1", mise_version: "2026.12.5" }. */
export const parseMiseVars = (text: string): Record<string, string> => parseMiseSection(text, "vars");

export type EnvManifest = {
  file: string;
  raw: string;
  tools: Record<string, string>;
  vars: Record<string, string>;
  verifyTs?: string;
  watchRun?: string;
  jsonShape?: string;
};

/** Compute's single pinned sandbox manifest (`~/.compute-fleet/env/mise.toml` + `verify.ts` + helper scripts), or null when ~/.compute-fleet isn't present. */
export function loadPinnedEnv(home = os.homedir()): EnvManifest | null {
  const file = path.join(home, ".compute-fleet", "env", "mise.toml");
  if (!existsSync(file)) return null;
  try {
    const raw = readFileSync(file, "utf8");
    const tools = parseMiseSection(raw, "tools");
    const vars = parseMiseSection(raw, "vars");
    if (!Object.keys(tools).length) return null;
    const readOpt = (p: string) => {
      try {
        return readFileSync(p, "utf8");
      } catch {
        return undefined;
      }
    };
    return {
      file,
      raw,
      tools,
      vars,
      verifyTs: readOpt(path.join(home, ".compute-fleet", "env", "verify.ts")),
      watchRun: readOpt(path.join(home, ".compute-fleet", "tools", "watch-run", "watch-run-linux.mjs")),
      jsonShape: readOpt(path.join(home, ".compute-fleet", "tools", "json-shape.ts")),
    };
  } catch {
    return null;
  }
}

/** Convert Compute's `env/mise.toml` manifest into a RepoToolchain entry so its exact pins join the fleet union. */
export function envManifestRepo(env: EnvManifest): RepoToolchain {
  const tools: Record<string, Need> = {};
  const src = "env/mise.toml";
  for (const [k, v] of Object.entries(env.tools)) {
    const { tools: names, version } = miseTool(k, v);
    for (const t of names) addNeed(tools, t, src, version);
  }
  if (env.vars.rust_toolchain) {
    const r = normVersion(env.vars.rust_toolchain);
    for (const t of ["cargo", "rustc"]) addNeed(tools, t, src, r);
    if (r) addNeed(tools, `rust@${r}`, src, r);
  }
  if (env.vars.kache_version) addNeed(tools, "kache", src, normVersion(env.vars.kache_version));
  if (env.vars.mise_version) addNeed(tools, "mise", src, normVersion(env.vars.mise_version));
  if (env.jsonShape !== undefined) addNeed(tools, "json-shape", src);
  return { repo: "compute-env", dir: path.dirname(env.file), tools: sortTools(tools) };
}

/** Merge Compute's pinned env manifest into a fleet union when present; returns `union` untouched when `env` is null. */
export function unionWithPinnedEnv(union: FleetUnion, env: EnvManifest | null | undefined): FleetUnion {
  if (!env) return union;
  const rest = union.repos.filter((r) => r.repo !== "compute-env");
  return fleetUnion([...rest, envManifestRepo(env)]);
}

/** asdf/mise `.tool-versions`: "golang 1.24.0" lines. */
export function parseToolVersions(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const raw of String(text).split(/\r?\n/)) {
    const [k, v] = raw.replace(/#.*$/, "").trim().split(/\s+/);
    if (k && v) out[k] = v;
  }
  return out;
}

/** The PATH names and version a mise/asdf entry stands for ("cargo:kache" -> kache, "aqua:BurntSushi/ripgrep" -> rg). */
export function miseTool(key: string, value: string): { tools: string[]; version?: string } {
  const name = key.includes(":") ? key.split(/[:/]/).pop()! : key;
  const tools = ALIASES[name] ?? [name];
  return { tools, version: tools.includes("java") ? javaVersion(value) : normVersion(value) };
}

/** rust-toolchain(.toml) channel when it pins an exact release ("1.99.1"); undefined for stable/nightly/beta. */
export function parseRustToolchain(text: string): string | undefined {
  const s = String(text);
  const ch = /channel\s*=\s*["']([^"']+)["']/.exec(s)?.[1] ?? (/^\s*\[/.test(s) ? "" : s.trim().split(/\s+/)[0]);
  return /^\d+\.\d+(\.\d+)?$/.test(ch ?? "") ? ch : undefined;
}

/** Cargo.toml's `rust-version`, the oldest Rust it builds with. */
export const parseCargo = (text: string) => normVersion(/^\s*rust-version\s*=\s*["']([^"']+)["']/m.exec(String(text))?.[1]);

/** go.mod: the `toolchain go1.x.y` line when present (Go downloads it on demand otherwise), else `go 1.x`. */
export function parseGoMod(text: string): string | undefined {
  const s = String(text);
  return normVersion(/^toolchain\s+go(\S+)/m.exec(s)?.[1]) ?? normVersion(/^go\s+(\S+)/m.exec(s)?.[1]);
}

/** package.json hints: packageManager "bun@1.4.3" / "pnpm@9", engines.node / engines.bun. */
export function parsePackageJson(text: string): { bun?: string | true; node?: string | true; pm?: string } {
  let j: any;
  try {
    j = JSON.parse(String(text));
  } catch {
    return {};
  }
  const out: { bun?: string | true; node?: string | true; pm?: string } = {};
  const pm = /^(\w+)@(.+)$/.exec(String(j?.packageManager ?? ""));
  if (pm) {
    out.pm = pm[1];
    if (pm[1] === "bun") out.bun = normVersion(pm[2]) ?? true;
    else out.node = true;
  }
  if (j?.engines?.node) out.node = normVersion(j.engines.node) ?? true;
  if (j?.engines?.bun) out.bun = maxVersion(typeof out.bun === "string" ? out.bun : undefined, normVersion(j.engines.bun)) ?? true;
  return out;
}

/** pyproject.toml `requires-python = ">=3.11"`. */
export const parsePyproject = (text: string) => normVersion(/^\s*requires-python\s*=\s*["']([^"']+)["']/m.exec(String(text))?.[1]);

/** The JDK a Gradle build targets: JavaLanguageVersion.of(N), jvmToolchain(N), source/targetCompatibility, options.release; `project.x` reads gradle.properties. */
export function parseGradle(text: string, props: Record<string, string> = {}): string | undefined {
  const s = String(text);
  const val = (v: string) => {
    const p = /^(?:project\.)?(\w+)(?:\s+as\s+int)?$/.exec(v.trim());
    if (p && props[p[1]] !== undefined && !/^\d/.test(v.trim())) return props[p[1]];
    return v;
  };
  let best: string | undefined;
  const pats = [
    /JavaLanguageVersion\.of\(\s*([^)]+?)\s*\)/g,
    /jvmToolchain\(\s*([^)]+?)\s*\)/g,
    /(?:source|target)Compatibility\s*=\s*(?:JavaVersion\.(?:VERSION_)?(?:toVersion\()?)?\s*['"]?([\w.]+)['"]?\)?/g,
    /options\.release(?:\.set\()?\s*=?\s*([\w.]+)/g,
  ];
  for (const re of pats)
    for (const m of s.matchAll(re)) {
      const v = javaVersion(val(m[1]).replace(/_/g, "."));
      if (v) best = maxVersion(best, v);
    }
  return best;
}

/** key=value lines of gradle.properties. */
export function parseProperties(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const raw of String(text).split(/\r?\n/)) {
    const m = /^\s*([\w.]+)\s*[=:]\s*(.*?)\s*$/.exec(raw);
    if (m && !raw.trim().startsWith("#")) out[m[1]] = m[2];
  }
  return out;
}

/** pom.xml's maven.compiler.release/source/target, <release>, <java.version>. */
export function parsePom(text: string): string | undefined {
  let best: string | undefined;
  for (const m of String(text).matchAll(/<(?:maven\.compiler\.(?:release|source|target)|release|java\.version)>\s*([\d.]+)\s*</g)) best = maxVersion(best, javaVersion(m[1]));
  return best;
}

const SKIP_DIRS = new Set(["node_modules", "target", "dist", "build", "out", "vendor", "venv", "__pycache__"]);
const DOT_MANIFESTS = new Set([".mise.toml", ".tool-versions", ".python-version", ".java-version"]);
const MANIFEST = /(^|\/)(mise\.toml|\.mise\.toml|\.tool-versions|rust-toolchain(\.toml)?|Cargo\.toml|go\.mod|package\.json|bun\.lockb?|package-lock\.json|pnpm-lock\.yaml|yarn\.lock|pyproject\.toml|requirements\.txt|\.python-version|build\.gradle(\.kts)?|gradle\.properties|pom\.xml|\.java-version)$/;
const SCRIPT_DIR = /(^|\/)(bench|tools|scripts)\//;

/** Is this repo-relative path one the scanner reads? */
export const isManifest = (rel: string) => {
  const dirs = rel.split("/").slice(0, -1);
  if (dirs.some((d) => d.startsWith(".") || SKIP_DIRS.has(d))) return false; // vendored or generated trees are someone else's needs
  return MANIFEST.test(rel) || rel === "compute.json" || (SCRIPT_DIR.test(rel) && /\.(py|mjs)$/.test(rel));
};

/** Files a fs walk finds (no git): depth <= 4, no dot dirs, no dependency/build dirs. */
export function walkFiles(dir: string, depth = 4, rel = ""): string[] {
  let ents: import("node:fs").Dirent[];
  try {
    ents = readdirSync(path.join(dir, rel), { withFileTypes: true });
  } catch {
    return [];
  }
  const out: string[] = [];
  for (const e of ents) {
    const r = rel ? `${rel}/${e.name}` : e.name;
    if (e.isDirectory()) {
      if (depth > 0 && !e.name.startsWith(".") && !SKIP_DIRS.has(e.name)) out.push(...walkFiles(dir, depth - 1, r));
    } else if (!e.name.startsWith(".") || DOT_MANIFESTS.has(e.name)) out.push(r);
  }
  return out;
}

function sh(cmd: string, args: string[], opts: { cwd?: string; maxBuffer?: number } = {}): Promise<{ code: number; out: string }> {
  return new Promise((res) => {
    execFile(cmd, args, { cwd: opts.cwd, windowsHide: true, maxBuffer: opts.maxBuffer ?? 64 << 20 }, (err, stdout) => res({ code: err ? ((err as any).code === "ENOENT" ? 127 : Number((err as any).code) || 1) : 0, out: String(stdout ?? "") }));
  });
}

/** Tracked + untracked-not-ignored files of a git repo (ignored build output never counts); a fs walk when it isn't one. */
export async function listRepoFiles(dir: string): Promise<string[]> {
  if (existsSync(path.join(dir, ".git"))) {
    const r = await sh("git", ["-C", dir, "ls-files", "-z", "--cached", "--others", "--exclude-standard"]);
    if (r.code === 0) return [...new Set(r.out.split("\0").filter(Boolean))];
  }
  return walkFiles(dir);
}

/**
 * The toolchains a compute.json declares (needs.mjs schema, repo-wide `needs` and every task's `needs`): each JDK major as
 * jdk@<major> (so a bake installs Java 8, 17 and 21 side by side, not one Java), each tool with its minimum version.
 */
export function declaredToolchains(text: string, where = "compute.json"): [string, string | undefined][] {
  let j: any;
  try {
    j = JSON.parse(String(text).replace(/^﻿/, ""));
  } catch {
    return [];
  }
  const out: [string, string | undefined][] = [];
  const blocks: [string, unknown][] = [[`${where} needs`, j?.needs]];
  for (const [name, task] of Object.entries(j?.tasks ?? {})) blocks.push([`${where} tasks.${name}.needs`, (task as any)?.needs]);
  for (const [at, needs] of blocks) {
    const need: any = {};
    for (const token of manifestNeedTokens(needs, at)) applyNeedToken(need, token);
    for (const m of need.java ?? []) out.push([`jdk@${m}`, String(m)]);
    for (const [tool, min] of Object.entries(need.tools ?? {})) out.push([tool, (min as string) || undefined]);
  }
  return out;
}

/** What one repo needs, from its own manifests. `files` (repo-relative, "/"-separated) skips listing; default: a fs walk. */
export function scanRepoToolchains(repoDir: string, opts: { files?: string[]; name?: string } = {}): RepoToolchain {
  const dir = path.resolve(repoDir);
  const files = (opts.files ?? walkFiles(dir)).map((f) => f.replace(/\\/g, "/")).filter(isManifest).sort();
  const read = (rel: string) => {
    try {
      return readFileSync(path.join(dir, rel), "utf8");
    } catch {
      return "";
    }
  };
  const tools: Record<string, Need> = {};
  const has = new Set(files);
  const usesBun = files.some((f) => /(^|\/)bun\.lockb?$/.test(f)) || files.some((f) => /(^|\/)package\.json$/.test(f) && parsePackageJson(read(f)).bun);
  const overrides: [string, Record<string, string>][] = [];
  const rootProps = has.has("gradle.properties") ? parseProperties(read("gradle.properties")) : {};
  for (const f of files) {
    const base = path.posix.basename(f);
    const sibling = (n: string) => (path.posix.dirname(f) === "." ? n : `${path.posix.dirname(f)}/${n}`);
    if (base === "mise.toml" || base === ".mise.toml" || base === ".tool-versions") {
      const entries = base === ".tool-versions" ? parseToolVersions(read(f)) : parseMise(read(f));
      if (!f.includes("/")) overrides.push([f, entries]); // the repo root's file wins over what the rest infer
      else for (const [k, v] of Object.entries(entries)) for (const t of miseTool(k, v).tools) addNeed(tools, t, f, miseTool(k, v).version);
    } else if (base === "rust-toolchain.toml" || base === "rust-toolchain") {
      for (const t of RUST_TOOLS) addNeed(tools, t, f);
      const pin = parseRustToolchain(read(f));
      if (pin) addNeed(tools, `rust@${pin}`, f, pin);
    } else if (base === "Cargo.toml") {
      const v = parseCargo(read(f));
      for (const t of RUST_TOOLS) addNeed(tools, t, f, t === "kache" ? undefined : v);
    } else if (base === "go.mod") addNeed(tools, "go", f, parseGoMod(read(f)));
    else if (base === "package.json") {
      const p = parsePackageJson(read(f));
      if (p.bun) addNeed(tools, "bun", f, typeof p.bun === "string" ? p.bun : undefined);
      const otherLock = ["package-lock.json", "pnpm-lock.yaml", "yarn.lock"].some((n) => has.has(sibling(n)));
      if (p.node || otherLock || !usesBun) addNeed(tools, "node", f, typeof p.node === "string" ? p.node : undefined);
    } else if (base === "bun.lock" || base === "bun.lockb") addNeed(tools, "bun", f);
    else if (base === "package-lock.json" || base === "pnpm-lock.yaml" || base === "yarn.lock") addNeed(tools, "node", f);
    else if (base === "pyproject.toml" || base === "requirements.txt" || base === ".python-version") {
      const v = base === "pyproject.toml" ? parsePyproject(read(f)) : base === ".python-version" ? normVersion(read(f).split(/\r?\n/)[0]) : undefined;
      for (const t of ["python", "python3"]) addNeed(tools, t, f, v);
    } else if (/\.py$/.test(base)) for (const t of ["python", "python3"]) addNeed(tools, t, `${path.posix.dirname(f)}/*.py`);
    else if (/\.mjs$/.test(base)) addNeed(tools, "node", `${path.posix.dirname(f)}/*.mjs`);
    else if (base === "build.gradle" || base === "build.gradle.kts") {
      const props = { ...rootProps, ...(has.has(sibling("gradle.properties")) ? parseProperties(read(sibling("gradle.properties"))) : {}) };
      addNeed(tools, "java", f, parseGradle(read(f), props));
    } else if (base === "pom.xml") addNeed(tools, "java", f, parsePom(read(f)));
    else if (base === ".java-version") addNeed(tools, "java", f, javaVersion(read(f).split(/\r?\n/)[0]));
    else if (f === "compute.json") for (const [tool, version] of declaredToolchains(read(f), f)) addNeed(tools, tool, f, version);
  }
  for (const [f, entries] of overrides)
    for (const [k, v] of Object.entries(entries)) {
      const { tools: names, version } = miseTool(k, v);
      for (const t of names) {
        const n = (tools[t] ??= { sources: [] });
        if (!n.sources.includes(f)) n.sources.push(f);
        n.minVersion = version; // mise pins the version this repo uses, so it replaces inferred minimums
      }
    }
  return { repo: opts.name ?? path.basename(dir), dir, tools: sortTools(tools) };
}

const rank = (t: string) => {
  const i = TOOL_ORDER.findIndex((o) => (o.endsWith("@") ? t.startsWith(o) : o === t));
  return i < 0 ? TOOL_ORDER.length : i;
};
export const toolSort = (a: string, b: string) => rank(a) - rank(b) || a.localeCompare(b);
function sortTools<T>(o: Record<string, T>): Record<string, T> {
  return Object.fromEntries(Object.keys(o).sort(toolSort).map((k) => [k, o[k]]));
}

/** Every repo's needs merged: the strictest minimum wins, plus CORE_TOOLS. Deterministic for the same inputs. */
export function fleetUnion(repos: RepoToolchain[], core: string[] = CORE_TOOLS): FleetUnion {
  const tools: Record<string, UnionTool> = {};
  const sorted = [...repos].sort((a, b) => a.repo.localeCompare(b.repo));
  for (const r of sorted)
    for (const [t, n] of Object.entries(r.tools)) {
      const u = (tools[t] ??= { repos: [], sources: [] });
      if (!u.repos.includes(r.repo)) u.repos.push(r.repo);
      for (const s of n.sources) u.sources.push(`${r.repo}:${s}`);
      const mv = maxVersion(u.minVersion, n.minVersion);
      if (mv) u.minVersion = mv;
    }
  for (const t of core) {
    const u = (tools[t] ??= { repos: [], sources: [] });
    if (!u.sources.includes("core")) u.sources.push("core");
  }
  for (const u of Object.values(tools)) u.sources.sort();
  return { tools: sortTools(tools), repos: sorted };
}

/** Repos scanned when none are named: every ~/Projects/* with .git or a manifest. */
export function defaultRepos(home = os.homedir()): string[] {
  const out: string[] = [];
  const projects = path.join(home, "Projects");
  let names: string[] = [];
  try {
    names = readdirSync(projects).sort();
  } catch {}
  for (const n of names) {
    const d = path.join(projects, n);
    try {
      if (!statSync(d).isDirectory()) continue;
      if (existsSync(path.join(d, ".git")) || readdirSync(d).some((f) => MANIFEST.test(f))) out.push(d);
    } catch {}
  }
  return out;
}

/** Scan repos in parallel (git ls-files each) and union them. */
export async function scanFleetRepos(roots: string[] = defaultRepos()): Promise<FleetUnion> {
  const repos = await Promise.all(roots.map(async (d) => scanRepoToolchains(d, { files: await listRepoFiles(d) })));
  return fleetUnion(repos);
}

// ---------- what each target has ----------

export type TargetId = "local" | "vps" | "boat" | "gcp";
/** tools: version, "present", null (not on PATH) or undefined (not known). rustup: the target's `rustup toolchain list`, for rust@<pin> rows. */
export type Target = { id: TargetId; label: string; source: string; tools: Record<string, string | null | undefined>; notes: Record<string, string>; error?: string; ms?: number; rustup?: string; jdks?: number[] };

/** rust@<pin> (a rustup toolchain) and jdk@<major> (a JDK of that major, any path) rows: answered from lists, not PATH. */
const isPin = (t: string) => t.startsWith("rust@") || t.startsWith("jdk@");
const isJdk = (t: string) => t.startsWith("jdk@");
const pinOf = (t: string) => t.slice(t.indexOf("@") + 1);
const hasPin = (list: string, pin: string) => String(list).split(/[\n,]/).some((l) => l.trim().startsWith(`${pin}-`));
/** A pin row's cell from a target's rustup list and JDK majors; undefined when the target never reported them. */
function pinCell(n: string, rustup: string | undefined, jdks: number[] | undefined): string | null | undefined {
  if (isJdk(n)) return jdks === undefined ? undefined : jdks.includes(Number(pinOf(n))) ? pinOf(n) : null;
  return rustup === undefined ? undefined : hasPin(rustup, pinOf(n)) ? pinOf(n) : null;
}
/** JDK majors from JDK_SCAN_SH's "<major> <path>" lines. */
const jdkMajors = (text: string) => [...new Set(String(text).split(/\r?\n/).map((l) => Number(l.split(" ")[0])).filter((m) => Number.isInteger(m) && m > 0))].sort((a, b) => a - b);

/** This machine, probed live through capabilities.mjs (each name as itself). */
export async function probeLocal(names: string[]): Promise<Target> {
  const t0 = performance.now();
  const plain = names.filter((n) => !isPin(n));
  // JDKs by the same scan the facts probe and the preflight use (bash; on Windows without bash they stay unknown).
  const scan = process.platform === "win32" ? Promise.resolve({ code: 1, out: "" }) : sh("bash", ["-c", `${JDK_SCAN_SH}\ncw_jdks`]);
  const [tools, rustup, jdkScan] = await Promise.all([toolchains(plain) as Promise<Record<string, string | number | null>>, sh("rustup", ["toolchain", "list"]), scan]);
  const out: Record<string, string | null | undefined> = {};
  const list = rustup.code === 0 ? rustup.out : "";
  const jdks = jdkScan.code === 0 ? jdkMajors(jdkScan.out) : undefined;
  for (const n of names) out[n] = isPin(n) ? pinCell(n, list, jdks) : tools[n] == null ? null : String(tools[n]);
  return { id: "local", label: "Local PC", source: `live probe on ${os.hostname().toLowerCase()} (capabilities.mjs)`, tools: out, notes: {}, ms: Math.round(performance.now() - t0), rustup: list, jdks };
}

/** The bash a Linux target runs to report every name: "name<TAB>path<TAB>first line of its version output", then "#rustup<TAB>toolchains". */
export function remoteProbeScript(names: string[]): string {
  const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
  const lines = [
    `p() { local t="$1"; shift; local w; w=$(command -v "$t" 2>/dev/null) || { printf '%s\\t\\t\\n' "$t"; return 0; }; printf '%s\\t%s\\t%s\\n' "$t" "$w" "$("$t" "$@" </dev/null 2>&1 | head -n1)"; }`,
  ];
  // Every check runs at once (each prints one short line, so lines never interleave); `wait` ends the script when the slowest answers.
  for (const n of names.filter((x) => !isPin(x))) lines.push(`p ${q(n)} ${((TOOLCHAINS as any)[n]?.args ?? ["--version"]).map(q).join(" ")} &`);
  lines.push(`printf '#rustup\\t%s\\n' "$(rustup toolchain list 2>/dev/null | tr '\\n' ',')" &`);
  lines.push(JDK_SCAN_SH, `printf '#jdks\\t%s\\n' "$(cw_jdks | cut -d' ' -f1 | tr '\\n' ',')" &`, "wait");
  return `${lines.join("\n")}\n`;
}

/** Parse remoteProbeScript output into versions (null = not on PATH; "present" = answers without a version). */
export function parseRemoteProbe(text: string, names: string[]): { tools: Record<string, string | null>; paths: Record<string, string>; rustup: string; jdks?: number[] } {
  const rows = new Map<string, [string, string]>();
  let rustup = "";
  let jdks: number[] | undefined;
  for (const line of String(text).split(/\r?\n/)) {
    const [name, where = "", ver = ""] = line.split("\t");
    if (name === "#rustup") rustup = where;
    else if (name === "#jdks") jdks = jdkMajors(where.split(",").join("\n"));
    else if (name) rows.set(name, [where, ver]);
  }
  const tools: Record<string, string | null> = {};
  const paths: Record<string, string> = {};
  for (const n of names) {
    if (isPin(n)) {
      tools[n] = pinCell(n, rustup, jdks) as string | null;
      continue;
    }
    const r = rows.get(n);
    if (!r || !r[0]) {
      tools[n] = r ? null : undefined as any;
      continue;
    }
    paths[n] = r[0];
    const parse = (TOOLCHAINS as any)[n]?.parse ?? ((t: string) => /\d+\.\d+(?:\.\d+)?/.exec(t)?.[0] ?? null);
    const v = parse(r[1]);
    tools[n] = v == null ? "present" : String(v);
  }
  return { tools, paths, rustup, jdks };
}

export type Exec = (host: string, script: string) => Promise<{ code: number; out: string; err: string }>;

/** `ssh -o BatchMode=yes <host> bash -s` with the script on stdin; no wall-clock timeout (ssh's own ConnectTimeout ends a dead link). */
export const sshExec: Exec = async (host, script) => {
  assertCloudAllowed("ssh", `toolchains ${host}`);
  return new Promise((res) => {
    const c = spawn("ssh", ["-o", "BatchMode=yes", host, "bash -s"], { windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
    let out = "";
    let err = "";
    c.stdout.on("data", (d) => (out += d));
    c.stderr.on("data", (d) => (err += d));
    c.on("error", (e) => res({ code: 127, out, err: e.message }));
    c.on("close", (code) => res({ code: code ?? 1, out, err }));
    c.stdin.end(script);
  });
};

/** The VPS as the pool's login sees it, in one SSH round trip. */
export async function probeVps(names: string[], { host = configuredVpsLogin(), exec = sshExec }: { host?: string; exec?: Exec } = {}): Promise<Target> {
  const t0 = performance.now();
  const base = { id: "vps" as const, label: "Remote Linux host", source: `live \`ssh -o BatchMode=yes ${host}\` probe (command -v + version, no aliases)`, notes: {} as Record<string, string> };
  const r = await exec(host, remoteProbeScript(names));
  if (r.code !== 0 && !r.out.trim()) return { ...base, tools: Object.fromEntries(names.map((n) => [n, undefined])), error: `ssh ${host} failed (exit ${r.code}): ${r.err.trim().split(/\r?\n/).pop() ?? ""}`, ms: Math.round(performance.now() - t0) };
  const { tools, paths, rustup, jdks } = parseRemoteProbe(r.out, names);
  for (const [n, p] of Object.entries(paths)) if (/^\/(srv|home)\//.test(p)) base.notes[n] = `only for this login (${p}), not system-wide`;
  return { ...base, tools, ms: Math.round(performance.now() - t0), rustup, jdks };
}

/** A target's matrix column from its facts (facts.mjs: a bake's probe of the image, else the seed): tools plus jdk@<major> rows. */
function factsTarget(id: "boat" | "gcp", names: string[], facts: any, { label, source, unlisted }: { label: string; source: string; unlisted: null | undefined }): Target {
  const tools: Record<string, string | null | undefined> = {};
  const notes: Record<string, string> = {};
  const jdks: number[] | undefined = facts?.jdks ? facts.jdks.map((j: { major: number }) => j.major) : undefined;
  for (const n of names) {
    tools[n] = isPin(n) ? pinCell(n, n.startsWith("rust@") ? undefined : "", jdks) : facts?.tools && n in facts.tools ? (facts.tools[n] == null ? null : String(facts.tools[n])) : unlisted;
    if (tools[n] === undefined) notes[n] = `not in the facts for ${label}${facts ? ` (${facts.source}, ${String(facts.asOf).slice(0, 10)})` : ""}`;
  }
  if (facts?.tools?.python === null && facts?.tools?.python3) notes.python = "bare `python` is not on PATH there, only python3 (MMT burst exit 127, 2026-12-09)";
  return { id, label, source, tools, notes, jdks };
}

/** Boat VMs as their snapshot's facts say (facts key boat-snapshot:<name>; no snapshot boots a plain VM). */
export function boatTarget(names: string[], { facts, snapshot = configuredBoatSnapshot() || BOAT_SNAPSHOT }: { facts?: any; snapshot?: string } = {}): Target {
  const key = factsKey("boat", { boatSnapshot: snapshot });
  const f = facts !== undefined ? facts : factsFor("boat", { boatSnapshot: snapshot });
  const label = snapshot && String(snapshot).toLowerCase() !== "none" ? `Boat ${snapshot}` : "Boat (plain VM)";
  return factsTarget("boat", names, f, { label, source: `facts ${key}${f ? ` (${f.source}, ${String(f.asOf).slice(0, 10)})` : " (none)"}`, unlisted: undefined });
}

/** GCP VMs as their image's facts say (facts key gcp-image:<image>, or gcp-image:stock for plain Ubuntu 24.04); unlisted tools are missing. */
export function gcpTarget(names: string[], { facts, image = activeGcpCpuImage() }: { facts?: any; image?: string | null } = {}): Target {
  const key = factsKey("gcp", { gcpImage: image });
  const f = facts !== undefined ? facts : factsFor("gcp", { gcpImage: image });
  return factsTarget("gcp", names, f, { label: image ? `GCP ${image}` : "GCP image", source: `facts ${key}${f ? ` (${f.source}, ${String(f.asOf).slice(0, 10)})` : " (none)"}`, unlisted: null });
}

// ---------- the matrix ----------

export type Status = "ok" | "missing" | "old" | "unknown";
export type Cell = { version: string | null | undefined; status: Status; note?: string };
export type Row = { tool: string; minVersion?: string; neededBy: string[]; cells: Partial<Record<TargetId, Cell>>; status: Status };
export type MissingEntry = { target: TargetId; tool: string; status: "missing" | "old"; have: string | null; need?: string; neededBy: string[] };

export function cellStatus(minVersion: string | undefined, have: string | null | undefined): Status {
  if (have === undefined) return "unknown";
  if (have === null) return "missing";
  if (minVersion && /^\d/.test(have) && cmpVersion(have, minVersion) < 0) return "old";
  return "ok";
}

const WORST: Status[] = ["ok", "unknown", "old", "missing"];

export function buildMatrix(union: FleetUnion, targets: Target[]): { rows: Row[]; missing: MissingEntry[] } {
  const rows: Row[] = [];
  const missing: MissingEntry[] = [];
  for (const [tool, u] of Object.entries(union.tools)) {
    const cells: Row["cells"] = {};
    let status: Status = "ok";
    for (const t of targets) {
      const have = t.tools[tool];
      const s = t.error ? "unknown" : cellStatus(u.minVersion, have);
      cells[t.id] = { version: have, status: s, ...(t.notes[tool] ? { note: t.notes[tool] } : {}) };
      if (WORST.indexOf(s) > WORST.indexOf(status)) status = s;
      if (s === "missing" || s === "old") missing.push({ target: t.id, tool, status: s, have: have ?? null, need: u.minVersion, neededBy: u.repos.length ? u.repos : ["core"] });
    }
    rows.push({ tool, ...(u.minVersion ? { minVersion: u.minVersion } : {}), neededBy: u.repos.length ? u.repos : ["core"], cells, status });
  }
  return { rows, missing };
}

export type Report = { scannedAt: string; union: FleetUnion; targets: Target[]; matrix: Row[]; missing: MissingEntry[]; ms: number };

/** The whole picture: union + every target probed in parallel. */
/** Every name capabilities.mjs knows (minus the GPU query): live probes start on these while the repos are still being scanned. */
export const PROBE_NAMES = Object.keys(TOOLCHAINS).filter((n) => n !== "nvidia-smi");

/** A probe cut to the union's names: rust@<pin> rows from its rustup list, names it never probed stay undefined. */
export function fitTarget(t: Target, names: string[]): Target {
  const tools: Target["tools"] = {};
  for (const n of names) tools[n] = isPin(n) ? (t.error ? undefined : pinCell(n, t.rustup, t.jdks)) : t.tools[n];
  return { ...t, tools };
}

export async function status({ roots, host = configuredVpsLogin(), exec = sshExec, vps = true, local = true, pinnedEnv }: { roots?: string[]; host?: string; exec?: Exec; vps?: boolean; local?: boolean; pinnedEnv?: EnvManifest | null } = {}): Promise<Report> {
  const t0 = performance.now();
  // The SSH round trip is the floor, so it overlaps the repo scan instead of waiting for the union.
  const live = (names: string[]) => [...(local ? [probeLocal(names)] : []), ...(vps ? [probeVps(names, { host, exec })] : [])];
  const fwEnv = pinnedEnv !== undefined ? pinnedEnv : roots ? null : loadPinnedEnv();
  const [scanned, first] = await Promise.all([scanFleetRepos(roots ?? defaultRepos()), Promise.all(live(PROBE_NAMES))]);
  const union = unionWithPinnedEnv(scanned, fwEnv);
  const names = Object.keys(union.tools);
  const extra = names.filter((n) => !isPin(n) && !PROBE_NAMES.includes(n));
  const more = extra.length ? await Promise.all(live(extra)) : [];
  const merged = first.map((t, i) => (more[i] ? { ...t, tools: { ...t.tools, ...more[i].tools }, notes: { ...t.notes, ...more[i].notes } } : t));
  const targets = [...merged.map((t) => fitTarget(t, names)), boatTarget(names), gcpTarget(names)];
  const { rows, missing } = buildMatrix(union, targets);
  return { scannedAt: new Date().toISOString(), union, targets, matrix: rows, missing, ms: Math.round(performance.now() - t0) };
}

const cellText = (c?: Cell, min?: string) =>
  !c ? "-" : c.status === "missing" ? "MISSING" : c.status === "old" ? `OLD ${c.version}<${min}` : c.status === "unknown" ? "?" : String(c.version);

/** The scannable table. */
export function formatMatrix(r: Pick<Report, "matrix" | "targets" | "union" | "missing">): string {
  const head = ["Tool", "Needed by", ...r.targets.map((t) => t.label), "Status"];
  const body = r.matrix.map((row) => {
    const by = row.neededBy.length > 3 ? `${row.neededBy.slice(0, 3).join(",")} +${row.neededBy.length - 3}` : row.neededBy.join(",");
    const bad = r.targets.filter((t) => ["missing", "old"].includes(row.cells[t.id]?.status ?? "")).map((t) => `${row.cells[t.id]!.status.toUpperCase()} ${t.id}`);
    const unk = r.targets.filter((t) => row.cells[t.id]?.status === "unknown").map((t) => t.id);
    return [
      `${row.tool}${row.minVersion ? ` >=${row.minVersion}` : ""}`,
      by,
      ...r.targets.map((t) => cellText(row.cells[t.id], row.minVersion)),
      bad.length ? bad.join(", ") : unk.length ? `ok (? ${unk.join(",")})` : "ok",
    ];
  });
  const w = head.map((h, i) => Math.max(h.length, ...body.map((b) => b[i].length)));
  const fmt = (cols: string[]) => cols.map((c, i) => c.padEnd(w[i])).join("  ").trimEnd();
  const lines = [fmt(head), w.map((n) => "-".repeat(n)).join("  "), ...body.map(fmt)];
  const repos = r.union.repos.filter((x) => Object.keys(x.tools).length);
  lines.push("", `${r.union.repos.length} repos scanned (${repos.length} declare toolchains), ${r.matrix.length} tools in the union, ${r.missing.length} missing/old cells`);
  for (const t of r.targets) {
    lines.push(`  ${t.label}: ${t.error ?? t.source}${t.ms != null ? ` (${t.ms} ms)` : ""}`);
    for (const [tool, note] of Object.entries(t.notes)) if (!/^not recorded/.test(note)) lines.push(`    ${tool}: ${note}`);
  }
  return lines.join("\n");
}

// ---------- bake ----------

export type BakeTarget = "vps" | "boat" | "gcp";
/** What a bake installs when the union names no newer minimum: one fleet-wide version, the Boat snapshot's where it has one. */
export const BAKE_DEFAULTS = { go: "1.27.5", bun: "1.4.5", node: "24", java: "21", kache: "2.5.1" };
export const OCI_IMAGE_DEFAULT = "compute-dev:latest";
export type BakeOpts = { union?: FleetUnion; payloads?: { "watch-run"?: string }; env?: EnvManifest | null; display?: boolean; verifyUser?: string };
export type EnvVerifyVerdict = { ok: boolean; passed: number; total: number; failed: string[]; platform?: string };

/** Parse `bun env/verify.ts --json` output (even when embedded inside multi-line bake or docker logs). */
export function parseEnvVerifyJson(text: string): EnvVerifyVerdict | null {
  const s = String(text ?? "");
  // Find the last JSON object containing `"results":` and `"ok":`
  const idx = s.lastIndexOf('{"ok"');
  const start = idx >= 0 ? idx : s.search(/\{\s*"ok"\s*:/);
  if (start < 0) return null;
  let depth = 0;
  let inStr = false;
  let esc = false;
  let end = -1;
  for (let i = start; i < s.length; i++) {
    const ch = s[i];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === "\\") esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') inStr = true;
    else if (ch === "{") depth++;
    else if (ch === "}" && --depth === 0) {
      end = i + 1;
      break;
    }
  }
  if (end < 0) return null;
  try {
    const j = JSON.parse(s.slice(start, end));
    if (typeof j?.ok !== "boolean" || !Array.isArray(j?.results)) return null;
    const failed = j.results.filter((r: any) => !r?.ok).map((r: any) => `${r?.name ?? "?"}${r?.problem ? ` (${r.problem})` : ""}`);
    const total = Number.isFinite(j.total) ? Number(j.total) : j.results.length;
    const passed = Number.isFinite(j.passed) ? Number(j.passed) : j.results.length - failed.length;
    return { ok: j.ok && failed.length === 0, passed, total, failed, ...(typeof j.platform === "string" ? { platform: j.platform } : {}) };
  } catch {
    return null;
  }
}

/** True only when the bake script exited 0, union verify reported bad=0, and (when env/verify.ts was run) ENV_VERIFY ok=1 (plus JSON ok when present). */
export function verifyBakeOutput(code: number, out: string, requireEnvVerify = false): boolean {
  if (code !== 0) return false;
  if (!/TOOLCHAINS_VERIFY bad=0/.test(out)) return false;
  if (requireEnvVerify) {
    if (!/ENV_VERIFY ok=1/.test(out)) return false;
    const parsed = parseEnvVerifyJson(out);
    if (parsed && !parsed.ok) return false;
  }
  return true;
}

/** Tools a target needs baked: missing or old there (unknown counts too, the script is idempotent). */
export function bakeList(missing: MissingEntry[], target: TargetId): string[] {
  return [...new Set(missing.filter((m) => m.target === target).map((m) => m.tool))].sort(toolSort);
}

const APT: Record<string, string> = { git: "git", jq: "jq", zstd: "zstd", rsync: "rsync", rg: "ripgrep", python3: "python3" };

/** Oldest clang-cl the Windows SDK and MSVC headers that cargo-xwin fetches accept (older ones stop on the headers). */
export const CLANG_CL_MIN_MAJOR = 19;
const CROSS_LLVM = 20;

/**
 * A Windows caller's `cargo build` runs on a Linux place as `cargo xwin build --target x86_64-pc-windows-msvc`
 * (cargo-target.mjs) and its .exe comes back. That needs cargo-xwin, clang-cl >= CLANG_CL_MIN_MAJOR, lld-link and
 * llvm-lib on PATH; Ubuntu 24.04's default clang is 18, so LLVM 20 is installed beside it and only these three names
 * point at it. Idempotent: a box that already has a new enough clang-cl and both tools changes nothing.
 */
export function windowsCrossSteps(): string[] {
  const bin = `/usr/lib/llvm-${CROSS_LLVM}/bin`;
  return [
    "",
    `step 'Windows cross builds: cargo-xwin, clang-cl >= ${CLANG_CL_MIN_MAJOR}, lld-link, llvm-lib'`,
    "cl_major=$(clang-cl --version 2>/dev/null | grep -oE 'version [0-9]+' | grep -oE '[0-9]+' | head -n1 || true)",
    `if [ -z "$cl_major" ] || [ "$cl_major" -lt ${CLANG_CL_MIN_MAJOR} ] || ! have lld-link || ! have llvm-lib; then`,
    `  apt_install clang-${CROSS_LLVM} lld-${CROSS_LLVM} llvm-${CROSS_LLVM}`,
    `  $SUDO ln -sf ${bin}/clang /usr/local/bin/clang-cl`,
    `  $SUDO ln -sf ${bin}/lld-link /usr/local/bin/lld-link`,
    `  $SUDO ln -sf ${bin}/llvm-lib /usr/local/bin/llvm-lib`,
    "fi",
    "have cargo-xwin || $SUDO env PATH=\"$PATH\" cargo install --locked cargo-xwin --root /usr/local",
    `clang-cl --version | head -n1; cargo-xwin --version | head -n1`,
  ];
}

/**
 * An idempotent Ubuntu 24.04 bash script that puts every listed tool on the system PATH (/usr/local/bin or /usr/bin), links
 * python -> python3, and ends by verifying every union tool (exit 1 if any is still missing or older than the union asks).
 * `input`: tool names, missing entries (only `target`'s), or a whole FleetUnion (bake everything).
 */
export function buildBakeScript(input: string[] | MissingEntry[] | FleetUnion, target: BakeTarget, opts: BakeOpts = {}): string {
  if (opts.verifyUser && !/^[a-z_][a-z0-9_.-]*[$]?$/i.test(opts.verifyUser)) throw new Error("Invalid verification user");
  const fwEnv = opts.env ?? null;
  const baseUnion = !Array.isArray(input) ? input : opts.union;
  const union = baseUnion ? unionWithPinnedEnv(baseUnion, fwEnv) : undefined;
  const list = !Array.isArray(input)
    ? Object.keys((union ?? input).tools)
    : (input as (string | MissingEntry)[]).flatMap((x) => (typeof x === "string" ? [x] : x.target === target ? [x.tool] : []));
  const want = new Set(list);
  const min = (t: string) => union?.tools[t]?.minVersion;
  const ver = (t: keyof typeof BAKE_DEFAULTS) => maxVersion(min(t), BAKE_DEFAULTS[t])!;
  const pins = [...want].filter((t) => isPin(t) && !isJdk(t)).map(pinOf).sort(cmpVersion);
  const jdkPins = [...want].filter(isJdk).map((t) => Number(pinOf(t))).filter((m) => Number.isInteger(m) && m > 0).sort((a, b) => a - b);
  const verifyTools = (union ? Object.keys(union.tools) : [...want]).sort(toolSort);
  const L: string[] = [];
  L.push(
    "#!/usr/bin/env bash",
    `# compute toolchains bake ${target}: puts what the fleet union needs and this target lacks on the system PATH (/usr/local/bin, /usr/bin).`,
    "# Idempotent: every step checks its tool first, so a second run changes nothing. Ends by verifying every union tool (exit 1 if any is missing or old).",
    `# To install: ${want.size ? [...want].sort(toolSort).join(" ") : "(nothing missing)"}`,
    "set -euo pipefail",
    'SUDO=""; [ "$(id -u)" -eq 0 ] || SUDO="sudo -n"',
    'have() { command -v "$1" >/dev/null 2>&1; }',
    '# ver_ge A B: A >= B (dotted versions); an empty A is never enough, an empty B always is.',
    'ver_ge() { [ -n "$1" ] && [ "$(printf \'%s\\n%s\\n\' "$2" "$1" | sort -V | head -n1)" = "$2" ]; }',
    "APT_UPDATED=0",
    'apt_install() { local need=(); for p in "$@"; do dpkg -s "$p" >/dev/null 2>&1 || need+=("$p"); done; [ ${#need[@]} -eq 0 ] && return 0; if [ "$APT_UPDATED" = 0 ]; then $SUDO env DEBIAN_FRONTEND=noninteractive apt-get update -qq; APT_UPDATED=1; fi; $SUDO env DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends "${need[@]}"; }',
    'step() { echo "== $*"; }',
  );
  if (fwEnv) {
    // Unified compute-dev path: install exact pins from ~/.compute-fleet/env/mise.toml (same layout as ~/.compute-fleet/env/Dockerfile).
    const miseVer = fwEnv.vars.mise_version || "2026.12.5";
    const rustVer = fwEnv.vars.rust_toolchain || "1.99.1";
    const kacheVer = fwEnv.vars.kache_version || BAKE_DEFAULTS.kache;
    const miseB64 = opts.display ? `<base64 of env/mise.toml, ${Buffer.byteLength(fwEnv.raw)} bytes>` : Buffer.from(fwEnv.raw).toString("base64");
    L.push(
      "",
      "step 'OS base packages + pool CLIs (zstd, rsync, git)'",
      "apt_install ca-certificates curl git openssh-client build-essential pkg-config libssl-dev perl unzip xz-utils zstd rsync",
      "",
      `step 'mise ${miseVer} (compute/env/mise.toml)'`,
      `if [ "$(mise --version 2>/dev/null | grep -oE '[0-9]{4}\\.[0-9]+\\.[0-9]+' | head -n1 || true)" != "${miseVer}" ]; then`,
      `  rel="https://github.com/jdx/mise/releases/download/v${miseVer}"`,
      `  f="mise-v${miseVer}-linux-x64-musl"`,
      '  curl -fsSL "$rel/$f" -o "/tmp/$f"',
      '  (cd /tmp && curl -fsSL "$rel/SHASUMS256.txt" | grep "  \\./$f\\$" | sha256sum -c -)',
      '  $SUDO install -m 755 "/tmp/$f" /usr/local/bin/mise && rm -f "/tmp/$f"',
      "fi",
      "",
      "step 'install pinned tools from env/mise.toml -> /opt/compute-env'",
      "$SUDO mkdir -p /opt/compute-env/bin /opt/mise",
      `printf '%s' '${miseB64}' | base64 -d | $SUDO tee /opt/compute-env/mise.toml >/dev/null`,
      "$SUDO env MISE_DATA_DIR=/opt/mise MISE_CACHE_DIR=/tmp/mise-cache MISE_GLOBAL_CONFIG_FILE=/opt/compute-env/mise.toml MISE_YES=1 mise install",
      'for d in $($SUDO env MISE_DATA_DIR=/opt/mise MISE_CACHE_DIR=/tmp/mise-cache MISE_GLOBAL_CONFIG_FILE=/opt/compute-env/mise.toml mise bin-paths); do',
      '  for f in "$d"/*; do',
      '    if [ -f "$f" ] && [ -x "$f" ]; then',
      '      $SUDO ln -sf "$f" "/opt/compute-env/bin/${f##*/}"',
      '      case "${f##*/}" in bun|node|npm|npx|python|python3|pip|pip3|java|javac|go|gofmt|rg|jq) $SUDO ln -sf "$f" "/usr/local/bin/${f##*/}" ;; esac',
      "    fi",
      "  done",
      "done",
      'py="$($SUDO env MISE_DATA_DIR=/opt/mise MISE_CACHE_DIR=/tmp/mise-cache MISE_GLOBAL_CONFIG_FILE=/opt/compute-env/mise.toml mise where python)/bin"',
      'for n in python python3; do $SUDO ln -sf "$py/python3" "/opt/compute-env/bin/$n"; $SUDO ln -sf "$py/python3" "/usr/local/bin/$n"; done',
      '$SUDO ln -sfn "$($SUDO env MISE_DATA_DIR=/opt/mise MISE_CACHE_DIR=/tmp/mise-cache MISE_GLOBAL_CONFIG_FILE=/opt/compute-env/mise.toml mise where java)" /opt/compute-env/java',
      "$SUDO chmod -R a+rX /opt/mise /opt/compute-env && $SUDO rm -rf /tmp/mise-cache",
      `printf '%s\\n' 'export MISE_DATA_DIR=/opt/mise MISE_GLOBAL_CONFIG_FILE=/opt/compute-env/mise.toml RUSTUP_HOME=/opt/rust/rustup CARGO_HOME=/opt/rust/cargo JAVA_HOME=/opt/compute-env/java' 'case ":$PATH:" in *:/opt/compute-env/bin:*) ;; *) PATH="/opt/compute-env/bin:/opt/rust/cargo/bin:$PATH" ;; esac; export PATH' | $SUDO tee /etc/profile.d/compute-env.sh >/dev/null`,
      'for kv in "MISE_DATA_DIR=/opt/mise" "MISE_GLOBAL_CONFIG_FILE=/opt/compute-env/mise.toml" "RUSTUP_HOME=/opt/rust/rustup" "CARGO_HOME=/opt/rust/cargo" "JAVA_HOME=/opt/compute-env/java"; do',
      '  k="${kv%%=*}"; grep -q "^${k}=" /etc/environment 2>/dev/null || echo "$kv" | $SUDO tee -a /etc/environment >/dev/null',
      "done",
      "",
      `step 'rust ${rustVer} (rustup -> /opt/rust)'`,
      `if ! have cargo || ! have rustc || [ "$(rustc --version 2>/dev/null | grep -oE '[0-9]+\\.[0-9]+\\.[0-9]+' | head -n1 || true)" != "${rustVer}" ]; then`,
      "  if [ -x /opt/rust/cargo/bin/rustup ]; then",
      `    $SUDO env RUSTUP_HOME=/opt/rust/rustup CARGO_HOME=/opt/rust/cargo /opt/rust/cargo/bin/rustup toolchain install "${rustVer}" --profile minimal --component clippy,rustfmt`,
      `    $SUDO env RUSTUP_HOME=/opt/rust/rustup CARGO_HOME=/opt/rust/cargo /opt/rust/cargo/bin/rustup default "${rustVer}"`,
      "  else",
      "    curl --proto '=https' --tlsv1.2 -fsSL https://sh.rustup.rs -o /tmp/rustup-init.sh",
      `    $SUDO env RUSTUP_HOME=/opt/rust/rustup CARGO_HOME=/opt/rust/cargo sh /tmp/rustup-init.sh -y --no-modify-path --profile minimal --component clippy,rustfmt --default-toolchain "${rustVer}" && rm -f /tmp/rustup-init.sh`,
      "  fi",
      "  $SUDO chmod -R a+rwX /opt/rust/cargo && $SUDO chmod -R a+rX /opt/rust/rustup",
      "  for b in cargo rustc rustdoc rustup rustfmt cargo-fmt cargo-clippy clippy-driver; do",
      '    [ -e "/opt/rust/cargo/bin/$b" ] || continue',
      `    printf '#!/bin/sh\\nexport RUSTUP_HOME="\${RUSTUP_HOME:-/opt/rust/rustup}" CARGO_HOME="\${CARGO_HOME:-/opt/rust/cargo}"\\nexec /opt/rust/cargo/bin/%s "$@"\\n' "$b" | $SUDO tee "/usr/local/bin/$b" >/dev/null`,
      '    $SUDO chmod 755 "/usr/local/bin/$b"',
      "  done",
      "fi",
      `if ! cargo clippy --version >/dev/null 2>&1 </dev/null && [ -x /opt/rust/cargo/bin/rustup ]; then`,
      `  $SUDO env RUSTUP_HOME=/opt/rust/rustup CARGO_HOME=/opt/rust/cargo /opt/rust/cargo/bin/rustup default "${rustVer}" >/dev/null 2>&1 || true`,
      `  $SUDO env RUSTUP_HOME=/opt/rust/rustup CARGO_HOME=/opt/rust/cargo /opt/rust/cargo/bin/rustup component add clippy rustfmt`,
      "fi",
    );
    const extraPins = pins.filter((p) => p !== rustVer);
    if (extraPins.length) {
      L.push("", `step 'extra pinned Rust toolchains: ${extraPins.join(" ")}'`);
      for (const p of extraPins) {
        L.push(`RUSTUP_HOME=/opt/rust/rustup CARGO_HOME=/opt/rust/cargo rustup toolchain list 2>/dev/null | grep -q "^${p}-" || $SUDO env RUSTUP_HOME=/opt/rust/rustup CARGO_HOME=/opt/rust/cargo rustup toolchain install ${p} --profile minimal --component clippy,rustfmt`);
      }
    }
    L.push(
      "",
      `step 'kache ${kacheVer} (musl release -> /usr/local/bin)'`,
      `if [ "$(kache --version 2>/dev/null | grep -oE '[0-9]+\\.[0-9]+\\.[0-9]+' | head -n1 || true)" != "${kacheVer}" ]; then`,
      `  kbase="https://github.com/kunobi-ninja/kache/releases/download/v${kacheVer}/kache-x86_64-unknown-linux-musl.tar.gz"`,
      '  curl -fsSL "$kbase" -o /tmp/kache-x86_64-unknown-linux-musl.tar.gz',
      '  curl -fsSL "$kbase.sha256" -o /tmp/kache-x86_64-unknown-linux-musl.tar.gz.sha256',
      "  (cd /tmp && sha256sum -c kache-x86_64-unknown-linux-musl.tar.gz.sha256)",
      "  $SUDO tar -xzf /tmp/kache-x86_64-unknown-linux-musl.tar.gz -C /usr/local/bin kache kache-engine kache-cl kache-clang-cl",
      "  rm -f /tmp/kache-x86_64-unknown-linux-musl.tar.gz*",
      "fi",
    );
    const wrSrc = opts.payloads?.["watch-run"] ?? fwEnv.watchRun;
    if (wrSrc != null) {
      const b64 = opts.display ? `<base64 of watch-run-linux.mjs, ${Buffer.byteLength(wrSrc)} bytes>` : Buffer.from(wrSrc).toString("base64");
      L.push(
        "",
        "step 'watch-run -> /usr/local/bin/watch-run'",
        "if ! have watch-run || ! watch-run --help 2>&1 | grep -q -- '--proc'; then",
        "  $SUDO mkdir -p /usr/local/lib/watch-run",
        `  printf '%s' '${b64}' | base64 -d | $SUDO tee /usr/local/lib/watch-run/watch-run.mjs >/dev/null`,
        "  $SUDO chmod 755 /usr/local/lib/watch-run/watch-run.mjs",
        "  $SUDO ln -sf /usr/local/lib/watch-run/watch-run.mjs /usr/local/bin/watch-run",
        "fi",
      );
    }
    if (fwEnv.jsonShape != null) {
      const jsB64 = opts.display ? `<base64 of json-shape.ts, ${Buffer.byteLength(fwEnv.jsonShape)} bytes>` : Buffer.from(fwEnv.jsonShape).toString("base64");
      L.push(
        "",
        "step 'json-shape -> /usr/local/bin/json-shape'",
        "if ! have json-shape; then",
        `  printf '%s' '${jsB64}' | base64 -d | $SUDO tee /opt/compute-env/json-shape.ts >/dev/null`,
        `  printf '#!/bin/sh\\nexec bun /opt/compute-env/json-shape.ts "$@"\\n' | $SUDO tee /usr/local/bin/json-shape >/dev/null`,
        "  $SUDO chmod 755 /usr/local/bin/json-shape",
        "fi",
      );
    }
    L.push(
      "",
      "export MISE_DATA_DIR=/opt/mise MISE_GLOBAL_CONFIG_FILE=/opt/compute-env/mise.toml RUSTUP_HOME=/opt/rust/rustup CARGO_HOME=/opt/rust/cargo JAVA_HOME=/opt/compute-env/java",
      'export PATH="/opt/compute-env/bin:/opt/rust/cargo/bin:$PATH"',
    );
  } else {
    const downloads = ["go", "bun", "node", "cargo", "rustc", "kache"].some((t) => want.has(t));
    if (downloads) L.push("", "have curl || apt_install curl ca-certificates", "apt_install ca-certificates tar xz-utils unzip");
    const apt = Object.keys(APT).filter((t) => want.has(t) && t !== "python3");
    for (const t of apt) L.push("", `step '${t}'`, `have ${t} || apt_install ${APT[t]}`);
    // python always works alongside python3: the router and scripts call both names.
    L.push("", "step 'python3 + python -> python3'", "have python3 || apt_install python3", 'if ! have python; then $SUDO ln -sf "$(command -v python3)" /usr/local/bin/python; fi');
    if (want.has("java")) {
      const j = javaVersion(ver("java"))!;
      L.push(
        "",
        `step 'java ${j} (OpenJDK)'`,
        `java_major() { java -version 2>&1 | head -n1 | grep -oE '"[0-9]+(\\.[0-9]+)?' | tr -d '"' | awk -F. '{ print ($1 == 1 ? $2 : $1) }'; }`,
        `if ! have java || [ "$(java_major)" -lt ${j} ]; then`,
        `  apt_install openjdk-${j}-jdk-headless`,
        `  J=/usr/lib/jvm/java-${j}-openjdk-$(dpkg --print-architecture)/bin`,
        '  [ -x "$J/java" ] && $SUDO update-alternatives --set java "$J/java"',
        '  [ -x "$J/javac" ] && $SUDO update-alternatives --set javac "$J/javac"',
        "fi",
      );
    }
    if (want.has("node")) {
      const n = normVersion(ver("node"))!.split(".")[0];
      L.push(
        "",
        `step 'node ${n} (NodeSource)'`,
        `if ! ver_ge "$(node --version 2>/dev/null | tr -d v)" "${min("node") ?? n}"; then`,
        `  curl -fsSL https://deb.nodesource.com/setup_${n}.x -o /tmp/nodesource.sh && $SUDO bash /tmp/nodesource.sh && rm -f /tmp/nodesource.sh`,
        "  $SUDO env DEBIAN_FRONTEND=noninteractive apt-get install -y -qq nodejs",
        "fi",
      );
    }
    if (want.has("bun")) {
      const b = ver("bun");
      L.push(
        "",
        `step 'bun ${b}'`,
        `if ! ver_ge "$(bun --version 2>/dev/null)" "${min("bun") ?? b}"; then`,
        `  curl -fsSL https://bun.sh/install -o /tmp/bun-install.sh && $SUDO env BUN_INSTALL=/usr/local bash /tmp/bun-install.sh "bun-v${b}" && rm -f /tmp/bun-install.sh`,
        "fi",
      );
    }
    if (want.has("go")) {
      const g = ver("go");
      L.push(
        "",
        `step 'go ${g} (go.dev tarball -> /usr/local/go)'`,
        `if ! ver_ge "$(go version 2>/dev/null | grep -oE 'go[0-9]+(\\.[0-9]+)+' | head -n1 | sed 's/^go//')" "${min("go") ?? g}"; then`,
        `  curl -fsSL "https://go.dev/dl/go${g}.linux-$(dpkg --print-architecture).tar.gz" -o /tmp/go.tgz`,
        "  $SUDO rm -rf /usr/local/go && $SUDO tar -C /usr/local -xzf /tmp/go.tgz && rm -f /tmp/go.tgz",
        "  $SUDO ln -sf /usr/local/go/bin/go /usr/local/bin/go",
        "  $SUDO ln -sf /usr/local/go/bin/gofmt /usr/local/bin/gofmt",
        "fi",
      );
    }
    if (want.has("cargo") || want.has("rustc")) {
      L.push(
        "",
        "step 'rust (rustup, system-wide: RUSTUP_HOME=/usr/local/rustup, wrappers in /usr/local/bin)'",
        "if ! have cargo || ! have rustc; then",
        "  curl --proto '=https' --tlsv1.2 -fsSL https://sh.rustup.rs -o /tmp/rustup-init.sh",
        "  $SUDO env RUSTUP_HOME=/usr/local/rustup CARGO_HOME=/usr/local/cargo sh /tmp/rustup-init.sh -y --no-modify-path --profile minimal --component clippy,rustfmt --default-toolchain stable && rm -f /tmp/rustup-init.sh",
        "fi",
        // The wrappers are bash, never /bin/sh: dash drops every environment variable whose name is not a shell
        // identifier, so rustc never saw cargo's CARGO_BIN_EXE_<bin-name> (a hyphen) and every integration test that
        // reads it failed to compile (2026-12-21, mc-client-hyper's launcher). A /bin/sh wrapper left by an older run is
        // rewritten.
        // COMPUTE_RUST_PREFIX: the tests' stand-in for /usr/local, so they never read the machine's own wrappers.
        'RP="${COMPUTE_RUST_PREFIX:-/usr/local}"',
        "for b in cargo rustc rustdoc rustup rustfmt cargo-fmt cargo-clippy clippy-driver; do",
        '  [ -e "$RP/cargo/bin/$b" ] || continue',
        '  [ "$(head -n1 "$RP/bin/$b" 2>/dev/null)" = "#!/bin/bash" ] && continue',
        `  printf '#!/bin/bash\\nexport RUSTUP_HOME="\${RUSTUP_HOME:-/usr/local/rustup}"\\nexec /usr/local/cargo/bin/%s "$@"\\n' "$b" | $SUDO tee "$RP/bin/$b" >/dev/null`,
        '  $SUDO chmod 755 "$RP/bin/$b"',
        "done",
        "if have rustup && ! rustc --version >/dev/null 2>&1 </dev/null; then",
        "  $SUDO env RUSTUP_HOME=/usr/local/rustup CARGO_HOME=/usr/local/cargo rustup default stable || true",
        "fi",
        "if have rustup && ! cargo clippy --version >/dev/null 2>&1 </dev/null; then",
        "  $SUDO env RUSTUP_HOME=/usr/local/rustup CARGO_HOME=/usr/local/cargo rustup component add clippy rustfmt || true",
        "fi",
      );
    }
    if (pins.length) {
      // The VPS: the pool login's own rustup (its profile puts it on PATH). Any other host: the system-wide rustup this
      // script installs, which only root can write.
      const as = opts.verifyUser ? `sudo -n -H -u ${opts.verifyUser} bash -lc` : `$SUDO env RUSTUP_HOME=/usr/local/rustup CARGO_HOME=/usr/local/cargo PATH=/usr/local/cargo/bin:$PATH bash -c`;
      L.push("", `step 'pinned Rust toolchains (rust-toolchain.toml): ${pins.join(" ")}'`);
      // Reading the list needs no root, so a present pin costs no sudo (and a second run changes nothing).
      for (const p of pins) {
        L.push(
          opts.verifyUser
            ? `${as} 'rustup toolchain list | grep -q "^${p}-" || rustup toolchain install ${p} --profile minimal --component clippy,rustfmt'`
            : `rustup toolchain list 2>/dev/null | grep -q "^${p}-" || ${as} 'rustup toolchain install ${p} --profile minimal --component clippy,rustfmt'`,
        );
      }
    }
    if (want.has("kache")) {
      const k = ver("kache");
      L.push(
        "",
        `step 'kache ${k} (musl release -> /usr/local/bin)'`,
        "if ! have kache; then",
        `  kbase="https://github.com/kunobi-ninja/kache/releases/download/v${k}/kache-x86_64-unknown-linux-musl.tar.gz"`,
        '  curl -fsSL "$kbase" -o /tmp/kache-x86_64-unknown-linux-musl.tar.gz',
        '  curl -fsSL "$kbase.sha256" -o /tmp/kache-x86_64-unknown-linux-musl.tar.gz.sha256',
        "  (cd /tmp && sha256sum -c kache-x86_64-unknown-linux-musl.tar.gz.sha256)",
        "  $SUDO tar -xzf /tmp/kache-x86_64-unknown-linux-musl.tar.gz -C /usr/local/bin kache kache-engine kache-cl kache-clang-cl",
        "  rm -f /tmp/kache-x86_64-unknown-linux-musl.tar.gz*",
        "fi",
      );
    }
    if (want.has("watch-run")) {
      const src = opts.payloads?.["watch-run"];
      L.push("", "step 'watch-run (compute tools/watch-run/watch-run-linux.mjs -> /usr/local/lib/watch-run, like its vps.mjs --install)'");
      if (src == null) L.push('have watch-run || echo "watch-run: run node ~/.compute-fleet/tools/watch-run/vps.mjs --install (no payload was embedded)" >&2');
      else {
        const b64 = opts.display ? `<base64 of watch-run-linux.mjs, ${Buffer.byteLength(src)} bytes>` : Buffer.from(src).toString("base64");
        L.push(
          "if ! have watch-run; then",
          "  $SUDO mkdir -p /usr/local/lib/watch-run",
          `  printf '%s' '${b64}' | base64 -d | $SUDO tee /usr/local/lib/watch-run/watch-run.mjs >/dev/null`,
          "  $SUDO chmod 755 /usr/local/lib/watch-run/watch-run.mjs",
          "  $SUDO ln -sf /usr/local/lib/watch-run/watch-run.mjs /usr/local/bin/watch-run",
          "fi",
        );
      }
    }
  }
  // Rust crates that link OpenSSL (openssl-sys) need its headers and pkg-config on every box that builds Rust; without
  // them the build dies in openssl-sys's build script ("Could not find openssl via pkg-config"). Idempotent (dpkg -s).
  const needsSsl = Boolean(fwEnv) || verifyTools.includes("cargo") || verifyTools.includes("rustc");
  if (needsSsl && !fwEnv) {
    L.push(
      "",
      "step 'Rust native build deps (build-essential, pkg-config, libssl-dev)'",
      "if ! dpkg -s libssl-dev >/dev/null 2>&1 || ! have pkg-config; then",
      "  apt_install build-essential pkg-config libssl-dev",
      "fi",
    );
  }
  if (jdkPins.length) {
    // Every JDK major a repo declares, side by side under /usr/lib/jvm (jobs pick theirs by path; the default `java` stays).
    L.push("", `step 'JDKs ${jdkPins.join(", ")} (OpenJDK headless, side by side in /usr/lib/jvm)'`);
    for (const m of jdkPins) L.push(`ls -d /usr/lib/jvm/java-${m}-openjdk-*/bin/java >/dev/null 2>&1 || apt_install openjdk-${m}-jdk-headless`);
  }
  // Verification: Compute's env/verify.ts (17/17 exact pin gate when present) + every union tool by its own name.
  if (fwEnv?.verifyTs) {
    const vB64 = opts.display ? `<base64 of env/verify.ts, ${Buffer.byteLength(fwEnv.verifyTs)} bytes>` : Buffer.from(fwEnv.verifyTs).toString("base64");
    L.push(
      "",
      "step 'verify compute/env/mise.toml pins via env/verify.ts'",
      `printf '%s' '${vB64}' | base64 -d | $SUDO tee /opt/compute-env/verify.ts >/dev/null`,
      "$SUDO chmod 644 /opt/compute-env/verify.ts",
      "env_rc=0",
      "bun /opt/compute-env/verify.ts --manifest /opt/compute-env/mise.toml --json || env_rc=$?",
      'if [ "$env_rc" -eq 0 ]; then echo "ENV_VERIFY ok=1"; else echo "ENV_VERIFY ok=0"; fi',
    );
  }
  const V: string[] = [
    "set -u",
    'BAD=0',
    'chk() { local t="$1" min="$2"; shift 2; if ! command -v "$t" >/dev/null 2>&1; then echo "  MISSING $t"; BAD=$((BAD+1)); return 0; fi',
    '  local v; v=$("$t" "$@" </dev/null 2>&1 | head -n1 | grep -oE \'[0-9]+(\\.[0-9]+)+|[0-9]+\' | head -n1 || true)',
    '  if [ -n "$min" ] && [ -n "$v" ] && [ "$(printf \'%s\\n%s\\n\' "$min" "$v" | sort -V | head -n1)" != "$min" ]; then echo "  OLD $t $v < $min"; BAD=$((BAD+1)); return 0; fi',
    '  echo "  ok $t ${v:-present}"; }',
    'pin() { if rustup toolchain list 2>/dev/null | grep -q "^$1-"; then echo "  ok rust@$1"; else echo "  MISSING rust@$1"; BAD=$((BAD+1)); fi; }',
    JDK_SCAN_SH,
    'jdk() { if cw_jdks | grep -q "^$1 "; then echo "  ok jdk@$1"; else echo "  MISSING jdk@$1"; BAD=$((BAD+1)); fi; }',
  ];
  const q = (s: string) => `'${s}'`;
  for (const t of verifyTools) {
    if (isJdk(t)) V.push(`jdk ${pinOf(t)}`);
    else if (isPin(t)) V.push(`pin ${pinOf(t)}`);
    else V.push(`chk ${t} ${q(t === "java" ? (javaVersion(min(t)) ?? "") : (min(t) ?? ""))} ${((TOOLCHAINS as any)[t]?.args ?? ["--version"]).filter((a: string) => !a.startsWith("--query") && !a.startsWith("--format")).map(q).join(" ")}`);
  }
  if (needsSsl) V.push('if dpkg -s libssl-dev >/dev/null 2>&1; then echo "  ok libssl-dev"; else echo "  MISSING libssl-dev"; BAD=$((BAD+1)); fi');
  V.push('echo "TOOLCHAINS_VERIFY bad=$BAD"', '[ "$BAD" -eq 0 ]');
  if (verifyTools.includes("cargo")) L.push(...windowsCrossSteps());
  L.push(
    "",
    `step 'verify every union tool${opts.verifyUser ? ` as ${opts.verifyUser}` : ""}'`,
    "cat > /tmp/compute-toolchains-verify.sh <<'VERIFY'",
    ...V,
    "VERIFY",
    "chmod 644 /tmp/compute-toolchains-verify.sh",
    "rc=0",
    `${opts.verifyUser ? `sudo -n -H -u ${opts.verifyUser} bash -l` : "bash"} /tmp/compute-toolchains-verify.sh || rc=$?`,
    "rm -f /tmp/compute-toolchains-verify.sh",
    fwEnv?.verifyTs ? '[ "$rc" -eq 0 ] && [ "$env_rc" -eq 0 ] || exit 1' : 'exit "$rc"',
  );
  return `${L.join("\n")}\n`;
}

/** watch-run's Linux build from compute (its canonical owner), to embed in a bake; undefined when that checkout isn't here. */
export function watchRunPayload(home = os.homedir()): string | undefined {
  const f = path.join(home, ".compute-fleet", "tools", "watch-run", "watch-run-linux.mjs");
  try {
    return readFileSync(f, "utf8");
  } catch {
    return undefined;
  }
}

/** `bake vps --apply`: the script over `ssh <admin>` (sudo), then a fresh `ssh <pool>` probe; ok only when nothing is missing for the pool login. */
export async function bakeVps({ union, missing, exec = sshExec, admin = configuredVpsAlias(), pool = configuredVpsLogin(), payloads = {}, log = console.error }: { union: FleetUnion; missing: MissingEntry[]; exec?: Exec; admin?: string; pool?: string; payloads?: BakeOpts["payloads"]; log?: (s: string) => void }) {
  const tools = bakeList(missing, "vps");
  if (!tools.length) return { ok: true, ran: false, remaining: [] as MissingEntry[], out: "" };
  log(`bake vps: installing ${tools.join(", ")} over ssh ${admin} (sudo), verifying as ${pool}`);
  const r = await exec(admin, buildBakeScript(tools, "vps", { union, payloads, verifyUser: pool === admin ? undefined : readConfig().vps.login || undefined }));
  log(r.out.trim());
  if (r.err.trim()) log(r.err.trim());
  const after = await probeVps(Object.keys(union.tools), { host: pool, exec });
  const remaining = buildMatrix(union, [after]).missing;
  return { ok: r.code === 0 && !after.error && !remaining.length, ran: true, code: r.code, remaining, out: r.out };
}

export type BoatRunner = (args: string[], o?: { input?: string; signal?: AbortSignal }) => Promise<{ ok: boolean; code: number; out: string; err: string }>;

/** boat with stdin passed through (boatRun ignores stdin); BOAT_NO_UPDATE like boat.mjs. */
export const boatExec: BoatRunner = async (args, o = {}) => {
  assertCloudAllowed("boat", args.join(" "));
  return new Promise((resolve) => {
    const bin = findBoat();
    if (!bin) return resolve({ ok: false, code: 127, out: "", err: "boat CLI not installed on this machine" });
    const c = spawn(bin, args, { windowsHide: true, stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, BOAT_NO_UPDATE: "1" } });
    let out = "";
    let err = "";
    c.stdout.on("data", (d) => (out += d));
    c.stderr.on("data", (d) => (err += d));
    c.on("error", (e) => resolve({ ok: false, code: 127, out, err: e.message }));
    c.on("close", (code) => resolve({ ok: code === 0, code: code ?? 1, out: out.trim(), err: err.trim() }));
    c.stdin.end(o.input ?? "");
  });
};

/**
 * `bake boat --apply`: boatGuard first (a free start, plan hours covered, never the wallet), a small temp VM from the current snapshot,
 * the whole-union bake (gated on TOOLCHAINS_VERIFY bad=0 and env/verify.ts when present), `boat snapshot <vm> <name>`, then the VM is deleted whatever happened.
 */
export async function bakeBoat({ union, run = boatExec, from = configuredBoatSnapshot() || BOAT_SNAPSHOT, to = "compute-base-v2", env = null, payloads = {}, now = Date.now(), log = console.error }: { union: FleetUnion; run?: BoatRunner; from?: string; to?: string; env?: EnvManifest | null; payloads?: BakeOpts["payloads"]; now?: number; log?: (s: string) => void }) {
  const b = await readBilling({ run });
  if (!b.ok) return { ok: false, reason: `boat billing unreadable: ${b.error}` };
  const spec = BOAT_TYPES.find((t: any) => t.type === "small");
  const g = boatGuard(b.billing, { spec, hours: 1, now });
  if (!g.ok) return { ok: false, reason: g.reason };
  const name = `bake-${new Date(now).toISOString().replace(/\D/g, "").slice(0, 12)}`;
  const args = ["new", "--type", spec.type, "--name", name, "--ttl", String(g.ttlS), "--no-env", "--json", ...(from && from !== "none" ? ["--from", from] : [])];
  log(`bake boat: ${spec.type} VM ${name} from ${from}, TTL ${(g.ttlS / 3600).toFixed(1)} h, $0 extra`);
  const created = await run(args);
  const rows = parseJsonLines(created.out);
  const ready = rows.find((x: any) => x.event === "ready");
  const id = ready?.id ?? rows.find((x: any) => x.id)?.id;
  if (!ready) {
    if (id) await deleteSandbox({ id, run });
    return { ok: false, reason: `boat new failed: ${(created.err || created.out).slice(-200)}` };
  }
  const mergedPayloads = { ...(env?.watchRun ? { "watch-run": env.watchRun } : {}), ...payloads };
  try {
    const baked = await run(["ssh", id, "bash", "-s"], { input: buildBakeScript(union, "boat", { payloads: mergedPayloads, env }) });
    log(baked.out);
    const verified = verifyBakeOutput(baked.code, baked.out, Boolean(env?.verifyTs));
    if (!verified) return { ok: false, id, reason: `bake or verify failed on ${id} (exit ${baked.code}); no snapshot saved`, out: baked.out };
    const probed = await run(["ssh", id, "bash", "-s"], { input: PROBE_SH });
    const snap = await run(["snapshot", id, to, "--json"]);
    if (!snap.ok) return { ok: false, id, reason: `boat snapshot ${to} failed: ${(snap.err || snap.out).slice(-200)}` };
    const factsFile = saveBakeFacts(factsKey("boat", { boatSnapshot: to }), probed, `bake of Boat snapshot ${to}`, log);
    log(`bake boat: saved snapshot ${to}${factsFile ? ` and its facts (${factsFile})` : ""}; \`compute init --boat-snapshot ${to}\` boots jobs from it`);
    return { ok: true, id, snapshot: to, out: baked.out };
  } finally {
    const d = await deleteSandbox({ id, run });
    log(d.gone ? `bake boat: deleted temp VM ${id}` : `bake boat: temp VM ${id} NOT confirmed deleted (${d.out}); its TTL still ends it`);
  }
}

/** A baked image's facts (facts.mjs), keyed by image id, from the probe run on its temp VM; null when the probe failed. */
export function saveBakeFacts(key: string, probed: { code: number; out: string } | null | undefined, source: string, log: (s: string) => void = () => {}): string | null {
  const facts = probed && probed.code === 0 ? parseProbe(probed.out, { persists: false, source, key }) : null;
  if (!facts?.os) {
    log(`bake: facts probe failed (exit ${probed?.code ?? "?"}); placement keeps the seed facts for ${key}`);
    return null;
  }
  return saveProbe(key, facts);
}

export type GcpRunner =(args: string[], o?: { input?: string; signal?: AbortSignal }) => Promise<{ ok: boolean; code: number; out: string; err: string }>;
export type GcpSshRunner = (ip: string, command: string, o?: { input?: string; key?: string; knownHosts?: string }) => Promise<{ ok: boolean; code: number; out: string; err: string }>;

/** Run a command on a GCP VM over plain ssh using the pool key and an isolated known_hosts file. */
export const gcpSshExec: GcpSshRunner = async (ip, command, { input = "", key = POOL_KEY.replace(/\\/g, "/"), knownHosts = "/dev/null" } = {}) => {
  assertCloudAllowed("ssh", `gcp ${ip}`);
  return new Promise((resolve) => {
    const c = spawn("ssh", [...gcpSshArgs(ip, key, knownHosts), command], { windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
    let out = "";
    let err = "";
    c.stdout.on("data", (d) => (out += d));
    c.stderr.on("data", (d) => (err += d));
    c.on("error", (e) => resolve({ ok: false, code: 127, out, err: e.message }));
    c.on("close", (code) => resolve({ ok: code === 0, code: code ?? 1, out: out.trim(), err: err.trim() }));
    c.stdin.end(input);
  });
};

/**
 * `bake gcp --apply [--image <name>]`: boots a temporary e2-standard-4 Spot VM under openGcp's spend guard from stock Ubuntu 24.04,
 * installs the pinned toolset + python -> python3 + watch-run, runs the verification gate (0 bad + env/verify.ts when present),
 * stops the VM, creates the GCP image (`--source-disk=... --force`), records `cpuImage` in gcp.json, and deletes the temp VM + any
 * surviving boot disk in `finally`.
 */
export async function bakeGcp({
  union,
  image = GCP_GOLDEN_IMAGE_DEFAULT,
  env = null,
  payloads = {},
  cfg = loadGcpConfig(),
  officialCredits,
  configFile,
  run = gcloudRun as GcpRunner,
  sshRun = gcpSshExec,
  pubKey,
  keyPath,
  now = Date.now(),
  log = console.error,
}: {
  union: FleetUnion;
  image?: string;
  env?: EnvManifest | null;
  payloads?: BakeOpts["payloads"];
  cfg?: Record<string, any>;
  officialCredits?: Record<string, any>;
  configFile?: string;
  run?: GcpRunner;
  sshRun?: GcpSshRunner;
  pubKey?: string;
  keyPath?: string;
  now?: number;
  log?: (s: string) => void;
}) {
  if (GCP_EXECUTION_DISABLED) {
    return { ok: false, reason: GCP_EXECUTION_DISABLED_REASON };
  }
  if (!GCP_IMAGE_NAME_RE.test(image)) {
    return { ok: false, reason: `invalid GCP image name "${image}": must start with a lowercase letter and match ${GCP_IMAGE_NAME_RE}` };
  }
  if (run === (gcloudRun as GcpRunner)) assertCloudAllowed("gcloud", `bakeGcp ${image}`);
  const id = `bake-${new Date(now).toISOString().replace(/\D/g, "").slice(0, 12)}`;
  const keyFile = keyPath ?? POOL_KEY.replace(/\\/g, "/");
  const keyPub = pubKey ?? (ensurePoolKey(), readFileSync(`${POOL_KEY}.pub`, "utf8"));
  // ramGb: 12 selects e2-standard-4 (16 GB RAM); image: null forces stock Ubuntu 24.04 as the clean base.
  const opened = await openGcp({ need: { gpu: false, ramGb: 12, text: "cpu:12g" }, id, hours: 1, liveJobIds: null, pubKey: keyPub, image: null, run, cfg, log, ...(officialCredits !== undefined ? { officialCredits } : {}) });
  if (!opened.ok) return { ok: false, reason: opened.reason };
  const { vm, project } = opened as { ok: true; vm: { name: string; zone: string; ip: string }; project: string };
  const knownHostsDir = mkdtempSync(path.join(os.tmpdir(), "compute-bake-gcp-"));
  const knownHosts = path.join(knownHostsDir, "known_hosts").replace(/\\/g, "/");
  const mergedPayloads = { ...(env?.watchRun ? { "watch-run": env.watchRun } : {}), ...payloads };
  try {
    log(`bake gcp: waiting for ${vm.name} (${vm.ip}, ${vm.zone}) to finish booting`);
    let ready = { ok: false, code: 1, out: "", err: "" };
    // Fresh Ubuntu VMs can time out banner exchange or reject ssh-keys before cloud-init finishes; retry like job.mjs waitSshReady.
    for (let attempt = 0; attempt < 6; attempt++) {
      ready = await sshRun(vm.ip, readyCommand(false), { key: keyFile, knownHosts });
      if (ready.ok) break;
    }
    if (!ready.ok) return { ok: false, vm, reason: `VM ${vm.name} failed boot readiness check: ${(ready.err || ready.out).slice(-200)}` };
    const script = buildBakeScript(union, "gcp", { payloads: mergedPayloads, env });
    const baked = await sshRun(vm.ip, "bash -s", { input: script, key: keyFile, knownHosts });
    log(baked.out);
    if (!verifyBakeOutput(baked.code, baked.out, Boolean(env?.verifyTs))) {
      return { ok: false, vm, reason: `bake or verify failed on ${vm.name} (exit ${baked.code}); no GCP image created`, out: baked.out };
    }
    const probed = await sshRun(vm.ip, "bash -s", { input: PROBE_SH, key: keyFile, knownHosts });
    log(`bake gcp: stopping ${vm.name} before imaging`);
    const stopped = await run(["compute", "instances", "stop", vm.name, `--zone=${vm.zone}`, `--project=${project}`, "--quiet"]);
    if (!stopped.ok) return { ok: false, vm, reason: `gcloud instances stop ${vm.name} failed: ${(stopped.err || stopped.out).slice(-200)}` };
    log(`bake gcp: creating image ${image} from disk ${vm.name} (${vm.zone})`);
    const created = await run([
      "compute", "images", "create", image,
      `--project=${project}`,
      `--source-disk=${vm.name}`,
      `--source-disk-zone=${vm.zone}`,
      "--force",
      "--quiet",
    ]);
    if (!created.ok) return { ok: false, vm, reason: `gcloud images create ${image} failed: ${(created.err || created.out).slice(-200)}` };
    saveGcpConfig({ cpuImage: image }, configFile);
    const factsFile = saveBakeFacts(factsKey("gcp", { gcpImage: image }), probed, `bake of GCP image ${image}`, log);
    log(`bake gcp: created image ${image} and saved cpuImage in gcp.json${factsFile ? ` and its facts (${factsFile})` : ""}`);
    return { ok: true, vm, image, project, out: baked.out };
  } finally {
    rmSync(knownHostsDir, { recursive: true, force: true });
    try {
      const d = await deleteVm({ name: vm.name, zone: vm.zone, project, run });
      log(d.gone ? `bake gcp: deleted temp VM ${vm.name}` : `bake gcp: temp VM ${vm.name} NOT confirmed deleted (${d.out})`);
    } catch (e: any) {
      log(`bake gcp: error deleting temp VM ${vm.name}: ${e?.message ?? e}`);
    }
    try {
      const leftDisk = await run(["compute", "disks", "list", `--filter=name=${vm.name}`, `--zones=${vm.zone}`, "--format=value(name)", `--project=${project}`]);
      if (leftDisk.ok && leftDisk.out.trim()) {
        const dd = await run(["compute", "disks", "delete", vm.name, `--zone=${vm.zone}`, `--project=${project}`, "--quiet"]);
        log(dd.ok ? `bake gcp: deleted leftover boot disk ${vm.name}` : `bake gcp: could not delete leftover disk ${vm.name}: ${dd.err || dd.out}`);
      }
    } catch (e: any) {
      log(`bake gcp: error checking/deleting disk ${vm.name}: ${e?.message ?? e}`);
    }
  }
}

// ---------- OCI image (`compute-dev:latest`) probe & gate ----------

export type OciStatus = {
  ok: boolean;
  image: string;
  host: string;
  docker: boolean;
  present: boolean;
  id: string | null;
  sizeBytes: number | null;
  created: string | null;
  verify: EnvVerifyVerdict | null;
  error?: string;
};

/** Remote bash probe for Docker + `compute-dev:latest` image metadata + in-container `env/verify.ts --json` gate. */
export function ociProbeScript(image = OCI_IMAGE_DEFAULT): string {
  const img = image.replace(/[^A-Za-z0-9._:@/-]/g, "");
  return [
    "set -u",
    'DK=""',
    'if command -v docker >/dev/null 2>&1 && docker info >/dev/null 2>&1; then DK="docker"',
    'elif command -v docker >/dev/null 2>&1 && sudo -n docker info >/dev/null 2>&1; then DK="sudo -n docker"',
    "fi",
    'if [ -z "$DK" ]; then echo "OCI_DOCKER=0"; exit 0; fi',
    'echo "OCI_DOCKER=1"',
    `INS=$($DK image inspect --format '{{.Id}} {{.Size}} {{.Created}}' '${img}' 2>/dev/null || true)`,
    'if [ -z "$INS" ]; then echo "OCI_PRESENT=0"; exit 0; fi',
    'echo "OCI_PRESENT=1"',
    'echo "OCI_META=$INS"',
    'echo "OCI_VERIFY_BEGIN"',
    `$DK run --rm '${img}' bun /opt/compute-env/verify.ts --manifest /opt/compute-env/mise.toml --json 2>&1 || true`,
    'echo "OCI_VERIFY_END"',
  ].join("\n") + "\n";
}

/** Parse ociProbeScript output into a structured OciStatus verdict. */
export function parseOciProbe(out: string, { host = configuredVpsLogin(), image = OCI_IMAGE_DEFAULT } = {}): OciStatus {
  const docker = /^OCI_DOCKER=1$/m.test(out);
  if (!docker) return { ok: false, image, host, docker: false, present: false, id: null, sizeBytes: null, created: null, verify: null, error: "docker unavailable on host" };
  const present = /^OCI_PRESENT=1$/m.test(out);
  if (!present) return { ok: false, image, host, docker: true, present: false, id: null, sizeBytes: null, created: null, verify: null, error: `image ${image} not present` };
  const meta = /^OCI_META=(\S+)\s+(\d+)\s+(\S+)/m.exec(out);
  const id = meta?.[1] ?? null;
  const sizeBytes = meta ? Number(meta[2]) : null;
  const created = meta?.[3] ?? null;
  const vb = out.indexOf("OCI_VERIFY_BEGIN");
  const ve = out.indexOf("OCI_VERIFY_END");
  const vSlice = vb >= 0 && ve > vb ? out.slice(vb + "OCI_VERIFY_BEGIN".length, ve) : out;
  const verify = parseEnvVerifyJson(vSlice);
  const ok = Boolean(verify?.ok);
  return {
    ok,
    image,
    host,
    docker: true,
    present: true,
    id,
    sizeBytes,
    created,
    verify,
    ...(ok ? {} : { error: verify ? `verify failed: ${verify.failed.join(", ")}` : "env/verify.ts --json produced no JSON verdict" }),
  };
}

/** Probe a Linux host for `compute-dev:latest` and gate it on `bun /opt/compute-env/verify.ts --json`. */
export async function probeOci({ host = configuredVpsLogin(), image = OCI_IMAGE_DEFAULT, exec = sshExec }: { host?: string; image?: string; exec?: Exec } = {}): Promise<OciStatus> {
  const r = await exec(host, ociProbeScript(image));
  if (r.code !== 0 && !r.out.trim()) {
    return { ok: false, image, host, docker: false, present: false, id: null, sizeBytes: null, created: null, verify: null, error: `ssh ${host} failed (exit ${r.code}): ${r.err.trim().split(/\r?\n/).pop() ?? ""}` };
  }
  return parseOciProbe(r.out, { host, image });
}

/** Command argv to build `compute-dev:latest` via `~/.compute-fleet/env/build-image.ts` (never runs unless --apply). */
export function ociBuildArgv({ host = "vps", fresh = false, home = os.homedir() } = {}): string[] | null {
  const script = path.join(home, ".compute-fleet", "env", "build-image.ts");
  if (!existsSync(script)) return null;
  return ["bun", script, ...(host ? ["--host", host] : []), ...(fresh ? ["--fresh"] : [])];
}

// ---------- CLI ----------

function parseArgs(argv: string[]) {
  const o = { cmd: "status", target: "", json: false, apply: false, fresh: false, roots: [] as string[], host: configuredVpsLogin(), vps: true, snapshot: configuredBoatSnapshot() || "compute-base-v2", image: GCP_GOLDEN_IMAGE_DEFAULT, ociImage: OCI_IMAGE_DEFAULT };
  const pos: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--json") o.json = true;
    else if (a === "--apply") o.apply = true;
    else if (a === "--fresh") o.fresh = true;
    else if (a === "--no-vps") o.vps = false;
    else if (a === "--root") o.roots.push(path.resolve(argv[++i]));
    else if (a === "--host") o.host = argv[++i];
    else if (a === "--snapshot") o.snapshot = argv[++i];
    else if (a === "--image") { o.image = argv[++i]; o.ociImage = o.image; }
    else if (a === "-h" || a === "--help") o.cmd = "help";
    else pos.push(a);
  }
  if (pos[0]) o.cmd = pos[0];
  if (pos[1]) o.target = pos[1];
  return o;
}

const HELP = `compute toolchains [status|scan] [--json] [--root <repo>]... [--host <ssh-alias>] [--no-vps]
compute toolchains bake <vps|boat|gcp> [--apply] [--snapshot <name>] [--image <name>]   (dry run unless --apply)
compute toolchains oci [--host <ssh-alias>] [--image compute-dev:latest] [--apply] [--fresh] [--json]`;

/** `deps` are test seams: SSH runner for probes/`bake vps`, boat runner for `bake boat`, gcloud/ssh/config for `bake gcp`. */
export async function cli(
  argv = process.argv.slice(2),
  deps: { exec?: Exec; boatRun?: BoatRunner; gcpRun?: GcpRunner; gcpSsh?: GcpSshRunner; gcpCfg?: Record<string, any>; gcpConfigFile?: string; gcpPubKey?: string; pinnedEnv?: EnvManifest | null } = {},
): Promise<number> {
  const exec = deps.exec ?? sshExec;
  const o = parseArgs(argv);
  const roots = o.roots.length ? o.roots : undefined;
  const fwEnv = deps.pinnedEnv !== undefined ? deps.pinnedEnv : roots ? null : loadPinnedEnv();
  if (o.cmd === "help") return console.log(HELP), 0;
  if (o.cmd === "scan") {
    const t0 = performance.now();
    const union = unionWithPinnedEnv(await scanFleetRepos(roots), fwEnv);
    if (o.json) console.log(JSON.stringify({ scannedAt: new Date().toISOString(), union, ms: Math.round(performance.now() - t0) }));
    else {
      for (const [t, u] of Object.entries(union.tools)) console.log(`${t.padEnd(14)} ${(u.minVersion ? `>=${u.minVersion}` : "").padEnd(10)} ${u.repos.join(", ") || "core"}`);
      console.log(`\n${union.repos.length} repos, ${Object.keys(union.tools).length} tools, ${Math.round(performance.now() - t0)} ms`);
    }
    return 0;
  }
  if (o.cmd === "status") {
    const r = await status({ roots, host: o.host, vps: o.vps, exec, pinnedEnv: fwEnv });
    console.log(o.json ? JSON.stringify(r) : `${formatMatrix(r)}\n  took ${r.ms} ms`);
    return 0;
  }
  if (o.cmd === "oci") {
    if (o.apply) {
      const buildHost = o.host === configuredVpsLogin() ? configuredVpsAlias() : o.host;
      const argvBuild = ociBuildArgv({ host: buildHost, fresh: o.fresh });
      if (!argvBuild) {
        console.error("oci: ~/.compute-fleet/env/build-image.ts not found on this machine");
        return 1;
      }
      const b = await new Promise<{ code: number; out: string; err: string }>((res) => {
        const c = spawn(argvBuild[0], argvBuild.slice(1), { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
        let out = "", err = "";
        c.stdout.on("data", (d) => (out += d));
        c.stderr.on("data", (d) => (err += d));
        c.on("error", (e) => res({ code: 127, out, err: e.message }));
        c.on("close", (code) => res({ code: code ?? 1, out, err }));
      });
      if (b.out.trim()) console.log(b.out.trim());
      if (b.err.trim()) console.error(b.err.trim());
      if (b.code !== 0) return b.code;
    }
    const st = await probeOci({ host: o.host, image: o.ociImage, exec });
    if (o.json) console.log(JSON.stringify(st, null, 2));
    else {
      const sz = st.sizeBytes != null ? `${(st.sizeBytes / 1e9).toFixed(2)} GB` : "-";
      const v = st.verify ? `${st.verify.passed}/${st.verify.total} tools pass` : (st.error ?? "not verified");
      console.log(`oci ${st.image} on ${st.host}: ${st.ok ? "OK" : "FAIL"} (id ${st.id?.slice(0, 19) ?? "-"}, ${sz}; ${v})`);
    }
    return st.ok ? 0 : 1;
  }
  if (o.cmd === "bake") {
    const target = o.target as BakeTarget;
    if (!["vps", "boat", "gcp"].includes(target)) return console.error(HELP), 2;
    const r = await status({ roots, host: o.host, vps: target === "vps", local: false, exec, pinnedEnv: fwEnv });
    const t = r.targets.find((x) => x.id === target)!;
    if (t.error) return console.error(`bake ${target}: ${t.error}`), 1;
    const mine = r.missing.filter((m) => m.target === target);
    const unknown = r.matrix.filter((row) => row.cells[target]?.status === "unknown").map((row) => row.tool);
    const payloads = { "watch-run": fwEnv?.watchRun ?? watchRunPayload() };
    // Boat and GCP bake the whole union (fresh image/snapshot); vps bakes only what is missing.
    const input = target === "vps" ? mine : r.union;
    const targetEnv = target === "vps" ? null : fwEnv;
    console.log(`# ${t.label}: ${mine.length ? mine.map((m) => `${m.tool} ${m.status === "old" ? `OLD ${m.have} < ${m.need}` : "MISSING"}${m.need && m.status === "missing" ? ` (need >=${m.need})` : ""} [${m.neededBy.slice(0, 4).join(", ")}]`).join("; ") : "nothing missing"}${unknown.length ? `; not recorded: ${unknown.join(", ")}` : ""}`);
    if (!o.apply) {
      console.log(buildBakeScript(input, target, { union: r.union, payloads, env: targetEnv, display: true, verifyUser: target === "vps" && o.host === configuredVpsLogin() ? readConfig().vps.login || undefined : undefined }));
      const extra = target === "gcp" ? ` --image ${o.image}` : target === "boat" ? ` --snapshot ${o.snapshot}` : "";
      console.log(`# dry run: nothing changed. Apply: bun tools/compute-pool/toolchains.ts bake ${target} --apply${extra}`);
      return 0;
    }
    if (target === "vps") {
      // An explicit host bakes as itself. Otherwise use the configured administrative account.
      const admin = o.host === configuredVpsLogin() ? configuredVpsAlias() : o.host;
      const res = await bakeVps({ union: r.union, missing: r.missing, admin, pool: o.host, payloads, exec });
      console.log(res.ok ? `bake vps: done, 0 missing for ${o.host}` : `bake vps: FAILED, still missing for ${o.host}: ${res.remaining.map((m) => m.tool).join(", ") || `(script exit ${res.code})`}`);
      return res.ok ? 0 : 1;
    }
    if (target === "gcp") {
      const res = await bakeGcp({
        union: r.union,
        image: o.image,
        env: fwEnv,
        payloads,
        ...(deps.gcpRun ? { run: deps.gcpRun } : {}),
        ...(deps.gcpSsh ? { sshRun: deps.gcpSsh } : {}),
        ...(deps.gcpCfg ? { cfg: deps.gcpCfg } : {}),
        ...(deps.gcpConfigFile ? { configFile: deps.gcpConfigFile } : {}),
        ...(deps.gcpPubKey ? { pubKey: deps.gcpPubKey } : {}),
      });
      console.log(res.ok ? `bake gcp: image ${res.image} created, verified, and saved to gcp.json` : `bake gcp: ${res.reason}`);
      return res.ok ? 0 : 1;
    }
    const res = await bakeBoat({ union: r.union, to: o.snapshot, env: fwEnv, payloads, ...(deps.boatRun ? { run: deps.boatRun } : {}) });
    console.log(res.ok ? `bake boat: snapshot ${res.snapshot} saved and verified` : `bake boat: ${res.reason}`);
    return res.ok ? 0 : 1;
  }
  console.error(HELP);
  return 2;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exit(await cli());
