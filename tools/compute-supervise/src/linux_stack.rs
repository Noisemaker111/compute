#![cfg(unix)]

use std::collections::HashMap;
use std::fs;
use std::process::Command;
use std::time::{Duration, Instant};

use crate::stack::{StackReport, ThreadStack};
use crate::symbol::{
    aggregate_samples, classify_thread, demangle_symbol, shorten_source_path, RawFrame,
};

fn clk_tck() -> u64 {
    let v = unsafe { libc::sysconf(libc::_SC_CLK_TCK) };
    if v > 0 { v as u64 } else { 100 }
}

pub fn parse_proc_stat_ticks(stat: &str) -> Option<(char, u64)> {
    let close = stat.rfind(')')?;
    let rest: Vec<&str> = stat[close + 2..].split_whitespace().collect();
    if rest.len() < 14 {
        return None;
    }
    let state = rest[0].chars().next().unwrap_or('?');
    let utime: u64 = rest[11].parse().ok()?;
    let stime: u64 = rest[12].parse().ok()?;
    Some((state, utime + stime))
}

fn try_gdb_backtrace(pid: u32, max_frames: usize) -> Option<HashMap<u32, Vec<RawFrame>>> {
    let out = Command::new("gdb")
        .args([
            "-batch",
            "-n",
            "-ex",
            "set pagination off",
            "-ex",
            &format!("thread apply all bt {}", max_frames),
            "-p",
            &pid.to_string(),
        ])
        .output()
        .ok()?;
    if !out.status.success() {
        return None;
    }
    let txt = String::from_utf8_lossy(&out.stdout);
    let mut map: HashMap<u32, Vec<RawFrame>> = HashMap::new();
    let mut cur_tid: Option<u32> = None;

    for line in txt.lines() {
        let l = line.trim();
        if l.starts_with("Thread ") {
            if let Some(idx) = l.find("LWP ") {
                let digits: String = l[idx + 4..]
                    .chars()
                    .take_while(|c| c.is_ascii_digit())
                    .collect();
                cur_tid = digits.parse().ok();
            }
        } else if l.starts_with('#') {
            if let Some(tid) = cur_tid {
                let mut sym = l.to_string();
                let mut file = None;
                let mut line_no = None;
                if let Some(at_idx) = l.rfind(" at ") {
                    let loc = &l[at_idx + 4..];
                    if let Some((f, ln)) = loc.rsplit_once(':') {
                        file = Some(shorten_source_path(f));
                        line_no = ln.parse().ok();
                    } else {
                        file = Some(shorten_source_path(loc));
                    }
                    sym = l[..at_idx].to_string();
                }
                if let Some(in_idx) = sym.find(" in ") {
                    sym = sym[in_idx + 4..].trim().to_string();
                } else if let Some(sp) = sym.find(' ') {
                    sym = sym[sp..].trim().to_string();
                }
                if let Some(paren) = sym.find(" (") {
                    sym.truncate(paren);
                }
                map.entry(tid).or_default().push(RawFrame {
                    addr: 0,
                    module: "elf".into(),
                    symbol: demangle_symbol(&sym),
                    file,
                    line: line_no,
                });
            }
        }
    }
    if map.is_empty() { None } else { Some(map) }
}

pub fn sample_process_stacks(
    pid: u32,
    samples: usize,
    interval: Duration,
    max_frames: usize,
) -> Result<StackReport, String> {
    let task_dir = format!("/proc/{pid}/task");
    let entries = fs::read_dir(&task_dir)
        .map_err(|e| format!("cannot read {task_dir}: {e}"))?;
    let mut tids: Vec<u32> = entries
        .filter_map(|e| e.ok()?.file_name().to_string_lossy().parse::<u32>().ok())
        .collect();
    tids.sort();
    let total_threads = tids.len();

    let exe = fs::read_link(format!("/proc/{pid}/exe"))
        .ok()
        .and_then(|p| p.file_name().map(|f| f.to_string_lossy().into_owned()));

    let t0 = Instant::now();
    let hz = clk_tck() as f64;
    let mut start_ticks: HashMap<u32, u64> = HashMap::new();
    for &tid in &tids {
        if let Ok(st) = fs::read_to_string(format!("/proc/{pid}/task/{tid}/stat")) {
            if let Some((_, t)) = parse_proc_stat_ticks(&st) {
                start_ticks.insert(tid, t);
            }
        }
    }

    let mut per_tid_samples: HashMap<u32, Vec<Vec<RawFrame>>> = HashMap::new();
    let mut gdb_worked = false;
    let n_samples = samples.clamp(1, 3);
    for s in 0..n_samples {
        if let Some(bt_map) = try_gdb_backtrace(pid, max_frames) {
            gdb_worked = true;
            for (tid, frames) in bt_map {
                per_tid_samples.entry(tid).or_default().push(frames);
            }
        }
        if s + 1 < n_samples && !interval.is_zero() {
            std::thread::sleep(interval);
        }
    }

    if t0.elapsed() < Duration::from_millis(80) {
        // Minimum CPU-delta sampling window so /proc/task/*/stat jiffies reflect spinning vs idle threads.
        std::thread::sleep(Duration::from_millis(80)); // watch-run: ok
    }
    let elapsed_secs = t0.elapsed().as_secs_f64().max(0.01);
    let window_ms = t0.elapsed().as_millis() as u64;

    let mut threads = Vec::new();
    for &tid in &tids {
        let name = fs::read_to_string(format!("/proc/{pid}/task/{tid}/comm"))
            .ok()
            .map(|s| s.trim().to_string());
        let wchan = fs::read_to_string(format!("/proc/{pid}/task/{tid}/wchan"))
            .ok()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty() && s != "0");
        let cpu_pct = fs::read_to_string(format!("/proc/{pid}/task/{tid}/stat"))
            .ok()
            .and_then(|st| parse_proc_stat_ticks(&st))
            .and_then(|(_, after)| {
                start_ticks
                    .get(&tid)
                    .map(|&before| ((after.saturating_sub(before) as f64 / hz) / elapsed_secs) * 100.0)
            })
            .unwrap_or(0.0);

        let sample_list = per_tid_samples.remove(&tid).unwrap_or_default();
        let (frames, hot_user_frame, frame_wait) = if !sample_list.is_empty() {
            aggregate_samples(&sample_list, max_frames)
        } else {
            (Vec::new(), None, None)
        };
        let wait_reason = frame_wait.or(wchan);
        let activity = classify_thread(cpu_pct, wait_reason.as_deref());
        threads.push(ThreadStack {
            tid,
            name,
            cpu_pct: (cpu_pct * 10.0).round() / 10.0,
            activity,
            wait_reason,
            samples_taken: sample_list.len(),
            hot_user_frame,
            frames,
        });
    }

    threads.sort_by(|a, b| {
        b.cpu_pct
            .partial_cmp(&a.cpu_pct)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then_with(|| b.hot_user_frame.is_some().cmp(&a.hot_user_frame.is_some()))
            .then_with(|| a.tid.cmp(&b.tid))
    });

    let hint = if !gdb_worked {
        Some("ptrace/gdb unavailable; showing live /proc thread CPU% + kernel wchan".into())
    } else {
        None
    };

    Ok(StackReport {
        pid,
        exe,
        samples: n_samples,
        sample_window_ms: window_ms,
        total_threads,
        pdb_loaded: None,
        hint,
        threads,
    })
}
