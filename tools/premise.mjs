// premise: the one typed place a test says what machine it needs. A test that needs real Windows, a display, the GPU,
// Git Bash or a Linux tool names it here; where the premise does not hold the test is skipped AND reported as
// "not run: <premise>", never counted as a pass. scripts/check.mjs collects those reports and runs each one where its
// premise holds (`compute run --need ...`), or ends with "NOT RUN" and exit 3 when no machine can.
//
//   import { premise } from "../premise.mjs";               // node:test or bun:test, the same call
//   const onWindows = premise("os=windows,display", import.meta.url);
//   onWindows.gate(test)("pc-probe bench returns a valid idle window", () => { ... });
//   onWindows.gate(describe)("Job Object containment", () => { ... });
//
// Words are the need vocabulary `compute run --need` takes (place.mjs parseNeed: os=windows|linux|darwin, gpu, and
// display, S3's), plus what a test runs that a machine may lack:
//   bash          Git Bash on Windows (Program Files\Git\bin\bash.exe), any bash elsewhere
//   cmd:<name>    a program on PATH (flock, setsid, rsync, zstd, tar, python3, systemctl...)
//   systemd-user  `systemd-run --user --scope` works (the Linux box's job scopes)
//   compute       the environment verifier and its manifest are installed
//   unelevated    this Windows process is not elevated
//   owner-desktop this Windows process is on the owner's desktop (WinSta0\Default): it sees the owner's windows, and an
//                 AppContainer child can start. Compute's job supervisor gives each job a private desktop instead
//                 (WinSta0\Compute-<pid>-<n>), so a check an agent runs through compute has neither.
//   machine-rules the owner's local leak rules exist here (tools/local-rules.mjs): only their PC has them
// Why (Dec 14): a Windows-only race test was routed to a Linux Boat and "passed" there, where its race could not
// happen; the check's false greens and false reds were all a test running where its premise did not hold.
import { appendFileSync, existsSync } from "node:fs";
import path from "node:path";
import { release } from "node:os";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { nativeExe } from "./native.mjs";
import { resolveEnvFiles } from "./compute-pool/env-gate.mjs";
import { localRules } from "./local-rules.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const IS_WIN = process.platform === "win32";
export const GIT_BASH = path.join(process.env.ProgramFiles || "C:\\Program Files", "Git", "bin", "bash.exe");
/** pc-probe.exe, which answers `display`: rebuilt when stale, and only when a premise asks for a display. */
const pcProbe = () => nativeExe("pc-probe");

const onPath = (name) => spawnSync(IS_WIN ? "where" : "sh", IS_WIN ? [name] : ["-c", `command -v ${name}`], { stdio: "ignore", windowsHide: true }).status === 0;

/** Each word's check: true when this machine has it. Run once per process (a word's answer cannot change mid-run). */
const CHECKS = {
  "os=windows": () => IS_WIN,
  "windowless-console": () => IS_WIN && Number(release().split(".")[2]) >= 26100,
  "os=linux": () => process.platform === "linux",
  "os=darwin": () => process.platform === "darwin",
  // A display attached to this desktop: the vblank waits need one. Only Windows display tests exist.
  display: () => IS_WIN && spawnSync(pcProbe(), ["display"], { stdio: "ignore", windowsHide: true }).status === 0,
  gpu: () => onPath("nvidia-smi"),
  bash: () => (IS_WIN ? existsSync(GIT_BASH) : onPath("bash")),
  "systemd-user": () => !IS_WIN && spawnSync("systemd-run", ["--user", "--scope", "--quiet", "true"], { stdio: "ignore" }).status === 0,
  "compute": () => Boolean(resolveEnvFiles().verifyTs),
  unelevated: () => IS_WIN && spawnSync("net", ["session"], { stdio: "ignore", windowsHide: true }).status !== 0,
  "owner-desktop": () => IS_WIN && /^WinSta0\\Default$/i.test(spawnSync(pcProbe(), ["desktop"], { encoding: "utf8", windowsHide: true }).stdout?.trim() ?? ""),
  "machine-rules": () => localRules().length > 0,
};
const answers = new Map();
function has(word) {
  if (!answers.has(word)) {
    const check = word.startsWith("cmd:") ? () => onPath(word.slice(4)) : CHECKS[word];
    if (!check) throw new Error(`premise: unknown word "${word}" (known: ${Object.keys(CHECKS).join(", ")}, cmd:<name>)`);
    answers.set(word, !!check());
  }
  return answers.get(word);
}

/** Parses premise text ("os=windows,display") into its words; throws on an unknown word so a typo cannot skip silently. */
export function parsePremise(text) {
  const words = String(text).split(",").map((w) => w.trim().toLowerCase()).filter(Boolean);
  for (const w of words) if (!w.startsWith("cmd:") && !(w in CHECKS)) throw new Error(`premise: unknown word "${w}"`);
  return words;
}

/**
 * The `compute run --need` that puts a premise's test on a machine where it holds, or null when no pool machine can
 * (compute, unelevated, owner-desktop, machine-rules: this PC's own state). `accepts(word)` says whether parseNeed knows a word (display arrives with
 * S3; until then a display means the Windows PC). Tool words (bash, cmd:*, systemd-user) are on every Linux place.
 */
export function needFor(words, accepts = () => false) {
  const out = new Set();
  let os = null;
  const setOs = (o) => {
    if (os && os !== o) return false;
    os = o;
    return true;
  };
  for (const w of words) {
    if (w.startsWith("os=")) {
      if (!setOs(w.slice(3))) return null;
    } else if (w === "windowless-console") {
      if (!setOs("windows")) return null;
    } else if (w === "display") {
      if (accepts("display")) out.add("display");
      if (!setOs("windows")) return null;
    } else if (w === "gpu") out.add("gpu");
    else if (w === "compute" || w === "unelevated" || w === "owner-desktop" || w === "machine-rules") return null;
    else if (w === "bash") {
      if (!os) os = "linux";
    } else if (!setOs("linux")) return null; // cmd:*, systemd-user
  }
  return [...(os ? [`os=${os}`] : []), ...out].join(",");
}

/** Repo-relative path of a test file from its import.meta.url (or a path). */
const relFile = (where) => path.relative(ROOT, where.startsWith("file:") ? fileURLToPath(where) : path.resolve(where)).replace(/\\/g, "/");

/**
 * One premise for the tests of one file. `.holds` and `.missing` say whether this machine meets it; `.gate(test)` (or
 * describe) returns a function with test's own signature that runs the test where it holds and otherwise skips it and
 * reports it not run: a `not run:` line on stderr, and a JSON line in $COMPUTE_CHECK_NOT_RUN when the check set it.
 */
export function premise(text, where) {
  const words = parsePremise(text);
  const missing = words.filter((w) => !has(w));
  const file = relFile(where);
  return {
    text: words.join(","),
    file,
    holds: missing.length === 0,
    missing,
    gate(fn) {
      if (!missing.length) return fn;
      return (name, ...rest) => {
        // A split file (fixtures/part-test.mjs): only the part that owns this test reports it, once.
        if (fn.mine && !fn.mine()) return;
        reportNotRun({ file, name, premise: words.join(","), missing });
        return (fn.unsplit ?? fn).skip(name, ...rest);
      };
    },
  };
}

/** The line and record of one test that did not run here. */
export function reportNotRun(r) {
  process.stderr.write(`not run: ${r.file} > ${r.name}: needs ${r.premise} (missing ${r.missing.join(", ")})\n`);
  const sink = process.env.COMPUTE_CHECK_NOT_RUN;
  if (sink) appendFileSync(sink, `${JSON.stringify(r)}\n`);
}

/** `not run:` lines in a run's output, as records (the check reads a placed run's output with this). */
export function parseNotRun(text) {
  const out = [];
  for (const m of String(text).matchAll(/^not run: (\S+) > (.*): needs (\S+) \(missing ([^)]*)\)\s*$/gm))
    out.push({ file: m[1], name: m[2], premise: m[3], missing: m[4].split(", ").filter(Boolean) });
  return out;
}
