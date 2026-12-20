use std::collections::{HashSet, VecDeque};
use std::env;
use std::fs::{self, File, OpenOptions};
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::process;
use std::time::{SystemTime, UNIX_EPOCH};

pub const SUMMARY_LIMIT: usize = 2048;
pub const LINE_LIMIT: usize = 8192;

/// Strip ANSI CSI/OSC escape sequences and control characters from a raw output line.
pub fn clean_line(raw: &[u8]) -> String {
    let decoded = String::from_utf8_lossy(raw);
    let mut text = String::with_capacity(decoded.len());
    let mut chars = decoded.chars().peekable();
    while let Some(ch) = chars.next() {
        match ch {
            '\x1b' => match chars.peek() {
                Some('[') => {
                    chars.next();
                    for code in chars.by_ref() {
                        if ('@'..='~').contains(&code) {
                            break;
                        }
                    }
                }
                Some(']') => {
                    chars.next();
                    while let Some(code) = chars.next() {
                        if code == '\x07' || (code == '\x1b' && chars.next_if_eq(&'\\').is_some()) {
                            break;
                        }
                    }
                }
                _ => {}
            },
            '\t' => text.push(' '),
            ch if !ch.is_control() => text.push(ch),
            _ => {}
        }
    }
    text.trim().to_owned()
}

/// Detect compiler, test-runner, and runtime failure diagnostics (absorbed from exec-sift).
pub fn is_diagnostic(line: &str) -> bool {
    let lower = line.to_ascii_lowercase();
    line.starts_with("FAIL ")
        || line == "FAIL"
        || line.starts_with("× ")
        || line.starts_with("✗ ")
        || lower.starts_with("error[")
        || lower.starts_with("error:")
        || lower.starts_with("fatal:")
        || lower.starts_with("failed:")
        || lower.starts_with("error ts")
        || lower.starts_with("error ")
        || lower.contains(": error ")
        || lower.contains(": error:")
        || lower.contains(" error ts")
        || lower.contains("fatal error")
        || lower.contains("panicked at")
        || lower.starts_with("traceback (most recent call last)")
        || lower.starts_with("exception:")
        || lower.starts_with("npm err!")
}

/// Streaming incremental output sieve: ingests raw stdout/stderr chunks while optionally teeing to a raw log file.
pub struct Sieve {
    pub max_errors: usize,
    pub tail_limit: usize,
    pub total_bytes: u64,
    pub total_lines: u64,
    pub matches: u64,
    pub unique: HashSet<String>,
    pub errors: Vec<String>,
    pub tail: VecDeque<String>,
    tail_bytes: usize,
    error_bytes: usize,
    partial: Vec<u8>,
    log_path: Option<PathBuf>,
    log_file: Option<File>,
}

impl Sieve {
    pub fn new(max_errors: usize, tail_limit: usize, log_path: Option<PathBuf>, create_default_log: bool) -> io::Result<Self> {
        let (path, file) = if let Some(p) = log_path {
            if let Some(parent) = p.parent() {
                if !parent.as_os_str().is_empty() {
                    let _ = fs::create_dir_all(parent);
                }
            }
            let f = File::create(&p)?;
            (Some(p), Some(f))
        } else if create_default_log {
            let (p, f) = create_temp_log()?;
            (Some(p), Some(f))
        } else {
            (None, None)
        };

        Ok(Self {
            max_errors,
            tail_limit,
            total_bytes: 0,
            total_lines: 0,
            matches: 0,
            unique: HashSet::new(),
            errors: Vec::new(),
            tail: VecDeque::new(),
            tail_bytes: 0,
            error_bytes: 0,
            partial: Vec::new(),
            log_path: path,
            log_file: file,
        })
    }

    pub fn log_path(&self) -> Option<&Path> {
        self.log_path.as_deref()
    }

    pub fn push_chunk(&mut self, chunk: &[u8]) {
        self.total_bytes += chunk.len() as u64;
        if let Some(ref mut f) = self.log_file {
            let _ = f.write_all(chunk);
        }
        for part in chunk.split_inclusive(|b| matches!(b, b'\n' | b'\r')) {
            let end = part.last().is_some_and(|b| matches!(b, b'\n' | b'\r'));
            let content = &part[..part.len() - usize::from(end)];
            let remaining = LINE_LIMIT.saturating_sub(self.partial.len());
            self.partial.extend_from_slice(&content[..remaining.min(content.len())]);
            if end {
                let line = std::mem::take(&mut self.partial);
                self.observe_line(&line);
            }
        }
    }

    pub fn finish(&mut self) {
        if !self.partial.is_empty() {
            let line = std::mem::take(&mut self.partial);
            self.observe_line(&line);
        }
        if let Some(ref mut f) = self.log_file {
            let _ = f.flush();
        }
    }

    pub fn observe_line(&mut self, line: &[u8]) {
        let text = clean_line(line);
        if text.is_empty() {
            return;
        }
        self.total_lines += 1;
        if is_diagnostic(&text) {
            self.matches += 1;
            if self.unique.insert(text.clone())
                && self.errors.len() < self.max_errors
                && self.error_bytes < SUMMARY_LIMIT
            {
                self.error_bytes += text.len() + 1;
                self.errors.push(text);
            }
            self.tail.clear();
            self.tail_bytes = 0;
        } else if self.matches == 0 && self.tail_limit > 0 {
            let width = text.len() + 1;
            while !self.tail.is_empty()
                && (self.tail.len() >= self.tail_limit || self.tail_bytes + width > SUMMARY_LIMIT)
            {
                if let Some(oldest) = self.tail.pop_front() {
                    self.tail_bytes -= oldest.len() + 1;
                }
            }
            self.tail_bytes += width;
            self.tail.push_back(text);
        }
    }

    pub fn render_summary(&self, status: i32, elapsed_ms: u128) -> String {
        let mut footer = String::new();
        if let Some(path) = &self.log_path {
            let clean_path = path
                .to_string_lossy()
                .replace('\n', "\\n")
                .replace('\r', "\\r");
            append_line(&mut footer, &format!("log {clean_path}"), SUMMARY_LIMIT - 256);
        }
        let limit = SUMMARY_LIMIT.saturating_sub(footer.len());

        let mut out = format!(
            "exit {status} | {elapsed_ms} ms | {} B ({} lines) | {} error/failure matches ({} unique)\n",
            self.total_bytes,
            self.total_lines,
            self.matches,
            self.unique.len(),
        );
        if self.matches > 0 {
            for error in &self.errors {
                append_line(&mut out, error, limit);
            }
        } else if status != 0 && !self.tail.is_empty() {
            let available = limit.saturating_sub(out.len() + "last output:\n".len());
            let mut bytes = 0;
            let mut start = self.tail.len();
            for line in self.tail.iter().rev() {
                if start < self.tail.len() && bytes + line.len() + 1 > available {
                    break;
                }
                bytes += line.len() + 1;
                start -= 1;
            }
            append_line(&mut out, "last output:", limit);
            for line in self.tail.iter().skip(start) {
                append_line(&mut out, line, limit);
            }
        }
        out.push_str(&footer);
        out
    }
}

fn create_temp_log() -> io::Result<(PathBuf, File)> {
    let dir = env::temp_dir().join("compute-supervise");
    fs::create_dir_all(&dir)?;
    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    let path = dir.join(format!("{stamp}-{}.log", process::id()));
    let file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&path)?;
    Ok((path, file))
}

fn floor_char_boundary_compat(s: &str, mut idx: usize) -> usize {
    if idx >= s.len() {
        return s.len();
    }
    while idx > 0 && !s.is_char_boundary(idx) {
        idx -= 1;
    }
    idx
}

fn append_line(summary: &mut String, line: &str, limit: usize) {
    let room = limit.saturating_sub(summary.len());
    if room < 2 {
        return;
    }
    if line.len() < room {
        summary.push_str(line);
    } else if room >= 5 {
        let end = floor_char_boundary_compat(line, room - 4);
        summary.push_str(&line[..end]);
        summary.push('…');
    } else {
        return;
    }
    summary.push('\n');
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn deduplicates_diagnostics_and_strips_ansi() {
        let mut s = Sieve::new(3, 25, None, false).unwrap();
        let fixture = concat!(
            "   Compiling compute-supervise\n",
            "\x1b[31merror[E0308]: mismatched types\x1b[0m\r\n",
            "error[E0308]: mismatched types\n",
            "src/main.ts(2,3): error TS2304: Cannot find name 'x'.\n",
            " FAIL  test.rs > reports a failure\n",
            "× bad parse\n",
            "fatal: missing config\n",
            "Finished with 0 errors\n",
        );
        s.push_chunk(fixture.as_bytes());
        s.finish();
        assert_eq!(s.matches, 6);
        assert_eq!(s.unique.len(), 5);
        assert_eq!(s.errors.len(), 3);
        assert!(s.errors[0].starts_with("error[E0308]"));
        assert!(s.errors[1].contains("error TS2304"));
        assert!(s.errors[2].starts_with("FAIL"));
    }

    #[test]
    fn summary_is_utf8_safe_and_byte_bounded() {
        let mut s = Sieve::new(15, 25, None, false).unwrap();
        let huge = format!("error: {}\n", "界".repeat(10_000));
        s.push_chunk(huge.as_bytes());
        s.finish();
        let out = s.render_summary(1, 42);
        assert!(out.len() <= SUMMARY_LIMIT);
        assert!(out.contains("exit 1 | 42 ms"));
    }
}
