# Cloud T3 Workers

Running whole T3 Code worker threads (the agent CLI, its git worktree, builds, tests, `door` landings, and headless browsers) on a remote Linux host—linked into the desktop T3 app via native **Linked Environments** (`PeerLinks`)—so zero checkout, git polling, Defender scan, or build load lands on the PC. Compare hosting offers with `compute catalog` and check balances with `compute credits`.

## 1. How T3 Linked Environments Work (Zero T3 Restart, Zero Public Ports)

T3 Code already ships everything needed for remote workers:
- **Transport**: The remote Linux host runs T3 Code bound strictly to `127.0.0.1:3773` (`T3CODE_LAN=false`, **zero public ports**). The PC reaches it over an authenticated encrypted tunnel:
  - SSH host / VPS / bare metal: `ssh -N -L 127.0.0.1:13773:127.0.0.1:3773 ...` (`127.0.0.1:3778` is reserved by `gpu-broker`)
    Set `"reversePorts": [8317]` on a worker host to also forward the worker's loopback port 8317 to the same port on the machine running SSH. This uses loopback reverse SSH forwarding (`-R 127.0.0.1:8317:127.0.0.1:8317`), allowing OpenCode to use GPT models through the PC's local CLIProxyAPI hub without copying personal OAuth credentials to the remote host. Never proxy Google's signed `agy` binary or put Claude through OpenCode.
  - Boat.dev sandbox: `boat forward <sandbox-id> 13773:3773`
- **Linking (no T3 restart)**: `t3 environment link --from - --access full-access` writes directly to `peer_environment_links` in T3's SQLite database and secret store while the desktop app stays running; the pairing code travels over stdin only (never argv, git, logs, or chat).
- **Visibility in the same T3 UI**: Remote threads stream live in the desktop T3 UI via `PeerThreadRelay`; full-access links support one-click **Connect to interact**.
- **Zero PC load**: Checkouts, worktrees, git polling, `bun`/`cargo` builds, `door` landings, and Playwright Chromium all execute on the remote Linux host.
- **Privacy isolation**: The PC's chat store (`statev2.sqlite`), private quote lists, personal Chrome profiles, and local logs **never leave the PC**. The remote host gets only clean GitHub repo clones and minimal worker credentials (`chmod 600`, pushed over stdin/SSH, never via git/logs/chat).

## 2. Host-Agnostic Setup & Lifecycle (`t3-worker.mjs`, `t3-worker-bootstrap.sh`)

Permanent fleet hosts are the entries in `tokens-and-context/harness/hosts.json`: `4thwall sync` gives them the CLIs and subscription settings and keeps the PC's tunnel tasks, and `bun run t3:release` in `customize` gives them T3 as the `t3.service` user unit. Do not set those up by hand. The script and config below are for temporary workers.

Hosts are configured in `~/.compute-fleet/t3-workers.json` with a `boat` or `ssh` driver. A `gcp` driver exists but [cannot start a VM](cloud.md#google-cloud-platform-switched-off).
- **Bootstrap any Ubuntu/Debian host**: `bash tools/compute-pool/t3-worker-bootstrap.sh --label cloud-worker-1 --port 3773`
  - Installs Node/Bun/git/gh/ripgrep/Playwright deps, `t3` loopback-only systemd service (`enable-linger`, `t3 browser setup`), official unmodified provider CLIs, periodic 5-min dirty-worktree checkpoint timer (`refs/heads/wip/cloud/<host>/<branch>`, never `main`), and a blocking GCP Spot preemption event watcher (`t3-worker-preempt-watch.sh`).
- **Start on demand & stop when idle**: `workerHostUp` checks the driver's spend guard first (`boatGuard`, plan hours only, for Boat). `evaluateIdleStop` + `workerHostStop` checkpoint dirty worktrees and flush SQLite WAL before stopping idle metered VMs (`boat stop` keeps a 14-day snapshot at `$0/h`). Flat-rate SSH hosts stay warm (`$0/h` marginal).

### Verified Live Worker Findings (2026-12-22)

- **Remote worktree isolation is available**: On T3 0.1.16, `worktreeLaunchWithoutBaseRef: true` was verified live. The older note about missing worktree isolation for remote writers is resolved.
- **Use a fresh worker identity**: Every worker user must have its own freshly generated `environment-id`. Never copy an existing `.t3/userdata/environment-id` from another host or user; doing so collides with the existing environment identity.
- **Standalone server bundle**: The built `t3code-custom` bundle at `apps/server/dist/bin.mjs` runs standalone on Node 24 when accompanied by the native/runtime packages `@ff-labs/fff-node`, `ffi-rs`, `koffi`, `undici`, `node-pty`, and `proper-lockfile` plus transitive dependencies. Exclude `*.map` files from the deployed bundle. A worker footprint is approximately 620 MB of disk and 860 MB of RAM for the `t3` server plus one active OpenCode worker; budget about 0.5 GB of RAM per additional OpenCode worker.
- **Host contention matters**: A shared host already running the door runner, compute pool jobs, and test servers experiences CPU and disk contention and is not a good fit for 10 parallel workers. A clean dedicated remote worker host is recommended for 10 parallel workers; so far, 3 concurrent OpenCode workers have been verified live on the shared host (4/4 landed through door, ~0.5 GB RAM each plus ~0.4 GB for the `t3` server).

## 3. Provider Compliance & Sign-In Steps on a Second Linux Machine

Check each provider before signing in; never share a personal subscription across multiple people, and never wrap or proxy official binaries into unofficial clients:

| Provider | Second-Machine Policy | Install & Sign-In on Remote Host |
| --- | --- | --- |
| **Claude Code (`claude`)** | Allowed on your own personal dev VM using the **official unmodified CLI** (do not extract OAuth tokens into third-party wrappers/proxies). | Install from the official distribution and run `claude auth login` (headless OAuth code flow; requires user browser click) or configure `ANTHROPIC_API_KEY`. |
| **Codex (`codex`)** | Allowed on your own personal single-user dev VM using the official Codex CLI (`device-auth` or API key). | `npm i -g @openai/codex` -> `codex login --device-auth` (enable device code sign-in in account security settings; user approves code) or configure `OPENAI_API_KEY`. |
| **OpenCode (`opencode`)** | Fully allowed anywhere (API key auth, e.g. OpenRouter). | `npm i -g @opencode/cli` -> push minimal API key over SSH stdin (`chmod 600`). |
| **Antigravity (`agy`)** | **Official signed binary ONLY — NEVER through a proxy or wrapper.** | Enable Antigravity in T3 **Settings → Providers** on the remote environment (downloads Google's official Linux managed runtime) -> remote browser code sign-in. |

## 4. Launch Calls & PC-Only Boundary

Once linked (`t3_environment_links` returns `<env-id>` and `t3_project_list({ environmentId: "<env-id>" })` returns `<proj-id>`):

```json
// Top-level thread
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
- PC-local telemetry, T3 desktop UI verification, and operations reading the local chat store (`statev2.sqlite`).
