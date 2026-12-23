// install.sh on Linux, run for real against stand-ins for systemctl, loginctl, curl and pkill (nothing touches this
// machine's services or workers): a plain `curl | bash` installs a user service with linger, keeps the join token off every
// command line, replaces an older hand-made unit, waits for the worker's own "Connected to" line and prints its NODE_ID.
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { premise } from "../../tools/premise.mjs";
import { renderInstallSh } from "./installers";

let tmp = "";
afterEach(() => {
  if (tmp) {
    spawnSync("pkill", ["-f", path.join(tmp, "home")]);
    rmSync(tmp, { recursive: true, force: true });
  }
  tmp = "";
});

const exe = (dir: string, name: string, body: string) => {
  writeFileSync(path.join(dir, name), `#!/usr/bin/env bash\n${body}\n`);
  chmodSync(path.join(dir, name), 0o755);
};

function sandbox({ systemd = true } = {}) {
  tmp = mkdtempSync(path.join(os.tmpdir(), "install-sh-"));
  const bin = path.join(tmp, "bin");
  const home = path.join(tmp, "home");
  const calls = path.join(tmp, "calls.log");
  mkdirSync(bin);
  mkdirSync(path.join(home, ".config", "systemd", "user"), { recursive: true });
  // The "worker": saves a config like the real one, says it connected, then stays up like a service.
  const worker = `import fs from "node:fs";import p from "node:path";const d=process.env.COMPUTE_WORKER_DIR;fs.writeFileSync(p.join(d,"config.json"),JSON.stringify({nodeId:"pool-box-abc123",label:process.argv[process.argv.indexOf("--name")+1]}));console.log("Connected to "+process.argv[process.argv.indexOf("--hub")+1]+" as x");console.log("token "+(process.env.COMPUTE_TOKEN?"from env":"MISSING")+" args "+process.argv.slice(2).join(" "));if(process.env.FAKE_EXIT)process.exit(0);setInterval(()=>{},1e6);`;
  exe(bin, "curl", `out=""; while [ $# -gt 0 ]; do [ "$1" = -o ] && out="$2"; shift; done; printf '%s' '${worker.replace(/'/g, "'\\''")}' > "$out"`);
  exe(bin, "loginctl", `echo "loginctl $*" >> ${calls}; [ "$1" = show-user ] && echo no; exit 0`);
  exe(bin, "pkill", `echo "pkill $*" >> ${calls}; exit 1`);
  exe(
    bin,
    "systemctl",
    `echo "systemctl $*" >> ${calls}
[ "$2" = show-environment ] && exit ${systemd ? 0 : 1}
if [ "$2" = enable ]; then
  unit="$HOME/.config/systemd/user/compute-worker.service"
  envf=$(sed -n 's/^EnvironmentFile=//p' "$unit"); start=$(sed -n 's/^ExecStart=//p' "$unit"); log=$(sed -n 's/^StandardOutput=append://p' "$unit")
  ( set -a; . "$envf"; set +a; eval "exec $start" >> "$log" 2>&1 ) &
fi
exit 0`,
  );
  return { bin, home, calls };
}

const run = (s: ReturnType<typeof sandbox>, env: Record<string, string>) =>
  spawnSync("bash", ["-c", renderInstallSh("https://hub.example")], {
    encoding: "utf8",
    timeout: 30_000,
    env: { PATH: `${s.bin}:${path.dirname(process.execPath)}:/usr/bin:/bin`, HOME: s.home, ...env },
  });

premise("os=linux", import.meta.url).gate(describe)("install.sh on Linux", () => {
  it("installs a user service with linger, token only in a 0600 env file, and prints NODE_ID", () => {
    const s = sandbox();
    // A hand-made unit from before (Dec 14, the pool box) must not keep a second worker on the same saved id.
    writeFileSync(path.join(s.home, ".config/systemd/user/pool-box-worker.service"), "[Service]\nExecStart=/usr/bin/node /root/.compute-worker/compute-worker.mjs --hub x\n");
    const r = run(s, { COMPUTE_TOKEN: "join-secret-123", COMPUTE_NODE_NAME: "pool-box", COMPUTE_DEDICATED: "1" });
    expect(r.status, r.stderr + r.stdout).toBe(0);
    expect(r.stdout).toMatch(/^NODE_ID=pool-box-abc123$/m);
    expect(r.stdout).toContain("Replaced older unit pool-box-worker.service");
    const unit = readFileSync(path.join(s.home, ".config/systemd/user/compute-worker.service"), "utf8");
    expect(unit).toContain("Restart=always");
    expect(unit).toContain("WantedBy=default.target");
    expect(unit).toMatch(/ExecStart=.*--hub https:\/\/hub\.example '--name' 'pool-box' '--dedicated'/);
    expect(unit).not.toContain("join-secret-123");
    const envFile = path.join(s.home, ".compute-worker", "worker.env");
    expect(readFileSync(envFile, "utf8")).toContain("COMPUTE_TOKEN=join-secret-123");
    expect(statSync(envFile).mode & 0o777).toBe(0o600);
    expect(existsSync(path.join(s.home, ".config/systemd/user/pool-box-worker.service"))).toBe(false);
    const calls = readFileSync(s.calls, "utf8");
    expect(calls).toMatch(/loginctl enable-linger \S+/);
    expect(calls).toContain("systemctl --user enable --now compute-worker.service");
    expect(readFileSync(path.join(s.home, ".compute-worker", "worker.log"), "utf8")).toContain("token from env");
  });

  it("without a systemd user manager it runs the worker in the foreground and says so", () => {
    const s = sandbox({ systemd: false });
    const r = run(s, { COMPUTE_TOKEN: "t", FAKE_EXIT: "1" });
    expect(r.status).toBe(0);
    expect(r.stderr).toContain("No systemd user manager here");
    expect(r.stdout).toContain("Connected to https://hub.example");
    expect(existsSync(path.join(s.home, ".config/systemd/user/compute-worker.service"))).toBe(false);
  });

  it("prefers a staged native Blood binary over Node when executable and healthy", () => {
    const s = sandbox();
    const bloodDir = path.join(s.home, ".cache", "blood-bins");
    mkdirSync(bloodDir, { recursive: true });
    const bloodBin = path.join(bloodDir, "compute-worker");
    exe(
      bloodDir,
      "compute-worker",
      `if [ "\${1:-}" = "--version" ]; then echo "compute-worker 0.1.0-blood"; exit 0; fi
printf '{"nodeId":"blood-box-123456","label":"blood-box"}\\n' > "$COMPUTE_WORKER_DIR/config.json"
echo "Connected to https://hub.example as blood-box (1 Hz binary delta telemetry)"
sleep 30`,
    );
    const r = run(s, { COMPUTE_TOKEN: "join-secret-456", COMPUTE_NODE_NAME: "blood-box", COMPUTE_DEDICATED: "1" });
    expect(r.status, r.stderr + r.stdout).toBe(0);
    expect(r.stdout).toMatch(/^NODE_ID=blood-box-123456$/m);
    const unit = readFileSync(path.join(s.home, ".config/systemd/user/compute-worker.service"), "utf8");
    expect(unit).toContain(`ExecStart=${bloodBin} --hub https://hub.example '--name' 'blood-box' '--dedicated'`);
    expect(unit).not.toContain("compute-worker.mjs");
  });

  it("falls back to Node when a staged Blood binary fails --version", () => {
    const s = sandbox();
    const bloodDir = path.join(s.home, ".cache", "blood-bins");
    mkdirSync(bloodDir, { recursive: true });
    exe(bloodDir, "compute-worker", "exit 1");
    const r = run(s, { COMPUTE_TOKEN: "join-secret-789", COMPUTE_NODE_NAME: "fallback-box" });
    expect(r.status, r.stderr + r.stdout).toBe(0);
    const unit = readFileSync(path.join(s.home, ".config/systemd/user/compute-worker.service"), "utf8");
    expect(unit).toMatch(/ExecStart=.*compute-worker\.mjs --hub https:\/\/hub\.example '--name' 'fallback-box'/);
  });

  it("is valid bash", () => {
    expect(() => execFileSync("bash", ["-n", "-c", renderInstallSh("https://hub.example")])).not.toThrow();
  });
});
