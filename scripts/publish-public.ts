#!/usr/bin/env bun
// Exports a scrubbed, fresh-history public copy of this repo. The private repo's history carries
// personal data, so it is never flipped public: this exports HEAD's tracked files minus PRIVATE_FILES,
// rewrites the placeholder repo slug, fails closed on any leak or broken doc link, then makes ONE commit.
// It prints the `gh repo create` command but never runs it: publishing is the owner's call.
//
//   bun scripts/publish-public.ts --out <dir> --repo <owner/name> [--dry-run]
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
// @ts-ignore -- plain ESM module
import { auditTree } from "./public-audit.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const PLACEHOLDER_SLUG = "Noisemaker111/compute";

/** Tracked files that stay private, with why. Matched against repo-relative paths. */
export const PRIVATE_FILES: { match: RegExp; why: string }[] = [
  { match: /(^|\/)STATE\.md$/, why: "owner's live board: hosts, IPs, billing, thread ids" },
  { match: /(^|\/)HISTORY\.md$/, why: "owner's historical stage ledger: hosts, IPs, billing, thread ids" },
  { match: /(^|\/)AGENTS\.md$/, why: "owner's agent instructions and personal operating rules" },
  { match: /^COMMANDS\.md$/, why: "owner's command manual: hosts, hub URL, private machines" },
  { match: /(^|\/)CLAUDE\.md$/, why: "agent instructions" },
  { match: /(^|\/)PERF\.md$/, why: "benchmark ledgers recorded on the owner's machines and hosts" },
  { match: /^potholes\.json$/, why: "owner's repo-check lint config, references private tooling" },
  { match: /^compute\.json$/, why: "owner's task overrides (check.mjs wiring for private machines)" },
  { match: /(^|\/)\.agents\//, why: "agent skills" },
  { match: /^scripts\/public-audit\.private\.json$/, why: "owner-identifying leak patterns (the rule list itself would leak them)" },
  { match: /\.(exe|dll|pdb)$/i, why: "build output" },
];

export function isPrivate(rel: string): string | null {
  for (const p of PRIVATE_FILES) if (p.match.test(rel)) return p.why;
  return null;
}

const TEXT_SLUG_EXTS = new Set([".md", ".sh", ".ps1", ".json", ".mjs", ".ts", ".tsx", ".rs", ".toml", ".yml", ".yaml", ".html"]);

/** Rewrites the placeholder slug in every text file under `dir`. Returns files changed. */
export function rewriteSlug(dir: string, repo: string): string[] {
  const changed: string[] = [];
  const walk = (d: string) => {
    for (const ent of readdirSync(d, { withFileTypes: true })) {
      if (ent.name === ".git" || ent.name === "node_modules") continue;
      const abs = path.join(d, ent.name);
      if (ent.isDirectory()) walk(abs);
      else if (ent.isFile() && TEXT_SLUG_EXTS.has(path.extname(ent.name).toLowerCase())) {
        const src = readFileSync(abs, "utf8");
        if (!src.includes(PLACEHOLDER_SLUG)) continue;
        writeFileSync(abs, src.split(PLACEHOLDER_SLUG).join(repo));
        changed.push(path.relative(dir, abs).replace(/\\/g, "/"));
      }
    }
  };
  walk(dir);
  return changed;
}

/** Every relative markdown link in README.md and docs/*.md must resolve inside the export. */
export function brokenLinks(dir: string): { file: string; link: string }[] {
  const files = ["README.md", "CONTRIBUTING.md", "SECURITY.md"].filter((f) => existsSync(path.join(dir, f)));
  const docs = path.join(dir, "docs");
  if (existsSync(docs)) for (const f of readdirSync(docs)) if (f.endsWith(".md")) files.push(`docs/${f}`);
  const out: { file: string; link: string }[] = [];
  for (const rel of files) {
    const src = readFileSync(path.join(dir, rel), "utf8");
    for (const m of src.matchAll(/!?\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g)) {
      const link = m[1];
      if (/^(https?:|mailto:|#)/i.test(link)) continue;
      const target = decodeURIComponent(link.split("#")[0]);
      if (!target) continue;
      if (!existsSync(path.resolve(dir, path.dirname(rel), target))) out.push({ file: rel, link });
    }
  }
  return out;
}

function git(args: string[], cwd = ROOT): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

export type ExportResult = {
  exported: string[];
  excluded: { file: string; why: string }[];
  slugFiles: string[];
  findings: { file: string; line: number; rule: string; text: string }[];
  links: { file: string; link: string }[];
};

/** Copies HEAD's tracked files (minus private ones) from `src` into `out`, rewrites the slug, audits. */
export function exportTree(src: string, out: string, repo: string): ExportResult {
  mkdirSync(path.dirname(out), { recursive: true });
  // Never replace the caller's directory, even during a dry run.
  mkdirSync(out);
  const head = git(["rev-parse", "HEAD"], src);
  const tracked = git(["ls-tree", "-rz", "--name-only", head], src).split("\0").filter(Boolean);
  const exported: string[] = [];
  const excluded: { file: string; why: string }[] = [];
  // Committed blobs only (git archive HEAD), so uncommitted edits never ship; one process, not one per file.
  const archive = execFileSync("git", ["archive", "--format=tar", head], { cwd: src, maxBuffer: 128 * 1024 * 1024 });
  // cwd, not -C: Git's GNU tar reads "C:\..." as a remote host "C" (it failed every Windows check).
  execFileSync("tar", ["-xf", "-"], { input: archive, cwd: out });
  for (const rel of tracked) {
    const why = isPrivate(rel);
    if (why) {
      excluded.push({ file: rel, why });
      rmSync(path.join(out, rel), { force: true });
      continue;
    }
    if (existsSync(path.join(out, rel))) exported.push(rel);
  }
  const slugFiles = rewriteSlug(out, repo);
  const { findings } = auditTree(out, { allow: [repo] });
  return { exported, excluded, slugFiles, findings, links: brokenLinks(out) };
}

function main() {
  const args = process.argv.slice(2);
  const val = (k: string) => {
    const i = args.indexOf(k);
    return i >= 0 ? args[i + 1] : undefined;
  };
  const out = val("--out");
  const repo = val("--repo");
  const dry = args.includes("--dry-run");
  if (!out || !repo || !/^[\w.-]+\/[\w.-]+$/.test(repo)) {
    console.error("usage: bun scripts/publish-public.ts --out <dir> --repo <owner/name> [--dry-run]");
    process.exit(2);
  }
  const dirty = git(["status", "--porcelain"]);
  if (dirty) console.warn("note: working tree has uncommitted changes; only HEAD is exported");
  const outAbs = path.resolve(out);
  const r = exportTree(ROOT, outAbs, repo);
  console.log(`exported ${r.exported.length} files, excluded ${r.excluded.length}:`);
  for (const e of r.excluded) console.log(`  - ${e.file}  (${e.why})`);
  console.log(`slug ${PLACEHOLDER_SLUG} -> ${repo} in ${r.slugFiles.length} files`);
  if (r.findings.length || r.links.length) {
    console.error(`FAIL: ${r.findings.length} leak finding(s), ${r.links.length} broken link(s)`);
    for (const f of r.findings) console.error(`  ${f.file}:${f.line} [${f.rule}] ${f.text}`);
    for (const l of r.links) console.error(`  ${l.file} -> ${l.link} (missing)`);
    process.exit(1);
  }
  console.log("audit: PASS (0 leaks, 0 broken links)");
  if (dry) {
    console.log(`dry run: tree left at ${outAbs}, no git repo created`);
    return;
  }
  const name = git(["config", "user.name"]);
  const email = git(["config", "user.email"]);
  git(["init", "-q", "-b", "main"], outAbs);
  git(["add", "-A"], outAbs);
  // Windows does not carry the executable bit through tar extraction.
  git(["update-index", "--chmod=+x", "install.sh"], outAbs);
  execFileSync(
    "git",
    ["-c", `user.name=${name}`, "-c", `user.email=${email}`, "commit", "-q", "-m", "Initial public release"],
    { cwd: outAbs, stdio: "inherit" },
  );
  console.log(git(["log", "--oneline"], outAbs));
  console.log("\nReady. Publishing is a one-way door; when approved run:");
  console.log(`  gh repo create ${repo} --public --source "${outAbs}" --push`);
}

if (import.meta.main) main();
