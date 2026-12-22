// command-family: what command an agent ran, with its wrappers stripped (core) and its family/signature (family, signature), shared by wait-audit and the compute ledger.
// Pure string functions with no runtime imports, so Bun and Node (type stripping) both load it. Vendored from the canonical copy tools/command-family.ts (wait-audit uses it there); re-copy to update, do not fork.

// Codex wraps every command in `pwsh -Command '…'`; the command itself is what matters.
export const unwrap = (s: string) => {
  const m = /^(?:"[^"]*pwsh(?:\.exe)?"|\S*pwsh(?:\.exe)?)\s+(?:-NoProfile\s+)?-Command\s+([\s\S]*)$/i.exec(s);
  return m ? m[1].replace(/^['"]|['"]$/g, "") : s;
};
/** The command with its leading cd/export/Set-Location/timeout wrappers removed. */
export function core(input: string) {
  let s = unwrap(input.trim());
  for (let i = 0; i < 6; i++) {
    // cd/export/Set-Location/$env:X=… up to their separator; VAR=value (quoted or $(…)) with or without one, so an inline
    // `MSYS_NO_PATHCONV=1 node -e '…; …'` loses only the assignment.
    const m =
      /^(?:(?:cd|Set-Location|pushd|export|set)\b|\$env:\w+\s*=)[^\n;&|]*?(&&|;|\n)\s*/i.exec(s) ??
      /^[A-Za-z_]\w*=(?:"[^"]*"|'[^']*'|\$\([^)]*\)|[^\s;&|]*)\s*(?:&&|;|\n)?\s*(?=\S)/.exec(s);
    if (!m) break;
    s = s.slice(m[0].length);
  }
  return s.replace(/^(timeout\s+\d+\s+|time\s+|env\s+(\w+=\S+\s+)*)/, "");
}
/** A command family: program plus its first two non-flag arguments (three when the second word is a script dispatcher
 *  like `bun tools/openark.ts mod new`, so `mod new` / `mod ui` never share history with `mod check`), digits folded,
 *  ssh host plus the first remote word, and <inline>/<stdin-script> for interpreter one-liners. */
export function family(input: string) {
  const full = core(input);
  const tokens = (s: string): string[] => [...(s.match(/"[^"]*"|'[^']*'|\S+/g) ?? [])];
  const base = (t: string) => t.replace(/^["'&]+|["']$/g, "").split(/[\\/]/).pop()!.replace(/\.exe$|\.cmd$/i, "");
  let toks = tokens(full.split(/\s*(?:\|\||&&|\||;|\n)\s*/)[0]);
  if (!toks.length) return "";
  // A PowerShell here-string piped to an interpreter (@' … '@ | python -) is a stdin script like python - <<EOF.
  if (/^@['"]/.test(toks[0])) return "powershell <stdin-script>";
  const prog = base(toks[0]);
  // Shell syntax fragments (`)`, `done)`, `{`, `builtin`) are not commands and must never pollute history.
  if (!prog || /^[(){}[\]]|^done\)?$|^builtin$/i.test(prog)) return "";
  // ssh's remote command is quoted and may hold && or ;, so it is read whole.
  if (prog === "ssh") toks = tokens(full);
  const out = [prog];
  let limit = 3;
  for (let i = 1; i < toks.length && out.length < limit; i++) {
    const t = toks[i];
    if (/^(-c|-e|--eval|-p)$/.test(t) && /python|node|bun|deno/.test(prog)) {
      out.push("<inline>");
      break;
    }
    if (t === "-" || t.startsWith("<<")) {
      out.push("<stdin-script>");
      break;
    }
    if (t === "-m" && toks[i + 1]) {
      out.push("-m " + base(toks[++i]));
      continue;
    }
    if (t.startsWith("-")) {
      // ssh's own flags that take a value (-o ConnectTimeout=30, -i key, -p 22) are not the host.
      if (prog === "ssh" && /^-[oipFJLRDlbcEmOSWw]$/.test(t)) i++;
      continue;
    }
    if (prog === "ssh") {
      out.push(base(t));
      const rest = toks.slice(i + 1).join(" ").replace(/^['"]/, "").replace(/\b[A-Za-z_]\w*=/g, " ");
      const w = (rest.match(/[\w./-]+/g) ?? []).filter((x) => !/^(cd|sudo|timeout|nohup|setsid|\d+[smh]?)$/.test(x) && !x.startsWith("/srv"));
      if (w[0]) out.push(base(w[0]));
      break;
    }
    const piece = base(t).replace(/\d+/g, "#").slice(0, 40);
    // A runner executing a repo script with a subcommand verb (`bun tools/openark.ts mod new`) gets one more token so
    // distinct verbs keep separate histories, while path arguments (`node scan.mjs . summary`) stay grouped together.
    if (
      out.length === 2 &&
      /^(?:bun|node|deno|tsx|python3?|py)$/i.test(out[0]) &&
      /\.(?:[cm]?[jt]s|py)$/i.test(out[1]) &&
      /^[a-z][a-z0-9:_-]*$/i.test(piece)
    ) {
      limit = 4;
    }
    out.push(piece);
  }
  return out.join(" ");
}

/** The ledger's history key: the family plus the build profile, which changes the cost (`cargo build --release`, `--profile fast`). */
export function signature(input: string) {
  const fam = family(input);
  const prof = /(?:^|\s)(--release|--profile[ =]\S+|-c(?:onfiguration)?\s+release)\b/i.exec(core(input).split(/\s*(?:\|\||&&|\||;|\n)\s*/)[0])?.[1];
  return prof ? `${fam} ${prof.replace(/\s+/, " ").replace(/^--profile[ =]/, "--profile=")}` : fam;
}
