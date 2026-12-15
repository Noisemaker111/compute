<!-- compute-give: the Rune desktop app + tray icon a PC owner uses to lend their PC to the pool: offline Allow screen, 6-digit code pairing (DPAPI-sealed device token), self-installed sandboxed worker (worker.rs), sliders/profiles, pause/stop, one-click Revoke. -->
# Compute Give

One exe is the whole install on a friend's PC: it fetches and runs the worker itself once allowed.

Three states, one window plus a notification-area (tray) icon:

1. **Not allowed** (first run, after Revoke): what it does, the Sandbox Wall, the limits to set, and **Allow resource usage**. No network request, no child process, no worker file: nothing at all leaves the PC.
2. **Entering a code**: six digits (spaces/hyphens dropped, `123 456`), sent once to the hub.
3. **Allowed**: "Setting up sandboxed worker…" while the worker is fetched and started (`src/worker.rs`), then live usage, job, profiles, sliders, Pause, Stop job, **Revoke access** (one click: stops jobs, ends the worker and every process it started, deletes the pairing, tells the hub best-effort).

Closing the window hides it to the tray (left-click brings it back; right-click: Open, Allow / Pause / Resume, Revoke access, Quit). Quit removes the icon and stops the worker (the pairing stays, so the next launch starts it again). One instance per Windows account; a second launch shows the first.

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
- Pairing file: `%LOCALAPPDATA%\ComputeGive\pairing.dpapi` (override `COMPUTE_GIVE_PAIRING`, which also moves `worker\` and `runtime\`), DPAPI CurrentUser with entropy `compute-give/pairing/v1`; plaintext is JSON `{ v, hubUrl, deviceId, deviceToken, label, pairedAt }`. Only the app opens it; the worker gets the token from the app's spawn.
- Worker `/status` must say `"wall": true` when every job runs behind the AppContainer + Job Object wall; the window shows "Sandbox Wall ON" only then (otherwise "not confirmed", amber).
- While allowed, the app talks to the worker's control API (`127.0.0.1:<controlPort>`, `Authorization: Bearer <controlToken>`) from `%USERPROFILE%\.compute-worker\config.json` (override `--config <path>` or `COMPUTE_GIVE_CONFIG`). Profiles live beside it in `profiles.json`.

## Commands

- Tests: `COMPUTE_HOOK_OFF=1 cargo test` (Windows: DPAPI, WinHTTP, Job Objects and node are real; loopback stand-in hub and worker; every scene laid out headless with an overflow check). Needs Node 22+ or Bun on `PATH`.
- Real-world proofs (slow, network): `COMPUTE_HOOK_OFF=1 cargo test -- --ignored real_` downloads the real node.exe from nodejs.org (SHA-256 checked) and runs the hub's real worker bundle behind the app.
- Real exe end to end: `bun apps/compute-give/scripts/e2e.ts [--exe <path>]` drives the release exe headless (Allow, code, submit) against a loopback hub serving the real worker bundle: Sandbox Wall ON, token on no command line, 0 processes left after exit and after a hard kill.
- Windows exe: `COMPUTE_HOOK_OFF=1 cargo build --release` (the compute hook would otherwise build it on the Linux VPS). A worktree can share the main checkout's build cache with `CARGO_TARGET_DIR=<main checkout>\apps\compute-give\target`.
- Snaps (point the config and pairing at a temp folder so a snap never touches the real ones): `COMPUTE_GIVE_CONFIG=<tmp>\config.json COMPUTE_GIVE_PAIRING=<tmp>\pairing.dpapi target/release/compute-give.exe --scene <offline-unpaired|enter-code|enter-code-error|setting-up|paired-sandboxed|work|away|gaming|auto-paused|paused|custom|saved|offline> --snap snaps/<name>.png --size 420x640`
- No worker, no hub: `--demo`.
