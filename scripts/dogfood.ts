#!/usr/bin/env bun
// End-to-end public-product dogfood runner: installs Compute from the local checkout into a blank temp directory + empty COMPUTE_STATE_DIR, walks every Quickstart command verbatim, checks zero personal-data leaks, and verifies a clean self-hosted local hub.
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { LEAK_RULES } from "./public-audit.mjs";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const IS_WIN = process.platform === "win32";

function findLeak(text: string, allowedPaths: string[] = []): string | null {
  let scrubbed = text;
  for (const p of allowedPaths) {
    if (!p) continue;
    for (const spelling of [p, p.replaceAll("\\", "/"), JSON.stringify(p).slice(1, -1)]) {
      scrubbed = scrubbed.split(spelling).join("<TEMP_PATH>");
    }
  }
  for (const rule of LEAK_RULES) {
    if (rule.re.test(scrubbed)) return rule.id;
  }
  return null;
}

function runStep(name: string, cmd: string, args: string[], cwd: string, env: NodeJS.ProcessEnv, allowedPaths: string[] = []): string {
  const actualCmd = IS_WIN && /\.cmd$/i.test(cmd) ? "cmd.exe" : cmd;
  const actualArgs = IS_WIN && /\.cmd$/i.test(cmd) ? ["/d", "/s", "/c", cmd, ...args] : args;
  const r = spawnSync(actualCmd, actualArgs, { cwd, env, encoding: "utf8" });
  const combined = `${r.stdout ?? ""}\n${r.stderr ?? ""}`;
  if (r.status !== 0) {
    throw new Error(`FAIL [${name}] exit=${r.status}\n${combined}`);
  }
  const leak = findLeak(combined, allowedPaths);
  if (leak) {
    throw new Error(`LEAK [${name}] matched rule ${leak}`);
  }
  console.log(`PASS [${name}] (${combined.trim().split(/\r?\n/).length} lines)`);
  return combined;
}

async function dogfoodLocalInstall() {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "compute-dogfood-"));
  const instDir = path.join(tmp, "install");
  const binDir = path.join(tmp, "bin");
  const stateDir = path.join(tmp, "state");
  const sampleRepo = path.join(tmp, "sample-repo");
  const computeBin = path.join(binDir, IS_WIN ? "compute.exe" : "compute");
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    COMPUTE_STATE_DIR: stateDir,
    COMPUTE_ALLOW_REAL_CLOUD: "0",
    PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ""}`,
  };

  const allowedPaths = [REPO_ROOT, tmp, os.tmpdir(), os.homedir(), os.hostname()];
  try {
    mkdirSync(sampleRepo, { recursive: true });
    if (IS_WIN) {
      runStep("1. install.ps1 -From .", "pwsh", ["-NoProfile", "-File", path.join(REPO_ROOT, "install.ps1"), "-From", REPO_ROOT, "-Dir", instDir, "-BinDir", binDir], REPO_ROOT, env, allowedPaths);
    } else {
      runStep("1. install.sh --from .", "bash", [path.join(REPO_ROOT, "install.sh"), "--from", REPO_ROOT, "--dir", instDir, "--bin-dir", binDir, "--no-path"], REPO_ROOT, env, allowedPaths);
    }

    const initOut = runStep("2. compute init --non-interactive --json", computeBin, ["init", "--non-interactive", "--owner", "Stranger Workstation", "--json"], sampleRepo, env, allowedPaths);
    const initJson = JSON.parse(initOut.trim());
    if (initJson.config?.ownerName !== "Stranger Workstation") {
      throw new Error(`Unexpected init config: ${initOut}`);
    }

    const docOut = runStep("3. compute doctor --json", computeBin, ["doctor", "--json"], sampleRepo, env, allowedPaths);
    const docJson = JSON.parse(docOut.trim());
    if (!docJson.ok) {
      throw new Error(`compute doctor reported not ok: ${docOut}`);
    }

    const helloOut = runStep("4. compute --here -- echo hello", computeBin, ["--here", "--", "echo", "hello from compute"], sampleRepo, env, allowedPaths);
    if (!helloOut.includes("hello from compute")) throw new Error(`Missing echo output: ${helloOut}`);

    execFileSync("git", ["init", "-q"], { cwd: sampleRepo });
    writeFileSync(
      path.join(sampleRepo, "package.json"),
      JSON.stringify({ name: "stranger-app", scripts: { test: 'node -e "console.log(\'STRANGER_TEST_OK\')"' } }, null, 2) + "\n",
    );
    execFileSync("git", ["add", "."], { cwd: sampleRepo });
    execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-q", "-m", "init"], { cwd: sampleRepo });

    const testOut = runStep("5. compute test --here (auto-discovered)", computeBin, ["test", "--here"], sampleRepo, env, allowedPaths);
    if (!testOut.includes("STRANGER_TEST_OK")) throw new Error(`Missing test output: ${testOut}`);

    runStep("6. compute status --fast", computeBin, ["status", "--fast"], sampleRepo, env, allowedPaths);
    runStep("7. compute why last", computeBin, ["why", "last"], sampleRepo, env, allowedPaths);
    // The caller's global compiler caches aren't part of the blank install.
    runStep("8. compute disk --no-caches <sample>", computeBin, ["disk", "--no-caches", sampleRepo], sampleRepo, env, allowedPaths);
    // A stranger's first read: one screen, and nothing in it asks them to pick a machine.
    const helpOut = runStep("9. compute help", computeBin, ["help"], sampleRepo, env, allowedPaths);
    if (helpOut.trim().split("\n").length > 13 || /--(cloud|node|no-paid)\b/.test(helpOut)) throw new Error(`compute help is not the short screen: ${helpOut}`);
    console.log(`ALL 9 STRANGER DOGFOOD STEPS PASSED (${process.platform}, 0 leaks).`);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

async function dogfoodLocalHub() {
  const port = 8794;
  const hubUrl = `http://127.0.0.1:${port}`;
  const adminToken = "dev-admin-token-local";
  const fleetDir = path.join(REPO_ROOT, "compute-fleet");
  const state = mkdtempSync(path.join(os.tmpdir(), "compute-hub-test-"));
  const child = spawn(IS_WIN ? "bun.exe" : "bun", ["scripts/dev-hub.ts", "--port", String(port), "--state", state], {
    cwd: fleetDir,
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });

  let logs = "";
  const ready = new Promise<void>((resolve, reject) => {
    const onData = (chunk: Buffer) => {
      logs += chunk.toString("utf8");
      if (logs.includes("Ready on")) resolve();
    };
    child.stdout?.on("data", onData);
    child.stderr?.on("data", onData);
    child.on("exit", (code) => reject(new Error(`dev-hub exited early (${code}):\n${logs}`)));
  });

  try {
    const deadline = AbortSignal.timeout(25_000);
    await Promise.race([
      ready,
      new Promise<never>((_, reject) => {
        deadline.addEventListener("abort", () => reject(new Error(`dev-hub timed out waiting for ready log:\n${logs}`)), { once: true });
      }),
    ]);

    const healthRes = await fetch(`${hubUrl}/health`);
    if (!healthRes.ok) throw new Error(`/health failed: ${healthRes.status}`);
    const health = await healthRes.text();
    if (findLeak(health)) throw new Error(`LEAK in /health: ${health}`);

    const fleetRes = await fetch(`${hubUrl}/api/fleet`, { headers: { Authorization: `Bearer ${adminToken}` } });
    if (!fleetRes.ok) throw new Error(`/api/fleet failed: ${fleetRes.status}`);
    const fleetBody = await fleetRes.text();
    if (findLeak(fleetBody)) throw new Error(`LEAK in /api/fleet: ${fleetBody}`);

    const mintRes = await fetch(`${hubUrl}/api/pair/mint`, {
      method: "POST",
      headers: { Authorization: `Bearer ${adminToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ label: "Dogfood Friend PC" }),
    });
    if (!mintRes.ok) throw new Error(`/api/pair/mint failed: ${mintRes.status} ${await mintRes.text()}`);
    const minted = (await mintRes.json()) as { code?: string };
    if (!minted.code || !/^\d{6}$/.test(minted.code)) throw new Error(`Unexpected mint response: ${JSON.stringify(minted)}`);

    const indexRes = await fetch(`${hubUrl}/`);
    const indexHtml = await indexRes.text();
    if (!indexRes.ok || !indexHtml.includes('id="root"')) throw new Error(`Missing dashboard at / (HTTP ${indexRes.status})`);
    if (findLeak(indexHtml)) throw new Error(`LEAK in / HTML`);

    console.log("PASS [9. self-hosted local hub] /health + /api/fleet + /api/pair/mint + dashboard");
  } finally {
    if (IS_WIN && child.pid) {
      spawnSync("taskkill", ["/pid", String(child.pid), "/t", "/f"], { stdio: "ignore", windowsHide: true });
    } else {
      child.kill("SIGTERM");
    }
    if (child.exitCode == null && child.signalCode == null) await new Promise<void>(resolve => child.once("exit", () => resolve()));
    rmSync(state, { recursive: true, force: true, maxRetries: 10 });
  }
}

await dogfoodLocalInstall();
if (!process.argv.includes("--cli-only")) {
  await dogfoodLocalHub();
}
