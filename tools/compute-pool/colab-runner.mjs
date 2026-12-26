// The two Colab runners: high-RAM CPU sessions (8 cores, 50 GB RAM, 0.26 units an hour each, prepaid) that take Linux
// builds and tests from the PC and from the servers, and landing checks (`door` uses the first). Two sessions is all the
// account may have at once. On the machine with Colab's sign-in each has a keeper: one process that starts it, holds one
// connection open to it, and starts the next when that connection ends. Any job or landing that finds a session without a
// keeper starts one (startKeepers), so nothing has to be remembered after a reboot.
//
// Colab lets one `colab ssh` in at a time, so each session runs an sshd of its own and holds a reverse tunnel to every
// server (the ssh runners in ~/.door/config.json). Colab empties ~/.ssh/authorized_keys after each of its own connections
// and has its sshd on port 2222, so ours has another key file and port. The tunnel's key is made in the session, replaces
// the one before it, and may only open its two ports on a server. Colab's sign-in stays on the PC: an account on a server
// gets only a way in to the session, with a key of its own.
//
// The state file is what `door` and placement read: { state: "starting" | "ready" | "down", ssh: [options], notBefore, why }.
// "ready" means reachable; which repos door may check there is on the session (~/door/.passed/<repo>, written once that
// repo's own trunk has passed there: `door setup-runner`). A job goes only to a session that says its load just then
// (readColabRunners), which it does once it has its tools: on a server through the tunnel's second port, here from the
// file its keeper writes every 3 s. With the load it names the folders it holds under /srv, which is how a job that reads
// the game's files (data=/srv/ark/server) finds it. Those come from Steam (the repo's own `runnerSetup`), and the workshop
// mods Steam does not serve from a pack this machine keeps, so no server is asked for them.
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync, writeSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { colabEnv, colabSshArgs, ensurePoolKey, findColabExe, localSessions, POOL_KEY, reapIdleColabWarm, startSession, stopSession } from "./colab.mjs";
import { localLock, tryLocalLock } from "./local-lock.mjs";
import { assertCloudAllowed, isRealCloudBlocked, statePath } from "./state-dir.mjs";

export const COLAB_DOOR = "colab:door";
/** `host` is the name ssh and the tunnel's key go by; `spec` is door's name for it. */
export const RUNNERS = [
  { name: "door-runner", host: "colab-door", spec: COLAB_DOOR, port: 22022 },
  { name: "door-runner-2", host: "colab-door-2", spec: "colab:door-2", port: 22023 },
];
const CORES = 8;
/** A session that has not said its load for this long is gone, or has no tools yet. */
const LOAD_FRESH_MS = 30_000;
/** A start that has said nothing for this long died with its process. */
const STARTING_MS = 10 * 60_000;
/** After Colab refuses a session, the next try: soon at first, as it counts one that just ended for a little longer. */
const retryMs = (tries) => (tries < 6 ? 20_000 : 5 * 60_000);
const slash = (p) => p.replace(/\\/g, "/");
const KEY = path.basename(POOL_KEY);

export const stateFile = (runner = RUNNERS[0]) => statePath(`${runner.host}.json`);
/** Where the keeper here writes the session's load. */
export const loadFile = (runner) => statePath(`${runner.host}.load`);

export function readColabDoor(file = stateFile()) {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return { state: "down" };
  }
}
function writeState(runner, next) {
  const file = stateFile(runner);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify({ ...next, at: Date.now() }, null, 1)}\n`);
}

/** What a session says of itself, "<1-minute load> <folder> <folder>": { load, data }, or null. */
export function parseWord(said) {
  const [load, ...data] = said.trim().split(/\s+/);
  return /^[\d.]+$/.test(load) ? { load: Number.parseFloat(load), data } : null;
}

/** The session's word as its keeper here last wrote it, or null when that is old. */
export function readWord(file, now = Date.now()) {
  try {
    return now - statSync(file).mtimeMs < LOAD_FRESH_MS ? parseWord(readFileSync(file, "utf8")) : null;
  } catch {
    return null;
  }
}

/** The session's word through the tunnel; null when there is no tunnel here, or no tools there yet. */
export function askWord(port, timeoutMs = 1500) {
  return new Promise((resolve) => {
    let said = "";
    const sock = net.connect({ host: "127.0.0.1", port, timeout: timeoutMs });
    sock.on("data", (d) => (said += d)).on("timeout", () => sock.destroy()).on("error", () => {});
    sock.on("close", () => resolve(parseWord(said)));
  });
}

/** The runners a job can go to from here, idlest first: [{ name, host, ssh, load, data, cores }]. */
export async function readColabRunners() {
  const all = await Promise.all(RUNNERS.map(async (r) => {
    const { ssh } = readColabDoor(stateFile(r));
    const word = !ssh || isRealCloudBlocked() ? null : findColabExe() ? readWord(loadFile(r)) : await askWord(r.port + 10);
    return { name: r.name, host: r.host, cores: CORES, ssh, load: null, ...word };
  }));
  return all.filter((r) => r.load != null).sort((a, b) => a.load - b.load);
}

/** `runners` with the Colab one first when it is ready, last when it is not (door still names it, which starts it). */
export function colabDoorFirst(runners, state = readColabDoor().state) {
  if (!runners.includes(COLAB_DOOR)) return runners;
  const rest = runners.filter((r) => r !== COLAB_DOOR);
  return state === "ready" ? [COLAB_DOOR, ...rest] : [...rest, COLAB_DOOR];
}

/** ssh options that reach the session: through the server `hub` from the PC, straight to the tunnel's end on a server. */
export const doorSshOptions = (runner, { hub = null, key, knownHosts }) => [
  "-o", "HostName=localhost", "-o", `Port=${runner.port}`, "-o", "User=root", ...(hub ? ["-o", `ProxyJump=${hub}`] : []),
  "-o", `IdentityFile=${slash(key)}`, "-o", "IdentitiesOnly=yes",
  "-o", `HostKeyAlias=${runner.host}`, "-o", "StrictHostKeyChecking=yes", "-o", `UserKnownHostsFile=${slash(knownHosts)}`,
];

/** The plain ssh aliases among door's runners: the servers. The PC goes through the first. */
export function serverAliases(file = path.join(os.homedir(), ".door", "config.json")) {
  const c = JSON.parse(readFileSync(file, "utf8"));
  const servers = [c.runners ?? c.runner].flat().filter((r) => r && !r.includes(":"));
  if (!servers.length) throw new Error("no ssh runner in ~/.door/config.json for the tunnel to end on");
  return servers;
}

/** On a server: runs `body` as each account there that uses compute, the login's own and those it may act for. */
const asAccounts = (body) => `for h in "$HOME" $(ls -d /home/* 2>/dev/null | grep -vx "$HOME"); do
  u=$(stat -c %U "$h")
  if [ "$h" = "$HOME" ]; then as=(bash -s); elif [ "$u" != "$(id -un)" ]; then as=(sudo -n -u "$u" env HOME="$h" bash -s); else continue; fi
  "\${as[@]}" 2>/dev/null <<'BODY' || true
[ -d ~/.compute-fleet ] || exit 0
cd ~
${body}
BODY
done
`;

/** On a server: each account's own key for the sessions, made on first use. Prints the public ones. */
export const accountKeysScript = asAccounts(`umask 077; mkdir -p ~/.ssh
[ -f ~/.ssh/${KEY} ] || ssh-keygen -q -t ed25519 -N "" -C compute-pool -f ~/.ssh/${KEY}
cat ~/.ssh/${KEY}.pub`);

/** On a server: tells each account how to reach the session. */
export const accountStateScript = (runner, hostKey, now = Date.now()) => asAccounts(`echo '${runner.host} ${hostKey}' > ~/.compute-fleet/${runner.host}-known-hosts
sed "s|@HOME@|$HOME|g" > ~/.compute-fleet/${runner.host}.json <<'STATE'
${JSON.stringify({ state: "ready", ssh: doorSshOptions(runner, { key: `@HOME@/.ssh/${KEY}`, knownHosts: `@HOME@/.compute-fleet/${runner.host}-known-hosts` }), at: now })}
STATE`);

/** In the session: our sshd's keys, and the tunnel's. Prints the tunnel's public key, then the host's. */
export const keysScript = (runner, publicKeys) => `set -e
mkdir -p ~/.ssh /run/sshd; chmod 700 ~/.ssh
rm -f ~/.ssh/tunnel ~/.ssh/tunnel.pub
ssh-keygen -q -t ed25519 -N "" -C ${runner.host} -f ~/.ssh/tunnel
[ -f ~/.ssh/door_host ] || ssh-keygen -q -t ed25519 -N "" -C door-host -f ~/.ssh/door_host
cat > ~/.ssh/door_keys <<'KEYS'
${publicKeys.join("\n")}
KEYS
chmod 600 ~/.ssh/door_keys
cat ~/.ssh/tunnel.pub ~/.ssh/door_host.pub
`;

/** On a server: this session's key in place of the last one's, and the port freed of a tunnel whose session vanished. */
export const authorizeScript = (runner, tunnelKey) => `set -e
f=~/.ssh/authorized_keys
grep -v ' ${runner.host}$' "$f" > "$f.colab" || true
echo 'restrict,port-forwarding,permitlisten="localhost:${runner.port}",permitlisten="localhost:${runner.port + 10}",permitopen="localhost:1",command="false" ${tunnelKey}' >> "$f.colab"
chmod 600 "$f.colab"; mv "$f.colab" "$f"
old=$(ss -ltnpH "sport = :${runner.port}" | grep -o 'pid=[0-9]*' | cut -d= -f2 | sort -u); [ -z "$old" ] || kill $old
`;

/** In the session, for its keeper: its word every 3 s, and only that it is preparing until its tools are in. A folder still being filled ends in .part. */
export const LOAD_LOOP = "while :; do if [ -e ~/.runner-tools ]; then echo $(cut -d' ' -f1 /proc/loadavg) $(ls -d /srv/*/* 2>/dev/null | grep -v '[.]part$'); else echo preparing; fi; sleep 3; done";

/** In the session: answers each connection with its load, or closes it wordless until its tools are in. */
const LOAD_SERVER = `import glob, os, socket
s = socket.socket(); s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1); s.bind(("127.0.0.1", 2023)); s.listen(64)
while True:
    c, _ = s.accept()
    try:
        if os.path.exists("/root/.runner-tools"): c.sendall(" ".join([open("/proc/loadavg").read().split()[0]] + [p for p in glob.glob("/srv/*/*") if not p.endswith(".part")]).encode() + b"\\n")
        c.close()
    except OSError: pass
`;

/** In the session: our sshd, then a tunnel to each server, opened again whenever it drops. Fails when the first is refused. */
export const tunnelScript = (runner, servers) => `set -e
[ ! -f /run/door-sshd.pid ] || kill $(cat /run/door-sshd.pid) 2>/dev/null || true
for f in /run/door-tunnel*.pid; do [ ! -f $f ] || kill -- -$(cat $f) 2>/dev/null || kill $(cat $f) 2>/dev/null || true; rm -f $f; done
/usr/sbin/sshd -f /dev/null -h ~/.ssh/door_host -E /tmp/door-sshd.log -p 2022 -o ListenAddress=127.0.0.1 -o AuthorizedKeysFile=/root/.ssh/door_keys -o PermitRootLogin=prohibit-password -o PasswordAuthentication=no -o MaxSessions=100 -o MaxStartups=100 -o PidFile=/run/door-sshd.pid
cat > ~/.ssh/load.py <<'LOAD'
${LOAD_SERVER}LOAD
[ ! -f /run/door-load.pid ] || kill $(cat /run/door-load.pid) 2>/dev/null || true
setsid nohup python3 -I ~/.ssh/load.py </dev/null >/tmp/door-load.log 2>&1 &
echo $! > /run/door-load.pid
cat > ~/.ssh/tunnel.sh <<'TUNNEL'
while :; do
  ssh -N -i ~/.ssh/tunnel -p "$2" -o ExitOnForwardFailure=yes -o StrictHostKeyChecking=accept-new -o BatchMode=yes -o ServerAliveInterval=15 -o ServerAliveCountMax=3 -R localhost:${runner.port}:127.0.0.1:2022 -R localhost:${runner.port + 10}:127.0.0.1:2023 "$1"
  sleep 5
done
TUNNEL
${servers.map((s, i) => `setsid nohup bash ~/.ssh/tunnel.sh ${s.user}@${s.host} ${s.port} </dev/null >/tmp/door-tunnel${i}.log 2>&1 &
echo $! > /run/door-tunnel${i}.pid`).join("\n")}
sleep 3
if grep -iE 'denied|failed|refused' /tmp/door-tunnel0.log; then exit 1; fi
`;

/** On a server: the workshop mods this account can read, packed. */
const MODS_PACK = `cd /srv/ark/server/ShooterGame/Content/Mods || exit 1
mods=(); for m in [0-9]*.mod; do n=\${m%.mod}; [ -r "$m" ] && [ -r "$n/mod.info" ] && mods+=("$m" "$n"); done
[ \${#mods[@]} -gt 0 ] && exec nice -n 19 tar -czf - --ignore-failed-read "\${mods[@]}"`;

/** Gives the session the mods pack (~/ark-mods.tar.gz there), made once from the last server and kept here. */
async function sendMods(ssh, host) {
  const pack = statePath("ark-mods.tar.gz");
  const pipe = (args, stdio) => new Promise((resolve, reject) => {
    const child = spawn("ssh", [...QUIET, ...args], { stdio: [...stdio, "ignore"], windowsHide: true });
    child.on("error", reject).on("close", (code) => (code === 0 ? resolve() : reject(new Error(`the mods pack did not get across (ssh exit ${code})`))));
  });
  if (!existsSync(pack)) {
    await pipe([serverAliases().at(-1), MODS_PACK], ["ignore", openSync(`${pack}.part`, "w")]);
    renameSync(`${pack}.part`, pack);
  }
  await pipe([...ssh, host, "cat > ~/ark-mods.part && mv ~/ark-mods.part ~/ark-mods.tar.gz"], [openSync(pack, "r"), "ignore"]);
}

/** Runs `script` with bash over ssh with these arguments; resolves { code, out }. */
function sshRun(args, script) {
  return new Promise((resolve) => {
    const child = spawn("ssh", ["-T", ...args, "bash -s"], { env: colabEnv(), windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
    let out = "";
    child.stdout.on("data", (c) => (out += c));
    child.stderr.on("data", (c) => (out += c));
    child.on("error", (e) => resolve({ code: 255, out: e.message }));
    child.on("close", (code) => resolve({ code: code ?? 255, out }));
    child.stdin.on("error", () => {});
    child.stdin.end(script);
  });
}

/** The public key with this comment in a script's output. */
export const publicKeyOf = (out, comment) => out.split("\n").map((l) => l.trim()).find((l) => /^ssh-ed25519 \S+ /.test(l) && l.endsWith(` ${comment}`));

const sshTarget = (alias) => {
  const lines = execFileSync("ssh", ["-G", alias], { encoding: "utf8", windowsHide: true }).split("\n");
  const at = Object.fromEntries(lines.map((l) => l.trim().split(" ")).filter(([k]) => ["hostname", "user", "port"].includes(k)));
  return { alias, user: at.user, host: at.hostname, port: at.port };
};
const QUIET = ["-o", "BatchMode=yes", "-o", "ConnectTimeout=8"];

/**
 * Opens the session's way in: keys, each server's permission and accounts, the tunnels. Returns the ssh options that
 * reach it from here. A server that does not answer is left out; the first is this machine's own way and must.
 */
async function connect(runner, log) {
  ensurePoolKey();
  const servers = serverAliases().map(sshTarget);
  const accounts = await Promise.all(servers.map((s) => sshRun([...QUIET, s.alias], accountKeysScript)));
  const accountKeys = accounts.flatMap((a) => a.out.split("\n").map((l) => l.trim()).filter((l) => /^ssh-ed25519 \S+ compute-pool$/.test(l)));
  // Colab's own ssh now and then lets a first connection hang; only a session that fails three is gone.
  const colab = async (script) => {
    for (let i = 0; ; i++) {
      const r = await sshRun(colabSshArgs(runner.name, statePath("colab-known-hosts"), { force: i > 0 }), script);
      if (r.code !== 255 || i === 2) return r;
    }
  };
  const keys = await colab(keysScript(runner, [readFileSync(`${POOL_KEY}.pub`, "utf8").trim(), ...accountKeys]));
  const [tunnel, host] = [publicKeyOf(keys.out, runner.host), publicKeyOf(keys.out, "door-host")];
  if (keys.code !== 0 || !tunnel || !host) throw new Error(`the session made no keys: ${keys.out.trim().slice(-300)}`);
  const took = await Promise.all(servers.map(async (s, i) => {
    const r = await sshRun([...QUIET, s.alias], `${authorizeScript(runner, tunnel)}\n${accountStateScript(runner, host)}`);
    if (r.code === 0) return s;
    if (i === 0) throw new Error(`${s.alias} did not take the tunnel's key: ${r.out.trim().slice(-300)}`);
    log(`colab-runner: jobs from ${s.alias} do not reach ${runner.name}, it did not take the tunnel's key: ${r.out.trim().slice(-200)}`);
    return null;
  }));
  const open = took.filter(Boolean);
  const up = await colab(tunnelScript(runner, open));
  if (up.code !== 0) throw new Error(`the tunnel did not open: ${up.out.trim().slice(-300)}`);
  const knownHosts = statePath(`${runner.host}-known-hosts`);
  writeFileSync(knownHosts, `${runner.host} ${host}\n`);
  log(`colab-runner: ${runner.name} is reachable from here and ${open.map((s) => s.alias).join(", ")}`);
  return doorSshOptions(runner, { hub: servers[0].alias, key: POOL_KEY, knownHosts });
}

/** Whether the session answers, and whether its tools are in: "tools", "bare" or null. */
async function answers(runner, ssh) {
  const r = await sshRun([...QUIET, ...ssh, runner.host], "[ -e ~/.runner-tools ] && echo tools || echo bare\n");
  return r.code === 0 ? r.out.trim().split("\n").at(-1) : null;
}

/**
 * door's own setup of the session: its tools, then each busy repo's content, clone and build, which go on there by
 * themselves. Tried again each minute until it works or `ended` says the session is no more.
 */
function setUp(runner, ssh, io) {
  const { log, output, ended } = io;
  const door = path.join(os.homedir(), "Projects", "tokens-and-context", "tools", "door", "door.mjs");
  if (!existsSync(door)) throw new Error("no door checkout to set the runner up from");
  // Beside the tools, which take longer; the repo's setup there waits for it.
  sendMods(ssh, runner.host).catch((e) => log(`colab-runner: ${runner.name}: ${e.message}`));
  spawn(process.execPath, [door, "setup-runner", runner.spec], { stdio: ["ignore", output, output], windowsHide: true })
    .on("error", (e) => log(`colab-runner: ${runner.name} was not set up: ${e.message}`))
    .on("close", async (code) => {
      if (code === 0) await sshRun([...QUIET, ...ssh, runner.host], "touch ~/.runner-tools\n");
      log(`colab-runner: ${runner.name} ${code === 0 ? "takes jobs" : `was not set up (exit ${code})`}`);
      if (code !== 0) setTimeout(() => ended.aborted || setUp(runner, ssh, io), 60_000).unref();
    });
}

/** Brings the session up when it does not answer; true once it is reachable. Its tools may still be on their way in then. */
async function bringUp(runner, io, tries) {
  const { log } = io;
  const st = readColabDoor(stateFile(runner));
  const now = st.state === "ready" ? await answers(runner, st.ssh) : null;
  if (now === "tools") return true;
  // One at a time: both write the same files on the servers, and Colab counts the sessions.
  const turn = await localLock("colab-connect");
  try {
    let ssh = now ? st.ssh : null;
    if (!ssh) writeState(runner, { state: "starting" });
    // The session can outlive its tunnel (the server restarted); what it holds is then still good.
    if (!ssh && localSessions().some((s) => s.name === runner.name)) {
      ssh = await connect(runner, log).catch((e) => (log(`colab-runner: the old ${runner.name} is gone (${e.message.slice(0, 160)})`), null));
      if (!ssh) await stopSession(runner.name);
    }
    if (!ssh) {
      await reapIdleColabWarm({ maxWarm: 0, log });
      const started = await startSession(runner.name, ["CPU"], { highMem: true, log });
      if (!started.ok) throw new Error(`Colab gave no session: ${started.tried.map((t) => t.message).join("; ").slice(0, 200)}`);
      ssh = await connect(runner, log);
    }
    writeState(runner, { state: "ready", ssh });
    setUp(runner, ssh, io);
    return true;
  } catch (e) {
    writeState(runner, { state: "down", why: e.message.slice(0, 300), notBefore: Date.now() + retryMs(tries) });
    log(`colab-runner: ${runner.name}: ${e.message}`);
    return false;
  } finally {
    turn.release();
  }
}

/** Resolves when the session's connection ends; until then its load goes to the load file here. */
function whileItLives(runner) {
  const file = loadFile(runner);
  return new Promise((resolve) => {
    const args = ["-T", ...QUIET, "-o", "ServerAliveInterval=10", "-o", "ServerAliveCountMax=3", ...readColabDoor(stateFile(runner)).ssh, runner.host, LOAD_LOOP];
    const child = spawn("ssh", args, { stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
    child.stdout.on("data", (d) => {
      const said = String(d).trim().split("\n").at(-1);
      if (parseWord(said)) writeFileSync(file, said);
    });
    child.on("error", resolve);
    child.on("close", resolve);
  }).then(() => rmSync(file, { force: true }));
}

const CLI = fileURLToPath(new URL("../compute.mjs", import.meta.url));
const keeperArgs = (runner, log) => [CLI, "colab-runner", "keep", runner.name, "--log", log];

/** The keeper: the session up, held, and then a new keeper, which runs the code as it is by then. */
async function keep(runner, logFile) {
  assertCloudAllowed("colab", "runner");
  const lock = await tryLocalLock(`keep-${runner.host}`);
  if (!lock) return 0;
  const output = openSync(logFile, "a");
  const log = (t) => writeSync(output, `${new Date().toISOString()} ${t}\n`);
  const end = new AbortController();
  // A job that needs a session to itself has this one's place for now (lendSecondRunner).
  for (let lent; (lent = (readColabDoor(stateFile(runner)).lentUntil ?? 0) - Date.now()) > 0; ) await new Promise((ok) => setTimeout(ok, Math.min(lent, 15_000)));
  for (let tries = 0; !(await bringUp(runner, { log, output, ended: end.signal }, tries)); tries++) await new Promise((ok) => setTimeout(ok, retryMs(tries)));
  await whileItLives(runner);
  end.abort();
  log(`colab-runner: ${runner.name} went away; starting it again`);
  lock.release();
  spawn(process.execPath, keeperArgs(runner, logFile), { detached: true, stdio: "ignore", windowsHide: true }).unref();
  return 0;
}

/**
 * The account has two sessions at most, so a job that needs one of its own (a GPU, or a machine nothing else runs on) gets
 * the second runner's place: that session ends, its jobs start again elsewhere, and its keeper waits until `giveBack`.
 */
export async function lendSecondRunner() {
  const runner = RUNNERS[1];
  if (!localSessions().some((s) => s.name === runner.name)) return false;
  writeState(runner, { state: "down", why: "lent to a job that needs a session of its own", lentUntil: Date.now() + 2 * 3600_000 });
  await stopSession(runner.name);
  return true;
}
export function giveBack() {
  writeState(RUNNERS[1], { state: "down" });
  startKeepers();
}

/** The runners nobody keeps here: no fresh load, no start under way, no refusal being waited out. */
export function unkept(now = Date.now()) {
  return RUNNERS.filter((r) => {
    const st = readColabDoor(stateFile(r));
    return readWord(loadFile(r), now) == null && !(st.state === "starting" && now - st.at < STARTING_MS) && !((st.lentUntil ?? st.notBefore) > now);
  });
}

/** Starts the keepers that are missing, on the machine with Colab's sign-in; anywhere else there is nothing to start. `handed` settles once they are off. */
export function startKeepers(log = statePath("colab-runner.log")) {
  if (!findColabExe() || isRealCloudBlocked()) return { missing: [], handed: null };
  const missing = unkept();
  const handed = missing.map((r) => {
    const argv = [process.execPath, ...keeperArgs(r, log)];
    // On Windows a child dies with the command that started it (its Job Object), so Windows itself starts this one.
    const ps = "$si = New-CimInstance -ClassName Win32_ProcessStartup -ClientOnly -Property @{ShowWindow=[uint16]0}; Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{CommandLine=$env:KEEPER; ProcessStartupInformation=$si} | Out-Null";
    const child = process.platform === "win32"
      ? spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", ps], { env: { ...process.env, KEEPER: argv.map((a) => `"${a}"`).join(" ") }, stdio: "ignore", windowsHide: true })
      : spawn(argv[0], argv.slice(1), { detached: true, stdio: "ignore" });
    if (process.platform !== "win32") child.unref();
    return new Promise((ok) => child.on("error", ok).on(process.platform === "win32" ? "close" : "spawn", ok));
  });
  return { missing, handed: Promise.all(handed) };
}

/** `compute colab-runner [status]`: starts the keepers that are missing. `keep <name>` is a keeper itself. */
export async function colabRunnerCommand(argv) {
  const at = argv.indexOf("--log");
  const logFile = at >= 0 ? argv[at + 1] : statePath("colab-runner.log");
  if (argv[0] === "keep") return keep(RUNNERS.find((r) => r.name === argv[1]), logFile);
  if (argv[0] !== "status") {
    const { missing, handed } = startKeepers(logFile);
    await handed;
    console.log(missing.length ? `colab-runner: starting ${missing.map((r) => r.name).join(" and ")} (${logFile})` : "colab-runner: nothing to start");
    return 0;
  }
  const running = await readColabRunners();
  for (const r of RUNNERS) {
    const st = readColabDoor(stateFile(r));
    const word = running.find((x) => x.name === r.name);
    console.log(`${r.name}: ${word ? `takes jobs, load ${word.load} on ${CORES} cores${word.data.length ? `, holds ${word.data.join(" ")}` : ""}` : `${st.state}${st.state === "ready" ? ", its tools are not in yet or nobody keeps it" : ""}${st.why ? ` (${st.why})` : ""}`}`);
  }
  return 0;
}
