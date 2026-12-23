# Cloud Burst & Server Migration

Cloud providers are optional. Use `compute --here` for local work. `--no-paid` excludes GCP for one job, but Boat plan hours and Colab units can still be consumed. Check `compute credits` before a large run.

## Google Cloud Platform (GCP Spot VMs)

Compute provisions short-lived GCP Spot VMs for CPU and GPU bursts (`T4`, `L4`, `A100`) and checks projected cost against your configured credit floor before launch. This estimate cannot cap other usage on the same billing account.

### Prerequisites & Configuration

1. Install and authenticate the Google Cloud CLI (`gcloud auth login` and `gcloud config set project my-gcp-project`).
2. Register your project in Compute:
   ```bash
   compute init --non-interactive --gcp-project my-gcp-project
   ```
3. Record your promotional credit or budget ceiling in `~/.compute-fleet/gcp.json`:
   ```bash
   compute gcp credit 50
   ```
   Read it again from the Billing console now and then (`compute gcp credit <usd> [--as-of <ISO>]`): the inventory meters pool VMs, disks, IPs, buckets and egress, but Vertex AI, the Gemini API and other projects on the same billing account draw on the same credit without a billing export. Two reads measure that unmetered rate, and `compute cost` and `compute credits` state it.

### Spend & Safety Guards

- **Hard credit floor:** Every launch checks `credit - spent - worst_case_vm_cost >= floorUsd` (default floor: `$5`). Spend since `creditAsOf` is reconstructed from the project's Admin Activity audit log and priced against the live Cloud Billing Catalog (`compute gcp prices`).
- **Self-deleting Spot VMs:** Every pool VM launches as a Spot instance with `--max-run-duration` (`maxHours` in `~/.compute-fleet/gcp.json`, default 2 h) and `--instance-termination-action=DELETE`. Even if your workstation loses power mid-job, Google terminates and deletes the VM when the cap expires.
- **Orphan sweep:** Every GCP launch sweeps pool-labeled VMs (`compute-pool=1`) whose Fleet Hub lease is gone, and deletes them cleanly.
- **Last place, and switchable:** GCP is the last place compute tries. `compute routing off gcp` turns it off for every job; `--no-paid` skips it for one job. Prepaid Boat hours and Colab units can still be used.

### GCP Commands

```bash
# Live inventory of every VM, disk, IP, bucket, snapshot, and $/hr burn
compute gcp ps
compute gcp ps --fast      # Read from ~/.compute-fleet/gcp-status.json cache

# Refresh live inventory and push to Fleet Hub
compute gcp sync

# Refresh Cloud Billing Catalog prices
compute gcp prices

# Sweep orphaned pool VMs
compute gcp sweep

# Record an externally created/deleted VM in the usage ledger and hub
compute gcp record --event up --name bench-vm-1 --zone us-central1-a --machine g2-standard-8 --gpu L4 --spot
compute gcp record --event down --name bench-vm-1
```

Pre-bake a golden CPU image containing your repo toolchains so Spot VMs skip runtime installs:

```bash
compute toolchains bake gcp --apply
```

## Boat.dev

Compute supports Boat.dev sandboxes for fast burst CPU workloads:

- **Plan-hours-only guard:** Before launching a sandbox, Compute checks `boat billing --json` live and refuses to start if the launch would incur wallet/overage charges or dip below the plan-hour reserve.
- **Zero-secret isolation:** Sandboxes launch with `--no-env` so stored account secrets are never injected into pool VMs.
- **Warm VM reuse:** Short jobs can reuse idle `pool-warm-<type>-<hex>` sandboxes to avoid cold-start overhead. Warm VMs carry a hard 30-minute `--ttl` ceiling (`COMPUTE_BOAT_WARM_TTL_S`), a 10-minute idle reap window (`COMPUTE_BOAT_WARM_IDLE_S`), and a maximum of four idle warm VMs, reduced as available plan hours fall.
- **Automatic cleanup:** Non-reusable sandboxes are cleaned up after a job. Warm instances can remain until the idle or TTL limit. Orphaned `pool-*` sandboxes without an active hub lease are swept on launch.

## Google Colab

Compute can route `--gpu` jobs to Google Colab sessions (`L4`, `T4`, `A100`, `H100`, `G4`) when the local Colab CLI is installed and authenticated (`COMPUTE_COLAB_EXE` if not on `PATH`).

- Reuses warm pool sessions before opening new ones.
- Reports live Compute Unit (CU) balance and estimated hours remaining in `compute status` and `compute cost`.
- Never purchases compute units automatically.

## Routing Priority (`compute routing`)

Control the exact machine preference order for CPU and GPU jobs independently—from the CLI (`compute priority` works as an alias) or the Fleet Hub dashboard's **Routing priority** panel (`/api/routing`):

```bash
# Show current CPU and GPU routing order and disabled places
compute routing

# Move a fleet machine to first place for GPU jobs
compute routing move gpu fleet:workstation-2 1

# Set explicit CPU order
compute routing set cpu vps fleet:workstation-2 boat gcp pc

# Disable or re-enable a provider globally
compute routing off boat
compute routing on boat

# Restore default ordering
compute routing reset
```

Valid place keys are `boat`, `vps`, `fleet:<id>`, `colab`, `gcp`, and `pc`. Routing priority governs machine selection order only—never OS process priority. `--here` and `--need local` bypass routing priority.

## Server Catalog (`compute catalog`)

Compare bare-metal and VPS hosting offers against your current Linux server in the terminal or the Fleet Hub **Servers** tab (`#servers`):

```bash
# Filter and sort offers
compute catalog --bare-metal --nvme --in-stock --max-ping 30 --sort monthly

# Import offers from a JSON file
compute catalog import offers.json

# Add or update a single offer
compute catalog add \
  --provider "ExampleHost" \
  --plan "NVMe-8C" \
  --kind bare-metal \
  --region us-central \
  --city Dallas \
  --cpu "Ryzen 7 7700" \
  --cores 8 \
  --ram 64 \
  --storage "2x 1 TB NVMe" \
  --nvme \
  --monthly 49 \
  --url https://example.com/nvme-8c

# Remove an offer by ID (list IDs with `compute catalog --json`)
compute catalog remove <id>
```

## Rented-Host Registry (`compute host`)

The rented-host registry lives in `~/.compute-fleet/hosts.json`. Use `--file` to work with a separate registry. Keep it outside Git. The example below uses a documentation address and an example monthly price in USD.

```bash
compute host add --alias my-server --provider other --ip 203.0.113.10 --plan "Example VPS" --monthly 25
compute host list
compute host show my-server
compute host set my-server --renewal-day 15
compute host cancel my-server
```

`compute host cancel` previews the cancellation. For supported provider accounts, `--apply` can actually cancel service. Only use `compute host mark-cancelled my-server --date YYYY-MM-DD` after the provider confirms the date. Updating the local record alone does not stop billing.

## One-Command Linux Server Migration (`compute migrate`)

Move an entire Linux server—logins, `/srv`, systemd units, Docker containers, Caddy reverse proxy, UFW rules, packages, DNS records, and `~/.ssh/config`—to a fresh Ubuntu host in one resumable command without ever deleting anything on the source host.

### 1. Audit the Source Server (Read-Only)

```bash
compute migrate advise my-server
```

Prints a 6-bucket `/srv` disk breakdown, flags small-file transfer traps and dormant directories, and projects wall-clock migration time against the network physics floor.

### 2. Dry Run the Plan

```bash
compute migrate --from my-server --to ubuntu@203.0.113.20 --dry-run
```

Reads source and destination details over SSH and writes the plan under `~/.compute-fleet/migrations/`. Review it before allowing changes.

### 3. Execute the Resumable Migration

**This step can interrupt services and change DNS and SSH routing.** Back up the source and verify the destination, cutover window and rollback plan first. Check `compute help migrate` for options such as `--keep-source-running`, `--no-dns` and `--no-ssh-config`.

```bash
compute migrate --from my-server --to ubuntu@203.0.113.20
```

Stages run in order (`preflight` → `bootstrap` → `sync` → `cutover` → `routing` → `verify`) and can be resumed from any stage with `--stage <name>+`.

The migration uses the following defaults.

- Skips regenerable caches (`--include-caches` to copy them) and re-clones clean Git repos (`--no-reclone-clean` to copy them).
- Streams small-file directories as `tar | zstd` rather than slow per-file `rsync`.
- Overlaps fresh-host package bootstrap with the `/srv` data copy.
- Defers dormant directories until after live service verification (`--skip-cold` / `--include-cold`).
- Updates `~/.ssh/config` so `my-server` points to the new IP while keeping the old server reachable as `my-server-old` (`--no-ssh-config` to skip).
- Updates DNS zones inferred from the Caddyfile (`--dns-zone <domain>` or `--no-dns`), updates `~/.compute-fleet/hosts.json`, and marks the matching catalog offer current.
- Review the `--full` plan if you need a more complete copy. Verify the resulting files and services before retiring the source.

Inspect stage timings versus their theoretical physics floor after any run:

```bash
compute migrate perf
```
