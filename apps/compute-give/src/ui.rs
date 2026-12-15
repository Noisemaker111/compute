//! The window's three states. Not allowed: what Compute Give does, its Sandbox Wall, the limits
//! to set first, and "Allow resource usage". Entering a code: six digits from the pool owner. Allowed: who
//! this PC is and whether it's giving, the profiles, three sliders, Pause and Revoke access.
//! White ground, white cards with a hairline, one Signal Orange (#d9480f) for what's chosen.

use rune::tok::TextStyle;
use rune::{Align, Color, Cursor, Drag, El, Phase, Shadow, Tx, col, el, oklch, row, text};

use crate::model::{self, Knob, STEP};
use crate::profiles::CUSTOM;
use crate::{App, Naming};

// Palette.
fn ground() -> Color { Color::WHITE }
fn card() -> Color { Color::WHITE }
fn line() -> Color { oklch(0.91, 0.004, 60.0) }
fn ink() -> Color { oklch(0.22, 0.01, 50.0) }
fn muted() -> Color { oklch(0.50, 0.01, 50.0) }
fn faint() -> Color { oklch(0.70, 0.008, 50.0) }
fn accent() -> Color { rune::color::hex("#d9480f").unwrap_or(Color::BLACK) }
fn tint() -> Color { rune::color::hex("#fff4ee").unwrap_or(Color::WHITE) }
fn track() -> Color { oklch(0.93, 0.004, 60.0) }
fn green() -> Color { oklch(0.58, 0.13, 150.0) }
fn amber() -> Color { oklch(0.66, 0.13, 70.0) }
fn red() -> Color { oklch(0.53, 0.17, 25.0) }

fn font(size: f32, weight: f32) -> TextStyle {
    TextStyle::new(size, weight)
}

fn words(s: impl Into<String>, size: f32, weight: f32, c: Color) -> El {
    text(s.into()).font(font(size, weight)).color(c)
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Kind {
    Primary,
    Plain,
    Danger,
}

fn button(key: &str, label: &str, kind: Kind, enabled: bool, f: impl Fn(&mut App, &mut Tx) + 'static) -> El {
    let (fill, fg, border) = match kind {
        Kind::Primary => (accent(), Color::WHITE, accent()),
        Kind::Plain => (card(), ink(), line()),
        Kind::Danger => (card(), red(), red().alpha(0.35)),
    };
    let b = row()
        .key(key.to_string())
        .h(36.0)
        .px(14.0)
        .center()
        .radius(8.0)
        .fill(fill)
        .border(1.0, border)
        .role("button")
        .label(label.to_string())
        .focusable(enabled)
        .child(words(label, 14.0, 600.0, fg));
    if enabled {
        b.hover(if kind == Kind::Primary { Color::WHITE.alpha(0.10) } else { ink().alpha(0.04) }).press(Color::BLACK.alpha(0.10)).cursor(Cursor::Pointer).on_press_tx(f)
    } else {
        b.opacity(0.45)
    }
}

/// A small text action ("Save as profile").
fn link(key: &str, label: &str, c: Color, f: impl Fn(&mut App) + 'static) -> El {
    words(label, 13.0, 600.0, c).key(key.to_string()).role("button").label(label.to_string()).focusable(true).cursor(Cursor::Pointer).on_press(f)
}

/// Where this PC stands, in a few words and a colour. "Sandbox Wall ON" only when the worker
/// itself says so (`"wall": true` in `/status`), never assumed.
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
    // The owner turning it off outranks a game pausing it.
    if st.paused || !s.limits.enabled {
        return ("Paused".into(), amber());
    }
    if let Some(game) = st.active_game.as_ref().filter(|_| s.limits.auto_pause_on_game) {
        return (format!("Auto-paused: {game}"), amber());
    }
    if !st.connected {
        return ("Allowed · worker offline".into(), faint());
    }
    if st.wall {
        ("Allowed · Sandbox Wall ON".into(), green())
    } else {
        ("Allowed · Sandbox Wall not confirmed".into(), amber())
    }
}

fn stat(key: &str, label: &str, value: String, sub: String) -> El {
    col()
        .key(key.to_string())
        .grow(1.0)
        .min_w(0.0)
        .gap(1.0)
        .child(words(label, 11.0, 600.0, muted()))
        .child(words(value, 16.0, 600.0, ink()).truncate().w_full())
        .child(words(sub, 11.0, 400.0, muted()).truncate().w_full())
}

fn header(s: &App) -> El {
    let (word, c) = state(s);
    let hw = s.hardware();
    let st = s.status.as_ref();
    let pct = |v: Option<f32>| v.map_or("—".to_string(), |v| format!("{}%", v.round() as i64));
    let cpu = stat("stat-cpu", "CPU", pct(st.and_then(|t| t.cpu_pct)), if hw.cores > 0 { format!("{} cores", hw.cores) } else { "cores unknown".into() });
    let ram = stat(
        "stat-ram",
        "RAM",
        st.and_then(|t| t.ram_free_gb).map_or("—".into(), |f| format!("{} GB free", model::gb(f))),
        if hw.ram_gb > 0.0 { format!("of {} GB", model::gb(hw.ram_gb)) } else { "size unknown".into() },
    );
    let gpu_sub = match (st.and_then(|t| t.gpu_temp), hw.gpu_short()) {
        (Some(t), Some(n)) => format!("{}°C · {n}", t.round() as i64),
        (Some(t), None) => format!("{}°C", t.round() as i64),
        (None, Some(n)) => n,
        (None, None) => "none reported".into(),
    };
    let gpu = stat("stat-gpu", "GPU", pct(st.and_then(|t| t.gpu_pct)), gpu_sub);
    let h = col().key("header").w_full().gap(10.0).child(
        col()
            .gap(4.0)
            .child(words(s.machine_name(), 20.0, 650.0, ink()).key("machine").truncate().w_full())
            .child(row().key("state").gap(7.0).center_y().child(el().size(8.0, 8.0).radius(4.0).fill(c)).child(words(word, 13.0, 500.0, if c == faint() { muted() } else { ink() }))),
    );
    // Live usage only means something once a worker reports it.
    if s.pairing.is_some() { h.child(row().w_full().gap(12.0).child(cpu).child(ram).child(gpu)) } else { h }
}

/// The Sandbox Wall, in plain words: what a job can and can't touch.
fn wall_lines() -> El {
    let line_ = |k: &str, t: &str| row().key(k.to_string()).w_full().gap(8.0).child(el().size(5.0, 5.0).mt(7.0).radius(2.5).fill(accent())).child(words(t, 13.0, 400.0, ink()).wrap().grow(1.0).min_w(0.0));
    col()
        .key("wall")
        .w_full()
        .gap(6.0)
        .child(line_("wall-box", "Jobs run inside a Windows AppContainer + Job Object: no access to your files, browser, passwords or games."))
        .child(line_("wall-game", "Pauses the moment a game opens."))
        .child(line_("wall-revoke", "Revoke access anytime, one click, here or in the tray."))
}

/// Not allowed yet: what this is, and the one button that starts it.
fn allow_card() -> El {
    col()
        .key("allow-card")
        .w_full()
        .padding(18.0)
        .gap(14.0)
        .radius(12.0)
        .fill(card())
        .border(1.0, line())
        .child(
            col()
                .w_full()
                .gap(4.0)
                .child(words("Lend this PC's spare power to the compute pool", 15.0, 650.0, ink()).wrap().w_full())
                .child(words("Only within the limits below, only while you allow it.", 13.0, 400.0, muted()).wrap().w_full()),
        )
        .child(wall_lines())
        .child(
            button("allow", "Allow resource usage", Kind::Primary, true, |s: &mut App, tx| {
                s.start_allow();
                tx.focus_when_shown("code-input", false);
            })
            .w_full()
            .h(42.0),
        )
}

/// What allowing gives, from the limits as they stand.
fn grant_summary(s: &App) -> String {
    let l = &s.limits;
    if !l.enabled {
        return "Your profile gives nothing yet: jobs won't start until you raise CPU or GPU.".into();
    }
    let gpu = if l.gpu > 0 { format!("{}% GPU", l.gpu) } else { "no GPU".into() };
    let game = if l.auto_pause_on_game { " · pauses for games" } else { "" };
    format!("Up to {}% CPU · {}% RAM · {gpu}{game}", l.cpu, l.ram)
}

/// The 6-digit code from the pool owner.
fn code_card(s: &App) -> El {
    let ready = crate::pairing::normalize_code(&s.code_edit.text.to_string()).is_ok();
    let border = if s.code_error.is_some() { red() } else { accent() };
    let field = rune::text_input(&s.code_edit, font(30.0, 600.0).mono())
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
    let mut c = col()
        .key("code-card")
        .w_full()
        .padding(18.0)
        .gap(12.0)
        .radius(12.0)
        .fill(card())
        .border(1.0, line())
        .child(
            col()
                .w_full()
                .gap(4.0)
                .child(words("Allow resource usage", 16.0, 650.0, ink()))
                .child(words("Enter the 2-minute 6-digit code from the pool owner.", 13.0, 400.0, muted()).wrap().w_full()),
        )
        .child(row().w_full().h(60.0).px(12.0).center().radius(10.0).fill(tint()).border(1.5, border).child(field.w_full()));
    if let Some(e) = &s.code_error {
        c = c.child(words(e.clone(), 13.0, 500.0, red()).key("code-error").wrap().w_full());
    }
    let allow_label = if s.redeeming { "Checking…" } else { "Allow" };
    c.child(words(format!("Sent to {host} over TLS. Each code works once."), 12.0, 400.0, muted()).key("code-host").wrap().w_full())
        .child(
            row()
                .w_full()
                .gap(10.0)
                .child(button("code-cancel", "Cancel", Kind::Plain, !s.redeeming, |s: &mut App, _| s.cancel_allow()).grow(1.0))
                .child(button("code-submit", allow_label, Kind::Primary, ready && !s.redeeming, |s: &mut App, _| s.submit_code()).grow(1.0)),
        )
}

/// Under the code: exactly what Allow grants, and the wall around it.
fn grant_card(s: &App) -> El {
    col()
        .key("grant")
        .w_full()
        .padding(18.0)
        .gap(10.0)
        .radius(12.0)
        .fill(card())
        .border(1.0, line())
        .child(words("What you're allowing", 13.0, 600.0, muted()))
        .child(words(grant_summary(s), 14.0, 600.0, ink()).key("grant-limits").wrap().w_full())
        .child(wall_lines())
}

fn pill(s: &App, id: &str, name: &str) -> El {
    let on = s.profiles.selected == id;
    let id_owned = id.to_string();
    let p = row()
        .key(format!("profile-{id}"))
        .h(32.0)
        .px(13.0)
        .center()
        .radius(16.0)
        .fill(if on { accent() } else { card() })
        .border(1.0, if on { accent() } else { line() })
        .role("radio")
        .label(name.to_string())
        .checked(on)
        .focusable(true)
        .child(words(name, 13.0, if on { 600.0 } else { 500.0 }, if on { Color::WHITE } else { ink() }));
    if id == CUSTOM {
        // Custom isn't a profile you pick: it's where moved sliders land.
        return p;
    }
    p.hover(if on { Color::WHITE.alpha(0.08) } else { accent().alpha(0.05) }).cursor(Cursor::Pointer).on_press(move |s: &mut App| s.pick(&id_owned))
}

fn profiles(s: &App) -> El {
    let mut pills = row().key("profiles").w_full().gap(8.0).flex_wrap();
    for p in &s.profiles.list {
        pills = pills.child(pill(s, &p.id, &p.name));
    }
    let custom = s.profiles.selected == CUSTOM;
    if custom {
        pills = pills.child(pill(s, CUSTOM, "Custom"));
    }
    let selected_saved = s.profiles.get(&s.profiles.selected).filter(|p| !p.builtin).map(|p| p.id.clone());
    let mut head = row().w_full().center_y().gap(14.0).child(words("Profile", 13.0, 600.0, muted())).child(el().grow(1.0));
    if s.naming.is_none() {
        if custom {
            head = head.child(link("save-profile", "Save profile", accent(), |s: &mut App| s.start_naming(Naming::Save)));
        } else if let Some(id) = selected_saved {
            head = head
                .child(link("rename-profile", "Rename", accent(), move |s: &mut App| s.start_naming(Naming::Rename(id.clone()))))
                .child(link("remove-profile", "Remove", muted(), |s: &mut App| s.remove_selected()));
        }
    }
    let mut section = col().w_full().gap(10.0).child(head.h(20.0)).child(pills);
    if let Some(n) = &s.naming {
        let confirm = if matches!(n, Naming::Save) { "Save" } else { "Rename" };
        let field = rune::text_input(&s.name_edit, font(14.0, 400.0))
            .key("profile-name")
            .single_line()
            .color(ink())
            .placeholder("Profile name", faint())
            .label("Profile name")
            .on_edit(|s: &mut App| &mut s.name_edit)
            .on_submit(|s: &mut App, _| s.confirm_name());
        section = section.child(
            row()
                .key("naming")
                .w_full()
                .gap(8.0)
                .center_y()
                .child(row().grow(1.0).min_w(0.0).h(36.0).px(10.0).center_y().radius(8.0).fill(card()).border(1.5, accent()).child(field.grow(1.0)))
                .child(button("name-confirm", confirm, Kind::Primary, true, |s: &mut App, _| s.confirm_name()))
                .child(button("name-cancel", "Cancel", Kind::Plain, true, |s: &mut App, _| s.naming = None)),
        );
    }
    section
}

const THUMB: f32 = 18.0;

fn step_button(key: String, label: &'static str, k: Knob, delta: i64, enabled: bool) -> El {
    let b = row()
        .key(key)
        .size(28.0, 28.0)
        .center()
        .radius(7.0)
        .fill(card())
        .border(1.0, line())
        .role("button")
        .label(if delta < 0 { "Less" } else { "More" })
        .focusable(enabled)
        .child(words(label, 15.0, 600.0, ink()));
    if enabled {
        b.hover(ink().alpha(0.05)).press(ink().alpha(0.10)).cursor(Cursor::Pointer).on_press(move |s: &mut App| {
            let v = s.limits.get(k) as i64;
            s.set(k, v + delta);
        })
    } else {
        b.opacity(0.35)
    }
}

/// A track with a round thumb: press anywhere to jump there, drag to slide. Escape puts it back.
fn track_el(key: &str, k: Knob, v: u32) -> El {
    let f = k.fraction(v);
    let bar = |c: Color| el().w_full().h(6.0).radius(3.0).fill(c);
    let thumb = el()
        .size(THUMB, THUMB)
        .radius(THUMB / 2.0)
        .fill(Color::WHITE)
        .border(2.0, accent())
        .box_shadow(Shadow { y: 1.0, blur: 3.0, color: Color::BLACK.alpha(0.18), ..Shadow::default() });
    // The thumb travels the track less its own width; the fill runs from the start to under it.
    el().key(format!("track-{key}"))
        .grow(1.0)
        .min_w(0.0)
        .h(28.0)
        .role("slider")
        .label(format!("{key} {v}%"))
        .focusable(true)
        .cursor(Cursor::Pointer)
        .touch_drags_at_once()
        .child(bar(track()).pin(Some(0.0), Some(11.0), Some(0.0), None))
        .child(
            row()
                .w_full()
                .h_full()
                .center_y()
                .child(row().grow(f).min_w(0.0).center_y().child(bar(accent())))
                .child(thumb)
                .child(el().grow(1.0 - f).min_w(0.0)),
        )
        .on_drag(move |s: &mut App, d: &mut Drag, _tx: &mut Tx| {
            if d.phase == Phase::Down {
                d.data = s.limits.get(k) as f32;
            }
            if d.phase == Phase::Up && d.cancelled() {
                s.set(k, d.data as i64);
                return;
            }
            let t = (d.x - THUMB / 2.0) / (d.w - THUMB).max(1.0);
            s.set(k, k.at(t) as i64);
        })
}

fn slider(s: &App, key: &str, name: &str, k: Knob) -> El {
    let v = s.limits.get(k);
    let (lo, hi) = k.range();
    let detail = model::detail(k, &s.limits, s.hardware());
    col()
        .key(format!("slider-{key}"))
        .w_full()
        .gap(4.0)
        .child(
            row()
                .w_full()
                .gap(8.0)
                .items_end()
                .child(words(name, 14.0, 600.0, ink()))
                .child(words(format!("{v}%"), 14.0, 600.0, if v == 0 { muted() } else { accent() }).key(format!("value-{key}")))
                .child(el().grow(1.0))
                .child(words(detail, 13.0, 400.0, muted()).key(format!("detail-{key}")).truncate().max_w(230.0)),
        )
        .child(
            row()
                .w_full()
                .gap(10.0)
                .center_y()
                .child(step_button(format!("less-{key}"), "−", k, -(STEP as i64), v > lo))
                .child(track_el(key, k, v))
                .child(step_button(format!("more-{key}"), "+", k, STEP as i64, v < hi)),
        )
}

fn temp_cap(s: &App) -> El {
    let t = s.limits.gpu_temp;
    let (lo, hi) = Knob::Temp.range();
    row()
        .key("temp-cap")
        .w_full()
        .gap(10.0)
        .center_y()
        .pl(38.0)
        .child(words("GPU temperature cap", 13.0, 500.0, muted()))
        .child(el().grow(1.0))
        .child(step_button("less-temp".into(), "−", Knob::Temp, -(STEP as i64), t > lo))
        .child(words(format!("{t}°C"), 14.0, 600.0, ink()).key("value-temp").w(44.0).center())
        .child(step_button("more-temp".into(), "+", Knob::Temp, STEP as i64, t < hi))
}

fn switch(on: bool) -> El {
    let knob = el().size(16.0, 16.0).radius(8.0).fill(Color::WHITE).box_shadow(Shadow { y: 1.0, blur: 2.0, color: Color::BLACK.alpha(0.2), ..Shadow::default() });
    let mut t = row().size(36.0, 20.0).radius(10.0).px(2.0).center_y().fill(if on { accent() } else { track() });
    if on {
        t = t.child(el().grow(1.0));
    }
    t.child(knob)
}

fn auto_pause(s: &App) -> El {
    let on = s.limits.auto_pause_on_game;
    row()
        .key("auto-pause")
        .w_full()
        .gap(12.0)
        .center_y()
        .role("switch")
        .label("Auto-pause when gaming")
        .checked(on)
        .focusable(true)
        .cursor(Cursor::Pointer)
        .on_press(|s: &mut App| s.toggle_auto_pause())
        .child(col().grow(1.0).min_w(0.0).gap(1.0).child(words("Auto-pause when gaming", 14.0, 600.0, ink())).child(words("Stops jobs while a game is running", 12.0, 400.0, muted())))
        .child(switch(on))
}

fn rule() -> El {
    el().w_full().h(1.0).fill(line())
}

fn settings(s: &App) -> El {
    let mut c = col()
        .key("settings")
        .w_full()
        .padding(18.0)
        .gap(14.0)
        .radius(12.0)
        .fill(card())
        .border(1.0, line())
        .child(profiles(s))
        .child(rule())
        .child(slider(s, "cpu", "CPU", Knob::Cpu))
        .child(slider(s, "ram", "RAM", Knob::Ram))
        .child(slider(s, "gpu", "GPU", Knob::Gpu));
    if s.limits.gpu > 0 {
        c = c.child(temp_cap(s));
    }
    c.child(rule()).child(auto_pause(s))
}

fn age(ms: f64) -> String {
    let m = (ms / 60_000.0).max(0.0) as u64;
    if m < 1 {
        "just started".into()
    } else if m < 60 {
        format!("{m} min")
    } else {
        format!("{} h {} min", m / 60, m % 60)
    }
}

fn notice(words_: &str, c: Color) -> El {
    row()
        .key("notice")
        .w_full()
        .gap(10.0)
        .px(14.0)
        .py(10.0)
        .radius(8.0)
        .fill(card())
        .border(1.0, line())
        .child(el().size(8.0, 8.0).mt(5.0).radius(4.0).fill(c))
        .child(words(words_, 13.0, 400.0, ink()).wrap().grow(1.0).min_w(0.0))
}

fn footer(s: &App) -> El {
    let live = s.status.is_some();
    // A profile that gives nothing has nothing to pause.
    let can_pause = live && s.limits.enabled;
    let paused = s.status.as_ref().is_some_and(|st| st.paused);
    let mut f = col().key("footer").w_full().gap(10.0);
    if let Some(job) = s.status.as_ref().and_then(|st| st.jobs.first()) {
        let more = s.status.as_ref().map_or(0, |st| st.jobs.len().saturating_sub(1));
        let when = job.started_at.map(|t| age(s.now_ms() - t)).unwrap_or_default();
        let title = if more > 0 { format!("Running · {when} · +{more} more") } else { format!("Running · {when}") };
        f = f.child(
            row()
                .key("job")
                .w_full()
                .gap(10.0)
                .padding(10.0)
                .pl(14.0)
                .center_y()
                .radius(10.0)
                .fill(card())
                .border(1.0, line())
                .child(
                    col()
                        .grow(1.0)
                        .min_w(0.0)
                        .gap(2.0)
                        .child(words(title, 12.0, 500.0, muted()))
                        .child(text(if job.cmd.is_empty() { job.id.clone() } else { job.cmd.clone() }).font(font(13.0, 400.0).mono()).color(ink()).truncate().w_full()),
                )
                .child(button("stop-job", "Stop job", Kind::Danger, true, |s: &mut App, _| s.action("/stop-job"))),
        );
    }
    let pause = if paused {
        button("resume", "Resume", Kind::Primary, live, |s: &mut App, _| s.action("/resume"))
    } else {
        button("pause", "Pause", Kind::Plain, can_pause, |s: &mut App, _| s.action("/pause"))
    };
    // Revoke is the safe direction (everything stops), so it takes one click.
    let revoke = button("revoke", "Revoke access", Kind::Danger, true, |s: &mut App, _| s.revoke());
    f.child(row().w_full().gap(10.0).child(pause.grow(1.0)).child(revoke.grow(1.0)))
}

pub fn view(s: &App) -> El {
    let mut body = col().w_full().px(20.0).pt(16.0).pb(18.0).gap(12.0).child(header(s));
    if let Some(n) = &s.notice {
        body = body.child(notice(n, amber()).on_press(|s: &mut App| s.notice = None));
    }
    if s.pairing.is_none() {
        body = if s.entering { body.child(code_card(s)).child(grant_card(s)) } else { body.child(allow_card()).child(words("Set your limits first", 13.0, 600.0, muted()).key("limits-caption").pl(2.0)).child(settings(s)) };
    } else {
        if s.status.is_none() {
            use crate::worker::Phase;
            let why = match (&s.worker_phase, &s.reach) {
                (Some(Phase::Preparing(d) | Phase::Failed(d)), _) => d.clone(),
                (Some(Phase::Running(_)), _) => "Checking the Sandbox Wall.".into(),
                (_, crate::control::Reach::NoWorker(e) | crate::control::Reach::Unreachable(e)) => e.clone(),
                _ => "Looking for the worker…".into(),
            };
            let tail = if s.demo { "" } else { " Changes here are kept and sent when it starts." };
            body = body.child(notice(&format!("{why}{tail}"), faint()).key("worker-notice"));
        }
        body = body.child(settings(s)).child(footer(s));
    }
    el().key("root").w_full().h_full().fill(ground()).child(col().w_full().h_full().child(body).scroll(rune::ScrollSpec { stick_bottom: false }))
}
