# Native programs (Blood)

The resident parts of Compute are being replaced by single native binaries written in Blood `v0.0.19`. The Node, Bun and PowerShell versions they replace are fallbacks, or are no longer used.

**The public installers still install the Node CLI.** Native binaries are opt-in: you build them, then install them as described below. A rebuilt binary does nothing until the running process is restarted.

| Program | Source | Takes over from | How it gets used |
|---|---|---|---|
| `compute-cli` (Windows, Linux) | [`tools/compute-cli-blood/`](../tools/compute-cli-blood/README.md) | Status, `why`, `ps`, `tail`, `stop`, `top`, `pick`, dry runs and fast local or SSH runs in `tools/compute.mjs` | Point your `compute` launcher at it. It hands every other command to Node. `COMPUTE_USE_NODE=1` skips it. |
| `compute-daemon` | `tools/compute-daemon-blood/` | `tools/compute-daemon.mjs` (PC meter, host guard ceiling, status and job ledger) | Used when `~/.local/bin/compute-daemon(.exe)` exists. |
| `compute-worker` | `tools/compute-worker-blood/` | `compute-fleet/worker-agent/compute-worker.mjs` on Linux | The Linux installer prefers `~/.cache/blood-bins/compute-worker`. Paired Windows PCs still run `worker.mjs`. |
| `compute-door` (Linux, root) | [`tools/compute-door-blood/`](../tools/compute-door-blood/README.md) | `tools/compute-pool/door.ts` | `compute vps-guard --apply` installs it. `door.ts` is kept for rollback. |
| `gpu-broker` | `tools/gpu-broker-blood/` | `tools/gpu-broker/gpu-broker.ts serve` | `compute gpu start` and `install` prefer `~/.local/bin/gpu-broker(.exe)`. |
| `win-mcp` (Windows) | `tools/win-mcp-blood/` | A Python Windows-automation MCP server | `win-mcp serve --transport streamable-http --host 127.0.0.1 --port 8765`, run by a logon task. |
| `pc-watch` (Windows) | `tools/pc-watch-blood/` | PowerShell and Python watchers | `freeze-record` (freeze log), `reap-rigs` (expired test rigs), `supervise` (restart a child). |
| `browse-gateway` (Windows) | [`tools/browse-gateway-blood/`](../tools/browse-gateway-blood/README.md) | `node gateway.mjs` behind PowerShell | `install-task.ps1`; `-Runtime node` rolls back. |
| `ember-router` (Windows) | [`tools/ember-router-blood/`](../tools/ember-router-blood/README.md) | `bun server.ts` behind PowerShell | `install-task.ps1`; `-Runtime bun` rolls back. |

Still not Blood: workspace sync, cloud adapters and admin commands (Node), the Fleet Hub (TypeScript on Cloudflare), the Windows job supervisor (Rust), `pc-probe` (C#) and Compute Give (Rust).

## Build and test

`door` and `node scripts/check.mjs` **do not compile or test the Blood packages.** Run this in the package you changed before you install its binary:

```bash
cd tools/<name>-blood
blood check --all-errors
blood lint
blood test --release
blood build --release -o <name>   # add .exe on Windows
```
