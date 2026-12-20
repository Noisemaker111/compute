#![cfg(unix)]

use std::collections::HashMap;
use std::fs;
use std::io::{self, Read, Write};
use std::os::unix::process::{CommandExt, ExitStatusExt};
use std::path::Path;
use std::process::{Command, ExitStatus, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use regex::Regex;

use crate::direct::plan_direct_exec;
use crate::linux_stack::parse_proc_stat_ticks;
use crate::sieve::Sieve;
use crate::stack::{format_stack_human, is_wrapper_shell, sample_process_stacks, StackReport};

pub struct StandaloneOptions {
    pub command: Vec<String>,
    pub cwd: String,
    pub force_shell: bool,
    pub stat_ms: u64,
    pub stall_s: f64,
    pub spin_s: f64,
    pub spin_cpu_pct: f64,
    pub timeout_s: f64,
    pub until_log: Option<Regex>,
    pub fail_on: Option<Regex>,
    pub sift: bool,
    pub sift_threshold: Option<u64>,
    pub max_errors: usize,
    pub tail: usize,
    pub log_path: Option<std::path::PathBuf>,
    pub json_report: bool,
}

fn clk_tck() -> u64 {
    let v = unsafe { libc::sysconf(libc::_SC_CLK_TCK) };
    if v > 0 { v as u64 } else { 100 }
}

fn pgroup_pids(pgid: i32) -> Vec<u32> {
    let mut out = Vec::new();
    let Ok(entries) = fs::read_dir("/proc") else {
        return out;
    };
    for ent in entries.flatten() {
        let name = ent.file_name();
        let Some(pid) = name.to_str().and_then(|s| s.parse::<u32>().ok()) else {
            continue;
        };
        if let Ok(stat) = fs::read_to_string(format!("/proc/{pid}/stat")) {
            if let Some(close) = stat.rfind(')') {
                let parts: Vec<&str> = stat[close + 2..].split_whitespace().collect();
                if let Some(pgrp) = parts.get(2).and_then(|s| s.parse::<i32>().ok()) {
                    if pgrp == pgid {
                        out.push(pid);
                    }
                }
            }
        }
    }
    out
}

fn sample_pgroup_metrics(pgid: i32) -> (u64, u64, usize) {
    let pids = pgroup_pids(pgid);
    let hz = clk_tck();
    let mut cpu_ms = 0u64;
    let mut io_bytes = 0u64;
    for &pid in &pids {
        if let Ok(stat) = fs::read_to_string(format!("/proc/{pid}/stat")) {
            if let Some((_, ticks)) = parse_proc_stat_ticks(&stat) {
                cpu_ms += ticks * 1000 / hz;
            }
        }
        if let Ok(io) = fs::read_to_string(format!("/proc/{pid}/io")) {
            for line in io.lines() {
                if let Some(v) = line.strip_prefix("rchar:") {
                    io_bytes += v.trim().parse::<u64>().unwrap_or(0);
                } else if let Some(v) = line.strip_prefix("wchar:") {
                    io_bytes += v.trim().parse::<u64>().unwrap_or(0);
                }
            }
        }
    }
    (cpu_ms, io_bytes, pids.len())
}

fn sample_pgroup_stack(pgid: i32, root_pid: u32) -> Option<StackReport> {
    let mut pids = pgroup_pids(pgid);
    if pids.is_empty() {
        pids.push(root_pid);
    }
    pids.sort_by_key(|&pid| {
        let comm = fs::read_to_string(format!("/proc/{pid}/comm"))
            .unwrap_or_default()
            .trim()
            .to_string();
        let shell_rank = if is_wrapper_shell(&comm) { 1u8 } else { 0u8 };
        (shell_rank, std::cmp::Reverse(pid))
    });
    for pid in pids.into_iter().take(3) {
        if let Ok(rep) = sample_process_stacks(pid, 3, Duration::from_millis(25), 24) {
            if !rep.threads.is_empty() {
                return Some(rep);
            }
        }
    }
    None
}

fn exit_code(status: ExitStatus) -> i32 {
    status
        .code()
        .unwrap_or_else(|| 128 + status.signal().unwrap_or(0))
}

pub fn run_standalone(opts: StandaloneOptions) -> i32 {
    if opts.command.is_empty() {
        eprintln!("compute-supervise: expected a command after --");
        return 2;
    }

    let empty_env = HashMap::new();
    let (mut cmd, used_direct) = if opts.command.len() == 1 && !opts.force_shell {
        if let Some(plan) = plan_direct_exec(&opts.command[0], Some(Path::new(&opts.cwd)), &empty_env) {
            let mut c = Command::new(&plan.program);
            c.args(&plan.args);
            for (k, v) in &plan.env_overrides {
                c.env(k, v);
            }
            (c, true)
        } else {
            let mut c = Command::new("bash");
            c.args(["-o", "pipefail", "-c", &opts.command[0]]);
            (c, false)
        }
    } else if opts.command.len() == 1 {
        let mut c = Command::new("bash");
        c.args(["-o", "pipefail", "-c", &opts.command[0]]);
        (c, false)
    } else {
        let mut c = Command::new(&opts.command[0]);
        c.args(&opts.command[1..]);
        (c, !opts.force_shell)
    };

    cmd.current_dir(&opts.cwd)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    unsafe {
        cmd.pre_exec(|| {
            libc::setpgid(0, 0);
            Ok(())
        });
    }

    let start = Instant::now();
    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(e) => {
            eprintln!("compute-supervise: failed to spawn `{}`: {e}", opts.command[0]);
            return if e.kind() == io::ErrorKind::NotFound { 127 } else { 126 };
        }
    };
    let root_pid = child.id();
    let pgid = root_pid as i32;
    let stdout = child.stdout.take();
    let stderr = child.stderr.take();

    let want_log = opts.sift || opts.sift_threshold.is_some() || opts.log_path.is_some();
    let sieve = Arc::new(Mutex::new(
        Sieve::new(opts.max_errors, opts.tail, opts.log_path.clone(), want_log)
            .expect("create sieve log"),
    ));
    let out_bytes = Arc::new(AtomicU64::new(0));
    let event_hit = Arc::new(Mutex::new(None::<(i32, String)>));
    let passthrough = !opts.sift && opts.sift_threshold.is_none();
    let buffered_raw = Arc::new(Mutex::new(Vec::<(bool, Vec<u8>)>::new()));
    let threshold = opts.sift_threshold;

    let spawn_reader = |mut r: Box<dyn Read + Send>, is_err: bool| {
        let sieve_c = Arc::clone(&sieve);
        let bytes_c = Arc::clone(&out_bytes);
        let hit_c = Arc::clone(&event_hit);
        let buf_c = Arc::clone(&buffered_raw);
        let until = opts.until_log.clone();
        let fail = opts.fail_on.clone();
        thread::spawn(move || {
            let mut buf = [0u8; 16384];
            let mut line_acc = String::new();
            let check_line = |l: &str| {
                let t = l.trim_end_matches(&['\r', '\n'][..]);
                let mut h = hit_c.lock().unwrap();
                if h.is_some() {
                    return;
                }
                if let Some(ref re) = fail {
                    if re.is_match(t) {
                        *h = Some((1, format!("fail-on matched: {}", &t[..t.len().min(300)])));
                        return;
                    }
                }
                if let Some(ref re) = until {
                    if re.is_match(t) {
                        *h = Some((0, format!("until-log matched: {}", &t[..t.len().min(300)])));
                    }
                }
            };
            loop {
                match r.read(&mut buf) {
                    Ok(0) => {
                        if !line_acc.is_empty() {
                            check_line(&line_acc);
                        }
                        break;
                    }
                    Ok(n) => {
                        let chunk = &buf[..n];
                        let total = bytes_c.fetch_add(n as u64, Ordering::Relaxed) + n as u64;
                        if let Ok(mut sv) = sieve_c.lock() {
                            sv.push_chunk(chunk);
                        }
                        if passthrough {
                            if is_err {
                                let mut e = io::stderr().lock();
                                let _ = e.write_all(chunk);
                                let _ = e.flush();
                            } else {
                                let mut o = io::stdout().lock();
                                let _ = o.write_all(chunk);
                                let _ = o.flush();
                            }
                        } else if let Some(thresh) = threshold {
                            if total <= thresh {
                                buf_c.lock().unwrap().push((is_err, chunk.to_vec()));
                            } else {
                                buf_c.lock().unwrap().clear();
                            }
                        }
                        if until.is_some() || fail.is_some() {
                            let text = String::from_utf8_lossy(chunk);
                            for ch in text.chars() {
                                if ch == '\n' {
                                    check_line(&line_acc);
                                    line_acc.clear();
                                } else if line_acc.len() < 4096 {
                                    line_acc.push(ch);
                                }
                            }
                        }
                    }
                    Err(_) => break,
                }
            }
        })
    };

    let h_out = stdout.map(|s| spawn_reader(Box::new(s), false));
    let h_err = stderr.map(|s| spawn_reader(Box::new(s), true));

    let stat_ms = opts.stat_ms.max(25);
    let mut prev_cpu = 0u64;
    let mut prev_io = 0u64;
    let mut prev_out = 0u64;
    let mut prev_tick = Instant::now();
    let mut flat_since = Instant::now();
    let mut spin_streak_ms = 0u64;

    let mut trigger_code: Option<i32> = None;
    let mut trigger_reason: Option<String> = None;
    let mut need_stack = false;
    let mut child_status: Option<ExitStatus> = None;

    loop {
        if let Ok(Some(st)) = child.try_wait() {
            child_status = Some(st);
            break;
        }
        if let Some((c, why)) = event_hit.lock().unwrap().clone() {
            trigger_code = Some(c);
            trigger_reason = Some(why);
            break;
        }

        let sleep_dur = if start.elapsed() < Duration::from_millis(200) {
            Duration::from_millis(20)
        } else {
            Duration::from_millis(stat_ms)
        };
        thread::sleep(sleep_dur);

        let now = Instant::now();
        let dt_ms = now.duration_since(prev_tick).as_millis().max(1) as u64;
        prev_tick = now;

        let (cpu_ms, io_bytes, _) = sample_pgroup_metrics(pgid);
        let cur_out = out_bytes.load(Ordering::Relaxed);
        let d_cpu = cpu_ms.saturating_sub(prev_cpu);
        let cpu_pct = (d_cpu as f64 / dt_ms as f64) * 100.0;
        let moved = cpu_ms != prev_cpu || io_bytes != prev_io || cur_out != prev_out;
        let out_moved = cur_out != prev_out;

        prev_cpu = cpu_ms;
        prev_io = io_bytes;
        prev_out = cur_out;

        if moved {
            flat_since = now;
        }
        if out_moved {
            spin_streak_ms = 0;
        } else if cpu_pct >= opts.spin_cpu_pct {
            spin_streak_ms += dt_ms;
        } else {
            spin_streak_ms = 0;
        }

        if opts.spin_s > 0.0 && (spin_streak_ms as f64) >= opts.spin_s * 1000.0 {
            trigger_code = Some(124);
            trigger_reason = Some(format!(
                "spin-loop: sustained {:.1}% CPU with zero output for {:.1}s (--spin {})",
                cpu_pct,
                spin_streak_ms as f64 / 1000.0,
                opts.spin_s
            ));
            need_stack = true;
            break;
        }
        if opts.stall_s > 0.0 && flat_since.elapsed().as_secs_f64() >= opts.stall_s {
            trigger_code = Some(124);
            trigger_reason = Some(format!(
                "stall: no CPU, I/O, or output for {:.1}s (--stall {})",
                flat_since.elapsed().as_secs_f64(),
                opts.stall_s
            ));
            need_stack = true;
            break;
        }
        if opts.timeout_s > 0.0 && start.elapsed().as_secs_f64() >= opts.timeout_s {
            trigger_code = Some(124);
            trigger_reason = Some(format!("timeout: exceeded {:.1}s", opts.timeout_s));
            need_stack = true;
            break;
        }
    }

    let stack_report = if need_stack {
        sample_pgroup_stack(pgid, root_pid)
    } else {
        None
    };

    unsafe {
        let _ = libc::kill(-pgid, libc::SIGKILL);
        let _ = libc::kill(pgid, libc::SIGKILL);
    }
    let _ = child.wait();

    if let Some(h) = h_out {
        let _ = h.join();
    }
    if let Some(h) = h_err {
        let _ = h.join();
    }

    let final_code = if let Some(c) = trigger_code {
        c
    } else if opts.until_log.is_some() {
        126
    } else {
        child_status.map(exit_code).unwrap_or(1)
    };

    let elapsed_ms = start.elapsed().as_millis();
    let mut sv = sieve.lock().unwrap();
    sv.finish();

    let should_emit_sift = opts.sift
        || opts
            .sift_threshold
            .is_some_and(|t| sv.total_bytes > t || final_code != 0);

    if should_emit_sift {
        let summary = sv.render_summary(final_code, elapsed_ms);
        let mut o = io::stdout().lock();
        let _ = o.write_all(summary.as_bytes());
        let _ = o.flush();
    } else if opts.sift_threshold.is_some() {
        let chunks = buffered_raw.lock().unwrap();
        for (is_err, data) in chunks.iter() {
            if *is_err {
                let _ = io::stderr().lock().write_all(data);
            } else {
                let _ = io::stdout().lock().write_all(data);
            }
        }
    }

    if let Some(ref why) = trigger_reason {
        eprintln!("[compute-supervise] {why}");
    }
    if let Some(ref rep) = stack_report {
        eprint!("{}", format_stack_human(rep, 6));
    }
    if opts.json_report {
        let payload = serde_json::json!({
            "exitCode": final_code,
            "elapsedMs": elapsed_ms,
            "directExec": used_direct,
            "trigger": trigger_reason,
            "outputBytes": sv.total_bytes,
            "logPath": sv.log_path().map(|p| p.to_string_lossy().into_owned()),
            "stack": stack_report,
        });
        eprintln!("{}", payload);
    }

    final_code
}
