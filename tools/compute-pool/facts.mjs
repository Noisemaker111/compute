// Machine facts: what each place really has (JDK majors and paths, a user systemd manager, tool versions, threads, RAM,
// GPU, free disk, whether the disk outlives the job), measured on the machine by one probe and saved per place, so
// placement (needs.mjs needsMissing) matches a job's declared needs against facts instead of hand-typed tool lists.
//
// One probe per OS: PROBE_SH (bash, Linux/macOS/Git Bash) and PROBE_PS1 (PowerShell, Windows). Both print the same
// "key value" lines, read by parseProbe. When it runs:
//   - enrol / first contact: `compute caps` probes this machine (and the build-box from the PC); a job that declares a
//     JDK or systemd need and finds no build-box facts probes it once before placement (compute.mjs ensureFacts);
//   - image bake: `compute toolchains bake boat|gcp --apply` probes the temp VM and saves facts under the image id
//     (`gcp-image:<name>`, `boat-snapshot:<name>`);
//   - VM boot: every job's preflight checks its needs on the booted machine, and what a failed preflight names is
//     recorded as that place's `lacks` (recordPreflight), so the next placement skips it.
// Seeds (facts-seed.json) stand in only for targets that cannot be probed before placement (a VM that does not exist
// yet) and no bake has probed; each carries its asOf and source.
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { JDK_SCAN_SH, SYSTEMD_USER_SH } from "./needs.mjs";
import { statePath } from "./state-dir.mjs";

export const FACTS_SCHEMA = 1;
export const factsDir = () => process.env.COMPUTE_FACTS_DIR || statePath("facts");
const SEED_FILE = path.join(path.dirname(fileURLToPath(import.meta.url)), "facts-seed.json");

/** Programs every probe looks for (a declared tool outside this list is left to the preflight). */
export const PROBED_TOOLS = [
  "bun", "node", "npm", "cargo", "rustc", "cargo-xwin", "go", "python3", "python", "java", "javac", "gradle", "mvn", "git", "rg", "jq",
  "docker", "kache", "cc", "gcc", "zstd", "rsync", "tar", "curl", "unzip", "mise", "watch-run", "systemd-run", "nvidia-smi",
  "pnpm", "corepack", "pkg-config", "x86_64-w64-mingw32-gcc", "clang-cl", "lld-link",
];

/** Bash probe: "key value" lines (parseProbe). Under a second on the build-box; starts no JVM for JDKs with a release file. */
export const PROBE_SH = [
  'for _d in "$HOME/.local/share/mise/shims" "$HOME/.local/bin" "$HOME/.cargo/bin" "$HOME/.bun/bin" /usr/local/bin; do',
  '  [ -d "$_d" ] && case ":$PATH:" in *":$_d:"*) ;; *) PATH="$_d:$PATH";; esac',
  "done",
  'if command -v mise >/dev/null 2>&1; then',
  '  _mb=$(mise bin-paths 2>/dev/null | tr "\\n" ":")',
  '  [ -n "$_mb" ] && PATH="$_mb$PATH"',
  "fi",
  "export PATH",
  JDK_SCAN_SH,
  SYSTEMD_USER_SH,
  'echo "os $(uname -s | tr A-Z a-z)"',
  'echo "host $(hostname 2>/dev/null || uname -n)"',
  'echo "threads $(nproc 2>/dev/null || getconf _NPROCESSORS_ONLN)"',
  "awk '/^MemTotal:/ { printf \"ramGb %.1f\\n\", $2 / 1048576 }' /proc/meminfo 2>/dev/null",
  "df -Pk \"$HOME\" 2>/dev/null | awk 'NR==2 { printf \"diskFreeGb %.0f\\n\", $4 / 1048576 }'",
  "echo \"rootfs $(stat -f -c %T / 2>/dev/null || echo unknown)\"",
  'if cw_systemd_user; then echo "systemdUser 1"; else echo "systemdUser 0"; fi',
  'cw_jdks | while read -r m p; do echo "jdk $m $p"; done',
  'command -v rustup >/dev/null 2>&1 && rustup toolchain list 2>/dev/null | awk \'NF { print "rustToolchain " $1 }\'',
  // Every version call at once (each line is one short write, so lines never interleave).
  `for t in ${PROBED_TOOLS.join(" ")}; do`,
  '  if command -v "$t" >/dev/null 2>&1; then',
  '    case $t in java|javac) a=-version;; go) a=version;; nvidia-smi) a=-L;; *) a=--version;; esac',
  // The version on the line that names the tool or says "version" (a shim's own warning line can carry a number too).
  "    ( o=$(timeout 5 \"$t\" $a 2>&1 </dev/null); v=$(printf '%s\\n' \"$o\" | grep -iE \"$t|version\" | grep -oE '[0-9]+(\\.[0-9]+)+' | head -n1)",
  "      [ -n \"$v\" ] || v=$(printf '%s\\n' \"$o\" | grep -oE '[0-9]+(\\.[0-9]+)+' | head -n1); echo \"tool $t ${v:-present}\" ) &",
  '  else echo "tool $t -"; fi',
  "done",
  "wait",
  "command -v nvidia-smi >/dev/null 2>&1 && nvidia-smi --query-gpu=name,memory.total --format=csv,noheader,nounits 2>/dev/null | head -n1 | sed 's/^/gpu /'",
  "true",
].join("\n");

/** PowerShell probe for Windows (the PC): the same lines as PROBE_SH. Run via probePs1Args() (-EncodedCommand). */
export const PROBE_PS1 = String.raw`$ProgressPreference = 'SilentlyContinue'
$ErrorActionPreference = 'Continue'
$extraPaths = @("$env:LOCALAPPDATA\mise\shims", "$env:USERPROFILE\.local\share\mise\shims", "$env:USERPROFILE\.local\bin", "$env:USERPROFILE\.cargo\bin", "$env:USERPROFILE\.bun\bin")
$curPath = $env:PATH -split ';'
foreach ($p in $extraPaths) {
  if ($p -and (Test-Path $p) -and ($curPath -notcontains $p)) { $env:PATH = "$p;$env:PATH"; $curPath = @($p) + $curPath }
}
$miseCmd = Get-Command mise -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
if ($miseCmd) {
  $mPaths = @(& $miseCmd.Source bin-paths 2>$null | Where-Object { $_ -and (Test-Path $_) })
  if ($mPaths.Count -gt 0) {
    $add = @($mPaths | Where-Object { $curPath -notcontains $_ })
    if ($add.Count -gt 0) { $env:PATH = ($add -join ';') + ';' + $env:PATH }
  }
}
"os windows"
"host $env:COMPUTERNAME"
"threads $([Environment]::ProcessorCount)"
$ram = (Get-CimInstance Win32_ComputerSystem -ErrorAction SilentlyContinue).TotalPhysicalMemory
if ($ram) { "ramGb $([math]::Round($ram / 1GB, 1))" }
$drv = Get-PSDrive ($env:USERPROFILE.Substring(0,1)) -ErrorAction SilentlyContinue
if ($drv) { "diskFreeGb $([math]::Floor($drv.Free / 1GB))" }
"rootfs ntfs"
"systemdUser 0"
$seen = @{}
$jdkRoots = @(
  "$env:USERPROFILE\.cache\compute\jdk",
  "$env:LOCALAPPDATA\mise\installs\java",
  "$env:USERPROFILE\.local\share\mise\installs\java",
  "$env:USERPROFILE\.mmt\jdks",
  "$env:ProgramFiles\Eclipse Adoptium",
  "$env:ProgramFiles\Java",
  "$env:ProgramFiles\Microsoft"
) | Where-Object { $_ -and (Test-Path $_) }
$dirs = @($env:JAVA_HOME) + @(foreach ($r in $jdkRoots) { Get-ChildItem $r -Directory -ErrorAction SilentlyContinue | Where-Object { -not $_.Attributes.HasFlag([System.IO.FileAttributes]::ReparsePoint) } | ForEach-Object FullName })
$onPath = (Get-Command java -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1).Source
if ($onPath) { $dirs += (Split-Path (Split-Path $onPath)) }
foreach ($d in $dirs) {
  if (-not $d -or -not (Test-Path "$d\bin\java.exe")) { continue }
  $j = (Resolve-Path "$d\bin\java.exe" -ErrorAction SilentlyContinue).Path
  if (-not $j -or $seen[$j]) { continue }; $seen[$j] = 1
  $v = (Select-String -Path "$d\release" -Pattern '^JAVA_VERSION="([^"]+)"' -ErrorAction SilentlyContinue | Select-Object -First 1).Matches.Groups[1].Value
  if (-not $v) {
    $jv = (& $j -version 2>&1 | ForEach-Object { "$_" }) -join [char]10
    $v = [regex]::Match($jv, 'version "([^"]+)"').Groups[1].Value
  }
  if (-not $v) { continue }
  $p = $v.Split('.'); $m = if ($p[0] -eq '1') { $p[1] } else { $p[0] -replace '\D.*','' }
  if ($m) { "jdk $m $j" }
}
$rustupCmd = Get-Command rustup -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
if ($rustupCmd) {
  foreach ($line in @(& $rustupCmd.Source toolchain list 2>$null)) {
    $tc = ("$line" -split '\s+')[0]
    if ($tc) { "rustToolchain $tc" }
  }
}
foreach ($t in @('${PROBED_TOOLS.join("','")}')) {
  $c = Get-Command $t -CommandType Application -All -ErrorAction SilentlyContinue | Where-Object { $_.Source -notmatch '\\WindowsApps\\python3?\.exe$' } | Select-Object -First 1
  if (-not $c) { "tool $t -"; continue }
  $a = if ($t -in 'java','javac') { '-version' } elseif ($t -eq 'go') { 'version' } elseif ($t -eq 'nvidia-smi') { '-L' } else { '--version' }
  $o = (& $c.Source $a 2>&1 | ForEach-Object { "$_" }) -join [char]10
  if ($o -match 'Microsoft Store') { "tool $t -"; continue }
  $ml = ($o -split '\r?\n' | Where-Object { $_ -match "$t|version" } | Select-Object -First 1)
  $v = if ($ml) { [regex]::Match($ml, '\d+(\.\d+)+').Value } else { '' }
  if (-not $v) { $v = [regex]::Match($o, '\d+(\.\d+)+').Value }
  "tool $t $(if ($v) { $v } else { 'present' })"
}
$g = Get-Command nvidia-smi -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
if ($g) {
  $go = (& $g.Source --query-gpu=name,memory.total --format=csv,noheader,nounits 2>$null | Select-Object -First 1)
  if ($go) { "gpu $go" }
}
`;

/** Arguments for powershell.exe that run PROBE_PS1 atomically via -EncodedCommand (avoids PS 5.1 stdin truncation). */
export function probePs1Args(script = PROBE_PS1) {
  return ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")];
}

/**
 * Facts from a probe's output. `persists`: whether this place's disk outlives a job (the caller knows the place kind;
 * the probe cannot tell a VM that will be deleted from one that stays). `source` says how it was measured.
 */
export function parseProbe(text, { persists = null, source = "probe", asOf = new Date().toISOString(), key = null } = {}) {
  const f = { schema: FACTS_SCHEMA, key, asOf, source, os: null, host: null, threads: null, ramGb: null, diskFreeGb: null, diskPersists: persists, rootfs: null, systemdUser: null, jdks: [], rustToolchains: [], tools: {}, gpu: null };
  for (const raw of String(text).split(/\r?\n/)) {
    const line = raw.trim();
    const sp = line.indexOf(" ");
    if (sp < 0) continue;
    const k = line.slice(0, sp);
    const v = line.slice(sp + 1).trim();
    if (k === "os") f.os = v === "mingw64_nt" || /^(mingw|msys|cygwin)/.test(v) ? "windows" : v;
    else if (k === "host") f.host = v;
    else if (k === "threads" || k === "ramGb" || k === "diskFreeGb") f[k] = Number.isFinite(Number(v)) ? Number(v) : null;
    else if (k === "rootfs") f.rootfs = v;
    else if (k === "systemdUser") f.systemdUser = v === "1";
    else if (k === "jdk") {
      const [major, ...p] = v.split(" ");
      const m = Number(major);
      if (Number.isInteger(m) && !f.jdks.some((j) => j.path === p.join(" "))) f.jdks.push({ major: m, path: p.join(" ") });
    } else if (k === "rustToolchain") {
      if (v && !f.rustToolchains.includes(v)) f.rustToolchains.push(v);
    } else if (k === "tool") {
      const [name, version = "-"] = v.split(" ");
      f.tools[name] = version === "-" ? null : version;
    } else if (k === "gpu") {
      const [name, mb] = v.split(",").map((s) => s.trim());
      f.gpu = { name, vramGb: Number(mb) > 0 ? Math.round(Number(mb) / 1024) : null };
    }
  }
  f.jdks.sort((a, b) => a.major - b.major);
  f.rustToolchains.sort();
  return f;
}

const fileFor = (key, dir = factsDir()) => path.join(dir, `${String(key).replace(/[^A-Za-z0-9._-]+/g, "_")}.json`);

export function readFacts(key, dir = factsDir()) {
  try {
    return JSON.parse(readFileSync(fileFor(key, dir), "utf8"));
  } catch {
    return null;
  }
}

export function saveFacts(key, facts, dir = factsDir()) {
  mkdirSync(dir, { recursive: true });
  const file = fileFor(key, dir);
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    writeFileSync(tmp, `${JSON.stringify({ ...facts, key }, null, 1)}\n`);
    renameSync(tmp, file);
  } finally {
    rmSync(tmp, { force: true });
  }
  return file;
}

let seedCache;
/** The seed facts (facts-seed.json): { key: facts } for targets no probe has measured yet. */
export function readSeeds(file = SEED_FILE) {
  if (file === SEED_FILE && seedCache) return seedCache;
  const seeds = JSON.parse(readFileSync(file, "utf8")).facts;
  if (file === SEED_FILE) seedCache = seeds;
  return seeds;
}

/**
 * The facts key a place class reads: the build-box and the PC by class, Boat by the snapshot its VMs boot from, GCP by
 * the image its VMs boot from (facts keyed by image id), fleet machines by id.
 */
export function factsKey(cls, { gcpImage = null, boatSnapshot = "" } = {}) {
  if (cls === "gcp") return `gcp-image:${gcpImage || "stock"}`;
  // No snapshot (or "none") boots a plain VM (boat.mjs openBoat).
  if (cls === "boat") return !boatSnapshot || String(boatSnapshot).toLowerCase() === "none" ? "boat-snapshot:none" : `boat-snapshot:${boatSnapshot}`;
  return cls;
}

/** The seed for a key: exact, else the kind's `*` seed (any named Boat snapshot nothing has probed yet). */
function seedFor(seeds, key) {
  return seeds[key] ?? (key.includes(":") ? seeds[`${key.split(":")[0]}:*`] : null) ?? null;
}

/**
 * Facts for a place class: a probe's saved facts for its key, else the seed for that key, else null (unknown). A
 * failed preflight's `lacks` (recordPreflight) apply on top of either.
 */
export function factsFor(cls, opts = {}) {
  const key = factsKey(cls, opts);
  const dir = opts.dir ?? factsDir();
  const probed = readFacts(key, dir);
  const seeds = opts.seeds ?? readSeeds();
  const base = probed ?? seedFor(seeds, key);
  const observed = readFacts(`${key}.lacks`, dir);
  if (!observed?.lacks?.length) return base;
  return { ...(base ?? {}), lacks: [...new Set([...(base?.lacks ?? []), ...observed.lacks])] };
}

/** Facts for every place class placement knows, keyed by class (the snap.facts placement reads). */
export function placeFacts(opts = {}) {
  const out = {};
  for (const cls of ["vps", "pc", "boat", "gcp", "colab"]) out[cls] = factsFor(cls, opts);
  return out;
}

/**
 * A failed preflight on a place: what it named becomes that place's `lacks` (VM-boot facts), so placement skips the
 * place for that need until a probe or bake measures it again. A probe that saves fresh facts clears them.
 */
export function recordPreflight(cls, lacks, opts = {}) {
  if (!lacks?.length) return null;
  const key = `${factsKey(cls, opts)}.lacks`;
  const dir = opts.dir ?? factsDir();
  const prev = readFacts(key, dir);
  return saveFacts(key, { schema: FACTS_SCHEMA, asOf: new Date().toISOString(), source: "preflight", lacks: [...new Set([...(prev?.lacks ?? []), ...lacks])] }, dir);
}

/** Saves a probe's facts for a key and clears what earlier preflights recorded as lacking there. */
export function saveProbe(key, facts, dir = factsDir()) {
  rmSync(fileFor(`${key}.lacks`, dir), { force: true });
  return saveFacts(key, facts, dir);
}

/** One line for a person: "java 8, 17, 21, 25; systemd user yes; 8 threads, 62.6 GB RAM, 120 GB free (persists)". */
export function describeFacts(f) {
  if (!f) return "no facts";
  const tools = Object.entries(f.tools ?? {}).filter(([, v]) => v).map(([k]) => k);
  return [
    `java ${f.jdks?.length ? [...new Set(f.jdks.map((j) => j.major))].join(", ") : "none"}`,
    `systemd user ${f.systemdUser == null ? "unknown" : f.systemdUser ? "yes" : "no"}`,
    [f.threads && `${f.threads} threads`, f.ramGb && `${f.ramGb} GB RAM`, f.diskFreeGb != null && `${f.diskFreeGb} GB free${f.diskPersists == null ? "" : f.diskPersists ? " (persists)" : " (deleted with the machine)"}`].filter(Boolean).join(", "),
    f.gpu ? `GPU ${f.gpu.name}` : "",
    tools.length ? `tools ${tools.join(" ")}` : "",
    f.lacks?.length ? `lacks ${f.lacks.join(", ")}` : "",
    `(${f.source ?? "?"}, ${String(f.asOf ?? "?").slice(0, 10)})`,
  ].filter(Boolean).join("; ");
}
