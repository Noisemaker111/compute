// self-throttle — fails when a repo script, hook or tool lowers process priority or caps CPU on its own, outside compute.
//
//   node tools/compute-pool/self-throttle.mjs [--root <dir>]... [--json]
//   exit 0: none found; 1: sites found (listed); 3: NOT RUN (no root could be searched)
//
// One system decides how work shares Jon's PC: compute (heavy work remote by default, one queue and one whole-PC target,
// work at NORMAL priority, T3 and chats never throttled). 2026-12-21: tools had each invented their own: `start /low` on
// gates (whose tests then failed asserting Normal priority and were rerun), per-command Job Object caps in the bash shim,
// thread caps, and a 40% cap that held T3 itself. Searched: every git repo under the roots (tracked files, `git grep`)
// and the agent tools and hooks under ~/.claude (not in any repo). Allowed: compute's own enforcement (ALLOWED below) and
// lines marked `self-throttle: ok (<reason>)`, e.g. a test that checks a cap, or code that clears one.
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

/** What lowers priority or caps CPU. Each is a regex over one line. */
export const PATTERNS = [
  ["start /low", /\bstart\b[^\n]*\s\/(?:low|belownormal)\b/i],
  ["below-normal/idle priority class", /\b(?:BELOW_NORMAL(?:_PRIORITY_CLASS)?|IDLE_PRIORITY_CLASS|PROCESS_MODE_BACKGROUND_BEGIN|BelowNormal|ProcessPriorityClass\]::Idle)\b/],
  ["PriorityClass set", /\.PriorityClass\s*=|SetPriorityClass\s*\(|os\.setPriority\s*\(|priorityClass\s*:\s*["'](?:low|belownormal|idle)/i],
  ["nice/ionice/renice", /(?:^|[\s;&|("'`])(?:nice\s+-n\s*\d+|nice\s+-\d+|ionice\s+-c|renice\s+[-+]?\d)/],
  ["Job Object CPU cap", /JOB_OBJECT_CPU_RATE_CONTROL_(?:HARD_CAP|ENABLE)|JobObjectCpuRateControlInformation/],
  ["own CPU cap env", /\bCOMPUTE_WIN_CPU_CAP_PCT\b|[\/"']cpu\.max\b/],
];

/** Files of compute's own enforcement (the one system), relative to the compute repo. */
export const ALLOWED = [
  /^tools\/compute-supervise\//, // Job Objects for compute run, the guard and the work cap
  /^tools\/pc-sandbox\//, // the contained side T3 server
  /^tools\/compute-pool\/(?:host-guard|vps-guard|supervise|door|self-throttle)\./, // host guard, the game host's guard, build door, this check
  /^tools\/compute-pool\/[\w-]+\.test\.(?:mjs|ts)$/, // tests that assert caps and priorities
  /^tools\/compute\/(?:sandbox-bench|smoothness-bench|smooth)\./, // benches that measure priority effects
  /^compute-fleet\/worker-agent\//, // the fleet worker's own job supervisor
];

/** Prose (docs, notes, changelogs) describes priorities; only code and config set them. */
export const PROSE = /\.(?:md|markdown|txt|rst|adoc)$|(?:^|\/)(?:docs?|notes|research|benchmarks)\//i;

/** A line that is only a comment talks about priority; it does not set one. */
export const COMMENT = /^\s*(?:\/\/|#|\*|\/\*|--|rem\b|::)/i;

export const isAllowed = (repoName, rel, line, isCompute = repoName === "compute") =>
  /self-throttle: ok \(/.test(line) || PROSE.test(rel) || COMMENT.test(line) || (isCompute && ALLOWED.some((re) => re.test(rel)));

/** Sites in lines [{file, line, text}] of one source. */
export function scanLines(repoName, rows, isCompute = repoName === "compute") {
  const sites = [];
  for (const r of rows) {
    for (const [what, re] of PATTERNS) {
      if (re.test(r.text) && !isAllowed(repoName, r.rel, r.text, isCompute)) sites.push({ repo: repoName, file: r.rel, line: r.line, what, text: r.text.trim().slice(0, 160) });
    }
  }
  return sites;
}

/** A checkout of the compute repo under any folder name (clones and worktrees), by its origin. */
function isComputeRepo(repo) {
  try {
    return /[/:]Noisemaker111\/compute(?:\.git)?$/i.test(execFileSync("git", ["-C", repo, "remote", "get-url", "origin"], { encoding: "utf8", windowsHide: true }).trim());
  } catch {
    return path.basename(repo) === "compute";
  }
}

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

/** Repos directly under each root (a dir with .git), plus loose agent tool dirs. */
export function scanAll(roots, looseDirs) {
  const sites = [];
  let searched = 0;
  for (const root of roots) {
    const repos = existsSync(path.join(root, ".git")) ? [root] : existsSync(root) ? readdirSync(root).map((n) => path.join(root, n)).filter((p) => existsSync(path.join(p, ".git"))) : [];
    for (const repo of repos) {
      searched++;
      sites.push(...scanLines(path.basename(repo), gitRows(repo), isComputeRepo(repo)));
    }
  }
  for (const d of looseDirs) {
    if (!existsSync(d)) continue;
    searched++;
    sites.push(...scanLines(`~/.claude/${path.basename(d)}`, looseRows(d)));
  }
  return { searched, sites };
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const roots = [];
  for (let i = 2; i < process.argv.length; i++) if (process.argv[i] === "--root") roots.push(process.argv[++i]);
  const home = os.homedir();
  const loose = roots.length ? [] : [path.join(home, ".claude", "tools"), path.join(home, ".claude", "hooks")];
  const r = scanAll(roots.length ? roots : [path.join(home, "Projects")], loose);
  if (!r.searched) {
    console.log("self-throttle: NOT RUN (no repo or tool dir found under the roots)");
    process.exit(3);
  }
  if (process.argv.includes("--json")) console.log(JSON.stringify(r));
  else {
    for (const s of r.sites) console.log(`${s.repo}/${s.file}:${s.line}  ${s.what}: ${s.text}`);
    console.log(r.sites.length ? `self-throttle: ${r.sites.length} site(s) set priority or a CPU cap outside compute (${r.searched} sources searched)` : `self-throttle: none outside compute (${r.searched} sources searched)`);
  }
  process.exitCode = r.sites.length ? 1 : 0;
}
