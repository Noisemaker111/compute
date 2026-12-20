// games.ts — who is playing: classifies `pc-probe watch` process tables into the owner's own games (Tier 0 on the RTX 3070) vs games an agent, Compute or a GPU lease started, by process ancestry, never by a game's name alone.
//
// A process is a game when it owns a visible titled window and its exe lives in a game library (any Steam library's
// steamapps\common, Epic, GOG, Xbox, Riot, EA, Ubisoft, Battle.net folders) or is one of pc-probe's KnownGames. Whether
// it is *the owner's* is decided only by its parent chain: if any ancestor (or the process itself) is an agent/Compute root
// (claude, codex, opencode, agy, T3 Code, pc-sandbox, worker-exec, compute-give) or a Tier 1 lease PID, an agent started
// it. So ArkAscended.exe launched by `bun client-seed/verify-launch.ts` under an agent is not the owner playing, the same exe
// launched from Steam or Explorer is, and a headless arkascendedserver.exe (no window) is never a game at all.
// A parent link counts only while the parent was created before the child (a dead parent's PID can be reused), and a
// process once seen under an agent stays the agent's for its whole life (`AgentMemory`), even after its launcher exits.
// Known gap: an agent that starts a game *through* Steam (steam://rungameid) hands it to the owner's Steam, so it looks like the owner's.

/** One row of `pc-probe watch`'s table: [pid, ppid, exe name, created Unix ms (0 unknown), visible titled window, exe path | null]. */
export type ProcRow = [number, number, string, number, boolean, string | null];
export type Proc = { pid: number; ppid: number; name: string; created: number; visible: boolean; path: string | null };
export type Game = { pid: number; name: string; path: string | null; created: number };
export type Classified = { owner: Game[]; agent: Array<Game & { why: string }> };

export const rowToProc = (r: ProcRow): Proc => ({ pid: r[0], ppid: r[1], name: r[2], created: r[3], visible: r[4], path: r[5] });

/** Agent and Compute process names: anything they start is theirs, not the owner's. */
export const AGENT_ROOTS = new Set(
  ["claude.exe", "codex.exe", "opencode.exe", "agy.exe", "pc-sandbox-supervisor.exe", "worker-exec.exe", "compute-give.exe"].map((s) => s.toLowerCase()),
);
const AGENT_ROOT_PATTERNS = [/^t3 code\b.*\.exe$/i];
export const isAgentRoot = (name: string) => AGENT_ROOTS.has(name.toLowerCase()) || AGENT_ROOT_PATTERNS.some((re) => re.test(name));

/** pc-probe.cs KnownGames (games outside any library folder); keep in step with it. */
export const KNOWN_GAMES = new Set(
  ["marathon.exe", "shootergame.exe", "factorio.exe", "subnautica2.exe", "subnautica.exe", "borderlands2.exe", "rob run.exe", "simulator.exe", "cs2.exe", "valorant-win64-shipping.exe", "eldenring.exe", "helldivers2.exe"],
);

/** Folder markers of game libraries (matched case-insensitively against the exe path with \ separators). */
export const LIBRARY_MARKERS = [
  "\\steamapps\\common\\",
  "\\epic games\\",
  "\\gog games\\",
  "\\gog galaxy\\games\\",
  "\\xboxgames\\",
  "\\riot games\\",
  "\\ea games\\",
  "\\ubisoft game launcher\\games\\",
  "\\battle.net\\",
];

export function isGame(p: Proc, extraLibraries: string[] = []): boolean {
  if (!p.visible) return false;
  if (KNOWN_GAMES.has(p.name.toLowerCase())) return true;
  if (!p.path) return false;
  const lo = p.path.replace(/\//g, "\\").toLowerCase();
  return LIBRARY_MARKERS.some((m) => lo.includes(m)) || extraLibraries.some((d) => lo.startsWith(d.replace(/\//g, "\\").toLowerCase().replace(/\\?$/, "\\")));
}

/** Remembers processes (pid + creation time) already seen under an agent or a lease, so a game whose launcher exited stays the agent's. */
export class AgentMemory {
  private seen = new Map<string, string>();
  static key = (p: { pid: number; created: number }) => `${p.pid}@${p.created}`;
  get(p: { pid: number; created: number }) {
    return this.seen.get(AgentMemory.key(p));
  }
  set(p: { pid: number; created: number }, why: string) {
    this.seen.set(AgentMemory.key(p), why);
  }
  /** Drops entries for processes not in this table (they exited). */
  prune(live: Proc[]) {
    const keep = new Set(live.map(AgentMemory.key));
    for (const k of this.seen.keys()) if (!keep.has(k)) this.seen.delete(k);
  }
}

/** The parent chain of `pid`, itself first, stopping at a missing parent, a PID cycle, or a parent created after its child (reused PID). */
export function ancestry(byPid: Map<number, Proc>, pid: number): Proc[] {
  const out: Proc[] = [];
  const seen = new Set<number>();
  let cur = byPid.get(pid);
  while (cur && !seen.has(cur.pid)) {
    out.push(cur);
    seen.add(cur.pid);
    if (!cur.ppid || cur.ppid === cur.pid) break;
    const parent = byPid.get(cur.ppid);
    if (!parent) break;
    if (parent.created && cur.created && parent.created > cur.created) break;
    cur = parent;
  }
  return out;
}

/** Why an agent owns this process (an agent root or lease PID in its chain), or null when nothing but the owner could have started it. */
export function agentOwner(chain: Proc[], leasePids: ReadonlySet<number>): string | null {
  for (const a of chain) {
    if (leasePids.has(a.pid)) return `under GPU lease pid ${a.pid}`;
    if (isAgentRoot(a.name)) return `under ${a.name} (pid ${a.pid})`;
  }
  return null;
}

export function classify(
  procs: Proc[],
  { leasePids = new Set<number>(), extraLibraries = [], memory }: { leasePids?: ReadonlySet<number>; extraLibraries?: string[]; memory?: AgentMemory } = {},
): Classified {
  const byPid = new Map(procs.map((p) => [p.pid, p]));
  const out: Classified = { owner: [], agent: [] };
  memory?.prune(procs);
  // Every process's owner is remembered (not just games), so a launcher's child that only later opens its game window
  // still traces back to the agent after the launcher exits. An ancestor remembered as the agent's counts as well.
  for (const p of procs) {
    const chain = ancestry(byPid, p.pid);
    const why = agentOwner(chain, leasePids) ?? chain.map((a) => memory?.get(a)).find(Boolean) ?? null;
    if (why) memory?.set(p, why);
    if (!isGame(p, extraLibraries)) continue;
    const game: Game = { pid: p.pid, name: p.name, path: p.path, created: p.created };
    if (why) out.agent.push({ ...game, why });
    else out.owner.push(game);
  }
  return out;
}
