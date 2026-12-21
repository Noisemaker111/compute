use std::collections::HashMap;
use std::env;
use std::path::{Path, PathBuf};

/// Result of attempting to run a shell command string directly via CreateProcess / execvp
/// without spawning pwsh, cmd.exe, or bash.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DirectPlan {
    /// Resolved executable path (or bare program name on Unix when PATH lookup is used).
    pub program: String,
    /// Arguments (excluding argv[0]).
    pub args: Vec<String>,
    /// Leading `KEY=VALUE` environment overrides parsed from the command.
    pub env_overrides: Vec<(String, String)>,
    /// True if this is a Windows `.cmd`/`.bat` shim routed directly through `cmd.exe /d /s /c`
    /// (still avoids 364ms cold pwsh and ~50ms MSYS bash).
    pub via_cmd_shim: bool,
}

/// Shell builtins and commands that MUST run in a shell rather than direct-exec.
const SHELL_BUILTINS: &[&str] = &[
    "cd", "pushd", "popd", "dirs", "export", "unset", "set", "shopt", "alias", "unalias",
    "source", ".", "eval", "exec", "exit", "return", "true", "false", "test", "[", "[[",
    "echo", "printf", "pwd", "read", "shift", "trap", "wait", "kill", "jobs", "fg", "bg",
    "umask", "ulimit", "type", "command", "builtin", "hash", "help", "history", "times",
    "let", "local", "declare", "typeset", "readonly", "for", "while", "until", "if", "case",
    "select", "function", "time", "coproc", "cls", "dir", "del", "erase", "copy", "move",
    "ren", "rename", "md", "mkdir", "rd", "rmdir", "ver", "vol", "assoc", "ftype", "mklink",
    "start", "call", "rem", "title", "color", "prompt", "path", "pause", "chcp",
];

/// PowerShell Verb-Noun cmdlet prefix check (e.g. `Get-ChildItem`, `Invoke-WebRequest`).
fn looks_like_pwsh_cmdlet(word: &str) -> bool {
    let Some((verb, noun)) = word.split_once('-') else {
        return false;
    };
    if verb.len() < 2 || noun.len() < 2 {
        return false;
    }
    let valid_verb = matches!(
        verb.to_ascii_lowercase().as_str(),
        "get" | "set" | "new" | "remove" | "invoke" | "stop" | "start" | "restart" | "add"
            | "clear" | "copy" | "move" | "rename" | "test" | "out" | "write" | "read"
            | "format" | "measure" | "where" | "foreach" | "select" | "convertfrom"
            | "convertto" | "export" | "import" | "resolve" | "enable" | "disable" | "wait"
            | "join" | "split" | "push" | "pop" | "show" | "enter" | "exit" | "find"
            | "install" | "uninstall" | "update" | "save" | "register" | "unregister"
            | "compare" | "sort" | "group" | "tee"
    );
    valid_verb && noun.chars().all(|c| c.is_ascii_alphanumeric())
}

/// Returns true if `cmd` contains unquoted shell metacharacters, variable expansions,
/// pipelines, redirections, command substitution, globs, or newlines.
pub fn has_shell_syntax(cmd: &str) -> bool {
    let mut quote: Option<char> = None;
    let bytes = cmd.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        let c = bytes[i] as char;
        if let Some(q) = quote {
            if c == q {
                quote = None;
            } else if q == '"' {
                // Double quotes in shells expand $, `, and backslash-escapes.
                if matches!(c, '$' | '`') {
                    return true;
                }
                if c == '\\' && i + 1 < bytes.len() {
                    let next = bytes[i + 1] as char;
                    if matches!(next, '"' | '\\' | '$' | '`' | '\n') {
                        i += 2;
                        continue;
                    }
                }
            }
            i += 1;
            continue;
        }
        match c {
            '\'' | '"' => quote = Some(c),
            '|' | '&' | ';' | '<' | '>' | '$' | '`' | '(' | ')' | '{' | '}' | '\n' | '\r'
            | '*' | '?' | '[' | ']' | '#' | '!' | '%' => return true,
            '~' => {
                // Leading tilde or whitespace+tilde triggers home expansion in POSIX shells.
                if i == 0 || bytes[i - 1].is_ascii_whitespace() {
                    return true;
                }
            }
            _ => {}
        }
        i += 1;
    }
    quote.is_some()
}

/// Tokenize a simple command line (already verified free of shell metacharacters).
/// Supports single quotes, double quotes (with `\"` / `\\` escapes), and whitespace separation.
/// Preserves Windows literal backslashes like `C:\Users\<name>\bar.exe`.
pub fn tokenize_simple(cmd: &str) -> Option<Vec<String>> {
    let mut tokens = Vec::new();
    let mut cur = String::new();
    let mut in_token = false;
    let mut quote: Option<char> = None;
    let chars: Vec<char> = cmd.chars().collect();
    let mut i = 0;

    while i < chars.len() {
        let c = chars[i];
        if let Some(q) = quote {
            if c == q {
                quote = None;
                in_token = true;
            } else if q == '"' && c == '\\' && i + 1 < chars.len() {
                let next = chars[i + 1];
                if next == '"' || next == '\\' {
                    cur.push(next);
                    i += 2;
                    continue;
                } else {
                    cur.push(c);
                }
            } else {
                cur.push(c);
            }
            i += 1;
            continue;
        }

        if c.is_ascii_whitespace() {
            if in_token {
                tokens.push(std::mem::take(&mut cur));
                in_token = false;
            }
            i += 1;
            continue;
        }

        if c == '\'' || c == '"' {
            quote = Some(c);
            in_token = true;
            i += 1;
            continue;
        }

        cur.push(c);
        in_token = true;
        i += 1;
    }

    if quote.is_some() {
        return None;
    }
    if in_token {
        tokens.push(cur);
    }
    Some(tokens)
}

fn parse_env_assignment(tok: &str) -> Option<(String, String)> {
    let (k, v) = tok.split_once('=')?;
    if k.is_empty() {
        return None;
    }
    let mut chars = k.chars();
    let first = chars.next()?;
    if !(first.is_ascii_alphabetic() || first == '_') {
        return None;
    }
    if !chars.all(|c| c.is_ascii_alphanumeric() || c == '_') {
        return None;
    }
    Some((k.to_string(), v.to_string()))
}

/// Resolve an executable path on the current OS using PATH (and PATHEXT on Windows).
pub fn resolve_executable(
    prog: &str,
    cwd: Option<&Path>,
    path_env: Option<&str>,
    pathext_env: Option<&str>,
) -> Option<(PathBuf, bool)> {
    let has_sep = prog.contains('/') || prog.contains('\\');

    #[cfg(windows)]
    let exts: Vec<String> = {
        let raw = pathext_env
            .map(str::to_string)
            .or_else(|| env::var("PATHEXT").ok())
            .unwrap_or_else(|| ".COM;.EXE;.BAT;.CMD".to_string());
        raw.split(';')
            .map(|s| s.trim().to_ascii_lowercase())
            .filter(|s| matches!(s.as_str(), ".exe" | ".com" | ".cmd" | ".bat"))
            .collect()
    };

    #[cfg(not(windows))]
    let _ = pathext_env;

    let check_candidate = |p: PathBuf| -> Option<(PathBuf, bool)> {
        if !p.is_file() {
            return None;
        }
        #[cfg(windows)]
        {
            let ext = p
                .extension()
                .and_then(|e| e.to_str())
                .map(|e| format!(".{}", e.to_ascii_lowercase()))
                .unwrap_or_default();
            if ext == ".exe" || ext == ".com" {
                return Some((p, false));
            }
            if ext == ".cmd" || ext == ".bat" {
                return Some((p, true));
            }
            None
        }
        #[cfg(not(windows))]
        {
            use std::os::unix::fs::PermissionsExt;
            let meta = std::fs::metadata(&p).ok()?;
            if meta.permissions().mode() & 0o111 != 0 {
                Some((p, false))
            } else {
                None
            }
        }
    };

    let try_dir = |dir: &Path, name: &str| -> Option<(PathBuf, bool)> {
        let base = dir.join(name);
        if let Some(hit) = check_candidate(base.clone()) {
            return Some(hit);
        }
        #[cfg(windows)]
        {
            if base.extension().is_none() {
                for ext in &exts {
                    let mut s = base.as_os_str().to_os_string();
                    s.push(ext);
                    if let Some(hit) = check_candidate(PathBuf::from(s)) {
                        return Some(hit);
                    }
                }
            }
        }
        None
    };

    if has_sep {
        let p = PathBuf::from(prog);
        let full = if p.is_absolute() {
            p
        } else if let Some(c) = cwd {
            c.join(p)
        } else {
            p
        };
        if let Some(hit) = check_candidate(full.clone()) {
            return Some(hit);
        }
        #[cfg(windows)]
        {
            if full.extension().is_none() {
                for ext in &exts {
                    let mut s = full.as_os_str().to_os_string();
                    s.push(ext);
                    if let Some(hit) = check_candidate(PathBuf::from(s)) {
                        return Some(hit);
                    }
                }
            }
        }
        return None;
    }

    let path_str = path_env
        .map(str::to_string)
        .or_else(|| env::var("PATH").ok())
        .unwrap_or_default();
    for dir in env::split_paths(&path_str) {
        if dir.as_os_str().is_empty() {
            continue;
        }
        if let Some(hit) = try_dir(&dir, prog) {
            return Some(hit);
        }
    }
    None
}

/// Attempt to plan a direct-exec (zero shell spawn) for a raw command string.
/// Returns `None` if the command needs a shell (pipes, redirects, vars, builtins, cmdlets, unresolved binary).
pub fn plan_direct_exec(
    cmd: &str,
    cwd: Option<&Path>,
    extra_env: &HashMap<String, String>,
) -> Option<DirectPlan> {
    let trimmed = cmd.trim();
    if trimmed.is_empty() || has_shell_syntax(trimmed) {
        return None;
    }
    let tokens = tokenize_simple(trimmed)?;
    if tokens.is_empty() {
        return None;
    }

    let mut idx = 0;
    let mut env_overrides = Vec::new();
    while idx < tokens.len() {
        if let Some((k, v)) = parse_env_assignment(&tokens[idx]) {
            env_overrides.push((k, v));
            idx += 1;
        } else {
            break;
        }
    }
    if idx >= tokens.len() {
        return None;
    }

    let prog = &tokens[idx];
    let lower = prog.to_ascii_lowercase();
    if SHELL_BUILTINS.contains(&lower.as_str()) || looks_like_pwsh_cmdlet(prog) {
        return None;
    }
    if lower.ends_with(".ps1") || lower.ends_with(".sh") {
        return None;
    }

    let path_override = env_overrides
        .iter()
        .rev()
        .find(|(k, _)| k.eq_ignore_ascii_case("PATH"))
        .map(|(_, v)| v.as_str())
        .or_else(|| {
            extra_env
                .iter()
                .find(|(k, _)| k.eq_ignore_ascii_case("PATH"))
                .map(|(_, v)| v.as_str())
        });

    let (resolved, via_cmd_shim) = resolve_executable(prog, cwd, path_override, None)?;
    let args = tokens[idx + 1..].to_vec();

    Some(DirectPlan {
        program: resolved.to_string_lossy().into_owned(),
        args,
        env_overrides,
        via_cmd_shim,
    })
}

/// Quote one Windows command-line argument according to CreateProcess / MSVC CommandLineToArgvW rules.
#[allow(dead_code)]
pub fn quote_win_arg(arg: &str) -> String {
    if !arg.is_empty() && !arg.chars().any(|c| c.is_ascii_whitespace() || c == '"') {
        return arg.to_string();
    }
    let mut out = String::with_capacity(arg.len() + 2);
    out.push('"');
    let mut bs = 0usize;
    for c in arg.chars() {
        if c == '\\' {
            bs += 1;
        } else if c == '"' {
            for _ in 0..bs * 2 + 1 {
                out.push('\\');
            }
            out.push('"');
            bs = 0;
        } else {
            for _ in 0..bs {
                out.push('\\');
            }
            out.push(c);
            bs = 0;
        }
    }
    for _ in 0..bs * 2 {
        out.push('\\');
    }
    out.push('"');
    out
}

/// Build a Windows command line string from a `DirectPlan`.
#[allow(dead_code)]
pub fn build_win_cmdline(plan: &DirectPlan) -> String {
    if plan.via_cmd_shim {
        let mut inner = Vec::with_capacity(plan.args.len() + 1);
        inner.push(quote_win_arg(&plan.program));
        for a in &plan.args {
            inner.push(quote_win_arg(a));
        }
        // cmd.exe /d /s /c "..." strips the outer quotes and runs the inner command directly.
        return format!("cmd.exe /d /s /c \"{}\"", inner.join(" "));
    }
    let mut parts = Vec::with_capacity(plan.args.len() + 1);
    parts.push(quote_win_arg(&plan.program));
    for a in &plan.args {
        parts.push(quote_win_arg(a));
    }
    parts.join(" ")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_shell_metacharacters_and_builtins() {
        assert!(has_shell_syntax("git status | head -n 5"));
        assert!(has_shell_syntax("cargo test && echo ok"));
        assert!(has_shell_syntax("echo $HOME"));
        assert!(has_shell_syntax("cargo test > out.txt"));
        assert!(has_shell_syntax("echo $(date)"));
        assert!(has_shell_syntax("ls *.rs"));
        assert!(has_shell_syntax("ls ~/foo"));
        assert!(!has_shell_syntax("cargo test --lib -- --nocapture"));
        assert!(!has_shell_syntax("git status -sb"));
        assert!(!has_shell_syntax("FOO=bar node -e 'console.log(1)'"));
        assert!(!has_shell_syntax(r#"node "C:\Program Files\app\index.js""#));
    }

    #[test]
    fn detects_pwsh_cmdlets() {
        assert!(looks_like_pwsh_cmdlet("Get-ChildItem"));
        assert!(looks_like_pwsh_cmdlet("Invoke-WebRequest"));
        assert!(!looks_like_pwsh_cmdlet("cargo-nextest"));
        assert!(!looks_like_pwsh_cmdlet("win-supervise"));
    }

    #[test]
    fn tokenizes_simple_commands_preserving_windows_paths() {
        let toks = tokenize_simple(r#"RUST_LOG=debug cargo test --manifest-path "C:\Users\me\Cargo.toml" 'my test'"#).unwrap();
        assert_eq!(
            toks,
            vec![
                "RUST_LOG=debug",
                "cargo",
                "test",
                "--manifest-path",
                r"C:\Users\me\Cargo.toml",
                "my test",
            ]
        );
    }

    #[test]
    fn quotes_windows_args_accurately() {
        assert_eq!(quote_win_arg("plain"), "plain");
        assert_eq!(quote_win_arg(r#"a "b" c"#), r#""a \"b\" c""#);
        assert_eq!(quote_win_arg(r"C:\dir with space\"), r#""C:\dir with space\\""#);
    }
}
