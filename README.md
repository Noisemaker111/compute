# Compute

Run builds, tests, and GPU jobs from your terminal. A command runs on the machine it is typed on; ask for a GPU or another machine and Compute sends it to one you trust, streams the output, and brings back changed files. Start with one computer. The Fleet Hub and cloud providers are optional.

**Early release.** Development happens in [this public repository](https://github.com/Noisemaker111/compute) on `main`. Keep machine settings, billing records, tokens, and personal notes outside Git. See [Contributing](CONTRIBUTING.md) for the privacy checks.

[Quickstart](docs/quickstart.md) · [Connect a machine](docs/machines.md) · [CLI reference](docs/cli.md) · [Security](docs/security.md)

[t3os design and first-server runbook](docs/t3os.md) describes the proposed VM pilot and the tests required before moving workloads.

## Install the CLI

The installers set up the Node CLI. [Native builds](docs/native-daemons.md) of the CLI and resident programs are opt-in.

Use **Node.js 24** and **Git**. Windows native helpers build with Blood `v0.0.19` (zero Rust dependency). See [platform requirements](docs/quickstart.md#prerequisites) for older Node versions and optional tools.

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

### Run your first job

```bash
compute init
compute doctor
compute -- echo "hello from compute"
compute why last
```

In a project directory, preview the detected tests with `compute test --dry-run`. They run on this machine.

**Before using a remote**, [check what gets synced](docs/security.md#what-gets-synced). The destination can receive Git history, uncommitted edits and untracked files. Connect only [machines you trust](docs/machines.md).

```bash
compute test
compute status --fast
compute ps
compute place --kind thread --json
compute tail last -f
```

Cloud jobs can consume prepaid Boat hours and Colab units. Google Cloud VMs are switched off in code. Two Colab sessions take Linux builds and tests from the PC and the servers, one of them landing checks too, and are started again by themselves when Colab ends them (`compute colab-runner`, `tools/compute-pool/colab-runner.mjs`). See [cloud costs and limits](docs/cloud.md).

## See your PC on your own hub

![Your PC pairs with your host and streams its live stats to the /basic page](docs/media/demo.gif)

*This demo shows an earlier version of the app. Recorded with `bun scripts/demo/capture.ts`: the real `compute-give.exe` pairs with a local Fleet Hub using a real 2-minute code, and the PC shows up on the hub's `/basic` page with live CPU, RAM and GPU.*

1. [Start the hub](#self-host-the-fleet-hub). The local preview works on this machine only. For another PC, deploy to an address it can reach.
2. Open the full dashboard at `https://<your-hub>/?token=<ADMIN_TOKEN>` and choose **Share** to create a two-minute code. Keep the admin token private.
3. In the [Windows app](apps/compute-give-blood/README.md), click **Allow resource usage** and enter the code. Open `/basic` on the same hub to see your PC.

**Leave Full PC access off for sandboxed sharing.** During a timed grant, a direct job can run as your Windows user. [Read how the timer and revocation work](docs/security.md#timed-full-pc-access).

The Windows download is available only after you build the app. On Windows with Blood installed, run this from the repository root in PowerShell before deploying. Deployment stages the executable automatically.

```powershell
cd apps/compute-give-blood
blood build --release -o build/compute-give.exe
```

| Your PC (`compute-give.exe`) | Your host (`/basic`) |
|---|---|
| ![compute-give before you allow anything: nothing leaves the PC](docs/media/app-allow.png) | ![The /basic page with one machine streaming live stats](docs/media/hub-basic.png) |
| ![compute-give after pairing: Allowed, Sandbox Wall ON](docs/media/app-allowed.png) | On first launch the app waits for your permission. It stores the device token with Windows DPAPI. Closing the window leaves sharing active in the tray. Use **Revoke access** to unpair. |

## What you can do

| Goal | Start here |
|---|---|
| Route a build or test | `compute test --dry-run` previews placement. [Declare tool and hardware needs](docs/needs.md) for repeatable jobs. |
| Run a script or send a dataset | [Use a Bash script or pinned inputs](docs/cli.md#scripts-and-pinned-inputs). |
| Understand a placement | `compute why last` explains the decision. `compute guard status` shows the host policy. |
| Connect your own server | [Register a Linux worker](docs/machines.md#remote-linux-server-bare-metal-or-vps) and set its limits. |
| Know a Linux job's ceiling | Each job runs in its own cgroup with 16 GB and no swap; past that the kernel stops that job alone. |
| Share a Windows PC | [Compute Give](apps/compute-give-blood/README.md) pairs a PC with a short-lived code. The owner controls access. |
| Check costs or disk usage | `compute cost` shows estimated spending. `compute clean` shows within seconds what a full disk can give back and `compute clean --apply` does it in about 12 s, saying what is left for the next run; it is the only disk cleaner, and it trims Blood stores to 2 GB, including idle merge queue checkouts; a finished worktree holding saves, a database or a model file git does not have is never removed; over 80% full it runs by itself. |
| See what your PC is doing | `compute top` shows the last hour. [Host headroom](docs/machines.md#windows-host-headroom-guard-cap) explains the CPU ceiling. |
| Run the native programs | [Native programs](docs/native-daemons.md) lists each binary, its source (`tools/*-blood/`) and rollback. |

## Self-Host the Fleet Hub

From the repository root, preview the dashboard and Durable Object on this machine. The development token below is for loopback use only.

```bash
cd compute-fleet
bun install
bun run dev:hub
# Open http://127.0.0.1:8787/basic?token=dev-admin-token-local  (simple page)
# or   http://127.0.0.1:8787/?token=dev-admin-token-local       (full dashboard)
```

For hosting on Cloudflare, follow [the deployment guide](docs/quickstart.md#6-self-host-the-fleet-hub-on-cloudflare). Pushing to GitHub does not deploy a hub.

## Documentation

- [Quickstart Guide](docs/quickstart.md) — Install, `compute init`, `compute doctor`, first jobs, local hub preview, and Cloudflare deploy.
- [Connecting Machines](docs/machines.md) — Remote Linux servers (`vps-guard`), Windows local sandbox (`pc-sandbox`), NVIDIA GPU broker (`compute gpu`), and friend sharing (`compute-give.exe`).
- [Cloud Burst & Migration](docs/cloud.md) — Optional cloud adapters (Boat.dev warm reuse, Google Colab, what is left of GCP), routing priority, server catalog, and `compute migrate`.
- [Security Model](docs/security.md) — Windows AppContainer `--wall`, Job Objects, Linux cgroups, 6-digit pairing codes, DPAPI device tokens, timed host access, and test isolation.
- [CLI & Configuration Reference](docs/cli.md) — Command tables, `compute.json` task schema, config files, and environment variables.
- [Architecture](docs/architecture.md) — Placement engine, Fleet Hub binary delta codec, persistent multiplexed SSH relay (`ssh-mux`), toolchain verification gate, and Tear concurrency models.
- [Tool provisioning](docs/fluid-tools.md) — How missing tools are resolved before a job runs.
- [Native programs](docs/native-daemons.md) — Which parts are Blood binaries, how to install, test and roll them back.
- [Cloud T3 Workers](docs/cloud-t3-workers.md) — Run whole T3 Code threads on a remote Linux host.

## Community & Security

- [Contributing](CONTRIBUTING.md) — Running `node scripts/check.mjs`, hermetic test rules, and Tear concurrent model tests.
- [Security Policy](SECURITY.md) — Responsible vulnerability disclosure and scope.
- [License](LICENSE) — MIT License.

On Linux workers with the compute checkout under `/opt/checks`, install the two `tools/compute-pool/compute-clean@.*` units under `/etc/systemd/system` and enable `compute-clean@USER.timer` for each agent account under `/home` without its own cleaner. Every 15 minutes it checks disk use as that user. At 80% it trims compiler caches and removes recognized runner builds idle 12 hours. At 90% it shortens build retention to one hour. Runner pnpm installs still need 12 hours idle. This pass leaves checkouts, temporary files and processes alone. Preview with `node tools/compute-pool/clean.mjs --server --auto`.
