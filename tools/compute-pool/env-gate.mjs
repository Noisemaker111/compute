// Layer-0 immutable manifest verification gate (mise.toml SHA-256 digest + env/verify.ts --json parser, local probe, and gate evaluator).
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const DEFAULT_TIMEOUT_MS = 15_000;

/** Candidate directories holding 4thwall's immutable env/mise.toml + env/verify.ts. */
export function defaultEnvDirs(env = process.env) {
  return [
    env?.FOURTHWALL_ENV_DIR,
    path.join(os.homedir(), "4thwall", "env"),
    "/opt/4thwall-env",
    "/srv/t3/Projects/4thwall/env",
  ].filter((p) => typeof p === "string" && p.trim().length > 0);
}

/** Locates the directory containing mise.toml (preferring one that also has verify.ts). */
export function resolveEnvFiles(envDir = null, env = process.env) {
  const dirs = envDir ? [envDir] : defaultEnvDirs(env);
  let manifestOnly = null;
  for (const dir of dirs) {
    const miseToml = path.join(dir, "mise.toml");
    const verifyTs = path.join(dir, "verify.ts");
    const hasMise = existsSync(miseToml);
    const hasVerify = existsSync(verifyTs);
    if (hasMise && hasVerify) return { envDir: dir, miseToml, verifyTs };
    if (hasMise && !manifestOnly) manifestOnly = { envDir: dir, miseToml, verifyTs: null };
  }
  return manifestOnly ?? { envDir: null, miseToml: null, verifyTs: null };
}

/**
 * Computes a deterministic short SHA-256 (`sha256:<16-hex>`) of the normalized mise.toml content
 * (LF-normalized, trimmed), or null if the file is missing/unreadable.
 */
export function manifestDigest(miseTomlPath = null) {
  const target = miseTomlPath ?? resolveEnvFiles().miseToml;
  if (!target || !existsSync(target)) return null;
  try {
    const raw = readFileSync(target, "utf8");
    const normalized = raw.replace(/\r\n?/g, "\n").trim();
    const hex = createHash("sha256").update(normalized, "utf8").digest("hex").slice(0, 16);
    return `sha256:${hex}`;
  } catch {
    return null;
  }
}

/**
 * Parses `env/verify.ts --json` stdout cleanly into `{ ok, passed, total, failed, raw }`.
 * Fails closed (`ok: false`) on bad JSON, non-zero exit code, missing required fields, or any failing check.
 */
export function parseVerifyJson(stdout, exitCode = 0) {
  const failClosed = (raw = null) => ({ ok: false, passed: 0, total: 0, failed: [], raw });
  if (typeof stdout !== "string" || !stdout.trim()) return failClosed(null);
  let parsed;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return failClosed(null);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return failClosed(null);

  const hasOk = typeof parsed.ok === "boolean";
  const hasPassed = typeof parsed.passed === "number" && Number.isInteger(parsed.passed) && parsed.passed >= 0;
  const hasTotal = typeof parsed.total === "number" && Number.isInteger(parsed.total) && parsed.total >= 0;
  const hasResults = Array.isArray(parsed.results);
  const hasFailed = Array.isArray(parsed.failed);

  if (!hasOk || !hasPassed || !hasTotal || (!hasResults && !hasFailed)) {
    return failClosed(parsed);
  }
  if (parsed.passed > parsed.total) {
    return failClosed(parsed);
  }

  let failed;
  if (hasResults) {
    failed = parsed.results
      .filter((r) => !r || typeof r !== "object" || r.ok !== true)
      .map((r) => (typeof r?.name === "string" && r.name.trim() ? r.name.trim() : "unknown"));
  } else {
    failed = parsed.failed
      .filter((name) => typeof name === "string" && name.trim().length > 0)
      .map((name) => name.trim());
  }

  const cleanExit = exitCode === 0;
  const ok =
    cleanExit &&
    parsed.ok === true &&
    parsed.total > 0 &&
    parsed.passed === parsed.total &&
    failed.length === 0;

  return {
    ok,
    passed: parsed.passed,
    total: parsed.total,
    failed,
    raw: parsed,
  };
}

function defaultRun(cmd, args, { timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  return new Promise((resolve) => {
    try {
      const child = execFile(cmd, args, { encoding: "utf8", timeout: timeoutMs, windowsHide: true, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
        if (!err) {
          resolve({ exitCode: 0, stdout: String(stdout ?? ""), stderr: String(stderr ?? ""), error: null });
          return;
        }
        const exitCode = typeof err.code === "number" ? err.code : 1;
        const timedOut = Boolean(err.killed && (err.signal === "SIGTERM" || err.signal === "SIGKILL"));
        resolve({
          exitCode,
          stdout: String(stdout ?? ""),
          stderr: String(stderr ?? ""),
          error: timedOut ? `timed out after ${timeoutMs}ms` : err.message || String(err),
        });
      });
      child.on("error", (err) => {
        resolve({ exitCode: 1, stdout: "", stderr: "", error: err?.message || String(err) });
      });
    } catch (err) {
      resolve({ exitCode: 1, stdout: "", stderr: "", error: err instanceof Error ? err.message : String(err) });
    }
  });
}

/**
 * Locates mise.toml + verify.ts, computes the manifest digest, executes `bun verify.ts --json`,
 * and returns `{ ok, digest, passed, total, failed, checkedAt, reason? }`. Never throws; fails closed.
 */
export async function probeLocalEnvVerify({ envDir = null, bunBin = process.env.BUN_BIN || "bun", timeoutMs = DEFAULT_TIMEOUT_MS, run = defaultRun } = {}) {
  const checkedAt = new Date().toISOString();
  try {
    const { miseToml, verifyTs } = resolveEnvFiles(envDir);
    if (!miseToml) {
      return { ok: false, digest: null, passed: 0, total: 0, failed: [], checkedAt, reason: "mise.toml not found" };
    }
    const digest = manifestDigest(miseToml);
    if (!digest) {
      return { ok: false, digest: null, passed: 0, total: 0, failed: [], checkedAt, reason: "could not read mise.toml" };
    }
    if (!verifyTs) {
      return { ok: false, digest, passed: 0, total: 0, failed: [], checkedAt, reason: "env/verify.ts not found" };
    }

    const res = await run(bunBin, [verifyTs, "--manifest", miseToml, "--json"], { timeoutMs });
    const exitCode = typeof res?.exitCode === "number" ? res.exitCode : typeof res?.status === "number" ? res.status : res?.ok === true ? 0 : 1;
    const stdout = typeof res?.stdout === "string" ? res.stdout : "";
    const parsed = parseVerifyJson(stdout, exitCode);

    if (parsed.ok) {
      return {
        ok: true,
        digest,
        passed: parsed.passed,
        total: parsed.total,
        failed: [],
        checkedAt,
      };
    }

    let reason;
    if (parsed.failed.length > 0) {
      reason = `failed tools: ${parsed.failed.join(", ")}`;
    } else if (res?.error) {
      reason = String(res.error).slice(0, 200);
    } else if (!parsed.raw) {
      reason = `invalid verify.ts JSON output (exit ${exitCode})`;
    } else if (exitCode !== 0) {
      reason = `env/verify.ts exited ${exitCode} (${parsed.passed}/${parsed.total} passed)`;
    } else {
      reason = `${parsed.passed}/${parsed.total} tools passed`;
    }

    return {
      ok: false,
      digest,
      passed: parsed.passed,
      total: parsed.total,
      failed: parsed.failed,
      checkedAt,
      reason,
    };
  } catch (err) {
    return {
      ok: false,
      digest: null,
      passed: 0,
      total: 0,
      failed: [],
      checkedAt,
      reason: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * Pure deterministic Layer-0 readiness gate.
 * Returns `{ ok: true, reason: null }` only when envVerify passed and matches requiredDigest (if specified).
 */
export function evaluateEnvGate(envVerify, requiredDigest = null) {
  if (!envVerify || typeof envVerify !== "object") {
    return { ok: false, reason: "env/verify.ts not reported" };
  }
  if (envVerify.ok !== true) {
    const failed = Array.isArray(envVerify.failed) ? envVerify.failed.filter((x) => typeof x === "string" && x) : [];
    const detail = failed.length > 0
      ? failed.join(", ")
      : typeof envVerify.reason === "string" && envVerify.reason.trim()
        ? envVerify.reason.trim()
        : typeof envVerify.passed === "number" && typeof envVerify.total === "number"
          ? `${envVerify.passed}/${envVerify.total} passed`
          : "unverified";
    return { ok: false, reason: `env/verify.ts failed (${detail})` };
  }
  if (requiredDigest && envVerify.digest !== requiredDigest) {
    return {
      ok: false,
      reason: `manifest digest mismatch (got ${envVerify.digest ?? "none"}, want ${requiredDigest})`,
    };
  }
  return { ok: true, reason: null };
}
