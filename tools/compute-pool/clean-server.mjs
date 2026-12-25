// compute clean <machine> [--apply]: the same cleaner (clean.mjs), sent over ssh and run on a Linux box as each agent
// user it can become, at the lowest CPU and disk priority. What it adds for a server: idle door runner copies and download
// caches, and a look inside everything it would delete (vet) that leaves other users' files, game saves, recordings,
// truth packs and unpushed or uncommitted work where they are.
import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);
const HOUR = 3600_000;
/** The only users whose folders are cleaned. ark, bo3pub and every game or app user are not here and never will be. */
// Smallest first: what a user does not spend of its share of the time goes to the ones after it.
export const AGENT_USERS = ["t3", "checks", "t3worker", "ubuntu"];
export const DOOR_IDLE_DAYS = 3;
const RECORDING = /(^|\/)(Saved|SavedArks|saves|backups|truth-pack|truth-recordings|recordings)(\/|$)|\.(ark|arkprofile|arktribe|mca)$/i;

const ls = (dir) => {
  try {
    return fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
};

/** Why a checkout must stay, or null. A repo git cannot answer for stays. */
async function unsaved(dir, deadline) {
  const git = (...a) => run("git", ["--no-optional-locks", "-c", `safe.directory=${dir}`, "-C", dir, ...a], { timeout: Math.max(1, Math.min(20_000, deadline - Date.now())), maxBuffer: 1 << 26 });
  try {
    if ((await git("status", "--porcelain")).stdout.trim()) return "uncommitted work";
    if ((await git("log", "--oneline", "-1", "--all", "--not", "--remotes")).stdout.trim()) return "unpushed commits";
    return null;
  } catch {
    return "a checkout git cannot read";
  }
}

/**
 * One walk of a thing about to be deleted: how big it is, when anything in it was last written, and why it must stay
 * (`keep`), or null. Not finished by `deadline` is a reason to stay. Links are never followed. `runnerCopy` skips the git
 * question: a door runner's clone holds only what was sent to it.
 */
export async function vet(root, { deadline, runnerCopy = false, uid = process.getuid?.() } = {}) {
  const got = { bytes: 0, newest: 0, keep: null };
  const checkouts = [];
  const queue = [root];
  const base = path.dirname(root);
  while (queue.length && !got.keep) {
    if (Date.now() > deadline) got.keep = "not checked in time";
    else
      await Promise.all(
        queue.splice(0, 64).map(async (p) => {
          let s;
          try {
            s = await fs.promises.lstat(p);
          } catch {
            return;
          }
          if (uid !== undefined && s.uid !== uid) got.keep = "holds another user's files";
          if (RECORDING.test(path.relative(base, p).split(path.sep).join("/"))) got.keep = "holds a game save, recording or truth pack";
          got.newest = Math.max(got.newest, s.mtimeMs);
          if (path.basename(p) === ".git") checkouts.push(path.dirname(p));
          if (!s.isDirectory()) return void (s.nlink <= 1 && (got.bytes += s.blocks ? s.blocks * 512 : s.size));
          try {
            for (const name of await fs.promises.readdir(p)) queue.push(path.join(p, name));
          } catch {
            got.keep = "a folder that cannot be read";
          }
        }),
      );
  }
  for (const dir of runnerCopy ? [] : checkouts) {
    if (got.keep) break;
    got.keep = await unsaved(dir, deadline);
  }
  return got;
}

/** Door's own clone: it names what it was sent under refs/door/. */
const doorClone = (dir) => {
  if (fs.existsSync(path.join(dir, ".git/refs/door"))) return true;
  try {
    return fs.readFileSync(path.join(dir, ".git/packed-refs"), "utf8").includes(" refs/door/");
  } catch {
    return false;
  }
};

/**
 * Build output of repos that are in use, kept for speed only: a repo's second and later runner slots, and blood-t3's
 * per-tree build copies, when idle a day. Offered only on a disk over 90% full.
 */
export function spareBuilds(home, { now = Date.now(), recent }) {
  const door = path.join(home, "door");
  const rows = [];
  const idle = (p) => !recent(p, now - 24 * HOUR);
  for (const e of ls(door).filter((d) => d.isDirectory() && d.name.endsWith(".slots"))) {
    const slots = path.join(door, e.name);
    for (const n of ls(slots).filter((d) => d.isDirectory() && /^([2-9]|\d\d+)$/.test(d.name)))
      if (!alive(path.join(slots, `${n.name}.lock`)) && idle(path.join(slots, n.name))) rows.push(["spare runner slot idle 1 d", path.join(slots, n.name), null, true]);
  }
  const copies = path.join(home, ".cache/blood-t3");
  for (const e of ls(copies)) if (e.isDirectory() && e.name !== "load" && idle(path.join(copies, e.name))) rows.push(["Linux Blood build copy idle 1 d", path.join(copies, e.name)]);
  return rows;
}

/** When door last ran each repo on this box, from its times.jsonl. */
function lastRuns(door) {
  const at = new Map();
  let text = "";
  try {
    text = fs.readFileSync(path.join(door, "times.jsonl"), "utf8");
  } catch {}
  for (const line of text.split("\n")) {
    const m = /"at":"([^"]+)","repo":"([^"]+)"/.exec(line);
    if (m) at.set(m[2], Math.max(at.get(m[2]) ?? 0, Date.parse(m[1])));
  }
  return at;
}

const alive = (lock) => {
  try {
    process.kill(Number(fs.readFileSync(path.join(lock, "pid"), "utf8")), 0);
    return true;
  } catch (e) {
    return e.code === "EPERM";
  }
};

/**
 * The runner copies under ~/door of repos door has not run for DOOR_IDLE_DAYS: `<repo>`, `.slots`, `.after`, `.client`
 * and `.cache/<repo>`. Door seeds them again on that repo's next landing. Only what door made is a candidate (it has a
 * `.slots` or `.after` twin, or holds refs/door/); hand-made folders there are left.
 */
export function idleRunnerCopies(home, { now = Date.now(), recent }) {
  const door = path.join(home, "door");
  const dirs = ls(door).filter((e) => e.isDirectory() && !e.name.startsWith(".") && e.name !== "tools").map((e) => e.name);
  const groups = Map.groupBy(dirs, (n) => n.replace(/\.(slots|after|client)$/, ""));
  const ran = lastRuns(door);
  const rows = [];
  const left = [];
  for (const [repo, members] of groups) {
    const paths = [...members, ...(fs.existsSync(path.join(door, ".cache", repo)) ? [`.cache/${repo}`] : [])].map((m) => path.join(door, m));
    const madeByDoor = members.some((m) => /\.(slots|after)$/.test(m)) || doorClone(path.join(door, repo));
    if (!madeByDoor) {
      left.push(["not a runner copy door made", path.join(door, repo)]);
      continue;
    }
    if (now - (ran.get(repo) ?? 0) < DOOR_IDLE_DAYS * 24 * HOUR) continue;
    const slots = path.join(door, `${repo}.slots`);
    if (ls(slots).some((e) => e.name.endsWith(".lock") && alive(path.join(slots, e.name)))) continue;
    if (paths.some((p) => recent(p, now - DOOR_IDLE_DAYS * 24 * HOUR))) continue;
    for (const p of paths) rows.push([`runner copy of a repo door has not run in ${DOOR_IDLE_DAYS} d`, p, null, true]);
  }
  return { rows, left };
}

/** Download caches: each tool fetches again what it lacks. */
export const DOWNLOAD_CACHES = [".npm/_cacache", ".cache/pip", ".cache/go-build"];

const here = path.dirname(fileURLToPath(import.meta.url));
/** The files the far box needs, as they sit under tools/. */
const SENT = ["native.mjs", "compute-pool/clean.mjs", "compute-pool/clean-server.mjs", "compute-pool/trash.mjs"];

/** What runs on the box: unpack the cleaner, run it once per agent user, remove it. */
export function remoteScript({ apply, budget }) {
  return `d=$(mktemp -d /tmp/compute-clean-tool.XXXXXX) && trap 'rm -rf "$d"' EXIT && tar -x -C "$d" && chmod -R a+rX "$d" || exit 1
me=$(id -un)
users=""
for u in ${AGENT_USERS.join(" ")}; do
  id "$u" >/dev/null 2>&1 || continue
  if [ "$u" = "$me" ] || sudo -n true 2>/dev/null; then users="$users $u"; else echo "left alone  no sudo to become $u  $(getent passwd "$u" | cut -d: -f6)"; fi
done
getent passwd | while IFS=: read -r u _ id _ _ home _; do
  case " ${AGENT_USERS.join(" ")} " in *" $u "*) ;; *) [ "$id" -ge 900 ] && [ "$id" -lt 60000 ] && [ -d "$home" ] && echo "left alone  not an agent user ($u)  $home";; esac
done
n=$(echo $users | wc -w)
end=$(( $(date +%s) + ${budget} / 1000 ))
for u in $users; do
  share=$(( (end - $(date +%s)) * 1000 / n )); n=$((n - 1)); [ $share -ge 20000 ] || share=20000
  as=""; [ "$u" = "$me" ] || as="sudo -n -u $u -H"
  $as env COMPUTE_CLEAN_BUDGET_MS=$share nice -n 19 $(command -v ionice >/dev/null && echo ionice -c3) "$(command -v node || echo ${"$HOME"}/.local/bin/node)" "$d/compute-pool/clean.mjs" --server${apply ? " --apply" : ""} </dev/null || echo "compute clean: failed as $u"
done
df -h / | tail -1 | awk '{print "disk now "$5" full, "$4" free"}'
`;
}

/** Runs the cleaner on `host` (an ssh name) from this machine. */
export async function remoteClean(host, { apply = false, log = (s) => process.stdout.write(s) } = {}) {
  // Both finish inside the five minutes any command gets.
  const budget = apply ? 220_000 : 200_000;
  const tools = path.join(here, "..");
  const tar = spawn("tar", ["-c", "-f", "-", ...SENT], { cwd: tools, stdio: ["ignore", "pipe", "inherit"], windowsHide: true });
  const script = Buffer.from(remoteScript({ apply, budget })).toString("base64");
  const ssh = spawn("ssh", ["-o", "BatchMode=yes", "-o", "ConnectTimeout=15", host, `bash -c "$(echo ${script} | base64 -d)"`], { stdio: ["pipe", "pipe", "inherit"], windowsHide: true });
  tar.stdout.pipe(ssh.stdin);
  ssh.stdout.on("data", (d) => log(String(d)));
  return new Promise((done) => ssh.on("close", (code) => done(code ?? 1)).on("error", () => done(1)));
}
