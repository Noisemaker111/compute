# compute-door (Blood v0.0.19)

Native Linux replacement for `tools/compute-pool/door.ts` (`compute-door.service`).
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

Automated install (prefers staged `/srv/t3/.cache/blood-bins/compute-door`, keeps `/usr/local/lib/compute/door.ts` for fallback/rollback):

```bash
sudo compute vps-guard --apply
```

Manual cutover:

```bash
# 1. Install root-owned binary alongside existing door.ts (kept for instant rollback)
sudo install -o root -g root -m 0755 /srv/t3/.cache/blood-bins/compute-door /usr/local/bin/compute-door
/usr/local/bin/compute-door --version
sudo /usr/local/bin/compute-door --sweep

# 2. Back up the Bun unit file and point ExecStart at /usr/local/bin/compute-door
sudo cp -a /etc/systemd/system/compute-door.service /etc/systemd/system/compute-door.service.bun.bak
sudo sed -i 's|^ExecStart=.*|ExecStart=/usr/local/bin/compute-door|' /etc/systemd/system/compute-door.service

# 3. Reload and restart
sudo systemctl daemon-reload
sudo systemctl restart compute-door.service

# 4. Verify live health, RSS, and journal startup line
systemctl status compute-door.service --no-pager
sudo journalctl -u compute-door.service -n 20 --no-pager
ps -o pid,user,rss,vsz,comm,args -p "$(systemctl show -p MainPID --value compute-door.service)"
```

## Instant Rollback (root on the Linux host)

```bash
sudo cp -a /etc/systemd/system/compute-door.service.bun.bak /etc/systemd/system/compute-door.service
sudo systemctl daemon-reload
sudo systemctl restart compute-door.service
systemctl status compute-door.service --no-pager
```
