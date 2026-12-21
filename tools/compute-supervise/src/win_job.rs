#![cfg(windows)]

use std::collections::{HashMap, HashSet};
use std::ffi::{c_void, OsStr, OsString};
use std::fs::{File, OpenOptions};
use std::io::{self, BufRead, BufReader, Read, Write};
use std::os::windows::ffi::{OsStrExt, OsStringExt};
use std::os::windows::io::FromRawHandle;
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use regex::Regex;

use crate::b64;
use crate::direct::{build_win_cmdline, plan_direct_exec, quote_win_arg};
use crate::sieve::Sieve;
use crate::stack::{format_stack_human, is_wrapper_shell, sample_process_stacks, StackReport};

type Handle = *mut c_void;
type Bool = i32;
type Dword = u32;

const INVALID_HANDLE_VALUE: Handle = -1isize as Handle;
const JOB_OBJECT_BASIC_PROCESS_ID_LIST: i32 = 3;
const JOB_OBJECT_ASSOCIATE_COMPLETION_PORT_INFORMATION: i32 = 7;
const JOB_OBJECT_BASIC_AND_IO_ACCOUNTING_INFORMATION: i32 = 8;
const JOB_OBJECT_EXTENDED_LIMIT_INFORMATION: i32 = 9;
const JOB_OBJECT_CPU_RATE_CONTROL_INFORMATION: i32 = 15;

const JOB_OBJECT_LIMIT_PRIORITY_CLASS: u32 = 0x0000_0020;
const JOB_OBJECT_LIMIT_JOB_MEMORY: u32 = 0x0000_0200;
const JOB_OBJECT_LIMIT_DIE_ON_UNHANDLED_EXCEPTION: u32 = 0x0000_0400;
const JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE: u32 = 0x0000_2000;
const JOB_OBJECT_CPU_RATE_CONTROL_ENABLE: u32 = 0x0000_0001;
const JOB_OBJECT_CPU_RATE_CONTROL_HARD_CAP: u32 = 0x0000_0004;

const JOB_OBJECT_MSG_ACTIVE_PROCESS_ZERO: u32 = 4;
const JOB_OBJECT_MSG_NEW_PROCESS: u32 = 6;
const JOB_OBJECT_MSG_ABNORMAL_EXIT_PROCESS: u32 = 8;

const CREATE_SUSPENDED: u32 = 0x0000_0004;
const CREATE_NO_WINDOW: u32 = 0x0800_0000;
const CREATE_UNICODE_ENVIRONMENT: u32 = 0x0000_0400;
const NORMAL_PRIORITY_CLASS: u32 = 0x0000_0020;
const BELOW_NORMAL_PRIORITY_CLASS: u32 = 0x0000_4000;

const PROCESS_IO_PRIORITY: i32 = 33;
const IO_PRIORITY_LOW: i32 = 1;
const STARTF_USESTDHANDLES: u32 = 0x0000_0100;
const HANDLE_FLAG_INHERIT: u32 = 0x0000_0001;
const PROCESS_SET_INFORMATION: u32 = 0x0200;
const PROCESS_QUERY_LIMITED_INFORMATION: u32 = 0x1000;
const SYNCHRONIZE: u32 = 0x0010_0000;
const SEM_FAILCRITICALERRORS: u32 = 0x0001;
const SEM_NOGPFAULTERRORBOX: u32 = 0x0002;
const TH32CS_SNAPPROCESS: u32 = 0x0000_0002;
const WAIT_OBJECT_0: u32 = 0;
const INFINITE: u32 = 0xFFFF_FFFF;

const KILL_KEY: usize = usize::MAX - 1; // -2
const ROOT_KEY: usize = usize::MAX - 2; // -3
const SAMPLE_KEY: usize = usize::MAX - 3; // -4

#[repr(C)]
#[derive(Clone, Copy, Default)]
struct JobObjectBasicLimitInformation {
    per_process_user_time_limit: i64,
    per_job_user_time_limit: i64,
    limit_flags: u32,
    minimum_working_set_size: usize,
    maximum_working_set_size: usize,
    active_process_limit: u32,
    affinity: usize,
    priority_class: u32,
    scheduling_class: u32,
}

#[repr(C)]
#[derive(Clone, Copy, Default)]
struct IoCounters {
    read_operation_count: u64,
    write_operation_count: u64,
    other_operation_count: u64,
    read_transfer_count: u64,
    write_transfer_count: u64,
    other_transfer_count: u64,
}

#[repr(C)]
#[derive(Clone, Copy, Default)]
struct JobObjectExtendedLimitInformation {
    basic_limit_information: JobObjectBasicLimitInformation,
    io_info: IoCounters,
    process_memory_limit: usize,
    job_memory_limit: usize,
    peak_process_memory_used: usize,
    peak_job_memory_used: usize,
}

#[repr(C)]
#[derive(Clone, Copy, Default)]
struct JobObjectCpuRateControlInformation {
    control_flags: u32,
    cpu_rate: u32,
}

#[repr(C)]
#[derive(Clone, Copy)]
struct JobObjectAssociateCompletionPort {
    completion_key: Handle,
    completion_port: Handle,
}

#[repr(C)]
#[derive(Clone, Copy, Default)]
struct JobObjectBasicAndIoAccountingInformation {
    total_user_time: i64,
    total_kernel_time: i64,
    this_period_total_user_time: i64,
    this_period_total_kernel_time: i64,
    total_page_fault_count: u32,
    total_processes: u32,
    active_processes: u32,
    total_terminated_processes: u32,
    io_info: IoCounters,
}

#[repr(C)]
struct JobObjectBasicProcessIdList {
    number_of_assigned_processes: u32,
    number_of_process_ids_in_list: u32,
    process_id_list: [usize; 4096],
}

#[repr(C)]
#[derive(Default)]
struct ProcessMemoryCounters {
    cb: u32,
    page_fault_count: u32,
    peak_working_set_size: usize,
    working_set_size: usize,
    quota_peak_paged_pool_usage: usize,
    quota_paged_pool_usage: usize,
    quota_peak_non_paged_pool_usage: usize,
    quota_non_paged_pool_usage: usize,
    pagefile_usage: usize,
    peak_pagefile_usage: usize,
}

#[repr(C)]
struct StartupInfoW {
    cb: u32,
    lp_reserved: *mut u16,
    lp_desktop: *mut u16,
    lp_title: *mut u16,
    dw_x: u32,
    dw_y: u32,
    dw_x_size: u32,
    dw_y_size: u32,
    dw_x_count_chars: u32,
    dw_y_count_chars: u32,
    dw_fill_attribute: u32,
    dw_flags: u32,
    w_show_window: u16,
    cb_reserved2: u16,
    lp_reserved2: *mut u8,
    h_std_input: Handle,
    h_std_output: Handle,
    h_std_error: Handle,
}

impl Default for StartupInfoW {
    fn default() -> Self {
        unsafe { std::mem::zeroed() }
    }
}

#[repr(C)]
#[derive(Default)]
struct ProcessInformation {
    h_process: Handle,
    h_thread: Handle,
    dw_process_id: u32,
    dw_thread_id: u32,
}

#[repr(C)]
struct SecurityAttributes {
    n_length: u32,
    lp_security_descriptor: Handle,
    b_inherit_handle: Bool,
}

#[repr(C)]
struct ProcessEntry32W {
    dw_size: u32,
    cnt_usage: u32,
    th32_process_id: u32,
    th32_default_heap_id: usize,
    th32_module_id: u32,
    cnt_threads: u32,
    th32_parent_process_id: u32,
    pc_pri_class_base: i32,
    dw_flags: u32,
    sz_exe_file: [u16; 260],
}

#[repr(C)]
#[derive(Clone, Copy, Default)]
struct FileTime {
    low: u32,
    high: u32,
}

impl FileTime {
    fn to_i64(self) -> i64 {
        (((self.high as u64) << 32) | (self.low as u64)) as i64
    }
}

#[link(name = "kernel32")]
extern "system" {
    fn CreateJobObjectW(attrs: Handle, name: *const u16) -> Handle;
    fn SetInformationJobObject(job: Handle, info_class: i32, info: *const c_void, cb: u32) -> Bool;
    fn QueryInformationJobObject(
        job: Handle,
        info_class: i32,
        info: *mut c_void,
        cb: u32,
        ret_len: *mut u32,
    ) -> Bool;
    fn AssignProcessToJobObject(job: Handle, process: Handle) -> Bool;
    fn TerminateJobObject(job: Handle, exit_code: u32) -> Bool;
    fn CreateIoCompletionPort(
        file_handle: Handle,
        existing_port: Handle,
        key: usize,
        threads: u32,
    ) -> Handle;
    fn GetQueuedCompletionStatus(
        port: Handle,
        bytes: *mut u32,
        key: *mut usize,
        overlapped: *mut usize,
        ms: u32,
    ) -> Bool;
    fn PostQueuedCompletionStatus(
        port: Handle,
        bytes: u32,
        key: usize,
        overlapped: usize,
    ) -> Bool;
    fn CreateProcessW(
        app: *const u16,
        cmd_line: *mut u16,
        proc_attr: Handle,
        thread_attr: Handle,
        inherit: Bool,
        flags: u32,
        env: *const c_void,
        cwd: *const u16,
        si: *mut StartupInfoW,
        pi: *mut ProcessInformation,
    ) -> Bool;
    fn CreateFileW(
        name: *const u16,
        access: u32,
        share: u32,
        sa: *mut SecurityAttributes,
        disposition: u32,
        flags: u32,
        template: Handle,
    ) -> Handle;
    fn CreatePipe(
        read: *mut Handle,
        write: *mut Handle,
        sa: *mut SecurityAttributes,
        size: u32,
    ) -> Bool;
    fn ResumeThread(thread: Handle) -> u32;
    fn WaitForSingleObject(h: Handle, ms: u32) -> u32;
    fn WaitForMultipleObjects(count: u32, handles: *const Handle, wait_all: Bool, ms: u32) -> u32;
    fn GetExitCodeProcess(h: Handle, code: *mut u32) -> Bool;
    fn TerminateProcess(h: Handle, code: u32) -> Bool;
    fn OpenProcess(access: u32, inherit: Bool, pid: u32) -> Handle;
    fn QueryFullProcessImageNameW(
        h: Handle,
        flags: u32,
        name: *mut u16,
        size: *mut u32,
    ) -> Bool;
    fn GetPriorityClass(h: Handle) -> u32;
    fn CloseHandle(h: Handle) -> Bool;
    fn GetStdHandle(which: i32) -> Handle;
    fn GetStartupInfoW(startup: *mut StartupInfoW);
    fn SetHandleInformation(h: Handle, mask: u32, flags: u32) -> Bool;
    fn SetErrorMode(mode: u32) -> u32;
    fn K32GetProcessMemoryInfo(h: Handle, counters: *mut ProcessMemoryCounters, cb: u32) -> Bool;
    fn CreateToolhelp32Snapshot(flags: u32, pid: u32) -> Handle;
    fn Process32FirstW(snap: Handle, e: *mut ProcessEntry32W) -> Bool;
    fn Process32NextW(snap: Handle, e: *mut ProcessEntry32W) -> Bool;
    fn GetProcessTimes(
        h: Handle,
        creation: *mut FileTime,
        exit: *mut FileTime,
        kernel: *mut FileTime,
        user: *mut FileTime,
    ) -> Bool;
    fn GetModuleHandleW(name: *const u16) -> Handle;
    fn GetProcAddress(module: Handle, name: *const u8) -> *const c_void;
    fn GetLastError() -> Dword;
    fn IsProcessInJob(process: Handle, job: Handle, result: *mut Bool) -> Bool;
}

type FnNtSetInformationProcess =
    unsafe extern "system" fn(Handle, i32, *const i32, i32) -> i32;
type FnNtQueryInformationProcess =
    unsafe extern "system" fn(Handle, i32, *mut i32, i32, *mut i32) -> i32;

fn wide_null(s: &str) -> Vec<u16> {
    OsStr::new(s).encode_wide().chain(std::iter::once(0)).collect()
}

// A console flag cannot contain GUI grandchildren. Give the supervised tree its
// own desktop before its first instruction. No hooks, switching or foreground
// manipulation. This isolates ordinary UI, not hostile code or shell brokers.
#[link(name = "user32")]
extern "system" {
    fn CreateDesktopW(
        name: *const u16, device: *const u16, mode: Handle, flags: u32,
        access: u32, security: Handle,
    ) -> Handle;
    fn CloseDesktop(desktop: Handle) -> Bool;
}

struct JobDesktop {
    name: Vec<u16>,
    handle: Handle,
}

impl JobDesktop {
    fn create() -> io::Result<Self> {
        // One supervisor per job. A nonce avoids reusing a desktop still held
        // by an exiting child after PID reuse.
        let nonce = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos();
        let name = wide_null(&format!("Compute-{}-{nonce}", std::process::id()));
        const DESKTOP_CREATEWINDOW: u32 = 0x0002;
        let handle = unsafe {
            CreateDesktopW(
                name.as_ptr(), std::ptr::null(), std::ptr::null_mut(), 0,
                DESKTOP_CREATEWINDOW, std::ptr::null_mut(),
            )
        };
        if handle.is_null() {
            return Err(io::Error::last_os_error());
        }
        Ok(Self { name, handle })
    }
}

impl Drop for JobDesktop {
    fn drop(&mut self) {
        unsafe { CloseDesktop(self.handle) };
    }
}

fn wide_slice_to_string(buf: &[u16]) -> String {
    let len = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
    OsString::from_wide(&buf[..len])
        .to_string_lossy()
        .into_owned()
}

fn json_escape(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for c in s.chars() {
        match c {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            c if (c as u32) < 0x20 => out.push_str(&format!("\\u{:04x}", c as u32)),
            c => out.push(c),
        }
    }
    out
}

fn set_low_io_priority(h_proc: Handle) -> i32 {
    let ntdll = wide_null("ntdll.dll");
    let m = unsafe { GetModuleHandleW(ntdll.as_ptr()) };
    if m.is_null() {
        return -1;
    }
    let p = unsafe { GetProcAddress(m, b"NtSetInformationProcess\0".as_ptr()) };
    if p.is_null() {
        return -1;
    }
    let f: FnNtSetInformationProcess = unsafe { std::mem::transmute(p) };
    let prio = IO_PRIORITY_LOW;
    unsafe { f(h_proc, PROCESS_IO_PRIORITY, &prio, 4) }
}

fn query_io_priority(h_proc: Handle) -> i32 {
    let ntdll = wide_null("ntdll.dll");
    let m = unsafe { GetModuleHandleW(ntdll.as_ptr()) };
    if m.is_null() {
        return -1;
    }
    let p = unsafe { GetProcAddress(m, b"NtQueryInformationProcess\0".as_ptr()) };
    if p.is_null() {
        return -1;
    }
    let f: FnNtQueryInformationProcess = unsafe { std::mem::transmute(p) };
    let mut prio = 0i32;
    let mut len = 0i32;
    if unsafe { f(h_proc, PROCESS_IO_PRIORITY, &mut prio, 4, &mut len) } == 0 {
        prio
    } else {
        -1
    }
}

fn lower_pid_io(pid: u32) {
    let h = unsafe { OpenProcess(PROCESS_SET_INFORMATION, 0, pid) };
    if !h.is_null() {
        set_low_io_priority(h);
        unsafe { CloseHandle(h) };
    }
}

fn image_name(pid: u32) -> String {
    let h = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) };
    if h.is_null() {
        return String::new();
    }
    let mut buf = vec![0u16; 1024];
    let mut n = buf.len() as u32;
    let ok = unsafe { QueryFullProcessImageNameW(h, 0, buf.as_mut_ptr(), &mut n) };
    unsafe { CloseHandle(h) };
    if ok != 0 && n > 0 {
        let full = OsString::from_wide(&buf[..n as usize])
            .to_string_lossy()
            .into_owned();
        Path::new(&full)
            .file_name()
            .map(|f| f.to_string_lossy().into_owned())
            .unwrap_or(full)
    } else {
        String::new()
    }
}

fn query_job<T: Default>(job: Handle, cls: i32) -> T {
    let mut val = T::default();
    unsafe {
        QueryInformationJobObject(
            job,
            cls,
            &mut val as *mut T as *mut c_void,
            std::mem::size_of::<T>() as u32,
            std::ptr::null_mut(),
        );
    }
    val
}

fn set_job_info<T>(job: Handle, cls: i32, val: &T) -> bool {
    unsafe {
        SetInformationJobObject(
            job,
            cls,
            val as *const T as *const c_void,
            std::mem::size_of::<T>() as u32,
        ) != 0
    }
}

fn apply_job_caps(job: Handle, cpu_pct: i32, ram_mb: i64, below_normal: bool) -> u32 {
    let mut err = 0u32;
    let mut ext = JobObjectExtendedLimitInformation::default();
    let mut flags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | JOB_OBJECT_LIMIT_DIE_ON_UNHANDLED_EXCEPTION;
    if ram_mb > 0 {
        flags |= JOB_OBJECT_LIMIT_JOB_MEMORY;
        ext.job_memory_limit = (ram_mb.max(256) as usize).saturating_mul(1024 * 1024);
    }
    if below_normal {
        flags |= JOB_OBJECT_LIMIT_PRIORITY_CLASS;
        ext.basic_limit_information.priority_class = BELOW_NORMAL_PRIORITY_CLASS;
    }
    ext.basic_limit_information.limit_flags = flags;
    if !set_job_info(job, JOB_OBJECT_EXTENDED_LIMIT_INFORMATION, &ext) {
        err = unsafe { GetLastError() };
    }
    if cpu_pct > 0 && cpu_pct < 100 {
        let rate = JobObjectCpuRateControlInformation {
            control_flags: JOB_OBJECT_CPU_RATE_CONTROL_ENABLE | JOB_OBJECT_CPU_RATE_CONTROL_HARD_CAP,
            cpu_rate: (cpu_pct.clamp(5, 100) as u32) * 100,
        };
        if !set_job_info(job, JOB_OBJECT_CPU_RATE_CONTROL_INFORMATION, &rate) && err == 0 {
            err = unsafe { GetLastError() };
        }
    }
    err
}

fn list_job_pids(job: Handle) -> Vec<u32> {
    let mut list = Box::new(JobObjectBasicProcessIdList {
        number_of_assigned_processes: 0,
        number_of_process_ids_in_list: 0,
        process_id_list: [0; 4096],
    });
    let ok = unsafe {
        QueryInformationJobObject(
            job,
            JOB_OBJECT_BASIC_PROCESS_ID_LIST,
            &mut *list as *mut JobObjectBasicProcessIdList as *mut c_void,
            std::mem::size_of::<JobObjectBasicProcessIdList>() as u32,
            std::ptr::null_mut(),
        )
    };
    if ok == 0 {
        return Vec::new();
    }
    let n = (list.number_of_process_ids_in_list as usize).min(4096);
    list.process_id_list[..n]
        .iter()
        .filter_map(|&p| if p > 0 { Some(p as u32) } else { None })
        .collect()
}

struct MemCache {
    bytes: u64,
    last: Option<Instant>,
}

impl MemCache {
    fn new() -> Self {
        Self {
            bytes: 0,
            last: None,
        }
    }

    fn read(&mut self, job: Handle) -> u64 {
        if let Some(t) = self.last {
            if t.elapsed() < Duration::from_secs(2) {
                return self.bytes;
            }
        }
        self.last = Some(Instant::now());
        let pids = list_job_pids(job);
        let mut sum = 0u64;
        for pid in pids {
            let h = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) };
            if h.is_null() {
                continue;
            }
            let mut c = ProcessMemoryCounters {
                cb: std::mem::size_of::<ProcessMemoryCounters>() as u32,
                ..Default::default()
            };
            if unsafe { K32GetProcessMemoryInfo(h, &mut c, c.cb) } != 0 {
                sum = sum.saturating_add(c.working_set_size as u64);
            }
            unsafe { CloseHandle(h) };
        }
        self.bytes = sum;
        sum
    }
}

/// Build a Windows UTF-16 `CREATE_UNICODE_ENVIRONMENT` block merging current env with overrides.
fn build_env_block(overrides: &HashMap<String, String>) -> Option<Vec<u16>> {
    if overrides.is_empty() {
        return None;
    }
    let mut merged: Vec<(String, String)> = Vec::new();
    let mut idx_by_upper: HashMap<String, usize> = HashMap::new();
    for (k, v) in std::env::vars_os() {
        let ks = k.to_string_lossy().into_owned();
        let vs = v.to_string_lossy().into_owned();
        let upper = ks.to_ascii_uppercase();
        idx_by_upper.insert(upper, merged.len());
        merged.push((ks, vs));
    }
    for (k, v) in overrides {
        let upper = k.to_ascii_uppercase();
        if let Some(&idx) = idx_by_upper.get(&upper) {
            merged[idx] = (k.clone(), v.clone());
        } else {
            idx_by_upper.insert(upper, merged.len());
            merged.push((k.clone(), v.clone()));
        }
    }
    merged.sort_by(|a, b| a.0.to_ascii_uppercase().cmp(&b.0.to_ascii_uppercase()));
    let mut block: Vec<u16> = Vec::new();
    for (k, v) in merged {
        block.extend(OsStr::new(&k).encode_wide());
        block.push(b'=' as u16);
        block.extend(OsStr::new(&v).encode_wide());
        block.push(0);
    }
    block.push(0);
    Some(block)
}

/// Pick the best process in the Job Object to stack-sample (preferring real worker processes over wrapper shells).
fn sample_job_stack(job: Handle, root_pid: u32, samples: usize) -> Option<StackReport> {
    let mut pids = list_job_pids(job);
    if pids.is_empty() {
        pids.push(root_pid);
    }
    // Sort so non-shell worker processes (deepest/newest PIDs first) come ahead of bash.exe/cmd.exe.
    pids.sort_by_key(|&pid| {
        let name = image_name(pid);
        let shell_rank = if is_wrapper_shell(&name) { 1u8 } else { 0u8 };
        (shell_rank, std::cmp::Reverse(pid))
    });
    for pid in pids.into_iter().take(3) {
        if let Ok(rep) = sample_process_stacks(pid, samples, Duration::from_millis(20), 24) {
            if !rep.threads.is_empty() {
                return Some(rep);
            }
        }
    }
    None
}

/// `--watch-ancestors <pid> [<extra>...]` — exact parity with win-supervise.cs.
pub fn watch_ancestors(pid: u32, extras: &[u32]) -> i32 {
    let mut parent: HashMap<u32, u32> = HashMap::new();
    let mut names: HashMap<u32, String> = HashMap::new();
    let snap = unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) };
    if snap == INVALID_HANDLE_VALUE {
        eprintln!(
            "win-supervise: CreateToolhelp32Snapshot failed: {}",
            unsafe { GetLastError() }
        );
        return 3;
    }
    let mut e: ProcessEntry32W = unsafe { std::mem::zeroed() };
    e.dw_size = std::mem::size_of::<ProcessEntry32W>() as u32;
    let mut ok = unsafe { Process32FirstW(snap, &mut e) } != 0;
    while ok {
        parent.insert(e.th32_process_id, e.th32_parent_process_id);
        names.insert(e.th32_process_id, wide_slice_to_string(&e.sz_exe_file));
        ok = unsafe { Process32NextW(snap, &mut e) } != 0;
    }
    unsafe { CloseHandle(snap) };

    let access = SYNCHRONIZE | PROCESS_QUERY_LIMITED_INFORMATION;
    let self_h = unsafe { OpenProcess(access, 0, pid) };
    if self_h.is_null() {
        eprintln!(
            "win-supervise: cannot open pid {}: {}",
            pid,
            unsafe { GetLastError() }
        );
        return 4;
    }
    let mut self_created = FileTime::default();
    let (mut x1, mut x2, mut x3) = (FileTime::default(), FileTime::default(), FileTime::default());
    unsafe { GetProcessTimes(self_h, &mut self_created, &mut x1, &mut x2, &mut x3) };
    let self_created_i64 = self_created.to_i64();

    let mut handles: Vec<Handle> = vec![self_h];
    let mut pids: Vec<u32> = vec![pid];
    let mut seen: HashSet<u32> = HashSet::from([pid]);

    let mut take = |p: u32, bound: i64| -> Option<i64> {
        if handles.len() >= 64 || p <= 4 || !seen.insert(p) {
            return None;
        }
        let h = unsafe { OpenProcess(access, 0, p) };
        if h.is_null() {
            return None;
        }
        let mut pc = FileTime::default();
        let (mut y1, mut y2, mut y3) = (FileTime::default(), FileTime::default(), FileTime::default());
        let ok_t = unsafe { GetProcessTimes(h, &mut pc, &mut y1, &mut y2, &mut y3) } != 0;
        let pc_i64 = pc.to_i64();
        if !ok_t || pc_i64 > bound || unsafe { WaitForSingleObject(h, 0) } == WAIT_OBJECT_0 {
            unsafe { CloseHandle(h) };
            return None;
        }
        handles.push(h);
        pids.push(p);
        Some(pc_i64)
    };

    let mut cur = pid;
    let mut created = self_created_i64;
    while let Some(&p) = parent.get(&cur) {
        match take(p, created) {
            Some(pc) => {
                created = pc;
                cur = p;
            }
            None => break,
        }
    }
    for &extra in extras {
        if let Some(mut ec) = take(extra, self_created_i64) {
            let mut cur = extra;
            while let Some(&p) = parent.get(&cur) {
                match take(p, ec) {
                    Some(pc) => {
                        ec = pc;
                        cur = p;
                    }
                    None => break,
                }
            }
        }
    }

    let ids: Vec<String> = pids[1..].iter().map(|p| p.to_string()).collect();
    let ns: Vec<String> = pids[1..]
        .iter()
        .map(|p| {
            let n = names.get(p).map(String::as_str).unwrap_or("?");
            format!("\"{}\"", json_escape(n))
        })
        .collect();
    let mut out = io::stdout();
    let _ = writeln!(
        out,
        "{{\"t\":\"watching\",\"pids\":[{}],\"names\":[{}]}}",
        ids.join(","),
        ns.join(",")
    );
    let _ = out.flush();

    let r = unsafe { WaitForMultipleObjects(handles.len() as u32, handles.as_ptr(), 0, INFINITE) };
    let idx = r.wrapping_sub(WAIT_OBJECT_0) as usize;
    if idx > 0 && idx < pids.len() {
        let gone_pid = pids[idx];
        let n = names.get(&gone_pid).map(String::as_str).unwrap_or("?");
        let _ = writeln!(
            out,
            "{{\"t\":\"gone\",\"pid\":{},\"name\":\"{}\"}}",
            gone_pid,
            json_escape(n)
        );
        let _ = out.flush();
    }
    for h in handles {
        unsafe { CloseHandle(h) };
    }
    0
}

pub struct ProtocolOptions {
    pub cwd: String,
    pub cmdline: Option<String>,
    pub direct_cmd: Option<String>,
    pub stat_ms: u64,
    pub cpu_pct: i32,
    pub ram_mb: i64,
    pub below_normal: bool,
    pub bg_io: bool,
    pub wait_start: bool,
    pub sample_on_kill: bool,
}

struct OutputGate {
    detached: bool,
    detach_log: Option<File>,
}

fn emit_json(gate: &Arc<Mutex<OutputGate>>, json: &str) {
    let g = gate.lock().unwrap();
    if g.detached {
        return;
    }
    let mut out = io::stdout();
    let _ = out.write_all(json.as_bytes());
    let _ = out.write_all(b"\n");
    let _ = out.flush();
}

fn spawn_protocol_pump(
    read_end: Handle,
    tag: &'static str,
    gate: Arc<Mutex<OutputGate>>,
) -> thread::JoinHandle<()> {
    let raw = read_end as usize;
    thread::spawn(move || {
        let mut file = unsafe { File::from_raw_handle(raw as Handle) };
        let mut buf = [0u8; 65536];
        loop {
            match file.read(&mut buf) {
                Ok(0) => break,
                Ok(n) => {
                    let slice = &buf[..n];
                    let mut g = gate.lock().unwrap();
                    if g.detached {
                        if let Some(ref mut f) = g.detach_log {
                            let _ = f.write_all(slice);
                            let _ = f.flush();
                        }
                        continue;
                    }
                    let encoded = b64::encode(slice);
                    let mut out = io::stdout();
                    let _ = write!(out, "{{\"t\":\"{tag}\",\"b\":\"{encoded}\"}}\n");
                    let _ = out.flush();
                }
                Err(_) => break,
            }
        }
    })
}

fn resolve_direct_or_fallback(
    raw_cmd: &str,
    cwd: &str,
    env_overrides: &mut HashMap<String, String>,
) -> (String, bool) {
    if let Some(plan) = plan_direct_exec(raw_cmd, Some(Path::new(cwd)), env_overrides) {
        for (k, v) in &plan.env_overrides {
            env_overrides.insert(k.clone(), v.clone());
        }
        let via_direct = !plan.via_cmd_shim;
        return (build_win_cmdline(&plan), via_direct);
    }
    // Fallback to Git Bash if available, else cmd.exe
    for candidate in [
        r"C:\Program Files\Git\usr\bin\bash.exe",
        r"C:\Program Files\Git\bin\bash.exe",
    ] {
        if Path::new(candidate).is_file() {
            return (
                format!("{} -c {}", quote_win_arg(candidate), quote_win_arg(raw_cmd)),
                false,
            );
        }
    }
    (format!("cmd.exe /d /s /c \"{}\"", raw_cmd), false)
}

/// Protocol mode: 100% compatible with win-supervise.cs + direct-exec + pre-teardown PDB stack sampling.
pub fn run_protocol(mut opts: ProtocolOptions) -> i32 {
    opts.stat_ms = opts.stat_ms.max(20);
    unsafe { SetErrorMode(SEM_FAILCRITICALERRORS | SEM_NOGPFAULTERRORBOX) };

    let job = unsafe { CreateJobObjectW(std::ptr::null_mut(), std::ptr::null()) };
    if job.is_null() {
        eprintln!(
            "win-supervise: CreateJobObject failed: {}",
            unsafe { GetLastError() }
        );
        return 3;
    }
    let port = unsafe { CreateIoCompletionPort(INVALID_HANDLE_VALUE, std::ptr::null_mut(), 0, 1) };
    let assoc = JobObjectAssociateCompletionPort {
        completion_key: job,
        completion_port: port,
    };
    set_job_info(job, JOB_OBJECT_ASSOCIATE_COMPLETION_PORT_INFORMATION, &assoc);

    let gate = Arc::new(Mutex::new(OutputGate {
        detached: false,
        detach_log: None,
    }));

    let mut env_overrides: HashMap<String, String> = HashMap::new();
    let mut stdin_reader = BufReader::new(io::stdin());
    let mut used_direct = false;

    if opts.wait_start {
        let mut line = String::new();
        loop {
            line.clear();
            match stdin_reader.read_line(&mut line) {
                Ok(0) => break,
                Ok(_) => {
                    let trimmed = line.trim_end_matches(&['\r', '\n'][..]);
                    let Some(sp) = trimmed.find(' ') else {
                        continue;
                    };
                    let verb = &trimmed[..sp];
                    let rest = trimmed[sp + 1..].trim();
                    if verb == "limits" {
                        let parts: Vec<&str> = rest.split_whitespace().collect();
                        if let Some(v) = parts.first().and_then(|s| s.parse::<i32>().ok()) {
                            opts.cpu_pct = v;
                        }
                        if let Some(v) = parts.get(1).and_then(|s| s.parse::<i64>().ok()) {
                            opts.ram_mb = v;
                        }
                        if let Some(v) = parts.get(2) {
                            opts.below_normal = *v == "1";
                        }
                        if let Some(v) = parts.get(3) {
                            opts.bg_io = *v == "1";
                        }
                        continue;
                    }
                    let Some(arg) = b64::decode_utf8(rest) else {
                        continue;
                    };
                    match verb {
                        "env" => {
                            if let Some(eq) = arg.find('=') {
                                if eq > 0 {
                                    env_overrides
                                        .insert(arg[..eq].to_string(), arg[eq + 1..].to_string());
                                }
                            }
                        }
                        "cwd" => opts.cwd = arg,
                        "start" => {
                            opts.cmdline = Some(arg);
                            break;
                        }
                        "start-direct" => {
                            opts.direct_cmd = Some(arg);
                            break;
                        }
                        _ => {}
                    }
                }
                Err(_) => break,
            }
        }
        if opts.cmdline.is_none() && opts.direct_cmd.is_none() {
            emit_json(
                &gate,
                "{\"t\":\"exit\",\"reason\":\"not-started\",\"rootExit\":0,\"teardownMs\":0,\"survivors\":0,\"seen\":0,\"pipeHeld\":false}",
            );
            unsafe {
                CloseHandle(port);
                CloseHandle(job);
            }
            return 0;
        }
    }

    let cmdline = if let Some(raw) = opts.direct_cmd.take() {
        let (built, direct) = resolve_direct_or_fallback(&raw, &opts.cwd, &mut env_overrides);
        used_direct = direct;
        built
    } else if let Some(c) = opts.cmdline.take() {
        c
    } else {
        eprintln!("win-supervise: missing --cmdline or --wait-start");
        unsafe {
            CloseHandle(port);
            CloseHandle(job);
        }
        return 2;
    };

    let cap_err = apply_job_caps(job, opts.cpu_pct, opts.ram_mb, opts.below_normal);
    if cap_err != 0 {
        eprintln!("win-supervise: SetInformationJobObject failed: {cap_err}");
        unsafe {
            CloseHandle(port);
            CloseHandle(job);
        }
        return 3;
    }

    // Clear inherit on our own stdio handles so children never keep caller's pipes open.
    for std_id in [-10i32, -11, -12] {
        unsafe { SetHandleInformation(GetStdHandle(std_id), HANDLE_FLAG_INHERIT, 0) };
    }

    let mut sa = SecurityAttributes {
        n_length: std::mem::size_of::<SecurityAttributes>() as u32,
        lp_security_descriptor: std::ptr::null_mut(),
        b_inherit_handle: 1,
    };
    let (mut out_r, mut out_w, mut err_r, mut err_w) = (
        std::ptr::null_mut(),
        std::ptr::null_mut(),
        std::ptr::null_mut(),
        std::ptr::null_mut(),
    );
    if unsafe { CreatePipe(&mut out_r, &mut out_w, &mut sa, 65536) } == 0
        || unsafe { CreatePipe(&mut err_r, &mut err_w, &mut sa, 65536) } == 0
    {
        eprintln!(
            "win-supervise: CreatePipe failed: {}",
            unsafe { GetLastError() }
        );
        unsafe {
            CloseHandle(port);
            CloseHandle(job);
        }
        return 3;
    }
    unsafe {
        SetHandleInformation(out_r, HANDLE_FLAG_INHERIT, 0);
        SetHandleInformation(err_r, HANDLE_FLAG_INHERIT, 0);
    }
    let nul_w = wide_null("NUL");
    let nul = unsafe { CreateFileW(nul_w.as_ptr(), 0xC000_0000, 3, &mut sa, 3, 0x80, std::ptr::null_mut()) };

    let mut desktop = match JobDesktop::create() {
        Ok(desktop) => desktop,
        Err(error) => {
            emit_json(&gate, &serde_json::json!({
                "t": "exit", "reason": "spawn-failed", "rootExit": 125,
                "error": error.raw_os_error(), "teardownMs": 0, "survivors": 0,
                "seen": 0, "pipeHeld": false
            }).to_string());
            eprintln!("compute-supervise: cannot isolate job desktop: {error}");
            return 125;
        }
    };
    let mut si = StartupInfoW {
        lp_desktop: desktop.name.as_mut_ptr(),
        cb: std::mem::size_of::<StartupInfoW>() as u32,
        dw_flags: STARTF_USESTDHANDLES,
        h_std_input: nul,
        h_std_output: out_w,
        h_std_error: err_w,
        ..Default::default()
    };
    let mut pi = ProcessInformation::default();
    let prio_flag = if opts.below_normal {
        BELOW_NORMAL_PRIORITY_CLASS
    } else {
        NORMAL_PRIORITY_CLASS
    };
    let mut cmd_w = wide_null(&cmdline);
    let cwd_w = wide_null(&opts.cwd);
    let env_block = build_env_block(&env_overrides);
    let env_ptr = env_block
        .as_ref()
        .map(|b| b.as_ptr() as *const c_void)
        .unwrap_or(std::ptr::null());

    let created = unsafe {
        CreateProcessW(
            std::ptr::null(),
            cmd_w.as_mut_ptr(),
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            1,
            CREATE_SUSPENDED | CREATE_NO_WINDOW | CREATE_UNICODE_ENVIRONMENT | prio_flag,
            env_ptr,
            cwd_w.as_ptr(),
            &mut si,
            &mut pi,
        )
    };
    if created == 0 {
        let e = unsafe { GetLastError() };
        unsafe {
            CloseHandle(out_r);
            CloseHandle(out_w);
            CloseHandle(err_r);
            CloseHandle(err_w);
            if nul != INVALID_HANDLE_VALUE && !nul.is_null() {
                CloseHandle(nul);
            }
            CloseHandle(port);
            CloseHandle(job);
        }
        emit_json(
            &gate,
            &format!(
                "{{\"t\":\"exit\",\"reason\":\"spawn-failed\",\"rootExit\":127,\"error\":{e},\"teardownMs\":0,\"survivors\":0,\"seen\":0,\"pipeHeld\":false}}"
            ),
        );
        return 127;
    }

    if unsafe { AssignProcessToJobObject(job, pi.h_process) } == 0 {
        let e = unsafe { GetLastError() };
        eprintln!(
            "win-supervise: AssignProcessToJobObject failed: {e}; refusing to run outside the job"
        );
        unsafe {
            TerminateProcess(pi.h_process, 1);
            CloseHandle(pi.h_thread);
            CloseHandle(pi.h_process);
            CloseHandle(out_r);
            CloseHandle(out_w);
            CloseHandle(err_r);
            CloseHandle(err_w);
            if nul != INVALID_HANDLE_VALUE && !nul.is_null() {
                CloseHandle(nul);
            }
            CloseHandle(port);
            CloseHandle(job);
        }
        return 5;
    }

    if opts.bg_io {
        set_low_io_priority(pi.h_process);
    }

    let root_process = pi.h_process;
    let root_pid = pi.dw_process_id;

    unsafe {
        CloseHandle(out_w);
        CloseHandle(err_w);
        if nul != INVALID_HANDLE_VALUE && !nul.is_null() {
            CloseHandle(nul);
        }
    }

    let pump_out = spawn_protocol_pump(out_r, "o", Arc::clone(&gate));
    let pump_err = spawn_protocol_pump(err_r, "e", Arc::clone(&gate));

    unsafe {
        ResumeThread(pi.h_thread);
        CloseHandle(pi.h_thread);
    }

    let rb_ext: JobObjectExtendedLimitInformation =
        query_job(job, JOB_OBJECT_EXTENDED_LIMIT_INFORMATION);
    let rb_rate: JobObjectCpuRateControlInformation =
        query_job(job, JOB_OBJECT_CPU_RATE_CONTROL_INFORMATION);
    let eff_cpu_pct = if (rb_rate.control_flags & JOB_OBJECT_CPU_RATE_CONTROL_ENABLE) != 0 {
        (rb_rate.cpu_rate / 100) as i32
    } else {
        100
    };
    let eff_ram_mb = if (rb_ext.basic_limit_information.limit_flags & JOB_OBJECT_LIMIT_JOB_MEMORY) != 0 {
        (rb_ext.job_memory_limit / (1024 * 1024)) as i64
    } else {
        0
    };
    let eff_io_prio = query_io_priority(root_process);
    let prio_actual = unsafe { GetPriorityClass(root_process) };

    emit_json(
        &gate,
        &format!(
            "{{\"t\":\"started\",\"pid\":{root_pid},\"priority\":{prio_actual},\"cpuPct\":{eff_cpu_pct},\"ramMb\":{eff_ram_mb},\"ioPrio\":{eff_io_prio},\"direct\":{used_direct}}}"
        ),
    );

    let kill_reason: Arc<Mutex<Option<String>>> = Arc::new(Mutex::new(None));
    let want_sample_on_kill = Arc::new(AtomicBool::new(opts.sample_on_kill));

    // Control loop thread (owns stdin_reader so nothing buffered during --wait-start is lost).
    {
        let gate_c = Arc::clone(&gate);
        let kill_reason_c = Arc::clone(&kill_reason);
        let sample_flag_c = Arc::clone(&want_sample_on_kill);
        let port_raw = port as usize;
        thread::spawn(move || {
            let mut line = String::new();
            loop {
                line.clear();
                match stdin_reader.read_line(&mut line) {
                    Ok(0) => break,
                    Ok(_) => {
                        let t = line.trim();
                        if t == "sample" {
                            unsafe { PostQueuedCompletionStatus(port_raw as Handle, 0, SAMPLE_KEY, 0) };
                            continue;
                        }
                        if t.starts_with("kill-sample") {
                            let why = if t.len() > 11 { t[11..].trim() } else { "kill" };
                            sample_flag_c.store(true, Ordering::SeqCst);
                            *kill_reason_c.lock().unwrap() = Some(why.to_string());
                            unsafe { PostQueuedCompletionStatus(port_raw as Handle, 0, KILL_KEY, 0) };
                            return;
                        }
                        if t.starts_with("kill") {
                            let why = if t.len() > 4 { t[4..].trim() } else { "kill" };
                            if why.starts_with("stall") || why.starts_with("spin") {
                                sample_flag_c.store(true, Ordering::SeqCst);
                            }
                            *kill_reason_c.lock().unwrap() = Some(why.to_string());
                            unsafe { PostQueuedCompletionStatus(port_raw as Handle, 0, KILL_KEY, 0) };
                            return;
                        }
                        if let Some(log) = t.strip_prefix("detach ") {
                            let log = log.trim();
                            match OpenOptions::new().create(true).append(true).open(log) {
                                Ok(f) => {
                                    emit_json(
                                        &gate_c,
                                        &format!(
                                            "{{\"t\":\"detach\",\"ok\":true,\"log\":\"{}\",\"pid\":{}}}",
                                            json_escape(log),
                                            std::process::id()
                                        ),
                                    );
                                    {
                                        let mut g = gate_c.lock().unwrap();
                                        g.detach_log = Some(f);
                                        g.detached = true;
                                    }
                                    // Close our stdout handle so caller does not hang on it.
                                    unsafe {
                                        let h = GetStdHandle(-11);
                                        if !h.is_null() && h != INVALID_HANDLE_VALUE {
                                            CloseHandle(h);
                                        }
                                    }
                                    return;
                                }
                                Err(e) => {
                                    emit_json(
                                        &gate_c,
                                        &format!(
                                            "{{\"t\":\"detach\",\"ok\":false,\"error\":\"{}\"}}",
                                            json_escape(&e.to_string())
                                        ),
                                    );
                                }
                            }
                        }
                    }
                    Err(_) => break,
                }
            }
            if gate_c.lock().unwrap().detached {
                return;
            }
            *kill_reason_c.lock().unwrap() = None;
            unsafe { PostQueuedCompletionStatus(port_raw as Handle, 0, KILL_KEY, 0) };
        });
    }

    // Root exit watcher thread.
    {
        let root_raw = root_process as usize;
        let port_raw = port as usize;
        thread::spawn(move || {
            unsafe {
                WaitForSingleObject(root_raw as Handle, INFINITE);
                PostQueuedCompletionStatus(port_raw as Handle, 0, ROOT_KEY, 0);
            }
        });
    }

    let mut mem_cache = MemCache::new();
    let emit_stat = |mem_cache: &mut MemCache| {
        let a: JobObjectBasicAndIoAccountingInformation =
            query_job(job, JOB_OBJECT_BASIC_AND_IO_ACCOUNTING_INFORMATION);
        let io = a
            .io_info
            .read_transfer_count
            .saturating_add(a.io_info.write_transfer_count)
            .saturating_add(a.io_info.other_transfer_count);
        let cpu = a.total_user_time.saturating_add(a.total_kernel_time);
        let mem = mem_cache.read(job);
        emit_json(
            &gate,
            &format!(
                "{{\"t\":\"stat\",\"cpu\":{cpu},\"io\":{io},\"active\":{},\"total\":{},\"mem\":{mem}}}",
                a.active_processes, a.total_processes
            ),
        );
    };

    let mut names: HashMap<u32, String> = HashMap::new();
    let mut reason = String::from("root-exit");
    let clock = Instant::now();
    emit_stat(&mut mem_cache);
    let mut next_stat = clock.elapsed().as_millis() as u64 + opts.stat_ms;

    loop {
        let now_ms = clock.elapsed().as_millis() as u64;
        let wait_ms = next_stat.saturating_sub(now_ms) as u32;
        let mut msg = 0u32;
        let mut key = 0usize;
        let mut ov = 0usize;
        let got = unsafe {
            GetQueuedCompletionStatus(port, &mut msg, &mut key, &mut ov, wait_ms) != 0
        };
        if !got && ov == 0 && key != KILL_KEY && key != ROOT_KEY && key != SAMPLE_KEY {
            emit_stat(&mut mem_cache);
            next_stat = clock.elapsed().as_millis() as u64 + opts.stat_ms;
            continue;
        }
        if key == SAMPLE_KEY {
            if let Some(rep) = sample_job_stack(job, root_pid, 5) {
                let human = format_stack_human(&rep, 6);
                let rep_json = serde_json::to_string(&rep).unwrap_or_else(|_| "null".into());
                emit_json(
                    &gate,
                    &format!(
                        "{{\"t\":\"stack\",\"report\":{rep_json},\"human\":\"{}\"}}",
                        json_escape(&human)
                    ),
                );
            }
            continue;
        }
        if key == KILL_KEY {
            let kr = kill_reason.lock().unwrap().clone();
            reason = match kr {
                None => "stdin-closed".to_string(),
                Some(w) => format!("killed:{w}"),
            };
            break;
        }
        if key == ROOT_KEY {
            break;
        }
        if key == job as usize {
            let pid = ov as u32;
            if msg == JOB_OBJECT_MSG_NEW_PROCESS {
                if opts.bg_io {
                    lower_pid_io(pid);
                }
                let name = image_name(pid);
                names.insert(pid, name.clone());
                emit_json(
                    &gate,
                    &format!(
                        "{{\"t\":\"proc\",\"pid\":{pid},\"name\":\"{}\"}}",
                        json_escape(&name)
                    ),
                );
            } else if msg == JOB_OBJECT_MSG_ABNORMAL_EXIT_PROCESS {
                let name = names.get(&pid).cloned().unwrap_or_default();
                emit_json(
                    &gate,
                    &format!(
                        "{{\"t\":\"crash\",\"pid\":{pid},\"name\":\"{}\"}}",
                        json_escape(&name)
                    ),
                );
            } else if msg == JOB_OBJECT_MSG_ACTIVE_PROCESS_ZERO {
                break;
            }
        }
        if clock.elapsed().as_millis() as u64 >= next_stat {
            emit_stat(&mut mem_cache);
            next_stat = clock.elapsed().as_millis() as u64 + opts.stat_ms;
        }
    }

    // Pre-teardown PDB stack capture on stall / spin-loop / explicit kill-sample!
    if want_sample_on_kill.load(Ordering::SeqCst) && reason != "root-exit" {
        if let Some(rep) = sample_job_stack(job, root_pid, 5) {
            let human = format_stack_human(&rep, 6);
            let rep_json = serde_json::to_string(&rep).unwrap_or_else(|_| "null".into());
            emit_json(
                &gate,
                &format!(
                    "{{\"t\":\"stack\",\"report\":{rep_json},\"human\":\"{}\"}}",
                    json_escape(&human)
                ),
            );
        }
    }

    // TerminateProcess fails if the root already exited while the yield was in flight.
    // The Job Object still needs teardown for any descendants.
    if reason == "killed:yielded" && unsafe { TerminateProcess(root_process, 1) } == 0 {
        reason = String::from("root-exit");
    }
    let sw = Instant::now();
    let acct: JobObjectBasicAndIoAccountingInformation =
        query_job(job, JOB_OBJECT_BASIC_AND_IO_ACCOUNTING_INFORMATION);
    if acct.active_processes > 0 {
        unsafe { TerminateJobObject(job, if reason == "root-exit" { 0 } else { 1 }) };
        while query_job::<JobObjectBasicAndIoAccountingInformation>(
            job,
            JOB_OBJECT_BASIC_AND_IO_ACCOUNTING_INFORMATION,
        )
        .active_processes
            > 0
        {
            let (mut msg, mut key, mut ov) = (0u32, 0usize, 0usize);
            if unsafe { GetQueuedCompletionStatus(port, &mut msg, &mut key, &mut ov, 50) != 0 }
                && key == job as usize
                && msg == JOB_OBJECT_MSG_ACTIVE_PROCESS_ZERO
            {
                break;
            }
        }
    }
    let teardown_ms = sw.elapsed().as_secs_f64() * 1000.0;

    // Wait up to 2s for pumps to drain EOF after job teardown.
    let join_timeout = Duration::from_secs(2);
    let pipe_held = join_with_timeout(pump_out, join_timeout) | join_with_timeout(pump_err, join_timeout);

    let after: JobObjectBasicAndIoAccountingInformation =
        query_job(job, JOB_OBJECT_BASIC_AND_IO_ACCOUNTING_INFORMATION);
    let mem: JobObjectExtendedLimitInformation =
        query_job(job, JOB_OBJECT_EXTENDED_LIMIT_INFORMATION);
    let mut root_exit = 0u32;
    unsafe { GetExitCodeProcess(root_process, &mut root_exit) };
    emit_stat(&mut mem_cache);

    {
        let mut g = gate.lock().unwrap();
        g.detach_log = None;
    }

    emit_json(
        &gate,
        &format!(
            "{{\"t\":\"exit\",\"reason\":\"{}\",\"rootExit\":{},\"teardownMs\":{:.3},\"survivors\":{},\"seen\":{},\"pipeHeld\":{},\"acct\":{{\"user\":{},\"kernel\":{},\"procs\":{},\"peakMem\":{},\"read\":{},\"write\":{}}}}}",
            json_escape(&reason),
            root_exit,
            teardown_ms,
            after.active_processes,
            after.total_processes,
            pipe_held,
            after.total_user_time,
            after.total_kernel_time,
            after.total_processes,
            mem.peak_job_memory_used,
            after.io_info.read_transfer_count,
            after.io_info.write_transfer_count,
        ),
    );

    unsafe {
        CloseHandle(root_process);
        CloseHandle(port);
        CloseHandle(job);
    }

    if reason == "root-exit" {
        root_exit as i32
    } else {
        1
    }
}

fn join_with_timeout(handle: thread::JoinHandle<()>, timeout: Duration) -> bool {
    let (tx, rx) = std::sync::mpsc::channel();
    thread::spawn(move || {
        let _ = handle.join();
        let _ = tx.send(());
    });
    rx.recv_timeout(timeout).is_err()
}

/// Standalone run options (used by `compute-supervise run [opts] -- <cmd...>`).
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
    pub cpu_pct: i32,
    pub ram_mb: i64,
    pub below_normal: bool,
    pub bg_io: bool,
    pub json_report: bool,
}

/// Standalone native Windows Job Object runner: direct-exec fast path (0ms pwsh/bash boot),
/// live spin-loop & deadlock detection with instant PDB stack traces, optional exec-sift output
/// sieving + raw log capture, and exact child exit code preservation.
pub fn run_standalone(opts: StandaloneOptions) -> i32 {
    if opts.command.is_empty() {
        eprintln!("compute-supervise: expected a command after --");
        return 2;
    }

    unsafe { SetErrorMode(SEM_FAILCRITICALERRORS | SEM_NOGPFAULTERRORBOX) };

    let mut env_overrides: HashMap<String, String> = HashMap::new();
    let (cmdline, used_direct) = if opts.command.len() == 1 && !opts.force_shell {
        resolve_direct_or_fallback(&opts.command[0], &opts.cwd, &mut env_overrides)
    } else if opts.command.len() == 1 && opts.force_shell {
        let mut fallback = format!("cmd.exe /d /s /c \"{}\"", opts.command[0]);
        for candidate in [
            r"C:\Program Files\Git\usr\bin\bash.exe",
            r"C:\Program Files\Git\bin\bash.exe",
        ] {
            if Path::new(candidate).is_file() {
                fallback = format!(
                    "{} -o pipefail -c {}",
                    quote_win_arg(candidate),
                    quote_win_arg(&opts.command[0])
                );
                break;
            }
        }
        (fallback, false)
    } else if !opts.force_shell {
        // Multiple argv words: resolve argv[0] directly on PATH/PATHEXT (0 shell spawn!).
        let prog = &opts.command[0];
        if let Some((resolved, via_cmd)) =
            crate::direct::resolve_executable(prog, Some(Path::new(&opts.cwd)), None, None)
        {
            let plan = crate::direct::DirectPlan {
                program: resolved.to_string_lossy().into_owned(),
                args: opts.command[1..].to_vec(),
                env_overrides: Vec::new(),
                via_cmd_shim: via_cmd,
            };
            (build_win_cmdline(&plan), !via_cmd)
        } else {
            let joined: Vec<String> = opts.command.iter().map(|a| quote_win_arg(a)).collect();
            (joined.join(" "), true)
        }
    } else {
        let joined: Vec<String> = opts.command.iter().map(|a| quote_win_arg(a)).collect();
        (format!("cmd.exe /d /s /c \"{}\"", joined.join(" ")), false)
    };

    let job = unsafe { CreateJobObjectW(std::ptr::null_mut(), std::ptr::null()) };
    if job.is_null() {
        eprintln!(
            "compute-supervise: CreateJobObject failed: {}",
            unsafe { GetLastError() }
        );
        return 3;
    }
    let port = unsafe { CreateIoCompletionPort(INVALID_HANDLE_VALUE, std::ptr::null_mut(), 0, 1) };
    let assoc = JobObjectAssociateCompletionPort {
        completion_key: job,
        completion_port: port,
    };
    set_job_info(job, JOB_OBJECT_ASSOCIATE_COMPLETION_PORT_INFORMATION, &assoc);
    let cap_err = apply_job_caps(job, opts.cpu_pct, opts.ram_mb, opts.below_normal);
    if cap_err != 0 {
        eprintln!("compute-supervise: SetInformationJobObject failed: {cap_err}");
        unsafe {
            CloseHandle(port);
            CloseHandle(job);
        }
        return 3;
    }

    for std_id in [-10i32, -11, -12] {
        unsafe { SetHandleInformation(GetStdHandle(std_id), HANDLE_FLAG_INHERIT, 0) };
    }

    let mut sa = SecurityAttributes {
        n_length: std::mem::size_of::<SecurityAttributes>() as u32,
        lp_security_descriptor: std::ptr::null_mut(),
        b_inherit_handle: 1,
    };
    let (mut out_r, mut out_w, mut err_r, mut err_w) = (
        std::ptr::null_mut(),
        std::ptr::null_mut(),
        std::ptr::null_mut(),
        std::ptr::null_mut(),
    );
    if unsafe { CreatePipe(&mut out_r, &mut out_w, &mut sa, 65536) } == 0
        || unsafe { CreatePipe(&mut err_r, &mut err_w, &mut sa, 65536) } == 0
    {
        unsafe {
            CloseHandle(port);
            CloseHandle(job);
        }
        return 3;
    }
    unsafe {
        SetHandleInformation(out_r, HANDLE_FLAG_INHERIT, 0);
        SetHandleInformation(err_r, HANDLE_FLAG_INHERIT, 0);
    }
    let nul_w = wide_null("NUL");
    let nul = unsafe { CreateFileW(nul_w.as_ptr(), 0xC000_0000, 3, &mut sa, 3, 0x80, std::ptr::null_mut()) };

    let mut desktop = match JobDesktop::create() {
        Ok(desktop) => desktop,
        Err(error) => {
            eprintln!("compute-supervise: cannot isolate job desktop: {error}");
            return 125;
        }
    };
    let mut si = StartupInfoW {
        lp_desktop: desktop.name.as_mut_ptr(),
        cb: std::mem::size_of::<StartupInfoW>() as u32,
        dw_flags: STARTF_USESTDHANDLES,
        h_std_input: nul,
        h_std_output: out_w,
        h_std_error: err_w,
        ..Default::default()
    };
    let mut pi = ProcessInformation::default();
    let prio_flag = if opts.below_normal {
        BELOW_NORMAL_PRIORITY_CLASS
    } else {
        NORMAL_PRIORITY_CLASS
    };
    let mut cmd_w = wide_null(&cmdline);
    let cwd_w = wide_null(&opts.cwd);
    let env_block = build_env_block(&env_overrides);
    let env_ptr = env_block
        .as_ref()
        .map(|b| b.as_ptr() as *const c_void)
        .unwrap_or(std::ptr::null());

    let start = Instant::now();
    if unsafe {
        CreateProcessW(
            std::ptr::null(),
            cmd_w.as_mut_ptr(),
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            1,
            CREATE_SUSPENDED | CREATE_NO_WINDOW | CREATE_UNICODE_ENVIRONMENT | prio_flag,
            env_ptr,
            cwd_w.as_ptr(),
            &mut si,
            &mut pi,
        )
    } == 0
    {
        let err = unsafe { GetLastError() };
        eprintln!("compute-supervise: failed to start `{}` (Win32 error {err})", opts.command[0]);
        unsafe {
            CloseHandle(out_r);
            CloseHandle(out_w);
            CloseHandle(err_r);
            CloseHandle(err_w);
            if nul != INVALID_HANDLE_VALUE && !nul.is_null() {
                CloseHandle(nul);
            }
            CloseHandle(port);
            CloseHandle(job);
        }
        return 127;
    }

    if unsafe { AssignProcessToJobObject(job, pi.h_process) } == 0 {
        unsafe {
            TerminateProcess(pi.h_process, 1);
            CloseHandle(pi.h_thread);
            CloseHandle(pi.h_process);
            CloseHandle(out_r);
            CloseHandle(out_w);
            CloseHandle(err_r);
            CloseHandle(err_w);
            if nul != INVALID_HANDLE_VALUE && !nul.is_null() {
                CloseHandle(nul);
            }
            CloseHandle(port);
            CloseHandle(job);
        }
        return 5;
    }
    if opts.bg_io {
        set_low_io_priority(pi.h_process);
    }

    let root_process = pi.h_process;
    let root_pid = pi.dw_process_id;
    unsafe {
        CloseHandle(out_w);
        CloseHandle(err_w);
        if nul != INVALID_HANDLE_VALUE && !nul.is_null() {
            CloseHandle(nul);
        }
    }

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

    let spawn_reader = |read_end: Handle, is_err: bool| {
        let raw = read_end as usize;
        let sieve_c = Arc::clone(&sieve);
        let bytes_c = Arc::clone(&out_bytes);
        let hit_c = Arc::clone(&event_hit);
        let buf_c = Arc::clone(&buffered_raw);
        let until = opts.until_log.clone();
        let fail = opts.fail_on.clone();
        let port_raw = port as usize;
        thread::spawn(move || {
            let mut file = unsafe { File::from_raw_handle(raw as Handle) };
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
                        unsafe { PostQueuedCompletionStatus(port_raw as Handle, 0, KILL_KEY, 0) };
                        return;
                    }
                }
                if let Some(ref re) = until {
                    if re.is_match(t) {
                        *h = Some((0, format!("until-log matched: {}", &t[..t.len().min(300)])));
                        unsafe { PostQueuedCompletionStatus(port_raw as Handle, 0, KILL_KEY, 0) };
                    }
                }
            };
            loop {
                match file.read(&mut buf) {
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
                                let mut b = buf_c.lock().unwrap();
                                b.push((is_err, chunk.to_vec()));
                            } else {
                                let mut b = buf_c.lock().unwrap();
                                b.clear();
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

    let h_out = spawn_reader(out_r, false);
    let h_err = spawn_reader(err_r, true);

    unsafe {
        ResumeThread(pi.h_thread);
        CloseHandle(pi.h_thread);
    }

    {
        let root_raw = root_process as usize;
        let port_raw = port as usize;
        thread::spawn(move || unsafe {
            WaitForSingleObject(root_raw as Handle, INFINITE);
            PostQueuedCompletionStatus(port_raw as Handle, 0, ROOT_KEY, 0);
        });
    }

    let stat_ms = opts.stat_ms.max(25);
    let mut prev_cpu_100ns = 0i64;
    let mut prev_io = 0u64;
    let mut prev_out = 0u64;
    let mut prev_tick = Instant::now();
    let mut flat_since = Instant::now();
    let mut spin_streak_ms = 0u64;

    let mut trigger_code: Option<i32> = None;
    let mut trigger_reason: Option<String> = None;
    let mut need_stack = false;

    loop {
        let mut msg = 0u32;
        let mut key = 0usize;
        let mut ov = 0usize;
        let got = unsafe {
            GetQueuedCompletionStatus(port, &mut msg, &mut key, &mut ov, stat_ms as u32) != 0
        };
        if got {
            if key == ROOT_KEY {
                break;
            }
            if key == KILL_KEY {
                if let Some((c, why)) = event_hit.lock().unwrap().clone() {
                    trigger_code = Some(c);
                    trigger_reason = Some(why);
                }
                break;
            }
            if key == job as usize && msg == JOB_OBJECT_MSG_ACTIVE_PROCESS_ZERO {
                break;
            }
            if key == job as usize && msg == JOB_OBJECT_MSG_NEW_PROCESS && opts.bg_io {
                lower_pid_io(ov as u32);
            }
        }

        let now = Instant::now();
        let dt_ms = now.duration_since(prev_tick).as_millis().max(1) as u64;
        if dt_ms < stat_ms && got {
            continue;
        }
        prev_tick = now;

        let a: JobObjectBasicAndIoAccountingInformation =
            query_job(job, JOB_OBJECT_BASIC_AND_IO_ACCOUNTING_INFORMATION);
        let cpu_100ns = a.total_user_time.saturating_add(a.total_kernel_time);
        let io = a
            .io_info
            .read_transfer_count
            .saturating_add(a.io_info.write_transfer_count)
            .saturating_add(a.io_info.other_transfer_count);
        let cur_out = out_bytes.load(Ordering::Relaxed);

        let d_cpu_ms = (cpu_100ns.saturating_sub(prev_cpu_100ns) as f64) / 10_000.0;
        let cpu_pct = (d_cpu_ms / dt_ms as f64) * 100.0;
        let moved = cpu_100ns != prev_cpu_100ns || io != prev_io || cur_out != prev_out;
        let out_moved = cur_out != prev_out;

        prev_cpu_100ns = cpu_100ns;
        prev_io = io;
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
        sample_job_stack(job, root_pid, 5)
    } else {
        None
    };

    let acct_before: JobObjectBasicAndIoAccountingInformation =
        query_job(job, JOB_OBJECT_BASIC_AND_IO_ACCOUNTING_INFORMATION);
    if acct_before.active_processes > 0 {
        unsafe { TerminateJobObject(job, trigger_code.unwrap_or(0) as u32) };
        while query_job::<JobObjectBasicAndIoAccountingInformation>(
            job,
            JOB_OBJECT_BASIC_AND_IO_ACCOUNTING_INFORMATION,
        )
        .active_processes
            > 0
        {
            let (mut msg, mut key, mut ov) = (0u32, 0usize, 0usize);
            if unsafe { GetQueuedCompletionStatus(port, &mut msg, &mut key, &mut ov, 50) != 0 }
                && key == job as usize
                && msg == JOB_OBJECT_MSG_ACTIVE_PROCESS_ZERO
            {
                break;
            }
        }
    }

    let _ = join_with_timeout(h_out, Duration::from_secs(2));
    let _ = join_with_timeout(h_err, Duration::from_secs(2));

    let mut root_exit = 0u32;
    unsafe { GetExitCodeProcess(root_process, &mut root_exit) };
    let final_code = if let Some(c) = trigger_code {
        c
    } else if opts.until_log.is_some() {
        126
    } else {
        root_exit as i32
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

    unsafe {
        CloseHandle(root_process);
        CloseHandle(port);
        CloseHandle(job);
    }
    final_code
}

// ---------------------------------------------------------------------------
// Guard mode: long-lived whole-server containment (the pc-sandbox supervisor,
// ported from tools/pc-sandbox/supervisor.cs so compute-supervise is the only
// supervisor binary). Spawns one command inside a kill-on-close Job Object
// (no breakaway flags, so every descendant is born contained), streams JSONL
// telemetry on stdout, and takes JSONL control lines on stdin:
//   {"cmd":"limits","cpuPct":N,"ramMb":M}  hot SetInformationJobObject
//   {"cmd":"suspend"} / {"cmd":"resume"}   freeze/thaw every process in the job
//   {"cmd":"killpid","pid":N}              end one in-job process
//   {"cmd":"tick"}                         emit a tick now
//   {"cmd":"kill"} / stdin EOF             TerminateJobObject, report, exit
// Child stdout/stderr go to --log (appended) or NUL; child stdin is NUL.
// Telemetry is also mirrored to --telemetry-file when given (Desktop launches).
// ---------------------------------------------------------------------------

pub struct GuardOptions {
    pub cmdline: String,
    pub cwd: String,
    pub cpu_pct: i32,
    pub ram_mb: i64,
    pub interval_ms: u64,
    pub log_path: Option<std::path::PathBuf>,
    pub telemetry_path: Option<std::path::PathBuf>,
    /// Child inherits the guard's own stdout/stderr (Desktop log piping); telemetry then goes to
    /// --telemetry-file only. Without a telemetry file, telemetry still uses stdout (daemon mode).
    pub passthrough_stdio: bool,
    /// JSON file {"cpuPct":N,"ramMb":M} polled every tick; changes are hot-applied like a limits line.
    pub limits_file: Option<std::path::PathBuf>,
}

enum GuardCtrl {
    Limits { cpu_pct: Option<i32>, ram_mb: Option<i64> },
    Suspend,
    Resume,
    KillPid(u32),
    Tick,
    Kill,
    Eof,
    RootExit,
}

/// Ticks go to the telemetry file at most this often (events always go): every process every second made the file
/// 1.2 GB. The process list rides on one file tick a minute.
const TELE_TICK_EVERY: Duration = Duration::from_secs(15);
const TELE_PROCS_EVERY: Duration = Duration::from_secs(60);

struct GuardSink {
    tele: Option<std::path::PathBuf>,
    stdout_enabled: bool,
    /// When the last tick went to the file, the job CPU (100 ns) at that moment, and when the last process list did.
    file_tick_at: Option<Instant>,
    file_tick_cpu: i64,
    file_procs_at: Option<Instant>,
}

impl GuardSink {
    fn emit(&mut self, line: &str) {
        if self.stdout_enabled {
            let mut o = io::stdout().lock();
            let _ = o.write_all(line.as_bytes());
            let _ = o.write_all(b"\n");
            let _ = o.flush();
        }
        self.to_file(line);
    }

    fn to_file(&self, line: &str) {
        if let Some(p) = self.tele.as_ref() {
            let _ = crate::rotating_log::append_line(p, line, crate::rotating_log::DEFAULT_MAX_BYTES, crate::rotating_log::DEFAULT_KEEP);
        }
    }
}

fn guard_proc_snapshot() -> HashMap<u32, (u32, String)> {
    let mut map = HashMap::new();
    let snap = unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) };
    if snap.is_null() || snap == INVALID_HANDLE_VALUE {
        return map;
    }
    let mut e: ProcessEntry32W = unsafe { std::mem::zeroed() };
    e.dw_size = std::mem::size_of::<ProcessEntry32W>() as u32;
    let mut ok = unsafe { Process32FirstW(snap, &mut e) } != 0;
    while ok {
        let name = wide_slice_to_string(&e.sz_exe_file);
        let name = name.split('\0').next().unwrap_or("").to_string();
        map.insert(e.th32_process_id, (e.th32_parent_process_id, name));
        ok = unsafe { Process32NextW(snap, &mut e) } != 0;
    }
    unsafe { CloseHandle(snap) };
    map
}

fn guard_priority_name(class: u32) -> &'static str {
    match class {
        0x0000_0040 => "Idle",
        0x0000_4000 => "BelowNormal",
        0x0000_8000 => "AboveNormal",
        0x0000_0080 => "High",
        0x0000_0100 => "RealTime",
        _ => "Normal",
    }
}

fn guard_proc_mem(pid: u32) -> (f64, f64, String) {
    let h = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) };
    if h.is_null() {
        return (0.0, 0.0, "Normal".to_string());
    }
    let mut c = ProcessMemoryCounters {
        cb: std::mem::size_of::<ProcessMemoryCounters>() as u32,
        ..Default::default()
    };
    let (mut ws, mut priv_mb) = (0.0f64, 0.0f64);
    if unsafe { K32GetProcessMemoryInfo(h, &mut c, c.cb) } != 0 {
        ws = c.working_set_size as f64 / (1024.0 * 1024.0);
        priv_mb = c.pagefile_usage as f64 / (1024.0 * 1024.0);
    }
    let prio = guard_priority_name(unsafe { GetPriorityClass(h) }).to_string();
    unsafe { CloseHandle(h) };
    (ws, priv_mb, prio)
}

fn guard_suspend_all(job: Handle, suspend: bool) -> i32 {
    type FnNtSuspendProcess = unsafe extern "system" fn(Handle) -> i32;
    let ntdll = unsafe { GetModuleHandleW(wide_null("ntdll.dll").as_ptr()) };
    if ntdll.is_null() {
        return 0;
    }
    let name: &[u8] = if suspend { b"NtSuspendProcess\0" } else { b"NtResumeProcess\0" };
    let p = unsafe { GetProcAddress(ntdll, name.as_ptr()) };
    if p.is_null() {
        return 0;
    }
    let f: FnNtSuspendProcess = unsafe { std::mem::transmute(p) };
    let mut count = 0i32;
    for pid in list_job_pids(job) {
        let h = unsafe { OpenProcess(0x0800 /*PROCESS_SUSPEND_RESUME*/, 0, pid) };
        if h.is_null() {
            continue;
        }
        if unsafe { f(h) } == 0 {
            count += 1;
        }
        unsafe { CloseHandle(h) };
    }
    count
}

fn guard_readback_limits(job: Handle) -> (i32, i64) {
    let ext: JobObjectExtendedLimitInformation =
        query_job(job, JOB_OBJECT_EXTENDED_LIMIT_INFORMATION);
    let ram_mb = if ext.basic_limit_information.limit_flags & JOB_OBJECT_LIMIT_JOB_MEMORY != 0 {
        (ext.job_memory_limit / (1024 * 1024)) as i64
    } else {
        0
    };
    let rate: JobObjectCpuRateControlInformation =
        query_job(job, JOB_OBJECT_CPU_RATE_CONTROL_INFORMATION);
    let cpu_pct = if rate.control_flags & JOB_OBJECT_CPU_RATE_CONTROL_ENABLE != 0 {
        (rate.cpu_rate / 100) as i32
    } else {
        100
    };
    (cpu_pct, ram_mb)
}

fn guard_clear_cpu_cap(job: Handle) {
    let rate = JobObjectCpuRateControlInformation {
        control_flags: 0,
        cpu_rate: 0,
    };
    set_job_info(job, JOB_OBJECT_CPU_RATE_CONTROL_INFORMATION, &rate);
}

fn guard_apply_limits(
    job: Handle,
    sink: &mut GuardSink,
    cur_cpu: &mut i32,
    cur_ram: &mut i64,
    cpu_pct: Option<i32>,
    ram_mb: Option<i64>,
) {
    if let Some(c) = cpu_pct {
        *cur_cpu = c;
    }
    if let Some(r) = ram_mb {
        *cur_ram = r;
    }
    let err = apply_job_caps(job, *cur_cpu, *cur_ram, false);
    if *cur_cpu >= 100 {
        guard_clear_cpu_cap(job);
    }
    let (rb_cpu, rb_ram) = guard_readback_limits(job);
    sink.emit(
        &serde_json::json!({
            "type": "limits", "ok": err == 0,
            "cpuPct": rb_cpu, "ramMb": rb_ram, "err": err,
        })
        .to_string(),
    );
}

#[allow(unused_assignments)]
// Node passes numbered pipes in the Windows CRT startup block. The layout is
// an i32 count, one flag byte per descriptor, then unaligned pointer-sized
// handles. Forward exactly that table, replacing the owner's control stdin
// with NUL. cmd.exe would discard the table before the server receives it.
fn inherited_stdio(nul: Handle) -> io::Result<Vec<u8>> {
    let mut parent = StartupInfoW::default();
    unsafe { GetStartupInfoW(&mut parent) };
    if parent.cb_reserved2 == 0 || parent.lp_reserved2.is_null() {
        return Ok(Vec::new());
    }
    let mut block = unsafe {
        std::slice::from_raw_parts(parent.lp_reserved2, parent.cb_reserved2 as usize)
    }.to_vec();
    let invalid = || io::Error::new(io::ErrorKind::InvalidData, "invalid CRT descriptor table");
    let count = u32::from_le_bytes(block.get(..4).ok_or_else(invalid)?.try_into().unwrap()) as usize;
    let width = std::mem::size_of::<Handle>();
    if count > block.len() || 4 + count * (1 + width) > block.len() {
        return Err(invalid());
    }
    if count <= 3 {
        return Ok(Vec::new());
    }
    block[4] = 0x81; // FOPEN | FDEV
    block[4 + count..4 + count + width].copy_from_slice(&(nul as usize).to_ne_bytes());
    Ok(block)
}

pub fn run_guard(opts: GuardOptions) -> i32 {
    if opts.cmdline.trim().is_empty() {
        eprintln!("compute-supervise guard: expected --cmdline <line> or a command after --");
        return 2;
    }
    unsafe { SetErrorMode(SEM_FAILCRITICALERRORS | SEM_NOGPFAULTERRORBOX) };

    let job = unsafe { CreateJobObjectW(std::ptr::null_mut(), std::ptr::null()) };
    if job.is_null() {
        eprintln!("compute-supervise guard: CreateJobObject failed: {}", unsafe { GetLastError() });
        return 3;
    }
    let port = unsafe { CreateIoCompletionPort(INVALID_HANDLE_VALUE, std::ptr::null_mut(), 0, 1) };
    let assoc = JobObjectAssociateCompletionPort {
        completion_key: job,
        completion_port: port,
    };
    set_job_info(job, JOB_OBJECT_ASSOCIATE_COMPLETION_PORT_INFORMATION, &assoc);
    let cap_err = apply_job_caps(job, opts.cpu_pct, opts.ram_mb, false);
    if cap_err != 0 {
        eprintln!("compute-supervise guard: SetInformationJobObject failed: {cap_err}");
        unsafe {
            CloseHandle(port);
            CloseHandle(job);
        }
        return 3;
    }

    let mut sa = SecurityAttributes {
        n_length: std::mem::size_of::<SecurityAttributes>() as u32,
        lp_security_descriptor: std::ptr::null_mut(),
        b_inherit_handle: 1,
    };
    let nul_w = wide_null("NUL");
    let nul_rw = unsafe { CreateFileW(nul_w.as_ptr(), 0xC000_0000, 3, &mut sa, 3, 0x80, std::ptr::null_mut()) };
    let log_handle: Handle = if opts.passthrough_stdio {
        INVALID_HANDLE_VALUE
    } else {
        match &opts.log_path {
            Some(p) => {
                let w = wide_null(&p.to_string_lossy());
                let fh = unsafe { CreateFileW(w.as_ptr(), 4 /*FILE_APPEND_DATA*/, 3, &mut sa, 4 /*OPEN_ALWAYS*/, 0x80, std::ptr::null_mut()) };
                if fh.is_null() {
                    nul_rw
                } else {
                    fh
                }
            }
            None => nul_rw,
        }
    };

    let mut descriptors = if opts.passthrough_stdio {
        match inherited_stdio(nul_rw) {
            Ok(block) => block,
            Err(error) => {
                eprintln!("compute-supervise guard: {error}");
                return 125;
            }
        }
    } else {
        Vec::new()
    };
    let cmdline = if descriptors.is_empty() {
        format!("cmd.exe /d /s /c \"{}\"", opts.cmdline)
    } else {
        opts.cmdline.clone()
    };
    let mut desktop = match JobDesktop::create() {
        Ok(desktop) => desktop,
        Err(error) => {
            eprintln!("compute-supervise: cannot isolate job desktop: {error}");
            return 125;
        }
    };
    let mut si = StartupInfoW {
        lp_desktop: desktop.name.as_mut_ptr(),
        cb: std::mem::size_of::<StartupInfoW>() as u32,
        dw_flags: STARTF_USESTDHANDLES,
        cb_reserved2: descriptors.len() as u16,
        lp_reserved2: if descriptors.is_empty() {
            std::ptr::null_mut()
        } else {
            descriptors.as_mut_ptr()
        },
        h_std_input: nul_rw,
        h_std_output: if opts.passthrough_stdio {
            unsafe { GetStdHandle(-11) }
        } else {
            log_handle
        },
        h_std_error: if opts.passthrough_stdio {
            unsafe { GetStdHandle(-12) }
        } else {
            log_handle
        },
        ..Default::default()
    };
    let mut pi = ProcessInformation::default();
    let mut cmd_w = wide_null(&cmdline);
    let cwd_w = wide_null(&opts.cwd);
    if unsafe {
        CreateProcessW(
            std::ptr::null(),
            cmd_w.as_mut_ptr(),
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            1,
            CREATE_SUSPENDED | CREATE_NO_WINDOW | CREATE_UNICODE_ENVIRONMENT | NORMAL_PRIORITY_CLASS,
            std::ptr::null(),
            cwd_w.as_ptr(),
            &mut si,
            &mut pi,
        )
    } == 0
    {
        let err = unsafe { GetLastError() };
        eprintln!("compute-supervise guard: failed to start guarded command (Win32 error {err})");
        unsafe {
            if log_handle != nul_rw && !log_handle.is_null() && log_handle != INVALID_HANDLE_VALUE {
                CloseHandle(log_handle);
            }
            if nul_rw != INVALID_HANDLE_VALUE && !nul_rw.is_null() {
                CloseHandle(nul_rw);
            }
            CloseHandle(port);
            CloseHandle(job);
        }
        return 127;
    }
    if unsafe { AssignProcessToJobObject(job, pi.h_process) } == 0 {
        let err = unsafe { GetLastError() };
        eprintln!("compute-supervise guard: AssignProcessToJobObject failed: {err}");
        unsafe {
            TerminateProcess(pi.h_process, 1);
            CloseHandle(pi.h_thread);
            CloseHandle(pi.h_process);
            if log_handle != nul_rw && !log_handle.is_null() && log_handle != INVALID_HANDLE_VALUE {
                CloseHandle(log_handle);
            }
            if nul_rw != INVALID_HANDLE_VALUE && !nul_rw.is_null() {
                CloseHandle(nul_rw);
            }
            CloseHandle(port);
            CloseHandle(job);
        }
        return 5;
    }
    let root_process = pi.h_process;
    let root_pid = pi.dw_process_id;
    unsafe { ResumeThread(pi.h_thread) };
    unsafe { CloseHandle(pi.h_thread) };
    if log_handle != nul_rw && !log_handle.is_null() && log_handle != INVALID_HANDLE_VALUE {
        unsafe { CloseHandle(log_handle) };
    }
    if nul_rw != INVALID_HANDLE_VALUE && !nul_rw.is_null() {
        unsafe { CloseHandle(nul_rw) };
    }

    // Agent work (shells and what they run) goes into a nested job capped by limits-file workCpuPct, so a cpuPct of 100
    // on this job leaves the server and the agent CLIs uncapped while builds stay capped.
    if let Some(limits) = opts.limits_file.clone() {
        let tele = opts.telemetry_path.clone();
        thread::spawn(move || run_work_cap(root_pid, Some(limits), WORK_CAP_EVERY_MS, tele));
    }
    let mut sink = GuardSink {
        stdout_enabled: !(opts.passthrough_stdio && opts.telemetry_path.is_some()),
        tele: opts.telemetry_path.clone(),
        file_tick_at: None,
        file_tick_cpu: 0,
        file_procs_at: None,
    };

    let (tx, rx) = std::sync::mpsc::channel::<GuardCtrl>();
    {
        let txw = tx.clone();
        let root_raw = root_process as usize;
        thread::spawn(move || {
            unsafe { WaitForSingleObject(root_raw as Handle, INFINITE) };
            let _ = txw.send(GuardCtrl::RootExit);
        });
    }
    {
        let txc = tx.clone();
        thread::spawn(move || {
            let stdin = io::stdin();
            let mut lines = BufReader::new(stdin).lines();
            while let Some(Ok(line)) = lines.next() {
                let v: serde_json::Value = match serde_json::from_str(&line) {
                    Ok(v) => v,
                    Err(_) => continue,
                };
                let cmd = v.get("cmd").and_then(|x| x.as_str()).unwrap_or("");
                let ctrl = match cmd {
                    "limits" => GuardCtrl::Limits {
                        cpu_pct: v.get("cpuPct").and_then(|x| x.as_i64()).map(|x| x as i32),
                        ram_mb: v.get("ramMb").and_then(|x| x.as_i64()),
                    },
                    "suspend" => GuardCtrl::Suspend,
                    "resume" => GuardCtrl::Resume,
                    "killpid" => GuardCtrl::KillPid(
                        v.get("pid").and_then(|x| x.as_i64()).unwrap_or(0).max(0) as u32,
                    ),
                    "tick" => GuardCtrl::Tick,
                    "kill" => GuardCtrl::Kill,
                    _ => continue,
                };
                if txc.send(ctrl).is_err() {
                    return;
                }
            }
            let _ = txc.send(GuardCtrl::Eof);
        });
    }
    drop(tx);

    let start = Instant::now();
    let mut cur_cpu = opts.cpu_pct;
    let mut cur_ram = opts.ram_mb;
    let mut suspended = false;
    let mut peak_commit = 0.0f64;
    let mut seen_total: u32 = 0;
    let mut last_cpu_100ns: i64 = 0;
    let mut last_tick = Instant::now() - Duration::from_millis(10_000);

    fn emit_tick(
        sink: &mut GuardSink,
        job: Handle,
        cur_cpu: i32,
        cur_ram: i64,
        suspended: bool,
        last_cpu_100ns: &mut i64,
        peak_commit: &mut f64,
        seen_total: &mut u32,
        since: Instant,
    ) {
        let acct: JobObjectBasicAndIoAccountingInformation =
            query_job(job, JOB_OBJECT_BASIC_AND_IO_ACCOUNTING_INFORMATION);
        if acct.total_processes > *seen_total {
            *seen_total = acct.total_processes;
        }
        let cpu_100ns = acct.total_user_time.saturating_add(acct.total_kernel_time);
        let wall_s = since.elapsed().as_secs_f64().max(0.001);
        let cpu_pct = ((cpu_100ns - *last_cpu_100ns) as f64 / 10_000_000.0) / wall_s * 100.0;
        *last_cpu_100ns = cpu_100ns;
        let file_due = sink.tele.is_some() && sink.file_tick_at.map_or(true, |t| t.elapsed() >= TELE_TICK_EVERY);
        let procs_due = file_due && sink.file_procs_at.map_or(true, |t| t.elapsed() >= TELE_PROCS_EVERY);
        if !sink.stdout_enabled && !file_due {
            return;
        }
        let want_procs = sink.stdout_enabled || procs_due;
        let snapshot = if want_procs { guard_proc_snapshot() } else { HashMap::new() };
        let pids = if want_procs { list_job_pids(job) } else { Vec::new() };
        let mut commit = 0.0f64;
        let mut ws_sum = 0.0f64;
        let mut procs = Vec::new();
        for pid in &pids {
            let (ws, priv_mb, prio) = guard_proc_mem(*pid);
            commit += priv_mb;
            ws_sum += ws;
            let (ppid, name) = snapshot
                .get(pid)
                .cloned()
                .unwrap_or((0, String::new()));
            let name = if name.is_empty() { image_name(*pid) } else { name };
            procs.push(serde_json::json!({
                "pid": pid, "ppid": ppid, "name": name,
                "wsMb": ws, "privMb": priv_mb, "prio": prio,
            }));
        }
        if commit > *peak_commit {
            *peak_commit = commit;
        }
        let now_ms = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis() as i64)
            .unwrap_or(0);
        let line = |cpu: f64, with_procs: bool| {
            let mut v = serde_json::json!({
                "type": "tick", "t": now_ms,
                "active": acct.active_processes, "total": acct.total_processes,
                "cpuPct": cpu, "limits": {"cpuPct": cur_cpu, "ramMb": cur_ram},
                "suspended": suspended,
            });
            if with_procs {
                v["commitMb"] = commit.into();
                v["wsMb"] = ws_sum.into();
                v["peakMb"] = (*peak_commit).into();
                v["procs"] = serde_json::Value::Array(procs.clone());
            }
            v.to_string()
        };
        if sink.stdout_enabled {
            let mut o = io::stdout().lock();
            let _ = o.write_all(line(cpu_pct, true).as_bytes());
            let _ = o.write_all(b"\n");
            let _ = o.flush();
        }
        if file_due {
            // CPU over the whole file interval, in % of one core like the per-tick figure.
            let window_s = sink.file_tick_at.map_or(wall_s, |t| t.elapsed().as_secs_f64().max(0.001));
            let window_cpu = if sink.file_tick_at.is_some() { ((cpu_100ns - sink.file_tick_cpu) as f64 / 10_000_000.0) / window_s * 100.0 } else { cpu_pct };
            sink.to_file(&line(window_cpu, procs_due));
            sink.file_tick_at = Some(Instant::now());
            sink.file_tick_cpu = cpu_100ns;
            if procs_due {
                sink.file_procs_at = Some(Instant::now());
            }
        }
    }

    sink.emit(
        &serde_json::json!({
            "type": "started", "rootPid": root_pid,
            "cpuPct": cur_cpu, "ramMb": cur_ram,
        })
        .to_string(),
    );

    let mut limits_file_sig = String::new();
    let mut teardown: Option<&'static str> = None;
    loop {
        match rx.recv_timeout(Duration::from_millis(50)) {
            Ok(GuardCtrl::Limits { cpu_pct, ram_mb }) => {
                guard_apply_limits(job, &mut sink, &mut cur_cpu, &mut cur_ram, cpu_pct, ram_mb);
            }
            Ok(GuardCtrl::Suspend) => {
                let n = guard_suspend_all(job, true);
                suspended = true;
                sink.emit(&serde_json::json!({"type":"suspend","count":n}).to_string());
            }
            Ok(GuardCtrl::Resume) => {
                let n = guard_suspend_all(job, false);
                suspended = false;
                sink.emit(&serde_json::json!({"type":"resume","count":n}).to_string());
            }
            Ok(GuardCtrl::KillPid(pid)) => {
                let ok = list_job_pids(job).contains(&pid) && pid > 0 && {
                    let h = unsafe { OpenProcess(0x0001 /*PROCESS_TERMINATE*/, 0, pid) };
                    let r = !h.is_null() && unsafe { TerminateProcess(h, 1) } != 0;
                    if !h.is_null() {
                        unsafe { CloseHandle(h) };
                    }
                    r
                };
                sink.emit(&serde_json::json!({"type":"killpid","pid":pid,"ok":ok}).to_string());
            }
            Ok(GuardCtrl::Tick) => {
                emit_tick(&mut sink, job, cur_cpu, cur_ram, suspended, &mut last_cpu_100ns, &mut peak_commit, &mut seen_total, last_tick);
                last_tick = Instant::now();
            }
            Ok(GuardCtrl::Kill) => {
                teardown = Some("killed");
                break;
            }
            Ok(GuardCtrl::Eof) => {
                teardown = Some("stdin-closed");
                break;
            }
            Ok(GuardCtrl::RootExit) => {
                teardown = Some("root-exit");
                break;
            }
            Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {}
            Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => {
                teardown = Some("stdin-closed");
                break;
            }
        }
        if last_tick.elapsed() >= Duration::from_millis(opts.interval_ms.max(50)) {
            if let Some(p) = &opts.limits_file {
                if let Ok(txt) = std::fs::read_to_string(p) {
                    if txt != limits_file_sig {
                        limits_file_sig = txt.clone();
                        if let Ok(v) = serde_json::from_str::<serde_json::Value>(&txt) {
                            guard_apply_limits(
                                job,
                                &mut sink,
                                &mut cur_cpu,
                                &mut cur_ram,
                                v.get("cpuPct").and_then(|x| x.as_i64()).map(|x| x as i32),
                                v.get("ramMb").and_then(|x| x.as_i64()),
                            );
                        }
                    }
                }
            }
            emit_tick(&mut sink, job, cur_cpu, cur_ram, suspended, &mut last_cpu_100ns, &mut peak_commit, &mut seen_total, last_tick);
            last_tick = Instant::now();
        }
    }
    let reason = teardown.unwrap_or("killed");
    let t0 = Instant::now();
    let acct: JobObjectBasicAndIoAccountingInformation =
        query_job(job, JOB_OBJECT_BASIC_AND_IO_ACCOUNTING_INFORMATION);
    if acct.active_processes > 0 {
        unsafe { TerminateJobObject(job, 1) };
        // Event wait: the kernel posts JOB_OBJECT_MSG_ACTIVE_PROCESS_ZERO when the job empties.
        while t0.elapsed() < Duration::from_secs(5) {
            let mut msg: u32 = 0;
            let mut key: usize = 0;
            let mut ov: usize = 0;
            let got = unsafe {
                GetQueuedCompletionStatus(port, &mut msg, &mut key, &mut ov, 100)
            };
            if got != 0 && key == job as usize && msg == JOB_OBJECT_MSG_ACTIVE_PROCESS_ZERO {
                break;
            }
            if got == 0 {
                let a: JobObjectBasicAndIoAccountingInformation =
                    query_job(job, JOB_OBJECT_BASIC_AND_IO_ACCOUNTING_INFORMATION);
                if a.active_processes == 0 {
                    break;
                }
            }
        }
    }
    let teardown_ms = t0.elapsed().as_secs_f64() * 1000.0;
    let after: JobObjectBasicAndIoAccountingInformation =
        query_job(job, JOB_OBJECT_BASIC_AND_IO_ACCOUNTING_INFORMATION);
    let mut root_exit = 0u32;
    unsafe { GetExitCodeProcess(root_process, &mut root_exit) };
    sink.emit(
        &serde_json::json!({
            "type": "exit", "reason": reason, "rootExit": root_exit,
            "seen": after.total_processes.max(seen_total),
            "teardownMs": teardown_ms, "survivors": after.active_processes,
        })
        .to_string(),
    );
    unsafe {
        CloseHandle(root_process);
        CloseHandle(port);
        CloseHandle(job);
    }
    let _ = start;
    if reason == "root-exit" {
        root_exit as i32
    } else {
        0
    }
}

// ---------- work cap: agent work in a nested, capped job; the server and agent CLIs outside the cap ----------

const PROCESS_SET_QUOTA: u32 = 0x0100;
const PROCESS_TERMINATE_RIGHT: u32 = 0x0001;

fn process_created(h: Handle) -> i64 {
    let (mut c, mut e, mut k, mut u) = (FileTime::default(), FileTime::default(), FileTime::default(), FileTime::default());
    if unsafe { GetProcessTimes(h, &mut c, &mut e, &mut k, &mut u) } == 0 {
        return 0;
    }
    c.to_i64()
}

/// One work job: a job nested inside an agent session's job (or the guard's, for shells the server starts) holding that
/// session's shells and everything they run, with a hard CPU cap the budget split sets.
pub struct WorkCap {
    job: Handle,
    cap: f64,
    placed: HashSet<(u32, i64)>,
    skipped: HashSet<(u32, i64)>,
    last_at: Instant,
    /// CPU time (100 ns) placed processes had already used when they joined: job accounting counts a process's whole
    /// past CPU the moment it joins, so work CPU = job total - this. Children born inside start at zero.
    joined_base: i64,
    last_total: i64,
}

enum Placement {
    Placed,
    Already,
    Skipped,
    Failed(u32),
}

impl WorkCap {
    /// Named ("Local\\compute-work-<owner pid>-<owner creation FILETIME>"): the git-bash shim joins the same job before it
    /// starts each command (a command already in the shim's own job can never be moved into a sibling job from outside),
    /// and a restarted helper or the guard reopens it rather than adding a second cap beside the first.
    pub fn new(owner: u32) -> Option<Self> {
        let oh = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, owner) };
        if oh.is_null() {
            return None;
        }
        let created = process_created(oh);
        unsafe { CloseHandle(oh) };
        let name = wide_null(&format!("Local\\compute-work-{owner}-{created}"));
        let job = unsafe { CreateJobObjectW(std::ptr::null_mut(), name.as_ptr()) };
        if job.is_null() {
            return None;
        }
        // No kill-on-close: if this closes, the work keeps running in the session's job. A reopened job already holds
        // CPU history: measure from now.
        let acct: JobObjectBasicAndIoAccountingInformation = query_job(job, JOB_OBJECT_BASIC_AND_IO_ACCOUNTING_INFORMATION);
        let last_total = acct.total_user_time.saturating_add(acct.total_kernel_time);
        Some(WorkCap { job, cap: -1.0, placed: HashSet::new(), skipped: HashSet::new(), last_at: Instant::now(), joined_base: 0, last_total })
    }

    /// Hard cap in % of the whole machine; <= 0 or >= 100 clears it.
    pub fn set_cap(&mut self, pct: f64) {
        let rate = (pct * 100.0).round() as u32;
        if self.cap >= 0.0 && (self.cap * 100.0).round() as u32 == rate {
            return;
        }
        self.cap = pct;
        if pct <= 0.0 || pct >= 100.0 {
            guard_clear_cpu_cap(self.job);
            return;
        }
        let info = JobObjectCpuRateControlInformation {
            control_flags: JOB_OBJECT_CPU_RATE_CONTROL_ENABLE | JOB_OBJECT_CPU_RATE_CONTROL_HARD_CAP,
            cpu_rate: rate.clamp(1, 10_000),
        };
        set_job_info(self.job, JOB_OBJECT_CPU_RATE_CONTROL_INFORMATION, &info);
    }

    /// Places one process. Only a process already in some job (the guard's: a free process is never captured) and created
    /// after its parent (a reused parent pid is not its parent) is placed. Children of a placed shell start inside on their
    /// own; the sweep catches the ones a shell started before it was placed.
    fn place(&mut self, pid: u32, snap: &HashMap<u32, (u32, String)>) -> Placement {
        let h = unsafe { OpenProcess(PROCESS_SET_QUOTA | PROCESS_TERMINATE_RIGHT | PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) };
        if h.is_null() {
            return Placement::Skipped;
        }
        let created = process_created(h);
        let id = (pid, created);
        let out = if self.placed.contains(&id) {
            Placement::Already
        } else if self.skipped.contains(&id) {
            Placement::Skipped
        } else {
            let ppid = snap.get(&pid).map(|(p, _)| *p).unwrap_or(0);
            let ph = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, ppid) };
            let parent_ok = !ph.is_null() && process_created(ph) <= created;
            if !ph.is_null() {
                unsafe { CloseHandle(ph) };
            }
            let (mut in_any, mut in_work): (Bool, Bool) = (0, 0);
            unsafe {
                IsProcessInJob(h, std::ptr::null_mut(), &mut in_any);
                IsProcessInJob(h, self.job, &mut in_work);
            }
            if in_work != 0 {
                self.placed.insert(id);
                Placement::Already
            } else if !parent_ok || in_any == 0 {
                self.skipped.insert(id);
                Placement::Skipped
            } else if unsafe { AssignProcessToJobObject(self.job, h) } != 0 {
                let (mut c, mut e, mut k, mut u) = (FileTime::default(), FileTime::default(), FileTime::default(), FileTime::default());
                if unsafe { GetProcessTimes(h, &mut c, &mut e, &mut k, &mut u) } != 0 {
                    self.joined_base += k.to_i64().saturating_add(u.to_i64());
                }
                self.placed.insert(id);
                Placement::Placed
            } else {
                // ERROR_ACCESS_DENIED (5): the process sits in another job under the session's (a compute job's own
                // clamp), which already caps it.
                let err = unsafe { GetLastError() };
                self.skipped.insert(id);
                // A process that exited between the snapshot and here refuses with the same error 5: it is gone, not
                // escaping (most agent commands live well under a second).
                let mut code: Dword = 0;
                let exited = unsafe { GetExitCodeProcess(h, &mut code) } != 0 && code != 259; // 259 = STILL_ACTIVE
                if exited {
                    Placement::Skipped
                } else {
                    Placement::Failed(err)
                }
            }
        };
        unsafe { CloseHandle(h) };
        out
    }

    /// CPU since the last call, in % of the whole machine.
    fn measure(&mut self, ncpu: f64) -> f64 {
        let acct: JobObjectBasicAndIoAccountingInformation = query_job(self.job, JOB_OBJECT_BASIC_AND_IO_ACCOUNTING_INFORMATION);
        let total = acct.total_user_time.saturating_add(acct.total_kernel_time) - self.joined_base;
        let wall = self.last_at.elapsed().as_secs_f64().max(0.001);
        let pct = (total - self.last_total).max(0) as f64 / 10_000_000.0 / wall * 100.0 / ncpu;
        self.last_total = total;
        self.last_at = Instant::now();
        pct
    }

    fn active(&self) -> u32 {
        let acct: JobObjectBasicAndIoAccountingInformation = query_job(self.job, JOB_OBJECT_BASIC_AND_IO_ACCOUNTING_INFORMATION);
        acct.active_processes
    }
}

impl Drop for WorkCap {
    fn drop(&mut self) {
        unsafe { CloseHandle(self.job) };
    }
}

/// Every agent session's work job under one guarded root, sharing one CPU budget (see work_cap::split_budget).
pub struct WorkGroups {
    root: u32,
    groups: HashMap<u32, WorkCap>,
    ncpu: f64,
    pub placed: usize,
    pub failed: usize,
    pub errors: HashMap<u32, u32>,
    /// Failed placements by "image name <- parent image name", for telling which tree refuses its work job.
    pub failed_names: HashMap<String, u32>,
    pub usage: Vec<(u32, f64)>,
    pub caps: Vec<(u32, f64)>,
}

impl WorkGroups {
    pub fn new(root: u32) -> Self {
        let ncpu = std::thread::available_parallelism().map(|n| n.get()).unwrap_or(1) as f64;
        WorkGroups { root, groups: HashMap::new(), ncpu, placed: 0, failed: 0, errors: HashMap::new(), failed_names: HashMap::new(), usage: Vec::new(), caps: Vec::new() }
    }

    /// Places new work processes into their session's work job; drops jobs whose session is gone and that are empty.
    pub fn sweep(&mut self) {
        let snap = guard_proc_snapshot();
        for (pid, owner) in crate::work_cap::work_groups(&snap, self.root) {
            if !self.groups.contains_key(&owner) {
                let Some(wc) = WorkCap::new(owner) else { continue };
                self.groups.insert(owner, wc);
            }
            match self.groups.get_mut(&owner).map(|g| g.place(pid, &snap)) {
                Some(Placement::Placed) => self.placed += 1,
                Some(Placement::Failed(e)) => {
                    self.failed += 1;
                    *self.errors.entry(e).or_default() += 1;
                    let name = |p: u32| snap.get(&p).map(|(_, n)| n.as_str()).unwrap_or("?");
                    let ppid = snap.get(&pid).map(|(pp, _)| *pp).unwrap_or(0);
                    *self.failed_names.entry(format!("{} <- {}", name(pid), name(ppid))).or_default() += 1;
                }
                _ => {}
            }
        }
        let live: HashSet<u32> = snap.keys().copied().collect();
        self.groups.retain(|owner, g| {
            g.placed.retain(|(p, _)| live.contains(p));
            g.skipped.retain(|(p, _)| live.contains(p));
            live.contains(owner) || g.active() > 0
        });
    }

    /// Measures every group and sets its cap from `budget` (% of the machine; None, 0 or 100 = no cap).
    pub fn rebalance(&mut self, budget: Option<f64>) {
        let ncpu = self.ncpu;
        self.usage = self.groups.iter_mut().map(|(o, g)| (*o, g.measure(ncpu))).collect();
        self.caps = match budget {
            Some(b) if b > 0.0 && b < 100.0 => crate::work_cap::split_budget(b, &self.usage, 1.0),
            _ => self.usage.iter().map(|(o, _)| (*o, 0.0)).collect(),
        };
        for (o, c) in &self.caps {
            if let Some(g) = self.groups.get_mut(o) {
                g.set_cap(*c);
            }
        }
    }
}

/// How often the work cap sweeps for shells to place and re-splits the budget. Shims join their session's work job
/// themselves as they start (git-bash-shim), so the sweep only catches shells started some other way; at 250 ms it cost
/// ~9% of a core (2.7 s CPU every 30 s on Jon's PC, 2026-12-21).
pub const WORK_CAP_EVERY_MS: u64 = 5_000;

/// Runs the work cap for `root` until it exits: sweeps every `interval_ms`, re-reads `workCpuPct` (% of the machine) from
/// the limits file and re-splits it every second, and appends a {"type":"work"} line to the telemetry file every 5 s.
pub fn run_work_cap(root: u32, limits_file: Option<std::path::PathBuf>, interval_ms: u64, telemetry: Option<std::path::PathBuf>) -> i32 {
    let rh = unsafe { OpenProcess(SYNCHRONIZE | PROCESS_QUERY_LIMITED_INFORMATION, 0, root) };
    if rh.is_null() {
        eprintln!("compute-supervise work-cap: root pid {root} is not running");
        return 3;
    }
    let mut wg = WorkGroups::new(root);
    let tele = telemetry;
    let mut last_split = Instant::now();
    let mut last_emit = Instant::now();
    let mut budget: Option<f64> = None;
    loop {
        wg.sweep();
        if last_split.elapsed() >= Duration::from_millis(interval_ms.max(1_000)) {
            budget = limits_file
                .as_ref()
                .and_then(|p| std::fs::read_to_string(p).ok())
                .and_then(|t| crate::work_cap::work_cap_from_limits(&t))
                .map(|c| c as f64);
            wg.rebalance(budget);
            last_split = Instant::now();
        }
        if last_emit.elapsed() >= Duration::from_secs(60) {
            let now_ms = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0);
            let r1 = |x: f64| (x * 10.0).round() / 10.0;
            let groups: Vec<serde_json::Value> = wg
                .usage
                .iter()
                .map(|(o, u)| {
                    let cap = wg.caps.iter().find(|(c, _)| c == o).map(|(_, c)| *c).unwrap_or(0.0);
                    serde_json::json!({"owner": o, "pct": r1(*u), "cap": r1(cap)})
                })
                .collect();
            let line = serde_json::json!({
                "type": "work", "t": now_ms, "rootPid": root, "budgetPct": budget,
                "workPct": r1(wg.usage.iter().map(|(_, u)| u).sum::<f64>()),
                "groups": groups, "placed": wg.placed, "failed": wg.failed,
                "errors": wg.errors.iter().map(|(k, v)| (k.to_string(), *v)).collect::<HashMap<String, u32>>(),
                "failedNames": wg.failed_names,
            })
            .to_string();
            match tele.as_ref() {
                Some(p) => {
                    let _ = crate::rotating_log::append_line(p, &line, crate::rotating_log::DEFAULT_MAX_BYTES, crate::rotating_log::DEFAULT_KEEP);
                }
                None => println!("{line}"),
            }
            wg.placed = 0;
            wg.failed = 0;
            wg.errors.clear();
            wg.failed_names.clear();
            last_emit = Instant::now();
        }
        if unsafe { WaitForSingleObject(rh, interval_ms.max(50) as u32) } == WAIT_OBJECT_0 {
            break;
        }
    }
    unsafe { CloseHandle(rh) };
    0
}
