//! Compute Give: the small window (and tray icon) a PC owner uses to lend this PC to the pool.
//! It opens offline: what it does, the Sandbox Wall it promises, and the limits, with nothing
//! sent anywhere. "Allow resource usage" takes a 6-digit code from the pool owner and trades it for this
//! PC's own device token (`pairing.rs`, sealed with DPAPI); "Revoke access" stops everything and
//! deletes it. While allowed it runs the worker itself (`worker.rs`: downloaded from the hub, in a
//! kill-on-close Job Object) and talks to its loopback API (`control.rs`).
#![cfg_attr(all(windows, not(debug_assertions)), windows_subsystem = "windows")]

mod control;
mod model;
mod pairing;
mod profiles;
mod scenes;
mod sys;
#[cfg(test)]
mod tests;
mod tray;
mod ui;
mod worker;

use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, Receiver, Sender};
use std::sync::Arc;
use std::time::{Duration, Instant};

use rune::{App as RuneApp, AppSpec, CpuFirst, Cx, El, TextEdit, Tx, Waker};
use serde_json::json;

use control::{Cmd, Config, Link, Reach};
use model::{Hardware, Knob, Limits, Status};
use pairing::{HostAccessRequest, Pairing};
use profiles::{CUSTOM, Profiles};

pub const TITLE: &str = "Compute Give";
pub const SIZE: (f32, f32) = (380.0, 340.0);

/// What a background pairing call came back with.
pub enum Done {
    Paired(Result<Pairing, String>),
    Revoked(Result<(), String>),
}

/// Why nothing is polled while this PC isn't allowed.
pub const NOT_ALLOWED: &str = "Not allowed yet: nothing is sent anywhere.";

/// The name field under the profiles, when open.
#[derive(Clone, Debug, PartialEq)]
pub enum Naming {
    Save,
    Rename(String),
}

pub struct App {
    pub link: Option<Link>,
    /// The `Heard::version` last landed.
    pub seen: u64,
    /// `--demo`: never contact a worker.
    pub demo: bool,
    /// Scenes and tests: the state is set by hand, nothing heard lands.
    pub fixture: bool,
    pub config: Result<Config, String>,
    pub reach: Reach,
    pub status: Option<Status>,
    pub local_hw: Hardware,
    pub limits: Limits,
    pub profiles: Profiles,
    /// The worker's limits were taken (or ours sent) on first contact.
    pub synced: bool,
    /// The owner changed something before any worker answered.
    pub dirty: bool,
    pub naming: Option<Naming>,
    pub name_edit: TextEdit,
    pub notice: Option<String>,
    /// A fixed "now" (epoch ms) for scenes, so job ages are stable.
    pub now_ms: Option<f64>,
    /// This PC's pairing with the hub; None until the owner allows it.
    pub pairing: Option<Pairing>,
    /// Where the sealed pairing lives; None (tests, scenes) never touches the disk.
    pub pairing_path: Option<PathBuf>,
    pub hub_url: String,
    /// The code view is open.
    pub entering: bool,
    pub code_edit: TextEdit,
    pub code_error: Option<String>,
    /// A redeem is on its way.
    pub redeeming: bool,
    pub waker: Option<Waker>,
    /// The worker this app started (or found answering); only while allowed.
    pub worker: Option<worker::Managed>,
    /// The `worker::Heard::version` last landed.
    pub worker_seen: u64,
    pub worker_phase: Option<worker::Phase>,
    /// Where `worker.mjs`, its log and a downloaded runtime live (beside `pairing.dpapi`). None
    /// (tests, scenes, `--demo`) never starts a worker.
    pub worker_home: Option<PathBuf>,
    /// The worker's `config.json`; its folder is the worker's state dir.
    pub config_path: Option<PathBuf>,
    /// `COMPUTE_GIVE_RUNTIME`: run the worker with this node/bun.
    pub runtime: Option<PathBuf>,
    /// Owner switched ON "Full PC access (unsandboxed)" before pairing (default false: sandboxed).
    pub host_access_want: bool,
    /// Strict duration in minutes (5..=480) for timed unsandboxed host access.
    pub host_access_minutes: u32,
    /// True (default): when the host-access timer hits 0:00, auto-revoke the entire pairing.
    pub host_access_auto_revoke: bool,
    /// Monotonic deadline for active host access so system-clock rollbacks cannot extend it.
    pub host_access_deadline: Option<Instant>,
    /// Expanded duration picker for enabling timed host access while already paired.
    pub host_access_panel_open: bool,
    /// Expanded 1-line inline preset bar under the top header.
    pub presets_open: bool,
    /// Stop flag for the 1-second countdown / expiry wakeup thread.
    host_access_ticker: Option<Arc<AtomicBool>>,
    done_tx: Sender<Done>,
    done_rx: Receiver<Done>,
}

pub fn init() -> App {
    let args = rune::tooling::extra_args().to_vec();
    let demo = args.iter().any(|a| a == "--demo");
    let config_path = Config::path_from(&args);
    let config = if demo { Err("Demo mode: no worker is contacted.".to_string()) } else { Config::load(&config_path) };
    let profiles = Profiles::load_or_create(&Config::profiles_path(&config_path));
    let mut app = App::new(config, profiles, demo);
    if !demo {
        let path = pairing::store_path();
        match pairing::load(&path) {
            Ok(Some(mut p)) => {
                let now = pairing::now_ms();
                if p.host_access_expired(now) {
                    if p.host_access_auto_revoke {
                        let _ = pairing::wipe(&path);
                        std::thread::spawn(move || {
                            let _ = pairing::revoke(&p);
                        });
                        app.notice = Some("Your previous full PC access timer ended while the app was closed. Access was revoked.".into());
                    } else {
                        p.host_access_expires_at_ms = None;
                        p.host_access_auto_revoke = false;
                        let _ = pairing::save(&path, &p);
                        app.pairing = Some(p);
                        app.notice = Some("Your previous full PC access timer ended while the app was closed. Sandbox Wall is back ON.".into());
                    }
                } else {
                    app.pairing = Some(p);
                }
            }
            Ok(None) => {}
            Err(e) => {
                // A file this account can't open (copied from elsewhere, tampered) is useless and
                // must not linger: start clean.
                let _ = pairing::wipe(&path);
                app.notice = Some(format!("{e} It was removed; allow again with a new code."));
            }
        }
        app.worker_home = path.parent().map(PathBuf::from);
        app.pairing_path = Some(path);
        app.config_path = Some(config_path);
        app.runtime = std::env::var_os("COMPUTE_GIVE_RUNTIME").filter(|p| !p.is_empty()).map(PathBuf::from);
    }
    app
}

impl App {
    pub fn new(config: Result<Config, String>, profiles: Profiles, demo: bool) -> App {
        let limits = profiles.get(&profiles.selected).map(|p| p.limits.clone()).unwrap_or_else(profiles::default_limits);
        let reach = match &config {
            Ok(_) => Reach::Waiting,
            Err(e) => Reach::NoWorker(e.clone()),
        };
        let (done_tx, done_rx) = mpsc::channel();
        App {
            link: None,
            seen: 0,
            demo,
            fixture: false,
            config,
            reach,
            status: None,
            local_hw: Hardware::local(),
            limits,
            profiles,
            synced: false,
            dirty: false,
            naming: None,
            name_edit: TextEdit::new(""),
            notice: None,
            now_ms: None,
            pairing: None,
            pairing_path: None,
            hub_url: pairing::hub_url(),
            entering: false,
            code_edit: TextEdit::new(""),
            code_error: None,
            redeeming: false,
            waker: None,
            worker: None,
            worker_seen: 0,
            worker_phase: None,
            worker_home: None,
            config_path: None,
            runtime: None,
            host_access_want: false,
            host_access_minutes: model::HOST_ACCESS_DEFAULT_MIN,
            host_access_auto_revoke: true,
            host_access_deadline: None,
            host_access_panel_open: false,
            presets_open: false,
            host_access_ticker: None,
            done_tx,
            done_rx,
        }
    }

    /// (Re)starts the link thread: polling the worker only while allowed. Unallowed, it only
    /// saves profiles, so the app makes no request at all.
    pub fn restart_link(&mut self) {
        if self.fixture {
            return;
        }
        self.seen = 0;
        let config = if self.pairing.is_some() { self.config.clone() } else { Err(NOT_ALLOWED.to_string()) };
        self.link = Some(Link::start(config, self.waker.clone()));
    }

    /// Runs the worker exactly while allowed: starts it once a pairing exists, stops it (and
    /// everything it started) the moment there is none. Before Allow this does nothing at all.
    pub fn sync_worker(&mut self) {
        if self.pairing.is_none() {
            self.stop_worker();
            return;
        }
        if self.worker.is_some() || self.fixture || self.demo {
            return;
        }
        let (Some(home), Some(config_path), Some(p)) = (&self.worker_home, &self.config_path, &self.pairing) else { return };
        let plan = worker::Plan { pairing: p.clone(), home: home.clone(), config_path: config_path.clone(), runtime: self.runtime.clone(), search_path: std::env::var_os("PATH") };
        self.worker_seen = 0;
        self.worker_phase = Some(worker::Phase::Preparing(worker::FETCHING.into()));
        self.worker = Some(worker::Managed::start(plan, self.waker.clone()));
    }

    /// Stops our worker and waits for its processes to exit. One we only found running is left be.
    pub fn stop_worker(&mut self) {
        if let Some(w) = self.worker.take() {
            w.stop();
        }
        self.worker_phase = None;
    }

    /// Lands what the link, worker and pairing threads sent; true when the window must redraw.
    pub fn pump(&mut self) -> bool {
        let mut changed = self.take_done(None);
        if self.check_host_access_expiry() {
            changed = true;
        }
        if self.fixture {
            return changed;
        }
        let worker_news = self.worker.as_ref().and_then(|w| {
            let h = w.heard.lock().unwrap_or_else(|e| e.into_inner());
            (h.version != self.worker_seen).then(|| h.clone())
        });
        if let Some(h) = worker_news {
            self.worker_seen = h.version;
            self.worker_phase = Some(h.phase);
            // The worker wrote a fresh config.json (its new port): talk to that one.
            if let Some(c) = h.config.filter(|c| self.config.as_ref().ok() != Some(c)) {
                self.config = Ok(c);
                self.restart_link();
            }
            changed = true;
        }
        if let Some(link) = &self.link {
            let heard = {
                let h = link.heard.lock().unwrap();
                (h.version != self.seen).then(|| h.clone())
            };
            if let Some(heard) = heard {
                self.seen = heard.version;
                if self.pairing.is_some() {
                    self.land(heard.reach, heard.status.as_ref(), heard.error);
                } else if heard.error.is_some() {
                    self.notice = heard.error;
                }
                changed = true;
            }
        }
        changed
    }
}

fn setup(s: &mut App, waker: Waker) {
    s.waker = Some(waker);
    if s.fixture || s.link.is_some() {
        return;
    }
    s.sync_host_access_deadline();
    s.restart_link();
    s.sync_worker();
}

/// Lands what the link, worker and pairing threads sent; redraws only when that changed.
fn poll(s: &mut App, _t: f64, _tx: &mut Tx) -> bool {
    let mut changed = s.pump();
    if s.host_access_active() {
        // Keep the live second-by-second countdown crisp while timed host access is running.
        changed = true;
    }
    tray::sync(s);
    changed
}

impl App {
    /// Takes in one answer from the worker (or its absence).
    pub fn land(&mut self, reach: Reach, status: Option<&serde_json::Value>, error: Option<String>) {
        self.reach = reach;
        self.status = status.map(|v| Status::from_json(v, &self.limits));
        if error.is_some() {
            self.notice = error;
        }
        let Some(st) = &self.status else { return };
        if self.synced {
            return;
        }
        self.synced = true;
        if self.dirty {
            // The owner set something while the worker was away: theirs wins.
            self.push();
        } else if let Some((limits, profile)) = st.limits.clone() {
            self.limits = limits;
            self.profiles.selected = if self.profiles.get(&profile).is_some_and(|p| p.limits == self.limits) {
                profile
            } else {
                self.profiles.matching(&self.limits).map(|p| p.id.clone()).unwrap_or_else(|| CUSTOM.into())
            };
        }
    }

    pub fn hardware(&self) -> &Hardware {
        match &self.status {
            Some(st) if st.hardware.cores > 0 => &st.hardware,
            _ => &self.local_hw,
        }
    }

    pub fn machine_name(&self) -> String {
        if let Some(l) = self.status.as_ref().map(|s| s.label.clone()).filter(|l| !l.is_empty()) {
            return l;
        }
        if let Some(l) = self.config.as_ref().ok().map(|c| c.label.clone()).filter(|l| !l.is_empty()) {
            return l;
        }
        std::env::var("COMPUTERNAME").or_else(|_| std::env::var("HOSTNAME")).unwrap_or_else(|_| "This PC".into())
    }

    /// Sends the current limits (debounced on the link thread).
    fn push(&mut self) {
        if self.status.is_none() {
            self.dirty = true;
        }
        if let Some(link) = &self.link {
            link.send(Cmd::Limits(self.limits.to_json(&self.profiles.selected)));
        }
    }

    fn persist(&self) {
        if let (Some(link), Some(path)) = (&self.link, &self.profiles.path) {
            link.send(Cmd::SaveProfiles(path.clone(), self.profiles.to_json_string()));
        }
    }

    pub fn pick(&mut self, id: &str) {
        let Some(p) = self.profiles.get(id) else { return };
        self.limits = p.limits.clone();
        self.profiles.selected = id.to_string();
        self.naming = None;
        self.presets_open = false;
        self.push();
        self.persist();
    }

    pub fn toggle_presets(&mut self) {
        self.presets_open = !self.presets_open;
        if self.presets_open {
            self.host_access_panel_open = false;
        }
    }

    /// Direct click on the GPU temp cap cycles cleanly through 65 -> 70 -> 75 -> 80 -> 85 -> 65.
    pub fn cycle_gpu_temp(&mut self) {
        let next = match self.limits.gpu_temp {
            ..=64 => 65,
            65..=69 => 70,
            70..=74 => 75,
            75..=79 => 80,
            80..=84 => 85,
            _ => 65,
        };
        self.set(Knob::Temp, next);
    }

    /// Direct click on the top Sandbox Wall / Full PC badge:
    /// - Unpaired: flips directly between Sandbox Wall and Timed Full PC Access.
    /// - Paired & sandboxed: opens/closes the inline timed Full PC Access bar.
    /// - Paired & Full PC active: toggles the active timer/lock strip (or locks if already shown).
    pub fn click_mode_badge(&mut self) {
        if self.pairing.is_none() {
            self.host_access_want = !self.host_access_want;
            self.presets_open = false;
        } else if self.host_access_active() {
            self.end_host_access(false);
        } else {
            self.host_access_panel_open = !self.host_access_panel_open;
            if self.host_access_panel_open {
                self.presets_open = false;
            }
        }
    }

    pub fn selected_profile_name(&self) -> String {
        if self.profiles.selected == CUSTOM {
            return "Custom".into();
        }
        self.profiles.get(&self.profiles.selected).map(|p| p.name.clone()).unwrap_or_else(|| "Custom".into())
    }

    /// Moves one knob. Giving any CPU or GPU turns giving on; none turns it off.
    pub fn set(&mut self, k: Knob, v: i64) {
        let before = self.limits.clone();
        self.limits.set(k, v);
        if matches!(k, Knob::Cpu | Knob::Gpu) {
            self.limits.enabled = self.limits.cpu > 0 || self.limits.gpu > 0;
        }
        if self.limits != before {
            self.reselect();
            self.push();
        }
    }

    pub fn toggle_auto_pause(&mut self) {
        self.limits.auto_pause_on_game = !self.limits.auto_pause_on_game;
        self.reselect();
        self.push();
    }

    /// The profile these limits are, or Custom.
    fn reselect(&mut self) {
        let id = self.profiles.matching(&self.limits).map(|p| p.id.clone()).unwrap_or_else(|| CUSTOM.into());
        if id != self.profiles.selected {
            self.profiles.selected = id;
            if !matches!(self.naming, Some(Naming::Save)) {
                self.naming = None;
            }
            self.persist();
        }
    }

    pub fn start_naming(&mut self, n: Naming) {
        let start = match &n {
            Naming::Save => {
                let mut i = 1;
                while self.profiles.list.iter().any(|p| p.name.eq_ignore_ascii_case(&format!("Custom {i}"))) {
                    i += 1;
                }
                format!("Custom {i}")
            }
            Naming::Rename(id) => self.profiles.get(id).map(|p| p.name.clone()).unwrap_or_default(),
        };
        self.name_edit = TextEdit::new(start);
        self.naming = Some(n);
    }

    pub fn confirm_name(&mut self) {
        let name = self.name_edit.text.to_string();
        let done = match self.naming.clone() {
            Some(Naming::Save) => self.profiles.save_custom(&name, &self.limits).map(|_| ()),
            Some(Naming::Rename(id)) => self.profiles.rename(&id, &name),
            None => return,
        };
        match done {
            Ok(()) => {
                self.naming = None;
                self.presets_open = false;
                self.notice = None;
                self.persist();
                self.push();
            }
            Err(e) => self.notice = Some(e),
        }
    }

    pub fn remove_selected(&mut self) {
        let id = self.profiles.selected.clone();
        if self.profiles.get(&id).is_some_and(|p| !p.builtin) {
            self.profiles.remove(&id);
            self.naming = None;
            self.persist();
        }
    }

    /// One of the owner's buttons. Shown at once; the next status confirms or corrects it.
    pub fn action(&mut self, path: &'static str) {
        if let Some(st) = &mut self.status {
            match path {
                "/pause" => st.paused = true,
                "/resume" => st.paused = false,
                "/stop-job" => st.jobs.clear(),
                "/disconnect" => st.connected = false,
                _ => {}
            }
        }
        if let Some(link) = &self.link {
            link.send(Cmd::Action(path));
        }
    }

    /// "Allow resource usage": opens the code view.
    pub fn start_allow(&mut self) {
        if self.pairing.is_some() {
            return;
        }
        self.entering = true;
        self.code_edit = TextEdit::new("");
        self.code_error = None;
    }

    pub fn cancel_allow(&mut self) {
        self.entering = false;
        self.redeeming = false;
        self.code_error = None;
        self.code_edit = TextEdit::new("");
    }

    /// Keeps the field to six digits (shown `123 456`), whatever was typed or pasted.
    pub fn clean_code(&mut self) {
        let text = self.code_edit.text.to_string();
        let clean = pairing::format_code(&text);
        if clean != text {
            self.code_edit = TextEdit::new(clean);
        }
        self.code_error = None;
    }

    /// Remaining seconds of timed unsandboxed host access (strictly min of wall-clock and monotonic deadline).
    /// Returns None if no host access is granted, Some(0) if expired, Some(n > 0) while active.
    pub fn host_access_remaining_sec(&self) -> Option<u64> {
        let p = self.pairing.as_ref()?;
        let exp = p.host_access_expires_at_ms?;
        let now = self.now_ms();
        let wall_ms = if exp.is_finite() && exp > now { (exp - now).min((pairing::HOST_ACCESS_MAX_SEC as f64) * 1000.0) as u64 } else { 0 };
        let ms = match self.host_access_deadline {
            Some(dl) => wall_ms.min(dl.saturating_duration_since(Instant::now()).as_millis() as u64),
            None => wall_ms,
        };
        if ms == 0 { Some(0) } else { Some(ms.div_ceil(1000)) }
    }

    pub fn host_access_active(&self) -> bool {
        self.host_access_remaining_sec().is_some_and(|s| s > 0)
    }

    pub fn toggle_host_access_want(&mut self) {
        self.host_access_want = !self.host_access_want;
    }

    pub fn set_host_access_minutes(&mut self, mins: i64) {
        self.host_access_minutes = model::clamp_host_minutes(mins);
    }

    pub fn toggle_host_access_auto_revoke(&mut self) {
        self.host_access_auto_revoke = !self.host_access_auto_revoke;
    }

    pub fn toggle_host_access_panel(&mut self) {
        self.host_access_panel_open = !self.host_access_panel_open;
    }

    fn stop_host_access_ticker(&mut self) {
        if let Some(stop) = self.host_access_ticker.take() {
            stop.store(true, Ordering::SeqCst);
        }
    }

    /// Arms (or clears) the monotonic deadline and 1-second wakeup ticker for active timed host access.
    pub fn sync_host_access_deadline(&mut self) {
        self.stop_host_access_ticker();
        let rem_ms = self.pairing.as_ref().and_then(|p| p.host_access_remaining_ms(self.now_ms()));
        let Some(rem_ms) = rem_ms else {
            self.host_access_deadline = None;
            return;
        };
        self.host_access_deadline = Some(Instant::now() + Duration::from_millis(rem_ms));
        if self.fixture || self.demo {
            return;
        }
        let Some(waker) = self.waker.clone() else { return };
        let stop = Arc::new(AtomicBool::new(false));
        let flag = stop.clone();
        self.host_access_ticker = Some(stop);
        std::thread::Builder::new()
            .name("compute-give-timer".into())
            .spawn(move || {
                while !flag.load(Ordering::SeqCst) {
                    std::thread::sleep(Duration::from_secs(1));
                    if flag.load(Ordering::SeqCst) {
                        break;
                    }
                    waker();
                }
            })
            .ok();
    }

    /// Enforces expiry the moment either wall clock or monotonic clock reaches 0:00.
    pub fn check_host_access_expiry(&mut self) -> bool {
        if self.fixture {
            return false;
        }
        let Some(p) = &self.pairing else { return false };
        if p.host_access_expires_at_ms.is_none() {
            return false;
        }
        if self.host_access_remaining_sec() != Some(0) {
            return false;
        }
        let auto_revoke = p.host_access_auto_revoke;
        if auto_revoke {
            self.revoke_with_notice("Full PC access timer ended. All scripts were stopped and access was revoked.");
        } else {
            self.end_host_access(true);
        }
        true
    }

    /// Turns OFF timed unsandboxed host access immediately: stops jobs, tells worker, updates sealed pairing.
    pub fn end_host_access(&mut self, from_expiry: bool) {
        self.stop_host_access_ticker();
        self.host_access_deadline = None;
        self.host_access_panel_open = false;
        if let Some(p) = &mut self.pairing {
            p.host_access_expires_at_ms = None;
            p.host_access_auto_revoke = false;
            if let Some(path) = &self.pairing_path {
                let _ = pairing::save(path, p);
            }
        }
        if let Some(st) = &mut self.status {
            st.host_access.enabled = false;
            st.host_access.expires_at_ms = None;
            st.jobs.clear();
            if from_expiry {
                st.paused = true;
            }
        }
        if let Some(link) = &self.link {
            link.send(Cmd::Action("/stop-job"));
            link.send(Cmd::HostAccess(json!({ "enabled": false })));
            if from_expiry {
                link.send(Cmd::Action("/pause"));
            }
        }
        self.notice = Some(if from_expiry {
            "Full PC access timer ended. All scripts were stopped and Sandbox Wall is back ON.".into()
        } else {
            "Full PC access ended. Running scripts were stopped and Sandbox Wall is back ON.".into()
        });
    }

    /// Enables timed unsandboxed host access on an already-paired PC with a strict duration.
    pub fn enable_host_access_paired(&mut self) {
        let dur_sec = (model::clamp_host_minutes(self.host_access_minutes as i64)) * 60;
        let auto_revoke = self.host_access_auto_revoke;
        let exp_ms = self.now_ms() + (dur_sec as f64) * 1000.0;
        if let Some(p) = &mut self.pairing {
            p.host_access_expires_at_ms = Some(exp_ms);
            p.host_access_auto_revoke = auto_revoke;
            if let Some(path) = &self.pairing_path {
                let _ = pairing::save(path, p);
            }
        } else {
            return;
        }
        self.host_access_panel_open = false;
        self.sync_host_access_deadline();
        if let Some(st) = &mut self.status {
            st.host_access.enabled = true;
            st.host_access.expires_at_ms = Some(exp_ms);
            st.host_access.auto_revoke = auto_revoke;
        }
        if let Some(link) = &self.link {
            link.send(Cmd::HostAccess(json!({
                "enabled": true,
                "durationSec": dur_sec,
                "autoRevoke": auto_revoke,
            })));
        }
        self.notice = None;
    }

    /// Sends the code to the hub on a background thread; the answer lands in `take_done`.
    pub fn submit_code(&mut self) {
        if self.redeeming || self.pairing.is_some() {
            return;
        }
        let code = match pairing::normalize_code(&self.code_edit.text.to_string()) {
            Ok(c) => c,
            Err(e) => {
                self.code_error = Some(e);
                return;
            }
        };
        if self.demo {
            self.code_error = Some("Demo mode: no hub is contacted.".into());
            return;
        }
        if let Err(e) = pairing::Hub::parse(&self.hub_url) {
            self.code_error = Some(e);
            return;
        }
        self.redeeming = true;
        self.code_error = None;
        let host_access = self.host_access_want.then(|| HostAccessRequest {
            duration_sec: model::clamp_host_minutes(self.host_access_minutes as i64) * 60,
            auto_revoke: self.host_access_auto_revoke,
        });
        let (hub, device, path, tx, wake) = (self.hub_url.clone(), pairing::device(self.hardware()), self.pairing_path.clone(), self.done_tx.clone(), self.waker.clone());
        std::thread::spawn(move || {
            let got = pairing::redeem_with_host_access(&hub, &code, &device, host_access).map_err(|e| e.words()).and_then(|p| match &path {
                Some(path) => pairing::save(path, &p).map(|()| p),
                None => Ok(p),
            });
            let _ = tx.send(Done::Paired(got));
            if let Some(w) = wake {
                w();
            }
        });
    }

    /// "Revoke access": stops the worker's jobs and takes it off the fleet (a worker this app
    /// started is ended with its whole process tree), deletes the pairing here at once, and tells
    /// the hub (best effort, in the background).
    pub fn revoke(&mut self) {
        self.revoke_with_notice("Access revoked. Nothing runs on this PC until you allow it again.");
    }

    pub fn revoke_with_notice(&mut self, ok_msg: &str) {
        self.stop_host_access_ticker();
        self.host_access_deadline = None;
        self.host_access_panel_open = false;
        let Some(p) = self.pairing.take() else { return };
        if let Some(link) = &self.link {
            link.send(Cmd::Action("/stop-job"));
            link.send(Cmd::Action("/disconnect"));
        }
        self.stop_worker();
        let wiped = self.pairing_path.as_ref().map_or(Ok(()), |path| pairing::wipe(path));
        self.status = None;
        self.synced = false;
        self.cancel_allow();
        self.restart_link();
        self.notice = Some(match wiped {
            Ok(()) => ok_msg.into(),
            Err(e) => format!("Access revoked, but {e}. Delete it by hand: {}", self.pairing_path.as_ref().map(|p| p.display().to_string()).unwrap_or_default()),
        });
        if self.fixture && self.pairing_path.is_none() {
            return; // Scenes: no hub to tell.
        }
        let (tx, wake) = (self.done_tx.clone(), self.waker.clone());
        std::thread::spawn(move || {
            let _ = tx.send(Done::Revoked(pairing::revoke(&p)));
            if let Some(w) = wake {
                w();
            }
        });
    }

    /// Lands finished pairing calls; with `wait`, blocks up to that long for the first (tests).
    pub fn take_done(&mut self, wait: Option<std::time::Duration>) -> bool {
        let mut changed = false;
        let mut first = wait.and_then(|w| self.done_rx.recv_timeout(w).ok());
        while let Some(done) = first.take().or_else(|| self.done_rx.try_recv().ok()) {
            changed = true;
            match done {
                Done::Paired(Ok(p)) => {
                    self.pairing = Some(p);
                    self.redeeming = false;
                    self.entering = false;
                    self.host_access_want = false;
                    self.code_edit = TextEdit::new("");
                    self.code_error = None;
                    self.notice = None;
                    self.sync_host_access_deadline();
                    self.restart_link();
                    self.sync_worker();
                }
                Done::Paired(Err(e)) => {
                    self.redeeming = false;
                    self.code_error = Some(e);
                }
                Done::Revoked(Err(e)) if self.pairing.is_none() => {
                    self.notice = Some(format!("Access revoked on this PC. The hub didn't confirm ({e}); the token is already deleted here, so this PC can't be used."));
                }
                Done::Revoked(_) => {}
            }
        }
        changed
    }

    pub fn now_ms(&self) -> f64 {
        self.now_ms.unwrap_or_else(|| std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as f64).unwrap_or(0.0))
    }
}

fn view(s: &App, _cx: &mut Cx<App>) -> El {
    tray::sync(s);
    ui::view(s)
}

/// The window's close button: with a tray icon the window only hides (`keep_running`); without
/// one there'd be no way back, so it quits.
fn on_close(_s: &mut App, tx: &mut Tx) {
    if !tray::present() {
        tx.quit();
    }
}

/// Quit: the icon goes, and the worker this app started stops with every job (the pairing stays,
/// so the next launch starts it again).
fn on_quit(s: &mut App, _tx: &mut Tx) {
    s.stop_host_access_ticker();
    s.stop_worker();
    tray::stop();
}

fn main() {
    let headless = rune::tooling::is_headless();
    // One Compute Give per Windows account: a second launch brings this one's window back.
    if !headless && !rune::single_instance("dev.compute-pool.compute-give") {
        return;
    }
    let spec = AppSpec {
        min_size: Some((350.0, 260.0)),
        scenes: scenes::SCENES,
        setup: Some(setup),
        poll: Some(poll),
        ..AppSpec::new(TITLE, SIZE, init, view)
    };
    let app = RuneApp::new(spec).cpu_first(CpuFirst::Only).keep_running().on_close(on_close).on_quit(on_quit);
    if !headless {
        tray::start(app.handle());
    }
    app.run();
    tray::stop();
}
