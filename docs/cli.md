# CLI & Configuration Reference

## Commands

Plain `compute <cmd...>` is enough. Compute picks the machine: off your PC first, the PC only when it has measured room (no GPU job while a game runs), the next place when one cannot run the job. Don't add flags to choose a machine. Flags come before the command; the first non-flag token starts it (`--` also separates them, e.g. `compute -- status`). `compute run <...>` is the same as `compute <...>`.

`compute help` prints one screen. `compute help all` lists every command and flag, and `compute help <command>` shows one command.

The tables below are generated from the command spec (`tools/compute-api/spec.ts`), the same list `compute help all`, `compute call` and the MCP server (`compute mcp`, add it with `claude mcp add compute -- compute mcp`) are built from; `node scripts/check.mjs` fails when they differ. Typed commands are also MCP tools, named in the last column.

<!-- generated:commands (node tools/compute-api/docs.ts) -->

| Command | Description |
|---|---|
| `compute <cmd...>` | Run it on the machine this is typed on (a thread's own box), logged and timed |
| `compute --here <cmd...>` | Run it on this machine, still logged and timed; on the Windows PC a heavy build or test queues for a PC slot and runs under the Job Object ceiling |
| `compute --gpu[=<GB>\|=<tier>\|=3070!] <cmd...>` | A GPU (any, with GB of VRAM, a Colab tier like h100); 3070! pins the local GPU |
| `compute --out <glob> <cmd...>` | Also bring back files git ignores (build output), from inside the job's folder only; repeatable; compute.json `artifacts` saves typing it |
| `compute --inputs <json> <cmd...>` | Cache pinned files by SHA-256 under $COMPUTE_INPUTS on a configured Linux SSH host |
| `compute --until-log <re> \| --until-port <port> \| --until-http <url> [--detach <log>] [--fail-on <re>] [--stall <s>] <cmd...>` | End on the OS event, never a guessed timeout (tools/compute-pool/supervise.mjs): a local job runs in a Job Object / cgroup scope and its whole tree goes the moment its command exits. --until-*: exit 0 the moment the line prints / the port accepts / the URL answers 2xx-3xx (then torn down, or with --detach <log> left running, Windows); --until-port/--until-http run --here. --fail-on: exit 1 on a matching line. --stall <s>: exit 124 only when CPU, I/O and output of the whole tree are ALL flat for s seconds (a quiet compile never trips it). A crash reporter (WerFault, CrashReportClient) in the job: exit 125. Exited before the --until event: 126. A failure is logged to Compute's issue ledger (~/.compute-issues.jsonl; ISSUES_OFF=1 skips it). |
| `compute --dry-run <cmd...>` | Where it would go now, without running it |
| `compute --each <N\|a,b,c\|file> <cmd with {}>` | One job per item, in parallel (compute map: the same, with --out <glob with {}>) |
| `compute check \| test \| build \| do <task> [--list] [--dry-run]` | Discover and route repo tasks (compute do --help for options) |

### Running jobs

| Command | Description | MCP tool |
|---|---|---|
| `compute stop <job> [--json]` | Stop a local job and wait for exit, or request a stop through the hub | `stop` |
| `compute collect <job> [--to <to>] [--json]` | A job's log, exit code and outputs from wherever they were kept (this machine, else the Fleet Hub); exits with the job's code Used when the compute that started a job died or lost its connection: the owner's daemon or the place sent the run to the hub | `collect` |
| `compute tail [<job-id>\|last] [-f] [-n <lines>]` | A job's live output (~/.compute-fleet/jobs/<id>.log) from any shell on this machine; -f follows until it ends | |
| `compute prove-remote <cmd...>` | Run it here and in the cloud; after 2 matching proofs the PreToolUse hook moves it too | |
| `compute queue [ls [--kind cpu\|gpu\|disk] \| add [--need <need>] [--priority high\|normal\|low] [--node <id>] [--max-retries N] -- <cmd...> \| cancel <id> \| promote <id> \| retry <id>] [--json]` | Universal FleetHub job queue (CPU, GPU, Disk/IO) | |
| `compute gpu-lease [ls \| start --port <localPort> [--remote-port <p>] [--vram <gb>] [--node <id>] [--ssh <host>] [--dry-run] -- <serviceCmd...> \| yield <id> \| stop <id>] [--json]` | Lease a remote machine's GPU for a service port tunneled to localhost:<port> (preempts cleanly on owner games) | |

### Inspection & costs

| Command | Description | MCP tool |
|---|---|---|
| `compute credits [--fast] [--json]` | Every plan, grant and paid machine: what is left, when it lapses, use-it-or-lose-it, and the cost order placement uses | `credits.list` |
| `compute credits set <id> --json <json>` | Save what only a person knows about one row (remaining, expiresAt, cancelAt, note ...) | `credits.set` |
| `compute credits import <file>` | Save many rows from a JSON file (an array of rows, or { rows, gcpAnchors }) | `credits.import` |
| `compute status [--fast] [--local] [--json]` | Every place, its live load, prices, 24 h / 30 d usage, and agent processes nothing owns per machine | `status` |
| `compute top [<host>] [--window <n>] [--units <n>] [--check] [--json]` | What is using a Linux box: per login and systemd unit (cores, RAM, swap, IO, CPU wait) from cgroup accounting, the busiest processes, and the last hour from compute-daemon. On the Windows PC, bare `compute top` is the PC's last hour (CPU, agent work vs the rest, top process families) from its meter (compute-daemon :3779) | `top` |
| `compute pick [<need>] [--json]` | Where a job with that need would go now (a dry run); `thread`: where a T3 sub-thread goes | `pick` |
| `compute why [<job>] [--json]` | Why a job went where it did: history, candidates, places passed over, how it ended | `why` |
| `compute ps [--json]` | Running pool jobs (hub leases) on every machine; under each job started here, its last output line and age, CPU and RSS | `ps` |
| `compute cost [--fast] [--json]` | Prices and balances of every provider, Cloudflare rows-read alarm, what pool jobs used (ledger ~/.compute-fleet/usage.jsonl) | |
| `compute usage` | The same as compute cost | |
| `compute gcp [status \| ps [--fast] \| sync [--no-push] \| guard [--vm-day <usd>] \| credit <usd> [--as-of <ISO>] \| prices \| sweep \| door [up\|down\|status]] [--json]` | Every rented GCP VM, disk, IP and bucket with $/h and accrued $, official hub credit, prices, orphan sweep (starting VMs is switched off in code) | |
| `compute gcp record --event up\|down --name <vm> [--zone z --machine m --disk-gb N --gpu L4[:N] --spot\|--on-demand --egress-gb N --project-tag repo] [--no-push\|--dry-run] [--json]` | A script that made or deleted a VM itself reports it: usage row, fresh gcp-status.json, hub push | |
| `compute pick env [--cwd <dir>] [--json]` | Pick a T3 environment using the repo target profile and live pool | |
| `compute place [--kind job\|thread\|door] [--need <need>] [--cmd <cmd>] [--cwd <dir>] [--runners a,b,c] [--json]` | Single source of truth for job, T3 thread, and door runner placement from live fleet load | |

### Routing order

| Command | Description | MCP tool |
|---|---|---|
| `compute routing [--json]` | The machine routing order for CPU and GPU jobs, and which places are off (also the dashboard's Routing priority) | `routing.get` |
| `compute routing set <cpu\|gpu> <places...> [--json]` | Rank places first for cpu or gpu jobs; places not named follow in built-in order Keys: vps, boat, colab, gcp, pc, fleet:<node id> (compute routing lists them) | `routing.set` |
| `compute routing move <cpu\|gpu> <place> <position> [--json]` | Move one place to a position (1 = first) in the cpu or gpu order | `routing.move` |
| `compute routing off <places...> [--json]` | Switch places off: no pool job goes there until switched back on | `routing.off` |
| `compute routing on <places...> [--json]` | Switch places back on | `routing.on` |
| `compute routing reset [--json]` | Back to the built-in order with every place on | `routing.reset` |

### Machines

| Command | Description | MCP tool |
|---|---|---|
| `compute node [--json]` | Every machine joined to the Fleet Hub: id, label, online, hardware and its allowance (limits) | `node.list` |
| `compute node limits <node> [--json]` | One machine's allowance: cores, RAM, CPU %, disk, GPU | `node.limits.get` |
| `compute node limits set <node> [--dedicated] [--enabled] [--max-cores <n>] [--max-ram-gb <n>] [--max-cpu-pct <n>] [--max-disk-gb <n>] [--min-free-disk-gb <n>] [--json]` | Change a machine's allowance; it applies at once (pushed to the worker over its socket) --dedicated: the whole machine (a rented server); fields given beside it win | `node.limits.set` |
| `compute node add <host> [--dedicated] [--name <name>] [--no-bake] [--dry-run] [--json]` | Join a Linux server to the fleet in one call, and give it everything the fleet's jobs need Installs the worker as a systemd user service with linger (survives logout and reboot), named from the ssh alias, bakes the toolchains every repo declares (compute toolchains), and records the probed facts. Safe to run again. --dedicated: a server only for the fleet gets the whole machine (compute node limits set --dedicated). | `node.add` |
| `compute node remove <node> [--json]` | Forget a machine on the hub (its card and allowance); a worker still running there joins again as new | `node.remove` |
| `compute node run <node> <cmd...> [--host-access] [--sandbox] [--timeout-sec <n>] [--json]` | Run a command directly on one named fleet node (uses timed unsandboxed host access when active on a paired PC) Targets one machine by id or label (`compute node` lists them). On a paired PC with an active Full PC Access timer, runs directly on the host OS unless --sandbox is passed; passes --host-access to require active host access (fails closed if expired). | `node.run` |
| `compute pair mint [--json]` | Mint a single-use 2-minute 6-digit pairing code for Compute Give | `pair.mint` |
| `compute pair [--json]` | List paired friend PCs, online state, and any active Full PC Access timer | `pair.list` |
| `compute pair revoke <device> [--json]` | Revoke a paired PC immediately (stops jobs, closes socket, deletes device token) | `pair.revoke` |
| `compute colab-runner [status]` | Start whichever of the two Colab runners is missing (jobs and door do this themselves; tools/compute-pool/colab-runner.mjs) | |
| `compute clean [<machine>] [--apply \| --auto]` | Full to clean on this machine, or on the Linux box <machine> (an ssh name; idle runner copies too, other users', saves, recordings and unsaved work left alone): settled landed T3 worktrees, idle build output and temp files, the Blood cache and every project's Blood store (trimmed to 2 GB), duplicate Blood objects (hardlinked), main checkouts fast-forwarded (tools/compute-pool/clean.mjs; dry run by default; --auto acts only over 80% full) | |
| `compute disk [--dry-run \| --apply] [--min-age-days 3] [--prune-releases] [--prune-unpacked] [--prune-captures] [--prune-mbx] [--prune-openark-accept] [--keep 2] [--keep-captures 3] [--unpack-age-hours 2] [--capture-age-hours 48] [--mbx-age-hours 48] [--mbx-budget-gb 10] [--accept-age-hours 48] [--json] [path ...]` | Reclaimable build output, settled/ghost worktrees, stale job dirs, mbx cache, OpenARK-accept rigs, old releases, unpacked frames & raw .rdc captures (tools/compute-pool/disk-hygiene.ts; dry run by default) | |
| `compute pc-sandbox <start\|stop\|status\|pair\|limits\|pause\|resume\|install\|uninstall>` | Windows Job Object T3 server sandbox on the local PC (tools/pc-sandbox/pc-sandbox.ts) | |
| `compute gpu <status\|start\|stop\|install\|uninstall\|serve>` | Local GPU tenant broker on 127.0.0.1:3778: owner games > GPU jobs > resident tenants (tools/gpu-broker/, native Blood binary in tools/gpu-broker-blood/) | |
| `compute catalog [list] [--bare-metal] [--dedicated] [--nvme] [--in-stock] [--max-ping <ms>] [--sort monthly\|ping\|ram\|boost] [--json]` | Hosting offers we researched vs the current server (also the dashboard's Servers tab, #servers) | |
| `compute catalog import <file.json> [--replace]` | Add/update offers from a list or { offers: [...] }; --replace drops the rest | |
| `compute catalog add --provider P --plan X --kind bare-metal --region us-central --city C --cpu "..." --cores 8 --ram 64 --storage "2x 1 TB NVMe" --nvme --monthly 49 --url https://... [--ping 22 --ping-estimated --threads 16 --ghz 5.3 --setup 0 --stock in-stock --bandwidth .. --notes .. --tags a,b --ecc --term .. --checked 2026-12-09 --current] or compute catalog add --json '{"provider":...}'   One offer (same provider + plan updates it); tools/compute-pool/catalog.mjs` |  | |
| `compute catalog remove <id>` | Delete an offer (ids: compute catalog --json) | |
| `compute vps-guard [--status \| --dry-run \| --apply]` | Inspect or install the VPS's aggregate Linux cgroup guard | |
| `compute guard [status\|set\|reset\|sync\|calibrate]` | Inspect, hand-dial, sync, or hardware-calibrate host ceilings & spillover triggers | |
| `compute top [start\|stop\|status\|install\|uninstall]` | On the Windows PC: the PC meter (compute-daemon :3779) behind bare `compute top` | |
| `compute migrate --from <ssh-host> --to <user@host> [--stage preflight\|bootstrap\|sync\|cutover\|routing\|verify\|<stage>+\|all] [--dry-run] [--full] [--include-caches] [--skip-steam\|--no-skip-steam] [--reclone-clean\|--no-reclone-clean] [--skip-cold\|--include-cold] [--skip-toolchains] [--exclude <path\|glob>] [--dns-zone <domain>\|--no-dns] [--update-ssh-config\|--no-ssh-config] [--catalog-offer <id>] [--probe-link\|--no-probe-link] [--keep-source-running] [--to-key <path>] [--manifest <path>] [--verify-wait <sec>]` | Move every workload (logins, /srv, units, Docker, Caddy, UFW, packages) to a fresh Ubuntu host in one resumable command, smart by default (caches stay, Steam from Steam, clean repos re-cloned, dormant dirs after verify, DNS zone from the Caddyfile, ssh config from the alias, catalog marked current); bootstrap overlaps the /srv copy; never deletes anything on --from (tools/compute-pool/migrate.ts) | |
| `compute migrate advise [host]` | Read-only: 6-bucket /srv breakdown, small-file traps, dormant dirs, projected time vs floor | |
| `compute migrate perf [--last N] [--json]` | Last run's stages vs their physics floor (~/.compute-fleet/migrations/perf.jsonl) | |
| `compute host <list\|show\|add\|set\|mark-cancelled\|init\|cancel>` | Rented-server registry, billing card/renewal tracking & safe cancellation (~/.compute-fleet/hosts.json, tools/compute-pool/hosts.ts) | |
| `compute toolchains [status\|scan\|bake <vps\|boat\|gcp> [--host <ssh-host>] [--apply]] [--json]` | Declarative repo toolchain union vs every sandbox target + idempotent pre-bake (tools/compute-pool/toolchains.ts) | |
| `compute worker [status \| up \| stop \| idle-check [--stop] \| launch-call] [<host>] [--json]` | Host-agnostic cloud T3 worker lifecycle (Boat or flat-rate Linux SSH; loopback tunnel, spend-guarded, idle-stop; docs/cloud-t3-workers.md) | |
| `compute fleet` | Slider UI URL, one-line Windows/Linux join, one-shot (--ephemeral) and uninstall commands | |

### Setup

| Command | Description | MCP tool |
|---|---|---|
| `compute init [--non-interactive] [--owner <name>] [--hub-url <url>] [--vps <alias>] [--gcp-project <id>] [--json]` | Configure ~/.compute-fleet/config.json interactively or via flags | |
| `compute doctor [--json]` | Fast local health check (config, runtimes, execution safety, optional hub & providers) | |
| `compute hook install [--dry-run]` | Add the hook (tools/compute-pool/hook.ts: heavy build/test lines -> compute --) to ~/.claude/settings.json | |
| `compute caps` | Re-probe this machine's and the VPS's speed and toolchains (~/.compute-fleet/caps.json) | |

<!-- /generated:commands -->

A job runs on the machine that asked for it. To have a thread's work done elsewhere, put the thread there. Only `--gpu`, `--need quiet`, `--need os=<other>`, `--inputs`, `--each`, `--cloud` or `--node` sends one job to another machine, in `compute routing` order. `--no-paid` is also legacy: the only place it skips is GCP, which is already [switched off](cloud.md#google-cloud-platform-switched-off). `compute priority` works as an alias of `compute routing`. `--node <machine>` is a debug override that pins one place and switches off the retry and the queue; it is not in help.

Removed from `compute run` (each exits 2 with one line saying what to do instead): `--queue` and `--priority` (use `compute queue add`), `--gcp-hours` (pool VMs delete themselves after 2 h), `--keep-warm`, `--cpu`, `--local-gpu` (use `--gpu=3070!`), `--sync`, `--gpu-type` (use `--gpu=<tier>`), `--project`, `--name`, `--script`.

### Scripts and pinned inputs

For a multiline Bash job, pass `compute --file <path>` or pipe the script into `compute --file -`. The file supplies the command. Do not append a second command.

```bash
printf 'pwd\ngit status --short\n' | compute --here --file -
```

For a single pipeline, quote the entire shell line so the pipe runs on the selected machine.

For a large input outside Git, use `--inputs` with a nonempty JSON array. Each row names a regular file relative to the manifest and its lowercase SHA-256 digest. For example, this digest is for the three bytes `abc` without a newline.

```json
[
  {
    "path": "sample.txt",
    "sha256": "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
  }
]
```

Save that manifest as `inputs.json` next to the sample. From that directory, run the following in Bash.

```bash
compute --inputs inputs.json -- 'cat "$COMPUTE_INPUTS/ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"'
```

This requires one remote Linux CPU job on a configured SSH host. Files are cached by digest and can outlive the job. Keep private manifests and inputs outside the synced project and only use a host authorized to receive them.

### Event-Driven Supervision Flags

Use these flags before the command with `compute` or `compute run`.

| Flag | Behavior |
|---|---|
| `--until-log <regex>` | Exit `0` the instant stdout/stderr matches `<regex>` and tear down the process tree. |
| `--until-port <port>` | Run `--here` and exit `0` the instant TCP `<port>` accepts connections. |
| `--until-http <url>` | Run `--here` and exit `0` the instant `<url>` returns HTTP 2xx–3xx. |
| `--detach <log>` | (Windows) Keep the server running after an `--until-*` event, redirecting output to `<log>`. |
| `--fail-on <regex>` | Tear down immediately with exit `1` if output matches `<regex>`. |
| `--stall <seconds>` | Deadlock detection: exit `124` only when aggregate CPU, I/O bytes, and stdout/stderr of the entire tree are **all** flat for `<seconds>`. A quiet compile that is still using CPU is active. |

### Hardware Asks (`--need`)

Only when `--gpu` can't say it, comma-separated: `cpu:16g` (RAM), `disk:20g`, `gpu:24g`, `vram=24`, `gpu:h100`, `rtx3070`, `os=linux|windows|darwin`, `gpu=cuda|vulkan|d3d12|metal|rocm`, `env-verified`. CPU is the default, and a Windows caller's cargo build cross-compiles by itself, so `--need cpu` and `--need cross=...` add nothing.

Declared needs: `java=17` (repeat, or `java=8+17`), `systemd=user`, `tool=bun@1.4.5` (or `tool=cargo` for any version), `data=<path>`. A job goes only where the machine's probed facts cover them, and the target checks them after setup and before the command; a miss exits `78` in about a second with one line per missing need. A repo declares them once in `compute.json` (`docs/needs.md`).

### Exit Codes

| Code | Meaning |
|---|---|
| `0` | Command succeeded (or `--until-*` event fired). |
| `1` | Command exited `1`, or `--fail-on` matched (never retried). |
| `69` | Pool could not place or start the job (`compute: degraded:` prints why; tried at up to four places). |
| `75` | Local PC yielded mid-run (a game pushed the PC over target, or a GPU job met a game or the thermal cap; tried elsewhere). |
| `78` | Preflight: the place lacks a declared need (one `compute preflight: missing ...` line each; recorded for that place, tried elsewhere). |
| `124` | Inactivity detected by `--stall` (CPU, I/O, and output all flat). |
| `125` | OS crash reporter (`WerFault.exe`, `CrashReportClient.exe`) detected inside the job. |
| `126` | Process exited before the requested `--until-*` event occurred. |
| `127` | Command/executable not found (missing tool is recorded in history; tried elsewhere). |
| `130` | Stopped by signal (`Ctrl-C` or `compute stop`). |

## What agent threads leave running

`tools/compute-pool/ghosts.ts` ends a process an agent started once nothing that owns it is running. Ownership is the `T3CODE_THREAD_ID` every agent process inherits, so it holds after the parents have exited.

| Owner | Ended after |
|---|---|
| Thread settled, archived, snoozed or deleted | 1 minute, everything it owns |
| Thread between turns, nothing pending: what a command left behind | 5 minutes |
| Thread between turns: the idle agent session itself | 35 minutes (T3 normally closes it at 30) |
| Linux: a remote login that has closed, with processes left in its scope | 5 minutes |

Never ended: shared services, hq's scorer and long jobs, games, browsers, anything started from Explorer or a game launcher, the `ark` user, and threads this machine's T3 does not know.

On the Windows PC the compute daemon runs it every minute. On a Linux server, `sudo bun tools/compute-pool/ghosts.ts --install` adds a root timer that does the same (run it again after the file changes). `compute status` prints the last count for each machine; the PC reads the servers listed as `"sweptServers": [{ "name": "game-host", "ssh": "<alias>", "until": "<date>" }]` in `~/.compute-fleet/machines.json`. `bun tools/compute-pool/ghosts.ts` lists without ending anything.

## `compute.json` Repo Task Format

In this public source tree, `compute.json` stays local. For your own projects, see [declared needs](needs.md) for setup scripts, tool requirements, and output globs.

Place a `compute.json` file at the root of any Git repository (or add `"compute": { "tasks": { ... } }` in `package.json`) to define named tasks for `compute check`, `compute test`, `compute build`, and `compute do <name>`:

```json
{
  "tasks": {
    "test": {
      "description": "Run unit tests off-PC first",
      "steps": [
        "bun test"
      ]
    },
    "build-and-verify": {
      "description": "Multi-step pipeline batched into one remote job",
      "cwd": "packages/app",
      "env": {
        "NODE_ENV": "production"
      },
      "cloud": true,
      "need": "cpu:8g",
      "steps": [
        { "name": "typecheck", "run": "bun run typecheck" },
        { "name": "build", "run": "bun run build" }
      ]
    },
    "local-check": {
      "description": "Pin a host-only check to the local workstation",
      "here": true,
      "steps": [
        "node scripts/check.mjs"
      ]
    }
  }
}
```

Task and step fields:

- `steps`: required non-empty array of shell strings or `{ name?, run, cwd?, env?, need?, here?, cloud? }` objects.
- `cwd`: optional directory relative to the repo root (must stay inside the workspace).
- `env`: optional key-value map of environment variables exported for the step.
- `need`: optional capability string (default `"cpu"`).
- `here` / `cloud`: optional booleans (mutually exclusive). Consecutive steps with identical `{ need, here, cloud }` run together in a single remote job.

## Configuration & State Files

The CLI uses `~/.compute-fleet/` by default. Set `COMPUTE_STATE_DIR` to change the CLI state directory. The Git privacy rules and [Windows pairing state](../apps/compute-give/README.md) have separate paths.

| File | Purpose |
|---|---|
| `config.json` | User configuration written by `compute init` (hub URL/domain, VPS alias/login, GCP project, owner label). |
| `hub.json` | Fleet Hub URL, `adminToken`, and `joinToken` (mode `0600`). |
| `gcp.json` / `gcp-status.json` / `gcp-prices.json` | GCP project budget/credit floor, cached live inventory, and Cloud Billing Catalog rates. |
| `hosts.json` | Rented-server registry used by `compute host` and `compute migrate`. |
| `machines.json` | Your machines' real names behind the role names code uses (see below). Never commit it. |
| `caps.json` | Cached hardware and toolchain capability probes (`compute caps`). |
| `usage.jsonl` | Append-only job cost and duration ledger (`compute cost`). |
| `capacity.json` | Capacity ledger: one row per plan or grant, refreshed on reads and debited at each job's end (`compute credits`). |
| `remote-proven.json` | Commands proven safe for automatic offload (`compute prove-remote`). |
| `gpu-tenants.json` / `gpu-broker.json` | Registered local GPU broker tenants and runtime PID/port. |
| `pc-sandbox.json` | Local Windows sandbox daemon state, limits, and loopback control token. |
| `boat-warm.json` | Last-used timestamps for warm Boat.dev VMs. |
| `migrations/` | Migration plans, state checkpoints, and `perf.jsonl` stage timings. |

### Machine roles (`machines.json`)

Code, tests, the dashboard and these docs name a machine by what it does, never by which machine it is:

| Role | The machine |
|---|---|
| `game-host` | The Linux box that hosts the live game servers: the `vps` place, its T3 environment, host-guard key `vps`. |
| `pool-box` | A dedicated multi-core Linux pool box: a fleet node with host-guard key `pool-box`. |
| `door-runner` | The ssh alias the door runs its checks on. |
| `api-vps` | A rented-server provider whose cancel goes through its own API (`compute host cancel --apply`). |

Your real names stay in the untracked `machines.json`. A role with no entry resolves to its own name, so a fresh install works without the file:

```json
{
  "roles": { "game-host": "<its hostname>", "pool-box": "<its hostname>", "door-runner": "<its ssh alias>" },
  "providers": { "api-vps": { "id": "<provider value in hosts.json>", "name": "<display name>", "api": "https://api.example.com", "signIn": "https://my.example.com/" } }
}
```

Older local files keep working: a guard-policy key or a `hosts.json` provider written with a real name reads as its role. `bun run deploy` passes `roles` to the hub so it can tell which fleet node is the game host. `scripts/privacy.test.mjs` fails when any tracked file matches your local machine rules.

## Environment Variables

| Variable | Effect |
|---|---|
| `COMPUTE_USE_NODE` | `1` makes the `compute` launcher and `compute-cli` run `tools/compute.mjs` instead of the native binary. |
| `COMPUTE_GUARD_CAP` | `0` stops `compute-daemon.mjs` adjusting the Windows guard ceiling. |
| `COMPUTE_STATE_DIR` | Override the `~/.compute-fleet` state directory (evaluated dynamically on every call; ideal for hermetic tests and profiles). |
| `COMPUTE_ALLOW_REAL_CLOUD` | Set to `0` to fail closed (`RealCloudBlockedError`) before spawning any unmocked SSH, `gcloud`, `boat`, or cloud CLI process. |
| `COMPUTE_VPS_ALIAS` / `COMPUTE_VPS_LOGIN` | SSH host and optional user configured by `compute init --vps my-server --vps-login deploy`. |
| `COMPUTE_VPS_JOB_ALIAS` | Separate SSH profile for job execution. Overrides the combined user and host. |
| `COMPUTE_VPS_HOSTNAME` | Hostname reported by the server when it differs from the SSH alias. |
| `COMPUTE_ENV_DIR` | Directory containing a pinned `mise.toml` and its `verify.ts` verifier. |
| `COMPUTE_PRIVACY_RULES` | Local Git audit rule files (a path list). Defaults to `~/.compute-fleet/privacy-rules.json` and `~/.config/public-leak/rules.json`. |
| `COMPUTE_MACHINES_FILE` | Path to `machines.json`. Defaults to `$COMPUTE_STATE_DIR/machines.json`. |
| `COMPUTE_HUB_URL` | Override the Fleet Hub URL for CLI calls and `compute-give.exe`. |
| `COMPUTE_HUB_TOKEN` | Override the Fleet Hub admin bearer token (paired with `COMPUTE_HUB_URL`). |
| `COMPUTE_HUB_CONFIG` | Override the path to `hub.json`. |
| `COMPUTE_SSH_MUX` | Control the persistent multiplexed SSH relay (`0` disables mux and falls back to per-job SSH). |
| `COMPUTE_SSH_MUX_RELAY_IDLE_MS` | Idle timeout for the remote SSH mux relay (default `120000` ms). |
| `COMPUTE_GPU_BROKER_PORT` / `COMPUTE_GPU_BROKER_URL` | Override the local NVIDIA GPU broker port (default `3778`) or URL. |
| `COMPUTE_GPU_MAX_TEMP_C` | Thermal yield threshold for local GPU jobs. |
| `COMPUTE_DAEMON_PORT` | Port for the local telemetry daemon (default `3777`). |
| `COMPUTE_GCP_CONFIG` / `COMPUTE_GCP_IMAGE` | Override `gcp.json` path or custom pre-baked GCP golden CPU image name. |
| `COMPUTE_BOAT_SNAPSHOT` / `BOAT_WARM` | Override Boat.dev VM snapshot name or toggle warm VM reuse. |
| `COMPUTE_BOAT_WARM_TTL_S` / `COMPUTE_BOAT_WARM_IDLE_S` | Tune warm Boat.dev VM hard TTL (default `1800` s) and idle reap window (default `600` s). |
| `COMPUTE_COLAB_EXE` | Path to the Colab CLI binary if not on `PATH`. |
| `COMPUTE_SUPERVISE_NO_SCOPE` | Set on Linux to bypass `systemd-run --user --scope` and use process-group supervision. |
| `CF_ACCESS_CLIENT_ID` / `CF_ACCESS_CLIENT_SECRET` | Optional Cloudflare Access service token headers for Fleet Hub API requests. |
| `CLOUDFLARE_API_TOKEN` / `CLOUDFLARE_ACCOUNT_ID` | Credentials for deploying `compute-fleet/` via `bun run deploy`. |
| `COMPUTE_REPO_URL` | Default Git URL cloned by `install.sh` and `install.ps1`. |

## Where a job has to run

A repo says in its own files where its work must run, and every caller obeys it: the Bash hook, a harness router, and `compute -- ...` typed by hand.

- **Windows-only:** a Cargo crate whose `test-os = [...]` leaves out `"linux"`, a script or test file whose first 1 KB says `<name> check: this PC` or `windows-only`, or a source that reads a Windows-only artifact. From the Windows PC such a job runs `--here` (queued for a PC slot, under the Job Object ceiling) and never on a Linux box. A compile-only `cargo build` that the cross toolchain builds whole may still leave. From another machine it needs a Windows machine and is refused by name when there is none.
- **This machine:** a script whose first 1 KB has a `// compute: here` (or `# compute: here`) line changes the machine it runs on (its global git config, its installed tools), so it always runs where it was started, however busy that machine is.

Wrappers and `cd` do not hide a mark: `cd crate && timeout 590 cargo test` is read as `cargo test` in `crate`. A need you type (`--need os=linux`, `--node`) wins.

On the Windows PC, `compute top --check` exits 1 when, in the last 15 minutes, 3 or more minutes ran at 90%+ CPU with agent work above the PC's Job Object ceiling while the remote machines had 6 or more idle cores.
