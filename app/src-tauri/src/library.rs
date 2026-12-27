//! The local library: `<app data>/library/<id>/` holding `meta.json`, the media file, `thumb.jpg`
//! and `poster.jpg` (the larger frame the library's hero shows).
//! Web wallpapers also keep their zip extracted in `web/`.

use crate::common::{self, Item, Kind};
use serde::Serialize;
use serde_json::value::{to_raw_value, RawValue};
use std::cmp::Reverse;
use std::collections::{BTreeMap, HashMap};
use std::io;
use std::ops::Deref;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

pub struct Library {
    pub root: PathBuf,
    pub items: Items,
    // Until the content id is known. A duplicate deleted during import must stay deleted.
    removed_during_import: Option<Vec<Item>>,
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
    pending: HashMap<String, (Previews, Option<String>)>,
    snapshot: Option<Views>,
}

impl Deref for Items {
    type Target = HashMap<String, Item>;

    fn deref(&self) -> &Self::Target {
        &self.by_id
    }
}

impl Items {
    fn insert(&mut self, item: Item, previews: Previews) {
        // Imports only publish new ids. During open even repeated ids are still pending.
        debug_assert!(!self.by_id.contains_key(&item.id) || self.pending.contains_key(&item.id));
        self.pending.insert(item.id.clone(), (previews, None));
        self.by_id.insert(item.id.clone(), item);
    }

    pub fn get_mut(&mut self, id: &str) -> Option<&mut Item> {
        let item = self.by_id.get_mut(id)?;
        // Remove the old sort key before a caller can change the name or timestamp.
        if let Some((previews, _)) = self.rows.remove(&sort_key(item)) {
            self.pending.insert(item.id.clone(), (previews, item.workshop.clone()));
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

    fn views(&mut self) -> Views {
        if self.pending.is_empty() {
            if let Some(snapshot) = &self.snapshot {
                return snapshot.clone();
            }
        }
        let mut index = self.snapshot.take().map(|s| s.in_library);
        for (id, (previews, workshop)) in std::mem::take(&mut self.pending) {
            let item = &self.by_id[&id];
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
            for e in rd.flatten() {
                let dir = e.path();
                // Staging folders left by an import that was cut short.
                if e.file_name().to_string_lossy().starts_with(".import-") {
                    let _ = std::fs::remove_dir_all(&dir).or_else(|_| std::fs::remove_file(&dir));
                    continue;
                }
                let meta = dir.join("meta.json");
                if let Ok(Ok(item)) = std::fs::read(&meta).map(|b| serde_json::from_slice::<Item>(&b)) {
                    if common::valid_id(&item.id) && dir.join(&item.file).is_file() {
                        items.insert(item, Previews::read(&dir));
                    }
                }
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
        self.items.views()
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
        if saved.is_ok() {
            previews.thumb = true;
            previews.poster |= poster.is_some();
        } else {
            // A successful thumbnail write followed by a failed poster still changes this item.
            *previews = Previews::read(&dir);
        }
        saved
    }

    pub fn remove(&mut self, id: &str) {
        if !common::valid_id(id) {
            return;
        }
        if let Some(item) = self.items.remove(id) {
            if let Some(removed) = &mut self.removed_during_import {
                removed.push(item);
            }
            let _ = std::fs::remove_dir_all(self.dir(id));
        }
    }

    fn existing_for_import(&mut self, id: &str) -> Option<Item> {
        let removed = self.removed_during_import.take().unwrap_or_default();
        self.items.get(id).cloned().or_else(|| removed.into_iter().find(|i| i.id == id))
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
    // The import lock excludes other inserts. Look up just the content id once it's known, keeping
    // only concurrent removals until then. Never hold the library lock while hashing or copying.
    library.lock().unwrap().removed_during_import = Some(Vec::new());
    let result = import_inner(root, src, link, |id| library.lock().unwrap().existing_for_import(id));
    match result {
        Ok(Imported::Existing(item)) => Ok(item),
        Ok(Imported::New(mut item)) => {
            let dir = root.join(&item.id);
            finish(&mut item, &dir);
            // A Workshop import may have created a thumbnail in finish.
            let previews = Previews::read(&dir);
            library.lock().unwrap().items.insert(item.clone(), previews);
            Ok(item)
        }
        Err(e) => {
            // An invalid source or a failed hash may have returned before the lookup.
            library.lock().unwrap().removed_during_import = None;
            Err(e)
        }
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

fn import_inner(root: &Path, src: &Path, link: bool, existing: impl FnOnce(&str) -> Option<Item>) -> io::Result<Imported> {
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
        if let Some(item) = existing(&id) {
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
            lib.items.insert(item, Previews { thumb: false, poster: false });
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
        lib.lock().unwrap().removed_during_import = Some(Vec::new());
        let duplicate = import_inner(&root, &src, false, |hash| {
            let mut lib = lib.lock().unwrap();
            lib.remove(&id);
            lib.existing_for_import(hash)
        })
        .unwrap();
        assert!(matches!(duplicate, Imported::Existing(item) if item.name == "Edited"));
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
