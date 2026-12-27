# compute-door (Blood v0.0.19)

`compute-door.service`: moves every build on the box into the idle build pool, whoever starts it.

Zero external Blood package dependencies; tiny C11 shim (`sys_shim.c`) for Linux `NETLINK_CONNECTOR` / `CN_IDX_PROC`, raw `/proc` and cgroup v2 pseudo-file I/O, signals, and `systemctl start compute-builds.service`.

## Build & verify (Linux host)

```bash
export PATH="$HOME/.blood/bin:$HOME/.local/blood:$PATH"
blood check --all-errors
blood lint
BLOOD_RT_SCRUB=1 blood test --release
blood build -o /srv/t3/.cache/blood-bins/compute-door
```

## Shadow dry-run (non-root)

```bash
/srv/t3/.cache/blood-bins/compute-door --version
/srv/t3/.cache/blood-bins/compute-door --sweep
```

For full event-loop shadow verification without root, pass `--shadow-sock <unix-dgram-path> --cgroup <dir> --proc <dir> --state <file> --passwd <file>`.

## Clean Cutover (root on the Linux host)

`compute-door.service` runs as root, so install a root-owned copy to `/usr/local/bin/compute-door` (never run directly from `t3`-writable `/srv/t3/.cache/...`). Existing build pools live inside `compute-builds.service` and are reloaded from `/run/compute-door/mirrors.json`, so restarting `compute-door.service` drops no active builds.

Install (takes the staged `/srv/t3/.cache/blood-bins/compute-door`; without a built binary it stops):

```bash
sudo compute vps-guard --apply
```
