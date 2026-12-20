//! Named states for headless snapshots (`--scene NAME --snap out.png`). Each is a worker answer
//! shaped exactly as `GET /status` returns it, for a generic 24-core / 64 GB / RTX 3070 PC.
//! Nothing here contacts a worker or writes a file.

use serde_json::{Value, json};

use crate::control::Reach;
use crate::pairing::Pairing;
use crate::profiles::Profiles;
use crate::{App, Naming};

/// 2026-12-08 11:30 PM EST, so job ages read the same in every snap.
pub const NOW_MS: f64 = 1_796_790_600_000.0;

pub fn status(profile: &str, limits: Value, paused: bool, game: Option<&str>, jobs: Value) -> Value {
    let mut l = limits;
    l["profile"] = json!(profile);
    json!({
        "connected": true,
        "paused": paused,
        "hubUrl": "https://compute.example.com",
        "nodeId": "node-7f3a",
        "label": "Office PC",
        "hardware": { "cores": 24, "ramGb": 64, "gpuName": "NVIDIA GeForce RTX 3070", "vramGb": 8 },
        "telemetry": { "cpuPct": 38.4, "ramFreeGb": 37.2, "gpuUtilPct": 61, "gpuTempC": 67, "activeGame": game },
        "limits": l,
        "activeJobs": jobs,
        "wall": true,
    })
}

/// A made-up pairing: scenes never read or show a real token.
pub fn pairing() -> Pairing {
    Pairing {
        hub_url: "https://compute.example.com".into(),
        device_id: "dev-7f3a".into(),
        device_token: "scene-token-not-real-0000".into(),
        label: "Office PC".into(),
        paired_at_ms: NOW_MS,
        host_access_expires_at_ms: None,
        host_access_auto_revoke: false,
    }
}

fn fixture(s: &mut App) {
    s.fixture = true;
    s.link = None;
    // A snap never runs a worker, whatever pairing the snapping PC has.
    s.stop_worker();
    s.worker_home = None;
    s.now_ms = Some(NOW_MS);
    s.profiles = Profiles::in_memory();
    s.notice = None;
    s.pairing_path = None;
    s.hub_url = crate::pairing::DEFAULT_HUB.into();
    s.local_hw = crate::model::Hardware { cores: 24, ram_gb: 64.0, gpu_name: Some("NVIDIA GeForce RTX 3070".into()), vram_gb: Some(8.0) };
    // Named like the others so a snap never shows the real PC's name.
    s.config = Ok(crate::control::Config {
        path: "config.json".into(),
        hub_url: "https://compute.example.com".into(),
        node_id: "node-7f3a".into(),
        label: "Office PC".into(),
        control_port: 47321,
        control_token: String::new(),
    });
}

/// Not allowed yet: nothing from a worker, no pairing.
fn unpaired(s: &mut App) {
    fixture(s);
    s.pairing = None;
    s.status = None;
    s.reach = Reach::NoWorker(crate::NOT_ALLOWED.into());
    s.limits = crate::profiles::default_limits();
    s.profiles.selected = "work".into();
}

fn connect(s: &mut App, profile: &str, paused: bool, game: Option<&str>, jobs: Value) {
    fixture(s);
    s.pairing = Some(pairing());
    let limits = s.profiles.get(profile).map(|p| p.limits.clone()).unwrap_or_else(crate::profiles::default_limits);
    let v = status(profile, limits.to_json(profile), paused, game, jobs);
    s.synced = false;
    s.land(Reach::Ok, Some(&v), None);
}

fn one_job() -> Value {
    json!([{ "id": "job-4821", "cmd": "cargo test --workspace --release", "startedAt": NOW_MS - 7.0 * 60_000.0 }])
}

pub const SCENES: &[(&str, fn(&mut App))] = &[
    ("work", |s| connect(s, "work", false, None, one_job())),
    ("away", |s| connect(s, "away", false, None, json!([]))),
    ("gaming", |s| connect(s, "gaming", false, Some("Overwatch"), json!([]))),
    ("auto-paused", |s| connect(s, "away", false, Some("Overwatch"), json!([]))),
    ("paused", |s| connect(s, "work", true, None, json!([]))),
    ("custom", |s| {
        connect(s, "work", false, None, one_job());
        s.set(crate::model::Knob::Cpu, 60);
        s.set(crate::model::Knob::Gpu, 50);
        s.start_naming(Naming::Save);
        s.name_edit = rune::TextEdit::new("Night render");
    }),
    ("saved", |s| {
        connect(s, "work", false, None, json!([]));
        s.set(crate::model::Knob::Cpu, 60);
        s.set(crate::model::Knob::Gpu, 50);
        s.start_naming(Naming::Save);
        s.name_edit = rune::TextEdit::new("Night render");
        s.confirm_name();
        s.presets_open = true;
    }),
    ("offline", |s| {
        fixture(s);
        s.pairing = Some(pairing());
        s.status = None;
        s.reach = Reach::Unreachable("The worker isn't running.".into());
        s.local_hw = crate::model::Hardware { cores: 24, ram_gb: 64.0, gpu_name: None, vram_gb: None };
    }),
    ("setting-up", |s| {
        fixture(s);
        s.pairing = Some(pairing());
        s.status = None;
        s.reach = Reach::Waiting;
        s.worker_phase = Some(crate::worker::Phase::Preparing("Downloading Node.js v24.12.0 to run the worker (one time).".into()));
    }),
    ("offline-unpaired", unpaired),
    ("enter-code", |s| {
        unpaired(s);
        s.start_allow();
        s.code_edit = rune::TextEdit::new("482 9");
    }),
    ("enter-code-error", |s| {
        unpaired(s);
        s.start_allow();
        s.code_edit = rune::TextEdit::new("482 913");
        s.code_error = Some(crate::pairing::RedeemError::Gone.words());
    }),
    ("paired-sandboxed", |s| connect(s, "work", false, None, one_job())),
    ("unpaired-host-access", |s| {
        unpaired(s);
        s.host_access_want = true;
        s.host_access_minutes = 30;
        s.host_access_auto_revoke = true;
    }),
    ("enter-code-host-access", |s| {
        unpaired(s);
        s.host_access_want = true;
        s.host_access_minutes = 30;
        s.host_access_auto_revoke = true;
        s.start_allow();
        s.code_edit = rune::TextEdit::new("482 913");
    }),
    ("paired-host-access", |s| {
        connect(s, "work", false, None, one_job());
        if let Some(p) = &mut s.pairing {
            p.host_access_expires_at_ms = Some(NOW_MS + 27.0 * 60_000.0 + 14_000.0);
            p.host_access_auto_revoke = true;
        }
    }),
];
