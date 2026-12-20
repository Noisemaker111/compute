//! The worker this PC runs once the owner allows it, so a friend's clean PC needs nothing else
//! installed. Nothing here runs before Allow: no request, no child process, no file.
//!
//! Once allowed (or at launch with a valid pairing), on one background thread:
//! 1. A worker already answering on its `config.json` (the owner's own PCs) is used as is.
//! 2. `<home>\worker\worker.mjs` comes from `<hub>/worker.mjs` (the paired hub, the WinHTTP client in
//!    `pairing.rs`: TLS 1.2+, certificate checks, no redirects, 2 MB cap) and must be the compute
//!    worker; offline, the last good copy is used.
//! 3. A runtime: `COMPUTE_GIVE_RUNTIME`, else Node 22+ or Bun on PATH, else `<home>\runtime\node.exe`,
//!    else the official `win-x64/node.exe` from nodejs.org (once), kept only if its SHA-256 matches
//!    that release's `SHASUMS256.txt`.
//! 4. `<runtime> worker.mjs --hub <hub> --device-id <id> --name <label>`, hidden (`CREATE_NO_WINDOW`),
//!    with `COMPUTE_DEVICE_TOKEN` only in the child's environment block (never argv, never a file)
//!    and `COMPUTE_WORKER_DIR` = the folder of the app's `config.json`. It starts suspended, joins a
//!    kill-on-close Job Object owned by this app, then resumes: if the app quits or crashes, the
//!    worker and every process it started die with it. Output goes to `<home>\worker\worker.log`.
//! 5. Each new `config.json` (written after the spawn, with a control port) is handed to the window,
//!    which reconnects; a worker that crashes is restarted with a growing pause, up to 5 quick tries.
//!
//! `Managed::stop` (Revoke, Quit, drop) ends the Job Object and waits for its processes to exit.
//! `<home>` is the folder holding `pairing.dpapi` (`%LOCALAPPDATA%\ComputeGive`).

use std::ffi::{OsStr, OsString};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime};

use crate::control::{self, Config};
use crate::pairing::{self, Hub, Pairing};

/// The worker script is ~100 KB; anything bigger isn't it.
pub const MAX_WORKER: usize = 2 * 1024 * 1024;
/// node.exe is ~80 MB.
#[cfg(windows)]
pub const MAX_NODE: usize = 256 * 1024 * 1024;
/// The worker uses the global `WebSocket`: Node 22 or newer.
pub const MIN_NODE_MAJOR: u32 = 22;
/// The Node.js release line downloaded when this PC has no usable runtime (Active LTS).
#[cfg(windows)]
pub const NODE_LINE: &str = "latest-v24.x";
pub const SETTING_UP: &str = "Setting up sandboxed worker…";
/// The first step's words, under the subtitle.
pub const FETCHING: &str = "Getting the worker from the hub.";
/// A worker that stops this soon after starting counts as a failed start.
const QUICK: Duration = Duration::from_secs(60);
const MAX_QUICK_FAILS: u32 = 5;

#[derive(Clone, Debug, PartialEq)]
pub enum Phase {
    /// Getting the worker, a runtime, or starting it: the words say which.
    Preparing(String),
    /// Our worker process is up (its pid); its control API may not be yet.
    Running(u32),
    /// A worker was already answering on this PC; it is used as is and never stopped by us.
    Adopted,
    /// Nothing is running, and why.
    Failed(String),
}

/// What the worker thread has to say, read by the window's `pump`.
#[derive(Clone, Debug)]
pub struct Heard {
    /// Bumps on every change.
    pub version: u64,
    pub phase: Phase,
    /// The newest `config.json` with a control port, from this run.
    pub config: Option<Config>,
}

/// Everything one start needs. The token stays inside `pairing`, which zeroes it when dropped.
#[derive(Clone)]
pub struct Plan {
    pub pairing: Pairing,
    /// `%LOCALAPPDATA%\ComputeGive`: `worker\worker.mjs`, `worker\worker.log`, `runtime\node.exe`.
    pub home: PathBuf,
    /// The worker's `config.json`; its folder is the worker's state dir (`COMPUTE_WORKER_DIR`).
    pub config_path: PathBuf,
    /// `COMPUTE_GIVE_RUNTIME`: use this node/bun, no search.
    pub runtime: Option<PathBuf>,
    /// The `PATH` searched for node/bun; None skips the search.
    pub search_path: Option<OsString>,
}

impl Plan {
    pub fn state_dir(&self) -> PathBuf {
        self.config_path.parent().map(Path::to_path_buf).unwrap_or_else(|| PathBuf::from("."))
    }

    pub fn log_path(&self) -> PathBuf {
        self.home.join("worker").join("worker.log")
    }

    /// The worker's argv after the script. The token is never here.
    pub fn args(&self) -> Vec<String> {
        let label = if self.pairing.label.is_empty() { pairing::device_name() } else { self.pairing.label.clone() };
        vec!["--hub".into(), self.pairing.hub_url.clone(), "--device-id".into(), self.pairing.device_id.clone(), "--name".into(), label]
    }
}

/// Shared between the window (stop) and the worker thread (spawn).
pub(crate) struct Ctl {
    stopped: AtomicBool,
    /// The running worker's Job Object. Spawning happens under this lock, so a stop either comes
    /// first (nothing spawns) or finds the job and ends it.
    job: Mutex<Option<sys::Job>>,
    wake_stop: sys::Event,
}

/// One worker this app owns. Dropping it stops the worker.
pub struct Managed {
    pub heard: Arc<Mutex<Heard>>,
    ctl: Arc<Ctl>,
}

impl Managed {
    pub fn start(plan: Plan, wake: Option<rune::Waker>) -> Managed {
        let heard = Arc::new(Mutex::new(Heard { version: 1, phase: Phase::Preparing(FETCHING.into()), config: None }));
        let ctl = Arc::new(Ctl { stopped: AtomicBool::new(false), job: Mutex::new(None), wake_stop: sys::Event::new() });
        let (shared, c) = (heard.clone(), ctl.clone());
        std::thread::Builder::new()
            .name("compute-give-worker".into())
            .spawn(move || {
                let tell = |phase: Phase, config: Option<Config>| {
                    {
                        let mut h = shared.lock().unwrap_or_else(|e| e.into_inner());
                        h.phase = phase;
                        if config.is_some() {
                            h.config = config;
                        }
                        h.version += 1;
                    }
                    if let Some(w) = &wake {
                        w();
                    }
                };
                let end = run(&plan, &c, &tell);
                if !c.stopped.load(Ordering::SeqCst) {
                    if let Some(phase) = end {
                        tell(phase, None);
                    }
                }
            })
            .expect("spawn the worker thread");
        Managed { heard, ctl }
    }

    /// Ends the worker and everything it started, and waits (briefly) for them to exit.
    pub fn stop(&self) {
        self.ctl.stopped.store(true, Ordering::SeqCst);
        self.ctl.wake_stop.set();
        let job = self.ctl.job.lock().unwrap_or_else(|e| e.into_inner()).take();
        if let Some(job) = job {
            job.kill_and_wait(Duration::from_secs(5));
        }
    }
}

impl Drop for Managed {
    fn drop(&mut self) {
        self.stop();
    }
}

/// The whole life of one managed worker; returns the phase to end on (None: stopped or adopted).
fn run(plan: &Plan, ctl: &Ctl, tell: &dyn Fn(Phase, Option<Config>)) -> Option<Phase> {
    if let Some(c) = answering(&plan.config_path) {
        tell(Phase::Adopted, Some(c));
        return None;
    }
    let script = match fetch_worker(&plan.pairing.hub_url, &plan.home.join("worker")) {
        Ok(p) => p,
        Err(e) => return Some(Phase::Failed(e)),
    };
    if ctl.stopped.load(Ordering::SeqCst) {
        return None;
    }
    let runtime = match find_runtime(plan.runtime.as_deref(), plan.search_path.as_deref(), &plan.home) {
        Some(r) => r,
        None => {
            tell(Phase::Preparing("Downloading Node.js to run the worker (one time).".into()), None);
            match download_node(&plan.home, &ctl.stopped, &|v: &str| tell(Phase::Preparing(format!("Downloading Node.js {v} to run the worker (one time).")), None)) {
                Ok(p) => p,
                Err(_) if ctl.stopped.load(Ordering::SeqCst) => return None,
                Err(e) => return Some(Phase::Failed(format!("Couldn't get Node.js to run the worker: {e}."))),
            }
        }
    };
    let state_dir = plan.state_dir();
    if let Err(e) = std::fs::create_dir_all(&state_dir) {
        return Some(Phase::Failed(format!("Couldn't make the worker's folder {}: {e}", state_dir.display())));
    }
    let log = plan.log_path();
    let mut quick_fails = 0u32;
    loop {
        if ctl.stopped.load(Ordering::SeqCst) {
            return None;
        }
        tell(Phase::Preparing("Starting the worker.".into()), None);
        let (since, began) = (SystemTime::now(), Instant::now());
        let child = match sys::spawn(ctl, &runtime, &script, plan, &state_dir, &log) {
            Ok(Some(c)) => c,
            Ok(None) => return None,
            Err(e) => return Some(Phase::Failed(format!("Couldn't start the worker: {e}"))),
        };
        let pid = child.id();
        tell(Phase::Running(pid), None);
        let mut last: Option<Config> = None;
        let exit = sys::watch(ctl, &child, &state_dir, &mut || {
            if let Some(c) = fresh_config(&plan.config_path, since) {
                if last.as_ref() != Some(&c) {
                    last = Some(c.clone());
                    tell(Phase::Running(pid), Some(c));
                }
            }
        });
        let code = match exit {
            sys::Exit::Stopped => return None,
            sys::Exit::Code(code) => code,
        };
        if ctl.stopped.load(Ordering::SeqCst) {
            return None;
        }
        // 0: it left the fleet on purpose (the hub ended this PC's access); 1: it refused its arguments.
        if code == 0 || code == 1 {
            return Some(Phase::Failed(format!("The worker stopped (exit {code}). Its log: {}", log.display())));
        }
        quick_fails = if began.elapsed() < QUICK { quick_fails + 1 } else { 1 };
        if quick_fails >= MAX_QUICK_FAILS {
            return Some(Phase::Failed(format!("The worker keeps stopping (exit {code}). Its log: {}", log.display())));
        }
        tell(Phase::Preparing(format!("The worker stopped (exit {code}); starting it again.")), None);
        if ctl.wake_stop.wait(Duration::from_secs(1 << quick_fails)) {
            return None;
        }
    }
}

/// The worker's config, if a worker on it answers `/status` with its token right now.
fn answering(config_path: &Path) -> Option<Config> {
    let c = Config::load(config_path).ok()?;
    matches!(control::request(c.control_port, &c.control_token, "GET", "/status", None), Ok((200, _))).then_some(c)
}

/// `config.json` with a control port, written at or after `since` (so an old run's stale port is
/// never used).
fn fresh_config(path: &Path, since: SystemTime) -> Option<Config> {
    let modified = std::fs::metadata(path).and_then(|m| m.modified()).ok()?;
    if modified < since {
        return None;
    }
    Config::load(path).ok()
}

// ---- worker.mjs -------------------------------------------------------------------------------------

/// The hub's answer is the compute worker: text, a node script, honouring both the device token
/// and the state dir this app sets.
pub fn check_worker(b: &[u8]) -> Result<(), String> {
    let text = std::str::from_utf8(b).map_err(|_| "it isn't text".to_string())?;
    if !text.starts_with("#!/usr/bin/env node") || !text.contains("COMPUTE_DEVICE_TOKEN") || !text.contains("COMPUTE_WORKER_DIR") {
        return Err("it isn't the compute worker".into());
    }
    Ok(())
}

/// Fetches `<hub>/worker.mjs` into `dir/worker.mjs` (temp file, then rename). When the hub can't
/// be reached or answers badly, the last good copy is used.
pub fn fetch_worker(hub_url: &str, dir: &Path) -> Result<PathBuf, String> {
    let path = dir.join("worker.mjs");
    let got = (|| -> Result<(), String> {
        let hub = Hub::parse(hub_url)?;
        let mut body = Vec::new();
        let code = pairing::get(&hub, "/worker.mjs", MAX_WORKER, "the hub", &mut |b| {
            body.extend_from_slice(b);
            Ok(())
        })?;
        if code != 200 {
            return Err(format!("the hub answered {code}"));
        }
        check_worker(&body)?;
        std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
        let tmp = dir.join("worker.mjs.tmp");
        std::fs::write(&tmp, &body).and_then(|()| std::fs::rename(&tmp, &path)).map_err(|e| format!("couldn't save it: {e}"))
    })();
    match got {
        Ok(()) => Ok(path),
        Err(_) if std::fs::read(&path).is_ok_and(|b| check_worker(&b).is_ok()) => Ok(path),
        Err(e) => Err(format!("Couldn't get the worker from the hub: {e}.")),
    }
}

// ---- The runtime ------------------------------------------------------------------------------------

fn exe(name: &str) -> String {
    format!("{name}{}", std::env::consts::EXE_SUFFIX)
}

/// node.exe's major version, from its file version resource (no process is started).
#[cfg(windows)]
fn node_major(node: &Path) -> Option<u32> {
    sys::file_version_major(node)
}

/// `node --version`'s major, if it runs.
#[cfg(not(windows))]
fn node_major(node: &Path) -> Option<u32> {
    let out = std::process::Command::new(node).arg("--version").stdin(std::process::Stdio::null()).stderr(std::process::Stdio::null()).output().ok()?;
    let v = String::from_utf8_lossy(&out.stdout);
    v.trim().strip_prefix('v')?.split('.').next()?.parse().ok()
}

/// The override, else Node 22+ then Bun on `search`, else the one downloaded before.
pub fn find_runtime(over: Option<&Path>, search: Option<&OsStr>, home: &Path) -> Option<PathBuf> {
    if let Some(p) = over.filter(|p| p.is_file()) {
        return Some(p.to_path_buf());
    }
    if let Some(search) = search {
        let dirs: Vec<PathBuf> = std::env::split_paths(search).collect();
        if let Some(node) = dirs.iter().map(|d| d.join(exe("node"))).find(|n| n.is_file() && node_major(n).is_some_and(|m| m >= MIN_NODE_MAJOR)) {
            return Some(node);
        }
        if let Some(bun) = dirs.iter().map(|d| d.join(exe("bun"))).find(|b| b.is_file()) {
            return Some(bun);
        }
    }
    let cached = home.join("runtime").join(exe("node"));
    cached.is_file().then_some(cached)
}

/// The release (`v24.12.0`) and the SHA-256 of its `win-x64/node.exe`, from a `SHASUMS256.txt`.
pub fn parse_shasums(text: &str) -> Result<(String, String), String> {
    let (mut version, mut sha) = (None, None);
    for line in text.lines() {
        let mut it = line.split_whitespace();
        let (Some(hash), Some(name)) = (it.next(), it.next()) else { continue };
        if name == "win-x64/node.exe" && hash.len() == 64 && hash.bytes().all(|b| b.is_ascii_hexdigit()) {
            sha = Some(hash.to_ascii_lowercase());
        }
        if let Some(v) = name.strip_prefix("node-").and_then(|r| r.strip_suffix("-win-x64.zip")) {
            version = Some(v.to_string());
        }
    }
    let version = version.filter(|v| v.len() <= 20 && v.starts_with('v') && v[1..].split('.').count() == 3 && v[1..].split('.').all(|p| !p.is_empty() && p.bytes().all(|b| b.is_ascii_digit())));
    match (version, sha) {
        (Some(v), Some(s)) => Ok((v, s)),
        _ => Err("nodejs.org's checksum list had no Windows node.exe".into()),
    }
}

/// Downloads the official `node.exe` into `<home>\runtime\` once, kept only if its SHA-256
/// matches the release's published list.
#[cfg(windows)]
pub fn download_node(home: &Path, stopped: &AtomicBool, say: &dyn Fn(&str)) -> Result<PathBuf, String> {
    use std::io::Write;
    let org = Hub { secure: true, host: "nodejs.org".into(), port: 443 };
    let mut sums = Vec::new();
    let code = pairing::get(&org, &format!("/dist/{NODE_LINE}/SHASUMS256.txt"), 64 * 1024, "nodejs.org", &mut |b| {
        sums.extend_from_slice(b);
        Ok(())
    })?;
    if code != 200 {
        return Err(format!("nodejs.org answered {code}"));
    }
    let (version, want) = parse_shasums(&String::from_utf8_lossy(&sums))?;
    say(&version);
    let dir = home.join("runtime");
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let (tmp, path) = (dir.join("node.exe.download"), dir.join("node.exe"));
    let mut file = std::fs::File::create(&tmp).map_err(|e| e.to_string())?;
    let mut hash = sys::Sha256::new()?;
    let got = pairing::get(&org, &format!("/dist/{version}/win-x64/node.exe"), MAX_NODE, "nodejs.org", &mut |b| {
        if stopped.load(Ordering::SeqCst) {
            return Err("stopped".into());
        }
        hash.update(b)?;
        file.write_all(b).map_err(|e| e.to_string())
    });
    let kept = match got {
        Ok(200) => match hash.finish_hex()? {
            have if have == want => file.sync_all().map_err(|e| e.to_string()),
            _ => Err(format!("node.exe {version} didn't match nodejs.org's SHA-256, so it wasn't kept")),
        },
        Ok(c) => Err(format!("nodejs.org answered {c}")),
        Err(e) => Err(e),
    };
    drop(file);
    match kept.and_then(|()| std::fs::rename(&tmp, &path).map_err(|e| e.to_string())) {
        Ok(()) => Ok(path),
        Err(e) => {
            let _ = std::fs::remove_file(&tmp);
            Err(e)
        }
    }
}

#[cfg(not(windows))]
pub fn download_node(_home: &Path, _stopped: &AtomicBool, _say: &dyn Fn(&str)) -> Result<PathBuf, String> {
    Err("install Node.js 22 or newer (the download is Windows-only)".into())
}

// ---- The OS side ------------------------------------------------------------------------------------

#[cfg(windows)]
pub mod sys {
    use std::ffi::{OsStr, OsString, c_void};
    use std::os::windows::ffi::OsStrExt;
    use std::os::windows::io::IntoRawHandle;
    use std::path::Path;
    use std::sync::atomic::Ordering;
    use std::time::Duration;

    use super::{Ctl, Plan};

    type Handle = *mut c_void;

    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    const CREATE_SUSPENDED: u32 = 0x4;
    const CREATE_UNICODE_ENVIRONMENT: u32 = 0x400;
    const EXTENDED_STARTUPINFO_PRESENT: u32 = 0x0008_0000;
    const STARTF_USESTDHANDLES: u32 = 0x100;
    const HANDLE_FLAG_INHERIT: u32 = 0x1;
    const ATTRIBUTE_HANDLE_LIST: usize = 0x0002_0002;
    const JOB_EXTENDED_LIMITS: i32 = 9;
    const JOB_PROCESS_ID_LIST: i32 = 3;
    const KILL_ON_JOB_CLOSE: u32 = 0x2000;
    const SYNCHRONIZE: u32 = 0x0010_0000;
    const INFINITE: u32 = u32::MAX;
    const WAIT_TIMEOUT: u32 = 0x102;
    const NOTIFY_FILE_NAME: u32 = 0x1;
    const NOTIFY_LAST_WRITE: u32 = 0x10;
    const INVALID: Handle = -1isize as Handle;

    #[repr(C)]
    #[derive(Default)]
    struct BasicLimits {
        per_process_user_time: i64,
        per_job_user_time: i64,
        flags: u32,
        min_ws: usize,
        max_ws: usize,
        active_processes: u32,
        affinity: usize,
        priority_class: u32,
        scheduling_class: u32,
    }

    #[repr(C)]
    #[derive(Default)]
    struct ExtendedLimits {
        basic: BasicLimits,
        io: [u64; 6],
        process_memory: usize,
        job_memory: usize,
        peak_process_memory: usize,
        peak_job_memory: usize,
    }

    #[repr(C)]
    struct PidList {
        assigned: u32,
        listed: u32,
        ids: [usize; 64],
    }

    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn CreateJobObjectW(attrs: *const c_void, name: *const u16) -> Handle;
        fn SetInformationJobObject(job: Handle, class: i32, info: *const c_void, len: u32) -> i32;
        fn QueryInformationJobObject(job: Handle, class: i32, info: *mut c_void, len: u32, ret: *mut u32) -> i32;
        fn AssignProcessToJobObject(job: Handle, process: Handle) -> i32;
        fn TerminateJobObject(job: Handle, code: u32) -> i32;
        fn CloseHandle(h: Handle) -> i32;
        fn OpenProcess(access: u32, inherit: i32, pid: u32) -> Handle;
        fn WaitForSingleObject(h: Handle, ms: u32) -> u32;
        fn WaitForMultipleObjects(n: u32, handles: *const Handle, all: i32, ms: u32) -> u32;
        fn CreateEventW(attrs: *const c_void, manual: i32, initial: i32, name: *const u16) -> Handle;
        fn SetEvent(h: Handle) -> i32;
        fn FindFirstChangeNotificationW(path: *const u16, subtree: i32, filter: u32) -> Handle;
        fn FindNextChangeNotification(h: Handle) -> i32;
        fn FindCloseChangeNotification(h: Handle) -> i32;
        fn GetLastError() -> u32;
        fn GetExitCodeProcess(process: Handle, code: *mut u32) -> i32;
        fn ResumeThread(thread: Handle) -> u32;
        fn SetHandleInformation(h: Handle, mask: u32, flags: u32) -> i32;
        fn InitializeProcThreadAttributeList(list: *mut c_void, count: u32, flags: u32, size: *mut usize) -> i32;
        fn UpdateProcThreadAttribute(list: *mut c_void, flags: u32, attribute: usize, value: *const c_void, size: usize, previous: *mut c_void, ret: *mut usize) -> i32;
        fn DeleteProcThreadAttributeList(list: *mut c_void);
        fn CreateProcessW(
            app: *const u16,
            cmdline: *mut u16,
            process_attrs: *const c_void,
            thread_attrs: *const c_void,
            inherit: i32,
            flags: u32,
            env: *const c_void,
            cwd: *const u16,
            startup: *const StartupInfoEx,
            info: *mut ProcessInformation,
        ) -> i32;
    }

    #[repr(C)]
    struct StartupInfoEx {
        cb: u32,
        reserved: *mut u16,
        desktop: *mut u16,
        title: *mut u16,
        geometry: [u32; 7],
        flags: u32,
        show_window: u16,
        reserved2_len: u16,
        reserved2: *mut u8,
        stdin: Handle,
        stdout: Handle,
        stderr: Handle,
        attributes: *mut c_void,
    }

    #[repr(C)]
    struct ProcessInformation {
        process: Handle,
        thread: Handle,
        pid: u32,
        tid: u32,
    }
    #[link(name = "bcrypt")]
    unsafe extern "system" {
        fn BCryptCreateHash(alg: Handle, hash: *mut Handle, object: *mut u8, object_len: u32, secret: *const u8, secret_len: u32, flags: u32) -> i32;
        fn BCryptHashData(hash: Handle, input: *const u8, len: u32, flags: u32) -> i32;
        fn BCryptFinishHash(hash: Handle, out: *mut u8, len: u32, flags: u32) -> i32;
        fn BCryptDestroyHash(hash: Handle) -> i32;
    }
    /// Windows 10's pseudo-handle for SHA-256: no provider to open.
    const SHA256_ALG: Handle = 0x41 as Handle;

    fn last_error() -> u32 {
        // SAFETY: reads this thread's last error.
        unsafe { GetLastError() }
    }

    /// A kill-on-close Job Object: closing the last handle (this app exiting, even by a crash)
    /// kills every process in it.
    pub struct Job(Handle);

    // SAFETY: a kernel handle; the Job is only ever used behind a Mutex.
    unsafe impl Send for Job {}

    impl Job {
        fn new() -> Result<Job, String> {
            // SAFETY: plain Win32 calls on a handle this function owns.
            unsafe {
                let h = CreateJobObjectW(std::ptr::null(), std::ptr::null());
                if h.is_null() {
                    return Err(format!("CreateJobObject failed ({})", last_error()));
                }
                let job = Job(h);
                let mut info = ExtendedLimits::default();
                info.basic.flags = KILL_ON_JOB_CLOSE;
                if SetInformationJobObject(h, JOB_EXTENDED_LIMITS, (&info as *const ExtendedLimits).cast(), std::mem::size_of::<ExtendedLimits>() as u32) == 0 {
                    return Err(format!("the Job Object refused kill-on-close ({})", last_error()));
                }
                Ok(job)
            }
        }

        /// Ends every process in the job and waits up to `wait` for them to be gone.
        pub fn kill_and_wait(self, wait: Duration) {
            // SAFETY: `self.0` is a live job handle; process handles are opened and closed here.
            unsafe {
                let mut list = PidList { assigned: 0, listed: 0, ids: [0; 64] };
                let listed = QueryInformationJobObject(self.0, JOB_PROCESS_ID_LIST, (&mut list as *mut PidList).cast(), std::mem::size_of::<PidList>() as u32, std::ptr::null_mut()) != 0;
                let procs: Vec<Handle> = if listed { list.ids[..list.listed as usize].iter().map(|&pid| OpenProcess(SYNCHRONIZE, 0, pid as u32)).filter(|h| !h.is_null()).collect() } else { Vec::new() };
                TerminateJobObject(self.0, 1);
                if !procs.is_empty() {
                    WaitForMultipleObjects(procs.len() as u32, procs.as_ptr(), 1, wait.as_millis() as u32);
                }
                for h in procs {
                    CloseHandle(h);
                }
            }
        }
    }

    impl Drop for Job {
        fn drop(&mut self) {
            // SAFETY: closed once; kill-on-close ends anything still in it.
            unsafe { CloseHandle(self.0) };
        }
    }

    /// A manual-reset event: `set` once, every `wait` after returns at once.
    pub struct Event(Handle);

    // SAFETY: a kernel event handle, safe to signal and wait on from any thread.
    unsafe impl Send for Event {}
    unsafe impl Sync for Event {}

    impl Event {
        pub fn new() -> Event {
            // SAFETY: an unnamed event with default security.
            Event(unsafe { CreateEventW(std::ptr::null(), 1, 0, std::ptr::null()) })
        }

        pub fn set(&self) {
            // SAFETY: a live event handle.
            unsafe { SetEvent(self.0) };
        }

        /// True when set (now or within `d`).
        pub fn wait(&self, d: Duration) -> bool {
            // SAFETY: a live event handle.
            unsafe { WaitForSingleObject(self.0, d.as_millis() as u32) != WAIT_TIMEOUT }
        }
    }

    impl Drop for Event {
        fn drop(&mut self) {
            // SAFETY: closed once.
            unsafe { CloseHandle(self.0) };
        }
    }

    /// A kernel handle closed on drop.
    struct Owned(Handle);

    impl Drop for Owned {
        fn drop(&mut self) {
            if !self.0.is_null() && self.0 != INVALID {
                // SAFETY: closed once.
                unsafe { CloseHandle(self.0) };
            }
        }
    }

    /// The worker process this app started.
    pub struct Process {
        handle: Owned,
        pid: u32,
    }

    impl Process {
        pub fn id(&self) -> u32 {
            self.pid
        }
    }

    fn wide(s: &OsStr) -> Vec<u16> {
        s.encode_wide().chain(Some(0)).collect()
    }

    /// One argument as `CommandLineToArgvW` (and Node's own parser) reads it back.
    fn quote(arg: &OsStr, out: &mut Vec<u16>) {
        let a: Vec<u16> = arg.encode_wide().collect();
        let plain = !a.is_empty() && !a.iter().any(|&c| c == b' ' as u16 || c == b'\t' as u16 || c == b'"' as u16);
        if plain {
            out.extend_from_slice(&a);
            return;
        }
        out.push(b'"' as u16);
        let mut slashes = 0;
        for &c in &a {
            if c == b'\\' as u16 {
                slashes += 1;
            } else {
                if c == b'"' as u16 {
                    out.extend(std::iter::repeat_n(b'\\' as u16, slashes + 1));
                }
                slashes = 0;
            }
            out.push(c);
        }
        out.extend(std::iter::repeat_n(b'\\' as u16, slashes));
        out.push(b'"' as u16);
    }

    /// This app's environment minus other fleet tokens, plus `extra`, as a sorted UTF-16 block.
    fn env_block(extra: &[(&str, &OsStr)]) -> Vec<u16> {
        let drop = [
            "COMPUTE_TOKEN",
            "COMPUTE_INVITE_TOKEN",
            "COMPUTE_EPHEMERAL",
            "COMPUTE_DEVICE_TOKEN",
            "COMPUTE_WORKER_DIR",
            "COMPUTE_HOST_ACCESS_UNTIL_MS",
            "COMPUTE_HOST_ACCESS_DURATION_MS",
            "COMPUTE_HOST_ACCESS_AUTO_REVOKE",
        ];
        let mut vars: Vec<(OsString, OsString)> = std::env::vars_os().filter(|(k, _)| !drop.iter().any(|d| k.eq_ignore_ascii_case(d))).collect();
        vars.extend(extra.iter().map(|(k, v)| (OsString::from(k), v.to_os_string())));
        vars.sort_by_key(|(k, _)| k.to_ascii_uppercase());
        let mut block = Vec::new();
        for (k, v) in vars {
            block.extend(k.encode_wide());
            block.push(b'=' as u16);
            block.extend(v.encode_wide());
            block.push(0);
        }
        block.push(0);
        block
    }

    /// A handle the child may inherit (and only through the explicit handle list).
    fn inheritable(f: std::fs::File) -> Result<Owned, String> {
        let h = Owned(f.into_raw_handle() as Handle);
        // SAFETY: a live file handle we own.
        if unsafe { SetHandleInformation(h.0, HANDLE_FLAG_INHERIT, HANDLE_FLAG_INHERIT) } == 0 {
            return Err(format!("couldn't hand it its log ({})", last_error()));
        }
        Ok(h)
    }

    /// Starts the worker suspended, puts it in a fresh kill-on-close Job Object, then lets it run,
    /// so not one instruction of it (or any child) runs outside the job. It inherits exactly its
    /// stdin (NUL) and log handles, nothing else this app has open (sockets, files). The token is
    /// only in its environment block, built here in memory and zeroed after. None: stopped first.
    pub fn spawn(ctl: &Ctl, runtime: &Path, script: &Path, plan: &Plan, state_dir: &Path, log: &Path) -> Result<Option<Process>, String> {
        let mut slot = ctl.job.lock().unwrap_or_else(|e| e.into_inner());
        if ctl.stopped.load(Ordering::SeqCst) {
            return Ok(None);
        }
        if let Some(dir) = log.parent() {
            std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
        }
        let out = std::fs::File::create(log).map_err(|e| format!("couldn't open its log: {e}"))?;
        let err = inheritable(out.try_clone().map_err(|e| e.to_string())?)?;
        let out = inheritable(out)?;
        let null = inheritable(std::fs::File::open("NUL").map_err(|e| e.to_string())?)?;

        let mut cmdline = Vec::new();
        quote(runtime.as_os_str(), &mut cmdline);
        for a in std::iter::once(script.as_os_str().to_os_string()).chain(plan.args().into_iter().map(OsString::from)) {
            cmdline.push(b' ' as u16);
            quote(&a, &mut cmdline);
        }
        cmdline.push(0);
        let token = OsString::from(&plan.pairing.device_token);
        let mut owned_extra: Vec<(&str, OsString)> = vec![
            ("COMPUTE_DEVICE_TOKEN", token),
            ("COMPUTE_WORKER_DIR", state_dir.as_os_str().to_os_string()),
        ];
        let now_ms = crate::pairing::now_ms();
        if let Some(rem_ms) = plan.pairing.host_access_remaining_ms(now_ms) {
            if let Some(until_ms) = plan.pairing.host_access_expires_at_ms {
                owned_extra.push(("COMPUTE_HOST_ACCESS_UNTIL_MS", OsString::from((until_ms.round() as i64).to_string())));
                owned_extra.push(("COMPUTE_HOST_ACCESS_DURATION_MS", OsString::from(rem_ms.to_string())));
                owned_extra.push(("COMPUTE_HOST_ACCESS_AUTO_REVOKE", OsString::from(if plan.pairing.host_access_auto_revoke { "1" } else { "0" })));
            }
        }
        let extra_refs: Vec<(&str, &OsStr)> = owned_extra.iter().map(|(k, v)| (*k, v.as_os_str())).collect();
        let mut env = env_block(&extra_refs);
        let (app, cwd) = (wide(runtime.as_os_str()), wide(state_dir.as_os_str()));
        let handles = [null.0, out.0, err.0];

        // SAFETY: the attribute list lives in `list` (sized by the first call) until deleted below;
        // every pointer passed to CreateProcessW outlives the call.
        let started = unsafe {
            let mut size = 0usize;
            InitializeProcThreadAttributeList(std::ptr::null_mut(), 1, 0, &mut size);
            let mut list = vec![0u8; size];
            let lp = list.as_mut_ptr().cast::<c_void>();
            if InitializeProcThreadAttributeList(lp, 1, 0, &mut size) == 0 {
                return Err(format!("couldn't prepare its start ({})", last_error()));
            }
            let mut info = ProcessInformation { process: std::ptr::null_mut(), thread: std::ptr::null_mut(), pid: 0, tid: 0 };
            let ok = UpdateProcThreadAttribute(lp, 0, ATTRIBUTE_HANDLE_LIST, handles.as_ptr().cast(), std::mem::size_of_val(&handles), std::ptr::null_mut(), std::ptr::null_mut()) != 0 && {
                let si = StartupInfoEx {
                    cb: std::mem::size_of::<StartupInfoEx>() as u32,
                    reserved: std::ptr::null_mut(),
                    desktop: std::ptr::null_mut(),
                    title: std::ptr::null_mut(),
                    geometry: [0; 7],
                    flags: STARTF_USESTDHANDLES,
                    show_window: 0,
                    reserved2_len: 0,
                    reserved2: std::ptr::null_mut(),
                    stdin: null.0,
                    stdout: out.0,
                    stderr: err.0,
                    attributes: lp,
                };
                let flags = CREATE_NO_WINDOW | CREATE_SUSPENDED | CREATE_UNICODE_ENVIRONMENT | EXTENDED_STARTUPINFO_PRESENT;
                CreateProcessW(app.as_ptr(), cmdline.as_mut_ptr(), std::ptr::null(), std::ptr::null(), 1, flags, env.as_ptr().cast(), cwd.as_ptr(), &si, &mut info) != 0
            };
            let why = last_error();
            DeleteProcThreadAttributeList(lp);
            if ok { Ok(info) } else { Err(why) }
        };
        for c in env.iter_mut() {
            // SAFETY: a plain write through a valid &mut, kept by volatile.
            unsafe { std::ptr::write_volatile(c, 0) };
        }
        let info = started.map_err(|e| format!("{}: Windows error {e}", runtime.display()))?;
        let (process, thread) = (Owned(info.process), Owned(info.thread));
        let joined = Job::new().and_then(|job| {
            // SAFETY: `process` is the live, suspended child; `job` is ours.
            if unsafe { AssignProcessToJobObject(job.0, process.0) } == 0 {
                return Err(format!("couldn't put it in a Job Object ({})", last_error()));
            }
            // SAFETY: the child's only thread, still suspended.
            if unsafe { ResumeThread(thread.0) } == u32::MAX {
                return Err(format!("couldn't resume it ({})", last_error()));
            }
            Ok(job)
        });
        match joined {
            Ok(job) => {
                *slot = Some(job);
                Ok(Some(Process { handle: process, pid: info.pid }))
            }
            Err(e) => {
                // SAFETY: the child we just made, which never ran.
                unsafe { TerminateProcess(process.0, 1) };
                Err(e)
            }
        }
    }

    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn TerminateProcess(process: Handle, code: u32) -> i32;
    }
    #[link(name = "version")]
    unsafe extern "system" {
        fn GetFileVersionInfoSizeW(file: *const u16, handle: *mut u32) -> u32;
        fn GetFileVersionInfoW(file: *const u16, handle: u32, len: u32, data: *mut c_void) -> i32;
        fn VerQueryValueW(block: *const c_void, sub: *const u16, buffer: *mut *mut c_void, len: *mut u32) -> i32;
    }

    /// The major part of an exe's file version (node.exe 24.12.0 says 24). None: no version.
    pub fn file_version_major(exe: &Path) -> Option<u32> {
        let path = wide(exe.as_os_str());
        // SAFETY: `data` is sized by the first call; VerQueryValueW points into it, and the fixed
        // info it returns (`len` bytes) is read before `data` goes away.
        unsafe {
            let size = GetFileVersionInfoSizeW(path.as_ptr(), std::ptr::null_mut());
            if size == 0 {
                return None;
            }
            let mut data = vec![0u8; size as usize];
            if GetFileVersionInfoW(path.as_ptr(), 0, size, data.as_mut_ptr().cast()) == 0 {
                return None;
            }
            let root = wide(OsStr::new("\\"));
            let (mut info, mut len) = (std::ptr::null_mut::<c_void>(), 0u32);
            if VerQueryValueW(data.as_ptr().cast(), root.as_ptr(), &mut info, &mut len) == 0 || info.is_null() || (len as usize) < 16 {
                return None;
            }
            // VS_FIXEDFILEINFO: signature, struct version, then FileVersionMS (major << 16 | minor).
            let fixed = info.cast::<u32>();
            (*fixed == 0xFEEF_04BD).then(|| *fixed.add(2) >> 16)
        }
    }

    pub enum Exit {
        Stopped,
        Code(i32),
    }

    /// Calls `changed` now and on every change in `dir`, until the worker exits or a stop is
    /// asked for. Woken only by those events, never by a timer.
    pub fn watch(ctl: &Ctl, child: &Process, dir: &Path, changed: &mut dyn FnMut()) -> Exit {
        let path = wide(dir.as_os_str());
        // SAFETY: a NUL-terminated path; the handle is closed below.
        let notify = unsafe { FindFirstChangeNotificationW(path.as_ptr(), 0, NOTIFY_FILE_NAME | NOTIFY_LAST_WRITE) };
        let process = child.handle.0;
        let exit = loop {
            changed();
            let handles = [process, ctl.wake_stop.0, notify];
            let n = if notify == INVALID { 2 } else { 3 };
            // Without a change handle (a folder Windows can't watch), check again every 250 ms.
            let ms = if notify == INVALID { 250 } else { INFINITE };
            // SAFETY: `n` live handles.
            match unsafe { WaitForMultipleObjects(n, handles.as_ptr(), 0, ms) } {
                0 => {
                    changed();
                    let mut code = 0u32;
                    // SAFETY: the exited process's handle.
                    unsafe { GetExitCodeProcess(process, &mut code) };
                    break Exit::Code(code as i32);
                }
                1 => break Exit::Stopped,
                2 => {
                    // SAFETY: the live change handle.
                    unsafe { FindNextChangeNotification(notify) };
                }
                WAIT_TIMEOUT => {}
                _ => break Exit::Stopped,
            }
        };
        if notify != INVALID {
            // SAFETY: closed once.
            unsafe { FindCloseChangeNotification(notify) };
        }
        exit
    }

    /// SHA-256 through Windows' CNG (bcrypt.dll), fed in pieces.
    pub struct Sha256(Handle);

    impl Sha256 {
        pub fn new() -> Result<Sha256, String> {
            let mut h: Handle = std::ptr::null_mut();
            // SAFETY: the SHA-256 pseudo-handle; CNG allocates the hash object itself.
            let rc = unsafe { BCryptCreateHash(SHA256_ALG, &mut h, std::ptr::null_mut(), 0, std::ptr::null(), 0, 0) };
            if rc < 0 { Err(format!("SHA-256 isn't available ({rc:#x})")) } else { Ok(Sha256(h)) }
        }

        pub fn update(&mut self, b: &[u8]) -> Result<(), String> {
            // SAFETY: a live hash handle; `b` is read only.
            let rc = unsafe { BCryptHashData(self.0, b.as_ptr(), b.len() as u32, 0) };
            if rc < 0 { Err(format!("hashing failed ({rc:#x})")) } else { Ok(()) }
        }

        pub fn finish_hex(self) -> Result<String, String> {
            let mut out = [0u8; 32];
            // SAFETY: a live hash handle and a 32-byte buffer.
            let rc = unsafe { BCryptFinishHash(self.0, out.as_mut_ptr(), 32, 0) };
            if rc < 0 {
                return Err(format!("hashing failed ({rc:#x})"));
            }
            Ok(out.iter().map(|b| format!("{b:02x}")).collect())
        }
    }

    impl Drop for Sha256 {
        fn drop(&mut self) {
            // SAFETY: destroyed once.
            unsafe { BCryptDestroyHash(self.0) };
        }
    }

    /// A process to wait on (tests: proof that nothing survives).
    #[cfg(test)]
    pub struct Proc(Handle);

    #[cfg(test)]
    impl Proc {
        pub fn open(pid: u32) -> Option<Proc> {
            // SAFETY: opened for waiting only; closed on drop.
            let h = unsafe { OpenProcess(SYNCHRONIZE, 0, pid) };
            (!h.is_null()).then_some(Proc(h))
        }

        /// True once the process has exited (within `d`).
        pub fn exited_within(&self, d: Duration) -> bool {
            // SAFETY: a live process handle.
            unsafe { WaitForSingleObject(self.0, d.as_millis() as u32) == 0 }
        }
    }

    #[cfg(test)]
    impl Drop for Proc {
        fn drop(&mut self) {
            // SAFETY: closed once.
            unsafe { CloseHandle(self.0) };
        }
    }
}

/// Elsewhere the window still works with a worker started by hand; it never starts one itself.
#[cfg(not(windows))]
#[allow(dead_code)]
pub mod sys {
    use std::path::Path;
    use std::sync::{Condvar, Mutex};
    use std::time::Duration;

    use super::{Ctl, Plan};

    pub struct Job;

    impl Job {
        pub fn kill_and_wait(self, _wait: Duration) {}
    }

    pub struct Event(Mutex<bool>, Condvar);

    impl Event {
        pub fn new() -> Event {
            Event(Mutex::new(false), Condvar::new())
        }

        pub fn set(&self) {
            *self.0.lock().unwrap() = true;
            self.1.notify_all();
        }

        pub fn wait(&self, d: Duration) -> bool {
            let g = self.0.lock().unwrap();
            *self.1.wait_timeout_while(g, d, |set| !*set).unwrap().0
        }
    }

    pub enum Exit {
        Stopped,
        Code(i32),
    }

    pub struct Process;

    impl Process {
        pub fn id(&self) -> u32 {
            0
        }
    }

    pub fn spawn(_ctl: &Ctl, _runtime: &Path, _script: &Path, _plan: &Plan, _state_dir: &Path, _log: &Path) -> Result<Option<Process>, String> {
        Err("Compute Give starts the worker by itself only on Windows; start compute-worker.mjs by hand".into())
    }

    pub fn watch(_ctl: &Ctl, _child: &Process, _dir: &Path, _changed: &mut dyn FnMut()) -> Exit {
        Exit::Stopped
    }
}
