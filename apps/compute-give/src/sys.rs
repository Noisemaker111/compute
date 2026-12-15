//! The little the app asks the OS itself: total memory, and where the worker keeps its files.

use std::path::PathBuf;

#[cfg(windows)]
pub fn total_ram_gb() -> Option<f32> {
    #[repr(C)]
    struct MemoryStatusEx {
        length: u32,
        memory_load: u32,
        total_phys: u64,
        avail_phys: u64,
        total_page_file: u64,
        avail_page_file: u64,
        total_virtual: u64,
        avail_virtual: u64,
        avail_extended_virtual: u64,
    }
    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn GlobalMemoryStatusEx(buffer: *mut MemoryStatusEx) -> i32;
    }
    let mut m = MemoryStatusEx {
        length: std::mem::size_of::<MemoryStatusEx>() as u32,
        memory_load: 0,
        total_phys: 0,
        avail_phys: 0,
        total_page_file: 0,
        avail_page_file: 0,
        total_virtual: 0,
        avail_virtual: 0,
        avail_extended_virtual: 0,
    };
    // SAFETY: `m` is a correctly sized MEMORYSTATUSEX with `dwLength` set, as the API requires.
    let ok = unsafe { GlobalMemoryStatusEx(&mut m) } != 0;
    ok.then(|| m.total_phys as f32 / (1024.0 * 1024.0 * 1024.0))
}

#[cfg(not(windows))]
pub fn total_ram_gb() -> Option<f32> {
    let info = std::fs::read_to_string("/proc/meminfo").ok()?;
    let kb: f32 = info.lines().find(|l| l.starts_with("MemTotal:"))?.split_whitespace().nth(1)?.parse().ok()?;
    Some(kb / (1024.0 * 1024.0))
}

#[cfg(windows)]
mod reg {
    use std::ffi::c_void;

    const HKEY_LOCAL_MACHINE: isize = 0x8000_0002u32 as i32 as isize;
    const RRF_RT_REG_SZ: u32 = 0x2;
    const RRF_RT_ANY: u32 = 0xffff;

    #[link(name = "advapi32")]
    unsafe extern "system" {
        fn RegGetValueW(key: isize, subkey: *const u16, value: *const u16, flags: u32, kind: *mut u32, data: *mut c_void, len: *mut u32) -> i32;
    }

    fn wide(s: &str) -> Vec<u16> {
        s.encode_utf16().chain(Some(0)).collect()
    }

    /// A `REG_SZ` under HKLM, or None.
    pub fn string(subkey: &str, value: &str) -> Option<String> {
        let (k, v) = (wide(subkey), wide(value));
        let mut buf = [0u16; 512];
        let mut len = (buf.len() * 2) as u32;
        // SAFETY: NUL-terminated names; `buf` holds `len` bytes, which the call updates.
        let rc = unsafe { RegGetValueW(HKEY_LOCAL_MACHINE, k.as_ptr(), v.as_ptr(), RRF_RT_REG_SZ, std::ptr::null_mut(), buf.as_mut_ptr().cast(), &mut len) };
        if rc != 0 {
            return None;
        }
        let n = (len as usize / 2).min(buf.len());
        let s = String::from_utf16_lossy(&buf[..n]);
        let s = s.trim_end_matches('\0').trim().to_string();
        (!s.is_empty()).then_some(s)
    }

    /// A number of up to 8 bytes (DWORD, QWORD or short binary) under HKLM, or None.
    pub fn number(subkey: &str, value: &str) -> Option<u64> {
        let (k, v) = (wide(subkey), wide(value));
        let mut buf = [0u8; 8];
        let mut len = 8u32;
        // SAFETY: as in `string`; a value larger than 8 bytes fails with ERROR_MORE_DATA.
        let rc = unsafe { RegGetValueW(HKEY_LOCAL_MACHINE, k.as_ptr(), v.as_ptr(), RRF_RT_ANY, std::ptr::null_mut(), buf.as_mut_ptr().cast(), &mut len) };
        (rc == 0 && (len == 4 || len == 8)).then(|| u64::from_le_bytes(buf))
    }
}

/// "AMD Ryzen 9 5900X 12-Core Processor", as Windows names it.
#[cfg(windows)]
pub fn cpu_model() -> Option<String> {
    reg::string(r"HARDWARE\DESCRIPTION\System\CentralProcessor\0", "ProcessorNameString")
}

#[cfg(not(windows))]
pub fn cpu_model() -> Option<String> {
    let info = std::fs::read_to_string("/proc/cpuinfo").ok()?;
    info.lines().find(|l| l.starts_with("model name"))?.split_once(':').map(|(_, v)| v.trim().to_string())
}

/// The display adapter with the most memory (so a discrete card beats the integrated one), and
/// its memory in GB, from the driver's registry entries. No WMI, no process spawned.
#[cfg(windows)]
pub fn gpu() -> Option<(String, Option<f32>)> {
    let class = r"SYSTEM\CurrentControlSet\Control\Class\{4d36e968-e325-11ce-bfc1-08002be10318}";
    let mut best: Option<(String, u64)> = None;
    for i in 0..10 {
        let key = format!(r"{class}\{i:04}");
        let Some(name) = reg::string(&key, "DriverDesc") else { continue };
        if name.starts_with("Microsoft ") {
            continue; // Basic Display / Remote Display adapters.
        }
        let mem = reg::number(&key, "HardwareInformation.qwMemorySize").or_else(|| reg::number(&key, "HardwareInformation.MemorySize")).unwrap_or(0);
        if best.as_ref().is_none_or(|(_, m)| mem > *m) {
            best = Some((name, mem));
        }
    }
    best.map(|(name, mem)| (name, (mem > 0).then(|| mem as f32 / (1024.0 * 1024.0 * 1024.0))))
}

#[cfg(not(windows))]
pub fn gpu() -> Option<(String, Option<f32>)> {
    None
}

/// `%USERPROFILE%\.compute-worker` (or `$HOME/.compute-worker`): the worker's config and the
/// owner's profiles live together here.
pub fn worker_dir() -> PathBuf {
    let home = std::env::var_os("USERPROFILE").or_else(|| std::env::var_os("HOME")).map(PathBuf::from).unwrap_or_else(|| PathBuf::from("."));
    home.join(".compute-worker")
}
