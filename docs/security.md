# Security Model

Use trusted commands on your own machines. A Windows Job Object or Linux process group controls process lifetime. Commands can still read files and use credentials available to the account running them. The Windows sharing app adds a separate AppContainer boundary.

## What gets synced

Treat a remote machine as a recipient of your repository. Compute can send Git objects for HEAD, tracked edits and untracked files, including changes outside the current subdirectory. The remote can retain Git objects between jobs. Ignoring a file does not remove it from earlier commits. Review `git status --short --untracked-files=all` and the repository history before using a provider. Use `--here` to keep a job local.

## Threat Model & Boundaries

| Layer | Mechanism | What it prevents |
|---|---|---|
| **Lent Windows PCs (Friends)** | Windows AppContainer (`--wall`) + Kill-on-Close Job Object (`worker-exec.exe`) | Jobs reading the host user's personal files, credentials, or browser profiles; `OpenProcess(PROCESS_VM_READ)` against owner processes; outbound network exfiltration; ghost background processes after job exit or revoke. |
| **Local Windows Jobs & Sandbox** | Kill-on-Close Windows Job Object (`win-supervise.exe`, `pc-sandbox-supervisor.exe`) + optional isolated local user (`--user compute-agent`) | Orphaned subprocesses outliving a command; runaway RAM/CPU; access to personal folders/processes when running under `--user compute-agent`. |
| **Linux Jobs & Servers** | Per-job `systemd` user scopes (`cgroup v2`, `cgroup.kill`) + `compute-pool.slice` (`CPUWeight=idle`) | Orphaned process trees holding SSH pipes open; pool workloads starving latency-sensitive host services. |
| **Friend Pairing & Credentials** | 2-minute single-use 3-strike 6-digit codes + SHA-256-hashed `cg_` tokens + Windows DPAPI | Brute-forcing pairing codes; storing plaintext device tokens on the hub or in process command lines (`argv`). |
| **Fleet Hub API** | `ADMIN_TOKEN` + `JOIN_TOKEN` + optional Cloudflare Access JWT verification inside the Worker | Unauthorized job dispatch, node registration, or dashboard access. |
| **Tests & Local Dev** | `COMPUTE_STATE_DIR` + `COMPUTE_ALLOW_REAL_CLOUD=0` | Tests mutating real `~/.compute-fleet/` state or accidentally spawning live SSH/cloud VMs. |

## Windows AppContainer Wall (`--wall`)

Every job executed on a friend's PC via `compute-give.exe` runs inside `worker-exec.exe --wall` (`compute-fleet/worker-agent/worker-exec.cs`), which requires neither Hyper-V nor administrator privileges:

1. **Zero capabilities:** Each job launches inside a fresh per-job Windows AppContainer with zero capability SIDs—no network capability, no Documents library, and no access to the host user's profile (`%USERPROFILE%`).
2. **Explicit path ACLs:** Only `--cwd` receives read/write access for the container SID, and explicitly passed `--ro` runtime directories receive read+execute. `TEMP` and `TMP` are redirected into the container's own temporary profile directory.
3. **Process memory wall:** Host process objects carry a no-read-up mandatory label and grant no ACE to the AppContainer SID, so `OpenProcess(PROCESS_VM_READ)` against any host process fails with `ERROR_ACCESS_DENIED`.
4. **Automatic cleanup:** On job exit or revocation, `worker-exec.exe` removes the temporary ACEs and deletes the AppContainer profile. Profiles left behind by a hard power loss or killed supervisor are swept automatically on the next `--wall` run.
5. **Verified status:** The worker's `/status` endpoint reports `"wall": true` only when AppContainer enforcement is active; `compute-give.exe` displays **Sandbox Wall ON** only when confirmed (and warns in amber otherwise).

## Zero-Ghost Process Teardown

### Windows Job Objects

`win-supervise.exe`, `worker-exec.exe`, and `pc-sandbox-supervisor.exe` all use the same kernel containment pattern:

- The root child process is created with `CREATE_SUSPENDED` and assigned to a Windows Job Object with `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` before executing a single instruction.
- Breakaway is disabled, so detached grandchildren (such as `start /b`) inherit the job unconditionally.
- Owner sliders apply hard CPU rate caps (`JOB_OBJECT_CPU_RATE_CONTROL_HARD_CAP`), core affinity, and hard job memory limits (`JOB_OBJECT_LIMIT_JOB_MEMORY`). OS process priority is **always Normal**—Compute never uses `BELOW_NORMAL` priority throttling.
- When the root exits—or when the user clicks **Revoke** or stops a job—the supervisor calls `TerminateJobObject` and waits on an I/O completion port for the kernel's `JOB_OBJECT_MSG_ACTIVE_PROCESS_ZERO` notification. Teardown completes in under 1 ms with 0 surviving processes.
- If the supervisor itself crashes or is killed, the OS closes the job handle and `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` terminates the entire tree automatically.

### Linux `cgroup v2` Scopes

On Linux, `tools/compute-pool/supervise.mjs` launches jobs in per-job `systemd` user scopes under `compute-pool.slice`:

- On exit, failure, or cancellation, the entire scope is terminated via `cgroup.kill` and verified empty (`cgroup.events` `populated 0`).
- When `systemd` user scopes are unavailable (e.g., minimal containers), the supervisor falls back to an isolated process group (`kill -pgid`).

## Friend Pairing Codes & DPAPI Token Storage

Pairing in `compute-fleet/worker/pair.ts` and `apps/compute-give/` is engineered to fail closed at every step:

- **Code generation:** Uniform 6-digit codes generated with `crypto.getRandomValues` using rejection sampling (no modulo bias).
- **Tight lifetime & burn limits:**
  - **2-minute TTL** (`120,000 ms`)
  - **Single-use** (immediately tombstoned on redemption)
  - **3-strike burn** (3 wrong guesses against any active code burn it permanently)
  - **Max 3 live codes** at any time
  - **Constant-time comparison** across all live codes (`matchCode`) so timing never leaks code count or prefix matches
  - **Rate limiting:** 5 failed attempts per IP per 10 minutes and 100 global failed attempts per 10 minutes (`HTTP 429`), with an 8 KiB request body cap
- **Zero plaintext storage on the hub:** Redeeming a code mints a 256-bit random `cg_` device token. The Fleet Hub stores only its SHA-256 digest (`tokenHash`).
- **Windows DPAPI on the client:** `compute-give.exe` seals `{ hubUrl, deviceId, deviceToken, label, pairedAt }` with Windows DPAPI (`CurrentUser`, entropy `compute-give/pairing/v1`) into `%LOCALAPPDATA%\ComputeGive\pairing.dpapi`.
- **Zero-exposure runtime handoff:** When `compute-give.exe` spawns the worker, `COMPUTE_DEVICE_TOKEN` is passed strictly in the child's environment block—never on the command line (`argv`) and never written to a plaintext config file.
- **Same-origin enforcement & strict TLS:** `compute-give.exe` uses WinHTTP with system TLS 1.2+ certificate validation, HTTP redirects disabled, response size caps, and rejects any redeem response whose `hubUrl` does not match the origin requested. Plain `http://` is allowed only for `127.0.0.1` / `localhost`.
- **Instant revocation:** Clicking **Revoke access** (or revoking from the hub dashboard) closes the worker WebSocket with code `4003`, kills running jobs immediately, prevents reconnect, and deletes `pairing.dpapi`.

## Fleet Hub Authentication & Fail-Closed Defaults

- **Token protection out of the box:** Every admin API (`/api/fleet`, `/api/routing`, `/api/catalog`, `/api/pair/mint`, `/ws/lease`, etc.) requires a valid `ADMIN_TOKEN` bearer token (or verified Cloudflare Access JWT). Worker WebSockets (`/ws/worker`) require `JOIN_TOKEN`, a per-machine invite token, or a paired `cg_` device token.
- **Optional Cloudflare Access:** When deployed behind a custom domain with Cloudflare Access configured (`CF_ACCESS_TEAM_DOMAIN` and `CF_ACCESS_AUD`), the Worker verifies the Access JWT against Cloudflare's JWKS directly inside the Worker. An edge misconfiguration still fails closed.
- **Minimal public bypasses:** Only zero-secret bootstrap scripts (`/install.sh`, `/install.ps1`, `/uninstall.*`), the worker bundle (`/worker.mjs`, `/worker-exec.cs`), the standalone `compute-give.exe` download, `/ws/worker`, and rate-limited pairing/guest routes bypass Access.
- **Field-by-field guest allowlisting:** Guest View sessions construct state via `buildViewState` field by field rather than object cloning, ensuring new telemetry or metadata fields stay private by default.

## Hermetic Test Isolation

Every test suite and local dry run can enforce two Layer-0 guardrails (`tools/compute-pool/state-dir.mjs`):

- `COMPUTE_STATE_DIR=<temp-dir>`: Redirects all Compute state files (`config.json`, `hub.json`, `gcp.json`, `hosts.json`, usage ledgers, warm-VM state) away from `~/.compute-fleet`. Evaluated dynamically at call time, never frozen at module import.
- `COMPUTE_ALLOW_REAL_CLOUD=0`: Fails closed with `RealCloudBlockedError` (`COMPUTE_REAL_CLOUD_BLOCKED`) before spawning any unmocked `ssh`, `gcloud`, `boat`, or cloud CLI process. `node scripts/check.mjs` sets both automatically.

## Known Limitations

- **AppContainer `--wall` is Windows-only:** Linux remote workers rely on OS user isolation and `systemd` cgroup v2 scopes rather than a filesystem namespace mount unless you run the worker inside a dedicated Linux user/container.
- **Trusted owner repos on your own PC:** `compute --here` isolates process lifetime (0 ghosts) via a Job Object or cgroup scope, not filesystem permissions, because local commands intentionally edit your working tree. Use `compute pc-sandbox start --user compute-agent` or a remote Linux server when you want filesystem isolation for local agent sessions.

For vulnerability reporting instructions, see [SECURITY.md](../SECURITY.md).
