// ghosts — agent processes that outlive their T3 thread. Check by default; --kill reaps them.
//
//   node tools/compute-pool/ghosts.mjs [--kill] [--grace-s 60] [--json]
//
// A ghost is (1) an agent session (T3's session-job wrapper and its whole tree) whose thread is snoozed (parked), settled,
// archived or deleted, or that no thread owns, or (2) a process whose parent is gone and whose command line runs from a
// T3 worktree whose threads are all in those states. Either way only once the process and the thread's state change are
// both older than the grace period (60 s). Exit 1 when ghosts are found (after --kill: when any survived).
// Never considered: anything outside T3's process tree that doesn't run from a T3 worktree (games, game servers, Steam,
// Discord, browsers, the owner's apps), T3's own server and app, and sessions of open threads. Killing a session kills its
// session-job wrapper, whose kill-on-close job takes every descendant with it.
import { execFile } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const k = (p) => String(p).replace(/\//g, "\\").replace(/\\+$/, "").toLowerCase();

/** Thread facts from T3's state DB rows: id -> {title, state, since}. state: open|snoozed|settled|archived|deleted. */
export function threadStates(rows, now = Date.now()) {
  const out = new Map();
  for (const r of rows) {
    const p = typeof r.payload_json === "string" ? JSON.parse(r.payload_json) : r.payload_json;
    const t = (x) => (x ? Date.parse(x) : NaN);
    const snoozed = p.snoozedUntil && Date.parse(p.snoozedUntil) > now;
    const [state, since] = r.deleted_at ? ["deleted", t(r.deleted_at)]
      : r.archived_at || p.archivedAt ? ["archived", t(r.archived_at ?? p.archivedAt)]
      : snoozed ? ["snoozed", t(p.snoozedAt) || t(p.updatedAt)]
      : p.settledAt ? ["settled", t(p.settledAt)]
      : ["open", NaN];
    out.set(r.thread_id, { id: r.thread_id, title: p.title ?? "", state, since: Number.isFinite(since) ? since : 0, worktree: p.worktreePath ?? null });
  }
  return out;
}

/** Game launchers: anything they started is Jon's (pc-probe.cs OwnerLaunchers holds the same list). */
export const OWNER_LAUNCHERS = /^(?:steam|start_protected_game|steamwebhelper|epicgameslauncher|battle\.net|riotclientservices|eadesktop|galaxyclient|upc)\.exe$/i;

/** The ghosts in a process snapshot. procs: [{pid, ppid, name, cmd, createdMs, wsMb}]; sessionThread(sessionId) -> thread id. */
export function findGhosts({ procs, root, threads, sessionThread, now = Date.now(), graceMs = 60_000 }) {
  const byPid = new Map(procs.map((p) => [p.pid, p]));
  const kids = new Map();
  for (const p of procs) if (p.pid !== p.ppid) (kids.get(p.ppid) ?? kids.set(p.ppid, []).get(p.ppid)).push(p);
  const tree = (pid) => {
    const out = [], seen = new Set(), stack = [pid];
    while (stack.length) {
      const id = stack.pop();
      if (seen.has(id) || !byPid.has(id)) continue;
      seen.add(id);
      out.push(byPid.get(id));
      for (const c of kids.get(id) ?? []) stack.push(c.pid);
    }
    return out;
  };
  const old = (p) => now - p.createdMs > graceMs;
  const settledLongAgo = (t) => t && t.state !== "open" && now - t.since > graceMs;
  const ghosts = [];
  for (const p of procs) {
    if (p.ppid !== root || !/\\session-job\\bin\\[^\\]+\.exe/i.test(p.cmd ?? "")) continue;
    const sid = /--(?:session-id|resume)[= ]"?([0-9a-f-]{36})/i.exec(p.cmd)?.[1];
    const tid = sid ? sessionThread(sid) : null;
    const t = tid ? threads.get(tid) : null;
    if (!old(p) || (t && !settledLongAgo(t))) continue;
    if (!t && !sid) continue; // a wrapper we can't map: leave it
    const all = tree(p.pid);
    // A session tree that holds a game launcher holds Jon's games (a launcher an agent happened to start): never a ghost.
    if (all.some((x) => OWNER_LAUNCHERS.test(x.name ?? ""))) continue;
    ghosts.push({ kind: "session", pid: p.pid, thread: tid, title: t?.title ?? "(no thread owns this session)", state: t?.state ?? "gone", procs: all.length, wsMb: all.reduce((s, x) => s + (x.wsMb || 0), 0), names: [...new Set(all.map((x) => x.name))] });
  }
  // Parentless processes running from a T3 worktree.
  const wts = [...threads.values()].filter((t) => t.worktree).map((t) => ({ ...t, key: k(t.worktree) }));
  for (const p of procs) {
    if (byPid.has(p.ppid) || !old(p)) continue;
    const cmd = k(p.cmd ?? "");
    if (!cmd.includes("\\.t3\\worktrees\\")) continue;
    const owners = wts.filter((t) => cmd.includes(t.key) || cmd.includes(`${path.win32.dirname(t.key)}\\`) && /\\.t3\\worktrees\\projects\\/.test(t.key));
    const mine = owners.filter((t) => cmd.includes(t.key));
    const set = mine.length ? mine : owners;
    if (!set.length || !set.every(settledLongAgo)) continue;
    const all = tree(p.pid);
    ghosts.push({ kind: "orphan", pid: p.pid, thread: set[0].id, title: set[0].title, state: set[0].state, procs: all.length, wsMb: all.reduce((s, x) => s + (x.wsMb || 0), 0), names: [...new Set(all.map((x) => x.name))] });
  }
  return ghosts;
}

/** T3's guarded server pid: the child of the guard (a supervisor running "guard" with the main-t3-guard limits file). */
export function t3Root(procs) {
  const guard = procs.find((p) => /supervise\.exe"?\s+guard\b/i.test(p.cmd ?? "") && /main-t3-guard/i.test(p.cmd ?? ""));
  return guard ? (procs.find((p) => p.ppid === guard.pid && !/^conhost\.exe$/i.test(p.name))?.pid ?? null) : null;
}

const run = (cmd, args) =>
  new Promise((res) => execFile(cmd, args, { encoding: "utf8", maxBuffer: 64 << 20, windowsHide: true }, (e, out, err) => res({ code: e ? (typeof e.code === "number" ? e.code : 1) : 0, out, err })));

async function snapshot() {
  const ps = "Get-CimInstance Win32_Process | ForEach-Object { [pscustomobject]@{ pid=[int]$_.ProcessId; ppid=[int]$_.ParentProcessId; name=$_.Name; cmd=$_.CommandLine; createdMs=[int64](($_.CreationDate.ToUniversalTime() - [datetime]'1970-01-01').TotalMilliseconds); wsMb=[math]::Round($_.WorkingSetSize/1MB) } } | ConvertTo-Json -Compress";
  const r = await run("powershell", ["-NoProfile", "-Command", ps]);
  if (r.code !== 0) throw new Error(`process snapshot failed: ${(r.err || "").trim().split("\n")[0]}`);
  return JSON.parse(r.out);
}

/** One pass: finds ghosts and, with kill, ends each one's process tree. Returns {ghosts, killed, failed, error?}. Never
 *  throws (the PC daemon runs it every minute). */
export async function reap({ kill = false, graceMs = 60_000, db = path.join(os.homedir(), ".t3", "userdata", "statev2.sqlite") } = {}) {
  try {
    const procs = await snapshot();
    const root = t3Root(procs);
    if (!root) return { ghosts: [], killed: [], failed: [], error: "T3's guarded server isn't running" };
    const { DatabaseSync } = await import("node:sqlite");
    const h = new DatabaseSync(db, { readOnly: true });
    let threads, prov;
    try {
      threads = threadStates(h.prepare("select thread_id, payload_json, archived_at, deleted_at from orchestration_v2_projection_threads").all());
      prov = h.prepare("select thread_id, payload_json from orchestration_v2_projection_provider_threads").all();
    } finally {
      h.close();
    }
    const sessionThread = (sid) => prov.find((r) => r.payload_json.includes(sid))?.thread_id ?? null;
    const ghosts = findGhosts({ procs, root, threads, sessionThread, graceMs });
    const killed = [], failed = [];
    if (kill)
      for (const g of ghosts) {
        const r = await run("taskkill", ["/PID", String(g.pid), "/T", "/F"]);
        (r.code === 0 ? killed : failed).push({ ...g, error: r.code === 0 ? undefined : (r.err || r.out).trim().split("\n")[0] });
      }
    return { ghosts, killed, failed };
  } catch (e) {
    return { ghosts: [], killed: [], failed: [], error: e.message };
  }
}

const describe = (g) => `${g.kind} ${g.pid} [${g.state}] ${g.title.slice(0, 70)}: ${g.procs} process(es), ${g.wsMb} MB (${g.names.slice(0, 6).join(" ")})`;

async function main(argv) {
  if (process.platform !== "win32") {
    console.error("ghosts: Windows only (T3's agent sessions run on the PC)");
    return 2;
  }
  const kill = argv.includes("--kill");
  const gi = argv.indexOf("--grace-s");
  const r = await reap({ kill, graceMs: (gi >= 0 ? Number(argv[gi + 1]) : 60) * 1000 });
  if (r.error) {
    console.error(`ghosts: ${r.error}`);
    return 2;
  }
  if (argv.includes("--json")) console.log(JSON.stringify(r));
  else if (!kill) for (const g of r.ghosts) console.log(`ghost ${describe(g)}`);
  else {
    for (const g of r.killed) console.log(`killed ${describe(g)}`);
    for (const g of r.failed) console.log(`FAILED ${describe(g)}: ${g.error}`);
  }
  if (!r.ghosts.length) console.log("no ghosts: every agent process belongs to an open thread");
  return kill ? (r.failed.length ? 1 : 0) : r.ghosts.length ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) main(process.argv.slice(2)).then((c) => (process.exitCode = c), (e) => (console.error(e.message), (process.exitCode = 2)));
