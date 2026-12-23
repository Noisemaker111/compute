# compute-supervise (Blood)

Pure Blood `v0.0.19` + thin cross-platform C Win32/POSIX shim (`sys_shim.c`) replacing the former Rust `tools/compute-supervise/` crate. Zero Rust/Cargo dependency.

## Modes

- **Protocol mode** (Windows, driven by `tools/compute-pool/supervise.mjs`): Job Object containment, isolated desktop, `CREATE_SUSPENDED` assignment, IOCP event pump, base64 output streaming, low I/O priority, pre-teardown DbgHelp/PDB stack sampling, `--wait-start`, `detach`.
- **Guard mode** (Windows, `pc-sandbox`): long-lived Job Object containment, rotating JSONL telemetry, hot-reloaded `limits.json`, `suspend`/`resume`/`killpid`/`tick`/`kill`, CRT descriptor forwarding (`--passthrough-stdio`).
- **Standalone run** (Windows + Linux): direct-exec fast path (skips shell boot), `--stall`, `--spin`, `--timeout`, `--until-log`, `--fail-on`, `--sift`, `--json`.
- **`--watch-ancestors <pid> [...]`** (Windows): Toolhelp parent chain + `WaitForMultipleObjects`.
- **`--sample-pid <pid> [--samples N] [--json]`**: live PDB stack traces on Windows / `/proc` `wchan` on Linux.

## Build & test

```sh
cd tools/compute-supervise-blood
blood check --all-errors
BLOOD_RT_SCRUB=1 blood test --release
blood build --release -o ../compute-pool/win-supervise.exe
```

On Windows, `tools/native.mjs` builds `tools/compute-pool/win-supervise.exe` automatically when missing or older than any source in this folder.
