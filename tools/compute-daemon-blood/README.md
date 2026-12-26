# compute-daemon (Blood)

Native Blood v0.0.19 daemon powering the Windows PC meter (`:3779`, scheduled task `compute-pc-meter`) and Linux box daemon (`:3777`).

## Fork-bomb circuit breaker (`fork_bomb.blood`)

Runs piggybacked on the existing 5-second Windows tick inside `win_tick_loop` (zero extra timers or polling):

- **Fast path:** reuses `PcMeter.procs` (already collected every 5 s by `pc-probe cpu` via `NtQuerySystemInformation`) with a reused `Vec<u64>` and allowlist cache — zero extra OS snapshots, zero `OpenProcess` calls on healthy ticks. If `pc-probe` is disabled or has exited, falls back to `cd_proc_check_fast` (reusable C open-addressed hash tables over `CreateToolhelp32Snapshot`).
- **Triggers:**
  - **Identical-binary storm:** `>= 150` simultaneous non-allowlisted processes with the same normalized basename. Only those started by the runaway are stopped (the deepest process holding more than half of them); with no single source, all of them.
  - **Recursive cycle (`A -> B -> A` or `A -> A`):** period `1..=4` repeating chain of depth `>= 8`, verified against full executable paths via `cd_proc_info` before killing (so distinct full paths never trigger).
- **Allowlist & safety:** never targets or walks past OS core (`svchost`, `conhost`, `explorer`, ...), browsers/Electron/T3 (`chrome`, `msedge`, `electron`, `t3code`, ...), games/JVM (`ShooterGame`, `factorio`, `java`, ...), compute daemons (`compute-daemon`, `pc-watch`, `pc-probe`), PID `<= 4`, `self_pid`, or `supervisor_pid`.
- **Containment:** `cd_suspend_and_kill_list` verifies `expected_start_ms` (on cycle chains), suspends every pinned offending handle first via `NtSuspendProcess` to stop spawning immediately, then terminates deepest/leaf children first (root last), with up to 2 follow-up 50 ms sweeps for newborns.
- **Logging & alerting:**
  - Appends the exact `parent -> child` chain and counts to `~/.cache/compute/fork-bomb.log` (1 MiB rotation).
  - Emits `fork_bomb.kill` to local fleet telemetry.
  - Atomically updates the `"fork-bomb"` wake entry in `~/.cache/hq/inbox.json` (60 s cooldown per `kind:name`) directly without spawning `bun`, so alerts still land if `bun.exe` was the bomb.

## Ghost sweep

Every minute the Windows daemon's sampler runs `bun ~/Projects/compute/tools/compute-pool/ghosts.ts --kill` ([what it ends](../../docs/cli.md#what-agent-threads-leave-running)).

## Testing & cutover

```sh
cd tools/compute-daemon-blood
blood test -k fork-bomb
BLOOD_RT_SCRUB=1 blood test --release
blood check
blood build --release -o ~/.local/bin/compute-daemon.new.exe
```

Unit tests simulate synthetic `A -> B -> A` cycles, 149 vs 150-proc storms, allowlisted storms, non-repeating paths, and HQ inbox updates purely in memory (zero real fork bombs spawned).
