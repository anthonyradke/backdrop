//! Changing wallpapers on a timer, at startup, after waking from sleep, or from the tray's
//! "Next wallpaper". Picks come from the rotation list (or the whole library when it's empty), or,
//! with a different wallpaper on each display, from that display's own list when it has one.
//! The schedule (times of day with a chosen wallpaper) is checked by the same loop.

use crate::common::Item;
use crate::config::{Order, Rotation, Slot};
use crate::engine::{read_displays, Display, SPAN_KEY};
use crate::{common, log, Core};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::hash::{BuildHasher, Hasher};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Manager};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Why {
    Timer,
    Start,
    Wake,
    Manual,
}

/// Choose the wallpaper before the engine opens any players. Startup, wake and
/// the interval can coincide with a scheduled occurrence, which takes precedence.
#[derive(Default)]
pub struct Automatic {
    checked: Option<Instant>,
    schedule: Schedule,
}

impl Automatic {
    pub fn tick(&mut self, core: &Core, displays: &[Display], woke: bool) {
        if !woke && self.checked.is_some_and(|last| last.elapsed() < Duration::from_secs(20)) {
            return;
        }
        let first = self.checked.replace(Instant::now()).is_none();
        let scheduled = self.schedule.check(core, displays);
        let elapsed = core.rotated_at.lock().unwrap().elapsed();
        let why = automatic_reason(&core.config.lock().unwrap().rotation, elapsed, scheduled, first, woke);
        if let Some(why) = why {
            if let Err(e) = advance_on(core, why, || keys_for(displays)) {
                log(format!("rotation ({why:?}): {e}"));
            }
        }
    }
}

fn automatic_reason(r: &Rotation, elapsed: Duration, scheduled: bool, first: bool, woke: bool) -> Option<Why> {
    if scheduled {
        None
    } else if first {
        r.on_start.then_some(Why::Start)
    } else if woke && r.on_wake {
        Some(Why::Wake)
    } else {
        (r.minutes > 0 && elapsed >= Duration::from_secs(u64::from(r.minutes) * 60)).then_some(Why::Timer)
    }
}

fn keys_for(displays: &[Display]) -> Vec<String> {
    displays.iter().map(|d| d.key.clone()).collect()
}

fn display_keys(core: &Core) -> Vec<String> {
    let keys: Vec<_> = core.displays.lock().unwrap().iter().map(|d| d.display.key.clone()).collect();
    if keys.is_empty() {
        read_displays(&core.app).into_iter().map(|d| d.key).collect()
    } else {
        keys
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct Occurrence {
    minute: i64,
    item: String,
}

const MINUTES_PER_DAY: i64 = 24 * 60;

/// Each slot last occurred today or yesterday. Keep just the latest per target, with the last
/// entry winning ties. Midnight by itself does not change yesterday's occurrence.
fn active_slots<'a>(schedule: impl IntoIterator<Item = &'a Slot>, now: i64) -> BTreeMap<Option<String>, Occurrence> {
    let mut latest = BTreeMap::new();
    for slot in schedule {
        let minute = now - (now - i64::from(slot.at)).rem_euclid(MINUTES_PER_DAY);
        let entry = latest.entry(slot.display.as_deref()).or_insert((minute, &slot.item));
        if minute >= entry.0 {
            *entry = (minute, &slot.item);
        }
    }
    latest
        .into_iter()
        .map(|(k, (minute, item))| (k.map(String::from), Occurrence { minute, item: item.clone() }))
        .collect()
}

#[derive(Default)]
struct Schedule {
    // None tracks the span. Keep both modes current so manually switching modes doesn't replay
    // old slots. A display's own slot takes precedence over the all-displays slot.
    seen: BTreeMap<Option<String>, Occurrence>,
    previous: Option<(i64, i64)>,
    repeated_until: Option<i64>,
}

impl Schedule {
    // A clock correction moves UTC as well. Only suppress old slots when the local
    // offset actually changed by a daylight-saving interval while UTC advanced.
    fn observe_clock(&mut self, local: i64, utc: i64) {
        if let Some((last, prev_utc)) = self.previous.replace((local, utc)) {
            if local < last {
                let shift = (utc - prev_utc) + (last - local);
                self.repeated_until = (utc >= prev_utc && matches!(shift, 30 | 60 | 120)).then_some(last);
            } else if self.repeated_until.is_some_and(|end| local >= end) {
                self.repeated_until = None;
            }
        }
    }

    fn due(
        &mut self,
        active: &BTreeMap<Option<String>, Occurrence>,
        now: i64,
        keys: Vec<String>,
        spanned: bool,
    ) -> Vec<(Option<String>, String)> {
        let mut changes = Vec::new();
        // Keep a disconnected display's occurrence so a temporary disconnect doesn't
        // overwrite a manual choice. A missed slot still has a new minute when it returns.
        for key in keys.into_iter().map(Some).chain([None]) {
            let Some(slot) = active.get(&key).or_else(|| active.get(&None)) else {
                self.seen.remove(&key);
                continue;
            };
            if let Some(last) = self.seen.get(&key) {
                // When the clock falls back, don't replay the previous slot or fire twice
                // when the same local time comes around again.
                let repeated = last.minute > now && self.repeated_until.is_some_and(|end| last.minute <= end);
                if last == slot || repeated {
                    continue;
                }
            }
            if key.is_none() == spanned {
                changes.push((key.clone(), slot.item.clone()));
            }
            self.seen.insert(key, slot.clone());
        }
        changes
    }

    fn check(&mut self, core: &Core, displays: &[Display]) -> bool {
        let c = core.config.lock().unwrap().clone();
        if c.schedule.is_empty() {
            *self = Self::default();
            return false;
        }
        let now = crate::platform::local_minutes();
        self.observe_clock(now, common::now().div_euclid(60));
        let active = playable_slots(&c.schedule, &core.library.lock().unwrap().items, now, cfg!(windows));
        let mut changes = self.due(&active, now, keys_for(displays), c.span.is_some());
        drop(c);
        if changes.is_empty() {
            return false;
        }
        // Even a slot that's already showing starts a new interval. Avoid saving the config and
        // refreshing the whole library view when no assignment actually changes.
        *core.rotated_at.lock().unwrap() = Instant::now();
        {
            let c = core.config.lock().unwrap();
            changes.retain(|(key, item)| {
                let current = match key {
                    None => c.span.as_ref(),
                    Some(k) => c.assignments.get(k),
                };
                current != Some(item)
            });
        }
        if changes.is_empty() {
            return true;
        }
        let count = changes.len();
        core.update_config(|c| {
            for (key, item) in changes {
                match key {
                    None if c.span.is_some() => c.span = Some(item),
                    Some(k) if c.span.is_none() => {
                        c.assignments.insert(k, item);
                    }
                    _ => {}
                }
            }
        });
        log(format!("schedule: {count} target(s) applied"));
        true
    }
}

/// Rotates in the background (for callers that can't wait).
pub fn trigger(app: &AppHandle, why: Why) {
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        if let Err(e) = advance(&app, why).await {
            log(format!("rotation ({why:?}): {e}"));
        }
    });
}

/// Puts the next wallpaper up. The timer and "Next" follow the chosen order; startup and wake
/// always pick at random.
pub async fn advance(app: &AppHandle, why: Why) -> Result<(), String> {
    let app = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let core = app.state::<Core>();
        advance_on(&core, why, || display_keys(&core))
    }).await.map_err(|e| e.to_string())?
}

fn advance_on(core: &Core, why: Why, display_keys: impl FnOnce() -> Vec<String>) -> Result<(), String> {
    *core.rotated_at.lock().unwrap() = Instant::now();
    let cfg = core.config.lock().unwrap().clone();
    let span = cfg.span.as_ref().map(|id| BTreeMap::from([(SPAN_KEY.to_string(), id.clone())]));
    let spanned = span.is_some();
    let current = span.as_ref().unwrap_or(&cfg.assignments);
    let keys = if spanned { vec![SPAN_KEY.to_string()] } else { display_keys() };
    let picks = {
        let lib = core.library.lock().unwrap();
        plan(&cfg.rotation, &lib.items, current, &keys, why, cfg!(windows), rand_below)
    };
    drop(cfg);
    // A display can have a usable list even if nothing in the shared list is playable.
    if picks.is_empty() {
        return Err("nothing to rotate through".into());
    }
    core.update_config(|c| {
        if spanned && c.span.is_some() {
            c.span = picks.into_iter().next().map(|(_, id)| id);
        } else if !spanned && c.span.is_none() {
            c.assignments.extend(picks);
        }
    });
    *core.rotated_at.lock().unwrap() = Instant::now();
    Ok(())
}

fn playable(item: &Item, windows: bool) -> bool {
    !windows || !item.codec.as_deref().is_some_and(common::windows_cant_play)
}

fn playable_slots(slots: &[Slot], items: &HashMap<String, Item>, now: i64, windows: bool) -> BTreeMap<Option<String>, Occurrence> {
    let available = slots.iter().filter(|s| items.get(&s.item).is_some_and(|item| playable(item, windows)));
    active_slots(available, now)
}

/// Skip missing or unplayable items without changing the user's saved order or membership.
fn explicit<'a>(items: &HashMap<String, Item>, ids: &'a [String], windows: bool) -> Vec<&'a str> {
    ids.iter().filter(|id| items.get(*id).is_some_and(|item| playable(item, windows))).map(String::as_str).collect()
}

fn candidates<'a>(items: &'a HashMap<String, Item>, pool: &'a [String], windows: bool, shuffle: bool) -> Vec<&'a str> {
    if !pool.is_empty() {
        return explicit(items, pool, windows);
    }
    let available = items.values().filter(|i| playable(i, windows));
    if shuffle {
        return available.map(|i| i.id.as_str()).collect();
    }
    let mut items: Vec<_> = available.collect();
    items.sort_unstable_by(|a, b| a.added.cmp(&b.added)
        .then_with(|| a.name.cmp(&b.name)).then_with(|| a.id.cmp(&b.id)));
    items.into_iter().map(|i| i.id.as_str()).collect()
}

/// A random number below `n` (n > 0). Each `RandomState` gets new keys from the OS's random source,
/// so hashing anything gives a fresh number. Plenty for picking wallpapers.
fn rand_below(n: usize) -> usize {
    let mut h = std::collections::hash_map::RandomState::new().build_hasher();
    h.write_u64(common::now() as u64);
    (h.finish() % n as u64) as usize
}

/// Works out the new assignment for each display. Only look up the shared list when needed.
fn plan(
    rotation: &Rotation,
    items: &HashMap<String, Item>,
    current: &BTreeMap<String, String>,
    keys: &[String],
    why: Why,
    windows: bool,
    mut rand: impl FnMut(usize) -> usize,
) -> Vec<(String, String)> {
    let shuffle = matches!(why, Why::Start | Why::Wake) || rotation.order == Order::Shuffle;
    let mut next = |pool: &[&str], cur: Option<&String>, taken: &HashSet<String>| -> Option<String> {
        let cur = cur.map(String::as_str);
        let free = |id: &&str| !taken.contains(*id) && Some(*id) != cur;
        if shuffle {
            let mut choices: Vec<_> = pool.iter().copied().filter(free).collect();
            if choices.is_empty() {
                choices = pool.iter().copied().filter(|id| Some(*id) != cur).collect();
            }
            if choices.is_empty() {
                return pool.first().map(|id| id.to_string());
            }
            return Some(choices[rand(choices.len())].to_string());
        }
        // In order: the item after the current one, wrapping, skipping ones already used.
        let start = cur.and_then(|c| pool.iter().position(|id| *id == c)).map(|i| i + 1).unwrap_or(0);
        let n = pool.len();
        (0..n)
            .map(|k| pool[(start + k) % n])
            .find(free)
            .or_else(|| (0..n).map(|k| pool[(start + k) % n]).find(|id| Some(*id) != cur))
            .or_else(|| pool.first().copied())
            .map(String::from)
    };

    let shared = std::cell::LazyCell::new(|| candidates(items, &rotation.pool, windows, shuffle));
    if !rotation.per_display || matches!(keys, [only] if only == SPAN_KEY) {
        let cur = keys.iter().find_map(|k| current.get(k));
        return match next(&shared, cur, &HashSet::new()) {
            Some(id) => keys.iter().map(|k| (k.clone(), id.clone())).collect(),
            None => vec![],
        };
    }
    let mut taken = HashSet::new();
    let mut out = vec![];
    for k in keys {
        let own = rotation.display_pools.get(k).map(|ids| explicit(items, ids, windows)).unwrap_or_default();
        let pool = if own.is_empty() { &*shared } else { &own };
        if let Some(id) = next(pool, current.get(k), &taken) {
            taken.insert(id.clone());
            out.push((k.clone(), id));
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rotation(n: usize) -> (Rotation, HashMap<String, Item>) {
        let pool: Vec<_> = (0..n).map(|i| format!("{i:016x}")).collect();
        let items = pool.iter().enumerate().map(|(i, id)| {
            (id.clone(), Item { id: id.clone(), added: i as i64, ..Default::default() })
        }).collect();
        (Rotation { order: Order::Sequential, pool, ..Default::default() }, items)
    }

    #[test]
    fn a_schedule_beats_other_automatic_picks_on_the_same_tick() {
        let (mut r, _) = rotation(3);
        r.on_start = true;
        r.on_wake = true;
        r.minutes = 1;
        let elapsed = Duration::from_secs(90);
        for (first, woke, expected) in [(true, false, Why::Start), (false, true, Why::Wake), (false, false, Why::Timer)] {
            assert_eq!(automatic_reason(&r, elapsed, true, first, woke), None);
            assert_eq!(automatic_reason(&r, elapsed, false, first, woke), Some(expected));
        }
        r.on_start = false;
        r.on_wake = false;
        assert_eq!(automatic_reason(&r, Duration::ZERO, false, true, false), None);
        assert_eq!(automatic_reason(&r, Duration::ZERO, false, false, true), None);
        assert_eq!(automatic_reason(&r, elapsed, false, false, true), Some(Why::Timer));
    }

    #[test]
    fn spanning_uses_the_shared_order_even_with_separate_display_pools() {
        let (mut r, items) = rotation(3);
        r.per_display = true;
        r.display_pools.insert(SPAN_KEY.into(), vec![r.pool[2].clone()]);
        let current = BTreeMap::from([(SPAN_KEY.into(), r.pool[0].clone())]);
        let picks = plan(&r, &items, &current, &[SPAN_KEY.into()], Why::Manual, false, |_| 0);
        assert_eq!(picks, vec![(SPAN_KEY.to_string(), r.pool[1].clone())]);
    }

    #[test]
    fn sequential_order_breaks_date_and_name_ties_by_id() {
        let (r, mut items) = rotation(4);
        for item in items.values_mut() {
            item.added = 42;
        }
        assert_eq!(candidates(&items, &[], false, false), r.pool);
    }

    #[test]
    fn in_order_wraps_and_shares() {
        let (r, items) = rotation(3);
        let keys = vec!["a".to_string(), "b".to_string()];
        let mut cur = BTreeMap::new();
        cur.insert("a".to_string(), r.pool[2].clone());
        let p = plan(&r, &items, &cur, &keys, Why::Manual, true, |_| 0);
        assert_eq!(p, vec![("a".into(), r.pool[0].clone()), ("b".into(), r.pool[0].clone())]);
        // Nothing assigned yet starts at the top.
        let p = plan(&r, &items, &BTreeMap::new(), &keys[..1], Why::Timer, true, |_| 0);
        assert_eq!(p[0].1, r.pool[0]);
    }

    #[test]
    fn per_display_differs_when_it_can() {
        let (mut r, items) = rotation(3);
        r.per_display = true;
        let keys = vec!["a".to_string(), "b".to_string(), "c".to_string()];
        let p = plan(&r, &items, &BTreeMap::new(), &keys, Why::Timer, true, |_| 0);
        let got: HashSet<_> = p.iter().map(|(_, id)| id.clone()).collect();
        assert_eq!(got.len(), 3);
        // More displays than wallpapers still fills every display.
        r.pool.truncate(1);
        let p = plan(&r, &items, &BTreeMap::new(), &keys, Why::Wake, true, |_| 0);
        assert_eq!(p.len(), 3);
    }

    #[test]
    fn shuffle_avoids_the_current_one() {
        let (mut r, items) = rotation(2);
        r.order = Order::Shuffle;
        let mut cur = BTreeMap::new();
        cur.insert("a".to_string(), r.pool[0].clone());
        for pick in 0..5 {
            let p = plan(&r, &items, &cur, &["a".to_string()], Why::Timer, true, |n| pick % n);
            assert_eq!(p[0].1, r.pool[1]);
        }
        assert!(plan(&r, &HashMap::new(), &cur, &["a".to_string()], Why::Timer, true, |_| 0).is_empty());
    }

    #[test]
    fn each_display_can_have_its_own_list() {
        let (mut r, items) = rotation(4);
        r.per_display = true;
        let keys = vec!["a".to_string(), "b".to_string()];
        let own = r.pool.pop().unwrap();
        r.display_pools.insert("b".into(), vec![own.clone()]);
        for pick in 0..4 {
            let p = plan(&r, &items, &BTreeMap::new(), &keys, Why::Start, true, |n| pick % n);
            assert!(r.pool.contains(&p[0].1));
            assert_eq!(p[1].1, own);
        }
    }

    #[test]
    fn windows_filters_all_lists_without_changing_saved_ids() {
        let (mut r, mut items) = rotation(4);
        let ids = r.pool.clone();
        items.get_mut(&ids[0]).unwrap().codec = Some("hevc".into());
        items.get_mut(&ids[1]).unwrap().codec = Some("prores".into());
        items.get_mut(&ids[2]).unwrap().codec = Some("h264".into());
        assert_eq!(candidates(&items, &[], true, false), vec![&ids[2], &ids[3]]);
        let mut shuffled = candidates(&items, &[], true, true);
        shuffled.sort_unstable();
        assert_eq!(shuffled, vec![&ids[2], &ids[3]]);
        r.pool = vec![ids[1].clone(), "deleted".into(), ids[3].clone(), ids[0].clone(), ids[2].clone()];
        assert_eq!(candidates(&items, &r.pool, true, false), vec![&ids[3], &ids[2]]);
        assert_eq!(candidates(&items, &r.pool, false, false), vec![&ids[1], &ids[3], &ids[0], &ids[2]]);
        r.display_pools.insert("b".into(), ids[..3].to_vec());
        r.per_display = true;
        let saved = r.clone();
        let keys = vec!["a".into(), "b".into()];
        let p = plan(&r, &items, &BTreeMap::new(), &keys, Why::Manual, true, |_| 0);
        assert_eq!(p, vec![("a".into(), ids[3].clone()), ("b".into(), ids[2].clone())]);
        assert_eq!(r, saved);
    }

    #[test]
    fn display_only_picks_survive_an_unplayable_shared_list() {
        let (mut r, mut items) = rotation(2);
        let good = r.pool.pop().unwrap();
        items.get_mut(&r.pool[0]).unwrap().codec = Some("hevc".into());
        r.display_pools.insert("b".into(), vec![good.clone()]);
        let keys = vec!["a".into(), "b".into()];
        let picks = |r: &Rotation, keys: &[String]| plan(r, &items, &BTreeMap::new(), keys, Why::Timer, true, |_| 0);
        assert!(picks(&r, &keys).is_empty());
        r.per_display = true;
        assert_eq!(picks(&r, &keys), vec![("b".into(), good.clone())]);
        assert!(picks(&r, &keys[..1]).is_empty());
        // An unusable display list falls back to a playable shared list.
        r.display_pools.insert("a".into(), r.pool.clone());
        r.pool = vec![good.clone()];
        assert_eq!(picks(&r, &keys[..1]), vec![("a".into(), good)]);
    }

    #[test]
    fn start_and_wake_shuffle_even_in_sequential_order() {
        let (r, items) = rotation(3);
        for why in [Why::Start, Why::Wake] {
            let p = plan(&r, &items, &BTreeMap::new(), &["a".into()], why, true, |n| n - 1);
            assert_eq!(p[0].1, r.pool[2]);
        }
    }

    fn slot(at: u16, item: &str, display: Option<&str>) -> Slot {
        Slot { at, item: item.into(), display: display.map(String::from) }
    }

    fn check(state: &mut Schedule, slots: &[Slot], now: i64, span: bool) -> Vec<(Option<String>, String)> {
        state.due(&active_slots(slots, now), now, vec!["a".into(), "b".into()], span)
    }

    fn pick(display: &str, item: &str) -> (Option<String>, String) {
        (Some(display.into()), item.into())
    }

    #[test]
    fn daily_slot_fires_at_startup_and_each_occurrence_but_not_at_midnight() {
        let mut state = Schedule::default();
        let slots = [slot(7 * 60, "day", None)];
        let both = vec![pick("a", "day"), pick("b", "day")];
        assert_eq!(check(&mut state, &slots, 7 * 60, false), both);
        // A manual pick lasts until the next occurrence.
        for now in [7 * 60, 1439, 1440, 1440 + 7 * 60 - 1] {
            assert!(check(&mut state, &slots, now, false).is_empty());
        }
        assert_eq!(check(&mut state, &slots, 1440 + 7 * 60, false), both);
        assert!(check(&mut state, &slots, 1440 + 7 * 60 + 1, false).is_empty());
        assert_eq!(check(&mut state, &slots, 4 * 1440 + 5 * 60, false), both);
    }

    #[test]
    fn only_effective_targets_change_when_slots_fire_or_are_edited() {
        let mut state = Schedule::default();
        let mut slots = vec![slot(7 * 60, "day", None), slot(19 * 60, "night", None), slot(12 * 60, "noon", Some("b"))];
        assert_eq!(check(&mut state, &slots, 3 * 60, false), vec![pick("a", "night"), pick("b", "noon")]);
        assert_eq!(check(&mut state, &slots, 7 * 60, false), vec![pick("a", "day")]);
        assert_eq!(check(&mut state, &slots, 12 * 60, false), vec![pick("b", "noon")]);
        slots[2].item = "edited".into();
        assert_eq!(check(&mut state, &slots, 12 * 60, false), vec![pick("b", "edited")]);
        slots.pop();
        assert_eq!(check(&mut state, &slots, 12 * 60, false), vec![pick("b", "day")]);
        assert!(check(&mut state, &[], 12 * 60, false).is_empty());
        assert_eq!(check(&mut state, &slots, 12 * 60, false).len(), 2);
    }

    #[test]
    fn missed_slots_catch_up_once_per_display_and_last_tie_wins() {
        let mut state = Schedule::default();
        let slots = [
            slot(300, "a1", Some("a")), slot(120, "a0", Some("a")), slot(0, "b0", Some("b")),
            slot(300, "a2", Some("a")), slot(600, "a3", Some("a")),
        ];
        assert_eq!(check(&mut state, &slots, 100, false), vec![pick("a", "a3"), pick("b", "b0")]);
        assert_eq!(check(&mut state, &slots, 590, false), vec![pick("a", "a2")]);
        assert!(check(&mut state, &slots, 591, false).is_empty());
        assert_eq!(check(&mut state, &slots, 600, false), vec![pick("a", "a3")]);
        assert_eq!(check(&mut state, &slots, 1440, false), vec![pick("b", "b0")]);
    }

    #[test]
    fn display_changes_only_initialize_new_targets() {
        let mut state = Schedule::default();
        let active = active_slots(&[slot(0, "shared", None), slot(60, "own", Some("b"))], 120);
        assert!(state.due(&active, 120, vec![], false).is_empty());
        assert_eq!(state.due(&active, 120, vec!["a".into()], false), vec![pick("a", "shared")]);
        assert_eq!(state.due(&active, 120, vec!["b".into(), "a".into()], false), vec![pick("b", "own")]);
        assert!(state.due(&active, 120, vec!["a".into(), "b".into()], false).is_empty());
        assert!(state.due(&active, 120, vec!["b".into()], false).is_empty());
        assert!(state.due(&active, 120, vec!["a".into(), "b".into()], false).is_empty());
    }

    #[test]
    fn unplayable_slots_leave_the_previous_playable_choice_active() {
        let (r, mut items) = rotation(2);
        items.get_mut(&r.pool[1]).unwrap().codec = Some("hevc".into());
        let slots = [slot(0, &r.pool[0], None), slot(60, &r.pool[1], None), slot(90, "missing", None)];
        assert_eq!(playable_slots(&slots, &items, 100, true)[&None].item, r.pool[0]);
        assert_eq!(playable_slots(&slots, &items, 100, false)[&None].item, r.pool[1]);
    }

    #[test]
    fn setting_the_clock_back_applies_the_new_local_slot() {
        let mut state = Schedule::default();
        let slots = [slot(540, "morning", Some("a")), slot(1020, "evening", Some("a"))];
        state.observe_clock(1035, 1035);
        assert_eq!(check(&mut state, &slots, 1035, false), vec![pick("a", "evening")]);
        state.observe_clock(855, 855);
        assert_eq!(check(&mut state, &slots, 855, false), vec![pick("a", "morning")]);
    }

    #[test]
    fn two_times_with_the_same_wallpaper_are_distinct_occurrences() {
        let mut state = Schedule::default();
        let slots = [slot(60, "same", Some("a")), slot(120, "same", Some("a"))];
        assert_eq!(check(&mut state, &slots, 60, false), vec![pick("a", "same")]);
        assert!(check(&mut state, &slots, 119, false).is_empty());
        assert_eq!(check(&mut state, &slots, 120, false), vec![pick("a", "same")]);
    }

    #[test]
    fn spanning_uses_only_the_shared_schedule_and_mode_changes_do_not_replay_slots() {
        let mut state = Schedule::default();
        let slots = [slot(0, "all", None), slot(90, "own", Some("a")), slot(120, "later", None)];
        assert_eq!(check(&mut state, &slots, 0, true), vec![(None, "all".into())]);
        assert!(check(&mut state, &slots, 90, true).is_empty());
        assert_eq!(check(&mut state, &slots, 120, true), vec![(None, "later".into())]);
        assert!(check(&mut state, &slots, 121, false).is_empty());
        assert!(check(&mut state, &slots, 122, true).is_empty());
        assert_eq!(check(&mut state, &slots, 1440, false), vec![pick("b", "all")]);
    }

    #[test]
    fn repeated_hour_does_not_replay_slots_and_skipped_hour_catches_up() {
        let mut state = Schedule::default();
        let slots = [slot(0, "night", Some("a")), slot(90, "one", Some("a")), slot(150, "two", Some("a"))];
        state.observe_clock(119, 119);
        assert_eq!(check(&mut state, &slots, 119, false), vec![pick("a", "one")]);
        state.observe_clock(60, 120);
        assert!(check(&mut state, &slots, 60, false).is_empty());
        state.observe_clock(90, 150);
        assert!(check(&mut state, &slots, 90, false).is_empty());
        assert_eq!(check(&mut state, &slots, 180, false), vec![pick("a", "two")]);
    }
}
