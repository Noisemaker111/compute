// ghosts — ends the processes an agent started once nothing that owns them is running. Windows and Linux.
//
//   bun tools/compute-pool/ghosts.ts [--kill] [--json] [--out FILE]
//   sudo bun tools/compute-pool/ghosts.ts --install     # Linux: a root timer that sweeps every minute
//
// The PC's compute-daemon runs `--kill` every minute; that pass also reads each server's count into
// ~/.compute-fleet/ghosts.json, which `compute status` and hq's dev loop score print.
//
// Ownership is inherited at birth, not guessed: T3 puts T3CODE_THREAD_ID in every agent's environment, so every
// descendant still names its thread after its parents have exited. A tagged process is a ghost when that thread is
// - settled, archived, snoozed or deleted (everything it owns, sessions too), or
// - between turns with nothing pending, for a command it left behind (5 min) or its idle session (35 min, past T3's own
//   30 min reaper).
// On Linux also: what is left in a remote login's scope after the login has closed (systemd says "closing"): the call that
// started it is over. Never ended: shared services, hq's and long-job's own work, games, browsers, anything started
// through a launcher or Explorer, the `ark` user, and anything whose thread this machine's T3 does not know.
import { Database } from "bun:sqlite";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, readlinkSync, renameSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

export interface Proc { pid: number; ppid: number; name: string; cmd: string; mb: number; born: number; thread?: string; user?: string; closedLogin?: boolean }
export interface Thread { title: string; running: boolean; parked: boolean; since: number }
export interface Ghost extends Proc { why: string; title: string }

export const GRACE = { parked: 60_000, leftover: 5 * 60_000, session: 35 * 60_000 };
const RUNNING = /^(running|starting|waiting|queued|preparing)$/;

/** Started for everyone on purpose; a thread's tag on one of these only says who happened to start it first. */
const SERVICE = /cliproxyapi|windows-mcp|win-mcp|start-server\.cmd|customize-hub|browse-gateway|ember-router|cloudflared|kache-engine|deadbolt(\.exe)?"? daemon|gpg-agent|dbus-daemon|ssh-agent|ssh(\.exe)?"? (-\w+ )*-N\b|hook-front\.ts|_mux-daemon|ssh-mux\.mjs"? --daemon|compute-daemon|compute-worker|colab-runner keep|browse(\.exe)?"? serve|app-server (daemon|--listen)/i;
/** Work that carries on by design after the turn that started it, with everything under it. */
const OWN_WORK = /\bhq(\.exe)?"? (score|alert)\b|long-job\.mjs"? --supervise|door(\.\d+)?\.mjs"? run\b|wall-bash"? (--serve|--unit)\b|supervise(\.exe)?"? guard\b|bin\.mjs"? serve\b/i;
const GAMES = /^(ShooterGame|ShooterGameServer|ark_patcher|ROB ?RUN)/i;
const LEAVE_UNDER = /^(steam|steamwebhelper|start_protected_game|epicgameslauncher|battle\.net|riotclientservices|eadesktop|galaxyclient|upc|explorer|chrome|msedge|firefox|electron|t3 code.*)\.exe$/i;
const SHELL = /^(bash|sh|zsh|pwsh|pwsh-real|powershell)(\.exe)?$/i;
const HARNESS = /--output-format[ =]stream-json|\bapp-server\b|agy(\.exe)?"? acp\b|opencode(\.exe)?"? (serve|acp)\b|session-job[\\/]bin[\\/]|NodeChildProcessProxy/i;
const MCP = /(^|[\s\\/_-])mcp([\s\\/_.-]|$)/i;

/** The ghosts among a process snapshot. Pure: the machine and T3's store are read by the callers. */
export function findGhosts(procs: Proc[], threads: Map<string, Thread>, now = Date.now()): { ghosts: Ghost[]; unknown: Proc[] } {
  const byPid = new Map(procs.map((p) => [p.pid, p]));
  const up = (p: Proc) => {
    const out: Proc[] = [p];
    for (let c = p; ; ) {
      const parent = byPid.get(c.ppid);
      // a parent younger than its child is a reused pid
      if (!parent || out.includes(parent) || parent.born > c.born + 1000) return out;
      out.push((c = parent));
    }
  };
  const ghosts: Ghost[] = [], unknown: Proc[] = [];
  for (const p of procs) {
    if (p.user === "ark" || GAMES.test(p.name) || SERVICE.test(p.cmd)) continue;
    // a console host goes when its console program does: judge that one, not this
    if (/^conhost\.exe$/i.test(p.name) && byPid.has(p.ppid)) continue;
    const chain = up(p);
    // Only the part of the chain below the agent's own session says whether this was launched for Jon.
    const top = chain.findIndex((c) => HARNESS.test(c.cmd));
    const own = top < 0 ? chain : chain.slice(0, top + 1);
    if (own.some((c) => OWN_WORK.test(c.cmd) || LEAVE_UNDER.test(c.name) || GAMES.test(c.name))) continue;
    if (p.closedLogin) {
      if (now - p.born > GRACE.leftover) ghosts.push({ ...p, title: "(ssh login)", why: "the ssh login that started it has closed" });
      continue;
    }
    if (!p.thread) continue;
    const t = threads.get(p.thread);
    if (!t) { unknown.push(p); continue; }
    if (t.running) continue;
    // The session itself: the agent program and its MCP servers, not anything a shell command started.
    const session = top >= 0 && !chain.slice(0, top).some((c) => SHELL.test(c.name) && !MCP.test(c.cmd))
      && (HARNESS.test(p.cmd) || chain.slice(0, top).some((c) => MCP.test(c.cmd)));
    const grace = t.parked ? GRACE.parked : session ? GRACE.session : GRACE.leftover;
    if (now - t.since <= grace || now - p.born <= grace) continue;
    ghosts.push({ ...p, title: t.title, why: t.parked ? "its thread is settled or archived" : session ? "idle session T3 did not close" : "its turn ended and left this running" });
  }
  return { ghosts, unknown };
}

/** Every thread in one T3 store: running (a turn, background command or sub-task), and since when it has not been. */
export function readThreads(file: string, into = new Map<string, Thread>(), now = Date.now()): Map<string, Thread> {
  const db = new Database(file, { readonly: true });
  try {
    const busy = new Set(db.query("select distinct thread_id from orchestration_v2_projection_nodes where status in ('pending','starting','running','waiting') and kind != 'run'").all().map((r: any) => r.thread_id));
    for (const r of db.query("select thread_id from orchestration_v2_projection_provider_threads where json_array_length(payload_json,'$.pendingBackgroundTasks') > 0").all() as any[]) busy.add(r.thread_id);
    const last = new Map<string, any>();
    for (const r of db.query("select thread_id, status, completed_at, max(ordinal) from orchestration_v2_projection_runs group by thread_id").all() as any[]) last.set(r.thread_id, r);
    for (const r of db.query("select thread_id, title, archived_at, deleted_at, updated_at, json_extract(payload_json,'$.settledAt') settled, json_extract(payload_json,'$.snoozedUntil') snoozed, json_extract(payload_json,'$.snoozedAt') snoozedAt from orchestration_v2_projection_threads").all() as any[]) {
      const run = last.get(r.thread_id);
      const running = RUNNING.test(run?.status ?? "") || busy.has(r.thread_id);
      const parkedAt = r.deleted_at ?? r.archived_at ?? (r.snoozed && Date.parse(r.snoozed) > now ? r.snoozedAt ?? r.updated_at : r.settled);
      const since = Date.parse(parkedAt ?? run?.completed_at ?? r.updated_at);
      into.set(r.thread_id, { title: r.title ?? "", running: running && !r.deleted_at && !r.archived_at, parked: Boolean(parkedAt), since: Number.isFinite(since) ? since : now });
    }
  } finally {
    db.close();
  }
  return into;
}

function stores(): string[] {
  const homes = process.platform === "win32" ? [os.homedir()] : [os.homedir(), ...["/home", "/srv"].flatMap((d) => { try { return readdirSync(d).map((n) => path.join(d, n)); } catch { return []; } })];
  return [...new Set(homes.map((h) => path.join(h, ".t3", "userdata", "statev2.sqlite")))].filter((f) => existsSync(f));
}

function linuxSnapshot(): Proc[] {
  const hz = 100;
  const boot = Date.now() - Number(readFileSync("/proc/uptime", "utf8").split(" ")[0]) * 1000;
  const users = new Map(readFileSync("/etc/passwd", "utf8").split("\n").map((l) => l.split(":")).map((f) => [Number(f[2]), f[0]]));
  const closing = new Map<string, boolean>();
  const isClosing = (id: string) => {
    if (!closing.has(id)) { try { const f = readFileSync(`/run/systemd/sessions/${id}`, "utf8"); closing.set(id, /^STATE=closing$/m.test(f) && /^REMOTE=1$/m.test(f)); } catch { closing.set(id, false); } }
    return closing.get(id)!;
  };
  const out: Proc[] = [];
  for (const d of readdirSync("/proc")) {
    if (!/^\d+$/.test(d)) continue;
    try {
      const stat = readFileSync(`/proc/${d}/stat`, "utf8");
      const f = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      const cmd = readFileSync(`/proc/${d}/cmdline`, "utf8").replace(/\0/g, " ").trim();
      if (!cmd) continue;
      let env: string[] = [];
      try { env = readFileSync(`/proc/${d}/environ`, "utf8").split("\0"); } catch {}
      const session = /\/session-(\d+)\.scope/.exec(readFileSync(`/proc/${d}/cgroup`, "utf8"))?.[1];
      let name = stat.slice(stat.indexOf("(") + 1, stat.lastIndexOf(")"));
      try { name = path.basename(readlinkSync(`/proc/${d}/exe`)); } catch {}
      out.push({
        pid: Number(d), ppid: Number(f[1]), name, cmd,
        mb: Math.round((Number(readFileSync(`/proc/${d}/statm`, "utf8").split(" ")[1]) * 4096) / 1048576),
        born: boot + (Number(f[19]) / hz) * 1000,
        thread: env.find((e) => e.startsWith("T3CODE_THREAD_ID="))?.slice(17),
        user: users.get(statSync(`/proc/${d}`).uid),
        closedLogin: Boolean(session && isClosing(session)),
      });
    } catch {} // gone while we read it
  }
  return out;
}

/** Windows: the environment and command line live in the process's own memory (its PEB). */
async function windowsSnapshot(): Promise<Proc[]> {
  const { dlopen, ptr } = await import("bun:ffi");
  const k = dlopen("kernel32.dll", {
    CreateToolhelp32Snapshot: { args: ["u32", "u32"], returns: "u64" },
    Process32FirstW: { args: ["u64", "ptr"], returns: "i32" },
    Process32NextW: { args: ["u64", "ptr"], returns: "i32" },
    OpenProcess: { args: ["u32", "i32", "u32"], returns: "u64" },
    CloseHandle: { args: ["u64"], returns: "i32" },
    ReadProcessMemory: { args: ["u64", "u64", "ptr", "u64", "ptr"], returns: "i32" },
    GetProcessTimes: { args: ["u64", "ptr", "ptr", "ptr", "ptr"], returns: "i32" },
    K32GetProcessMemoryInfo: { args: ["u64", "ptr", "u32"], returns: "i32" },
  }).symbols;
  const nt = dlopen("ntdll.dll", { NtQueryInformationProcess: { args: ["u64", "i32", "ptr", "u32", "ptr"], returns: "i32" } }).symbols;
  const read = (h: bigint, at: bigint, n: number): Buffer | null => {
    if (!at || n <= 0) return null;
    const b = Buffer.alloc(n);
    return k.ReadProcessMemory(h, at, ptr(b), BigInt(n), null) ? b : null;
  };
  const word = (h: bigint, at: bigint) => read(h, at, 8)?.readBigUInt64LE(0) ?? 0n;
  const out: Proc[] = [];
  const snap = k.CreateToolhelp32Snapshot(2, 0);
  const e = Buffer.alloc(568);
  e.writeUInt32LE(e.length, 0);
  for (let ok = k.Process32FirstW(snap, ptr(e)); ok; ok = k.Process32NextW(snap, ptr(e))) {
    const pid = e.readUInt32LE(8);
    const p: Proc = { pid, ppid: e.readUInt32LE(32), name: e.toString("utf16le", 44).split("\0")[0], cmd: "", mb: 0, born: 0 };
    out.push(p);
    const h = BigInt(k.OpenProcess(0x0410, 0, pid)); // query + read memory; other users' and elevated processes refuse
    if (!h) continue;
    const times = Buffer.alloc(32);
    if (k.GetProcessTimes(h, ptr(times, 0), ptr(times, 8), ptr(times, 16), ptr(times, 24))) p.born = Number(times.readBigUInt64LE(0) / 10000n - 11644473600000n);
    const mem = Buffer.alloc(72);
    if (k.K32GetProcessMemoryInfo(h, ptr(mem), mem.length)) p.mb = Math.round(Number(mem.readBigUInt64LE(16)) / 1048576);
    const info = Buffer.alloc(48);
    if (nt.NtQueryInformationProcess(h, 0, ptr(info), info.length, null) === 0) {
      const params = word(h, info.readBigUInt64LE(8) + 0x20n);
      if (params) {
        const len = read(h, params + 0x70n, 2)?.readUInt16LE(0) ?? 0;
        p.cmd = read(h, word(h, params + 0x78n), len)?.toString("utf16le") ?? "";
        const size = Math.min(Number(word(h, params + 0x3f0n)), 1 << 20);
        const env = read(h, word(h, params + 0x80n), size)?.toString("utf16le").split("\0");
        p.thread = env?.find((v) => v.startsWith("T3CODE_THREAD_ID="))?.slice(17);
      }
    }
    k.CloseHandle(h);
  }
  k.CloseHandle(snap);
  return out;
}

export const snapshot = async () => (process.platform === "win32" ? windowsSnapshot() : linuxSnapshot());

/** One pass over this machine. */
export async function sweep({ kill = false } = {}) {
  const threads = new Map<string, Thread>();
  for (const f of stores()) readThreads(f, threads);
  const procs = await snapshot();
  const { ghosts, unknown } = findGhosts(procs, threads);
  const ended: Ghost[] = [];
  if (kill && ghosts.length) {
    // pids are reused: end only the same process (same start) that was judged
    const again = new Map((await snapshot()).map((p) => [p.pid, p]));
    for (const g of ghosts) {
      if (g.pid === process.pid || Math.abs((again.get(g.pid)?.born ?? -1e15) - g.born) > 1000) continue;
      try { process.kill(g.pid, "SIGKILL"); ended.push(g); } catch {}
    }
  }
  const left = ghosts.filter((g) => !ended.includes(g));
  return { at: new Date().toISOString(), host: os.hostname(), stores: stores().length, processes: procs.length, agent: procs.filter((p) => p.thread).length, ownerless: left.length, ownerlessMb: left.reduce((s, g) => s + g.mb, 0), ghosts: left, ended, unknown: unknown.length };
}

const SERVER_FILE = "/run/compute-ghosts.json";

export interface Machine { name: string; at?: string; ownerless?: number; ownerlessMb?: number; error?: string }

/** The servers to read: `"sweptServers": [{ "name", "ssh", "until"? }]` in the untracked machines.json. */
function sweptServers(): { name: string; ssh: string; until?: string }[] {
  try { return JSON.parse(readFileSync(path.join(os.homedir(), ".compute-fleet", "machines.json"), "utf8")).sweptServers ?? []; } catch { return []; }
}

/** What each server's own timer last found; a reading over 5 minutes old is no reading. */
function servers(now = Date.now()): Promise<Machine[]> {
  return Promise.all(sweptServers().filter((h) => !h.until || now < Date.parse(h.until)).map(async (h): Promise<Machine> => {
    try {
      const p = Bun.spawn(["ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=8", h.ssh, "cat", SERVER_FILE], { stdout: "pipe", stderr: "ignore", windowsHide: true, timeout: 15_000 });
      const r = JSON.parse(await new Response(p.stdout).text());
      if (now - Date.parse(r.at) > 5 * 60_000) return { name: h.name, error: `no sweep since ${r.at}` };
      return { name: h.name, at: r.at, ownerless: r.ownerless, ownerlessMb: r.ownerlessMb };
    } catch {
      return { name: h.name, error: "unreachable" };
    }
  }));
}

function install() {
  if (process.platform !== "linux" || process.getuid?.() !== 0) throw new Error("--install is for Linux, as root");
  mkdirSync("/usr/local/lib/compute", { recursive: true });
  writeFileSync("/usr/local/lib/compute/ghosts.ts", readFileSync(import.meta.path), { mode: 0o644 });
  writeFileSync("/etc/systemd/system/compute-ghosts.service", `[Unit]\nDescription=End what stopped agent threads left running\n\n[Service]\nType=oneshot\nExecStart=${process.execPath} /usr/local/lib/compute/ghosts.ts --kill --out ${SERVER_FILE}\nStandardOutput=null\nTimeoutStartSec=60\n`);
  writeFileSync("/etc/systemd/system/compute-ghosts.timer", "[Unit]\nDescription=compute ghosts, every minute\n\n[Timer]\nOnBootSec=1min\nOnUnitActiveSec=1min\nAccuracySec=5s\n\n[Install]\nWantedBy=timers.target\n");
  for (const args of [["daemon-reload"], ["enable", "--now", "compute-ghosts.timer"], ["start", "compute-ghosts.service"]]) {
    if (Bun.spawnSync(["systemctl", ...args], { stderr: "inherit" }).exitCode) throw new Error(`systemctl ${args.join(" ")} failed`);
  }
  console.log(readFileSync(SERVER_FILE, "utf8"));
}

const line = (g: Ghost) => `${String(g.pid).padStart(7)} ${g.name.padEnd(16)} ${String(g.mb).padStart(5)}MB ${String(Math.round((Date.now() - g.born) / 60_000)).padStart(5)}m  ${g.why}  [${g.title.slice(0, 40)}] ${g.cmd.replace(/\s+/g, " ").slice(0, 90)}`;

if (import.meta.main) {
  const args = process.argv.slice(2);
  if (args.includes("--install")) { install(); process.exit(0); }
  const r: Awaited<ReturnType<typeof sweep>> & { machines?: Machine[] } = await sweep({ kill: args.includes("--kill") });
  const out = args.includes("--out") ? args[args.indexOf("--out") + 1] : process.platform === "win32" ? path.join(os.homedir(), ".compute-fleet", "ghosts.json") : "";
  if (out) {
    if (process.platform === "win32") r.machines = [{ name: "PC", at: r.at, ownerless: r.ownerless, ownerlessMb: r.ownerlessMb }, ...(await servers())];
    mkdirSync(path.dirname(out), { recursive: true });
    writeFileSync(`${out}.tmp`, JSON.stringify(r), { mode: 0o644 });
    renameSync(`${out}.tmp`, out);
    if (r.ended.length) appendFileSync(`${out}.log`, r.ended.map((g) => `${r.at} ended ${line(g)}\n`).join(""));
  }
  if (args.includes("--json")) console.log(JSON.stringify(r));
  else {
    for (const g of r.ended) console.log(`ended ${line(g)}`);
    for (const g of r.ghosts) console.log(`ghost ${line(g)}`);
    console.log(`${r.ownerless} ownerless of ${r.agent} agent processes (${r.processes} total), ${r.ownerlessMb} MB; ${r.unknown} from threads this machine's T3 does not know`);
  }
  process.exit(!args.includes("--kill") && r.ownerless ? 1 : 0);
}
