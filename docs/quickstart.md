# Quickstart Guide

Start with a local command. Continue to the hub sections if you want a shared dashboard or more machines.

## Prerequisites

- **Node.js 24** is recommended. The installers accept Node 22.6 or later. Node versions before 22.18 can require experimental TypeScript stripping.
- **Git** is needed for cloning and workspace sync. On Windows, install Git for Windows with Git Bash for shell commands.
- **Windows** builds the launcher and probes with the .NET Framework C# compiler. The native job supervisor builds with Cargo and the MSVC linker. Install [Rust](https://rustup.rs/) and Visual Studio Build Tools with the C++ workload before running Windows jobs.
- **Bun 1.2+** runs the hub and TypeScript tools such as `compute disk`, `compute host`, `compute migrate` and `compute toolchains`.

## 1. Install Compute

The installers write to your user account. After installation, open a new terminal and run `compute help`. If the command is missing, check that the bin directory below is on your `PATH`.

### macOS & Linux

```bash
curl -fsSL https://raw.githubusercontent.com/Noisemaker111/compute/main/install.sh | bash
```

Installs into `~/.local/share/compute` and places the `compute` launcher at `~/.local/bin/compute`.

Offline / local checkout install:

```bash
./install.sh --from .
# Optional custom paths:
./install.sh --from . --dir ~/.local/share/compute --bin-dir ~/.local/bin
```

### Windows (PowerShell)

```powershell
irm https://raw.githubusercontent.com/Noisemaker111/compute/main/install.ps1 | iex
```

Installs into `%LOCALAPPDATA%\compute` and adds its `bin` folder to your User `PATH`. In PowerShell, use `compute` to run the native `compute.exe` launcher. Calling the compatibility `compute.cmd` directly lets the Windows command interpreter expand special characters a second time. The installer also writes a Git Bash launcher.

Offline / local checkout install:

```powershell
.\install.ps1 -From .
# Optional custom paths (does not modify User PATH unless -UpdatePath is passed):
.\install.ps1 -From . -Dir "$env:TEMP\compute-test" -BinDir "$env:TEMP\compute-bin"
```

### From a Git Clone (`npm link` / `bun link`)

```bash
git clone https://github.com/Noisemaker111/compute.git compute
cd compute
npm link   # or: bun link
```

## 2. Initialize Configuration

Run the interactive setup wizard:

```bash
compute init
```

Or pass flags directly for scripted/CI setups:

```bash
compute init --non-interactive \
  --owner "My Workstation" \
  --vps my-server \
  --vps-login deploy \
  --hub-url https://compute-fleet.example.workers.dev
```

All flags supported by `compute init`:

```text
compute init [--non-interactive]
             [--hub-url <url>]
             [--hub-domain <domain>]
             [--vps <alias>]
             [--vps-login <user>]
             [--gcp-project <id>]
             [--owner <name>]
             [--json]
```

This writes `~/.compute-fleet/config.json` (or `$COMPUTE_STATE_DIR/config.json` if `COMPUTE_STATE_DIR` is set). You can re-run `compute init` anytime to update settings without wiping existing ledgers or tokens.

## 3. Run Diagnostics

Verify your local runtime, configuration, SSH access, Fleet Hub reachability, and sandbox readiness:

```bash
compute doctor
# Machine-readable output:
compute doctor --json
```

## 4. Run Your First Jobs

Start with a trusted local command. No server or cloud account is needed.

```bash
compute --here -- echo "hello from compute"
compute why last
```

In a trusted project, preview its discovered tasks and run tests locally. If a game is active, Compute can decline a local job to keep resources available.

```bash
compute do --list
compute test --dry-run
compute test --here
```

For a project with an npm build script, the following job can run remotely. Review [workspace sync](security.md#what-gets-synced) and [provider costs](cloud.md) first.

```bash
compute status --fast
compute -- npm run build
compute why last
```

Use readiness events for dev servers and inactivity checks for long builds. The port example stops the process tree when the port opens.

```bash
# Exit 0 the instant port 5173 accepts connections
compute --here --until-port 5173 -- bun run dev

# Fail fast on fatal output or inactivity (CPU + I/O + stdout all flat for 60s)
compute --fail-on "FATAL|panicked" --stall 60 -- cargo build
```

## 5. Run the Fleet Hub Locally

Use a [source checkout](https://github.com/Noisemaker111/compute). From its root, start a loopback hub without Cloudflare credentials. Keep the development token on this machine.

```bash
cd compute-fleet
bun install
bun run dev:hub
```

Open `http://127.0.0.1:8787/?token=dev-admin-token-local` in your browser.

## 6. Self-Host the Fleet Hub on Cloudflare

Deploying creates resources in your Cloudflare account and can incur charges. Use a clean Git checkout that matches `origin/main`, with no tracked edits. The production script fetches that branch and checks it before deploying. Start at the repository root. If you are still in `compute-fleet`, omit the first command. Skip login if the API token and account ID are already configured.

```bash
cd compute-fleet
bun install
bunx wrangler login
bun run plan
# After reviewing the plan
bun run deploy
```

What happens on first deploy:

1. `compute-fleet/scripts/deploy.mjs` auto-generates strong random `ADMIN_TOKEN` and `JOIN_TOKEN` values and stores them (mode `0600`) in `~/.compute-fleet/hub.json`.
2. The worker agent bundle (`worker.mjs`) and React dashboard (`dist/`) are built fresh and deployed alongside the `FleetHub` Durable Object.
3. By default, the hub deploys to `*.workers.dev` protected by `ADMIN_TOKEN` and `JOIN_TOKEN`, and writes the deployed `hubUrl` back to `~/.compute-fleet/hub.json`.
4. To attach a custom domain (for example, `compute.example.com`) and optional Cloudflare Access login, set your hub domain via `compute init --hub-domain compute.example.com` or configure the corresponding environment variables before running `bun run deploy`.

Run `bun run plan` in `compute-fleet/` at any time to preview changes before deploying, or `bun run deploy staging` / `bun run destroy staging` for a throwaway staging copy (the script refuses to destroy `prod`).

## Next Steps

- Connect a Linux server, local Windows sandbox, local GPU broker, or friend's PC: [Connecting Machines](machines.md)
- Add optional GCP Spot, Boat.dev, or Colab burst providers: [Cloud Burst & Migration](cloud.md)
- Look up commands and configuration: [CLI & Configuration Reference](cli.md)
- Review sandbox limits and pairing: [Security Model](security.md)
