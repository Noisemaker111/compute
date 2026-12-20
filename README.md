# Compute

> **Early / unfinished work in progress.** Built out of frustration trying to run multiple coding agents and heavy Rust/TS builds without lagging a gaming PC or fighting Windows-vs-Linux quirks. Rough around the edges, actively changing — sharing early to see if other people need this and to welcome contributors.

Run a build, test, or GPU job on another machine from the terminal you already use. Compute syncs your working tree (including uncommitted edits), abstracts away OS differences, streams output live, and brings back changed files and artifacts. Run locally first, then connect a Linux box, a friend's PC, or optional cloud accounts (Boat.dev, Colab, GCP Spot). The dashboard and cloud accounts are optional.

```bash
compute test --dry-run    # See what this repository would run
compute test --here       # Run it on this machine
compute why last          # See placement and timing
```

## Install the CLI

**Prerequisites:** Node.js 22.6+ and Git (optional: Bun 1.2+ for self-hosting the Fleet Hub and running TypeScript subcommands).

**macOS / Linux:**

```bash
curl -fsSL https://raw.githubusercontent.com/Noisemaker111/compute/main/install.sh | bash
```

**Windows (PowerShell, no admin required):**

```powershell
irm https://raw.githubusercontent.com/Noisemaker111/compute/main/install.ps1 | iex
```

**Or from a local clone:**

```bash
git clone https://github.com/Noisemaker111/compute.git compute
cd compute
# Windows:  .\install.ps1 -From .
# macOS/Linux:  ./install.sh --from .
# Or link directly with npm / bun:
npm link   # or: bun link
```

### Initialize and verify

```bash
compute init
compute doctor
```

`compute init` creates `~/.compute-fleet/config.json` with your server alias, optional Fleet Hub URL, and optional cloud settings. `compute doctor` verifies local runtimes, SSH connectivity, hub reachability, and sandbox readiness.

### Run a first job

```bash
# Try a local command without a server or cloud account
compute --here -- echo "hello from compute"

# Auto-discover and route your repo's test suite off your PC first
compute test --dry-run
compute test

# Route any build or command by capability, not hostname
compute cargo build --release
compute --gpu=16 -- python train.py

# Inspect live pool status and why the last job landed where it did
compute status --fast
compute why last

# See what a running job is doing: last output line, its age, CPU and RSS; follow its live output from any shell
compute ps
compute tail last -f
```

Put compute options before the program. Use `--` to run a program that shares a compute command name. For example, `compute node` lists machines and `compute -- node --help` asks Node for help.

Pass separate arguments for ordinary commands. For a pipeline, pass one quoted Bash line, such as `compute 'make 2>&1 | tee build.log | tail -20'`. Compute keeps the filters and uses Bash `pipefail`, so a failing build still fails the job. A pipe outside the quotes runs in your calling shell. Use `compute --file build.sh` for multiline Bash. On Windows use `compute` from PowerShell so the native launcher handles quoting.

Use `compute --dry-run <command>` to preview placement and `compute why last` to see where a job ran, what command changed and how it exited.

Before sending a job off your machine, review [what gets synced](docs/security.md) and [connect a machine](docs/machines.md). Only send code to hosts you trust. `--no-paid` excludes GCP. Prepaid Boat hours and Colab units can still be used.

A running job is never silent: after a minute with no output, compute prints one heartbeat line per minute of silence
(`compute: cj-x still running on colab:pool-x, 4m, job CPU 98% RSS 1.20 GB (remote process tree), last output 3m ago: ...`),
and every job's output is kept in `~/.compute-fleet/jobs/<id>.log` for `compute tail` (`tools/compute-pool/live.mjs`).

## See your PC on your own hub

![Your PC pairs with your host and streams its live stats to the /basic page](docs/media/demo.gif)

*Recorded with `bun scripts/demo/capture.ts`: the real `compute-give.exe` pairs with a local Fleet Hub using a real 2-minute code, and the PC shows up on the hub's `/basic` page with live CPU, RAM and GPU.*

1. [Start the hub](#self-host-the-fleet-hub). The local preview works on this machine only. For another PC, deploy to an address it can reach.
2. Open the full dashboard at `https://<your-hub>/?token=<ADMIN_TOKEN>` and choose **Share** to create a two-minute code. Keep the admin token private.
3. In the [Windows app](apps/compute-give/README.md), click **Allow resource usage** and enter the code. Open `/basic` on the same hub to see your PC.

The Windows download is available only after you build the app. On Windows with Rust installed, run this from the repository root in PowerShell before deploying. Replace the example address with your hub URL. Deployment stages the executable automatically.

```powershell
$env:COMPUTE_GIVE_HUB_URL = "https://compute.example.com"
cargo build --release --manifest-path apps/compute-give/Cargo.toml
```

| Your PC (`compute-give.exe`) | Your host (`/basic`) |
|---|---|
| ![compute-give before you allow anything: nothing leaves the PC](docs/media/app-allow.png) | ![The /basic page with one machine streaming live stats](docs/media/hub-basic.png) |
| ![compute-give after pairing: Allowed, Sandbox Wall ON](docs/media/app-allowed.png) | Nothing is sent before you click **Allow**; the device token is sealed with Windows DPAPI and never appears on a command line. **Revoke access** in the app stops everything in one click. |

## Core Capabilities

| Capability | What it does |
|---|---|
| **OS-Abstracted Router (`compute <cmd>`)** | Routes Windows-only, Linux-only, and cross-platform commands automatically (no `os=linux` tags), remaps host paths/venvs/PowerShell leaks, auto-provisions missing toolchains (`cargo` + `clippy`, `bun`, `node`, `java`, `go`, `python`), syncs uncommitted edits, streams output live, and brings back `--out` artifacts. |
| **Host Guard & Live Hand-Dials (`compute guard`)** | OS-enforced CPU/RAM ceilings (Windows Job Objects + Linux cgroup v2) and live spillover triggers that move work off-host before your desktop lags, tunable per machine from the CLI or dashboard and backed by a real hardware smoothness calibration sweep (`compute guard calibrate`). |
| **Warm Elastic Cloud Pools** | Reuses warm Boat.dev VMs, free Colab CPU runtimes (with 503 capacity backoff and busy locks), and GCP Spot CPU VMs (with 7-minute idle self-poweroff + hard spend floor) so back-to-back runs skip cold boots and keep build caches warm. |
| **Self-Hosted Fleet Hub (`compute-fleet/`)** | Cloudflare Worker + Durable Object with a zero-build `/basic` page (one card per machine) and a full React dashboard, binary delta telemetry (0 Durable Object storage writes for live metrics), fleet leases, live process activity, host guard dials, and cost tracking. Deploys to your own Cloudflare account in one command (`bun run deploy`). |
| **Fluid Zero-Lag Sandboxes** | Windows Job Objects (`TerminateJobObject`, <1 ms teardown, 0 ghost processes), Linux cgroup v2 (`compute vps-guard`), event-driven local GPU brokerage (`compute gpu` that yields to games), and an isolated local sandbox (`compute pc-sandbox`). |
| **Friend Sharing (`compute-give.exe`)** | Mint a 2-minute, single-use, 3-strike 6-digit code in the Fleet Hub dashboard. Friends click **Allow resource usage**, enter the code, and lend spare capacity behind a zero-capability Windows AppContainer (`--wall`) + Job Object with 1-click instant revoke. |
| **Repo Tasks (`compute check \| test \| build \| do`)** | Auto-discovers `package.json`, `Cargo.toml`, `go.mod`, `pyproject.toml`, or `compute.json` tasks and batches consecutive steps with the same routing need into one remote job. |
| **Safe Disk Hygiene (`compute disk`)** | Dry-run audits and reaps stale regenerable build artifacts (`target/`, `dist/`, `.turbo/`, settled worktrees) without touching dirty repos, active processes, weights, or saves. |
| **One-Command Server Migration (`compute migrate`)** | Audits a Linux host (`compute migrate advise`) and migrates services, `/srv`, Docker, Caddy, UFW, SSH config, and DNS to a fresh Ubuntu server in resumable stages without deleting anything on the source host. |

## Self-Host the Fleet Hub

Preview the full dashboard and Durable Object locally with zero cloud setup:

```bash
cd compute-fleet
bun install
bun run dev:hub
# Open http://127.0.0.1:8787/basic?token=dev-admin-token-local  (simple page)
# or   http://127.0.0.1:8787/?token=dev-admin-token-local       (full dashboard)
```

Deploy to your own Cloudflare account (auto-generates `ADMIN_TOKEN` and `JOIN_TOKEN` in `~/.compute-fleet/hub.json` and works out of the box on `*.workers.dev`; optional custom domain and Cloudflare Access):

```bash
cd compute-fleet
bun install
bunx wrangler login
bun run deploy
```

## Documentation

- [Quickstart Guide](docs/quickstart.md) — Install, `compute init`, `compute doctor`, first jobs, local hub preview, and Cloudflare deploy.
- [Connecting Machines](docs/machines.md) — Remote Linux servers (`vps-guard`), Windows local sandbox (`pc-sandbox`), NVIDIA GPU broker (`compute gpu`), and friend sharing (`compute-give.exe`).
- [Cloud Burst & Migration](docs/cloud.md) — Optional GCP Spot VMs with spend floors, Boat.dev warm reuse, Google Colab, routing priority, server catalog, and `compute migrate`.
- [Security Model](docs/security.md) — Windows AppContainer `--wall`, Job Objects, Linux cgroups, 6-digit pairing codes, DPAPI device tokens, fail-closed defaults, and hermetic test isolation.
- [CLI & Configuration Reference](docs/cli.md) — Complete subcommand reference, `compute.json` task schema, config files, and environment variables.
- [Architecture](docs/architecture.md) — Placement engine, Fleet Hub binary delta codec, persistent multiplexed SSH relay (`ssh-mux`), toolchain verification gate, and Tear concurrency models.

## Community & Security

- [Contributing](CONTRIBUTING.md) — Running `node scripts/check.mjs`, hermetic test rules, and Tear concurrent model tests.
- [Security Policy](SECURITY.md) — Responsible vulnerability disclosure and scope.
- [License](LICENSE) — MIT License.
