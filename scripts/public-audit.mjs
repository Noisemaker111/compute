#!/usr/bin/env node
// Fail-closed open-source leak gate: scans tracked/source files for personal domains, IPs, emails, account/policy IDs, and personal copy.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DEFAULT_TARGETS = ["tools", "compute-fleet", "apps", "scripts", "package.json", "docs", "README.md"];

const IGNORE_DIRS = new Set([
  "node_modules",
  "dist",
  "target",
  ".git",
  ".alchemy",
  ".wrangler",
  "build",
]);

const IGNORE_FILES = new Set([
  "STATE.md",
  "HISTORY.md",
  "AGENTS.md",
  "COMMANDS.md",
  "PERF.md",
  "public-audit.mjs",
  "public-audit.private.json",
]);

const TEXT_EXTS = new Set([
  ".js", ".mjs", ".cjs", ".ts", ".tsx", ".jsx",
  ".rs", ".cs", ".ps1", ".sh", ".cmd", ".bat",
  ".json", ".toml", ".yml", ".yaml",
  ".md", ".txt", ".html", ".css", ".svg",
]);

/** Generic patterns that must NEVER appear in public source files. */
export const GENERIC_LEAK_RULES = [
  { id: "card-last4", re: /\b(visa|mastercard|amex|card)\s*(ending\s*(in)?\s*)?[*x•]+\s*(?!4242\b|0000\b)\d{4}\b/i },
  { id: "tailscale-ip", re: /\b100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3}\b/ },
  { id: "tailscale-host", re: /\b[a-z0-9-]+\.[a-z0-9-]+\.ts\.net\b/i },
  { id: "secret-private-key", re: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
  { id: "secret-github-token", re: /\b(ghp|gho|ghs|github_pat)_[A-Za-z0-9_]{20,}/ },
  { id: "secret-openai-key", re: /\bsk-(proj-|ant-)?[A-Za-z0-9_-]{24,}/ },
  { id: "secret-aws-key", re: /\bAKIA[0-9A-Z]{16}\b/ },
  { id: "secret-hex-assignment", re: /(TOKEN|SECRET|API_KEY)["']?\s*[:=]\s*["'][A-Fa-f0-9]{32,}["']/ },
];

/** Owner-identifying patterns live in a private, never-exported file so the rule list itself cannot leak them. */
const PRIVATE_RULES_FILE = path.join(path.dirname(fileURLToPath(import.meta.url)), "public-audit.private.json");
function loadPrivateRules(file = PRIVATE_RULES_FILE) {
  if (!existsSync(file)) return [];
  const { rules = [] } = JSON.parse(readFileSync(file, "utf8"));
  return rules.map((r) => ({ id: r.id, re: new RegExp(r.source, r.flags) }));
}
export const LEAK_RULES = [...loadPrivateRules(), ...GENERIC_LEAK_RULES];

/** Binary files a public tree may carry (README screenshots and GIFs). */
const ALLOWED_BINARY_DIRS = ["docs/media/"];
const ALLOWED_BINARY_EXTS = new Set([".png", ".gif", ".jpg", ".jpeg", ".webp"]);

function looksBinary(abs) {
  const buf = readFileSync(abs);
  const n = Math.min(buf.length, 8192);
  for (let i = 0; i < n; i++) if (buf[i] === 0) return true;
  return false;
}

/**
 * Full-tree audit for an exported public copy: every file, no ignore list.
 * Binary files fail unless they are images under docs/media/. `allow` lists exact
 * strings (e.g. the public repo slug) that may appear even if a rule matches them.
 */
export function auditTree(root, { allow = [] } = {}) {
  const findings = [];
  let filesScanned = 0;
  const walk = (dir) => {
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      if (ent.name === ".git" || ent.name === "node_modules") continue;
      const abs = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        walk(abs);
        continue;
      }
      if (!ent.isFile()) continue;
      const rel = path.relative(root, abs).replace(/\\/g, "/");
      const ext = path.extname(ent.name).toLowerCase();
      if (!TEXT_EXTS.has(ext) && looksBinary(abs)) {
        const ok = ALLOWED_BINARY_EXTS.has(ext) && ALLOWED_BINARY_DIRS.some((d) => rel.startsWith(d));
        if (!ok) findings.push({ file: rel, line: 0, rule: "binary-file", text: "binary file outside docs/media/" });
        continue;
      }
      filesScanned++;
      const lines = readFileSync(abs, "utf8").split(/\r?\n/);
      for (let i = 0; i < lines.length; i++) {
        let line = lines[i];
        for (const a of allow) line = line.split(a).join("");
        for (const rule of LEAK_RULES) {
          if (rule.re.test(line)) {
            findings.push({ file: rel, line: i + 1, rule: rule.id, text: lines[i].trim().slice(0, 140) });
            break;
          }
        }
      }
    }
  };
  walk(root);
  return { filesScanned, findings };
}

function collectFiles(targetPath) {
  if (!existsSync(targetPath)) return [];
  const st = statSync(targetPath);
  if (st.isFile()) {
    const base = path.basename(targetPath);
    if (IGNORE_FILES.has(base)) return [];
    const ext = path.extname(base).toLowerCase();
    return TEXT_EXTS.has(ext) ? [targetPath] : [];
  }
  if (!st.isDirectory()) return [];
  const out = [];
  for (const ent of readdirSync(targetPath, { withFileTypes: true })) {
    if (ent.isDirectory()) {
      if (IGNORE_DIRS.has(ent.name)) continue;
      out.push(...collectFiles(path.join(targetPath, ent.name)));
    } else if (ent.isFile()) {
      if (IGNORE_FILES.has(ent.name)) continue;
      const ext = path.extname(ent.name).toLowerCase();
      if (TEXT_EXTS.has(ext)) out.push(path.join(targetPath, ent.name));
    }
  }
  return out;
}

export function scanTargets(targets = DEFAULT_TARGETS, root = ROOT) {
  const files = [];
  for (const rel of targets) {
    files.push(...collectFiles(path.resolve(root, rel)));
  }
  const findings = [];
  for (const abs of files) {
    const rel = path.relative(root, abs).replace(/\\/g, "/");
    const lines = readFileSync(abs, "utf8").split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      for (const rule of LEAK_RULES) {
        if (rule.re.test(line)) {
          findings.push({
            file: rel,
            line: i + 1,
            rule: rule.id,
            text: line.trim().slice(0, 140),
          });
          break;
        }
      }
    }
  }
  return { filesScanned: files.length, findings };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  const args = process.argv.slice(2);
  const jsonMode = args.includes("--json");
  const explicitTargets = args.filter((a) => !a.startsWith("--"));
  const targets = explicitTargets.length ? explicitTargets : DEFAULT_TARGETS;
  // --tree <dir>: audit an exported public copy in full (every file, no ignore list).
  const treeIdx = args.indexOf("--tree");
  const result = treeIdx >= 0 ? auditTree(path.resolve(args[treeIdx + 1] ?? ".")) : scanTargets(targets);

  if (jsonMode) {
    console.log(JSON.stringify(result, null, 2));
  } else if (result.findings.length === 0) {
    console.log(`public-audit: PASS (0 findings across ${result.filesScanned} files)`);
  } else {
    console.error(`public-audit: FAIL (${result.findings.length} finding(s) across ${result.filesScanned} files):`);
    for (const f of result.findings) {
      console.error(`  ${f.file}:${f.line} [${f.rule}] ${f.text}`);
    }
  }
  process.exit(result.findings.length === 0 ? 0 : 1);
}
