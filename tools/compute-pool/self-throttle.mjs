// self-throttle — fails when a repo script, hook or tool lowers process priority or caps CPU on its own, outside compute.
//
//   node tools/compute-pool/self-throttle.mjs [--root <dir>]... [--json] [--all]
//   exit 0: none found; 1: sites found (listed); 3: NOT RUN (no root could be searched)
//   --all also prints the sites the exceptions file lets through, with their reasons (the inventory)
//
// One system decides where and when work runs: compute. Heavy work is remote by default; on Jon's PC one admission rule
// (pc-budget.mjs: a ~70% whole-PC target, the game first) decides whether a job starts, and whatever runs runs at Normal
// priority with no CPU cap. T3 and chats are never throttled on the PC. (Linux hosts have one kernel ceiling, 2026-12-24:
// tokens-and-context `4thwall sync` holds user.slice at 80% of the cores.) 2026-12-21 (asks 11, 39, 40): tools had each invented
// their own: `start /low` on gates (whose tests then failed asserting Normal priority and were rerun), per-command Job
// Object caps in the bash shim, thread caps, a 35% pool-job cap and a 40% cap on agent work beside T3.
//
// Searched: every git repo under the roots (tracked files, `git grep`), each origin once however many checkouts it has,
// and the agent tools and hooks under ~/.claude (not in any repo). Passes: compute's own mechanism (ALLOWED, each with
// why), lines marked `self-throttle: ok (<reason>)`, prose, comments, declarations, regexes that look for these, code that
// only reads a cgroup limit, tests, and translation tables. A repo this worker may not change (parked by Jon, upstream
// with no fork) is listed in self-throttle-exceptions.json with its reason and owner; --all prints those sites too.
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

/** What lowers priority or caps CPU. Each is a regex over one line. */
export const PATTERNS = [
  ["start /low", /\bstart\b[^\n]*\s\/(?:low|belownormal)\b/i],
  ["below-normal/idle priority class", /\b(?:BELOW_NORMAL(?:_PRIORITY_CLASS)?|IDLE_PRIORITY_CLASS|PROCESS_MODE_BACKGROUND_BEGIN|BelowNormal|ProcessPriorityClass\]::Idle)\b|\b0x0*4000\b[^\n]*creation_flags|creation_flags\([^\n]*\b0x0*4000\b/],
  ["PriorityClass set", /\.PriorityClass\s*=|SetPriorityClass\s*\(|os\.setPriority\s*\(|priorityClass\s*:\s*["'](?:low|belownormal|idle)/i],
  ["nice/ionice/renice", /(?:^|[\s;&|("'`])(?:nice\s+-n\s*\d+|nice\s+-\d+|ionice\s+-c|renice\s+[-+]?\d)/],
  ["Job Object CPU cap", /JOB_OBJECT_CPU_RATE_CONTROL_(?:HARD_CAP|ENABLE)|JobObjectCpuRateControlInformation/],
  ["own CPU cap env", /\bCOMPUTE_WIN_CPU_CAP_PCT\b|\bworkCpuPct\b/],
  // A systemd unit, scope or slice given a CPU quota or a low/idle weight (an empty "CPUQuota=" resets one: not a cap).
  ["systemd CPU cap", /\bCPUQuota=(?:\d|\$\{|["'] ?\+)|\bCPUWeight=(?:idle\b|\d|\$\{|["'] ?\+)|\bsystemd-run\b[^\n]*\s-p\s*["']?CPU(?:Quota|Weight)=\S/],
  ["cgroup cpu.max write", /(?:>\s*["']?[^\s"']*cpu\.max\b|write\w*\([^\n]*cpu\.max["'`][^\n]*["'`]\d+ \d+)/],
];

/**
 * Files of compute's own mechanism (the one system), relative to the compute repo, and why each may name a priority or a
 * cap. None of them is passed a CPU cap or a lower priority by any caller on Jon's PC (host-guard.mjs winJobLimits).
 */
export const ALLOWED = [
  [/^tools\/compute-supervise-blood\//, "the Job Object container (kill-on-close, RAM ceiling); it can apply a cap only when a caller passes one, and none does"],
  [/^tools\/trash-reaper-blood\//, "the delete reaper runs in Windows background mode on purpose, so a big delete never stalls the PC"],
  [/^tools\/pc-sandbox\//, "the contained side T3 server's sandbox, not the live T3"],
  [/^tools\/compute-pool\/(?:vps-guard|door)\./, "Linux runner and game-host slices; being replaced by shared runner seats (door leftovers item 9)"],
  [/^tools\/compute-pool\/self-throttle(?:-exceptions)?\./, "this check and its exceptions list"],
  [/^tools\/compute-pool\/host-share\./, "the game host's share: every other login is idle-weight beside Jon's live game servers, on purpose (like vps-guard's game-host slice)"],
  [/^tools\/compute\/(?:sandbox-bench|smoothness-bench|smooth)\./, "benches that measure what a priority class does to the desktop"],
  [/^compute-fleet\/worker-agent\//, "a donor's machine (Compute Give): the donor sets the share they give, it is their PC; the owner's dedicated boxes get no quota (linuxCpuQuotaFor)"],
  [/^apps\/compute-give\//, "a donor's machine (Compute Give): the donor sets the share they give, it is their PC"],
];

/** Prose (docs, notes, changelogs) describes priorities; only code and config set them. */
export const PROSE = /\.(?:md|markdown|txt|rst|adoc|tsv|csv)$|(?:^|\/)(?:docs?|notes|research|benchmarks)\/|(?:^|\/)(?:lang|locales?|i18n|lang_review)\/[^/]+\.json$/i;

/** Tests assert what code does (often that it sets no priority); the door runs them on a runner, not on Jon's PC. */
export const TEST = /(?:^|\/)(?:tests?|__tests__)\/|\.(?:test|spec|tear)\.[cm]?[jt]sx?$|(?:^|\/)test_[^/]+\.py$|(?:^|\/)tests\.rs$/i;

/** A line that is only a comment talks about priority; it does not set one. */
export const COMMENT = /^\s*(?:\/\/|#|\*|\/\*|--|rem\b|::)/i;

/** A constant's declaration (enum tables, FFI headers) names a value; it does not set one. */
export const DECLARATION = /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:const|static)\s+(?:readonly\s+)?(?:int|uint|u32|i32|i64|u64|DWORD\s+)?\s*[A-Za-z_][\w]*\s*(?::\s*\w+)?\s*=\s*(?:0x[0-9a-f_]+|[\d_]+)\s*;|^\s*E\t/i;

/** A line holding a regex that looks for these (a checker), or a quoted example a user types into a settings field. */
export const LOOKS_FOR = /\/(?:[^/\n]*\\b[^/\n]*)\/[gimsuy]*|\bre:\s*\/|"For example [^"]*"/;

/** The compute repo's own mechanism file `rel`, with why, or null. */
export const allowedWhy = (rel) => ALLOWED.find(([re]) => re.test(rel))?.[1] ?? null;

export const isAllowed = (repoName, rel, line, isCompute = repoName === "compute") =>
  /self-throttle: ok \(/.test(line) ||
  PROSE.test(rel) ||
  TEST.test(rel) ||
  COMMENT.test(line) ||
  DECLARATION.test(line) ||
  LOOKS_FOR.test(line) ||
  (isCompute && allowedWhy(rel) != null);

/** Sites in lines [{rel, line, text}] of one source. */
export function scanLines(repoName, rows, isCompute = repoName === "compute") {
  const sites = [];
  for (const r of rows) {
    for (const [what, re] of PATTERNS) {
      if (re.test(r.text) && !isAllowed(repoName, r.rel, r.text, isCompute)) {
        sites.push({ repo: repoName, file: r.rel, line: r.line, what, text: r.text.trim().slice(0, 160) });
        break; // one site per line
      }
    }
  }
  return sites;
}

/** Repos this check may not get fixed (parked by Jon, upstream with no fork), each with why and who owns the fix. */
export const EXCEPTIONS_FILE = path.join(path.dirname(fileURLToPath(import.meta.url)), "self-throttle-exceptions.json");
export function readExceptions(file = EXCEPTIONS_FILE) {
  try {
    return JSON.parse(readFileSync(file, "utf8")).repos ?? [];
  } catch {
    return [];
  }
}

const originOf = (repo) => {
  try {
    return execFileSync("git", ["-C", repo, "remote", "get-url", "origin"], { encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return null;
  }
};
const firstCommit = (repo) => {
  try {
    return execFileSync("git", ["-C", repo, "rev-list", "--max-parents=0", "HEAD"], { encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "ignore"] }).trim().split(/\s+/).sort()[0] || null;
  } catch {
    return null;
  }
};
/** "owner/name" of a GitHub-style origin URL, lowercase, else null. */
export const repoKey = (url) => {
  const m = /[/:]([^/:]+)\/([^/]+?)(?:\.git)?\/?$/.exec(String(url ?? ""));
  return m ? `${m[1]}/${m[2]}`.toLowerCase() : null;
};

function gitRows(repo) {
  const union = PATTERNS.map(([, re]) => re.source.replace(/\(\?:/g, "(")).join("|");
  let out = "";
  try {
    out = execFileSync("git", ["-C", repo, "grep", "-n", "-I", "-P", "-i", union], { encoding: "utf8", maxBuffer: 64 << 20, windowsHide: true, timeout: 120_000 });
  } catch (e) {
    if (e.status === 1) return []; // no match
    throw e;
  }
  // CRLF files (most .cmd/.ps1/.cs here) keep a \r that `.` will not match: split on it too, or they are never checked.
  return out.split(/\r?\n/).filter(Boolean).map((l) => {
    const m = /^([^:]+):(\d+):([\s\S]*)$/.exec(l);
    return m && { rel: m[1], line: Number(m[2]), text: m[3] };
  }).filter(Boolean);
}

function looseRows(dir) {
  const rows = [];
  const walk = (d) => {
    for (const n of readdirSync(d)) {
      const p = path.join(d, n);
      const st = statSync(p);
      if (st.isDirectory()) walk(p);
      else if (/\.(?:cs|ps1|cmd|bat|sh|mjs|js|ts|json)$/i.test(n) && st.size < 2 << 20 && !/\.(?:old|pre-[\w-]+)$/.test(n)) {
        readFileSync(p, "utf8").split(/\r?\n/).forEach((text, i) => rows.push({ rel: path.relative(dir, p).replace(/\\/g, "/"), line: i + 1, text }));
      }
    }
  };
  if (existsSync(dir)) walk(dir);
  return rows;
}

/**
 * Repos directly under each root (a dir with .git), one checkout per origin (the one named after the repo, else the
 * first), plus loose agent tool dirs. Returns { searched, sites, excused }: excused sites are in a repo the exceptions
 * file names.
 */
export function scanAll(roots, looseDirs, { exceptions = readExceptions() } = {}) {
  const byOrigin = new Map();
  const all = [];
  for (const root of roots) {
    const repos = existsSync(path.join(root, ".git")) ? [root] : existsSync(root) ? readdirSync(root).map((n) => path.join(root, n)).filter((p) => existsSync(path.join(p, ".git"))) : [];
    for (const repo of repos) all.push({ repo, origin: repoKey(originOf(repo)), first: firstCommit(repo) });
  }
  // A checkout with no origin (a local clone) is the repo whose history starts at the same commit.
  const byFirst = new Map(all.filter((r) => r.origin && r.first).map((r) => [r.first, r.origin]));
  for (const { repo, origin, first } of all) {
    {
      const key = origin ?? (first && byFirst.get(first)) ?? `path:${repo}`;
      const name = key.startsWith("path:") ? path.basename(repo) : key.split("/")[1];
      const had = byOrigin.get(key);
      if (!had || (path.basename(had.repo).toLowerCase() !== name && path.basename(repo).toLowerCase() === name)) byOrigin.set(key, { repo, key, name });
    }
  }
  const sites = [];
  const excused = [];
  let searched = 0;
  for (const { repo, key, name } of byOrigin.values()) {
    searched++;
    const isCompute = key === "noisemaker111/compute";
    const found = scanLines(path.basename(repo), gitRows(repo), isCompute);
    const ex = exceptions.find((e) => String(e.repo).toLowerCase() === key || String(e.repo).toLowerCase() === name);
    if (ex) excused.push(...found.map((s) => ({ ...s, reason: ex.reason, owner: ex.owner })));
    else sites.push(...found);
  }
  for (const d of looseDirs) {
    if (!existsSync(d)) continue;
    searched++;
    sites.push(...scanLines(`~/.claude/${path.basename(d)}`, looseRows(d)));
  }
  return { searched, sites, excused };
}

/**
 * Scheduled tasks on this Windows PC that launch below normal. Task Scheduler gives a task priority 7 unless it says
 * otherwise, and 7-10 start the process BelowNormal or lower (4-6 are Normal), so every service registered with the
 * default quietly throttled itself: 2026-12-21, 15 of the agent stack's tasks (T3's hub and guard, Ember, the
 * tunnel, compute's console guard). Vendor tasks (an action under Program Files) and Jon's game tooling are not ours.
 * tasks: [{name, path, priority, execute}] (windowsTasks reads them).
 */
export function taskSites(tasks) {
  return tasks
    .filter((t) => !/^\\(?:Microsoft|SoftLanding)\\/i.test(t.path ?? "\\") && t.priority >= 7)
    .filter((t) => !/\\Program Files( \(x86\))?\\/i.test(t.execute ?? "") && !/^ROBRUN/i.test(t.name))
    .map((t) => ({ repo: "scheduled task", file: `${t.path ?? "\\"}${t.name}`, line: 0, what: `Task Scheduler priority ${t.priority} (starts BelowNormal; 4 is Normal)`, text: String(t.execute ?? "").slice(0, 160) }));
}

/** This PC's scheduled tasks with their priority and first action (one PowerShell call). */
export function windowsTasks() {
  const ps = `Get-ScheduledTask | % { [pscustomobject]@{ name=$_.TaskName; path=$_.TaskPath; priority=$_.Settings.Priority; execute=(@($_.Actions)[0].Execute + ' ' + @($_.Actions)[0].Arguments) } } | ConvertTo-Json -Compress`;
  const out = execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", ps], { encoding: "utf8", windowsHide: true, timeout: 60_000, maxBuffer: 16 << 20 });
  return out.trim() ? [].concat(JSON.parse(out)) : [];
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const roots = [];
  for (let i = 2; i < process.argv.length; i++) if (process.argv[i] === "--root") roots.push(process.argv[++i]);
  const home = os.homedir();
  const loose = roots.length ? [] : [path.join(home, ".claude", "tools"), path.join(home, ".claude", "hooks")];
  const r = scanAll(roots.length ? roots : [path.join(home, "Projects")], loose);
  if (!roots.length && process.platform === "win32") {
    try {
      r.sites.push(...taskSites(windowsTasks()));
      r.searched++;
    } catch (e) {
      console.log(`self-throttle: scheduled tasks NOT READ (${String(e.message).split("\n")[0]}); repos only`);
    }
  }
  if (!r.searched) {
    console.log("self-throttle: NOT RUN (no repo or tool dir found under the roots)");
    process.exit(3);
  }
  if (process.argv.includes("--json")) console.log(JSON.stringify(r));
  else {
    for (const s of r.sites) console.log(`${s.repo}/${s.file}:${s.line}  ${s.what}: ${s.text}`);
    if (process.argv.includes("--all")) for (const s of r.excused) console.log(`EXCUSED ${s.repo}/${s.file}:${s.line}  ${s.what}: ${s.text}  [${s.reason}; owner: ${s.owner}]`);
    const exNote = r.excused.length ? `; ${r.excused.length} more in ${new Set(r.excused.map((s) => s.repo)).size} excused repo(s), --all lists them` : "";
    console.log(r.sites.length ? `self-throttle: ${r.sites.length} site(s) set priority or a CPU cap outside compute (${r.searched} sources searched${exNote})` : `self-throttle: none outside compute (${r.searched} sources searched${exNote})`);
  }
  process.exitCode = r.sites.length ? 1 : 0;
}
