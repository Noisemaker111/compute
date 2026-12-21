import { createHash } from "node:crypto";
import { createReadStream, lstatSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import path from "node:path";
import { gzipSync } from "node:zlib";
import { lex } from "./cargo-target.mjs";
import { shQuote } from "./remote.mjs";
import { ignoredWorkspacePaths, siblingWorkspaceFiles, SKIP_DIRS, tarEntries } from "./workspace.mjs";

const MAX_FILES = 1200;
const MAX_ARCHIVE_BYTES = 32 * 1024 ** 2;
const MAX_INPUT_BYTES = 512 * 1024 ** 2;
const CACHE_THRESHOLD = 4 * 1024 ** 2;
const SOURCE = /\.(?:[cm]?[jt]sx?|py)$/i;
const JS_EXTENSIONS = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs", ".json"];
const PRIVATE = /^(?:\.git|\.ssh|\.aws|\.gnupg|\.t3|\.handoffs|\.compute-fleet|\.env(?:\..*)?|\.dev\.vars.*|\.npmrc|\.netrc|(?:credentials|hosts|hub)\.json|.*\.(?:private\.json|pem|key|p12|pfx|sqlite(?:3)?(?:-wal|-shm)?))$/i;
const slash = (p) => p.replaceAll("\\", "/");
const relative = (a, b) => slash(path.relative(a, b));
const inside = (base, file) => {
  const rel = relative(base, file);
  return !path.isAbsolute(rel) && rel !== ".." && !rel.startsWith("../");
};
const stat = (p) => { try { return lstatSync(p); } catch { return null; } };

function filesystemPath(base, name) {
  if (process.platform === "win32") name = name.replace(/^\/([a-z])\//i, "$1:/");
  return path.resolve(base, name);
}

function ordinaryPath(file, base) {
  if (!inside(base, file) || relative(base, file).split("/").some((part) => PRIVATE.test(part) || /[\n\r\t:*?<>|\\]/.test(part))) return false;
  try { return relative(file, realpathSync.native(file)) === ""; } catch { return false; }
}

function resolveImport(file, specifier) {
  const base = filesystemPath(path.dirname(file), specifier);
  const alternatives = SOURCE.test(base) && /\.[cm]?jsx?$/.test(base) ? [base.replace(/\.[cm]?jsx?$/, ".ts")] : [];
  return [base, ...alternatives, ...JS_EXTENSIONS.map((ext) => base + ext), ...JS_EXTENSIONS.map((ext) => path.join(base, "index" + ext))]
    .find((p) => stat(p)?.isFile());
}

function scriptImports(file) {
  const source = readFileSync(file, "utf8");
  if (file.endsWith(".py")) {
    return [...source.matchAll(/^\s*(?:from|import)\s+([.\w]+)(?:\s+import\s+(\w+))?/gm)].flatMap(([, name, member]) => {
      const dots = /^\.+/.exec(name)?.[0].length ?? 0;
      const sub = name.slice(dots).replaceAll(".", "/");
      const base = "../".repeat(Math.max(0, dots - 1)) + sub;
      return [base && base + ".py", base && base + "/__init__.py", member && (base ? base + "/" : "") + member + ".py"].filter(Boolean);
    });
  }
  return [...source.matchAll(/(?:\bfrom\s+|\bimport\s*(?:\(\s*)?|\brequire\s*\(\s*|\bnew\s+URL\s*\(\s*)['"](\.\.?\/[^'"\n]+)['"]/g)].map((m) => m[1]);
}

function* directoryFiles(dir) {
  for (const item of readdirSync(dir, { withFileTypes: true })) {
    if (PRIVATE.test(item.name) || SKIP_DIRS.has(item.name)) continue;
    const source = path.join(dir, item.name);
    if (item.isDirectory()) yield* directoryFiles(source);
    else if (item.isFile()) yield source;
  }
}

function words(cmd) {
  try { return lex(cmd); } catch { return []; }
}

const LIBSSL_DEV = "libssl-dev";
const OPENSSL_MISSING = /Could not find openssl via pkg-config|Package openssl was not found in the pkg-config search path|failed to run custom build command for `openssl-sys\b/;

/** Files and tools named by a recognized failure. Addresses outside the job must still pass workspace admission. */
export function missingDependency(stderr, remoteCwd = "") {
  const text = String(stderr);
  remoteCwd = slash(remoteCwd);
  const pathMatches = [
    /(?:Cannot find module|Module not found(?:\s+['"]?:)?)\s+['"]([^'"\r\n]+)['"](?:\s+from\s+['"]([^'"\r\n]+)['"])?/gi,
    /(?:ENOENT[^\r\n]*?|can't open file\s+|(?:No such file or directory):\s+)['"]([^'"\r\n]+)['"]/gi,
    /^(?:\S*\/)?(?:ba|da|z|k)?sh(?:: line \d+|: \d+)?: (.+?): (?:No such file or directory|not found)\s*$/gm,
    /^(?:fatal error: |[^:\r\n]+:\d+:\d+: fatal error: )([^:\r\n]+): No such file or directory/gm,
  ];
  const paths = [];
  for (const pattern of pathMatches) {
    for (const [, raw, origin] of text.matchAll(pattern)) {
      const value = slash(raw);
      const importer = origin && slash(origin);
      if (remoteCwd && value.startsWith(remoteCwd + "/")) paths.push(path.posix.relative(remoteCwd, value));
      else if (remoteCwd && importer?.startsWith(remoteCwd + "/") && value.startsWith(".")) {
        paths.push(path.posix.relative(remoteCwd, path.posix.resolve(path.posix.dirname(importer), value)));
      } else if (!path.posix.isAbsolute(value)) paths.push(value);
    }
  }
  const tools = [...text.matchAll(/^(?:compute preflight: missing tool ([\w.+-]+)(?: \([^)]*\))?|(?:[^:\r\n]+: )*([\w.+-]+): (?:command not found|not found))\r?$/gm)]
    .map((m) => m[1] ?? m[2]);
  for (const [, linker, pkgConfig] of text.matchAll(/\blinker `([\w.+-]+)` not found|\b(pkg-config) (?:could not be found|is not installed)/g)) tools.push(linker ?? pkgConfig);
  // openssl-sys's build script on a box without OpenSSL headers: the package is what the box lacks (needs.mjs preflight
  // checks it with pkg-config, so the retry only lands where it is present, and a miss is recorded as that place's lack).
  if (OPENSSL_MISSING.test(text)) tools.push(LIBSSL_DEV);
  return { paths: [...new Set(paths)], tools: [...new Set(tools)] };
}

/** A command that failed before its entrypoint ran, or a repeatable compiler invocation. */
export function canRepairCommand(cmd, { code, stderr, tried, lost, yielded, poolFailure, outTgz, commandStarted } = {}, cwd = process.cwd()) {
  if (!tried || /^pc(?::|$)|^here$/.test(tried) || lost || yielded || poolFailure || outTgz || code === 0) return false;
  const tokens = words(cmd);
  if (!tokens.length || tokens.some((t) => t.sep || t.dyn || /^[\w]*[<>]/.test(t.raw))) return false;
  const argv = tokens.map((t) => t.val).filter((v) => !/^\w+=/.test(v));
  const head = path.posix.basename(slash(argv[0] ?? "")).replace(/\.exe$/i, "");
  if (code === 78) return commandStarted !== true && /^compute preflight: missing /m.test(stderr ?? "");
  if (code === 127 && new RegExp("^(?:[^:\\r\\n]+: )*" + head.replace(/[.*+?^$(){}|[\]\\]/g, "\\$&") + ": command not found\\r?$", "m").test(stderr ?? "")) return true;
  const entry = argv[1];
  if (entry && !entry.startsWith("-") && /^(?:bun|node|python3?)$/.test(head)) {
    // An absent entrypoint is safe. A nested import or an ENOENT inside a script may follow side effects.
    const error = String(stderr).split(/\r?\n/).find((line) => /Cannot find module|Module not found|can't open file/.test(line));
    if (error && [entry, "./" + entry, "/" + entry].some((name) =>
      error.includes("'" + name + "'") || error.includes('"' + name + '"') || error.includes(name + "'") && name.startsWith("/"))) return true;
    if (/ERR_MODULE_NOT_FOUND/.test(stderr) && /ModuleJob\._link/.test(stderr)) return true;
    const file = path.resolve(cwd, entry);
    const st = stat(file);
    if (st?.isFile() && st.size <= 256 * 1024 && ordinaryPath(file, path.dirname(cwd))) {
      return /^(?:\/\/|#)\s*compute:\s*retry-safe\b/m.test(readFileSync(file, "utf8"));
    }
  }
  return /^(?:cargo):(build|check|clippy|rustc)$/.test(head + ":" + argv[1]);
}

function portableTool(tool, env) {
  if (!/^[\w][\w.+-]*$/.test(tool)) return null;
  for (const dir of (env.PATH ?? env.Path ?? "").split(path.delimiter).filter(Boolean)) {
    const src = path.join(dir, tool);
    const st = stat(src);
    if (!st?.isFile() || st.size > 1024 * 1024) continue;
    const data = readFileSync(src);
    // A portable, directly executable script can keep its shebang. Windows executables and shims stay on Windows.
    if (/^#!\s*\/(?:usr\/bin\/env\s+(?:bash|sh|node|bun|python3?)|(?:usr\/)?bin\/(?:bash|sh|node|bun|python3?))\s*$/m.test(data.toString("utf8").split(/\r?\n/, 1)[0])) return data;
  }
  return null;
}

export function recoverableInputs(stderr, remoteCwd, cwd, env = process.env) {
  const { paths, tools } = missingDependency(stderr, remoteCwd);
  const portable = tools.filter((name) => portableTool(name, env));
  return {
    paths: paths.filter((name) => {
      const file = filesystemPath(cwd, name);
      return stat(file)?.isFile() || Boolean(resolveImport(path.join(cwd, "_"), name));
    }),
    tools: portable,
    requiredTools: tools.filter((name) => !portable.includes(name)),
  };
}

/** Collect only named inputs and cheap source imports. Remote paths are relative to a private per-job parent. */
export async function workspaceInputs(ws, cwd, cmd, { paths = [], tools = [], cache = false, inline = false, env = process.env, signal } = {}) {
  const root = ws.root;
  const parent = ws.git ? path.dirname(root) : root;
  const rootName = path.basename(root);
  const candidates = new Map();
  const pathEdits = [];
  const outs = [];
  const visited = new Set();
  const present = (file, depth) => {
    const st = stat(file);
    if (!st || (!st.isFile() && !st.isDirectory()) || !ordinaryPath(file, parent)) return false;
    candidates.set(file, st);
    if (depth > 0 && SOURCE.test(file) && st.isFile() && st.size <= 256 * 1024 && !visited.has(file) && visited.size < 40) {
      visited.add(file);
      for (const name of scriptImports(file)) {
        const dep = resolveImport(file, name);
        if (dep) present(dep, depth - 1);
      }
    }
    return true;
  };
  let output = false, skip = false;
  for (const token of words(cmd)) {
    if (token.sep) { output = skip = false; continue; }
    const option = /^(--?[\w-]+)=(.*)$/.exec(token.val);
    const name = option?.[2] ?? token.val;
    const file = filesystemPath(cwd, name);
    const looksLikePath = /[/\\.]|^~/.test(name) || !name.startsWith("-");
    const write = output || /^--?(?:o|out|output|output-file)$/.test(option?.[1] ?? "");
    if (looksLikePath && !skip && !token.dyn && !name.startsWith("-") && name.length <= 1024) {
      if (write && inside(root, file) && inside(cwd, file) && !relative(root, file).split("/").some((p) => PRIVATE.test(p))) {
        const target = relative(cwd, file);
        if (target && !/[*?[\]\t\r\n]/.test(target)) outs.push(target);
      } else if (name !== "." && name !== ".." && !/^[A-Za-z_]\w*=/.test(name) && present(file, 2) && path.isAbsolute(name)) {
        pathEdits.push({ ...token, replacement: (option ? option[1] + "=" : "") + shQuote(relative(cwd, file)) });
      }
    }
    output = /^--?(?:o|out|output|output-file)$/.test(token.val);
    skip = /^(?:-e|--eval|-p|--print|-c|--command|--filter|-t)$/.test(token.val);
  }
  for (const name of paths) {
    const file = filesystemPath(cwd, name);
    if (!present(file, 2)) {
      const dep = resolveImport(path.join(cwd, "_"), name);
      if (dep) present(dep, 2);
    }
  }
  for (const edit of pathEdits.reverse()) cmd = cmd.slice(0, edit.start) + edit.replacement + cmd.slice(edit.end);
  const ignored = ws.git ? ignoredWorkspacePaths(root, [...candidates.keys()].filter((p) => inside(root, p)).map((p) => relative(root, p)).filter(Boolean)) : new Set();
  const entries = [];
  const files = new Map();
  const links = [];
  const localPaths = [];
  const seen = new Set();
  let bytes = 0, archiveBytes = 0, siblings = false;
  const add = async (src, meta = {}) => {
    if (seen.has(src) || !ordinaryPath(src, parent)) return;
    const st = stat(src);
    if (!st?.isFile()) return;
    const name = rootName + "/" + relative(root, src);
    const target = inside(root, src) ? name : relative(parent, src);
    bytes += st.size;
    if (seen.size >= MAX_FILES || bytes > MAX_INPUT_BYTES) throw Error("command inputs exceed the automatic workspace limit (1200 files or 512 MB)");
    seen.add(src);
    siblings ||= !inside(root, src);
    if (inside(root, src)) localPaths.push(relative(root, src));
    if (cache && st.size >= CACHE_THRESHOLD && !meta.exec && !meta.crlfToLf) {
      const hash = createHash("sha256");
      for await (const chunk of createReadStream(src, { signal })) hash.update(chunk);
      const sha256 = hash.digest("hex");
      files.set(sha256, { src, size: st.size, sha256 });
      links.push({ path: target, sha256 });
    } else {
      archiveBytes += st.size;
      if (archiveBytes > MAX_ARCHIVE_BYTES) throw Error("command inputs exceed the 32 MiB inline workspace limit; a configured SSH worker can cache large inputs");
      let data = readFileSync(src);
      if ((meta.crlfToLf || /^#!.*\r\n/.test(data.subarray(0, 512).toString())) && data.includes(13)) data = Buffer.from(data.toString("latin1").replaceAll("\r\n", "\n"), "latin1");
      entries.push({ path: target, data, exec: meta.exec || /^#!/.test(data.subarray(0, 2).toString()), mtime: st.mtimeMs / 1000 });
    }
  };
  const scanned = new Set();
  for (const [file, st] of candidates) {
    if (inside(root, file) && ws.git && !ignored.has(relative(root, file))) continue;
    if (file === root || file === parent) continue;
    if (!inside(root, file)) {
      const sibling = path.join(parent, relative(parent, file).split("/")[0]);
      if (stat(path.join(sibling, ".git")) && !scanned.has(sibling)) {
        scanned.add(sibling);
        const listing = siblingWorkspaceFiles(sibling, 600);
        if (listing) for (const [name, meta] of listing) await add(path.join(sibling, name), meta);
      }
    }
    if (st.isFile()) await add(file);
    else for (const child of directoryFiles(file)) await add(child);
  }
  const bin = [];
  for (const tool of new Set(tools)) {
    const data = portableTool(tool, env);
    if (!data) continue;
    entries.push({ path: ".compute-bin/" + tool, data: Buffer.from(data.toString().replaceAll("\r\n", "\n")), exec: true });
    bin.push(tool);
  }
  return {
    cmd, outs: [...new Set(outs)], bin, siblings, links, localPaths, rootName, files, count: seen.size + bin.length,
    ...(inline ? { entries } : { tgz: entries.length ? gzipSync(tarEntries(entries), { level: 1 }) : null }),
  };
}
