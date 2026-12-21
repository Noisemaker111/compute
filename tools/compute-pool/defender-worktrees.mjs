// defender-worktrees — Microsoft Defender skips agent worktree folders, and nothing else.
//
//   node tools/compute-pool/defender-worktrees.mjs [plan]   list the worktree roots it would exclude (no admin, no change)
//   node tools/compute-pool/defender-worktrees.mjs apply    exclude them        (one UAC prompt)
//   node tools/compute-pool/defender-worktrees.mjs verify   read Defender's real exclusion lists and check them (one UAC prompt)
//   node tools/compute-pool/defender-worktrees.mjs undo     remove every exclusion this tool added   (one UAC prompt)
//   (apply/verify/undo --result=<out.json>: adopt what an elevated run started from a normal PowerShell wrote)
//   node tools/compute-pool/defender-worktrees.mjs bench <dir> [baselineSeconds] -- <cmd...>   Defender CPU idle vs during cmd
//
// Worktree roots: ~/.t3/worktrees (T3's agent worktrees) and every <repo>/.claude/worktrees under ~ and ~/Projects. Main
// checkouts, Downloads, games and everything else stay scanned. Worktrees made elsewhere (sibling folders in ~/Projects,
// %TEMP%) are not excluded; `plan` lists them so their owners can move them under a root.
// verify fails when any path exclusion lies outside a worktree root, or when any process or extension exclusion exists
// (those apply everywhere). Reading exclusions needs admin, so verify and apply run tools/compute/defender-worktrees.ps1
// elevated through Start-Process -Verb RunAs and read the lists it writes back.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { findWorktrees } from "./worktree-life.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const PS1 = path.join(here, "..", "compute", "defender-worktrees.ps1");

const win = (p) => path.win32.normalize(p).replace(/\\+$/, "");
const key = (p) => win(p).toLowerCase();

/** The dedicated worktree roots that exist under `home`: ~/.t3/worktrees and <repo>/.claude/worktrees in ~ and ~/Projects. */
export function worktreeRoots(home = os.homedir()) {
  const roots = [];
  const t3 = path.join(home, ".t3", "worktrees");
  if (existsSync(t3)) roots.push(path.resolve(t3));
  for (const parent of [home, path.join(home, "Projects")]) {
    let ents = [];
    try {
      ents = readdirSync(parent, { withFileTypes: true });
    } catch {}
    for (const e of ents) {
      if (!e.isDirectory() || e.isSymbolicLink()) continue;
      const cw = path.join(parent, e.name, ".claude", "worktrees");
      if (existsSync(cw)) roots.push(path.resolve(cw));
    }
  }
  return [...new Map(roots.map((r) => [key(r), r])).values()];
}

/** Is `p` one of the allowed root shapes: <home>\.t3\worktrees, or any <dir>\.claude\worktrees? */
export function isWorktreeRoot(p, home = os.homedir()) {
  const k = key(p);
  return k === key(path.join(home, ".t3", "worktrees")) || /^[a-z]:\\[^*?:]+\\\.claude\\worktrees$/.test(k);
}

/** Expands %VAR% from env; Defender stores exclusions as typed. */
const expand = (p, env) => p.replace(/%([^%]+)%/g, (m, v) => env[v] ?? env[v.toUpperCase()] ?? m);

/** Why an exclusion path is outside every worktree root, or null when it is inside one. Wildcards count from their first `*`/`?`. */
export function outsideWhy(entry, home = os.homedir(), env = process.env) {
  const raw = expand(String(entry), env);
  const wild = raw.search(/[*?]/);
  const fixed = win(wild < 0 ? raw : raw.slice(0, wild));
  if (/%[^%]+%/.test(fixed)) return `unexpanded variable in ${entry}`;
  // Walk up from the fixed prefix: it must be a root or below one. A wildcard prefix that stops partway into a root name
  // (C:\Users\me\.t3\work*) is outside: it could match other folders.
  const parts = fixed.split("\\");
  for (let i = parts.length; i > 0; i--) {
    const cand = parts.slice(0, i).join("\\");
    if (isWorktreeRoot(cand, home)) return wild >= 0 && i === parts.length && !raw.slice(0, wild).endsWith("\\") ? `wildcard inside the root name: ${entry}` : null;
  }
  return `not inside a worktree root: ${entry}`;
}

/** Checks Defender's exclusion lists. `prefs`: {ExclusionPath, ExclusionProcess, ExclusionExtension} as Get-MpPreference gives. */
export function checkExclusions(prefs, home = os.homedir(), env = process.env) {
  const list = (x) => (Array.isArray(x) ? x : x ? [x] : []).filter((s) => s && !/^N\/A: Must be/i.test(s));
  const unreadable = [prefs.ExclusionPath, prefs.ExclusionProcess, prefs.ExclusionExtension].some((x) => (Array.isArray(x) ? x : [x]).some((s) => /^N\/A: Must be/i.test(String(s ?? ""))));
  const bad = [];
  for (const p of list(prefs.ExclusionPath)) {
    const why = outsideWhy(p, home, env);
    if (why) bad.push(why);
  }
  for (const p of list(prefs.ExclusionProcess)) bad.push(`process exclusion applies everywhere: ${p}`);
  for (const p of list(prefs.ExclusionExtension)) bad.push(`extension exclusion applies everywhere: ${p}`);
  if (unreadable) bad.push("exclusions unreadable without admin");
  return { ok: bad.length === 0, bad, paths: list(prefs.ExclusionPath) };
}

/** Linked worktrees outside the roots (for the plan: ~/Projects siblings and %TEMP%). */
export function strayWorktrees(allWorktrees, roots) {
  return allWorktrees.filter((w) => !roots.some((r) => key(w) === key(r) || key(w).startsWith(`${key(r)}\\`)));
}

const stateFile = () => path.join(os.homedir(), ".compute-fleet", "defender-worktrees.json");
const readState = () => {
  try {
    return JSON.parse(readFileSync(stateFile(), "utf8"));
  } catch {
    return { added: [] };
  }
};

/** Runs the .ps1 elevated (one UAC prompt) and returns what it wrote. `result`: a file an elevated run already wrote (when the
 *  caller can't raise UAC: processes inside the T3 guard's Job Object get "The request is not supported" from RunAs, so the
 *  .ps1 is started from a normal desktop PowerShell and its -Out file handed back here). */
function elevated(mode, paths, result, remove = []) {
  if (result) return JSON.parse(readFileSync(result, "utf8").replace(/^\uFEFF/, ""));
  const dir = path.join(os.tmpdir(), `defender-worktrees-${process.pid}`);
  mkdirSync(dir, { recursive: true });
  const pathsFile = path.join(dir, "paths.json");
  const out = path.join(dir, "out.json");
  const removeFile = path.join(dir, "remove.json");
  writeFileSync(pathsFile, JSON.stringify(paths));
  writeFileSync(removeFile, JSON.stringify(remove));
  const q = (s) => `'${s.replace(/'/g, "''")}'`;
  const args = ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", PS1, "-Mode", mode, "-PathsFile", pathsFile, "-RemoveFile", removeFile, "-Out", out].map(q).join(",");
  const cmd = `$p = Start-Process powershell -Verb RunAs -Wait -PassThru -WindowStyle Hidden -ArgumentList ${args}; exit $p.ExitCode`;
  const r = spawnSync("powershell", ["-NoProfile", "-Command", cmd], { encoding: "utf8" });
  if (!existsSync(out)) {
    const why = (r.stderr || r.stdout).trim().split("\n")[0];
    const sandboxed = /request is not supported/i.test(r.stderr || r.stdout);
    throw new Error(
      sandboxed
        ? `this process can't raise UAC (it runs inside a Job Object). From a normal PowerShell run:\n  Start-Process powershell -Verb RunAs -ArgumentList ${args}\nthen: node ${path.relative(process.cwd(), fileURLToPath(import.meta.url))} ${mode === "dump" ? "verify" : mode} --result=${out}`
        : `elevated run wrote nothing (UAC declined?): ${why}`,
    );
  }
  return JSON.parse(readFileSync(out, "utf8").replace(/^\uFEFF/, ""));
}

/** Mean, peak and CPU-seconds from typeperf "% Processor Time" samples (100 = one core) taken every `si` seconds. */
export function cpuStats(samples, si = 1) {
  if (!samples.length) return { n: 0, meanCores: null, peakCores: null, cpuSeconds: null };
  const sum = samples.reduce((a, b) => a + b, 0);
  return { n: samples.length, meanCores: sum / samples.length / 100, peakCores: Math.max(...samples) / 100, cpuSeconds: (sum / 100) * si };
}

/** Samples Defender's engine (MsMpEng) CPU once a second until stopped. Unelevated typeperf can read it. */
function sampleDefender() {
  const samples = [];
  const tp = spawn("typeperf", ["\\Process(MsMpEng)\\% Processor Time", "-si", "1"], { windowsHide: true });
  let buf = "";
  tp.stdout.on("data", (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const m = /^"[^"]+","([\d.]+)"/.exec(buf.slice(0, i).trim());
      if (m) samples.push(Number(m[1]));
      buf = buf.slice(i + 1);
    }
  });
  return { samples, stop: () => tp.kill() };
}

/** bench <dir> <baselineSeconds> -- <cmd...>: Defender CPU while idle-ish, then while the command runs in dir. */
async function bench(argv) {
  const sep = argv.indexOf("--");
  const [dir, baseS = "20"] = argv.slice(0, sep);
  const cmd = argv.slice(sep + 1);
  if (sep < 0 || !dir || !cmd.length) throw new Error("usage: bench <dir> [baselineSeconds] -- <command...>");
  const base = sampleDefender();
  const baseCount = Number(baseS) + 1;
  await new Promise((res) => {
    const t = setInterval(() => base.samples.length >= baseCount && (clearInterval(t), res()), 250);
  });
  base.stop();
  const during = sampleDefender();
  const t0 = Date.now();
  const code = await new Promise((res) => spawn(cmd[0], cmd.slice(1), { cwd: dir, stdio: "inherit", shell: false }).on("exit", res));
  during.stop();
  const out = { at: new Date(t0).toISOString(), dir, cmd: cmd.join(" "), exit: code, wallSeconds: (Date.now() - t0) / 1000, baseline: cpuStats(base.samples), during: cpuStats(during.samples) };
  console.log(JSON.stringify(out, null, 1));
  return code === 0 ? 0 : 1;
}

async function main(argv) {
  const cmd = argv[0] ?? "plan";
  if (cmd === "bench") return bench(argv.slice(1));
  const roots = worktreeRoots();
  if (cmd === "plan") {
    console.log("Defender will skip these agent worktree roots (everything else stays scanned):");
    for (const r of roots) console.log(`  ${r}`);
    const strays = strayWorktrees([path.join(os.homedir(), "Projects"), os.tmpdir()].flatMap((d) => findWorktrees(d, 2)), roots);
    if (strays.length) {
      console.log(`Worktrees outside those roots stay scanned (${strays.length}); create agent worktrees under a root instead:`);
      for (const s of strays) console.log(`  ${s}`);
    }
    return 0;
  }
  if (cmd === "apply" || cmd === "undo" || cmd === "verify") {
    const st = readState();
    const paths = cmd === "apply" ? roots : cmd === "undo" ? [...new Map([...st.added, ...roots].map((r) => [key(r), r])).values()] : [];
    const result = argv.find((a) => a.startsWith("--result="))?.slice(9);
    // apply syncs to today's roots: anything it added before that is no longer a root (or was malformed) comes out first.
    const stale = cmd === "apply" ? st.added.filter((a) => !roots.some((r) => key(r) === key(a))) : [];
    const res = elevated(cmd === "verify" ? "dump" : cmd, paths, result, stale);
    if (result && res.mode !== (cmd === "verify" ? "dump" : cmd)) throw new Error(`${result} is a ${res.mode} result, not ${cmd}`);
    if (cmd === "apply") st.added = [...new Map([...st.added.filter((a) => !(res.removed ?? []).some((r) => key(r) === key(a))), ...res.changed].map((r) => [key(r), r])).values()];
    if (cmd === "undo") st.added = st.added.filter((a) => !res.changed.some((c) => key(c) === key(a)));
    if (cmd !== "verify") {
      mkdirSync(path.dirname(stateFile()), { recursive: true });
      writeFileSync(stateFile(), JSON.stringify({ ...st, at: res.at }, null, 1));
    }
    const v = checkExclusions(res);
    console.log(`${cmd} at ${res.at}${res.removed?.length ? `; removed: ${res.removed.join(", ")}` : ""}${res.changed?.length ? `; changed: ${res.changed.join(", ")}` : ""}${res.refused?.length ? `; refused: ${res.refused.join(", ")}` : ""}${res.error ? `; error: ${res.error}` : ""}`);
    console.log(`Defender ExclusionPath (${v.paths.length}):`);
    for (const p of v.paths) console.log(`  ${p}`);
    console.log(v.ok ? "PASS: every exclusion is inside an agent worktree root" : `FAIL:\n${v.bad.map((b) => `  ${b}`).join("\n")}`);
    return v.ok && !res.error && !res.refused?.length ? 0 : 1;
  }
  console.error(`unknown command ${cmd} (plan | apply | verify | undo)`);
  return 2;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) main(process.argv.slice(2)).then((c) => (process.exitCode = c), (e) => (console.error(e.message), (process.exitCode = 2)));
