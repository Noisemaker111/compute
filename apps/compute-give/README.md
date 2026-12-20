# Compute Give

Compute Give lets you share a Windows PC with a trusted Fleet Hub. The app fetches the worker from that hub after you pair. See [pairing and build instructions](../../docs/machines.md#pair-a-windows-pc).

## Choose the access level

**Sandboxed sharing is the default.** Leave Full PC access off, set limits, choose **Allow resource usage** and enter the hub’s six-digit code. Check that the app confirms the sandbox before accepting jobs.

**Full PC access runs host commands as your Windows user.** Only grant it to an operator you trust with your files and credentials. The timer starts at 30 minutes and can be set from 5 minutes to 8 hours. Choose **Revoke pairing** or **Back to sandbox** for expiry. Use **Lock sandbox** to end host access early. Read the [security model](../../docs/security.md#timed-full-pc-access) for direct-command behavior.

Closing the window hides the app in the tray. Quit stops the app-managed worker but keeps the pairing for the next launch. Revoke removes the local pairing and attempts to notify the hub. If offline, verify revocation on the hub as well.

## The worker it runs (`src/worker.rs`)

Once allowed, or at launch with a valid pairing:

1. A worker already answering on `config.json` (the owner's own PCs) is used as is and never stopped by the app.
2. `<home>\worker\worker.mjs` is fetched from `<hub>/worker.mjs` on every start (same WinHTTP client as pairing, 2 MB cap) and must be the compute worker (`#!/usr/bin/env node`, honours `COMPUTE_DEVICE_TOKEN` and `COMPUTE_WORKER_DIR`); offline, the last good copy runs. `<home>` is the folder holding `pairing.dpapi`.
3. Runtime: `COMPUTE_GIVE_RUNTIME`, else Node 22+ (version read from node.exe's file version, nothing started) then Bun on `PATH`, else `<home>\runtime\node.exe`, else the official `win-x64/node.exe` of nodejs.org's `latest-v24.x`, downloaded once and kept only if its SHA-256 matches that release's `SHASUMS256.txt`.
4. `<runtime> worker.mjs --hub <hub> --device-id <id> --name <label>`, hidden, cwd and `COMPUTE_WORKER_DIR` = the folder of `config.json`. `COMPUTE_DEVICE_TOKEN` is only in the child's environment block (never argv, never a file). It inherits exactly NUL + its log handle (`<home>\worker\worker.log`); started suspended, put in a kill-on-close Job Object owned by the app, then resumed, so the app quitting or crashing kills the whole tree.
5. Each new `config.json` with a control port (written after the spawn) makes the app reconnect. Exit 0/1 (left the fleet / bad arguments) is shown, not retried; a crash restarts with a growing pause, up to 5 quick tries.

## Contracts the hub and worker must meet

- `POST <hub>/api/pair/redeem` `{ code, deviceName, hardware: { cpuModel, cores, ramTotalGb, gpuName?, vramTotalGb? } }` → 200 `{ deviceId, deviceToken, hubUrl?, label? }`. 400 malformed, 401/404 wrong, 410 expired or used, 429 rate-limited. `hubUrl`, when sent, must be the same origin that was asked, or nothing is saved. Token: 16–1024 printable ASCII, no spaces.
- `POST <hub>/api/pair/revoke`, `Authorization: Bearer <deviceToken>`, `{ deviceId }`. 2xx, 401, 404 and 410 all count as revoked.
- `GET <hub>/worker.mjs`: the standalone worker bundle (`compute-fleet/scripts/bundle-agent.mjs`).
- Hub address: `COMPUTE_HUB_URL`, else `hubUrl` from `~/.compute-fleet/config.json` or `hub.json`, else build-time `COMPUTE_GIVE_HUB_URL` (placeholder `https://compute.example.com`; plain `http://` only to `127.0.0.1`/`localhost`). Deliberately not editable in the window. WinHTTP: system TLS + certificate checks, TLS 1.2+, redirects off, answer size caps.
- Pairing file: `%LOCALAPPDATA%\ComputeGive\pairing.dpapi` (override `COMPUTE_GIVE_PAIRING`, which also moves `worker\` and `runtime\`), DPAPI CurrentUser with entropy `compute-give/pairing/v1`; the sealed record includes the hub, device identifier, token, label, pairing time and any access timer. Only the app opens it; the worker gets the token from the app's spawn.
- Worker `/status` exposes the sandbox status and any live `hostAccess` grant. Check the grant separately from sandbox availability.

- While allowed, the app talks to the worker's control API (`127.0.0.1:<controlPort>`, `Authorization: Bearer <controlToken>`) from `%USERPROFILE%\.compute-worker\config.json` (override `--config <path>` or `COMPUTE_GIVE_CONFIG`). Profiles live beside it in `profiles.json`.

## Commands

From the repository root on Windows with Rust, MSVC build tools and Node or Bun installed, run the following in PowerShell.

```powershell
cargo test --manifest-path apps/compute-give/Cargo.toml
$env:COMPUTE_GIVE_HUB_URL = "https://compute.example.com"
cargo build --release --manifest-path apps/compute-give/Cargo.toml
```

Replace the example URL with your own hub before distributing the executable. Network integration tests are opt-in with `cargo test --manifest-path apps/compute-give/Cargo.toml -- --ignored real_`.

- Real exe end to end: `bun apps/compute-give/scripts/e2e.ts [--exe <path>]` drives the release exe headless (Allow, code, submit) against a loopback hub serving the real worker bundle: Sandbox Wall ON, token on no command line, 0 processes left after exit and after a hard kill.

- From the app directory, run `.\target\release\compute-give.exe --demo` for a preview without a worker or hub.
