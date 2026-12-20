// Fluid tool provisioning: ONE fleet-wide allowed-tool catalog, in-place discovery (never copy what is already on the
// machine), atomic single-store installation when missing, and per-job PATH/JAVA_HOME/RUSTUP_TOOLCHAIN activation so
// declaring "need Y" always runs Y rather than whatever X happens to be default.
//
// Design citations (docs/fluid-tools.md, rejected-fixes #8):
//   - Bazel toolchain resolution: split immutable machine constraints (OS, systemd=user, GPU, RAM) from installable toolchains.
//   - asdf `where`/`system`: discover existing installations in place (PATH, mise, ~/.mmt/jdks, /usr/lib/jvm, rustup) first.
//   - Nix/Devbox shared store: install once per machine under flock + atomic rename into one shared store reused by all jobs.
//   - mise manifest & activation: baseline pins from ~/.compute-fleet/env/mise.toml; per-job PATH/env activation without copying.
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { statePath } from "./state-dir.mjs";

/**
 * @typedef {object} AllowedToolSpec
 * @property {string} name                 Canonical tool name
 * @property {"jdk"|"rustup"|"mise"} kind  Provisioning backend
 * @property {string[]} aliases            Alternate tool names that resolve to this entry
 * @property {string} defaultVersion       Baseline version pin (aligned with ~/.compute-fleet/env/mise.toml)
 * @property {number[]} [allowedMajors]    Allowed JDK major versions (for kind === "jdk")
 * @property {number} [minMajor]           Minimum allowed major version (for kind === "mise")
 * @property {string} [miseName]           Package name passed to `mise install`
 * @property {number} estDownloadMb        Typical download size in MB (fallback cost estimate)
 * @property {number} estColdSeconds       Fallback cold provision time in seconds (when no history exists)
 * @property {string} storePath            Single machine-wide shared store location
 */

const FALLBACK_PINS = {
  java: "25",
  rust: "1.99.1",
  bun: "1.4.5",
  node: "24.24.0",
  pnpm: "10.18.0",
  python: "3.12.16",
  go: "1.27.5",
  jq: "1.8.2",
  ripgrep: "16.0.0",
};

/** Parse baseline pins from ~/.compute-fleet/env/mise.toml when present, else FALLBACK_PINS. */
export function loadBaselinePins(file = path.join(os.homedir(), ".compute-fleet", "env", "mise.toml")) {
  const pins = { ...FALLBACK_PINS };
  if (!file || !existsSync(file)) return pins;
  try {
    let section = "";
    for (const raw of readFileSync(file, "utf8").split(/\r?\n/)) {
      const line = raw.replace(/\s+#.*$/, "").trim();
      if (/^\[/.test(line)) {
        section = line.slice(1, -1).trim();
        continue;
      }
      const m = /^"?([^"=]+?)"?\s*=\s*"([^"]+)"/.exec(line);
      if (!m) continue;
      const [, k, v] = m;
      if (section === "tools") {
        if (k === "java") {
          const mj = /(\d+)/.exec(v)?.[1];
          if (mj) pins.java = mj;
        } else if (k in pins) {
          pins[k] = v;
        }
      } else if (section === "vars" && k === "rust_toolchain") {
        pins.rust = v;
      }
    }
  } catch {}
  return pins;
}

const PINS = loadBaselinePins();

/**
 * ONE fleet-wide allowed-tool list: canonical tools, allowed versions/majors, installer backend, and shared store.
 * Every consumer (needs.mjs, place.mjs, job.mjs, facts.mjs) reads from this single typed table.
 * @type {Record<string, AllowedToolSpec>}
 */
export const ALLOWED_TOOLS = Object.freeze({
  java: Object.freeze({
    name: "java",
    kind: "jdk",
    aliases: ["javac"],
    defaultVersion: PINS.java,
    allowedMajors: [8, 11, 17, 21, 25],
    estDownloadMb: 190,
    estColdSeconds: 12,
    storePath: "~/.cache/compute/jdk/<major>",
  }),
  cargo: Object.freeze({
    name: "cargo",
    kind: "rustup",
    aliases: ["rustc", "rust"],
    defaultVersion: PINS.rust,
    estDownloadMb: 150,
    estColdSeconds: 15,
    storePath: "${RUSTUP_HOME:-~/.rustup}",
  }),
  bun: Object.freeze({
    name: "bun",
    kind: "mise",
    miseName: "bun",
    aliases: [],
    defaultVersion: PINS.bun,
    minMajor: 1,
    estDownloadMb: 35,
    estColdSeconds: 5,
    storePath: "~/.local/share/mise/installs/bun",
  }),
  node: Object.freeze({
    name: "node",
    kind: "mise",
    miseName: "node",
    aliases: ["npm", "npx"],
    defaultVersion: PINS.node,
    minMajor: 18,
    estDownloadMb: 45,
    estColdSeconds: 6,
    storePath: "~/.local/share/mise/installs/node",
  }),
  pnpm: Object.freeze({
    name: "pnpm",
    kind: "mise",
    miseName: "pnpm",
    aliases: [],
    defaultVersion: PINS.pnpm,
    minMajor: 8,
    estDownloadMb: 12,
    estColdSeconds: 4,
    storePath: "~/.local/share/mise/installs/pnpm",
  }),
  python: Object.freeze({
    name: "python",
    kind: "mise",
    miseName: "python",
    aliases: ["python3"],
    defaultVersion: PINS.python,
    minMajor: 3,
    estDownloadMb: 60,
    estColdSeconds: 10,
    storePath: "~/.local/share/mise/installs/python",
  }),
  go: Object.freeze({
    name: "go",
    kind: "mise",
    miseName: "go",
    aliases: [],
    defaultVersion: PINS.go,
    minMajor: 1,
    estDownloadMb: 75,
    estColdSeconds: 8,
    storePath: "~/.local/share/mise/installs/go",
  }),
  jq: Object.freeze({
    name: "jq",
    kind: "mise",
    miseName: "jq",
    aliases: [],
    defaultVersion: PINS.jq,
    minMajor: 1,
    estDownloadMb: 3,
    estColdSeconds: 2,
    storePath: "~/.local/share/mise/installs/jq",
  }),
  rg: Object.freeze({
    name: "rg",
    kind: "mise",
    miseName: "ripgrep",
    aliases: ["ripgrep"],
    defaultVersion: PINS.ripgrep,
    minMajor: 13,
    estDownloadMb: 5,
    estColdSeconds: 2,
    storePath: "~/.local/share/mise/installs/ripgrep",
  }),
});

/** Map every canonical name and alias to its AllowedToolSpec. */
const BY_NAME = new Map();
for (const spec of Object.values(ALLOWED_TOOLS)) {
  BY_NAME.set(spec.name, spec);
  for (const alias of spec.aliases) BY_NAME.set(alias, spec);
}

/** @returns {AllowedToolSpec | null} */
export function allowedToolSpec(name) {
  return BY_NAME.get(String(name ?? "").toLowerCase()) ?? null;
}

/** True when `major` is an allowed JDK major in the fleet catalog. */
export function isAllowedJava(major) {
  return Number.isInteger(major) && ALLOWED_TOOLS.java.allowedMajors.includes(major);
}

const majorOf = (ver) => {
  const m = /^(\d+)(?:\.(\d+))?/.exec(String(ver ?? ""));
  if (!m) return null;
  return Number(m[1] === "1" && m[2] ? m[2] : m[1]);
};

/** True when `(name, version)` is on the fleet allowed-tool list and within allowed version bounds. */
export function isAllowedTool(name, version = "") {
  const spec = allowedToolSpec(name);
  if (!spec) return false;
  if (!version) return true;
  if (spec.kind === "jdk") {
    const mj = majorOf(version);
    return mj != null && spec.allowedMajors.includes(mj);
  }
  if (spec.kind === "rustup") {
    return /^(?:stable|beta|nightly|\d+\.\d+(?:\.\d+)?)$/.test(String(version));
  }
  if (spec.kind === "mise") {
    if (!/^\d+(?:\.\d+)*$/.test(String(version))) return false;
    const mj = Number(String(version).split(".")[0]);
    return Number.isInteger(mj) && mj >= (spec.minMajor ?? 1);
  }
  return false;
}

export const provisionHistoryFile = () => process.env.COMPUTE_PROVISION_HISTORY || statePath("provision-history.json");

/** Read recorded provision timings: { "<cls>|<itemKey>": { lastS, p50S, samples: number[] } }. */
export function readProvisionHistory(file = provisionHistoryFile()) {
  try {
    return JSON.parse(readFileSync(file, "utf8")) ?? {};
  } catch {
    return {};
  }
}

/** Record a measured cold provision duration (seconds) so future placement estimates use real history. */
export function recordProvisionTiming(cls, itemKey, seconds, file = provisionHistoryFile()) {
  if (!cls || !itemKey || !(Number.isFinite(seconds) && seconds >= 0)) return null;
  const all = readProvisionHistory(file);
  const k = `${cls}|${itemKey}`;
  const prev = Array.isArray(all[k]?.samples) ? all[k].samples : [];
  const samples = [...prev, Math.round(seconds * 10) / 10].slice(-12);
  const sorted = [...samples].sort((a, b) => a - b);
  const p50S = sorted[Math.floor(sorted.length / 2)];
  all[k] = { lastS: samples.at(-1), p50S, samples, updatedAt: new Date().toISOString() };
  mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    writeFileSync(tmp, `${JSON.stringify(all, null, 1)}\n`);
    renameSync(tmp, file);
  } finally {
    rmSync(tmp, { force: true });
  }
  return all[k];
}

/** Parse `compute: provision: <key> (installed, ..., <ms> ms)` lines from job stderr. */
export function parseProvisionTimings(stderr = "") {
  const out = [];
  for (const line of String(stderr).split(/\r?\n/)) {
    const m = /^compute: provision: (\S+) \((installed|cached|in-place)(?:,[^)]*)?, (\d+) ms\)/.exec(line.trim());
    if (m) out.push({ key: m[1], how: m[2], ms: Number(m[3]), seconds: Number(m[3]) / 1000 });
  }
  return out;
}

/** Estimated cold provision seconds for one item on `cls`: measured history p50, else catalog download-size estimate. */
export function estimateProvisionSeconds(spec, itemKey, { cls = null, history = null } = {}) {
  const hist = history ?? readProvisionHistory();
  if (cls && hist?.[`${cls}|${itemKey}`]?.p50S != null) return { s: hist[`${cls}|${itemKey}`].p50S, from: "history" };
  return { s: spec.estColdSeconds, from: `~${spec.estDownloadMb} MB download` };
}

function cmpVersion(a, b) {
  const x = String(a).split(".").map(Number);
  const y = String(b).split(".").map(Number);
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const d = (x[i] || 0) - (y[i] || 0);
    if (d) return d < 0 ? -1 : 1;
  }
  return 0;
}
const versionOf = (s) => /(\d+(?:\.\d+)*)/.exec(String(s ?? ""))?.[1] ?? null;

/** True when `facts` already satisfies tool `name` at minimum version `min` (checking PATH tools and rustToolchains). */
export function factsSatisfyTool(facts, name, min = "") {
  if (!facts) return false;
  const spec = allowedToolSpec(name);
  if (spec?.kind === "jdk") {
    const wantMajor = min ? majorOf(min) : null;
    if (wantMajor != null) return Boolean(facts.jdks?.some((j) => j.major === wantMajor));
    return Boolean(facts.jdks?.length || facts.tools?.[name]);
  }
  const have = facts.tools?.[name];
  if (have && (!min || (versionOf(have) && cmpVersion(versionOf(have), min) >= 0))) return true;
  if (spec?.kind === "rustup" && min && Array.isArray(facts.rustToolchains)) {
    return facts.rustToolchains.some((tc) => {
      const v = versionOf(tc);
      return tc === min || tc.startsWith(`${min}-`) || (v && cmpVersion(v, min) >= 0);
    });
  }
  return false;
}

/**
 * Installable declared needs that `facts` does not yet satisfy on this machine.
 * Never includes anything recorded in `facts.lacks` (which already failed preflight there) or anything outside
 * ALLOWED_TOOLS. Also returns `families` (tool families covered by declared provisionable needs, so placement's
 * missingTool check does not reject the machine for a tool that will be provisioned before preflight).
 */
export function needsProvision(need, facts, { cls = null, history = null } = {}) {
  const items = [];
  const families = new Set();
  if (!need) return { items, totalSeconds: 0, families };
  const lacks = new Set(facts?.lacks ?? []);
  const hist = history ?? undefined;

  for (const major of need.java ?? []) {
    if (lacks.has(`java ${major}`) || !isAllowedJava(major)) continue;
    families.add("java");
    const have = facts?.jdks?.some((j) => j.major === major);
    if (!have) {
      const key = `java=${major}`;
      const est = estimateProvisionSeconds(ALLOWED_TOOLS.java, key, { cls, history: hist });
      items.push({ kind: "jdk", key, label: `java ${major}`, major, estMb: ALLOWED_TOOLS.java.estDownloadMb, estSeconds: est.s, estFrom: est.from });
    }
  }

  for (const [name, min] of Object.entries(need.tools ?? {})) {
    const lackKey = `tool ${name}${min ? ` >= ${min}` : ""}`;
    if (lacks.has(lackKey) || lacks.has(`tool ${name}`)) continue;
    const spec = allowedToolSpec(name);
    if (!spec || !isAllowedTool(name, min)) continue;
    families.add(spec.name);
    for (const a of spec.aliases) families.add(a);
    if (factsSatisfyTool(facts, name, min)) continue;
    const targetVer = min || spec.defaultVersion;
    const key = min ? `tool=${name}@${min}` : `tool=${name}`;
    const est = estimateProvisionSeconds(spec, key, { cls, history: hist });
    items.push({
      kind: spec.kind,
      key,
      label: min ? `${name}@${min}` : name,
      name,
      specName: spec.name,
      version: targetVer,
      minVersion: min,
      estMb: spec.estDownloadMb,
      estSeconds: est.s,
      estFrom: est.from,
    });
  }

  const totalSeconds = Math.round(items.reduce((sum, it) => sum + it.estSeconds, 0) * 10) / 10;
  return { items, totalSeconds, families };
}

const q = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;

/**
 * Shared bash helpers for in-place discovery + atomic single-store provisioning + per-job activation.
 * Uses `JDK_SCAN_SH` (injected by the caller from needs.mjs so both share one JDK directory list).
 * Safe under `set -u`.
 */
const PROVISION_CORE_SH = [
  "cw_pv_now_ms() {",
  '  if [ -n "${EPOCHREALTIME:-}" ]; then',
  '    local _r="${EPOCHREALTIME//[.,]/}"',
  '    printf \'%s\' "${_r:0:${#_r}-3}"',
  "  else",
  "    date +%s%3N 2>/dev/null || echo $(( $(date +%s) * 1000 ))",
  "  fi",
  "}",
  "cw_pv_prepend() {",
  '  [ -d "$1" ] || return 0',
  '  case ":$PATH:" in',
  '    *":$1:"*) PATH="$1:${PATH//:$1:/:}" ;;',
  '    *) PATH="$1:$PATH" ;;',
  "  esac",
  "  export PATH",
  "}",
  "cw_pv_init_path() {",
  "  local _d",
  '  for _d in "$HOME/.local/share/mise/shims" "$HOME/.local/bin" "$HOME/.cargo/bin" "$HOME/.bun/bin"; do',
  '    [ -d "$_d" ] && case ":$PATH:" in *":$_d:"*) ;; *) PATH="$_d:$PATH" ;; esac',
  "  done",
  "  export PATH",
  "}",
].join("\n");

const PROVISION_VER_GE_SH = [
  "cw_pv_ver_ge() {",
  '  [ -n "${1:-}" ] && [ -n "${2:-}" ] && [ "$(printf \'%s\\n%s\\n\' "$2" "$1" | sort -V | head -n1)" = "$2" ]',
  "}",
].join("\n");

const PROVISION_JDK_SH = [
  "cw_pv_os() {",
  '  case "$(uname -s 2>/dev/null)" in',
  "    Linux) echo linux ;;",
  "    Darwin) echo mac ;;",
  "    MINGW*|MSYS*|CYGWIN*) echo windows ;;",
  "    *) echo linux ;;",
  "  esac",
  "}",
  "cw_pv_arch() {",
  '  case "$(uname -m 2>/dev/null)" in',
  "    x86_64|amd64) echo x64 ;;",
  "    aarch64|arm64) echo aarch64 ;;",
  "    *) uname -m ;;",
  "  esac",
  "}",
  "cw_ensure_jdk() {",
  '  local major="$1" primary="${2:-0}" t0 jbin jhome src store dest lock tmp os arch url ext extracted',
  "  t0=$(cw_pv_now_ms)",
  '  store="${COMPUTE_TOOL_STORE:-$HOME/.cache/compute}/jdk"',
  '  dest="$store/$major"',
  '  jbin=$(cw_jdks | awk -v m="$major" \'$1 == m { $1=""; sub(/^ /, ""); print; exit }\')',
  '  if [ -n "$jbin" ]; then',
  '    jhome=$(dirname "$(dirname "$jbin")")',
  '    if [ "$(basename "$jhome")" = "jre" ] && [ -x "$jhome/../bin/javac" ]; then jhome=$(dirname "$jhome"); fi',
  '    case "$jhome" in "$store"/*) src=cached ;; *) src=in-place ;; esac',
  '    printf \'compute: provision: java=%s (%s, %s, %s ms)\\n\' "$major" "$src" "$jhome" "$(( $(cw_pv_now_ms) - t0 ))" >&2',
  "  else",
  '    mkdir -p "$store" || { echo "compute: provision: could not create $store" >&2; return 1; }',
  '    lock="$store/.jdk-$major.lock"',
  "    (",
  '      if command -v flock >/dev/null 2>&1; then exec 9>"$lock" && flock -x 9; fi',
  '      if [ -x "$dest/bin/java" ] || [ -x "$dest/bin/java.exe" ]; then exit 0; fi',
  "      os=$(cw_pv_os); arch=$(cw_pv_arch)",
  '      if [ -n "${COMPUTE_TEMURIN_URL_TEMPLATE:-}" ]; then',
  '        url="${COMPUTE_TEMURIN_URL_TEMPLATE//\\{major\\}/$major}"',
  '        url="${url//\\{os\\}/$os}"',
  '        url="${url//\\{arch\\}/$arch}"',
  "      else",
  '        url="https://api.adoptium.net/v3/binary/latest/${major}/ga/${os}/${arch}/jdk/hotspot/normal/eclipse"',
  "      fi",
  '      tmp="$store/.tmp-$major-$$"',
  '      rm -rf "$tmp" && mkdir -p "$tmp/x" || exit 1',
  '      ext=tar.gz; [ "$os" = windows ] && ext=zip',
  "      if command -v curl >/dev/null 2>&1; then",
  '        curl -fsSL --retry 2 --connect-timeout 15 -o "$tmp/jdk.$ext" "$url" || { rm -rf "$tmp"; exit 1; }',
  "      elif command -v wget >/dev/null 2>&1; then",
  '        wget -qO "$tmp/jdk.$ext" "$url" || { rm -rf "$tmp"; exit 1; }',
  "      else",
  '        echo "compute: provision: neither curl nor wget is available to fetch Temurin $major" >&2',
  '        rm -rf "$tmp"; exit 1',
  "      fi",
  '      if [ "$ext" = zip ]; then',
  '        unzip -q "$tmp/jdk.$ext" -d "$tmp/x" || { rm -rf "$tmp"; exit 1; }',
  "      else",
  '        tar -xzf "$tmp/jdk.$ext" -C "$tmp/x" || { rm -rf "$tmp"; exit 1; }',
  "      fi",
  '      extracted=$(find "$tmp/x" -maxdepth 4 -type f \\( -name java -o -name java.exe \\) -path \'*/bin/*\' | head -n1)',
  '      [ -n "$extracted" ] || { echo "compute: provision: Temurin $major archive had no bin/java" >&2; rm -rf "$tmp"; exit 1; }',
  '      extracted=$(dirname "$(dirname "$extracted")")',
  '      rm -rf "$dest" && mv "$extracted" "$dest" || { rm -rf "$tmp"; exit 1; }',
  '      rm -rf "$tmp"',
  "    )",
  '    if [ -x "$dest/bin/java" ] || [ -x "$dest/bin/java.exe" ]; then',
  '      jhome="$dest"',
  '      printf \'compute: provision: java=%s (installed, %s, %s ms)\\n\' "$major" "$jhome" "$(( $(cw_pv_now_ms) - t0 ))" >&2',
  "    else",
  '      echo "compute: provision: failed to install java $major" >&2',
  "      return 1",
  "    fi",
  "  fi",
  '  eval "export COMPUTE_JDK_${major}=\\"\\$jhome\\""',
  '  if [ "$primary" = 1 ]; then',
  '    export JAVA_HOME="$jhome"',
  '    cw_pv_prepend "$jhome/bin"',
  "  fi",
  "}",
].join("\n");

const PROVISION_RUST_SH = [
  "cw_ensure_rust_clippy() {",
  "  command -v rustup >/dev/null 2>&1 || return 0",
  "  cargo clippy --version >/dev/null 2>&1 </dev/null && return 0",
  '  local store="${COMPUTE_TOOL_STORE:-$HOME/.cache/compute}" lock',
  '  mkdir -p "$store" 2>/dev/null || true',
  '  lock="$store/.rustup.lock"',
  "  (",
  '    if command -v flock >/dev/null 2>&1; then exec 9>"$lock" && flock -x 9; fi',
  "    cargo clippy --version >/dev/null 2>&1 </dev/null && exit 0",
  '    rustup component add clippy rustfmt >&2 2>/dev/null || sudo -n env RUSTUP_HOME="${RUSTUP_HOME:-/opt/rust/rustup}" CARGO_HOME="${CARGO_HOME:-/opt/rust/cargo}" rustup component add clippy rustfmt >&2 2>/dev/null || true',
  "  )",
  "}",
  "cw_ensure_rust() {",
  '  local want="$1" fallback="$2" t0 cur tc target store lock',
  "  t0=$(cw_pv_now_ms)",
  "  if command -v cargo >/dev/null 2>&1 && command -v rustc >/dev/null 2>&1; then",
  "    cur=$(rustc --version 2>&1 </dev/null | grep -oE '[0-9]+(\\.[0-9]+)+' | head -n1)",
  '    if [ -n "$cur" ] && { [ -z "$want" ] || cw_pv_ver_ge "$cur" "$want"; }; then',
  "      cw_ensure_rust_clippy",
  '      printf \'compute: provision: rust=%s (in-place, %s, %s ms)\\n\' "${want:-any}" "$cur" "$(( $(cw_pv_now_ms) - t0 ))" >&2',
  "      return 0",
  "    fi",
  "  fi",
  '  target="${want:-$fallback}"',
  "  if command -v rustup >/dev/null 2>&1; then",
  '    tc=$(rustup toolchain list 2>/dev/null | awk -v v="$target" \'$1 == v || index($1, v "-") == 1 { print $1; exit }\')',
  '    if [ -z "$tc" ] && [ -z "$want" ]; then',
  '      tc=$(rustup toolchain list 2>/dev/null | awk \'NF && $1 != "no" { print $1; exit }\')',
  "    fi",
  '    if [ -n "$tc" ]; then',
  '      rustup default "$tc" >/dev/null 2>&1 || true',
  '      export RUSTUP_TOOLCHAIN="$tc"',
  "      cw_ensure_rust_clippy",
  '      printf \'compute: provision: rust=%s (cached, %s, %s ms)\\n\' "$target" "$tc" "$(( $(cw_pv_now_ms) - t0 ))" >&2',
  "      return 0",
  "    fi",
  "  fi",
  '  store="${COMPUTE_TOOL_STORE:-$HOME/.cache/compute}"',
  '  mkdir -p "$store" 2>/dev/null || true',
  '  lock="$store/.rustup.lock"',
  "  (",
  '    if command -v flock >/dev/null 2>&1; then exec 9>"$lock" && flock -x 9; fi',
  "    if ! command -v rustup >/dev/null 2>&1; then",
  '      curl --proto \'=https\' --tlsv1.2 -fsSL https://sh.rustup.rs | sh -s -- -y --no-modify-path --profile minimal --component clippy,rustfmt --default-toolchain "$target" >&2 || exit 1',
  "    else",
  '      rustup toolchain list 2>/dev/null | grep -q "^${target}\\($\\|-\\)" || rustup toolchain install "$target" --profile minimal --component clippy,rustfmt >&2 || exit 1',
  '      rustup default "$target" >/dev/null 2>&1 || true',
  "    fi",
  '  ) || { echo "compute: provision: failed to install rust $target" >&2; return 1; }',
  '  cw_pv_prepend "$HOME/.cargo/bin"',
  '  if [ -n "$want" ] || ! rustc --version >/dev/null 2>&1 </dev/null; then export RUSTUP_TOOLCHAIN="$target"; fi',
  "  cw_ensure_rust_clippy",
  '  printf \'compute: provision: rust=%s (installed, %s, %s ms)\\n\' "$target" "$target" "$(( $(cw_pv_now_ms) - t0 ))" >&2',
  "}",
].join("\n");

const PROVISION_MISE_SH = [
  "cw_ensure_mise_tool() {",
  '  local tool="$1" mname="$2" want="$3" fallback="$4" t0 cur target bp dir store lock',
  "  t0=$(cw_pv_now_ms)",
  '  if command -v "$tool" >/dev/null 2>&1; then',
  '    if [ -z "$want" ]; then',
  '      printf \'compute: provision: tool=%s (in-place, %s ms)\\n\' "$tool" "$(( $(cw_pv_now_ms) - t0 ))" >&2',
  "      return 0",
  "    fi",
  '    cur=$("$tool" --version 2>&1 </dev/null | grep -oE \'[0-9]+(\\.[0-9]+)+\' | head -n1)',
  '    if cw_pv_ver_ge "$cur" "$want"; then',
  '      printf \'compute: provision: tool=%s@%s (in-place, %s, %s ms)\\n\' "$tool" "$want" "$cur" "$(( $(cw_pv_now_ms) - t0 ))" >&2',
  "      return 0",
  "    fi",
  "  fi",
  '  target="${want:-$fallback}"',
  '  store="${COMPUTE_TOOL_STORE:-$HOME/.cache/compute}"',
  '  mkdir -p "$store" 2>/dev/null || true',
  "  if command -v mise >/dev/null 2>&1; then",
  '    bp=$(mise bin-paths "${mname}@${target}" 2>/dev/null | head -n1)',
  '    if [ -n "$bp" ] && [ -d "$bp" ]; then',
  '      cw_pv_prepend "$bp"',
  '      if command -v "$tool" >/dev/null 2>&1; then',
  '        printf \'compute: provision: tool=%s@%s (cached, %s, %s ms)\\n\' "$tool" "$target" "$bp" "$(( $(cw_pv_now_ms) - t0 ))" >&2',
  "        return 0",
  "      fi",
  "    fi",
  "  fi",
  '  lock="$store/.mise-${mname}.lock"',
  "  (",
  '    if command -v flock >/dev/null 2>&1; then exec 9>"$lock" && flock -x 9; fi',
  "    if ! command -v mise >/dev/null 2>&1; then",
  "      curl -fsSL https://mise.run | sh >&2 || exit 1",
  "    fi",
  '    export PATH="$HOME/.local/bin:$PATH"',
  '    mise install "${mname}@${target}" >&2 || exit 1',
  '  ) || { echo "compute: provision: failed to install ${mname}@${target}" >&2; return 1; }',
  '  cw_pv_prepend "$HOME/.local/bin"',
  "  if command -v mise >/dev/null 2>&1; then",
  '    while IFS= read -r dir; do [ -d "$dir" ] && cw_pv_prepend "$dir"; done < <(mise bin-paths "${mname}@${target}" 2>/dev/null)',
  "  fi",
  '  printf \'compute: provision: tool=%s@%s (installed, %s ms)\\n\' "$tool" "$target" "$(( $(cw_pv_now_ms) - t0 ))" >&2',
  "}",
].join("\n");

/**
 * Generates the idempotent bash step that ensures and activates every allowed tool/JDK declared in `need`.
 * Emits only the helper functions actually needed by `need`, keeping command-line size small even on Windows.
 * Runs BEFORE preflight on the target:
 *   1. Uses matching installs already on the machine in place (never copies).
 *   2. Installs missing allowed tools once into the machine's shared store (flock + atomic rename).
 *   3. Activates the requested versions on PATH / JAVA_HOME / COMPUTE_JDK_<major> / RUSTUP_TOOLCHAIN.
 * Returns "" when `need` declares no provisionable JDKs or tools.
 */
export function provisionScript(need, { jdkScanSh = "", tools = [] } = {}) {
  const calls = [];
  let needJdk = false;
  let needRust = false;
  let needMise = false;
  const javaMajors = (need?.java ?? []).filter(isAllowedJava);
  for (let i = 0; i < javaMajors.length; i++) {
    needJdk = true;
    // First declared major becomes JAVA_HOME + front of PATH so `java -version` runs the declared major.
    calls.push(`cw_ensure_jdk ${javaMajors[i]} ${i === 0 ? 1 : 0} || true`);
  }
  const seenRust = new Set();
  const seenTools = new Set();
  const mergedTools = [
    ...Object.entries(need?.tools ?? {}),
    ...tools.filter((name) => name && !(name in (need?.tools ?? {}))).map((name) => [name, ""]),
  ];
  for (const [name, min] of mergedTools) {
    const spec = allowedToolSpec(name);
    if (!spec || !isAllowedTool(name, min)) continue;
    if (spec.kind === "jdk") {
      const mj = min ? majorOf(min) : Number(spec.defaultVersion);
      if (mj && isAllowedJava(mj) && !javaMajors.includes(mj)) {
        needJdk = true;
        calls.push(`cw_ensure_jdk ${mj} ${javaMajors.length === 0 ? 1 : 0} || true`);
      }
    } else if (spec.kind === "rustup") {
      const key = min || "";
      if (seenRust.has(key)) continue;
      seenRust.add(key);
      needRust = true;
      calls.push(`cw_ensure_rust ${q(min || "")} ${q(spec.defaultVersion)} || true`);
    } else if (spec.kind === "mise") {
      const key = `${spec.name}@${min || ""}`;
      if (seenTools.has(key)) continue;
      seenTools.add(key);
      needMise = true;
      calls.push(`cw_ensure_mise_tool ${q(name)} ${q(spec.miseName)} ${q(min || "")} ${q(spec.defaultVersion)} || true`);
    }
  }
  if (!calls.length) return "";
  return [
    needJdk ? jdkScanSh : "",
    PROVISION_CORE_SH,
    needRust || needMise ? PROVISION_VER_GE_SH : "",
    needJdk ? PROVISION_JDK_SH : "",
    needRust ? PROVISION_RUST_SH : "",
    needMise ? PROVISION_MISE_SH : "",
    "cw_pv_init_path",
    ...calls,
    "unset -f cw_pv_now_ms cw_pv_prepend cw_pv_ver_ge cw_pv_os cw_pv_arch cw_pv_init_path cw_ensure_jdk cw_ensure_rust cw_ensure_rust_clippy cw_ensure_mise_tool 2>/dev/null",
  ].filter(Boolean).join("\n");
}
