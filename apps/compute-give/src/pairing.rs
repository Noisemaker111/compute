//! Pairing this PC with the hub: the 6-digit code, the device token the hub hands back, and the
//! one file that keeps it, `%LOCALAPPDATA%\ComputeGive\pairing.dpapi`, sealed with Windows DPAPI
//! to this Windows account (never plaintext on disk). Nothing here runs until the owner presses
//! Allow: before that the app makes no network request at all.
//!
//! Hub calls (`POST /api/pair/redeem`, `POST /api/pair/revoke`, and `worker.rs`'s downloads) go
//! over WinHTTP on Windows: the system's TLS and certificate checks, TLS 1.2+, no redirects, an
//! answer size cap (64 KB for hub answers). Plain `http://` is refused except to this PC
//! (`127.0.0.1` / `localhost`, for tests and a local hub).
//!
//! The worker gets the token from this app only, in its own process environment block
//! (`COMPUTE_DEVICE_TOKEN`, `worker.rs`): never on a command line, a socket or `config.json`.

use std::path::{Path, PathBuf};
use std::time::Duration;

use serde_json::{Value, json};

use crate::model::Hardware;

pub const DEFAULT_HUB: &str = match option_env!("COMPUTE_GIVE_HUB_URL") {
    Some(url) => url,
    None => "https://compute.example.com",
};
pub const CODE_LEN: usize = 6;
/// DPAPI's optional entropy for the pairing file. Not a secret (it's in the source): it keeps
/// generic DPAPI tools from opening the file without knowing what it is.
pub const ENTROPY: &[u8] = b"compute-give/pairing/v1";
const MAX_ANSWER: usize = 64 * 1024;
const TIMEOUT: Duration = Duration::from_secs(10);

// ---- The code ------------------------------------------------------------------------------------

/// What typing leaves in the code field: digits only, at most six.
pub fn digits_only(input: &str) -> String {
    input.chars().filter(|c| c.is_ascii_digit()).take(CODE_LEN).collect()
}

/// The field as shown: up to six digits, grouped `123 456`.
pub fn format_code(input: &str) -> String {
    let d = digits_only(input);
    if d.len() > 3 { format!("{} {}", &d[..3], &d[3..]) } else { d }
}

/// The code as sent: spaces and hyphens dropped, then exactly six digits.
pub fn normalize_code(input: &str) -> Result<String, String> {
    let kept: String = input.chars().filter(|c| !c.is_whitespace() && !matches!(c, '-' | '–' | '—')).collect();
    if !kept.chars().all(|c| c.is_ascii_digit()) {
        return Err("The code is 6 digits, numbers only.".into());
    }
    if kept.len() != CODE_LEN {
        return Err(format!("Enter all 6 digits ({} so far).", kept.len()));
    }
    Ok(kept)
}

// ---- The hub address -----------------------------------------------------------------------------

#[derive(Clone, Debug, PartialEq)]
pub struct Hub {
    pub secure: bool,
    pub host: String,
    pub port: u16,
}

impl Hub {
    /// `https://host[:port]` (a trailing `/` is fine). No path, query, user or fragment, so the
    /// address shown is the address used. `http://` only to this PC.
    pub fn parse(url: &str) -> Result<Hub, String> {
        let url = url.trim();
        let (secure, rest) = if let Some(r) = url.strip_prefix("https://") {
            (true, r)
        } else if let Some(r) = url.strip_prefix("http://") {
            (false, r)
        } else {
            return Err("The hub address must start with https://.".into());
        };
        let authority = rest.strip_suffix('/').unwrap_or(rest);
        let (host, port) = match authority.rsplit_once(':') {
            Some((h, p)) => (h, Some(p)),
            None => (authority, None),
        };
        let host = host.to_ascii_lowercase();
        let host_ok = !host.is_empty() && host.len() <= 253 && host.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'.' || b == b'-') && !host.starts_with(['.', '-']);
        if !host_ok {
            return Err("The hub address must be just https://host.".into());
        }
        let port = match port {
            Some(p) => p.parse::<u16>().ok().filter(|p| *p > 0).ok_or("The hub address has a bad port.")?,
            None if secure => 443,
            None => 80,
        };
        if !secure && host != "127.0.0.1" && host != "localhost" {
            return Err("Only https:// hubs are allowed (plain http only to this PC).".into());
        }
        Ok(Hub { secure, host, port })
    }

    pub fn origin(&self) -> String {
        let scheme = if self.secure { "https" } else { "http" };
        let default = if self.secure { 443 } else { 80 };
        if self.port == default { format!("{scheme}://{}", self.host) } else { format!("{scheme}://{}:{}", self.host, self.port) }
    }
}

fn read_saved_hub_url() -> Option<String> {
    let base = std::env::var_os("COMPUTE_STATE_DIR")
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
        .or_else(|| {
            std::env::var_os("USERPROFILE")
                .or_else(|| std::env::var_os("HOME"))
                .map(|h| PathBuf::from(h).join(".compute-fleet"))
        })?;
    for file in ["config.json", "hub.json"] {
        let Ok(raw) = std::fs::read_to_string(base.join(file)) else { continue };
        let Ok(v) = serde_json::from_str::<Value>(&raw) else { continue };
        if let Some(u) = v.get("hubUrl").and_then(|x| x.as_str()).map(str::trim).filter(|s| !s.is_empty()) {
            return Some(u.trim_end_matches('/').to_string());
        }
    }
    None
}

/// `COMPUTE_HUB_URL`, else saved `hubUrl` from `~/.compute-fleet/config.json` or `hub.json`, else
/// build-time `COMPUTE_GIVE_HUB_URL` (`DEFAULT_HUB`). Deliberately not editable in the window:
/// nobody can be talked into pasting another hub's address.
pub fn hub_url() -> String {
    if let Ok(env_url) = std::env::var("COMPUTE_HUB_URL") {
        let trimmed = env_url.trim();
        if !trimmed.is_empty() {
            return trimmed.trim_end_matches('/').to_string();
        }
    }
    read_saved_hub_url().unwrap_or_else(|| DEFAULT_HUB.into())
}

// ---- What the hub gives ----------------------------------------------------------------------------

/// Strict bounds for timed unsandboxed host access (1 min .. 8 hours; never indefinite).
pub const HOST_ACCESS_MIN_SEC: u32 = 60;
pub const HOST_ACCESS_MAX_SEC: u32 = 8 * 3600;

/// What the PC owner asks for when flipping on timed unsandboxed host access.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct HostAccessRequest {
    pub duration_sec: u32,
    pub auto_revoke: bool,
}

/// This PC's standing with the hub. The token is zeroed in memory when dropped and never shows
/// in `Debug`.
#[derive(Clone, PartialEq)]
pub struct Pairing {
    pub hub_url: String,
    pub device_id: String,
    pub device_token: String,
    pub label: String,
    pub paired_at_ms: f64,
    /// Epoch ms when owner-granted unsandboxed host access expires; None = Sandboxed only.
    pub host_access_expires_at_ms: Option<f64>,
    /// When true, expiry automatically revokes the whole pairing instead of dropping back to sandbox.
    pub host_access_auto_revoke: bool,
}

impl std::fmt::Debug for Pairing {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Pairing")
            .field("hub_url", &self.hub_url)
            .field("device_id", &self.device_id)
            .field("device_token", &"<redacted>")
            .field("label", &self.label)
            .field("host_access_expires_at_ms", &self.host_access_expires_at_ms)
            .field("host_access_auto_revoke", &self.host_access_auto_revoke)
            .finish()
    }
}

impl Drop for Pairing {
    fn drop(&mut self) {
        wipe_string(&mut self.device_token);
    }
}

/// Overwrites a string's bytes before it's freed.
pub fn wipe_string(s: &mut String) {
    // SAFETY: zero is valid UTF-8, and volatile writes keep the compiler from skipping them.
    unsafe {
        for b in s.as_bytes_mut() {
            std::ptr::write_volatile(b, 0);
        }
    }
    s.clear();
}

fn wipe_bytes(v: &mut [u8]) {
    for b in v.iter_mut() {
        // SAFETY: a plain byte write through a valid &mut.
        unsafe { std::ptr::write_volatile(b, 0) };
    }
}

/// A token goes in an `Authorization` header: printable ASCII only, no spaces, so it can never
/// break the header.
pub fn token_ok(t: &str) -> bool {
    (16..=1024).contains(&t.len()) && t.bytes().all(|b| (0x21..=0x7e).contains(&b))
}

fn id_ok(t: &str) -> bool {
    (1..=128).contains(&t.len()) && t.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b':'))
}

fn clean_label(s: &str) -> String {
    s.chars().filter(|c| !c.is_control()).take(64).collect::<String>().trim().to_string()
}

impl Pairing {
    pub fn to_json(&self) -> String {
        let mut v = json!({
            "v": 1,
            "hubUrl": self.hub_url,
            "deviceId": self.device_id,
            "deviceToken": self.device_token,
            "label": self.label,
            "pairedAt": self.paired_at_ms,
        });
        if let Some(exp) = self.host_access_expires_at_ms {
            v["hostAccessExpiresAtMs"] = json!(exp);
            v["hostAccessAutoRevoke"] = json!(self.host_access_auto_revoke);
        }
        v.to_string()
    }

    /// Remaining milliseconds of timed host access at `now_ms`, clamped to `HOST_ACCESS_MAX_SEC`.
    /// Returns None if host access was not granted or has already expired.
    pub fn host_access_remaining_ms(&self, now_ms: f64) -> Option<u64> {
        let exp = self.host_access_expires_at_ms?;
        if !exp.is_finite() || exp <= now_ms {
            return None;
        }
        let max_ms = (HOST_ACCESS_MAX_SEC as f64) * 1000.0;
        let rem = (exp - now_ms).min(max_ms);
        if rem > 0.0 { Some(rem.ceil() as u64) } else { None }
    }

    /// True when a host-access deadline was recorded and has already elapsed at `now_ms`.
    pub fn host_access_expired(&self, now_ms: f64) -> bool {
        self.host_access_expires_at_ms.is_some_and(|exp| !exp.is_finite() || exp <= now_ms)
    }

    /// Reads the hub's answer or the saved file, refusing anything malformed.
    pub fn from_json(v: &Value, hub: &Hub) -> Result<Pairing, String> {
        let s = |k: &str| v[k].as_str().unwrap_or("").to_string();
        let (device_id, device_token) = (s("deviceId"), s("deviceToken"));
        if !id_ok(&device_id) {
            return Err("The hub's answer had no usable device id.".into());
        }
        if !token_ok(&device_token) {
            return Err("The hub's answer had no usable device token.".into());
        }
        // The hub may name itself; it must be the one we asked.
        if let Some(named) = v["hubUrl"].as_str().filter(|u| !u.is_empty()) {
            if Hub::parse(named).map(|h| h.origin()) != Ok(hub.origin()) {
                return Err("The hub answered for a different address; nothing was saved.".into());
            }
        }
        let host_access_expires_at_ms = v["hostAccessExpiresAtMs"]
            .as_f64()
            .or_else(|| v["hostAccessExpiresAt"].as_f64())
            .or_else(|| v["hostAccessExpiresAt"].as_str().and_then(crate::model::parse_iso_ms))
            .filter(|t| t.is_finite() && *t > 0.0);
        let host_access_auto_revoke = host_access_expires_at_ms.is_some() && v["hostAccessAutoRevoke"].as_bool().unwrap_or(true);
        Ok(Pairing {
            hub_url: hub.origin(),
            device_id,
            device_token,
            label: clean_label(&s("label")),
            paired_at_ms: v["pairedAt"].as_f64().unwrap_or_else(now_ms),
            host_access_expires_at_ms,
            host_access_auto_revoke,
        })
    }
}

pub fn now_ms() -> f64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as f64).unwrap_or(0.0)
}

// ---- DPAPI -------------------------------------------------------------------------------------------

#[cfg(windows)]
mod dpapi {
    use std::ffi::c_void;

    #[repr(C)]
    struct Blob {
        cb: u32,
        pb: *mut u8,
    }

    const CRYPTPROTECT_UI_FORBIDDEN: u32 = 0x1;

    #[link(name = "crypt32")]
    unsafe extern "system" {
        fn CryptProtectData(data_in: *const Blob, description: *const u16, entropy: *const Blob, reserved: *mut c_void, prompt: *mut c_void, flags: u32, data_out: *mut Blob) -> i32;
        fn CryptUnprotectData(data_in: *const Blob, description: *mut *mut u16, entropy: *const Blob, reserved: *mut c_void, prompt: *mut c_void, flags: u32, data_out: *mut Blob) -> i32;
    }
    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn LocalFree(mem: *mut c_void) -> *mut c_void;
        fn GetLastError() -> u32;
    }

    fn blob(b: &[u8]) -> Blob {
        Blob { cb: b.len() as u32, pb: b.as_ptr() as *mut u8 }
    }

    /// Copies DPAPI's output out, zeroes it, and frees it.
    unsafe fn take(out: Blob) -> Vec<u8> {
        // SAFETY: DPAPI returned `cb` bytes at `pb`, allocated with LocalAlloc.
        unsafe {
            let bytes = std::slice::from_raw_parts_mut(out.pb, out.cb as usize);
            let v = bytes.to_vec();
            super::wipe_bytes(bytes);
            LocalFree(out.pb.cast());
            v
        }
    }

    pub fn protect(plain: &[u8]) -> Result<Vec<u8>, String> {
        let desc: Vec<u16> = "Compute Give pairing".encode_utf16().chain(Some(0)).collect();
        let mut out = Blob { cb: 0, pb: std::ptr::null_mut() };
        // SAFETY: input blobs point at live slices DPAPI only reads; `out` receives its allocation.
        let ok = unsafe { CryptProtectData(&blob(plain), desc.as_ptr(), &blob(super::ENTROPY), std::ptr::null_mut(), std::ptr::null_mut(), CRYPTPROTECT_UI_FORBIDDEN, &mut out) };
        if ok == 0 {
            // SAFETY: reads this thread's last error right after the failed call.
            return Err(format!("Windows couldn't seal the pairing (error {}).", unsafe { GetLastError() }));
        }
        // SAFETY: success: `out` is DPAPI's allocation.
        Ok(unsafe { take(out) })
    }

    pub fn unprotect(sealed: &[u8]) -> Result<Vec<u8>, String> {
        let mut out = Blob { cb: 0, pb: std::ptr::null_mut() };
        // SAFETY: as in `protect`; no description is asked for.
        let ok = unsafe { CryptUnprotectData(&blob(sealed), std::ptr::null_mut(), &blob(super::ENTROPY), std::ptr::null_mut(), std::ptr::null_mut(), CRYPTPROTECT_UI_FORBIDDEN, &mut out) };
        if ok == 0 {
            return Err("The saved pairing can't be opened on this Windows account (moved, changed or damaged).".into());
        }
        // SAFETY: success: `out` is DPAPI's allocation.
        Ok(unsafe { take(out) })
    }
}

#[cfg(windows)]
pub use dpapi::{protect, unprotect};

#[cfg(not(windows))]
pub fn protect(_plain: &[u8]) -> Result<Vec<u8>, String> {
    Err("Pairing is kept only on Windows (DPAPI); nothing was written.".into())
}

#[cfg(not(windows))]
pub fn unprotect(_sealed: &[u8]) -> Result<Vec<u8>, String> {
    Err("Pairing is kept only on Windows (DPAPI).".into())
}

// ---- The file ----------------------------------------------------------------------------------------

/// `COMPUTE_GIVE_PAIRING`, else `%LOCALAPPDATA%\ComputeGive\pairing.dpapi`.
pub fn store_path() -> PathBuf {
    if let Some(p) = std::env::var_os("COMPUTE_GIVE_PAIRING").filter(|p| !p.is_empty()) {
        return PathBuf::from(p);
    }
    let base = std::env::var_os("LOCALAPPDATA").map(PathBuf::from).unwrap_or_else(|| crate::sys::worker_dir());
    base.join("ComputeGive").join("pairing.dpapi")
}

/// Seals and writes the pairing (temp file, then rename). Only sealed bytes reach the disk.
pub fn save(path: &Path, p: &Pairing) -> Result<(), String> {
    let mut plain = p.to_json();
    let sealed = protect(plain.as_bytes());
    wipe_string(&mut plain);
    let sealed = sealed?;
    let write = || -> std::io::Result<()> {
        if let Some(dir) = path.parent() {
            std::fs::create_dir_all(dir)?;
        }
        let tmp = path.with_extension("dpapi.tmp");
        std::fs::write(&tmp, &sealed)?;
        std::fs::rename(&tmp, path)
    };
    write().map_err(|e| format!("Couldn't save the pairing: {e}"))
}

/// The saved pairing, None when there is none. A file that won't open or parse is an error (the
/// caller wipes it and starts unpaired).
pub fn load(path: &Path) -> Result<Option<Pairing>, String> {
    let sealed = match std::fs::read(path) {
        Ok(b) => b,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(format!("Couldn't read the pairing: {e}")),
    };
    let mut plain = unprotect(&sealed)?;
    let parsed = serde_json::from_slice::<Value>(&plain);
    wipe_bytes(&mut plain);
    let v = parsed.map_err(|_| "The saved pairing is damaged.".to_string())?;
    let hub = Hub::parse(v["hubUrl"].as_str().unwrap_or(""))?;
    Pairing::from_json(&v, &hub).map(Some)
}

/// Deletes the pairing file. Gone already is fine.
pub fn wipe(path: &Path) -> Result<(), String> {
    match std::fs::remove_file(path) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(format!("Couldn't delete the pairing file: {e}")),
    }
}

// ---- HTTP to the hub ---------------------------------------------------------------------------------

#[derive(Clone, Debug, PartialEq)]
pub struct Answer {
    pub code: u16,
    pub body: String,
}

/// `POST <hub><path>` with a JSON body, optionally `Authorization: Bearer <token>`.
pub fn post_json(hub: &Hub, path: &str, bearer: Option<&str>, body: &str) -> Result<Answer, String> {
    if let Some(t) = bearer {
        if !token_ok(t) {
            return Err("refusing to send a malformed token".into());
        }
    }
    let mut headers = String::from("Content-Type: application/json\r\nAccept: application/json\r\n");
    if let Some(t) = bearer {
        headers.push_str(&format!("Authorization: Bearer {t}\r\n"));
    }
    let mut out = Vec::new();
    let sent = send(hub, "POST", path, &headers, body.as_bytes(), MAX_ANSWER, "the hub", &mut |b| {
        out.extend_from_slice(b);
        Ok(())
    });
    wipe_string(&mut headers);
    let code = sent?;
    Ok(Answer { code, body: String::from_utf8_lossy(&out).into_owned() })
}

/// `GET <server><path>`, streaming the body to `sink` and refusing more than `max` bytes: the
/// same client as the hub calls (TLS 1.2+, certificate checks, no redirects). `who` names the
/// server in errors ("the hub", "nodejs.org"). Returns the status code.
pub fn get(server: &Hub, path: &str, max: usize, who: &str, sink: &mut dyn FnMut(&[u8]) -> Result<(), String>) -> Result<u16, String> {
    send(server, "GET", path, "", &[], max, who, sink)
}

#[allow(clippy::too_many_arguments)]
fn send(hub: &Hub, verb: &str, path: &str, headers: &str, body: &[u8], max: usize, who: &str, sink: &mut dyn FnMut(&[u8]) -> Result<(), String>) -> Result<u16, String> {
    #[cfg(windows)]
    {
        winhttp::send(hub, verb, path, headers, body, max, who, sink)
    }
    #[cfg(not(windows))]
    {
        plain_send(hub, verb, path, headers, body, max, who, sink)
    }
}

#[cfg(not(windows))]
#[allow(clippy::too_many_arguments)]
fn plain_send(hub: &Hub, verb: &str, path: &str, headers: &str, body: &[u8], max: usize, who: &str, sink: &mut dyn FnMut(&[u8]) -> Result<(), String>) -> Result<u16, String> {
    use std::io::{Read, Write};
    if hub.secure {
        return Err(format!("https to {who} needs Windows' WinHTTP in this build"));
    }
    let addr = std::net::SocketAddr::from(([127, 0, 0, 1], hub.port));
    let mut s = std::net::TcpStream::connect_timeout(&addr, TIMEOUT).map_err(|e| format!("connect: {e}"))?;
    s.set_read_timeout(Some(TIMEOUT)).ok();
    let length = if verb == "GET" { String::new() } else { format!("Content-Length: {}\r\n", body.len()) };
    let head = format!("{verb} {path} HTTP/1.1\r\nHost: {}:{}\r\nUser-Agent: compute-give\r\n{headers}{length}Connection: close\r\n\r\n", hub.host, hub.port);
    s.write_all(head.as_bytes()).and_then(|()| s.write_all(body)).map_err(|e| format!("send: {e}"))?;
    let mut raw = Vec::new();
    s.take(max as u64 + 4096).read_to_end(&mut raw).map_err(|e| format!("read: {e}"))?;
    let (code, body) = crate::control::parse_response(&raw)?;
    if body.len() > max {
        return Err(format!("{who}'s answer was too large"));
    }
    sink(body.as_bytes())?;
    Ok(code)
}

#[cfg(windows)]
mod winhttp {
    use std::ffi::c_void;

    use super::{Hub, TIMEOUT};

    type Handle = *mut c_void;

    const ACCESS_AUTOMATIC_PROXY: u32 = 4;
    const ACCESS_DEFAULT_PROXY: u32 = 0;
    const FLAG_SECURE: u32 = 0x0080_0000;
    const OPTION_DISABLE_FEATURE: u32 = 63;
    const DISABLE_REDIRECTS: u32 = 0x2;
    const OPTION_SECURE_PROTOCOLS: u32 = 84;
    const TLS1_2: u32 = 0x0800;
    const TLS1_3: u32 = 0x2000;
    const QUERY_STATUS_CODE: u32 = 19;
    const QUERY_FLAG_NUMBER: u32 = 0x2000_0000;

    #[link(name = "winhttp")]
    unsafe extern "system" {
        fn WinHttpOpen(agent: *const u16, access: u32, proxy: *const u16, bypass: *const u16, flags: u32) -> Handle;
        fn WinHttpConnect(session: Handle, server: *const u16, port: u16, reserved: u32) -> Handle;
        fn WinHttpOpenRequest(connect: Handle, verb: *const u16, object: *const u16, version: *const u16, referrer: *const u16, accept: *const *const u16, flags: u32) -> Handle;
        fn WinHttpSetTimeouts(h: Handle, resolve: i32, connect: i32, send: i32, receive: i32) -> i32;
        fn WinHttpSetOption(h: Handle, option: u32, buffer: *const c_void, len: u32) -> i32;
        fn WinHttpSendRequest(request: Handle, headers: *const u16, headers_len: u32, optional: *const c_void, optional_len: u32, total_len: u32, context: usize) -> i32;
        fn WinHttpReceiveResponse(request: Handle, reserved: *mut c_void) -> i32;
        fn WinHttpQueryHeaders(request: Handle, info: u32, name: *const u16, buffer: *mut c_void, len: *mut u32, index: *mut u32) -> i32;
        fn WinHttpReadData(request: Handle, buffer: *mut c_void, to_read: u32, read: *mut u32) -> i32;
        fn WinHttpCloseHandle(h: Handle) -> i32;
    }
    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn GetLastError() -> u32;
    }

    struct Owned(Handle);
    impl Drop for Owned {
        fn drop(&mut self) {
            if !self.0.is_null() {
                // SAFETY: a handle WinHTTP gave us, closed once.
                unsafe { WinHttpCloseHandle(self.0) };
            }
        }
    }

    fn wide(s: &str) -> Vec<u16> {
        s.encode_utf16().chain(Some(0)).collect()
    }

    /// WinHTTP's error numbers in words the owner can act on; `who` is "the hub", "nodejs.org"…
    fn why(who: &str, what: &str) -> String {
        // SAFETY: reads this thread's last error right after the failed call.
        let e = unsafe { GetLastError() };
        match e {
            12002 => format!("{who} took too long to answer"),
            12007 => format!("{who}'s name didn't resolve (offline?)"),
            12029 | 12030 => format!("couldn't connect to {who}"),
            12175 | 12037 | 12038 | 12044 | 12045 => format!("{who}'s certificate didn't check out, so nothing was sent"),
            _ => format!("{what} failed (WinHTTP {e})"),
        }
    }

    #[allow(clippy::too_many_arguments)]
    pub fn send(hub: &Hub, verb: &str, path: &str, headers: &str, body: &[u8], max: usize, who: &str, sink: &mut dyn FnMut(&[u8]) -> Result<(), String>) -> Result<u16, String> {
        let ms = TIMEOUT.as_millis() as i32;
        // SAFETY: every pointer is a NUL-terminated UTF-16 string or buffer that outlives its call;
        // handles are closed by `Owned` in reverse order of opening.
        unsafe {
            let agent = wide("compute-give/1");
            let mut session = Owned(WinHttpOpen(agent.as_ptr(), ACCESS_AUTOMATIC_PROXY, std::ptr::null(), std::ptr::null(), 0));
            if session.0.is_null() {
                session = Owned(WinHttpOpen(agent.as_ptr(), ACCESS_DEFAULT_PROXY, std::ptr::null(), std::ptr::null(), 0));
            }
            if session.0.is_null() {
                return Err(why(who, "WinHttpOpen"));
            }
            WinHttpSetTimeouts(session.0, ms, ms, ms, ms);
            // TLS 1.2 or 1.3 only; Windows builds without 1.3 refuse that flag, so fall back to 1.2.
            for protocols in [TLS1_2 | TLS1_3, TLS1_2] {
                if WinHttpSetOption(session.0, OPTION_SECURE_PROTOCOLS, (&protocols as *const u32).cast(), 4) != 0 {
                    break;
                }
            }
            let host = wide(&hub.host);
            let connect = Owned(WinHttpConnect(session.0, host.as_ptr(), hub.port, 0));
            if connect.0.is_null() {
                return Err(why(who, "WinHttpConnect"));
            }
            let (verb, object) = (wide(verb), wide(path));
            let request = Owned(WinHttpOpenRequest(connect.0, verb.as_ptr(), object.as_ptr(), std::ptr::null(), std::ptr::null(), std::ptr::null(), if hub.secure { FLAG_SECURE } else { 0 }));
            if request.0.is_null() {
                return Err(why(who, "WinHttpOpenRequest"));
            }
            // A redirect could carry the code or token somewhere else: never follow one.
            WinHttpSetOption(request.0, OPTION_DISABLE_FEATURE, (&DISABLE_REDIRECTS as *const u32).cast(), 4);
            let mut headers_w = wide(headers);
            let (hp, hl) = if headers.is_empty() { (std::ptr::null(), 0) } else { (headers_w.as_ptr(), u32::MAX) };
            let sent = WinHttpSendRequest(request.0, hp, hl, body.as_ptr().cast(), body.len() as u32, body.len() as u32, 0);
            for c in headers_w.iter_mut() {
                std::ptr::write_volatile(c, 0);
            }
            if sent == 0 {
                return Err(why(who, "WinHttpSendRequest"));
            }
            if WinHttpReceiveResponse(request.0, std::ptr::null_mut()) == 0 {
                return Err(why(who, "WinHttpReceiveResponse"));
            }
            let (mut code, mut len) = (0u32, 4u32);
            if WinHttpQueryHeaders(request.0, QUERY_STATUS_CODE | QUERY_FLAG_NUMBER, std::ptr::null(), (&mut code as *mut u32).cast(), &mut len, std::ptr::null_mut()) == 0 {
                return Err(why(who, "WinHttpQueryHeaders"));
            }
            let mut total = 0usize;
            let mut buf = vec![0u8; 64 * 1024];
            loop {
                let mut read = 0u32;
                if WinHttpReadData(request.0, buf.as_mut_ptr().cast(), buf.len() as u32, &mut read) == 0 {
                    return Err(why(who, "WinHttpReadData"));
                }
                if read == 0 {
                    break;
                }
                total += read as usize;
                if total > max {
                    return Err(format!("{who}'s answer was too large"));
                }
                sink(&buf[..read as usize])?;
            }
            Ok(code as u16)
        }
    }
}

// ---- Redeem and revoke -------------------------------------------------------------------------------

#[derive(Clone, Debug, PartialEq)]
pub enum RedeemError {
    /// 400: not a code the hub accepts.
    Malformed,
    /// 401 (or 404): no such code.
    Wrong,
    /// 410: expired, or already used.
    Gone,
    /// 429: too many tries.
    Limited,
    /// The address, the network or TLS.
    Unreachable(String),
    /// Anything else the hub said, or an answer we won't take.
    Refused(String),
}

impl RedeemError {
    pub fn words(&self) -> String {
        match self {
            RedeemError::Malformed => "That isn't a valid code. Check the 6 digits and try again.".into(),
            RedeemError::Wrong => "That code isn't right. Check the 6 digits and try again.".into(),
            RedeemError::Gone => "That code expired or was already used. Codes last 2 minutes and work once: ask the pool owner for a new one.".into(),
            RedeemError::Limited => "Too many tries. Wait a minute, then ask the pool owner for a new code.".into(),
            RedeemError::Unreachable(why) => format!("Couldn't reach the hub: {why}."),
            RedeemError::Refused(why) => why.clone(),
        }
    }
}

/// What the hub is told about this PC: its name and size, nothing else.
pub fn device(hw: &Hardware) -> Value {
    let mut hardware = json!({
        "cpuModel": crate::sys::cpu_model().unwrap_or_default(),
        "cores": hw.cores,
        "ramTotalGb": (hw.ram_gb * 10.0).round() / 10.0,
    });
    if let Some(g) = &hw.gpu_name {
        hardware["gpuName"] = json!(g);
    }
    if let Some(v) = hw.vram_gb {
        hardware["vramTotalGb"] = json!((v * 10.0).round() / 10.0);
    }
    json!({ "deviceName": device_name(), "hardware": hardware })
}

pub fn device_name() -> String {
    let raw = std::env::var("COMPUTERNAME").or_else(|_| std::env::var("HOSTNAME")).unwrap_or_else(|_| "Windows PC".into());
    let name = clean_label(&raw);
    if name.is_empty() { "Windows PC".into() } else { name }
}

/// Trades the code for this PC's own device token (sandboxed). Blocking: call it off the UI thread.
#[cfg_attr(not(test), allow(dead_code))]
pub fn redeem(hub_url: &str, code: &str, device: &Value) -> Result<Pairing, RedeemError> {
    redeem_with_host_access(hub_url, code, device, None)
}

/// Trades the code for this PC's own device token, optionally requesting timed unsandboxed host access.
/// Even if the hub sends a later expiry, we strictly clamp to the duration the PC owner picked.
pub fn redeem_with_host_access(hub_url: &str, code: &str, device: &Value, host_access: Option<HostAccessRequest>) -> Result<Pairing, RedeemError> {
    let hub = Hub::parse(hub_url).map_err(RedeemError::Refused)?;
    let code = normalize_code(code).map_err(RedeemError::Refused)?;
    let mut body = device.clone();
    body["code"] = json!(code);
    if let Some(req) = host_access {
        let dur = req.duration_sec.clamp(HOST_ACCESS_MIN_SEC, HOST_ACCESS_MAX_SEC);
        body["hostAccess"] = json!({
            "enabled": true,
            "durationSec": dur,
            "autoRevoke": req.auto_revoke,
        });
    }
    let started_ms = now_ms();
    let answer = post_json(&hub, "/api/pair/redeem", None, &body.to_string()).map_err(RedeemError::Unreachable)?;
    match answer.code {
        200 | 201 => {
            let v: Value = serde_json::from_str(&answer.body).map_err(|_| RedeemError::Refused("The hub's answer wasn't JSON; nothing was saved.".into()))?;
            let mut p = Pairing::from_json(&v, &hub).map_err(RedeemError::Refused)?;
            p.paired_at_ms = now_ms();
            // Fail closed: the remote hub can NEVER enable host access if the owner didn't ask for it,
            // and can NEVER extend the timer past the owner's chosen duration.
            if let Some(req) = host_access {
                let dur_ms = (req.duration_sec.clamp(HOST_ACCESS_MIN_SEC, HOST_ACCESS_MAX_SEC) as f64) * 1000.0;
                let local_cap = started_ms + dur_ms;
                p.host_access_expires_at_ms = Some(p.host_access_expires_at_ms.map_or(local_cap, |hub_exp| hub_exp.min(local_cap)));
                p.host_access_auto_revoke = req.auto_revoke;
            } else {
                p.host_access_expires_at_ms = None;
                p.host_access_auto_revoke = false;
            }
            Ok(p)
        }
        400 => Err(RedeemError::Malformed),
        401 | 404 => Err(RedeemError::Wrong),
        410 => Err(RedeemError::Gone),
        429 => Err(RedeemError::Limited),
        c => Err(RedeemError::Refused(format!("The hub answered {c}. Try again in a moment."))),
    }
}

/// Tells the hub to forget this device. Gone already counts as done.
pub fn revoke(p: &Pairing) -> Result<(), String> {
    let hub = Hub::parse(&p.hub_url)?;
    let body = json!({ "deviceId": p.device_id }).to_string();
    match post_json(&hub, "/api/pair/revoke", Some(&p.device_token), &body)?.code {
        200..=299 | 401 | 404 | 410 => Ok(()),
        c => Err(format!("the hub answered {c}")),
    }
}
