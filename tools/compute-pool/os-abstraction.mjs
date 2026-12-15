// Deterministic code-level OS abstraction (<1 ms, zero LLM):
//   1. Explicit OS capability table (OS_AGNOSTIC_TOOLS vs tiny WINDOWS_ONLY_TOOLS / WINDOWS_ONLY_PATTERNS allowlist),
//      shared by hook.ts, windows-only.ts, place.mjs and job.mjs.
//   2. normalizeForLinux(cmd): translates common Windows/PowerShell leaks into portable POSIX before shipping to any
//      Linux place (Boat, Cloud-box fleet, Colab, GCP, build-box):
//        - leading `$env:NAME="val";` / `$env:NAME=val &&` -> `NAME='val'` (safe literals only)
//        - portable `.exe`/`.cmd` command names (`bun.exe`, `node.exe`, `cargo.exe`, `git.exe`, ...) -> bare POSIX names
//        - repo-relative backslashes (`tools\foo\bar.test.ts`, `--manifest-path=crates\a\Cargo.toml`) -> `/`
//        - trailing harmful outer truncation/tee wrappers (`| Select-Object -Last N`, `| Tee-Object`, `| tail`, `| head`)
//          stripped so full logs and real exit codes survive (no exit-127 on PowerShell cmdlets or SIGPIPE 141).
// Pure string/token transforms, idempotent, zero I/O.

/** Portable cross-platform tools that route cleanly to Linux cloud (boat > cloud-box > colab > gcp). */
export const OS_AGNOSTIC_TOOLS = new Set([
  "bun", "bunx", "node", "npm", "npx", "pnpm", "yarn",
  "tsc", "vitest", "jest", "vite", "eslint", "biome",
  "pytest", "python", "python3", "pip", "pip3", "uv",
  "cargo", "rustc", "rustup", "rustfmt",
  "go", "java", "javac", "mvn", "gradle", "gradlew", "mvnw",
  "git", "rg", "bash", "sh", "tar", "curl", "jq", "make", "cmake", "ninja",
]);

/** Portable tools whose Windows `.exe`/`.cmd` suffix is purely a shell leak and strips safely on Linux. */
export const PORTABLE_EXE_BASES = new Set([
  "bun", "bunx", "node", "npm", "npx", "pnpm", "yarn",
  "tsc", "vitest", "jest", "pytest", "python", "python3", "pip", "pip3", "uv",
  "cargo", "rustc", "rustup", "rustfmt",
  "go", "java", "javac", "mvn", "gradle",
  "git", "rg", "bash", "sh", "tar", "curl", "jq", "make", "cmake", "ninja",
]);

/** Tiny explicit Windows-only allowlist: real Win32 / DirectX / GPU / signed-in-PC tools that must stay on Windows. */
export const WINDOWS_ONLY_TOOLS = new Set([
  "shootergame", "shootergameserver",
  "msbuild", "csc", "devenv", "cl", "link", "dumpbin", "nmake",
  "window-guard", "pc-probe", "pc-sandbox-supervisor", "win-supervise",
  "taskkill", "tasklist", "reg", "sc", "schtasks", "winget", "explorer", "robocopy",
  "nvidia-smi", "browse", "windows-mcp",
  "cmd", "powershell", "pwsh",
]);

/** Explicit Linux-only tools that cannot run on Windows and automatically route to Linux with zero `os=linux` flag. */
export const LINUX_ONLY_TOOLS = new Set([
  "systemctl", "systemd-run", "journalctl", "flock", "setsid",
  "strace", "ltrace", "perf", "ldd", "readelf", "objdump", "valgrind", "gdb",
  "apt", "apt-get", "dpkg", "ldconfig", "ip", "ss", "mount", "umount", "chroot", "nsenter",
]);

/** Explicit Linux-only path/kernel patterns that automatically route to Linux with zero `os=linux` flag. */
export const LINUX_ONLY_PATTERNS = [
  [/(?:^|[\s"'=])\/(?:proc|sys|etc\/systemd|run\/user)\//, "Linux procfs/sysfs/systemd path"],
];

/** Explicit Win32 / CIM / PowerShell / Batch / Registry / DirectX patterns that must fail closed on Linux. */
export const WINDOWS_ONLY_PATTERNS = [
  [/(?:^|[\s;|&(])(?:Get|Set|New|Remove|Invoke|Stop|Start|Restart|Add|Clear|Copy|Move|Rename|Test|Out|Write|Read|Format|Measure|Where|ForEach|Select|ConvertFrom|ConvertTo|Export|Import|Resolve|Enable|Disable|Wait|Join|Split|Push|Pop|Show|Enter|Exit|Find|Install|Uninstall|Update|Save|Register|Unregister|Compare|Sort|Group|Tee)-[A-Z][A-Za-z0-9]+\b/, "PowerShell cmdlet"],
  [/\b(?:HKCU|HKLM|HKEY_CURRENT_USER|HKEY_LOCAL_MACHINE):\\/i, "Windows Registry path"],
  [/\b(?:DllImport|System\.Windows\.Forms|Win32_Process|Microsoft\.Win32)\b/, "Win32/.NET API"],
  [/\b(?:d3d12|dxgi)\b/i, "DirectX/D3D12 API"],
  [/(?:^|\s)%[A-Za-z_][A-Za-z0-9_]*%(?=$|[\s\\/])/, "Windows batch %VAR% expansion"],
  [/(?:^|[\s"'=])[^\s"'=]+\.(?:ps1|bat)(?=$|[\s"'])/i, "Windows script (.ps1/.bat)"],
];

const PORTABLE_EXE_RE = new RegExp(`^(${[...PORTABLE_EXE_BASES].join("|")})\\.(?:exe|cmd)$`, "i");

/** True when `token` is a portable tool with a `.exe` or `.cmd` suffix (e.g. `bun.exe`, `cargo.exe`, `npm.cmd`). */
export function isPortableExe(token) {
  return PORTABLE_EXE_RE.test(String(token ?? ""));
}

/** Strip `.exe`/`.cmd` ONLY from portable tools; real Windows binaries (`ShooterGame.exe`, `build.cmd`) stay untouched. */
export function stripPortableExe(token) {
  const m = PORTABLE_EXE_RE.exec(String(token ?? ""));
  return m ? m[1].toLowerCase() : token;
}

/** Tokenize a command string preserving quote wrappers and exact spans: [{ raw, unquoted, quote, start, end }]. */
function scanTokens(s) {
  const out = [];
  let i = 0;
  while (i < s.length) {
    while (i < s.length && /\s/.test(s[i])) i++;
    if (i >= s.length) break;
    const start = i;
    let q = null;
    while (i < s.length) {
      const c = s[i];
      if (q) {
        if (c === "\\" && q === '"' && i + 1 < s.length) { i += 2; continue; }
        if (c === q) q = null;
        i++;
        continue;
      }
      if (c === "'" || c === '"') { q = c; i++; continue; }
      if (/\s/.test(c)) break;
      // Split standalone operators (&&, ||, |, ;) when unquoted
      if (c === ";" || c === "|" || (c === "&" && s[i + 1] === "&")) {
        if (i > start) break;
        i += (c === "|" && s[i + 1] === "|") || (c === "&" && s[i + 1] === "&") ? 2 : 1;
        break;
      }
      i++;
    }
    const raw = s.slice(start, i);
    const quote = (raw.startsWith("'") && raw.endsWith("'") && raw.length >= 2) ? "'" : (raw.startsWith('"') && raw.endsWith('"') && raw.length >= 2) ? '"' : null;
    const unquoted = quote ? raw.slice(1, -1) : raw;
    out.push({ raw, unquoted, quote, start, end: i });
  }
  return out;
}

/**
 * Classify a shell command against the explicit OS capability table.
 * Returns { scope: "os-agnostic" | "windows-only" | "linux-only" | "unknown", tool, reason }.
 */
export function classifyOsCapability(cmd) {
  const text = String(cmd ?? "").trim();
  if (!text) return { scope: "unknown", tool: null, reason: null };
  for (const [re, label] of WINDOWS_ONLY_PATTERNS) {
    if (re.test(text)) return { scope: "windows-only", tool: null, reason: label };
  }
  const tokens = scanTokens(text);
  // Skip leading ENV=VAL or PowerShell $env:X=Y assignments to find the primary command token.
  let cmdIdx = 0;
  let expectingCmd = true;
  let primaryTool = null;
  let linuxOnly = null;
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.raw === "&&" || t.raw === "||" || t.raw === ";" || t.raw === "|") {
      expectingCmd = true;
      continue;
    }
    if (expectingCmd) {
      if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(t.unquoted) || /^\$env:[A-Za-z_][A-Za-z0-9_]*=/i.test(t.unquoted)) continue;
      if (t.unquoted === "&" || t.unquoted === "env") continue;
      const baseRaw = t.unquoted.split(/[\\/]/).pop() ?? "";
      const baseNoExt = baseRaw.replace(/\.(?:exe|cmd|bat|ps1)$/i, "").toLowerCase();
      // Any explicit Windows-only tool anywhere in command position keeps the whole line on Windows.
      if (WINDOWS_ONLY_TOOLS.has(baseNoExt)) {
        return { scope: "windows-only", tool: baseNoExt, reason: `Windows-only tool (${baseRaw})` };
      }
      // A non-portable .exe / .bat / .cmd / .ps1 executable in command position is Windows-only.
      if (/\.(?:exe|bat|cmd|ps1)$/i.test(baseRaw) && !isPortableExe(baseRaw)) {
        return { scope: "windows-only", tool: baseRaw.toLowerCase(), reason: `Windows executable/script (${baseRaw})` };
      }
      if (!linuxOnly && LINUX_ONLY_TOOLS.has(baseNoExt)) {
        linuxOnly = { scope: "linux-only", tool: baseNoExt, reason: `Linux-only tool (${baseRaw})` };
      }
      if (primaryTool == null) {
        primaryTool = baseNoExt;
        cmdIdx = i;
      }
      expectingCmd = false;
    } else {
      // Also catch explicit Windows-only binaries passed as arguments (e.g. `start ShooterGame.exe`, `powershell ...`).
      const baseRaw = t.unquoted.split(/[\\/]/).pop() ?? "";
      if (/\.(?:ps1|bat)$/i.test(baseRaw)) {
        return { scope: "windows-only", tool: baseRaw.toLowerCase(), reason: `Windows script (${baseRaw})` };
      }
      if (/\.exe$/i.test(baseRaw) && !isPortableExe(baseRaw)) {
        const stem = baseRaw.slice(0, -4).toLowerCase();
        if (WINDOWS_ONLY_TOOLS.has(stem)) return { scope: "windows-only", tool: stem, reason: `Windows-only binary (${baseRaw})` };
      }
    }
  }
  if (linuxOnly) return linuxOnly;
  for (const [re, label] of LINUX_ONLY_PATTERNS) {
    if (re.test(text)) return { scope: "linux-only", tool: primaryTool, reason: label };
  }
  if (primaryTool && OS_AGNOSTIC_TOOLS.has(primaryTool)) {
    return { scope: "os-agnostic", tool: primaryTool, reason: null, cmdIdx };
  }
  return { scope: "unknown", tool: primaryTool, reason: null };
}

/** Single-quote a POSIX env value when it contains anything outside safe bare characters. */
function posixEnvVal(val) {
  if (/^[A-Za-z0-9_./:@+-]+$/.test(val)) return val;
  return `'${val.replace(/'/g, `'\\''`)}'`;
}

/**
 * Translate leading PowerShell `$env:NAME = "val"; ` / `$env:NAME=val && ` assignments to POSIX `NAME=val `.
 * Never touches dynamic expressions (`$()`, backticks, nested `$env:`).
 */
export function translatePsEnvPrefix(cmd) {
  let rest = cmd;
  const assigns = [];
  const re = /^\$env:([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(?:"([^"$`\\]*)"|'([^']*)'|([A-Za-z0-9_./:@+-]+))\s*(?:;|&&)\s*/i;
  while (true) {
    const m = re.exec(rest);
    if (!m) break;
    const [, name, dq, sq, bare] = m;
    const val = dq ?? sq ?? bare ?? "";
    assigns.push(`${name}=${posixEnvVal(val)}`);
    rest = rest.slice(m[0].length);
  }
  if (!assigns.length || !rest.trim()) return { cmd, changed: false };
  return { cmd: `${assigns.join(" ")} ${rest}`, changed: true };
}

/** Top-level unquoted pipe indices in `s` (skips `||`). */
function topLevelPipes(s) {
  const pipes = [];
  let q = null;
  let depth = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (q) {
      if (c === "\\" && q === '"' && i + 1 < s.length) { i++; continue; }
      if (c === q) q = null;
      continue;
    }
    if (c === "'" || c === '"') { q = c; continue; }
    if (c === "(" || c === "{") depth++;
    else if ((c === ")" || c === "}") && depth > 0) depth--;
    else if (c === "|" && depth === 0) {
      if (s[i + 1] === "|") { i++; continue; }
      pipes.push(i);
    }
  }
  return pipes;
}

/** Trailing pipe stages that only truncate or tee output (hiding errors, breaking on Linux, or causing SIGPIPE 141). */
const HARMFUL_TRAILING_PIPE = new RegExp(
  "^(?:" +
    "(?:Select-Object|select)\\s+(?:-(?:Last|First)\\s+\\d+|\\d+)(?:\\s+-(?:Last|First)\\s+\\d+)*" +
    "|(?:Tee-Object|tee)(?:\\s+\\S+)*" +
    "|(?:tail|head)(?:\\s+(?:-[ncqvz]+\\s+\\+?\\d+|-[ncqvz]*\\d+|-[qvz]|--(?:lines|bytes)(?:=\\+?\\d+|\\s+\\+?\\d+)))*" +
  ")$",
  "i",
);

/** Strip trailing harmful truncation/tee pipes (keeps real filters like grep/rg/jq and preserves full logs + exit codes). */
export function stripTrailingWrappers(cmd, { stripPosixTailHead = true } = {}) {
  let cur = cmd.trimEnd();
  const stripped = [];
  while (true) {
    const pipes = topLevelPipes(cur);
    if (!pipes.length) break;
    const lastPipe = pipes[pipes.length - 1];
    const stage = cur.slice(lastPipe + 1).trim();
    const isPs = /^(?:Select-Object|select|Tee-Object)(?:\s|$)/i.test(stage);
    const isPosix = /^(?:tail|head|tee)(?:\s|$)/i.test(stage);
    if (!HARMFUL_TRAILING_PIPE.test(stage)) break;
    if (isPosix && !stripPosixTailHead) break;
    if (!isPs && !isPosix) break;
    stripped.push(stage);
    cur = cur.slice(0, lastPipe).trimEnd();
    // Drop a trailing `2>&1` that only existed to feed the stripped pipe.
    if (/\s+2>&1$/.test(cur)) cur = cur.replace(/\s+2>&1$/, "").trimEnd();
  }
  return { cmd: cur, stripped };
}

/** Flags whose next argument is code or a regex pattern (never rewrite backslashes inside it). */
const REGEX_OR_CODE_FLAGS = new Set(["-e", "-c", "--eval", "-p", "--print", "-t", "--test-name-pattern", "-E", "-P", "-G", "-F", "--regexp", "--filter"]);
const REGEX_COMMANDS = new Set(["grep", "egrep", "fgrep", "rg", "sed", "awk", "gawk", "perl"]);
/** A repo-relative path with Windows backslashes (no drive letter `C:\`, no UNC `\\`, no spaces/shell metachars). */
const REL_WIN_PATH = /^((?:--?[A-Za-z0-9_-]+=)?)((?:\.\.?\\|[A-Za-z0-9_.-]+\\)[A-Za-z0-9_.\\/-]+)$/;

/** Normalize a path to forward slashes without trailing slash (for prefix comparisons). */
function normSlash(p) {
  return String(p ?? "").replace(/\\/g, "/").replace(/\/+$/, "");
}

/**
 * Remap one path token (optionally prefixed with `--flag=`) from Windows/macOS host layout to Linux workspace layout:
 *   - in-repo absolute paths (`C:\Users\...\repo\a\b` or `/Users/.../repo/a/b`) -> relative POSIX `a/b`
 *   - Windows venv paths (`.venv\Scripts\python.exe`, `venv/Scripts/pytest.exe`) -> `.venv/bin/python`
 *   - home-dir references (`$env:USERPROFILE\.foo`, `%USERPROFILE%\.foo`, `<homeDir>\.foo`) -> `$HOME/.foo`
 *   - repo-relative Windows backslashes (`tools\foo\bar.test.ts`) -> `tools/foo/bar.test.ts`
 */
function remapPathToken(raw, { cwd, repoRoot, homeDir }) {
  const eq = /^(--?[A-Za-z0-9_-]+=)(.*)$/.exec(raw);
  const prefix = eq ? eq[1] : "";
  const val = eq ? eq[2] : raw;
  const slashVal = val.replace(/\\/g, "/");
  const isWinAbs = /^[A-Za-z]:\//.test(slashVal);

  // 1. In-repo absolute path -> relative POSIX path (only when inside a real git repo; never rewrite temp/system paths).
  if (repoRoot) {
    const anchors = [normSlash(cwd), normSlash(repoRoot)].filter(Boolean);
    for (const anchor of anchors) {
      const cmpVal = isWinAbs ? slashVal.toLowerCase() : slashVal;
      const cmpAnchor = isWinAbs ? anchor.toLowerCase() : anchor;
      if (cmpVal === cmpAnchor) {
        return { value: `${prefix}.`, tag: "abs-repo" };
      }
      if (cmpVal.startsWith(`${cmpAnchor}/`)) {
        const rel = slashVal.slice(anchor.length + 1);
        // Also rewrite Scripts/<portable>.exe -> bin/<portable> inside remapped repo paths.
        const venvFixed = rel.replace(/(^|\/)Scripts\/([A-Za-z0-9_.-]+?)(?:\.(?:exe|cmd))?$/i, (_, pre, tool) =>
          PORTABLE_EXE_BASES.has(tool.toLowerCase()) ? `${pre}bin/${tool.toLowerCase()}` : `${pre}Scripts/${tool}`,
        );
        return { value: `${prefix}${venvFixed}`, tag: "abs-repo" };
      }
    }
  }

  // 2. Windows home env vars (`$env:USERPROFILE\...` or `%USERPROFILE%\...`) or host homeDir outside repo -> `$HOME/...`.
  const homeEnv = /^(?:\$env:USERPROFILE|%USERPROFILE%)[\\/](.+)$/i.exec(val);
  if (homeEnv) {
    return { value: `${prefix}$HOME/${homeEnv[1].replace(/\\/g, "/")}`, tag: "home-path" };
  }
  if (homeDir) {
    const h = normSlash(homeDir);
    const cmpVal = isWinAbs ? slashVal.toLowerCase() : slashVal;
    const cmpH = isWinAbs ? h.toLowerCase() : h;
    if (h && cmpVal.startsWith(`${cmpH}/`)) {
      const tail = slashVal.slice(h.length + 1);
      // Only remap dotdirs/dotfiles under home (e.g. ~/.cargo, ~/.compute-fleet, ~/.mmt), never Windows AppData/Temp scratch paths.
      if (tail.startsWith(".")) {
        return { value: `${prefix}$HOME/${tail}`, tag: "home-path" };
      }
    }
  }

  // 3. Relative Windows venv Scripts/<portable>.exe -> bin/<portable>.
  const venvRel = /^((?:[^\\/]+[\\/])*)(?:Scripts)[\\/]([A-Za-z0-9_.-]+?)(?:\.(?:exe|cmd))?$/i.exec(val);
  if (venvRel && PORTABLE_EXE_BASES.has(venvRel[2].toLowerCase())) {
    const dirPart = venvRel[1].replace(/\\/g, "/");
    return { value: `${prefix}${dirPart}bin/${venvRel[2].toLowerCase()}`, tag: "venv-bin" };
  }

  // 4. Plain repo-relative backslash path -> forward slashes.
  const pm = REL_WIN_PATH.exec(raw);
  if (pm) {
    return { value: `${pm[1]}${pm[2].replace(/\\/g, "/")}`, tag: "rel-slash" };
  }
  return null;
}

/**
 * Deterministic Windows/macOS -> POSIX normalizer for Linux remote execution (<1 ms, idempotent, zero LLM).
 * Remaps host paths (in-repo absolute paths, home paths, venv Scripts->bin, backslashes), portable `.exe`/`.cmd`,
 * PowerShell `$env:` prefixes, Windows `NUL`/`$null` redirects, and harmful trailing truncation wrappers.
 * Set `stripPosixTailHead: false` when preprocessing in `hook.ts` so outer `| tail`/`| head` stays outside `compute --`.
 */
export function normalizeForLinux(cmd, { stripPosixTailHead = true, cwd = null, repoRoot = null, homeDir = null } = {}) {
  let cur = String(cmd ?? "").trim();
  if (!cur) return { cmd: cur, changes: [] };
  const changes = [];

  // 1. PowerShell leading `$env:NAME="val";` -> POSIX `NAME=val `
  const env = translatePsEnvPrefix(cur);
  if (env.changed) {
    cur = env.cmd;
    changes.push("ps-env");
  }

  // 2. Windows null redirects (`2>NUL`, `> NUL`, `2>$null`, `> $null`) -> `/dev/null`
  const nulFixed = cur.replace(/(^|\s)(2?>)\s*(?:NUL|\$null)(?=$|[\s;|&])/gi, "$1$2/dev/null");
  if (nulFixed !== cur) {
    cur = nulFixed;
    changes.push("null-dev");
  }

  // 3. Strip trailing harmful truncation/tee wrappers (`| Select-Object -Last N`, `| Tee-Object`, `| tail`, `| head`).
  const wrap = stripTrailingWrappers(cur, { stripPosixTailHead });
  if (wrap.stripped.length) {
    cur = wrap.cmd;
    changes.push(`strip-pipe:${wrap.stripped.join("|")}`);
  }

  // 4. Single token pass: remap portable `.exe`/`.cmd` and venv paths in command positions, plus in-repo/home/relative paths.
  const tokens = scanTokens(cur);
  const edits = [];
  let expectingCmd = true;
  let currentCmd = "";
  let skipNextPath = false;

  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.raw === "&&" || t.raw === "||" || t.raw === ";" || t.raw === "|") {
      expectingCmd = true;
      currentCmd = "";
      skipNextPath = false;
      continue;
    }
    if (expectingCmd) {
      if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(t.unquoted)) continue;
      if (t.unquoted === "env") continue;
      const remappedCmd = remapPathToken(t.unquoted, { cwd, repoRoot, homeDir });
      if (remappedCmd) {
        const nextVal = stripPortableExe(remappedCmd.value);
        edits.push({ start: t.start, end: t.end, text: t.quote ? `${t.quote}${nextVal}${t.quote}` : nextVal, tag: remappedCmd.tag });
        currentCmd = nextVal.split(/[\\/]/).pop()?.toLowerCase() ?? "";
        expectingCmd = false;
        continue;
      }
      const stripped = stripPortableExe(t.unquoted);
      if (stripped !== t.unquoted) {
        edits.push({ start: t.start, end: t.end, text: t.quote ? `${t.quote}${stripped}${t.quote}` : stripped, tag: `exe:${t.unquoted}->${stripped}` });
      }
      currentCmd = stripped.split(/[\\/]/).pop()?.toLowerCase() ?? "";
      expectingCmd = false;
      continue;
    }
    if (skipNextPath) {
      skipNextPath = false;
      continue;
    }
    if (REGEX_OR_CODE_FLAGS.has(t.unquoted)) {
      skipNextPath = true;
      continue;
    }
    if (REGEX_COMMANDS.has(currentCmd)) continue;
    // Never rewrite inside single quotes or double quotes containing escapes/expansions; only clean paths.
    if (t.quote === "'" || (t.quote === '"' && /[`]|\\["$`\\]/.test(t.unquoted))) continue;
    const remapped = remapPathToken(t.unquoted, { cwd, repoRoot, homeDir });
    if (remapped) {
      // Double-quote $HOME expansions if the token was unquoted and contains spaces, otherwise preserve quote style.
      const needsDq = !t.quote && /\s/.test(remapped.value);
      const text = t.quote ? `${t.quote}${remapped.value}${t.quote}` : needsDq ? `"${remapped.value}"` : remapped.value;
      edits.push({ start: t.start, end: t.end, text, tag: remapped.tag });
    }
  }

  if (edits.length) {
    let out = "";
    let pos = 0;
    for (const e of edits) {
      out += cur.slice(pos, e.start) + e.text;
      pos = e.end;
      if (!changes.includes(e.tag)) changes.push(e.tag);
    }
    cur = out + cur.slice(pos);
  }

  return { cmd: cur, changes };
}
