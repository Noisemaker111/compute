// What a job needs, in one schema shared by `--need` tokens, compute.json (repo `needs` and task `needs`), placement
// (needsMissing against a machine's probed facts, facts.mjs) and the preflight that runs on the target before the long
// command (preflightScript). A job's real needs used to live inside its scripts (a JDK major, a user systemd session, a
// data set) where nothing could see them, so placement guessed from the command line and long cloud runs died an hour
// in on "missing Java" or "no systemd". Now they are declared once, placement only picks machines whose facts cover
// them, and the target checks them in about a second after setup and before the run.
//
// Token forms (comma-separated, the `--need` text; parseNeed in place.mjs hands these to applyNeedToken):
//   java=17           a JDK of that major (repeat for several: java=8,java=17; or java=8+17)
//   systemd=user      a user systemd manager (systemd-run --user --scope)
//   tool=bun@1.4.5    a program on PATH, optionally at least that version (tool=cargo for any version)
//   data=<path>       a file or folder that must exist after setup (~/ or absolute, or relative to the job's folder)
// Manifest form (compute.json `needs`, repo-wide or per task), the same schema as an object:
//   { "java": [17, 21], "systemd": "user", "ramGb": 16, "diskGb": 20, "gpu": true | { "api": "cuda", "vramGb": 12 },
//     "tools": { "bun": "1.4.5", "cargo": "" }, "data": ["~/.mmt/packs/atm10-8.7"], "quiet": true }
// An unknown key or token is an error, never ignored.

import { isAllowedJava, isAllowedTool, provisionScript } from "./provision.mjs";

/** Exit code of a failed preflight: the place lacks something the job needs (sysexits EX_CONFIG). compute tries another place. */
export const EXIT_PREFLIGHT = 78;
/** Each failed need prints one stderr line starting with this, so the caller can record what the place lacks. */
export const PREFLIGHT_PREFIX = "compute preflight: missing ";

export const NEED_KEYS = ["java", "systemd", "ramGb", "diskGb", "gpu", "tools", "data", "quiet"];
const TOOL_NAME = /^[A-Za-z0-9][\w.+-]*$/;
const VERSION = /^\d+(?:\.\d+)*$/;
const JAVA_MAJOR = (v) => Number.isInteger(v) && v >= 6 && v <= 99;

function badPath(p) {
  return typeof p !== "string" || !p.trim() || /[\0,\n\r]/.test(p) || /(^|[\\/])\.\.([\\/]|$)/.test(p);
}

/**
 * Folds one need token into a parseNeed() result when it is one of this schema's tokens; returns false otherwise.
 * `token` keeps its case (data paths); `raw` is its lowercase form.
 */
export function applyNeedToken(need, token, raw = token.toLowerCase()) {
  let m;
  if ((m = /^java=(\d+(?:\+\d+)*)$/.exec(raw))) {
    const majors = m[1].split("+").map(Number);
    if (!majors.every(JAVA_MAJOR)) throw new Error(`java need takes a JDK major like 17 (got "${raw}")`);
    need.java = [...new Set([...(need.java ?? []), ...majors])].sort((a, b) => a - b);
    return true;
  }
  if (/^systemd=/.test(raw)) {
    if (raw !== "systemd=user") throw new Error(`systemd need is systemd=user (got "${raw}")`);
    need.systemd = "user";
    return true;
  }
  if ((m = /^tool=([^@]+)(?:@(.*))?$/.exec(token))) {
    const [, name, version = ""] = m;
    if (!TOOL_NAME.test(name)) throw new Error(`tool need names a program like bun or cargo (got "${token}")`);
    if (version && !VERSION.test(version)) throw new Error(`tool need version is dotted digits like 1.4.5 (got "${token}")`);
    need.tools = { ...need.tools, [name]: maxVersion(need.tools?.[name] ?? "", version) };
    return true;
  }
  if ((m = /^data=(.+)$/.exec(token))) {
    if (badPath(m[1])) throw new Error(`data need is a path without commas or "..", like ~/.mmt/packs/atm10-8.7 (got "${token}")`);
    need.data = [...new Set([...(need.data ?? []), m[1]])];
    return true;
  }
  return false;
}

/** compute.json `needs` (repo-wide or a task's) as need tokens; throws on an unknown key or a bad value. */
export function manifestNeedTokens(needs, where = "needs") {
  if (needs === undefined) return [];
  if (!needs || typeof needs !== "object" || Array.isArray(needs)) throw new Error(`${where} must be an object`);
  const fail = (key, expected) => { throw new Error(`${where}.${key} must be ${expected}`); };
  const out = [];
  for (const [key, value] of Object.entries(needs)) {
    if (!NEED_KEYS.includes(key)) throw new Error(`${where}.${key} is not a need (known: ${NEED_KEYS.join(", ")})`);
    if (key === "java") {
      const majors = Array.isArray(value) ? value : [value];
      if (!majors.length || !majors.every(JAVA_MAJOR)) fail(key, "a JDK major or a list of them, like [17, 21]");
      for (const v of majors) out.push(`java=${v}`);
    } else if (key === "systemd") {
      if (value !== "user") fail(key, '"user"');
      out.push("systemd=user");
    } else if (key === "ramGb" || key === "diskGb") {
      if (!(typeof value === "number" && value > 0)) fail(key, "a positive number of GB");
      out.push(`${key === "ramGb" ? "ram" : "disk"}=${value}`);
    } else if (key === "gpu") {
      if (value === false) continue;
      if (value === true) out.push("gpu");
      else if (value && typeof value === "object" && !Array.isArray(value)) {
        for (const k of Object.keys(value)) if (!["api", "vramGb"].includes(k)) fail(`gpu.${k}`, "one of api, vramGb");
        out.push(value.api ? `gpu=${value.api}` : "gpu");
        if (value.vramGb !== undefined) {
          if (!(typeof value.vramGb === "number" && value.vramGb > 0)) fail("gpu.vramGb", "a positive number");
          out.push(`vram=${value.vramGb}`);
        }
      } else fail(key, "true, false or { api, vramGb }");
    } else if (key === "tools") {
      if (!value || typeof value !== "object" || Array.isArray(value)) fail(key, 'an object of program -> minimum version ("" for any)');
      for (const [name, version] of Object.entries(value)) {
        if (!TOOL_NAME.test(name)) fail(`tools.${name}`, "a program name");
        if (typeof version !== "string" || (version && !VERSION.test(version))) fail(`tools.${name}`, 'a dotted version like "1.4.5", or "" for any');
        out.push(version ? `tool=${name}@${version}` : `tool=${name}`);
      }
    } else if (key === "data") {
      if (!Array.isArray(value) || value.some(badPath)) fail(key, 'a list of paths without commas or ".."');
      for (const p of value) out.push(`data=${p}`);
    } else if (key === "quiet") {
      if (typeof value !== "boolean") fail(key, "true or false");
      if (value) out.push("quiet");
    }
  }
  return out;
}

/** True when the need declares anything only a machine's own facts can answer (a JDK, systemd, a tool, a data set). */
export const hasDeclaredNeeds = (need) => Boolean(need?.java?.length || need?.systemd || Object.keys(need?.tools ?? {}).length || need?.data?.length);

export function cmpVersion(a, b) {
  const x = String(a).split(".").map(Number);
  const y = String(b).split(".").map(Number);
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const d = (x[i] || 0) - (y[i] || 0);
    if (d) return d < 0 ? -1 : 1;
  }
  return 0;
}
const maxVersion = (a, b) => (!a ? b : !b ? a : cmpVersion(a, b) >= 0 ? a : b);
const versionOf = (s) => /(\d+(?:\.\d+)*)/.exec(String(s ?? ""))?.[1] ?? null;

/**
 * Hard (non-installable) misses for this need against a machine's facts (facts.mjs): one short line per miss, empty
 * when the machine can satisfy or provision the need.
 * - Non-installable constraints (systemd=user, total RAM, disallowed JDKs/tools) refuse the machine.
 * - Allowed installable tools/JDKs (provision.mjs ALLOWED_TOOLS) are NOT refused when missing (unless a failed
 *   preflight already recorded them in `facts.lacks`); placement gets their time cost from needsProvision() and the
 *   target installs them into its shared store before preflight.
 * Pass `{ allowProvision: false }` to check strictly what is already present without provisioning.
 */
export function needsMissing(need, facts, { allowProvision = true } = {}) {
  const out = [];
  if (!hasDeclaredNeeds(need) && !(need?.ramGb > 0 && facts?.ramGb)) return out;
  const lacks = new Set(facts?.lacks ?? []);
  const unknown = facts ? "" : " (no probed facts for this machine; `compute caps` probes it)";
  for (const major of need.java ?? []) {
    const have = facts?.jdks?.map((j) => j.major);
    const failedHere = lacks.has(`java ${major}`);
    if (failedHere || (!have?.includes(major) && !(allowProvision && isAllowedJava(major)))) {
      out.push(`java ${major}${have ? ` (has ${have.length ? have.join(", ") : "none"})` : unknown}`);
    }
  }
  if (need.systemd === "user" && (lacks.has("systemd user") || facts?.systemdUser !== true))
    out.push(`systemd user${facts && facts.systemdUser == null ? " (never probed)" : unknown}`);
  for (const [name, min] of Object.entries(need.tools ?? {})) {
    const key = `tool ${name}${min ? ` >= ${min}` : ""}`;
    const have = facts?.tools?.[name];
    const failedHere = lacks.has(key) || lacks.has(`tool ${name}`);
    if (failedHere) {
      out.push(key);
    } else if (allowProvision && isAllowedTool(name, min)) {
      continue;
    } else if (have === null || have === false) {
      out.push(key);
    } else if (min && typeof have === "string" && versionOf(have) && cmpVersion(versionOf(have), min) < 0) {
      out.push(`${key} (has ${have})`);
    }
  }
  if (facts?.ramGb && need.ramGb > facts.ramGb) out.push(`ram ${need.ramGb} GB (has ${facts.ramGb} GB)`);
  return out;
}

const q = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;

/**
 * Bash that lists every JDK on this machine as "<major> <java path>" lines, without starting a JVM when the JDK has a
 * `release` file: $JAVA_HOME, java on PATH, ~/.cache/compute/jdk (shared compute store), ~/.mmt/jdks (example-java/mmt),
 * /usr/lib/jvm (apt), mise, sdkman, /opt. Shared by the facts probe, the provisioner and the preflight.
 */
export const JDK_SCAN_SH = [
  "cw_jdks() {",
  '  local d r v seen=" " _store="${COMPUTE_TOOL_STORE:-$HOME/.cache/compute}/jdk"',
  '  for d in "${JAVA_HOME:-}" "$(dirname "$(dirname "$(readlink -f "$(command -v java 2>/dev/null)" 2>/dev/null)" 2>/dev/null)" 2>/dev/null)" "$_store"/* "$HOME"/.mmt/jdks/* /usr/lib/jvm/* "$HOME"/.local/share/mise/installs/java/* "${LOCALAPPDATA:-/nonexistent}"/mise/installs/java/* "$HOME"/.sdkman/candidates/java/* /opt/java/* /opt/compute-env/java /opt/mise/installs/java/*; do',
  '    [ -n "$d" ] && [ -x "$d/bin/java" ] || continue',
  '    r=$(readlink -f "$d/bin/java" 2>/dev/null || echo "$d/bin/java")',
  '    case $seen in *" $r "*) continue;; esac',
  '    seen="$seen$r "',
  '    v=$(sed -n \'s/^JAVA_VERSION="\\([^"]*\\)".*/\\1/p\' "$d/release" 2>/dev/null)',
  '    [ -n "$v" ] || v=$("$d/bin/java" -version 2>&1 | sed -n \'1s/.*version "\\([^"]*\\)".*/\\1/p\')',
  '    [ -n "$v" ] || continue',
  '    v=$(printf \'%s\' "$v" | awk -F. \'{ print ($1 == 1 ? $2 : $1) }\' | sed \'s/[^0-9].*//\')',
  '    [ -n "$v" ] && printf \'%s %s\\n\' "$v" "$r"',
  "  done",
  "}",
].join("\n");

/** Bash that succeeds when a user systemd manager answers (the job's ssh session may lack XDG_RUNTIME_DIR). */
export const SYSTEMD_USER_SH = 'cw_systemd_user() { command -v systemctl >/dev/null 2>&1 && XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}" systemctl --user show-environment >/dev/null 2>&1; }';

/**
 * Tools a command line will run, for the preflight of a job that declares nothing: bare program names only (./gradlew
 * is the workspace's), and none at all when the command changes its own PATH or installs something first (then it
 * must declare its needs, since nothing before the run can see what it installs).
 */
export function commandLineTools(cmd, programs) {
  if (/(?:^|[\s;&|(])(?:export\s+)?PATH=|\|\s*(?:sudo\s+)?(?:ba|z|da)?sh\b|\b(?:apt(?:-get)?|brew|rustup|mise|sdk|nvm|pip3?|uv|npm|bun)\s+(?:install|add|use)\b|\bsource\b|(?:^|[\s;&|])\.\s/.test(String(cmd))) return [];
  return [...new Set(programs.filter((p) => p.bare && p.family !== "windows").map((p) => p.name))];
}

/**
 * Tool needs that are system library packages, not programs on PATH: the bash that succeeds when the box has them.
 * `tool=libssl-dev` is what workspace-inputs.mjs names after an openssl-sys build fails for want of OpenSSL headers.
 */
export const LIBRARY_TOOLS = Object.freeze({
  "libssl-dev": "{ command -v pkg-config >/dev/null 2>&1 && pkg-config --exists openssl; } || dpkg -s libssl-dev >/dev/null 2>&1",
});

/**
 * The preflight: bash that checks every need on the target and, when any is missing, prints one line per missing need
 * (PREFLIGHT_PREFIX + what) and exits EXIT_PREFLIGHT before the long command starts. Runs in about a second (no JVM
 * starts when JDKs carry their release file). `tools` adds command-line tools for a job that declares nothing.
 * Returns "" when there is nothing to check.
 */
export function preflightScript(need, { tools = [] } = {}) {
  const checks = [];
  if (need?.java?.length) {
    checks.push(JDK_SCAN_SH, "cw_j=$(cw_jdks | cut -d' ' -f1 | sort -un | tr '\\n' ' ' | sed 's/ $//')");
    for (const major of need.java) checks.push(`case " $cw_j " in *" ${major} "*) ;; *) cw_miss "java ${major} (has \${cw_j:-none})";; esac`);
  }
  if (need?.systemd === "user") checks.push(SYSTEMD_USER_SH, 'cw_systemd_user || cw_miss "systemd user (no user systemd manager answers systemctl --user)"');
  const declared = need?.tools ?? {};
  const cargoCheck = (name) => [
    `if ! command -v ${q(name)} >/dev/null 2>&1; then cw_miss ${q(`tool ${name} (not on PATH)`)}`,
    `elif ! ${q(name)} --version >/dev/null 2>&1 </dev/null; then cw_miss ${q(`tool ${name} (no active rustup toolchain)`)}`,
    `elif [ ${q(name)} = cargo ] && command -v rustup >/dev/null 2>&1 && ! cargo clippy --version >/dev/null 2>&1 </dev/null; then cw_miss "tool cargo (clippy not installed)"; fi`,
  ];
  for (const name of tools) {
    if (name in declared) continue;
    if (name === "cargo" || name === "rustc") checks.push(...cargoCheck(name));
    else checks.push(`command -v ${q(name)} >/dev/null 2>&1 || cw_miss ${q(`tool ${name} (not on PATH)`)}`);
  }
  for (const [name, min] of Object.entries(declared)) {
    if (Object.hasOwn(LIBRARY_TOOLS, name)) checks.push(`${LIBRARY_TOOLS[name]} || cw_miss ${q(`tool ${name} (package not installed)`)}`);
    else if (!min) {
      if (name === "cargo" || name === "rustc") checks.push(...cargoCheck(name));
      else checks.push(`command -v ${q(name)} >/dev/null 2>&1 || cw_miss ${q(`tool ${name} (not on PATH)`)}`);
    } else
      checks.push(
        `if ! command -v ${q(name)} >/dev/null 2>&1; then cw_miss ${q(`tool ${name} >= ${min} (not on PATH)`)}`,
        `else cw_v=$(${q(name)} ${name === "java" ? "-version" : "--version"} 2>&1 </dev/null | grep -oE '[0-9]+(\\.[0-9]+)+' | head -n1)`,
        `  [ -n "$cw_v" ] && [ "$(printf '%s\\n%s\\n' ${q(min)} "$cw_v" | sort -V | head -n1)" = ${q(min)} ] || cw_miss "tool ${name} >= ${min} (has \${cw_v:-unknown})"; fi`,
      );
  }
  for (const p of need?.data ?? []) {
    const expr = p.startsWith("~/") ? `"$HOME"/${q(p.slice(2))}` : q(p);
    checks.push(`[ -e ${expr} ] || cw_miss ${q(`data ${p} (not found after setup)`)}`);
  }
  if (need?.diskGb > 0) checks.push(`cw_d=$(df -Pk . 2>/dev/null | awk 'NR==2 { print int($4 / 1048576) }'); [ -z "$cw_d" ] || [ "$cw_d" -ge ${Math.ceil(need.diskGb)} ] || cw_miss "disk ${need.diskGb} GB free (has \${cw_d} GB)"`);
  if (!checks.length) return "";
  return [
    "cw_pf=0",
    `cw_miss() { printf '%s%s\\n' ${q(PREFLIGHT_PREFIX)} "$1" >&2; cw_pf=1; }`,
    ...checks,
    `[ "$cw_pf" = 0 ] || exit ${EXIT_PREFLIGHT}`,
    "unset -f cw_miss cw_jdks cw_systemd_user 2>/dev/null; unset cw_pf cw_j cw_v cw_d",
  ].join("\n");
}

/** The command the target runs: provision/activate allowed needs, then the task's setup script, then preflight, then the command. */
export function withPreflight(cmd, need, { setup = null, tools = [], provision = true, ready = "" } = {}) {
  const prov = provision ? provisionScript(need, { jdkScanSh: JDK_SCAN_SH, tools }) : "";
  const pre = preflightScript(need, { tools });
  const setupLine = setup ? `bash ./${setup.replace(/^\.\//, "")} || { echo ${q(`compute: setup ${setup} failed`)} >&2; exit 1; }` : "";
  if (!prov && !pre && !setupLine && !ready) return cmd;
  return [prov, setupLine, pre, ready, cmd].filter(Boolean).join("\n");
}

/** The needs a failed preflight named (its stderr), as facts `lacks` keys ("java 17", "systemd user", "tool bun"). */
export function preflightMissing(stderr = "") {
  const out = [];
  for (const line of String(stderr).split(/\r?\n/)) {
    if (!line.startsWith(PREFLIGHT_PREFIX)) continue;
    const what = line.slice(PREFLIGHT_PREFIX.length).replace(/\s*\(.*$/, "").trim();
    if (what && !/^(data|disk) /.test(what)) out.push(what);
  }
  return [...new Set(out)];
}
