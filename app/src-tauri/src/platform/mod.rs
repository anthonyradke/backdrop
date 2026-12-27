//! Per-OS desktop integration. Every backend exposes the same functions:
//!
//! - `attach`: put a player window behind the desktop icons, covering one display or a span of them
//! - `alive`: whether a player window still exists (Explorer can destroy it without Tauri knowing)
//! - `keep_attached`: cheap check, run every second, that repairs the attachment if the OS undid it
//! - `set_image`: set a still image as the OS wallpaper for one display (no window at all)
//! - `set_span_image`: set a still image as the OS wallpaper, stretched across all the displays
//! - `covered`: which displays' players can't currently be seen (fullscreen or maximized apps)
//! - `focused`: displays where another app's window is in front
//! - `desktop_pressed`: whether the left button is down with the desktop itself under the cursor
//! - `after_close`: repaint the desktop after a player window closes
//! - `steam_dir`: where Steam is installed
//! - `local_minutes`: wall-clock minutes including the local calendar date, for the schedule
//! - `running_exes`: the file names of running programs, for the app rules
//! - `on_battery`, `low_power`, `locked`, `cleanup`

#[cfg(windows)]
mod windows;
#[cfg(windows)]
pub use self::windows::*;

#[cfg(not(windows))]
mod other;
#[cfg(not(windows))]
pub use other::*;

/// Consecutive Gregorian day numbers, so yesterday is always today minus one, even across DST.
#[cfg(any(windows, test))]
fn calendar_day(year: u16, month: u16, day: u16) -> i64 {
    const BEFORE_MONTH: [i64; 12] = [0, 31, 59, 90, 120, 151, 181, 212, 243, 273, 304, 334];
    let y = i64::from(year) - 1;
    let leap = year.is_multiple_of(4) && (!year.is_multiple_of(100) || year.is_multiple_of(400));
    365 * y + y / 4 - y / 100 + y / 400 + BEFORE_MONTH[usize::from(month - 1)]
        + i64::from(month > 2 && leap) + i64::from(day)
}

#[test]
fn calendar_days_are_consecutive() {
    assert_eq!(calendar_day(2027, 1, 1), calendar_day(2026, 12, 31) + 1);
    assert_eq!(calendar_day(2026, 3, 1), calendar_day(2026, 2, 28) + 1);
    assert_eq!(calendar_day(2028, 3, 1), calendar_day(2028, 2, 29) + 1);
    assert_eq!(calendar_day(2000, 3, 1), calendar_day(2000, 2, 28) + 2);
    assert_eq!(calendar_day(2100, 3, 1), calendar_day(2100, 2, 28) + 1);
}
