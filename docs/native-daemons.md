# Native programs (Blood)

The resident parts of Compute are single native binaries written in Blood `v0.0.19`. The PC meter, box daemon and build door exist only in Blood; `compute top start` and `compute vps-guard --apply` say how to build them when they are missing. The worker, GPU broker and CLI still have a Node or Bun version for what Blood does not do yet.

**The public installers install the Node CLI.** You build the native binaries, then install them as described below. A rebuilt binary does nothing until the running process is restarted.

| Program | Source | Takes over from | How it gets used |
|---|---|---|---|
| `compute-cli` (Windows, Linux) | [`tools/compute-cli-blood/`](../tools/compute-cli-blood/README.md) | Status, `why`, `ps`, `tail`, `stop`, `top`, `pick`, dry runs and fast local or SSH runs in `tools/compute.mjs` | Point your `compute` launcher at it. It hands every other command to Node. `COMPUTE_USE_NODE=1` skips it. |
| `compute-daemon` | `tools/compute-daemon-blood/` | The Node daemon (removed): PC meter, host guard ceiling, box status | Runs from `~/.local/bin/compute-daemon(.exe)`. |
| `compute-worker` | `tools/compute-worker-blood/` | `compute-fleet/worker-agent/compute-worker.mjs` on Linux | The Linux installer prefers `~/.cache/blood-bins/compute-worker`. Paired Windows PCs still run `worker.mjs`. |
| `compute-door` (Linux, root) | [`tools/compute-door-blood/`](../tools/compute-door-blood/README.md) | The Bun door (removed) | `compute vps-guard --apply` installs it. |
| `gpu-broker` | `tools/gpu-broker-blood/` | `tools/gpu-broker/gpu-broker.ts serve` | `compute gpu start` and `install` prefer `~/.local/bin/gpu-broker(.exe)`. |
| `win-mcp` (Windows) | `tools/win-mcp-blood/` | A Python Windows-automation MCP server | `win-mcp serve --transport streamable-http --host 127.0.0.1 --port 8765`, run by a logon task. It refuses requests from web pages: a non-local `Origin`, or a non-local `Host` when no `--auth-key` is set. One chat at a time sends mouse, keyboard and window-focus input: the caller is read from the calling process's `T3CODE_THREAD_ID` (and Codex's per-call thread id), a second chat waits 10 s and is told who holds it, the hold ends 45 s after the holder's last input or with its process, and input from a person in the last 5 s holds agents off. Screenshots and reads are never held; `PowerShell` scripts are not covered. |
| `pc-watch` (Windows) | `tools/pc-watch-blood/` | PowerShell and Python watchers | `freeze-record` (freeze log), `reap-rigs` (expired test rigs), `supervise` (restart a child). |
| `compute-supervise` / `win-supervise` | `tools/compute-supervise-blood/` | Rust `tools/compute-supervise/` (Job Object, isolated desktop, guard, direct-exec, PDB/proc stack sampler, output sieve) | Built automatically by `tools/native.mjs` on Windows as `tools/compute-pool/win-supervise.exe`. |
| `pc-job` (Windows, Linux) | `tools/pc-job-blood/` | A second T3 server on the PC (removed) | One job at a time on the PC, from the server. See [One job on the PC](machines.md#one-job-on-the-pc-from-the-server-pc-job). |
| `trash-reaper` (Windows, Linux) | `tools/trash-reaper-blood/` | `rd /s /q` and recursive deletes of big trees | `compute disk --apply` and worktree reaping use it on Windows; `tools/native.mjs` builds `tools/compute/trash-reaper.exe` on first use. See [keeping a Windows PC smooth](machines.md#keeping-a-windows-pc-smooth). |
| `compute-give` (Windows) | `apps/compute-give-blood/` | Rust `apps/compute-give/` (Win32 tray app, DPAPI pairing, WinHTTP, Job Object worker, Sandbox Wall) | Build with `blood build --release -o build/compute-give.exe`; staged by `compute-fleet/scripts/deploy.mjs`. |
| `browse-gateway` (Windows) | [`tools/browse-gateway-blood/`](../tools/browse-gateway-blood/README.md) | `node gateway.mjs` behind PowerShell | `install-task.ps1`; `-Runtime node` rolls back. |
| `ember-router` (Windows) | [`tools/ember-router-blood/`](../tools/ember-router-blood/README.md) | `bun server.ts` behind PowerShell | `install-task.ps1`; `-Runtime bun` rolls back. |

Zero Rust remains in `compute`. Still not Blood: workspace sync, cloud adapters and admin commands (Node), the Fleet Hub (TypeScript on Cloudflare), and `pc-probe` (C#).

## Build and test

`door` verifies Blood packages when `blood` is installed on the runner. Run this in the package you changed before you install its binary:

```bash
cd tools/<name>-blood
blood check --all-errors
blood lint
blood test --release
blood build --release -o <name>   # add .exe on Windows
```
