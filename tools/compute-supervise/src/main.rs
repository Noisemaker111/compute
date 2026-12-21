mod b64;
mod direct;
#[cfg(unix)]
mod linux_stack;
#[cfg(unix)]
mod linux_sup;
mod sieve;
mod stack;
mod symbol;
mod rotating_log;
mod work_cap;
#[cfg(windows)]
mod win_job;
#[cfg(windows)]
mod win_stack;

use std::env;
use std::path::PathBuf;
use std::process;
use std::time::Duration;

use regex::Regex;

use crate::stack::{format_stack_human, sample_process_stacks};

const USAGE: &str = "\
compute-supervise — native Rust job supervisor (Windows Job Object / Linux process group + direct-exec + PDB/Linux stack sampler + output sieve)

Modes:
  Protocol mode (Windows, driven by supervise.mjs):
    compute-supervise [--cwd <dir>] [--stat-ms <ms>] [--cpu-pct <5..100>] [--ram-mb <MB>] [--below-normal] [--bg-io] [--sample-on-kill] (--cmdline <line> | --direct-cmd <cmd> | --wait-start)
  Ancestor watch (Windows, driven by caller.mjs):
    compute-supervise --watch-ancestors <pid> [<ancestor pid>...]
  Live stack snapshot (Windows PDB / Linux proc+gdb):
    compute-supervise --sample-pid <pid> [--samples <N>] [--json]
  Standalone run (Windows + Linux, direct-exec fast path):
    compute-supervise [run] [--cwd <dir>] [--shell] [--stall <s>] [--spin <s>] [--spin-cpu <pct>] [--timeout <s>] [--until-log <re>] [--fail-on <re>] [--sift] [--sift-threshold <bytes>] [--max-errors <N>] [--tail <N>] [--log <path>] [--json] -- <cmd...>
  Guard mode (Windows, long-lived whole-server containment — the pc-sandbox supervisor, native):
    compute-supervise guard [--cwd <dir>] [--cpu-pct <5..100>] [--ram-mb <MB>] [--interval-ms <ms>] [--log <file>] [--telemetry-file <file>] [--passthrough-stdio] [--limits-file <file>] (--cmdline <line> | -- <cmd...>)

  Work cap (Windows): put agent shells under a guarded server into a nested job capped by the limits file's workCpuPct
    compute-supervise work-cap --root-pid <pid> [--limits-file <file>] [--interval-ms <ms>] [--telemetry-file <file>]
    (guard mode starts the same work cap itself when it has a --limits-file)

Guard: spawns one command (via cmd.exe /d /s /c) inside a kill-on-close Job Object, streams JSONL telemetry on stdout, takes JSONL control lines on stdin (limits/suspend/resume/killpid/tick/kill; stdin EOF kills).";

fn main() {
    let args: Vec<String> = env::args().skip(1).collect();
    if args.is_empty() || matches!(args[0].as_str(), "--help" | "-h") {
        println!("{USAGE}");
        process::exit(if args.is_empty() { 2 } else { 0 });
    }

    // Mode 1: --watch-ancestors <pid> [<extra>...]
    if args[0] == "--watch-ancestors" {
        #[cfg(windows)]
        {
            if args.len() < 2 {
                eprintln!("Usage: compute-supervise --watch-ancestors <pid> [<ancestor pid>...]");
                process::exit(2);
            }
            let Ok(wpid) = args[1].parse::<u32>() else {
                eprintln!("Usage: compute-supervise --watch-ancestors <pid> [<ancestor pid>...]");
                process::exit(2);
            };
            let mut extras = Vec::new();
            for a in &args[2..] {
                let Ok(x) = a.parse::<u32>() else {
                    eprintln!("Usage: compute-supervise --watch-ancestors <pid> [<ancestor pid>...]");
                    process::exit(2);
                };
                extras.push(x);
            }
            process::exit(win_job::watch_ancestors(wpid, &extras));
        }
        #[cfg(not(windows))]
        {
            eprintln!("compute-supervise: --watch-ancestors is Windows-only");
            process::exit(2);
        }
    }

    // Mode 2: --sample-pid <pid> [--samples N] [--json]
    if args[0] == "--sample-pid" {
        let Some(pid) = args.get(1).and_then(|s| s.parse::<u32>().ok()) else {
            eprintln!("Usage: compute-supervise --sample-pid <pid> [--samples <N>] [--json]");
            process::exit(2);
        };
        let mut samples = 5usize;
        let mut json = false;
        let mut i = 2;
        while i < args.len() {
            match args[i].as_str() {
                "--samples" if i + 1 < args.len() => {
                    samples = args[i + 1].parse().unwrap_or(5);
                    i += 2;
                }
                "--json" => {
                    json = true;
                    i += 1;
                }
                _ => i += 1,
            }
        }
        match sample_process_stacks(pid, samples, Duration::from_millis(20), 24) {
            Ok(rep) => {
                if json {
                    println!(
                        "{}",
                        serde_json::to_string(&rep).unwrap_or_else(|_| "{}".into())
                    );
                } else {
                    print!("{}", format_stack_human(&rep, 8));
                }
                process::exit(0);
            }
            Err(e) => {
                eprintln!("compute-supervise: {e}");
                process::exit(1);
            }
        }
    }

    // Mode 2c: work-cap (Windows): agent work under a running guard's root goes into a nested capped job.
    if args[0] == "work-cap" {
        #[cfg(windows)]
        {
            let (mut root, mut limits, mut tele, mut interval) = (0u32, None, None, win_job::WORK_CAP_EVERY_MS);
            let mut i = 1usize;
            while i + 1 < args.len() {
                match args[i].as_str() {
                    "--root-pid" => root = args[i + 1].parse().unwrap_or(0),
                    "--limits-file" => limits = Some(PathBuf::from(&args[i + 1])),
                    "--telemetry-file" => tele = Some(PathBuf::from(&args[i + 1])),
                    "--interval-ms" => interval = args[i + 1].parse().unwrap_or(win_job::WORK_CAP_EVERY_MS),
                    other => {
                        eprintln!("compute-supervise work-cap: unknown flag `{other}`");
                        process::exit(2);
                    }
                }
                i += 2;
            }
            if root == 0 {
                eprintln!("Usage: compute-supervise work-cap --root-pid <pid> [--limits-file <file>] [--interval-ms <ms>] [--telemetry-file <file>]");
                process::exit(2);
            }
            process::exit(win_job::run_work_cap(root, limits, interval, tele));
        }
        #[cfg(not(windows))]
        {
            eprintln!("compute-supervise work-cap: Windows only");
            process::exit(2);
        }
    }

    // Mode 2b: guard (Windows long-lived server containment; pc-sandbox protocol).
    if args[0] == "guard" {
        #[cfg(windows)]
        {
            let cwd_default = env::current_dir()
                .map(|p| p.to_string_lossy().into_owned())
                .unwrap_or_else(|_| ".".to_string());
            let mut gopts = win_job::GuardOptions {
                cmdline: String::new(),
                cwd: cwd_default,
                cpu_pct: 0,
                ram_mb: 0,
                interval_ms: 1000,
                log_path: None,
                telemetry_path: None,
                passthrough_stdio: false,
                limits_file: None,
            };
            let mut i = 1usize;
            while i < args.len() {
                match args[i].as_str() {
                    "--cwd" if i + 1 < args.len() => {
                        gopts.cwd = args[i + 1].clone();
                        i += 2;
                    }
                    "--cpu-pct" if i + 1 < args.len() => {
                        gopts.cpu_pct = args[i + 1].parse().unwrap_or(0);
                        i += 2;
                    }
                    "--ram-mb" if i + 1 < args.len() => {
                        gopts.ram_mb = args[i + 1].parse().unwrap_or(0);
                        i += 2;
                    }
                    "--interval-ms" if i + 1 < args.len() => {
                        gopts.interval_ms = args[i + 1].parse().unwrap_or(1000);
                        i += 2;
                    }
                    "--log" if i + 1 < args.len() => {
                        gopts.log_path = Some(PathBuf::from(&args[i + 1]));
                        i += 2;
                    }
                    "--telemetry-file" if i + 1 < args.len() => {
                        gopts.telemetry_path = Some(PathBuf::from(&args[i + 1]));
                        i += 2;
                    }
                    "--passthrough-stdio" => {
                        gopts.passthrough_stdio = true;
                        i += 1;
                    }
                    "--limits-file" if i + 1 < args.len() => {
                        gopts.limits_file = Some(PathBuf::from(&args[i + 1]));
                        i += 2;
                    }
                    "--cmdline" if i + 1 < args.len() => {
                        gopts.cmdline = args[i + 1].clone();
                        i += 2;
                    }
                    "--" => {
                        let rest = &args[i + 1..];
                        if rest.len() == 1 {
                            gopts.cmdline = rest[0].clone();
                        } else {
                            gopts.cmdline = rest
                                .iter()
                                .map(|a| {
                                    if a.contains(' ') || a.contains('"') {
                                        format!("\"{}\"", a.replace('"', "\\\""))
                                    } else {
                                        a.clone()
                                    }
                                })
                                .collect::<Vec<_>>()
                                .join(" ");
                        }
                        break;
                    }
                    other if !other.starts_with('-') => {
                        let rest = &args[i..];
                        gopts.cmdline = rest
                            .iter()
                            .map(|a| {
                                if a.contains(' ') || a.contains('"') {
                                    format!("\"{}\"", a.replace('"', "\\\""))
                                } else {
                                    a.clone()
                                }
                            })
                            .collect::<Vec<_>>()
                            .join(" ");
                        break;
                    }
                    other => {
                        eprintln!("compute-supervise guard: unknown flag `{other}`");
                        process::exit(2);
                    }
                }
            }
            process::exit(win_job::run_guard(gopts));
        }
        #[cfg(not(windows))]
        {
            eprintln!("compute-supervise guard is Windows-only");
            process::exit(2);
        }
    }

    // Decide between standalone run mode (explicit `run` or `--` separator) vs Windows protocol mode.
    let is_standalone = args[0] == "run" || args.iter().any(|a| a == "--");
    if is_standalone {
        let start_idx = if args[0] == "run" { 1 } else { 0 };
        process::exit(dispatch_standalone(&args[start_idx..]));
    }

    // Mode 3: Protocol mode (Windows Job Object JSON line protocol for supervise.mjs).
    #[cfg(windows)]
    {
        let cwd_default = env::current_dir()
            .map(|p| p.to_string_lossy().into_owned())
            .unwrap_or_else(|_| ".".to_string());
        let mut opts = win_job::ProtocolOptions {
            cwd: cwd_default,
            cmdline: None,
            direct_cmd: None,
            stat_ms: 250,
            cpu_pct: 0,
            ram_mb: 0,
            below_normal: false,
            bg_io: false,
            wait_start: false,
            sample_on_kill: false,
        };
        let mut i = 0;
        while i < args.len() {
            match args[i].as_str() {
                "--cwd" if i + 1 < args.len() => {
                    opts.cwd = args[i + 1].clone();
                    i += 2;
                }
                "--stat-ms" if i + 1 < args.len() => {
                    opts.stat_ms = args[i + 1].parse().unwrap_or(250);
                    i += 2;
                }
                "--cpu-pct" if i + 1 < args.len() => {
                    opts.cpu_pct = args[i + 1].parse().unwrap_or(0);
                    i += 2;
                }
                "--ram-mb" if i + 1 < args.len() => {
                    opts.ram_mb = args[i + 1].parse().unwrap_or(0);
                    i += 2;
                }
                "--below-normal" => {
                    opts.below_normal = true;
                    i += 1;
                }
                "--bg-io" => {
                    opts.bg_io = true;
                    i += 1;
                }
                "--cmdline" if i + 1 < args.len() => {
                    opts.cmdline = Some(args[i + 1].clone());
                    i += 2;
                }
                "--direct-cmd" if i + 1 < args.len() => {
                    opts.direct_cmd = Some(args[i + 1].clone());
                    i += 2;
                }
                "--wait-start" => {
                    opts.wait_start = true;
                    i += 1;
                }
                "--sample-on-kill" => {
                    opts.sample_on_kill = true;
                    i += 1;
                }
                _ => i += 1,
            }
        }
        if opts.cmdline.is_none() && opts.direct_cmd.is_none() && !opts.wait_start {
            eprintln!("{USAGE}");
            process::exit(2);
        }
        process::exit(win_job::run_protocol(opts));
    }

    #[cfg(not(windows))]
    {
        eprintln!("{USAGE}");
        process::exit(2);
    }
}

fn dispatch_standalone(args: &[String]) -> i32 {
    let cwd_default = env::current_dir()
        .map(|p| p.to_string_lossy().into_owned())
        .unwrap_or_else(|_| ".".to_string());
    let mut cwd = cwd_default;
    let mut force_shell = false;
    let mut stat_ms = 150u64;
    let mut stall_s = 0.0f64;
    let mut spin_s = 0.0f64;
    let mut spin_cpu_pct = 80.0f64;
    let mut timeout_s = 0.0f64;
    let mut until_log: Option<Regex> = None;
    let mut fail_on: Option<Regex> = None;
    let mut sift = false;
    let mut sift_threshold: Option<u64> = None;
    let mut max_errors = 15usize;
    let mut tail = 25usize;
    let mut log_path: Option<PathBuf> = None;
    let mut cpu_pct = 0i32;
    let mut ram_mb = 0i64;
    let mut below_normal = false;
    let mut bg_io = false;
    let mut json_report = false;
    let mut command: Vec<String> = Vec::new();

    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--" => {
                command = args[i + 1..].to_vec();
                break;
            }
            "--cwd" if i + 1 < args.len() => {
                cwd = args[i + 1].clone();
                i += 2;
            }
            "--shell" => {
                force_shell = true;
                i += 1;
            }
            "--stat-ms" if i + 1 < args.len() => {
                stat_ms = args[i + 1].parse().unwrap_or(150);
                i += 2;
            }
            "--stall" if i + 1 < args.len() => {
                stall_s = args[i + 1].parse().unwrap_or(0.0);
                i += 2;
            }
            "--spin" if i + 1 < args.len() => {
                spin_s = args[i + 1].parse().unwrap_or(0.0);
                i += 2;
            }
            "--spin-cpu" if i + 1 < args.len() => {
                spin_cpu_pct = args[i + 1].parse().unwrap_or(80.0);
                i += 2;
            }
            "--timeout" if i + 1 < args.len() => {
                timeout_s = args[i + 1].parse().unwrap_or(0.0);
                i += 2;
            }
            "--until-log" if i + 1 < args.len() => {
                match Regex::new(&args[i + 1]) {
                    Ok(re) => until_log = Some(re),
                    Err(e) => {
                        eprintln!("compute-supervise: --until-log invalid regex: {e}");
                        return 2;
                    }
                }
                i += 2;
            }
            "--fail-on" if i + 1 < args.len() => {
                match Regex::new(&args[i + 1]) {
                    Ok(re) => fail_on = Some(re),
                    Err(e) => {
                        eprintln!("compute-supervise: --fail-on invalid regex: {e}");
                        return 2;
                    }
                }
                i += 2;
            }
            "--sift" => {
                sift = true;
                i += 1;
            }
            "--no-sift" => {
                sift = false;
                sift_threshold = None;
                i += 1;
            }
            "--sift-threshold" if i + 1 < args.len() => {
                sift_threshold = args[i + 1].parse().ok();
                i += 2;
            }
            "--max-errors" if i + 1 < args.len() => {
                max_errors = args[i + 1].parse().unwrap_or(15);
                i += 2;
            }
            "--tail" if i + 1 < args.len() => {
                tail = args[i + 1].parse().unwrap_or(25);
                i += 2;
            }
            "--log" if i + 1 < args.len() => {
                log_path = Some(PathBuf::from(&args[i + 1]));
                i += 2;
            }
            "--cpu-pct" if i + 1 < args.len() => {
                cpu_pct = args[i + 1].parse().unwrap_or(0);
                i += 2;
            }
            "--ram-mb" if i + 1 < args.len() => {
                ram_mb = args[i + 1].parse().unwrap_or(0);
                i += 2;
            }
            "--below-normal" => {
                below_normal = true;
                i += 1;
            }
            "--bg-io" => {
                bg_io = true;
                i += 1;
            }
            "--json" => {
                json_report = true;
                i += 1;
            }
            other if !other.starts_with('-') => {
                command = args[i..].to_vec();
                break;
            }
            other => {
                eprintln!("compute-supervise: unknown flag `{other}`");
                return 2;
            }
        }
    }

    #[cfg(windows)]
    {
        win_job::run_standalone(win_job::StandaloneOptions {
            command,
            cwd,
            force_shell,
            stat_ms,
            stall_s,
            spin_s,
            spin_cpu_pct,
            timeout_s,
            until_log,
            fail_on,
            sift,
            sift_threshold,
            max_errors,
            tail,
            log_path,
            cpu_pct,
            ram_mb,
            below_normal,
            bg_io,
            json_report,
        })
    }

    #[cfg(unix)]
    {
        let _ = (cpu_pct, ram_mb, below_normal, bg_io);
        linux_sup::run_standalone(linux_sup::StandaloneOptions {
            command,
            cwd,
            force_shell,
            stat_ms,
            stall_s,
            spin_s,
            spin_cpu_pct,
            timeout_s,
            until_log,
            fail_on,
            sift,
            sift_threshold,
            max_errors,
            tail,
            log_path,
            json_report,
        })
    }
}
