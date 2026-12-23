# Cloud T3 Workers (Host-Agnostic Architecture & Field Notes)

Running whole T3 Code worker threads (the agent CLI, its git worktree, builds, tests, `door` landings, and headless browsers) on a remote Linux host—linked into the desktop T3 app via native **Linked Environments** (`PeerLinks`)—so zero checkout, git polling, Defender scan, or build load lands on the PC.

## 1. What Was Tried Before (and Why Each Didn't Stick)

1. **Per-command offloading (`compute` remote-first, Dec 2026)**:
   - Offloading individual `cargo`/`bun test` commands cut peak build CPU, **but left the T3 worker threads themselves on the PC**.
   - Worktree setup (`vp i` taking 136–144 s on Windows), git polling/checkout/status, Windows Defender scanning worktrees (~1,550–3,800 CPU-s/h), local agent CLIs, first-run commands (919 heavy calls / 267k processes/day that history routing cannot predict), and `--here` escapes still saturated the PC at 5–7 parallel threads.
2. **Whole worker threads on the live game host (tried 2026-12-21)**:
   - Native T3 linked environments worked cleanly on a 20 s read-only probe, but Ops halted it immediately because that host runs live game servers (4c/8t, 52 GB free disk), its repo checkouts were stale, and at the time landing assumed a Windows PC checkout (before `door` replaced PC landing).
3. **Old dedicated VPS T3 agent host (failed since 2026-12-10)**:
   - Ran an outdated T3 server without Tailscale or version sync; failed after the Dec 10 migration and was never repaired because that VPS subscription is ending Dec 29.
4. **Local PC sandbox VM (linked 2026-12-09, offline since 2026-12-16)**:
   - Ran on the PC's own hardware, so it still consumed the PC's CPU, RAM, and disk.
5. **GCP credit tracking before 2026-12-22 (`$89.76 - $2.35/day` guess)**:
   - `compute` started from one manual Billing console read (`$89.76`, Dec 20) and extrapolated unseen Vertex AI / Gemini burn at a flat `$2.35/day`, reporting `$85.19` left when Google's official Cloud Billing Pub/Sub budgets already reported `$0.00` left and `$7.38` real money billed.
   - Worse, `gcp-door.mjs` had no credit or daily-cap guard at all.
   - **Fixed (`gcp-credits.mjs`, `gcp.mjs`, `gcp-door.mjs`, `capacity.mjs`, `cost.mjs`, `door-cutover.sh`)**: `compute` now reads ONLY the official billing figure from the customize hub (`/api/usage/gcp-credits`), shows reading age, reports `unknown` when missing or stale (>24 h), and refuses EVERY GCP start (pool, door runner, cutover, keeper, cloud worker) on `$0`, unknown, stale, below `$5` floor, or over `dailyCapUsd`.

## 2. How T3 Linked Environments Work (Zero T3 Restart, Zero Public Ports)

T3 Code already ships everything needed for remote workers:
- **Transport**: The remote Linux host runs T3 Code bound strictly to `127.0.0.1:3773` (`T3CODE_LAN=false`, **zero public ports**). The PC reaches it over an authenticated encrypted tunnel:
  - SSH host / VPS / bare metal / GCP: `ssh -N -L 127.0.0.1:13773:127.0.0.1:3773 ...` (`127.0.0.1:3778` is reserved by `gpu-broker`)
    Set `"reversePorts": [8317]` on a worker host to also forward the worker's loopback port 8317 to the same port on the machine running SSH. This uses loopback reverse SSH forwarding (`-R 127.0.0.1:8317:127.0.0.1:8317`), allowing OpenCode to use GPT models through the PC's local CLIProxyAPI hub without copying personal OAuth credentials to the remote host. Never proxy Google's signed `agy` binary or put Claude through OpenCode.
  - Boat.dev sandbox: `boat forward <sandbox-id> 13773:3773`
- **Linking (no T3 restart)**: `t3 environment link --from - --access full-access` writes directly to `peer_environment_links` in T3's SQLite database and secret store while the desktop app stays running; the pairing code travels over stdin only (never argv, git, logs, or chat).
- **Visibility in the same T3 UI**: Remote threads stream live in the desktop T3 UI via `PeerThreadRelay`; full-access links support one-click **Connect to interact**.
- **Zero PC load**: Checkouts, worktrees, git polling, `bun`/`cargo` builds, `door` landings, and Playwright Chromium all execute on the remote Linux host.
- **Privacy isolation**: The PC's chat store (`statev2.sqlite`), private quote lists, personal Chrome profiles, and local logs **never leave the PC**. The remote host gets only clean GitHub repo clones and minimal worker credentials (`chmod 600`, pushed over stdin/SSH, never via git/logs/chat).

## 3. Host-Agnostic Setup & Lifecycle (`t3-worker.mjs`, `t3-worker-bootstrap.sh`)

One codebase supports three drivers (`gcp`, `boat`, `ssh`) configured in `~/.compute-fleet/t3-workers.json`:
- **Bootstrap any Ubuntu/Debian host**: `bash tools/compute-pool/t3-worker-bootstrap.sh --label cloud-worker-1 --port 3773`
  - Installs Node/Bun/git/gh/ripgrep/Playwright deps, `t3` loopback-only systemd service (`enable-linger`, `t3 browser setup`), official unmodified provider CLIs, periodic 5-min dirty-worktree checkpoint timer (`refs/heads/wip/cloud/<host>/<branch>`, never `main`), and a blocking GCP Spot preemption event watcher (`t3-worker-preempt-watch.sh`).
- **Start on demand & stop when idle**: `workerHostUp` checks the driver's spend guard first (`checkGcpStartGuards` for GCP, `boatGuard` plan-hours-only for Boat). `evaluateIdleStop` + `workerHostStop` checkpoint dirty worktrees and flush SQLite WAL before stopping idle metered VMs (`gcloud instances stop` -> disk-only cost; `boat stop` -> 14-day snapshot at `$0/h`). Flat-rate SSH hosts stay warm (`$0/h` marginal).
- **Spot preemption safety**: GCP worker VMs use `--provisioning-model=SPOT --instance-termination-action=STOP --no-boot-disk-auto-delete` (no `compute-pool=1` label so orphan sweep never deletes them). On a 30 s preemption warning, the watcher checkpoints dirty worktrees to `origin` and cleanly stops T3 before power-off; restarting brings every worktree and thread back intact.

### Verified Live Worker Findings (2026-12-22)

- **Remote worktree isolation is available**: On T3 0.1.16, `worktreeLaunchWithoutBaseRef: true` was verified live. The older note about missing worktree isolation for remote writers is resolved.
- **Use a fresh worker identity**: Every worker user must have its own freshly generated `environment-id`. Never copy an existing `.t3/userdata/environment-id` from another host or user; doing so collides with the existing environment identity.
- **Standalone server bundle**: The built `t3code-custom` bundle at `apps/server/dist/bin.mjs` runs standalone on Node 24 when accompanied by the native/runtime packages `@ff-labs/fff-node`, `ffi-rs`, `koffi`, `undici`, `node-pty`, and `proper-lockfile` plus transitive dependencies. Exclude `*.map` files from the deployed bundle. A worker footprint is approximately 620 MB of disk and 860 MB of RAM for the `t3` server plus one active OpenCode worker; budget about 0.5 GB of RAM per additional OpenCode worker.
- **Host contention matters**: A shared host already running the door runner, compute pool jobs, and test servers experiences CPU and disk contention and is not a good fit for 10 parallel workers. A clean dedicated remote worker host is recommended for 10 parallel workers; so far, 3 concurrent OpenCode workers have been verified live on the shared host (4/4 landed through door, ~0.5 GB RAM each plus ~0.4 GB for the 	3 server).

## 4. Provider Compliance & Sign-In Steps on a Second Linux Machine

Check each provider before signing in; never share a personal subscription across multiple people, and never wrap or proxy official binaries into unofficial clients:

| Provider | Second-Machine Policy | Install & Sign-In on Remote Host |
| --- | --- | --- |
| **Claude Code (`claude`)** | Allowed on your own personal dev VM using the **official unmodified CLI** (do not extract OAuth tokens into third-party wrappers/proxies). | Install from the official distribution and run `claude auth login` (headless OAuth code flow; requires user browser click) or configure `ANTHROPIC_API_KEY`. |
| **Codex (`codex`)** | Allowed on your own personal single-user dev VM using the official Codex CLI (`device-auth` or API key). | `npm i -g @openai/codex` -> `codex login --device-auth` (enable device code sign-in in account security settings; user approves code) or configure `OPENAI_API_KEY`. |
| **OpenCode (`opencode`)** | Fully allowed anywhere (API key auth, e.g. OpenRouter). | `npm i -g @opencode/cli` -> push minimal API key over SSH stdin (`chmod 600`). |
| **Antigravity (`agy`)** | **Official signed binary ONLY — NEVER through a proxy or wrapper.** | Enable Antigravity in T3 **Settings → Providers** on the remote environment (downloads Google's official Linux managed runtime) -> remote browser code sign-in. Avoid Vertex/Gemini API keys while GCP free credit is `$0.00`. |

## 5. Exact HQ Launch Calls & PC-Only Boundary

Once linked (`t3_environment_links` returns `<env-id>` and `t3_project_list({ environmentId: "<env-id>" })` returns `<proj-id>`):

```json
// Top-level worker thread
t3_thread_launch({
  "environmentId": "<cloud-env-id>",
  "projectId": "<remote-project-id>",
  "title": "Short task title",
  "runtimeMode": "full-access",
  "workspaceStrategy": { "type": "worktree", "branch": "t3/task-slug", "startFromOrigin": true },
  "message": "<task brief>"
})

// Delegated child task
delegate_task({
  "task": "<task brief>",
  "title": "Short task title",
  "isolation": "worktree",
  "target": { "environmentId": "<cloud-env-id>", "projectId": "<remote-project-id>" },
  "toolSummary": "Run delegated cloud worker"
})
```

### Work That Stays on the PC (Never Route to Linux Cloud Worker)
- Windows-only builds, Windows installers/Electron packaging, and Windows-only tests (OpenARK Windows client/payload crates, Win32 Job Objects).
- Tasks requiring the owner's signed-in Chrome browser (existing web sessions, hosting/billing consoles, Chrome extensions).
- Live ARK game client smoke probes and local RTX 3070 GPU/rendering tasks.
- Live Ettin service, PC-local telemetry, T3 desktop UI verification, and operations reading the local chat store (`statev2.sqlite`).

## 6. Host Options & Price Comparison (Live 2026-12-22, Including GCP at Real Money)

Google free credit is **$0.00** (real money already billed: `$7.38`), so **every GCP VM now costs real money** and is blocked by the credit guard until explicitly re-approved. This also blocks the Dec 27 `door` cutover (Spot VM, `~$80/mo` real money).

| Option | Specs & Worker Headroom | Cost (Price List / Live Billing) | Notes |
| --- | --- | --- | --- |
| **Current paid VPS (already paid)** | 12 vCPU / 48 GB / 400 GB SSD (~7 workers alone, or door + 2–3) | **$0 extra until Dec 29**; renew **$30/mo ($1.00/day)** EU / **$39.60/mo** US | Currently carries the door runner until Dec 27 cutover; renewing covers both door + workers for 1/4 of GCP real money. |
| **Boat.dev (already paid)** | 8 vCPU / 16 GB (~3 workers/host) | **$0 extra until ~Dec 26–29** (106 plan h + 139 pack h left; pool burns ~31 h/day); `$100/mo` plan = +$80/mo | Great for burst / stop-when-idle (`$0/h` stopped, 14-day snapshot), but current `$20` plan hours are nearly exhausted by pool builds. |
| **Google Colab (already paid)** | 2,065 CU left (lapsing ~Mar 22) | **$0 extra** | Ephemeral VMs only — good for `compute` builds/GPU, unsuitable as a persistent T3 worker host. |
| **GCP Spot — REAL MONEY** | Worker VM (4 vCPU / 16 GB / 100 GB, ~2–3 workers) | **$0.060/h** running (**$0.014/h** stopped) -> **$1.43/day ($43/mo)** 24/7, **$0.88/day ($27/mo)** at 12 h/day | Cloud Billing Catalog, US region, 2026-12-21. **Blocked at `$0` credit.** |
| **GCP Spot Door + Worker — REAL MONEY** | Door VM (8 vCPU) + worker VM (4 vCPU) | **$4.07/day (~$123/mo)** 24/7, or **$3.52/day (~$107/mo)** at 12 h/day worker | Excludes Vertex/Gemini API usage and idle storage (`~$1.25/mo`). **Blocked at `$0` credit.** |
| **Linveo VPS (US Ohio)** | 8c/8t Xeon / 30 GB ECC / 200 GB NVMe (~4–5 workers) | **$22/mo ($0.72/day)** flat, $0 setup | In stock (`compute catalog`). Cheapest dedicated cloud worker host. |
| **OVHcloud VPS (2027, US-East VA)** | 8 vCore / 24 GB ECC / 200 GB NVMe, 23 ms (~4–5 workers) | **$27.50/mo ($0.90/day)** flat, $0 setup | In stock (`compute catalog`). Low latency to US East. |
| **Hop One bare metal (PA)** | 6c/12t 4.2 GHz / 64 GB / 1 TB NVMe, ~18 ms (~6–7 workers) | **$49.95/mo ($1.64/day)** flat, $0 setup | In stock (`compute catalog`). Dedicated hardware—holds **both** `door` + 3–5 T3 workers for less than half of GCP real money. |
