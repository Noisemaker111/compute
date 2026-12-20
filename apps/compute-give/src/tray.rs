//! The notification-area icon (bottom right): a tooltip that says where this PC stands, a left
//! click that brings the window back, and a right-click menu (Open, Allow / Pause / Resume,
//! Revoke access, Quit). Built on `rune::Tray` (`Shell_NotifyIcon` on its own message-only
//! window and thread). The icon is drawn here in memory, so the exe ships alone.
//!
//! Headless runs (`--snap`, `--script`, `cargo test`) never start one: [`start`] is only called
//! from a real window launch, and every other function is a no-op without it.

use std::sync::Mutex;

use rune::{AppHandle, Tray, TrayEvent, TrayIcon, TrayItem, TraySpec};

use crate::App;

/// What the icon says, derived from the app's state alone.
#[derive(Clone, Debug, PartialEq)]
pub struct Look {
    pub tip: String,
    pub paired: bool,
    pub paused: bool,
    pub host_access: bool,
}

pub fn look(s: &App) -> Look {
    let base = |t: &str| format!("{} — {t}", crate::TITLE);
    if s.pairing.is_none() {
        return Look { tip: base("Not connected (Offline)"), paired: false, paused: false, host_access: false };
    }
    let host_rem = s.host_access_remaining_sec().filter(|&r| r > 0);
    let host_access = host_rem.is_some();
    let Some(st) = &s.status else {
        let setting_up = matches!(s.worker_phase, Some(crate::worker::Phase::Preparing(_) | crate::worker::Phase::Running(_)));
        return Look { tip: base(if setting_up { "Setting up worker" } else { "Allowed · Waiting for the worker" }), paired: true, paused: false, host_access };
    };
    let paused = st.paused || !s.limits.enabled;
    let side = if let Some(sec) = host_rem {
        format!("FULL PC ACCESS ({} left)", crate::model::format_countdown_sec(sec))
    } else if st.wall {
        "Sandboxed".into()
    } else {
        "Allowed".into()
    };
    let tip = if paused {
        base("Paused")
    } else if st.active_game.is_some() && s.limits.auto_pause_on_game {
        base(&format!("{side} · Auto-paused (game)"))
    } else if !st.connected {
        base("Allowed · Worker offline")
    } else if !st.jobs.is_empty() {
        base(&format!("{side} · Running · {}% CPU", s.limits.cpu))
    } else {
        base(&format!("{side} · Idle · {}% CPU", s.limits.cpu))
    };
    Look { tip, paired: true, paused, host_access }
}

pub fn menu(l: &Look) -> Vec<TrayItem> {
    let mut m = vec![TrayItem::action("open", "Open Compute Give")];
    if l.paired {
        if l.host_access {
            m.push(TrayItem::action("lock-sandbox", "Lock back to sandbox now"));
        }
        m.push(if l.paused { TrayItem::action("resume", "Resume") } else { TrayItem::action("pause", "Pause") });
        m.push(TrayItem::action("revoke", "Revoke access"));
    } else {
        m.push(TrayItem::action("allow", "Allow resource usage…"));
    }
    m.push(TrayItem::Separator);
    m.push(TrayItem::action("quit", "Quit"));
    m
}

/// A 32×32 Signal Orange (#d9480f) rounded square with a white bolt, anti-aliased (4×4 samples
/// per pixel). Windows scales it to the tray's 16/20/24 px.
pub fn icon_rgba() -> Vec<u8> {
    const N: usize = 32;
    const ORANGE: [f32; 3] = [217.0, 72.0, 15.0];
    // The bolt, in 0..32 pixel space, clockwise.
    const BOLT: [(f32, f32); 6] = [(18.5, 4.0), (8.0, 18.0), (15.0, 18.0), (13.0, 28.0), (24.0, 13.5), (17.0, 13.5)];
    let inside_bolt = |x: f32, y: f32| {
        let mut c = false;
        let mut j = BOLT.len() - 1;
        for i in 0..BOLT.len() {
            let ((xi, yi), (xj, yj)) = (BOLT[i], BOLT[j]);
            if (yi > y) != (yj > y) && x < (xj - xi) * (y - yi) / (yj - yi) + xi {
                c = !c;
            }
            j = i;
        }
        c
    };
    let inside_square = |x: f32, y: f32| {
        let r = 7.0;
        let (cx, cy) = (x.clamp(r, N as f32 - r), y.clamp(r, N as f32 - r));
        (x - cx).powi(2) + (y - cy).powi(2) <= r * r && (0.0..N as f32).contains(&x) && (0.0..N as f32).contains(&y)
    };
    let mut px = vec![0u8; N * N * 4];
    for y in 0..N {
        for x in 0..N {
            let (mut cover, mut white) = (0.0f32, 0.0f32);
            for sy in 0..4 {
                for sx in 0..4 {
                    let (fx, fy) = (x as f32 + (sx as f32 + 0.5) / 4.0, y as f32 + (sy as f32 + 0.5) / 4.0);
                    if inside_square(fx, fy) {
                        cover += 1.0 / 16.0;
                        if inside_bolt(fx, fy) {
                            white += 1.0 / 16.0;
                        }
                    }
                }
            }
            let i = (y * N + x) * 4;
            let w = if cover > 0.0 { white / cover } else { 0.0 };
            for c in 0..3 {
                px[i + c] = (ORANGE[c] * (1.0 - w) + 255.0 * w).round() as u8;
            }
            px[i + 3] = (cover * 255.0).round() as u8;
        }
    }
    px
}

struct Live {
    tray: Tray,
    shown: Look,
}

static LIVE: Mutex<Option<Live>> = Mutex::new(None);

fn live() -> std::sync::MutexGuard<'static, Option<Live>> {
    LIVE.lock().unwrap_or_else(|e| e.into_inner())
}

/// Puts the icon in the tray, answering through `handle`. False when the shell has no tray; the
/// window then quits when closed instead of hiding.
pub fn start(handle: AppHandle<App>) -> bool {
    let shown = Look { tip: format!("{} — Not connected (Offline)", crate::TITLE), paired: false, paused: false, host_access: false };
    let spec = TraySpec::new("dev.compute-pool.compute-give", crate::TITLE, TrayIcon::rgba(32, 32, icon_rgba())).tooltip(shown.tip.clone()).menu(menu(&shown));
    let tray = Tray::new(spec, move |ev| match ev {
        TrayEvent::Activate { .. } => handle.open(),
        TrayEvent::Menu(id) => match id.as_str() {
            "open" => handle.open(),
            "allow" => {
                handle.update(|s: &mut App, tx| {
                    s.start_allow();
                    tx.focus_when_shown("code-input", false);
                });
                handle.open();
            }
            "lock-sandbox" => handle.update(|s: &mut App, _| s.end_host_access(false)),
            "pause" => handle.update(|s: &mut App, _| s.action("/pause")),
            "resume" => handle.update(|s: &mut App, _| s.action("/resume")),
            "revoke" => handle.update(|s: &mut App, _| s.revoke()),
            "quit" => handle.quit(),
            _ => {}
        },
        _ => {}
    });
    match tray {
        Ok(tray) => {
            *live() = Some(Live { tray, shown });
            true
        }
        Err(_) => false,
    }
}

pub fn present() -> bool {
    live().is_some()
}

/// Brings the icon up to date with the app; does nothing when nothing it shows changed.
pub fn sync(s: &App) {
    let mut g = live();
    let Some(l) = g.as_mut() else { return };
    let now = look(s);
    if now == l.shown {
        return;
    }
    if now.paired != l.shown.paired || now.paused != l.shown.paused || now.host_access != l.shown.host_access {
        l.tray.set_menu(menu(&now));
    }
    if now.tip != l.shown.tip {
        l.tray.set_tooltip(now.tip.clone());
    }
    l.shown = now;
}

/// Takes the icon off the tray now (`NIM_DELETE`), so no ghost icon stays after Quit.
pub fn stop() {
    let t = live().take();
    drop(t);
}
