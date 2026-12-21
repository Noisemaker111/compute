//! What the window promises: preset numbers, clamping, profile files, the real loopback HTTP
//! round-trip to a stand-in worker, and every scene laying out with its controls present.

use std::io::{BufRead, BufReader, Read, Write};
use std::net::TcpListener;
use std::path::PathBuf;
use std::sync::mpsc::{self, Receiver};
use std::sync::Arc;
use std::time::Duration;

use rune::{Env, Runtime};
use serde_json::{Value, json};

use crate::control::{self, Cmd, Config, Link, Reach};
use crate::model::{Hardware, Knob, Limits, Status, detail, gb, parse_iso_ms};
use crate::pairing::{self, Hub, Pairing, RedeemError, digits_only, format_code, normalize_code};
use crate::profiles::{CUSTOM, Profiles, builtins};
use crate::{App, view};

/// A guard against a hung test, never a wait for something to happen.
const HANG: Duration = Duration::from_secs(10);

fn hw() -> Hardware {
    Hardware { cores: 24, ram_gb: 64.0, gpu_name: Some("NVIDIA GeForce RTX 3070".into()), vram_gb: Some(8.0) }
}

fn limits(enabled: bool, cpu: u32, ram: u32, gpu: u32, temp: u32) -> Limits {
    Limits { enabled, cpu, ram, gpu, gpu_temp: temp, auto_pause_on_game: true }
}

/// A fresh folder under the system temp dir, unique to this test.
fn temp_dir(name: &str) -> PathBuf {
    let d = std::env::temp_dir().join(format!("compute-give-test-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&d);
    d
}

#[test]
fn presets_are_the_three_owner_named() {
    let b = builtins();
    let get = |id: &str| b.iter().find(|p| p.id == id).unwrap();
    assert_eq!(get("away").name, "Away / Max");
    assert_eq!(get("away").limits, limits(true, 90, 80, 100, 80));
    assert_eq!(get("work").name, "Light Work");
    assert_eq!(get("work").limits, limits(true, 40, 40, 0, 75));
    assert_eq!(get("gaming").name, "Gaming / Off");
    assert!(!get("gaming").limits.enabled);
    assert_eq!((get("gaming").limits.cpu, get("gaming").limits.ram, get("gaming").limits.gpu), (0, 25, 0));
    assert_eq!(crate::profiles::default_limits(), get("work").limits);
}

#[test]
fn knobs_clamp_and_map_the_track() {
    assert_eq!(Knob::Cpu.clamp(150), 100);
    assert_eq!(Knob::Cpu.clamp(-4), 0);
    assert_eq!(Knob::Ram.clamp(99), 95);
    assert_eq!(Knob::Temp.clamp(20), 60);
    assert_eq!(Knob::Cpu.at(0.5), 50);
    assert_eq!(Knob::Temp.at(0.0), 60);
    assert_eq!(Knob::Temp.at(1.0), 90);
    assert_eq!(Knob::Gpu.at(-3.0), 0);
    assert_eq!(Knob::Gpu.at(f32::NAN), 0);
    assert_eq!(Knob::Ram.at(2.0), 95);
    assert!((Knob::Temp.fraction(75) - 0.5).abs() < 1e-6);
}

#[test]
fn limits_round_trip_and_clamp_whatever_the_worker_says() {
    let l = limits(true, 55, 30, 70, 80);
    let v = l.to_json("custom");
    assert_eq!(v["maxCpuPct"], 55);
    assert_eq!(v["allowGpu"], true);
    assert_eq!(v["profile"], "custom");
    assert_eq!(v["autoPauseOnGame"], true);
    assert_eq!(Limits::from_json(&v, &crate::profiles::default_limits()), l);

    let wild = json!({ "enabled": true, "maxCpuPct": 150, "maxRamPct": 99, "maxGpuPct": 40, "maxGpuTempC": 20, "allowGpu": false });
    let got = Limits::from_json(&wild, &crate::profiles::default_limits());
    assert_eq!((got.cpu, got.ram, got.gpu, got.gpu_temp), (100, 95, 0, 60));
    // Missing fields keep the base.
    let got = Limits::from_json(&json!({ "maxCpuPct": 10 }), &crate::profiles::default_limits());
    assert_eq!((got.cpu, got.ram, got.gpu_temp, got.auto_pause_on_game), (10, 40, 75, true));
}

#[test]
fn slider_words_say_what_the_percent_means_here() {
    let h = hw();
    assert_eq!(detail(Knob::Cpu, &limits(true, 50, 40, 0, 75), &h), "12 of 24 cores");
    assert_eq!(detail(Knob::Cpu, &limits(true, 1, 40, 0, 75), &h), "1 of 24 cores", "any cap gives at least a core");
    assert_eq!(detail(Knob::Ram, &limits(true, 50, 40, 0, 75), &h), "25.6 of 64 GB");
    assert_eq!(detail(Knob::Gpu, &limits(true, 50, 40, 0, 75), &h), "Off");
    assert_eq!(detail(Knob::Gpu, &limits(true, 50, 40, 80, 75), &h), "RTX 3070 · cap 75°C");
    let none = Hardware { gpu_name: None, ..h };
    assert_eq!(detail(Knob::Gpu, &limits(true, 50, 40, 80, 70), &none), "no GPU reported · cap 70°C");
    assert_eq!(gb(64.0), "64");
    assert_eq!(gb(12.46), "12.5");
}

#[test]
fn status_reads_the_worker_answer() {
    let v = crate::scenes::status("away", limits(true, 90, 80, 100, 80).to_json("away"), false, Some("Overwatch"), json!([{ "id": 7, "cmd": "make", "startedAt": "2026-12-08T23:30:00.250Z" }]));
    let st = Status::from_json(&v, &crate::profiles::default_limits());
    assert!(st.connected && !st.paused);
    assert_eq!(st.label, "Office PC");
    assert_eq!(st.hardware, hw());
    assert_eq!(st.active_game.as_deref(), Some("Overwatch"));
    assert_eq!(st.limits, Some((limits(true, 90, 80, 100, 80), "away".to_string())));
    assert_eq!(st.jobs[0].id, "7");
    assert_eq!(st.jobs[0].started_at, Some(1_796_772_600_250.0));
}

#[test]
fn iso_times_parse_to_epoch_ms() {
    assert_eq!(parse_iso_ms("1970-01-01T00:00:00Z"), Some(0.0));
    assert_eq!(parse_iso_ms("2000-03-01T00:00:00.5Z"), Some(951_868_800_500.0));
    assert_eq!(parse_iso_ms("yesterday"), None);
}

#[test]
fn profiles_are_created_saved_and_read_back() {
    let dir = temp_dir("profiles");
    let path = dir.join("profiles.json");
    let p = Profiles::load_or_create(&path);
    assert!(path.exists(), "first run writes the built-ins");
    assert_eq!(p.list.len(), 3);
    assert_eq!(p.selected, "work");

    let mut p = p;
    let night = limits(true, 60, 50, 50, 80);
    let id = p.save_custom("Night render", &night).unwrap();
    assert_eq!(id, "custom-night-render");
    assert_eq!(p.selected, id);
    assert!(p.save_custom("light work", &night).is_err(), "built-in names are taken");
    assert!(p.save_custom("   ", &night).is_err());
    assert!(p.save_custom("a name far longer than twenty-four", &night).is_err());
    // Same name, any case: overwritten, not duplicated.
    let night2 = limits(true, 70, 50, 50, 80);
    assert_eq!(p.save_custom("NIGHT RENDER", &night2).unwrap(), id);
    assert_eq!(p.list.len(), 4);
    let second = p.save_custom("Evenings", &night).unwrap();
    crate::profiles::write_atomic(&path, &p.to_json_string()).unwrap();

    let back = Profiles::load_or_create(&path);
    assert_eq!(back.list.len(), 5);
    assert_eq!(back.selected, second);
    assert_eq!(back.get(&id).unwrap().limits, night2);
    assert_eq!(back.get("away").unwrap().limits, builtins()[0].limits, "built-ins come from the code");

    let mut back = back;
    assert!(back.rename(&id, "Evenings").is_err(), "names stay unique");
    assert!(back.rename("away", "Mine").is_err(), "built-ins keep their names");
    back.rename(&id, "Overnight").unwrap();
    assert_eq!(back.get(&id).unwrap().name, "Overnight");
    back.remove(&second);
    assert_eq!(back.selected, CUSTOM);
    back.remove("away");
    assert!(back.get("away").is_some(), "built-ins can't be removed");

    std::fs::write(&path, "{ not json").unwrap();
    let broken = Profiles::load_or_create(&path);
    assert_eq!(broken.list.len(), 3, "a broken file falls back to the built-ins");
    assert_eq!(std::fs::read_to_string(&path).unwrap(), "{ not json", "and is left as it was");
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn config_is_found_and_read() {
    let args = |v: &[&str]| v.iter().map(|s| s.to_string()).collect::<Vec<_>>();
    assert_eq!(Config::path_from(&args(&["--config", "x/c.json"])), PathBuf::from("x/c.json"));
    assert_eq!(Config::path_from(&args(&["--demo", "--config=y.json"])), PathBuf::from("y.json"));
    assert_eq!(Config::profiles_path(&PathBuf::from("a/b/config.json")), PathBuf::from("a/b/profiles.json"));
    let text = r#"{"hubUrl":"https://compute.example.com","nodeId":"node-7f3a","label":"Office PC","ownerToken":"o","controlPort":47321,"controlToken":"t0k"}"#;
    let c = Config::parse(text, &PathBuf::from("c.json")).unwrap();
    assert_eq!((c.control_port, c.control_token.as_str(), c.label.as_str()), (47321, "t0k", "Office PC"));
    assert_eq!((c.hub_url.as_str(), c.node_id.as_str()), ("https://compute.example.com", "node-7f3a"));
    assert!(Config::parse(r#"{"controlPort":0}"#, &c.path).is_err());
    assert!(Config::parse("nope", &c.path).is_err());
    assert!(Config::load(&temp_dir("missing").join("config.json")).is_err());
}

// ---- A stand-in worker on 127.0.0.1:0 ----------------------------------------------------------

#[derive(Debug)]
struct Seen {
    method: String,
    path: String,
    auth: String,
    body: String,
}

/// Serves `status` to every authorised `GET /status`, `{ok:true}` to every authorised POST, and
/// 401 otherwise; `/chunked` answers in chunks. Every request is reported on the channel.
fn worker(token: &'static str, status: Value) -> (u16, Receiver<Seen>) {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    let (tx, rx) = mpsc::channel();
    std::thread::spawn(move || {
        for conn in listener.incoming() {
            let Ok(mut conn) = conn else { continue };
            let mut r = BufReader::new(conn.try_clone().unwrap());
            let mut first = String::new();
            if r.read_line(&mut first).is_err() {
                continue;
            }
            let mut parts = first.split_whitespace();
            let (method, path) = (parts.next().unwrap_or("").to_string(), parts.next().unwrap_or("").to_string());
            let (mut auth, mut len) = (String::new(), 0usize);
            loop {
                let mut l = String::new();
                if r.read_line(&mut l).unwrap_or(0) == 0 || l == "\r\n" {
                    break;
                }
                let (k, v) = l.split_once(':').unwrap_or(("", ""));
                match k.to_ascii_lowercase().as_str() {
                    "authorization" => auth = v.trim().to_string(),
                    "content-length" => len = v.trim().parse().unwrap_or(0),
                    _ => {}
                }
            }
            let mut body = vec![0; len];
            r.read_exact(&mut body).unwrap();
            let ok = auth == format!("Bearer {token}");
            let reply = if !ok {
                "HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".to_string()
            } else if path == "/chunked" {
                "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n6\r\n{\"a\":1\r\n1\r\n}\r\n0\r\n\r\n".to_string()
            } else {
                let b = if method == "GET" { status.to_string() } else { json!({ "ok": true }).to_string() };
                format!("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{b}", b.len())
            };
            let _ = conn.write_all(reply.as_bytes());
            drop(conn);
            let _ = tx.send(Seen { method, path, auth, body: String::from_utf8_lossy(&body).into_owned() });
        }
    });
    (port, rx)
}

fn sample_status() -> Value {
    crate::scenes::status("away", limits(true, 90, 80, 100, 80).to_json("away"), false, None, json!([]))
}

#[test]
fn http_round_trip_to_a_real_socket() {
    let (port, seen) = worker("t0k", sample_status());
    let (code, body) = control::request(port, "t0k", "GET", "/status", None).unwrap();
    assert_eq!(code, 200);
    assert_eq!(serde_json::from_str::<Value>(&body).unwrap()["label"], "Office PC");
    let s = seen.recv_timeout(HANG).unwrap();
    assert_eq!((s.method.as_str(), s.path.as_str(), s.auth.as_str()), ("GET", "/status", "Bearer t0k"));

    let sent = limits(true, 50, 40, 0, 75).to_json("custom").to_string();
    let (code, _) = control::request(port, "t0k", "POST", "/limits", Some(&sent)).unwrap();
    assert_eq!(code, 200);
    let s = seen.recv_timeout(HANG).unwrap();
    assert_eq!((s.method.as_str(), s.path.as_str()), ("POST", "/limits"));
    assert_eq!(serde_json::from_str::<Value>(&s.body).unwrap()["maxCpuPct"], 50);

    assert_eq!(control::request(port, "t0k", "GET", "/chunked", None).unwrap(), (200, "{\"a\":1}".to_string()));
    assert_eq!(control::request(port, "wrong", "GET", "/status", None).unwrap().0, 401);

    // Nothing listening: an error, quickly.
    let closed = TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port();
    assert!(control::request(closed, "t0k", "GET", "/status", None).is_err());
}

fn config(port: u16, token: &str) -> Config {
    Config { path: PathBuf::from("config.json"), hub_url: String::new(), node_id: "node-7f3a".into(), label: "Office PC".into(), control_port: port, control_token: token.into() }
}

/// Waits (on the link's waker, never a sleep) until `ok` holds for what it heard.
fn heard_until(link: &Link, woke: &Receiver<()>, ok: impl Fn(&control::Heard) -> bool) -> control::Heard {
    loop {
        {
            let h = link.heard.lock().unwrap();
            if ok(&h) {
                return h.clone();
            }
        }
        woke.recv_timeout(HANG).expect("the link went quiet");
    }
}

fn waker() -> (rune::Waker, Receiver<()>) {
    let (tx, rx) = mpsc::channel();
    let tx = std::sync::Mutex::new(tx);
    (Arc::new(move || {
        let _ = tx.lock().unwrap().send(());
    }), rx)
}

#[test]
fn link_polls_debounces_and_posts_the_latest_limits() {
    let (port, seen) = worker("t0k", sample_status());
    let (w, woke) = waker();
    let link = Link::start(Ok(config(port, "t0k")), Some(w));
    let h = heard_until(&link, &woke, |h| h.reach == Reach::Ok);
    assert_eq!(h.status.unwrap()["label"], "Office PC");

    // Two drags inside the debounce: one POST, carrying the second.
    link.send(Cmd::Limits(limits(true, 30, 40, 0, 75).to_json(CUSTOM)));
    link.send(Cmd::Limits(limits(true, 65, 40, 0, 75).to_json(CUSTOM)));
    let mut posts = Vec::new();
    loop {
        let s = seen.recv_timeout(HANG).expect("no request");
        assert_eq!(s.auth, "Bearer t0k");
        if s.path == "/limits" {
            posts.push(s.body);
        } else if !posts.is_empty() {
            break; // The re-poll after the POST: nothing else was sent before it.
        }
    }
    assert_eq!(posts.len(), 1, "debounce collapsed both into one: {posts:?}");
    assert_eq!(serde_json::from_str::<Value>(&posts[0]).unwrap()["maxCpuPct"], 65);

    link.send(Cmd::Action("/pause"));
    loop {
        let s = seen.recv_timeout(HANG).expect("no pause");
        if s.path == "/pause" {
            assert_eq!(s.method, "POST");
            break;
        }
    }
}

#[test]
fn link_says_when_the_worker_is_gone_or_refuses() {
    let closed = TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port();
    let (w, woke) = waker();
    let link = Link::start(Ok(config(closed, "t0k")), Some(w));
    let h = heard_until(&link, &woke, |h| matches!(h.reach, Reach::Unreachable(_)));
    assert_eq!(h.reach, Reach::Unreachable("The worker isn't running.".into()));

    let (port, _seen) = worker("right", sample_status());
    let (w, woke) = waker();
    let link = Link::start(Ok(config(port, "wrong")), Some(w));
    let h = heard_until(&link, &woke, |h| matches!(h.reach, Reach::Unreachable(_)));
    assert_eq!(h.reach, Reach::Unreachable("The worker refused this app's token.".into()));
}

#[test]
fn link_saves_profiles_without_a_worker() {
    let dir = temp_dir("link-save");
    let path = dir.join("profiles.json");
    let (w, woke) = waker();
    let link = Link::start(Err("No worker is set up on this PC yet.".into()), Some(w));
    assert_eq!(link.heard.lock().unwrap().reach, Reach::NoWorker("No worker is set up on this PC yet.".into()));
    link.send(Cmd::SaveProfiles(path.clone(), Profiles::in_memory().to_json_string()));
    // The save is on the link thread; a second command proves the first finished (one queue).
    let blocked = dir.join("profiles.json").join("cannot-be-a-dir.json");
    link.send(Cmd::SaveProfiles(blocked, "{}".into()));
    let h = heard_until(&link, &woke, |h| h.error.is_some());
    assert!(h.error.unwrap().starts_with("Couldn't save profiles"));
    assert_eq!(Profiles::parse(&std::fs::read_to_string(&path).unwrap()).unwrap().list.len(), 3);
    let _ = std::fs::remove_dir_all(&dir);
}

// ---- The window --------------------------------------------------------------------------------

fn app() -> App {
    let mut a = App::new(Err("Demo mode: no worker is contacted.".into()), Profiles::in_memory(), true);
    a.local_hw = hw();
    a
}

fn scene(name: &str) -> App {
    let mut a = app();
    let (_, apply) = crate::scenes::SCENES.iter().find(|(n, _)| *n == name).expect("scene");
    apply(&mut a);
    a
}

fn runtime(a: App) -> Runtime<App> {
    let mut rt = Runtime::new(a, view, crate::SIZE, Env { system_dark: false, scale: 1.0 });
    rt.frame(0.0);
    rt
}

fn tap(rt: &mut Runtime<App>, key: &str) {
    rt.frame(1.0); // Let anything that just appeared finish coming in.
    let (x, y) = rt.find(key).unwrap_or_else(|| panic!("no {key}"));
    rt.pointer_move(x, y);
    rt.pointer_down(x, y);
    rt.pointer_up(x, y);
    rt.frame(0.016);
}

const UNPAIRED_SCENES: [&str; 5] = ["offline-unpaired", "unpaired-host-access", "enter-code", "enter-code-error", "enter-code-host-access"];

#[test]
fn every_scene_lays_out_with_its_controls() {
    for (name, _) in crate::scenes::SCENES {
        assert_eq!(scene(name).machine_name(), "Office PC", "{name}: snaps never show this PC's real name");
        let rt = runtime(scene(name));
        let keys: &[&str] = match *name {
            "offline-unpaired" => &["machine", "state", "preset-toggle", "wall", "host-access-switch", "allow", "track-cpu", "track-ram", "track-gpu", "auto-pause"],
            "unpaired-host-access" => &["machine", "state", "host-config-box", "host-auto-revoke", "host-access-switch", "allow", "track-cpu"],
            "enter-code" | "enter-code-error" => &["machine", "state", "code-card", "code-input", "code-cancel", "code-submit", "code-host", "grant", "grant-limits"],
            "enter-code-host-access" => &["machine", "state", "code-card", "code-input", "code-cancel", "code-submit", "code-host", "grant", "grant-limits"],
            "paired-host-access" => &["machine", "state", "preset-toggle", "host-access-banner", "host-countdown", "lock-sandbox", "track-cpu", "pause", "revoke"],
            _ => &["machine", "state", "preset-toggle", "track-cpu", "track-ram", "track-gpu", "auto-pause", "pause", "revoke"],
        };
        for key in keys {
            if *key == "pause" && *name == "paused" {
                continue;
            }
            assert!(rt.find(key).is_some(), "{name}: no {key}");
        }
        if UNPAIRED_SCENES.contains(name) {
            for key in ["pause", "revoke", "stop-job"] {
                assert!(rt.find(key).is_none(), "{name}: {key} shows before anything is allowed");
            }
        } else {
            assert!(rt.find("allow").is_none(), "{name}: Allow shows while already allowed");
        }
        // Nothing hangs off the right edge at the window's own width.
        for (key, x, w) in rt_extents(&rt) {
            assert!(x >= -0.5 && x + w <= crate::SIZE.0 + 0.5, "{name}: {key} runs off the window ({x} + {w})");
        }
    }
    assert!(runtime(scene("enter-code-error")).find("code-error").is_some());
    assert!(runtime(scene("enter-code")).find("code-error").is_none());
    assert!(runtime(scene("work")).find("stop-job").is_some());
    assert!(runtime(scene("away")).find("stop-job").is_none(), "Stop job only with a job");
    assert!(runtime(scene("away")).find("temp-cap").is_some());
    assert!(runtime(scene("work")).find("temp-cap").is_none(), "no GPU, no temperature cap");
    assert!(runtime(scene("paused")).find("resume").is_some());
    assert!(runtime(scene("custom")).find("profile-name").is_some());
    assert!(runtime(scene("saved")).find("profile-custom-night-render").is_some());
    assert!(runtime(scene("offline")).find("worker-notice").is_some());
}

#[test]
fn state_words_follow_the_worker() {
    assert_eq!(crate::ui::state(&scene("work")).0, "Allowed · Sandbox Wall ON");
    assert_eq!(crate::ui::state(&scene("gaming")).0, "Paused", "Gaming / Off gives nothing");
    assert_eq!(crate::ui::state(&scene("auto-paused")).0, "Auto-paused: Overwatch");
    assert_eq!(crate::ui::state(&scene("paused")).0, "Paused");
    assert_eq!(crate::ui::state(&scene("offline")).0, "Allowed · waiting for the worker");
    assert_eq!(crate::ui::state(&scene("offline-unpaired")).0, "Not allowed · nothing leaves this PC");
    // The wall is only ON when the worker says so.
    let mut a = scene("work");
    let mut v = crate::scenes::status("work", a.limits.to_json("work"), false, None, json!([]));
    v.as_object_mut().unwrap().remove("wall");
    a.land(Reach::Ok, Some(&v), None);
    assert_eq!(crate::ui::state(&a).0, "Allowed · Sandbox Wall not confirmed");
}

#[test]
fn moving_a_slider_lands_on_custom_and_back() {
    let mut a = scene("work");
    assert_eq!(a.profiles.selected, "work");
    a.set(Knob::Cpu, 60);
    assert_eq!(a.profiles.selected, CUSTOM);
    a.set(Knob::Cpu, 40);
    assert_eq!(a.profiles.selected, "work", "back on a profile's numbers is that profile");
    a.set(Knob::Ram, 400);
    assert_eq!(a.limits.ram, 95);
}

#[test]
fn gaming_turns_giving_off_and_any_cpu_turns_it_on() {
    let mut a = scene("away");
    a.pick("gaming");
    assert!(!a.limits.enabled);
    assert_eq!((a.limits.cpu, a.limits.gpu), (0, 0));
    a.set(Knob::Cpu, 10);
    assert!(a.limits.enabled);
    a.set(Knob::Cpu, 0);
    assert!(!a.limits.enabled);
}

#[test]
fn clicks_reach_the_app() {
    let mut rt = runtime(scene("work"));
    // Click profile pill to reveal inline preset strip, pick Away / Max.
    tap(&mut rt, "preset-toggle");
    tap(&mut rt, "profile-away");
    assert_eq!(rt.state.profiles.selected, "away");
    assert_eq!(rt.state.limits.gpu, 100);
    // Click Sandbox Wall badge directly to open the inline Full PC Access timer strip, then close it.
    tap(&mut rt, "state");
    assert!(rt.state.host_access_panel_open);
    tap(&mut rt, "dur-60");
    assert_eq!(rt.state.host_access_minutes, 60);
    tap(&mut rt, "state");
    assert!(!rt.state.host_access_panel_open);
    // Click GPU temp cap directly to cycle it, landing on Custom, then save a custom profile.
    tap(&mut rt, "temp-cap");
    assert_eq!(rt.state.profiles.selected, CUSTOM);
    tap(&mut rt, "auto-pause");
    assert!(!rt.state.limits.auto_pause_on_game);
    tap(&mut rt, "preset-toggle");
    tap(&mut rt, "save-profile");
    assert!(rt.state.naming.is_some());
    tap(&mut rt, "name-confirm");
    assert_eq!(rt.state.profiles.selected, "custom-custom-1");
    tap(&mut rt, "stop-job");
    assert!(rt.state.status.as_ref().unwrap().jobs.is_empty());
    tap(&mut rt, "pause");
    assert!(rt.state.status.as_ref().unwrap().paused);
    tap(&mut rt, "revoke");
    assert!(rt.state.pairing.is_none(), "revoke is one click");
    assert!(rt.state.status.is_none());
    rt.frame(1.0);
    assert!(rt.find("allow").is_some(), "straight back to Allow resource usage");
}

#[test]
fn a_press_on_the_track_jumps_there() {
    let mut rt = runtime(scene("work"));
    let (x, y) = rt.find("track-cpu").unwrap();
    rt.pointer_move(x, y);
    rt.pointer_down(x, y);
    rt.pointer_up(x, y);
    rt.frame(0.016);
    let cpu = rt.state.limits.cpu;
    assert!((45..=55).contains(&cpu), "the middle of the track is about half: {cpu}");
}

#[test]
fn first_contact_takes_the_worker_limits_unless_the_owner_moved_first() {
    let st = sample_status();
    let mut a = app();
    a.land(Reach::Ok, Some(&st), None);
    assert_eq!(a.profiles.selected, "away");
    assert_eq!(a.limits.cpu, 90);

    let mut b = app();
    b.set(Knob::Cpu, 15);
    assert!(b.dirty);
    b.land(Reach::Ok, Some(&st), None);
    assert_eq!(b.limits.cpu, 15, "the owner's change wins");
}

/// Every element's left edge and width, for the overflow check.
fn rt_extents(rt: &Runtime<App>) -> Vec<(String, f32, f32)> {
    rt.elements().into_iter().filter(|e| !e.exiting && e.opacity > 0.0).map(|e| (e.key.clone().unwrap_or(e.path.clone()), e.rect[0], e.rect[2])).collect()
}

// ---- Pairing: the code, the hub, the sealed file -------------------------------------------------

const TOKEN: &str = "dvt_0123456789abcdef0123456789abcdef";

fn contains(hay: &[u8], needle: &[u8]) -> bool {
    hay.windows(needle.len()).any(|w| w == needle)
}

fn sample_pairing(hub_url: &str) -> Pairing {
    Pairing {
        hub_url: hub_url.into(),
        device_id: "dev-42".into(),
        device_token: TOKEN.into(),
        label: "Office PC".into(),
        paired_at_ms: 1.0,
        host_access_expires_at_ms: None,
        host_access_auto_revoke: false,
    }
}

#[derive(Debug)]
struct HubSeen {
    method: String,
    path: String,
    host: String,
    auth: String,
    body: String,
}

/// A stand-in hub on 127.0.0.1:0 answering each request with `reply`; every request is reported.
fn hub(reply: impl Fn(&HubSeen) -> (u16, String) + Send + 'static) -> (String, Receiver<HubSeen>) {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("http://127.0.0.1:{}", listener.local_addr().unwrap().port());
    let (tx, rx) = mpsc::channel();
    std::thread::spawn(move || {
        for conn in listener.incoming() {
            let Ok(mut conn) = conn else { continue };
            let mut r = BufReader::new(conn.try_clone().unwrap());
            let mut first = String::new();
            if r.read_line(&mut first).is_err() {
                continue;
            }
            let mut parts = first.split_whitespace();
            let (method, path) = (parts.next().unwrap_or("").to_string(), parts.next().unwrap_or("").to_string());
            let (mut host, mut auth, mut len) = (String::new(), String::new(), 0usize);
            loop {
                let mut l = String::new();
                if r.read_line(&mut l).unwrap_or(0) == 0 || l == "\r\n" {
                    break;
                }
                let (k, v) = l.split_once(':').unwrap_or(("", ""));
                match k.to_ascii_lowercase().as_str() {
                    "host" => host = v.trim().to_string(),
                    "authorization" => auth = v.trim().to_string(),
                    "content-length" => len = v.trim().parse().unwrap_or(0),
                    _ => {}
                }
            }
            let mut body = vec![0; len];
            r.read_exact(&mut body).unwrap();
            let seen = HubSeen { method, path, host, auth, body: String::from_utf8_lossy(&body).into_owned() };
            let (code, b) = reply(&seen);
            let _ = conn.write_all(format!("HTTP/1.1 {code} X\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{b}", b.len()).as_bytes());
            drop(conn);
            let _ = tx.send(seen);
        }
    });
    (url, rx)
}

fn granted(s: &HubSeen) -> String {
    json!({ "deviceId": "dev-42", "deviceToken": TOKEN, "hubUrl": format!("http://{}", s.host), "label": "Office PC" }).to_string()
}

#[test]
fn codes_are_six_digits_with_spaces_and_hyphens_dropped() {
    for ok in ["482913", " 482-913 ", "482 913", "48 29 13"] {
        assert_eq!(normalize_code(ok), Ok("482913".to_string()), "{ok:?}");
    }
    for bad in ["", "48291", "4829134", "48a913", "４８２９１３", "482_913"] {
        assert!(normalize_code(bad).is_err(), "{bad:?}");
    }
    assert_eq!(digits_only("4a8-2 9x1 3 77"), "482913");
    assert_eq!(format_code("4829"), "482 9");
    assert_eq!(format_code("482"), "482");
    assert_eq!(format_code("482-91399"), "482 913", "never more than six");
}

#[test]
fn only_https_hubs_except_this_pc() {
    let h = Hub::parse("https://compute.example.com/").unwrap();
    assert_eq!((h.secure, h.host.as_str(), h.port, h.origin()), (true, "compute.example.com", 443, pairing::DEFAULT_HUB.to_string()));
    assert_eq!(Hub::parse("https://Hub.Example.com:8443").unwrap().origin(), "https://hub.example.com:8443");
    assert_eq!(Hub::parse("http://127.0.0.1:8787").unwrap().origin(), "http://127.0.0.1:8787");
    assert!(Hub::parse("http://localhost:8787").is_ok());
    for bad in ["http://compute.example.com", "http://192.168.1.5", "https://user@evil.example", "https://evil.example/path", "https://evil.example?x=1", "https://evil.example#x", "ftp://evil.example", "https://", "https://a b.example", "https://-x.example", "https://x.example:0", "https://x.example:99999", "compute.example.com"] {
        assert!(Hub::parse(bad).is_err(), "{bad:?}");
    }
    assert!(pairing::token_ok(TOKEN));
    assert!(!pairing::token_ok("short"));
    assert!(!pairing::token_ok("abcdefghijklmnop\r\nX-Evil: 1"), "a token can't break its header");
    assert!(!pairing::token_ok("abcdefgh ijklmnopq"));
}

#[cfg(windows)]
#[test]
fn dpapi_seals_without_plaintext_and_refuses_tampering() {
    let secret = format!("{{\"deviceToken\":\"{TOKEN}\"}}");
    let sealed = pairing::protect(secret.as_bytes()).unwrap();
    assert!(!contains(&sealed, TOKEN.as_bytes()), "the token is not in the sealed bytes");
    assert_eq!(pairing::unprotect(&sealed).unwrap(), secret.as_bytes());
    for at in [sealed.len() / 2, sealed.len() - 20] {
        let mut bad = sealed.clone();
        bad[at] ^= 0x55;
        assert!(pairing::unprotect(&bad).is_err(), "a flipped byte at {at} is refused");
    }
    assert!(pairing::unprotect(&sealed[..sealed.len() / 2]).is_err());
    assert!(pairing::unprotect(b"not a dpapi blob").is_err());
}

#[cfg(windows)]
#[test]
fn the_pairing_file_holds_no_plaintext_and_reads_back() {
    let dir = temp_dir("pairing-file");
    let path = dir.join("ComputeGive").join("pairing.dpapi");
    assert_eq!(pairing::load(&path), Ok(None), "no file, no pairing");
    let p = sample_pairing("https://compute.example.com");
    pairing::save(&path, &p).unwrap();
    let raw = std::fs::read(&path).unwrap();
    let utf16: Vec<u8> = TOKEN.encode_utf16().flat_map(u16::to_le_bytes).collect();
    for needle in [TOKEN.as_bytes(), &utf16, b"dev-42", b"compute.example.com", b"deviceToken"] {
        assert!(!contains(&raw, needle), "plaintext {:?} on disk", String::from_utf8_lossy(needle));
    }
    assert!(!path.with_extension("dpapi.tmp").exists(), "no temp file left behind");
    assert_eq!(pairing::load(&path).unwrap().unwrap(), p);
    assert!(!format!("{p:?}").contains(TOKEN), "Debug never prints the token");

    let mut bad = raw.clone();
    let mid = bad.len() / 2;
    bad[mid] ^= 1;
    std::fs::write(&path, &bad).unwrap();
    assert!(pairing::load(&path).is_err(), "a tampered file is refused, not half-read");

    pairing::wipe(&path).unwrap();
    assert!(!path.exists());
    pairing::wipe(&path).unwrap();
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn redeem_trades_the_code_for_a_token_over_real_http() {
    let (url, seen) = hub(|s| (200, granted(s)));
    let p = pairing::redeem(&url, "482-913", &pairing::device(&hw())).unwrap();
    assert_eq!((p.device_id.as_str(), p.device_token.as_str(), p.hub_url.as_str(), p.label.as_str()), ("dev-42", TOKEN, url.as_str(), "Office PC"));
    let s = seen.recv_timeout(HANG).unwrap();
    assert_eq!((s.method.as_str(), s.path.as_str()), ("POST", "/api/pair/redeem"));
    assert!(s.auth.is_empty(), "nothing to authorise with before pairing");
    let b: Value = serde_json::from_str(&s.body).unwrap();
    assert_eq!(b["code"], "482913");
    assert_eq!((b["hardware"]["cores"].as_u64(), b["hardware"]["ramTotalGb"].as_f64()), (Some(24), Some(64.0)));
    assert_eq!((b["hardware"]["gpuName"].as_str(), b["hardware"]["vramTotalGb"].as_f64()), (Some("NVIDIA GeForce RTX 3070"), Some(8.0)));
    assert!(b["hardware"]["cpuModel"].is_string());
    assert!(b["deviceName"].as_str().is_some_and(|n| !n.is_empty()));
    assert_eq!(b.as_object().unwrap().len(), 3, "code, deviceName and hardware: nothing else leaves this PC");
}

#[test]
fn redeem_says_why_a_code_failed() {
    for (code, want) in [(400, RedeemError::Malformed), (401, RedeemError::Wrong), (404, RedeemError::Wrong), (410, RedeemError::Gone), (429, RedeemError::Limited)] {
        let (url, _seen) = hub(move |_| (code, r#"{"error":"<b>whatever the hub says</b>"}"#.into()));
        assert_eq!(pairing::redeem(&url, "482913", &json!({})), Err(want), "{code}");
    }
    assert!(RedeemError::Gone.words().contains("expired or was already used"));
    assert!(RedeemError::Limited.words().contains("Too many tries"));
    assert!(RedeemError::Wrong.words().contains("isn't right"));

    // A 200 we won't take: nothing is saved from it.
    let refuse = |body: Value| {
        let (url, _seen) = hub(move |_| (200, body.to_string()));
        match pairing::redeem(&url, "482913", &json!({})) {
            Err(RedeemError::Refused(why)) => why,
            other => panic!("took {other:?}"),
        }
    };
    assert!(refuse(json!({ "deviceId": "dev-42", "deviceToken": "abcdefghijklmnop\r\nX-Evil: 1" })).contains("device token"));
    assert!(refuse(json!({ "deviceId": "dev 42; drop", "deviceToken": TOKEN })).contains("device id"));
    assert!(refuse(json!({ "deviceId": "dev-42", "deviceToken": TOKEN, "hubUrl": "https://evil.example" })).contains("different address"));
    let (url, _seen) = hub(|_| (200, "<html>".into()));
    assert!(matches!(pairing::redeem(&url, "482913", &json!({})), Err(RedeemError::Refused(_))));

    // Refused before any request: a bad code, plain http off this PC.
    assert!(matches!(pairing::redeem("http://compute.example.com", "482913", &json!({})), Err(RedeemError::Refused(_))));
    let (url, seen) = hub(|s| (200, granted(s)));
    assert!(matches!(pairing::redeem(&url, "4829", &json!({})), Err(RedeemError::Refused(_))));
    assert!(seen.try_recv().is_err(), "a short code never leaves this PC");

    let closed = TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port();
    assert!(matches!(pairing::redeem(&format!("http://127.0.0.1:{closed}"), "482913", &json!({})), Err(RedeemError::Unreachable(_))));
}

#[test]
fn revoke_sends_the_token_only_as_a_bearer() {
    let (url, seen) = hub(|_| (200, r#"{"ok":true}"#.into()));
    pairing::revoke(&sample_pairing(&url)).unwrap();
    let s = seen.recv_timeout(HANG).unwrap();
    assert_eq!((s.method.as_str(), s.path.as_str()), ("POST", "/api/pair/revoke"));
    assert_eq!(s.auth, format!("Bearer {TOKEN}"));
    assert_eq!(serde_json::from_str::<Value>(&s.body).unwrap(), json!({ "deviceId": "dev-42" }));

    let (gone, _seen) = hub(|_| (410, "{}".into()));
    assert!(pairing::revoke(&sample_pairing(&gone)).is_ok(), "already gone counts as revoked");
    let (broken, _seen) = hub(|_| (500, "{}".into()));
    assert!(pairing::revoke(&sample_pairing(&broken)).is_err());
    let (url, seen) = hub(|_| (200, "{}".into()));
    let bad = Pairing {
        hub_url: url,
        device_id: "dev-42".into(),
        device_token: "short".into(),
        label: String::new(),
        paired_at_ms: 0.0,
        host_access_expires_at_ms: None,
        host_access_auto_revoke: false,
    };
    assert!(pairing::revoke(&bad).is_err());
    assert!(seen.try_recv().is_err(), "a malformed token is never sent");
}

#[test]
fn nothing_is_sent_before_allow() {
    let (port, seen) = worker("t0k", sample_status());
    let mut a = App::new(Ok(config(port, "t0k")), Profiles::in_memory(), false);
    let (w, woke) = waker();
    a.waker = Some(w);
    a.restart_link();
    let link = a.link.as_ref().unwrap();
    assert_eq!(link.heard.lock().unwrap().reach, Reach::NoWorker(crate::NOT_ALLOWED.into()));
    // Slider moves and buttons go nowhere; the queue still runs (a save that fails proves it).
    link.send(Cmd::Limits(limits(true, 70, 40, 0, 75).to_json(CUSTOM)));
    link.send(Cmd::Action("/pause"));
    let dir = temp_dir("no-network");
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(dir.join("blocker"), "a file, not a folder").unwrap();
    link.send(Cmd::SaveProfiles(dir.join("blocker").join("profiles.json"), "{}".into()));
    heard_until(link, &woke, |h| h.error.is_some());
    assert!(seen.try_recv().is_err(), "the worker heard nothing before Allow");

    // Allowed: the same app now talks to its worker.
    a.pairing = Some(crate::scenes::pairing());
    a.restart_link();
    assert_eq!(seen.recv_timeout(HANG).unwrap().path, "/status");
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn the_tray_says_where_this_pc_stands() {
    use crate::tray::{icon_rgba, look, menu};
    let tip = |a: &App| look(a).tip;
    assert_eq!(tip(&scene("offline-unpaired")), "Compute Give — Not connected (Offline)");
    assert_eq!(tip(&scene("enter-code")), "Compute Give — Not connected (Offline)");
    assert_eq!(tip(&scene("offline")), "Compute Give — Allowed · Waiting for the worker");
    assert_eq!(tip(&scene("work")), "Compute Give — Sandboxed · Running · 40% CPU");
    assert_eq!(tip(&scene("away")), "Compute Give — Sandboxed · Idle · 90% CPU");
    assert_eq!(tip(&scene("paused")), "Compute Give — Paused");
    assert_eq!(tip(&scene("gaming")), "Compute Give — Paused");
    assert_eq!(tip(&scene("auto-paused")), "Compute Give — Sandboxed · Auto-paused (game)");

    let ids = |a: &App| menu(&look(a)).into_iter().filter_map(|i| match i { rune::TrayItem::Action { id, .. } => Some(id), _ => None }).collect::<Vec<_>>();
    assert_eq!(ids(&scene("offline-unpaired")), ["open", "allow", "quit"]);
    assert_eq!(ids(&scene("work")), ["open", "pause", "revoke", "quit"]);
    assert_eq!(ids(&scene("paused")), ["open", "resume", "revoke", "quit"]);

    // What the menu's picks do, in order.
    let mut a = scene("work");
    a.action("/pause");
    assert_eq!(tip(&a), "Compute Give — Paused");
    a.action("/resume");
    assert_eq!(tip(&a), "Compute Give — Sandboxed · Running · 40% CPU");
    a.revoke();
    assert_eq!(tip(&a), "Compute Give — Not connected (Offline)");
    assert_eq!(ids(&a), ["open", "allow", "quit"]);
    a.start_allow();
    assert!(a.entering);

    let px = icon_rgba();
    assert_eq!(px.len(), 32 * 32 * 4);
    let at = |x: usize, y: usize| &px[(y * 32 + x) * 4..(y * 32 + x) * 4 + 4];
    assert_eq!(at(0, 0)[3], 0, "rounded corner is clear");
    assert_eq!(at(4, 16), [217, 72, 15, 255], "Signal Orange ground");
    assert!(at(14, 16).iter().all(|c| *c > 240), "white bolt");
}

#[cfg(windows)]
#[test]
fn allow_code_paired_then_revoke_end_to_end() {
    let (url, seen) = hub(|s| match s.path.as_str() {
        "/api/pair/redeem" if serde_json::from_str::<Value>(&s.body).unwrap()["code"] == "482913" => (200, granted(s)),
        "/api/pair/redeem" => (401, "{}".into()),
        "/api/pair/revoke" => (200, "{}".into()),
        _ => (404, "{}".into()),
    });
    let dir = temp_dir("e2e");
    let path = dir.join("pairing.dpapi");
    let mut a = App::new(Err("No worker is set up on this PC yet.".into()), Profiles::in_memory(), false);
    a.local_hw = hw();
    a.hub_url = url.clone();
    a.pairing_path = Some(path.clone());
    let mut rt = runtime(a);
    assert!(rt.find("allow").is_some());

    tap(&mut rt, "allow");
    assert!(rt.state.entering);
    tap(&mut rt, "code-input");
    rt.paste("111-1x11");
    rt.frame(0.016);
    assert_eq!(rt.state.code_edit.text.to_string(), "111 111", "digits only, grouped");
    tap(&mut rt, "code-submit");
    assert!(rt.state.redeeming);
    // Outside a handler, so the runtime is told the state moved.
    assert!(rt.state.take_done(Some(HANG)));
    rt.invalidate();
    assert_eq!(rt.state.code_error, Some(RedeemError::Wrong.words()));
    assert!(rt.state.pairing.is_none() && !path.exists(), "a wrong code saves nothing");

    rt.state.code_edit = rune::TextEdit::new("");
    rt.invalidate();
    tap(&mut rt, "code-input");
    rt.paste("482 913");
    tap(&mut rt, "code-submit");
    assert!(rt.state.take_done(Some(HANG)));
    rt.invalidate();
    assert!(rt.state.pairing.is_some() && !rt.state.entering);
    let raw = std::fs::read(&path).unwrap();
    assert!(!contains(&raw, TOKEN.as_bytes()), "sealed on disk");
    assert_eq!(pairing::load(&path).unwrap().unwrap().device_token, TOKEN);
    rt.frame(1.0);
    assert!(rt.find("revoke").is_some() && rt.find("allow").is_none());
    assert_eq!(crate::tray::look(&rt.state).tip, "Compute Give — Allowed · Waiting for the worker");

    tap(&mut rt, "revoke");
    assert!(rt.state.pairing.is_none());
    assert!(!path.exists(), "wiped at once, before the hub answers");
    assert!(rt.state.take_done(Some(HANG)));
    rt.invalidate();
    let paths: Vec<(String, String)> = (0..3).map(|_| seen.recv_timeout(HANG).unwrap()).map(|s| (s.path, s.auth)).collect();
    assert_eq!(paths[2], ("/api/pair/revoke".to_string(), format!("Bearer {TOKEN}")));
    rt.frame(1.0);
    assert!(rt.find("allow").is_some(), "back to Allow resource usage");
    let _ = std::fs::remove_dir_all(&dir);
}

// ---- The worker the app runs itself (worker.rs) ----------------------------------------------------

use crate::worker::{self, Managed, Phase, Plan};

/// A stand-in `worker.mjs`: records what it was given (argv, env, folder) in `seen.json`, starts
/// two children (one detached) that would run forever, then writes `config.json` the way the
/// real worker does (port null first, then the port) and serves `/status` behind its token.
const STAND_IN: &str = r#"#!/usr/bin/env node
// Stand-in for compute-worker.mjs: reads COMPUTE_DEVICE_TOKEN and COMPUTE_WORKER_DIR.
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
const dir = process.env.COMPUTE_WORKER_DIR;
const controlToken = "c0ntrol-".repeat(5);
fs.writeFileSync(path.join(dir, "seen.json"), JSON.stringify({ argv: process.argv.slice(2), token: process.env.COMPUTE_DEVICE_TOKEN || "", dir, cwd: process.cwd(), pid: process.pid }));
const forever = ["-e", "setInterval(() => {}, 1e9)"];
const kids = [spawn(process.execPath, forever, { stdio: "ignore", detached: true }), spawn(process.execPath, forever, { stdio: "ignore" })];
fs.writeFileSync(path.join(dir, "kids.json"), JSON.stringify(kids.map((k) => k.pid)));
const write = (controlPort) => fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({ hubUrl: "", nodeId: "dev-42", label: "Office PC", controlPort, controlToken }));
write(null);
const status = __STATUS__;
const server = http.createServer((req, res) => {
  if (req.headers.authorization !== `Bearer ${controlToken}`) { res.writeHead(401); return res.end(); }
  res.writeHead(200, { "Content-Type": "application/json" });
  res.end(req.method === "GET" ? JSON.stringify(status) : "{\"ok\":true}");
});
server.listen(0, "127.0.0.1", () => write(server.address().port));
"#;

fn stand_in() -> String {
    STAND_IN.replace("__STATUS__", &sample_status().to_string())
}

/// Node 22+ (or Bun) on this PC's PATH, found the way the app finds it.
fn local_runtime() -> PathBuf {
    worker::find_runtime(None, std::env::var_os("PATH").as_deref(), &std::env::temp_dir().join("compute-give-no-such-home")).expect("these tests run the stand-in worker with Node 22+ or Bun on PATH")
}

/// A hub that serves `script` at `/worker.mjs` and takes revokes.
fn worker_hub(script: String) -> (String, Receiver<HubSeen>) {
    hub(move |s| match s.path.as_str() {
        "/worker.mjs" => (200, script.clone()),
        "/api/pair/revoke" => (200, "{}".into()),
        _ => (404, "{}".into()),
    })
}

/// An app whose worker files, state and pairing all live under `dir`.
fn worker_app(dir: &std::path::Path, url: &str) -> App {
    let mut a = App::new(Err("No worker is set up on this PC yet.".into()), Profiles::in_memory(), false);
    a.local_hw = hw();
    a.hub_url = url.into();
    a.pairing_path = Some(dir.join("home").join("pairing.dpapi"));
    a.worker_home = Some(dir.join("home"));
    a.config_path = Some(dir.join("state").join("config.json"));
    a.runtime = Some(local_runtime());
    a
}

/// Pumps the app on its waker (never a sleep) until `ok` holds.
fn pump_until(a: &mut App, woke: &Receiver<()>, what: &str, ok: impl Fn(&App) -> bool) {
    let end = std::time::Instant::now() + Duration::from_secs(30);
    loop {
        a.pump();
        if ok(a) {
            return;
        }
        let left = end.saturating_duration_since(std::time::Instant::now());
        woke.recv_timeout(left).unwrap_or_else(|_| panic!("never got to {what}; phase {:?}, reach {:?}", a.worker_phase, a.reach));
    }
}

fn read_json(p: &std::path::Path) -> Value {
    serde_json::from_str(&std::fs::read_to_string(p).unwrap()).unwrap()
}

#[test]
fn no_worker_download_or_process_before_allow() {
    let dir = temp_dir("worker-before-allow");
    let (url, seen) = worker_hub(stand_in());
    let mut a = worker_app(&dir, &url);
    let (w, _woke) = waker();
    crate::setup(&mut a, w);
    a.start_allow();
    a.code_edit = rune::TextEdit::new("482 9");
    a.pump();
    a.sync_worker();
    assert!(a.worker.is_none() && a.worker_phase.is_none(), "no worker before Allow");
    assert!(!dir.exists(), "not one file written before Allow");
    assert!(seen.try_recv().is_err(), "the hub heard nothing before Allow");
    assert_eq!(crate::ui::state(&a).0, "Not allowed · nothing leaves this PC");
}

#[cfg(windows)]
#[test]
fn allowing_downloads_starts_and_connects_the_worker_and_revoke_leaves_nothing() {
    let dir = temp_dir("worker-e2e");
    let (url, seen) = worker_hub(stand_in());
    let mut a = worker_app(&dir, &url);
    let (w, woke) = waker();
    crate::setup(&mut a, w);
    assert!(a.worker.is_none());

    // Allowed (as a redeem lands): the worker comes down from the hub and starts by itself.
    a.pairing = Some(sample_pairing(&url));
    a.sync_worker();
    assert_eq!(crate::ui::state(&a).0, worker::SETTING_UP);
    pump_until(&mut a, &woke, "Sandbox Wall ON", |a| crate::ui::state(a).0 == "Allowed · Sandbox Wall ON");
    let got = seen.recv_timeout(HANG).unwrap();
    assert_eq!((got.method.as_str(), got.path.as_str(), got.auth.as_str()), ("GET", "/worker.mjs", ""), "the download carries no token");
    assert_eq!(std::fs::read_to_string(dir.join("home").join("worker").join("worker.mjs")).unwrap(), stand_in());

    // What the worker was given: the token only in its environment.
    let state = dir.join("state");
    let s = read_json(&state.join("seen.json"));
    let argv: Vec<String> = s["argv"].as_array().unwrap().iter().map(|v| v.as_str().unwrap().to_string()).collect();
    assert_eq!(argv, ["--hub", url.as_str(), "--device-id", "dev-42", "--name", "Office PC"]);
    assert!(!argv.iter().any(|a| a.contains(TOKEN)), "the token is never on the command line");
    assert_eq!(s["token"], TOKEN, "the token arrived in the worker's environment");
    assert_eq!(PathBuf::from(s["dir"].as_str().unwrap()), state, "COMPUTE_WORKER_DIR is config.json's folder");
    assert_eq!(PathBuf::from(s["cwd"].as_str().unwrap()), state);
    let config = std::fs::read_to_string(state.join("config.json")).unwrap();
    assert!(!config.contains(TOKEN), "config.json never holds the token");
    assert_eq!(a.config.as_ref().unwrap().control_port, serde_json::from_str::<Value>(&config).unwrap()["controlPort"].as_u64().unwrap() as u16, "the app reloaded config.json");
    assert!(matches!(a.worker_phase, Some(Phase::Running(pid)) if pid as u64 == s["pid"].as_u64().unwrap()));

    // Revoke: the worker and both of its children (one detached) are gone when it returns.
    let mut pids = vec![s["pid"].as_u64().unwrap() as u32];
    pids.extend(read_json(&state.join("kids.json")).as_array().unwrap().iter().map(|p| p.as_u64().unwrap() as u32));
    let procs: Vec<_> = pids.iter().map(|&p| worker::sys::Proc::open(p).expect("the worker tree is running")).collect();
    a.revoke();
    for (pid, p) in pids.iter().zip(&procs) {
        assert!(p.exited_within(Duration::ZERO), "pid {pid} survived Revoke");
    }
    assert!(a.worker.is_none() && a.worker_phase.is_none());
    assert_eq!(crate::ui::state(&a).0, "Not allowed · nothing leaves this PC");
    assert!(a.take_done(Some(HANG)));
    let revoked = seen.recv_timeout(HANG).unwrap();
    assert_eq!((revoked.path.as_str(), revoked.auth), ("/api/pair/revoke", format!("Bearer {TOKEN}")));
    let _ = std::fs::remove_dir_all(&dir);
}

/// Starts a managed worker on its own (no window) and waits for its config.
#[cfg(windows)]
fn managed(dir: &std::path::Path, url: &str) -> (Managed, Receiver<()>) {
    let (w, woke) = waker();
    let plan = Plan { pairing: sample_pairing(url), home: dir.join("home"), config_path: dir.join("state").join("config.json"), runtime: Some(local_runtime()), search_path: None };
    let m = Managed::start(plan, Some(w));
    (m, woke)
}

#[cfg(windows)]
fn heard_worker(m: &Managed, woke: &Receiver<()>, ok: impl Fn(&worker::Heard) -> bool) -> worker::Heard {
    loop {
        {
            let h = m.heard.lock().unwrap();
            if ok(&h) {
                return h.clone();
            }
        }
        woke.recv_timeout(Duration::from_secs(30)).expect("the worker thread went quiet");
    }
}

#[cfg(windows)]
#[test]
fn dropping_the_app_side_kills_the_whole_worker_tree() {
    let dir = temp_dir("worker-drop");
    let (url, _seen) = worker_hub(stand_in());
    let (m, woke) = managed(&dir, &url);
    heard_worker(&m, &woke, |h| h.config.is_some());
    let state = dir.join("state");
    let mut pids = vec![read_json(&state.join("seen.json"))["pid"].as_u64().unwrap() as u32];
    pids.extend(read_json(&state.join("kids.json")).as_array().unwrap().iter().map(|p| p.as_u64().unwrap() as u32));
    let procs: Vec<_> = pids.iter().map(|&p| worker::sys::Proc::open(p).unwrap()).collect();
    drop(m);
    for (pid, p) in pids.iter().zip(&procs) {
        assert!(p.exited_within(Duration::ZERO), "pid {pid} survived the drop");
    }
    let _ = std::fs::remove_dir_all(&dir);
}

#[cfg(windows)]
#[test]
fn a_worker_that_quits_on_purpose_is_not_restarted() {
    let dir = temp_dir("worker-quits");
    let (url, _seen) = worker_hub("#!/usr/bin/env node\n// COMPUTE_DEVICE_TOKEN COMPUTE_WORKER_DIR\nprocess.exit(0);\n".into());
    let (m, woke) = managed(&dir, &url);
    let h = heard_worker(&m, &woke, |h| matches!(h.phase, Phase::Failed(_)));
    assert!(matches!(&h.phase, Phase::Failed(why) if why.contains("exit 0") && why.contains("worker.log")), "{:?}", h.phase);
    drop(m);
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn a_worker_already_answering_is_used_not_doubled() {
    let dir = temp_dir("worker-adopt");
    let (port, _w) = worker("t0k", sample_status());
    std::fs::create_dir_all(dir.join("state")).unwrap();
    std::fs::write(dir.join("state").join("config.json"), json!({ "controlPort": port, "controlToken": "t0k", "label": "Office PC" }).to_string()).unwrap();
    let (url, seen) = worker_hub(stand_in());
    let (w, woke) = waker();
    let plan = Plan { pairing: sample_pairing(&url), home: dir.join("home"), config_path: dir.join("state").join("config.json"), runtime: None, search_path: None };
    let m = Managed::start(plan, Some(w));
    loop {
        if m.heard.lock().unwrap().phase == Phase::Adopted {
            break;
        }
        woke.recv_timeout(HANG).expect("never adopted");
    }
    assert_eq!(m.heard.lock().unwrap().config.as_ref().unwrap().control_port, port);
    assert!(seen.try_recv().is_err(), "nothing downloaded");
    assert!(!dir.join("home").exists(), "nothing written");
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn the_worker_download_is_capped_checked_and_falls_back_to_the_last_good_copy() {
    let dir = temp_dir("worker-fetch");
    let into = dir.join("worker");
    for (code, body) in [(404, stand_in()), (200, "<html>not it</html>".into()), (200, format!("{}{}", stand_in(), " ".repeat(worker::MAX_WORKER)))] {
        let (url, _seen) = hub(move |_| (code, body.clone()));
        assert!(worker::fetch_worker(&url, &into).is_err(), "{code}");
        assert!(!into.join("worker.mjs").exists(), "nothing kept from a bad answer");
    }
    assert!(worker::fetch_worker("http://compute.example.com", &into).is_err(), "plain http off this PC is refused");

    let (url, _seen) = hub(|_| (200, stand_in()));
    let path = worker::fetch_worker(&url, &into).unwrap();
    assert_eq!(std::fs::read_to_string(&path).unwrap(), stand_in());
    assert!(!into.join("worker.mjs.tmp").exists());
    // The hub is down: the last good copy runs.
    let closed = TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port();
    assert_eq!(worker::fetch_worker(&format!("http://127.0.0.1:{closed}"), &into).unwrap(), path);
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn the_runtime_is_the_override_then_path_then_the_downloaded_one() {
    let dir = temp_dir("runtime");
    let (home, bin) = (dir.join("home"), dir.join("bin"));
    std::fs::create_dir_all(home.join("runtime")).unwrap();
    std::fs::create_dir_all(&bin).unwrap();
    let exe = |n: &str| format!("{n}{}", std::env::consts::EXE_SUFFIX);
    assert_eq!(worker::find_runtime(None, None, &home), None, "nothing here: download one");
    std::fs::write(home.join("runtime").join(exe("node")), "").unwrap();
    assert_eq!(worker::find_runtime(None, None, &home), Some(home.join("runtime").join(exe("node"))));
    // A node that won't say it's 22+ is passed over; Bun on PATH beats the downloaded node.
    std::fs::write(bin.join(exe("node")), "not a program").unwrap();
    std::fs::write(bin.join(exe("bun")), "").unwrap();
    assert_eq!(worker::find_runtime(None, Some(bin.as_os_str()), &home), Some(bin.join(exe("bun"))));
    let over = dir.join(exe("custom-node"));
    std::fs::write(&over, "").unwrap();
    assert_eq!(worker::find_runtime(Some(&over), Some(bin.as_os_str()), &home), Some(over));
    // A real Node 22+ on PATH is taken first.
    let real = local_runtime();
    let path = std::env::join_paths([real.parent().unwrap(), bin.as_path()]).unwrap();
    assert_eq!(worker::find_runtime(None, Some(&path), &home), Some(real));
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn nodejs_checksums_name_the_release_and_its_node_exe() {
    let sums = "1111111111111111111111111111111111111111111111111111111111111111  node-v24.12.0-aix-ppc64.tar.gz\n\
                2222222222222222222222222222222222222222222222222222222222222222  node-v24.12.0-win-x64.zip\n\
                ABCDEFabcdef0000000000000000000000000000000000000000000000000000  win-x64/node.exe\n\
                3333333333333333333333333333333333333333333333333333333333333333  win-x86/node.exe\n";
    assert_eq!(worker::parse_shasums(sums), Ok(("v24.12.0".into(), "abcdefabcdef0000000000000000000000000000000000000000000000000000".into())));
    assert!(worker::parse_shasums("2222  node-v24.12.0-win-x64.zip\n").is_err());
    let evil = sums.replace("node-v24.12.0-win-x64.zip", "node-v24/../../x-win-x64.zip");
    assert!(worker::parse_shasums(&evil).is_err(), "the version goes in a URL: digits and dots only");
}

#[cfg(windows)]
#[test]
fn sha256_is_the_standard_one() {
    let mut h = worker::sys::Sha256::new().unwrap();
    h.update(b"a").unwrap();
    h.update(b"bc").unwrap();
    assert_eq!(h.finish_hex().unwrap(), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
}

/// The real thing, once (`cargo test -- --ignored real_node`): the official node.exe from
/// nodejs.org into a temp folder, kept only because its SHA-256 matched, and it runs.
#[cfg(windows)]
#[test]
#[ignore]
fn real_node_download_is_verified_and_runs() {
    let dir = temp_dir("real-node");
    let said = std::sync::Mutex::new(String::new());
    let node = worker::download_node(&dir, &std::sync::atomic::AtomicBool::new(false), &|v| *said.lock().unwrap() = v.to_string()).unwrap();
    let out = std::process::Command::new(&node).arg("--version").output().unwrap();
    let version = String::from_utf8_lossy(&out.stdout).trim().to_string();
    assert_eq!(version, *said.lock().unwrap());
    assert!(version.starts_with("v24."), "{version}");
    assert!(!dir.join("runtime").join("node.exe.download").exists());
    eprintln!("downloaded and verified node.exe {version}: {} bytes", std::fs::metadata(&node).unwrap().len());
    let _ = std::fs::remove_dir_all(&dir);
}

/// The repo's real `compute-worker.mjs` behind the app (`cargo test -- --ignored real_compute_worker`):
/// served by a loopback hub, run as a friend PC, reached on its control API, then revoked with
/// nothing left running.
#[cfg(windows)]
#[test]
#[ignore]
fn real_compute_worker_runs_behind_the_app() {
    // Exactly what the hub serves: scripts/bundle-agent.mjs's standalone WORKER_MJS.
    let fleet = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("..").join("..").join("compute-fleet");
    let built = std::process::Command::new("bun").arg("scripts/bundle-agent.mjs").current_dir(&fleet).status().expect("bun builds the hub's worker bundle");
    assert!(built.success());
    let bundle = std::fs::read_to_string(fleet.join("worker").join("agent-bundle.ts")).unwrap();
    let literal = |name: &str| -> String {
        let line = bundle.lines().find(|l| l.starts_with(&format!("export const {name} = "))).unwrap();
        serde_json::from_str(line.trim_start_matches(&format!("export const {name} = ")).trim_end_matches(';')).unwrap()
    };
    let (script, exec_cs) = (literal("WORKER_MJS"), literal("WORKER_EXEC_CS"));
    let token = "cg_0123456789abcdef0123456789abcdef"; // public-leak: ok
    let (url, seen) = hub(move |s| match s.path.as_str() {
        "/worker.mjs" => (200, script.clone()),
        "/worker-exec.cs" => (200, exec_cs.clone()),
        "/api/pair/revoke" => (200, "{}".into()),
        _ => (404, "{}".into()),
    });
    let dir = temp_dir("real-worker");
    let mut a = worker_app(&dir, &url);
    let (w, woke) = waker();
    crate::setup(&mut a, w);
    a.pairing = Some(Pairing {
        hub_url: url.clone(),
        device_id: "friend-1234abcd".into(),
        device_token: token.into(),
        label: "Office PC".into(),
        paired_at_ms: 1.0,
        host_access_expires_at_ms: None,
        host_access_auto_revoke: false,
    });
    a.sync_worker();
    pump_until(&mut a, &woke, "the real worker's /status", |a| a.status.is_some());
    let st = a.status.clone().unwrap();
    let state = dir.join("state");
    let config = std::fs::read_to_string(state.join("config.json")).unwrap();
    assert!(!config.contains(token), "config.json never holds the token");
    assert!(serde_json::from_str::<Value>(&config).unwrap()["deviceId"] == "friend-1234abcd");
    eprintln!("real worker: wall={} state={:?} connected={}", st.wall, crate::ui::state(&a).0, st.connected);
    let Some(Phase::Running(pid)) = a.worker_phase else { panic!("{:?}", a.worker_phase) };
    let proc = worker::sys::Proc::open(pid).unwrap();
    a.revoke();
    assert!(proc.exited_within(Duration::ZERO), "the real worker survived Revoke");
    assert!(a.take_done(Some(HANG)));
    while let Ok(s) = seen.try_recv() {
        eprintln!("hub saw {} {}", s.method, s.path);
    }
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn host_access_duration_bounds_and_countdown_format() {
    assert_eq!(crate::model::clamp_host_minutes(0), 5);
    assert_eq!(crate::model::clamp_host_minutes(-10), 5);
    assert_eq!(crate::model::clamp_host_minutes(30), 30);
    assert_eq!(crate::model::clamp_host_minutes(9999), 480);
    assert_eq!(crate::model::format_duration_min(15), "15m");
    assert_eq!(crate::model::format_duration_min(60), "1h");
    assert_eq!(crate::model::format_duration_min(90), "1h 30m");
    assert_eq!(crate::model::format_countdown_sec(59), "0:59");
    assert_eq!(crate::model::format_countdown_sec(1800), "30:00");
    assert_eq!(crate::model::format_countdown_sec(3665), "1:01:05");
}

#[test]
fn host_access_redeem_clamps_rogue_hub_expiry_and_enforces_expiry_modes() {
    let (url, seen) = hub(|_| {
        (
            200,
            json!({
                "deviceId": "friend-deadbeef",
                "deviceToken": TOKEN,
                "label": "Test PC",
                "hostAccessExpiresAt": "2036-01-01T00:00:00Z",
                "hostAccessAutoRevoke": false,
            })
            .to_string(),
        )
    });
    let req = pairing::HostAccessRequest { duration_sec: 900, auto_revoke: true };
    let before = pairing::now_ms();
    let p = pairing::redeem_with_host_access(&url, "123 456", &pairing::device(&hw()), Some(req)).unwrap();
    let sent = seen.recv_timeout(HANG).unwrap();
    let body: Value = serde_json::from_str(&sent.body).unwrap();
    assert_eq!(body["hostAccess"], json!({ "enabled": true, "durationSec": 900, "autoRevoke": true }));
    let exp = p.host_access_expires_at_ms.expect("host access expiry set");
    assert!(exp <= before + 905_000.0, "client must never accept hub expiry beyond chosen duration");
    assert!(p.host_access_auto_revoke, "owner's auto_revoke choice must win");

    let p_sand = pairing::redeem(&url, "123 456", &pairing::device(&hw())).unwrap();
    assert!(p_sand.host_access_expires_at_ms.is_none());
    assert!(!p_sand.host_access_auto_revoke);

    let dir = temp_dir("host-expiry");
    let pairing_path = dir.join("pairing.dpapi");
    let mut a = App::new(Err("no worker".into()), Profiles::in_memory(), false);
    a.pairing_path = Some(pairing_path.clone());
    a.now_ms = Some(10_000.0);
    a.pairing = Some(Pairing {
        hub_url: url.clone(),
        device_id: "friend-deadbeef".into(),
        device_token: TOKEN.into(),
        label: "Office PC".into(),
        paired_at_ms: 1.0,
        host_access_expires_at_ms: Some(9_000.0),
        host_access_auto_revoke: false,
    });
    assert!(a.check_host_access_expiry());
    assert!(a.pairing.is_some());
    assert!(a.pairing.as_ref().unwrap().host_access_expires_at_ms.is_none());
    assert!(a.notice.as_deref().unwrap_or("").contains("Sandbox Wall is back ON"));

    a.pairing.as_mut().unwrap().host_access_expires_at_ms = Some(9_000.0);
    a.pairing.as_mut().unwrap().host_access_auto_revoke = true;
    pairing::save(&pairing_path, a.pairing.as_ref().unwrap()).unwrap();
    assert!(pairing_path.exists());
    assert!(a.check_host_access_expiry());
    assert!(a.pairing.is_none());
    assert!(!pairing_path.exists());
    assert!(a.notice.as_deref().unwrap_or("").contains("revoked"));
    let _ = std::fs::remove_dir_all(&dir);
}
