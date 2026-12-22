// PreToolUse hook that moves heavy build/test/check commands off the local PC through `compute --`, out of the box; everything else passes through untouched.
//
// the owner 2026-12-08 6:35 PM: "no chat is using it my pc is lagging still". The first version moved only commands proven
// by `compute prove-remote` (none were) and bailed on any pipe or `2>&1`, so 0% of agent commands moved. Now it moves:
//   1. a known cross-platform heavy command (HEAVY: bun test, cargo test, go test, vitest, tsc, gradle, pytest, ...),
//   2. a command proven for this repo (proven.mjs), or
//   3. a command whose (repo, signature) averaged >= 4 CPU-s or >= 80 processes in ~/.compute-fleet/cmd-history.jsonl
//      (read incrementally through a small cache, heavy-cache.json next to it, so a call stays around a millisecond), or
//      whose last 2 runs in the repo were each heavy (>= 4 CPU-s or >= 150 processes), counting the runs inside a
//      compound line (`cd x && node scan.mjs . | head`) when that line holds no other real command (HEAVY_STREAK).
// Shape it understands: `[cd <dir> && ...] [ENV=VAL ...] <cmd> [2>&1] [| tail/head/grep/Select-Object ...]`, rewritten
// to `[cd <dir> && ...] compute -- '<ENV=VAL ... cmd>' [2>&1] [| filters]`. Anything else (`;`, `||`, `&`,
// `$`, backticks, `<`, `>` other than 2>&1, other pipes), any host-only tool (HOST_ONLY: git, ssh, powershell, browse,
// deploys, Windows paths, ...), a command not inside a git repo, or any error: it prints nothing and exits 0, so the
// tool call runs exactly as written. `compute --here`, `COMPUTE_HOOK_OFF=1` and pool jobs (COMPUTE_JOB_ID) are never touched.
//
//   bun tools/compute-pool/hook.ts            Claude Code (~/.claude/settings.json PreToolUse, matcher Bash)
//   bun tools/compute-pool/hook.ts --codex    Codex (~/.codex/hooks.json, wired and trusted by `sync-harness --fix`): adds
//                                             permissionDecision "allow", which Codex requires before it applies
//                                             updatedInput, and quotes for pwsh on Windows
// OpenCode: a plugin's "tool.execute.before"(input, output) can call rewrite() and set output.args.command.
import { closeSync, mkdirSync, openSync, readFileSync, readSync, renameSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { core, signature } from "../command-family.ts";
import { FILTER_RE, guardCommand, type Quote } from "../command-guards.ts";
// @ts-ignore plain .mjs module
import { HOST_SHARE_STATE, readHostShareFull } from "./host-share.mjs";
// @ts-ignore plain .mjs module
import { hostOverloaded, isPinnedLocal, normalizerMode } from "./host-guard.mjs";
import { repoOf } from "./ledger.mjs";
// @ts-ignore plain .mjs module
import { classifyOsCapability, normalizeForLinux, translatePsEnvPrefix } from "./os-abstraction.mjs";
import { provenEntry, readProven, UNSAFE } from "./proven.mjs";
// @ts-ignore plain .mjs module
import { statePath } from "./state-dir.mjs";
import { coordinatesJobs, hereOnlyWhy, windowsOnlyWhy } from "./windows-only.ts";
import { statements } from "./hook-shell.ts";
export { coordinatesJobs, hereOnlyWhy, hostOverloaded, windowsOnlyWhy };

const SHELL_TOOLS = new Set(["Bash", "bash", "shell", "local_shell", "shell_command", "exec_command"]);

/** Cross-platform heavy commands that move without proof or history (matched after leading ENV=VAL words). */
export const HEAVY = [
  /^bun\s+test\b/,
  /^bun\s+run\s+(?:check|test|build|check-types)(?=[\s:]|$)/,
  /^bun\s+(?:\.\/)?(?:scripts|tools)\/check\.ts\b/,
  /^(?:(?:bun\s+x|bunx|npx|pnpm\s+exec|pnpm\s+dlx)\s+)?(?:vitest|jest)\b/,
  /^cargo\s+(?:\+\S+\s+)?(?:test|build|rustc|check|clippy|bench|nextest|b|c|t)\b/,
  /^go\s+(?:test|build|vet)\b/,
  /^(?:\.\/)?(?:gradlew|mvnw)\b/,
  /^(?:gradle|mvn)\b/,
  /^(?:(?:npx|bunx)\s+)?tsc\b/,
  /^(?:(?:npx|bunx)\s+)?vite\s+build\b/,
  /^(?:(?:bun\s+x|bunx|npx|pnpm\s+exec|pnpm\s+dlx)\s+)?vp\s+(?:test|build)\b/,
  /^npm\s+(?:test|t|run\s+(?:test|build|check))(?=[\s:]|$)/,
  /^pnpm\s+(?:(?:--filter|-F|--dir|-C)\s+\S+\s+)*(?:test|build|run\s+(?:test|build|check))(?=[\s:]|$)/,
  /^(?:python3?\s+-m\s+)?pytest\b/,
  /^node\s+--test\b/,
  /^cmake\s+--build\b/,
  /^(?:ninja|maturin|ffmpeg)\b/,
];

/**
 * A heavy tool asked about itself (version, help, its config) builds and tests nothing, so it stays: in one day 3
 * `bunx tsc --version` calls went to the pool, about 1 s of hop each for 0 CPU-s of work. Words after a lone `--`
 * belong to the program under test (`cargo test -- --help` still builds), so they don't count. Not `-v`/`-V` in
 * general: that is verbose for cargo, go and pytest, and `mvn -V` builds.
 */
const INFO_ONLY = /(?:^|\s)(?:--version|--help|-h)(?=\s|$)|^(?:(?:npx|bunx)\s+)?tsc\s+(?:-v|--showConfig|--init|--listFilesOnly)(?=\s|$)/;
export const infoOnly = (prog: string) => INFO_ONLY.test(prog.split(/\s--(?=\s|$)/)[0]);

/** Tools that act on this machine, its accounts or other machines: never moved, wherever they appear as a whole word.
 *  `portmap` reads private decompile corpora and notes that exist only on this PC (Dec 20: a spilled lookup failed on
 *  the VPS, another Linux server, a Boat VM and Colab in turn, ~60 s, for a 0.2 s local answer). `door` lands this
 *  checkout: it sends the change to its own runner, so moved it checks a copy with no runner and lands nothing (Dec 21). */
const HOST_ONLY = new Set(
  "powershell pwsh cmd csc winget taskkill nvidia-smi browse windows-mcp watch-run sync-harness repo-check git gh ssh scp rsync robocopy claude codex opencode agy docker podman explorer reg sc schtasks wrangler alchemy compute session-job git-bash-shim pc-probe start open portmap door".split(" "),
);
/** Host-only by shape: Windows scripts and binaries, PowerShell Verb-Noun cmdlets, Windows paths, deploys, watch and dev modes, a repo's Windows-bound scripts/check.mjs. */
const PWSH_CMDLET_RE = /(?:^|[\s;|&(])(?:Get|Set|New|Remove|Invoke|Stop|Start|Restart|Add|Clear|Copy|Move|Rename|Test|Out|Write|Read|Format|Measure|Where|ForEach|Select|ConvertFrom|ConvertTo|Export|Import|Resolve|Enable|Disable|Wait|Join|Split|Push|Pop|Show|Enter|Exit|Find|Install|Uninstall|Update|Save|Register|Unregister|Compare|Sort|Group|Tee)-[A-Z][A-Za-z0-9]+\b/;
const HOST_ONLY_RE = /\.(?:ps1|cmd|bat)\b|(?:^|[\s"'=])(?:[a-z]:[\\/]|\/[a-z]\/)|\bdeploy\b|--(?:watch|serve)\b|(?:^|\s)(?:-w|watch|dev|serve|preview)(?=\s|$)|scripts\/check\.mjs|--here\b|COMPUTE_HOOK_OFF|--target(?:=|\s+)\S+\.exe\b/i;

export const HEAVY_CPU_S = 4;
export const HEAVY_PROCS = 80;

type Line = { prefix: string; body: string; suffix: string; cds: string[] };

/** Split `[cd a && cd "b c" && ] [ENV=1] cmd [2>&1] [| tail -5]` into its parts; null for anything else. */
export function splitLine(command: string): Line | null {
  const s = command.trim();
  if (!s || s.length > 2000) return null;
  // One pass over the text outside quotes: collect top-level `&&` and `|` cuts and refuse every other piece of plumbing.
  let q: string | null = null;
  const cuts: { at: number; op: "&&" | "|" }[] = [];
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (q) {
      if (c === q) q = null;
      else if (q === '"') {
        // Inside double quotes: no expansion, and a backslash only as a literal (C:\Users), never escaping anything.
        if (c === "$" || c === "`") return null;
        if (c === "\\" && /["$`\\\n]/.test(s[i + 1] ?? "")) return null;
      }
      continue;
    }
    if (c === '"' || c === "'") q = c;
    else if ("`$\n\r;<()\\".includes(c)) return null;
    else if (c === ">") {
      if (s.slice(i - 1, i + 3) !== "2>&1" || !/\s/.test(s[i - 2] ?? "")) return null;
      i += 2; // past >&1
    } else if (c === "&") {
      if (s[i + 1] !== "&") return null;
      cuts.push({ at: i, op: "&&" });
      i++;
    } else if (c === "|") {
      if (s[i + 1] === "|") return null;
      cuts.push({ at: i, op: "|" });
    }
  }
  if (q) return null;
  // Segments: cd steps joined by &&, then the command, then | filters; no && after the first pipe.
  // segs[k] (k >= 1) follows cuts[k - 1].
  const segs: { text: string; op: string }[] = [];
  let from = 0;
  let op = "";
  for (const c of cuts) {
    segs.push({ text: s.slice(from, c.at), op });
    op = c.op;
    from = c.at + c.op.length;
  }
  segs.push({ text: s.slice(from), op });
  const firstPipe = segs.findIndex((g) => g.op === "|");
  const main = firstPipe < 0 ? segs.length - 1 : firstPipe - 1;
  if (main < 0) return null;
  const filter = (s: string) => FILTER_RE.test(s) || /^(?:select|Tee-Object)(?:\s|$)/i.test(s);
  if (firstPipe >= 0 && segs.slice(firstPipe).some((g) => g.op !== "|" || !filter(g.text.trim()))) return null;
  const cds: string[] = [];
  for (const g of segs.slice(0, main)) {
    const m = /^cd\s+(?:"([^"]+)"|'([^']+)'|(\S+))$/.exec(g.text.trim());
    if (!m) return null;
    cds.push(m[1] ?? m[2] ?? m[3]);
  }
  let body = segs[main].text.trim();
  const redirect = /\s+2>&1$/.exec(body);
  if (redirect) body = body.slice(0, redirect.index).trim();
  if (!body || body.includes("2>&1") || /^(?:cd|pushd|set|export)\b/.test(body)) return null;
  const prefix = main === 0 ? "" : `${s.slice(0, cuts[main - 1].at + 2)} `;
  const suffix = (redirect ? " 2>&1" : "") + (firstPipe < 0 ? "" : ` ${s.slice(cuts[firstPipe - 1].at)}`);
  return { prefix, body, suffix, cds };
}

/** The command after its ENV=VAL words: what HEAVY looks at. */
const program = (body: string) => body.replace(/^(?:[A-Za-z_]\w*=(?:"[^"]*"|'[^']*'|\S*)\s+)+/, "");

/** Why this command must stay on this PC, or null. */
export function hostOnly(body: string): string | null {
  if (HOST_ONLY_RE.test(body) || PWSH_CMDLET_RE.test(body)) return "host-only shape";
  const cap = classifyOsCapability(body);
  if (cap.scope === "windows-only") return cap.reason ?? "windows-only";
  for (const t of body.match(/"[^"]*"|'[^']*'|\S+/g) ?? []) {
    const w = t.replace(/^["']|["']$/g, "").toLowerCase();
    if (HOST_ONLY.has(w)) return w;
  }
  return null;
}

// ---- history: (repo, signature) -> summed CPU-s and process counts, kept incrementally ----

export const historyFile = () => process.env.COMPUTE_CMD_HISTORY || statePath("cmd-history.jsonl");
const cacheFile = (hist: string) => path.join(path.dirname(hist), "heavy-cache.json");
const TAIL_BYTES = 1 << 20;
/** n, cpuS and procs sum plain single-command runs; streak counts the latest runs in a row that were heavy, compound lines included. */
type Agg = Record<string, [n: number, cpuS: number, procs: number, streak: number]>;
const keyOf = (repo: string | null, sig: string) => `${String(repo ?? "").toLowerCase()}\u0000${sig}`;
// Bumped whenever what the cache sums changes, so an older heavy-cache.json is rebuilt instead of trusted.
const CACHE_V = 5;
/** Never heavy on their own: a history row that says so measured a compound line or a wrapper, not them. */
const LIGHT = new Set("cat cp mv ln ls mkdir touch rm sed awk grep rg find head tail echo printf sort wc diff jq source eval for while if test true false sleep tee xargs env time date pwd cd export set return exit builtin 4thwall".split(" "));
// Runs a command needs in this repo's history before its average moves it.
export const HEAVY_MIN_RUNS = 2;
/**
 * Heavy runs in a row that move a command whatever its average: one-off scripts and benchmarks run inside compound lines
 * (`cd x && node scan.mjs . | head -1`), which the averages never see. Replayed on 24 h of real PC calls
 * (2026-12-20/21): 2 in a row at >= 4 CPU-s or >= 150 processes would have moved 198 more heavy calls (97k of the PC's
 * ~710k processes) for 172 light calls moved; 1 in a row moved 421 for 579 light, a 4-CPU-s/80-process bar 206 for 190.
 */
export const HEAVY_STREAK = 2;
export const HEAVY_STREAK_PROCS = 150;
const leadWord = /^(?:cd|export|set|source|pushd|popd|\.|do|then|else|elif|fi|done|for|while|until|if|case|esac|builtin|[(){}[\]])(?:\s|$)/;
/** The one real command in a shell line (not a cd/export, a light tool or a host-only one), else null: whose cost the line is. */
function soleCommand(line: string): string | null {
  let found: string | null = null;
  for (const st of statements(line, "posix")) {
    if (st.opaque) return null;
    const end = Math.min(st.end, st.redirect < 0 ? st.end : st.redirect, st.pipes[0] ?? st.end);
    const body = leaf(line.slice(st.start, end).trim());
    if (!body || leadWord.test(body) || hostOnly(body) || LIGHT.has(program(body).split(/\s/)[0])) continue;
    if (found) return null;
    found = body;
  }
  return found;
}

/** Only plain single commands count: a compound row's cost belongs to the whole line, not its first word. */
function foldRows(text: string, agg: Agg) {
  for (const line of text.split("\n")) {
    if (!line.startsWith("{")) continue;
    try {
      const r = JSON.parse(line);
      if (typeof r.cmd !== "string") continue;
      if (r.src === "compute-guard" && !(r.event === "os-clamp" && r.place === "pc" &&
          Number.isFinite(r.userS) && Number.isFinite(r.kernelS))) continue;
      const shell = core(r.cmd); // core drops the shell wrapper's `cd x; export MSYS_NO_PATHCONV=1;`
      const cpuS = Number(r.userS ?? 0) + Number(r.kernelS ?? 0);
      const procs = Number(r.procs ?? 0);
      const sole = soleCommand(shell);
      const soleSig = sole ? signature(sole) : "";
      if (soleSig && !/<inline>|<stdin-script>/.test(soleSig)) {
        const a = (agg[keyOf(r.repo, soleSig)] ??= [0, 0, 0, 0]);
        a[3] = cpuS >= HEAVY_CPU_S || procs >= HEAVY_STREAK_PROCS ? (a[3] ?? 0) + 1 : 0;
      }
      const one = splitLine(shell);
      if (!one || one.cds.length || hostOnly(one.body) || LIGHT.has(program(one.body).split(/\s/)[0])) continue;
      const sig = signature(one.body);
      if (!sig) continue;
      const a = (agg[keyOf(r.repo, sig)] ??= [0, 0, 0, 0]);
      a[0]++;
      a[1] += cpuS;
      a[2] += procs;
    } catch {}
  }
}

/** Sums per (repo, signature) from the history file, reading only the bytes appended since the last call. */
export function historyAgg(file = historyFile()): Agg {
  let size: number;
  try {
    size = statSync(file).size;
  } catch {
    return {};
  }
  const cf = cacheFile(file);
  let cache: { v: number; offset: number; agg: Agg } = { v: CACHE_V, offset: 0, agg: {} };
  try {
    const c = JSON.parse(readFileSync(cf, "utf8"));
    if (c?.v === CACHE_V && c.agg) cache = c;
  } catch {}
  if (cache.offset === size) return cache.agg;
  let start = cache.offset;
  const fresh = !(start > 0 && start < size); // first call, or the file was cut: rebuild from its last megabyte
  if (fresh) {
    start = Math.max(0, size - TAIL_BYTES);
    cache.agg = {};
  }
  const fd = openSync(file, "r");
  try {
    const buf = Buffer.alloc(size - start);
    readSync(fd, buf, 0, buf.length, start);
    const begin = fresh && start > 0 ? buf.indexOf(10) + 1 : 0; // a tail read starts mid-row: skip to the next one
    const end = Math.max(begin, buf.lastIndexOf(10) + 1); // a half-written last row waits for the next call
    if (end > begin) foldRows(buf.toString("utf8", begin, end), cache.agg);
    cache.offset = start + end;
  } finally {
    closeSync(fd);
  }
  try {
    mkdirSync(path.dirname(cf), { recursive: true });
    const tmp = `${cf}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(cache));
    renameSync(tmp, cf);
  } catch {}
  return cache.agg;
}

/** "averaged 12.3 CPU-s, 40 processes over 4 runs" (or "its last 2 runs here were heavy") when this command was heavy in this repo before, else null. */
export function heavyByHistory(agg: Agg, repo: string | null, body: string): string | null {
  const sig = signature(body);
  const a = sig ? agg[keyOf(repo, sig)] : null;
  if (!a) return null;
  if (a[0] >= HEAVY_MIN_RUNS) {
    const cpu = a[1] / a[0];
    const procs = a[2] / a[0];
    if (cpu >= HEAVY_CPU_S || procs >= HEAVY_PROCS) return `averaged ${cpu.toFixed(1)} CPU-s, ${Math.round(procs)} processes over ${a[0]} runs`;
  }
  return (a[3] ?? 0) >= HEAVY_STREAK ? `its last ${a[3]} runs here were heavy (>= ${HEAVY_CPU_S} CPU-s or >= ${HEAVY_STREAK_PROCS} processes each)` : null;
}

// ---- the rewrite ----

/** Git Bash `/c/Users/x` and `~` resolved against the shell's cwd. */
const resolveDir = (cwd: string, d: string) => {
  if (d === "~" || d.startsWith("~/")) return path.join(os.homedir(), d.slice(1));
  const m = /^\/([a-z])(\/.*)?$/i.exec(d);
  if (m && process.platform === "win32") return `${m[1].toUpperCase()}:${m[2] ?? "/"}`;
  return path.resolve(cwd, d);
};

const sq = (s: string) => `'${s.split("'").join(`'\\''`)}'`;
/**
 * Codex on Windows runs the line through pwsh, which reaches compute.cmd by legacy argument passing: a `"` inside the
 * quoted body splits it into several arguments and cmd.exe expands `%VAR%`, so such bodies stay put. `''` means a
 * quote to pwsh but nothing to the bash that runs the job, so it stays put too. Anything else quotes as `'..''..'`.
 */
const psq = (s: string) => /["%]/.test(s)
  ? `'@compute-shell:${Buffer.from(s).toString("base64url")}'`
  : `'${s.replaceAll("'", "''")}'`;
export type { Quote };

type Seams = { proven?: ReturnType<typeof readProven>; agg?: Agg; watchRunSsh?: boolean; platform?: string; normalizerMode?: "off" | "log-only" | "active"; hostLoad?: { cpuPct?: number | null; ramUsedPct?: number | null; at?: number } | false | null };

/** Why this command would move, ignoring where it may run. Cheapest checks first; history is read only when nothing else decided. */
function heavyWhy(body: string, repo: string, seams: Seams): string | null {
  const prog = program(body);
  if (HEAVY.some((r) => r.test(prog))) return infoOnly(prog) ? null : "known heavy build/test";
  if (UNSAFE.test(body)) return null;
  const sig = signature(body);
  if (sig && provenEntry(seams.proven ?? readProven(), repo, sig)) return "proven remote";
  // Only heavy work moves; a busy PC is no reason to move anything else. The old "fluid spillover" sent any command off a
  // PC over 70% CPU (Jon's game keeps it there), so `stat` printed a synced copy's mtimes and `ps` a Linux process table
  // (Dec 21). Unknown work that is heavy moves once its history in this repo says so (heavyByHistory).
  // One-liners (`bun -e '...'`, `python - <<EOF`) share one signature whatever they do, so their history says nothing.
  if (!sig || /<inline>|<stdin-script>/.test(sig)) return null;
  return heavyByHistory(seams.agg ?? historyAgg(), repo, body);
}

/**
 * Why this command should move, or null. `dir` is where it runs: from a Windows PC, a command the repo marks
 * Windows-only (windows-only.ts: a `test-os` crate, a host-marked script, a reader of ShooterGame.pdb) never moves, since
 * every pool box is Linux and a run there skips or changes what the command checks.
 */
export function whyMove(body: string, repo: string, seams: Seams = {}, dir?: string): string | null {
  if (dir && coordinatesJobs(body, dir)) return null;
  // The one host-only list decides for every caller, not only rewrite(): a harness router may ask whyMove directly, and
  // the fluid spillover then moved `portmap status` off a busy PC though HOST_ONLY names it.
  if (hostOnly(body)) return null;
  // A script that changes this machine (`// compute: here`: a git-hook installer writing the global git config) is never
  // moved, busy PC or not: on a job box it changes a machine that is thrown away and leaves this one as it was.
  if (dir && hereOnlyWhy(body, dir)) return null;
  const plat = seams.platform ?? process.platform;
  if (plat === "win32" && classifyOsCapability(body).scope === "linux-only") return "Linux-only command";
  const why = heavyWhy(body, repo, seams);
  if (!why || !dir || plat !== "win32") return why;
  return windowsOnlyWhy(body, dir) ? null : why;
}

const leaf = (cmd: string) => cmd.replace(/^(?:(?:time(?:\s+-p)?|timeout\s+\d+(?:\.\d+)?[smhd]?|exec-sift\s+(?:--tail\s+\d+\s+)?--)\s+)*/, "");

export function portableHeavy(cmd: string, cwd: string, platform = process.platform): boolean {
  const body = normalizeForLinux(leaf(cmd), { cwd, repoRoot: repoOf(cwd) }).cmd;
  const prog = program(body);
  return !hostOnly(body) && !infoOnly(prog) && HEAVY.some((r) => r.test(prog)) &&
    !coordinatesJobs(body, cwd) && !hereOnlyWhy(body, cwd) && (platform !== "win32" || !windowsOnlyWhy(body, cwd));
}

/**
 * A heavy build or test (the HEAVY list, or a history of heavy runs in this repo): on the owner's PC it waits for a PC
 * slot and runs inside the Job Object ceiling, however it got there (--here, or pinned by its repo's marks).
 */
export function heavyHere(cmd: string, cwd: string, agg?: Agg): boolean {
  const body = leaf(cmd.trim()).replace(/^(?:env|nice(?:\s+-n\s*-?\d+)?)\s+/, "");
  const prog = program(body);
  if (infoOnly(prog)) return false;
  if (HEAVY.some((r) => r.test(prog))) return true;
  const repo = repoOf(cwd);
  return Boolean(repo && heavyByHistory(agg ?? historyAgg(), repo, body));
}

/** Interpolate simple double-quoted variables where the caller's shell can preserve one argv word. */
function quoteBody(body: string, dialect: Quote): string | null {
  const words = body.match(/(?:'[^']*'|"(?:\\.|[^"\\])*"|\\.|[^\s'"\\])+/g) ?? [];
  const expansions: Array<{ word: string; at: number }> = [];
  let from = 0;
  for (const word of words) {
    const at = body.indexOf(word, from);
    from = at + word.length;
    const active = word.replace(/'[^']*'|\\./g, "");
    if (!/[$`]/.test(active)) continue;
    if (dialect !== "posix" || !/^"(?:[^"$`\\]|\$\{[A-Za-z_]\w*\}|\$[A-Za-z_]\w*)+"$/.test(word)) return null;
    expansions.push({ word, at });
  }
  if (dialect === "pwsh") {
    const bashBody = body.replace(/'(?:[^']|'')*'/g, (word) => sq(word.slice(1, -1).replaceAll("''", "'")));
    return psq(bashBody);
  }
  let quoted = "", cursor = 0;
  for (const { word, at } of expansions) {
    quoted += sq(body.slice(cursor, at)) + `"$(printf '%q' ${word})"`;
    cursor = at + word.length;
  }
  return quoted + sq(body.slice(cursor));
}

function moveStatement(body: string, cwd: string, seams: Seams, quote: Quote, bindings: string): string | null {
  if (!body || /^(?:cd|set-location|compute|pushd|popd|set|export)\b/i.test(body) || isPinnedLocal(body)) return null;
  const command = leaf(body);
  const wrapper = body.slice(0, body.length - command.length);
  if (quote === "posix" && command.startsWith("(") && command.endsWith(")")) {
    const nested = rewrite(command.slice(1, -1), cwd, seams, quote);
    return nested ? `${wrapper}(${nested})` : null;
  }
  const repo = repoOf(cwd);
  if (!repo) return null;
  const mode = seams.normalizerMode ?? normalizerMode();
  const normalized = mode === "active"
    ? normalizeForLinux(bindings + command, { cwd, repoRoot: repo, homeDir: os.homedir() }).cmd
    : command;
  if (hostOnly(normalized)) return null;
  if (whyMove(normalized, repo, seams, cwd)) {
    const arg = quoteBody(normalized, quote);
    return arg == null ? null : `${wrapper}compute -- ${arg}`;
  }
  // Heavy work its repo pins to this PC (Windows-only, or `compute: here`) used to run raw: no slot, no ceiling, beside
  // every other agent's (2026-12-21 02:15: one Windows-only crate's `cargo build` took 9 of 24 cores while the PC sat at 99%
  // and the remote boxes idled). It goes through `compute --here` instead: it queues for a PC slot and runs inside the
  // Job Object ceiling, on this PC as before.
  if ((seams.platform ?? process.platform) === "win32" && heavyHere(command, cwd, seams.agg) &&
      (windowsOnlyWhy(command, cwd) || hereOnlyWhy(command, cwd))) {
    const arg = quoteBody(command, quote);
    return arg == null ? null : `${wrapper}compute --here -- ${arg}`;
  }
  return null;
}

/** The rewritten command, or null to leave it alone. */
export function rewrite(command: string, cwd: string, seams: Seams = {}, quote: Quote = "posix"): string | null {
  if (command.length > 32_768) return null;
  const active = (seams.normalizerMode ?? normalizerMode()) === "active";
  const input = active && quote === "posix" ? translatePsEnvPrefix(command).cmd : command;
  let dir = cwd || process.cwd(), cursor = 0, output = "", bindings = "", previous = "";
  for (const s of statements(input, quote)) {
    const end = Math.min(s.end, s.redirect < 0 ? s.end : s.redirect, s.pipes[0] ?? s.end);
    const raw = input.slice(s.start, end);
    const body = raw.trim();
    const cd = /^(?:cd|Set-Location)\s+(?:--\s+)?(?:"([^"$`]+)"|'([^']+)'|([^\s$`]+))$/i.exec(body);
    if (cd && !s.opaque && end === s.end && s.next !== "||" && previous !== "||") {
      dir = resolveDir(dir, cd[1] ?? cd[2] ?? cd[3]);
    }
    const binding = /^\$env:\w+=['"]?[\w.,:/+-]*['"]?$/i.test(body);
    if (quote === "pwsh" && active && binding) bindings += body + "; ";
    const filters = s.pipes.every((at, i) => {
      const p = input.slice(at + 1, s.pipes[i + 1] ?? s.end).trim();
      return FILTER_RE.test(p) || /^(?:tee|select|Tee-Object)(?:\s|$)/i.test(p);
    });
    if (!s.opaque && s.next !== "&" && filters && !cd && !binding && !/^[\w]+=(?![^\s]*\s+\S)/.test(body)) {
      const moved = moveStatement(body, dir, seams, quote, bindings);
      if (moved) {
        const at = s.start + raw.indexOf(body);
        output += input.slice(cursor, at) + moved;
        cursor = at + body.length;
      }
    }
    previous = s.next;
  }
  return cursor ? output + input.slice(cursor) : null;
}

/**
 * The hook's stdout for one PreToolUse event, or "" to pass it through. Codex 0.174 sends tool_name "Bash" with
 * tool_input.command for its shell tool, applies updatedInput only with permissionDecision "allow", and on Windows runs
 * the command through pwsh (captured from a real `codex exec` turn, 2026-12-08).
 */
export function hookOutput(
  event: any,
  { codex = false, platform = process.platform, env = process.env, ...seams }: { codex?: boolean; platform?: string; env?: Record<string, string | undefined> } & Seams = {},
): string {
  if (!SHELL_TOOLS.has(event?.tool_name)) return "";
  const input = event.tool_input ?? {};
  const key = typeof input.command === "string" ? "command" : typeof input.cmd === "string" ? "cmd" : null;
  if (!key) return "";
  const quote: Quote = codex && platform === "win32" ? "pwsh" : "posix";
  // Route first, then guard what will run: a guard that reshapes a heavy line (`x | tail` -> `watch-run show -- x`) used to
  // run first and hide the heavy command from routing, so `bun test ... | tail` stayed on the owner's PC.
  const routed = env.COMPUTE_JOB_ID || env.COMPUTE_HOOK_OFF ? null : rewrite(input[key], event.cwd, { ...seams, platform }, quote);
  const line = routed ?? input[key];
  const guarded = env.COMMAND_GUARDS_OFF ? null : (guardCommand(line, { quote, platform, watchRunSsh: seams.watchRunSsh })?.command ?? null);
  const out = guarded ?? routed;
  if (!out) return "";
  const hso: Record<string, unknown> = { hookEventName: "PreToolUse", updatedInput: { ...input, [key]: out } };
  if (codex) hso.permissionDecision = "allow";
  return JSON.stringify({ hookSpecificOutput: hso });
}

/**
 * On a Linux game host (the VPS): why heavy agent commands should go through `compute --` now, else null. Its game host
 * share is full (host-share.mjs), so placement will send them to Boat/GCP/Colab instead of adding idle-slice work the
 * box has no room for. Read from compute-daemon's host-share.json (no sampling here, well under a millisecond); a stale or
 * missing file is null and the command runs as written. Compute's harness hook asks this on Linux, where it otherwise
 * routes nothing (cloud-route.ts computeDecider hostFull).
 */
export function hostShareFull(file: string = statePath(HOST_SHARE_STATE), now = Date.now()): string | null {
  return readHostShareFull(file, now);
}

if (import.meta.main) {
  try {
    const out = hookOutput(JSON.parse(await Bun.stdin.text()), { codex: process.argv.includes("--codex") });
    if (out) process.stdout.write(out);
  } catch {} // fail open: no output means the command runs as written
  process.exit(0);
}
