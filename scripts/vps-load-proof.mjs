#!/usr/bin/env node
// Is the VPS still usable when builds saturate it? `node scripts/vps-load-proof.mjs [--builds 4] [--secs 90] [--map TheIsland] [--json]`
//
// Two windows of the same length, idle then loaded. The load is real agent work: N parallel `cargo build --release`
// of a 519-crate workspace started as the `t3` login over plain ssh (an agent session, outside the compute pool),
// no compiler cache, every core (crates the box lacks are fetched once). In each window it measures:
//   - ssh login: wall time of a fresh `ssh my-server true` (new TCP + key exchange + session scope), every few seconds
//   - T3: one call to the T3 server on the box (curl 127.0.0.1:<--t3-port>/api/health, curl's own time), every few seconds
//   - the map: its game thread's run-delay (ms per second spent runnable but waiting for a CPU, /proc/<tid>/schedstat)
//     and the tick heartbeats arkfix writes to server-diag.jsonl every 30 s
//   - `compute top --json` in the loaded window, to check it names the builds as the top consumer and where they run
//     (with the build door, door.ts, they show as login "compute-pool")
// The builds' unit is stopped and their target dirs removed when the run ends, also on Ctrl-C; the run then checks that
// no build process outlived the unit (the door kills a pool whose origin ended).
import { spawnSync } from "node:child_process";
import { setTimeout as wait } from "node:timers/promises";

const arg = (name, dflt) => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : dflt; };
const BUILDS = Number(arg("--builds", "4"));
const SECS = Number(arg("--secs", "90"));
const MAP = arg("--map", "TheIsland");
const WORKSPACE = arg("--workspace", "/srv/t3/rune-tv-build");
const T3_PORT = Number(arg("--t3-port", "3773"));
const JSON_OUT = process.argv.includes("--json");
if (!/^[A-Za-z0-9_]+$/.test(MAP)) throw new Error("bad --map");

const ssh = (host, cmd, opts = {}) => spawnSync("ssh", ["-o", "BatchMode=yes", "-o", "ControlPath=none", host, cmd], { encoding: "utf8", maxBuffer: 64 << 20, ...opts });
const must = (r, what) => { if (r.status !== 0) throw new Error(`${what} failed (${r.status}): ${r.stderr}`); return r.stdout.trim(); };

const DIAG = `/srv/ark/maps/${MAP}/server-diag.jsonl`;
const GT = must(ssh("vps", `for p in $(cat /sys/fs/cgroup/system.slice/system-ark*map.slice/ark-map@${MAP}.service/cgroup.procs); do [ "$(cat /proc/$p/comm)" = ShooterGameServ ] && echo $p; done | head -1`), "find game thread");
if (!/^\d+$/.test(GT)) throw new Error(`no ShooterGameServer in ark-map@${MAP}.service`);
const sched = () => must(ssh("vps", `cut -d' ' -f1,2 /proc/${GT}/schedstat; date +%s%N; wc -l < ${DIAG}`), "schedstat").split("\n");

function t3CallMs() {
  const r = ssh("vps", `curl -s -o /dev/null -m 30 -w '%{http_code} %{time_total}' http://127.0.0.1:${T3_PORT}/api/health`, { timeout: 60_000 });
  const [code, secs] = r.stdout.trim().split(" ");
  return code === "200" ? Math.round(Number(secs) * 1000) : null;
}

const stats = (xs) => {
  const ok = xs.filter((x) => x != null).sort((a, b) => a - b);
  return { n: xs.length, failed: xs.length - ok.length, p50: ok[ok.length >> 1], max: ok[ok.length - 1] };
};

function loginMs() {
  const t0 = performance.now();
  const r = ssh("vps", "true", { timeout: 60_000 });
  return r.status === 0 ? Math.round(performance.now() - t0) : null;
}

async function window(label, during) {
  const [s0, n0, l0] = sched();
  const logins = [];
  const t3 = [];
  let top = null;
  const end = Date.now() + SECS * 1000;
  while (Date.now() < end) {
    logins.push(loginMs());
    t3.push(t3CallMs());
    if (during && !top && Date.now() > end - SECS * 500) top = during();
    await wait(4000); // watch-run: ok — a fixed measurement window; each tick is one ssh login sample
  }
  const [s1, n1, l1] = sched();
  const [cpu0, delay0] = s0.split(" ").map(Number), [cpu1, delay1] = s1.split(" ").map(Number);
  const secs = (Number(n1) - Number(n0)) / 1e9;
  const beats = must(ssh("vps", `sed -n '${Number(l0) + 1},${l1}p' ${DIAG} | grep '"kind":"heartbeat"'`), "heartbeats").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  return {
    label, secs: Math.round(secs),
    ssh: stats(logins), t3: stats(t3),
    gameThread: { cpuMsPerS: +((cpu1 - cpu0) / 1e6 / secs).toFixed(1), waitMsPerS: +((delay1 - delay0) / 1e6 / secs).toFixed(1) },
    ticks: beats.map((b) => ({ hz: b.tick_hz, mean: b.mean_ms, p99: b.p99_ms, gapMax: b.gap_max_ms })),
    top,
  };
}

// The builds run as one transient systemd --user service: stopping the unit kills every cargo and rustc in its cgroup
// (a process-group kill missed them once and they ran on for ~10 min). RuntimeMaxSec ends it even if this script is
// killed hard and never reaches its cleanup.
const UNIT = "vps-load-proof";
const USERCTL = "XDG_RUNTIME_DIR=/run/user/$(id -u)";
const loadCmd = `${USERCTL} systemd-run --user --unit=${UNIT} --collect -p RuntimeMaxSec=${SECS * 2 + 120} -p WorkingDirectory=${WORKSPACE} ` +
  `bash -c 'for i in $(seq 1 ${BUILDS}); do RUSTC_WRAPPER= CARGO_TARGET_DIR=/tmp/vps-load-proof-$i cargo build --release -q >/tmp/vps-load-proof-$i.log 2>&1 & done; wait'`;
// Counts build processes by their target dir, wherever they run (the unit, or the door's pool).
const COUNT = `pgrep -u t3 -fc 'vps-load-proof-[0-9]' || true`;
const stopCmd = `${USERCTL} systemctl --user stop ${UNIT}.service 2>/dev/null; ${USERCTL} systemctl --user is-active ${UNIT}.service; echo "build processes left: $(${COUNT})"; rm -rf /tmp/vps-load-proof-*`;

const idle = await window("idle");
must(ssh("t3", `${USERCTL} systemctl --user stop ${UNIT}.service 2>/dev/null; ${loadCmd}`), "start builds");
const stop = () => process.stderr.write(`builds stopped: ${ssh("t3", stopCmd).stdout.trim().replace(/\n/g, "; ")}\n`);
process.on("SIGINT", () => { stop(); process.exit(130); });
let load;
try {
  await wait(20_000); // watch-run: ok — let cargo fan out to every core before the loaded window starts
  // No compilers running means no load: say why instead of reporting an idle box as "under load".
  const tasks = Number(must(ssh("t3", COUNT), "count build processes")) || 0;
  if (tasks < BUILDS) throw new Error(`the builds are not running (${tasks} tasks):\n` + ssh("t3", "tail -n 5 /tmp/vps-load-proof-*.log").stdout);
  load = await window("load", () => {
    const r = spawnSync(process.execPath, [new URL("../tools/compute.mjs", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1"), "top", "vps", "--json", "--window", "3"], { encoding: "utf8", maxBuffer: 64 << 20 });
    if (r.status !== 0) return { error: r.stderr.trim() };
    const t = JSON.parse(r.stdout);
    return {
      cpuBusyCores: +t.logins.reduce((s, x) => s + (x.cores ?? 0), 0).toFixed(1), load: t.host.load, swapUsedGb: +(t.host.swapUsed / 2 ** 30).toFixed(1),
      logins: t.logins.slice(0, 3).map((x) => `${x.name} ${x.cores?.toFixed(1)}`),
      units: [...t.units].sort((a, b) => (b.cores ?? 0) - (a.cores ?? 0)).slice(0, 3).map((x) => `${x.login}/${x.name} ${x.cores?.toFixed(1)}`),
      procs: t.procs.slice(0, 3).map((p) => `${p.comm} ${p.cores.toFixed(1)}`),
    };
  });
} finally {
  stop();
}

const result = { map: MAP, builds: BUILDS, idle, load };
if (JSON_OUT) console.log(JSON.stringify(result, null, 2));
else {
  for (const w of [idle, load]) {
    console.log(`${w.label}: ssh login p50 ${w.ssh.p50} ms, max ${w.ssh.max} ms (${w.ssh.n} logins, ${w.ssh.failed} failed); T3 call p50 ${w.t3.p50} ms, max ${w.t3.max} ms (${w.t3.failed} failed); ${MAP} game thread on CPU ${w.gameThread.cpuMsPerS} ms/s, waiting for a CPU ${w.gameThread.waitMsPerS} ms/s; ticks ${w.ticks.map((t) => `${t.hz} Hz mean ${t.mean} p99 ${t.p99} gap ${t.gapMax}`).join(" | ") || "none"}`);
  }
  console.log("compute top during load:", JSON.stringify(load.top));
}
