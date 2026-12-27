//! The local library: `<app data>/library/<id>/` holding `meta.json`, the media file, `thumb.jpg`
//! and `poster.jpg` (the larger frame the library's hero shows).
//! Web wallpapers also keep their zip extracted in `web/`.

use crate::common::{self, Item, Kind};
use serde::Serialize;
use serde_json::value::{to_raw_value, RawValue};
use std::cmp::Reverse;
use std::collections::{BTreeMap, HashMap, HashSet};
use std::io;
use std::ops::Deref;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

pub struct Library {
    pub root: PathBuf,
    pub items: Items,
    // Until the content id is known. A duplicate deleted during import must stay deleted.
    removed_during_import: Option<HashSet<String>>,
}

/// Share the order and each serialized item separately. A single edit replaces just its row,
/// without parsing the whole array again or changing a state already on its way to the window.
pub type ItemViews = Arc<[Arc<RawValue>]>;

/// The two library fields sent in every state event, serialized as the original array and object.
#[derive(Clone)]
pub struct Views {
    pub items: ItemViews,
    pub in_library: Arc<RawValue>,
}

#[derive(Serialize)]
struct ItemView<'a> {
    #[serde(flatten)]
    item: &'a Item,
    thumb: bool,
    poster: bool,
}

struct Previews {
    thumb: bool,
    poster: bool,
}

impl Previews {
    fn read(dir: &Path) -> Self {
        Self { thumb: dir.join("thumb.jpg").is_file(), poster: dir.join("poster.jpg").is_file() }
    }
}

const PARALLEL_READS_AT: usize = 128;

/// A large initial scan spends most of its time waiting on small independent file
/// reads. Workers borrow disjoint batches and exit before the index is published.
fn read_batches<T: Send>(rows: &mut [T], read: impl Fn(&mut T) + Sync) {
    let workers = if rows.len() < PARALLEL_READS_AT {
        1
    } else {
        std::thread::available_parallelism().map_or(1, usize::from).min(8).min(rows.len() / 64)
    };
    if workers == 1 {
        rows.iter_mut().for_each(read);
        return;
    }
    let batches = Mutex::new(rows.chunks_mut(16));
    let run = || loop {
        let Some(batch) = batches.lock().unwrap().next() else { break };
        batch.iter_mut().for_each(&read);
    };
    std::thread::scope(|scope| {
        for _ in 1..workers {
            // The calling thread can finish the scan even if a worker can't start.
            let _ = std::thread::Builder::new().spawn_scoped(scope, run);
        }
        run();
    });
}

fn read_item(dir: &Path) -> Option<Item> {
    let bytes = std::fs::read(dir.join("meta.json")).ok()?;
    let item: Item = serde_json::from_slice(&bytes).ok()?;
    (common::valid_id(&item.id) && dir.join(&item.file).is_file()).then_some(item)
}

type SortKey = (Reverse<i64>, String, String);

fn sort_key(item: &Item) -> SortKey {
    (Reverse(item.added), item.name.clone(), item.id.clone())
}

/// Readers use the map directly. All writes go through these methods so even edits that don't
/// cause an immediate event (such as new measurements at the same cost) reach the next snapshot.
#[derive(Default)]
pub struct Items {
    by_id: HashMap<String, Item>,
    // Each item is either sorted with its serialized row, or waiting to be refreshed after edits.
    rows: BTreeMap<SortKey, (Previews, Arc<RawValue>)>,
    // Item id -> previews and the Workshop id at the previous snapshot.
    pending: HashMap<String, (Option<Previews>, Option<String>)>,
    snapshot: Option<Views>,
}

impl Deref for Items {
    type Target = HashMap<String, Item>;

    fn deref(&self) -> &Self::Target {
        &self.by_id
    }
}

impl Items {
    fn insert(&mut self, item: Item) {
        // Imports only publish new ids. During open even repeated ids are still pending.
        debug_assert!(!self.by_id.contains_key(&item.id) || self.pending.contains_key(&item.id));
        // A hidden start may never open the library. Defer both filesystem probes
        // until the first view, after any Workshop preview has also been written.
        self.pending.insert(item.id.clone(), (None, None));
        self.by_id.insert(item.id.clone(), item);
    }

    pub fn get_mut(&mut self, id: &str) -> Option<&mut Item> {
        let item = self.by_id.get_mut(id)?;
        // Remove the old sort key before a caller can change the name or timestamp.
        if let Some((previews, _)) = self.rows.remove(&sort_key(item)) {
            self.pending.insert(item.id.clone(), (Some(previews), item.workshop.clone()));
        }
        Some(item)
    }

    fn remove(&mut self, id: &str) -> Option<Item> {
        let item = self.by_id.remove(id)?;
        if self.pending.remove(id).is_none() {
            self.rows.remove(&sort_key(&item));
        }
        self.snapshot = None;
        Some(item)
    }

    fn views(&mut self, root: &Path) -> Views {
        if self.pending.is_empty() {
            if let Some(snapshot) = &self.snapshot {
                return snapshot.clone();
            }
        }
        let mut index = self.snapshot.take().map(|s| s.in_library);
        if self.pending.len() >= PARALLEL_READS_AT {
            let mut missing: Vec<_> = self.pending.iter_mut()
                .filter_map(|(id, (previews, _))| previews.is_none().then_some((id, previews)))
                .collect();
            read_batches(&mut missing, |(id, previews)| {
                **previews = Some(Previews::read(&root.join(id.as_str())));
            });
        }
        for (id, (previews, workshop)) in std::mem::take(&mut self.pending) {
            let item = &self.by_id[&id];
            let previews = previews.unwrap_or_else(|| Previews::read(&root.join(&id)));
            if item.workshop != workshop {
                index = None;
            }
            let view = ItemView { item, thumb: previews.thumb, poster: previews.poster };
            self.rows.insert(sort_key(item), (previews, to_raw_value(&view).expect("item serializes").into()));
        }
        debug_assert_eq!(self.rows.len(), self.by_id.len());
        let snapshot = Views {
            items: self.rows.values().map(|(_, row)| row.clone()).collect(),
            in_library: index.unwrap_or_else(|| {
                to_raw_value(&crate::workshop::in_library(&self.by_id)).expect("workshop ids serialize").into()
            }),
        };
        self.snapshot = Some(snapshot.clone());
        snapshot
    }
}

impl Library {
    pub fn open(root: PathBuf) -> Self {
        let _ = std::fs::create_dir_all(&root);
        let mut items = Items::default();
        if let Ok(rd) = std::fs::read_dir(&root) {
            let mut folders = Vec::new();
            for e in rd.flatten() {
                let dir = e.path();
                // Staging folders left by an import that was cut short.
                if e.file_name().to_string_lossy().starts_with(".import-") {
                    let _ = std::fs::remove_dir_all(&dir).or_else(|_| std::fs::remove_file(&dir));
                    continue;
                }
                folders.push((dir, None));
            }
            read_batches(&mut folders, |(dir, item)| *item = read_item(dir));
            for (_, item) in folders {
                if let Some(item) = item { items.insert(item); }
            }
        }
        Self { root, items, removed_during_import: None }
    }

    pub fn dir(&self, id: &str) -> PathBuf {
        self.root.join(id)
    }

    /// The path relative to the library root that the player loads (`<id>/media.mp4`, `<id>/web/index.html`).
    pub fn player_src(item: &Item) -> String {
        match item.kind {
            Kind::Web => format!("{}/web/index.html", item.id),
            Kind::Scene => format!("{}/{}/", item.id, crate::scene::DIR),
            _ => format!("{}/{}", item.id, item.file),
        }
    }

    pub fn views(&mut self) -> Views {
        self.items.views(&self.root)
    }

    pub fn save_meta(&self, item: &Item) -> io::Result<()> {
        write_meta(&self.dir(&item.id), item)
    }

    pub fn save_thumb(
        &mut self,
        id: &str,
        jpeg: &[u8],
        poster: Option<&[u8]>,
        width: Option<u32>,
        height: Option<u32>,
    ) -> io::Result<()> {
        let dir = self.dir(id);
        let item = self.items.get_mut(id).ok_or_else(|| io::Error::new(io::ErrorKind::NotFound, "not in the library"))?;
        let saved = std::fs::write(dir.join("thumb.jpg"), jpeg).and_then(|()| {
            if let Some(bytes) = poster {
                std::fs::write(dir.join("poster.jpg"), bytes)?;
            }
            Ok(())
        });
        if saved.is_ok() && item.width.is_none() && width.is_some() {
            item.width = width;
            item.height = height;
            let _ = write_meta(&dir, item);
        }
        let (previews, _) = self.items.pending.get_mut(id).unwrap();
        if saved.is_ok() && poster.is_some() {
            *previews = Some(Previews { thumb: true, poster: true });
        } else {
            // An absent or failed poster write may leave an earlier poster in place.
            *previews = Some(Previews::read(&dir));
        }
        saved
    }

    pub fn remove(&mut self, id: &str) {
        if !common::valid_id(id) {
            return;
        }
        if let Some(item) = self.items.remove(id) {
            if let Some(removed) = &mut self.removed_during_import {
                removed.insert(item.id);
            }
            let _ = std::fs::remove_dir_all(self.dir(id));
        }
    }

    fn existing_for_import(&mut self, id: &str, legacy: Option<&str>) -> io::Result<Option<Item>> {
        if self.removed_during_import.take().is_some_and(|removed| {
            removed.contains(id) || legacy.is_some_and(|old| removed.contains(old))
        }) {
            // A stale success would let an update replace a live wallpaper with a deleted one.
            return Err(io::Error::new(io::ErrorKind::NotFound, "wallpaper removed during import"));
        }
        Ok(self.items.get(id).cloned())
    }
}

pub fn write_meta(dir: &Path, item: &Item) -> io::Result<()> {
    common::write_atomic(&dir.join("meta.json"), &serde_json::to_vec_pretty(item).expect("item serializes"))
}

fn other<E: std::fmt::Display>(e: E) -> io::Error {
    io::Error::other(e.to_string())
}

/// Imports into the library and adds the item to it. Blocking. One import runs at a time: two of
/// the same content at once (a drop while the workshop sync imports it, say) would each clear the
/// folder the other is writing. `finish` can adjust the new item before it's added.
pub fn import_into(core: &crate::Core, src: &Path, link: bool, finish: impl FnOnce(&mut Item, &Path)) -> io::Result<Item> {
    let _one_at_a_time = core.import_lock.lock().unwrap();
    import_locked(&core.library, &core.root, src, link, finish)
}

fn import_locked(
    library: &Mutex<Library>,
    root: &Path,
    src: &Path,
    link: bool,
    finish: impl FnOnce(&mut Item, &Path),
) -> io::Result<Item> {
    match prepare_import(library, root, src, link)? {
        Imported::Existing(item) => Ok(item),
        Imported::New(mut item) => {
            let dir = root.join(&item.id);
            finish(&mut item, &dir);
            library.lock().unwrap().items.insert(item.clone());
            Ok(item)
        }
    }
}

// The import lock excludes other inserts. Keep just the ids removed while hashing the
// source, then release the library lock for the potentially long extraction or copy.
fn prepare_import(library: &Mutex<Library>, root: &Path, src: &Path, link: bool) -> io::Result<Imported> {
    library.lock().unwrap().removed_during_import = Some(HashSet::new());
    let result = import_inner(root, src, link, |id, legacy| library.lock().unwrap().existing_for_import(id, legacy));
    if result.is_err() {
        library.lock().unwrap().removed_during_import = None;
    }
    result
}

/// A Workshop refresh or a video conversion. Publish the replacement, including any
/// edits made while the copy was in progress, before switching the user's assignments.
pub fn replace_from(
    core: &crate::Core,
    old: &Item,
    src: &Path,
    download: Option<&common::DownloadStamp>,
) -> io::Result<Item> {
    let _one_at_a_time = core.import_lock.lock().unwrap();
    let staged = prepare_import(&core.library, &core.root, src, download.is_some())?;
    let next = core.library.lock().unwrap().publish_replacement(old, staged, download, |new| {
        core.edit_config(|c| remap(c, &old.id, new));
    })?;
    if next.id != old.id {
        core.poke();
    }
    Ok(next)
}

impl Library {
    fn publish_replacement(
        &mut self,
        old: &Item,
        staged: Imported,
        download: Option<&common::DownloadStamp>,
        replace: impl FnOnce(&str),
    ) -> io::Result<Item> {
        let (mut next, fresh) = match staged {
            Imported::New(item) => (item, true),
            Imported::Existing(item) => {
                let current = self.items.get(&item.id).ok_or_else(|| other("replacement removed during import"))?;
                (current.clone(), false)
            }
        };
        let result = (|| {
            let source = self.items.get(&old.id).ok_or_else(|| other("wallpaper removed during import"))?;
            if download.is_some() && source.workshop != old.workshop {
                return Err(other("original Workshop link changed during import"));
            }
            if next.workshop.is_some() && next.workshop != source.workshop {
                return Err(other("replacement belongs to a different Workshop item"));
            }
            if next.id != source.id {
                next.name.clone_from(&source.name);
                next.added = source.added;
                next.workshop.clone_from(&source.workshop);
                next.source_mtime = source.source_mtime;
                next.source_files.clone_from(&source.source_files);
                next.properties.extend(source.properties.clone());
                for tag in &source.tags {
                    if !next.tags.contains(tag) {
                        next.tags.push(tag.clone());
                    }
                }
            }
            if let Some(stamp) = download {
                stamp.apply(&mut next);
            }
            self.save_meta(&next)
        })();
        if let Err(e) = result {
            if fresh {
                let _ = std::fs::remove_dir_all(self.dir(&next.id));
            }
            return Err(e);
        }
        if fresh {
            self.items.insert(next.clone());
        } else {
            *self.items.get_mut(&next.id).unwrap() = next.clone();
        }
        if next.id != old.id {
            replace(&next.id);
            self.remove(&old.id);
        }
        Ok(next)
    }
}

fn remap(c: &mut crate::config::Config, old: &str, new: &str) {
    let swap = |id: &mut String| {
        if id == old {
            *id = new.to_owned();
        }
    };
    c.assignments.values_mut().for_each(swap);
    c.span.iter_mut().for_each(swap);
    c.schedule.iter_mut().for_each(|s| swap(&mut s.item));
    // An imported copy may already occupy a slot in a rotation list.
    for pool in std::iter::once(&mut c.rotation.pool).chain(c.rotation.display_pools.values_mut()) {
        let mut seen = false;
        pool.retain_mut(|id| {
            swap(id);
            id != new || !std::mem::replace(&mut seen, true)
        });
    }
}

pub enum Imported {
    Existing(Item),
    New(Item),
}

#[cfg(test)]
pub fn import(library: &Mutex<Library>, src: &Path) -> io::Result<Item> {
    let root = library.lock().unwrap().root.clone();
    import_locked(library, &root, src, false, |_, _| {})
}

fn import_inner(root: &Path, src: &Path, link: bool, existing: impl FnOnce(&str, Option<&str>) -> io::Result<Option<Item>>) -> io::Result<Imported> {
    let folder = src.is_dir();
    if folder {
        if let Some(project) = crate::scene::project(src) {
            return crate::scene::import(root, src, project, existing);
        }
    }
    let file_name = src.file_name().and_then(|n| n.to_str()).unwrap_or("wallpaper");
    let ext = src.extension().and_then(|e| e.to_str()).unwrap_or("").to_ascii_lowercase();
    let kind = if folder {
        Kind::Web
    } else {
        common::kind_for_ext(&ext)
            .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, format!("{file_name}: unsupported file type")))?
    };

    // Ordinary files and ready-made zips need no staging directory.
    let staging = (folder || (kind == Kind::Web && ext != "zip"))
        .then(|| root.join(format!(".import-{}-{}.zip", std::process::id(), common::now())));
    let result = (|| {
        let source = if let Some(zip) = &staging {
            if folder {
                common::pack::zip_dir(src, zip)?;
            } else {
                common::pack::zip_html(src, zip)?;
            }
            zip.as_path()
        } else {
            src
        };

        let id = common::hash_file(source)?;
        if let Some(item) = existing(&id, None)? {
            return Ok(Imported::Existing(item));
        }
        let file = common::stored_name(kind, &ext);
        let dir = root.join(&id);
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir)?;
        // Anything that fails from here on takes the half-made folder with it.
        let made = (|| {
            let stored = dir.join(&file);
            if staging.is_some() {
                std::fs::rename(source, &stored)?;
            } else if !(link && std::fs::hard_link(source, &stored).is_ok()) {
                std::fs::copy(source, &stored)?;
            }
            if kind == Kind::Web {
                common::pack::extract(&stored, &dir.join("web")).map_err(|e| other(format!("{file_name}: {e}")))?;
            }
            let item = Item {
                id,
                name: if folder { file_name.to_string() } else { common::name_from_file(file_name) },
                kind,
                size: std::fs::metadata(&stored)?.len(),
                codec: if kind == Kind::Video { common::mp4_codec(&stored) } else { None },
                file,
                added: common::now(),
                ..Default::default()
            };
            write_meta(&dir, &item)?;
            Ok(Imported::New(item))
        })();
        if made.is_err() {
            let _ = std::fs::remove_dir_all(&dir);
        }
        made
    })();
    if let Some(zip) = staging {
        let _ = std::fs::remove_file(zip);
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp(name: &str) -> PathBuf {
        let path = std::env::temp_dir().join(format!("backdrop-library-{name}-{}", std::process::id()));
        std::fs::create_dir(&path).unwrap();
        path
    }

    fn state(lib: &mut Library) -> serde_json::Value {
        let Views { items, in_library } = lib.views();
        serde_json::json!({ "items": items, "workshop": { "inLibrary": in_library } })
    }

    #[test]
    fn replacing_a_manual_duplicate_keeps_latest_edits_and_all_references() {
        let tmp = temp("existing-replacement");
        let root = tmp.join("lib");
        let library = Mutex::new(Library::open(root.clone()));
        let src = tmp.join("video.mp4");
        std::fs::write(&src, b"old").unwrap();
        let old = import_locked(&library, &root, &src, true, |item, _| {
            item.workshop = Some("42".into());
        }).unwrap();
        let copy = tmp.join("new.mp4");
        std::fs::write(&copy, b"new").unwrap();
        let new = import(&library, &copy).unwrap();
        let staged = prepare_import(&library, &root, &copy, true).unwrap();
        assert!(matches!(staged, Imported::Existing(_)));
        let mut lib = library.lock().unwrap();
        let _before = lib.views();
        let edited = lib.items.get_mut(&old.id).unwrap();
        edited.name = "Updated while copying".into();
        edited.tags.push("rain".into());
        edited.properties.insert("color".into(), 7.into());
        lib.items.get_mut(&new.id).unwrap().tags.push("manual".into());
        let mut cfg = crate::config::Config { span: Some(old.id.clone()), ..Default::default() };
        cfg.assignments.insert("A".into(), old.id.clone());
        cfg.rotation.pool = vec![old.id.clone(), new.id.clone()];
        cfg.rotation.display_pools.insert("A".into(), vec![new.id.clone(), old.id.clone()]);
        cfg.schedule.push(crate::config::Slot { item: old.id.clone(), at: 120, display: None });
        let stamp = common::DownloadStamp { mtime: 42, files: Some("folder".into()) };
        let next = lib.publish_replacement(&old, staged, Some(&stamp), |id| remap(&mut cfg, &old.id, id)).unwrap();
        assert_eq!(next.id, new.id);
        assert_eq!(next.name, "Updated while copying");
        assert_eq!(next.properties["color"], 7);
        assert_eq!(next.tags, ["manual", "rain"]);
        assert_eq!(next.workshop.as_deref(), Some("42"));
        assert_eq!(next.source_files, stamp.files);
        assert_eq!(cfg.span.as_ref(), Some(&new.id));
        assert_eq!(cfg.assignments["A"], new.id);
        assert_eq!(cfg.rotation.pool, std::slice::from_ref(&new.id));
        assert_eq!(cfg.rotation.display_pools["A"], std::slice::from_ref(&new.id));
        assert_eq!(cfg.schedule[0].item, new.id);
        assert_eq!(state(&mut lib)["workshop"]["inLibrary"]["42"], new.id);
        let reloaded = Library::open(root);
        assert_eq!(reloaded.items.len(), 1);
        assert_eq!(reloaded.items[&new.id].name, next.name);
        std::fs::remove_dir_all(tmp).unwrap();
    }

    #[test]
    fn replacement_respects_deletion_and_other_subscriptions() {
        let tmp = temp("discard-replacement");
        let root = tmp.join("lib");
        let library = Mutex::new(Library::open(root.clone()));
        let src = tmp.join("source.jpg");
        let add = |content: &[u8], workshop: &str| {
            std::fs::write(&src, content).unwrap();
            import_locked(&library, &root, &src, false, |item, _| item.workshop = Some(workshop.to_owned())).unwrap()
        };
        let old = add(b"original", "1");
        let other = add(b"other", "2");
        let stamp = common::DownloadStamp { mtime: 1, files: None };
        {
            let mut lib = library.lock().unwrap();
            let duplicate = Imported::Existing(other.clone());
            assert!(lib.publish_replacement(&old, duplicate, Some(&stamp), |_| panic!("reassigned")).is_err());
            assert_eq!(lib.items[&other.id].workshop.as_deref(), Some("2"));
            assert!(lib.items.contains_key(&old.id));
            lib.remove(&other.id);
            let removed = Imported::Existing(other);
            assert!(lib.publish_replacement(&old, removed, Some(&stamp), |_| panic!("reassigned")).is_err());
            assert!(lib.items.contains_key(&old.id));
        }
        std::fs::write(&src, b"replacement").unwrap();
        let staged = prepare_import(&library, &root, &src, false).unwrap();
        let dest = root.join(common::hash_file(&src).unwrap());
        assert!(dest.is_dir());
        let mut lib = library.lock().unwrap();
        lib.remove(&old.id);
        assert!(lib.publish_replacement(&old, staged, Some(&stamp), |_| panic!("reassigned")).is_err());
        assert!(!dest.exists());
        assert!(lib.items.is_empty());
        std::fs::remove_dir_all(tmp).unwrap();
    }

    #[test]
    fn large_scans_handle_incomplete_folders_and_preserve_each_preview_pair() {
        let root = temp("parallel");
        for i in 0..(PARALLEL_READS_AT + 15) {
            let id = format!("{i:016x}");
            let dir = root.join(&id);
            std::fs::create_dir(&dir).unwrap();
            let item = Item { id, file: "media.mp4".into(), added: i as i64, ..Default::default() };
            std::fs::write(dir.join("meta.json"), serde_json::to_vec(&item).unwrap()).unwrap();
            if i != 0 { std::fs::write(dir.join(&item.file), []).unwrap(); }
            if i % 2 == 0 { std::fs::write(dir.join("thumb.jpg"), []).unwrap(); }
            if i % 3 == 0 { std::fs::write(dir.join("poster.jpg"), []).unwrap(); }
        }
        std::fs::create_dir(root.join("incomplete")).unwrap();
        std::fs::write(root.join("incomplete/meta.json"), b"{").unwrap();
        let mut lib = Library::open(root.clone());
        assert_eq!(lib.items.len(), PARALLEL_READS_AT + 14);
        let rows = lib.views().items;
        for (pos, row) in rows.iter().enumerate() {
            let view: serde_json::Value = serde_json::from_str(row.get()).unwrap();
            let i = rows.len() - pos;
            assert_eq!(view["id"], format!("{i:016x}"));
            assert_eq!(view["thumb"], i.is_multiple_of(2));
            assert_eq!(view["poster"], i.is_multiple_of(3));
        }
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn snapshots_follow_import_metadata_edits_and_replacement() {
        let tmp = temp("snapshots");
        let root = tmp.join("lib");
        let lib = Mutex::new(Library::open(root.clone()));
        let src = tmp.join("site.html");
        std::fs::write(&src, "<h1>Test</h1>").unwrap();
        let old = import_locked(&lib, &root, &src, true, |item, dir| {
            assert!(lib.try_lock().is_ok());
            item.name = "Rain".into();
            item.workshop = Some("42".into());
            item.source_mtime = Some(123);
            write_meta(dir, item).unwrap();
            std::fs::write(dir.join("thumb.jpg"), b"preview").unwrap();
        })
        .unwrap();
        let first = lib.lock().unwrap().views();
        let again = lib.lock().unwrap().views();
        assert!(Arc::ptr_eq(&first.items, &again.items));
        assert!(Arc::ptr_eq(&first.in_library, &again.in_library));
        let mut expected = serde_json::to_value(&old).unwrap();
        expected["thumb"] = true.into();
        expected["poster"] = false.into();
        assert_eq!(serde_json::to_value(&first.items).unwrap(), serde_json::json!([expected]));
        assert_eq!(serde_json::to_value(&first.in_library).unwrap()["42"], old.id);

        let converted = root.join(".import-convert-video.mp4");
        std::fs::write(&converted, b"converted").unwrap();
        let new = import_locked(&lib, &root, &converted, false, |item, dir| {
            item.name = "Snow".into();
            item.added = old.added;
            write_meta(dir, item).unwrap();
        })
        .unwrap();
        let mut lib = lib.lock().unwrap();
        assert_eq!(state(&mut lib)["items"][0]["id"], old.id);
        let item = lib.items.get_mut(&new.id).unwrap();
        item.name = "Clouds \"☁\"".into();
        item.properties.insert("speed".into(), 2.into());
        item.cost = Some(common::Cost::rate(item.kind, 0.0, 60.0, 0.0, 30));
        let changed = state(&mut lib);
        let after_rename = lib.views();
        assert!(Arc::ptr_eq(&first.in_library, &after_rename.in_library));
        assert!(Arc::ptr_eq(&first.items[0], &after_rename.items[1]));
        assert_eq!(changed["items"][0]["id"], new.id);
        assert_eq!(changed["items"][0]["properties"]["speed"], 2);
        assert_eq!(changed["items"][0]["cost"]["fps"], 60.0);
        let item = lib.items.get_mut(&new.id).unwrap();
        item.workshop = old.workshop;
        item.source_mtime = old.source_mtime;
        item.cost = Some(common::Cost::rate(item.kind, 0.0, 59.0, 0.0, 30));
        write_meta(&root.join(&new.id), item).unwrap();
        assert!(!Arc::ptr_eq(&first.in_library, &lib.views().in_library));
        lib.remove(&old.id);
        let replaced = state(&mut lib);
        assert_eq!(replaced["items"].as_array().unwrap().len(), 1);
        assert_eq!(replaced["items"][0]["cost"]["fps"], 59.0);
        assert_eq!(replaced["items"][0]["thumb"], false);
        assert_eq!(replaced["items"][0]["poster"], false);
        assert_eq!(replaced["workshop"]["inLibrary"]["42"], new.id);
        assert_eq!(serde_json::to_value(first.items).unwrap()[0]["id"], old.id);
        assert_eq!(state(&mut Library::open(root)), replaced);
        std::fs::remove_dir_all(tmp).unwrap();
    }

    #[test]
    fn equal_titles_and_times_keep_distinct_rows_through_pending_edits() {
        let tmp = temp("ties");
        let mut lib = Library::open(tmp.clone());
        let (a, b) = ("1111111111111111", "2222222222222222");
        for id in [b, a] {
            let item = Item { id: id.into(), name: "Rain".into(), added: 10, ..Default::default() };
            lib.items.insert(item);
        }
        let tied = state(&mut lib);
        assert_eq!(tied["items"][0]["id"], a);
        assert_eq!(tied["items"][1]["id"], b);
        lib.items.get_mut(b).unwrap().added = 11;
        lib.items.get_mut(b).unwrap().workshop = Some("42".into());
        let edited = state(&mut lib);
        assert_eq!(edited["items"][0]["id"], b);
        assert_eq!(edited["workshop"]["inLibrary"]["42"], b);
        lib.items.get_mut(b).unwrap().workshop = None;
        assert_eq!(state(&mut lib)["workshop"]["inLibrary"], serde_json::json!({}));
        lib.items.get_mut(a).unwrap().name = "Snow".into();
        lib.remove(a);
        let remaining = state(&mut lib);
        assert_eq!(remaining["items"].as_array().unwrap().len(), 1);
        assert_eq!(remaining["items"][0]["id"], b);
        std::fs::remove_dir_all(tmp).unwrap();
    }

    #[test]
    fn opening_in_the_tray_defers_preview_discovery_until_the_first_view() {
        let tmp = temp("lazy");
        let root = tmp.join("lib");
        let src = tmp.join("test.jpg");
        std::fs::write(&src, b"image").unwrap();
        let lib = Mutex::new(Library::open(root.clone()));
        let id = import(&lib, &src).unwrap().id;
        let mut reopened = Library::open(root);
        assert!(reopened.items.pending[&id].0.is_none());
        std::fs::write(reopened.dir(&id).join("thumb.jpg"), b"preview").unwrap();
        assert_eq!(state(&mut reopened)["items"][0]["thumb"], true);
        assert!(reopened.items.pending.is_empty());
        std::fs::remove_dir_all(tmp).unwrap();
    }

    #[test]
    fn previews_track_partial_writes_dimensions_and_reopening() {
        let tmp = temp("previews");
        let root = tmp.join("lib");
        let src = tmp.join("image.png");
        std::fs::write(&src, b"image").unwrap();
        let library = Mutex::new(Library::open(root.clone()));
        let id = import_locked(&library, &root, &src, false, |_, _| {}).unwrap().id;
        let mut lib = library.lock().unwrap();
        assert_eq!(state(&mut lib)["items"][0]["thumb"], false);
        let poster = lib.dir(&id).join("poster.jpg");
        std::fs::create_dir(&poster).unwrap();
        assert!(lib.save_thumb(&id, b"thumb", Some(b"poster"), Some(1), Some(2)).is_err());
        let partial = state(&mut lib);
        assert_eq!(partial["items"][0]["thumb"], true);
        assert_eq!(partial["items"][0]["poster"], false);
        assert!(lib.items[&id].width.is_none());

        std::fs::remove_dir(&poster).unwrap();
        lib.save_thumb(&id, b"thumb", Some(b"poster"), None, None).unwrap();
        assert_eq!(state(&mut lib)["items"][0]["poster"], true);
        lib.save_thumb(&id, b"new", None, Some(1920), Some(1080)).unwrap();
        lib.save_thumb(&id, b"new", None, Some(3), Some(4)).unwrap();
        let saved = state(&mut lib);
        assert_eq!(saved["items"][0]["width"], 1920);
        assert_eq!(saved["items"][0]["height"], 1080);
        assert_eq!(saved["items"][0]["poster"], true);
        assert_eq!(state(&mut Library::open(root)), saved);
        lib.remove(&id);
        assert!(lib.save_thumb(&id, b"late", None, None, None).is_err());
        assert!(!lib.dir(&id).exists());
        std::fs::remove_dir_all(tmp).unwrap();
    }

    #[test]
    fn duplicate_imports_do_not_overwrite_or_resurrect_items() {
        let tmp = temp("duplicates");
        let root = tmp.join("lib");
        let src = tmp.join("image.png");
        std::fs::write(&src, b"image").unwrap();
        let lib = Mutex::new(Library::open(root.clone()));
        let id = import_locked(&lib, &root, &src, false, |item, _| item.name = "Edited".into()).unwrap().id;
        let again = import_locked(&lib, &root, &src, false, |_, _| panic!("duplicate finished")).unwrap();
        assert_eq!(again.name, "Edited");

        // Simulate a deletion between starting the import and looking up the hash.
        lib.lock().unwrap().removed_during_import = Some(HashSet::new());
        let duplicate = import_inner(&root, &src, false, |hash, legacy| {
            let mut lib = lib.lock().unwrap();
            lib.remove(&id);
            lib.existing_for_import(hash, legacy)
        });
        assert!(matches!(duplicate, Err(e) if e.kind() == io::ErrorKind::NotFound));
        {
            let mut lib = lib.lock().unwrap();
            lib.removed_during_import = Some(HashSet::from([id.clone()]));
            assert!(lib.existing_for_import("1111111111111111", Some(&id)).is_err());
        }
        assert!(!root.join(&id).exists());
        assert!(lib.lock().unwrap().items.is_empty());
        assert!(import_locked(&lib, &root, &tmp.join("missing.mp4"), false, |_, _| {}).is_err());
        assert!(lib.lock().unwrap().removed_during_import.is_none());
        let fresh = import_locked(&lib, &root, &src, false, |_, _| {}).unwrap();
        assert_eq!(fresh.name, "image");
        assert_eq!(fresh.id, id);
        std::fs::remove_dir_all(tmp).unwrap();
    }

    // cargo test --locked -j 3 --lib library_snapshot_timings -- --ignored --nocapture
    #[test]
    #[ignore = "creates a synthetic library and reports machine-dependent timings"]
    fn library_snapshot_timings() {
        use std::hint::black_box;
        use std::time::Instant;

        fn median<T>(n: u32, mut f: impl FnMut() -> T) -> std::time::Duration {
            drop(black_box(f()));
            let mut samples = [std::time::Duration::ZERO; 11];
            for sample in &mut samples {
                let start = Instant::now();
                for _ in 0..n {
                    drop(black_box(f()));
                }
                *sample = start.elapsed() / n;
            }
            samples.sort();
            samples[samples.len() / 2]
        }

        let tmp = temp("timings");
        let root = tmp.join("lib");
        std::fs::create_dir_all(&root).unwrap();
        let src = tmp.join("duplicate.jpg");
        std::fs::write(&src, [42; 65536]).unwrap();
        let existing = common::hash_file(&src).unwrap();
        for i in 0..512 {
            let id = if i == 0 { existing.clone() } else { format!("{i:016x}") };
            let dir = root.join(&id);
            std::fs::create_dir(&dir).unwrap();
            let item = Item {
                id,
                name: format!("Mountain lake at sunset {i}"),
                kind: if i == 0 { Kind::Image } else { Kind::Video },
                file: if i == 0 { "media.jpg" } else { "media.mp4" }.into(),
                width: Some(1920),
                height: Some(1080),
                size: 12_345_678,
                codec: (i != 0).then(|| "h264".into()),
                added: 1_700_000_000 + i / 4,
                workshop: (i % 3 == 0).then(|| (3_000_000_000 + i).to_string()),
                tags: vec!["landscape".into(), "nature".into()],
                ..Default::default()
            };
            std::fs::write(dir.join(&item.file), if i == 0 { vec![42; 65536] } else { vec![] }).unwrap();
            if i % 4 != 0 {
                std::fs::write(dir.join("thumb.jpg"), []).unwrap();
            }
            if i % 4 >= 2 {
                std::fs::write(dir.join("poster.jpg"), []).unwrap();
            }
            write_meta(&dir, &item).unwrap();
        }
        let mut lib = Library::open(root.clone());
        assert_eq!(lib.items.len(), 512);
        let serial_open = || {
            let mut items = Items::default();
            for dir in std::fs::read_dir(&root).unwrap().flatten() {
                if let Some(item) = read_item(&dir.path()) { items.insert(item); }
            }
            items
        };
        assert_eq!(serial_open().len(), lib.items.len());
        eprintln!(
            "512 folders, serial open {:?}, bounded open {:?}",
            median(1, serial_open),
            median(1, || Library::open(root.clone()))
        );
        // Reproduce the snapshot and import index at f518ab2 on the same files in the same run.
        #[derive(Serialize)]
        struct OriginalView {
            #[serde(flatten)]
            item: Item,
            thumb: bool,
            poster: bool,
        }
        let original = |lib: &Library| {
            let mut items: Vec<_> = lib
                .items
                .values()
                .map(|i| OriginalView {
                    item: i.clone(),
                    thumb: lib.dir(&i.id).join("thumb.jpg").is_file(),
                    poster: lib.dir(&i.id).join("poster.jpg").is_file(),
                })
                .collect();
            items.sort_by(|a, b| b.item.added.cmp(&a.item.added).then(a.item.name.cmp(&b.item.name)));
            (items, crate::workshop::in_library(&lib.items))
        };
        let json = |lib: &mut Library| {
            let Views { items, in_library } = lib.views();
            serde_json::to_vec(&(items, in_library)).unwrap()
        };
        assert_eq!(
            serde_json::to_value(original(&lib)).unwrap(),
            serde_json::from_slice::<serde_json::Value>(&json(&mut lib)).unwrap()
        );
        eprintln!(
            "{} bytes, original snapshot {:?}, with JSON {:?}, import index {:?}",
            json(&mut lib).len(),
            median(2, || original(&lib)),
            median(2, || serde_json::to_vec(&original(&lib)).unwrap()),
            median(8, || lib.items.by_id.clone())
        );
        eprintln!(
            "cached snapshot {:?}, with JSON {:?}, duplicate lookup {:?}",
            median(4096, || lib.views()),
            median(32, || json(&mut lib)),
            median(256, || lib.items.get(&existing).cloned())
        );
        let mut counter = 0;
        eprintln!(
            "one rename + JSON {:?}",
            median(2, || {
                counter += 1;
                lib.items.get_mut(&existing).unwrap().name = format!("New title {counter}");
                json(&mut lib)
            })
        );
        let library = Mutex::new(lib);
        eprintln!(
            "duplicate import {:?}",
            median(2, || { import_locked(&library, &root, &src, false, |_, _| panic!("duplicate finished")).unwrap() })
        );
        std::fs::remove_dir_all(tmp).unwrap();
    }

    #[test]
    fn import_file_html_and_folder() {
        let tmp = temp("files");
        let src = tmp.join("src");
        std::fs::create_dir_all(src.join("site/js")).unwrap();
        std::fs::write(src.join("clip_one.mp4"), b"not really a video").unwrap();
        std::fs::write(src.join("page.html"), b"<h1>hi</h1>").unwrap();
        std::fs::write(src.join("site/index.html"), b"<script src=js/a.js></script>").unwrap();
        std::fs::write(src.join("site/js/a.js"), b"1").unwrap();
        let root = tmp.join("lib");
        let lib = Mutex::new(Library::open(root.clone()));

        let v = import(&lib, &src.join("clip_one.mp4")).unwrap();
        assert_eq!((v.kind, v.file.as_str(), v.name.as_str()), (Kind::Video, "media.mp4", "clip one"));
        let again = import(&lib, &src.join("clip_one.mp4")).unwrap();
        assert_eq!(again.id, v.id);

        let h = import(&lib, &src.join("page.html")).unwrap();
        assert_eq!(h.kind, Kind::Web);
        assert!(root.join(&h.id).join("web/index.html").is_file());

        let f = import(&lib, &src.join("site")).unwrap();
        assert!(root.join(&f.id).join("web/js/a.js").is_file());
        assert_eq!(f.name, "site");
        assert_eq!(import(&lib, &src.join("site")).unwrap().id, f.id);
        assert_eq!(std::fs::read_dir(&root).unwrap().count(), 3);

        assert!(import(&lib, &src.join("nope.exe")).is_err());
        // A zip without a page fails, and leaves no folder behind.
        let before = std::fs::read_dir(&root).unwrap().count();
        std::fs::write(src.join("empty.zip"), b"PK\x05\x06\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0").unwrap();
        assert!(import(&lib, &src.join("empty.zip")).is_err());
        assert_eq!(std::fs::read_dir(&root).unwrap().count(), before);
        // Staging left by an import that was cut short goes on the next start.
        std::fs::create_dir_all(root.join(".import-1-2").join("x")).unwrap();
        std::fs::write(root.join(".import-1-3.zip"), b"stale").unwrap();
        let reopened = Library::open(root.clone());
        assert_eq!(reopened.items.len(), 3);
        assert!(!root.join(".import-1-2").exists());
        assert!(!root.join(".import-1-3.zip").exists());
        let _ = std::fs::remove_dir_all(&tmp);
    }
}
