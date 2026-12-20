#![cfg(windows)]

use std::collections::HashMap;
use std::ffi::{c_void, OsString};
use std::os::windows::ffi::{OsStrExt, OsStringExt};
use std::path::Path;
use std::time::{Duration, Instant};

use crate::stack::{StackReport, ThreadStack};
use crate::symbol::{
    aggregate_samples, classify_thread, demangle_symbol, shorten_source_path, RawFrame,
};

type Handle = *mut c_void;
type Bool = i32;
type Dword = u32;
type Word = u16;
type Ulong = u32;
type Ulong64 = u64;
type Dword64 = u64;

const INVALID_HANDLE_VALUE: Handle = -1isize as Handle;
const PROCESS_QUERY_INFORMATION: Dword = 0x0400;
const PROCESS_VM_READ: Dword = 0x0010;
const THREAD_SUSPEND_RESUME: Dword = 0x0002;
const THREAD_GET_CONTEXT: Dword = 0x0008;
const THREAD_QUERY_INFORMATION: Dword = 0x0040;
const TH32CS_SNAPTHREAD: Dword = 0x0000_0004;
const IMAGE_FILE_MACHINE_AMD64: Dword = 0x8664;
const ADDR_MODE_FLAT: u32 = 3;
const CONTEXT_AMD64_FULL: Dword = 0x0010_000B;

const SYMOPT_UNDNAME: Dword = 0x0000_0002;
const SYMOPT_DEFERRED_LOADS: Dword = 0x0000_0004;
const SYMOPT_LOAD_LINES: Dword = 0x0000_0010;
const SYMOPT_FAIL_CRITICAL_ERRORS: Dword = 0x0000_0200;

#[repr(C)]
#[derive(Clone, Copy, Default)]
struct FileTime {
    low: Dword,
    high: Dword,
}

impl FileTime {
    fn to_u64(self) -> u64 {
        ((self.high as u64) << 32) | (self.low as u64)
    }
}

#[repr(C)]
struct ThreadEntry32 {
    dw_size: Dword,
    cnt_usage: Dword,
    th32_thread_id: Dword,
    th32_owner_process_id: Dword,
    tp_base_pri: i32,
    tp_delta_pri: i32,
    dw_flags: Dword,
}

#[repr(C, align(16))]
#[derive(Clone)]
struct ContextAmd64 {
    p1_home: u64,
    p2_home: u64,
    p3_home: u64,
    p4_home: u64,
    p5_home: u64,
    p6_home: u64,
    context_flags: Dword,
    mx_csr: Dword,
    seg_cs: Word,
    seg_ds: Word,
    seg_es: Word,
    seg_fs: Word,
    seg_gs: Word,
    seg_ss: Word,
    e_flags: Dword,
    dr0: u64,
    dr1: u64,
    dr2: u64,
    dr3: u64,
    dr6: u64,
    dr7: u64,
    rax: u64,
    rcx: u64,
    rdx: u64,
    rbx: u64,
    rsp: u64,
    rbp: u64,
    rsi: u64,
    rdi: u64,
    r8: u64,
    r9: u64,
    r10: u64,
    r11: u64,
    r12: u64,
    r13: u64,
    r14: u64,
    r15: u64,
    rip: u64,
    rest: [u8; 1232 - 256],
}

impl Default for ContextAmd64 {
    fn default() -> Self {
        Self {
            p1_home: 0,
            p2_home: 0,
            p3_home: 0,
            p4_home: 0,
            p5_home: 0,
            p6_home: 0,
            context_flags: CONTEXT_AMD64_FULL,
            mx_csr: 0,
            seg_cs: 0,
            seg_ds: 0,
            seg_es: 0,
            seg_fs: 0,
            seg_gs: 0,
            seg_ss: 0,
            e_flags: 0,
            dr0: 0,
            dr1: 0,
            dr2: 0,
            dr3: 0,
            dr6: 0,
            dr7: 0,
            rax: 0,
            rcx: 0,
            rdx: 0,
            rbx: 0,
            rsp: 0,
            rbp: 0,
            rsi: 0,
            rdi: 0,
            r8: 0,
            r9: 0,
            r10: 0,
            r11: 0,
            r12: 0,
            r13: 0,
            r14: 0,
            r15: 0,
            rip: 0,
            rest: [0u8; 1232 - 256],
        }
    }
}

#[repr(C)]
#[derive(Clone, Copy, Default)]
struct Address64 {
    offset: Dword64,
    segment: Word,
    mode: u32,
}

#[repr(C)]
#[derive(Clone, Copy, Default)]
struct KdHelp64 {
    thread: Dword64,
    th_callback_stack: Dword,
    th_callback_bstore: Dword,
    next_callback: Dword,
    frame_pointer: Dword,
    ki_call_user_mode: Dword64,
    ke_user_callback_dispatcher: Dword64,
    system_range_start: Dword64,
    ki_user_exception_dispatcher: Dword64,
    stack_base: Dword64,
    stack_limit: Dword64,
    build_version: Dword,
    retpoline_stub_function_table_size: Dword,
    retpoline_stub_function_table: Dword64,
    retpoline_stub_offset: Dword,
    retpoline_stub_size: Dword,
    reserved0: [Dword64; 2],
}

#[repr(C)]
#[derive(Clone, Copy)]
struct StackFrame64 {
    addr_pc: Address64,
    addr_return: Address64,
    addr_frame: Address64,
    addr_stack: Address64,
    addr_bstore: Address64,
    func_table_entry: *mut c_void,
    params: [Dword64; 4],
    far: Bool,
    r#virtual: Bool,
    reserved: [Dword64; 3],
    kd_help: KdHelp64,
}

impl Default for StackFrame64 {
    fn default() -> Self {
        Self {
            addr_pc: Address64::default(),
            addr_return: Address64::default(),
            addr_frame: Address64::default(),
            addr_stack: Address64::default(),
            addr_bstore: Address64::default(),
            func_table_entry: std::ptr::null_mut(),
            params: [0; 4],
            far: 0,
            r#virtual: 0,
            reserved: [0; 3],
            kd_help: KdHelp64::default(),
        }
    }
}

#[repr(C)]
struct SymbolInfoW {
    size_of_struct: Ulong,
    type_index: Ulong,
    reserved: [Ulong64; 2],
    index: Ulong,
    size: Ulong,
    mod_base: Ulong64,
    flags: Ulong,
    value: Ulong64,
    address: Ulong64,
    register: Ulong,
    scope: Ulong,
    tag: Ulong,
    name_len: Ulong,
    max_name_len: Ulong,
    name: [u16; 1],
}

#[repr(C)]
struct SymbolInfoWBuf {
    info: SymbolInfoW,
    extra: [u16; 512],
}

#[repr(C)]
struct ImagehlpLineW64 {
    size_of_struct: Dword,
    key: *mut c_void,
    line_number: Dword,
    file_name: *mut u16,
    address: Dword64,
}

#[repr(C)]
struct Guid {
    data1: u32,
    data2: u16,
    data3: u16,
    data4: [u8; 8],
}

#[repr(C)]
struct ImagehlpModuleW64 {
    size_of_struct: Dword,
    base_of_image: Dword64,
    image_size: Dword,
    time_date_stamp: Dword,
    check_sum: Dword,
    num_syms: Dword,
    sym_type: i32,
    module_name: [u16; 32],
    image_name: [u16; 256],
    loaded_image_name: [u16; 256],
    loaded_pdb_name: [u16; 256],
    cv_sig: Dword,
    cv_data: [u16; 260 * 3],
    pdb_sig: Dword,
    pdb_sig70: Guid,
    pdb_age: Dword,
    pdb_unmatched: Bool,
    dbg_unmatched: Bool,
    line_numbers: Bool,
    global_symbols: Bool,
    type_info: Bool,
    source_indexed: Bool,
    publics: Bool,
    machine_type: Dword,
    reserved: Dword,
}

#[link(name = "kernel32")]
extern "system" {
    fn CloseHandle(handle: Handle) -> Bool;
    fn OpenProcess(access: Dword, inherit: Bool, pid: Dword) -> Handle;
    fn QueryFullProcessImageNameW(
        process: Handle,
        flags: Dword,
        exe_name: *mut u16,
        size: *mut Dword,
    ) -> Bool;
    fn CreateToolhelp32Snapshot(flags: Dword, pid: Dword) -> Handle;
    fn Thread32First(snapshot: Handle, entry: *mut ThreadEntry32) -> Bool;
    fn Thread32Next(snapshot: Handle, entry: *mut ThreadEntry32) -> Bool;
    fn OpenThread(access: Dword, inherit: Bool, tid: Dword) -> Handle;
    fn GetThreadTimes(
        thread: Handle,
        creation: *mut FileTime,
        exit: *mut FileTime,
        kernel: *mut FileTime,
        user: *mut FileTime,
    ) -> Bool;
    fn SuspendThread(thread: Handle) -> Dword;
    fn ResumeThread(thread: Handle) -> Dword;
    fn GetThreadContext(thread: Handle, ctx: *mut ContextAmd64) -> Bool;
    fn LoadLibraryW(name: *const u16) -> Handle;
    fn FreeLibrary(module: Handle) -> Bool;
    fn GetProcAddress(module: Handle, name: *const u8) -> *const c_void;
    fn GetLastError() -> Dword;
}

struct OwnedHandle(Handle);

impl OwnedHandle {
    fn new(h: Handle) -> Option<Self> {
        if h.is_null() || h == INVALID_HANDLE_VALUE {
            None
        } else {
            Some(Self(h))
        }
    }
    fn raw(&self) -> Handle {
        self.0
    }
}

impl Drop for OwnedHandle {
    fn drop(&mut self) {
        unsafe {
            CloseHandle(self.0);
        }
    }
}

struct SuspendGuard(Handle);
impl Drop for SuspendGuard {
    fn drop(&mut self) {
        unsafe {
            ResumeThread(self.0);
        }
    }
}

type FnSymSetOptions = unsafe extern "system" fn(Dword) -> Dword;
type FnSymInitializeW = unsafe extern "system" fn(Handle, *const u16, Bool) -> Bool;
type FnSymCleanup = unsafe extern "system" fn(Handle) -> Bool;
type FnStackWalk64 = unsafe extern "system" fn(
    Dword,
    Handle,
    Handle,
    *mut StackFrame64,
    *mut c_void,
    *const c_void,
    *const c_void,
    *const c_void,
    *const c_void,
) -> Bool;
type FnSymFromAddrW =
    unsafe extern "system" fn(Handle, Dword64, *mut Dword64, *mut SymbolInfoW) -> Bool;
type FnSymGetLineFromAddrW64 =
    unsafe extern "system" fn(Handle, Dword64, *mut Dword, *mut ImagehlpLineW64) -> Bool;
type FnSymGetModuleInfoW64 =
    unsafe extern "system" fn(Handle, Dword64, *mut ImagehlpModuleW64) -> Bool;

struct DbgHelp {
    dll: Handle,
    sym_set_options: FnSymSetOptions,
    sym_initialize_w: FnSymInitializeW,
    sym_cleanup: FnSymCleanup,
    stack_walk64: FnStackWalk64,
    sym_function_table_access64: *const c_void,
    sym_get_module_base64: *const c_void,
    sym_from_addr_w: FnSymFromAddrW,
    sym_get_line_from_addr_w64: FnSymGetLineFromAddrW64,
    sym_get_module_info_w64: FnSymGetModuleInfoW64,
}

impl DbgHelp {
    fn load() -> Result<Self, String> {
        let name: Vec<u16> = "dbghelp.dll\0".encode_utf16().collect();
        let dll = unsafe { LoadLibraryW(name.as_ptr()) };
        if dll.is_null() {
            return Err(format!(
                "LoadLibraryW(dbghelp.dll) failed: err={}",
                unsafe { GetLastError() }
            ));
        }
        unsafe fn sym(dll: Handle, name: &[u8]) -> Result<*const c_void, String> {
            let p = GetProcAddress(dll, name.as_ptr());
            if p.is_null() {
                Err(format!(
                    "GetProcAddress({}) failed",
                    String::from_utf8_lossy(name)
                ))
            } else {
                Ok(p)
            }
        }
        unsafe {
            Ok(Self {
                dll,
                sym_set_options: std::mem::transmute(sym(dll, b"SymSetOptions\0")?),
                sym_initialize_w: std::mem::transmute(sym(dll, b"SymInitializeW\0")?),
                sym_cleanup: std::mem::transmute(sym(dll, b"SymCleanup\0")?),
                stack_walk64: std::mem::transmute(sym(dll, b"StackWalk64\0")?),
                sym_function_table_access64: sym(dll, b"SymFunctionTableAccess64\0")?,
                sym_get_module_base64: sym(dll, b"SymGetModuleBase64\0")?,
                sym_from_addr_w: std::mem::transmute(sym(dll, b"SymFromAddrW\0")?),
                sym_get_line_from_addr_w64: std::mem::transmute(sym(
                    dll,
                    b"SymGetLineFromAddrW64\0",
                )?),
                sym_get_module_info_w64: std::mem::transmute(sym(dll, b"SymGetModuleInfoW64\0")?),
            })
        }
    }
}

impl Drop for DbgHelp {
    fn drop(&mut self) {
        unsafe {
            FreeLibrary(self.dll);
        }
    }
}

fn query_exe_path(proc_handle: Handle) -> Option<String> {
    let mut buf = vec![0u16; 1024];
    let mut len = buf.len() as Dword;
    let ok = unsafe { QueryFullProcessImageNameW(proc_handle, 0, buf.as_mut_ptr(), &mut len) };
    if ok != 0 && len > 0 {
        let s = OsString::from_wide(&buf[..len as usize]);
        Some(s.to_string_lossy().into_owned())
    } else {
        None
    }
}

fn list_process_threads(pid: u32) -> Vec<u32> {
    let mut tids = Vec::new();
    let snap = match OwnedHandle::new(unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPTHREAD, 0) }) {
        Some(h) => h,
        None => return tids,
    };
    let mut te = ThreadEntry32 {
        dw_size: std::mem::size_of::<ThreadEntry32>() as Dword,
        cnt_usage: 0,
        th32_thread_id: 0,
        th32_owner_process_id: 0,
        tp_base_pri: 0,
        tp_delta_pri: 0,
        dw_flags: 0,
    };
    if unsafe { Thread32First(snap.raw(), &mut te) } != 0 {
        loop {
            if te.th32_owner_process_id == pid {
                tids.push(te.th32_thread_id);
            }
            if unsafe { Thread32Next(snap.raw(), &mut te) } == 0 {
                break;
            }
        }
    }
    tids
}

fn thread_cpu_100ns(tid: u32) -> Option<u64> {
    let th = OwnedHandle::new(unsafe { OpenThread(THREAD_QUERY_INFORMATION, 0, tid) })?;
    let mut c = FileTime::default();
    let mut e = FileTime::default();
    let mut k = FileTime::default();
    let mut u = FileTime::default();
    if unsafe { GetThreadTimes(th.raw(), &mut c, &mut e, &mut k, &mut u) } != 0 {
        Some(k.to_u64() + u.to_u64())
    } else {
        None
    }
}

fn wide_zstr(ptr: *const u16) -> String {
    if ptr.is_null() {
        return String::new();
    }
    let mut len = 0usize;
    unsafe {
        while *ptr.add(len) != 0 && len < 1024 {
            len += 1;
        }
        OsString::from_wide(std::slice::from_raw_parts(ptr, len))
            .to_string_lossy()
            .into_owned()
    }
}

fn wide_arr(buf: &[u16]) -> String {
    let len = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
    OsString::from_wide(&buf[..len])
        .to_string_lossy()
        .into_owned()
}

fn walk_thread_once(
    dbg: &DbgHelp,
    proc_handle: Handle,
    tid: u32,
    max_frames: usize,
) -> Option<Vec<u64>> {
    let th = OwnedHandle::new(unsafe {
        OpenThread(
            THREAD_SUSPEND_RESUME | THREAD_GET_CONTEXT | THREAD_QUERY_INFORMATION,
            0,
            tid,
        )
    })?;

    let prev_suspend = unsafe { SuspendThread(th.raw()) };
    if prev_suspend == u32::MAX {
        return None;
    }
    let _resume = SuspendGuard(th.raw());

    let mut ctx = ContextAmd64::default();
    ctx.context_flags = CONTEXT_AMD64_FULL;
    if unsafe { GetThreadContext(th.raw(), &mut ctx) } == 0 {
        return None;
    }

    let mut frame = StackFrame64::default();
    frame.addr_pc = Address64 {
        offset: ctx.rip,
        segment: 0,
        mode: ADDR_MODE_FLAT,
    };
    frame.addr_frame = Address64 {
        offset: ctx.rbp,
        segment: 0,
        mode: ADDR_MODE_FLAT,
    };
    frame.addr_stack = Address64 {
        offset: ctx.rsp,
        segment: 0,
        mode: ADDR_MODE_FLAT,
    };

    let mut addrs = Vec::with_capacity(max_frames.min(64));
    for _ in 0..max_frames.min(64) {
        let ok = unsafe {
            (dbg.stack_walk64)(
                IMAGE_FILE_MACHINE_AMD64,
                proc_handle,
                th.raw(),
                &mut frame,
                &mut ctx as *mut _ as *mut c_void,
                std::ptr::null(),
                dbg.sym_function_table_access64,
                dbg.sym_get_module_base64,
                std::ptr::null(),
            )
        };
        if ok == 0 || frame.addr_pc.offset == 0 {
            break;
        }
        addrs.push(frame.addr_pc.offset);
        if frame.addr_return.offset == 0 {
            break;
        }
    }
    Some(addrs)
}

fn resolve_addr(dbg: &DbgHelp, proc_handle: Handle, addr: u64) -> (RawFrame, Option<bool>) {
    let mut mod_info: ImagehlpModuleW64 = unsafe { std::mem::zeroed() };
    mod_info.size_of_struct = std::mem::size_of::<ImagehlpModuleW64>() as Dword;
    let has_mod =
        unsafe { (dbg.sym_get_module_info_w64)(proc_handle, addr, &mut mod_info) } != 0;
    let (module_name, mod_base, pdb_hint) = if has_mod {
        let m = wide_arr(&mod_info.module_name);
        let pdb = wide_arr(&mod_info.loaded_pdb_name);
        let is_exe = wide_arr(&mod_info.image_name)
            .to_ascii_lowercase()
            .ends_with(".exe");
        let pdb_flag = if is_exe {
            Some(!pdb.is_empty() || mod_info.sym_type == 3 || mod_info.sym_type == 4)
        } else {
            None
        };
        (
            if m.is_empty() { "<mod>".into() } else { m },
            mod_info.base_of_image,
            pdb_flag,
        )
    } else {
        ("<unknown>".into(), 0, None)
    };

    let mut sym_buf: SymbolInfoWBuf = unsafe { std::mem::zeroed() };
    sym_buf.info.size_of_struct = std::mem::size_of::<SymbolInfoW>() as Ulong;
    sym_buf.info.max_name_len = 512;
    let mut disp: Dword64 = 0;
    let symbol = if unsafe {
        (dbg.sym_from_addr_w)(proc_handle, addr, &mut disp, &mut sym_buf.info)
    } != 0
    {
        let nlen = (sym_buf.info.name_len as usize).min(512);
        let ptr = &sym_buf.info.name[0] as *const u16;
        let raw_name = unsafe {
            OsString::from_wide(std::slice::from_raw_parts(ptr, nlen))
                .to_string_lossy()
                .into_owned()
        };
        demangle_symbol(&raw_name)
    } else if mod_base > 0 {
        format!("{}+0x{:x}", module_name, addr.saturating_sub(mod_base))
    } else {
        format!("0x{addr:x}")
    };

    let mut line_info: ImagehlpLineW64 = unsafe { std::mem::zeroed() };
    line_info.size_of_struct = std::mem::size_of::<ImagehlpLineW64>() as Dword;
    let mut line_disp: Dword = 0;
    let (file, line) = if unsafe {
        (dbg.sym_get_line_from_addr_w64)(proc_handle, addr, &mut line_disp, &mut line_info)
    } != 0
    {
        let f = wide_zstr(line_info.file_name);
        if f.is_empty() {
            (None, None)
        } else {
            (Some(shorten_source_path(&f)), Some(line_info.line_number))
        }
    } else {
        (None, None)
    };

    (
        RawFrame {
            addr,
            module: module_name,
            symbol,
            file,
            line,
        },
        pdb_hint,
    )
}

pub fn sample_process_stacks(
    pid: u32,
    samples: usize,
    interval: Duration,
    max_frames: usize,
) -> Result<StackReport, String> {
    let proc = OwnedHandle::new(unsafe {
        OpenProcess(PROCESS_QUERY_INFORMATION | PROCESS_VM_READ, 0, pid)
    })
    .ok_or_else(|| {
        format!(
            "OpenProcess(pid={pid}) failed (err={}); process may have exited or require elevation",
            unsafe { GetLastError() }
        )
    })?;

    let dbg = DbgHelp::load()?;
    let exe_path = query_exe_path(proc.raw());

    let mut search_parts: Vec<String> = Vec::new();
    if let Some(ref exe) = exe_path {
        if let Some(parent) = Path::new(exe).parent() {
            search_parts.push(parent.to_string_lossy().into_owned());
        }
    }
    if let Ok(cwd) = std::env::current_dir() {
        search_parts.push(cwd.to_string_lossy().into_owned());
    }
    let search_path_str = search_parts.join(";");
    let mut search_w: Vec<u16> = OsString::from(&search_path_str)
        .encode_wide()
        .collect();
    search_w.push(0);

    unsafe {
        (dbg.sym_set_options)(
            SYMOPT_UNDNAME | SYMOPT_DEFERRED_LOADS | SYMOPT_LOAD_LINES | SYMOPT_FAIL_CRITICAL_ERRORS,
        );
        if (dbg.sym_initialize_w)(proc.raw(), search_w.as_ptr(), 1) == 0 {
            return Err(format!(
                "SymInitializeW failed for pid={pid} (err={})",
                GetLastError()
            ));
        }
    }

    struct SymGuard<'a>(&'a DbgHelp, Handle);
    impl Drop for SymGuard<'_> {
        fn drop(&mut self) {
            unsafe {
                (self.0.sym_cleanup)(self.1);
            }
        }
    }
    let _sym_guard = SymGuard(&dbg, proc.raw());

    let n_samples = samples.max(1);
    let tids = list_process_threads(pid);
    let total_threads = tids.len();

    let t0 = Instant::now();
    let mut cpu_start: HashMap<u32, u64> = HashMap::new();
    for &tid in &tids {
        if let Some(t) = thread_cpu_100ns(tid) {
            cpu_start.insert(tid, t);
        }
    }

    let mut raw_addr_samples: HashMap<u32, Vec<Vec<u64>>> = HashMap::new();
    for s in 0..n_samples {
        for &tid in &tids {
            if let Some(addrs) = walk_thread_once(&dbg, proc.raw(), tid, max_frames) {
                if !addrs.is_empty() {
                    raw_addr_samples.entry(tid).or_default().push(addrs);
                }
            }
        }
        if s + 1 < n_samples && !interval.is_zero() {
            std::thread::sleep(interval);
        }
    }

    if t0.elapsed() < Duration::from_millis(25) {
        // Minimum CPU-delta sampling window so GetThreadTimes reflects spinning vs idle threads.
        std::thread::sleep(Duration::from_millis(25)); // watch-run: ok
    }
    let elapsed_100ns = (t0.elapsed().as_nanos() / 100).max(1) as f64;
    let window_ms = t0.elapsed().as_millis() as u64;

    let mut cpu_pct_map: HashMap<u32, f64> = HashMap::new();
    for &tid in &tids {
        if let (Some(&before), Some(after)) = (cpu_start.get(&tid), thread_cpu_100ns(tid)) {
            let delta = after.saturating_sub(before) as f64;
            cpu_pct_map.insert(tid, (delta / elapsed_100ns) * 100.0);
        }
    }

    let mut addr_cache: HashMap<u64, RawFrame> = HashMap::new();
    let mut pdb_loaded: Option<bool> = None;
    for samples_vec in raw_addr_samples.values() {
        for stack in samples_vec {
            for &addr in stack {
                if !addr_cache.contains_key(&addr) {
                    let (frame, pdb_flag) = resolve_addr(&dbg, proc.raw(), addr);
                    if let Some(flag) = pdb_flag {
                        pdb_loaded = Some(pdb_loaded.unwrap_or(false) || flag);
                    }
                    addr_cache.insert(addr, frame);
                }
            }
        }
    }

    let mut threads: Vec<ThreadStack> = Vec::new();
    for (tid, addr_stacks) in raw_addr_samples {
        let resolved_samples: Vec<Vec<RawFrame>> = addr_stacks
            .iter()
            .map(|st| {
                st.iter()
                    .filter_map(|a| addr_cache.get(a).cloned())
                    .collect()
            })
            .collect();
        let (frames, hot_user_frame, wait_reason) = aggregate_samples(&resolved_samples, max_frames);
        let cpu_pct = cpu_pct_map.get(&tid).copied().unwrap_or(0.0);
        let activity = classify_thread(cpu_pct, wait_reason.as_deref());
        threads.push(ThreadStack {
            tid,
            name: None,
            cpu_pct: (cpu_pct * 10.0).round() / 10.0,
            activity,
            wait_reason,
            samples_taken: resolved_samples.len(),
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

    let hint = if pdb_loaded == Some(false) {
        Some(
            "No PDB loaded for target .exe; rebuild with `CARGO_PROFILE_RELEASE_DEBUG=line-tables-only` for Rust function names + file:line"
                .to_string(),
        )
    } else {
        None
    };

    Ok(StackReport {
        pid,
        exe: exe_path.map(|p| {
            Path::new(&p)
                .file_name()
                .map(|f| f.to_string_lossy().into_owned())
                .unwrap_or(p)
        }),
        samples: n_samples,
        sample_window_ms: window_ms,
        total_threads,
        pdb_loaded,
        hint,
        threads,
    })
}
