import assert from "node:assert/strict";
import test from "node:test";
import { findGhosts, t3Root, threadStates } from "./ghosts.mjs";

const NOW = Date.parse("2026-12-21T05:40:00Z");
const ago = (s) => NOW - s * 1000;
const iso = (s) => new Date(ago(s)).toISOString();
const WT = "C:\\Users\\me\\.t3\\worktrees";
const row = (id, p, extra = {}) => ({ thread_id: id, payload_json: JSON.stringify({ title: id, ...p }), archived_at: null, deleted_at: null, ...extra });
const threads = threadStates(
  [
    row("open", { worktreePath: `${WT}\\game\\open` }),
    row("parked", { snoozedUntil: "9999-12-31T23:59:59.000Z", snoozedAt: iso(600), worktreePath: `${WT}\\game\\parked` }),
    row("settled", { settledAt: iso(600), worktreePath: `${WT}\\Projects\\t3-x\\tools` }),
    row("just-settled", { settledAt: iso(20) }),
    row("archived", { worktreePath: `${WT}\\game\\gone` }, { archived_at: iso(3600) }),
  ],
  NOW,
);
const SESS = { "11111111-1111-1111-1111-111111111111": "open", "22222222-2222-2222-2222-222222222222": "parked", "33333333-3333-3333-3333-333333333333": "just-settled", "44444444-4444-4444-4444-444444444444": null };
const wrapper = (pid, sid, age = 900) => ({ pid, ppid: 10, name: "claude.exe", cmd: `C:\\Users\\me\\.claude\\tools\\session-job\\bin\\claude.exe --model=x --session-id=${sid}`, createdMs: ago(age), wsMb: 50 });
const procs = [
  { pid: 9, ppid: 1, name: "win-supervise.exe", cmd: `"C:\\x\\win-supervise.exe" guard --passthrough-stdio --limits-file C:\\Users\\me\\.compute-fleet\\main-t3-guard\\limits.json`, createdMs: ago(9000), wsMb: 5 },
  { pid: 8, ppid: 9, name: "conhost.exe", cmd: "conhost", createdMs: ago(9000), wsMb: 1 },
  { pid: 10, ppid: 9, name: "electron.exe", cmd: "electron.exe app", createdMs: ago(9000), wsMb: 400 },
  wrapper(20, "11111111-1111-1111-1111-111111111111"),
  wrapper(30, "22222222-2222-2222-2222-222222222222"),
  { pid: 31, ppid: 30, name: "claude.exe", cmd: "claude.exe", createdMs: ago(900), wsMb: 300 },
  { pid: 32, ppid: 31, name: "bun.exe", cmd: "bun mcp", createdMs: ago(900), wsMb: 100 },
  wrapper(40, "33333333-3333-3333-3333-333333333333"),
  wrapper(50, "44444444-4444-4444-4444-444444444444"),
  wrapper(55, "44444444-4444-4444-4444-444444444444", 20), // a session too new to judge
  // parentless
  { pid: 60, ppid: 999, name: "bun.exe", cmd: `bun ${WT}\\game\\parked\\tools\\vps.ts _mux-daemon`, createdMs: ago(900), wsMb: 136 },
  { pid: 61, ppid: 999, name: "bun.exe", cmd: `bun ${WT}\\game\\open\\tools\\vps.ts _mux-daemon`, createdMs: ago(900), wsMb: 136 },
  { pid: 62, ppid: 999, name: "bun.exe", cmd: `bun C:\\Users\\me\\Projects\\game\\tools\\vps.ts _mux-daemon`, createdMs: ago(900), wsMb: 54 },
  { pid: 63, ppid: 999, name: "ROB RUN.exe", cmd: "", createdMs: ago(900), wsMb: 3775 },
  { pid: 64, ppid: 999, name: "node.exe", cmd: `node ${WT}\\Projects\\t3-x\\other-repo\\server.js`, createdMs: ago(900), wsMb: 80 }, // a sibling checkout of a settled task folder
  { pid: 65, ppid: 999, name: "cargo.exe", cmd: `cargo test --manifest-path ${WT}\\game\\gone\\Cargo.toml`, createdMs: ago(900), wsMb: 200 },
];

test("ghosts: T3's root is the guard's server child", () => {
  assert.equal(t3Root(procs), 10);
  assert.equal(t3Root(procs.filter((p) => p.pid !== 9)), null);
});

test("ghosts: sessions and orphans of parked, settled, archived or ownerless threads, past the grace period, and nothing else", () => {
  const g = findGhosts({ procs, root: 10, threads, sessionThread: (s) => SESS[s] ?? null, now: NOW, graceMs: 60_000 });
  const got = g.map((x) => `${x.kind}:${x.pid}:${x.state}`).sort();
  assert.deepEqual(got, ["orphan:60:snoozed", "orphan:64:settled", "orphan:65:archived", "session:30:snoozed", "session:50:gone"]);
  const parked = g.find((x) => x.pid === 30);
  assert.equal(parked.procs, 3);
  assert.equal(parked.wsMb, 450);
  // never: the open thread's session (20) and mux (61), a session settled 20 s ago (40), a 20 s old session (55),
  // the owner's main checkout (62), the game (63), T3 itself (10)
});

test("ghosts: a 61 s old ghost is reported at a 60 s grace and not at 120 s", () => {
  const p = [procs[2], { ...wrapper(30, "22222222-2222-2222-2222-222222222222"), createdMs: ago(61) }];
  const at = (graceMs) => findGhosts({ procs: p, root: 10, threads, sessionThread: (s) => SESS[s] ?? null, now: NOW, graceMs }).length;
  assert.equal(at(60_000), 1);
  assert.equal(at(120_000), 0);
});

test("ghosts: Jon's Steam-launched game is never a ghost, even inside a settled session's tree or with every thread settled", () => {
  const steamGame = [
    { pid: 70, ppid: 999, name: "steam.exe", cmd: `"C:\\Program Files (x86)\\Steam\\steam.exe"`, createdMs: ago(9000), wsMb: 200 },
    { pid: 71, ppid: 70, name: "start_protected_game.exe", cmd: "start_protected_game.exe", createdMs: ago(900), wsMb: 5 },
    { pid: 72, ppid: 71, name: "ROB RUN.exe", cmd: `"C:\\Program Files (x86)\\Steam\\steamapps\\common\\Rob Run\\ROB RUN.exe"`, createdMs: ago(900), wsMb: 4300 },
  ];
  const g = findGhosts({ procs: [...procs, ...steamGame], root: 10, threads, sessionThread: (s) => SESS[s] ?? null, now: NOW, graceMs: 60_000 });
  assert.ok(!g.some((x) => [70, 71, 72].includes(x.pid)));
  // Steam under a parked session (an agent started it): the session is not reaped, because the kill would end the game.
  const underSession = steamGame.map((x) => (x.pid === 70 ? { ...x, ppid: 31 } : x));
  const g2 = findGhosts({ procs: [...procs, ...underSession], root: 10, threads, sessionThread: (s) => SESS[s] ?? null, now: NOW, graceMs: 60_000 });
  assert.ok(!g2.some((x) => x.pid === 30), "the parked session holding Steam is left alone");
});
