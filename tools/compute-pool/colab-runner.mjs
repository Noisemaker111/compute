// The door runner on Colab: one high-RAM CPU session (8 cores, 50 GB RAM, 0.26 units an hour of the prepaid balance) that
// sets itself up. `compute colab-runner` starts it when it is gone and does nothing when it answers; `door` calls that
// whenever it finds the session missing, and meanwhile checks on its other runners. Nothing polls it or keeps it alive.
//
// Colab lets one `colab ssh` in at a time and a landing opens three, so the session runs an sshd of its own and holds a
// reverse tunnel to the hub (the first ssh runner in ~/.door/config.json). Colab empties ~/.ssh/authorized_keys after each
// of its own connections and has its sshd on port 2222, so ours has another key file and port. The tunnel's key is made in
// the session, replaces the one before it, and may only open that one port on the hub and read the game mods Steam does
// not serve and the pinned build inputs (contentScript).
//
// The state file is what `door` reads: { state: "starting" | "ready" | "down", ssh: [options], notBefore, why }. "ready"
// means reachable; which repos the session may check is on the session itself (~/door/.passed/<repo>, written once that
// repo's own trunk has passed there: `door setup-runner`).
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, openSync, readFileSync, writeFileSync, writeSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { colabEnv, colabSshArgs, ensurePoolKey, localSessions, POOL_KEY, reapIdleColabWarm, startSession, stopSession } from "./colab.mjs";
import { tryLocalLock } from "./local-lock.mjs";
import { assertCloudAllowed, statePath } from "./state-dir.mjs";

export const COLAB_DOOR = "colab:door";
export const SESSION = "door-runner";
const HUB_PORT = 22022;
/** A start that has said nothing for this long died with its process. */
const STARTING_MS = 10 * 60_000;
/** After Colab refuses a session, the next try. */
const REFUSED_MS = 5 * 60_000;
const slash = (p) => p.replace(/\\/g, "/");

export const colabDoorFile = () => statePath("colab-door.json");
export function readColabDoor(file = colabDoorFile()) {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return { state: "down" };
  }
}
function writeColabDoor(next, file = colabDoorFile()) {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify({ ...next, at: Date.now() }, null, 1)}\n`);
}

/** `runners` with the Colab one first when it is ready, last when it is not (door still names it, which starts it). */
export function colabDoorFirst(runners, state = readColabDoor().state) {
  if (!runners.includes(COLAB_DOOR)) return runners;
  const rest = runners.filter((r) => r !== COLAB_DOOR);
  return state === "ready" ? [COLAB_DOOR, ...rest] : [...rest, COLAB_DOOR];
}

/** ssh options that reach the session through the hub, for a destination named `colab-door`. */
export const doorSshOptions = (hub, knownHosts) => [
  "-o", "HostName=localhost", "-o", `Port=${HUB_PORT}`, "-o", "User=root", "-o", `ProxyJump=${hub}`,
  "-o", `IdentityFile=${slash(POOL_KEY)}`, "-o", "IdentitiesOnly=yes",
  "-o", "HostKeyAlias=colab-door", "-o", "StrictHostKeyChecking=yes", "-o", `UserKnownHostsFile=${slash(knownHosts)}`,
];

/** The first plain ssh alias among door's runners: the machine the tunnel ends on. */
export function hubAlias(file = path.join(os.homedir(), ".door", "config.json")) {
  const c = JSON.parse(readFileSync(file, "utf8"));
  const hub = [c.runners ?? c.runner].flat().find((r) => r && !r.includes(":"));
  if (!hub) throw new Error("no ssh runner in ~/.door/config.json for the tunnel to end on");
  return hub;
}

/** In the session: our sshd's keys, and the tunnel's. Prints the tunnel's public key, then the host's. */
export const keysScript = (publicKeys) => `set -e
mkdir -p ~/.ssh /run/sshd; chmod 700 ~/.ssh
[ -f ~/.ssh/tunnel ] || ssh-keygen -q -t ed25519 -N "" -C colab-door -f ~/.ssh/tunnel
[ -f ~/.ssh/door_host ] || ssh-keygen -q -t ed25519 -N "" -C colab-door-host -f ~/.ssh/door_host
cat > ~/.ssh/door_keys <<'KEYS'
${publicKeys.join("\n")}
KEYS
chmod 600 ~/.ssh/door_keys
cat ~/.ssh/tunnel.pub ~/.ssh/door_host.pub
`;

/**
 * On the hub: what the tunnel's key may read. Only files this account can read go, so the session sees what it sees.
 * Nothing is compressed: gzip at idle weight on a busy hub was slower than the link (40 MB/s).
 */
export const contentScript = `#!/usr/bin/env bash
# What a Colab door session may read here (compute tools/compute-pool/colab-runner.mjs). The rest of the server is on Steam.
set -- \${SSH_ORIGINAL_COMMAND:-}
case "\${1:-}" in
  mods)
    cd /srv/ark/server/ShooterGame/Content/Mods || exit 1
    mods=()
    for m in [0-9]*.mod; do n=\${m%.mod}; [ -r "$m" ] && [ -r "$n/mod.info" ] && mods+=("$m" "$n"); done
    exec nice -n 19 tar -cf - --ignore-failed-read "\${mods[@]}"
    ;;
  input) # a pinned build input, by its SHA-256
    [[ "\${2:-}" =~ ^[0-9a-f]{64}$ ]] && exec cat ~/.cache/compute-pool/inputs-v1/"$2"
    ;;
esac
exit 1
`;

/** On the hub: this session's key in place of the last one's, and the port freed of a tunnel whose session vanished. */
export const authorizeScript = (tunnelKey) => `set -e
mkdir -p ~/.local/share/compute
cat > ~/.local/share/compute/colab-content.sh <<'CONTENT'
${contentScript}CONTENT
chmod 755 ~/.local/share/compute/colab-content.sh
f=~/.ssh/authorized_keys
grep -v ' colab-door$' "$f" > "$f.colab" || true
echo 'restrict,port-forwarding,permitlisten="localhost:${HUB_PORT}",permitopen="localhost:1",command="'"$HOME"'/.local/share/compute/colab-content.sh" ${tunnelKey}' >> "$f.colab"
chmod 600 "$f.colab"; mv "$f.colab" "$f"
old=$(ss -ltnpH "sport = :${HUB_PORT}" | grep -o 'pid=[0-9]*' | cut -d= -f2 | sort -u); [ -z "$old" ] || kill $old
`;

/** In the session: our sshd, then the tunnel. Fails when the hub refuses it. */
export const tunnelScript = ({ user, host, port }) => `set -e
[ ! -f /run/door-sshd.pid ] || kill $(cat /run/door-sshd.pid) 2>/dev/null || true
[ ! -f /run/door-tunnel.pid ] || kill $(cat /run/door-tunnel.pid) 2>/dev/null || true
printf 'DOOR_HUB=%s\\nDOOR_HUB_PORT=%s\\n' '${user}@${host}' '${port}' > ~/.ssh/door_hub
/usr/sbin/sshd -f /dev/null -h ~/.ssh/door_host -E /tmp/door-sshd.log -p 2022 -o ListenAddress=127.0.0.1 -o AuthorizedKeysFile=/root/.ssh/door_keys -o PermitRootLogin=prohibit-password -o PasswordAuthentication=no -o MaxSessions=100 -o MaxStartups=100 -o PidFile=/run/door-sshd.pid
setsid nohup ssh -N -i ~/.ssh/tunnel -p ${port} -o ExitOnForwardFailure=yes -o StrictHostKeyChecking=accept-new -o BatchMode=yes -o ServerAliveInterval=15 -o ServerAliveCountMax=3 -R localhost:${HUB_PORT}:127.0.0.1:2022 ${user}@${host} </dev/null >/tmp/door-tunnel.log 2>&1 &
echo $! > /run/door-tunnel.pid
sleep 2
kill -0 $! 2>/dev/null || { cat /tmp/door-tunnel.log; exit 1; }
`;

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

/** Opens the session's way in: keys, the hub's permission, the tunnel. Returns the ssh options that reach it. */
async function connect(hub, log) {
  const colab = colabSshArgs(SESSION, statePath("colab-known-hosts"), { force: true });
  ensurePoolKey();
  const keys = await sshRun(colab, keysScript([readFileSync(`${POOL_KEY}.pub`, "utf8").trim()]));
  const [tunnel, host] = [publicKeyOf(keys.out, "colab-door"), publicKeyOf(keys.out, "colab-door-host")];
  if (keys.code !== 0 || !tunnel || !host) throw new Error(`the session made no keys: ${keys.out.trim().slice(-300)}`);
  const allowed = await sshRun(["-o", "BatchMode=yes", hub], authorizeScript(tunnel));
  if (allowed.code !== 0) throw new Error(`${hub} did not take the tunnel's key: ${allowed.out.trim().slice(-300)}`);
  const wanted = ["hostname", "user", "port"];
  const lines = execFileSync("ssh", ["-G", hub], { encoding: "utf8", windowsHide: true }).split("\n");
  const at = Object.fromEntries(lines.map((l) => l.trim().split(" ")).filter(([k]) => wanted.includes(k)));
  const up = await sshRun(colab, tunnelScript({ user: at.user, host: at.hostname, port: at.port }));
  if (up.code !== 0) throw new Error(`the tunnel did not open: ${up.out.trim().slice(-300)}`);
  const known = statePath("colab-door-known-hosts");
  writeFileSync(known, `colab-door ${host}\n`);
  log(`colab-runner: ${SESSION} is reachable through ${hub}`);
  return doorSshOptions(hub, known);
}

const answers = async (ssh) => (await sshRun(["-o", "BatchMode=yes", "-o", "ConnectTimeout=8", ...ssh, "colab-door"], "true\n")).code === 0;

/** Brings the session up when it does not answer. One at a time; a second caller leaves at once. */
export async function colabRunnerUp({ log = console.log, now = Date.now(), output = "inherit" } = {}) {
  assertCloudAllowed("colab", "door runner");
  const lock = await tryLocalLock("colab-door-up");
  if (!lock) return log("colab-runner: already starting"), 0;
  try {
    const st = readColabDoor();
    if (st.notBefore > now) return log(`colab-runner: ${st.why}; next try in ${Math.ceil((st.notBefore - now) / 1000)} s`), 0;
    if (st.state === "ready" && (await answers(st.ssh))) return log("colab-runner: ready"), 0;
    writeColabDoor({ state: "starting" });
    const hub = hubAlias();
    let ssh = null;
    // The session can outlive its tunnel (the hub restarted); what it holds is then still good.
    if (localSessions().some((s) => s.name === SESSION)) {
      ssh = await connect(hub, log).catch((e) => (log(`colab-runner: the old session is gone (${e.message.slice(0, 160)})`), null));
      if (!ssh) await stopSession(SESSION);
    }
    if (!ssh) {
      // The account holds two sessions at once: one for the door, one for pool jobs.
      await reapIdleColabWarm({ log });
      const started = await startSession(SESSION, ["CPU"], { highMem: true, log });
      if (!started.ok) {
        const why = `Colab gave no session: ${started.tried.map((t) => t.message).join("; ").slice(0, 200)}`;
        writeColabDoor({ state: "down", why, notBefore: Date.now() + REFUSED_MS });
        return log(`colab-runner: ${why}`), 1;
      }
      ssh = await connect(hub, log);
    }
    writeColabDoor({ state: "ready", ssh });
    // door's own setup: its tools, then each repo's content, clone and build, which go on in the session by themselves.
    const door = path.join(os.homedir(), "Projects", "tokens-and-context", "tools", "door", "door.mjs");
    if (!existsSync(door)) throw new Error("no door checkout to set the runner up from");
    return await new Promise((resolve) => spawn(process.execPath, [door, "setup-runner", COLAB_DOOR], { stdio: ["ignore", output, output], windowsHide: true }).on("close", (code) => resolve(code ?? 1)));
  } catch (e) {
    writeColabDoor({ state: "down", why: e.message.slice(0, 300), notBefore: Date.now() + REFUSED_MS });
    log(`colab-runner: ${e.message}`);
    return 1;
  } finally {
    lock.release();
  }
}

/** `compute colab-runner [status]`; door starts it detached with `--log <file>`, where there is no terminal to write to. */
export async function colabRunnerCommand(argv) {
  const at = argv.indexOf("--log");
  if (at >= 0) {
    const fd = openSync(argv[at + 1], "a");
    return colabRunnerUp({ output: fd, log: (t) => writeSync(fd, `${new Date().toISOString()} ${t}\n`) });
  }
  if (argv[0] !== "status") return colabRunnerUp();
  const st = readColabDoor();
  const died = st.state === "starting" && Date.now() - st.at > STARTING_MS;
  console.log(`colab-runner: ${died ? "down (its start died)" : st.state}${st.why ? ` (${st.why})` : ""}`);
  return 0;
}
