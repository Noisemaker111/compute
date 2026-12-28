# Connecting Machines

Compute routes workloads across machines you own (Linux servers, secondary PCs, your workstation) and friends' PCs lent via short-lived pairing codes.

## Remote Linux Server (Bare Metal or VPS)

Choose **SSH** to run commands on a trusted server. If you already have a Fleet Hub and want a managed worker, use [node enrollment](#enroll-a-linux-worker-in-the-hub). Updating an existing CLI installation and enrolling a worker are separate operations.

### Configure non-interactive SSH

Add a host entry in `~/.ssh/config` with key-based authentication:

```sshconfig
Host my-server
  HostName 203.0.113.10
  User deploy
  IdentityFile ~/.ssh/id_ed25519
```

Verify key auth works without prompting:

```bash
ssh -o BatchMode=yes my-server "uname -a && node -v"
```

Register the server in Compute:

```bash
compute init --non-interactive --vps my-server --vps-login deploy
```

### Enroll a Linux worker in the hub

With a configured hub and SSH access, preview enrollment before installing the worker. The server needs a systemd user session. Enrollment can enable linger, install a service and provision tools.

```bash
compute node add my-server --dry-run
# After reviewing the plan
compute node add my-server
compute node
```

Use `--no-bake` to skip toolchain provisioning. Reserve `--dedicated` for servers where the fleet can use the whole machine.

### Update an existing CLI installation

The job account uses the configured SSH user and host. Set `vps.jobAlias` in your local configuration or `COMPUTE_VPS_JOB_ALIAS` for a separate SSH profile. Set `vps.hostname` or `COMPUTE_VPS_HOSTNAME` when the machine reports a different hostname.

Run the following from the source checkout. This maintenance script expects an existing `compute-agent.service` user unit, `compute` and Bun on the remote PATH, and a working systemd user manager. It updates the installed files and restarts that service. The installer leaves credentials on this machine by default. Only pass `--sync-hub` if you intend to share your local hub credentials with the trusted server. Configure any Cloudflare credentials on that server separately.

```bash
node tools/compute-pool/vps.mjs --install
```

Compare installed files and run remote CLI diagnostics without reinstalling. The installer refuses a checkout missing the server’s installed commit. Fetch the latest public history before updating.

```bash
node tools/compute-pool/vps.mjs
```

### Review Linux host protection

Run these on the Linux server. If the server reports a different name from the SSH alias, set `COMPUTE_VPS_HOSTNAME` to its hostname on that machine. Start with the inspection commands.

```bash
compute vps-guard --status
compute vps-guard --dry-run
```

**Review the effect on other users before applying.** Running `compute vps-guard --apply` as root changes host-wide systemd settings. It puts builds (`compute.slice` and `compute-pool.slice`) at `CPUWeight=idle` with a `CPUQuota`, `MemoryHigh`, hard `MemoryMax`, `MemorySwapMax=0`, and `IOWeight=50` so builds cannot starve live services or push them into swap, while setting `CPUWeight=10000` and `IOWeight=10000` on live game slices/services (`system-ark\x2dmap.slice` and running `asa-*server*.service` units) at runtime with zero restarts. On a shared host, place the worker service itself inside `compute-pool.slice` with `Nice=19` and `IOSchedulingClass=idle` before enabling `"poolWork": true` in `~/.compute-fleet/hosts.json`. Check the proposed units, account names and cgroup delegation on your host. Installing this guard is optional.

With that fence in place a game host can set `"poolWork": true`, take routed jobs and serve as a `door` runner: builds sit in an idle-weight slice with a hard memory limit and no swap, and the game units outrank them. `"poolWork": false` closes a host to routed jobs entirely.

### Windows Host Headroom (`guard-cap`)

When `main-t3-guard` (`win-supervise.exe guard`) is active, `compute-daemon` dynamically updates `limits.json` on every `pc meter` tick:

- **No game running:** ceiling `75%` / floor `30%` (leaves >=25% CPU headroom below 100% without choking normal work on brief spikes; clears CPU affinity).
- **Game running:** whole-PC target `70%`, guard ceiling `45%` / floor `15%`, and upper-half CPU affinity (`JOB_OBJECT_LIMIT_AFFINITY`) so live games keep uncontested cores.
- **Test rigs are not your game:** a game started from an `openark-accept` or `game-test-accept` folder is counted as agent work, so it does not switch the guard into gaming mode.

### Prepare toolchains

Keep remote toolchains aligned with your repositories:

```bash
compute toolchains status
compute toolchains scan
compute toolchains bake vps
# Only after reviewing the proposed changes
compute toolchains bake vps --apply
```

## Keeping disks clean

`compute clean` lists, within seconds, what this machine can give back (it marks totals `>=` when cut off at 8 s); `compute clean --apply` does it within about 12 s. What it could not reach by then it says, and the next run carries on. It is the only cleaner; over 80% full, the landing tool starts `compute clean --auto` after a run (once an hour, up to 4 minutes, in the background; log in `~/.cache/compute-clean.log`). Each user on a box cleans their own files.

From the PC, `compute clean <machine>` previews a Linux box and `compute clean <machine> --apply` cleans it: the same cleaner, sent over ssh and run at the lowest CPU and disk priority as each agent user (`ubuntu`, `t3`, `t3worker`, `checks`) it can become. It adds door runner copies of repos not run for 3 days and download caches (over 90% full also spare runner slots and blood-t3 build copies idle a day), takes temp files only after a day, and leaves (saying why) anything holding another user's files, a game save, recording or truth pack, or unpushed or uncommitted work. Preview a box with live game servers and read the list before applying.

- **Blood stores** (`<package>/.blood`): Blood never deletes an object it superseded, so one worktree grew 9 GB in a night. Every store is trimmed to 2 GB, oldest use first, active worktrees and checkouts elsewhere in the home folder included; a trimmed store builds the same bytes. On Linux the `blood` launcher also does this hourly during builds, so a store stays small on a disk that is not full. The shared cache that new worktrees start from is capped apart, at 4 GB, and identical objects are hardlinked.
- **Rebuildable leftovers:** idle Cargo targets (only folders carrying Cargo's own marks; other tools' caches such as uv or Hugging Face are never touched), runner-slot and scratch (`--db`) Blood stores idle 2 days, temp files, kept job output, and all but the newest 40 servers the Hyper MC scorer built. A folder counts as a scratch store only when it holds what Blood itself writes and nothing else, so a store with a program's data in it is never touched. If the disk is still over 80% after that, the coldest Cargo targets and scratch stores no build used for 12 hours go too (for an hour, over 90%).
- **Worktrees:** T3 worktrees whose threads are all settled and whose work is committed and either pushed or on trunk after a rebase, plus dead worktree shells. Locked ones, branches in `~/.compute-fleet/worktree-protect.txt` and ones holding saves, a database or a model file git does not have, however deep in an ignored folder, stay.
- **Windows PC:** also old app releases, unpacked frames, raw captures, the mbx cache and OpenARK test rigs, by the rules in `disk-hygiene.ts`; that part runs in the background, hourly at most, and writes to `~/.cache/compute-clean.log`.

Clean main checkouts are fast-forwarded; dirty or diverged ones are only named.

## Keeping a Windows PC smooth

**Jobs run at full speed.** A job that runs on the PC, an agent's included, runs at Normal CPU and I/O priority with no CPU cap. When the PC is busy, work that Linux can do goes to a remote box, and work that needs the PC waits for room under the ~70% whole-PC target. The trash drain below and jobs a server hands over with [`pc-job`](#one-job-on-the-pc-from-the-server-pc-job) run in the background. Linux hosts managed by `4thwall sync` (tokens-and-context) are the one exception on the server side: all logins together are held to 80% of the cores by a kernel `CPUQuota` on `user.slice`, with 3 whole cores kept back on a host that has live game maps.

**Big deletes return at once.** `trash-reaper toss <path>` renames a tree into its volume's `.trash` (`~/.trash` on the home volume) and starts a drain. `trash-reaper drain` deletes what is there at background CPU and very low I/O priority, and removes junctions as links without following them. There is no resident service: each toss starts a drain, which exits when the trash is empty. Build it with `node tools/native.mjs build trash-reaper`.

**Dev Drive and Defender.** This sets up a ReFS Dev Drive and excludes only the dev build and cache folders (`Projects`, `.cache`, `.door`, `AppData\Local\OpenARK-accept`, `.t3\worktrees`) from Defender. Run it from the repository root; it asks for administrator rights once:

```powershell
powershell -ExecutionPolicy Bypass -File tools\compute\setup-dev-drive.ps1
```

It creates `C:\DevDrive.vhdx` (grows as used, up to 300 GB) as `V:`, trusts it, mounts it at every start, and reads every setting back. `-DryRun` prints the plan, `-Check` verifies, `-Undo` removes the exclusions and the mount task. With no workers running, `-Migrate` moves worktrees and caches to `V:` and leaves junctions; each original is kept as `<folder>.pre-devdrive` until you delete it.

**Windows' own reaction to agent churn.** `tools\compute\quiet-windows.ps1` turns off the compatibility inventory service and Windows Search indexing (Explorer file search gets slower) and stops Defender scanning `AppData\Local\blood` and `kache`, after asking for administrator rights once. It records what Defender scans before and after into `~\.compute-fleet\quiet-windows.log`; `-Undo` puts back exactly what it changed. `quiet-windows.test.ps1` runs apply and undo against a fake machine.

## One job on the PC, from the server (`pc-job`)

`pc-job <command>` on the server runs one command on the Windows PC and gives back its output and exit code. It is for what needs Windows itself or its graphics card and cannot run on GitHub.

```bash
pc-job cmd /c ver
pc-job powershell -NoProfile -Command "Get-CimInstance Win32_VideoController"
tar -c scene | pc-job cmd /c "tar -xf - && render.exe scene && tar -cf - out" > out.tar   # files go in and out as a stream
```

- **One at a time.** A second caller is told no at once (exit code 69), as is one whose PC is away. Nothing waits.
- **Not during a game.** A job is refused, and a running one is stopped, with "Jon is playing" (exit code 75). `pc-job` looks at the programs that own windows; if Windows does not let it read them, that counts as a game. A game the job starts itself does not count, so start its `.exe` directly: one started through Steam belongs to Steam and stops the job.
- **Nothing is left.** Every job has a Windows Job Object of its own that its first process is created inside. Windows closes everything in it when the job ends, the connection drops or `pc-job` dies. Its folder (`%LOCALAPPDATA%\pc-job\jobs\job`, temp files included) is deleted. Work a job hands to a Windows service, such as a scheduled task or a WMI process, is outside the job object.
- **Limits.** Idle CPU priority, very low disk priority, at most 50% of the CPU and 32 GB (`serve --cpu 50 --ram-gb 32`). Windows has no such limit for the graphics card; the game rule covers it.

The PC keeps one program, `pc-job serve`, with an ssh connection it opened to the server. It has no timers while connected (ssh sends a keepalive every 15 s) and nothing listens on the PC. Measured idle on a GitHub Windows machine: about 11 MB of private memory for the two (17 MB in RAM) and at most 0.02 s of CPU in 20 s.

Install it on the PC, where `ssh t3` must reach the server without a password (otherwise put another ssh command after `serve --`):

```powershell
mkdir -Force $env:LOCALAPPDATA\pc-job
node tools\native.mjs build pc-job --out $env:LOCALAPPDATA\pc-job\pc-job.exe
Set-ItemProperty HKCU:\Software\Microsoft\Windows\CurrentVersion\Run pc-job "`"$env:LOCALAPPDATA\pc-job\pc-job.exe`" serve"
Start-Process $env:LOCALAPPDATA\pc-job\pc-job.exe serve -WindowStyle Hidden
```

And on the server, as the user the PC connects to:

```bash
cd tools/pc-job-blood && blood build --release -o ~/.local/bin/pc-job
```

`tools/pc-job-blood/prove.sh` proves all of this on a GitHub Windows machine whenever the program changes.

## Local NVIDIA GPU Broker (`compute gpu`)

On a workstation with an NVIDIA GPU, `compute gpu` runs an event-driven loopback broker (`127.0.0.1:3778`) that arbitrates VRAM across three strict tiers without polling loops or hard-coded kill lists:

- **Tier 0 — Interactive Games:** Detected by process ancestry via `pc-probe watch` (foreground window changes and kernel PID exit waits). Any game the owner starts wins immediately: loaded resident tenants receive an urgent yield, any running Tier 1 pool job is stopped, and parked tenants resume automatically when the game exits.
- **Tier 1 — On-Demand GPU Jobs:** `compute --gpu` jobs call `POST /acquire` before launching and `POST /release` on exit (or release automatically the instant their watched PID exits, even on crash). By default (`wait: true`), busy requests park in a strict event-driven FIFO queue (waking on release, holder exit, or owner-game exit; HTTP `408` if `timeoutMs` expires); `wait: false` returns HTTP `409` immediately while a game or another job holds the card.
- **Tier 2 — Resident Tenants:** Long-lived local services (such as a local model gateway) register via `POST /tenants/register` with `yieldUrl`, `resumeUrl`, and `statusUrl`. The broker persists registrations in `~/.compute-fleet/gpu-tenants.json`, asks tenants to unload before granting Tier 1/0 access, and retries resume as VRAM drains.

The broker is normally the native binary built from `tools/gpu-broker-blood/` (~7.5 MB RAM vs ~130 MB under Bun). `compute gpu start` and `install` use it when installed; `tools/gpu-broker/` is the command dispatcher and fallback. When building Blood packages natively on Windows, use `%LOCALAPPDATA%\Programs\Blood\bin\blood.exe` with `%USERPROFILE%\.xwin\splat-desktop` (leave `%USERPROFILE%\.xwin\splat` untouched) and build from a short path (such as a junction under `%USERPROFILE%\.cache\`) to avoid Windows path-length limits during emit and link.

```bash
compute gpu start
compute gpu status
compute gpu install    # Optional per-user logon entry (HKCU Run, no admin)
compute gpu stop
```

## Pair a Windows PC

Only pair with a trusted hub. The hub supplies the worker program. Review [execution boundaries](security.md#execution-boundaries) before sharing.

1. On the hub, use **Share** or run `compute pair mint`. Send the six-digit code privately. It expires after two minutes and is single-use.
2. On the Windows PC, set resource limits in [Compute Give](../apps/compute-give-blood/README.md). Keep Full PC access off, choose **Allow resource usage** and enter the code.
3. Confirm the sandbox status in the app. On the hub, check `compute pair` and `compute node` for the device and node identifiers.
4. To stop sharing, revoke in the app or run `compute pair revoke <device>` with the identifier from `compute pair`.

**Direct commands can run outside the sandbox during a timed grant.** Use `compute node run <node> --sandbox -- <cmd...>` for a sandboxed job on a paired PC. Read [Timed Full PC access](security.md#timed-full-pc-access) before changing the mode.

### Building `compute-give.exe` from Source

```powershell
cd apps/compute-give-blood
blood build --release -o build/compute-give.exe
# Output: apps/compute-give-blood/build/compute-give.exe
```

If `apps/compute-give-blood/build/compute-give.exe` exists when you run `bun run deploy` in `compute-fleet/`, the deploy script stages it automatically for your hub's `/download/compute-give.exe` endpoint.
