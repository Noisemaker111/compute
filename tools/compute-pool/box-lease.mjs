// The one hop to the Linux box: what the box looks like now and the vps lease, over the standing ssh-mux connection.
//
// Why: before this, a job asked four places before its command could leave this PC: the box's daemon (/status, 160 to
// 270 ms because it spawned systemctl, ps and sqlite), and the hub three times (/api/fleet, /api/leases, /api/routing,
// 140 to 215 ms each, about 100 ms of it between the Cloudflare edge and the Durable Object). The box answers every
// one of those questions itself in one 22 ms hop: its load, RAM and pressure from /proc, its sliders from the fleet
// worker that runs on it (the hub pushes slider changes to that worker), the routing order from compute-daemon's own
// hub socket (the hub pushes routing changes to it), and whether this job still fits beside the pool jobs there.
//
// How: one small bash process on the box per job (BOX_LEASE_SCRIPT), started the moment the CLI knows the job may go
// there. Two phases on the one channel, so the hop overlaps the job's history read instead of waiting for it:
//   1. It reads compute-daemon's GET /box on loopback (bash /dev/tcp, no fork) and prints `box <json>` (or `box -`
//      when the daemon cannot answer, an older daemon included).
//   2. It waits for one line from the runner: `take <id> <cores> <ramGb> <capCores> <capGb> <extraCores> <extraGb>`
//      (`-` for an uncapped sum). End of input instead means the job went elsewhere; the holder exits.
// Under an flock it then sums the leases whose holder process is still alive (pid + start time, so a reused pid never
// counts), checks the same sums the hub's choosePlace does (compute-fleet/shared/lease.ts: RAM against capacityGb,
// cores, each job at least 1, against capacityCores), writes its own lease file and prints `placed`, or prints
// `full: ...` and exits. A placed holder then waits on stdin: the runner ends stdin to release it; a runner that dies
// drops the mux client socket, the mux cancels the holder, and its file stops counting because its pid is gone. A
// remote job outlives its runner, so its supervisor takes the file over before the command starts (remote.mjs, same
// lock) and the job stays counted until it ends; a holder only ever removes a file that still names it. No timer,
// sweep or TTL, same as the hub's socket. Every job that runs on the box (from any machine, and `--here` on the
// box itself) takes this lease, so the box's flock is the one place vps admission happens; two runners can never both
// fit into the last cores.
import { spawn } from "node:child_process";
import { spawnViaMux } from "./ssh-mux.mjs";

/** How long the box may take to answer either phase before the job asks the hub instead (covers a mux daemon cold start). */
export const BOX_LEASE_ANSWER_MS = 8000;

export const BOX_LEASE_SCRIPT = `set -u
view=""
if { exec 8<>"/dev/tcp/127.0.0.1/\${LEASE_DAEMON_PORT:-3777}"; } 2>/dev/null; then
  printf 'GET /box HTTP/1.0\\r\\nHost: 127.0.0.1\\r\\n\\r\\n' >&8
  if IFS= read -r -t 2 status <&8 && [[ $status == HTTP/1.?" 200"* ]]; then
    while IFS= read -r -t 2 h <&8 && [ -n "\${h%$'\\r'}" ]; do :; done
    IFS= read -r -t 2 view <&8 || :
  fi
  exec 8<&-
fi
echo "box \${view:--}"
read -r verb id cores ram cc cg xc xg || exit 0
[ "$verb" = take ] || exit 0
[[ $id =~ ^[A-Za-z0-9_.-]{1,64}$ ]] || { echo "error: bad job id"; exit 3; }
[ "$cc" = - ] && cc=""
[ "$cg" = - ] && cg=""
d="\${LEASE_DIR:-/dev/shm/compute-box-leases-$UID}"
mkdir -p "$d" 2>/dev/null || { echo "error: cannot make $d"; exit 3; }
exec 9>"$d/.lock" || { echo "error: cannot open $d/.lock"; exit 3; }
flock -w 5 9 || { echo "error: lease lock busy for 5 s"; exit 3; }
rows=""
for g in "$d"/*.lease; do
  [ -e "$g" ] || continue
  if read -r p s c r _ < "$g" && read -r -a st 2>/dev/null < "/proc/$p/stat" && [ "\${st[21]}" = "$s" ]; then
    rows+="$c $r"$'\\n'
  else
    rm -f "$g"
  fi
done
verdict=$(awk -v wc="$cores" -v wg="$ram" -v cc="$cc" -v cg="$cg" -v xc="$xc" -v xg="$xg" '
  NF >= 2 { uc += ($1 > 0 ? $1 : 1); ug += $2; n++ }
  END {
    uc += xc; ug += xg; wc = (wc > 0 ? wc : 1)
    if (cg != "" && ug + wg > cg + 0) { printf "full: %g GB leased + %g GB > %g GB", ug, wg, cg; exit }
    if (cc != "" && uc + wc > cc + 0) { printf "full: %g cores leased + %g cores > %g cores", uc, wc, cc; exit }
    printf "placed %d %g %g", n, uc, ug
  }' <<< "$rows")
case "$verdict" in
  placed*)
    read -r -a me < "/proc/$$/stat"
    echo "$$ \${me[21]} $cores $ram $id" > "$d/$id.lease"
    exec 9>&-
    echo "$verdict"
    while read -r _; do :; done
    # Released, or the runner went: the file goes only while it still names this holder. A remote job's supervisor
    # that took it over (remote.mjs) keeps it until that job ends, however the runner and this holder end.
    p=
    if exec 9>"$d/.lock" && flock -w 5 9; then
      read -r p _ 2>/dev/null < "$d/$id.lease"
      [ "$p" = "$$" ] && rm -f "$d/$id.lease"
    fi
    ;;
  *) echo "$verdict" ;;
esac
`;

const num = (v) => (typeof v === "number" && Number.isFinite(v) ? String(v) : "-");

/**
 * Bash snippet embedded at the START of remote.mjs for SSH vps jobs, folding box-lease admission into the job's own
 * channel so no separate 45 ms `take` RTT is spent before shipping the script/workspace. Uses the exact same lease dir,
 * flock, /proc/<pid>/stat start-time liveness check, and awk capacity math as BOX_LEASE_SCRIPT.
 * Sets BLF (lease file path), BLC (cores), BLR (ramGb); emits __CW_${N}_LEASED or __CW_${N}_FULL and exits 69 on full.
 */
export function boxLeaseAcquireSnippet({ id, cores, ramGb, capacityCores, capacityGb, extraCores = 0, extraGb = 0 }) {
  if (!/^[\w.-]{1,64}$/.test(String(id ?? ""))) throw new Error(`box lease: bad job id ${JSON.stringify(id)}`);
  const c = Math.max(1, Math.ceil(Number(cores) || 1));
  const r = Number(ramGb) || 0;
  const cc = num(capacityCores);
  const cg = num(capacityGb);
  const xc = Number(extraCores) || 0;
  const xg = Number(extraGb) || 0;
  return `BLC=${c}; BLR=${r}
if [ $FLOCK = 1 ] && [ -r "/proc/$$/stat" ]; then
  _bld="\${LEASE_DIR:-/dev/shm/compute-box-leases-$UID}"
  if mkdir -p "$_bld" 2>/dev/null && { exec 8>"$_bld/.lock"; } 2>/dev/null && flock -w 5 8; then
    _bl_rows=""
    for _bl_g in "$_bld"/*.lease; do
      [ -e "$_bl_g" ] || continue
      if read -r _bl_p _bl_s _bl_c _bl_r _ < "$_bl_g" && read -r -a _bl_st 2>/dev/null < "/proc/$_bl_p/stat" && [ "\${_bl_st[21]}" = "$_bl_s" ]; then
        _bl_rows+="$_bl_c $_bl_r"$'\\n'
      else
        rm -f "$_bl_g"
      fi
    done
    _bl_cc=${cc === "-" ? "''" : cc}; _bl_cg=${cg === "-" ? "''" : cg}
    _bl_v=$(awk -v wc="$BLC" -v wg="$BLR" -v cc="$_bl_cc" -v cg="$_bl_cg" -v xc="${xc}" -v xg="${xg}" '
      NF >= 2 { uc += ($1 > 0 ? $1 : 1); ug += $2; n++ }
      END {
        uc += xc; ug += xg; wc = (wc > 0 ? wc : 1)
        if (cg != "" && ug + wg > cg + 0) { printf "full: %g GB leased + %g GB > %g GB", ug, wg, cg; exit }
        if (cc != "" && uc + wc > cc + 0) { printf "full: %g cores leased + %g cores > %g cores", uc, wc, cc; exit }
        printf "placed %d %g %g", n, uc, ug
      }' <<< "$_bl_rows")
    case "$_bl_v" in
      placed*)
        read -r -a _bl_me < "/proc/$$/stat"
        BLF="$_bld/$J.lease"
        echo "$$ \${_bl_me[21]} $BLC $BLR $J" > "$BLF"
        exec 8>&-
        printf '%s %s\\n' "__CW_\${N}_LEASED" "\${_bl_v#placed }"
        ;;
      full:*)
        exec 8>&-
        printf '%s %s\\n' "__CW_\${N}_FULL" "\${_bl_v#full: }"
        exit 69
        ;;
      *)
        exec 8>&-
        printf '%s %s\\n' "__CW_\${N}_FULL" "box lease admission failed: $_bl_v"
        exit 69
        ;;
    esac
  else
    printf '%s %s\\n' "__CW_\${N}_FULL" "box lease lock unavailable"
    exit 69
  fi
else
  # No flock or no /proc: nothing here can admit the job, so it does not run uncounted.
  printf '%s %s\\n' "__CW_\${N}_FULL" "box lease admission needs flock and /proc on this place"
  exit 69
fi`;
}

/** The `take` line the holder reads; an absent capacity means that sum is not capped (the hub's choosePlace does the same). */
export function takeLine({ id, cores, ramGb, capacityCores, capacityGb, extraCores = 0, extraGb = 0 }) {
  if (!/^[\w.-]{1,64}$/.test(String(id ?? ""))) throw new Error(`box lease: bad job id ${JSON.stringify(id)}`);
  return `take ${id} ${Math.max(1, Math.ceil(Number(cores) || 1))} ${Number(ramGb) || 0} ${num(capacityCores)} ${num(capacityGb)} ${Number(extraCores) || 0} ${Number(extraGb) || 0}\n`;
}

/** Spawns the holder on the box over the standing ssh-mux connection (from the PC). */
export const muxHolder = (host) => (env, signal) => spawnViaMux({ host, argv: ["bash", "-c", BOX_LEASE_SCRIPT], env, signal });
/** Spawns the holder as a child of this process (on the box itself, and in tests). */
export const localHolder = (env, signal) =>
  spawn("bash", ["-c", BOX_LEASE_SCRIPT], { env: { ...process.env, ...env }, stdio: ["pipe", "pipe", "ignore"], signal, windowsHide: true });

/**
 * Start the hop now. Returns { view, sent, take(spec), drop(), ms } (`sent`: the holder's start has left this machine):
 * - `view` resolves to compute-daemon's /box answer (load, RAM, pressure, `limits` and `routing` with whether each is
 *   live), or null when the box answered without one (no daemon, an older one, or an unreadable line); it rejects when
 *   the box could not be reached at all (mux down, no bash, no answer in answerMs).
 * - `take(spec)` asks for the lease (spec as takeLine) and resolves { type: "placed", jobs, usedCores, usedGb, ms,
 *   release() } or { type: "full", reason, ms }; it rejects when the box could not answer, so the caller can ask the hub.
 * - `drop()` lets the holder go without a lease (the job went elsewhere). Safe to call any time, and after take.
 * `holder(env, signal)` returns a ChildProcess-like { stdin, stdout, on('close'|'error'), kill() }. `env` reaches it
 * as is (LEASE_DIR and LEASE_DAEMON_PORT are its test seams).
 */
export function openBoxHop({ holder, env = {}, answerMs = BOX_LEASE_ANSWER_MS }) {
  const t0 = performance.now();
  const ac = new AbortController();
  let child;
  let buf = "";
  let phase = "view"; // view -> wait (view answered, no take yet) -> take (take sent) -> done
  let failure = null;
  let timer = null;
  let viewSettle;
  let takeSettle = null;
  const view = new Promise((resolve, reject) => (viewSettle = { resolve, reject }));
  view.catch(() => {}); // a caller that only takes still hears the failure from take()
  const kill = () => {
    try {
      child?.kill();
    } catch {}
  };
  const arm = (what) => {
    clearTimeout(timer);
    timer = setTimeout(() => fail(new Error(`box lease: no ${what} in ${answerMs} ms`), true), answerMs);
  };
  const fail = (e, killIt = false) => {
    clearTimeout(timer);
    if (phase === "done") return;
    failure = e;
    if (phase === "view") viewSettle.reject(e);
    if (phase === "take") takeSettle.reject(e);
    phase = "done";
    if (killIt) kill();
  };
  try {
    child = holder(env, ac.signal);
  } catch (e) {
    fail(e);
    return { view, sent: Promise.resolve(), take: () => Promise.reject(failure), drop() {}, get ms() { return null; } };
  }
  arm("answer");
  // Resolves once the holder's start has left this machine (the child's "spawn"), or when the view settles either way.
  const sent = new Promise((resolve) => {
    child.once?.("spawn", resolve);
    view.then(resolve, resolve);
  });
  child.on("error", (e) => fail(new Error(`box lease: ${e.message}`)));
  child.on("close", (code) => fail(new Error(`box lease: holder exited ${code} before answering${buf ? ` (${buf.trim().slice(0, 120)})` : ""}`)));
  child.stdin?.on?.("error", () => {});
  let viewMs = null;
  child.stdout.on("data", (chunk) => {
    buf += String(chunk);
    for (let nl = buf.indexOf("\n"); nl >= 0 && phase !== "done"; nl = buf.indexOf("\n")) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      const ms = performance.now() - t0;
      if (phase === "view") {
        if (!line.startsWith("box ")) return fail(new Error(`box lease: ${line.slice(0, 160) || "empty answer"}`), true);
        clearTimeout(timer);
        viewMs = ms;
        let v = null;
        try {
          v = line === "box -" ? null : JSON.parse(line.slice(4));
        } catch {}
        phase = "wait";
        viewSettle.resolve(v && typeof v === "object" ? { ...v, hopMs: Math.round(ms) } : null);
        continue;
      }
      if (phase !== "take") continue;
      clearTimeout(timer);
      const placed = /^placed (\d+) ([\d.e+-]+) ([\d.e+-]+)$/.exec(line);
      const done = (v) => {
        phase = "done";
        takeSettle.resolve(v);
      };
      if (placed) {
        let released = false;
        done({
          type: "placed",
          jobs: Number(placed[1]),
          usedCores: Number(placed[2]),
          usedGb: Number(placed[3]),
          ms: ms - takeSettle.at,
          viewMs,
          release() {
            if (released) return;
            released = true;
            try {
              child.stdin.end();
            } catch {}
          },
        });
      } else if (line.startsWith("full: ")) done({ type: "full", reason: line.slice(6), ms: ms - takeSettle.at, viewMs });
      else fail(new Error(`box lease: ${line.slice(0, 160) || "empty answer"}`), true);
    }
  });
  let taken = false;
  return {
    view,
    sent,
    get ms() {
      return viewMs;
    },
    take(spec) {
      if (taken) return Promise.reject(new Error("box lease: this hop was already used"));
      taken = true;
      let line;
      try {
        line = takeLine(spec);
      } catch (e) {
        fail(e, true);
        return Promise.reject(e);
      }
      return view.then(() => {
        if (phase !== "wait") throw failure ?? new Error("box lease: hop closed");
        return new Promise((resolve, reject) => {
          takeSettle = { resolve, reject, at: performance.now() - t0 };
          phase = "take";
          arm("lease answer");
          child.stdin.write(line);
        });
      });
    },
    drop() {
      if (taken) return;
      taken = true;
      clearTimeout(timer);
      if (phase === "view" || phase === "wait") {
        // Mid-answer: nothing is held yet, so just let it go.
        if (phase === "view") viewSettle.reject(new Error("box lease: dropped"));
        phase = "done";
        try {
          child.stdin.end();
        } catch {}
        if (viewMs == null) kill();
      }
    },
  };
}

/** Open the hop and take the lease at once (a caller that has nothing to learn from the box's view first). */
export function takeBoxLease(spec, { holder, env, answerMs } = {}) {
  return openBoxHop({ holder, env, answerMs }).take(spec);
}

/** Cores and RAM the hub knows are on vps from runners that never took a box lease (older installs), from the probe's lease list. */
export function hubOnlyVpsUse(leases = []) {
  let cores = 0;
  let gb = 0;
  for (const l of leases ?? []) {
    if (l?.place !== "vps" || /(?:^|\s)lease=box(?=\s|$)/.test(l.need ?? "")) continue;
    const legacy = /(?:^|\s)cores=(\d+(?:\.\d+)?)(?=\s|$)/.exec(l.need ?? "")?.[1];
    cores += Math.max(1, Math.ceil(Number(l.cores || legacy) || 1));
    gb += Number(l.ramGb) || 0;
  }
  return { cores, gb };
}

/**
 * Whether vps comes first in the owner's CPU order, from the routing policy alone ({ cpuOrder, disabled } or null for
 * the built-in order, where vps is first). Conservative: any enabled key ranked before vps means "not first", even a
 * fleet machine that no longer exists (place.mjs orderedPlaceKeys would drop it), so such a job takes the full path.
 */
export function vpsFirstIn(routing, defaults = null) {
  const off = new Set(routing?.disabled ?? []);
  if (off.has("vps")) return false;
  for (const k of routing?.cpuOrder ?? []) {
    if (k === "vps") return true;
    if (!off.has(k)) return false;
  }
  // Unranked by the owner: the built-in order decides (the cost order, cost-order.mjs, may put lapsing Boat hours first).
  for (const k of defaults ?? []) {
    if (k === "vps") return true;
    if (!off.has(k)) return false;
  }
  return true;
}
