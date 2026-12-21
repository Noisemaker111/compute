//! Append-only JSONL logs that never grow past a size cap: past `max_bytes` the file becomes `<name>.1` (older ones shift
//! to `.2` ... `.<keep>`, the oldest is dropped) and writing starts a fresh file. Each append opens, writes and closes
//! the file under one process-wide lock, so the guard's tick writer and its work-cap thread can share a path and a
//! rotation never leaves a writer holding a renamed file. 2026-12-21: the T3 guard's telemetry reached 1.2 GB (every
//! process, every second, never rotated).

use std::fs::{self, OpenOptions};
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::sync::Mutex;

pub const DEFAULT_MAX_BYTES: u64 = 32 << 20;
pub const DEFAULT_KEEP: u32 = 3;

static LOCK: Mutex<()> = Mutex::new(());

fn rotated(path: &Path, n: u32) -> PathBuf {
    let mut s = path.as_os_str().to_owned();
    s.push(format!(".{n}"));
    PathBuf::from(s)
}

/// Appends one line (a newline is added) and rotates first if the file already holds `max_bytes` or more.
pub fn append_line(path: &Path, line: &str, max_bytes: u64, keep: u32) -> io::Result<()> {
    let _g = LOCK.lock().unwrap_or_else(|e| e.into_inner());
    if fs::metadata(path).map(|m| m.len() >= max_bytes).unwrap_or(false) {
        let keep = keep.max(1);
        let _ = fs::remove_file(rotated(path, keep));
        for n in (1..keep).rev() {
            let _ = fs::rename(rotated(path, n), rotated(path, n + 1));
        }
        fs::rename(path, rotated(path, 1))?;
    }
    let mut f = OpenOptions::new().create(true).append(true).open(path)?;
    let mut buf = Vec::with_capacity(line.len() + 1);
    buf.extend_from_slice(line.as_bytes());
    buf.push(b'\n');
    f.write_all(&buf)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rotates_past_the_cap_and_keeps_only_the_newest_files() {
        let dir = std::env::temp_dir().join(format!("rotlog-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let p = dir.join("telemetry.jsonl");
        let line = "x".repeat(99); // 100 bytes with the newline
        for _ in 0..25 {
            append_line(&p, &line, 1000, 2).unwrap();
        }
        // 25 lines at 10 per file: current holds 5, .1 and .2 hold 10 each, nothing past .2.
        assert_eq!(fs::metadata(&p).unwrap().len(), 500);
        assert_eq!(fs::metadata(rotated(&p, 1)).unwrap().len(), 1000);
        assert_eq!(fs::metadata(rotated(&p, 2)).unwrap().len(), 1000);
        assert!(!rotated(&p, 3).exists());
        for _ in 0..30 {
            append_line(&p, &line, 1000, 2).unwrap();
        }
        let total: u64 = [p.clone(), rotated(&p, 1), rotated(&p, 2)].iter().map(|f| fs::metadata(f).unwrap().len()).sum();
        assert!(total <= 3000, "{total}");
        assert!(!rotated(&p, 3).exists());
        let _ = fs::remove_dir_all(&dir);
    }
}
