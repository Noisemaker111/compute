//! Direction 10 — Ultra-Dense Tray Micro-HUD:
//! - One compact 1-line header: machine name, clickable profile pill (`Light Work ▾`), and a
//!   clickable mode badge (`Sandbox Wall` / `Full PC · 27:14`) to switch access directly with zero
//!   buried settings menus.
//! - Three unified live+cap meters (CPU, RAM, GPU): dark charcoal fill shows live load on the exact
//!   same bar as the draggable Signal Orange cap notch (no duplicate stats, no −/+ button clutter).
//! - Live running jobs list right underneath with inline `×` stop per job.
//! - One slim utility strip (`Games: auto-pause On` + `Full PC 30m` / `Lock sandbox`) and a clean
//!   edge-to-edge 2-action bottom rail (`Pause` | `Revoke`, or `Allow` when unpaired).

use rune::tok::TextStyle;
use rune::{Align, Color, Cursor, Drag, El, Phase, Tx, col, el, oklch, row, text};

use crate::model::{self, Knob};
use crate::profiles::CUSTOM;
use crate::{App, Naming};

// Palette: crisp white ground, slate ink, hairline rules, Signal Orange (#d9480f), green sandbox, red full-PC.
fn ground() -> Color { Color::WHITE }
fn surface() -> Color { rune::color::hex("#f7f8fa").unwrap_or(Color::WHITE) }
fn line() -> Color { rune::color::hex("#e1e4eb").unwrap_or(oklch(0.90, 0.005, 250.0)) }
fn ink() -> Color { rune::color::hex("#14161a").unwrap_or(Color::BLACK) }
fn muted() -> Color { rune::color::hex("#585e6c").unwrap_or(oklch(0.48, 0.01, 250.0)) }
fn faint() -> Color { rune::color::hex("#7a808f").unwrap_or(oklch(0.60, 0.01, 250.0)) }
fn accent() -> Color { rune::color::hex("#d9480f").unwrap_or(Color::BLACK) }
fn tint() -> Color { rune::color::hex("#fff4ee").unwrap_or(Color::WHITE) }
fn track() -> Color { rune::color::hex("#eceef2").unwrap_or(oklch(0.93, 0.004, 250.0)) }
fn cap_zone() -> Color { rune::color::hex("#fde8dd").unwrap_or(Color::WHITE) }
fn green() -> Color { rune::color::hex("#15803d").unwrap_or(oklch(0.55, 0.14, 150.0)) }
fn green_tint() -> Color { rune::color::hex("#eefaf1").unwrap_or(Color::WHITE) }
fn amber() -> Color { rune::color::hex("#b45309").unwrap_or(oklch(0.60, 0.14, 70.0)) }
fn amber_tint() -> Color { rune::color::hex("#fef7e6").unwrap_or(Color::WHITE) }
fn red() -> Color { rune::color::hex("#c92a2a").unwrap_or(oklch(0.52, 0.18, 25.0)) }
fn red_tint() -> Color { rune::color::hex("#fef2f2").unwrap_or(Color::WHITE) }

fn font(size: f32, weight: f32) -> TextStyle {
    TextStyle::new(size, weight)
}

fn words(s: impl Into<String>, size: f32, weight: f32, c: Color) -> El {
    text(s.into()).font(font(size, weight)).color(c)
}

fn rule() -> El {
    el().w_full().h(1.0).fill(line())
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Kind {
    Primary,
    Plain,
    DangerFill,
}

fn button(key: &str, label: &str, kind: Kind, enabled: bool, f: impl Fn(&mut App, &mut Tx) + 'static) -> El {
    let (fill, fg, border) = match kind {
        Kind::Primary => (accent(), Color::WHITE, accent()),
        Kind::Plain => (ground(), ink(), line()),
        Kind::DangerFill => (red(), Color::WHITE, red()),
    };
    let b = row()
        .key(key.to_string())
        .h(34.0)
        .px(12.0)
        .center()
        .radius(8.0)
        .fill(fill)
        .border(1.0, border)
        .role("button")
        .label(label.to_string())
        .focusable(enabled)
        .child(words(label, 13.0, 600.0, fg));
    if enabled {
        b.hover(if matches!(kind, Kind::Primary | Kind::DangerFill) { Color::WHITE.alpha(0.10) } else { ink().alpha(0.04) })
            .press(Color::BLACK.alpha(0.10))
            .cursor(Cursor::Pointer)
            .on_press(f)
    } else {
        b.opacity(0.45)
    }
}

/// Canonical full state description (used by accessibility label, tray & e2e proof).
/// "Sandbox Wall ON" only when the worker itself reports `"wall": true`.
pub fn state(s: &App) -> (String, Color) {
    if s.pairing.is_none() {
        return ("Not allowed · nothing leaves this PC".into(), faint());
    }
    let Some(st) = &s.status else {
        if matches!(s.worker_phase, Some(crate::worker::Phase::Preparing(_) | crate::worker::Phase::Running(_))) {
            return (crate::worker::SETTING_UP.into(), faint());
        }
        return ("Allowed · waiting for the worker".into(), faint());
    };
    if st.paused || !s.limits.enabled {
        return ("Paused".into(), amber());
    }
    if let Some(game) = st.active_game.as_ref().filter(|_| s.limits.auto_pause_on_game) {
        return (format!("Auto-paused: {game}"), amber());
    }
    if !st.connected {
        return ("Allowed · worker offline".into(), faint());
    }
    if let Some(sec) = s.host_access_remaining_sec().filter(|&sec| sec > 0) {
        return (format!("Full PC access (unsandboxed) · {} left", model::format_countdown_sec(sec)), red());
    }
    if st.wall {
        ("Allowed · Sandbox Wall ON".into(), green())
    } else {
        ("Allowed · Sandbox Wall not confirmed".into(), amber())
    }
}

/// Short badge text + dot/text/bg colors for the clickable top-right pill.
fn badge_look(s: &App) -> (String, Color, Color) {
    if s.pairing.is_none() {
        return if s.host_access_want {
            (format!("Full PC · {}", model::format_duration_min(s.host_access_minutes)), red(), red_tint())
        } else {
            ("Sandbox Wall".into(), green(), green_tint())
        };
    }
    if let Some(sec) = s.host_access_remaining_sec().filter(|&sec| sec > 0) {
        return (format!("Full PC · {}", model::format_countdown_sec(sec)), red(), ground());
    }
    let Some(st) = &s.status else {
        let setting_up = matches!(s.worker_phase, Some(crate::worker::Phase::Preparing(_) | crate::worker::Phase::Running(_)));
        return (if setting_up { "Setting up…".into() } else { "Waiting…".into() }, muted(), surface());
    };
    if st.paused || !s.limits.enabled {
        return ("Paused".into(), amber(), amber_tint());
    }
    if st.active_game.is_some() && s.limits.auto_pause_on_game {
        return ("Game pause".into(), amber(), amber_tint());
    }
    if !st.connected {
        return ("Offline".into(), muted(), surface());
    }
    if st.wall {
        ("Sandbox Wall".into(), green(), green_tint())
    } else {
        ("Wall unconfirmed".into(), amber(), amber_tint())
    }
}

/// One compact top header: `Office PC  [Light Work ▾]` on the left, clickable mode badge on the right.
fn top_bar(s: &App) -> El {
    let (full_state, _) = state(s);
    let (short_label, fg, bg) = badge_look(s);
    let host_active = s.host_access_active();
    let header_fill = if host_active || (s.pairing.is_none() && s.host_access_want) { red_tint() } else { ground() };

    let preset_pill = row()
        .key("preset-toggle")
        .h(24.0)
        .px(8.0)
        .center_y()
        .radius(12.0)
        .fill(if s.presets_open { ink() } else { ground() })
        .border(1.0, if s.presets_open { ink() } else { line() })
        .role("button")
        .label(format!("Profile: {}", s.selected_profile_name()))
        .focusable(true)
        .cursor(Cursor::Pointer)
        .hover(ink().alpha(0.05))
        .on_press(|s: &mut App| s.toggle_presets())
        .child(words(format!("{} ▾", s.selected_profile_name()), 11.5, 600.0, if s.presets_open { Color::WHITE } else { ink() }));

    let mode_badge = row()
        .key("state")
        .h(26.0)
        .px(9.0)
        .gap(6.0)
        .center_y()
        .radius(13.0)
        .fill(bg)
        .border(1.0, fg.alpha(0.28))
        .role("button")
        .label(full_state)
        .focusable(true)
        .cursor(Cursor::Pointer)
        .hover(fg.alpha(0.08))
        .on_press(|s: &mut App| s.click_mode_badge())
        .child(el().size(7.0, 7.0).radius(3.5).fill(fg))
        .child(text(short_label).font(font(11.5, 700.0).mono()).color(fg));

    let mut left = row()
        .grow(1.0)
        .min_w(0.0)
        .gap(7.0)
        .center_y()
        .child(words(s.machine_name(), 14.0, 700.0, ink()).key("machine").truncate());
    if !s.entering {
        left = left.child(preset_pill);
    }

    row()
        .key("header")
        .w_full()
        .px(12.0)
        .py(9.0)
        .gap(8.0)
        .center_y()
        .fill(header_fill)
        .child(left)
        .child(mode_badge)
}

/// Inline preset selector (opens right under the header when `Light Work ▾` is clicked, or while saving a custom profile).
fn presets_bar(s: &App) -> El {
    let mut pills = row().key("profiles").w_full().gap(6.0).flex_wrap().center_y();
    for p in &s.profiles.list {
        let on = s.profiles.selected == p.id;
        let id = p.id.clone();
        pills = pills.child(
            row()
                .key(format!("profile-{}", p.id))
                .h(26.0)
                .px(10.0)
                .center()
                .radius(13.0)
                .fill(if on { accent() } else { ground() })
                .border(1.0, if on { accent() } else { line() })
                .role("radio")
                .label(p.name.clone())
                .checked(on)
                .focusable(true)
                .cursor(Cursor::Pointer)
                .on_press(move |s: &mut App| s.pick(&id))
                .child(words(p.name.clone(), 12.0, if on { 600.0 } else { 500.0 }, if on { Color::WHITE } else { ink() })),
        );
    }
    let custom = s.profiles.selected == CUSTOM;
    let selected_saved = s.profiles.get(&s.profiles.selected).filter(|p| !p.builtin).map(|p| p.id.clone());
    if s.naming.is_none() {
        if custom {
            pills = pills.child(
                words("+ Save", 12.0, 600.0, accent())
                    .key("save-profile")
                    .role("button")
                    .label("Save profile")
                    .focusable(true)
                    .cursor(Cursor::Pointer)
                    .on_press(|s: &mut App| s.start_naming(Naming::Save)),
            );
        } else if let Some(id) = selected_saved {
            pills = pills
                .child(
                    words("Rename", 12.0, 600.0, accent())
                        .key("rename-profile")
                        .role("button")
                        .label("Rename")
                        .focusable(true)
                        .cursor(Cursor::Pointer)
                        .on_press(move |s: &mut App| s.start_naming(Naming::Rename(id.clone()))),
                )
                .child(
                    words("Remove", 12.0, 500.0, muted())
                        .key("remove-profile")
                        .role("button")
                        .label("Remove")
                        .focusable(true)
                        .cursor(Cursor::Pointer)
                        .on_press(|s: &mut App| s.remove_selected()),
                );
        }
    }

    let mut box_ = col().key("presets-bar").w_full().px(12.0).py(8.0).gap(8.0).fill(surface()).child(pills);
    if let Some(n) = &s.naming {
        let confirm = if matches!(n, Naming::Save) { "Save" } else { "Rename" };
        let field = rune::text_input(&s.name_edit, font(13.0, 400.0))
            .key("profile-name")
            .single_line()
            .color(ink())
            .placeholder("Profile name", faint())
            .label("Profile name")
            .on_edit(|s: &mut App| &mut s.name_edit)
            .on_submit(|s: &mut App, _| s.confirm_name());
        box_ = box_.child(
            row()
                .key("naming")
                .w_full()
                .gap(6.0)
                .center_y()
                .child(row().grow(1.0).min_w(0.0).h(30.0).px(8.0).center_y().radius(7.0).fill(ground()).border(1.5, accent()).child(field.grow(1.0)))
                .child(button("name-confirm", confirm, Kind::Primary, true, |s: &mut App, _| s.confirm_name()).h(30.0).px(10.0))
                .child(button("name-cancel", "Cancel", Kind::Plain, true, |s: &mut App, _| s.naming = None).h(30.0).px(10.0)),
        );
    }
    box_
}

fn dur_pill(mins: u32, selected: bool) -> El {
    let label = model::format_duration_min(mins);
    row()
        .key(format!("dur-{mins}"))
        .h(24.0)
        .px(8.0)
        .center()
        .radius(12.0)
        .fill(if selected { red() } else { ground() })
        .border(1.0, if selected { red() } else { red().alpha(0.30) })
        .role("radio")
        .label(label.clone())
        .checked(selected)
        .focusable(true)
        .cursor(Cursor::Pointer)
        .on_press(move |s: &mut App| s.set_host_access_minutes(mins as i64))
        .child(words(label, 11.5, if selected { 700.0 } else { 500.0 }, if selected { Color::WHITE } else { ink() }))
}

/// Inline Timed Full PC Access strip:
/// - Active (paired & unsandboxed): shows live countdown + 1-click `Lock sandbox`.
/// - Configuring (unpaired switch ON, or paired panel open): strict duration pills + auto-revoke toggle + action.
fn host_access_strip(s: &App) -> Option<El> {
    if let Some(rem) = s.host_access_remaining_sec().filter(|&r| r > 0) {
        let auto_rev = s.pairing.as_ref().is_some_and(|p| p.host_access_auto_revoke);
        let msg = if auto_rev {
            format!("Unsandboxed · {} · revokes at 0:00", model::format_countdown_sec(rem))
        } else {
            format!("Unsandboxed · {} · sandbox at 0:00", model::format_countdown_sec(rem))
        };
        return Some(
            row()
                .key("host-access-banner")
                .w_full()
                .px(12.0)
                .py(7.0)
                .gap(8.0)
                .center_y()
                .fill(red_tint())
                .child(text(msg).font(font(11.5, 600.0).mono()).color(red()).key("host-countdown").grow(1.0).min_w(0.0).truncate())
                .child(
                    row()
                        .key("lock-sandbox")
                        .h(24.0)
                        .px(9.0)
                        .center()
                        .radius(12.0)
                        .fill(red())
                        .role("button")
                        .label("Lock back to sandbox now")
                        .focusable(true)
                        .cursor(Cursor::Pointer)
                        .on_press(|s: &mut App| s.end_host_access(false))
                        .child(words("Lock sandbox", 11.0, 700.0, Color::WHITE)),
                ),
        );
    }

    let configuring = (s.pairing.is_none() && s.host_access_want && !s.entering) || (s.pairing.is_some() && s.host_access_panel_open);
    if !configuring {
        return None;
    }

    let mins = s.host_access_minutes;
    let mut pills = row().key("host-presets").w_full().gap(5.0).flex_wrap().center_y();
    for &p in model::HOST_ACCESS_PRESETS_MIN {
        pills = pills.child(dur_pill(p, mins == p));
    }
    let step = |k: &str, lbl: &'static str, delta: i64, ok: bool| {
        let b = row()
            .key(k.to_string())
            .size(22.0, 22.0)
            .center()
            .radius(6.0)
            .fill(ground())
            .border(1.0, red().alpha(0.30))
            .role("button")
            .label(if delta < 0 { "Shorter" } else { "Longer" })
            .focusable(ok)
            .child(words(lbl, 13.0, 700.0, ink()));
        if ok {
            b.cursor(Cursor::Pointer).on_press(move |s: &mut App| {
                let cur = s.host_access_minutes as i64;
                s.set_host_access_minutes(cur + delta);
            })
        } else {
            b.opacity(0.35)
        }
    };
    pills = pills
        .child(el().grow(1.0))
        .child(step("host-less-dur", "−", -(model::HOST_ACCESS_STEP_MIN as i64), mins > model::HOST_ACCESS_MIN_MIN))
        .child(text(model::format_duration_min(mins)).font(font(11.5, 700.0).mono()).color(ink()).w(36.0).center())
        .child(step("host-more-dur", "+", model::HOST_ACCESS_STEP_MIN as i64, mins < model::HOST_ACCESS_MAX_MIN));

    let auto_rev = row()
        .key("host-auto-revoke")
        .gap(5.0)
        .center_y()
        .role("switch")
        .label("Revoke pairing when timer ends")
        .checked(s.host_access_auto_revoke)
        .focusable(true)
        .cursor(Cursor::Pointer)
        .on_press(|s: &mut App| s.toggle_host_access_auto_revoke())
        .child(words("At 0:00:", 11.5, 500.0, muted()))
        .child(words(if s.host_access_auto_revoke { "Revoke pairing" } else { "Back to sandbox" }, 11.5, 700.0, red()));

    let mut bottom = row().w_full().gap(8.0).center_y().child(auto_rev).child(el().grow(1.0));
    if s.pairing.is_some() {
        let lbl = format!("Enable ({})", model::format_duration_min(mins));
        bottom = bottom.child(
            button("enable-host-now", &lbl, Kind::DangerFill, s.status.is_some(), |s: &mut App, _| s.enable_host_access_paired())
                .h(26.0)
                .px(10.0),
        );
    } else {
        bottom = bottom.child(
            words("Back to sandbox", 11.5, 600.0, muted())
                .key("switch-sandbox")
                .role("button")
                .label("Switch back to sandbox")
                .focusable(true)
                .cursor(Cursor::Pointer)
                .on_press(|s: &mut App| s.host_access_want = false),
        );
    }

    Some(
        col()
            .key("host-config-box")
            .w_full()
            .px(12.0)
            .py(9.0)
            .gap(7.0)
            .fill(red_tint())
            .child(words("Sandbox Wall OFF: scripts run as your Windows user until 0:00.", 11.5, 600.0, red()).wrap().w_full())
            .child(pills)
            .child(bottom),
    )
}

/// Dual-layer live + cap bar: dark charcoal shows live machine usage, orange notch + soft zone is your cap.
/// Click or drag anywhere along the bar to set the cap directly.
fn meter_bar(key: &str, k: Knob, cap_val: u32, live_frac: Option<f32>) -> El {
    let cap_f = k.fraction(cap_val);
    let live_f = live_frac.map(|f| f.clamp(0.0, 1.0)).unwrap_or(0.0);
    let notch_w = 4.0f32;

    let mut stack = el()
        .key(format!("track-{key}"))
        .grow(1.0)
        .min_w(0.0)
        .h(24.0)
        .role("slider")
        .label(format!("{key} {cap_val}%"))
        .focusable(true)
        .cursor(Cursor::Pointer)
        .touch_drags_at_once()
        // Base gray track
        .child(el().w_full().h(7.0).radius(3.5).fill(track()).pin(Some(0.0), Some(8.5), Some(0.0), None))
        // Soft orange allowed zone up to cap
        .child(
            row()
                .w_full()
                .h(7.0)
                .pin(Some(0.0), Some(8.5), Some(0.0), None)
                .child(el().grow(cap_f).min_w(0.0).h_full().radius(3.5).fill(cap_zone()))
                .child(el().grow(1.0 - cap_f).min_w(0.0)),
        );
    // Live machine load fill in crisp dark charcoal
    if live_f > 0.005 {
        stack = stack.child(
            row()
                .w_full()
                .h(7.0)
                .pin(Some(0.0), Some(8.5), Some(0.0), None)
                .child(el().grow(live_f).min_w(0.0).h_full().radius(3.5).fill(ink()))
                .child(el().grow(1.0 - live_f).min_w(0.0)),
        );
    }
    // Crisp vertical Signal Orange cap notch
    stack
        .child(
            row()
                .w_full()
                .h_full()
                .center_y()
                .child(el().grow(cap_f).min_w(0.0))
                .child(el().size(notch_w, 15.0).radius(2.0).fill(accent()))
                .child(el().grow(1.0 - cap_f).min_w(0.0)),
        )
        .on_drag(move |s: &mut App, d: &mut Drag, _tx: &mut Tx| {
            if d.phase == Phase::Down {
                d.data = s.limits.get(k) as f32;
            }
            if d.phase == Phase::Up && d.cancelled() {
                s.set(k, d.data as i64);
                return;
            }
            let t = (d.x - notch_w / 2.0) / (d.w - notch_w).max(1.0);
            s.set(k, k.at(t) as i64);
        })
}

/// Three slim unified live+cap meters: zero duplicate top stats, zero −/+ buttons.
fn meters_block(s: &App) -> El {
    let hw = s.hardware();
    let st = s.status.as_ref();

    let cpu_live = st.and_then(|t| t.cpu_pct).map(|p| p / 100.0);
    let ram_used_frac = st.and_then(|t| t.ram_free_gb).filter(|_| hw.ram_gb > 0.0).map(|free| ((hw.ram_gb - free) / hw.ram_gb).clamp(0.0, 1.0));
    let gpu_live = st.and_then(|t| t.gpu_pct).map(|p| p / 100.0);

    let cpu_val = match st.and_then(|t| t.cpu_pct) {
        Some(live) if s.limits.cpu == 0 => format!("{}% / Off", live.round() as i64),
        Some(live) => format!("{} / {}%", live.round() as i64, s.limits.cpu),
        None if s.limits.cpu == 0 => "Off".into(),
        None if hw.cores > 0 => format!("{}% · {}c", s.limits.cpu, hw.cores_at(s.limits.cpu)),
        None => format!("{}%", s.limits.cpu),
    };
    let ram_val = if s.limits.ram == 0 {
        "Off".into()
    } else if hw.ram_gb > 0.0 {
        format!("{}G", model::gb(hw.ram_at(s.limits.ram)))
    } else {
        format!("{}%", s.limits.ram)
    };
    let gpu_temp_now = st.and_then(|t| t.gpu_temp).map(|t| format!("{}°", t.round() as i64));
    let gpu_val = if s.limits.gpu == 0 {
        match gpu_temp_now {
            Some(t) => format!("Off · {t}"),
            None => "Off".into(),
        }
    } else {
        match gpu_temp_now {
            Some(t) => format!("{}% · {t}", s.limits.gpu),
            None => format!("{}% · {}°", s.limits.gpu, s.limits.gpu_temp),
        }
    };

    let meter_row = |key: &str, name: &str, k: Knob, live: Option<f32>, val: String, val_color: Color| {
        row()
            .key(format!("meter-{key}"))
            .w_full()
            .h(28.0)
            .gap(10.0)
            .center_y()
            .child(words(name, 12.0, 700.0, ink()).w(32.0))
            .child(meter_bar(key, k, s.limits.get(k), live))
            .child(text(val).font(font(12.0, 600.0).mono()).color(val_color).key(format!("value-{key}")).w(74.0).align(Align::End).truncate())
    };

    let mut block = col()
        .key("meters")
        .w_full()
        .px(12.0)
        .py(8.0)
        .gap(2.0)
        .child(meter_row("cpu", "CPU", Knob::Cpu, cpu_live, cpu_val, if s.limits.cpu == 0 { muted() } else { ink() }))
        .child(meter_row("ram", "RAM", Knob::Ram, ram_used_frac, ram_val, if s.limits.ram == 0 { muted() } else { ink() }))
        .child(meter_row("gpu", "GPU", Knob::Gpu, gpu_live, gpu_val, if s.limits.gpu == 0 { muted() } else { ink() }));

    // When GPU sharing is enabled, show a single clickable inline temp cap (click to step 65–85°C — no stepper clutter).
    if s.limits.gpu > 0 {
        let gpu_name = hw.gpu_short().unwrap_or_else(|| "GPU".into());
        block = block.child(
            row()
                .key("temp-cap")
                .w_full()
                .h(20.0)
                .pl(42.0)
                .gap(6.0)
                .center_y()
                .role("button")
                .label(format!("GPU temperature cap {}°C", s.limits.gpu_temp))
                .focusable(true)
                .cursor(Cursor::Pointer)
                .on_press(|s: &mut App| s.cycle_gpu_temp())
                .child(words(format!("{gpu_name} · stop at"), 11.0, 400.0, muted()))
                .child(text(format!("{}°C", s.limits.gpu_temp)).font(font(11.0, 700.0).mono()).color(accent()).key("value-temp"))
                .child(words("(click to step)", 10.5, 400.0, faint())),
        );
    }
    block
}

fn age(ms: f64) -> String {
    let m = (ms / 60_000.0).max(0.0) as u64;
    if m < 1 {
        "<1m".into()
    } else if m < 60 {
        format!("{m}m")
    } else {
        format!("{}h{}m", m / 60, m % 60)
    }
}

/// Running jobs strip: shows what's actively running on this PC with inline `×` stop per job.
fn jobs_section(s: &App) -> El {
    let Some(st) = &s.status else {
        use crate::worker::Phase;
        let why = match (&s.worker_phase, &s.reach) {
            (Some(Phase::Preparing(d) | Phase::Failed(d)), _) => d.clone(),
            (Some(Phase::Running(_)), _) => "Checking the Sandbox Wall…".into(),
            (_, crate::control::Reach::NoWorker(e) | crate::control::Reach::Unreachable(e)) => e.clone(),
            _ => "Connecting to worker…".into(),
        };
        return row()
            .key("worker-notice")
            .w_full()
            .px(12.0)
            .py(8.0)
            .gap(8.0)
            .center_y()
            .child(el().size(6.0, 6.0).radius(3.0).fill(faint()))
            .child(words(why, 12.0, 400.0, muted()).wrap().grow(1.0).min_w(0.0));
    };

    if st.jobs.is_empty() {
        let (dot_c, msg) = if st.paused || !s.limits.enabled {
            (amber(), "Paused · taking no jobs".to_string())
        } else if let Some(g) = st.active_game.as_ref().filter(|_| s.limits.auto_pause_on_game) {
            (amber(), format!("Auto-paused while playing {g}"))
        } else if !st.connected {
            (faint(), "Worker offline · reconnecting…".to_string())
        } else {
            (green(), "Idle · ready for jobs".to_string())
        };
        return row()
            .key("jobs-idle")
            .w_full()
            .h(32.0)
            .px(12.0)
            .gap(8.0)
            .center_y()
            .child(el().size(6.0, 6.0).radius(3.0).fill(dot_c))
            .child(words(msg, 12.0, 400.0, muted()).truncate().grow(1.0).min_w(0.0));
    }

    let mut list = col().key("jobs-list").w_full();
    for (idx, job) in st.jobs.iter().take(3).enumerate() {
        let cmd_text = if job.cmd.is_empty() { job.id.clone() } else { job.cmd.clone() };
        let when = job.started_at.map(|t| age(s.now_ms() - t)).unwrap_or_default();
        let stop_key = if idx == 0 { "stop-job".to_string() } else { format!("stop-job-{idx}") };
        list = list.child(
            row()
                .key(format!("job-{idx}"))
                .w_full()
                .h(32.0)
                .px(12.0)
                .gap(8.0)
                .center_y()
                .child(el().size(6.0, 6.0).radius(3.0).fill(accent()))
                .child(text(cmd_text).font(font(11.5, 500.0).mono()).color(ink()).truncate().grow(1.0).min_w(0.0))
                .child(text(when).font(font(11.5, 500.0).mono()).color(muted()))
                .child(
                    row()
                        .key(stop_key)
                        .size(22.0, 22.0)
                        .center()
                        .radius(6.0)
                        .role("button")
                        .label("Stop job")
                        .focusable(true)
                        .cursor(Cursor::Pointer)
                        .hover(red().alpha(0.10))
                        .on_press(|s: &mut App| s.action("/stop-job"))
                        .child(words("×", 15.0, 600.0, muted())),
                ),
        );
    }
    if st.jobs.len() > 3 {
        list = list.child(
            row()
                .w_full()
                .px(12.0)
                .pb(6.0)
                .child(words(format!("+{} more running", st.jobs.len() - 3), 11.0, 500.0, muted())),
        );
    }
    list
}

/// One slim 36px utility row: inline `Games: auto-pause On` on left, direct `Full PC 30m` / `Lock sandbox` on right.
fn utility_row(s: &App) -> El {
    let game_on = s.limits.auto_pause_on_game;
    let games = row()
        .key("auto-pause")
        .gap(5.0)
        .center_y()
        .role("switch")
        .label("Auto-pause when gaming")
        .checked(game_on)
        .focusable(true)
        .cursor(Cursor::Pointer)
        .on_press(|s: &mut App| s.toggle_auto_pause())
        .child(words("Games: auto-pause", 12.0, 500.0, ink()))
        .child(words(if game_on { "On" } else { "Off" }, 12.0, 700.0, if game_on { green() } else { muted() }));

    let right = if s.pairing.is_none() {
        let host_on = s.host_access_want;
        row()
            .key("host-access-switch")
            .h(26.0)
            .px(10.0)
            .center()
            .radius(13.0)
            .fill(if host_on { red() } else { ground() })
            .border(1.0, if host_on { red() } else { line() })
            .role("switch")
            .label("Full PC access (unsandboxed)")
            .checked(host_on)
            .focusable(true)
            .cursor(Cursor::Pointer)
            .on_press(|s: &mut App| s.toggle_host_access_want())
            .child(words(
                if host_on {
                    format!("Full PC {}", model::format_duration_min(s.host_access_minutes))
                } else {
                    format!("Full PC {}…", model::format_duration_min(s.host_access_minutes))
                },
                11.5,
                700.0,
                if host_on { Color::WHITE } else { red() },
            ))
    } else if s.host_access_active() {
        let auto_rev = s.pairing.as_ref().is_some_and(|p| p.host_access_auto_revoke);
        words(if auto_rev { "Auto-revokes at 0:00" } else { "Sandbox at 0:00" }, 11.5, 600.0, red())
            .key("paired-host-switch")
    } else {
        let open = s.host_access_panel_open;
        row()
            .key("paired-host-switch")
            .h(26.0)
            .px(10.0)
            .center()
            .radius(13.0)
            .fill(if open { red_tint() } else { ground() })
            .border(1.0, if open { red() } else { line() })
            .role("switch")
            .label("Full PC access (unsandboxed)")
            .checked(open)
            .focusable(true)
            .cursor(Cursor::Pointer)
            .on_press(|s: &mut App| s.toggle_host_access_panel())
            .child(words(format!("Full PC {}", model::format_duration_min(s.host_access_minutes)), 11.5, 700.0, red()))
    };

    row()
        .key("utility-row")
        .w_full()
        .h(38.0)
        .px(12.0)
        .gap(8.0)
        .center_y()
        .child(games)
        .child(el().grow(1.0))
        .child(right)
}

/// Edge-to-edge 2-button bottom rail for paired state: `[ Pause / Resume ] | [ Revoke ]`.
fn paired_rail(s: &App) -> El {
    let live = s.status.is_some();
    let can_pause = live && s.limits.enabled;
    let paused = s.status.as_ref().is_some_and(|st| st.paused);

    let cell = |key: &str, lbl: &str, fg: Color, bg: Color, enabled: bool, f: Box<dyn Fn(&mut App)>| {
        let r = row()
            .key(key.to_string())
            .grow(1.0)
            .h(40.0)
            .center()
            .fill(bg)
            .role("button")
            .label(lbl.to_string())
            .focusable(enabled)
            .child(words(lbl, 13.0, 650.0, fg));
        if enabled {
            r.hover(ink().alpha(0.04)).press(ink().alpha(0.08)).cursor(Cursor::Pointer).on_press(move |s: &mut App| f(s))
        } else {
            r.opacity(0.42)
        }
    };

    let left = if paused {
        cell("resume", "Resume", Color::WHITE, accent(), live, Box::new(|s| s.action("/resume")))
    } else {
        cell("pause", "Pause", ink(), ground(), can_pause, Box::new(|s| s.action("/pause")))
    };
    let right = cell("revoke", "Revoke", red(), ground(), true, Box::new(|s| s.revoke()));

    row().key("footer").w_full().child(left).child(el().w(1.0).h(40.0).fill(line())).child(right)
}

/// Compact 6-digit pairing screen matching the Direction 10 Micro-HUD.
fn code_view(s: &App) -> El {
    let host_on = s.host_access_want;
    let ready = crate::pairing::normalize_code(&s.code_edit.text.to_string()).is_ok();
    let border = if s.code_error.is_some() || host_on { red() } else { accent() };
    let field = rune::text_input(&s.code_edit, font(28.0, 650.0).mono())
        .key("code-input")
        .single_line()
        .align(Align::Center)
        .color(ink())
        .placeholder("000 000", faint())
        .label("6-digit code")
        .on_edit(|s: &mut App| &mut s.code_edit)
        .on_input_change(|s: &mut App, _| s.clean_code())
        .on_submit(|s: &mut App, _| s.submit_code());
    let host = crate::pairing::Hub::parse(&s.hub_url).map(|h| h.host).unwrap_or_else(|_| s.hub_url.clone());

    let mut body = col()
        .key("code-card")
        .w_full()
        .px(14.0)
        .py(12.0)
        .gap(10.0)
        .child(words(if host_on { "Enter 6-digit code for full PC access" } else { "Enter 6-digit code from pool owner" }, 13.0, 600.0, if host_on { red() } else { ink() }))
        .child(row().w_full().h(54.0).px(10.0).center().radius(9.0).fill(if host_on { red_tint() } else { tint() }).border(1.5, border).child(field.w_full()));
    if let Some(e) = &s.code_error {
        body = body.child(words(e.clone(), 12.0, 500.0, red()).key("code-error").wrap().w_full());
    }

    let grant_line = if host_on {
        let dur = model::format_duration_min(s.host_access_minutes);
        let end = if s.host_access_auto_revoke { "revokes at 0:00" } else { "sandbox at 0:00" };
        format!("FULL PC (UNSANDBOXED) · {dur} timer · {end}")
    } else {
        format!("Sandboxed · {}% CPU · {}% RAM · {}", s.limits.cpu, s.limits.ram, if s.limits.gpu > 0 { format!("{}% GPU", s.limits.gpu) } else { "no GPU".into() })
    };
    body = body
        .child(words(grant_line, 12.0, 600.0, if host_on { red() } else { muted() }).key("grant-limits").wrap().w_full())
        .child(words(format!("Sent to {host} over TLS · works once (click top badge to switch mode)."), 11.0, 400.0, faint()).key("code-host").wrap().w_full());

    let allow_label = if s.redeeming {
        "Checking…".to_string()
    } else if host_on {
        format!("Allow ({})", model::format_duration_min(s.host_access_minutes))
    } else {
        "Allow".to_string()
    };

    let rail = row()
        .w_full()
        .child(
            row()
                .key("code-cancel")
                .grow(1.0)
                .h(40.0)
                .center()
                .fill(ground())
                .role("button")
                .label("Cancel")
                .focusable(!s.redeeming)
                .cursor(Cursor::Pointer)
                .hover(ink().alpha(0.04))
                .on_press(|s: &mut App| s.cancel_allow())
                .child(words("Cancel", 13.0, 600.0, ink())),
        )
        .child(el().w(1.0).h(40.0).fill(line()))
        .child({
            let ok = ready && !s.redeeming;
            let b = row()
                .key("code-submit")
                .grow(1.0)
                .h(40.0)
                .center()
                .fill(if host_on { red() } else { accent() })
                .role("button")
                .label(allow_label.clone())
                .focusable(ok)
                .child(words(allow_label, 13.0, 700.0, Color::WHITE));
            if ok {
                b.cursor(Cursor::Pointer).hover(Color::WHITE.alpha(0.10)).on_press(|s: &mut App| s.submit_code())
            } else {
                b.opacity(0.45)
            }
        });

    col().key("grant").w_full().child(body).child(rule()).child(rail)
}

fn notice_bar(msg: &str) -> El {
    row()
        .key("notice")
        .w_full()
        .px(12.0)
        .py(7.0)
        .gap(8.0)
        .center_y()
        .fill(amber_tint())
        .cursor(Cursor::Pointer)
        .on_press(|s: &mut App| s.notice = None)
        .child(el().size(6.0, 6.0).radius(3.0).fill(amber()))
        .child(words(msg, 11.5, 500.0, ink()).wrap().grow(1.0).min_w(0.0))
}

pub fn view(s: &App) -> El {
    let mut body = col().w_full().child(top_bar(s)).child(rule());

    if let Some(n) = &s.notice {
        body = body.child(notice_bar(n)).child(rule());
    }
    if (s.presets_open || s.naming.is_some()) && !s.entering {
        body = body.child(presets_bar(s)).child(rule());
    }
    if let Some(strip) = host_access_strip(s) {
        body = body.child(strip).child(rule());
    }

    if s.pairing.is_none() && s.entering {
        body = body.child(code_view(s));
    } else if s.pairing.is_none() {
        let host_on = s.host_access_want;
        let cta = if host_on {
            format!("Allow full PC access ({})", model::format_duration_min(s.host_access_minutes))
        } else {
            "Allow resource usage".into()
        };
        body = body.child(meters_block(s)).child(rule());
        if !host_on {
            body = body
                .child(
                    row()
                        .key("wall")
                        .w_full()
                        .px(12.0)
                        .py(6.0)
                        .child(words("AppContainer isolated · click Sandbox Wall above to change.", 11.5, 400.0, muted()).wrap().w_full()),
                )
                .child(rule());
        }
        body = body
            .child(utility_row(s))
            .child(rule())
            .child(
                row()
                    .w_full()
                    .padding(10.0)
                    .child(
                        button("allow", &cta, if host_on { Kind::DangerFill } else { Kind::Primary }, true, |s: &mut App, tx| {
                            s.start_allow();
                            tx.focus_when_shown("code-input", false);
                        })
                        .w_full()
                        .h(38.0),
                    ),
            );
    } else {
        body = body
            .child(meters_block(s))
            .child(rule())
            .child(jobs_section(s))
            .child(rule())
            .child(utility_row(s))
            .child(rule())
            .child(paired_rail(s));
    }

    el()
        .key("root")
        .w_full()
        .h_full()
        .fill(ground())
        .child(col().w_full().h_full().child(body).scroll(rune::ScrollSpec { stick_bottom: false }))
}
