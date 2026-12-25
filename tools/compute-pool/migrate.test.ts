// Tests for compute migrate: UFW parsing/command generation, IP rewriting, ~/.ssh/config update, Cloudflare DNS planning,
// manifest discovery + round trip, disk/UID guards, stage plans (order, never destroying the source), the 6-bucket /srv classifier
// (state, cache, steam, clean-git, toolchain, cold) and its safety rules, small-file traps, smart defaults vs --full vs opt-outs,
// auto DNS zone and ssh-config, the overlapped bootstrap || sync pipeline, perf.jsonl + `perf`, `advise`, the catalog update,
// stdin safety of every generated ssh/rsync/tar, real local copies (rsync fan-out, and tar|zstd vs rsync on 2,500 small files)
// where Linux tools exist, verify's wait for loading maps, and whole runs against a fake SSH runner (--dry-run: zero mutations).
// Fixtures are synthetic: documentation IPs, example.com origins, no real data.
// @ts-ignore plain .mjs module
import "./test-env.mjs";
process.env.ISSUES_OFF = "1";
import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  activityOf,
  adviseHost,
  advisorFindings,
  assertReadOnly,
  bucketTotals,
  type CatalogApi,
  checkDiskHeadroom,
  checkIdCollisions,
  classifyManifest,
  classifySrvSubtrees,
  coldDirs,
  type Ctx,
  DISCOVERY_SCRIPT,
  dnsZonesFromSites,
  findCatalogOffer,
  formatAdvice,
  formatPayload,
  formatPerfReport,
  GB,
  type HostManifest,
  isCacheName,
  isToolchainPath,
  MB,
  mergeStartSets,
  parseDiscovery,
  parseLinkProbe,
  parseListeners,
  parseManifest,
  parseMigrateArgs,
  parsePerf,
  parsePingAvg,
  parseStageSpec,
  parseUfwDefaults,
  parseUfwRules,
  parseUnitRefs,
  payloadOf,
  perfCommand,
  perfReport,
  perfRow,
  planBranches,
  planDnsUpdates,
  planSkips,
  planStage,
  repoBlockers,
  resolveCopyFlags,
  rewriteIpInText,
  type Runner,
  runMigration,
  serializeManifest,
  skipList,
  smallFileTraps,
  srvCopyScript,
  sshAliasHostName,
  startSetOf,
  stopOrder,
  stopTiers,
  streamsFor,
  ufwCommands,
  oldServerAlias,
  updateSshConfig,
} from "./migrate.ts";
import { premise } from "../premise.mjs";
// Test timeouts in this file are hang backstops only: every wait inside ends on an event (exit, line, port, file), and pass/fail comes from those events, never from the clock.

const OLD = "203.0.113.10";
const NEW = "198.51.100.20";

const UFW_NUMBERED = `Status: active

     To                         Action      From
     --                         ------      ----
[ 1] 80/tcp                     ALLOW IN    Anywhere                   # web (certificates)
[ 2] OpenSSH                    ALLOW IN    Anywhere
[ 3] 7777:7778/udp              ALLOW IN    Anywhere                   # game
[ 4] 5432/tcp                   ALLOW IN    10.0.0.0/8                 # db from lan
[ 5] 9000/tcp                   DENY IN     Anywhere
[ 6] 80/tcp (v6)                ALLOW IN    Anywhere (v6)              # web (certificates)
[ 7] OpenSSH (v6)               ALLOW IN    Anywhere (v6)
[ 8] 7777:7778/udp (v6)         ALLOW IN    Anywhere (v6)              # game
[ 9] 9000/tcp (v6)              DENY IN     Anywhere (v6)
[10] 6000/udp (v6)              ALLOW IN    Anywhere (v6)              # the owner's v6-only
`;

describe("UFW", () => {
  const rules = parseUfwRules(UFW_NUMBERED);
  test("parses every numbered row, v4 and v6, with comments and sources", () => {
    expect(rules).toHaveLength(10);
    expect(rules[0]).toEqual({ to: "80/tcp", action: "allow", direction: "in", from: "any", v6: false, comment: "web (certificates)" });
    expect(rules[3]).toMatchObject({ to: "5432/tcp", from: "10.0.0.0/8", comment: "db from lan" });
    expect(rules[6]).toMatchObject({ to: "OpenSSH", v6: true, from: "any" });
    expect(rules[4]).toMatchObject({ action: "deny" });
  });
  test("commands: OpenSSH first, v6 twins folded, sources and comments kept, defaults then enable last", () => {
    const { commands, warnings } = ufwCommands(rules, { incoming: "deny", outgoing: "allow" });
    expect(warnings).toEqual([]);
    expect(commands[0]).toBe("ufw allow OpenSSH");
    expect(commands.filter((c) => c === "ufw allow OpenSSH")).toHaveLength(1);
    expect(commands).toContain("ufw allow 80/tcp comment 'web (certificates)'");
    expect(commands).toContain("ufw allow 7777:7778/udp comment 'game'");
    expect(commands).toContain("ufw allow in from 10.0.0.0/8 to any port 5432 proto tcp comment 'db from lan'");
    expect(commands).toContain("ufw deny 9000/tcp");
    expect(commands).toContain(`ufw allow in from ::/0 to any port 6000 proto udp comment 'the owner'\\''s v6-only'`);
    expect(commands.slice(-3)).toEqual(["ufw default deny incoming", "ufw default allow outgoing", "ufw --force enable"]);
    expect(commands).toHaveLength(9);
  });
  test("idempotent; OpenSSH added even when the source never had it; inactive firewall not enabled", () => {
    expect(ufwCommands(parseUfwRules(UFW_NUMBERED)).commands).toEqual(ufwCommands(rules).commands);
    expect(ufwCommands(parseUfwRules("[ 1] 443/tcp                    ALLOW IN    Anywhere"), {}, { enable: true }).commands).toEqual(["ufw allow OpenSSH", "ufw allow 443/tcp", "ufw --force enable"]);
    expect(ufwCommands(rules, {}, { enable: false }).commands).not.toContain("ufw --force enable");
    expect(parseUfwDefaults("Status: active\nDefault: deny (incoming), allow (outgoing), disabled (routed)")).toEqual({ active: true, defaults: { incoming: "deny", outgoing: "allow" } });
  });
});

describe("rewriteIpInText / updateSshConfig / planDnsUpdates", () => {
  test("IP rewrite: dotted and dashed forms, nothing else", () => {
    const caddy = `ark.${OLD.replace(/\./g, "-")}.sslip.io {\n}\n# ${OLD} direct\n# not: 1${OLD} ${OLD}0 ${OLD}.5 203.0.113.1 2${OLD.replace(/\./g, "-")}\n`;
    const r = rewriteIpInText(caddy, OLD, NEW);
    expect(r.count).toBe(2);
    expect(r.text).toContain(`ark.${NEW.replace(/\./g, "-")}.sslip.io`);
    expect(r.text).toContain(`# not: 1${OLD} ${OLD}0 ${OLD}.5 203.0.113.1 2${OLD.replace(/\./g, "-")}`);
    expect([rewriteIpInText(OLD, OLD, OLD).count, rewriteIpInText(`SQLite format 3\0 ${OLD}`, OLD, NEW).count]).toEqual([0, 0]); // a binary is left alone
  });
  const cfg = `# box\nHost vps ark t3\n    HostName ${OLD}\n    IdentityFile ~/.ssh/vps\n    IdentitiesOnly yes\n\nHost vps\n    User ubuntu\n\nHost other\n    HostName 192.0.2.7\n\nHost *\n    ConnectTimeout 15\n`;
  test("ssh config: HostName rewritten, Host <from>-old appended once, CRLF kept, idempotent", () => {
    const alias = oldServerAlias("box");
    expect([alias, oldServerAlias("ubuntu@192.0.2.7"), oldServerAlias("192.0.2.7")]).toEqual(["box-old", "old-server", "old-server"]);
    const r = updateSshConfig(cfg, OLD, NEW, { alias, date: "2026-12-09" });
    expect(r).toMatchObject({ changed: 1, aliasAdded: true });
    expect(r.text).toMatch(new RegExp(`Host box-old\\n    HostName ${OLD.replace(/\./g, "\\.")}\\n    User ubuntu\\n    IdentityFile ~/.ssh/vps`));
    expect(updateSshConfig(r.text, OLD, NEW, { alias })).toEqual({ text: r.text, changed: 0, aliasAdded: false });
    expect(updateSshConfig(cfg.replace(/\n/g, "\r\n"), OLD, NEW, { alias }).text).toContain("\r\nHost box-old\r\n");
    expect(updateSshConfig(cfg, OLD, NEW).text).toContain("\nHost old-server\n");
  });
  test("sshAliasHostName: the alias's HostName (first block that sets one), null for unknown aliases", () => {
    expect(sshAliasHostName(cfg, "vps")).toBe(OLD);
    expect(sshAliasHostName(cfg, "t3")).toBe(OLD);
    expect(sshAliasHostName(cfg, "other")).toBe("192.0.2.7");
    expect(sshAliasHostName(cfg, "nope")).toBeNull();
  });
  test("DNS: only A records equal to the old IP; proxied and TTL kept", () => {
    const recs = [
      { id: "1", type: "A", name: "games.example.com", content: OLD, proxied: false, ttl: 1 },
      { id: "3", type: "A", name: "else.example.com", content: "192.0.2.9" },
      { id: "4", type: "CNAME", name: "www.example.com", content: OLD },
      { id: "6", type: "A", name: "near.example.com", content: `${OLD}0` },
    ];
    expect(planDnsUpdates(recs, OLD, NEW)).toEqual([{ id: "1", name: "games.example.com", type: "A", before: OLD, after: NEW, proxied: false, ttl: 1 }]);
    expect(planDnsUpdates(recs, OLD, OLD)).toEqual([]);
  });
  test("dnsZonesFromSites: apex zones from Caddy site lines, most-named first; IPs, ports, sslip.io and snippets ignored", () => {
    expect(dnsZonesFromSites(["site.example.com, www.example.com {", "games.example.com {", `ark.${OLD.replace(/\./g, "-")}.sslip.io {`, ":8080 {", "(common) {", "http://shop.example.co.uk:8443 {", "*.wild.example.net {", "localhost {"])).toEqual(["example.com", "example.co.uk", "example.net"]);
    expect(dnsZonesFromSites([])).toEqual([]);
  });
});

// ---------------------------------------------------------------- a synthetic host, as the discovery script prints it

const NOW = new Date("2026-12-09T20:00:00Z");
const DAY = 86400;
const ago = (d: number) => Math.floor(NOW.getTime() / 1000) - d * DAY;
// [bytes, path, files, newest file N days ago]
const SCAN_DIRS: [number, string, number, number][] = [
  [65 * GB + 1821, "/srv", 900_000, 0],
  [60 * GB, "/srv/game", 800_000, 0],
  [30 * GB, "/srv/game/server", 20_000, 1],
  [29 * GB, "/srv/game/server/ShooterGame", 19_000, 1],
  [24 * GB, "/srv/game/server/ShooterGame/Content", 15_000, 30],
  [4 * GB, "/srv/game/server/ShooterGame/Saved", 500, 0],
  [8 * GB, "/srv/game/.cache", 300_000, 0],
  [6 * GB, "/srv/game/dev-build", 100_000, 2],
  [6 * GB, "/srv/game/dev-build/target", 100_000, 2],
  [5 * GB, "/srv/game/maps", 400, 3],
  [3 * GB, "/srv/game/tools", 60_000, 1],
  [GB, "/srv/game/tools/node_modules", 50_000, 1],
  [GB / 2, "/srv/game/tools/target", 5_000, 1],
  [2 * GB, "/srv/game/backups", 20, 1],
  [GB, "/srv/game/backups/cache", 10, 1],
  [2 * GB, "/srv/game/mods", 3_000, 1],
  [GB / 2, "/srv/game/mods/cache", 1_000, 1],
  [GB, "/srv/game/scratch", 200, 1],
  [GB, "/srv/game/tmp", 100, 1],
  [GB / 2, "/srv/game/localorigin", 100, 1],
  [GB / 4, "/srv/game/steamcmd", 300, 5],
  [GB, "/srv/game/.rustup", 20_000, 10],
  [GB, "/srv/game/.rustup/toolchains", 20_000, 10],
  [2 * GB, "/srv/agent", 40_000, 0],
  [0.75 * GB, "/srv/agent/.local", 30_000, 0],
  [0.75 * GB, "/srv/agent/.local/lib", 30_000, 0],
  [0.75 * GB, "/srv/agent/.local/lib/node_modules", 30_000, 0],
  [GB / 2, "/srv/agent/.compute-pool", 2_000, 0],
  [GB / 2, "/srv/agent/.compute-pool/jobs", 2_000, 0],
  [3 * GB, "/srv/old", 5_000, 40],
  [GB, "/srv/old/saves", 50, 40],
  [GB / 2, "/srv/old/.cache", 2_000, 40],
];
const SHA = "0123456789abcdef0123456789abcdef01234567";
const SCAN_GIT = [
  `R\t/srv/game/tools\tdir\tgame\thttps://example.com/tools.git\t0\t0\t0\tmain\t${SHA}`,
  "I\t/srv/game/tools\tnode_modules/",
  "I\t/srv/game/tools\ttarget/",
  `R\t/srv/game/mods\tdir\tgame\thttps://example.com/mods.git\t3\t0\t0\tmain\t${SHA}`,
  "I\t/srv/game/mods\tcache/",
  `R\t/srv/game/scratch\tdir\tgame\tgit@example.com:scratch.git\t0\t0\t0\tmain\t${SHA}`,
  "I\t/srv/game/scratch\t.env",
  "I\t/srv/game/scratch\tdata/",
  `R\t/srv/game/localorigin\tdir\tgame\t/srv/game/x.git\t0\t0\t0\tmain\t${SHA}`,
  `R\t/srv/game/tmp/wip\tdir\tgame\thttps://example.com/wip.git\t0\t2\t0\t\t${SHA}`,
].join("\n");
const SCAN_STEAM = "S\t/srv/game/server\t376030\tgame\tlinux\nC\t/srv/game/steamcmd/steamcmd.sh\tgame";
const UNIT_REFS = `Id=game-map@Island.service
User=game
WorkingDirectory=/srv/game/server
ExecStart={ path=/srv/game/server/ShooterGame/Binaries/Linux/Server ; argv[]=/srv/game/server/ShooterGame/Binaries/Linux/Server -log ; ignore_errors=no }

ExecStart={ path=/usr/bin/caddy ; argv[]=/usr/bin/caddy run ; ignore_errors=no }
Id=caddy.service
User=caddy
WorkingDirectory=!/`;

type Fx = { ip: string; avail?: number; users?: boolean; codename?: string; extraPasswd?: string; unitRefs?: string; procUsers?: string };
function discoveryOutput(o: Fx): string {
  const users = o.users !== false;
  const S = (name: string, body: string) => `\n@@${name}\n${body}`;
  const inspect = users
    ? JSON.stringify([
        { Name: "/web-db-1", Config: { Image: "mariadb:10.11", Labels: { "com.docker.compose.project": "web", "com.docker.compose.service": "db", "com.docker.compose.project.config_files": "/srv/web/compose.yml", "com.docker.compose.project.working_dir": "/srv/web" }, Env: ["MYSQL_ROOT_PASSWORD=secret"] }, State: { Status: "running" }, Mounts: [{ Type: "volume", Name: "web_db", Destination: "/var/lib/mysql" }] },
        { Name: "/web-app-1", Config: { Image: "example/app:1", Labels: { "com.docker.compose.project": "web", "com.docker.compose.service": "app", "com.docker.compose.project.config_files": "/srv/web/compose.yml", "com.docker.compose.project.working_dir": "/srv/web" } }, State: { Status: "running" }, Mounts: [{ Type: "volume", Name: "web_data", Destination: "/data" }, { Type: "bind", Source: "/srv/web/uploads", Destination: "/uploads" }] },
      ])
    : "";
  const vols = users
    ? JSON.stringify([
        { Name: "web_db", Mountpoint: "/var/lib/docker/volumes/web_db/_data", Labels: { "com.docker.compose.project": "web", "com.docker.compose.volume": "db" } },
        { Name: "web_data", Mountpoint: "/var/lib/docker/volumes/web_data/_data", Labels: { "com.docker.compose.project": "web", "com.docker.compose.volume": "data" } },
      ])
    : "";
  return [
    S("admin", "ubuntu"),
    S("hostname", users ? "old-box" : "new-box"),
    S("os", `Ubuntu 24.04.5 LTS\n${o.codename ?? "noble"}`),
    S("cores", "12"),
    S("mem", String(48 * GB)),
    S("disk", `${400 * GB} ${150 * GB} ${o.avail ?? 250 * GB}`),
    S("ip", o.ip),
    S("passwd", `root:x:0:0:root:/root:/bin/bash\nubuntu:x:1000:1000::/home/ubuntu:/bin/bash${users ? "\ngame:x:997:987::/srv/game:/bin/bash\nagent:x:993:984::/srv/agent:/bin/bash\nold:x:990:980::/srv/old:/bin/bash" : ""}${o.extraPasswd ?? ""}`),
    S("group", `root:x:0:\nubuntu:x:1000:\n${users ? "game:x:987:\nagent:x:984:\nold:x:980:\ndocker:x:983:agent\nsystemd-journal:x:999:game" : ""}`),
    S("linger", users ? "game\nagent\nubuntu" : ""),
    S("srvfiles", users ? "1821\t/srv/README.md" : ""),
    S("adminhome", String(300 * 2 ** 20)),
    S("akeys", users ? "/srv/game\n/srv/agent" : ""),
    S("idgroups", users ? "game game systemd-journal\nagent agent docker\nold old" : ""),
    S("sysunits", users ? "/etc/systemd/system/game-map@.service\n/etc/systemd/system/game-panel.service\n/etc/systemd/system/game-reclaim.timer\n/etc/systemd/system/game-reclaim.service\n/etc/systemd/system/vmtoolsd.service" : ""),
    S("sysdropins", users ? "/etc/systemd/system/game-map@Island.service.d/cores.conf" : ""),
    S("syswants", users ? "/etc/systemd/system/multi-user.target.wants\tgame-panel.service\t/etc/systemd/system/game-panel.service\n/etc/systemd/system/multi-user.target.wants\tcaddy.service\t/usr/lib/systemd/system/caddy.service\n/etc/systemd/system/timers.target.wants\tgame-reclaim.timer\t/etc/systemd/system/game-reclaim.timer" : ""),
    S("etcfiles", users ? "/etc/sysctl.d/10-console-messages.conf\n/etc/sysctl.d/99-game.conf\n/etc/sysctl.d/99-cloudimg-ipv6.conf\n/etc/tmpfiles.d/game-ksm.conf\n/etc/sudoers.d/50-agent\n/etc/sudoers.d/90-cloud-init-users\n/etc/sudoers.d/README" : ""),
    S("dpkgowned", "/etc/sysctl.d/10-console-messages.conf\n/etc/systemd/system/vmtoolsd.service"),
    S("sysstate", users ? "game-map@Island.service loaded active running Map Island\ngame-map@Desert.service loaded active running Map Desert\ngame-panel.service loaded active running Panel\ngame-reclaim.service loaded inactive dead Reclaim\ngame-reclaim.timer loaded active waiting Reclaim timer\nssh.service loaded active running OpenSSH\ncaddy.service loaded active running Caddy" : "ssh.service loaded active running OpenSSH"),
    S("sysenabled", users ? "game-map@.service static\ngame-panel.service enabled\ngame-reclaim.timer enabled\nssh.service enabled" : "ssh.service enabled"),
    S("userunits", users ? "agent\tF\t/srv/agent/.config/systemd/user/agent.service\nagent\tW\t/srv/agent/.config/systemd/user/default.target.wants\tagent.service\t/srv/agent/.config/systemd/user/agent.service\ngame\tF\t/srv/game/.config/systemd/user/watchd.service" : ""),
    S("userstate", users ? "agent\tagent.service loaded active running Agent\nagent\tdbus.socket loaded active running D-Bus\ngame\twatchd.service loaded active running Watch\ngame\tgame-test-stage.service loaded active running Test map (transient)" : ""),
    S("userenabled", users ? "agent\tagent.service enabled\ngame\twatchd.service enabled" : ""),
    S("syspaths", users ? "/etc/caddy\n/var/lib/caddy" : ""),
    S("ufwstatus", users ? UFW_NUMBERED : "Status: inactive"),
    S("ufwverbose", users ? "Status: active\nDefault: deny (incoming), allow (outgoing), deny (routed)" : "Status: inactive"),
    S("usrlocal", "f\t/usr/local/bin/bun\t\nl\t/usr/local/bin/compute\t/srv/agent/.local/lib/compute/compute.mjs"),
    S("usrlocalbytes", String(200 * 2 ** 20)),
    S("aptmanual", users ? "caddy\ndocker-ce\nlinux-virtual\ngrub-pc\nwine32:i386\njq\ncloud-init" : "openssh-server"),
    S("aptarch", users ? "i386" : ""),
    S("aptsources", users ? "/etc/apt/sources.list.d/docker.list\n/etc/apt/sources.list.d/ubuntu.sources" : "/etc/apt/sources.list.d/ubuntu.sources"),
    S("aptkeys", users ? "/etc/apt/keyrings/docker.asc\n/usr/share/keyrings/ubuntu-archive-keyring.gpg" : ""),
    S("swap", users ? `/swapfile file ${8 * GB}` : ""),
    S("fstabswap", users ? "/swapfile none swap sw 0 0" : ""),
    S("dockerroot", users ? "/var/lib/docker" : ""),
    S("dockerps", inspect),
    S("dockervol", vols),
    S("dockervolsize", users ? `web_db ${GB}\nweb_data ${2 * GB}` : ""),
    S(
      "listeners",
      users
        ? `udp UNCONN 0 0 0.0.0.0:7777 0.0.0.0:* users:(("GameServer",pid=101,fd=5))
tcp LISTEN 0 128 127.0.0.1:8080 0.0.0.0:* users:(("panel",pid=102,fd=7))
tcp LISTEN 0 128 127.0.0.1:3773 0.0.0.0:* users:(("agent",pid=103,fd=7))
tcp LISTEN 0 128 127.0.0.1:8317 0.0.0.0:* users:(("sshd",pid=104,fd=9))
tcp LISTEN 0 4096 0.0.0.0:22 0.0.0.0:* users:(("sshd",pid=1,fd=3))
tcp LISTEN 0 4096 *:443 *:* users:(("caddy",pid=105,fd=3))
udp UNCONN 0 0 0.0.0.0:7821 0.0.0.0:* users:(("GameServer",pid=106,fd=5))`
        : "",
    ),
    S(
      "cgroups",
      users
        ? `101 0::/system.slice/game-map@Island.service
102 0::/system.slice/game-panel.service
103 0::/user.slice/user-993.slice/user@993.service/app.slice/agent.service
104 0::/user.slice/user-993.slice/session-7.scope
1 0::/system.slice/ssh.service
105 0::/system.slice/caddy.service
106 0::/user.slice/user-997.slice/user@997.service/app.slice/game-test-stage.service`
        : "",
    ),
    ...(users
      ? [
          S("srvstat", SCAN_DIRS.map(([b, p, f, d]) => `${b}\t${f}\t${ago(d)}\t${p}`).join("\n")),
          S("unitrefs", o.unitRefs ?? UNIT_REFS),
          S("procusers", o.procUsers ?? "   12 game\n    4 agent\n    9 ubuntu\n   30 root"),
          S("caddysites", "site.example.com, www.example.com {\ngames.example.com {\nark.203-0-113-10.sslip.io {"),
          S("tools", "/usr/bin/rsync\n/usr/bin/zstd\n/usr/bin/tar"),
          S("srvgit", SCAN_GIT),
          S("srvsteam", SCAN_STEAM),
        ]
      : [S("srvstat", ""), S("tools", "/usr/bin/rsync\n/usr/bin/tar")]),
    S("oldip", users ? "/etc/caddy/Caddyfile\n/etc/systemd/system/game-panel.service" : ""),
    S("timings", "admin 1\nsrvstat 7489\nsysenabled 934\nbogus\n"),
    S("end", ""),
  ].join("");
}
const SRC = (o: Partial<Fx> = {}) => parseDiscovery(discoveryOutput({ ip: OLD, ...o }), "vps", NOW);
const DEST = (o: Partial<Fx> = {}) => parseDiscovery(discoveryOutput({ ip: NEW, users: false, ...o }), `ubuntu@${NEW}`, NOW);

describe("discovery -> HostManifest", () => {
  const m = SRC();
  test("logins, units, transient units, docker (binds, never env), configs, ufw, apt, swap", () => {
    expect(m.host).toMatchObject({ ip: OLD, codename: "noble", adminUser: "ubuntu", cores: 12 });
    expect(m.users.map((u) => [u.name, u.uid, u.gid, u.linger, u.groups])).toEqual([
      ["game", 997, 987, true, ["systemd-journal"]],
      ["agent", 993, 984, true, ["docker"]],
      ["old", 990, 980, false, []],
    ]);
    expect(m.srv.bytes).toBe(65 * GB + 1821);
    expect(m.systemUnits.files.map((f) => path.posix.basename(f))).toEqual(["game-map@.service", "game-panel.service", "game-reclaim.timer", "game-reclaim.service"]);
    expect(m.systemUnits.units.map((u) => u.name)).toEqual(["game-map@Island.service", "game-map@Desert.service", "game-panel.service", "game-reclaim.service", "game-reclaim.timer"]);
    expect(m.userUnits.find((u) => u.user === "game")?.transient).toEqual(["game-test-stage.service"]);
    expect(m.docker.projects).toEqual([{ name: "web", configFiles: "/srv/web/compose.yml", workingDir: "/srv/web", services: ["db", "app"], images: ["mariadb:10.11", "example/app:1"], dbService: "db", dbContainer: "web-db-1" }]);
    expect(m.docker.containers.find((c) => c.name === "web-app-1")?.binds).toEqual(["/srv/web/uploads"]);
    expect(JSON.stringify(m)).not.toContain("secret");
    expect(m.configs.etcFiles).toEqual(["/etc/sysctl.d/99-game.conf", "/etc/tmpfiles.d/game-ksm.conf", "/etc/sudoers.d/50-agent"]);
    expect(m.swap).toEqual([{ name: "/swapfile", type: "file", bytes: 8 * GB, fstab: "/swapfile none swap sw 0 0" }]);
  });
  test("the single find pass: bytes, file counts and newest mtime per dir; activity, Caddy sites, tools", () => {
    expect(m.srvScan!.dirs.find((d) => d.path === "/srv/old")).toEqual({ path: "/srv/old", bytes: 3 * GB, files: 5000, newest: ago(40) });
    expect(m.activity!.units).toEqual([
      { id: "game-map@Island.service", user: "game", paths: ["/srv/game/server", "/srv/game/server/ShooterGame/Binaries/Linux/Server"] },
      { id: "caddy.service", user: "caddy", paths: [] },
    ]);
    expect(m.activity!.procUsers).toEqual(["game", "agent", "ubuntu", "root"]);
    expect(m.caddySites).toHaveLength(3);
    expect(m.tools).toEqual(["rsync", "zstd", "tar"]);
    expect(m.scanTimings).toEqual([["srvstat", 7489], ["sysenabled", 934], ["admin", 1]]);
    expect(parseUnitRefs("")).toEqual([]);
    // top-level sizes come from the same pass (+ loose files); manifests from the du era still parse
    expect(m.srv.entries).toEqual([{ path: "/srv/README.md", bytes: 1821 }, { path: "/srv/agent", bytes: 2 * GB }, { path: "/srv/game", bytes: 60 * GB }, { path: "/srv/old", bytes: 3 * GB }]);
    expect(m.users.find((u) => u.name === "old")?.bytes).toBe(3 * GB);
    const duEra = parseDiscovery(discoveryOutput({ ip: OLD }).replace("\n@@srvfiles\n", `\n@@srvsizes\n${7 * GB}\t/srv/game\n@@srvfiles\n`), "vps", NOW);
    expect(duEra.srv.entries).toEqual([{ path: "/srv/game", bytes: 7 * GB }]);
  });
  test("listeners carry the owning unit; ssh sessions have none", () => {
    const by = Object.fromEntries(m.listeners.map((l) => [`${l.proto}:${l.port}`, l]));
    expect(by["udp:7777"].unit).toBe("game-map@Island.service");
    expect(by["tcp:3773"]).toMatchObject({ unit: "agent.service", user: "agent" });
    expect(by["tcp:8317"].unit).toBeUndefined();
    expect(parseListeners("tcp LISTEN 0 1 [::]:22 [::]:* users:((\"sshd\",pid=9,fd=3))", "9 0::/system.slice/ssh.service")[0]).toMatchObject({ addr: "[::]", port: 22, unit: "ssh.service" });
  });
  test("round trip: serialize -> parseManifest is identical; junk is refused", () => {
    expect(parseManifest(serializeManifest(m))).toEqual(m);
    expect(() => parseManifest('{"version":2}')).toThrow(/version 1/);
    expect(() => parseManifest(JSON.stringify({ ...m, ufw: undefined }))).toThrow(/ufw/);
    expect(() => parseDiscovery("@@admin\nubuntu\n", "x")).toThrow(/incomplete/);
  });
  test("the discovery script itself passes the read-only check (find|awk scan included)", () => {
    expect(() => assertReadOnly(DISCOVERY_SCRIPT)).not.toThrow();
    expect(DISCOVERY_SCRIPT).toContain("find /srv \\( -type f -o -type l \\) -printf");
    expect(DISCOVERY_SCRIPT).not.toContain("du -b --max-depth");
    expect(() => assertReadOnly("systemctl stop x")).toThrow(/mutating/);
    expect(() => assertReadOnly("rsync -a /srv/ x:/srv/")).toThrow(/mutating/);
    expect(() => assertReadOnly("echo hi > /etc/x")).toThrow(/mutating/);
    expect(() => assertReadOnly("ls 2>/dev/null; cat /etc/hosts >/dev/null")).not.toThrow();
  });
  premise("os=linux", import.meta.url).gate(test)("the real srvstat pass counts bytes, files (hard links once) and newest mtime on a real tree", () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "migrate-srvstat-"));
    const awk = /sec srvstat\n(?:#[^\n]*\n)+([\s\S]*?)\nsec srvfiles/.exec(DISCOVERY_SCRIPT)![1].replace("find /srv ", `find "${root}/srv" `).replace("-v T=52428800", "-v T=1");
    const sh = (c: string) => spawnSync("bash", ["-c", c], { encoding: "utf8" });
    sh(`mkdir -p "${root}/srv/a/b" && head -c 3000 /dev/zero > "${root}/srv/a/b/f1" && head -c 1000 /dev/zero > "${root}/srv/a/f2" && ln "${root}/srv/a/f2" "${root}/srv/a/b/f2link" && touch -d '2026-01-02 00:00:00 UTC' "${root}/srv/a/f2"`);
    const out = sh(awk).stdout.trim().split("\n").map((l) => l.split("\t"));
    const at = (p: string) => out.find((r) => r[3] === `${root}/srv${p}`);
    expect(at("/a")?.slice(0, 2)).toEqual(["4000", "3"]); // f2 and its hard link: bytes once, both counted as files
    expect(at("/a/b")?.[1]).toBe("2");
    expect(Math.abs(Number(at("/a")?.[2]) - Date.now() / 1000)).toBeLessThan(120); // newest = the files just written
    sh(`rm -rf "${root}"`);
  });
});

describe("guards", () => {
  test("disk headroom: dest must hold what is stored + 15 GB", () => {
    const src = SRC();
    expect(checkDiskHeadroom(src, DEST({ avail: 100 * GB })).ok).toBe(true);
    const small = checkDiskHeadroom(src, DEST({ avail: 70 * GB }));
    expect(small.ok).toBe(false);
    expect(small.needBytes).toBe(65 * GB + 1821 + 3 * GB + 300 * 2 ** 20 + 15 * GB);
  });
  test("UID/GID clashes are found; the same ids are fine", () => {
    expect(checkIdCollisions(SRC(), DEST())).toEqual([]);
    expect(checkIdCollisions(SRC(), DEST({ extraPasswd: "\ncaddy:x:997:997::/var/lib/caddy:/usr/sbin/nologin" }))).toEqual(["uid 997 (game on the source) is taken by caddy on the dest"]);
  });
});

const SMART = () => ({ skipCaches: true, skipSteam: true, recloneClean: true, cold: "defer" as const, skipToolchains: false, excludes: [] as string[] });
function ctxFor(over: Partial<Ctx["flags"]> = {}, opts: Partial<Ctx["opts"]> = {}): Ctx {
  const src = SRC();
  return {
    opts: { ...parseMigrateArgs(["--from", "vps", "--to", `ubuntu@${NEW}`]), ...opts },
    src,
    dest: DEST(),
    fromIp: OLD,
    toIp: NEW,
    toUser: "ubuntu",
    startSet: startSetOf(src),
    ownerPubKey: "ssh-ed25519 AAAAEXAMPLE owner@pc",
    flags: { skipCaches: false, skipSteam: false, recloneClean: false, cold: "include", skipToolchains: false, excludes: [], ...over },
    streams: 6,
  };
}

describe("stage plans", () => {
  test("bootstrap: logins with exact ids come before any package; UFW allows OpenSSH before enabling", () => {
    const acts = planStage(ctxFor(), "bootstrap");
    const iUsers = acts.findIndex((a) => /useradd/.test(a.script ?? ""));
    const iApt = acts.findIndex((a) => /apt-get install/.test(a.script ?? ""));
    expect(iUsers).toBe(0);
    expect(iUsers).toBeLessThan(iApt);
    expect(acts[0].script).toContain("ensure_user 'game' 997 987 '/srv/game' '/bin/bash'");
    const ufw = acts.find((a) => /ufw --force enable/.test(a.script ?? ""))!.script!;
    expect(ufw.indexOf("ufw allow OpenSSH")).toBeLessThan(ufw.indexOf("ufw --force enable"));
    const pkgs = acts.find((a) => /WANT=/.test(a.script ?? ""))!.script!;
    expect(pkgs).toContain("dpkg --add-architecture 'i386'");
    expect(pkgs).not.toMatch(/linux-virtual|grub-pc|cloud-init/);
    expect(pkgs).toContain("--force-confold");
    const iEtc = acts.findIndex((a) => /sudoers/.test(a.title));
    expect(iEtc).toBeGreaterThan(acts.findIndex((a) => /WANT=/.test(a.script ?? "")));
    expect(acts[iEtc].script).toContain("visudo -cf /etc/sudoers.d/.cm-$b && chmod 0440");
    expect(acts.some((a) => /loginctl enable-linger/.test(a.script ?? ""))).toBe(false); // linger waits for cutover
  });
  test("sync: warm /srv copy keeps the source running, accepts vanished files, never --delete", () => {
    const acts = planStage(ctxFor(), "sync");
    const srv = acts.find((a) => /^warm copy \/srv/.test(a.title))!;
    expect(srv.ok).toEqual([0, 24]);
    expect(srv.script).toContain("xargs -0 -r -P 6 -n 1 bash -c 'run_one \"$1\"' _");
    expect(srv.script).toContain("printf '%s\\n' '/srv' '/srv/game' > \"$ROOTS\"");
    expect(acts.every((a) => !/--delete/.test(a.script ?? ""))).toBe(true);
    expect(acts.every((a) => !(a.where === "from" && /systemctl stop/.test(a.script ?? "")))).toBe(true);
    expect(acts.find((a) => a.rewrite)?.rewrite).toEqual(["/etc/caddy/Caddyfile"]);
    expect(acts.some((a) => /docker compose -p 'web' -f '\/srv\/web\/compose.yml' pull/.test(a.script ?? ""))).toBe(true);
    expect(acts.some((a) => /web_db/.test(a.script ?? "") && /rs /.test(a.script ?? ""))).toBe(false);
  });
  test("cutover: timers, then maps (one parallel stop), then panel; dump before DB stop; nothing on the source deleted or disabled", () => {
    const acts = planStage(ctxFor(SMART()), "cutover");
    const stop = acts.find((a) => a.where === "from" && /systemctl stop/.test(a.script ?? ""))!.script!;
    expect(stop.indexOf("game-reclaim.timer")).toBeLessThan(stop.indexOf("game-map@Island"));
    expect(stop).toContain("systemctl stop 'game-map@Desert.service' 'game-map@Island.service'");
    const db = acts.find((a) => /mariadb-dump/.test(a.script ?? ""))!.script!;
    expect(db.indexOf("stop 'app'")).toBeLessThan(db.indexOf("mariadb-dump"));
    for (const a of acts.filter((x) => x.where === "from")) {
      const s = a.script ?? "";
      expect(s).not.toMatch(/systemctl (disable|mask)|docker (volume )?rm|compose[^\n]*down|rm -rf/);
      const noTrap = s.replace(/^.*trap 'rm -f "\$[A-Z]+"( "\$[A-Z]+")*' EXIT$/gm, "");
      if (/\brm -f\b/.test(noTrap)) expect(noTrap).toMatch(/^rm -f \/root\/\.ssh\/compute-migrate /);
    }
    const srvDelta = acts.find((a) => /^final delta: \/srv --delete over 6 parallel streams/.test(a.title))!.script!;
    expect(srvDelta).toContain(`rsync -aHAX --numeric-ids --delete --exclude='*.sock' "\${EX[@]}" --rsync-path="sudo -n mkdir -p $(printf %q "$DROOT$p") && sudo -n rsync" -e "$MSSH" "$p/" "$DEST:$DROOT$p/" </dev/null`);
    expect(heredoc(srvDelta, "CMTRAP")).toEqual([]); // the --delete delta never streams tar
    expect(heredoc(srvDelta, "CMSKIP")).toContain("/srv/old"); // deferred cold: left alone on both sides until after verify
    const start = acts.find((a) => /^start on the dest/.test(a.title))!.script!;
    expect(start).toContain("loginctl enable-linger 'game'");
    expect(start).toContain("systemctl restart 'caddy.service'");
    expect(acts.at(-2)!.title).toMatch(/remove the migration key from the dest/);
  });
  test("--keep-source-running: no stop of any kind on the source, live dump instead", () => {
    const acts = planStage(ctxFor({}, { keepSourceRunning: true }), "cutover");
    for (const a of acts.filter((x) => x.where === "from")) expect(a.script ?? "").not.toMatch(/systemctl stop|compose[^\n]* stop/);
    expect(acts.some((a) => /live dump/.test(a.title))).toBe(true);
  });
  test("stop/start order helpers and start-set merge", () => {
    expect(stopOrder(["b.service", "m@x.service", "t.timer", "panel.service"])).toEqual(["t.timer", "m@x.service", "panel.service", "b.service"]);
    expect(stopTiers(["b.service", "m@y.service", "m@x.service", "t.timer"])).toEqual([["t.timer"], ["m@x.service", "m@y.service"], ["b.service"]]);
    expect(mergeStartSets({ system: ["a"], user: [{ user: "u", unit: "x" }], containers: [] }, { system: ["a", "b"], user: [{ user: "u", unit: "x" }] })).toEqual({ system: ["a", "b"], user: [{ user: "u", unit: "x" }], containers: [] });
  });
});

describe("overlapped pipeline branches", () => {
  const b = planBranches(ctxFor(SMART()));
  const titles = (xs: { title: string }[]) => xs.map((x) => x.title);
  test("bootstrap-fast holds only what the /srv copy needs: logins, the owner's key, rsync + zstd, the migration key", () => {
    expect(titles(b.fast)).toEqual([
      "3 logins with the source's UID/GID (game:997, agent:993, old:990)",
      "SSH public key (~/.ssh/vps.pub) on ubuntu and every /srv login",
      "rsync + zstd on the dest (apt only if missing)",
      "migration key on the source (root, ed25519, made once)",
      `allow the migration key on the dest (ubuntu, only from ${OLD})`,
      "source reaches the dest directly (DC to DC) with sudo",
    ]);
    expect(b.fast[2].script).toContain("if command -v rsync >/dev/null && command -v zstd >/dev/null; then");
    expect(b.fast.some((a) => /WANT=|docker|caddy|ufw/.test(a.script ?? ""))).toBe(false);
  });
  test("setup has the slow system work; data the /srv copy; fetch waits for setup; after has overlay, config, pulls", () => {
    expect(b.setup.some((a) => /WANT=/.test(a.script ?? ""))).toBe(true);
    expect(b.setup.some((a) => /ufw --force enable/.test(a.script ?? ""))).toBe(true);
    expect(b.data0.map((a) => a.title)).toEqual(["steamcmd itself (/srv/game/steamcmd) first, so the dest can start downloading depots"]);
    expect(b.data).toHaveLength(1);
    expect(b.data[0].title).toMatch(/^warm copy \/srv \(65\.0 GB; .* not sent now .*, 6 parallel streams, 2 small-file trap\(s\) as tar\|zstd\)/);
    expect(titles(b.fetch)).toEqual([
      "steamcmd on the dest: app 376030 -> /srv/game/server",
      "re-clone 1 clean repo(s) on the dest (/srv/game/tools), rsync fallback",
      "1 Docker volume(s) exist on the dest with the source's labels",
      "warm copy of 1 file volume(s) (web_data)",
    ]);
    expect(b.after.map((a) => a.title)[0]).toMatch(/^overlay \/srv\/game\/server/);
    expect(b.after.some((a) => /docker compose .* pull/.test(a.script ?? ""))).toBe(true);
    expect(b.after.some((a) => a.rewrite)).toBe(true);
  });
  test("the warm copy carries the trap list; skipped, deferred and re-cloned paths never travel", () => {
    const s = b.data[0].script!;
    expect(heredoc(s, "CMTRAP")).toEqual(["/srv/agent", "/srv/game/.rustup"]);
    expect(heredoc(s, "CMSKIP").sort()).toEqual(["/srv/agent/.compute-pool/jobs", "/srv/game/.cache", "/srv/game/dev-build", "/srv/game/mods/cache", "/srv/game/server", "/srv/game/tools", "/srv/game/tools/node_modules", "/srv/game/tools/target", "/srv/old", "/srv/old/.cache"].sort());
    expect(s).toContain("zstd -q -T0 -1 | $MSSH \"$DEST\"");
    expect(s).toContain("tar -C \"$par\" --numeric-owner --acls --xattrs '--xattrs-include=*' -cf - --no-anchored --exclude='*.sock' --anchored \"${TX[@]}\" -- \"$base\"");
  });
});

// ---------------------------------------------------------------- /srv payload: 6 buckets, safety, traps, smart defaults

describe("classifySrvSubtrees: 6 buckets", () => {
  const m = SRC();
  const rows = classifyManifest(m);
  const at = (p: string) => rows.find((r) => r.path === p);
  test("exact bytes per bucket; rows never overlap and sum to /srv", () => {
    expect(bucketTotals(rows)).toEqual({ state: 18 * GB + 1821, cache: 17 * GB, steam: 26 * GB, "clean-git": 1.5 * GB, toolchain: GB, cold: 1.5 * GB });
    expect(rows.reduce((a, r) => a + r.bytes, 0)).toBe(65 * GB + 1821);
    expect(new Set(rows.map((r) => r.path)).size).toBe(rows.length);
    expect(at("/srv/game/server")).toMatchObject({ bucket: "steam", bytes: 26 * GB });
    expect(at("/srv/game/tools")).toMatchObject({ bucket: "clean-git", bytes: 1.5 * GB });
    expect(at("/srv/game/.rustup/toolchains")).toMatchObject({ bucket: "toolchain", bytes: GB });
    expect(at("/srv/old")).toMatchObject({ bucket: "cold", bytes: 1.5 * GB, own: true });
    expect(at("/srv/old")!.cold).toMatchObject({ idleDays: 40, user: "old", files: 5000 });
  });
  test("never skippable: saves (also inside cold), backups, dirty/unpushed/local-origin repos, global node_modules", () => {
    expect(at("/srv/game/server/ShooterGame/Saved")).toMatchObject({ bucket: "state", bytes: 4 * GB });
    expect(at("/srv/old/saves")).toMatchObject({ bucket: "state", bytes: GB });
    expect(at("/srv/old/.cache")).toMatchObject({ bucket: "cache" });
    expect(at("/srv/game/backups")).toMatchObject({ bucket: "state", bytes: 2 * GB });
    expect(at("/srv/game/mods")).toMatchObject({ bucket: "state", reason: "3 uncommitted change(s)" });
    expect(at("/srv/game/scratch")).toMatchObject({ bucket: "state", reason: "ignored files a clone would lose (.env, data/)" });
    expect(at("/srv/game/tmp")).toMatchObject({ bucket: "state" });
    expect(at("/srv/agent/.local/lib/node_modules")).toMatchObject({ bucket: "state" });
    for (const r of rows.filter((x) => x.bucket !== "state")) expect(r.path).not.toMatch(/\/(Saved|saves|backups|scratch|localorigin|tmp)(\/|$)|\/mods$/);
  });
  test("cold safety: any active unit user, unit path, container bind, process owner or recent file keeps a dir live", () => {
    const scan = m.srvScan!;
    const act = activityOf(m);
    expect(coldDirs(scan, act).map((c) => c.path)).toEqual(["/srv/old"]);
    expect(act.users.has("game") && act.users.has("agent") && !act.users.has("old")).toBe(true);
    const withRef = SRC({ unitRefs: `${UNIT_REFS}\n\nId=old-cron.service\nUser=root\nExecStart={ path=/srv/old/bin/job ; argv[]=/srv/old/bin/job }` });
    expect(coldDirs(withRef.srvScan!, activityOf(withRef))).toEqual([]);
    const withProc = SRC({ procUsers: "    1 old" });
    expect(coldDirs(withProc.srvScan!, activityOf(withProc))).toEqual([]);
    expect(coldDirs(scan, { ...act, paths: [...act.paths, "/srv/old/data"] })).toEqual([]);
    expect(coldDirs(scan, { ...act, now: ago(40) + 13 * DAY })).toEqual([]); // 13 days idle: still live
    expect(coldDirs({ ...scan, dirs: scan.dirs.map(({ newest, ...d }) => d) }, act)).toEqual([]); // no mtimes (old manifest): never cold
    expect(classifySrvSubtrees(scan).some((r) => r.bucket === "cold")).toBe(false); // no activity given: no cold rows
  });
  test("toolchains: by path, never inside a repo that tracks them, never with unpushed work", () => {
    for (const p of ["/srv/t3/.rustup/toolchains", "/srv/asa/proton", "/srv/asa/proton/GE-Proton11-17-x86_64", "/srv/ark/.wine/drive_c/windows", "/srv/ark/winclient/slots/a/prefix/drive_c/windows", "/srv/t3/.mmt/exposure", "/srv/t3/.mmt/mappings", "/srv/t3/.mmt/packages", "/srv/t3/.mmt/jdks", "/srv/t3/android-sdk/ndk", "/srv/t3/android-sdk/platforms"]) expect(isToolchainPath(p)).toBe(true);
    for (const p of ["/srv/t3/.mmt/packs", "/srv/ark/winclient/wine", "/srv/t3/.rustup", "/srv/ark/.wine/drive_c/users"]) expect(isToolchainPath(p)).toBe(false);
    const dirs = [[4, "/srv"], [4, "/srv/u"], [1, "/srv/u/repo"], [1, "/srv/u/repo/proton"], [2, "/srv/u/proton"], [0.5, "/srv/u/proton/saves"]] as const;
    const got = classifySrvSubtrees({ dirs: dirs.map(([g, p]) => ({ path: p, bytes: g * GB })), repos: [{ path: "/srv/u/repo", worktree: false, owner: "u", origin: "https://example.com/r.git", dirty: 0, unpushed: 0, stashes: 0, branch: "main", sha: SHA, ignored: [], ignoredTruncated: false }], steam: [], steamcmd: [] });
    expect(got.filter((r) => r.bucket === "toolchain").map((r) => [r.path, r.bytes / GB])).toEqual([["/srv/u/proton", 1.5]]);
    expect(got.find((r) => r.path === "/srv/u/proton/saves")).toMatchObject({ bucket: "state", bytes: GB / 2 });
    expect(got.find((r) => r.path === "/srv/u/repo")).toMatchObject({ bucket: "clean-git" }); // tracked proton/ is part of the checkout
  });
  test("cache names and repo blockers", () => {
    for (const p of ["/srv/a/target", "/srv/a/cargo-target", "/srv/a/dev-build-wt-1", "/srv/a/xwin-cache", "/srv/u/.npm/_cacache", "/srv/u/.bun/install/cache"]) expect(isCacheName(p)).toBe(true);
    for (const p of ["/srv/a/build", "/srv/a/releases", "/srv/u/.local/lib/node_modules", "/srv/a/Saved"]) expect(isCacheName(p)).toBe(false);
    const clean = m.srvScan!.repos.find((r) => r.path === "/srv/game/tools")!;
    expect(repoBlockers(clean)).toBeNull();
    expect(repoBlockers({ ...clean, worktree: true })).toMatch(/worktree/);
    expect(repoBlockers({ ...clean, unpushed: -1 })).toMatch(/unknown/);
  });
});

describe("small-file traps", () => {
  const d = (p: string, mb: number, files: number) => ({ path: p, bytes: mb * MB, files });
  const scan = { dirs: [d("/srv", 5000, 300000), d("/srv/a", 4000, 200000), d("/srv/a/node", 300, 20000), d("/srv/a/node/deep", 200, 15000), d("/srv/a/big", 3000, 200), d("/srv/b", 150, 1499), d("/srv/c", 99, 9000), d("/srv/e", 200, 1500), d("/srv/f", 1000, 9000)], repos: [], steam: [], steamcmd: [] };
  test("rule: >= 100 MB, >= 1,500 files, avg < 128 KB; shallowest wins; roots and skipped paths never", () => {
    // /srv/b: 1,499 files; /srv/c: 99 MB; /srv/e: avg 136 KB; /srv/a/big: avg 15 MB. /srv/f: avg 114 KB.
    expect(smallFileTraps(scan).map((t) => t.path)).toEqual(["/srv/a", "/srv/f"]);
    expect(smallFileTraps(scan, { roots: ["/srv/a"] }).map((t) => t.path)).toEqual(["/srv/f", "/srv/a/node"]);
    expect(smallFileTraps(scan, { skip: ["/srv/a"] }).map((t) => t.path)).toEqual(["/srv/f"]);
    // what is skipped inside a dir does not travel: /srv/a minus its 300 MB node/ is 3.7 GB in 180,000 files, still a trap
    expect(smallFileTraps(scan, { skip: ["/srv/a/node"] })[0]).toEqual({ path: "/srv/a", bytes: 3700 * MB, files: 180_000, avgBytes: Math.round((3700 * MB) / 180_000) });
  });
});

describe("smart defaults vs --full vs opt-outs", () => {
  test("zero flags: smart; --full: copy everything; explicit flags beat --full; perf/advise parse", () => {
    const z = parseMigrateArgs(["--from", "vps", "--to", "ubuntu@x"]);
    expect(z).toMatchObject({ skipCaches: true, skipSteam: "auto", recloneClean: "auto", cold: "defer", skipToolchains: false, updateSshConfig: "auto", noDns: false, probeLink: "auto", explicit: [] });
    expect(parseMigrateArgs(["--from", "a", "--to", "b", "--full"])).toMatchObject({ skipCaches: false, skipSteam: false, recloneClean: false, cold: "include", skipToolchains: false, explicit: ["--full"] });
    expect(parseMigrateArgs(["--from", "a", "--to", "b", "--skip-steam", "--full", "--skip-cold"])).toMatchObject({ skipCaches: false, skipSteam: true, recloneClean: false, cold: "skip" });
    expect(parseMigrateArgs(["--from", "a", "--to", "b", "--no-skip-steam", "--no-reclone-clean", "--include-cold", "--skip-toolchains", "--include-caches", "--no-dns", "--no-ssh-config", "--no-probe-link", "--catalog-offer", "ovh-ks-5"])).toMatchObject({ skipCaches: false, skipSteam: false, recloneClean: false, cold: "include", skipToolchains: true, noDns: true, updateSshConfig: false, probeLink: false, catalogOffer: "ovh-ks-5" });
    expect(parseMigrateArgs(["--from", "a", "--to", "b", "--dns-zone", "example.com", "--update-ssh-config"])).toMatchObject({ dnsZone: "example.com", updateSshConfig: true });
    expect(parseMigrateArgs(["advise"])).toMatchObject({ command: "advise", adviseHost: "vps" });
    expect(parseMigrateArgs(["advise", "ark", "--no-probe-link"])).toMatchObject({ command: "advise", adviseHost: "ark", probeLink: false });
    expect(parseMigrateArgs(["perf", "--last", "3", "--json"])).toMatchObject({ command: "perf", perfLast: 3, json: true });
    expect(() => parseMigrateArgs(["perf", "--last", "0"])).toThrow(/run count/);
    expect(() => parseMigrateArgs(["--from", "vps"])).toThrow(/required/);
    expect(() => parseMigrateArgs(["--from", "vps", "--to", "x", "--wipe"])).toThrow(/unknown flag/);
    expect(() => parseMigrateArgs(["--from", "a", "--to", "b", "--verify-wait", "soon"])).toThrow(/whole seconds/);
    expect(parseStageSpec("sync+")).toEqual(["sync", "cutover", "routing", "verify"]);
    expect(() => parseStageSpec("copy")).toThrow(/pick one/);
  });
  const rows = classifyManifest(SRC());
  const o = parseMigrateArgs(["--from", "vps", "--to", "x"]);
  test("auto Steam: on for >= 2 GB with steamcmd, off when the dest's CDN is slower than the link; auto re-clone >= 50 MB", () => {
    expect(resolveCopyFlags(rows, o).flags).toEqual({ skipCaches: true, skipSteam: true, recloneClean: true, cold: "defer", skipToolchains: false, excludes: [] });
    expect(resolveCopyFlags(rows, o, { cdnMBps: 20, linkMBps: 50 }).flags.skipSteam).toBe(false);
    expect(resolveCopyFlags(rows, o, { cdnMBps: 80, linkMBps: 50 }).flags.skipSteam).toBe(true);
    const small = rows.map((r) => (r.bucket === "steam" ? { ...r, bytes: GB } : r.bucket === "clean-git" ? { ...r, bytes: 10 * MB } : r));
    expect(resolveCopyFlags(small, o).flags).toMatchObject({ skipSteam: false, recloneClean: false });
    expect(resolveCopyFlags(rows, parseMigrateArgs(["--from", "a", "--to", "b", "--full"])).flags).toEqual({ skipCaches: false, skipSteam: false, recloneClean: false, cold: "include", skipToolchains: false, excludes: [] });
  });
  test("planSkips per mode: what each copy leaves out, what is deferred, what the dest never stores", () => {
    const smart = planSkips(SRC(), SMART());
    expect(smart.deferred).toEqual(["/srv/old"]);
    expect(smart.deferredBytes).toBe(1.5 * GB);
    expect(smart.notStoredBytes).toBe(17 * GB);
    expect(smart.cutover).toContain("/srv/old");
    expect(smart.cutover).toContain("/srv/game/tools/.git");
    const skipCold = planSkips(SRC(), { ...SMART(), cold: "skip", skipToolchains: true });
    expect(skipCold.deferred).toEqual([]);
    expect(skipCold.notStoredBytes).toBe(17 * GB + 1.5 * GB + GB);
    expect(skipCold.caches).toContain("/srv/game/.rustup/toolchains");
    expect(skipCold.traps.map((t) => t.path)).toEqual(["/srv/agent"]); // .rustup skipped -> no longer a trap
    const full = planSkips(SRC(), { skipCaches: false, skipSteam: false, recloneClean: false, cold: "include", skipToolchains: false, excludes: [] });
    expect(full.sync).toEqual([]);
    expect(full.savedBytes).toBe(0);
    expect(planSkips(SRC(), { ...SMART(), excludes: ["/etc/passwd"] }).warnings[0]).toMatch(/only paths under \/srv/);
  });
  test("the Preflight Payload Breakdown, projected times and the advisor", () => {
    const p = payloadOf(SRC(), { ...o, from: "vps", to: `ubuntu@${NEW}` })!;
    expect(p.sentBytes).toBe(65 * GB + 1821 - (17 + 26 + 1.5 + 1.5) * GB);
    const t = formatPayload(p);
    expect(t).toContain("Preflight payload breakdown: /srv 65.0 GB -> Essential state: 18.0 GB | Rebuildable caches: 17.0 GB | Steam depots: 26.0 GB | Clean git repos: 1.5 GB | Toolchains / SDKs: 1.0 GB | Dormant (cold): 1.5 GB");
    expect(t).toMatch(/Dormant \(cold\)\s+1\.5 GB\s+2%  copied after verify: live services move first/);
    expect(t).toMatch(/Small-file traps \(2, 58,000 files, 2\.5 GB\)/); // /srv/agent less its skipped .compute-pool/jobs, + .rustup
    expect(t).toMatch(/Smart move: sends 19\.0 GB of 65\.0 GB before cutover \(\+ 1\.5 GB dormant after verify\); ~/);
    expect(t).toContain(`Command: compute migrate --from vps --to ubuntu@${NEW}`);
    const f = advisorFindings(p);
    expect(f[0]).toMatch(/^26\.0 GB of stock Steam depots: steamcmd re-downloads them/);
    expect(f.some((x) => /^17\.0 GB of rebuildable caches .*compute disk --apply/.test(x))).toBe(true);
    expect(f.some((x) => /^\/srv\/old: 1\.5 GB dormant \(40 days, no service\): copied after verify/.test(x))).toBe(true);
    expect(f.some((x) => /2 small-file trap\(s\), 58,000 files/.test(x))).toBe(true);
    expect(payloadOf({ ...SRC(), srvScan: undefined }, { from: "a", to: "b", ...o })).toBeNull();
  });
  test("streams from RTT: clamp(ceil(rtt/15), 4, 12); link probe output parses", () => {
    expect([streamsFor(undefined), streamsFor(10), streamsFor(90), streamsFor(400)]).toEqual([6, 4, 6, 12]);
    expect(parseLinkProbe("LINK 120 800")).toEqual({ handshakeMs: 120, mbps: (32 * MB) / 1e6 / 0.68 });
    expect(parseLinkProbe("nope")).toBeNull();
  });
});

const heredoc = (script: string, tag: string) => (new RegExp(`<<'${tag}'\\n([\\s\\S]*?)\\n${tag}`).exec(script)?.[1] ?? "").split("\n").filter(Boolean);

describe("copy flags in the plans", () => {
  test("--skip-caches: sync and cutover exclude exactly the cache paths; headroom shrinks by them", () => {
    const flags = { ...ctxFor().flags, skipCaches: true };
    const sync = planStage(ctxFor(flags), "sync").find((a) => /warm copy \/srv/.test(a.title))!;
    const want = ["/srv/agent/.compute-pool/jobs", "/srv/game/.cache", "/srv/game/dev-build", "/srv/game/mods/cache", "/srv/game/tools/node_modules", "/srv/game/tools/target", "/srv/old/.cache"];
    expect(heredoc(sync.script!, "CMSKIP").sort()).toEqual(want);
    const cut = planStage(ctxFor(flags), "cutover").find((a) => /final delta: \/srv/.test(a.title))!;
    expect(heredoc(cut.script!, "CMSKIP").sort()).toEqual(want);
    const lean = checkDiskHeadroom(SRC(), DEST(), 15 * GB, planSkips(SRC(), flags).notStoredBytes);
    expect(checkDiskHeadroom(SRC(), DEST()).needBytes - lean.needBytes).toBe(17 * GB);
    expect(heredoc(planStage(ctxFor(), "sync").find((a) => /warm copy/.test(a.title))!.script!, "CMSKIP")).toEqual([]);
  });
  test("--exclude: /srv paths join the skip list, globs go on every /srv rsync", () => {
    const s = planStage(ctxFor({ excludes: ["/srv/game/maps", "*.log"] }), "sync").find((a) => /warm copy/.test(a.title))!.script!;
    expect(heredoc(s, "CMSKIP")).toEqual(["/srv/game/maps"]);
    for (const l of s.split("\n").filter((x) => /^\s*(rc=0; )?rsync /.test(x))) expect(l).toContain("--exclude='*.log'");
  });
  test("--skip-steam: depot left out, steamcmd as its owner on the dest, --checksum overlay after; cutover copies it normally", () => {
    const acts = planStage(ctxFor({ skipSteam: true }), "sync");
    const iCopy = acts.findIndex((a) => /warm copy/.test(a.title));
    expect(heredoc(acts[iCopy].script!, "CMSKIP")).toEqual(["/srv/game/server"]);
    const iCmd = acts.findIndex((a) => /^steamcmd on the dest/.test(a.title));
    const iOver = acts.findIndex((a) => /^overlay/.test(a.title));
    expect(iCopy).toBeLessThan(iCmd);
    expect(iCmd).toBeLessThan(iOver);
    expect(acts[iCmd].script).toContain("sudo -n -u 'game' -H '/srv/game/steamcmd/steamcmd.sh' +@sSteamCmdForcePlatformType linux +force_install_dir '/srv/game/server' +login anonymous +app_update 376030 validate +quit </dev/null");
    expect(heredoc(planStage(ctxFor({ skipSteam: true }), "cutover").find((a) => /final delta: \/srv/.test(a.title))!.script!, "CMSKIP")).toEqual([]);
  });
  test("--skip-steam with several steamcmds (the KS-5 shape): each install runs its owner's own, never the first one found", () => {
    const ctx = ctxFor({ skipSteam: true });
    ctx.src.srvScan!.steamcmd.unshift({ path: "/srv/other/steamcmd/steamcmd.sh", owner: "other" });
    const skip = planSkips(ctx.src, ctx.flags);
    expect(skip.steamcmdFor).toEqual({ "/srv/game/server": "/srv/game/steamcmd/steamcmd.sh" });
    const b = planBranches(ctx);
    expect(b.data0[0].script).toContain(`rs -R --numeric-ids '/srv/game/steamcmd/' "$DEST:/"`);
    expect(b.data0[0].script).not.toContain("/srv/other/steamcmd");
    expect(b.fetch[0].script).toContain("sudo -n -u 'game' -H '/srv/game/steamcmd/steamcmd.sh'");
  });
  test("--reclone-clean: clean repos cloned at the same commit; cutover leaves only their .git out", () => {
    const sync = planStage(ctxFor({ recloneClean: true }), "sync");
    expect(heredoc(sync.find((a) => /warm copy/.test(a.title))!.script!, "CMSKIP")).toEqual(["/srv/game/tools"]);
    expect(sync.find((a) => /^re-clone 1 clean repo/.test(a.title))!.script).toContain("reclone_one '/srv/game/tools' 'game'");
    const cut = planStage(ctxFor({ recloneClean: true }), "cutover");
    expect(heredoc(cut.find((a) => /final delta: \/srv/.test(a.title))!.script!, "CMSKIP")).toEqual(["/srv/game/tools/.git"]);
  });
});

// ---------------------------------------------------------------- whole runs against a fake SSH runner

type Call = { where: "from" | "to"; script: string; mutating: boolean; t: number };
function fakeRunner(o: { destAvail?: number; gate?: (script: string) => Promise<void> } = {}): { runner: Runner; calls: Call[] } {
  const calls: Call[] = [];
  let t = 0;
  const runner: Runner = async (where, script, opt) => {
    calls.push({ where, script, mutating: opt.mutating, t: t++ });
    await o.gate?.(script);
    if (script === DISCOVERY_SCRIPT) return { code: 0, out: where === "from" ? discoveryOutput({ ip: OLD }) : discoveryOutput({ ip: NEW, users: false, avail: o.destAvail }) };
    if (script.includes("echo sudo-ok")) return { code: 0, out: "ubuntu\nsudo-ok\n" };
    if (script.includes("curl -s -o /dev/null -m 3")) return { code: 0, out: [...script.matchAll(/for p in ([\d ]+);/g)][0]?.[1].trim().split(" ").map((p) => `${p} 200`).join("\n") ?? "" };
    if (script.startsWith("ping -c 5")) return { code: 0, out: "rtt min/avg/max/mdev = 80.1/90.2/95.0/1.0 ms" };
    if (script.includes("speed.cloudflare.com")) return { code: 0, out: "45000000.000" };
    if (script.includes("head -c 33554432")) return { code: 0, out: "LINK 120 800\n" };
    if (script.includes("ssh-keygen")) return { code: 0, out: "ssh-ed25519 AAAAMIGRATE compute-migrate@old-box\n" };
    if (script.includes("base64 -w0")) return { code: 0, out: Buffer.from(`ark.${OLD.replace(/\./g, "-")}.sslip.io { }\n`).toString("base64") };
    if (script.includes("is-active")) return { code: 0, out: "S game-map@Island.service active\nS game-map@Desert.service active\nS game-panel.service active\nS game-reclaim.timer active\nU agent/agent.service active\nU game/watchd.service active\nC web-db-1 running\nC web-app-1 running\nL udp 0.0.0.0:7777\nL tcp 127.0.0.1:8080\nL tcp 127.0.0.1:3773\nL tcp *:443\n" };
    return { code: 0, out: "ok\n" };
  };
  return { runner, calls };
}
function tmpDeps(extra: Record<string, unknown> = {}) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "migrate-test-"));
  const sshConfig = path.join(dir, "ssh_config");
  writeFileSync(sshConfig, `Host vps\n    HostName ${OLD}\n    User ubuntu\n    IdentityFile ~/.ssh/vps\n`);
  const cfCalls: string[] = [];
  const patches: [string, Record<string, unknown>][] = [];
  const catalog: CatalogApi = {
    list: async () => [{ id: "old-box", plan: "Old", isCurrent: true }, { id: "new-box", plan: "New", notes: `Ordered 2026-12-09; IP ${NEW}` }],
    patch: async (id, body) => void patches.push([id, body]),
  };
  return {
    dir,
    sshConfig,
    cfCalls,
    patches,
    deps: {
      migrationsDir: dir,
      sshConfigPath: sshConfig,
      log: () => {},
      now: () => NOW,
      ping: async () => 21,
      runLocal: () => 0,
      cfToken: () => "test-token",
      catalog,
      cfFetch: async (method: string, url: string) => {
        cfCalls.push(`${method} ${url}`);
        if (url.startsWith("/zones?")) return { result: url.includes("example.com") ? [{ id: "z1", name: "example.com" }] : [] };
        return { result: [{ id: "r1", type: "A", name: "games.example.com", content: method === "GET" && cfCalls.filter((c) => c.startsWith("PATCH")).length ? NEW : OLD }], result_info: { total_pages: 1 } };
      },
      ...extra,
    },
  };
}

describe("runMigration", () => {
  test("zero flags --dry-run: smart defaults, DNS zone from the Caddyfile, ssh config from the alias, overlapped plan, zero mutations", async () => {
    const { runner, calls } = fakeRunner();
    const t = tmpDeps();
    const before = readFileSync(t.sshConfig, "utf8");
    const r = await runMigration(parseMigrateArgs(["--from", "vps", "--to", `ubuntu@${NEW}`, "--dry-run"]), { runner, ...t.deps });
    expect(calls.filter((c) => c.mutating)).toEqual([]);
    for (const c of calls) expect(() => assertReadOnly(c.script)).not.toThrow();
    expect(calls.some((c) => c.script.includes("speed.cloudflare.com"))).toBe(false); // no link probe in --dry-run
    expect(t.cfCalls.every((c) => c.startsWith("GET "))).toBe(true);
    expect(t.patches).toEqual([]);
    expect(readFileSync(t.sshConfig, "utf8")).toBe(before);
    expect(existsSync(path.join(t.dir, "vps__ubuntu_198.51.100.20", "state.json"))).toBe(false);
    expect(r.flags).toEqual(SMART());
    expect(r.dnsZones).toEqual(["example.com"]);
    expect(r.updateSshConfig).toBe(true);
    expect(r.dns).toEqual([{ id: "r1", name: "games.example.com", type: "A", before: OLD, after: NEW }]);
    expect(r.sshConfig).toEqual({ changed: 1, aliasAdded: true });
    expect(r.catalog).toMatchObject({ offer: "new-box", updated: false, note: "would mark new-box current (ping 21 ms)" });
    expect(r.plan.map((p) => p.stage)).toEqual(["preflight", "bootstrap", "sync", "cutover", "routing", "verify"]);
    expect(r.plan.find((p) => p.stage === "verify")!.actions.map((a) => a.title)).toContain("dormant subtrees after verify: /srv/old (1.5 GB)");
    const plan = readFileSync(r.planPath!, "utf8");
    for (const s of ["useradd", "ufw --force enable", "mariadb-dump", "zstd -q -T0 -1", "CMTRAP", "Cloudflare PATCH 1 A record(s): games.example.com", "head -c 33554432", "Fleet Hub catalog PATCH new-box"]) expect(plan).toContain(s);
    expect(r.perf.map((p) => p.stage)).toEqual(expect.arrayContaining(["discover-src", "discover-dest", "preflight", "bootstrap-fast", "setup", "warm-sync", "fetch", "after", "bootstrap+sync"]));
    expect(r.perf.every((p) => p.dry)).toBe(true);
  });
  test("--full --no-dns --no-ssh-config: every byte before cutover, no routing beyond host registry & catalog", async () => {
    const { runner } = fakeRunner();
    const t = tmpDeps();
    const r = await runMigration(parseMigrateArgs(["--from", "vps", "--to", `ubuntu@${NEW}`, "--dry-run", "--full", "--no-dns", "--no-ssh-config"]), { runner, ...t.deps });
    expect(r.flags).toEqual({ skipCaches: false, skipSteam: false, recloneClean: false, cold: "include", skipToolchains: false, excludes: [] });
    expect(r.skip!.sync).toEqual([]);
    expect(r.dnsZones).toEqual([]);
    expect(r.updateSshConfig).toBe(false);
    expect(t.cfCalls).toEqual([]);
    expect(r.plan.find((p) => p.stage === "routing")!.actions.map((a) => a.title)).toEqual([
      `Host registry: promote ${NEW} active & mark ${OLD} pending-cancel (best effort)`,
      `Fleet Hub catalog: mark the offer for ${NEW} current with its measured ping (best effort)`,
    ]);
  });
  test("preflight fails fast (exit 2) when the dest disk is too small", async () => {
    const { runner } = fakeRunner({ destAvail: 30 * GB });
    const err = await runMigration(parseMigrateArgs(["--from", "vps", "--to", `ubuntu@${NEW}`, "--stage", "preflight", "--dry-run"]), { runner, ...tmpDeps().deps }).catch((e) => e);
    expect(err.code).toBe(2);
    expect(err.message).toMatch(/TOO SMALL/);
  });
  test("same host (--from vps --to vps): one scan, refused for a real run, nothing routed", async () => {
    const { runner, calls } = fakeRunner();
    const same: Runner = async (w, s, o) => (s === DISCOVERY_SCRIPT ? { code: 0, out: discoveryOutput({ ip: OLD }) } : runner(w, s, o));
    const r = await runMigration(parseMigrateArgs(["--from", "vps", "--to", "vps", "--dry-run"]), { runner: same, ...tmpDeps().deps });
    expect(calls.filter((c) => c.script.includes("echo sudo-ok"))).toHaveLength(1);
    expect(r.plan.find((p) => p.stage === "routing")!.actions[0].title).toMatch(/nothing to route/);
    const err = await runMigration(parseMigrateArgs(["--from", "vps", "--to", "vps", "--stage", "bootstrap"]), { runner: same, ...tmpDeps().deps }).catch((e) => e);
    expect(err.message).toMatch(/different machines/);
  });
  test("source and dest discovery run at the same time", async () => {
    let inFlight = 0;
    let peak = 0;
    const { runner } = fakeRunner({
      gate: async (s) => {
        if (s !== DISCOVERY_SCRIPT) return;
        inFlight++;
        peak = Math.max(peak, inFlight);
        await new Promise((r) => setTimeout(r, 20));
        inFlight--;
      },
    });
    await runMigration(parseMigrateArgs(["--from", "vps", "--to", `ubuntu@${NEW}`, "--stage", "preflight", "--dry-run"]), { runner, ...tmpDeps().deps });
    expect(peak).toBe(2);
  });
  test("a real run (fake hosts): setup || warm copy overlap, link probe flips Steam, catalog marked, cold after verify, perf rows, resume", async () => {
    let copyStarted!: () => void;
    const copying = new Promise<void>((r) => (copyStarted = r));
    let overlapped = false;
    const { runner, calls } = fakeRunner({
      gate: async (s) => {
        if (s.includes("subtrees over")) copyStarted();
        // The hand-installed packages step waits for the warm copy to start: only an overlapped pipeline gets past it.
        if (s.includes("WANT=(")) overlapped = await Promise.race([copying.then(() => true), new Promise<boolean>((r) => setTimeout(() => r(false), 2000))]);
      },
    });
    const t = tmpDeps();
    const r = await runMigration(parseMigrateArgs(["--from", "vps", "--to", `ubuntu@${NEW}`]), { runner, ...t.deps });
    expect(overlapped).toBe(true);
    const i = (re: RegExp) => calls.findIndex((c) => re.test(c.script));
    expect(i(/ensure_user/)).toBeLessThan(i(/head -c 33554432/));
    expect(i(/head -c 33554432/)).toBeLessThan(i(/subtrees over/));
    expect(r.link).toMatchObject({ rttMs: 90.2, cdnMBps: 45 });
    expect(r.streams).toBe(7);
    const state = JSON.parse(readFileSync(path.join(t.dir, "vps__ubuntu_198.51.100.20", "state.json"), "utf8"));
    expect(state.flags.skipSteam).toBe(false); // 45 MB/s CDN < 49 MB/s measured link: depots go over the link
    expect(state.done).toEqual(["preflight", "bootstrap", "sync", "cutover", "routing", "verify"]);
    expect(state.coldDone).toBe(true);
    expect(calls.some((c) => c.script.includes("+app_update"))).toBe(false);
    const cold = calls.findIndex((c) => c.script.includes("streams over /srv/old"));
    expect(cold).toBeGreaterThan(calls.findIndex((c) => c.script.includes("is-active")));
    expect(t.patches).toEqual([["new-box", { isCurrent: true, stock: "current", pingMs: 21, pingMeasured: true, checkedAt: NOW.toISOString() }]]);
    expect(readFileSync(t.sshConfig, "utf8")).toContain(`HostName ${NEW}`);
    expect(r.checks.filter((c) => !c.ok)).toEqual([]);
    const rows = parsePerf(readFileSync(path.join(t.dir, "perf.jsonl"), "utf8"));
    expect(rows.map((x) => x.stage)).toEqual(expect.arrayContaining(["discover-src", "discover-dest", "link-probe", "preflight", "bootstrap-fast", "link-probe-ssh", "setup", "warm-sync", "fetch", "after", "bootstrap+sync", "cutover", "routing", "verify", "cold-sync"]));
    const warm = rows.find((x) => x.stage === "warm-sync")!;
    expect(warm.parent).toBe("bootstrap+sync");
    expect(warm.floor_ms).toBeGreaterThan(0);
    expect(warm.method).toBe("7 rsync streams + 2 tar|zstd trap(s)");
    // all done: a second `--stage all` resumes to verify, reuses the saved flags and the manifest, never re-copies cold data
    calls.length = 0;
    await runMigration(parseMigrateArgs(["--from", "vps", "--to", `ubuntu@${NEW}`]), { runner, ...t.deps });
    expect(calls.filter((c) => c.where === "from")).toEqual([]);
    expect(calls.filter((c) => c.mutating)).toEqual([]);
  });
  test("catalog: no offer naming the IP is a note, never a failure; --catalog-offer picks one; hub errors are notes", async () => {
    const offers = [{ id: "a", notes: `old ${OLD}` }, { id: "b", plan: `B (${NEW}0)` }, { id: "c", tags: [`ip:${NEW}`] }];
    expect(findCatalogOffer(offers, NEW)?.id).toBe("c");
    expect(findCatalogOffer(offers.slice(0, 2), NEW)).toBeNull();
    expect(findCatalogOffer(offers, NEW, "a")?.id).toBe("a");
    const { runner } = fakeRunner();
    const t = tmpDeps({ catalog: { list: async () => { throw new Error("hub down"); }, patch: async () => {} } });
    const r = await runMigration(parseMigrateArgs(["--from", "vps", "--to", `ubuntu@${NEW}`, "--stage", "routing", "--no-dns", "--no-ssh-config"]), { runner, ...t.deps });
    expect(r.catalog).toEqual({ updated: false, note: "not updated (hub down)" });
  });
});

describe("perf ledger and advise", () => {
  const base = { run: "r1", ts: "2026-12-09T20:00:00.000Z", from: "vps", to: `ubuntu@${NEW}` };
  test("perfRow: MB/s, floor and gap; perfReport finds the #1 gap and diffs the run before", () => {
    const row = perfRow(base, { stage: "warm-sync", parent: "bootstrap+sync", ms: 600_000, bytes: 30e9, files: 100, floorMs: 500_000, method: "6 rsync streams" });
    expect(row).toMatchObject({ mbps: 50, floor_ms: 500_000, gap_x: 1.2, bytes_wire: 30e9 });
    expect(perfRow(base, { stage: "setup", ms: 100, method: "x" })).toMatchObject({ floor_ms: null, gap_x: null });
    // dry run: planned bytes over a stage that never ran is not a speed, and "0x its floor" is not a gap
    const dry = { ...base, dry: true };
    expect(perfRow(dry, { stage: "warm-sync", ms: 0, bytes: 45e9, floorMs: 966_000, method: "x" })).toMatchObject({ mbps: 0, gap_x: null, dry: true });
    expect(perfRow(dry, { stage: "discover-src", ms: 12_700, floorMs: 655, method: "x" })).toMatchObject({ gap_x: 19.39 });
    const r2 = { ...base, run: "r2" };
    const rows = [
      perfRow(base, { stage: "preflight", ms: 48_000, floorMs: 1000, method: "serial" }),
      perfRow(base, { stage: "warm-sync", ms: 2_040_000, floorMs: 1_500_000, method: "rsync" }),
      perfRow(r2, { stage: "preflight", ms: 12_000, floorMs: 1000, method: "parallel" }),
      perfRow(r2, { stage: "warm-sync", ms: 400_000, floorMs: 380_000, method: "rsync + tar" }),
      perfRow(r2, { stage: "cutover", ms: 90_000, floorMs: 20_000, method: "delta" }),
    ];
    const rep = perfReport(parsePerf(rows.map((x) => JSON.stringify(x)).join("\n") + "\n{bad json\n"))!;
    expect(rep.run).toBe("r2");
    expect(rep.prev?.run).toBe("r1");
    expect(rep.top).toMatchObject({ stage: "cutover", gapMs: 70_000 });
    const text = formatPerfReport(rep);
    expect(text).toContain("#1 gap: cutover, 70.0 s over its floor (4.5x)");
    expect(text).toMatch(/preflight\s+12\.0 s\s+1\.0 s\s+12x\s+-\s+-36\.0 s/);
    expect(perfReport(parsePerf(""))).toBeNull();
    expect(perfCommand(parseMigrateArgs(["perf"]), null).out).toMatch(/no runs recorded yet/);
    expect(JSON.parse(perfCommand(parseMigrateArgs(["perf", "--json", "--last", "2"]), rows.map((x) => JSON.stringify(x)).join("\n")).out)).toHaveLength(2);
  });
  test("advise: read-only scan of one host, 6 buckets, dormant logins, traps, projected smart vs full vs floor", async () => {
    const { runner, calls } = fakeRunner();
    const appended: string[] = [];
    const a = await adviseHost(parseMigrateArgs(["advise", "vps"]), { runner, log: () => {}, now: () => NOW, appendText: (_p, s) => void appended.push(s) });
    expect(calls.filter((c) => c.mutating)).toEqual([]);
    for (const c of calls) expect(() => assertReadOnly(c.script)).not.toThrow();
    expect(a.cold.map((c) => c.path)).toEqual(["/srv/old"]);
    expect(a.traps.map((t) => t.path)).toEqual(["/srv/agent", "/srv/game/.rustup"]);
    expect(a.link?.cdnMBps).toBe(45);
    expect(a.times!.smartSec).toBeLessThan(a.times!.fullSec);
    const text = formatAdvice(a);
    expect(text).toContain("CDN probe: 45.0 MB/s from Cloudflare");
    expect(text).toMatch(/3\.0 GB\s+\/srv\/old \(login old\)\s+newest file 40 days ago, 5,000 files/);
    expect(text).toMatch(/Smart move: sends .* before cutover \(\+ 1\.5 GB dormant after verify\); ~.* at 45 MB\/s \(dest CDN probe\) \(floor .*; the old serial full copy: ~.*\)/);
    expect(text).toContain("Command: compute migrate --from vps --to ubuntu@<new-ip>");
    expect(JSON.parse(appended[0])).toMatchObject({ stage: "advise-scan", findings: ["900,000 files", "slowest: srvstat 7.5 s, sysenabled 0.9 s, admin 0.0 s"] });
    expect(text).toContain("(slowest: srvstat 7.5 s, sysenabled 0.9 s, admin 0.0 s)");
  });
});

describe("stdin safety (the bug that skipped copy steps on the real move)", () => {
  const all = (["bootstrap", "sync", "cutover"] as const).flatMap((st) => planStage(ctxFor({ ...SMART(), excludes: ["*.log"] }), st));
  test("every $MSSH call has -n, a pipe or its own stdin; every rsync and steamcmd reads /dev/null", () => {
    let mssh = 0;
    let rsyncs = 0;
    for (const a of all) {
      for (const line of (a.script ?? "").split("\n")) {
        for (const m of line.matchAll(/\$MSSH(?!")\s+(\S+)/g)) {
          mssh++;
          if (m[1] !== "-n" && !/\|\s*$/.test(line.slice(0, m.index!))) expect(line.slice(m.index!)).toMatch(/\s<{1,2}\s*\S/);
        }
        if (/(^|[;&|]\s*|^\s*|rc=0; )rsync -/.test(line)) {
          rsyncs++;
          expect(line).toContain("</dev/null");
        }
        if (/steamcmd\.sh'? \+/.test(line)) expect(line).toContain("</dev/null");
      }
    }
    expect(mssh).toBeGreaterThan(8);
    expect(rsyncs).toBeGreaterThan(5);
  });
  const onBash = premise("bash", import.meta.url);
  const gitBash = process.platform === "win32" ? path.join(process.env.ProgramFiles || "C:\\Program Files", "Git", "bin", "bash.exe") : "bash";
  onBash.gate(test)("rs(): rsync exit 24 (files vanished) is success, any other code stops the script", () => {
    const def = /^rs\(\)\{.*$/m.exec(all.map((a) => a.script ?? "").join("\n"))![0];
    const run = (code: number) => spawnSync(gitBash, ["-c", `set -euo pipefail\nMSSH=ssh\nrsync(){ return ${code}; }\n${def}\nrs a b\necho after`], { encoding: "utf8" });
    expect(`${run(24).stdout}`).toContain("after");
    const bad = run(23);
    expect(bad.stdout).not.toContain("after");
    expect(bad.status).toBe(23);
  });
  onBash.gate(test)("ex(): turns the skip list into rsync excludes relative to each copy root", () => {
    const r = spawnSync(gitBash, ["-c", `${skipList(["/srv/game/.cache", "/srv/game/tools/target", "/srv/agent/x y"])}ex /srv/game; echo ---; ex /srv/agent; echo ---; ex /srv/gam; rm -f "$SKIP"`], { encoding: "utf8" });
    expect(r.stdout.replace(/\r/g, "").trim().split("\n")).toEqual(["--exclude=/.cache", "--exclude=/tools/target", "---", "--exclude=/x y", "---"]);
  });
});

// ---------------------------------------------------------------- real local copies (Linux: run through `compute`)

/** A fake `ssh`: drops options and the host, runs the remote command locally the way sshd would (sudo -n as a pass-through). */
function sshShim(dir: string): string {
  const p = path.join(dir, "ssh-shim");
  writeFileSync(p, `#!/usr/bin/env bash\nwhile [ "\${1#-}" != "$1" ]; do shift; done\nshift\nexec bash -c "sudo(){ [ \\"\\$1\\" = -n ] && shift; \\"\\$@\\"; }; $*"\n`);
  chmodSync(p, 0o755);
  return p;
}
/** The generated script, pointed at local dirs: source /srv -> <S>, every dest path under $DROOT, ssh through the shim. */
const localize = (script: string, S: string, shim: string) => script.replace(/\/srv/g, S).replace(/^MSSH=.*$/m, `MSSH=${shim}`).replace(/^DEST=.*$/m, "DEST=local");

describe("real local copies", () => {
  premise("os=linux,cmd:rsync", import.meta.url).gate(test)("the /srv fan-out really copies: skips stay out, --delete prunes strays but never skipped paths", () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "migrate-fanout-"));
    const S = `${root}/srv`;
    const D = `${root}/dst`;
    const sh = (c: string, env: Record<string, string> = {}) => spawnSync("bash", ["-c", c], { encoding: "utf8", env: { ...process.env, ...env } });
    sh(`mkdir -p "${S}/game/.cache" "${S}/game/maps/m1" "${S}/game/server/Saved" "${S}/agent/w" "${D}${S}/game/.cache" "${D}${S}/game/stray"
      echo a > "${S}/README.md"; echo s > "${S}/game/server/Saved/w.sav"; echo m > "${S}/game/maps/m1/x"; echo c > "${S}/game/.cache/big"; echo w > "${S}/agent/w/f"; ln -s game "${S}/link"
      echo keep > "${D}${S}/game/.cache/dest-only"; echo old > "${D}${S}/game/stray/old"`);
    const shim = sshShim(root);
    const src = SRC();
    src.srv.entries = [{ path: "/srv/game", bytes: 60 * GB }, { path: "/srv/agent", bytes: GB }];
    const ctx = { ...ctxFor(), src };
    for (const del of [false, true]) {
      const r = sh(`set -euo pipefail\n${localize(srvCopyScript(ctx, { del, skip: ["/srv/game/.cache"], patterns: [] }), S, shim)}`, { DROOT: D });
      expect(r.status).toBe(0);
    }
    const ls = sh(`cd "${D}${S}" && find . | sort`).stdout.trim().split("\n");
    for (const f of ["./game/server/Saved/w.sav", "./game/maps/m1/x", "./agent/w/f", "./README.md", "./link", "./game/.cache/dest-only"]) expect(ls).toContain(f);
    expect(ls).not.toContain("./game/.cache/big");
    expect(ls).not.toContain("./game/stray/old");
    sh(`rm -rf "${root}"`);
  });
  premise("os=linux,cmd:rsync,cmd:zstd,cmd:tar", import.meta.url).gate(test)("tar|zstd vs rsync on 2,500 small files: byte-for-byte and mode-for-mode identical, timed", () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "migrate-bench-"));
    const S = `${root}/srv`;
    const sh = (c: string, env: Record<string, string> = {}) => spawnSync("bash", ["-c", c], { encoding: "utf8", env: { ...process.env, ...env } });
    // 2,500 files, 2-18 KB of random data each (~25 MB), 50 dirs, a few modes, a symlink, a hard link, a space in a name.
    const { randomBytes } = require("node:crypto") as typeof import("node:crypto");
    const { mkdirSync } = require("node:fs") as typeof import("node:fs");
    for (let d = 1, i = 0; d <= 50; d++) {
      mkdirSync(`${S}/app/tree/d${d}`, { recursive: true });
      for (let f = 1; f <= 50; f++, i++) writeFileSync(`${S}/app/tree/d${d}/f${f}.dat`, randomBytes(((i * 7919) % 16384) + 2048)); // incompressible: zstd gets no help
    }
    const mk = sh(`set -e; chmod 600 "${S}/app/tree/d1/f1.dat"; chmod 755 "${S}/app/tree/d2/f2.dat"; mkdir -p "${S}/app/tree/with space"; echo x > "${S}/app/tree/with space/n o.txt"; ln -s ../d1/f1.dat "${S}/app/tree/d3/link"; ln "${S}/app/tree/d4/f4.dat" "${S}/app/tree/d5/hard"
      find "${S}/app" -type f | wc -l`);
    expect(mk.status).toBe(0);
    const shim = sshShim(root);
    const src = SRC();
    src.srv.entries = [{ path: "/srv/app", bytes: GB }];
    const ctx = { ...ctxFor(), src, streams: 1 };
    const run = (traps: string[], droot: string) => {
      sh(`mkdir -p "${droot}"`);
      const t = performance.now();
      const r = sh(`set -euo pipefail\n${localize(srvCopyScript(ctx, { del: false, skip: [], patterns: [], units: ["/srv/app/tree"], traps }), S, shim)}`, { DROOT: droot });
      if (r.status !== 0) console.log(`copy into ${droot} failed (${r.status}):\n${r.stdout}\n${r.stderr}`);
      return { ms: performance.now() - t, r };
    };
    const tarRun = run(["/srv/app/tree"], `${root}/viaTar`);
    const rsRun = run([], `${root}/viaRsync`);
    expect(tarRun.r.status).toBe(0);
    expect(rsRun.r.status).toBe(0);
    expect(tarRun.r.stdout).toContain("streamed");
    expect(rsRun.r.stdout).toContain(`synced ${S}/app/tree`);
    // names, types, modes, symlink targets, every file's sha256, and which files are hard-linked
    const manifest = (d: string) => sh(`cd "${d}" && find . -printf '%P %y %m %l\\n' | sort && find . -type f -print0 | sort -z | xargs -0 sha256sum && find . -type f -links +1 | sort`).stdout;
    const want = manifest(`${S}/app/tree`);
    expect(manifest(`${root}/viaTar${S}/app/tree`)).toBe(want);
    expect(manifest(`${root}/viaRsync${S}/app/tree`)).toBe(want);
    const files = Number(mk.stdout.trim().split("\n").pop());
    expect(files).toBe(2502);
    console.log(`BENCH small-files local: ${files} files, ${(Number(sh(`du -sb "${S}/app/tree" | cut -f1`).stdout) / 1e6).toFixed(1)} MB: tar|zstd ${tarRun.ms.toFixed(0)} ms, rsync ${rsRun.ms.toFixed(0)} ms, speedup ${(rsRun.ms / tarRun.ms).toFixed(2)}x`);
    sh(`rm -rf "${root}"`);
  }, 60_000);
});

describe("verify waits for loading maps", () => {
  const verifyRun = async (states: string[], wait = "90") => {
    const { runner } = fakeRunner();
    let polls = 0;
    const slept: number[] = [];
    const wrapped: Runner = async (where, script, o) => {
      if (script.includes("is-active") && script !== DISCOVERY_SCRIPT) {
        const st = states[Math.min(polls++, states.length - 1)];
        const r = await runner(where, script, o);
        const out = r.out.replace("S game-map@Island.service active", `S game-map@Island.service ${st === "loading" || st === "up" ? "active" : st}`);
        return { code: 0, out: st === "up" ? out : out.replace("L udp 0.0.0.0:7777\n", "") };
      }
      return runner(where, script, o);
    };
    const t = tmpDeps({ sleep: async (ms: number) => void slept.push(ms) });
    const r = await runMigration(parseMigrateArgs(["--from", "vps", "--to", `ubuntu@${NEW}`, "--stage", "verify", "--verify-wait", wait]), { runner: wrapped, ...t.deps }).then(
      (x) => ({ ok: true, checks: x.checks }),
      (e) => ({ ok: false, error: String(e.message) }),
    );
    return { r, polls, slept };
  };
  test("a map still loading: polls every 3 s and passes the moment its port binds", async () => {
    const { r, polls, slept } = await verifyRun(["loading", "loading", "up"]);
    expect(r.ok).toBe(true);
    expect(polls).toBe(3);
    expect(slept).toEqual([3000, 3000]);
  });
  test("a failed unit is not waited on", async () => {
    const { r, polls, slept } = await verifyRun(["failed"]);
    expect(r.ok).toBe(false);
    expect(polls).toBe(1);
    expect(slept).toEqual([]);
  });
  test("gives up after --verify-wait and fails on the unbound port", async () => {
    const { r, polls } = await verifyRun(["loading"], "6");
    expect(r.ok).toBe(false);
    expect(polls).toBe(3);
    expect((r as { error: string }).error).toMatch(/udp :7777/);
  });
});
