# Quickstart Guide

Go from a fresh machine to running sandboxed, off-PC routed jobs and a self-hosted Fleet Hub in a few minutes.

## Prerequisites

- **Node.js 22.6+** (required for the `compute` CLI and native TypeScript type stripping; Node 22.18+ or 24+ runs with zero experimental warnings)
- **Git** (required for cloning and workspace sync)
- **Bun 1.2+** (optional for the core CLI; required for self-hosting `compute-fleet/` and running TypeScript subcommands such as `compute disk`, `compute migrate`, `compute host`, `compute toolchains`, `compute gpu`, and `compute pc-sandbox`)

## 1. Install Compute

Both installers run strictly in user space—no `sudo` or Windows administrator prompt is required.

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

Run your repository's tests—Compute auto-discovers `package.json`, `Cargo.toml`, `go.mod`, `pyproject.toml`, or `compute.json` and routes off your PC first when remote capacity is configured:

```bash
compute test
```

Run any arbitrary command and inspect how Compute placed it:

```bash
compute status --fast
compute -- npm run build
compute why last
```

Wait on real OS events instead of blind sleeps when starting dev servers or long builds:

```bash
# Exit 0 the instant port 5173 accepts connections
compute --here --until-port 5173 -- bun run dev

# Fail fast on fatal output or true deadlock (CPU + I/O + stdout all flat for 60s)
compute --fail-on "FATAL|panicked" --stall 60 -- cargo build
```

## 5. Run the Fleet Hub Locally

Preview the full Fleet Hub Worker, Durable Object, and live dashboard on loopback with zero Cloudflare credentials:

```bash
cd compute-fleet
bun install
bun run dev:hub
```

Open `http://127.0.0.1:8787/?token=dev-admin-token-local` in your browser.

## 6. Self-Host the Fleet Hub on Cloudflare

From the repository root, sign in to Cloudflare and deploy the hub. Skip login if you already configured a Cloudflare API token and account ID.

```bash
cd compute-fleet
bun install
bunx wrangler login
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
- Review every subcommand and environment variable: [CLI & Configuration Reference](cli.md)
- Inspect the sandbox and pairing guarantees: [Security Model](security.md)
