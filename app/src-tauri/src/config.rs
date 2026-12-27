use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::path::Path;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Fit {
    #[default]
    Cover,
    Contain,
    Stretch,
    /// Original size, centered.
    Center,
    /// Scaled so the height matches the screen; the sides are cropped or left black.
    Height,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Order {
    Sequential,
    #[default]
    Shuffle,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Rotation {
    /// Minutes between changes; 0 = never.
    pub minutes: u32,
    pub order: Order,
    /// Each display gets its own wallpaper instead of all showing the same one.
    pub per_display: bool,
    /// Item ids to rotate through, in order. Empty = every wallpaper on this computer.
    pub pool: Vec<String>,
    /// Pick a random wallpaper when Backdrop starts.
    pub on_start: bool,
    /// Pick a random wallpaper after the computer wakes from sleep (opening the lid).
    pub on_wake: bool,
    /// Display key -> its own list to rotate through, with "different on each display". A display
    /// without one (or with an empty one) uses `pool`.
    pub display_pools: BTreeMap<String, Vec<String>>,
}

impl Default for Rotation {
    fn default() -> Self {
        Self { minutes: 0, order: Order::Shuffle, per_display: false, pool: vec![], on_start: false, on_wake: false, display_pools: BTreeMap::new() }
    }
}

/// What happens to the wallpapers while a program runs.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum AppAction {
    Pause,
    Mute,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct AppRule {
    /// The program's file name, lowercase (`obs64.exe`).
    pub exe: String,
    pub action: AppAction,
}

/// A time of day when the wallpaper changes to a chosen one.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Slot {
    /// Minutes after midnight, local time.
    pub at: u16,
    pub item: String,
    /// One display's key, or none for all of them.
    #[serde(default)]
    pub display: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Config {
    /// Display key -> item id.
    pub assignments: BTreeMap<String, String>,
    /// Item id stretched across all the displays as one picture. Takes over from `assignments`,
    /// which come back when it's turned off.
    pub span: Option<String>,
    pub fit: Fit,
    pub muted: bool,
    /// 0.0 - 1.0
    pub volume: f64,
    /// Video playback rate, 0.25 - 2.0.
    pub speed: f64,
    /// Render limit for WebGL scenes. Animation speed follows elapsed time independently.
    pub scene_fps: u8,
    /// Darken the strip under the taskbar so it stays readable.
    pub shade_bar: bool,
    /// Also set a frame of each moving wallpaper as the system wallpaper, so the desktop matches
    /// before the player starts.
    pub still_frame: bool,
    pub pause_covered: bool,
    /// Pause a display's wallpaper while another app's window is in front on it.
    pub pause_focused: bool,
    pub pause_battery: bool,
    /// Pause with battery saver on.
    pub pause_low_power: bool,
    /// Pause while the screen is locked.
    pub pause_locked: bool,
    /// Programs that pause or mute the wallpapers while they run.
    pub app_rules: Vec<AppRule>,
    /// UI language code (`en`, `es`, `de`, `zh-Hans`); empty = follow the system.
    pub language: String,
    /// Import new versions of workshop wallpapers when Steam downloads an update.
    pub workshop_updates: bool,
    pub rotation: Rotation,
    /// Times of day the wallpaper changes, in no particular order.
    pub schedule: Vec<Slot>,
}

impl Default for Config {
    fn default() -> Self {
        Self {
            assignments: BTreeMap::new(),
            span: None,
            fit: Fit::Cover,
            muted: true,
            volume: 0.5,
            speed: 1.0,
            scene_fps: 30,
            shade_bar: false,
            still_frame: true,
            pause_covered: true,
            pause_focused: false,
            pause_battery: true,
            pause_low_power: true,
            pause_locked: true,
            app_rules: vec![],
            language: String::new(),
            workshop_updates: true,
            rotation: Rotation::default(),
            schedule: vec![],
        }
    }
}

pub fn load(path: &Path) -> Config {
    let mut c: Config = crate::common::load_json(path);
    c.scene_fps = scene_fps(c.scene_fps);
    c
}

pub fn scene_fps(fps: u8) -> u8 {
    match fps {
        15 | 20 | 24 | 30 | 60 => fps,
        _ => 30,
    }
}

pub fn save(path: &Path, cfg: &Config) {
    let json = serde_json::to_vec_pretty(cfg).expect("config serializes");
    if let Err(e) = crate::common::write_atomic(path, &json) {
        crate::log(format!("could not save {}: {e}", path.display()));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn partial_config_fills_defaults() {
        // Old configs still have a "server" field; it's ignored.
        let c: Config = serde_json::from_str(r#"{"server":"https://a"}"#).unwrap();
        assert!(c.muted && c.pause_covered && c.still_frame);
        assert_eq!((c.speed, c.rotation.minutes, c.rotation.order), (1.0, 0, Order::Shuffle));
        let c: Config = serde_json::from_str(r#"{"fit":"height","rotation":{"minutes":30}}"#).unwrap();
        assert_eq!((c.fit, c.rotation.minutes, c.rotation.on_wake), (Fit::Height, 30, false));
        assert_eq!(c.span, None);
        assert_eq!(c.scene_fps, 30);
        let c: Config = serde_json::from_str(r#"{"sceneFps":15}"#).unwrap();
        assert_eq!(scene_fps(c.scene_fps), 15);
        assert_eq!(scene_fps(0), 30);
        assert_eq!(scene_fps(u8::MAX), 30);
        assert_eq!(serde_json::to_value(c).unwrap()["sceneFps"], 15);
    }
}
