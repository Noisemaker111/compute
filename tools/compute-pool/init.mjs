// `compute init` and `compute doctor`: zero-friction self-hosted setup and fast local health diagnostics.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";
import { configPath, configuredHubUrl, readConfig, readStoredConfig, writeConfig } from "./config.mjs";
import { computeStateDir, isRealCloudBlocked } from "./state-dir.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..", "..");
const IS_WIN = process.platform === "win32";

/** Locate an executable on PATH without spawning it (fast and safe under COMPUTE_ALLOW_REAL_CLOUD=0). */
export function findOnPath(name, env = process.env) {
  const rawPath = env?.PATH || env?.Path || "";
  if (!rawPath) return null;
  const dirs = rawPath.split(path.delimiter).filter(Boolean);
  const exts = IS_WIN
    ? (env?.PATHEXT || ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean)
    : [""];
  for (const dir of dirs) {
    if (IS_WIN) {
      if (/\.(exe|cmd|bat|com)$/i.test(name)) {
        const direct = path.join(dir, name);
        if (existsSync(direct)) return direct;
      } else {
        for (const ext of exts) {
          const cand = path.join(dir, `${name}${ext}`);
          if (existsSync(cand)) return cand;
        }
      }
    } else {
      const cand = path.join(dir, name);
      if (existsSync(cand)) return cand;
    }
  }
  return null;
}

function parseNodeMajorMinor(versionStr) {
  const m = /^v?(\d+)\.(\d+)/.exec(String(versionStr || ""));
  return m ? { major: Number(m[1]), minor: Number(m[2]) } : { major: 0, minor: 0 };
}

function probeVersion(bin, args = ["--version"], env = process.env) {
  try {
    const r = spawnSync(bin, args, { encoding: "utf8", timeout: 1000, windowsHide: true, env });
    if (r.status !== 0) return null;
    return String(r.stdout || r.stderr || "").trim().split(/\r?\n/)[0] || null;
  } catch {
    return null;
  }
}

export function parseInitArgs(argv) {
  const out = {
    nonInteractive: false,
    json: false,
    help: false,
    patch: {},
  };
  const take = (i, flag) => {
    const val = argv[i + 1];
    if (val === undefined) throw new Error(`${flag} requires a value`);
    return val;
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--non-interactive" || a === "-y") out.nonInteractive = true;
    else if (a === "--json") out.json = true;
    else if (a === "--help" || a === "-h") out.help = true;
    else if (a === "--hub-url") { out.patch.hubUrl = take(i, a); i++; }
    else if (a === "--hub-domain") { out.patch.hubDomain = take(i, a); i++; }
    else if (a === "--owner") { out.patch.ownerName = take(i, a); i++; }
    else if (a === "--vps") { (out.patch.vps ||= {}).alias = take(i, a); i++; }
    else if (a === "--vps-login") { (out.patch.vps ||= {}).login = take(i, a); i++; }
    else if (a === "--vps-label") { (out.patch.vps ||= {}).label = take(i, a); i++; }
    else if (a === "--gcp-project") { (out.patch.gcp ||= {}).project = take(i, a); i++; }
    else if (a === "--boat-snapshot") { (out.patch.boat ||= {}).snapshot = take(i, a); i++; }
    else throw new Error(`Unknown flag "${a}". Run "compute init --help".`);
  }
  return out;
}

const INIT_HELP = [
  "Usage: compute init [options]",
  "",
  "Initialize or update ~/.compute-fleet/config.json (respects COMPUTE_STATE_DIR).",
  "Idempotent: existing fields are preserved unless passed on the command line.",
  "",
  "Options:",
  "  --non-interactive       Write config without prompting",
  "  --owner <name>          Owner display name (default: Owner)",
  "  --hub-url <url>         Fleet Hub URL (e.g. https://compute.example.com)",
  "  --hub-domain <domain>   Custom domain for Cloudflare deploy (optional)",
  "  --vps <alias>           SSH alias for your remote Linux host (default: vps)",
  "  --vps-login <user>      SSH login user for your remote Linux host (optional)",
  "  --gcp-project <id>      Optional GCP project ID for Spot VM bursts",
  "  --boat-snapshot <name>  Optional Boat.dev base snapshot name",
  "  --json                  Print machine-readable JSON output",
].join("\n");

const NEXT_STEPS = [
  "compute doctor",
  "compute status --fast",
  "compute test",
  "cd compute-fleet && bun run deploy",
];

/** Run `compute init`. Returns exit code. */
export async function initCommand(argv = [], deps = {}) {
  const env = deps.env ?? process.env;
  const log = deps.log ?? ((s) => console.log(s));
  const err = deps.err ?? ((s) => console.error(s));

  let parsed;
  try {
    parsed = parseInitArgs(argv);
  } catch (e) {
    err(`compute init: ${e.message}`);
    return 2;
  }
  if (parsed.help) {
    log(INIT_HELP);
    return 0;
  }

  const interactive = !parsed.nonInteractive && !parsed.json && (deps.isTTY ?? Boolean(process.stdin.isTTY && process.stdout.isTTY));
  const patch = structuredClone(parsed.patch);

  if (interactive) {
    const existing = readStoredConfig(env);
    const rl = createInterface({ input: deps.stdin ?? process.stdin, output: deps.stdout ?? process.stdout });
    const ask = async (label, current) => {
      const shown = current ? ` [${current}]` : "";
      const ans = (await rl.question(`${label}${shown}: `)).trim();
      return ans || current;
    };
    try {
      if (patch.ownerName === undefined) patch.ownerName = await ask("Owner name", existing.ownerName);
      if (patch.hubUrl === undefined) patch.hubUrl = await ask("Fleet Hub URL (optional)", existing.hubUrl);
      if (patch.hubDomain === undefined) patch.hubDomain = await ask("Fleet Hub custom domain for deploy (optional)", existing.hubDomain);
      if (patch.vps?.alias === undefined) (patch.vps ||= {}).alias = await ask("Remote Linux SSH alias (optional)", existing.vps.alias);
      if (patch.vps?.login === undefined) (patch.vps ||= {}).login = await ask("Remote Linux SSH user (optional)", existing.vps.login);
      if (patch.gcp?.project === undefined) (patch.gcp ||= {}).project = await ask("GCP project ID (optional)", existing.gcp.project);
    } finally {
      rl.close();
    }
  }

  const saved = writeConfig(patch, env);
  const file = configPath(env);

  if (parsed.json) {
    log(JSON.stringify({ ok: true, configPath: file, config: saved, nextSteps: NEXT_STEPS }, null, 2));
    return 0;
  }

  log(`Saved Compute config to ${file}`);
  log(`  owner:  ${saved.ownerName}`);
  log(`  hub:    ${saved.hubUrl || "(not configured yet)"}`);
  log(`  vps:    ${saved.vps.alias}${saved.vps.login ? ` (login: ${saved.vps.login})` : ""}`);
  if (saved.gcp.project) log(`  gcp:    ${saved.gcp.project}`);
  log("");
  log("Next steps:");
  for (const step of NEXT_STEPS) log(`  ${step}`);
  return 0;
}

/** Run fast (<1.5s) local health checks for `compute doctor`. */
export async function runDoctor(deps = {}) {
  const t0 = performance.now();
  const env = deps.env ?? process.env;
  const platform = deps.platform ?? process.platform;
  const findBin = deps.findOnPath ?? ((name) => findOnPath(name, env));
  const fetchImpl = deps.fetchImpl ?? fetch;
  const cloudBlocked = isRealCloudBlocked(env);

  const checks = [];

  // 1. Config file presence & validity
  const cfgFile = configPath(env);
  if (!existsSync(cfgFile)) {
    checks.push({
      id: "config",
      name: "Config file",
      status: "warn",
      required: false,
      detail: `${cfgFile} not created yet (using built-in defaults)`,
      hint: "Run `compute init` to save your local configuration.",
    });
  } else {
    try {
      JSON.parse(readFileSync(cfgFile, "utf8"));
      checks.push({
        id: "config",
        name: "Config file",
        status: "ok",
        required: true,
        detail: `${cfgFile} is valid JSON`,
      });
    } catch (e) {
      checks.push({
        id: "config",
        name: "Config file",
        status: "fail",
        required: true,
        detail: `${cfgFile} is invalid JSON: ${e.message}`,
        hint: `Fix or remove ${cfgFile}, then re-run \`compute init\`.`,
      });
    }
  }

  // 2. Local runtimes: node (required >= 22.6), git (required), bun (recommended), ssh (optional)
  const nodeVer = parseNodeMajorMinor(process.version);
  const nodeOk = nodeVer.major > 22 || (nodeVer.major === 22 && nodeVer.minor >= 6);
  checks.push({
    id: "runtime:node",
    name: "Node.js",
    status: nodeOk ? "ok" : "fail",
    required: true,
    detail: `${process.version} (${process.execPath})`,
    ...(nodeOk ? {} : { hint: "Install Node.js >= 22.6.0." }),
  });

  const gitBin = findBin("git");
  const gitVer = gitBin ? (deps.probeVersion ? deps.probeVersion("git", gitBin) : probeVersion(gitBin, ["--version"], env)) : null;
  checks.push({
    id: "runtime:git",
    name: "Git",
    status: gitBin ? "ok" : "fail",
    required: true,
    detail: gitBin ? (gitVer || gitBin) : "git not found on PATH",
    ...(gitBin ? {} : { hint: "Install Git and ensure `git` is on PATH." }),
  });

  const bunBin = findBin("bun");
  checks.push({
    id: "runtime:bun",
    name: "Bun",
    status: bunBin ? "ok" : "warn",
    required: false,
    detail: bunBin ? bunBin : "not installed (optional for core CLI, needed for TypeScript tools and Fleet Hub)",
    ...(bunBin ? {} : { hint: "Install Bun from https://bun.sh to run TypeScript tools and deploy the Fleet Hub." }),
  });

  const sshBin = findBin("ssh");
  checks.push({
    id: "runtime:ssh",
    name: "OpenSSH client",
    status: sshBin ? "ok" : "optional",
    required: false,
    detail: sshBin ? sshBin : "not found (optional — needed only for remote Linux SSH hosts)",
  });

  // 3. Local execution safety
  if (platform === "win32") {
    const superviseExe = path.join(REPO_ROOT, "tools", "compute-pool", "win-supervise.exe");
    const probeExe = path.join(REPO_ROOT, "tools", "compute", "pc-probe.exe");
    const hasSupervise = existsSync(superviseExe);
    const hasProbe = existsSync(probeExe);
    checks.push({
      id: "safety:local",
      name: "Local execution safety (Windows Job Objects)",
      status: hasSupervise && hasProbe ? "ok" : "warn",
      required: false,
      detail: `win-supervise.exe: ${hasSupervise ? "ready" : "missing"}, pc-probe.exe: ${hasProbe ? "ready" : "missing"}`,
      ...(hasSupervise && hasProbe ? {} : { hint: "Run `node scripts/check.mjs` or `tools\\compute-pool\\build-supervise.cmd` and `tools\\compute\\build.cmd` to build helpers." }),
    });
  } else if (platform === "linux") {
    const systemdRun = findBin("systemd-run");
    checks.push({
      id: "safety:local",
      name: "Local execution safety (Linux systemd scopes)",
      status: systemdRun ? "ok" : "warn",
      required: false,
      detail: systemdRun ? `systemd-run ready (${systemdRun})` : "systemd-run not found (falls back to process-group isolation)",
      ...(systemdRun ? {} : { hint: "Install systemd user session support for per-job cgroup v2 teardown." }),
    });
  } else {
    checks.push({
      id: "safety:local",
      name: "Local execution safety",
      status: "ok",
      required: false,
      detail: `${platform} process-group supervision active`,
    });
  }

  // 4. Optional Fleet Hub
  const cfg = readConfig(env);
  const hubUrl = configuredHubUrl(env);
  if (!hubUrl) {
    checks.push({
      id: "hub",
      name: "Fleet Hub",
      status: "optional",
      required: false,
      detail: "not configured (optional)",
      hint: "Run `cd compute-fleet && bun run deploy` or `compute init --hub-url https://your-hub` to connect a Fleet Hub.",
    });
  } else if (cloudBlocked) {
    checks.push({
      id: "hub",
      name: "Fleet Hub",
      status: "ok",
      required: false,
      detail: `${hubUrl} (live /health probe skipped because COMPUTE_ALLOW_REAL_CLOUD=0)`,
    });
  } else {
    try {
      const res = await fetchImpl(`${hubUrl}/health`, { signal: AbortSignal.timeout(900) });
      checks.push({
        id: "hub",
        name: "Fleet Hub",
        status: res.ok ? "ok" : "warn",
        required: false,
        detail: res.ok ? `${hubUrl} reachable (HTTP ${res.status})` : `${hubUrl} answered HTTP ${res.status}`,
        ...(res.ok ? {} : { hint: "Check hub deployment and credentials in ~/.compute-fleet/hub.json." }),
      });
    } catch (e) {
      checks.push({
        id: "hub",
        name: "Fleet Hub",
        status: "warn",
        required: false,
        detail: `${hubUrl} unreachable (${e instanceof Error ? e.message : String(e)})`,
        hint: "Verify the hub URL with `compute init --hub-url <url>` or check network access.",
      });
    }
  }

  // 5. Optional SSH server / cloud CLIs (PATH presence only — never spawns real cloud CLIs)
  const optionalProviders = [
    {
      id: "provider:vps",
      name: "Remote Linux host (SSH)",
      configured: Boolean(cfg.vps.login || existsSync(path.join(computeStateDir(env), "hosts.json"))),
      detail: cfg.vps.login
        ? `configured alias "${cfg.vps.alias}" (login: ${cfg.vps.login})`
        : `alias "${cfg.vps.alias}" (not configured — optional)`,
    },
    {
      id: "provider:gcloud",
      name: "GCP Spot bursts (gcloud)",
      bin: findBin("gcloud"),
      configured: Boolean(cfg.gcp.project),
    },
    {
      id: "provider:boat",
      name: "Boat.dev bursts (boat)",
      bin: findBin("boat"),
      configured: Boolean(cfg.boat.snapshot),
    },
    {
      id: "provider:colab",
      name: "Google Colab bursts (colab)",
      bin: findBin("colab"),
      configured: false,
    },
  ];

  for (const p of optionalProviders) {
    if (p.id === "provider:vps") {
      checks.push({
        id: p.id,
        name: p.name,
        status: p.configured ? "ok" : "optional",
        required: false,
        detail: p.detail,
      });
      continue;
    }
    const found = Boolean(p.bin);
    checks.push({
      id: p.id,
      name: p.name,
      status: found ? "ok" : "optional",
      required: false,
      detail: found
        ? `${p.bin}${p.configured ? "" : " (installed)"}`
        : "not configured (optional)",
    });
  }

  const ok = checks.every((c) => !c.required || c.status === "ok");
  return {
    ok,
    elapsedMs: Math.round(performance.now() - t0),
    stateDir: computeStateDir(env),
    configPath: cfgFile,
    checks,
  };
}

/** Run `compute doctor [--json]`. Returns exit code (0 when core local requirements pass). */
export async function doctorCommand(argv = [], deps = {}) {
  const jsonMode = argv.includes("--json");
  const log = deps.log ?? ((s) => console.log(s));
  const report = await runDoctor(deps);

  if (jsonMode) {
    log(JSON.stringify(report, null, 2));
    return report.ok ? 0 : 1;
  }

  const tag = { ok: "[OK]  ", warn: "[WARN]", fail: "[FAIL]", optional: "[OPT] " };
  log(`Compute doctor (${report.elapsedMs} ms, state: ${report.stateDir})`);
  for (const c of report.checks) {
    log(`  ${tag[c.status] || "[INFO]"} ${c.name}: ${c.detail}`);
    if (c.hint && (c.status === "warn" || c.status === "fail")) {
      log(`         hint: ${c.hint}`);
    }
  }
  log(report.ok ? "Core local requirements passed." : "Core local requirements failed; see hints above.");
  return report.ok ? 0 : 1;
}
