use serde::Serialize;
use std::time::Duration;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ThreadActivity {
    Spinning,
    Blocked,
    Idle,
    Running,
}

impl ThreadActivity {
    pub fn label(self) -> &'static str {
        match self {
            ThreadActivity::Spinning => "SPINNING",
            ThreadActivity::Blocked => "BLOCKED",
            ThreadActivity::Idle => "IDLE",
            ThreadActivity::Running => "RUNNING",
        }
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct FrameInfo {
    pub addr: String,
    pub module: String,
    pub symbol: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub file: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub line: Option<u32>,
    pub is_user_code: bool,
    pub hits: usize,
    pub total_samples: usize,
}

#[derive(Debug, Clone, Serialize)]
pub struct ThreadStack {
    pub tid: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    pub cpu_pct: f64,
    pub activity: ThreadActivity,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub wait_reason: Option<String>,
    pub samples_taken: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub hot_user_frame: Option<String>,
    pub frames: Vec<FrameInfo>,
}

#[derive(Debug, Clone, Serialize)]
pub struct StackReport {
    pub pid: u32,
    pub exe: Option<String>,
    pub samples: usize,
    pub sample_window_ms: u64,
    pub total_threads: usize,
    pub pdb_loaded: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub hint: Option<String>,
    pub threads: Vec<ThreadStack>,
}

pub fn is_wrapper_shell(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    matches!(
        lower.as_str(),
        "bash" | "bash.exe" | "sh" | "sh.exe" | "dash" | "cmd" | "cmd.exe" | "conhost.exe"
            | "pwsh" | "pwsh.exe" | "powershell.exe" | "systemd-run"
    )
}

pub fn format_stack_human(report: &StackReport, max_threads: usize) -> String {
    let mut out = String::new();
    let exe = report.exe.as_deref().unwrap_or("<unknown>");
    out.push_str(&format!(
        "[compute-supervise] stack pid={} exe={} threads={} samples={} ({}ms)\n",
        report.pid, exe, report.total_threads, report.samples, report.sample_window_ms
    ));
    if let Some(hint) = &report.hint {
        out.push_str(&format!("  hint: {hint}\n"));
    }
    let mut shown = 0usize;
    let mut hidden_idle = 0usize;
    for t in &report.threads {
        let is_os_pool_idle = t.activity == ThreadActivity::Idle
            && t.cpu_pct < 0.1
            && t.hot_user_frame.is_none()
            && t.frames
                .first()
                .map(|f| {
                    f.symbol.contains("NtWaitForWorkViaWorkerFactory")
                        || f.symbol.contains("TpCallbackMayRunLong")
                })
                .unwrap_or(false);
        if is_os_pool_idle && shown > 0 {
            hidden_idle += 1;
            continue;
        }
        if shown >= max_threads {
            break;
        }
        shown += 1;
        let name = t
            .name
            .as_deref()
            .map(|n| format!(" ({n})"))
            .unwrap_or_default();
        let w = t
            .wait_reason
            .as_deref()
            .map(|r| format!(" wait={r}"))
            .unwrap_or_default();
        out.push_str(&format!(
            "  thread #{} tid={}{} {:8} cpu={:5.1}%{}\n",
            shown,
            t.tid,
            name,
            t.activity.label(),
            t.cpu_pct,
            w
        ));
        if let Some(hot) = &t.hot_user_frame {
            out.push_str(&format!("    >> HOT USER FRAME: {hot}\n"));
        }
        for (fi, f) in t.frames.iter().enumerate() {
            let loc = match (&f.file, f.line) {
                (Some(file), Some(line)) => format!("  {file}:{line}"),
                (Some(file), None) => format!("  {file}"),
                _ => String::new(),
            };
            let hit_tag = if f.total_samples > 1 {
                format!("[{}/{}] ", f.hits, f.total_samples)
            } else {
                String::new()
            };
            out.push_str(&format!(
                "    #{:<2} {}{} ({}){}\n",
                fi, hit_tag, f.symbol, f.module, loc
            ));
        }
    }
    if hidden_idle > 0 {
        out.push_str(&format!("  (+{hidden_idle} idle OS worker thread(s) omitted)\n"));
    }
    out
}

pub fn sample_process_stacks(
    pid: u32,
    samples: usize,
    interval: Duration,
    max_frames: usize,
) -> Result<StackReport, String> {
    #[cfg(windows)]
    {
        crate::win_stack::sample_process_stacks(pid, samples, interval, max_frames)
    }
    #[cfg(unix)]
    {
        crate::linux_stack::sample_process_stacks(pid, samples, interval, max_frames)
    }
}
