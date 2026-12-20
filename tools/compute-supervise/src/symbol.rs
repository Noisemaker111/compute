use std::collections::{HashMap, HashSet};

use crate::stack::{FrameInfo, ThreadActivity};

/// Demangle Rust v0 / legacy symbols cleanly, stripping the trailing `::h0123456789abcdef` hash.
pub fn demangle_symbol(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return "<unknown>".to_string();
    }
    format!("{:#}", rustc_demangle::demangle(trimmed))
}

/// Shorten noisy absolute Windows/Linux source paths to repo-relative or crate-relative paths.
pub fn shorten_source_path(path: &str) -> String {
    let norm = path.replace('\\', "/");
    for marker in [
        "/crates/",
        "/tools/",
        "/src/",
        "/examples/",
        "/tests/",
        "/helpers/",
        "/rustc/",
        "/.cargo/registry/src/",
    ] {
        if let Some(idx) = norm.find(marker) {
            if marker == "/.cargo/registry/src/" {
                let after = &norm[idx + marker.len()..];
                if let Some(slash) = after.find('/') {
                    return format!("<crate>/{}", &after[slash + 1..]);
                }
            }
            if marker == "/rustc/" {
                let after = &norm[idx + marker.len()..];
                if let Some(slash) = after.find('/') {
                    return format!("<std>/{}", &after[slash + 1..]);
                }
            }
            return norm[idx + 1..].to_string();
        }
    }
    let parts: Vec<&str> = norm.split('/').filter(|s| !s.is_empty()).collect();
    if parts.len() > 3 {
        parts[parts.len() - 3..].join("/")
    } else {
        norm
    }
}

/// Distinguish project/user code frames from OS kernel/CRT/std frames.
pub fn is_user_frame(module: &str, symbol: &str, file: Option<&str>) -> bool {
    let m = module.to_ascii_lowercase();
    for sys_mod in [
        "ntdll",
        "kernel32",
        "kernelbase",
        "ucrtbase",
        "vcruntime",
        "msvcrt",
        "win32u",
        "user32",
        "ws2_32",
        "libc.so",
        "libpthread",
        "ld-linux",
        "vdso",
    ] {
        if m.contains(sys_mod) {
            return false;
        }
    }
    if let Some(f) = file {
        if f.starts_with("<std>/") || f.contains("/rustc/") || f.contains("\\rustc\\") {
            return false;
        }
    }
    for rt_prefix in [
        "std::sys::",
        "std::rt::",
        "std::thread::",
        "std::sync::",
        "core::ops::function::",
        "__scrt_",
        "BaseThreadInitThunk",
        "RtlUserThreadStart",
        "invoke_main",
        "mainCRTStartup",
    ] {
        if symbol.starts_with(rt_prefix) || symbol.contains(rt_prefix) {
            return false;
        }
    }
    true
}

/// Detect whether the top frames indicate a thread blocked in the OS kernel / mutex / I/O wait.
pub fn detect_wait_reason(frames: &[RawFrame]) -> Option<String> {
    for f in frames.iter().take(6) {
        let sl = f.symbol.to_ascii_lowercase();
        for (needle, label) in [
            ("ntwaitforsingleobject", "NtWaitForSingleObject (mutex/event)"),
            ("ntwaitformultipleobjects", "NtWaitForMultipleObjects"),
            ("ntwaitforalertbythreadid", "WaitOnAddress / Rust Mutex/Condvar"),
            ("ntwaitforkeyedevent", "KeyedEvent / SRWLock"),
            ("rtlentercriticalsection", "CriticalSection lock"),
            ("rtlacquiresrwlock", "SRWLock (Rust std::sync::Mutex)"),
            ("ntdelayexecution", "thread::sleep"),
            ("ntreadfile", "blocking ReadFile"),
            ("ntwritefile", "blocking WriteFile"),
            ("ntdeviceiocontrolfile", "blocking DeviceIoControl/socket"),
            ("futex", "futex wait (mutex/condvar)"),
            ("ep_poll", "epoll_wait"),
            ("parking_lot", "parking_lot lock wait"),
            ("std::sync::poison::mutex", "std::sync::Mutex lock"),
            ("std::sync::mutex", "std::sync::Mutex lock"),
            ("std::thread::sleep", "std::thread::sleep"),
        ] {
            if sl.contains(needle) {
                return Some(label.to_string());
            }
        }
    }
    None
}

#[derive(Debug, Clone)]
pub struct RawFrame {
    pub addr: u64,
    pub module: String,
    pub symbol: String,
    pub file: Option<String>,
    pub line: Option<u32>,
}

/// Merge N stack samples for a single thread into a representative stack annotated with per-symbol hit counts.
pub fn aggregate_samples(
    samples: &[Vec<RawFrame>],
    max_frames: usize,
) -> (Vec<FrameInfo>, Option<String>, Option<String>) {
    let total = samples.len();
    if total == 0 {
        return (Vec::new(), None, None);
    }

    let mut sym_sample_hits: HashMap<(String, String), usize> = HashMap::new();
    let mut leaf_counts: HashMap<String, usize> = HashMap::new();
    for s in samples {
        let mut seen = HashSet::new();
        if let Some(top) = s.first() {
            *leaf_counts.entry(top.symbol.clone()).or_insert(0) += 1;
        }
        for f in s {
            let key = (f.module.clone(), f.symbol.clone());
            if seen.insert(key.clone()) {
                *sym_sample_hits.entry(key).or_insert(0) += 1;
            }
        }
    }

    let rep = samples
        .iter()
        .max_by_key(|s| {
            let leaf_score = s
                .first()
                .and_then(|f| leaf_counts.get(&f.symbol).copied())
                .unwrap_or(0);
            (leaf_score, s.len())
        })
        .unwrap();

    let wait_reason = detect_wait_reason(rep);

    let mut frames = Vec::with_capacity(rep.len().min(max_frames));
    let mut hot_user: Option<String> = None;

    for raw in rep.iter().take(max_frames) {
        let hits = sym_sample_hits
            .get(&(raw.module.clone(), raw.symbol.clone()))
            .copied()
            .unwrap_or(1);
        let user = is_user_frame(&raw.module, &raw.symbol, raw.file.as_deref());
        if user && hot_user.is_none() {
            let loc = match (&raw.file, raw.line) {
                (Some(f), Some(l)) => format!(" at {f}:{l}"),
                (Some(f), None) => format!(" at {f}"),
                _ => String::new(),
            };
            hot_user = Some(format!("[{hits}/{total}] {}{}", raw.symbol, loc));
        }
        frames.push(FrameInfo {
            addr: format!("0x{:x}", raw.addr),
            module: raw.module.clone(),
            symbol: raw.symbol.clone(),
            file: raw.file.clone(),
            line: raw.line,
            is_user_code: user,
            hits,
            total_samples: total,
        });
    }

    (frames, hot_user, wait_reason)
}

pub fn classify_thread(cpu_pct: f64, wait_reason: Option<&str>) -> ThreadActivity {
    if cpu_pct >= 25.0 {
        ThreadActivity::Spinning
    } else if wait_reason.is_some() {
        ThreadActivity::Blocked
    } else if cpu_pct >= 2.0 {
        ThreadActivity::Running
    } else {
        ThreadActivity::Idle
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn demangles_rust_symbol_without_hash() {
        let s = demangle_symbol("_ZN17supervise_fixture14hot_spin_cycle17h0123456789abcdefE");
        assert_eq!(s, "supervise_fixture::hot_spin_cycle");
    }

    #[test]
    fn aggregates_hot_user_frame() {
        let f1 = RawFrame {
            addr: 0x1000,
            module: "app.exe".into(),
            symbol: "app::hot_loop".into(),
            file: Some("src/main.rs".into()),
            line: Some(42),
        };
        let (frames, hot, wait) = aggregate_samples(&[vec![f1.clone()], vec![f1]], 10);
        assert_eq!(frames.len(), 1);
        assert_eq!(frames[0].hits, 2);
        assert!(wait.is_none());
        assert_eq!(hot.unwrap(), "[2/2] app::hot_loop at src/main.rs:42");
    }
}
