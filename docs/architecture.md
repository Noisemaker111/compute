# Architecture

Compute is split into four cooperating layers: the local capability router (`tools/`), the self-hosted Fleet Hub (`compute-fleet/`), OS-native process sandboxes (`worker-exec.cs`, `win-supervise.cs`, `pc-sandbox`, `vps-guard.mjs`), and the standalone friend-sharing app (`apps/compute-give/`).

## System Overview

```text
  compute CLI (tools/compute.mjs)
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
        └── Optional Burst Adapters (gcp.mjs, boat.mjs, colab.mjs)
```

## 1. Placement & Command-History Engine

`tools/compute-pool/place.mjs` turns a job's capability need (`cpu`, `cpu:16g`, `gpu:24g`, etc.) into an ordered candidate list:

- **Off-PC first for CPU:** Configured remote Linux servers, fleet machines, and optional cloud burst providers rank ahead of the local workstation. The local PC is only offered last—and only when it is genuinely idle.
- **Perceived smoothness, not raw CPU%:** On Windows, `pc-probe` (`tools/compute/smooth.cs`) runs a 270 ms sample measuring 2 ms timer wake-up lateness (`p99 >= 4 ms`), dropped 60 Hz frames (`>= 2`), and compositor drops alongside CPU utilization and RAM headroom (`PC_HEADROOM_GB = 8`, `PC_CORES_KEPT = 4`). If an interactive game is running, the PC is excluded from placement and any running local pool job yields with exit code `75` so it can retry elsewhere.
- **Command history (`history.mjs`):** Tracks measured RAM, core count, duration, and missing executables per command signature (`command-family.ts`). Places missing a required binary (exit `127`) are automatically skipped on retry and future runs.
- **Fit by measured weight (`fit.mjs`):** A job's expected cores are its measured parallelism (CPU-seconds over the command's run time) and its expected RAM its p90 peak; a first-seen compiler or test runner counts as every core. Each shared machine's room is measured live: on a Linux host with the daemon's cgroup split, cores minus game, testmap and system services (reserved first, plus one core kept), minus other non-pool work; elsewhere, cores minus measured CPU and reserved cores. Leases already held there are added to the job's weight. A place where the job does not fit moves behind every place where it does (never dropped), cloud VMs always fit, and a fitting candidate carries its room as lease capacity so simultaneous jobs cannot double-book it. `node tools/compute-pool/fit-replay.mjs` replays a decisions ledger through this order.
- **Hub lease arbitration (`compute-fleet/shared/lease.ts`):** When a Fleet Hub is configured, the CLI opens `/ws/lease` and submits its ordered candidates. `choosePlace` atomically grants the first candidate whose remaining core/RAM/GPU capacity is not held by another active lease—so parallel jobs fan out across the pool instead of piling onto one node. Leases are tied to the WebSocket lifetime, so a crashed CLI never leaves a stale lock.
- **Explainability (`decisions.mjs`):** Every placement writes a structured decision record inspected via `compute why last`.

## 2. Fleet Hub: Cloudflare Worker + Durable Object

`compute-fleet/` runs as a single Cloudflare Worker serving static React dashboard assets (`dist/`), HTTP APIs, and WebSockets backed by a single `FleetHub` Durable Object (`compute-fleet/worker/index.ts`):

- **Binary Delta Wire Codec (`shared/telemetry-wire.ts`):** Worker agents, `pc-sandbox`, the FleetHub Durable Object, and the browser dashboard share one compact binary framing protocol:
  - `0x01` `FRAME_TELEMETRY_DELTA`: bitmask + varint/u8 deltas for 11 metrics (`cpuPct`, `cpuTempC`, `gpuUtilPct`, `gpuTempC`, `vramUsedMb`, `ramFreeMb`, `diskFreeGb`, `frameDrops`, `wakeP99TenthsMs`, `activeGame`, `workspaceUsedMb`). Fields change-filter against `DEFAULT_TELEMETRY_THRESHOLDS` so idle machines emit near-zero bytes.
  - `0x02` `FRAME_PROCESS_EVENT`: compact start/stop/exit process lifecycle events with truncated repo/command labels.
  - `0x03` `FRAME_NODE_INDEX`: maps 1-byte `nodeSlot` IDs to node IDs and labels.
- **Zero Durable Object storage writes for telemetry:** High-frequency telemetry samples and ring buffers live strictly in Durable Object memory (`TelemetryRing`), keeping Cloudflare Durable Object storage writes at **0** for live monitoring. Only low-frequency configuration changes (node limits, routing policy, server catalog, paired device hashes, job history) touch Durable Object storage.
- **Immediate DO rollover:** Configured with `codeUpdateStrategy: { mode: "immediate" }` in `compute-fleet/alchemy.run.ts`. Because workers and lease sockets auto-reconnect and re-acquire leases in under 1 second, deploys roll out immediately without getting pinned behind long-lived WebSockets.
- **Standalone worker bundle:** `compute-fleet/scripts/bundle-agent.mjs` strips erasable TypeScript types from `shared/telemetry-wire.ts` and inlines the worker agent (`worker-agent/compute-worker.mjs`) and C# sandbox source (`worker-agent/worker-exec.cs`) so the hub serves a single zero-dependency `/worker.mjs` to remote machines and `compute-give.exe`.

## 3. Persistent Multiplexed SSH Relay (`ssh-mux`)

OpenSSH `ControlMaster` is unavailable on native Windows OpenSSH, causing cold SSH job dispatch to pay ~700 ms per handshake. `tools/compute-pool/ssh-mux.mjs` solves this identically on Windows and Linux:

- A lightweight local loopback daemon maintains a single persistent SSH connection to the remote host running `node ~/.local/lib/compute/compute-pool/ssh-mux.mjs --relay`.
- Multiple concurrent jobs multiplex over that single SSH stream using a 9-byte binary header `[kind: u8][streamId: u32 LE][length: u32 LE]` followed by payload bytes (chunked at `<= 64 KiB`), with frame kinds `HELLO`, `START`, `STDIN`, `STDOUT`, `STDERR`, `EXIT`, `CANCEL`, `PING`, `PONG`, and `QUIT`.
- Dispatch latency drops from ~700 ms to ~35–80 ms, with keepalive pings (`20 s` interval, `3 s` pong timeout) and automatic idle shutdown (`120 s` relay idle, `15 min` daemon idle). Disable anytime with `COMPUTE_SSH_MUX=0`.

## 4. Immutable Toolchain Verification Gate (`env-gate`)

`tools/compute-pool/env-gate.mjs` verifies that a target machine matches a pinned toolchain manifest before accepting workloads:

- Computes a deterministic short SHA-256 digest (`sha256:<16-hex>`) over the LF-normalized `mise.toml` manifest.
- Executes `env/verify.ts --json` and parses `{ ok, passed, total, failed }` strictly fail-closed (malformed JSON, non-zero exit, missing counts, or any failed check yields `ok: false`).
- `compute toolchains` complements this by scanning repository toolchain requirements and idempotently pre-baking Linux servers, Boat snapshots, and GCP golden CPU images.

## 5. Concurrency Verification with Tear

Compute's stateful concurrency primitives are verified under adversarial interleavings using `@anomaly/tear` model-checking tests (200 randomized runs per model in `node scripts/check.mjs`):

- `tools/gpu-broker/gpu-broker.tear.ts` — concurrent Tier 0 game launches, Tier 1 acquire/release/crash races, and Tier 2 tenant yield/resume ordering.
- `tools/pc-sandbox/fluid.tear.ts` — concurrent slider limit updates, pause/resume transitions, and teardown races in `pc-sandbox`.
- `tools/compute-pool/pool-state.tear.ts` — concurrent warm-VM state, orphan sweep, and lease interactions.
- `compute-fleet/shared/lease.tear.ts` — concurrent `choosePlace` lease grants, releases, and capacity accounting invariants (alongside property-based tests in `shared/lease.pbt.test.ts`).
