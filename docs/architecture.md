# Architecture

Compute is split into four cooperating layers: the local capability router (`tools/`), the self-hosted Fleet Hub (`compute-fleet/`), OS-native process sandboxes (`tools/compute-supervise-blood/`, `worker-exec.cs`, `pc-sandbox`, `vps-guard.mjs`), and the standalone friend-sharing app (`apps/compute-give-blood/`).

## System Overview

```text
  compute CLI (compute-cli binary for reads and fast runs; tools/compute.mjs for the rest)
        │
        ├── Placement & History Engine (place.mjs, history.mjs, decisions.mjs)
        │         └── probes local smoothness (pc-probe), VPS load/PSI, Fleet Hub
        │
        ├── Fleet Hub WebSocket Leases (/ws/lease)
        │         └── Cloudflare Worker + FleetHub Durable Object (compute-fleet/)
        │                ├── Binary Delta Telemetry (0 DO storage writes)
        │                ├── Worker WebSockets (/ws/worker) -> Remote PCs / Friends
        │                └── React Dashboard (Live Grid, On-Demand Grid, Routing, Servers)
        │
        ├── Persistent Multiplexed SSH Relay (ssh-mux.mjs) -> Remote Linux Server
        │         └── systemd compute-pool.slice (SCHED_IDLE + cgroup.kill)
        │
        └── Optional Burst Adapters (boat.mjs, colab.mjs; gcp.mjs cannot start VMs)
```

Several resident parts run as [native binaries](native-daemons.md).

## 1. Placement & Command-History Engine

`tools/compute-pool/place.mjs` turns a job's capability need (`cpu`, `cpu:16g`, `gpu:24g`, etc.) into an ordered candidate list:

- **CPU placement.** The router prefers eligible remote capacity. Google Cloud is never a candidate: VM starts are switched off in code. Routing policy, local-only commands, active games, resource pressure and measured fit can change or exclude candidates.

- **Perceived smoothness, not raw CPU%:** On Windows, `pc-probe` (`tools/compute/smooth.cs`) runs a 270 ms sample measuring 2 ms timer wake-up lateness (`p99 >= 4 ms`), dropped 60 Hz frames (`>= 2`), and compositor drops alongside CPU utilization and RAM headroom (`PC_HEADROOM_GB = 8`, `PC_CORES_KEPT = 4`). While a game is running, the PC takes no GPU job. It can still take a CPU job that fits under the 70% whole-PC target, and a running CPU job yields with exit code `75` only when the game is running and the PC shows pressure. A running job's yield check (every 3 s) starts no program while the PC meter reports no game; a GPU job reads the card's temperature at most every 15 s.
- **Command history (`history.mjs`):** Tracks measured RAM, core count, duration, and missing executables per command signature (`command-family.ts`). Places missing a required binary (exit `127`) are automatically skipped on retry and future runs.
- **Fit by measured weight (`fit.mjs`):** A job's expected cores are its measured parallelism (CPU-seconds over the command's run time) and its expected RAM its p90 peak; a first-seen compiler or test runner counts as every core. Each shared machine's room is measured live: on a Linux host with the daemon's cgroup split, cores minus game, testmap and system services (reserved first, plus one core kept), minus other non-pool work; elsewhere, cores minus measured CPU and reserved cores. Leases already held there are added to the job's weight. A place where the job does not fit moves behind every place where it does (never dropped), cloud VMs always fit, and a fitting candidate carries its room as lease capacity so simultaneous jobs cannot double-book it. `node tools/compute-pool/fit-replay.mjs` replays a decisions ledger through this order.
- **Hub lease arbitration (`compute-fleet/shared/lease.ts`):** When a Fleet Hub is configured, the CLI opens `/ws/lease` and submits its ordered candidates. `choosePlace` atomically grants the first candidate whose remaining core/RAM/GPU capacity is not held by another active lease—so parallel jobs fan out across the pool instead of piling onto one node. Leases are tied to the WebSocket lifetime, so a crashed CLI never leaves a stale lock.
- **Explainability (`decisions.mjs`):** Every placement writes a structured decision record inspected via `compute why last`.

## 2. Fleet Hub and workers

The optional Fleet Hub runs on Cloudflare Workers. A `FleetHub` Durable Object coordinates connected machines, leases and the queue. The Worker serves the React dashboard, the simpler `/basic` page and the worker bundle. See [local preview and hosting](quickstart.md#5-run-the-fleet-hub-locally).

- **Telemetry.** The shared codec in `compute-fleet/shared/telemetry-wire.ts` encodes changed measurements, process events and machine identifiers. The hub keeps recent samples in memory. Reconnecting clients may need a fresh snapshot.
- **Persistent data.** Node limits, routing policy, catalog entries, device token hashes and job history are separate from the live telemetry stream.
- **Worker distribution.** The bundle script packages the agent, telemetry codec and Windows helper source for `/worker.mjs`. A hub deployment can replace the code clients download. Only use a hub you trust.

## 3. Job execution and supervision

The SSH relay in `tools/compute-pool/ssh-mux.mjs` reuses a connection for concurrent jobs. Direct SSH is the fallback. Set `COMPUTE_SSH_MUX=0` to disable multiplexing. A remote working copy can persist between jobs, so [review the sync boundary](security.md#what-gets-synced) before choosing a host.

On Windows, Blood builds the native supervisor in `tools/compute-supervise-blood/` as `win-supervise.exe` (zero Rust dependency). The CLI and the standard local T3 guard use Windows Job Objects. The separate C# helper handles optional restricted-token and local-user modes. A paired worker uses its own AppContainer helper unless the owner grants [timed host access](security.md#timed-full-pc-access) and the job asks for it.

On Linux, supervision uses a systemd scope when available or a process group otherwise. CPU and I/O weights depend on the machine’s controllers and host policy.

## 4. Immutable Toolchain Verification Gate (`env-gate`)

For workloads that request `env-verified`, `tools/compute-pool/env-gate.mjs` checks an optional pinned toolchain manifest. Supply `mise.toml` and `verify.ts` via `COMPUTE_ENV_DIR`, `~/.compute-fleet/env` or `/opt/compute-env`.

- Computes a deterministic short SHA-256 digest (`sha256:<16-hex>`) over the LF-normalized `mise.toml` manifest.
- Executes `env/verify.ts --json` and parses `{ ok, passed, total, failed }` strictly fail-closed (malformed JSON, non-zero exit, missing counts, or any failed check yields `ok: false`).
- `compute toolchains` complements this by scanning repository toolchain requirements and idempotently pre-baking Linux servers, Boat snapshots, and GCP golden CPU images.

## 5. Concurrency Verification with Tear

Compute's stateful concurrency primitives are verified under adversarial interleavings using `@anomaly/tear` model-checking tests (200 randomized runs per model in `node scripts/check.mjs`):

- `tools/gpu-broker/gpu-broker.tear.ts` — concurrent Tier 0 game launches, Tier 1 acquire/release/crash races, and Tier 2 tenant yield/resume ordering. The native single-binary Blood (`v0.0.19`) broker replacement in `tools/gpu-broker-blood/` (~7.5 MB RAM vs ~130 MB under Bun) carries its own deterministic model-checking and broker tests (`arbiter_verify_tests.blood`, `broker_tests.blood`, `games_tests.blood`).
- `tools/pc-sandbox/fluid.tear.ts` — concurrent slider limit updates, pause/resume transitions, and teardown races in `pc-sandbox`.
- `tools/compute-pool/pool-state.tear.ts` — concurrent warm-VM state, orphan sweep, and lease interactions.
- `compute-fleet/shared/lease.tear.ts` — concurrent `choosePlace` lease grants, releases, and capacity accounting invariants (alongside property-based tests in `shared/lease.pbt.test.ts`).

- `compute-fleet/shared/queue.tear.ts` — queue state and lease interactions under concurrent operations.
