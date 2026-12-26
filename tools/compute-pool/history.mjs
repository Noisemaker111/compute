// What placement knows about a command before it runs: its ledger history (time, CPU, RAM, how runs ended per place), the toolchains it needs, and which places have them.
//
// Which tools a place has comes from its probed facts (facts.mjs: a probe of the machine, its image's bake, or a seed
// for a VM nothing has probed yet), with command-not-found errors recorded in caps.json on top.
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { signature, unwrap } from "../command-family.ts";
import { predictWall, TOOLCHAINS } from "./capabilities.mjs";
import { configuredBoatSnapshot } from "./config.mjs";
import { factsFor, recordPreflight } from "./facts.mjs";
import { activeGcpCpuImage } from "./gcp.mjs";
import { historyRows, repoOf, summarize } from "./ledger.mjs";
import { statePath } from "./state-dir.mjs";

export const capsFile = () => process.env.COMPUTE_CAPS_FILE || statePath("caps.json");

const REMOTE_CLASSES = new Set(["vps", "boat", "gcp", "colab"]);
const TOOL_FAMILY = {
  rustup: "cargo", javac: "java", gradle: "java", gradlew: "java", mvn: "java",
  bunx: "bun", npm: "node", npx: "node", pnpm: "node", yarn: "node",
  pip: "python", pip3: "python3", uv: "python3", pytest: "python3",
};
const WRAPPERS = {
  env: new Set(["-u", "--unset", "-C", "--chdir", "-S", "--split-string"]),
  timeout: new Set(["-k", "--kill-after", "-s", "--signal"]),
  nice: new Set(["-n", "--adjustment"]),
  time: new Set(["-f", "--format", "-o", "--output"]),
};
const ASSIGNMENT = /^[A-Za-z_]\w*=/;
const SEPARATOR = /^(?:&&|\|\||[;|\n])$/;
// Keep quoted words and escaped characters whole, so separators in arguments stay in their command.
const SHELL_WORD = /#[^\r\n]*|&&|\|\||[();|\n]|(?:'[^']*'|"(?:\\.|[^"\\])*"|`[^`]*`|\\[\s\S]|>\||[^\s'"\\`();|&])+/g;
const unquote = (word) => word.replace(/^(['"])(.*)\1$/s, "$2");
const basename = (word) => word.split(/[\\/]/).at(-1).toLowerCase();
const toolFamily = (name) => Object.hasOwn(TOOL_FAMILY, name) ? TOOL_FAMILY[name] : Object.hasOwn(TOOLCHAINS, name) ? name : null;
// `sh -c '<script>'` runs <script>, so its tools are the script's tools (a cargo job wrapped in bash -c once
// reached a Colab session with no cargo, and `| tail` turned "cargo: not found" into exit 0).
const SHELLS = new Set(["sh", "bash", "dash", "zsh", "ksh", "ash"]);
const SHELL_ARG_OPTIONS = new Set(["-o", "+o", "-O", "+O", "--rcfile", "--init-file"]);

/** The script a shell word list runs with -c (options before it may be clustered: -lc, -ec), or null. */
function shellScript(words, i) {
  let hasC = false;
  while (i < words.length && /^[-+]/.test(words[i])) {
    const option = words[i++];
    if (option === "--" || option === "-") break;
    if (SHELL_ARG_OPTIONS.has(option)) i++;
    else if (/^-[A-Za-z]+$/.test(option) && option.includes("c")) hasC = true;
  }
  if (!hasC || i >= words.length) return null;
  const word = words[i];
  return word.startsWith('"') ? unquote(word).replace(/\\(["\\$`])/g, "$1") : unquote(word);
}

function* commandTools(words, visit) {
  for (let i = 0; i < words.length;) {
    const word = words[i++];
    if (ASSIGNMENT.test(word)) continue;
    const program = unquote(word);
    const name = basename(program);
    if (/\.(ps1|cmd|bat|exe)$/.test(name) || /^(powershell|pwsh|cmd|wsl)$/.test(name) || /^[a-z]:[\\/]/i.test(program)) {
      yield { name: "windows", family: "windows" };
      return;
    }
    if (Object.hasOwn(WRAPPERS, name)) {
      while (words[i]?.startsWith("-") && words[i] !== "-") {
        const option = words[i++];
        if (option === "--") break;
        if (WRAPPERS[name].has(option)) i++;
      }
      if (name === "timeout" || (name === "env" && words[i] === "-")) i++;
      continue;
    }
    if (SHELLS.has(name)) {
      const script = shellScript(words, i);
      if (script != null) yield* toolRequirements(script, visit);
      return;
    }
    visit?.(program, words[i]);
    const family = toolFamily(name);
    if (family) yield { name, family, bare: !/[\\/]/.test(program) };
    if (name !== "watch-run" || words[i] !== "run") return;
    const end = words.indexOf("--", i + 1);
    if (end === -1) return;
    i = end + 1;
  }
}

function* toolRequirements(cmd, visit) {
  let words = [];
  let nested = 0;
  for (const word of unwrap(String(cmd).trim()).match(SHELL_WORD) ?? []) {
    if (word === "(") nested++;
    if (word === ")") nested--;
    if (nested || word === ")" || word.startsWith("#")) continue;
    if (SEPARATOR.test(word)) {
      yield* commandTools(words, visit);
      words = [];
    } else words.push(word);
  }
  yield* commandTools(words, visit);
}

/** Only the worker has the package cache the compiler will read. Reuse the shell walk so
 * arguments, quoted messages and explicit package management stay untouched. */
export function prepareBlood(cmd, freshRunner = false) {
  if (!freshRunner && !cmd.includes("blood")) return cmd;
  let first;
  Array.from(toolRequirements(cmd, (program, verb) => {
    if (program === "blood") first ??= unquote(verb ?? "");
  }));
  if (first === "pkg" || (!freshRunner && !["check", "test", "build", "bench", "lint", "run", "verify"].includes(first))) return cmd;
  return "if [ -f package.lock ]; then blood pkg fetch >/dev/null || exit $?; fi\n" + cmd;
}

/** Toolchains required by every segment, including commands wrapped by env, timeout, nice, time, watch-run or `sh -c`. */
export function toolsNeeded(cmd) {
  return [...new Set(Array.from(toolRequirements(cmd), ({ family }) => family))];
}

/** Every known program the command line runs: { name, family, bare } (bare = called by name, found on PATH). */
export function commandPrograms(cmd) {
  try {
    return Array.from(toolRequirements(cmd));
  } catch {
    return [];
  }
}

/** The facts.mjs facts of a place class as placement sees them now (Boat by its configured snapshot, GCP by its image). */
export function classFacts(cls, opts = {}) {
  return factsFor(cls, { gcpImage: activeGcpCpuImage(), boatSnapshot: configuredBoatSnapshot(), ...opts });
}

/**
 * What a failed preflight on a place class named (needs.mjs preflightMissing): saved as that place's `lacks` in its
 * facts, and a missing tool also in caps.json, so the next placement skips the place for that need.
 */
export function recordPlaceLacks(cls, lacks, { file = capsFile(), ...opts } = {}) {
  if (!lacks?.length || cls === "here") return null;
  const tools = lacks.map((l) => /^tool (\S+)$/.exec(l)?.[1]).filter(Boolean);
  if (tools.length && REMOTE_CLASSES.has(cls)) updateCaps(cls, (probe) => ({ ...probe, tools: { ...probe?.tools, ...Object.fromEntries(tools.map((t) => [t, null])) } }), file);
  return recordPreflight(cls, lacks, { gcpImage: activeGcpCpuImage(), boatSnapshot: configuredBoatSnapshot(), ...opts });
}

/** Facts of every place class placement knows (buildCandidates snap.facts). */
export function placeFactsNow() {
  return Object.fromEntries(["vps", "pc", "boat", "gcp", "colab"].map((cls) => [cls, classFacts(cls)]));
}

/** Toolchains a place class is known to have: true = has, false = known missing, undefined = unknown (assume yes). */
export function placeTools(cls, caps = readCaps(), facts = REMOTE_CLASSES.has(cls) ? classFacts(cls) : null) {
  if (cls === "pc") return { windows: true };
  if (!REMOTE_CLASSES.has(cls)) return {}; // fleet machines can be either OS
  const tools = { ...facts?.tools, ...caps?.hosts?.[cls]?.tools };
  return { ...Object.fromEntries(Object.entries(tools).map(([k, v]) => [k, v !== null && v !== false])), windows: false };
}

/** Why a place can't run this command (a toolchain it lacks), or null. `ignoreFamilies`: families declared as provisionable needs. */
export function missingTool(cmd, cls, caps, facts, { ignoreFamilies = null } = {}) {
  // `facts`: the place's facts as placement already read them (snap.facts); omitted, they are read for the class now.
  const have = facts === undefined ? placeTools(cls, caps) : placeTools(cls, caps, facts);
  // remote.mjs shims `python` -> `python3` on Linux pool remotes whenever python3 is installed.
  if (have.python === false && have.python3 === true && REMOTE_CLASSES.has(cls)) have.python = true;
  const lack = [...new Set(Array.from(toolRequirements(cmd), ({ name, family }) => {
    if (ignoreFamilies && (ignoreFamilies.has(name) || ignoreFamilies.has(family))) return null;
    if (have[name] === false) return name !== family && have[family] !== false ? name : family;
    return have[family] === false ? family : null;
  }).filter(Boolean))];
  if (!lack.length) return null;
  return lack[0] === "windows" ? "it is a Windows command and this place runs Linux" : `it has no ${lack.join(", ")}`;
}

/**
 * Why a place can't build a Windows caller's cargo command for its target (cargo-target.mjs needs), or null. Strict:
 * only a probe that saw the tool and the installed Rust target counts (`compute caps`), since a stock image that lacks
 * them would only fail the build or, worse, build for the wrong target.
 */
export function crossMissing(needs, cls, caps = readCaps()) {
  for (const n of needs ?? []) {
    const probed = caps?.hosts?.[cls];
    if (!probed?.tools?.[n.tool]) return `it has no ${n.tool} to build for ${n.target}${probed ? "" : " (never probed; `compute caps` records it)"}`;
    if (!probed.rustTargets?.includes(n.target)) return `it has no Rust ${n.target} target installed${probed.rustTargets ? "" : " (not probed; `compute caps` records it)"}`;
  }
  return null;
}

export function readCaps(file = capsFile()) {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

/** Store one host's probe (capabilities.mjs probe()) under its place class: pc, vps, ... */
export function saveCaps(cls, probe, file = capsFile()) {
  return updateCaps(cls, () => probe, file);
}

/** An exit 127 can name an exact executable (e.g. npx), which may be missing even when its toolchain is installed. */
export function recordMissingTools(cls, cmd, { stderr = "", file = capsFile() } = {}) {
  if (!REMOTE_CLASSES.has(cls)) return [];
  const shellErrors = stderr.matchAll(/(?:^|:[ \t])([^\s:]+): (?:command )?not found[ \t\r]*$/gm);
  const wrapperErrors = stderr.matchAll(/^(?:env|timeout|nice): (?:failed to run command )?['‘]?([^\s:'’]+)['’]?: No such file or directory[ \t\r]*$/gm);
  const reported = [...shellErrors, ...wrapperErrors].map((m) => m[1]);
  const names = new Set(reported.filter(toolFamily));
  if (reported.length === 0) {
    const needed = new Set(Array.from(toolRequirements(cmd), ({ name }) => name).filter(toolFamily));
    if (needed.size === 1) names.add(needed.values().next().value);
  }
  if (names.size) {
    updateCaps(cls, (probe) => ({
      ...probe, tools: { ...probe?.tools, ...Object.fromEntries(Array.from(names, (name) => [name, null])) },
    }), file);
  }
  return [...names];
}

function updateCaps(cls, update, file) {
  const all = readCaps(file) ?? {};
  all.hosts ??= {};
  all.hosts[cls] = update(all.hosts[cls]);
  mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    writeFileSync(tmp, `${JSON.stringify(all, null, 1)}\n`);
    renameSync(tmp, file);
  } finally {
    rmSync(tmp, { force: true });
  }
  return all;
}

/**
 * History of this command in this repo, per place class: { sig, repo, byPlace: { pc: summary, vps: ... }, peakRamGb, cores }.
 * By default the rows come from the history index (ledger.mjs historyRows, ~1-2 ms); `rows` is a test seam and takes
 * the same filter below. `repo` overrides the repo `cwd` maps to.
 */
export function historyFor({ cmd, sig, cwd, rows, repo = cwd ? repoOf(cwd) : null }) {
  try {
    sig ??= signature(String(cmd));
  } catch {
    return null;
  }
  if (!sig) return null;
  let all;
  try {
    all = rows ?? historyRows({ sig, repo });
  } catch {
    return null;
  }
  const mine = all.filter((r) => r.sig === sig && (!repo || !r.repo || samePath(r.repo, repo)));
  if (!mine.length) return { sig, repo, byPlace: {}, peakRamGb: null, cores: null, n: 0 };
  const byPlace = Object.fromEntries(summarize(mine).reduce((m, s) => {
    const prev = m.get(s.place);
    m.set(s.place, prev ? merge(prev, s) : s);
    return m;
  }, new Map()));
  const peaks = Object.values(byPlace).map((s) => s.peakRamMbP90).filter((v) => v != null);
  const pars = Object.values(byPlace).map((s) => s.parallelism).filter((v) => v != null);
  return {
    sig,
    repo,
    n: mine.length,
    byPlace,
    peakRamGb: peaks.length ? Math.max(...peaks) / 1024 : null,
    cores: pars.length ? Math.max(1, Math.ceil(Math.max(...pars))) : null,
  };
}

const samePath = (a, b) => path.normalize(String(a)).toLowerCase() === path.normalize(String(b)).toLowerCase();
// Two repos' rows of one sig at one place (repo unknown on some rows): keep the bigger sample.
const merge = (a, b) => (b.n > a.n ? b : a);

/** The need with history folded in: RAM is at least the p90 peak plus a fifth, cores the measured parallelism. */
export function needWithHistory(need, hist, { ramGiven = false } = {}) {
  if (!hist) return need;
  const out = { ...need };
  if (!ramGiven && hist.peakRamGb != null) out.ramGb = Math.max(need.ramGb, Math.ceil(hist.peakRamGb * 1.2));
  if (hist.cores != null) out.cores = hist.cores;
  return out;
}

/** Seconds this command should take at place class `cls`: its own p50 there, else the speed model from its PC run. */
export function predictSeconds(hist, cls, caps = readCaps()) {
  const at = hist?.byPlace?.[cls];
  if (at?.wallMsP50 != null) return { s: at.wallMsP50 / 1000, from: `p50 of ${at.n} run(s) there` };
  const pc = hist?.byPlace?.pc;
  const pcCaps = caps?.hosts?.pc;
  const placeCaps = caps?.hosts?.[cls];
  if (pc?.cpuSP50 != null && pcCaps?.cpu && placeCaps?.cpu && placeCaps?.load) {
    try {
      return { s: predictWall({ cpuS: pc.cpuSP50, parallelism: pc.parallelism }, pcCaps, placeCaps), from: "speed model from its PC runs" };
    } catch {}
  }
  return null;
}

/** A place class this command keeps failing to start on (its last 2+ runs there, inside 6 h, never got going), or null. */
export function neverStarts(hist, cls) {
  const s = hist?.byPlace?.[cls];
  if (!s) return null;
  return s.startFails >= 2 ? `\`${hist.sig}\` failed to start there ${s.startFails} times in a row (last 6 h)` : null;
}
