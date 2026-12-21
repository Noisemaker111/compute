// Audit Git objects, including staged content that differs from the working tree.
// Diagnostics never echo the matching text.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { localRules } from "../tools/local-rules.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const git = (args, input) => execFileSync("git", args, { cwd: root, input, maxBuffer: 128 * 1024 * 1024 });
const publicRoot = "47aa996700f41732819fd0fb70ede002ca5ed877";
const privateNames = /(^|\/)(?:\.env(?:\..*)?|\.dev\.vars.*|\.npmrc|\.agents|\.compute-fleet|AGENTS\.md|COMMANDS\.md|STATE\.md|PERF\.md|HISTORY\.md|potholes\.json|compute\.json|hosts\.json|hub\.json|credentials\.json|privacy-rules\.json|.*\.private\.json|id_(?:rsa|ed25519)|.*\.(?:key|p12|pfx|pem|exe|dll|pdb|sqlite|log))(?:\/|$)/i;

// Blocks only what identifies Jon's machines or grants access (HQ, 2026-12-21): hostnames, IPs and tailnet names,
// usernames and home paths, box names, keys and tokens. Project and repo names are public on purpose and pass; so does
// any local rule marked "kind": "personal" in privacy-rules.json (the same file tokens-and-context's public-leak reads).
export const GENERIC_LEAK_RULES = [
  { id: "tailscale-ip", re: /\b100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3}\b/ },
  { id: "tailscale-host", re: /\b[a-z0-9-]+\.[a-z0-9-]+\.ts\.net\b/i },
  { id: "secret-private-key", re: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
  { id: "secret-github-token", re: /\b(ghp|gho|ghs|github_pat)_[A-Za-z0-9_]{20,}/ },
  { id: "secret-openai-key", re: /\bsk-(proj-|ant-)?[A-Za-z0-9_-]{24,}/ },
  { id: "secret-aws-key", re: /\bAKIA[0-9A-Z]{16}\b/ },
  { id: "secret-hex-assignment", re: /(TOKEN|SECRET|API_KEY)["']?\s*[:=]\s*["'][A-Fa-f0-9]{32,}["']/ },

  { id: "cloud-key", re: /\b(?:AIza[\w-]{35}|xox[baprs]-[\w-]{18,}|eyJhbG[\w-]+\.[\w-]{8,}\.[\w-]{12,})\b/ },
  { id: "credential-url", re: /https?:\/\/[^/\s:@]+:[^/\s@]+@(?!example\.com\b)/i },
];
// Plus the owner's own patterns (tools/local-rules.mjs: privacy-rules.json and public-leak's rules.json, as the door reads them).
export const LEAK_RULES = [...GENERIC_LEAK_RULES, ...localRules()];

/**
 * Every tracked file name and text line a local machine rule matches, as { where, rule } (never the text). Machines are
 * named by role in code (tools/compute-pool/machines.mjs); the real names live only in the untracked machines.json.
 */
export function trackedMachineFindings(rules = localRules()) {
  const hit = (text) => rules.find((r) => ((r.re.lastIndex = 0), r.re.test(text.replaceAll("Noisemaker111/compute", ""))))?.id;
  const out = [];
  for (const file of git(["ls-files", "-z"]).toString().split("\0").filter(Boolean)) {
    const named = hit(file);
    if (named) out.push({ where: `file name ${file}`, rule: named });
    let data;
    try {
      data = readFileSync(path.join(root, file));
    } catch {
      continue;
    }
    if (data.includes(0)) continue;
    data.toString("utf8").split("\n").forEach((line, i) => {
      const rule = hit(line);
      if (rule) out.push({ where: `${file}:${i + 1}`, rule });
    });
  }
  return out;
}
export function inspect(file, data, rules = LEAK_RULES) {
  if (privateNames.test(file)) return "private-file";
  if (data.includes(0)) {
    // Only media that has already had a manual review can bypass the text scanner.
    return "unreviewed-binary";
  }
  const text = (file + "\n" + data.toString("utf8")).replaceAll("Noisemaker111/compute", "");
  for (const { id, re } of rules) {
    re.lastIndex = 0;
    if (re.test(text)) return id;
  }
  return null;
}
const reviewed = new Map([
  ["docs/media/app-allow.png", "e01b84935da2e408b436f326178592219727827a"],
  ["docs/media/app-allowed.png", "4c8e31d621220757429f72a0b5676f523e824c46"],
  ["docs/media/demo.gif", "69742170825d0ee215fa0fca5e8979e39f69e652"],
  ["docs/media/hub-basic.png", "c8edf814ecc2b4a5f46a2f8d012523f812931121"],
]);

const seen = new Set();
function auditTree(commit) {
  const listing = git(commit ? ["ls-tree", "-rz", commit] : ["ls-files", "--stage", "-z"]).toString();
  const entries = [];
  for (const row of listing.split("\0").filter(Boolean)) {
    const tab = row.indexOf("\t");
    const file = row.slice(tab + 1);
    const [mode, type, id] = row.slice(0, tab).split(" ");
    const hash = commit ? id : type;
    if (!/^100(644|755)$/.test(mode) || (!commit && id !== "0")) throw Error("Unmerged file, link or submodule: " + file);
    if (seen.has(row)) continue;
    seen.add(row);
    if (reviewed.get(file) !== hash) entries.push({ file, hash });
  }
  if (!entries.length) return;
  const blobs = git(["cat-file", "--batch"], entries.map(e => e.hash + "\n").join(""));
  let cursor = 0;
  for (const { file, hash } of entries) {
    const end = blobs.indexOf(10, cursor);
    const [oid, type, size] = blobs.toString("ascii", cursor, end).split(" ");
    if (end < 0 || oid !== hash || type !== "blob" || !/^\d+$/.test(size)) throw Error("Cannot read staged blob");
    cursor = end + 1;
    const reason = inspect(file, blobs.subarray(cursor, cursor + Number(size)));
    cursor += Number(size) + 1;
    if (reason) {
      console.error(file + " [" + reason + "]");
      process.exitCode = 1;
    }
  }
}
function auditRange(tip, base) {
  if (!/^[a-f0-9]{40}$/.test(tip)) throw Error("Expected a commit ID");
  const roots = git(["rev-list", "--max-parents=0", tip]).toString().trim();
  if (roots !== publicRoot) throw Error("History outside the original public repository is blocked");
  const start = base && /^[a-f0-9]{40}$/.test(base) && !/^0+$/.test(base) ? base : publicRoot;
  const commits = git(["rev-list", start + ".." + tip]).toString().trim().split("\n").filter(Boolean);
  for (const commit of commits) {
    const message = git(["show", "-s", "--format=%B", commit]);
    const reason = inspect("commit message", message);
    if (reason) throw Error("Commit message blocked: " + reason);
    auditTree(commit);
  }
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [mode, tip, base] = process.argv.slice(2);
  if (mode === "--pre-push") {
    for (const row of readFileSync(0, "utf8").trim().split("\n").filter(Boolean)) {
      const [, local, , remote] = row.split(" ");
      if (/^0+$/.test(local)) continue;
      if (git(["cat-file", "-t", local]).toString().trim() !== "commit") throw Error("Only audited commits can be pushed");
      auditRange(local, remote);
    }
  } else if (mode === "--range") auditRange(tip, base);
  else if (!mode || mode === "--staged") auditTree();
  else throw Error("Unknown audit mode");
  if (!process.exitCode) console.log("Privacy audit passed (" + seen.size + " file versions checked)");
}
