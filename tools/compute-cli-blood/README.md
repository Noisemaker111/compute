# `compute-cli` (Native Blood v0.0.19)

Native compiled drop-in replacement for the hot read, control, placement, and fast-dispatch paths of `tools/compute.mjs` (Windows `compute-cli.exe` + Linux `compute-cli`), with lossless fallback to `node tools/compute.mjs` for unported admin/cloud subcommands and full workspace-sync orchestration.

## Ported Native Paths

- `help` / `--help` / `-h` / `help run`
- `why [<id>|last] [--json]` (backwards tail scan of `decisions.jsonl`)
- `ps [--json]` (Hub `/api/leases` + mtime-filtered local `jobs/*.json` scan)
- `tail [<id>|last] [-f] [-n N]`
- `stop <id> [--json]` (local atomic `.stop` handshake + Hub `/api/leases/<id>/stop`)
- `top` (Windows PC meter via `127.0.0.1:3779/top-history`)
- `status [--fast] [--local]` (and bare `compute --fast` / `compute --local`)
- `pick [cpu|gpu|thread|<need>] [--json]` and `place ...`
- `--dry-run` (instant local `--here` and general placement dry-run)
- `--here` fast local execution (when host is not overloaded and no `--until-*`/`--detach` supervisor flags are passed)
- `--no-sync` fast direct SSH dispatch
- `queue ls`

## Escape Hatch & Fallback

- Set `COMPUTE_USE_NODE=1` to bypass the native binary and forward 100% of invocations directly to `node tools/compute.mjs`.
- Any unported admin, cloud provisioning, or full workspace-sync command (`gcp`, `cost`, `migrate`, `vps-guard`, `guard`, `node`, `routing`, `credits`, `disk`, `worker`, `check`/`test`/`build`/`do`, full git-pack/artifact `--out` runs, etc.) transparently execs `node tools/compute.mjs` with exact raw command-line arguments and exit code.

## Build & Verify

```powershell
# Windows
cd tools/compute-cli-blood
blood check --all-errors
blood lint main.blood config.blood help.blood why.blood jobs.blood top.blood status.blood place_dispatch.blood json_util.blood sys_shim.blood cli_tests.blood
$env:BLOOD_RT_SCRUB="1"; blood test --release
blood build --release -o compute-cli.exe
```

```bash
# Linux (remote build host via blood-t3)
blood-t3 tools/compute-cli-blood -- verify
blood-t3 tools/compute-cli-blood -- build --release
```
