//! Talking to the local worker (`compute-worker.mjs`) over its loopback control API, with nothing
//! but `std::net`: `GET /status` every 1.5 s, `POST /limits` a moment after the sliders settle,
//! and the owner's buttons (`/pause`, `/resume`, `/stop-job`, `/disconnect`). All of it runs on
//! one background thread so the window never waits on the network or the disk.

use std::io::{Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::mpsc::{self, RecvTimeoutError, Sender};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde_json::Value;

pub const POLL_EVERY: Duration = Duration::from_millis(1500);
/// How long the sliders must rest before their limits are sent.
pub const DEBOUNCE: Duration = Duration::from_millis(350);
const CONNECT_TIMEOUT: Duration = Duration::from_millis(400);
const IO_TIMEOUT: Duration = Duration::from_millis(2000);

/// The worker's `config.json`: where its control API listens and the token it wants.
#[derive(Clone, Debug, PartialEq)]
pub struct Config {
    pub path: PathBuf,
    pub hub_url: String,
    pub node_id: String,
    pub label: String,
    pub control_port: u16,
    pub control_token: String,
}

impl Config {
    /// `--config PATH`, then `COMPUTE_GIVE_CONFIG`, then `%USERPROFILE%\.compute-worker\config.json`.
    pub fn path_from(args: &[String]) -> PathBuf {
        let mut it = args.iter();
        while let Some(a) = it.next() {
            if a == "--config" {
                if let Some(p) = it.next() {
                    return PathBuf::from(p);
                }
            } else if let Some(p) = a.strip_prefix("--config=") {
                return PathBuf::from(p);
            }
        }
        if let Some(p) = std::env::var_os("COMPUTE_GIVE_CONFIG").filter(|p| !p.is_empty()) {
            return PathBuf::from(p);
        }
        crate::sys::worker_dir().join("config.json")
    }

    pub fn load(path: &Path) -> Result<Config, String> {
        let text = std::fs::read_to_string(path).map_err(|_| "No worker is set up on this PC yet.".to_string())?;
        Config::parse(&text, path)
    }

    pub fn parse(text: &str, path: &Path) -> Result<Config, String> {
        let v: Value = serde_json::from_str(text).map_err(|_| "The worker's config.json isn't valid JSON.".to_string())?;
        let s = |k: &str| v[k].as_str().unwrap_or("").to_string();
        let port = v["controlPort"].as_u64().filter(|p| (1..=65535).contains(p)).ok_or("The worker's config has no control port yet.")?;
        Ok(Config {
            path: path.to_path_buf(),
            hub_url: s("hubUrl"),
            node_id: s("nodeId"),
            label: s("label"),
            control_port: port as u16,
            control_token: s("controlToken"),
        })
    }

    /// `profiles.json` lives beside `config.json`.
    pub fn profiles_path(config_path: &Path) -> PathBuf {
        config_path.parent().map(Path::to_path_buf).unwrap_or_default().join("profiles.json")
    }
}

/// One HTTP/1.1 request to `127.0.0.1:port`, `Connection: close`. Returns the status code and
/// body (chunked bodies are joined).
pub fn request(port: u16, token: &str, method: &str, path: &str, body: Option<&str>) -> Result<(u16, String), String> {
    let addr = SocketAddr::from(([127, 0, 0, 1], port));
    let mut stream = TcpStream::connect_timeout(&addr, CONNECT_TIMEOUT).map_err(|e| format!("connect: {e}"))?;
    stream.set_read_timeout(Some(IO_TIMEOUT)).ok();
    stream.set_write_timeout(Some(IO_TIMEOUT)).ok();
    stream.set_nodelay(true).ok();
    let body = body.unwrap_or("");
    let mut req = format!("{method} {path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nUser-Agent: compute-give\r\nAccept: application/json\r\nConnection: close\r\n");
    if !token.is_empty() {
        req.push_str(&format!("Authorization: Bearer {token}\r\n"));
    }
    if method != "GET" {
        req.push_str(&format!("Content-Type: application/json\r\nContent-Length: {}\r\n", body.len()));
    }
    req.push_str("\r\n");
    req.push_str(body);
    stream.write_all(req.as_bytes()).map_err(|e| format!("send: {e}"))?;
    let mut raw = Vec::new();
    stream.read_to_end(&mut raw).map_err(|e| format!("read: {e}"))?;
    parse_response(&raw)
}

pub fn parse_response(raw: &[u8]) -> Result<(u16, String), String> {
    let split = raw.windows(4).position(|w| w == b"\r\n\r\n").ok_or("no HTTP header in the answer")?;
    let head = String::from_utf8_lossy(&raw[..split]);
    let mut lines = head.split("\r\n");
    let code = lines.next().and_then(|l| l.split_whitespace().nth(1)).and_then(|c| c.parse::<u16>().ok()).ok_or("bad HTTP status line")?;
    let mut chunked = false;
    let mut length = None;
    for l in lines {
        let Some((k, v)) = l.split_once(':') else { continue };
        let (k, v) = (k.trim().to_ascii_lowercase(), v.trim());
        if k == "transfer-encoding" && v.to_ascii_lowercase().contains("chunked") {
            chunked = true;
        } else if k == "content-length" {
            length = v.parse::<usize>().ok();
        }
    }
    let rest = &raw[split + 4..];
    let body = if chunked {
        dechunk(rest)?
    } else {
        rest[..length.unwrap_or(rest.len()).min(rest.len())].to_vec()
    };
    Ok((code, String::from_utf8_lossy(&body).into_owned()))
}

fn dechunk(mut b: &[u8]) -> Result<Vec<u8>, String> {
    let mut out = Vec::new();
    loop {
        let eol = b.windows(2).position(|w| w == b"\r\n").ok_or("cut-off chunk")?;
        let size_text = String::from_utf8_lossy(&b[..eol]);
        let size = usize::from_str_radix(size_text.split(';').next().unwrap_or("").trim(), 16).map_err(|_| "bad chunk size")?;
        b = &b[eol + 2..];
        if size == 0 {
            return Ok(out);
        }
        if b.len() < size {
            return Err("cut-off chunk".into());
        }
        out.extend_from_slice(&b[..size]);
        b = b.get(size + 2..).unwrap_or(&[]);
    }
}

/// What the window asks the background thread to do.
pub enum Cmd {
    /// Send these limits once the sliders rest for [`DEBOUNCE`]; a newer one replaces it.
    Limits(Value),
    /// `POST` one of the owner's buttons now.
    Action(&'static str),
    /// `POST /host-access` immediately (enable/disable timed unsandboxed host access).
    HostAccess(Value),
    /// Write `profiles.json`.
    SaveProfiles(PathBuf, String),
}

#[derive(Clone, Debug, PartialEq)]
pub enum Reach {
    /// No answer yet.
    Waiting,
    /// No config, or no port in it: there is no worker to ask.
    NoWorker(String),
    /// The worker didn't answer (not running) or refused us.
    Unreachable(String),
    Ok,
}

/// What the thread has heard, read by the window's `poll`.
#[derive(Clone, Debug)]
pub struct Heard {
    /// Bumps on every change, so the window redraws only on news.
    pub version: u64,
    pub reach: Reach,
    pub status: Option<Value>,
    /// The last button or save that failed, with why.
    pub error: Option<String>,
}

pub struct Link {
    tx: Sender<Cmd>,
    pub heard: Arc<Mutex<Heard>>,
}

impl Link {
    /// Starts the thread. With no config it still saves profiles, and reports `NoWorker`.
    pub fn start(config: Result<Config, String>, wake: Option<rune::Waker>) -> Link {
        let (tx, rx) = mpsc::channel::<Cmd>();
        let reach = match &config {
            Ok(_) => Reach::Waiting,
            Err(e) => Reach::NoWorker(e.clone()),
        };
        let heard = Arc::new(Mutex::new(Heard { version: 1, reach, status: None, error: None }));
        let shared = heard.clone();
        std::thread::Builder::new()
            .name("compute-give-link".into())
            .spawn(move || {
                let cfg = config.ok();
                let tell = |f: &dyn Fn(&mut Heard) -> bool| {
                    let changed = {
                        let mut h = shared.lock().unwrap();
                        let changed = f(&mut h);
                        if changed {
                            h.version += 1;
                        }
                        changed
                    };
                    if changed {
                        if let Some(w) = &wake {
                            w();
                        }
                    }
                };
                let mut next_poll = Instant::now();
                let mut pending: Option<(Value, Instant)> = None;
                loop {
                    let now = Instant::now();
                    let mut due = if cfg.is_some() { next_poll } else { now + Duration::from_secs(3600) };
                    if let Some((_, at)) = &pending {
                        due = due.min(*at);
                    }
                    match rx.recv_timeout(due.saturating_duration_since(now)) {
                        // No worker to send them to: dropping them keeps the loop asleep (a
                        // pending send with nowhere to go would wake it at once, forever).
                        Ok(Cmd::Limits(v)) => {
                            if cfg.is_some() {
                                pending = Some((v, Instant::now() + DEBOUNCE));
                            }
                        }
                        Ok(Cmd::Action(path)) => {
                            if let Some(c) = &cfg {
                                let err = match request(c.control_port, &c.control_token, "POST", path, Some("{}")) {
                                    Ok((code, _)) if code < 300 => None,
                                    Ok((code, body)) => Some(format!("The worker refused {path} ({code}): {}", body.chars().take(120).collect::<String>())),
                                    Err(e) => Some(format!("The worker didn't answer {path}: {e}")),
                                };
                                tell(&|h| {
                                    let changed = h.error != err;
                                    h.error = err.clone();
                                    changed
                                });
                                next_poll = Instant::now();
                            }
                        }
                        Ok(Cmd::HostAccess(body)) => {
                            if let Some(c) = &cfg {
                                let err = match request(c.control_port, &c.control_token, "POST", "/host-access", Some(&body.to_string())) {
                                    Ok((code, _)) if code < 300 => None,
                                    Ok((code, resp)) => Some(format!("The worker refused /host-access ({code}): {}", resp.chars().take(120).collect::<String>())),
                                    Err(e) => Some(format!("The worker didn't answer /host-access: {e}")),
                                };
                                tell(&|h| {
                                    let changed = h.error != err;
                                    h.error = err.clone();
                                    changed
                                });
                                next_poll = Instant::now();
                            }
                        }
                        Ok(Cmd::SaveProfiles(path, text)) => {
                            if let Err(e) = crate::profiles::write_atomic(&path, &text) {
                                let err = Some(format!("Couldn't save profiles: {e}"));
                                tell(&|h| {
                                    h.error = err.clone();
                                    true
                                });
                            }
                        }
                        Err(RecvTimeoutError::Timeout) => {}
                        Err(RecvTimeoutError::Disconnected) => return,
                    }
                    let Some(c) = &cfg else { continue };
                    if pending.as_ref().is_some_and(|(_, at)| Instant::now() >= *at) {
                        let (body, _) = pending.take().unwrap();
                        let err = match request(c.control_port, &c.control_token, "POST", "/limits", Some(&body.to_string())) {
                            Ok((code, _)) if code < 300 => None,
                            Ok((code, _)) => Some(format!("The worker refused the new limits ({code}).")),
                            Err(_) => None, // Offline: the status line already says so.
                        };
                        tell(&|h| {
                            let changed = h.error != err;
                            h.error = err.clone();
                            changed
                        });
                        next_poll = Instant::now();
                    }
                    if Instant::now() >= next_poll {
                        next_poll = Instant::now() + POLL_EVERY;
                        let (reach, status) = match request(c.control_port, &c.control_token, "GET", "/status", None) {
                            Ok((200, body)) => match serde_json::from_str::<Value>(&body) {
                                Ok(v) if v.is_object() => (Reach::Ok, Some(v)),
                                _ => (Reach::Unreachable("The worker's answer wasn't JSON.".into()), None),
                            },
                            Ok((401 | 403, _)) => (Reach::Unreachable("The worker refused this app's token.".into()), None),
                            Ok((code, _)) => (Reach::Unreachable(format!("The worker answered {code}.")), None),
                            Err(_) => (Reach::Unreachable("The worker isn't running.".into()), None),
                        };
                        tell(&|h| {
                            let changed = h.reach != reach || h.status != status;
                            h.reach = reach.clone();
                            h.status = status.clone();
                            changed
                        });
                    }
                }
            })
            .expect("spawn the worker link thread");
        Link { tx, heard }
    }

    pub fn send(&self, cmd: Cmd) {
        let _ = self.tx.send(cmd);
    }
}
