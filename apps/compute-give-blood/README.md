# Compute Give (Blood)

Pure Blood `v0.0.19` + thin Win32 UI/tray/DPAPI/WinHTTP C shim (`sys_shim.c`) replacing the former Rust `apps/compute-give/` crate. Zero Rust/Cargo dependency and zero D3D12/GPU driver memory while gaming.

## Security & Pairing

- Starts offline (`Not allowed yet: nothing is sent anywhere.`).
- **Allow resource usage** takes a 6-digit pairing code from the Fleet Hub and redeems it over WinHTTP (TLS 1.2+, certificate checks, redirects disabled, plain `http://` only to `127.0.0.1`/`localhost`).
- Stores `{ hubUrl, deviceId, deviceToken, label, pairedAt }` sealed with Windows DPAPI (`CurrentUser`, entropy `compute-give/pairing/v1`) in `%LOCALAPPDATA%\ComputeGive\pairing.dpapi` (override `COMPUTE_GIVE_PAIRING`).
- Spawns the downloaded `/worker.mjs` hidden inside a kill-on-close Job Object owned by the app. `COMPUTE_DEVICE_TOKEN` is passed strictly in the child's environment block — never on `argv` or in `config.json`.
- Closing the window hides to the system tray; **Quit** or a hard kill terminates the worker tree cleanly. **Revoke access** stops the worker, wipes the pairing file, and notifies the hub.

## Commands

```powershell
cd apps/compute-give-blood
blood check --all-errors
blood test --release
blood build --release -o build/compute-give.exe
```

End-to-end test (headless, loopback hub + real `worker.mjs` bundle):

```powershell
bun apps/compute-give-blood/scripts/e2e.ts
```
