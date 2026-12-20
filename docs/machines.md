# Connecting Machines

Compute routes workloads across machines you own (Linux servers, secondary PCs, your workstation's sandbox) and friends' PCs lent via short-lived pairing codes.

## Remote Linux Server (Bare Metal or VPS)

A remote Linux machine is usually the highest-leverage CPU offload target: fast NVMe, persistent caches, zero cold-boot wait, and sub-100 ms dispatch over Compute's multiplexed SSH relay.

### 1. Configure Non-Interactive SSH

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

### 2. Install Compute on the Linux Host

The job account uses the configured SSH user and host. Set `vps.jobAlias` in your local configuration or `COMPUTE_VPS_JOB_ALIAS` for a separate SSH profile. Set `vps.hostname` or `COMPUTE_VPS_HOSTNAME` when the machine reports a different hostname.

Install the CLI, pool modules, telemetry daemon, and disk hygiene script on an already provisioned server. The installer leaves credentials on this machine by default. Only pass `--sync-hub` if you intend to share your local hub credentials with the trusted server. Configure any Cloudflare credentials on that server separately.

```bash
node tools/compute-pool/vps.mjs --install
```

Verify the remote installation stays in sync with your local checkout (dry check, no writes):

```bash
node tools/compute-pool/vps.mjs
```

### 3. Enable Fluid `SCHED_IDLE` Sharing (`compute vps-guard`)

If your Linux server also runs latency-sensitive services (web apps, databases, game servers), install Compute's work-conserving cgroup v2 guard so pool jobs consume 100% of idle CPU without starving host services:

```bash
# Inspect current kernel cgroup and PSI state
compute vps-guard --status

# Preview the systemd slice units without changing anything
compute vps-guard --dry-run

# Apply the systemd units (requires root on the Linux host)
compute vps-guard --apply
```

How `vps-guard` works:

- Local and SSH pool jobs run inside `compute-pool.slice` with `CPUWeight=idle` (kernel `SCHED_IDLE`) and a lower I/O weight (`IOWeight=10`) when I/O delegation is enabled.
- No artificial core caps are imposed unless you explicitly set core or RAM sliders on the Fleet Hub dashboard.
- Compute reads `system.slice` Pressure Stall Information (PSI) for CPU, memory, and I/O alongside live CPU load and active leases. When host services feel pressure, new pool jobs automatically spill over to other machines or cloud burst providers.
- Game host share (`tools/compute-pool/host-share.mjs`): `--apply` also makes every login slice (`user-<uid>.slice`) idle-weight except the game logins (`GAME_LOGINS`), so agent shells, other servers and builds only use CPU the game servers leave. The daemon splits host CPU from cgroup `cpu.stat` into game, measurement, system and idle-slice cores over 10 s; a new job that would push idle-slice work past the cores games leave (less one core) goes elsewhere with the reason `game host share full`. `compute status` prints the split and the jobs moved off.

### 4. Pre-Bake Toolchains

Keep remote toolchains aligned with your repositories:

```bash
compute toolchains status
compute toolchains scan
compute toolchains bake vps --apply
```

## Windows Local Sandbox (`compute pc-sandbox`)

On Windows, `compute pc-sandbox` runs an isolated standalone T3 server (`t3 serve`, with its own `T3CODE_HOME`) inside a single kill-on-close Windows Job Object so agent sessions cannot leak ghost processes or run unchecked on your desktop:

```bash
# Start the sandbox daemon (detached from the caller's job)
compute pc-sandbox start --cpu-pct 80 --ram-mb 24576

# Check live CPU, RAM, active processes, and hub telemetry
compute pc-sandbox status

# Hot-update Job Object limits without restarting
compute pc-sandbox limits --cpu-pct 60 --ram-mb 16384

# Suspend or resume all processes inside the sandbox
compute pc-sandbox pause
compute pc-sandbox resume

# Tear down the entire sandbox (<1 ms, 0 survivors)
compute pc-sandbox stop

# Optional: register a per-user logon entry (HKCU Run, no admin)
compute pc-sandbox install
```

### Dedicated Account Isolation (`--user compute-agent`)

For stronger OS-level isolation on Windows (preventing sandboxed code from reading your personal profile or opening your other processes while preserving normal Node/Bun stdio pipes), provision a standard local account once and launch the sandbox under it:

```bash
# Dry-run the account plan first
compute pc-sandbox setup-user

# Create the standard local account (single UAC prompt)
compute pc-sandbox setup-user --apply

# Verify all 5 isolation checks live
compute pc-sandbox prove-user-wall

# Start the sandbox under the isolated account
compute pc-sandbox start --user compute-agent
```

## Local NVIDIA GPU Broker (`compute gpu`)

On a workstation with an NVIDIA GPU, `compute gpu` runs an event-driven loopback broker (`127.0.0.1:3778`) that arbitrates VRAM across three strict tiers without polling loops or hard-coded kill lists:

- **Tier 0 — Interactive Games:** Detected by process ancestry via `pc-probe watch` (foreground window changes and kernel PID exit waits). Any game the owner starts wins immediately: loaded resident tenants receive an urgent yield, any running Tier 1 pool job is stopped, and parked tenants resume automatically when the game exits.
- **Tier 1 — On-Demand GPU Jobs:** `compute --gpu` jobs call `POST /acquire` before launching and `POST /release` on exit (or release automatically the instant their watched PID exits, even on crash). Returns HTTP `409` while a game or another job holds the card.
- **Tier 2 — Resident Tenants:** Long-lived local services (such as a local model gateway) register via `POST /tenants/register` with `yieldUrl`, `resumeUrl`, and `statusUrl`. The broker persists registrations in `~/.compute-fleet/gpu-tenants.json`, asks tenants to unload before granting Tier 1/0 access, and retries resume as VRAM drains.

```bash
compute gpu start
compute gpu status
compute gpu install    # Optional per-user logon entry (HKCU Run, no admin)
compute gpu stop
```

## Friend Sharing (`compute-give.exe`)

Friends can lend spare CPU/GPU capacity to your Fleet Hub with zero setup, zero admin rights, and one-click revocation.

### 1. Owner Mints a Pairing Code

In your Fleet Hub dashboard, click **Share / Invite** and mint a **6-digit pairing code**. Each code is:

- Valid for **2 minutes**
- **Single-use**
- Burned after **3 wrong attempts**

### 2. Friend Connects with `compute-give.exe`

`compute-give.exe` is a single standalone Windows executable (built from `apps/compute-give/` via `cargo build --release` and optionally served from your Fleet Hub at `/download/compute-give.exe`).

1. On first launch (**Not allowed** state), `compute-give.exe` makes **zero network requests**, spawns **zero child processes**, and writes **zero worker files**.
2. The friend sets their preferred CPU/GPU/temperature limits, clicks **Allow resource usage**, and types the 6-digit code.
3. The app redeems the code at `POST <hub>/api/pair/redeem`, seals the returned per-device token (`cg_...`) using Windows DPAPI (`%LOCALAPPDATA%\ComputeGive\pairing.dpapi`), fetches `<hub>/worker.mjs` (plus a SHA-256-verified Node runtime if Node 22+ is not installed), and launches the worker inside a kill-on-close Job Object.
4. Every remote job runs strictly inside a zero-capability Windows AppContainer (`--wall`) + Job Object. The window displays **Sandbox Wall ON** only when the worker confirms `"wall": true`.
5. Clicking **Revoke access** stops all active jobs immediately, terminates the worker tree, deletes `pairing.dpapi`, and notifies the hub so the device token can never reconnect.

To point `compute-give.exe` at your self-hosted Fleet Hub, set `COMPUTE_HUB_URL=https://compute.example.com` (plain `http://` is permitted only for `127.0.0.1` / `localhost`).

### Building `compute-give.exe` from Source

```powershell
cd apps/compute-give
cargo build --release
# Output: apps/compute-give/target/release/compute-give.exe
```

If `apps/compute-give/target/release/compute-give.exe` exists when you run `bun run deploy` in `compute-fleet/`, the deploy script stages it automatically for your hub's `/download/compute-give.exe` endpoint.
