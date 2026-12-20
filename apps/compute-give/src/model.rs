//! What the owner sets: the limits a worker obeys, the hardware they apply to, and the words for
//! each slider (`CPU 50% · 12 of 24 cores`). Pure data and math, no I/O.

use serde_json::{Value, json};

/// Slider ranges. RAM never reaches 100% so the owner's own apps keep room; the GPU temperature cap
/// stays inside what consumer cards run at all day.
pub const CPU_RANGE: (u32, u32) = (0, 100);
pub const RAM_RANGE: (u32, u32) = (0, 95);
pub const GPU_RANGE: (u32, u32) = (0, 100);
pub const TEMP_RANGE: (u32, u32) = (60, 90);
/// One press of a step button.
#[allow(dead_code)]
pub const STEP: u32 = 5;

/// Strict bounds for owner-granted unsandboxed host access (5 min .. 8 hours; never indefinite).
pub const HOST_ACCESS_MIN_MIN: u32 = 5;
pub const HOST_ACCESS_MAX_MIN: u32 = 480;
pub const HOST_ACCESS_DEFAULT_MIN: u32 = 30;
pub const HOST_ACCESS_STEP_MIN: u32 = 5;
pub const HOST_ACCESS_PRESETS_MIN: &[u32] = &[15, 30, 60, 120, 240];

pub fn clamp_host_minutes(mins: i64) -> u32 {
    mins.clamp(HOST_ACCESS_MIN_MIN as i64, HOST_ACCESS_MAX_MIN as i64) as u32
}

/// Short human label for a duration in minutes (`15m`, `30m`, `1h`, `1h 30m`).
pub fn format_duration_min(mins: u32) -> String {
    if mins < 60 {
        format!("{mins}m")
    } else if mins % 60 == 0 {
        format!("{}h", mins / 60)
    } else {
        format!("{}h {}m", mins / 60, mins % 60)
    }
}

/// Live countdown label (`29:45` or `1:14:02`).
pub fn format_countdown_sec(total_sec: u64) -> String {
    let h = total_sec / 3600;
    let m = (total_sec % 3600) / 60;
    let s = total_sec % 60;
    if h > 0 { format!("{h}:{m:02}:{s:02}") } else { format!("{m}:{s:02}") }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Knob {
    Cpu,
    Ram,
    Gpu,
    Temp,
}

impl Knob {
    pub fn range(self) -> (u32, u32) {
        match self {
            Knob::Cpu => CPU_RANGE,
            Knob::Ram => RAM_RANGE,
            Knob::Gpu => GPU_RANGE,
            Knob::Temp => TEMP_RANGE,
        }
    }

    pub fn clamp(self, v: i64) -> u32 {
        let (lo, hi) = self.range();
        v.clamp(lo as i64, hi as i64) as u32
    }

    /// The value a slider at `t` (0..=1 along its track) stands for, snapped to whole percent.
    pub fn at(self, t: f32) -> u32 {
        let (lo, hi) = self.range();
        let t = if t.is_finite() { t.clamp(0.0, 1.0) } else { 0.0 };
        self.clamp((lo as f32 + t * (hi - lo) as f32).round() as i64)
    }

    /// Where `v` sits along the track, 0..=1.
    pub fn fraction(self, v: u32) -> f32 {
        let (lo, hi) = self.range();
        (self.clamp(v as i64) - lo) as f32 / (hi - lo).max(1) as f32
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Limits {
    /// False: the worker takes no jobs at all.
    pub enabled: bool,
    pub cpu: u32,
    pub ram: u32,
    pub gpu: u32,
    pub gpu_temp: u32,
    pub auto_pause_on_game: bool,
}

impl Limits {
    pub fn get(&self, k: Knob) -> u32 {
        match k {
            Knob::Cpu => self.cpu,
            Knob::Ram => self.ram,
            Knob::Gpu => self.gpu,
            Knob::Temp => self.gpu_temp,
        }
    }

    /// Sets a knob, clamped to its range.
    pub fn set(&mut self, k: Knob, v: i64) {
        let v = k.clamp(v);
        match k {
            Knob::Cpu => self.cpu = v,
            Knob::Ram => self.ram = v,
            Knob::Gpu => self.gpu = v,
            Knob::Temp => self.gpu_temp = v,
        }
    }

    pub fn clamped(mut self) -> Limits {
        for k in [Knob::Cpu, Knob::Ram, Knob::Gpu, Knob::Temp] {
            let v = self.get(k) as i64;
            self.set(k, v);
        }
        self
    }

    /// The `POST /limits` body.
    pub fn to_json(&self, profile: &str) -> Value {
        json!({
            "enabled": self.enabled,
            "maxCpuPct": self.cpu,
            "maxRamPct": self.ram,
            "maxGpuPct": self.gpu,
            "maxGpuTempC": self.gpu_temp,
            "allowGpu": self.gpu > 0,
            "profile": profile,
            "autoPauseOnGame": self.auto_pause_on_game,
        })
    }

    /// Reads `limits` from `/status` or a saved profile; missing fields fall back to `base`.
    pub fn from_json(v: &Value, base: &Limits) -> Limits {
        let num = |k: &str, d: u32| v[k].as_f64().map(|n| n.round() as i64).map_or(d, |n| n.max(0) as u32);
        Limits {
            enabled: v["enabled"].as_bool().unwrap_or(base.enabled),
            cpu: num("maxCpuPct", base.cpu),
            ram: num("maxRamPct", base.ram),
            gpu: if v["allowGpu"].as_bool() == Some(false) { 0 } else { num("maxGpuPct", base.gpu) },
            gpu_temp: num("maxGpuTempC", base.gpu_temp),
            auto_pause_on_game: v["autoPauseOnGame"].as_bool().unwrap_or(base.auto_pause_on_game),
        }
        .clamped()
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct Hardware {
    pub cores: u32,
    pub ram_gb: f32,
    pub gpu_name: Option<String>,
    pub vram_gb: Option<f32>,
}

impl Hardware {
    pub fn from_json(v: &Value) -> Hardware {
        Hardware {
            cores: v["cores"].as_u64().unwrap_or(0) as u32,
            ram_gb: v["ramGb"].as_f64().unwrap_or(0.0) as f32,
            gpu_name: v["gpuName"].as_str().filter(|s| !s.trim().is_empty()).map(str::to_string),
            vram_gb: v["vramGb"].as_f64().map(|g| g as f32),
        }
    }

    /// This PC as std and Windows report it, for when no worker answers. The worker's own answer
    /// replaces it as soon as one arrives.
    pub fn local() -> Hardware {
        let gpu = crate::sys::gpu();
        Hardware {
            cores: std::thread::available_parallelism().map(|n| n.get() as u32).unwrap_or(0),
            ram_gb: crate::sys::total_ram_gb().unwrap_or(0.0),
            vram_gb: gpu.as_ref().and_then(|g| g.1),
            gpu_name: gpu.map(|g| g.0),
        }
    }

    /// Cores a CPU cap allows: whole cores, at least one once the cap is above zero.
    pub fn cores_at(&self, pct: u32) -> u32 {
        if pct == 0 || self.cores == 0 {
            return 0;
        }
        ((self.cores as f32 * pct as f32 / 100.0).round() as u32).clamp(1, self.cores)
    }

    pub fn ram_at(&self, pct: u32) -> f32 {
        self.ram_gb * pct as f32 / 100.0
    }

    /// Short GPU name: "NVIDIA GeForce RTX 3070" reads as "RTX 3070".
    pub fn gpu_short(&self) -> Option<String> {
        let name = self.gpu_name.as_deref()?;
        let mut s = name.trim();
        for p in ["NVIDIA ", "GeForce ", "AMD ", "Radeon ", "Intel(R) ", "Intel "] {
            s = s.strip_prefix(p).unwrap_or(s);
        }
        Some(s.to_string())
    }
}

/// `12.5` → "12.5", `64.0` → "64": the fewest digits that still say it.
pub fn gb(v: f32) -> String {
    let r = (v * 10.0).round() / 10.0;
    if (r - r.round()).abs() < 0.05 { format!("{}", r.round() as i64) } else { format!("{r:.1}") }
}

/// The detail beside each slider's percent: what the percent means on this machine.
#[cfg_attr(not(test), allow(dead_code))]
pub fn detail(k: Knob, l: &Limits, hw: &Hardware) -> String {
    match k {
        Knob::Cpu if l.cpu == 0 => "Off".into(),
        Knob::Cpu if hw.cores == 0 => "of all cores".into(),
        Knob::Cpu => format!("{} of {} cores", hw.cores_at(l.cpu), hw.cores),
        Knob::Ram if l.ram == 0 => "Off".into(),
        Knob::Ram if hw.ram_gb <= 0.0 => "of memory".into(),
        Knob::Ram => format!("{} of {} GB", gb(hw.ram_at(l.ram)), gb(hw.ram_gb)),
        Knob::Gpu if l.gpu == 0 => "Off".into(),
        Knob::Gpu => match hw.gpu_short() {
            Some(name) => format!("{name} · cap {}°C", l.gpu_temp),
            None => format!("no GPU reported · cap {}°C", l.gpu_temp),
        },
        Knob::Temp => format!("{}°C", l.gpu_temp),
    }
}

/// Timed unsandboxed host-access state as the worker reports it in `GET /status`.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct HostAccessStatus {
    pub enabled: bool,
    pub expires_at_ms: Option<f64>,
    pub auto_revoke: bool,
}

impl HostAccessStatus {
    pub fn from_json(v: &Value) -> HostAccessStatus {
        let enabled = v["enabled"].as_bool() == Some(true);
        let expires_at_ms = v["expiresAt"].as_f64().or_else(|| v["expiresAt"].as_str().and_then(parse_iso_ms));
        let auto_revoke = v["autoRevoke"].as_bool().unwrap_or(false);
        HostAccessStatus { enabled: enabled && expires_at_ms.is_some(), expires_at_ms, auto_revoke }
    }
}

/// What the worker last said about itself.
#[derive(Clone, Debug, PartialEq)]
pub struct Status {
    pub connected: bool,
    pub paused: bool,
    pub label: String,
    pub hardware: Hardware,
    pub cpu_pct: Option<f32>,
    pub ram_free_gb: Option<f32>,
    pub gpu_pct: Option<f32>,
    pub gpu_temp: Option<f32>,
    pub active_game: Option<String>,
    pub limits: Option<(Limits, String)>,
    pub jobs: Vec<Job>,
    /// The worker says every job runs behind the Sandbox Wall (AppContainer + Job Object).
    /// Only `"wall": true` counts; missing means not confirmed.
    pub wall: bool,
    /// Timed unsandboxed host access, when the worker reports it.
    pub host_access: HostAccessStatus,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Job {
    pub id: String,
    pub cmd: String,
    /// Epoch milliseconds, when the worker gave it.
    pub started_at: Option<f64>,
}

impl Status {
    pub fn from_json(v: &Value, defaults: &Limits) -> Status {
        let t = &v["telemetry"];
        let f = |x: &Value| x.as_f64().map(|n| n as f32);
        let limits = v["limits"].is_object().then(|| {
            let l = &v["limits"];
            (Limits::from_json(l, defaults), l["profile"].as_str().unwrap_or("").to_string())
        });
        let jobs = v["activeJobs"]
            .as_array()
            .into_iter()
            .flatten()
            .map(|j| Job {
                id: j["id"].as_str().map(str::to_string).unwrap_or_else(|| j["id"].to_string()),
                cmd: j["cmd"].as_str().unwrap_or("").to_string(),
                started_at: j["startedAt"].as_f64().or_else(|| j["startedAt"].as_str().and_then(parse_iso_ms)),
            })
            .collect();
        let label = v["label"].as_str().or(v["nodeId"].as_str()).unwrap_or("").to_string();
        Status {
            connected: v["connected"].as_bool().unwrap_or(false),
            paused: v["paused"].as_bool().unwrap_or(false),
            label,
            hardware: Hardware::from_json(&v["hardware"]),
            cpu_pct: f(&t["cpuPct"]),
            ram_free_gb: f(&t["ramFreeGb"]),
            gpu_pct: f(&t["gpuUtilPct"]),
            gpu_temp: f(&t["gpuTempC"]),
            active_game: t["activeGame"].as_str().filter(|g| !g.trim().is_empty()).map(str::to_string),
            limits,
            jobs,
            wall: v["wall"].as_bool() == Some(true),
            host_access: HostAccessStatus::from_json(&v["hostAccess"]),
        }
    }
}

/// `2026-12-08T23:30:00Z` (or with milliseconds) as epoch milliseconds; anything else is None.
pub fn parse_iso_ms(s: &str) -> Option<f64> {
    let b = s.as_bytes();
    if b.len() < 19 || b[4] != b'-' || b[10] != b'T' {
        return None;
    }
    let n = |r: std::ops::Range<usize>| s.get(r)?.parse::<i64>().ok();
    let (y, mo, d, h, mi, se) = (n(0..4)?, n(5..7)?, n(8..10)?, n(11..13)?, n(14..16)?, n(17..19)?);
    let ms = if b.get(19) == Some(&b'.') { format!("{:0<3}", s[20..].chars().take_while(char::is_ascii_digit).take(3).collect::<String>()).parse::<i64>().unwrap_or(0) } else { 0 };
    // Days from civil (Howard Hinnant).
    let (y2, m2) = if mo <= 2 { (y - 1, mo + 9) } else { (y, mo - 3) };
    let era = y2.div_euclid(400);
    let yoe = y2 - era * 400;
    let doy = (153 * m2 + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146_097 + doe - 719_468;
    Some(((days * 86_400 + h * 3600 + mi * 60 + se) * 1000 + ms) as f64)
}
