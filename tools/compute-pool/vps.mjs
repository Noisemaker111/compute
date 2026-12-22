#!/usr/bin/env node
// Keeps the VPS's `compute` (CLI, pool modules, telemetry daemon, disk hygiene) the same as this repo's and proves it runs there: `node tools/compute-pool/vps.mjs [--install]`.
//
// Without --install it fails if any installed file under ~/.local/lib/compute differs from the repo, then runs
// `compute pick cpu`, `compute ps` and `compute disk --dry-run` on the VPS. --install first copies the files over (login
// the configured job account, which owns the install and the compute-agent user service), restarts the daemon, and optionally copies
// ~/.compute-fleet/hub.json so jobs started on the VPS take hub leases like the PC's. /usr/local/bin/compute already
// links to the installed compute.mjs. Files keep their tools/-relative layout, so relative imports resolve there too.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { assertCloudAllowed, statePath } from "./state-dir.mjs";
import { tarEntries } from "./workspace.mjs";

const TOOLS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const REPO_ROOT = path.resolve(TOOLS, "..");
const LIVE_GUARD = process.env.LIVE_GUARD_SCRIPT || path.join(os.homedir(), "Projects", "tokens-and-context", "tools", "live-guard.ts");
import { configuredVpsLogin } from "./config.mjs";
const LOGIN = configuredVpsLogin();
const DEST = ".local/lib/compute";

/** Every file the VPS install carries, relative to tools/. Tests prove each one's local imports are in this list. */
export function vpsFiles(tools = TOOLS) {
  return [
    "compute.mjs",
    "compute-daemon.mjs",
    "command-family.ts", // ledger.mjs and history.mjs import it (Node strips its types)
    "command-guards.ts",
    "compute-pool/hook.ts",
    "compute-pool/hook-shell.ts",
    "compute-pool/windows-only.ts",
    "native.mjs", // compute.mjs and pc-top.mjs get pc-probe.exe from it (on Linux it only names the path)
    "compute-pool/disk-hygiene.ts", // `compute disk` runs it with bun
    "compute-pool/migrate.ts", // `compute migrate` runs it with bun (imports ../cli-kit/run.ts and ./hosts.ts)
    "compute-pool/hosts.ts", // `compute host` runs it with bun; migrate.ts records cutovers through it
    "compute-pool/toolchains.ts", // `compute toolchains` runs it with bun
    "compute-pool/door.ts", // `compute vps-guard --apply` installs a root-owned copy as compute-door.service
    "cli-kit/run.ts", // disk-hygiene.ts imports ../cli-kit/run.ts
    // The typed command spec, its generated CLI and MCP server, and their handlers (Node strips their types); tests stay here.
    ...readdirSync(path.join(tools, "compute-api")).filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts") && f !== "docs.ts").sort().map((f) => `compute-api/${f}`),
    // Runtime pool modules and JSON seed data, including profile.mjs; tests and their environment bootstrap stay in the checkout.
    // Tests and benches are developer tools: they stay in the repo (a bench may import test fixtures).
    ...readdirSync(path.join(tools, "compute-pool")).filter((f) => ((f.endsWith(".mjs") && !f.endsWith(".test.mjs") && !f.endsWith(".tests.mjs") && !f.endsWith("-bench.mjs") && f !== "test-env.mjs") || f.endsWith(".json"))).sort().map((f) => `compute-pool/${f}`),
  ];
}

function ssh(script, input) {
  assertCloudAllowed("ssh", `vps sync (${LOGIN})`);
  try {
    return execFileSync("ssh", ["-o", "BatchMode=yes", LOGIN, script], { input, encoding: "utf8", stdio: ["pipe", "pipe", "inherit"], maxBuffer: 16 * 1024 * 1024 });
  } catch (err) {
    process.stdout.write(err.stdout || "");
    console.error(`ssh ${LOGIN} failed (exit ${err.status})`);
    process.exit(1);
  }
}

/**
 * Whether this checkout may replace what the box runs. The box records the commit it was installed from; a checkout
 * whose HEAD does not contain that commit (a worker branch cut before a later fix landed) would silently roll the box
 * back, which happened once on Dec 14 (a REBASE_HEAD fix vanished from the box). Refuse unless forced.
 */
export function installVerdict({ installed, head, known, isAncestor, force = false }) {
  if (force || !installed || installed === head) return { ok: true };
  if (!known) return { ok: false, why: `the box runs ${installed.slice(0, 7)}, which this checkout doesn't have; fetch or rebase first` };
  if (!isAncestor) return { ok: false, why: `the box runs ${installed.slice(0, 7)}, which HEAD ${head.slice(0, 7)} doesn't contain; installing would roll back its later commits. Rebase onto it, or pass --force-older` };
  return { ok: true };
}

function git(args) {
  try { return execFileSync("git", args, { cwd: TOOLS, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim(); } catch { return null; }
}

function sync(install, force = false, rollbackReason = "") {
  const files = vpsFiles().map((rel) => ({ path: rel, data: Buffer.from(readFileSync(path.join(TOOLS, rel), "utf8").replace(/\r\n/g, "\n")), exec: rel === "compute.mjs" }));
  if (install) {
    const head = git(["rev-parse", "HEAD"]);
    const installed = ssh(`cat ~/${DEST}/INSTALLED_COMMIT 2>/dev/null || true`).trim().split(/\s+/)[0] || null;
    const isRollback = force || process.argv.includes("--rollback");
    const reason = rollbackReason || (force ? "vps.mjs --force-older" : "");
    const bunBin = process.platform === "win32" ? "bun.exe" : "bun";
    const guardArgs = [
      LIVE_GUARD, "check", "--repo", REPO_ROOT, "--target", "compute/daemon-vps",
      "--commit", head, "--require-clean",
      ...(installed ? ["--live-sha", installed] : []),
      ...(process.argv.includes("--no-fetch") ? ["--no-fetch"] : []),
      ...(isRollback ? ["--rollback", ...(reason ? ["--reason", reason] : [])] : []),
      "--json",
    ];
    let guardOut = "";
    let guardStatus = 1;
    let guardErr = "";
    try {
      const proc = execFileSync(bunBin, guardArgs, { encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
      guardOut = proc;
      guardStatus = 0;
    } catch (e) {
      guardOut = String(e.stdout ?? "");
      guardErr = String(e.stderr ?? e.message ?? "");
      guardStatus = e.status ?? 1;
    }
    let checked = null;
    try { checked = JSON.parse(guardOut.trim()); } catch {}
    if (guardStatus !== 0 || !checked?.ok) {
      console.error("vps install refused: " + ((checked?.errors ?? [guardErr || guardOut || "live-guard refused"]).join("\n")));
      process.exit(1);
    }
    const tgz = gzipSync(tarEntries([...files, { path: "INSTALLED_COMMIT", data: Buffer.from(`${checked.candidate}\n`), exec: false }]));
    ssh(`mkdir -p ~/${DEST} && tar -xzf - -C ~/${DEST} && XDG_RUNTIME_DIR=/run/user/$(id -u) systemctl --user restart compute-agent.service`, tgz);
    try {
      execFileSync(bunBin, [
        LIVE_GUARD, "record", "--repo", REPO_ROOT, "--target", "compute/daemon-vps",
        "--commit", checked.candidate, ...(installed ? ["--prev", installed] : []),
        "--action", isRollback ? "rollback" : "deploy", ...(reason ? ["--reason", reason] : []),
      ], { windowsHide: true, stdio: "inherit" });
    } catch {}
    if (process.argv.includes("--sync-hub")) {
      const hub = statePath("hub.json");
      if (!existsSync(hub)) throw new Error("Missing hub.json");
      ssh("umask 077 && mkdir -p ~/.compute-fleet && cat > ~/.compute-fleet/hub.json && chmod 600 ~/.compute-fleet/hub.json", readFileSync(hub));
    }
    console.log(`installed ${files.length} files to ${LOGIN}:~/${DEST}, restarted compute-agent`);
  }

  const sha = (b) => createHash("sha256").update(b).digest("hex");
  const remote = Object.fromEntries(
    ssh(`cd ~/${DEST} && sha256sum ${files.map((f) => f.path).join(" ")} 2>/dev/null || true`)
      .split("\n")
      .filter(Boolean)
      .map((l) => l.split(/\s+/))
      .map(([h, p]) => [p, h]),
  );
  const stale = files.filter((f) => remote[f.path] !== sha(f.data)).map((f) => f.path);
  if (stale.length) {
    console.error(`VPS compute differs from the repo (${stale.join(", ")}); run: node tools/compute-pool/vps.mjs --install`);
    process.exit(1);
  }
  const bunVer = ssh("bun --version 2>&1").trim();
  if (!/^\d+\.\d+/.test(bunVer)) {
    console.error(`VPS is missing global bun on PATH (got: ${bunVer})`);
    process.exit(1);
  }
  process.stdout.write(ssh("set -e; compute pick cpu 2>&1; compute ps 2>&1; out=$(compute disk --dry-run 2>&1); printf '%s\\n' \"$out\" | tail -n 4"));
  console.log(`VPS compute in sync (${files.length} files), bun ${bunVer} on PATH, and runs`);
}

const reasonAt = process.argv.indexOf("--reason");
const rollbackReason = reasonAt >= 0 && reasonAt + 1 < process.argv.length ? process.argv[reasonAt + 1] : "";
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) sync(process.argv.includes("--install"), process.argv.includes("--force-older"), rollbackReason);
