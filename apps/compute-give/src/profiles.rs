//! Profiles: three built in (Away / Max, Light Work, Gaming / Off) and any the owner saves from
//! the sliders. Kept in `profiles.json` beside the worker's `config.json`; created with the
//! built-ins the first time.

use std::path::{Path, PathBuf};

use serde_json::{Value, json};

use crate::model::Limits;

pub const CUSTOM: &str = "custom";

#[derive(Clone, Debug, PartialEq)]
pub struct Profile {
    pub id: String,
    pub name: String,
    pub builtin: bool,
    pub limits: Limits,
}

pub fn builtins() -> Vec<Profile> {
    let p = |id: &str, name: &str, enabled, cpu, ram, gpu, temp| Profile {
        id: id.into(),
        name: name.into(),
        builtin: true,
        limits: Limits { enabled, cpu, ram, gpu, gpu_temp: temp, auto_pause_on_game: true },
    };
    vec![
        p("away", "Away / Max", true, 90, 80, 100, 80),
        p("work", "Light Work", true, 40, 40, 0, 75),
        p("gaming", "Gaming / Off", false, 0, 25, 0, 75),
    ]
}

/// The limits a fresh install starts on: Light Work.
pub fn default_limits() -> Limits {
    builtins()[1].limits.clone()
}

#[derive(Clone, Debug, PartialEq)]
pub struct Profiles {
    pub list: Vec<Profile>,
    /// The profile last chosen, or [`CUSTOM`] when the sliders were moved off every profile.
    pub selected: String,
    /// Where they're kept; None keeps them in memory only (fixtures, tests).
    pub path: Option<PathBuf>,
}

impl Profiles {
    pub fn in_memory() -> Profiles {
        Profiles { list: builtins(), selected: "work".into(), path: None }
    }

    /// Reads `path`, creating it with the built-ins when it's missing. A file that doesn't parse
    /// is left alone (renamed aside is the owner's call, not ours) and the built-ins are used.
    pub fn load_or_create(path: &Path) -> Profiles {
        let mut p = match std::fs::read_to_string(path) {
            Ok(text) => Profiles::parse(&text).unwrap_or_else(Profiles::in_memory),
            Err(_) => {
                let fresh = Profiles::in_memory();
                let _ = write_atomic(path, &fresh.to_json_string());
                fresh
            }
        };
        p.path = Some(path.to_path_buf());
        p
    }

    pub fn parse(text: &str) -> Option<Profiles> {
        let v: Value = serde_json::from_str(text).ok()?;
        // Built-ins always come from the code, so a fix to their numbers reaches every install.
        let mut list = builtins();
        let base = default_limits();
        for p in v["profiles"].as_array()? {
            let (Some(id), Some(name)) = (p["id"].as_str(), p["name"].as_str()) else { continue };
            if list.iter().any(|b| b.id == id) || id == CUSTOM || name.trim().is_empty() {
                continue;
            }
            list.push(Profile { id: id.into(), name: name.trim().into(), builtin: false, limits: Limits::from_json(p, &base) });
        }
        let selected = v["selected"].as_str().unwrap_or("work").to_string();
        Some(Profiles { list, selected, path: None })
    }

    pub fn to_json_string(&self) -> String {
        let profiles: Vec<Value> = self
            .list
            .iter()
            .map(|p| {
                let mut v = p.limits.to_json(&p.id);
                v["id"] = json!(p.id);
                v["name"] = json!(p.name);
                v["builtin"] = json!(p.builtin);
                v.as_object_mut().map(|o| o.remove("profile"));
                v
            })
            .collect();
        serde_json::to_string_pretty(&json!({ "selected": self.selected, "profiles": profiles })).unwrap_or_default()
    }

    pub fn get(&self, id: &str) -> Option<&Profile> {
        self.list.iter().find(|p| p.id == id)
    }

    /// The profile whose numbers are exactly these, preferring the one already selected.
    pub fn matching(&self, l: &Limits) -> Option<&Profile> {
        self.get(&self.selected).filter(|p| &p.limits == l).or_else(|| self.list.iter().find(|p| &p.limits == l))
    }

    /// Saves `limits` as a custom profile named `name`: a custom one of the same name (any case)
    /// is overwritten, otherwise a new one is added. Returns its id, or an error to show.
    pub fn save_custom(&mut self, name: &str, limits: &Limits) -> Result<String, String> {
        let name = name.trim();
        if name.is_empty() {
            return Err("Give the profile a name.".into());
        }
        if name.chars().count() > 24 {
            return Err("Keep the name under 24 characters.".into());
        }
        if self.list.iter().any(|p| p.builtin && p.name.eq_ignore_ascii_case(name)) {
            return Err(format!("\"{name}\" is a built-in profile; pick another name."));
        }
        let id = if let Some(p) = self.list.iter_mut().find(|p| !p.builtin && p.name.eq_ignore_ascii_case(name)) {
            p.name = name.into();
            p.limits = limits.clone();
            p.id.clone()
        } else {
            let id = self.fresh_id(name);
            self.list.push(Profile { id: id.clone(), name: name.into(), builtin: false, limits: limits.clone() });
            id
        };
        self.selected = id.clone();
        Ok(id)
    }

    pub fn rename(&mut self, id: &str, name: &str) -> Result<(), String> {
        let name = name.trim();
        if name.is_empty() {
            return Err("Give the profile a name.".into());
        }
        if self.list.iter().any(|p| p.id != id && p.name.eq_ignore_ascii_case(name)) {
            return Err(format!("A profile is already called \"{name}\"."));
        }
        match self.list.iter_mut().find(|p| p.id == id && !p.builtin) {
            Some(p) => {
                p.name = name.into();
                Ok(())
            }
            None => Err("Built-in profiles keep their names.".into()),
        }
    }

    pub fn remove(&mut self, id: &str) {
        self.list.retain(|p| p.builtin || p.id != id);
        if self.selected == id {
            self.selected = CUSTOM.into();
        }
    }

    fn fresh_id(&self, name: &str) -> String {
        let slug: String = name.to_lowercase().chars().map(|c| if c.is_ascii_alphanumeric() { c } else { '-' }).collect();
        let slug = slug.split('-').filter(|s| !s.is_empty()).collect::<Vec<_>>().join("-");
        let base = format!("custom-{}", if slug.is_empty() { "profile".into() } else { slug });
        let mut id = base.clone();
        let mut n = 2;
        while self.get(&id).is_some() {
            id = format!("{base}-{n}");
            n += 1;
        }
        id
    }
}

/// Writes `text` to a sibling temp file, then renames it over `path`, so a crash never leaves
/// half a file. Creates the folder first.
pub fn write_atomic(path: &Path, text: &str) -> std::io::Result<()> {
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)?;
    }
    let tmp = path.with_extension("json.tmp");
    std::fs::write(&tmp, text)?;
    std::fs::rename(&tmp, path)
}
