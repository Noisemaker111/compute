# Security Model

Before running a job, decide which files the destination can see and which account will execute the command. Resource limits control CPU, memory, and process lifetime. They do not make an untrusted command safe to run under your account.

## What gets synced

Treat a remote machine as a recipient of your repository. Compute can send Git objects for HEAD, tracked edits and untracked files, including changes outside the current subdirectory. Remote machines can retain Git objects and [pinned inputs](cli.md#scripts-and-pinned-inputs) between jobs. Ignoring a file does not remove it from prior commits. Review `git status --short --untracked-files=all` and the history before using a provider. Use `--here` to keep a job local.

Keep personal settings, tokens, host inventories, logs and billing records out of source control. The [door](../CONTRIBUTING.md#before-your-first-commit) scans each change for known patterns. It cannot identify every secret. If you publish a credential, revoke or rotate it immediately, even if you have already removed the file.

## Execution boundaries

| Where the command runs | What to expect |
|---|---|
| Local workstation | The job runs with your account’s file and network access. Windows Job Objects manage the process tree and resource limits. |
| SSH server or Linux worker | The server account determines file permissions. A systemd scope or process group controls cleanup. Use a dedicated account or container for separate access rights. |
| Paired Windows PC, sandboxed | A per-job AppContainer restricts file, network and process access. A Job Object controls the process tree. |
| Paired Windows PC, timed Full PC access | A host job runs as the signed-in Windows user. It can access that user’s files, credentials and network. |
| `pc-job` on the owner's PC | The job runs as the signed-in Windows user, with that user's files and network. Its Job Object limits CPU, memory and disk priority and ends everything in it. Whoever can log in as the server user the PC connects to can run one. |

## Timed Full PC access

**Leave this off unless you trust the hub operator with your Windows account.** Compute Give offers a timer from 5 minutes to 8 hours, initially 30 minutes. The PC owner chooses whether expiry revokes the pairing or returns to sandboxed sharing. Revocation is the default. Use **Lock sandbox** to end host access early.

While the timer is active, `compute node run` can automatically choose host access for that paired PC. To require sandboxed execution on a paired PC, use `--sandbox`. The `--host-access` flag requires a live grant and fails if the timer has expired. Check `compute pair` before dispatching work.

When the grant ends, the worker stops unsandboxed jobs and refuses one it is still setting up. Expiry cannot undo changes a job already made or recall data it sent. If the app cannot reach the hub during revocation, confirm the device is gone from `compute pair` or revoke it at the hub.

## Windows AppContainer wall

For sandboxed paired jobs the Windows helper runs with `--wall`. If it cannot establish the required wall, the worker refuses the job. Each job uses a fresh AppContainer with no network capability. The job directory receives read/write access, selected runtime paths receive read/execute access, and temporary files go to the container profile. On exit the helper removes its access grants and profile. A later run sweeps abandoned profiles.

The app downloads worker code from its configured hub. Pair only with a trusted operator. The job sandbox protects against commands inside it and does not isolate the worker itself from the PC.

## Process cleanup

The native Windows supervisor and worker helper use kill-on-close Job Objects to contain descendants. On Linux, the supervisor uses systemd user scopes when available and can fall back to a process group. Cleanup and resource controls depend on the OS, permissions and delegated controllers.

## Friend Pairing Codes & DPAPI Token Storage

Pairing in `compute-fleet/worker/pair.ts` and `apps/compute-give-blood/` is engineered to fail closed at every step:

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
- **Revocation.** The app stops its worker, removes the local pairing and attempts to notify the hub. The hub invalidates the device token and closes a connected worker’s socket.

## Fleet Hub Authentication & Fail-Closed Defaults

- **Token protection out of the box:** Every admin API (`/api/fleet`, `/api/routing`, `/api/catalog`, `/api/pair/mint`, `/ws/lease`, etc.) requires a valid `ADMIN_TOKEN` bearer token (or verified Cloudflare Access JWT). Worker WebSockets (`/ws/worker`) require `JOIN_TOKEN`, a per-machine invite token, or a paired `cg_` device token.
- **Optional Cloudflare Access:** When deployed behind a custom domain with Cloudflare Access configured (`CF_ACCESS_TEAM_DOMAIN` and `CF_ACCESS_AUD`), the Worker verifies the Access JWT against Cloudflare's JWKS directly inside the Worker. An edge misconfiguration still fails closed.
- **Minimal public bypasses:** Only zero-secret bootstrap scripts (`/install.sh`, `/install.ps1`, `/uninstall.*`), the worker bundle (`/worker.mjs`, `/worker-exec.cs`), the standalone `compute-give.exe` download, `/ws/worker`, and rate-limited pairing/guest routes bypass Access.
- **Field-by-field guest allowlisting:** Guest View sessions construct state via `buildViewState` field by field rather than object cloning, ensuring new telemetry or metadata fields stay private by default.

## Test isolation

Set `COMPUTE_STATE_DIR` to a temporary directory and `COMPUTE_ALLOW_REAL_CLOUD=0` for local tests. These controls redirect CLI state and block guarded cloud and SSH calls. They are not a network sandbox. The full repository check can place missing tests on real machines. Use `node scripts/check.mjs --here-only` to prevent that placement and inspect any checks reported as **NOT RUN**.

For vulnerability reporting instructions, see [SECURITY.md](../SECURITY.md).
