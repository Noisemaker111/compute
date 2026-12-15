// Test transport that behaves like an ssh client: it runs `bash -c <last arg>` with pipes of its own and relays
// stdin, stdout and stderr, so killing it drops the "connection" the way a dead ssh does (the caller's pipes close,
// the remote side's stdin ends and its writes fail). The remote command finds it in $CW_FAKE_SSH_PID.
//   node fake-ssh.mjs <command>
import { spawn } from "node:child_process";

const cmd = process.argv.at(-1);
const child = spawn("bash", ["-c", cmd], { stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, CW_FAKE_SSH_PID: String(process.pid) } });
process.stdin.pipe(child.stdin);
child.stdin.on("error", () => {});
child.stdout.pipe(process.stdout);
child.stderr.pipe(process.stderr);
child.on("close", (code, sig) => process.exit(code ?? (sig ? 255 : 1)));
