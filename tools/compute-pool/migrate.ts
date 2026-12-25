// migrate — moves every workload from one Ubuntu server to a fresh one in one command (`compute migrate --from vps --to ubuntu@<ip>`), resumable, never touching --from's data.
//
//   bun tools/compute-pool/migrate.ts --from <ssh-host> --to <user@host> [--to-key <path>] [--stage <name>|<name>+|all] [--dry-run]
//        [--full] [--include-caches] [--skip-steam|--no-skip-steam] [--reclone-clean|--no-reclone-clean] [--skip-cold|--include-cold]
//        [--skip-toolchains] [--exclude <path|glob>]... [--dns-zone <domain>|--no-dns] [--update-ssh-config|--no-ssh-config]
//        [--probe-link|--no-probe-link] [--catalog-offer <id>] [--keep-source-running] [--manifest <path>] [--verify-wait <sec>]
//   bun tools/compute-pool/migrate.ts advise [host]          read-only: 6-bucket /srv breakdown, traps, dormant users, projected times
//   bun tools/compute-pool/migrate.ts perf [--last N] [--json]  stage timings of the last run vs the physics floor, diff vs the run before
//   compute migrate [same]
//
// Smart by default (--full copies every byte like before): rebuildable caches stay behind, stock Steam depots come from Steam when
// that beats the link, clean pushed repos are re-cloned, dormant users (no service, nothing written for 14 days) are copied after
// cutover instead of before it, the DNS zone comes from the Caddyfile and ~/.ssh/config follows the alias that reached --from.
//
// Stages (each idempotent; `all` resumes after the last stage recorded done in ~/.compute-fleet/migrations/<from>__<to>/state.json):
//   preflight  read-only, source and dest discovered in parallel: passwordless SSH + sudo, OS/CPU/RAM/disk/public IPv4, and the whole
//              source box as data (HostManifest JSON): /srv logins, custom systemd system + user units (and the paths/users every
//              active unit runs from), Docker stacks + volumes + binds, Caddy/Pelican config and site names, sysctl/tmpfiles/sudoers,
//              UFW, /usr/local, apt, swap, listeners by unit, plus ONE find pass over /srv (bytes, file count, newest mtime per dir)
//              and the git state of every repo and Steam installs. classifySrvSubtrees splits /srv into 6 buckets (state | cache |
//              steam | clean-git | toolchain | cold), smallFileTraps marks subtrees tar|zstd streams faster than rsync, and a 2 s
//              link probe (ping src->dest, dest->Cloudflare CDN) gives stream count and the physics-floor ETA. Fails fast on a
//              different Ubuntu release, a UID/GID clash or a dest disk that cannot hold what will be sent + 15 GB.
//   bootstrap  bootstrap-fast (~3 s): the same logins with the same UID/GID, the owner's key, rsync + zstd, the ephemeral migration key
//              (source root -> dest, allowed only from the source IP). Then system setup: apt repos + every hand-installed package,
//              /usr/local, sysctl/tmpfiles, sudoers (visudo-checked), swap, UFW (OpenSSH before enable, always).
//   sync       warm copy while the source runs: /srv over N parallel streams (N from the measured RTT), small-file traps as
//              tar|zstd streams into empty dest dirs (rsync otherwise), skipped buckets never sent, steamcmd on the dest + a
//              --checksum overlay, clean repos cloned at the same commit, Docker volumes, then admin home, /etc/caddy, certs,
//              Pelican, crontabs, old IP rewritten, Compose images pulled. With bootstrap in the same run (`all`, `bootstrap+`) the
//              system setup, the /srv copy and steamcmd/clone/volumes run AT THE SAME TIME the moment bootstrap-fast is done.
//   cutover    stops the dest copies, then the source services in order (timers, instances, services, user units; MariaDB dumped
//              after its app stops), final `rsync --delete` delta (skipped and deferred paths left alone on both sides), DB restored,
//              unit files + enable links, linger, everything that ran on the source started on the dest, migration key removed.
//              --keep-source-running skips every stop on the source (rehearsals). Nothing on --from is ever deleted or disabled.
//   routing    Cloudflare A records equal to the old IP -> new IP in every zone named by the Caddyfile (rollback JSON saved),
//              ~/.ssh/config HostName old -> new (backup, `Host <from>-old`) + `vps.mjs --install`, Fleet Hub catalog: the offer
//              naming the new IP (or --catalog-offer) marked current with its measured ping. Each part best-effort when automatic.
//   verify     every unit, container and port that ran on the source is up on the dest, HTTP answers where it answered, ping from
//              here; ports of units still starting are re-checked every 3 s up to --verify-wait. Then the deferred cold subtrees.
//
// Every stage and sub-stage appends one line to ~/.compute-fleet/migrations/perf.jsonl (ms, bytes, files, MB/s, floor, gap x).
// --dry-run runs only read-only discovery: every mutating script is printed to <migrations>/<ts>-plan.sh instead of run.
// Pure planning/parsing lives in exported functions (tests: migrate.test.ts). Linger is turned on at cutover, not bootstrap:
// synced default.target.wants links would otherwise start user services (t3, compute-worker) on the dest while the source runs.
import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { Failure, main, need, step, verify } from "../cli-kit/run.ts";
// @ts-ignore plain .mjs module
import { assertCloudAllowed, statePath } from "./state-dir.mjs";

export const STAGES = ["preflight", "bootstrap", "sync", "cutover", "routing", "verify"] as const;
export type Stage = (typeof STAGES)[number];
export const GB = 2 ** 30;
export const MB = 2 ** 20;
export const MARGIN_BYTES = 15 * GB;
const HOME = os.homedir();
export const migrationsDir = () => statePath("migrations");
export const MIGRATIONS_DIR = statePath("migrations");

// ---------------------------------------------------------------- args

/** true / false, or "auto": decided from the source scan (and the measured link) at preflight. */
export type Tri = boolean | "auto";
/** Dormant subtrees: copied after cutover (defer, default), left on the old box (skip), or before cutover like everything else (include). */
export type ColdMode = "defer" | "skip" | "include";

export type MigrateOptions = {
  command: "run" | "perf" | "advise";
  from: string;
  to: string;
  toKey?: string;
  stages: Stage[];
  stageSpec: string;
  dryRun: boolean;
  /** --dns-zone: this zone only. Unset: every zone the source's Caddyfile names, unless --no-dns. */
  dnsZone?: string;
  noDns: boolean;
  /** "auto": on when --from is an ~/.ssh/config alias whose HostName is the source IP. */
  updateSshConfig: Tri;
  keepSourceRunning: boolean;
  manifest?: string;
  /** Leave rebuildable caches (target/, node_modules/, .cache, dev-build*, ...) on the source. Default on; --include-caches / --full off. */
  skipCaches: boolean;
  /** Re-download stock Steam depots on the dest with steamcmd, then overlay the source's copy. "auto": depots >= 2 GB, steamcmd present, CDN not slower than the link. */
  skipSteam: Tri;
  /** git clone clean, pushed repos on the dest instead of rsyncing them. "auto": clean repos >= 50 MB. */
  recloneClean: Tri;
  cold: ColdMode;
  /** Leave re-downloadable toolchains/SDKs (.rustup/toolchains, proton, wine prefixes' windows/, .mmt jars) on the source. */
  skipToolchains: boolean;
  /** --full: every smart skip/defer off (explicit flags still win). */
  full: boolean;
  /** --exclude: absolute /srv paths (never sent, never deleted on the dest) or rsync patterns for every /srv copy. */
  excludes: string[];
  /** Seconds verify waits for ports of running units to bind (game maps load for 45-90 s). */
  verifyWait: number;
  /** 2 s link probe at preflight. "auto": on, except --dry-run. */
  probeLink: Tri;
  /** Fleet Hub catalog offer to mark current after routing (default: the offer whose text names the new IP). */
  catalogOffer?: string;
  /** Copy-shaping flags typed on this command line (a resumed cutover reuses the ones sync ran with unless some were typed). */
  explicit: string[];
  /** perf: runs to show; advise: host. */
  perfLast: number;
  json: boolean;
  adviseHost: string;
  help: boolean;
};

export const USAGE = `compute migrate --from <ssh-host> --to <user@host> [options]   (tools/compute-pool/migrate.ts)
compute migrate advise [host]             Read-only: what a move of <host> (default vps) would send, skip, stream and take
compute migrate perf [--last N] [--json]  Stage timings of the last run vs the physics floor, diff vs the run before
  --stage <name>           One stage: preflight | bootstrap | sync | cutover | routing | verify  (<name>+ = and every stage after)
  --stage all              Every stage (default), bootstrap/system setup overlapped with the /srv copy; resumes after the last done
  --dry-run                Plan & audit only: read-only discovery, every change written to a plan file, nothing changed
Smart defaults (each printed at preflight with its size and reason):
  --full                   Copy every byte before cutover, like before: turns every skip/defer below off
  --include-caches         Copy rebuildable caches too (default: left on the source)
  --skip-steam / --no-skip-steam       Steam depots from Steam on the dest (default auto: >= 2 GB, steamcmd present, CDN not slower than the link)
  --reclone-clean / --no-reclone-clean git clone clean pushed repos on the dest (default auto: >= 50 MB of them)
  --skip-cold / --include-cold         Dormant subtrees (no service, untouched 14 days): left on the old box / copied before cutover
                           (default: copied right after verify, so live services move first)
  --skip-toolchains        Leave re-downloadable toolchains/SDKs on the source (default: copied, tar|zstd streamed)
  --exclude <path|glob>    Never copy this /srv path (absolute) or rsync pattern (e.g. '*.log'); repeatable
Routing (automatic unless turned off):
  --dns-zone <domain>      Only this Cloudflare zone (default: every zone the Caddyfile's sites belong to); --no-dns: none
  --update-ssh-config      ~/.ssh/config HostName <oldIp> -> <newIp> (default when --from is an alias for the old IP); --no-ssh-config
  --catalog-offer <id>     Fleet Hub catalog offer to mark current (default: the offer that names the new IP)
Other:
  --probe-link / --no-probe-link       2 s RTT + CDN probe at preflight (default on, off in --dry-run)
  --to-key <path>          SSH key for the destination (default ~/.ssh/vps when --to is user@host, else your SSH config)
  --keep-source-running    Cutover without stopping anything on the source (rehearsals only)
  --manifest <path>        Host manifest JSON (default ~/.compute-fleet/migrations/<ts>-manifest.json)
  --verify-wait <sec>      How long verify waits for running units' ports to bind (default 90; ARK maps take 45-90 s)
Never deletes, disables or wipes anything on --from.`;

/** Flags that shape what is copied (a resumed run reuses the saved ones unless one of these is typed). */
const COPY_FLAGS = ["--full", "--skip-caches", "--include-caches", "--skip-steam", "--no-skip-steam", "--reclone-clean", "--no-reclone-clean", "--skip-cold", "--include-cold", "--defer-cold", "--skip-toolchains", "--exclude"];

/** Parses `compute migrate` flags. Throws a message naming the bad flag. */
export function parseMigrateArgs(argv: string[]): MigrateOptions {
  const o: MigrateOptions = {
    command: "run",
    from: "",
    to: "",
    stages: [...STAGES],
    stageSpec: "all",
    dryRun: false,
    noDns: false,
    updateSshConfig: "auto",
    keepSourceRunning: false,
    skipCaches: true,
    skipSteam: "auto",
    recloneClean: "auto",
    cold: "defer",
    skipToolchains: false,
    full: false,
    excludes: [],
    verifyWait: 90,
    probeLink: "auto",
    explicit: [],
    perfLast: 1,
    json: false,
    adviseHost: "vps",
    help: false,
  };
  const set = new Set<string>();
  const value = (i: number, flag: string) => {
    const v = argv[i + 1];
    if (v === undefined || v.startsWith("--")) throw new Error(`${flag} needs a value`);
    return v;
  };
  let i0 = 0;
  if (argv[0] === "perf" || argv[0] === "advise") {
    o.command = argv[0];
    i0 = 1;
    if (o.command === "advise" && argv[1] && !argv[1].startsWith("-")) {
      o.adviseHost = argv[1];
      i0 = 2;
    }
  }
  for (let i = i0; i < argv.length; i++) {
    const raw = argv[i];
    const [a, inline] = raw.includes("=") && raw.startsWith("--") ? [raw.slice(0, raw.indexOf("=")), raw.slice(raw.indexOf("=") + 1)] : [raw, undefined];
    const take = () => (inline !== undefined ? inline : value(i++, a));
    if (COPY_FLAGS.includes(a)) o.explicit.push(a);
    if (a === "--from") o.from = take();
    else if (a === "--to") o.to = take();
    else if (a === "--to-key") o.toKey = take();
    else if (a === "--stage") o.stageSpec = take();
    else if (a === "--dry-run") o.dryRun = true;
    else if (a === "--dns-zone") o.dnsZone = take();
    else if (a === "--no-dns") o.noDns = true;
    else if (a === "--update-ssh-config") o.updateSshConfig = true;
    else if (a === "--no-ssh-config") o.updateSshConfig = false;
    else if (a === "--keep-source-running") o.keepSourceRunning = true;
    else if (a === "--manifest") o.manifest = take();
    else if (a === "--full") o.full = true;
    else if (a === "--skip-caches") (o.skipCaches = true), set.add("caches");
    else if (a === "--include-caches") (o.skipCaches = false), set.add("caches");
    else if (a === "--skip-steam") (o.skipSteam = true), set.add("steam");
    else if (a === "--no-skip-steam") (o.skipSteam = false), set.add("steam");
    else if (a === "--reclone-clean") (o.recloneClean = true), set.add("reclone");
    else if (a === "--no-reclone-clean") (o.recloneClean = false), set.add("reclone");
    else if (a === "--skip-cold") (o.cold = "skip"), set.add("cold");
    else if (a === "--include-cold") (o.cold = "include"), set.add("cold");
    else if (a === "--defer-cold") (o.cold = "defer"), set.add("cold");
    else if (a === "--skip-toolchains") (o.skipToolchains = true), set.add("toolchains");
    else if (a === "--exclude") o.excludes.push(take());
    else if (a === "--probe-link") o.probeLink = true;
    else if (a === "--no-probe-link") o.probeLink = false;
    else if (a === "--catalog-offer") o.catalogOffer = take();
    else if (a === "--last") {
      const v = take();
      if (!/^\d+$/.test(v) || Number(v) < 1) throw new Error(`--last ${v}: a run count (e.g. 3)`);
      o.perfLast = Number(v);
    } else if (a === "--json") o.json = true;
    else if (a === "--verify-wait") {
      const v = take();
      o.verifyWait = Number(v);
      if (!/^\d+$/.test(v)) throw new Error(`--verify-wait ${v}: whole seconds (e.g. 90)`);
    } else if (a === "--help" || a === "-h" || a === "help") o.help = true;
    else throw new Error(`unknown flag ${raw} (compute migrate --help)`);
  }
  if (o.full) {
    if (!set.has("caches")) o.skipCaches = false;
    if (!set.has("steam")) o.skipSteam = false;
    if (!set.has("reclone")) o.recloneClean = false;
    if (!set.has("cold")) o.cold = "include";
    if (!set.has("toolchains")) o.skipToolchains = false;
  }
  o.stages = parseStageSpec(o.stageSpec);
  if (!o.help && o.command === "run" && (!o.from || !o.to)) throw new Error("--from and --to are both required");
  return o;
}

export function parseStageSpec(spec: string): Stage[] {
  if (spec === "all") return [...STAGES];
  const from = spec.endsWith("+");
  const name = (from ? spec.slice(0, -1) : spec) as Stage;
  const i = STAGES.indexOf(name);
  if (i < 0) throw new Error(`--stage ${spec}: pick one of ${STAGES.join(", ")} (add + for "and everything after"), or all`);
  return from ? STAGES.slice(i) : [name];
}

// ---------------------------------------------------------------- manifest

export type SrvUser = { name: string; uid: number; gid: number; group: string; shell: string; home: string; groups: string[]; linger: boolean; authorizedKeys: boolean; bytes: number };
export type UnitState = { name: string; load: string; active: string; sub: string; description: string };
export type WantsLink = { dir: string; name: string; target: string };
export type UnitSet = { files: string[]; dropins: string[]; wants: WantsLink[]; units: UnitState[]; enabled: Record<string, string>; transient: string[] };
export type UserUnits = UnitSet & { user: string };
export type DockerVolume = { name: string; mountpoint: string; labels: Record<string, string>; bytes: number; database: boolean };
export type DockerContainer = { name: string; image: string; state: string; project?: string; service?: string; configFiles?: string; workingDir?: string; volumes: string[]; binds?: string[]; database?: "mariadb" };
export type ComposeProject = { name: string; configFiles: string; workingDir: string; services: string[]; dbService?: string; dbContainer?: string; images: string[] };
export type UfwRule = { to: string; action: "allow" | "deny" | "reject" | "limit"; direction: "in" | "out"; from: string; v6: boolean; comment?: string };
export type Listener = { proto: "tcp" | "udp"; addr: string; port: number; pids: number[]; unit?: string; user?: string; http?: number };

export type HostManifest = {
  version: 1;
  capturedAt: string;
  target: string;
  host: { adminUser: string; hostname: string; os: string; codename: string; cores: number; memBytes: number; ip: string; disk: { size: number; used: number; avail: number } };
  accounts: { users: { name: string; uid: number; gid: number; home: string; shell: string }[]; groups: { name: string; gid: number; members: string[] }[] };
  users: SrvUser[];
  srv: { entries: { path: string; bytes: number }[]; bytes: number };
  systemUnits: UnitSet;
  userUnits: UserUnits[];
  docker: { installed: boolean; rootDir?: string; volumes: DockerVolume[]; containers: DockerContainer[]; projects: ComposeProject[]; volumeBytes: number };
  configs: { etcFiles: string[]; systemPaths: string[]; oldIpRefs: string[] };
  ufw: { active: boolean; defaults: Record<string, string>; rules: UfwRule[]; ruleLines: number };
  usrLocal: { entries: { type: string; path: string; link?: string }[]; bytes: number };
  apt: { manual: string[]; foreignArchs: string[]; sources: string[]; keyFiles: string[] };
  swap: { name: string; type: string; bytes: number; fstab?: string }[];
  listeners: Listener[];
  adminHomeBytes: number;
  /** Deep /srv sizes + git/Steam markers for classifySrvSubtrees (absent in manifests captured before 2026-12-09). */
  srvScan?: SrvScan;
  /** What runs where: active system units (user, working dir, ExecStart paths) and users owning processes (cold detection). */
  activity?: Activity;
  /** Site addresses from the Caddyfile (auto DNS zone). */
  caddySites?: string[];
  /** Transfer tools on this host (rsync, zstd, tar, steamcmd). */
  tools?: string[];
  /** Where the discovery script's own time went: [section, ms], slowest first. */
  scanTimings?: [string, number][];
};
/** One active system service: its Id, User= and every /srv path in WorkingDirectory/ExecStart. */
export type UnitRef = { id: string; user: string; paths: string[] };
export type Activity = { units: UnitRef[]; procUsers: string[] };

export function serializeManifest(m: HostManifest): string {
  return `${JSON.stringify(m, null, 2)}\n`;
}
/** Reads a manifest back, refusing anything that is not a version-1 HostManifest with the fields planning relies on. */
export function parseManifest(text: string): HostManifest {
  const m = JSON.parse(text);
  if (!m || m.version !== 1) throw new Error("not a compute migrate manifest (version 1)");
  for (const k of ["host", "accounts", "users", "srv", "systemUnits", "userUnits", "docker", "configs", "ufw", "usrLocal", "apt", "swap", "listeners"])
    if (!(k in m)) throw new Error(`manifest is missing "${k}"`);
  if (!m.host.ip) throw new Error("manifest has no public IP");
  return m as HostManifest;
}

// ---------------------------------------------------------------- discovery (read-only script + pure parsers)

/** The read-only discovery script (runs as root on each host). Output: `@@section` headers, raw command output under each. */
export const DISCOVERY_SCRIPT = String.raw`
set +e
export LC_ALL=C
# Every section times itself; @@timings (just before @@end) lists "section ms" lines so each scan reports where its time went.
TIM=""; CUR=""; LAST=$(date +%s%N)
sec(){ local now; now=$(date +%s%N); [ -n "$CUR" ] && TIM="$TIM$CUR $(( (now - LAST) / 1000000 ));"; CUR=$1; LAST=$now; printf '\n@@%s\n' "$1"; }
sec admin; echo "${"${SUDO_USER:-$(whoami)}"}"
sec hostname; hostname
sec os; . /etc/os-release; echo "$PRETTY_NAME"; echo "$VERSION_CODENAME"
sec cores; nproc
sec mem; awk '/MemTotal/{print $2*1024}' /proc/meminfo
sec disk; df -B1 --output=size,used,avail / | tail -1
sec ip
src=$(ip -4 route get 1.1.1.1 2>/dev/null | awk '{for(i=1;i<NF;i++) if($i=="src"){print $(i+1); exit}}')
case "$src" in 10.*|192.168.*|172.1[6-9].*|172.2?.*|172.3[01].*|100.6[4-9].*|100.[7-9]?.*|100.1[01]?.*|100.12[0-7].*|"") curl -4 -s --max-time 5 https://api.ipify.org;; *) echo "$src";; esac
echo
sec passwd; getent passwd
sec group; getent group
sec linger; ls -1 /var/lib/systemd/linger 2>/dev/null
sec adminhome; du -sb "$(getent passwd "${"${SUDO_USER:-root}"}" | cut -d: -f6)" 2>/dev/null | cut -f1
sec akeys; for h in /srv/*; do [ -f "$h/.ssh/authorized_keys" ] && echo "$h"; done
sec idgroups; getent passwd | awk -F: '$6 ~ "^/srv/" {print $1}' | while read -r u; do echo "$u $(id -nG "$u")"; done
sec sysunits; for f in /etc/systemd/system/*; do [ -f "$f" ] && [ ! -L "$f" ] && echo "$f"; done
sec sysdropins; find /etc/systemd/system -mindepth 2 -maxdepth 2 -path '*.d/*' -type f 2>/dev/null
sec syswants; find /etc/systemd/system -mindepth 2 -maxdepth 2 -path '*.wants/*' -type l -printf '%h\t%f\t%l\n' 2>/dev/null
sec etcfiles; for f in /etc/sysctl.d/* /etc/tmpfiles.d/* /etc/sudoers.d/*; do [ -f "$f" ] && [ ! -L "$f" ] && echo "$f"; done
sec dpkgowned
cands=$( { for f in /etc/systemd/system/* /etc/sysctl.d/* /etc/tmpfiles.d/* /etc/sudoers.d/*; do [ -f "$f" ] && [ ! -L "$f" ] && echo "$f"; done; find /etc/systemd/system -mindepth 2 -maxdepth 2 -path '*.d/*' -type f 2>/dev/null; } )
[ -n "$cands" ] && dpkg -S $cands 2>/dev/null | grep -E '^[^ ]+: /' | sed 's/^[^:]*: //' | tr ', ' '\n\n' | grep '^/'
sec sysstate; systemctl list-units --all --plain --no-legend --no-pager --type=service,timer,socket,path
sec sysenabled; systemctl list-unit-files --plain --no-legend --no-pager --type=service,timer,socket,path
sec userunits
getent passwd | awk -F: '$6 ~ "^/srv/" {print $1" "$6}' | while read -r u h; do
  d="$h/.config/systemd/user"; [ -d "$d" ] || continue
  find "$d" -maxdepth 1 -type f -printf "$u\tF\t%p\n"
  find "$d" -mindepth 2 -maxdepth 2 -path '*.d/*' -type f -printf "$u\tD\t%p\n"
  find "$d" -mindepth 2 -maxdepth 2 -path '*.wants/*' -type l -printf "$u\tW\t%h\t%f\t%l\n"
done
sec userstate
getent passwd | awk -F: '$6 ~ "^/srv/" {print $1" "$3}' | while read -r u uid; do
  systemctl is-active --quiet "user@$uid.service" || continue
  systemctl --user -M "$u@" list-units --all --plain --no-legend --no-pager --type=service,timer,socket,path 2>/dev/null | sed "s/^/$u\t/"
done
sec userenabled
getent passwd | awk -F: '$6 ~ "^/srv/" {print $1" "$3}' | while read -r u uid; do
  systemctl is-active --quiet "user@$uid.service" || continue
  systemctl --user -M "$u@" list-unit-files --plain --no-legend --no-pager --type=service,timer,socket,path 2>/dev/null | sed "s/^/$u\t/"
done
sec syspaths; for p in /etc/caddy /var/lib/caddy /etc/pelican /var/lib/pelican /etc/docker /var/spool/cron/crontabs; do [ -e "$p" ] && [ -n "$(ls -A "$p" 2>/dev/null)" ] && echo "$p"; done
sec ufwstatus; ufw status numbered 2>/dev/null
sec ufwverbose; ufw status verbose 2>/dev/null | grep -E '^(Status|Default):'
sec usrlocal; find /usr/local/bin /usr/local/sbin /usr/local/lib /usr/local/share -mindepth 1 -maxdepth 1 -printf '%y\t%p\t%l\n' 2>/dev/null
sec usrlocalbytes; du -sb /usr/local 2>/dev/null | cut -f1
sec aptmanual; apt-mark showmanual 2>/dev/null
sec aptarch; dpkg --print-foreign-architectures 2>/dev/null
sec aptsources; for f in /etc/apt/sources.list.d/*; do [ -f "$f" ] && echo "$f"; done
sec aptkeys; grep -hoE '(signed-by=|Signed-By:[[:space:]]*)/[^] ]+' /etc/apt/sources.list.d/* /etc/apt/sources.list 2>/dev/null | sed -E 's/^(signed-by=|Signed-By:[[:space:]]*)//' | sort -u | while read -r k; do [ -f "$k" ] && echo "$k"; done
sec swap; swapon --show=NAME,TYPE,SIZE --bytes --noheadings 2>/dev/null
sec fstabswap; awk '$3=="swap"' /etc/fstab 2>/dev/null
sec dockerroot; command -v docker >/dev/null && docker info --format '{{.DockerRootDir}}' 2>/dev/null
sec dockerps; command -v docker >/dev/null && ids=$(docker ps -aq) && [ -n "$ids" ] && docker inspect $ids
sec dockervol; command -v docker >/dev/null && vs=$(docker volume ls -q) && [ -n "$vs" ] && docker volume inspect $vs
sec dockervolsize; command -v docker >/dev/null && docker volume ls -q | while read -r v; do mp=$(docker volume inspect -f '{{.Mountpoint}}' "$v"); echo "$v $(du -sb "$mp" 2>/dev/null | cut -f1)"; done
sec listeners; ss -Hlntup 2>/dev/null
sec cgroups; ss -Hlntup 2>/dev/null | grep -oE 'pid=[0-9]+' | cut -d= -f2 | sort -un | while read -r p; do echo "$p $(tr '\n' ' ' < /proc/$p/cgroup 2>/dev/null)"; done
fp(){ d=$1; shift; find /srv -maxdepth "$d" \( -name node_modules -o -name target -o -name .cache -o -name .compute-pool -o -name .rustup -o -name .cargo -o -name .npm -o -name .bun -o -name proc \) -prune -o "$@" 2>/dev/null; }
scan_git(){
fp 9 -name .git -print | while IFS= read -r g; do
  r=$(dirname "$g"); k=dir; [ -f "$g" ] && k=file
  gg(){ git -c safe.directory='*' -C "$r" "$@" 2>/dev/null; }
  st=$(GIT_OPTIONAL_LOCKS=0 gg status --porcelain --ignored)
  up=$(gg rev-list --count HEAD --branches --not --remotes || echo -1)
  printf 'R\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\n' "$r" "$k" "$(stat -c %U "$r")" "$(gg remote get-url origin)" "$(printf '%s\n' "$st" | grep -c '^[^!]')" "$up" "$(gg stash list | wc -l)" "$(gg symbolic-ref --short -q HEAD)" "$(gg rev-parse -q --verify HEAD)"
  printf '%s\n' "$st" | grep '^!! ' | head -200 | awk -v r="$r" '{print "I\t" r "\t" substr($0, 4)}'
  [ "$(printf '%s\n' "$st" | grep -c '^!! ')" -gt 200 ] && printf 'M\t%s\n' "$r"
done
}
scan_steam(){
fp 9 -path '*/steamapps/appmanifest_*.acf' -print | while IFS= read -r f; do
  i=$(dirname "$(dirname "$f")"); p=windows
  { [ -d "$i/linux64" ] || ls -d "$i"/*/Binaries/Linux >/dev/null 2>&1; } && p=linux
  printf 'S\t%s\t%s\t%s\t%s\n' "$i" "$(basename "$f" .acf | cut -d_ -f2)" "$(stat -c %U "$i")" "$p"
done
fp 6 -name steamcmd.sh -print | while IFS= read -r f; do printf 'C\t%s\t%s\n' "$f" "$(stat -c %U "$f")"; done
}
# The git and Steam walks run beside the stat pass (read back in order below); no temp files.
exec 3< <(scan_git) 4< <(scan_steam)
sec srvstat
# ONE pass over /srv: apparent bytes (hard links once), file count and newest mtime of every dir to depth 8 holding >= 50 MB,
# and of every /srv/<x>. Files are summed per parent dir first (one hash update each); only the distinct dirs roll up to ancestors.
# mawk when present: 6.5 s vs gawk's 8.5 s for 637k files on the OVH KS-5 (2026-12-10).
AWK=$(command -v mawk || command -v awk)
find /srv \( -type f -o -type l \) -printf '%s\t%n\t%i\t%T@\t%h\n' 2>/dev/null | "$AWK" -F '\t' -v T=52428800 '
{ s = $1; if ($2 + 0 >= 2) { if ($3 in seen) s = 0; else seen[$3] = 1 }
  t = int($4); b[$5] += s; f[$5]++; if (t >= m[$5]) m[$5] = t }
END {
  for (h in b) { n = split(h, c, "/"); p = ""
    for (i = 2; i <= n && i <= 10; i++) { p = p "/" c[i]; B[p] += b[h]; F[p] += f[h]; if (m[h] >= M[p]) M[p] = m[h] } }
  for (p in B) if (B[p] >= T || p ~ /^\/srv(\/[^\/]+)?$/) printf "%d\t%d\t%d\t%s\n", B[p], F[p], M[p], p }'
sec srvfiles; find /srv -mindepth 1 -maxdepth 1 \( -type f -o -type l \) -printf '%s\t%p\n' 2>/dev/null
sec unitrefs
systemctl list-units --type=service --state=active,activating,reloading --plain --no-legend --no-pager 2>/dev/null | awk '{print $1}' | xargs -r systemctl show -p Id -p User -p WorkingDirectory -p ExecStart --no-pager 2>/dev/null
sec procusers; ps -eo user:32=,comm= 2>/dev/null | awk '$2 != "systemd" && $2 != "(sd-pam)" {print $1}' | sort | uniq -c
sec caddysites; cat /etc/caddy/Caddyfile /etc/caddy/conf.d/* /etc/caddy/sites/* 2>/dev/null | grep -E '^[^[:space:]#(].*\{[[:space:]]*$'
sec tools; for t in rsync zstd tar steamcmd; do command -v "$t" 2>/dev/null; done
sec srvgit; cat <&3; exec 3<&-
sec srvsteam; cat <&4; exec 4<&-
sec oldip
IP4=$(ip -4 route get 1.1.1.1 2>/dev/null | awk '{for(i=1;i<NF;i++) if($i=="src"){print $(i+1); exit}}')
if [ -n "$IP4" ]; then DASH=$(echo "$IP4" | tr . -); grep -rlsE "$(echo "$IP4" | sed 's/\./\\./g')|$DASH" /etc/caddy /etc/pelican /etc/systemd/system /srv/*/.config/systemd/user /srv/pelican 2>/dev/null; fi
sec timings; printf '%s' "$TIM" | tr ';' '\n'
sec end
`;
/** `@@timings` -> ms per discovery section, slowest first. */
export function parseTimings(text?: string): [string, number][] {
  return lines(text)
    .map((l) => l.trim().split(/\s+/))
    .filter((f) => f.length === 2 && /^\d+$/.test(f[1]))
    .map(([s, ms]) => [s, Number(ms)] as [string, number])
    .sort((a, b) => b[1] - a[1]);
}

export function parseSections(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  let cur = "";
  for (const line of text.replace(/\r/g, "").split("\n")) {
    const m = /^@@(\w+)$/.exec(line);
    if (m) {
      cur = m[1];
      out[cur] = "";
      continue;
    }
    if (cur) out[cur] += `${line}\n`;
  }
  for (const k of Object.keys(out)) out[k] = out[k].replace(/^\n+|\n+$/g, "");
  return out;
}
const lines = (s?: string) => (s ?? "").split("\n").map((l) => l.trimEnd()).filter((l) => l.trim());

/** One `systemctl list-units --plain --no-legend` row. */
export function parseUnitRow(row: string): UnitState | null {
  const m = /^[●*\s]*(\S+)\s+(\S+)\s+(\S+)\s+(\S+)\s*(.*)$/.exec(row);
  return m ? { name: m[1], load: m[2], active: m[3], sub: m[4], description: m[5] } : null;
}
/** `ark-map@TheIsland.service` -> `ark-map@.service`; anything else unchanged. */
export const templateOf = (unit: string) => unit.replace(/@[^.]*\./, "@.");

/** The units we own: file-backed custom units and running instances of custom templates. Others listed with no file are transient. */
export function classifyUnits(files: string[], rows: UnitState[], opts: { userScope?: boolean } = {}): { units: UnitState[]; transient: string[] } {
  const names = new Set(files.map((f) => path.posix.basename(f)));
  const units: UnitState[] = [];
  const transient: string[] = [];
  for (const r of rows) {
    if (names.has(r.name) || (r.name.includes("@") && names.has(templateOf(r.name)) && !r.name.includes("@."))) units.push(r);
    else if (opts.userScope && r.load === "loaded" && r.active !== "inactive" && !/^(dbus|at-spi|dirmngr|gpg-agent|keyboxd|snapd|pk-debconf|launchpadlib)/.test(r.name)) transient.push(r.name);
  }
  return { units, transient };
}

export function parseUfwStatus(numbered: string): UfwRule[] {
  const rules: UfwRule[] = [];
  for (const raw of lines(numbered)) {
    const m = /^\[\s*\d+\]\s+(.*)$/.exec(raw);
    if (!m) continue;
    const [body, comment] = splitComment(m[1]);
    const parts = body.trim().split(/\s{2,}/);
    if (parts.length < 3) continue;
    const [toRaw, actRaw, fromRaw] = parts;
    const am = /^(ALLOW|DENY|REJECT|LIMIT)(?:\s+(IN|OUT|FWD))?$/.exec(actRaw.trim());
    if (!am || am[2] === "FWD") continue;
    const v6 = /\(v6\)/.test(toRaw) || /\(v6\)/.test(fromRaw);
    const to = toRaw.replace(/\s*\(v6\)\s*/, "").trim();
    const fromClean = fromRaw.replace(/\s*\(v6\)\s*/, "").trim();
    rules.push({ to, action: am[1].toLowerCase() as UfwRule["action"], direction: am[2] === "OUT" ? "out" : "in", from: fromClean === "Anywhere" ? "any" : fromClean, v6, ...(comment ? { comment } : {}) });
  }
  return rules;
}
function splitComment(s: string): [string, string | undefined] {
  const i = s.search(/\s#\s/);
  return i < 0 ? [s, undefined] : [s.slice(0, i), s.slice(i).replace(/^\s#\s*/, "").trim()];
}
/** Alias kept for the brief's name: parses `ufw status numbered` into rules. */
export const parseUfwRules = parseUfwStatus;

const shq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/**
 * `ufw` commands that recreate the rules on a fresh host, one per rule (ufw adds the v4 and v6 twins of an Anywhere rule
 * together), `ufw allow OpenSSH` always first so enabling the firewall can never lock us out, defaults, then `ufw --force enable`.
 * Each `ufw allow` is idempotent (ufw skips an existing rule). Returns warnings for rules it cannot express.
 */
export function ufwCommands(rules: UfwRule[], defaults: Record<string, string> = {}, opts: { enable?: boolean } = {}): { commands: string[]; warnings: string[] } {
  const commands = ["ufw allow OpenSSH"];
  const warnings: string[] = [];
  const seen = new Set(commands);
  const v4Keys = new Set(rules.filter((r) => !r.v6).map((r) => `${r.to}|${r.action}|${r.direction}|${r.from}`));
  for (const r of rules) {
    if (r.v6 && r.from === "any" && v4Keys.has(`${r.to}|${r.action}|${r.direction}|any`)) continue; // twin of a v4 Anywhere rule
    if (/\bon\s+\S+/.test(r.to)) {
      warnings.push(`skipped interface-bound rule "${r.to}" (re-add it by hand: interface names differ between hosts)`);
      continue;
    }
    const dir = r.direction === "out" ? " out" : "";
    const comment = r.comment ? ` comment ${shq(r.comment)}` : "";
    const from = r.v6 && r.from === "any" ? "::/0" : r.from;
    const pm = /^(\d+(?::\d+)?(?:,\d+(?::\d+)?)*)(?:\/(tcp|udp))?$/.exec(r.to);
    let cmd: string;
    if (pm) {
      cmd = from === "any" ? `ufw ${r.action}${dir} ${r.to}${comment}` : `ufw ${r.action}${dir || " in"} from ${from} to any port ${pm[1]}${pm[2] ? ` proto ${pm[2]}` : ""}${comment}`;
    } else if (/^[A-Za-z][\w .+-]*$/.test(r.to)) {
      cmd = from === "any" ? `ufw ${r.action}${dir} ${shq(r.to)}${comment}` : `ufw ${r.action}${dir || " in"} from ${from} to any app ${shq(r.to)}${comment}`;
      if (r.to === "OpenSSH" && r.action === "allow" && from === "any" && !dir) cmd = "ufw allow OpenSSH";
    } else {
      warnings.push(`skipped rule "${r.to}" (unrecognised target)`);
      continue;
    }
    if (!seen.has(cmd)) {
      seen.add(cmd);
      commands.push(cmd);
    }
  }
  for (const [k, v] of Object.entries(defaults)) if (/^(allow|deny|reject)$/.test(v) && /^(incoming|outgoing|routed)$/.test(k)) commands.push(`ufw default ${v} ${k}`);
  if (opts.enable !== false) commands.push("ufw --force enable");
  return { commands, warnings };
}
export function parseUfwDefaults(verbose: string): { active: boolean; defaults: Record<string, string> } {
  const active = /Status:\s*active/.test(verbose);
  const defaults: Record<string, string> = {};
  const d = /Default:\s*(.*)/.exec(verbose)?.[1] ?? "";
  for (const m of d.matchAll(/(allow|deny|reject|disabled)\s*\((incoming|outgoing|routed)\)/g)) if (m[1] !== "disabled") defaults[m[2]] = m[1];
  return { active, defaults };
}

/** `ss -Hlntup` rows plus `pid <cgroup>` rows -> listeners tagged with the systemd unit (and user) that owns them. */
export function parseListeners(ss: string, cgroups: string, passwd: { name: string; uid: number }[] = []): Listener[] {
  const unitOf = new Map<number, { unit?: string; user?: string }>();
  for (const l of lines(cgroups)) {
    const [pid, ...rest] = l.trim().split(/\s+/);
    const cg = rest.join(" ");
    const um = /user@(\d+)\.service\/(?:[^ ]*\/)?([^/ ]+\.(?:service|scope))/.exec(cg);
    if (um) {
      const name = passwd.find((p) => p.uid === Number(um[1]))?.name ?? um[1];
      unitOf.set(Number(pid), { unit: um[2], user: name });
      continue;
    }
    const sm = /system\.slice\/(?:[^ ]*\/)?([^/ ]+\.(?:service|scope))/.exec(cg);
    if (sm) {
      unitOf.set(Number(pid), { unit: sm[1].startsWith("docker-") && sm[1].endsWith(".scope") ? "docker.service" : sm[1] });
      continue;
    }
    // A login session (an ssh port-forward, a hand-started process): no unit owns it, so it is reported, never migrated.
    const ss = /user-(\d+)\.slice\/(session-[^/ ]+\.scope)/.exec(cg);
    if (ss) unitOf.set(Number(pid), { user: passwd.find((p) => p.uid === Number(ss[1]))?.name ?? ss[1] });
  }
  const out: Listener[] = [];
  const seen = new Set<string>();
  for (const l of lines(ss)) {
    const f = l.trim().split(/\s+/);
    if (f.length < 5) continue;
    const proto = f[0] === "udp" ? "udp" : f[0] === "tcp" ? "tcp" : null;
    if (!proto) continue;
    const local = f[4];
    const at = local.lastIndexOf(":");
    const port = Number(local.slice(at + 1));
    const addr = local.slice(0, at).replace(/%\S+$/, "");
    const pids = [...l.matchAll(/pid=(\d+)/g)].map((m) => Number(m[1]));
    const owner = pids.map((p) => unitOf.get(p)).find((x) => x?.unit) ?? pids.map((p) => unitOf.get(p)).find(Boolean);
    const key = `${proto}/${addr}/${port}`;
    if (!Number.isFinite(port) || seen.has(key)) continue;
    seen.add(key);
    out.push({ proto, addr, port, pids, ...(owner?.unit ? { unit: owner.unit } : {}), ...(owner?.user ? { user: owner.user } : {}) });
  }
  return out;
}

const DB_IMAGE = /(^|\/)(mariadb|mysql)(:|$)/;

/** Builds the HostManifest from the discovery script's output. */
export function parseDiscovery(text: string, target: string, now = new Date()): HostManifest {
  const s = parseSections(text);
  if (!("end" in s)) throw new Error(`discovery output from ${target} is incomplete (no @@end): the script died part way`);
  const [osName = "", codename = ""] = lines(s.os);
  const [size = 0, used = 0, avail = 0] = (s.disk ?? "").trim().split(/\s+/).map(Number);
  const passwd = lines(s.passwd).map((l) => l.split(":")).map((p) => ({ name: p[0], uid: Number(p[2]), gid: Number(p[3]), home: p[5], shell: p[6] }));
  const groups = lines(s.group).map((l) => l.split(":")).map((g) => ({ name: g[0], gid: Number(g[2]), members: (g[3] ?? "").split(",").filter(Boolean) }));
  const linger = new Set(lines(s.linger));
  // Top-level /srv sizes: from the single srvstat pass (+ loose files) since 2026-12-10; older manifests had a separate du.
  const srvSizes = new Map(
    "srvsizes" in s
      ? lines(s.srvsizes).map((l) => l.split(/\t|\s+/)).map(([b, p]) => [p, Number(b)] as const)
      : [...lines(s.srvstat).map((l) => l.split("\t")).filter((f) => /^\/srv\/[^/]+$/.test(f[3] ?? "")).map((f) => [f[3], Number(f[0])] as const), ...lines(s.srvfiles).map((l) => l.split("\t")).map(([b, p]) => [p, Number(b)] as const)].sort((a, b) => (a[0] < b[0] ? -1 : 1)),
  );
  const akeys = new Set(lines(s.akeys));
  const idGroups = new Map(lines(s.idgroups).map((l) => l.trim().split(/\s+/)).map(([u, ...g]) => [u, g] as const));
  const users: SrvUser[] = passwd
    .filter((p) => /^\/srv\/[^/]+\/?$/.test(p.home))
    .map((p) => ({
      name: p.name,
      uid: p.uid,
      gid: p.gid,
      group: groups.find((g) => g.gid === p.gid)?.name ?? p.name,
      shell: p.shell,
      home: p.home.replace(/\/$/, ""),
      groups: (idGroups.get(p.name) ?? []).filter((g) => g !== (groups.find((x) => x.gid === p.gid)?.name ?? p.name)),
      linger: linger.has(p.name),
      authorizedKeys: akeys.has(p.home.replace(/\/$/, "")),
      bytes: srvSizes.get(p.home.replace(/\/$/, "")) ?? 0,
    }));

  const owned = new Set(lines(s.dpkgowned));
  const sysFiles = lines(s.sysunits).filter((f) => !owned.has(f) && /\.(service|timer|socket|path|target|mount)$/.test(f));
  const dropins = lines(s.sysdropins).filter((f) => !owned.has(f) && f.endsWith(".conf"));
  const customNames = new Set(sysFiles.map((f) => path.posix.basename(f)));
  const wants = lines(s.syswants)
    .map((l) => l.split("\t"))
    .map(([dir, name, target]) => ({ dir, name, target }))
    .filter((w) => w.target.startsWith("/etc/systemd/system/") || customNames.has(templateOf(w.name)) || customNames.has(w.name));
  const sysRows = lines(s.sysstate).map(parseUnitRow).filter((r): r is UnitState => !!r);
  const enabledRows = (txt?: string) => Object.fromEntries(lines(txt).map((l) => l.trim().split(/\s+/)).filter((p) => p.length >= 2).map((p) => [p[0], p[1]]));
  const sys = classifyUnits(sysFiles, sysRows);
  const sysEnabled = Object.fromEntries(Object.entries(enabledRows(s.sysenabled)).filter(([n]) => customNames.has(n)));

  const userUnits: UserUnits[] = [];
  const uRows = lines(s.userunits).map((l) => l.split("\t"));
  const uState = lines(s.userstate).map((l) => l.split("\t"));
  const uEnabled = lines(s.userenabled).map((l) => l.split("\t"));
  for (const u of users) {
    const files = uRows.filter((r) => r[0] === u.name && r[1] === "F").map((r) => r[2]).filter((f) => /\.(service|timer|socket|path|target)$/.test(f));
    const uDrop = uRows.filter((r) => r[0] === u.name && r[1] === "D").map((r) => r[2]);
    const uWants = uRows.filter((r) => r[0] === u.name && r[1] === "W").map((r) => ({ dir: r[2], name: r[3], target: r[4] }));
    const rows = uState.filter((r) => r[0] === u.name).map((r) => parseUnitRow(r.slice(1).join("\t"))).filter((r): r is UnitState => !!r);
    const names = new Set(files.map((f) => path.posix.basename(f)));
    const cls = classifyUnits(files, rows, { userScope: true });
    const en = Object.fromEntries(Object.entries(enabledRows(uEnabled.filter((r) => r[0] === u.name).map((r) => r.slice(1).join("\t")).join("\n"))).filter(([n]) => names.has(n)));
    if (files.length || cls.transient.length) userUnits.push({ user: u.name, files, dropins: uDrop, wants: uWants, units: cls.units, enabled: en, transient: cls.transient });
  }

  // Docker: containers (env never kept: it holds secrets), volumes, compose projects.
  let inspect: any[] = [];
  let vols: any[] = [];
  try {
    inspect = s.dockerps ? JSON.parse(s.dockerps) : [];
  } catch {}
  try {
    vols = s.dockervol ? JSON.parse(s.dockervol) : [];
  } catch {}
  const volSize = new Map(lines(s.dockervolsize).map((l) => l.trim().split(/\s+/)).map(([v, b]) => [v, Number(b) || 0] as const));
  const containers: DockerContainer[] = inspect.map((c) => {
    const L = c.Config?.Labels ?? {};
    const image = c.Config?.Image ?? "";
    const volumes = (c.Mounts ?? []).filter((m: any) => m.Type === "volume").map((m: any) => m.Name);
    const binds = (c.Mounts ?? []).filter((m: any) => m.Type === "bind" && m.Source).map((m: any) => String(m.Source));
    const dbMount = (c.Mounts ?? []).find((m: any) => m.Type === "volume" && m.Destination === "/var/lib/mysql");
    return {
      name: String(c.Name ?? "").replace(/^\//, ""),
      image,
      state: c.State?.Status ?? "unknown",
      project: L["com.docker.compose.project"],
      service: L["com.docker.compose.service"],
      configFiles: L["com.docker.compose.project.config_files"],
      workingDir: L["com.docker.compose.project.working_dir"],
      volumes,
      ...(binds.length ? { binds } : {}),
      ...(DB_IMAGE.test(image) && dbMount ? { database: "mariadb" as const } : {}),
    };
  });
  const dbVolumes = new Set(inspect.flatMap((c) => (DB_IMAGE.test(c.Config?.Image ?? "") ? (c.Mounts ?? []).filter((m: any) => m.Type === "volume" && m.Destination === "/var/lib/mysql").map((m: any) => m.Name) : [])));
  const volumes: DockerVolume[] = vols.map((v) => ({ name: v.Name, mountpoint: v.Mountpoint, labels: v.Labels ?? {}, bytes: volSize.get(v.Name) ?? 0, database: dbVolumes.has(v.Name) }));
  const projects: ComposeProject[] = [];
  for (const c of containers) {
    if (!c.project) continue;
    let p = projects.find((x) => x.name === c.project);
    if (!p) projects.push((p = { name: c.project, configFiles: c.configFiles ?? "", workingDir: c.workingDir ?? "", services: [], images: [] }));
    if (c.service && !p.services.includes(c.service)) p.services.push(c.service);
    if (c.image && !p.images.includes(c.image)) p.images.push(c.image);
    if (c.database && c.service) {
      p.dbService = c.service;
      p.dbContainer = c.name;
    }
  }

  const ufwVerbose = parseUfwDefaults(s.ufwverbose ?? "");
  const ufwRuleLines = lines(s.ufwstatus).filter((l) => /^\[\s*\d+\]/.test(l)).length;
  const swapFstab = lines(s.fstabswap);
  const srvEntries = [...srvSizes].map(([p, bytes]) => ({ path: p, bytes }));
  return {
    version: 1,
    capturedAt: now.toISOString(),
    target,
    host: { adminUser: lines(s.admin)[0] ?? "root", hostname: lines(s.hostname)[0] ?? "", os: osName, codename, cores: Number(lines(s.cores)[0]) || 0, memBytes: Number(lines(s.mem)[0]) || 0, ip: lines(s.ip)[0]?.trim() ?? "", disk: { size, used, avail } },
    accounts: { users: passwd, groups },
    users,
    srv: { entries: srvEntries, bytes: srvEntries.reduce((a, e) => a + e.bytes, 0) },
    systemUnits: { files: sysFiles, dropins, wants, units: sys.units, enabled: sysEnabled, transient: [] },
    userUnits,
    docker: { installed: !!lines(s.dockerroot)[0], ...(lines(s.dockerroot)[0] ? { rootDir: lines(s.dockerroot)[0] } : {}), volumes, containers, projects, volumeBytes: volumes.reduce((a, v) => a + v.bytes, 0) },
    configs: {
      etcFiles: lines(s.etcfiles).filter((f) => !owned.has(f) && !/cloud|README|\.dpkg-|~$/.test(f) && (!f.startsWith("/etc/sysctl.d/") || /\/99-/.test(f))),
      systemPaths: lines(s.syspaths),
      oldIpRefs: lines(s.oldip),
    },
    ufw: { active: ufwVerbose.active, defaults: ufwVerbose.defaults, rules: parseUfwStatus(s.ufwstatus ?? ""), ruleLines: ufwRuleLines },
    usrLocal: { entries: lines(s.usrlocal).map((l) => l.split("\t")).map(([type, p, link]) => ({ type, path: p, ...(link ? { link } : {}) })), bytes: Number(lines(s.usrlocalbytes)[0]) || 0 },
    apt: { manual: lines(s.aptmanual), foreignArchs: lines(s.aptarch), sources: lines(s.aptsources), keyFiles: lines(s.aptkeys).filter((k) => !/\/ubuntu-[^/]*keyring/.test(k)) },
    swap: lines(s.swap).map((l) => l.trim().split(/\s+/)).map(([name, type, bytes]) => ({ name, type, bytes: Number(bytes) || 0, ...(swapFstab.find((f) => f.split(/\s+/)[0] === name) ? { fstab: swapFstab.find((f) => f.split(/\s+/)[0] === name) } : {}) })),
    listeners: parseListeners(s.listeners ?? "", s.cgroups ?? "", passwd),
    adminHomeBytes: Number(lines(s.adminhome)[0]) || 0,
    ...("srvdu" in s || "srvstat" in s ? { srvScan: parseSrvScan(s) } : {}),
    ...("unitrefs" in s || "procusers" in s ? { activity: { units: parseUnitRefs(s.unitrefs ?? ""), procUsers: lines(s.procusers).map((l) => l.trim().split(/\s+/)[1]).filter(Boolean) } } : {}),
    ...("caddysites" in s ? { caddySites: lines(s.caddysites).map((l) => l.trim()) } : {}),
    ...("tools" in s ? { tools: lines(s.tools).map((l) => path.posix.basename(l.trim())) } : {}),
    ...("timings" in s ? { scanTimings: parseTimings(s.timings) } : {}),
  };
}
const slowest = (m: HostManifest, n = 3) => (m.scanTimings ?? []).slice(0, n).map(([s, ms]) => `${s} ${(ms / 1000).toFixed(1)} s`).join(", ");

/** `systemctl show -p Id -p User -p WorkingDirectory -p ExecStart` blocks -> each unit's user and the /srv paths it runs from. */
export function parseUnitRefs(text: string): UnitRef[] {
  const out: UnitRef[] = [];
  // systemd prints one blank-line-separated block per unit, properties in its own order (not the -p order).
  for (const block of text.replace(/\r/g, "").split(/\n\s*\n/)) {
    const r: UnitRef = { id: "", user: "", paths: [] };
    for (const l of block.split("\n")) {
      const m = /^(\w+)=(.*)$/.exec(l);
      if (!m) continue;
      if (m[1] === "Id") r.id = m[2];
      else if (m[1] === "User") r.user = m[2];
      else
        for (const p of m[2].matchAll(/\/srv\/[^\s;'"]+/g)) {
          const v = p[0].replace(/\/+$/, "");
          if (!r.paths.includes(v)) r.paths.push(v);
        }
    }
    if (r.id) out.push(r);
  }
  return out;
}

// ---------------------------------------------------------------- /srv payload: what must travel, what is cheaper to rebuild or re-fetch

export type SrvBucket = "state" | "cache" | "steam" | "clean-git" | "toolchain" | "cold";
export const BUCKETS: SrvBucket[] = ["state", "cache", "steam", "clean-git", "toolchain", "cold"];
export type GitRepo = { path: string; worktree: boolean; owner: string; origin: string; dirty: number; unpushed: number; stashes: number; branch: string; sha: string; ignored: string[]; ignoredTruncated: boolean };
export type SteamInstall = { path: string; appIds: string[]; owner: string; platform: "linux" | "windows" };
/** One /srv dir >= 50 MB: apparent bytes, and (from the single find pass) file count and newest mtime in epoch seconds. */
export type DirStat = { path: string; bytes: number; files?: number; newest?: number };
export type SrvScan = { dirs: DirStat[]; repos: GitRepo[]; steam: SteamInstall[]; steamcmd: { path: string; owner: string }[] };
/** A top-level /srv dir no service uses and nothing has written to for COLD_DAYS. */
export type ColdInfo = { path: string; bytes: number; files?: number; newest: number; idleDays: number; user?: string };
/** One classified subtree. `own` rows are a directory's bytes outside its listed (>= 50 MB) children. */
export type SrvClass = { path: string; bytes: number; bucket: SrvBucket; reason: string; own?: boolean; repo?: GitRepo; steam?: SteamInstall; cold?: ColdInfo };

/** Parses the srvstat (or older srvdu)/srvgit/srvsteam discovery sections. */
export function parseSrvScan(s: Record<string, string>): SrvScan {
  const dirs: DirStat[] =
    "srvstat" in s
      ? lines(s.srvstat)
          .map((l) => l.split("\t"))
          .map(([b, f, t, ...p]) => ({ path: p.join("\t"), bytes: Number(b), files: Number(f), newest: Number(t) }))
          .filter((d) => d.path.startsWith("/srv") && Number.isFinite(d.bytes))
          .sort((a, b) => (a.path < b.path ? -1 : 1))
      : lines(s.srvdu)
          .map((l) => ({ path: l.slice(l.indexOf("\t") + 1), bytes: Number(l.slice(0, l.indexOf("\t"))) }))
          .filter((d) => d.path.startsWith("/srv") && Number.isFinite(d.bytes));
  const repos = new Map<string, GitRepo>();
  for (const l of lines(s.srvgit)) {
    const f = l.split("\t");
    if (f[0] === "R") {
      const up = f[6] === undefined || f[6] === "" ? -1 : Number(f[6]);
      repos.set(f[1], { path: f[1], worktree: f[2] === "file", owner: f[3] ?? "", origin: f[4] ?? "", dirty: Number(f[5]) || 0, unpushed: Number.isFinite(up) ? up : -1, stashes: Number(f[7]) || 0, branch: f[8] ?? "", sha: f[9] ?? "", ignored: [], ignoredTruncated: false });
    } else if (f[0] === "I") repos.get(f[1])?.ignored.push((f[2] ?? "").replace(/^"(.*)"$/, "$1"));
    else if (f[0] === "M") {
      const r = repos.get(f[1]);
      if (r) r.ignoredTruncated = true;
    }
  }
  const steam = new Map<string, SteamInstall>();
  const steamcmd: { path: string; owner: string }[] = [];
  for (const l of lines(s.srvsteam)) {
    const f = l.split("\t");
    if (f[0] === "S") {
      const cur = steam.get(f[1]) ?? { path: f[1], appIds: [], owner: f[3] ?? "", platform: f[4] === "linux" ? "linux" : "windows" };
      if (f[2] && !cur.appIds.includes(f[2])) cur.appIds.push(f[2]);
      steam.set(f[1], cur);
    } else if (f[0] === "C") steamcmd.push({ path: f[1], owner: f[2] ?? "" });
  }
  // steamcmd's own folder can carry an appmanifest for its runtime; it is never a game depot to re-download.
  const cmdDirs = steamcmd.map((c) => path.posix.dirname(c.path));
  return { dirs, repos: [...repos.values()], steam: [...steam.values()].filter((i) => !cmdDirs.some((d) => i.path === d || i.path.startsWith(`${d}/`))), steamcmd };
}

/** Rebuildable by name: build outputs, package caches, scratch (target, *-target, dev-build*, *-build, node_modules, .cache, cache, *-cache, tmp, crashlogs*). */
const CACHE_NAME = /^(target|[\w.+-]+-target|dev-build.*|[\w.+-]+-build|node_modules|\.cache|cache|[\w.+-]+-cache|tmp|\.tmp|crashlogs.*)$/;
const CACHE_SUFFIX = ["/.compute-pool/jobs", "/.npm/_cacache", "/.bun/install/cache", "/.gradle/caches", "/.cargo/registry", "/.cargo/git", "/.rustup/downloads", "/.rustup/tmp"];
/** Installed tools, not caches: global npm/bun packages and everything inside them (CLIs that services run from). */
const NOT_CACHE = /\/lib\/node_modules(\/|$)|\/\.bun\/install\/global(\/|$)/;
/** Re-downloadable toolchains/SDKs/runtimes: Rust toolchains, Proton builds, wine prefixes' windows/ dir, mmt's Mojang/Fabric jars + mappings + JDKs, Gradle dists, Android SDK packages (sdkmanager). */
const TOOLCHAIN = [/\/\.rustup\/toolchains$/, /\/(proton|GE-Proton[^/]*)$/, /\/drive_c\/windows$/, /\/\.mmt\/(exposure|mappings|packages|jdks)$/, /\/\.gradle\/wrapper\/dists$/, /\/(android-sdk|Android\/Sdk)\/(ndk|build-tools|platforms|platform-tools|cmdline-tools|system-images|cmake)$/];
/** Never skippable, whatever lives inside: game saves, worlds, backups, databases, keys and certificates. */
const PROTECTED = /^(Saved|SaveGames?|saves?|worlds?|backups?|db|databases?|mysql|mariadb|postgres(ql)?|\.ssh|\.gnupg|certs?|ssl|secrets?|keys|\.env.*)$/i;
/** git-ignored entries a fresh clone can rebuild; anything else ignored (.env, data/, saves) keeps the repo on rsync. */
const IGNORED_CACHE = /^(node_modules|target|dist|build|out|\.next|\.turbo|\.cache|cache|__pycache__|\.pytest_cache|\.mypy_cache|\.ruff_cache|\.venv|venv|coverage|\.gradle|tmp|\.tmp|.*\.pyc|.*\.log)$/;
const REMOTE_URL = /^(https?|ssh|git):\/\/|^[\w.-]+@[\w.-]+:/;

export const isCacheName = (p: string) => !NOT_CACHE.test(p) && (CACHE_NAME.test(path.posix.basename(p)) || CACHE_SUFFIX.some((x) => p.endsWith(x)));
export const isToolchainPath = (p: string) => TOOLCHAIN.some((r) => r.test(p));
const ignoredIsCache = (e: string) => e.replace(/\/+$/, "").split("/").some((c) => IGNORED_CACHE.test(c));
const under = (p: string, root: string) => p === root || p.startsWith(`${root}/`);
/** Why a repo cannot be re-cloned on the dest (null = clean, fully pushed to a network origin, nothing ignored but caches). */
export function repoBlockers(r: GitRepo): string | null {
  if (r.worktree) return "git worktree checkout";
  if (!r.origin) return "no origin remote";
  if (!REMOTE_URL.test(r.origin)) return `origin is a local path (${r.origin})`;
  if (!r.sha) return "no commits";
  if (r.dirty) return `${r.dirty} uncommitted change(s)`;
  if (r.unpushed !== 0) return r.unpushed < 0 ? "unpushed commits unknown" : `${r.unpushed} unpushed commit(s)`;
  if (r.stashes) return `${r.stashes} stash(es)`;
  if (r.ignoredTruncated) return "too many ignored entries to check";
  const bad = r.ignored.filter((e) => !ignoredIsCache(e));
  if (bad.length) return `ignored files a clone would lose (${bad.slice(0, 3).join(", ")}${bad.length > 3 ? `, +${bad.length - 3}` : ""})`;
  return null;
}

// ---------------------------------------------------------------- dormant (cold) subtrees

export const COLD_DAYS = 14;
export const COLD_MIN_BYTES = 250 * MB;
/** Who and what is live on a host: users with a running unit/process, /srv paths units and containers run from. */
export type ActivityIndex = { users: Set<string>; paths: string[]; homes: Map<string, string>; now: number };
export function activityOf(m: HostManifest): ActivityIndex {
  const srvUsers = new Set(m.users.map((u) => u.name));
  const users = new Set<string>();
  const paths: string[] = [];
  for (const r of m.activity?.units ?? []) {
    if (r.user && srvUsers.has(r.user)) users.add(r.user);
    paths.push(...r.paths);
  }
  for (const uu of m.userUnits) if (uu.units.some((u) => RUNNING.has(u.active)) || uu.transient.length) users.add(uu.user);
  for (const u of m.activity?.procUsers ?? []) if (srvUsers.has(u)) users.add(u);
  for (const c of m.docker.containers.filter((x) => x.state === "running")) paths.push(...[c.workingDir ?? "", ...(c.binds ?? [])].filter((p) => p.startsWith("/srv/")));
  for (const l of m.listeners) if (l.user && srvUsers.has(l.user)) users.add(l.user);
  return { users, paths: [...new Set(paths)], homes: new Map(m.users.map((u) => [u.home, u.name])), now: Math.floor(Date.parse(m.capturedAt) / 1000) };
}
/**
 * Top-level /srv dirs >= COLD_MIN_BYTES that no active unit, user unit, process or container touches and where nothing was written
 * for COLD_DAYS. A user with ANY running unit/process, or any file newer than that, stays live. No mtime data (old manifest): never cold.
 */
export function coldDirs(scan: SrvScan, act: ActivityIndex): ColdInfo[] {
  const out: ColdInfo[] = [];
  for (const d of scan.dirs) {
    if (!/^\/srv\/[^/]+$/.test(d.path) || d.bytes < COLD_MIN_BYTES || !d.newest) continue;
    const user = act.homes.get(d.path);
    if (user && act.users.has(user)) continue;
    if (act.paths.some((p) => under(p, d.path) || (under(d.path, p) && p !== "/srv"))) continue;
    const idleDays = Math.floor((act.now - d.newest) / 86400);
    if (idleDays < COLD_DAYS) continue;
    out.push({ path: d.path, bytes: d.bytes, ...(d.files !== undefined ? { files: d.files } : {}), newest: d.newest, idleDays, ...(user ? { user } : {}) });
  }
  return out;
}

/**
 * Splits /srv into state | cache | steam | clean-git | toolchain | cold subtrees from the preflight scan. Rows never overlap and sum to /srv.
 * Safety: anything under a PROTECTED name (Saved/, backups/, db/, .ssh, ...) is state; inside a git repo a cache/toolchain-named folder
 * counts only when git ignores it; a folder holding a repo with unpushed work stays state; a Steam install's Saved/ is state;
 * cold is only what coldDirs found (no live unit/user/process, untouched 14 days), and its saves and caches are still carved out.
 */
export function classifySrvSubtrees(scan: SrvScan, o: { cold?: ColdInfo[] } = {}): SrvClass[] {
  const out: SrvClass[] = [];
  const bytes = new Map(scan.dirs.map((d) => [d.path, d.bytes]));
  const kids = new Map<string, string[]>();
  for (const d of scan.dirs) {
    if (d.path === "/srv") continue;
    const p = path.posix.dirname(d.path);
    kids.set(p, [...(kids.get(p) ?? []), d.path]);
  }
  const children = (p: string) => (kids.get(p) ?? []).sort((a, b) => (bytes.get(b) ?? 0) - (bytes.get(a) ?? 0));
  const repoRoot = new Map(scan.repos.map((r) => [r.path, r]));
  const steamAt = new Map(scan.steam.map((i) => [i.path, i]));
  const coldAt = new Map((o.cold ?? []).map((c) => [c.path, c]));
  const enclosingRepo = (p: string) => scan.repos.filter((r) => p !== r.path && under(p, r.path)).sort((a, b) => b.path.length - a.path.length)[0];
  const ignoredIn = (r: GitRepo, p: string) => {
    const rel = p.slice(r.path.length + 1);
    return r.ignored.map((e) => e.replace(/\/+$/, "")).some((e) => rel === e || rel.startsWith(`${e}/`));
  };
  const holdsWork = (p: string) => scan.repos.some((r) => under(r.path, p) && (r.dirty > 0 || r.unpushed !== 0 || r.stashes > 0));
  const cacheVerdict = (p: string): string | null => {
    if (!isCacheName(p) || holdsWork(p)) return null;
    const r = enclosingRepo(p);
    if (r && !ignoredIn(r, p)) return null; // tracked by git: part of the checkout, not a cache
    // node_modules outside a repo is installed software (T3 runtime, a global CLI), not a project dependency cache.
    if (!r && path.posix.basename(p) === "node_modules") return null;
    return r ? `git-ignored build output in ${r.path}` : "rebuildable cache / build output";
  };
  const toolchainVerdict = (p: string): string | null => {
    if (!isToolchainPath(p) || holdsWork(p)) return null;
    const r = enclosingRepo(p);
    if (r && !ignoredIn(r, p)) return null;
    return "re-downloadable toolchain / SDK / runtime";
  };
  const push = (c: SrvClass) => {
    if (c.bytes > 0) out.push(c);
  };
  /** Caches inside a repo; returns the bytes they hold. */
  const collectCaches = (p: string): number => {
    let n = 0;
    for (const c of children(p)) {
      if (PROTECTED.test(path.posix.basename(c))) continue;
      const why = cacheVerdict(c);
      if (why) {
        push({ path: c, bytes: bytes.get(c) ?? 0, bucket: "cache", reason: why });
        n += bytes.get(c) ?? 0;
      } else n += collectCaches(c);
    }
    return n;
  };
  const protectedUnder = (p: string): string[] => children(p).flatMap((c) => (PROTECTED.test(path.posix.basename(c)) ? [c] : protectedUnder(c)));
  /** Inside a cold subtree: saves stay state, caches stay cache; returns the bytes carved out. */
  const carve = (p: string): number => {
    let n = 0;
    for (const c of children(p)) {
      const b = bytes.get(c) ?? 0;
      if (PROTECTED.test(path.posix.basename(c))) push({ path: c, bytes: b, bucket: "state", reason: "saves / backups / databases / keys: always copied before cutover" });
      else if (cacheVerdict(c)) push({ path: c, bytes: b, bucket: "cache", reason: cacheVerdict(c)! });
      else {
        n += carve(c);
        continue;
      }
      n += b;
    }
    return n;
  };
  const visit = (p: string): number => {
    const b = bytes.get(p) ?? 0;
    if (PROTECTED.test(path.posix.basename(p))) {
      push({ path: p, bytes: b, bucket: "state", reason: "saves / backups / databases / keys: always copied" });
      return b;
    }
    const why = cacheVerdict(p);
    if (why) {
      push({ path: p, bytes: b, bucket: "cache", reason: why });
      return b;
    }
    const cold = coldAt.get(p);
    if (cold) {
      const carved = carve(p);
      push({ path: p, bytes: Math.max(0, b - carved), bucket: "cold", reason: `dormant: no unit, user unit, process or container uses it; newest file ${cold.idleDays} days old`, own: carved > 0, cold });
      return b;
    }
    const tool = toolchainVerdict(p);
    if (tool) {
      let kept = 0;
      for (const k of protectedUnder(p)) {
        push({ path: k, bytes: bytes.get(k) ?? 0, bucket: "state", reason: "saves/config inside a toolchain dir: always copied" });
        kept += bytes.get(k) ?? 0;
      }
      push({ path: p, bytes: Math.max(0, b - kept), bucket: "toolchain", reason: tool });
      return b;
    }
    const st = steamAt.get(p);
    if (st) {
      if (!scan.steamcmd.length) {
        push({ path: p, bytes: b, bucket: "state", reason: `Steam app ${st.appIds.join(",")} but no steamcmd.sh under /srv to re-download it`, steam: st });
        return b;
      }
      let kept = 0;
      for (const k of protectedUnder(p)) {
        push({ path: k, bytes: bytes.get(k) ?? 0, bucket: "state", reason: `saves/config inside Steam app ${st.appIds.join(",")}: always copied` });
        kept += bytes.get(k) ?? 0;
      }
      push({ path: p, bytes: Math.max(0, b - kept), bucket: "steam", reason: `stock Steam app ${st.appIds.join(",")} (${st.platform}): steamcmd on the dest, then only differing files copied`, steam: st });
      return b;
    }
    const repo = repoRoot.get(p);
    if (repo) {
      const blocked = repoBlockers(repo);
      const caches = collectCaches(p);
      push({ path: p, bytes: Math.max(0, b - caches), bucket: blocked ? "state" : "clean-git", reason: blocked ?? `clean and pushed to ${repo.origin}`, own: true, repo });
      return b;
    }
    let done = 0;
    const cs = children(p);
    for (const c of cs) done += visit(c);
    push({ path: p, bytes: Math.max(0, b - done), bucket: "state", reason: cs.length ? "other files" : "service / user data", own: cs.length > 0 });
    return b;
  };
  if (bytes.has("/srv")) visit("/srv");
  return out;
}

/** classifySrvSubtrees with the manifest's own activity (cold detection needs it; manifests without it never have cold rows). */
export function classifyManifest(m: HostManifest): SrvClass[] {
  if (!m.srvScan) return [];
  return classifySrvSubtrees(m.srvScan, { cold: m.activity ? coldDirs(m.srvScan, activityOf(m)) : [] });
}

/** Bytes per bucket. */
export function bucketTotals(rows: SrvClass[]): Record<SrvBucket, number> {
  const t = Object.fromEntries(BUCKETS.map((b) => [b, 0])) as Record<SrvBucket, number>;
  for (const r of rows) t[r.bucket] += r.bytes;
  return t;
}

// ---------------------------------------------------------------- small-file traps

export const TRAP_MIN_BYTES = 100 * MB;
export const TRAP_MIN_FILES = 1500;
export const TRAP_MAX_AVG = 128 * 1024;
export type Trap = { path: string; bytes: number; files: number; avgBytes: number };
/**
 * Subtrees >= 100 MB with >= 1,500 files averaging < 128 KB: streamed as one `tar | zstd -T0 -1` over SSH into an empty dest dir
 * instead of rsync's per-file walk. Shallowest wins; never /srv or a split root; never at or under a skipped path.
 */
export function smallFileTraps(scan: SrvScan, o: { skip?: string[]; roots?: string[] } = {}): Trap[] {
  const roots = new Set(["/srv", ...(o.roots ?? [])]);
  const skip = o.skip ?? [];
  const byPath = new Map(scan.dirs.map((d) => [d.path, d]));
  // What actually travels: a dir's bytes/files minus the skipped subtrees inside it (a .rustup whose toolchains/ is skipped is no trap).
  const sent = (d: DirStat) => {
    const inner = skip.filter((s) => s !== d.path && under(s, d.path));
    let bytes = d.bytes;
    let files = d.files ?? 0;
    for (const s of inner.filter((s) => !inner.some((x) => x !== s && under(s, x)))) {
      bytes -= byPath.get(s)?.bytes ?? 0;
      files -= byPath.get(s)?.files ?? 0;
    }
    return { bytes: Math.max(0, bytes), files: Math.max(0, files) };
  };
  const cand = scan.dirs
    .filter((d) => d.files !== undefined && !roots.has(d.path) && !skip.some((s) => under(d.path, s)))
    .map((d) => ({ path: d.path, ...sent(d) }))
    .filter((d) => d.bytes >= TRAP_MIN_BYTES && d.files >= TRAP_MIN_FILES && d.bytes / d.files < TRAP_MAX_AVG)
    .sort((a, b) => a.path.split("/").length - b.path.split("/").length || (a.path < b.path ? -1 : 1));
  const out: Trap[] = [];
  for (const d of cand) if (!out.some((t) => under(d.path, t.path))) out.push({ path: d.path, bytes: d.bytes, files: d.files, avgBytes: Math.round(d.bytes / d.files) });
  return out.sort((a, b) => b.bytes - a.bytes);
}

// ---------------------------------------------------------------- smart defaults

/** Sustained source -> dest rate measured on a real VPS-to-dedicated-server move (2026-12-09: 96.4 GB warm copy in 34 min). */
export const MEASURED_SYNC_BYTES_PER_SEC = (96.4 * GB) / (34 * 60);
/** Measured on a real VPS-to-dedicated-server move: bootstrap (apt, Docker, Caddy, 134 packages) ran 168 s before any /srv byte moved. */
export const MEASURED_SETUP_SEC = 168;

/** 2 s link probe: RTT source -> dest (ping), source -> dest over SSH (after the migration key), dest -> Cloudflare CDN. */
export type LinkProbe = { rttMs?: number; linkMBps?: number; cdnMBps?: number; at?: string };
/** Parallel streams from the RTT: enough in flight to fill a long pipe, never more than the disks like. */
export const streamsFor = (rttMs?: number) => (rttMs === undefined || !Number.isFinite(rttMs) ? STREAMS : Math.min(12, Math.max(4, Math.ceil(rttMs / 15))));
/** Bytes/s the copy is expected to run at: the measured SSH link, else the dest's CDN speed (its NIC), else the last real move. */
export const rateOf = (link?: LinkProbe) => (link?.linkMBps ? link.linkMBps * 1e6 : link?.cdnMBps ? link.cdnMBps * 1e6 : MEASURED_SYNC_BYTES_PER_SEC);

/** The copy-shaping flags after "auto" is decided; saved when sync runs so a resumed cutover leaves out exactly what sync left out. */
export type CopyFlags = { skipCaches: boolean; skipSteam: boolean; recloneClean: boolean; cold?: ColdMode; skipToolchains?: boolean; excludes: string[] };
export const FULL_COPY: CopyFlags = { skipCaches: false, skipSteam: false, recloneClean: false, cold: "include", skipToolchains: false, excludes: [] };
export const STEAM_AUTO_MIN = 2 * GB;
export const RECLONE_AUTO_MIN = 50 * MB;
/** Decides every "auto" flag from the scan (and the link probe when there is one). Pure. */
export function resolveCopyFlags(rows: SrvClass[], o: Pick<MigrateOptions, "skipCaches" | "skipSteam" | "recloneClean" | "cold" | "skipToolchains" | "excludes">, link?: LinkProbe): { flags: CopyFlags; notes: string[] } {
  const t = bucketTotals(rows);
  const notes: string[] = [];
  let skipSteam = o.skipSteam === true;
  if (o.skipSteam === "auto") {
    const slower = !!(link?.cdnMBps && link?.linkMBps && link.cdnMBps < link.linkMBps);
    skipSteam = t.steam >= STEAM_AUTO_MIN && !slower;
    notes.push(
      t.steam < STEAM_AUTO_MIN
        ? `steam: ${gbs(t.steam)} of stock depots (< ${gbs(STEAM_AUTO_MIN)}): copied`
        : slower
          ? `steam: copied, the dest pulls from Steam's CDN at ${link!.cdnMBps!.toFixed(0)} MB/s, slower than the ${link!.linkMBps!.toFixed(0)} MB/s link`
          : `steam: ${gbs(t.steam)} of stock depots re-downloaded with steamcmd on the dest (--no-skip-steam copies them)`,
    );
  }
  let recloneClean = o.recloneClean === true;
  if (o.recloneClean === "auto") {
    recloneClean = t["clean-git"] >= RECLONE_AUTO_MIN;
    if (t["clean-git"] > 0) notes.push(`git: ${gbs(t["clean-git"])} of clean pushed repos ${recloneClean ? "re-cloned on the dest" : "copied (< 50 MB)"}`);
  }
  if (o.skipCaches && t.cache) notes.push(`caches: ${gbs(t.cache)} left on the source (--include-caches copies them)`);
  if (t.cold) notes.push(`cold: ${gbs(t.cold)} dormant ${o.cold === "defer" ? "copied after verify, live services first (--skip-cold leaves it, --include-cold copies it first)" : o.cold === "skip" ? "left on the old box (--skip-cold)" : "copied before cutover"}`);
  if (t.toolchain) notes.push(`toolchains: ${gbs(t.toolchain)} ${o.skipToolchains ? "left on the source (--skip-toolchains)" : "copied (--skip-toolchains leaves them to re-download)"}`);
  return { flags: { skipCaches: o.skipCaches, skipSteam, recloneClean, cold: o.cold, skipToolchains: o.skipToolchains, excludes: [...o.excludes] }, notes };
}

export type SkipPlan = {
  /** Absolute /srv paths the warm copy never sends. */
  sync: string[];
  /** Absolute /srv paths the final --delete delta leaves alone (never sent, never deleted on the dest). */
  cutover: string[];
  /** rsync patterns (--exclude <glob>) for every /srv copy. */
  patterns: string[];
  /** Cache + toolchain + user-excluded paths, also left out of reclone / Steam overlays / cold copies. */
  caches: string[];
  reclone: GitRepo[];
  steam: SteamInstall[];
  steamcmd?: string;
  /** Install path -> the steamcmd.sh its owner runs (its own, so steamcmd can self-update in a folder the owner can write). */
  steamcmdFor: Record<string, string>;
  /** Dormant subtrees copied after verify (cold "defer"); empty for skip/include. */
  deferred: string[];
  deferredBytes: number;
  /** Small-file subtrees the warm copy streams with tar|zstd into an empty dest. */
  traps: Trap[];
  /** Bytes that never cross the link before cutover (caches + excludes + toolchains + Steam depots + clean-git bodies + cold). */
  savedBytes: number;
  /** Bytes the dest never stores (caches + excludes + skipped toolchains + skipped cold): what disk headroom can drop. */
  notStoredBytes: number;
  warnings: string[];
};
const RSYNC_WILD = /[*?[\\]/;
/** What each /srv copy leaves out under the given (resolved) flags. Pure. */
export function planSkips(src: HostManifest, o: CopyFlags, rows = classifyManifest(src)): SkipPlan {
  const warnings: string[] = [];
  const safe = (p: string) => {
    if (!RSYNC_WILD.test(p)) return true;
    warnings.push(`${p}: has rsync wildcard characters, copied instead of skipped`);
    return false;
  };
  const pick = (b: SrvBucket, on: boolean) => (on ? rows.filter((r) => r.bucket === b && safe(r.path)) : []);
  const caches = pick("cache", o.skipCaches);
  const tools = pick("toolchain", !!o.skipToolchains);
  const cold = pick("cold", (o.cold ?? "include") !== "include");
  const userPaths = o.excludes.filter((e) => e.startsWith("/")).map((e) => e.replace(/\/+$/, ""));
  for (const p of userPaths) if (!p.startsWith("/srv/")) warnings.push(`--exclude ${p}: only paths under /srv can be skipped (ignored)`);
  const userSrv = userPaths.filter((p) => p.startsWith("/srv/") && safe(p));
  const steamRows = pick("steam", o.skipSteam).filter((r) => r.steam);
  const repoRows = pick("clean-git", o.recloneClean).filter((r) => r.repo);
  const sum = (rs: SrvClass[]) => rs.reduce((a, r) => a + r.bytes, 0);
  const userBytes = userSrv.reduce((a, p) => a + (src.srvScan?.dirs.find((d) => d.path === p)?.bytes ?? 0), 0);
  const cachePaths = [...caches.map((r) => r.path), ...tools.map((r) => r.path), ...userSrv];
  const coldPaths = cold.map((r) => r.path);
  const sync = [...cachePaths, ...coldPaths, ...steamRows.map((r) => r.path), ...repoRows.map((r) => r.path)];
  const cmds = src.srvScan?.steamcmd ?? [];
  const steamcmd = cmds[0]?.path;
  // The install owner's own steamcmd, else one in the same /srv home, else the first found.
  const cmdFor = (i: SteamInstall) => (cmds.find((c) => c.owner === i.owner) ?? cmds.find((c) => c.path.split("/")[2] === i.path.split("/")[2]) ?? cmds[0])?.path;
  return {
    sync,
    cutover: [...cachePaths, ...coldPaths, ...repoRows.map((r) => `${r.path}/.git`)],
    patterns: o.excludes.filter((e) => !e.startsWith("/")),
    caches: cachePaths,
    reclone: repoRows.map((r) => r.repo!),
    steam: steamRows.map((r) => r.steam!),
    ...(steamcmd ? { steamcmd } : {}),
    steamcmdFor: Object.fromEntries(steamRows.map((r) => [r.steam!.path, cmdFor(r.steam!)]).filter((e): e is [string, string] => !!e[1])),
    deferred: o.cold === "defer" ? coldPaths : [],
    deferredBytes: o.cold === "defer" ? sum(cold) : 0,
    traps: src.srvScan ? smallFileTraps(src.srvScan, { skip: sync, roots: splitRoots(src) }) : [],
    savedBytes: sum(caches) + sum(tools) + userBytes + sum(steamRows) + sum(repoRows) + sum(cold),
    notStoredBytes: sum(caches) + sum(tools) + userBytes + (o.cold === "skip" ? sum(cold) : 0),
    warnings,
  };
}

export type Payload = { total: number; totals: Record<SrvBucket, number>; rows: SrvClass[]; flags: CopyFlags; notes: string[]; skip: SkipPlan; sentBytes: number; deferredBytes: number; command: string; link?: LinkProbe };
/** The preflight picture: buckets, what the (smart or given) flags send before cutover, after verify, and never. */
export function payloadOf(src: HostManifest, o: Pick<MigrateOptions, "from" | "to" | "skipCaches" | "skipSteam" | "recloneClean" | "cold" | "skipToolchains" | "excludes">, link?: LinkProbe): Payload | null {
  if (!src.srvScan) return null;
  const rows = classifyManifest(src);
  const totals = bucketTotals(rows);
  const { flags, notes } = resolveCopyFlags(rows, o, link);
  const skip = planSkips(src, flags, rows);
  const total = rows.reduce((a, r) => a + r.bytes, 0);
  return { total, totals, rows, flags, notes, skip, sentBytes: total - skip.savedBytes, deferredBytes: skip.deferredBytes, command: `compute migrate --from ${o.from} --to ${o.to}`, ...(link ? { link } : {}) };
}

const BUCKET_LABEL: Record<SrvBucket, string> = { state: "Essential state", cache: "Rebuildable caches", steam: "Steam depots", "clean-git": "Clean git repos", toolchain: "Toolchains / SDKs", cold: "Dormant (cold)" };
function bucketAction(b: SrvBucket, f: CopyFlags): string {
  if (b === "state") return "copied before cutover";
  if (b === "cache") return f.skipCaches ? "left on the source (--include-caches copies them)" : "copied";
  if (b === "steam") return f.skipSteam ? "steamcmd on the dest, then a --checksum overlay" : "copied";
  if (b === "clean-git") return f.recloneClean ? "git clone on the dest at the same commit" : "copied";
  if (b === "toolchain") return f.skipToolchains ? "left on the source (--skip-toolchains)" : "copied, tar|zstd where small files (--skip-toolchains leaves them)";
  return f.cold === "defer" ? "copied after verify: live services move first" : f.cold === "skip" ? "left on the old box (--skip-cold)" : "copied before cutover (--include-cold)";
}
const fmtSec = (s: number) => (s < 90 ? `${Math.round(s)} s` : s < 5400 ? `${(s / 60).toFixed(1)} min` : `${(s / 3600).toFixed(1)} h`);
const rateText = (link?: LinkProbe) => (link?.linkMBps ? `${link.linkMBps.toFixed(0)} MB/s measured src->dest` : link?.cdnMBps ? `${link.cdnMBps.toFixed(0)} MB/s (dest CDN probe)` : `${(MEASURED_SYNC_BYTES_PER_SEC / 1e6).toFixed(0)} MB/s (last real move)`);

/** Projected wall time: smart (bootstrap-fast, then setup || copy) vs the old serial full copy vs the physics floor for what is sent. */
export function projectTimes(p: Payload): { smartSec: number; fullSec: number; floorSec: number; afterSec: number; rate: number } {
  const rate = rateOf(p.link);
  const copy = p.sentBytes / rate;
  return { smartSec: 3 + Math.max(MEASURED_SETUP_SEC, copy), fullSec: MEASURED_SETUP_SEC + p.total / rate, floorSec: copy, afterSec: p.deferredBytes / rate, rate };
}

/** The Preflight Payload Breakdown: 6 buckets, what happens to each, small-file traps, projected time vs floor. */
export function formatPayload(p: Payload): string {
  const L: string[] = [`Preflight payload breakdown: /srv ${gbs(p.total)} -> ${BUCKETS.map((b) => `${BUCKET_LABEL[b]}: ${gbs(p.totals[b])}`).join(" | ")}`];
  for (const b of BUCKETS) {
    const rows = p.rows.filter((r) => r.bucket === b).sort((x, y) => y.bytes - x.bytes);
    if (!rows.length) continue;
    L.push(`  ${BUCKET_LABEL[b].padEnd(19)} ${gbs(p.totals[b]).padStart(8)}  ${((p.totals[b] / Math.max(1, p.total)) * 100).toFixed(0).padStart(3)}%  ${bucketAction(b, p.flags)}`);
    const top = rows.filter((r) => r.bytes >= GB / 10).slice(0, 5);
    for (const r of top) L.push(`      ${gbs(r.bytes).padStart(8)}  ${r.path}${r.own ? " (rest)" : ""}  ${r.reason}`);
    if (rows.length > top.length) L.push(`      + ${rows.length - top.length} smaller (${gbs(rows.slice(top.length).reduce((a, r) => a + r.bytes, 0))})`);
  }
  const traps = p.skip.traps;
  if (traps.length) {
    L.push(`Small-file traps (${traps.length}, ${traps.reduce((a, t) => a + t.files, 0).toLocaleString("en-US")} files, ${gbs(traps.reduce((a, t) => a + t.bytes, 0))}): tar | zstd -T0 -1 into the empty dest dir, rsync if it already has files`);
    for (const t of traps.slice(0, 6)) L.push(`      ${gbs(t.bytes).padStart(8)}  ${t.path}  ${t.files.toLocaleString("en-US")} files, avg ${(t.avgBytes / 1024).toFixed(0)} KB`);
    if (traps.length > 6) L.push(`      + ${traps.length - 6} more`);
  }
  const t = projectTimes(p);
  L.push(`Smart move: sends ${gbs(p.sentBytes)} of ${gbs(p.total)} before cutover${p.deferredBytes ? ` (+ ${gbs(p.deferredBytes)} dormant after verify)` : ""}; ~${fmtSec(t.smartSec)} to cutover at ${rateText(p.link)} (floor ${fmtSec(t.floorSec)}; the old serial full copy: ~${fmtSec(t.fullSec)})`);
  L.push(`Command: ${p.command}${p.flags.cold === "include" && p.flags.skipCaches === false && !p.flags.skipSteam && !p.flags.recloneClean ? " --full" : ""}`);
  return L.join("\n");
}

/** Concrete things to do (or that the smart defaults already do), biggest first. */
export function advisorFindings(p: Payload): string[] {
  const out: { bytes: number; text: string }[] = [];
  const rate = rateOf(p.link);
  const sec = (b: number) => fmtSec(b / rate);
  const cacheRows = p.rows.filter((r) => r.bucket === "cache").sort((a, b) => b.bytes - a.bytes);
  if (p.totals.cache >= GB) out.push({ bytes: p.totals.cache, text: `${gbs(p.totals.cache)} of rebuildable caches (${cacheRows.slice(0, 3).map((r) => r.path).join(", ")}${cacheRows.length > 3 ? `, +${cacheRows.length - 3}` : ""}): ${p.flags.skipCaches ? "left behind by default" : "--include-caches is copying them"}; \`compute disk --apply\` reclaims them on the host too` });
  for (const c of p.rows.filter((r) => r.bucket === "cold")) out.push({ bytes: c.bytes, text: `${c.path}: ${gbs(c.bytes)} dormant (${c.cold?.idleDays ?? "?"} days, no service): ${p.flags.cold === "defer" ? "copied after verify so it never delays cutover" : p.flags.cold === "skip" ? "left on the old box" : "copied before cutover (--include-cold)"}; archive or delete it on the host if nobody needs it` });
  if (p.totals.steam >= STEAM_AUTO_MIN) out.push({ bytes: p.totals.steam, text: `${gbs(p.totals.steam)} of stock Steam depots: ${p.flags.skipSteam ? `steamcmd re-downloads them on the dest (saves ~${sec(p.totals.steam)} of link time)` : "copied over the link"}${p.link?.cdnMBps ? `; dest CDN ${p.link.cdnMBps.toFixed(0)} MB/s` : ""}` });
  if (p.totals.toolchain >= GB) out.push({ bytes: p.totals.toolchain, text: `${gbs(p.totals.toolchain)} of re-downloadable toolchains/SDKs: ${p.flags.skipToolchains ? "left on the source (--skip-toolchains)" : `--skip-toolchains would save ~${sec(p.totals.toolchain)} (re-fetch with rustup / mmt / wineboot on the dest)`}` });
  const traps = p.skip.traps;
  if (traps.length) out.push({ bytes: traps.reduce((a, t) => a + t.bytes, 0), text: `${traps.length} small-file trap(s), ${traps.reduce((a, t) => a + t.files, 0).toLocaleString("en-US")} files: streamed as tar|zstd instead of rsync's per-file walk (biggest: ${traps[0].path})` });
  if (p.totals["clean-git"] >= RECLONE_AUTO_MIN) out.push({ bytes: p.totals["clean-git"], text: `${gbs(p.totals["clean-git"])} of clean pushed repos: ${p.flags.recloneClean ? "re-cloned from their origin" : "copied"}` });
  const stateRows = p.rows.filter((r) => r.bucket === "state").sort((a, b) => b.bytes - a.bytes);
  if (stateRows[0]?.bytes >= 2 * GB) out.push({ bytes: 0, text: `biggest essential state: ${stateRows.slice(0, 3).map((r) => `${r.path} ${gbs(r.bytes)}`).join(", ")} (always copied)` });
  return out.sort((a, b) => b.bytes - a.bytes).map((x) => x.text);
}

// ---------------------------------------------------------------- pure checks & planning helpers

export type Headroom = { ok: boolean; needBytes: number; availBytes: number; message: string };
/** Dest must hold source /srv + Docker volumes + 15 GB, minus what an earlier (resumed) sync already put there. */
export function checkDiskHeadroom(src: HostManifest, dest: HostManifest, margin = MARGIN_BYTES, skippedBytes = 0): Headroom {
  const want = Math.max(0, src.srv.bytes + src.docker.volumeBytes + src.adminHomeBytes - skippedBytes);
  // A resumed run counts what an earlier sync already put on the dest; the same machine (a dry-run rehearsal) counts nothing.
  const sameHost = !!dest.host.ip && dest.host.ip === src.host.ip;
  const already = sameHost ? 0 : Math.min(want, dest.srv.bytes + dest.docker.volumeBytes);
  const needBytes = Math.max(0, want - already) + margin;
  const availBytes = dest.host.disk.avail;
  const gb = (b: number) => `${(b / GB).toFixed(1)} GB`;
  const ok = availBytes >= needBytes;
  return { ok, needBytes, availBytes, message: `${ok ? "fits" : "TOO SMALL"}: dest has ${gb(availBytes)} free, needs ${gb(needBytes)} (source /srv ${gb(src.srv.bytes)} + volumes ${gb(src.docker.volumeBytes)} + admin home ${gb(src.adminHomeBytes)} + ${gb(margin)} margin${skippedBytes ? `, ${gb(skippedBytes)} skipped` : ""}${already ? `, ${gb(already)} already there` : ""})` };
}

/** UID/GID clashes that would make `rsync --numeric-ids` hand files to the wrong account on the dest. Empty = safe. */
export function checkIdCollisions(src: HostManifest, dest: HostManifest): string[] {
  const errs: string[] = [];
  for (const u of src.users) {
    const byName = dest.accounts.users.find((d) => d.name === u.name);
    const byUid = dest.accounts.users.find((d) => d.uid === u.uid);
    if (byName && byName.uid !== u.uid) errs.push(`user ${u.name} is uid ${byName.uid} on the dest, ${u.uid} on the source`);
    if (byUid && byUid.name !== u.name) errs.push(`uid ${u.uid} (${u.name} on the source) is taken by ${byUid.name} on the dest`);
    const gByName = dest.accounts.groups.find((g) => g.name === u.group);
    const gByGid = dest.accounts.groups.find((g) => g.gid === u.gid);
    if (gByName && gByName.gid !== u.gid) errs.push(`group ${u.group} is gid ${gByName.gid} on the dest, ${u.gid} on the source`);
    if (gByGid && gByGid.name !== u.group) errs.push(`gid ${u.gid} (${u.group} on the source) is taken by group ${gByGid.name} on the dest`);
  }
  return errs;
}

/** Replaces the old IPv4 (dotted, and dashed as in 77-216-152-253.sslip.io) with the new one; never touches a longer number. */
export function rewriteIpInText(text: string, fromIp: string, toIp: string): { text: string; count: number } {
  // A NUL means a database or other binary: a longer or shorter address would break it.
  if (!fromIp || !toIp || fromIp === toIp || text.includes("\0")) return { text, count: 0 };
  let count = 0;
  const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const dotted = new RegExp(`(?<![\\d.])${esc(fromIp)}(?!\\d|\\.\\d)`, "g");
  const dashed = new RegExp(`(?<![\\d-])${esc(fromIp.replace(/\./g, "-"))}(?![\\d]|-\\d)`, "g");
  const out = text
    .replace(dotted, () => (count++, toIp))
    .replace(dashed, () => (count++, toIp.replace(/\./g, "-")));
  return { text: out, count };
}

/** The ssh alias the old server keeps after cutover: `<from>-old` (as hosts.ts records it), "old-server" when --from is not an alias. */
export function oldServerAlias(from: string): string {
  return /^[A-Za-z0-9_-]+$/.test(from) && !/^\d+(?:-\d+){3}$/.test(from) ? `${from}-old` : "old-server";
}

/**
 * ~/.ssh/config: every `HostName <fromIp>` -> `<toIp>` (outside the alias block), and a `Host <alias>` block pointing at the old IP
 * appended once, with the User/IdentityFile of the first block that used it. Idempotent: a second run changes nothing.
 */
export function updateSshConfig(text: string, fromIp: string, toIp: string, o: { alias?: string; user?: string; date?: string } = {}): { text: string; changed: number; aliasAdded: boolean } {
  const alias = o.alias ?? "old-server";
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const src = text.split(/\r?\n/);
  let host = "";
  let changed = 0;
  let identity = "";
  let user = o.user ?? "";
  const hasAlias = src.some((l) => new RegExp(`^\\s*Host\\s+(.*\\s)?${alias.replace(/[-.]/g, "\\$&")}(\\s|$)`, "i").test(l));
  // Pre-scan for the IdentityFile/User of the host block(s) that use the old IP (they may be split across blocks).
  const blockOf: string[] = [];
  for (const l of src) {
    const h = /^\s*Host\s+(.+)$/i.exec(l);
    if (h) host = h[1].trim();
    blockOf.push(host);
  }
  const oldHosts = new Set(src.map((l, i) => (new RegExp(`^\\s*HostName\\s+${fromIp.replace(/\./g, "\\.")}\\s*$`, "i").test(l) ? blockOf[i] : "")).filter(Boolean));
  const oldNames = new Set([...oldHosts].flatMap((h) => h.split(/\s+/)));
  src.forEach((l, i) => {
    const names = blockOf[i].split(/\s+/);
    if (!names.some((n) => oldNames.has(n))) return;
    const idm = /^\s*IdentityFile\s+(.+)$/i.exec(l);
    if (idm && !identity) identity = idm[1].trim();
    const um = /^\s*User\s+(\S+)/i.exec(l);
    if (um && !user && names.includes("vps")) user = um[1];
  });
  const out = src.map((l, i) => {
    if (blockOf[i].split(/\s+/).includes(alias)) return l;
    const m = new RegExp(`^(\\s*HostName\\s+)${fromIp.replace(/\./g, "\\.")}(\\s*)$`, "i").exec(l);
    if (!m) return l;
    changed++;
    return `${m[1]}${toIp}${m[2]}`;
  });
  let aliasAdded = false;
  if (!hasAlias && (changed > 0 || oldHosts.size > 0)) {
    while (out.length && out[out.length - 1] === "") out.pop();
    out.push(
      "",
      `# The old server (compute migrate${o.date ? ` ${o.date}` : ""}): one command away until it is cancelled.`,
      `Host ${alias}`,
      `    HostName ${fromIp}`,
      ...(user ? [`    User ${user}`] : []),
      ...(identity ? [`    IdentityFile ${identity}`, "    IdentitiesOnly yes"] : []),
      "",
    );
    aliasAdded = true;
  }
  return { text: out.join(eol), changed, aliasAdded };
}

export type DnsRecord = { id: string; type: string; name: string; content: string; proxied?: boolean; ttl?: number; comment?: string | null };
export type DnsUpdate = { id: string; name: string; type: string; before: string; after: string; proxied?: boolean; ttl?: number };
/** Only A records whose content is exactly the old IP; proxied flag and TTL are kept as they are. */
export function planDnsUpdates(records: DnsRecord[], fromIp: string, toIp: string): DnsUpdate[] {
  return records
    .filter((r) => r.type === "A" && r.content.trim() === fromIp && fromIp !== toIp)
    .map((r) => ({ id: r.id, name: r.name, type: r.type, before: r.content, after: toIp, ...(r.proxied !== undefined ? { proxied: r.proxied } : {}), ...(r.ttl !== undefined ? { ttl: r.ttl } : {}) }));
}

/** Two-label public suffixes where the zone is the last three labels (example.co.uk). */
const SUFFIX2 = /^(co|com|org|net|ac|gov|edu)\.(uk|au|nz|jp|br|za|in|kr|mx)$/;
/** Hostnames that encode an IP (sslip.io, nip.io): never a zone of ours. */
const IP_DNS = /(^|\.)(sslip\.io|nip\.io|traefik\.me|localhost)$/;
/**
 * Caddyfile site lines (`a.example.com, b.example.com {`) -> the zones they live in, most-named first. IPs, ports-only sites,
 * snippets, localhost and sslip.io-style names are ignored.
 */
export function dnsZonesFromSites(sites: string[]): string[] {
  const count = new Map<string, number>();
  for (const line of sites) {
    for (let a of line.replace(/\{\s*$/, "").split(/[\s,]+/)) {
      a = a.trim().toLowerCase().replace(/^[a-z]+:\/\//, "").replace(/\/.*$/, "").replace(/:\d+$/, "").replace(/^\*\./, "").replace(/\.$/, "");
      if (!a || a.startsWith("(") || !/^[a-z0-9.-]+\.[a-z]{2,}$/.test(a) || IP_DNS.test(a)) continue;
      const parts = a.split(".");
      const zone = parts.slice(SUFFIX2.test(parts.slice(-2).join(".")) ? -3 : -2).join(".");
      count.set(zone, (count.get(zone) ?? 0) + 1);
    }
  }
  return [...count].sort((x, y) => y[1] - x[1] || (x[0] < y[0] ? -1 : 1)).map(([z]) => z);
}

/** HostName of an ~/.ssh/config alias (first matching Host block that sets one; wildcards ignored), or null. */
export function sshAliasHostName(config: string, alias: string): string | null {
  let inBlock = false;
  for (const raw of config.split(/\r?\n/)) {
    const l = raw.trim();
    const h = /^Host\s+(.+)$/i.exec(l);
    if (h) {
      inBlock = h[1].split(/\s+/).includes(alias);
      continue;
    }
    if (/^Match\s/i.test(l)) inBlock = false;
    const hn = /^HostName\s+(\S+)/i.exec(l);
    if (inBlock && hn) return hn[1];
  }
  return null;
}

/** Windows `ping -n` or Linux `ping -c` output -> average RTT in ms (null if no reply). */
export function parsePingAvg(out: string): number | null {
  const win = /Average\s*=\s*(\d+)\s*ms/i.exec(out);
  if (win) return Number(win[1]);
  const lin = /=\s*[\d.]+\/([\d.]+)\/[\d.]+/.exec(out);
  return lin ? Number(lin[1]) : null;
}

/** apt packages to install on the dest: everything installed by hand on the source except kernel, bootloader and cloud-image parts. */
export const BASE_PACKAGES = ["rsync", "zstd", "acl", "jq", "curl", "git", "ufw", "fuse-overlayfs", "ca-certificates", "gnupg"];
const SKIP_PACKAGE = /^(linux-|grub|shim|cloud-|open-vm-tools|qemu-guest-agent|ubuntu-(server|minimal|standard|cloud|advantage)|.*-firmware$|.*microcode|efibootmgr|mdadm|lvm2|snapd|base-files|init$|login$|bash$|dash$|util-linux$|bsdutils$|hostname$|ncurses-|grep$|gzip$|diffutils$|findutils$)/;
export function packagesToInstall(manual: string[]): string[] {
  return [...new Set([...BASE_PACKAGES, ...manual.filter((p) => !SKIP_PACKAGE.test(p))])];
}

// ---------------------------------------------------------------- actions

export type Where = "from" | "to" | "local";
export type Ctx = {
  opts: MigrateOptions;
  src: HostManifest;
  dest: HostManifest;
  fromIp: string;
  toIp: string;
  toUser: string;
  /** Units seen running on the source (manifest + whatever cutover stopped before), the set to start on the dest. */
  startSet: StartSet;
  ownerPubKey?: string;
  /** Resolved copy flags (smart defaults decided, or the ones sync ran with on a resume). */
  flags: CopyFlags;
  /** Parallel /srv streams (from the measured RTT; STREAMS until measured). */
  streams: number;
  link?: LinkProbe;
};
export type StartSet = { system: string[]; user: { user: string; unit: string }[]; containers: string[] };
export type Action = {
  stage: Stage;
  where: Where;
  title: string;
  mutating: boolean;
  script?: string;
  /** Exit codes that count as success (rsync 24 = files vanished during a warm copy). */
  ok?: number[];
  /** Name to store this action's trimmed stdout under, for `{{name}}` in later scripts. */
  capture?: string;
  /** Local work (routing, ping); never run in dry-run when mutating. */
  run?: (rt: Runtime) => Promise<void>;
  /** Files on the dest to pass through rewriteIpInText. */
  rewrite?: string[];
  /** Reads the action's output (the link probe's timings). */
  onOut?: (rt: Runtime, out: string) => void;
};

/** What was running on the source when the manifest was taken: the set the dest must run after cutover. */
export function startSetOf(m: HostManifest): StartSet {
  const live = (u: UnitState) => u.active === "active" || u.active === "activating" || u.active === "reloading";
  return {
    system: m.systemUnits.units.filter(live).map((u) => u.name),
    user: m.userUnits.flatMap((uu) => uu.units.filter(live).map((u) => ({ user: uu.user, unit: u.name }))),
    containers: m.docker.containers.filter((c) => c.state === "running").map((c) => c.name),
  };
}
export function mergeStartSets(a: StartSet, b?: Partial<StartSet>): StartSet {
  const uniq = <T>(xs: T[], key: (x: T) => string) => [...new Map(xs.map((x) => [key(x), x])).values()];
  return {
    system: uniq([...a.system, ...(b?.system ?? [])], (x) => x),
    user: uniq([...a.user, ...(b?.user ?? [])], (x) => `${x.user}/${x.unit}`),
    containers: uniq([...a.containers, ...(b?.containers ?? [])], (x) => x),
  };
}

/** Stop order on the source: timers first, then template instances (game maps save on SIGINT), then the other services. */
export function stopOrder(units: string[]): string[] {
  const rank = (u: string) => (u.endsWith(".timer") ? 0 : /@[^.]+\./.test(u) ? 1 : /panel|web|site/.test(u) ? 2 : 3);
  return [...units].sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
}
/** stopOrder grouped into tiers that stop together (timers | instances | panel/web | the rest). */
export function stopTiers(units: string[]): string[][] {
  const rank = (u: string) => (u.endsWith(".timer") ? 0 : /@[^.]+\./.test(u) ? 1 : /panel|web|site/.test(u) ? 2 : 3);
  const tiers: string[][] = [[], [], [], []];
  for (const u of stopOrder(units)) tiers[rank(u)].push(u);
  return tiers.filter((t) => t.length);
}
/** Start order on the dest: plain services, then instances, then timers (the reverse of stopping). */
export const startOrder = (units: string[]) => stopOrder(units).reverse();

const PACKAGE_UNITS: Record<string, string> = { "/etc/caddy": "caddy.service", "/var/lib/caddy": "caddy.service" };

const MSSH_DEF = (ctx: Ctx) => `MKEY=/root/.ssh/compute-migrate
MSSH="ssh -i $MKEY -c aes128-gcm@openssh.com -o Compression=no -o IdentitiesOnly=yes -o BatchMode=yes -o StrictHostKeyChecking=accept-new -o UserKnownHostsFile=/root/.ssh/compute-migrate.known_hosts -o ServerAliveInterval=15 -o ServerAliveCountMax=4"
DEST=${shq(`${ctx.toUser}@${ctx.toIp}`)}
rs(){ local rc=0; rsync -aHAX --info=progress2 --rsync-path='sudo -n rsync' -e "$MSSH" "$@" </dev/null || rc=$?; [ "$rc" -eq 0 ] || [ "$rc" -eq 24 ] || return "$rc"; }
rs_quiet(){ local rc=0; rsync -aHAX --rsync-path='sudo -n rsync' -e "$MSSH" "$@" </dev/null || rc=$?; [ "$rc" -eq 0 ] || [ "$rc" -eq 24 ] || return "$rc"; }
`;

/** Parallel rsync streams for /srv (a real VPS-to-dedicated-server move: one stream for 677k files took 4.5 min just to scan). */
export const STREAMS = 6;
/** Top-level /srv dirs at least this big fan out their own children across the streams too. */
export const SPLIT_BYTES = 10 * GB;
/** /srv plus every top-level /srv dir >= SPLIT_BYTES. */
export function splitRoots(src: HostManifest): string[] {
  return ["/srv", ...src.srv.entries.filter((e) => e.bytes >= SPLIT_BYTES && /^\/srv\/[^/]+$/.test(e.path)).map((e) => e.path).sort()];
}
/** `$SKIP`: a temp file listing absolute paths to leave out; `ex <root>` prints rsync --exclude args for those under <root>. */
export function skipList(paths: string[]): string {
  return `SKIP=$(mktemp)
${paths.length ? `cat > "$SKIP" <<'CMSKIP'\n${paths.join("\n")}\nCMSKIP` : `: > "$SKIP"`}
ex(){ while IFS= read -r x; do case "$x" in "$1"/*) printf -- '--exclude=/%s\\n' "\${x#"$1"/}";; esac; done < "$SKIP"; }
`;
}
const patternArgs = (patterns: string[]) => ["*.sock", ...patterns].map((p) => `--exclude=${shq(p)}`).join(" ");

/**
 * /srv over ctx.streams parallel streams: each split root's own entries (files, links, subdir shells; --delete of stray entries)
 * in one non-recursive pass, then every subdirectory as its own stream, biggest first. `del` = final delta. `units` copies just
 * those paths (the deferred cold phase). Skipped paths are never sent and, being excluded, never deleted on the dest.
 * Warm copies only: each small-file trap is its own stream, sent as `tar | zstd -T0 -1 | ssh 'zstd -d | tar -x'` when its dest dir
 * is absent or empty and both ends have zstd, else rsync (the parent's rsync leaves the trap out either way). `$DROOT` (empty)
 * prefixes every dest path so the tests can land a real copy in a temp dir.
 */
export function srvCopyScript(ctx: Ctx, o: { del: boolean; skip: string[]; patterns: string[]; traps?: string[]; units?: string[] }): string {
  const roots = o.units ? [] : splitRoots(ctx.src);
  const del = o.del ? " --delete" : "";
  const pats = patternArgs(o.patterns);
  const traps = o.del ? [] : (o.traps ?? []);
  const n = ctx.streams;
  const isChild = (p: string) => roots.includes(path.posix.dirname(p)) && !roots.includes(p);
  const prio = o.units ?? (ctx.src.srvScan?.dirs ?? ctx.src.srv.entries).filter((d) => isChild(d.path)).sort((a, b) => b.bytes - a.bytes).map((d) => d.path);
  const file = (v: string, tag: string, xs: string[]) => `${v}=$(mktemp)\n${xs.length ? `cat > "$${v}" <<'${tag}'\n${xs.join("\n")}\n${tag}` : `: > "$${v}"`}\n`;
  return `${MSSH_DEF(ctx)}# ${n} parallel streams over ${o.units ? o.units.join(", ") : roots.join(", ")}${o.skip.length ? `; ${o.skip.length} path(s) skipped` : ""}${traps.length ? `; ${traps.length} small-file trap(s) as tar|zstd` : ""}
DROOT=\${DROOT:-}
${skipList(o.skip)}${file("TRAPS", "CMTRAP", traps)}ROOTS=$(mktemp); LIST=$(mktemp); PRIO=$(mktemp); TODO=$(mktemp); trap 'rm -f "$SKIP" "$TRAPS" "$ROOTS" "$LIST" "$PRIO" "$TODO"' EXIT
${roots.length ? `printf '%s\\n' ${roots.map(shq).join(" ")} > "$ROOTS"` : ""}
${prio.length ? `cat > "$PRIO" <<'CMPRIO'\n${prio.join("\n")}\nCMPRIO` : ""}
while IFS= read -r R; do
  [ -d "$R" ] && [ ! -L "$R" ] || continue
  if grep -qxF -- "$R" "$SKIP"; then echo "  skipped $R"; continue; fi
  mapfile -t EX < <(ex "$R")
  rc=0; rsync -lptgoD -HAX -d --numeric-ids${del} ${pats} "\${EX[@]}" --rsync-path='sudo -n rsync' -e "$MSSH" "$R/" "$DEST:$DROOT$R/" </dev/null || rc=$?
  [ "$rc" -eq 0 ] || [ "$rc" -eq 24 ] || exit "$rc"
  find "$R" -mindepth 1 -maxdepth 1 -type d -print >> "$LIST"
done < "$ROOTS"
${o.units ? `cat "$PRIO" >> "$LIST"\n` : ""}cat "$TRAPS" >> "$LIST"
{ grep -xF -f "$LIST" "$PRIO" || true; grep -vxF -f "$PRIO" "$LIST" || true; } | grep -vxF -f "$ROOTS" | awk '!seen[$0]++' > "$TODO" || true
ZOK=0
if [ -s "$TRAPS" ] && command -v zstd >/dev/null 2>&1 && command -v tar >/dev/null 2>&1 && $MSSH -n "$DEST" 'command -v zstd >/dev/null && command -v tar >/dev/null' </dev/null; then ZOK=1; fi
[ -s "$TRAPS" ] && [ "$ZOK" = 0 ] && echo "  no zstd on both ends: small-file traps go over rsync"
tx(){ while IFS= read -r x; do case "$x" in "$1"/*) printf -- '--exclude=/%s\\n' "\${x#"$1"/}";; esac; done < "$TRAPS"; }
tex(){ cat "$SKIP" "$TRAPS" | while IFS= read -r x; do case "$x" in "$1"/*) printf -- '--exclude=%s/%s\\n' "$2" "\${x#"$1"/}";; esac; done; }
stream_one(){
  p=$1; par=$(dirname "$p"); base=$(basename "$p")
  if ! $MSSH -n "$DEST" "sudo -n sh -c 'test ! -e \\"\\$0\\" || test -z \\"\\$(ls -A \\"\\$0\\")\\"' $(printf %q "$DROOT$p")" </dev/null; then echo "  $p: dest already has files, rsync instead"; return 1; fi
  mapfile -t TX < <(tex "$p" "$base")
  tar -C "$par" --numeric-owner --acls --xattrs '--xattrs-include=*' -cf - --no-anchored ${pats} --anchored "\${TX[@]}" -- "$base" | zstd -q -T0 -1 | $MSSH "$DEST" "sudo -n sh -c 'mkdir -p \\"\\$0\\" && zstd -q -d | tar -C \\"\\$0\\" --numeric-owner --acls --xattrs --xattrs-include=\\"*\\" -xpf -' $(printf %q "$DROOT$par")"
  st=("\${PIPESTATUS[@]}")
  # tar 1 = a file changed while it was read (live warm copy; the cutover delta fixes it).
  if [ "\${st[0]}" -le 1 ] && [ "\${st[1]}" -eq 0 ] && [ "\${st[2]}" -eq 0 ]; then echo "  streamed $p (tar|zstd)"; return 0; fi
  echo "  $p: tar|zstd stream failed (\${st[*]}), rsync instead" >&2; return 1
}
run_one(){
  p=$1; rc=0
  if grep -qxF -- "$p" "$SKIP"; then echo "  skipped $p"; return 0; fi
  if [ "$ZOK" = 1 ] && grep -qxF -- "$p" "$TRAPS" && stream_one "$p"; then return 0; fi
  mapfile -t EX < <(ex "$p"; tx "$p")
  # mkdir -p first: a trap's parent may still be in flight in another stream (its rsync fixes the parent's owner and mode).
  rsync -aHAX --numeric-ids${del} ${pats} "\${EX[@]}" --rsync-path="sudo -n mkdir -p $(printf %q "$DROOT$p") && sudo -n rsync" -e "$MSSH" "$p/" "$DEST:$DROOT$p/" </dev/null || rc=$?
  [ "$rc" -eq 0 ] || [ "$rc" -eq 24 ] || { echo "  rsync $p failed (exit $rc)" >&2; return "$rc"; }
  echo "  synced $p"
}
export MSSH DEST SKIP TRAPS ZOK DROOT
export -f run_one stream_one ex tx tex
echo "$(wc -l < "$TODO") subtrees over ${n} streams"
tr '\\n' '\\0' < "$TODO" | xargs -0 -r -P ${n} -n 1 bash -c 'run_one "$1"' _`;
}

/**
 * Clean, pushed repos: re-checked on the source, then cloned (or fetched) on the dest as their owner at the source's exact
 * commit. Sync then overlays the worktree (--checksum, no .git) so ignored caches and mtimes match; cutover only moves the
 * dest's .git to the source's current commit. Anything dirty, unpushed, or a failed clone falls back to plain rsync.
 */
function recloneScript(ctx: Ctx, plan: SkipPlan, final: boolean): string {
  const pats = patternArgs(plan.patterns);
  return `${MSSH_DEF(ctx)}${skipList(plan.caches)}trap 'rm -f "$SKIP"' EXIT
gg(){ git -c safe.directory='*' -C "$R" "$@" </dev/null; }
reclone_one(){
  R=$1; O=$2; ok=1
  [ -z "$(GIT_OPTIONAL_LOCKS=0 gg status --porcelain)" ] || ok=0
  [ "$(gg rev-list --count HEAD --branches --not --remotes 2>/dev/null || echo -1)" = 0 ] || ok=0
  [ -z "$(gg stash list)" ] || ok=0
  ORIGIN=$(gg remote get-url origin 2>/dev/null || true); SHA=$(gg rev-parse HEAD); BR=$(gg symbolic-ref --short -q HEAD || true)
  mapfile -t EX < <(ex "$R")
  if [ "$ok" = 1 ] && $MSSH "$DEST" "sudo -n -u $(printf %q "$O") -H bash -s -- $(printf %q "$R") $(printf %q "$ORIGIN") $(printf %q "$SHA") $(printf %q "$BR")" <<'CMCLONE'
set -e
R=$1; ORIGIN=$2; SHA=$3; BR=$4
export GIT_TERMINAL_PROMPT=0
if [ -d "$R/.git" ]; then git -C "$R" fetch -q origin </dev/null
elif [ -e "$R" ] && [ -n "$(ls -A "$R")" ]; then echo "$R is on the dest but not a git checkout" >&2; exit 3
else git clone -q --no-checkout "$ORIGIN" "$R" </dev/null; fi
git -C "$R" cat-file -e "$SHA^{commit}"
if [ -n "$BR" ]; then git -C "$R" checkout -q -f -B "$BR" "$SHA" </dev/null; git -C "$R" branch -q -u "origin/$BR" </dev/null 2>/dev/null || true
else git -C "$R" checkout -q -f --detach "$SHA" </dev/null; fi
git -C "$R" submodule -q update --init --recursive </dev/null
CMCLONE
  then
    ${final ? `echo "  $R: dest .git moved to $SHA (not copied)"` : `rs --numeric-ids --checksum --exclude=/.git ${pats} "\${EX[@]}" "$R/" "$DEST:$R/"
    echo "  $R: cloned on the dest at $SHA, worktree overlaid"`}
  else
    echo "  $R: dirty, unpushed or the clone failed: rsync instead"
    ${final ? `rs --numeric-ids --delete "$R/.git/" "$DEST:$R/.git/"` : `rs --numeric-ids ${pats} "\${EX[@]}" "$R/" "$DEST:$R/"`}
  fi
}
${plan.reclone.map((r) => `reclone_one ${shq(r.path)} ${shq(r.owner)}`).join("\n")}`;
}

/** Steam depots straight from Steam on the dest (as the install's owner), before the source overlays what differs. */
function steamcmdScript(plan: SkipPlan): string {
  return plan.steam
    .map((i) => [i, plan.steamcmdFor[i.path] ?? plan.steamcmd ?? ""] as const)
    .map(
      ([i, cmd]) => `if [ -x ${shq(cmd)} ]; then
  install -d -o ${shq(i.owner)} -g "$(id -gn ${shq(i.owner)})" ${shq(i.path)}
  rc=0; sudo -n -u ${shq(i.owner)} -H ${shq(cmd)} +@sSteamCmdForcePlatformType ${i.platform} +force_install_dir ${shq(i.path)} +login anonymous ${i.appIds.map((id) => `+app_update ${id} validate`).join(" ")} +quit </dev/null || rc=$?
  [ "$rc" -eq 0 ] && echo "steam app ${i.appIds.join(",")} downloaded into ${i.path}" || echo "steamcmd exit $rc: the overlay copies the whole of ${i.path} instead"
else echo "no steamcmd at ${cmd} on the dest: the overlay copies the whole of ${i.path}"; fi`,
    )
    .join("\n");
}
function steamOverlayScript(ctx: Ctx, plan: SkipPlan): string {
  return `${MSSH_DEF(ctx)}${skipList(plan.caches)}trap 'rm -f "$SKIP"' EXIT
${plan.steam
  .map((i) => `mapfile -t EX < <(ex ${shq(i.path)})
rs --numeric-ids --checksum ${patternArgs(plan.patterns)} "\${EX[@]}" ${shq(`${i.path}/`)} "$DEST:${i.path}/"`)
  .join("\n")}`;
}
const gbs = (b: number) => `${(b / GB).toFixed(1)} GB`;

function keyActions(ctx: Ctx, stage: Stage): Action[] {
  return [
    {
      stage,
      where: "from",
      title: "migration key on the source (root, ed25519, made once)",
      mutating: true,
      capture: "migratePub",
      script: `install -d -m 700 /root/.ssh
[ -f /root/.ssh/compute-migrate ] || ssh-keygen -q -t ed25519 -N '' -C "compute-migrate@$(hostname)" -f /root/.ssh/compute-migrate
cat /root/.ssh/compute-migrate.pub`,
    },
    {
      stage,
      where: "to",
      title: `allow the migration key on the dest (${ctx.toUser}, only from ${ctx.fromIp})`,
      mutating: true,
      script: `H=$(getent passwd ${shq(ctx.toUser)} | cut -d: -f6)
install -d -m 700 -o ${shq(ctx.toUser)} "$H/.ssh"
touch "$H/.ssh/authorized_keys"; chown ${shq(ctx.toUser)}: "$H/.ssh/authorized_keys"; chmod 600 "$H/.ssh/authorized_keys"
LINE='from="${ctx.fromIp}" {{migratePub}}'
grep -qF "{{migratePub}}" "$H/.ssh/authorized_keys" || echo "$LINE" >> "$H/.ssh/authorized_keys"
echo "migration key allowed for ${ctx.toUser}"`,
    },
    {
      stage,
      where: "from",
      title: "source reaches the dest directly (DC to DC) with sudo",
      mutating: true,
      script: `${MSSH_DEF(ctx)}$MSSH -n "$DEST" 'sudo -n true && command -v rsync >/dev/null && echo dest-ok' </dev/null`,
    },
  ];
}

/** 2 s link probe on the source once the migration key works: SSH handshake, then 32 MB over the same cipher /srv uses. */
export function linkProbeAction(ctx: Ctx, stage: Stage = "sync"): Action {
  return {
    stage,
    where: "from",
    title: "link probe: SSH handshake + 32 MB source -> dest",
    mutating: true, // needs the migration key, which --dry-run never makes
    script: `${MSSH_DEF(ctx)}t0=$(date +%s%N); $MSSH -n "$DEST" true </dev/null; t1=$(date +%s%N)
head -c ${LINK_PROBE_BYTES} /dev/zero | $MSSH "$DEST" 'cat >/dev/null'; t2=$(date +%s%N)
echo "LINK $(( (t1 - t0) / 1000000 )) $(( (t2 - t1) / 1000000 ))"`,
    onOut: (rt, out) => {
      const l = parseLinkProbe(out);
      if (!l) return;
      rt.ctx.link = { ...rt.ctx.link, linkMBps: l.mbps, at: new Date().toISOString() };
      rt.log(`  link: ${l.mbps.toFixed(1)} MB/s source -> dest over SSH (handshake ${l.handshakeMs} ms)`);
    },
  };
}
export const LINK_PROBE_BYTES = 32 * MB;
/** `LINK <handshake ms> <handshake + 32 MB ms>` -> MB/s of the transfer alone. */
export function parseLinkProbe(out: string): { handshakeMs: number; mbps: number } | null {
  const m = /LINK (\d+) (\d+)/.exec(out);
  if (!m) return null;
  const hs = Number(m[1]);
  const xfer = Math.max(1, Number(m[2]) - hs);
  return { handshakeMs: hs, mbps: LINK_PROBE_BYTES / 1e6 / (xfer / 1000) };
}

/**
 * The bootstrap + warm-sync work as branches that can overlap:
 *   fast   logins (same UID/GID), the owner's key, rsync + zstd, migration key: all the /srv copy needs (~3 s)
 *   setup  apt repos + packages, /usr/local, sysctl/tmpfiles/sudoers, groups, swap, UFW (minutes; runs beside the copy)
 *   data0  steamcmd's own folder (tiny), so steamcmd can start on the dest the moment setup has its i386 libs
 *   data   the warm /srv copy (traps as tar|zstd)
 *   fetch  after setup (+ data0): steamcmd depots, re-clones, Docker volumes
 *   after  after all: Steam overlay, admin home + /etc/caddy + certs + Pelican, old IP rewrite, Compose image pulls
 */
export type Branches = { fast: Action[]; setup: Action[]; data0: Action[]; data: Action[]; fetch: Action[]; after: Action[] };
export function planBranches(ctx: Ctx): Branches {
  const { src } = ctx;
  const fast: Action[] = [];
  const setup: Action[] = [];
  // 1. Logins first, with the source's exact UID/GID, before any package can create a system user that takes them.
  const groupLines = [...new Map(src.users.map((u) => [u.group, u.gid])).entries()].map(([g, gid]) => `ensure_group ${shq(g)} ${gid}`);
  const userLines = src.users.map((u) => `ensure_user ${shq(u.name)} ${u.uid} ${u.gid} ${shq(u.home)} ${shq(u.shell || "/bin/bash")}`);
  fast.push({
    stage: "bootstrap",
    where: "to",
    title: `${src.users.length} logins with the source's UID/GID (${src.users.map((u) => `${u.name}:${u.uid}`).join(", ")})`,
    mutating: true,
    script: `ensure_group(){ if getent group "$1" >/dev/null; then [ "$(getent group "$1" | cut -d: -f3)" = "$2" ] || { echo "group $1 exists with another gid" >&2; exit 3; }; else groupadd -g "$2" "$1"; fi; }
ensure_user(){ if getent passwd "$1" >/dev/null; then [ "$(id -u "$1")" = "$2" ] || { echo "user $1 exists with another uid" >&2; exit 3; }; else useradd -u "$2" -g "$3" -d "$4" -M -s "$5" "$1"; fi; install -d -o "$2" -g "$3" "$4"; }
${groupLines.join("\n")}
${userLines.join("\n")}
getent passwd ${src.users.map((u) => shq(u.name)).join(" ")}`,
  });
  if (ctx.ownerPubKey) {
    const key = ctx.ownerPubKey.trim();
    fast.push({
      stage: "bootstrap",
      where: "to",
      title: `SSH public key (~/.ssh/vps.pub) on ${ctx.toUser} and every /srv login`,
      mutating: true,
      script: `KEY=${shq(key)}
for u in ${[ctx.toUser, ...src.users.map((u) => u.name)].map(shq).join(" ")}; do
  H=$(getent passwd "$u" | cut -d: -f6); [ -n "$H" ] || continue
  install -d -m 700 -o "$u" -g "$(id -gn "$u")" "$H/.ssh"
  touch "$H/.ssh/authorized_keys"; chown "$u:$(id -gn "$u")" "$H/.ssh/authorized_keys"; chmod 600 "$H/.ssh/authorized_keys"
  grep -qxF "$KEY" "$H/.ssh/authorized_keys" || echo "$KEY" >> "$H/.ssh/authorized_keys"
done`,
    });
  }
  fast.push({
    stage: "bootstrap",
    where: "to",
    title: "rsync + zstd on the dest (apt only if missing)",
    mutating: true,
    script: `if command -v rsync >/dev/null && command -v zstd >/dev/null; then echo "rsync + zstd present"; else
  export DEBIAN_FRONTEND=noninteractive; apt-get update -q; apt-get install -y -q --no-install-recommends rsync zstd; fi`,
  });
  fast.push(...keyActions(ctx, "bootstrap"));

  setup.push({
    stage: "bootstrap",
    where: "to",
    title: `base packages (${BASE_PACKAGES.join(" ")})`,
    mutating: true,
    script: `export DEBIAN_FRONTEND=noninteractive
apt-get update -q
apt-get install -y -q ${BASE_PACKAGES.join(" ")}`,
  });
  const aptFiles = [...src.apt.sources.filter((f) => !/\/ubuntu\.sources$/.test(f)), ...src.apt.keyFiles];
  const etc = src.configs.etcFiles.filter((f) => !f.startsWith("/etc/sudoers.d/"));
  const sudoers = src.configs.etcFiles.filter((f) => f.startsWith("/etc/sudoers.d/"));
  setup.push({
    stage: "bootstrap",
    where: "from",
    title: `copy apt repos/keys (${aptFiles.length}), /usr/local (${(src.usrLocal.bytes / GB).toFixed(2)} GB)`,
    mutating: true,
    script: `${MSSH_DEF(ctx)}${aptFiles.length ? `rs -R ${aptFiles.map(shq).join(" ")} "$DEST:/"\n` : ""}rs -R /usr/local/ "$DEST:/"`,
  });
  const pkgs = packagesToInstall(src.apt.manual);
  setup.push({
    stage: "bootstrap",
    where: "to",
    title: `${pkgs.length} packages the source installed by hand${src.apt.foreignArchs.length ? ` (+ ${src.apt.foreignArchs.join(",")} arch)` : ""}`,
    mutating: true,
    script: `export DEBIAN_FRONTEND=noninteractive
${src.apt.foreignArchs.map((x) => `dpkg --add-architecture ${shq(x)}`).join("\n")}
apt-get update -q
WANT=(${pkgs.map(shq).join(" ")})
HAVE=(); MISS=()
for p in "\${WANT[@]}"; do if apt-cache show --no-all-versions "$p" >/dev/null 2>&1; then HAVE+=("$p"); else MISS+=("$p"); fi; done
[ \${#MISS[@]} -eq 0 ] || echo "not in the dest's apt sources (skipped): \${MISS[*]}"
apt-get install -y -q -o Dpkg::Options::=--force-confdef -o Dpkg::Options::=--force-confold "\${HAVE[@]}"`,
  });
  // After packages, so a package shipping one of these files (screen's tmpfiles conf) never stops dpkg at a conffile prompt.
  setup.push({
    stage: "bootstrap",
    where: "from",
    title: `copy sysctl/tmpfiles (${etc.length}), sudoers (${sudoers.length}, each visudo-checked before it goes live)`,
    mutating: true,
    script: `${MSSH_DEF(ctx)}${etc.length ? `rs -R ${etc.map(shq).join(" ")} "$DEST:/"\n` : ""}for f in ${sudoers.map(shq).join(" ")}; do
  b=$(basename "$f")
  $MSSH "$DEST" "sudo -n sh -c 'cat > /etc/sudoers.d/.cm-$b && visudo -cf /etc/sudoers.d/.cm-$b && chmod 0440 /etc/sudoers.d/.cm-$b && mv /etc/sudoers.d/.cm-$b /etc/sudoers.d/$b'" < "$f"
done
echo copied`,
  });
  const memberships = src.users.flatMap((u) => u.groups.map((g) => `getent group ${shq(g)} >/dev/null && usermod -aG ${shq(g)} ${shq(u.name)} || echo "group ${g} missing on dest (for ${u.name})"`));
  setup.push({
    stage: "bootstrap",
    where: "to",
    title: `group memberships (${src.users.filter((u) => u.groups.length).map((u) => `${u.name}+${u.groups.join("+")}`).join(", ") || "none"}), sysctl, tmpfiles`,
    mutating: true,
    script: `${memberships.join("\n")}
sysctl --system >/dev/null
${etc.filter((f) => f.startsWith("/etc/tmpfiles.d/")).map((f) => `systemd-tmpfiles --create ${shq(f)} || true`).join("\n")}
echo applied`,
  });
  for (const sw of src.swap.filter((s) => s.type === "file" && s.bytes > 0)) {
    const fstab = sw.fstab ?? `${sw.name} none swap sw 0 0`;
    setup.push({
      stage: "bootstrap",
      where: "to",
      title: `swap file ${sw.name} (${(sw.bytes / GB).toFixed(0)} GB) if missing and the disk keeps ${MARGIN_BYTES / GB} GB spare`,
      mutating: true,
      script: `if swapon --show=NAME --noheadings | grep -qx ${shq(sw.name)}; then echo "already on"; else
  AV=$(df -B1 --output=avail / | tail -1); NEED=$(( ${sw.bytes} + ${src.srv.bytes + src.docker.volumeBytes} + ${MARGIN_BYTES} ))
  if [ "$AV" -lt "$NEED" ]; then echo "skipped: not enough disk for swap after the data"; else
    [ -f ${shq(sw.name)} ] || fallocate -l ${sw.bytes} ${shq(sw.name)}
    chmod 600 ${shq(sw.name)}; mkswap ${shq(sw.name)} >/dev/null; swapon ${shq(sw.name)}
    grep -qE "^${sw.name.replace(/[.]/g, "\\.")}[[:space:]]" /etc/fstab || echo ${shq(fstab)} >> /etc/fstab
  fi
fi`,
    });
  }
  const ufw = ufwCommands(src.ufw.rules, src.ufw.defaults, { enable: src.ufw.active });
  setup.push({
    stage: "bootstrap",
    where: "to",
    title: `UFW: ${ufw.commands.filter((c) => /^ufw (allow|deny|reject|limit)/.test(c)).length} rules (from ${src.ufw.ruleLines} source lines), OpenSSH first${src.ufw.active ? ", then enable" : ""}`,
    mutating: true,
    script: `${ufw.warnings.map((w) => `echo ${shq(`warning: ${w}`)}`).join("\n")}
${ufw.commands.join("\n")}
ufw status | head -3`,
  });

  // Sync branches.
  const stage: Stage = "sync";
  const skip = planSkips(src, ctx.flags);
  const data0: Action[] = [];
  const data: Action[] = [];
  const fetch: Action[] = [];
  const after: Action[] = [];
  const sysPaths = src.configs.systemPaths;
  const fileVols = src.docker.volumes.filter((v) => !v.database);
  const cmdDirs = [...new Set(skip.steam.map((i) => skip.steamcmdFor[i.path]).filter(Boolean).map((c) => path.posix.dirname(c)))];
  if (cmdDirs.length)
    data0.push({ stage, where: "from", title: `steamcmd itself (${cmdDirs.join(", ")}) first, so the dest can start downloading depots`, mutating: true, ok: [0, 24], script: `${MSSH_DEF(ctx)}${cmdDirs.map((d) => `rs -R --numeric-ids ${shq(`${d}/`)} "$DEST:/"`).join("\n")}` });
  const notSent = skip.sync.length ? `; ${gbs(skip.savedBytes)} not sent now (${[skip.caches.length && `${skip.caches.length} cache/toolchain/excluded paths`, skip.steam.length && `${skip.steam.length} Steam depot(s) from Steam`, skip.reclone.length && `${skip.reclone.length} repo(s) re-cloned`, skip.deferred.length && `${skip.deferred.length} dormant path(s) after verify`, ctx.flags.cold === "skip" && rowsOf(src, "cold").length && "dormant paths left on the old box"].filter(Boolean).join(", ")})` : "";
  data.push({
    stage,
    where: "from",
    title: `warm copy /srv (${gbs(src.srv.bytes)}${notSent}, ${ctx.streams} parallel streams${skip.traps.length ? `, ${skip.traps.length} small-file trap(s) as tar|zstd` : ""}) while the source runs`,
    mutating: true,
    ok: [0, 24],
    script: srvCopyScript(ctx, { del: false, skip: skip.sync, patterns: skip.patterns, traps: skip.traps.map((t) => t.path) }),
  });
  if (skip.steam.length) fetch.push({ stage, where: "to", title: `steamcmd on the dest: ${skip.steam.map((i) => `app ${i.appIds.join(",")} -> ${i.path}`).join(", ")}`, mutating: true, script: steamcmdScript(skip) });
  if (skip.reclone.length)
    fetch.push({ stage, where: "from", title: `re-clone ${skip.reclone.length} clean repo(s) on the dest (${skip.reclone.map((r) => r.path).join(", ")}), rsync fallback`, mutating: true, ok: [0, 24], script: recloneScript(ctx, skip, false) });
  fetch.push(...volumeActions(ctx, stage, fileVols, false));
  if (skip.steam.length)
    after.push({ stage, where: "from", title: `overlay ${skip.steam.map((i) => i.path).join(", ")} from the source (--checksum: Saved/, configs, plugins, any build drift)`, mutating: true, ok: [0, 24], script: steamOverlayScript(ctx, skip) });
  after.push({
    stage,
    where: "from",
    title: `admin home /home/${src.host.adminUser} -> ${ctx.toUser}, system config (${sysPaths.join(" ") || "none"})`,
    mutating: true,
    ok: [0, 24],
    script: `${MSSH_DEF(ctx)}H=$(getent passwd ${shq(src.host.adminUser)} | cut -d: -f6)
[ -n "$H" ] && rs --exclude=/.ssh/ --exclude=/.cache/ --chown=${shq(`${ctx.toUser}:${ctx.toUser}`)} "$H/" "$DEST:$($MSSH -n "$DEST" 'getent passwd ${ctx.toUser} | cut -d: -f6' </dev/null)/"
${sysPaths.length ? `rs -R ${sysPaths.map(shq).join(" ")} "$DEST:/"` : "true"}`,
  });
  const rw = rewriteTargets(src);
  if (rw.length) after.push({ stage, where: "to", title: `old IP -> new IP in ${rw.length} config file(s)`, mutating: true, rewrite: rw });
  for (const p of src.docker.projects)
    after.push({ stage, where: "to", title: `pre-pull ${p.name} images (${p.images.join(", ")})`, mutating: true, script: `docker compose -p ${shq(p.name)} ${composeFiles(p)} pull -q` });
  return { fast, setup, data0, data, fetch, after };
}
const rowsOf = (m: HostManifest, b: SrvBucket) => classifyManifest(m).filter((r) => r.bucket === b);

/** The dormant subtrees held back by cold "defer": copied after verify over a fresh migration key, which is removed again after. */
export function coldActions(ctx: Ctx): Action[] {
  const skip = planSkips(ctx.src, ctx.flags);
  if (!skip.deferred.length) return [];
  const traps = (ctx.src.srvScan ? smallFileTraps(ctx.src.srvScan, { skip: skip.caches, roots: splitRoots(ctx.src) }) : []).filter((t) => skip.deferred.some((d) => under(t.path, d)));
  return [
    ...keyActions(ctx, "verify"),
    {
      stage: "verify",
      where: "from",
      title: `dormant subtrees after verify: ${skip.deferred.join(", ")} (${gbs(skip.deferredBytes)})`,
      mutating: true,
      ok: [0, 24],
      script: srvCopyScript(ctx, { del: false, skip: skip.caches, patterns: skip.patterns, units: skip.deferred, traps: traps.map((t) => t.path) }),
    },
    ...keyRemoval(ctx, "verify"),
  ];
}
function keyRemoval(ctx: Ctx, stage: Stage): Action[] {
  return [
    {
      stage,
      where: "to",
      title: "remove the migration key from the dest",
      mutating: true,
      script: `H=$(getent passwd ${shq(ctx.toUser)} | cut -d: -f6)
sed -i '/compute-migrate@/d' "$H/.ssh/authorized_keys"; ! grep -q compute-migrate@ "$H/.ssh/authorized_keys" && echo removed`,
    },
    { stage, where: "from", title: "remove the migration key pair (ours, made in bootstrap) from the source", mutating: true, script: "rm -f /root/.ssh/compute-migrate /root/.ssh/compute-migrate.pub /root/.ssh/compute-migrate.known_hosts; echo removed" },
  ];
}

/** Every action of one stage, in order (bootstrap and sync run their branches one after another here). Pure: same manifests in, same plan out. */
export function planStage(ctx: Ctx, stage: Stage): Action[] {
  const { src, opts } = ctx;
  const a: Action[] = [];
  if (stage === "bootstrap") {
    const b = planBranches(ctx);
    a.push(...b.fast, ...b.setup);
  }
  if (stage === "sync") {
    const b = planBranches(ctx);
    a.push(...keyActions(ctx, stage), ...b.data0, ...b.data, ...b.fetch, ...b.after);
  }

  if (stage === "cutover") {
    const ss = ctx.startSet;
    const sys = stopOrder(ss.system);
    a.push(...keyActions(ctx, stage));
    // 1. The dest's copies stop first, so the final delta never lands under a running service (re-runs are safe).
    a.push({
      stage,
      where: "to",
      title: "stop any dest copies before the final copy (re-run safe)",
      mutating: true,
      script: `${sys.map((u) => `systemctl stop ${shq(u)} 2>/dev/null || true`).join("\n")}
${ss.user.map((x) => `systemctl --user -M ${shq(`${x.user}@`)} stop ${shq(x.unit)} 2>/dev/null || true`).join("\n")}
${src.docker.projects.map((p) => `[ -f ${shq(p.configFiles.split(",")[0])} ] && docker compose -p ${shq(p.name)} ${composeFiles(p)} stop 2>/dev/null || true`).join("\n")}
echo stopped`,
    });
    if (!opts.keepSourceRunning) {
      a.push({
        stage,
        where: "from",
        title: `stop ${sys.length} system + ${ss.user.length} user units on the source (maps save on SIGINT; nothing disabled or deleted)`,
        mutating: true,
        // One systemctl call per tier: systemd stops a tier in parallel (each map still gets its SIGINT save and TimeoutStopSec).
        script: `${stopTiers(sys).map((t) => `echo "stop ${t.join(" ")}"; systemctl stop ${t.map(shq).join(" ")}`).join("\n")}
${ss.user.map((x) => `echo "stop ${x.user}: ${x.unit}"; systemctl --user -M ${shq(`${x.user}@`)} stop ${shq(x.unit)}`).join("\n")}
echo stopped`,
      });
    }
    // 2. Databases: app containers stop, dump, then the DB stops (or a live single-transaction dump when the source keeps running).
    for (const p of src.docker.projects) {
      const others = p.services.filter((s) => s !== p.dbService);
      const dump = `/var/tmp/compute-migrate/${p.name}-${p.dbService}.sql`;
      a.push({
        stage,
        where: "from",
        title: `${p.name}: ${opts.keepSourceRunning ? "live dump" : "stop app, dump, stop db"}${p.dbService ? ` (${p.dbService})` : ""}, ship the dump`,
        mutating: true,
        script: `${MSSH_DEF(ctx)}cd ${shq(p.workingDir || "/")}
${!opts.keepSourceRunning && others.length ? `docker compose -p ${shq(p.name)} ${composeFiles(p)} stop ${others.map(shq).join(" ")}` : ""}
${
  p.dbService && p.dbContainer
    ? `install -d -m 700 /var/tmp/compute-migrate
if [ "$(docker inspect -f '{{.State.Running}}' ${shq(p.dbContainer)} 2>/dev/null || echo false)" = "true" ]; then
  DBS=$(docker exec ${shq(p.dbContainer)} sh -c 'exec mariadb -uroot -p"\${MARIADB_ROOT_PASSWORD:-\$MYSQL_ROOT_PASSWORD}" -N -e "SHOW DATABASES"' </dev/null | grep -vxE 'information_schema|performance_schema|mysql|sys' | tr '\\n' ' ')
  echo "dumping: $DBS"
  docker exec ${shq(p.dbContainer)} sh -c "exec mariadb-dump -uroot -p\\"\\\${MARIADB_ROOT_PASSWORD:-\\\$MYSQL_ROOT_PASSWORD}\\" --single-transaction --routines --events --triggers --add-drop-database --databases $DBS" </dev/null > ${shq(dump)}.tmp
  mv ${shq(dump)}.tmp ${shq(dump)}
elif [ -s ${shq(dump)} ]; then
  echo "reusing existing dump from prior cutover: ${dump}"
else
  echo "db container ${p.dbContainer} is stopped and no dump exists at ${dump}" >&2; exit 1
fi
ls -la ${shq(dump)}
$MSSH "$DEST" "sudo -n install -d -m 700 /var/tmp/compute-migrate && sudo -n tee ${dump} >/dev/null" < ${shq(dump)}`
    : ""
}
${!opts.keepSourceRunning ? `docker compose -p ${shq(p.name)} ${composeFiles(p)} stop` : ""}
echo done`,
      });
    }
    // 3. Final delta of everything, then the units themselves.
    const unitPaths = [
      ...src.systemUnits.files,
      ...new Set(src.systemUnits.dropins.map((d) => path.posix.dirname(d))),
      ...src.systemUnits.wants.map((w) => `${w.dir}/${w.name}`),
    ];
    const skip = planSkips(src, ctx.flags);
    a.push({
      stage,
      where: "from",
      title: `final delta: /srv --delete over ${ctx.streams} parallel streams${skip.cutover.length ? ` (${skip.cutover.length} skipped path(s) left alone on both sides)` : ""}`,
      mutating: true,
      ok: [0, 24],
      script: srvCopyScript(ctx, { del: true, skip: skip.cutover, patterns: skip.patterns }),
    });
    if (skip.reclone.length)
      a.push({ stage, where: "from", title: `move ${skip.reclone.length} re-cloned repo(s) to the source's current commit (rsync .git if no longer clean)`, mutating: true, ok: [0, 24], script: recloneScript(ctx, skip, true) });
    a.push({
      stage,
      where: "from",
      title: `final delta: admin home, system config, /usr/local, ${unitPaths.length} unit files/links`,
      mutating: true,
      ok: [0, 24],
      script: `${MSSH_DEF(ctx)}H=$(getent passwd ${shq(src.host.adminUser)} | cut -d: -f6)
[ -n "$H" ] && rs --exclude=/.ssh/ --exclude=/.cache/ --chown=${shq(`${ctx.toUser}:${ctx.toUser}`)} "$H/" "$DEST:$($MSSH -n "$DEST" 'getent passwd ${ctx.toUser} | cut -d: -f6' </dev/null)/"
${src.configs.systemPaths.length ? `rs -R --delete ${src.configs.systemPaths.map(shq).join(" ")} "$DEST:/"` : ""}
rs -R /usr/local/ "$DEST:/"
${unitPaths.length ? `rs -R ${unitPaths.map(shq).join(" ")} "$DEST:/"` : ""}`,
    });
    a.push(...volumeActions(ctx, stage, src.docker.volumes.filter((v) => !v.database), true));
    // Discovery already listed every unit/config file naming the old IP; only those (and the Caddyfile) are rewritten.
    const rw = [...rewriteTargets(src), ...src.configs.oldIpRefs];
    const rwU = [...new Set(rw)];
    if (rwU.length) a.push({ stage, where: "to", title: `old IP -> new IP in ${rwU.length} config/unit file(s)`, mutating: true, rewrite: rwU });
    // 4. Databases restored, stacks up.
    for (const p of src.docker.projects) {
      const dump = `/var/tmp/compute-migrate/${p.name}-${p.dbService}.sql`;
      a.push({
        stage,
        where: "to",
        title: `${p.name}: ${p.dbService ? `${p.dbService} up, wait for TCP, restore dump, ` : ""}stack up`,
        mutating: true,
        script: `cd ${shq(p.workingDir || "/")}
${
  p.dbService
    ? `docker compose -p ${shq(p.name)} ${composeFiles(p)} up -d ${shq(p.dbService)}
C=$(docker compose -p ${shq(p.name)} ${composeFiles(p)} ps -q ${shq(p.dbService)})
# mariadb-admin --wait retries the connection itself; TCP only answers once the init server has handed over to the real one.
docker exec "$C" sh -c 'A=$(command -v mariadb-admin || command -v mysqladmin); exec "$A" --protocol=tcp -h127.0.0.1 -uroot -p"\${MARIADB_ROOT_PASSWORD:-\$MYSQL_ROOT_PASSWORD}" --wait=600 --connect-timeout=5 ping'
docker exec -i "$C" sh -c 'exec mariadb -uroot -p"\${MARIADB_ROOT_PASSWORD:-\$MYSQL_ROOT_PASSWORD}"' < ${shq(dump)}
echo "restored ${dump}"`
    : ""
}
docker compose -p ${shq(p.name)} ${composeFiles(p)} up -d
docker compose -p ${shq(p.name)} ${composeFiles(p)} ps`,
      });
    }
    // 5. Units on: package services whose config we copied, then ours, then lingering user managers and their units.
    const pkgUnits = [...new Set(src.configs.systemPaths.map((p) => PACKAGE_UNITS[p]).filter(Boolean))];
    const lingerUsers = src.users.filter((u) => u.linger).map((u) => u.name);
    const userUnitsByUser = new Map<string, string[]>();
    for (const x of ss.user) userUnitsByUser.set(x.user, [...(userUnitsByUser.get(x.user) ?? []), x.unit]);
    a.push({
      stage,
      where: "to",
      title: `start on the dest: ${pkgUnits.length} package + ${sys.length} system units, linger for ${lingerUsers.join(", ") || "nobody"}, ${ss.user.length} user units`,
      mutating: true,
      script: `systemctl daemon-reload
${pkgUnits.map((u) => `systemctl restart ${shq(u)}`).join("\n")}
${startOrder(ss.system).map((u) => `systemctl start ${shq(u)}`).join("\n")}
${lingerUsers.map((u) => `loginctl enable-linger ${shq(u)}; systemctl start "user@$(id -u ${shq(u)}).service"`).join("\n")}
${[...userUnitsByUser].map(([u, units]) => `systemctl --user -M ${shq(`${u}@`)} daemon-reload; systemctl --user -M ${shq(`${u}@`)} start ${startOrder(units).map(shq).join(" ")}`).join("\n")}
echo started`,
    });
    a.push(...keyRemoval(ctx, stage));
  }
  return a;
}

function composeFiles(p: ComposeProject): string {
  return p.configFiles
    .split(",")
    .filter(Boolean)
    .map((f) => `-f ${shq(f)}`)
    .join(" ");
}
function rewriteTargets(src: HostManifest): string[] {
  const t = new Set(src.configs.oldIpRefs.filter((f) => f.startsWith("/etc/caddy/") || f.startsWith("/etc/pelican/") || f.startsWith("/srv/pelican/")));
  if (src.configs.systemPaths.includes("/etc/caddy")) t.add("/etc/caddy/Caddyfile");
  return [...t];
}
function volumeActions(ctx: Ctx, stage: Stage, vols: DockerVolume[], final: boolean): Action[] {
  if (!vols.length) return [];
  const labels = (v: DockerVolume) =>
    Object.entries(v.labels)
      .map(([k, val]) => `--label ${shq(`${k}=${val}`)}`)
      .join(" ");
  return [
    {
      stage,
      where: "to",
      title: `${vols.length} Docker volume(s) exist on the dest with the source's labels`,
      mutating: true,
      script: vols.map((v) => `docker volume inspect ${shq(v.name)} >/dev/null 2>&1 || docker volume create ${labels(v)} ${shq(v.name)}`).join("\n"),
    },
    {
      stage,
      where: "from",
      title: `${final ? "final delta" : "warm copy"} of ${vols.length} file volume(s) (${vols.map((v) => v.name).join(", ")})`,
      mutating: true,
      ok: [0, 24],
      script: `${MSSH_DEF(ctx)}${vols
        .map(
          (v) => `DMP=$($MSSH -n "$DEST" "sudo -n docker volume inspect -f '{{.Mountpoint}}' ${v.name}" </dev/null)
rs --numeric-ids ${final ? "--delete " : ""}${shq(`${v.mountpoint}/`)} "$DEST:$DMP/"`,
        )
        .join("\n")}`,
    },
  ];
}

// ---------------------------------------------------------------- runtime

export type ExecOut = { code: number; out: string };
export type Runner = (where: "from" | "to", script: string, o: { mutating: boolean; stream?: boolean; ok?: number[] }) => Promise<ExecOut>;
export type Runtime = {
  ctx: Ctx;
  runner: Runner;
  captures: Record<string, string>;
  log: (line: string) => void;
  plan: string[];
  deps: Deps;
  results: Record<string, unknown>;
};
export type Deps = {
  runner: Runner;
  log?: (line: string) => void;
  sshConfigPath?: string;
  readText?: (p: string) => string | null;
  writeText?: (p: string, s: string) => void;
  cfFetch?: (method: string, url: string, body?: unknown) => Promise<any>;
  cfToken?: () => string | null;
  ping?: (ip: string) => Promise<number | null>;
  runLocal?: (argv: string[]) => number;
  ownerPubKey?: string | null;
  now?: () => Date;
  /** Waits between verify polls (tests pass an instant one). */
  sleep?: (ms: number) => Promise<void>;
  migrationsDir?: string;
  /** Use cli-kit step/need/verify (CLI) or plain logging (tests). */
  kit?: boolean;
  /** Appends to perf.jsonl (tests capture rows). */
  appendText?: (p: string, s: string) => void;
  /** Fleet Hub catalog (null: no hub configured). Default: ~/.compute-fleet/hub.json via hub.mjs. */
  catalog?: CatalogApi | null;
  /** Monotonic ms clock for stage timings (tests pass a fake one). */
  clock?: () => number;
};
export type CatalogApi = { list: () => Promise<any[]>; patch: (id: string, body: Record<string, unknown>) => Promise<unknown> };

/** Scripts we call read-only must not contain anything that changes a host. A mislabelled script fails here, not on a server. */
const MUTATING = /\b(rsync\s+-|useradd|groupadd|usermod|apt-get|apt\s+install|dpkg\s+--add|ssh-keygen|mkswap|swapon\s+\/|fallocate|loginctl\s+enable|visudo|sysctl\s+--system|tmpfiles\s+--create)\b|systemctl\s+(--user\s+-M\s+\S+\s+)?(start|stop|restart|reload|enable|disable|daemon-reload|mask)\b|\bufw\s+(allow|deny|reject|limit|default|enable|--force|delete)\b|\bdocker\s+(compose\s+.*\b(up|stop|down|pull|rm)\b|volume\s+(create|rm)|exec|rm|stop|start|run)\b|\b(rm|mv|chmod|chown|tee|install|sed\s+-i)\s|>>|>\s*(?!\/dev\/null|&)[\w/$"']/;
export function assertReadOnly(script: string) {
  const m = MUTATING.exec(script.replace(/2>\s*\/dev\/null/g, "").replace(/>\s*\/dev\/null/g, ""));
  if (m) throw new Error(`a read-only script contains a mutating command ("${m[0].trim()}")`);
}

/** Real runner: `ssh <host> sudo -n bash -s`, script on stdin, output streamed live (prefixed) and kept. */
export function sshRunner(hosts: { from: SshHost; to: SshHost }, log: (l: string) => void): Runner {
  return async (where, script, o) => {
    const h = hosts[where];
    assertCloudAllowed("ssh", `migrate ${h.target}`);
    const argv = ["ssh", ...sshArgs(h), "sudo -n bash -s"];
    const p = Bun.spawn(argv, { stdin: new TextEncoder().encode(`set -euo pipefail\n${script}\n`), stdout: "pipe", stderr: "pipe" });
    let out = "";
    let errOut = "";
    const pump = async (s: ReadableStream<Uint8Array>, err: boolean) => {
      const dec = new TextDecoder();
      for await (const c of s) {
        const t = dec.decode(c, { stream: true });
        if (!err) out = (out + t).slice(-4_000_000);
        else errOut = (errOut + t).slice(-200_000);
        if (o.stream) process.stderr.write(t.replace(/\n(?=.)/g, `\n  [${where}] `));
      }
    };
    await Promise.all([pump(p.stdout, false), pump(p.stderr, true)]);
    const code = await p.exited;
    if (code !== 0) out = `${out}${errOut}`;
    if (code === 255) throw new Failure(`ssh to ${h.target} failed (exit 255): ${out.trim().split("\n").slice(-3).join(" | ") || "no output"}`);
    log(`  [${where}] exit ${code}`);
    return { code, out };
  };
}
export type SshHost = { target: string; key?: string };
export function sshArgs(h: SshHost): string[] {
  const a = ["-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=accept-new", "-o", "ConnectTimeout=15", "-o", "ServerAliveInterval=15", "-o", "ServerAliveCountMax=4"];
  if (h.key) a.push("-i", h.key.replace(/^~(?=$|[\\/])/, HOME), "-o", "IdentitiesOnly=yes");
  a.push(h.target);
  return a;
}
/** --to-key, else ~/.ssh/vps when --to is user@host or a bare IP (an SSH config alias brings its own key). */
export function destKey(to: string, toKey?: string, exists = existsSync): string | undefined {
  if (toKey) return toKey;
  const looksRaw = to.includes("@") || /^\d+\.\d+\.\d+\.\d+$/.test(to);
  const def = path.join(HOME, ".ssh", "vps");
  return looksRaw && exists(def) ? def : undefined;
}
export const destUser = (to: string) => (to.includes("@") ? to.split("@")[0] : "");

/** Runs one action: mutating ones are only written to the plan in dry-run; read-only scripts are checked to be read-only. */
async function runAction(rt: Runtime, a: Action) {
  const dry = rt.ctx.opts.dryRun;
  const fill = (s: string) => s.replace(/\{\{(\w+)\}\}/g, (_, k) => rt.captures[k] ?? (dry ? `<${k}>` : (() => { throw new Failure(`no value captured for {{${k}}}`); })()));
  if (a.run) {
    if (dry && a.mutating) {
      rt.plan.push(`# [${a.stage}] (local) ${a.title}`);
      rt.log(`  dry-run: would ${a.title}`);
      return;
    }
    return a.run(rt);
  }
  if (a.rewrite) {
    rt.plan.push(`# [${a.stage}] (${a.where}) ${a.title}\n${a.rewrite.map((f) => `#   rewriteIpInText ${f}: ${rt.ctx.fromIp} -> ${rt.ctx.toIp}`).join("\n")}`);
    if (dry) {
      rt.log(`  dry-run: would rewrite ${a.rewrite.length} file(s) on the dest`);
      return;
    }
    let n = 0;
    for (const f of a.rewrite) {
      const read = `[ -f ${shq(f)} ] && base64 -w0 ${shq(f)} || true`;
      const r = await rt.runner("to", read, { mutating: false });
      if (!r.out.trim()) continue;
      const before = Buffer.from(r.out.trim(), "base64").toString("latin1"); // every byte survives, whatever the encoding
      const { text, count } = rewriteIpInText(before, rt.ctx.fromIp, rt.ctx.toIp);
      if (!count) continue;
      const b64 = Buffer.from(text, "latin1").toString("base64");
      await rt.runner("to", `base64 -d > ${shq(f)} <<'CMEOF'\n${b64.replace(/(.{76})/g, "$1\n")}\nCMEOF\necho rewrote ${shq(f)}`, { mutating: true });
      rt.log(`  rewrote ${count} IP reference(s) in ${f}`);
      n += count;
    }
    rt.results[`rewrite:${a.stage}`] = n;
    return;
  }
  const script = fill(a.script ?? "");
  if (a.mutating) rt.plan.push(`# [${a.stage}] (${a.where}) ${a.title}\n${script}\n`);
  if (dry && a.mutating) {
    rt.log(`  dry-run: would run on ${a.where}: ${a.title}`);
    if (a.capture) rt.captures[a.capture] = `<${a.capture}>`;
    return;
  }
  if (!a.mutating) assertReadOnly(script);
  const r = await rt.runner(a.where as "from" | "to", script, { mutating: a.mutating, stream: true, ok: a.ok });
  if (!(a.ok ?? [0]).includes(r.code)) throw new Failure(`${a.title}: exit ${r.code} on ${a.where}\n${r.out.trim().split("\n").slice(-30).join("\n")}`);
  if (a.capture) rt.captures[a.capture] = r.out.trim().split("\n").pop() ?? "";
  a.onOut?.(rt, r.out);
}

// ---------------------------------------------------------------- state

export type MigrationState = { from: string; to: string; fromIp?: string; toIp?: string; manifest?: string; destManifest?: string; done: Stage[]; stoppedOnSource?: Partial<StartSet>; flags?: CopyFlags; coldDone?: boolean; link?: LinkProbe; history: { stage: Stage; at: string; ok: boolean }[] };
export const slug = (s: string) => s.replace(/[^\w.-]+/g, "_");
export function stateDir(o: { from: string; to: string }, base = migrationsDir()) {
  return path.join(base, `${slug(o.from)}__${slug(o.to)}`);
}
function readState(file: string, o: MigrateOptions, read: (p: string) => string | null): MigrationState {
  const t = read(file);
  if (t) return JSON.parse(t);
  return { from: o.from, to: o.to, done: [], history: [] };
}

// ---------------------------------------------------------------- stages

async function discover(rt: Runtime, where: "from" | "to", target: string): Promise<HostManifest> {
  assertReadOnly(DISCOVERY_SCRIPT);
  const sudo = await rt.runner(where, "id -un; echo sudo-ok", { mutating: false });
  if (!/sudo-ok/.test(sudo.out)) throw new Failure(`${target}: passwordless SSH + sudo failed (exit ${sudo.code}): ${sudo.out.trim().slice(-300)}`, 2);
  const r = await rt.runner(where, DISCOVERY_SCRIPT, { mutating: false });
  return parseDiscovery(r.out, target, rt.deps.now?.() ?? new Date());
}

/** Cloudflare's speed endpoint: 20 MB from the nearest PoP, what a dest pulls Steam/apt/Docker at. */
export const CDN_PROBE_URL = "https://speed.cloudflare.com/__down?bytes=20000000";
/** Read-only preflight probe (~2 s, both ends at once): RTT source -> dest by ping, dest -> CDN download speed. */
async function probePreflightLink(rt: Runtime, toIp: string, o: { cdnOn: "to" | "from" | null; ping: boolean }): Promise<LinkProbe> {
  const ping = `ping -c 5 -i 0.2 -W 1 -q ${shq(toIp)} 2>/dev/null | tail -1`;
  const cdn = `curl -s -o /dev/null -m 8 -w '%{speed_download}' ${shq(CDN_PROBE_URL)} || true`;
  assertReadOnly(ping);
  assertReadOnly(cdn);
  const [p, c] = await Promise.all([
    o.ping ? rt.runner("from", ping, { mutating: false }).catch(() => null) : null,
    o.cdnOn ? rt.runner(o.cdnOn, cdn, { mutating: false }).catch(() => null) : null,
  ]);
  const rtt = p ? parsePingAvg(p.out) : null;
  const bps = c ? Number(c.out.trim().split("\n").pop()) : NaN;
  return { ...(rtt !== null ? { rttMs: rtt } : {}), ...(Number.isFinite(bps) && bps > 0 ? { cdnMBps: bps / 1e6 } : {}), at: (rt.deps.now?.() ?? new Date()).toISOString() };
}

// ---------------------------------------------------------------- perf ledger (perf.jsonl): every stage vs its physics floor

export type PerfRow = { run: string; ts: string; from: string; to: string; stage: string; parent?: string; ms: number; bytes_raw: number; bytes_wire: number; files: number; mbps: number; floor_ms: number | null; gap_x: number | null; method: string; findings: string[]; dry?: boolean };
export const PERF_FILE = "perf.jsonl";
/** One row: MB/s from bytes, gap = how many times slower than the floor (null when the stage has no computable floor). */
export function perfRow(base: { run: string; ts: string; from: string; to: string; dry?: boolean }, r: { stage: string; parent?: string; ms: number; bytes?: number; wire?: number; files?: number; floorMs?: number | null; method: string; findings?: string[] }): PerfRow {
  const bytes = r.bytes ?? 0;
  const floor = r.floorMs === undefined || r.floorMs === null || !Number.isFinite(r.floorMs) ? null : Math.max(1, Math.round(r.floorMs));
  return {
    run: base.run,
    ts: base.ts,
    from: base.from,
    to: base.to,
    stage: r.stage,
    ...(r.parent ? { parent: r.parent } : {}),
    ms: Math.round(r.ms),
    bytes_raw: bytes,
    bytes_wire: r.wire ?? bytes,
    files: r.files ?? 0,
    // A dry run moves nothing: planned bytes over a 0 ms stage is not a speed, and beating the floor means the stage did not run.
    mbps: r.ms > 0 && !base.dry ? Number((bytes / 1e6 / (r.ms / 1000)).toFixed(2)) : 0,
    floor_ms: floor,
    gap_x: floor && !(base.dry && r.ms < floor) ? Number((r.ms / floor).toFixed(2)) : null,
    method: r.method,
    findings: r.findings ?? [],
    ...(base.dry ? { dry: true } : {}),
  };
}
export function parsePerf(text: string): PerfRow[] {
  return text
    .split("\n")
    .filter((l) => l.trim())
    .flatMap((l) => {
      try {
        const r = JSON.parse(l);
        if (!r || typeof r.run !== "string" || typeof r.stage !== "string") return [];
        // rows written before perfRow knew dry runs move nothing: same rule on read
        if (r.dry) return [{ ...r, mbps: 0, gap_x: r.floor_ms && r.ms < r.floor_ms ? null : r.gap_x } as PerfRow];
        return [r as PerfRow];
      } catch {
        return [];
      }
    });
}
/** How to close the gap of a stage, by what it is. */
const GAP_ADVICE: [RegExp, string][] = [
  [/^preflight/, "preflight is the source scan plus dest checks run at once; its child discover-* row shows which side is slow"],
  [/^discover/, "the scan is one find pass; a slower one means a huge file count: archive cold trees or clean caches on the host (`compute disk --apply`)"],
  [/^setup|^bootstrap$/, "system setup overlaps the /srv copy under --stage all; run all stages together so it costs nothing"],
  [/^warm-sync|^data/, "the copy is link-bound: skip more (caches, Steam, toolchains, cold), or move small-file traps to tar|zstd (needs zstd both ends)"],
  [/^cutover/, "cutover time is the delta + service stop/start: run a second warm sync right before cutover so the delta is tiny"],
  [/^cold/, "dormant data after verify does not delay services; --skip-cold leaves it behind entirely"],
  [/^verify/, "verify waits for game maps to load; nothing to copy here"],
  [/^fetch|^steam/, "steamcmd speed is the dest's CDN pull; --no-skip-steam copies depots over the link when that is faster"],
];
export type PerfReport = { run: string; rows: PerfRow[]; prev?: { run: string; rows: PerfRow[] }; top?: { stage: string; gapMs: number; gapX: number | null; advice: string }; totalMs: number };
/** The latest run (or the Nth latest), the run before it, and the stage with the biggest gap to its floor. */
export function perfReport(rows: PerfRow[], back = 0): PerfReport | null {
  const runs = [...new Set(rows.map((r) => r.run))];
  const run = runs[runs.length - 1 - back];
  if (!run) return null;
  const of = (id: string) => rows.filter((r) => r.run === id);
  const cur = of(run);
  const prevId = runs[runs.length - 2 - back];
  const gaps = cur.filter((r) => r.floor_ms !== null && r.ms > (r.floor_ms ?? 0)).map((r) => ({ r, gapMs: r.ms - (r.floor_ms ?? 0) }));
  gaps.sort((a, b) => b.gapMs - a.gapMs);
  const t = gaps[0];
  return {
    run,
    rows: cur,
    ...(prevId ? { prev: { run: prevId, rows: of(prevId) } } : {}),
    ...(t ? { top: { stage: t.r.stage, gapMs: t.gapMs, gapX: t.r.gap_x, advice: GAP_ADVICE.find(([re]) => re.test(t.r.stage))?.[1] ?? "measure inside the stage (rsync --stats, apt timing) before guessing" } } : {}),
    totalMs: cur.filter((r) => !r.parent).reduce((a, r) => a + r.ms, 0),
  };
}
export function formatPerfReport(p: PerfReport): string {
  const s = (ms: number) => (ms < 1000 ? `${ms} ms` : ms < 120_000 ? `${(ms / 1000).toFixed(1)} s` : `${(ms / 60000).toFixed(1)} min`);
  const first = p.rows[0];
  const L = [`run ${p.run}: ${first?.from} -> ${first?.to}${first?.dry ? " (dry run: discovery only)" : ""}, top-level stages ${s(p.totalMs)}`];
  L.push(`  ${"stage".padEnd(26)} ${"time".padStart(9)} ${"floor".padStart(9)} ${"gap".padStart(7)} ${"MB/s".padStart(7)} ${"vs prev".padStart(10)}  method`);
  for (const r of p.rows) {
    const prev = p.prev?.rows.find((x) => x.stage === r.stage && x.parent === r.parent);
    const d = prev ? r.ms - prev.ms : null;
    L.push(`  ${`${r.parent ? "  " : ""}${r.stage}`.padEnd(26)} ${s(r.ms).padStart(9)} ${(r.floor_ms === null ? "-" : s(r.floor_ms)).padStart(9)} ${(r.gap_x === null ? "-" : `${r.gap_x}x`).padStart(7)} ${(r.mbps ? r.mbps.toFixed(1) : "-").padStart(7)} ${(d === null ? "" : `${d >= 0 ? "+" : "-"}${s(Math.abs(d))}`).padStart(10)}  ${r.method}`);
    for (const f of r.findings) L.push(`      ${f}`);
  }
  if (p.top) L.push(`#1 gap: ${p.top.stage}, ${s(p.top.gapMs)} over its floor${p.top.gapX ? ` (${p.top.gapX}x)` : ""}: ${p.top.advice}`);
  else L.push("no stage with a computable floor in this run");
  return L.join("\n");
}

/** HTTP status of each TCP port on 127.0.0.1 (0 = not HTTP / no answer). Read-only GET /. */
async function probeHttp(rt: Runtime, where: "from" | "to", ports: number[]): Promise<Record<number, number>> {
  if (!ports.length) return {};
  // All ports at once: a game port that never answers HTTP costs its 3 s timeout in parallel, not in series.
  const script = `for p in ${ports.join(" ")}; do ( echo "$p $(curl -s -o /dev/null -m 3 -w '%{http_code}' "http://127.0.0.1:$p/" || true)" ) & done; wait`;
  assertReadOnly(script);
  const r = await rt.runner(where, script, { mutating: false });
  return Object.fromEntries(lines(r.out).map((l) => l.trim().split(/\s+/)).map(([p, c]) => [Number(p), Number(c) || 0]));
}

/** Ports the dest must listen on after cutover: those of units/containers that ran on the source (not sshd, DNS, transient units). */
export function expectedListeners(m: HostManifest, ss: StartSet): Listener[] {
  const managed = new Set([...ss.system, ...ss.user.map((x) => x.unit), ...(m.docker.installed && ss.containers.length ? ["docker.service"] : []), ...(m.configs.systemPaths.includes("/etc/caddy") ? ["caddy.service"] : [])]);
  return m.listeners.filter((l) => l.unit && managed.has(l.unit) && !(l.addr.startsWith("127.0.0.5") && l.port === 53));
}

export type CheckRow = { what: string; ok: boolean; detail: string };
/** PASS/FAIL table for the verify stage. */
export function formatChecks(rows: CheckRow[]): string {
  const w = Math.min(60, Math.max(...rows.map((r) => r.what.length), 4));
  return rows.map((r) => `${r.ok ? "PASS" : "FAIL"}  ${r.what.padEnd(w)}  ${r.detail}`).join("\n");
}

export type MigrationResult = {
  manifestPath?: string;
  planPath?: string;
  src?: HostManifest;
  dest?: HostManifest;
  plan: { stage: Stage; actions: { where: Where; title: string; mutating: boolean }[] }[];
  checks: CheckRow[];
  headroom?: Headroom;
  ufw?: { commands: string[]; warnings: string[] };
  dns?: DnsUpdate[];
  dnsZones?: string[];
  sshConfig?: { changed: number; aliasAdded: boolean };
  updateSshConfig?: boolean;
  payload?: Payload | null;
  skip?: SkipPlan;
  flags?: CopyFlags;
  smartNotes?: string[];
  findings?: string[];
  link?: LinkProbe;
  streams?: number;
  catalog?: { offer?: string; updated: boolean; note: string };
  perf: PerfRow[];
};

/** Files a dir holds per the scan (0 when the manifest has no counts). */
const filesIn = (m: HostManifest, p = "/srv") => m.srvScan?.dirs.find((d) => d.path === p)?.files ?? 0;
/** Physics-ish floor for a metadata scan: stat() from page cache runs ~1M files/s on one core. */
export const SCAN_FILES_PER_SEC = 1_000_000;

/** The whole migration (or the stages asked for). Deps make every outside effect injectable; tests pass a fake runner. */
export async function runMigration(opts: MigrateOptions, deps: Deps): Promise<MigrationResult> {
  const log = deps.log ?? ((l: string) => process.stderr.write(`${l}\n`));
  const read = deps.readText ?? ((p: string) => (existsSync(p) ? readFileSync(p, "utf8") : null));
  const write =
    deps.writeText ??
    ((p: string, s: string) => {
      mkdirSync(path.dirname(p), { recursive: true });
      const tmp = `${p}.${process.pid}.tmp`;
      writeFileSync(tmp, s);
      renameSync(tmp, p);
    });
  const append =
    deps.appendText ??
    ((p: string, s: string) => {
      mkdirSync(path.dirname(p), { recursive: true });
      appendFileSync(p, s);
    });
  const clock = deps.clock ?? (() => performance.now());
  const kit = deps.kit ?? false;
  const doStep = <T>(name: string, fn: () => Promise<T> | T): Promise<T> => (kit ? step(name, fn) : (log(`-> ${name}`), Promise.resolve(fn())));
  const doNeed = async (what: string, fn: () => true | string) => {
    if (kit) return need(what, fn);
    const r = fn();
    if (r !== true) throw new Failure(`pre failed: ${what} (${r})`, 2);
  };
  const doVerify = async (what: string, fn: () => true | string) => {
    if (kit) return verify(what, fn);
    const r = fn();
    if (r !== true) throw new Failure(`post failed: ${what} (${r})`, 3);
  };
  const now = deps.now?.() ?? new Date();
  const ts = now.toISOString().replace(/[:.]/g, "-").slice(0, 19);
  const base = deps.migrationsDir ?? migrationsDir();
  const sDir = stateDir(opts, base);
  const stateFile = path.join(sDir, "state.json");
  const state = readState(stateFile, opts, read);
  const saveState = () => !opts.dryRun && write(stateFile, `${JSON.stringify(state, null, 2)}\n`);
  const result: MigrationResult = { plan: [], checks: [], perf: [] };

  // perf.jsonl: one row per stage / sub-stage, written as it ends so a crash keeps what ran.
  const runBase = { run: ts, ts: now.toISOString(), from: opts.from, to: opts.to, ...(opts.dryRun ? { dry: true } : {}) };
  const perfFile = path.join(base, PERF_FILE);
  type Meta = { bytes?: number; files?: number; floorMs?: number | null; method: string; findings?: string[] };
  const record = (r: Parameters<typeof perfRow>[1]) => {
    const row = perfRow(runBase, r);
    result.perf.push(row);
    try {
      append(perfFile, `${JSON.stringify(row)}\n`);
    } catch (e) {
      log(`  (perf.jsonl not written: ${(e as Error).message})`);
    }
  };
  const timed = async <T>(stage: string, parent: string | undefined, fn: () => Promise<T>, meta: (v: T) => Meta): Promise<T> => {
    const t0 = clock();
    try {
      const v = await fn();
      record({ stage, parent, ms: clock() - t0, ...meta(v) });
      return v;
    } catch (e) {
      record({ stage, parent, ms: clock() - t0, method: "failed", findings: [String((e as Error).message).split("\n")[0].slice(0, 200)] });
      throw e;
    }
  };

  let stages = opts.stages;
  if (opts.stageSpec === "all" && state.done.length && !opts.dryRun) {
    const last = Math.max(...state.done.map((s) => STAGES.indexOf(s)));
    stages = STAGES.slice(last + 1);
    log(`resuming: ${state.done.join(", ")} already done (${stateFile}); running ${stages.join(", ") || "nothing"}`);
    if (!stages.length) stages = ["verify"];
  }

  const rt: Runtime = { ctx: undefined as unknown as Ctx, runner: deps.runner, captures: {}, log, plan: [], deps, results: {} };
  const t0Pre = clock();

  // ---- discovery: source and dest at the same time (one scan when they are the same host)
  let src: HostManifest | undefined;
  let dest: HostManifest | undefined;
  const sameTarget = opts.from === opts.to;
  const manifestPath = opts.manifest ?? (stages.includes("preflight") ? path.join(base, `${ts}-manifest.json`) : state.manifest);
  if (!stages.includes("preflight") && manifestPath && read(manifestPath)) {
    src = parseManifest(read(manifestPath)!);
    log(`using source manifest ${manifestPath} (captured ${src.capturedAt})`);
  }
  const scanMeta = (m: HostManifest): Meta => ({ files: filesIn(m), floorMs: (filesIn(m) / SCAN_FILES_PER_SEC) * 1000, method: "ssh + one find pass (git/steam walks beside it)", findings: [`${filesIn(m).toLocaleString("en-US")} files under /srv`, ...(m.scanTimings?.length ? [`slowest: ${slowest(m)}`] : [])] });
  const discoverSrc = async () => {
    const s0 = await doStep(`discover source ${opts.from} (read-only)`, () => timed("discover-src", "preflight", () => discover(rt, "from", opts.from), scanMeta));
    const tcp = [...new Set(expectedListeners(s0, startSetOf(s0)).filter((l) => l.proto === "tcp").map((l) => l.port))];
    const codes = await doStep(`HTTP probe of ${tcp.length} source TCP port(s) (GET /, read-only)`, () => probeHttp(rt, "from", tcp));
    for (const l of s0.listeners) if (l.proto === "tcp" && codes[l.port]) l.http = codes[l.port];
    const mp = manifestPath ?? path.join(base, `${ts}-manifest.json`);
    write(mp, serializeManifest(s0));
    const back = read(mp);
    await doVerify("manifest saved and reads back as the same HostManifest", () => (back && JSON.stringify(parseManifest(back)) === JSON.stringify(s0) ? true : "round-trip mismatch"));
    result.manifestPath = mp;
    state.manifest = mp;
    log(`manifest: ${mp}`);
    return s0;
  };
  const discoverDest = () => doStep(`discover dest ${opts.to} (read-only)`, () => timed("discover-dest", "preflight", () => discover(rt, "to", opts.to), scanMeta));
  if ((stages.includes("preflight") || !src) && !sameTarget) [src, dest] = await Promise.all([discoverSrc(), discoverDest()]);
  else if (stages.includes("preflight") || !src) {
    src = await discoverSrc();
    dest = { ...src, target: opts.to };
    log(`  --from and --to are the same host: one scan serves both`);
  } else dest = sameTarget ? { ...src, target: opts.to } : await discoverDest();
  if (!src || !dest) throw new Failure("discovery returned nothing");
  if (!opts.dryRun) {
    const dmp = path.join(sDir, `${ts}-dest-manifest.json`);
    write(dmp, serializeManifest(dest));
    state.destManifest = dmp;
  }
  result.src = src;
  result.dest = dest;
  state.fromIp = src.host.ip;
  state.toIp = dest.host.ip;

  // ---- link probe (read-only half: ping + dest CDN); the SSH throughput half runs once the migration key exists
  const probeOn = opts.probeLink === true || (opts.probeLink === "auto" && !opts.dryRun);
  let link: LinkProbe | undefined = state.link;
  if (stages.includes("preflight") && probeOn && dest.host.ip) {
    link = await doStep("link probe: ping source -> dest, dest -> Cloudflare CDN (read-only, ~2 s)", () =>
      timed("link-probe", "preflight", () => probePreflightLink(rt, dest!.host.ip, { cdnOn: "to", ping: src!.host.ip !== dest!.host.ip }), (l) => ({ bytes: l.cdnMBps ? 20e6 : 0, method: "ping x5 + 20 MB CDN download", findings: [`rtt ${l.rttMs ?? "?"} ms, CDN ${l.cdnMBps?.toFixed(1) ?? "?"} MB/s`] })),
    );
    state.link = link;
  } else if (stages.includes("preflight")) log(`  link probe skipped (${opts.probeLink === false ? "--no-probe-link" : "--dry-run; --probe-link runs it"}): ETAs use ${rateText(link)}`);
  result.link = link;

  // ---- copy flags: smart defaults decided now, or the ones sync ran with on a resume (cutover must leave out what sync left out)
  const rows = classifyManifest(src);
  let flags: CopyFlags;
  let notes: string[] = [];
  const useSaved = !!state.flags && !stages.includes("sync") && !opts.explicit.length;
  if (useSaved) {
    flags = { cold: "include", skipToolchains: false, ...state.flags! };
    log(`using the copy flags sync ran with (${describeFlags(flags)}) from ${stateFile}`);
  } else ({ flags, notes } = resolveCopyFlags(rows, opts, link));
  const toUser = destUser(opts.to) || dest.host.adminUser;
  const ctx: Ctx = {
    opts,
    src,
    dest,
    fromIp: src.host.ip,
    toIp: dest.host.ip,
    toUser,
    startSet: mergeStartSets(startSetOf(src), state.stoppedOnSource),
    ...(deps.ownerPubKey ? { ownerPubKey: deps.ownerPubKey } : {}),
    flags,
    streams: streamsFor(link?.rttMs),
    ...(link ? { link } : {}),
  };
  rt.ctx = ctx;
  const reresolve = () => {
    if (useSaved || opts.skipSteam !== "auto") return;
    const next = resolveCopyFlags(rows, opts, ctx.link).flags;
    if (next.skipSteam !== ctx.flags.skipSteam) log(`  link measured: Steam depots now ${next.skipSteam ? "re-downloaded on the dest" : `copied over the link (CDN ${ctx.link?.cdnMBps?.toFixed(0)} MB/s < link ${ctx.link?.linkMBps?.toFixed(0)} MB/s)`}`);
    ctx.flags = next;
  };
  const skip = planSkips(src, flags, rows);
  result.skip = skip;
  result.flags = flags;
  result.smartNotes = notes;
  result.streams = ctx.streams;
  result.payload = payloadOf(src, { from: opts.from, to: opts.to, ...flags, cold: flags.cold ?? "include", skipToolchains: !!flags.skipToolchains }, link);
  result.findings = result.payload ? advisorFindings(result.payload) : [];
  result.headroom = checkDiskHeadroom(src, dest, MARGIN_BYTES, skip.notStoredBytes);
  result.ufw = ufwCommands(src.ufw.rules, src.ufw.defaults, { enable: src.ufw.active });

  // ---- routing defaults: DNS zones from the Caddyfile, ~/.ssh/config when --from is the alias for the old IP
  const sshConfigPath = deps.sshConfigPath ?? path.join(HOME, ".ssh", "config");
  const aliasHost = sshAliasHostName(read(sshConfigPath) ?? "", opts.from);
  const updateSsh = opts.updateSshConfig === "auto" ? !!aliasHost && aliasHost === ctx.fromIp : opts.updateSshConfig;
  const dnsZones = opts.dnsZone ? [opts.dnsZone] : opts.noDns ? [] : dnsZonesFromSites(src.caddySites ?? []);
  result.dnsZones = dnsZones;
  result.updateSshConfig = updateSsh;

  if (stages.includes("preflight")) {
    log(summarizeManifest(src, dest, result.headroom, result.ufw));
    log(result.payload ? `\n${formatPayload(result.payload)}` : "payload breakdown: the source manifest has no /srv scan (captured before 2026-12-09); re-run preflight");
    if (notes.length) log(`Smart defaults:\n${notes.map((n) => `  ${n}`).join("\n")}`);
    log(`Link: ${link?.rttMs !== undefined ? `rtt ${link.rttMs} ms -> ${ctx.streams} parallel streams` : `rtt not measured -> ${ctx.streams} streams`}${link?.cdnMBps ? `; dest pulls ${link.cdnMBps.toFixed(0)} MB/s from Cloudflare's CDN` : ""}`);
    log(`Routing: DNS ${dnsZones.length ? `${dnsZones.join(", ")} (${opts.dnsZone ? "--dns-zone" : "from the Caddyfile"})` : opts.noDns ? "off (--no-dns)" : "no zone found in the Caddyfile"}; ~/.ssh/config ${updateSsh ? `${opts.from} -> new IP${opts.updateSshConfig === "auto" ? ` (auto: ${opts.from} is ${ctx.fromIp})` : ""}` : `untouched${opts.updateSshConfig === "auto" ? ` (${opts.from} ${aliasHost ? `is ${aliasHost}, not ${ctx.fromIp}` : "is not an alias in it"})` : ""}`}`);
    if (result.findings.length) log(`Advisor:\n${result.findings.map((f) => `  - ${f}`).join("\n")}\n`);
    for (const w of skip.warnings) log(`warning: ${w}`);
    if (!result.headroom.ok && !flags.skipCaches && result.payload && checkDiskHeadroom(src, dest, MARGIN_BYTES, skip.notStoredBytes + result.payload.totals.cache).ok)
      result.headroom.message += " (fits without --include-caches)";
    await doNeed("both hosts have a public IPv4", () => (ctx.fromIp && ctx.toIp ? true : `from=${ctx.fromIp || "?"} to=${ctx.toIp || "?"}`));
    await doNeed("source and dest run the same Ubuntu release (apt repos are copied as-is)", () => (src!.host.codename === dest!.host.codename ? true : `${src!.host.codename} vs ${dest!.host.codename}`));
    await doNeed("no UID/GID clash on the dest", () => checkIdCollisions(src!, dest!).join("; ") || true);
    await doNeed(`dest disk ${result.headroom.message}`, () => (result.headroom!.ok ? true : result.headroom!.message));
    if (!opts.dryRun) await doNeed("--from and --to are different machines", () => (ctx.fromIp !== ctx.toIp ? true : `both are ${ctx.fromIp}`));
  } else if (!opts.dryRun) {
    await doNeed("--from and --to are different machines", () => (ctx.fromIp !== ctx.toIp ? true : `both are ${ctx.fromIp}`));
  }

  const mark = (s: Stage, ok: boolean) => {
    if (opts.dryRun) return;
    if (s === "sync") state.flags = { ...ctx.flags, excludes: [...ctx.flags.excludes] };
    state.history.push({ stage: s, at: new Date().toISOString(), ok });
    if (ok && !state.done.includes(s)) state.done.push(s);
    saveState();
  };
  if (stages.includes("preflight")) {
    result.plan.push({ stage: "preflight", actions: [] });
    record({ stage: "preflight", ms: clock() - t0Pre, files: filesIn(src), floorMs: (filesIn(src) / SCAN_FILES_PER_SEC) * 1000 + (link?.cdnMBps ? 1000 : 0), method: sameTarget ? "one scan (same host)" : "source || dest discovery", findings: result.findings.slice(0, 3) });
    mark("preflight", true);
  }

  const seq = async (acts: Action[], label: string) => {
    for (const x of acts) await doStep(`[${label}] ${x.title}`, () => runAction(rt, x));
  };
  const sent = () => {
    const sk = planSkips(src!, ctx.flags, rows);
    return { sk, bytes: Math.max(0, src!.srv.bytes - sk.savedBytes), files: Math.max(0, filesIn(src!) - sk.sync.reduce((a, p) => a + filesIn(src!, p), 0)) };
  };
  const dataMeta = (): Meta => {
    const s = sent();
    return {
      bytes: s.bytes,
      files: s.files,
      floorMs: (s.bytes / rateOf(ctx.link)) * 1000,
      method: `${ctx.streams} rsync streams${s.sk.traps.length ? ` + ${s.sk.traps.length} tar|zstd trap(s)` : ""}`,
      findings: [`${gbs(s.sk.savedBytes)} not sent now`, ...(s.sk.traps.length ? [`traps: ${s.sk.traps.map((t) => t.path).join(", ")}`] : [])],
    };
  };
  const rttFloor = (n: number) => n * 3 * (ctx.link?.rttMs ?? 30);
  const overlap = stages.includes("bootstrap") && stages.includes("sync");

  for (const stage of stages.filter((s) => s !== "preflight")) {
    if (stage === "sync" && overlap) continue; // ran inside bootstrap's pipeline
    if (stage === "routing") {
      const acts = routingActions(ctx, result, deps, { read, write }, { dnsZones, updateSsh, explicitZone: !!opts.dnsZone, sshConfigPath });
      result.plan.push({ stage, actions: acts.map((x) => ({ where: x.where, title: x.title, mutating: x.mutating })) });
      await timed("routing", undefined, () => seq(acts, "routing"), () => ({ method: `${dnsZones.length} DNS zone(s), ssh config ${updateSsh ? "on" : "off"}, catalog` }));
      if (!opts.dryRun) await doVerify("routing changes applied", () => true);
      mark(stage, true);
      continue;
    }
    if (stage === "verify") {
      const cold = coldActions(ctx);
      result.plan.push({ stage, actions: [{ where: "to", title: "check units, containers, ports, HTTP; ping from here", mutating: false }, ...cold.map((x) => ({ where: x.where, title: x.title, mutating: x.mutating }))] });
      if (opts.dryRun) {
        log(`  dry-run: verify would check ${ctx.startSet.system.length} system units, ${ctx.startSet.user.length} user units, ${ctx.startSet.containers.length} containers, ${expectedListeners(src, ctx.startSet).length} ports on ${ctx.toIp} (waiting up to ${opts.verifyWait} s for ports of running units to bind)`);
        for (const x of cold) await runAction(rt, x);
        continue;
      }
      const vrows = await doStep("[verify] units, containers, ports, HTTP on the dest", () => timed("verify", undefined, () => verifyDest(rt), (r) => ({ method: "systemctl/docker/ss/curl on the dest", findings: r.filter((x) => !x.ok).map((x) => `FAIL ${x.what}`) })));
      result.checks = vrows;
      log(`\n${formatChecks(vrows)}\n`);
      const bad = vrows.filter((r) => !r.ok);
      await doVerify(`every migrated service is up on ${ctx.toIp} (${vrows.length - bad.length}/${vrows.length})`, () => (bad.length ? bad.map((b) => b.what).join(", ") : true));
      mark(stage, true);
      if (cold.length && !state.coldDone) {
        const sk = planSkips(src, ctx.flags, rows);
        await timed("cold-sync", "verify", () => seq(cold, "cold"), () => ({ bytes: sk.deferredBytes, files: sk.deferred.reduce((a, p) => a + filesIn(src!, p), 0), floorMs: (sk.deferredBytes / rateOf(ctx.link)) * 1000, method: "dormant subtrees after verify", findings: sk.deferred }));
        state.coldDone = true;
        saveState();
      }
      continue;
    }
    if (stage === "bootstrap" && overlap) {
      // bootstrap-fast, then system setup || warm /srv copy || steamcmd/clones/volumes, then the small "after" steps.
      const parent = "bootstrap+sync";
      const t0 = clock();
      const b0 = planBranches(ctx);
      result.plan.push({ stage: "bootstrap", actions: [...b0.fast, ...b0.setup].map((x) => ({ where: x.where, title: x.title, mutating: x.mutating })) });
      try {
        await timed("bootstrap-fast", parent, () => seq(b0.fast, "bootstrap-fast"), () => ({ floorMs: rttFloor(b0.fast.length), method: `${b0.fast.length} ssh sessions: logins, keys, rsync/zstd` }));
        const probe = linkProbeAction(ctx);
        await timed("link-probe-ssh", parent, () => seq([probe], "sync"), () => ({ bytes: opts.dryRun ? 0 : LINK_PROBE_BYTES, method: "32 MB over the migration key", findings: ctx.link?.linkMBps ? [`${ctx.link.linkMBps.toFixed(1)} MB/s`] : [] }));
        reresolve();
        const b = planBranches(ctx);
        result.plan.push({ stage: "sync", actions: [...b.data0, ...b.data, ...b.fetch, ...b.after].map((x) => ({ where: x.where, title: x.title, mutating: x.mutating })) });
        const setupP = timed("setup", parent, () => seq(b.setup, "setup"), () => ({ method: `${b.setup.length} steps (apt, /usr/local, UFW...) beside the copy` }));
        const data0P = seq(b.data0, "sync");
        const dataP = data0P.then(() => timed("warm-sync", parent, () => seq(b.data, "sync"), dataMeta));
        const fetchP = Promise.all([setupP, data0P]).then(() => timed("fetch", parent, () => seq(b.fetch, "fetch"), () => ({ method: "steamcmd / git clone / Docker volumes after setup" })));
        const settled = await Promise.allSettled([setupP, dataP, fetchP]);
        const failed = settled.find((x): x is PromiseRejectedResult => x.status === "rejected");
        if (failed) throw failed.reason;
        await timed("after", parent, () => seq(b.after, "sync"), () => ({ method: "overlay, system config, IP rewrite, image pulls" }));
        const dm = dataMeta();
        record({ stage: parent, ms: clock() - t0, bytes: dm.bytes, files: dm.files, floorMs: dm.floorMs, method: "fast, then setup || copy || fetch", findings: dm.findings });
        if (!opts.dryRun) await doVerify("bootstrap + warm sync finished every step", () => true);
        mark("bootstrap", true);
        mark("sync", true);
      } catch (e) {
        mark("bootstrap", false);
        throw e;
      }
      continue;
    }
    try {
      // Before anything stops: remember what ran, so a later re-preflight of a quiesced source still starts it all on the dest.
      if (stage === "cutover" && !opts.dryRun && !opts.keepSourceRunning) {
        state.stoppedOnSource = mergeStartSets(ctx.startSet, state.stoppedOnSource);
        saveState();
      }
      if (stage === "sync") {
        const pre = [...keyActions(ctx, stage), linkProbeAction(ctx)];
        const t0 = clock();
        await seq(pre, stage);
        reresolve();
        const b = planBranches(ctx);
        const acts = [...b.data0, ...b.data, ...b.fetch, ...b.after];
        result.plan.push({ stage, actions: [...pre, ...acts].map((x) => ({ where: x.where, title: x.title, mutating: x.mutating })) });
        await timed("warm-sync", "sync", () => seq([...b.data0, ...b.data], stage), dataMeta);
        await seq([...b.fetch, ...b.after], stage);
        const dm = dataMeta();
        record({ stage: "sync", ms: clock() - t0, bytes: dm.bytes, files: dm.files, floorMs: dm.floorMs, method: "standalone sync", findings: dm.findings });
      } else {
        const acts = planStage(ctx, stage);
        result.plan.push({ stage, actions: acts.map((x) => ({ where: x.where, title: x.title, mutating: x.mutating })) });
        await timed(stage, undefined, () => seq(acts, stage), () => (stage === "bootstrap" ? { floorMs: null, method: "fast + setup in series (--stage bootstrap alone)" } : { method: `${ctx.streams} rsync --delete streams, stop/start services` }));
      }
      if (!opts.dryRun) await doVerify(`${stage} finished every step`, () => true);
      mark(stage, true);
    } catch (e) {
      mark(stage, false);
      throw e;
    }
  }

  if (opts.dryRun) {
    const planPath = path.join(base, `${ts}-plan.sh`);
    write(planPath, `# compute migrate --from ${opts.from} --to ${opts.to} --dry-run (${now.toISOString()})\n# Nothing below ran. Each block is what that step would run on the named host.\n\n${rt.plan.join("\n")}\n`);
    result.planPath = planPath;
    log(`dry-run plan (${rt.plan.length} mutating steps, none run): ${planPath}`);
  }
  return result;
}

export const describeFlags = (f: CopyFlags) =>
  [f.skipCaches ? "caches skipped" : "caches copied", f.skipSteam ? "Steam from Steam" : "Steam copied", f.recloneClean ? "clean repos re-cloned" : "repos copied", `cold ${f.cold ?? "include"}`, f.skipToolchains ? "toolchains skipped" : "toolchains copied", ...f.excludes.map((e) => `--exclude ${e}`)].join(", ");

/** Catalog offer to mark current: --catalog-offer, else the one whose id/plan/notes/url/tags name the new IP. */
export function findCatalogOffer(offers: any[], ip: string, id?: string): any | null {
  if (id) return offers.find((o) => o?.id === id) ?? null;
  const re = new RegExp(`(^|[^\\d.])${ip.replace(/\./g, "\\.")}($|[^\\d])`);
  return offers.find((o) => re.test([o?.id, o?.plan, o?.notes, o?.url, ...(o?.tags ?? [])].join(" "))) ?? null;
}

function routingActions(ctx: Ctx, result: MigrationResult, deps: Deps, io: { read: (p: string) => string | null; write: (p: string, s: string) => void }, r: { dnsZones: string[]; updateSsh: boolean; explicitZone: boolean; sshConfigPath: string }): Action[] {
  const a: Action[] = [];
  const { opts } = ctx;
  if (ctx.fromIp === ctx.toIp) {
    a.push({ stage: "routing", where: "local", title: `nothing to route: --from and --to are the same IP (${ctx.toIp})`, mutating: false, run: async () => {} });
    return a;
  }
  result.dns = [];
  for (const zoneName of r.dnsZones) {
    a.push({
      stage: "routing",
      where: "local",
      title: `Cloudflare ${zoneName}: A records ${ctx.fromIp} -> ${ctx.toIp}`,
      mutating: false, // reads always; writes guarded inside on dry-run
      run: async (rt) => {
        const token = (deps.cfToken ?? defaultCfToken)();
        if (!token) {
          if (r.explicitZone) throw new Failure("no Cloudflare token: set CLOUDFLARE_API_TOKEN or create ~/.config/cloudflare/alchemy-token", 2);
          rt.log(`  DNS ${zoneName}: no Cloudflare token (CLOUDFLARE_API_TOKEN or ~/.config/cloudflare/alchemy-token): skipped`);
          return;
        }
        const cf = deps.cfFetch ?? cfFetcher(token);
        const zones = await cf("GET", `/zones?name=${encodeURIComponent(zoneName)}`);
        const zone = zones?.result?.[0];
        if (!zone) {
          if (r.explicitZone) throw new Failure(`Cloudflare zone ${zoneName} not found for this token`, 2);
          rt.log(`  DNS ${zoneName}: not a zone this Cloudflare token sees (from the Caddyfile): skipped`);
          return;
        }
        const recs: DnsRecord[] = [];
        for (let page = 1; ; page++) {
          const res = await cf("GET", `/zones/${zone.id}/dns_records?type=A&per_page=500&page=${page}`);
          recs.push(...(res?.result ?? []));
          if (!res?.result_info || page >= res.result_info.total_pages) break;
        }
        const ups = planDnsUpdates(recs, ctx.fromIp, ctx.toIp);
        result.dns!.push(...ups);
        for (const u of ups) rt.log(`  DNS ${u.name}: ${u.before} -> ${u.after}${u.proxied ? " (proxied, kept)" : ""}`);
        if (!ups.length) rt.log(`  DNS: no A record in ${zoneName} points at ${ctx.fromIp}`);
        if (opts.dryRun) {
          rt.plan.push(`# [routing] (local) Cloudflare PATCH ${ups.length} A record(s): ${ups.map((u) => u.name).join(", ")}`);
          return;
        }
        if (!ups.length) return;
        const rollback = path.join(deps.migrationsDir ?? migrationsDir(), `${(deps.now?.() ?? new Date()).toISOString().replace(/[:.]/g, "-").slice(0, 19)}-dns-rollback-${slug(zoneName)}.json`);
        io.write(rollback, `${JSON.stringify({ zone: zone.name, zoneId: zone.id, records: ups.map((u) => ({ id: u.id, name: u.name, restore: u.before })) }, null, 2)}\n`);
        rt.log(`  rollback saved: ${rollback}`);
        for (const u of ups) await cf("PATCH", `/zones/${zone.id}/dns_records/${u.id}`, { content: u.after });
        const after = await cf("GET", `/zones/${zone.id}/dns_records?type=A&per_page=500`);
        const still = (after?.result ?? []).filter((x: DnsRecord) => ups.some((u) => u.id === x.id) && x.content !== ctx.toIp);
        if (still.length) throw new Failure(`DNS records not updated: ${still.map((x: DnsRecord) => x.name).join(", ")}`, 3);
      },
    });
  }
  if (r.updateSsh) {
    const file = r.sshConfigPath;
    a.push({
      stage: "routing",
      where: "local",
      title: `~/.ssh/config HostName ${ctx.fromIp} -> ${ctx.toIp} (+ Host ${oldServerAlias(opts.from)})`,
      mutating: false,
      run: async (rt) => {
        const cur = io.read(file) ?? "";
        const oldAlias = oldServerAlias(opts.from);
        const up = updateSshConfig(cur, ctx.fromIp, ctx.toIp, { alias: oldAlias, user: ctx.src.host.adminUser, date: (deps.now?.() ?? new Date()).toISOString().slice(0, 10) });
        result.sshConfig = { changed: up.changed, aliasAdded: up.aliasAdded };
        rt.log(`  ssh config: ${up.changed} HostName line(s) to change, ${oldAlias} ${up.aliasAdded ? "to add" : "already there"}`);
        if (opts.dryRun || (!up.changed && !up.aliasAdded)) {
          if (opts.dryRun) rt.plan.push(`# [routing] (local) rewrite ${file}: ${up.changed} HostName line(s), ${oldAlias} ${up.aliasAdded ? "added" : "kept"}`);
          return;
        }
        const bak = `${file}.bak.${(deps.now?.() ?? new Date()).toISOString().replace(/[:.]/g, "-").slice(0, 19)}`;
        io.write(bak, cur);
        io.write(file, up.text);
        rt.log(`  wrote ${file} (backup ${bak})`);
        const vps = path.join(import.meta.dir, "vps.mjs");
        const code = (deps.runLocal ?? defaultRunLocal)(["node", vps, "--install"]);
        if (code !== 0) throw new Failure(`node ${vps} --install exited ${code}`);
        // Restart any persistent Windows SSH tunnel (e.g. "\vps T3 tunnel") so the linked T3 server immediately follows the new IP.
        if (process.platform === "win32" && !deps.runLocal) {
          const ps = `Get-ScheduledTask -ErrorAction SilentlyContinue | Where-Object { $_.TaskName -match 'vps|t3.*tunnel' -and $_.State -eq 'Running' } | ForEach-Object { Stop-ScheduledTask -TaskName $_.TaskName -ErrorAction SilentlyContinue; Start-ScheduledTask -TaskName $_.TaskName -ErrorAction SilentlyContinue; $_.TaskName }`;
          const r = spawnSync("powershell", ["-NoProfile", "-Command", ps], { encoding: "utf8" });
          const restarted = (r.stdout || "").trim().split(/\r?\n/).filter(Boolean);
          if (restarted.length) rt.log(`  restarted local tunnel task(s): ${restarted.join(", ")}`);
        }
      },
    });
  }
  a.push({
    stage: "routing",
    where: "local",
    title: `Host registry: promote ${ctx.toIp} active & mark ${ctx.fromIp} pending-cancel (best effort)`,
    mutating: false,
    run: async (rt) => {
      if (opts.dryRun) {
        rt.plan.push(`# [routing] (local) update ~/.compute-fleet/hosts.json (${opts.from}: ${ctx.fromIp} -> ${ctx.toIp})`);
        return;
      }
      if (deps.runLocal) return; // test harness with mocked local runner: never touch real ~/.compute-fleet/hosts.json
      try {
        const { recordMigrationCutover } = await import("./hosts.ts");
        const rec = recordMigrationCutover({ fromIp: ctx.fromIp, toIp: ctx.toIp, fromAlias: opts.from });
        for (const line of rec.text.split(/\r?\n/).filter(Boolean)) rt.log(`  hosts: ${line}`);
      } catch (e) {
        rt.log(`  hosts: not updated (${(e as Error).message.slice(0, 160)})`);
      }
    },
  });
  a.push({
    stage: "routing",
    where: "local",
    title: `Fleet Hub catalog: mark the offer for ${ctx.toIp} current with its measured ping (best effort)`,
    mutating: false,
    run: async (rt) => {
      const note = (s: string, updated = false, offer?: string) => {
        result.catalog = { updated, note: s, ...(offer ? { offer } : {}) };
        rt.log(`  catalog: ${s}`);
      };
      try {
        const api = deps.catalog === undefined ? await defaultCatalog() : deps.catalog;
        if (!api) return note("no hub config (~/.compute-fleet/hub.json): not updated");
        const offer = findCatalogOffer(await api.list(), ctx.toIp, opts.catalogOffer);
        if (!offer) return note(opts.catalogOffer ? `no offer ${opts.catalogOffer}` : `no offer names ${ctx.toIp}: pass --catalog-offer <id> (ids: compute catalog --json) or add the IP to its notes`);
        if (offer.isCurrent) return note(`${offer.id} is already current`, false, offer.id);
        const ms = await (deps.ping ?? defaultPing)(ctx.toIp);
        const body = { isCurrent: true, stock: "current", ...(ms !== null ? { pingMs: Math.round(ms), pingMeasured: true } : {}), checkedAt: (deps.now?.() ?? new Date()).toISOString() };
        if (opts.dryRun) {
          rt.plan.push(`# [routing] (local) Fleet Hub catalog PATCH ${offer.id} ${JSON.stringify(body)}`);
          return note(`would mark ${offer.id} current${ms !== null ? ` (ping ${Math.round(ms)} ms)` : ""}`, false, offer.id);
        }
        await api.patch(offer.id, body);
        note(`${offer.id} marked current${ms !== null ? ` (ping ${Math.round(ms)} ms)` : ""}`, true, offer.id);
      } catch (e) {
        note(`not updated (${(e as Error).message.slice(0, 160)})`);
      }
    },
  });
  return a;
}

/** The Fleet Hub catalog through hub.mjs, or null when this machine has no hub config. */
async function defaultCatalog(): Promise<CatalogApi | null> {
  const hub = await import("./hub.mjs");
  const cfg = hub.loadHubConfig();
  if (!cfg) return null;
  return { list: () => hub.listCatalog(cfg), patch: (id, body) => hub.hubFetch(cfg, `/api/catalog/${encodeURIComponent(id)}`, { method: "PATCH", body: JSON.stringify(body) }) };
}

// ---------------------------------------------------------------- advise: a read-only look at one host

export type Advice = { host: HostManifest; payload: Payload | null; findings: string[]; cold: ColdInfo[]; traps: Trap[]; scanMs: number; link?: LinkProbe; times?: ReturnType<typeof projectTimes>; perf: PerfRow[] };
/** Discovery + classification + traps + dormant users + projected times for one host. Nothing on the host changes. */
export async function adviseHost(opts: MigrateOptions, deps: Deps): Promise<Advice> {
  const log = deps.log ?? ((l: string) => process.stderr.write(`${l}\n`));
  const clock = deps.clock ?? (() => performance.now());
  const rt: Runtime = { ctx: undefined as unknown as Ctx, runner: deps.runner, captures: {}, log, plan: [], deps, results: {} };
  const t0 = clock();
  const host = await discover(rt, "from", opts.adviseHost);
  const scanMs = clock() - t0;
  const probe = opts.probeLink !== false;
  const link = probe ? await probePreflightLink(rt, host.host.ip, { cdnOn: "from", ping: false }) : undefined;
  const payload = payloadOf(host, { ...opts, from: opts.adviseHost, to: "ubuntu@<new-ip>" }, link);
  const cold = host.srvScan && host.activity ? coldDirs(host.srvScan, activityOf(host)) : [];
  const now = deps.now?.() ?? new Date();
  const base = { run: now.toISOString().replace(/[:.]/g, "-").slice(0, 19), ts: now.toISOString(), from: opts.adviseHost, to: "(advise)" };
  const perf = [perfRow(base, { stage: "advise-scan", ms: scanMs, files: filesIn(host), floorMs: (filesIn(host) / SCAN_FILES_PER_SEC) * 1000, method: "one read-only discovery pass", findings: [`${filesIn(host).toLocaleString("en-US")} files`, ...(host.scanTimings?.length ? [`slowest: ${slowest(host)}`] : [])] })];
  const appendFn = deps.appendText ?? ((p: string, s: string) => (mkdirSync(path.dirname(p), { recursive: true }), appendFileSync(p, s)));
  try {
    appendFn(path.join(deps.migrationsDir ?? migrationsDir(), PERF_FILE), perf.map((r) => `${JSON.stringify(r)}\n`).join(""));
  } catch {}
  return { host, payload, findings: payload ? advisorFindings(payload) : [], cold, traps: payload?.skip.traps ?? [], scanMs, ...(link ? { link } : {}), ...(payload ? { times: projectTimes(payload) } : {}), perf };
}
export function formatAdvice(a: Advice): string {
  const h = a.host;
  const L = [`advise ${h.target} ${h.host.ip} (${h.host.hostname}): ${h.host.os}, ${h.host.cores} cores, ${gbs(h.host.memBytes)} RAM; read-only scan ${(a.scanMs / 1000).toFixed(1)} s, ${filesIn(h).toLocaleString("en-US")} files under /srv${h.scanTimings?.length ? ` (slowest: ${slowest(h)})` : ""}`];
  if (a.link?.cdnMBps) L.push(`CDN probe: ${a.link.cdnMBps.toFixed(1)} MB/s from Cloudflare (the box's internet pull: Steam, apt, Docker)`);
  if (!a.payload) return [...L, "no /srv scan in this manifest"].join("\n");
  L.push("", formatPayload(a.payload));
  if (a.cold.length) {
    L.push(`Dormant (no unit, user unit, process or container; nothing written for ${COLD_DAYS}+ days):`);
    for (const c of a.cold) L.push(`      ${gbs(c.bytes).padStart(8)}  ${c.path}${c.user ? ` (login ${c.user})` : ""}  newest file ${c.idleDays} days ago${c.files ? `, ${c.files.toLocaleString("en-US")} files` : ""}`);
  }
  if (!a.cold.length) L.push(`Dormant: none (every top-level /srv dir >= ${COLD_MIN_BYTES / MB} MB has a live unit/process/container or a file written in the last ${COLD_DAYS} days)`);
  if (a.findings.length) L.push("Recommendations:", ...a.findings.map((f) => `  - ${f}`));
  return L.join("\n");
}

// ---------------------------------------------------------------- perf: the ledger, one run at a time

export function perfCommand(opts: MigrateOptions, text: string | null): { out: string; code: number } {
  const rows = parsePerf(text ?? "");
  if (!rows.length) return { out: `no runs recorded yet (${path.join(migrationsDir(), PERF_FILE)}): every compute migrate / advise run adds rows`, code: 0 };
  const reports = Array.from({ length: opts.perfLast }, (_, i) => perfReport(rows, i)).filter((r): r is PerfReport => !!r);
  if (opts.json) return { out: JSON.stringify(reports, null, 2), code: 0 };
  return { out: reports.map(formatPerfReport).join("\n\n"), code: 0 };
}

/** Seconds between verify polls while game maps are still loading. */
export const VERIFY_POLL_SEC = 3;
const RUNNING = new Set(["active", "activating", "reloading"]);

/** One read-only look at the dest: unit/container states and listening ports, as check rows plus what is still booting. */
async function verifySnapshot(rt: Runtime): Promise<{ rows: CheckRow[]; booting: string[] }> {
  const { ctx } = rt;
  const ss = ctx.startSet;
  const exp = expectedListeners(ctx.src, ss);
  const userUnits = new Set(ss.user.map((x) => x.unit));
  // Every system unit that owns an expected port is asked too, so a dead caddy/docker fails at once instead of being waited on.
  const sysAsk = [...new Set([...ss.system, ...exp.map((l) => l.unit!).filter((u) => !userUnits.has(u))])];
  const script = `${sysAsk.map((u) => `echo "S ${u} $(systemctl is-active ${shq(u)})"`).join("\n")}
${ss.user.map((x) => `echo "U ${x.user}/${x.unit} $(systemctl --user -M ${shq(`${x.user}@`)} is-active ${shq(x.unit)} 2>/dev/null)"`).join("\n")}
${ss.containers.length ? `docker ps -a --format 'C {{.Names}} {{.State}}'` : ""}
ss -Hlntu | awk '{print "L "$1" "$5}'`;
  assertReadOnly(script);
  const r = await rt.runner("to", script, { mutating: false });
  const out = lines(r.out);
  const state = (k: string) => out.find((l) => l.startsWith(`${k} `))?.split(" ").pop() ?? "missing";
  const rows: CheckRow[] = [];
  const booting: string[] = [];
  for (const u of ss.system) {
    const st = state(`S ${u}`);
    rows.push({ what: `system ${u}`, ok: st === "active", detail: st });
    if (st === "activating" || st === "reloading") booting.push(u);
  }
  for (const x of ss.user) {
    const st = state(`U ${x.user}/${x.unit}`);
    rows.push({ what: `user ${x.user}: ${x.unit}`, ok: st === "active", detail: st });
    if (st === "activating" || st === "reloading") booting.push(`${x.user}/${x.unit}`);
  }
  for (const c of ss.containers) rows.push({ what: `container ${c}`, ok: state(`C ${c}`) === "running", detail: state(`C ${c}`) });
  const listening = new Set(out.filter((l) => l.startsWith("L ")).map((l) => l.split(" ")).map(([, proto, local]) => `${proto}/${local.slice(local.lastIndexOf(":") + 1)}`));
  const seen = new Set<string>();
  for (const l of exp) {
    const k = `${l.proto}/${l.port}`;
    if (seen.has(k)) continue;
    seen.add(k);
    const up = listening.has(k);
    rows.push({ what: `${l.proto} :${l.port} (${l.unit})`, ok: up, detail: up ? "listening" : "not listening" });
    if (!up) {
      const user = ss.user.find((x) => x.unit === l.unit);
      const st = user ? state(`U ${user.user}/${user.unit}`) : state(`S ${l.unit}`);
      // Its unit runs (a map still loading): worth waiting for. A failed or missing unit never binds: fail now.
      if (RUNNING.has(st)) booting.push(`${l.proto}:${l.port}`);
    }
  }
  return { rows, booting };
}

/**
 * Every unit, container and port that ran on the source is up on the dest. Ports of running units that are not bound yet
 * (ARK maps take 45-90 s to load) are polled every VERIFY_POLL_SEC up to --verify-wait, returning the moment all bind.
 */
async function verifyDest(rt: Runtime): Promise<CheckRow[]> {
  const { ctx } = rt;
  const sleep = rt.deps.sleep ?? ((ms: number) => Bun.sleep(ms));
  const polls = Math.ceil(ctx.opts.verifyWait / VERIFY_POLL_SEC);
  let snap = await verifySnapshot(rt);
  for (let i = 1; snap.booting.length && i <= polls; i++) {
    rt.log(`  still booting (${snap.booting.slice(0, 8).join(", ")}${snap.booting.length > 8 ? ` +${snap.booting.length - 8}` : ""}): ${(i - 1) * VERIFY_POLL_SEC}s of ${ctx.opts.verifyWait}s`);
    await sleep(VERIFY_POLL_SEC * 1000);
    snap = await verifySnapshot(rt);
  }
  if (snap.booting.length) rt.log(`  gave up after ${ctx.opts.verifyWait}s: ${snap.booting.join(", ")} still not up`);
  const rows = snap.rows;
  const exp = expectedListeners(ctx.src, ctx.startSet);
  const httpPorts = [...new Set(exp.filter((l) => l.proto === "tcp" && l.http && l.http > 0).map((l) => l.port))];
  const codes = await probeHttp(rt, "to", httpPorts);
  for (const p of httpPorts) rows.push({ what: `http 127.0.0.1:${p}`, ok: (codes[p] ?? 0) > 0, detail: `HTTP ${codes[p] ?? 0}` });
  const ms = await (rt.deps.ping ?? defaultPing)(ctx.toIp);
  rows.push({ what: `ping ${ctx.toIp} from here`, ok: ms !== null, detail: ms === null ? "no reply" : `${ms} ms avg` });
  return rows;
}

export function summarizeManifest(src: HostManifest, dest: HostManifest, head: Headroom, ufw: { commands: string[]; warnings: string[] }): string {
  const gb = (b: number) => `${(b / GB).toFixed(1)} GB`;
  const ss = startSetOf(src);
  const L: string[] = [];
  L.push(`source ${src.target} ${src.host.ip} (${src.host.hostname}): ${src.host.os}, ${src.host.cores} cores, ${gb(src.host.memBytes)} RAM, disk ${gb(src.host.disk.used)} used / ${gb(src.host.disk.size)}`);
  L.push(`dest   ${dest.target} ${dest.host.ip} (${dest.host.hostname}): ${dest.host.os}, ${dest.host.cores} cores, ${gb(dest.host.memBytes)} RAM, ${gb(dest.host.disk.avail)} free`);
  L.push(`logins (${src.users.length}): ${src.users.map((u) => `${u.name}[${u.uid}${u.linger ? ",linger" : ""}${u.groups.length ? `,+${u.groups.join("+")}` : ""}] ${gb(u.bytes)}`).join(", ")}`);
  L.push(`/srv total ${gb(src.srv.bytes)} (${src.srv.entries.map((e) => path.posix.basename(e.path)).join(", ")}); admin home ${gb(src.adminHomeBytes)}`);
  L.push(`system units: ${src.systemUnits.files.length} files (${src.systemUnits.files.map((f) => path.posix.basename(f)).join(", ")}), ${src.systemUnits.dropins.length} drop-ins, ${src.systemUnits.wants.length} enable links`);
  L.push(`  running: ${ss.system.join(", ") || "none"}`);
  for (const uu of src.userUnits) L.push(`user ${uu.user}: ${uu.files.length} unit files; running ${uu.units.filter((u) => u.active === "active").map((u) => u.name).join(", ") || "none"}${uu.transient.length ? `; transient (not migrated): ${uu.transient.join(", ")}` : ""}`);
  L.push(`docker: ${src.docker.projects.map((p) => `${p.name} [${p.services.join(",")}${p.dbService ? `; db ${p.dbService} dumped+restored` : ""}]`).join("; ") || "none"}; volumes ${src.docker.volumes.map((v) => `${v.name}${v.database ? "(db)" : ""}`).join(", ") || "none"} = ${gb(src.docker.volumeBytes)}`);
  L.push(`config: ${src.configs.systemPaths.join(", ")}; etc ${src.configs.etcFiles.join(", ")}; old-IP refs ${src.configs.oldIpRefs.join(", ") || "none"}`);
  L.push(`ufw: ${src.ufw.active ? "active" : "inactive"}, ${src.ufw.ruleLines} rule lines -> ${ufw.commands.length} commands${ufw.warnings.length ? ` (${ufw.warnings.length} warnings)` : ""}`);
  L.push(`/usr/local: ${src.usrLocal.entries.filter((e) => e.path.startsWith("/usr/local/bin/")).map((e) => path.posix.basename(e.path)).join(", ")} (${gb(src.usrLocal.bytes)})`);
  L.push(`apt: ${src.apt.manual.length} manual packages -> ${packagesToInstall(src.apt.manual).length} to install; repos ${src.apt.sources.map((s) => path.posix.basename(s)).join(", ")}; arch ${src.apt.foreignArchs.join(",") || "-"}`);
  L.push(`swap: ${src.swap.map((s) => `${s.name} ${gb(s.bytes)}`).join(", ") || "none"}`);
  const exp = expectedListeners(src, ss);
  L.push(`ports to verify: ${exp.length} (${[...new Set(exp.map((l) => `${l.proto}:${l.port}`))].slice(0, 40).join(" ")})`);
  const loose = src.listeners.filter((l) => !l.unit && l.port !== 22);
  if (loose.length) L.push(`not migrated (no service owns them; ssh forwards or hand-started): ${loose.map((l) => `${l.proto} ${l.addr}:${l.port}${l.user ? ` (${l.user} session)` : ""}`).join(", ")}`);
  L.push(`disk: ${head.message}`);
  return L.join("\n");
}

// ---------------------------------------------------------------- local defaults

function defaultCfToken(): string | null {
  if (process.env.CLOUDFLARE_API_TOKEN) return process.env.CLOUDFLARE_API_TOKEN;
  for (const f of [path.join(HOME, ".config", "cloudflare", "alchemy-token")]) if (existsSync(f)) return readFileSync(f, "utf8").trim();
  return null;
}
function cfFetcher(token: string) {
  return async (method: string, url: string, body?: unknown) => {
    const r = await fetch(`https://api.cloudflare.com/client/v4${url}`, { method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) });
    const j: any = await r.json().catch(() => ({}));
    if (!r.ok || j.success === false) throw new Failure(`Cloudflare ${method} ${url}: HTTP ${r.status} ${JSON.stringify(j.errors ?? j).slice(0, 300)}`);
    return j;
  };
}
async function defaultPing(ip: string): Promise<number | null> {
  const argv = process.platform === "win32" ? ["ping", "-n", "4", ip] : ["ping", "-c", "4", ip];
  const r = spawnSync(argv[0], argv.slice(1), { encoding: "utf8" });
  return parsePingAvg(`${r.stdout ?? ""}`);
}
function defaultRunLocal(argv: string[]): number {
  const r = spawnSync(argv[0], argv.slice(1), { stdio: "inherit" });
  return r.status ?? 1;
}

// ---------------------------------------------------------------- CLI

if (import.meta.main) {
  let o: MigrateOptions;
  try {
    o = parseMigrateArgs(process.argv.slice(2));
  } catch (e) {
    console.error(`compute migrate: ${(e as Error).message}\n\n${USAGE}`);
    process.exit(2);
  }
  if (o.help) {
    console.log(USAGE);
    process.exit(0);
  }
  if (o.command === "perf") {
    const f = path.join(migrationsDir(), PERF_FILE);
    const r = perfCommand(o, existsSync(f) ? readFileSync(f, "utf8") : null);
    console.log(r.out);
    process.exit(r.code);
  }
  if (o.command === "advise") {
    const log = (l: string) => process.stderr.write(`${l}\n`);
    const a = await adviseHost(o, { runner: sshRunner({ from: { target: o.adviseHost }, to: { target: o.adviseHost } }, () => {}), log });
    console.log(o.json ? JSON.stringify({ ...a, host: { target: a.host.target, ip: a.host.host.ip, hostname: a.host.host.hostname }, payload: a.payload && { ...a.payload, rows: a.payload.rows.map(({ repo, steam, ...r }) => r) } }, null, 2) : formatAdvice(a));
    process.exit(0);
  }
  if (o.manifest) o.manifest = path.resolve(o.manifest);
  const key = destKey(o.to, o.toKey);
  const pub = path.join(HOME, ".ssh", "vps.pub");
  const mDir = migrationsDir();
  mkdirSync(mDir, { recursive: true });
  process.chdir(mDir); // cli-kit keeps .runs/ here, never in a repo
  const log = (l: string) => process.stderr.write(`${l}\n`);
  await main(
    "compute-migrate",
    async () => {
      const r = await runMigration(o, {
        runner: sshRunner({ from: { target: o.from }, to: { target: o.to, ...(key ? { key } : {}) } }, log),
        log,
        ownerPubKey: existsSync(pub) ? readFileSync(pub, "utf8").trim() : null,
        kit: true,
      });
      if (o.dryRun) {
        for (const p of r.plan) log(`plan ${p.stage}: ${p.actions.length} step(s)${p.actions.length ? `\n${p.actions.map((x) => `    ${x.mutating ? "*" : " "} [${x.where}] ${x.title}`).join("\n")}` : ""}`);
        log("(* = changes a host; in --dry-run none of them ran)");
      }
    },
    { report: o.dryRun },
  );
}
