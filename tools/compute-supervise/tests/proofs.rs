use std::fs;
use std::path::PathBuf;
use std::process::Command;

fn bin_path(env_key: &str, name: &str) -> PathBuf {
    if let Ok(p) = std::env::var(env_key) {
        return PathBuf::from(p);
    }
    let mut p = std::env::current_exe().expect("current_exe");
    p.pop();
    if p.ends_with("deps") {
        p.pop();
    }
    let exe = if cfg!(windows) {
        format!("{name}.exe")
    } else {
        name.to_string()
    };
    p.join(exe)
}

fn sup_bin() -> PathBuf {
    bin_path("CARGO_BIN_EXE_compute-supervise", "compute-supervise")
}

fn fix_bin() -> PathBuf {
    bin_path("CARGO_BIN_EXE_supervise_fixture", "supervise_fixture")
}

#[test]
fn direct_exec_preserves_exact_exit_codes() {
    let sup = sup_bin();
    let fix = fix_bin();
    assert!(sup.is_file(), "missing {}", sup.display());
    assert!(fix.is_file(), "missing {}", fix.display());

    for code in [0, 7, 42] {
        let out = Command::new(&sup)
            .args(["run", "--json", "--"])
            .arg(&fix)
            .args(["exit", &code.to_string(), "hello-direct"])
            .output()
            .expect("spawn compute-supervise");
        assert_eq!(out.status.code(), Some(code), "exit code mismatch for {code}");
        let stdout = String::from_utf8_lossy(&out.stdout);
        let stderr = String::from_utf8_lossy(&out.stderr);
        assert!(stdout.contains("hello-direct"), "stdout={stdout}");
        assert!(stderr.contains("\"directExec\":true"), "stderr={stderr}");
    }
}

#[test]
fn catches_silent_spin_loop_with_live_stack_trace() {
    let sup = sup_bin();
    let fix = fix_bin();

    let out = Command::new(&sup)
        .args(["run", "--spin", "0.8", "--spin-cpu", "50", "--stat-ms", "100", "--json", "--"])
        .arg(&fix)
        .arg("spin")
        .output()
        .expect("spawn spin test");

    assert_eq!(out.status.code(), Some(124));
    let stderr = String::from_utf8_lossy(&out.stderr);
    assert!(stderr.contains("spin-loop:"), "stderr={stderr}");
    assert!(stderr.contains("[compute-supervise] stack pid="), "stderr={stderr}");
    #[cfg(windows)]
    {
        assert!(
            stderr.contains("hot_spin_cycle") || stderr.contains("stuck_in_spin_loop"),
            "expected symbolized PDB spin frame in stderr:\n{stderr}"
        );
    }
}

#[test]
fn catches_deadlock_with_live_stack_trace() {
    let sup = sup_bin();
    let fix = fix_bin();

    let out = Command::new(&sup)
        .args(["run", "--stall", "0.9", "--stat-ms", "100", "--json", "--"])
        .arg(&fix)
        .arg("deadlock")
        .output()
        .expect("spawn deadlock test");

    assert_eq!(out.status.code(), Some(124));
    let stderr = String::from_utf8_lossy(&out.stderr);
    assert!(stderr.contains("stall:"), "stderr={stderr}");
    assert!(stderr.contains("[compute-supervise] stack pid="), "stderr={stderr}");
    #[cfg(windows)]
    {
        assert!(
            stderr.contains("wait_on_deadlocked_mutex") || stderr.contains("stuck_in_deadlock") || stderr.contains("Mutex") || stderr.contains("Wait"),
            "expected symbolized PDB deadlock frame in stderr:\n{stderr}"
        );
    }
}

#[test]
fn sieves_huge_noisy_output_and_keeps_raw_log_and_exit_code() {
    let sup = sup_bin();
    let fix = fix_bin();
    let log_path = std::env::temp_dir().join(format!("compute-supervise-sift-{}.log", std::process::id()));
    let _ = fs::remove_file(&log_path);

    let out = Command::new(&sup)
        .args(["run", "--sift", "--max-errors", "5", "--log"])
        .arg(&log_path)
        .arg("--")
        .arg(&fix)
        .args(["spam", "5000", "3"])
        .output()
        .expect("spawn sift test");

    assert_eq!(out.status.code(), Some(3));
    let stdout = String::from_utf8_lossy(&out.stdout);
    assert!(stdout.len() <= 2048, "summary too big: {} bytes", stdout.len());
    assert!(stdout.contains("exit 3 |"), "stdout={stdout}");
    assert!(stdout.contains("error[E0308]: mismatched types at src/demo.rs:42"), "stdout={stdout}");
    assert!(stdout.contains("FAIL src/demo.test.ts > expected 1 to be 2"), "stdout={stdout}");
    assert!(stdout.contains("2 unique"), "expected dedup of duplicate error[E0308] + FAIL: {stdout}");

    let raw = fs::read_to_string(&log_path).expect("raw log written");
    assert!(raw.len() > 100_000, "raw log should hold full unfiltered output, got {} B", raw.len());
    let _ = fs::remove_file(&log_path);
}

#[cfg(windows)]
#[test]
fn each_windows_launch_isolates_the_whole_tree() {
    let file = std::env::temp_dir().join(format!("compute-desktop-{}.txt", std::process::id()));
    let mut names = std::collections::HashSet::new();
    for mode in ["run", "protocol", "guard"] {
        let mut cmd = Command::new(sup_bin());
        if mode == "protocol" {
            cmd.arg("--cmdline").arg(format!(
                "\"{}\" desktop-tree \"{}\"", fix_bin().display(), file.display()
            ));
        } else {
            cmd.args([mode, "--"]).arg(fix_bin()).arg("desktop-tree").arg(&file);
        }
        // Protocol and guard treat EOF as cancellation. Keep the owner's pipe
        // alive until the fixture exits, as Compute does for a real job.
        use std::process::Stdio;
        let mut child = cmd.stdin(Stdio::piped()).stdout(Stdio::piped())
            .stderr(Stdio::piped()).spawn().unwrap();
        let _owner = child.stdin.take().unwrap();
        let out = child.wait_with_output().unwrap();
        assert!(out.status.success(), "{mode}: {out:?}");
        let name = fs::read_to_string(&file).unwrap_or_else(|e| panic!("{mode}: {e}: {out:?}"));
        fs::remove_file(&file).unwrap();
        assert!(names.insert(name), "{mode} reused another job's desktop");
    }
}
