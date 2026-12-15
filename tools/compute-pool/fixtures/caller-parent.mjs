// The shell that runs compute, in orphan.test.mjs: starts caller-leaf.mjs and waits on it, until the test kills this
// process with no handler running (as an agent's TaskStop does on Windows). argv: <leaf> <port>
// detached: Node puts its children in a kill-on-close Job Object, so they would die with it; a shell's do not.
import { spawn } from "node:child_process";

const leaf = spawn(process.execPath, process.argv.slice(2), { stdio: "ignore", detached: true, windowsHide: true });
leaf.on("exit", (code) => process.exit(code ?? 0));
