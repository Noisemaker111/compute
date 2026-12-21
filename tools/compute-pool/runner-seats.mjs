// Door runner seats: one count of the heavy work on a box that is also a door runner (tokens-and-context tools/door).
//
// Why: the 12-core door runner ran at load 38-50 with compute's jobs (388 on 2026-12-21, Rust builds among them) running
// beside the door's own runs, and neither could see the other, so a door went over its 60 s budget on load it never
// counted. The door keeps its seats in ~/door/.runner: <n>.lock per door run (a dir holding the door's pid), and a
// `seats` file it writes on every run, "<seats> <door cpus> <cores per seat>". A compute job that lands on such a box
// takes seats there too, as job-<id>.lock (pid, seats), so door and compute share one count.
//
// Since 14:20Z 2026-12-21 a door runner takes no compute job at all (FULL; COMPUTE_JOBS_ON_DOOR_RUNNER=1 undoes it).
// With it on, doors come first: a job takes seats only while doors and jobs together leave one seat free, so a door always finds
// one, and the door counts job seats before it takes its own. A job that does not fit answers FULL (exit 69) before
// anything is sent, and compute places it elsewhere. A seated job runs on the door's cpus (taskset; placement, never a
// priority or a CPU cap), since that is what its seats stand for. A box with no seats file is not a door runner and
// nothing changes there.

/**
 * Bash for the START of remoteScript: sets RSD (the job's seat dir, held until the command ends) and RSC (the door's
 * cpus), or prints __CW_<N>_FULL and exits 69. Needs J, N and FLOCK from the script; `cores` is what the job uses.
 * Liveness is the holder's pid (kill -0, same user); a dead job's seat is removed, a dead door's is the door's to take.
 * A test run (COMPUTE_ALLOW_REAL_CLOUD=0, which never reaches a real remote over ssh) skips the box's live seats.
 */
export function runnerSeatSnippet(cores = 1) {
  const c = Math.max(1, Math.ceil(Number(cores) || 1));
  return `RSD=; RSC=
_rs_d="\${DOOR_RUNNER_DIR:-$HOME/door/.runner}"
# A test run (COMPUTE_ALLOW_REAL_CLOUD=0) never takes the box's live seats unless it names its own seat dir.
[ -z "\${DOOR_RUNNER_DIR:-}" ] && [ "\${COMPUTE_ALLOW_REAL_CLOUD:-}" = 0 ] && _rs_d=/nonexistent
# A door runner runs doors only (2026-12-21 14:20Z: 2 doors and 1 compute job held the door runner's 3 seats, and the next two
# hq-ops doors failed "full" with half their budget left): every job there answers FULL and is placed elsewhere.
# COMPUTE_JOBS_ON_DOOR_RUNNER=1 brings back the shared count below (doors first, one seat always kept for a door).
if [ -r "$_rs_d/seats" ] && [ "\${COMPUTE_JOBS_ON_DOOR_RUNNER:-0}" != 1 ]; then
  printf '%s %s\\n' "__CW_\${N}_FULL" "door runner: doors only, so compute places this job on another box"
  exit 69
fi
if [ -r "$_rs_d/seats" ]; then
  _rs_n=; _rs_cpus=; _rs_per=
  read -r _rs_n _rs_cpus _rs_per _ < "$_rs_d/seats" 2>/dev/null
  [[ "$_rs_per" =~ ^[0-9]+$ ]] && [ "$_rs_per" -gt 0 ] || _rs_per=4
  if ! [[ "$_rs_n" =~ ^[0-9]+$ ]] || [ $FLOCK = 0 ] || ! { exec 7>"$_rs_d/.compute.lock"; } 2>/dev/null || ! flock -w 5 7; then
    printf '%s %s\\n' "__CW_\${N}_FULL" "door runner seats unreadable here (needs flock and $_rs_d/seats)"
    exit 69
  fi
  _rs_w=$(( (${c} + _rs_per - 1) / _rs_per ))
  _rs_used=0
  for _rs_l in "$_rs_d"/*.lock; do
    [ -d "$_rs_l" ] || continue
    _rs_p=; read -r _rs_p < "$_rs_l/pid" 2>/dev/null
    case "\${_rs_l##*/}" in
      job-*)
        if [ -n "$_rs_p" ] && kill -0 "$_rs_p" 2>/dev/null; then _rs_s=1; read -r _rs_s < "$_rs_l/seats" 2>/dev/null; _rs_used=$(( _rs_used + \${_rs_s:-1} )); else rm -rf "$_rs_l"; fi ;;
      *) { [ -z "$_rs_p" ] || kill -0 "$_rs_p" 2>/dev/null; } && _rs_used=$(( _rs_used + 1 )) ;;
    esac
  done
  # Untagged work (an agent's vitest or cargo run straight over ssh, the fleet worker's hub jobs) fills seats too: the
  # door measures it (door.mjs untagged-seats: 250 ms of this user's CPU) and both count it.
  _rs_u=0; _rs_b="\${DOOR_UNTAGGED_CMD:-$_rs_d/../.bin/door.mjs}"
  if [ -r "$_rs_b" ] && command -v node >/dev/null 2>&1; then _rs_u=$(timeout 5 node "$_rs_b" untagged-seats 2>/dev/null); [[ "$_rs_u" =~ ^[0-9]+$ ]] || _rs_u=0; fi
  _rs_used=$(( _rs_used + _rs_u ))
  if [ $(( _rs_used + _rs_w )) -gt $(( _rs_n - 1 )) ]; then
    exec 7>&-
    printf '%s %s\\n' "__CW_\${N}_FULL" "door runner seats: $_rs_used of $_rs_n held ($_rs_u by untagged work) and this job needs $_rs_w; a door run always keeps one (doors first)"
    exit 69
  fi
  RSD="$_rs_d/job-$J.lock"
  rm -rf "$RSD"; mkdir "$RSD" && printf '%s\\n' "$$" > "$RSD/pid" && printf '%s\\n' "$_rs_w" > "$RSD/seats" || RSD=
  exec 7>&-
  [ "$_rs_cpus" = - ] || RSC=$_rs_cpus
fi`;
}

/** Bash for the supervisor, before the command starts: the seat is held by the supervisor's own pid from here on. */
export const RUNNER_SEAT_TAKEOVER = `[ -z "$RSD" ] || printf '%s\\n' "$BASHPID" > "$RSD/pid"`;
/** Bash for the supervisor, once the command is over (and on its early exits): the seat goes back at once. */
export const RUNNER_SEAT_RELEASE = `[ -z "$RSD" ] || rm -rf "$RSD"`;
/** Bash after RUN is built: a seated job runs on the door's cpus. */
export const RUNNER_SEAT_PIN = `if [ -n "$RSC" ] && command -v taskset >/dev/null 2>&1; then RUN=(taskset -c "$RSC" "\${RUN[@]}"); fi`;
