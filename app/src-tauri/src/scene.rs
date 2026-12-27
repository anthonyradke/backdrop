//! Wallpaper Engine scene wallpapers: a `scene.pkg` archive (or the same files loose) that describes
//! layers, effects and particles. They're unpacked into `<id>/scene/` and the player's WebGL
//! renderer (`app/ui/scene/`) does the rest. Stock shaders and effects aren't part of a wallpaper;
//! the renderer reads them from Wallpaper Engine's own install through `we-assets/` on `media://`.

use crate::common::{self, safe_path, Item, Kind};
use crate::library::Imported;
use serde::Deserialize;
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use std::fs::File;
use std::io::{self, BufReader, Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};

/// Where the unpacked wallpaper lives inside its library folder.
pub const DIR: &str = "scene";
const PKG: &str = "scene.pkg";
/// More files than any real wallpaper; a bad archive shouldn't allocate without limit.
const MAX_FILES: u32 = 200_000;

fn invalid(msg: impl Into<String>) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, msg.into())
}

fn read_u32(r: &mut impl Read) -> io::Result<u32> {
    let mut b = [0; 4];
    r.read_exact(&mut b)?;
    Ok(u32::from_le_bytes(b))
}

fn read_string(r: &mut impl Read) -> io::Result<String> {
    let len = read_u32(r)? as usize;
    if len > 128 * 1024 {
        return Err(invalid("pkg: invalid path length"));
    }
    let mut bytes = vec![0; len];
    r.read_exact(&mut bytes)?;
    Ok(String::from_utf8_lossy(&bytes).into_owned())
}

struct Entry {
    path: PathBuf,
    start: u64,
    len: u64,
}

struct Package {
    file: BufReader<File>,
    entries: HashMap<PathBuf, Entry>,
}

fn asset_key(path: &Path) -> PathBuf {
    if !cfg!(windows) {
        return path.to_owned();
    }
    match path.to_str() {
        Some(name) => PathBuf::from(name.to_lowercase()),
        None => PathBuf::from(path.as_os_str().to_ascii_lowercase()),
    }
}

impl Package {
    /// Packages can contain very large videos. Read and validate just the table up front.
    fn open(path: &Path) -> io::Result<Self> {
        let mut file = BufReader::with_capacity(64 * 1024, File::open(path)?);
        let size = file.get_ref().metadata()?.len();
        if !read_string(&mut file)?.starts_with("PKGV") {
            return Err(invalid("not a scene package"));
        }
        let count = read_u32(&mut file)?;
        if count > MAX_FILES {
            return Err(invalid("pkg: too many files"));
        }
        let mut entries = HashMap::new();
        let mut end = 0;
        for _ in 0..count {
            let name = read_string(&mut file)?;
            let path = safe_path(&name).ok_or_else(|| invalid(format!("pkg: bad file name {name}")))?;
            let start = u64::from(read_u32(&mut file)?);
            let len = u64::from(read_u32(&mut file)?);
            end = end.max(start + len);
            // A later entry for the same name replaces the earlier one.
            entries.insert(asset_key(&path), Entry { path, start, len });
        }
        let base = file.stream_position()?;
        if end > size.saturating_sub(base) {
            return Err(invalid("pkg: file runs past the end"));
        }
        for e in entries.values_mut() {
            e.start += base;
        }
        Ok(Self { file, entries })
    }

    fn loose(&self, rel: &Path) -> bool {
        let key = asset_key(rel);
        key != Path::new(PKG) && !self.entries.contains_key(&key)
    }

    fn extract(mut self, dest: &Path) -> io::Result<u64> {
        let mut ordered: Vec<_> = self.entries.into_values().collect();
        ordered.sort_unstable_by_key(|e| e.start);
        let mut folders = HashSet::new();
        let mut at = self.file.stream_position()?;
        let mut size = 0;
        for e in ordered {
            let path = dest.join(&e.path);
            if let Some(parent) = path.parent() {
                if folders.insert(parent.to_owned()) {
                    std::fs::create_dir_all(parent)?;
                }
            }
            if at != e.start {
                self.file.seek(SeekFrom::Start(e.start))?;
            }
            let mut out = File::create(path)?;
            if io::copy(&mut self.file.by_ref().take(e.len), &mut out)? != e.len {
                return Err(invalid("pkg: truncated"));
            }
            at = e.start + e.len;
            size += e.len;
        }
        Ok(size)
    }

    fn id(&mut self, root: &Path, src: &Path) -> io::Result<(String, Option<String>)> {
        // Steam can replace the path between reading the table and copying its files.
        // Always hash the open archive that will actually be extracted.
        self.file.rewind()?;
        let package = common::hash_reader(&mut self.file)?;
        let loose = |dir: &Path| common::hash_dir_where(dir, |rel| self.loose(rel));
        let extras = loose(src)?;
        // Older versions used the package alone as the id. Reuse that item when the
        // loose files still match, including after a Steam download that only changed dates.
        let old = root.join(&package).join(DIR);
        if old.is_dir() && loose(&old)? == extras {
            return Ok((package, None));
        }
        let mut hash = Sha256::new();
        hash.update(package.as_bytes());
        hash.update(extras.as_bytes());
        Ok((common::id_from_digest(&hash.finalize()), Some(package)))
    }
}

#[cfg(test)]
fn unpack(pkg: &Path, dest: &Path) -> io::Result<u64> {
    Package::open(pkg)?.extract(dest)
}

#[derive(Deserialize, Default)]
#[serde(default)]
pub struct Project {
    title: String,
    #[serde(rename = "type")]
    kind: String,
    preview: String,
}

/// A scene project in the given wallpaper folder, if any.
pub fn project(dir: &Path) -> Option<Project> {
    let bytes = std::fs::read(dir.join("project.json")).ok()?;
    // Windows editors leave a byte order mark, which serde refuses.
    let text = String::from_utf8_lossy(&bytes);
    let project: Project = serde_json::from_str(text.trim_start_matches('\u{feff}')).ok()?;
    project.kind.eq_ignore_ascii_case("scene").then_some(project)
}

fn copy_tree(src: &Path, dest: &Path, rel: &Path, package: Option<&Package>) -> io::Result<u64> {
    std::fs::create_dir_all(dest.join(rel))?;
    let mut size = 0;
    for entry in std::fs::read_dir(src.join(rel))? {
        let entry = entry?;
        let path = rel.join(entry.file_name());
        let kind = entry.file_type()?;
        if kind.is_dir() || (kind.is_symlink() && entry.path().is_dir()) {
            size += copy_tree(src, dest, &path, package)?;
        } else if package.is_none_or(|pkg| pkg.loose(&path)) {
            size += std::fs::copy(entry.path(), dest.join(path))?;
        }
    }
    Ok(size)
}

/// Copies a scene wallpaper into the library, unpacking its package over the loose files.
/// Blocking; the caller adds the result to the map.
pub fn import(
    root: &Path,
    src: &Path,
    meta: Project,
    existing: impl FnOnce(&str, Option<&str>) -> io::Result<Option<Item>>,
) -> io::Result<Imported> {
    let pkg = src.join(PKG);
    let mut package = pkg.is_file().then(|| Package::open(&pkg)).transpose()?;
    let (id, legacy) = match &mut package {
        Some(pkg) => pkg.id(root, src)?,
        None => (common::hash_dir(src)?, None),
    };
    if let Some(item) = existing(&id, legacy.as_deref())? {
        return Ok(Imported::Existing(item));
    }
    let dir = root.join(&id);
    let _ = std::fs::remove_dir_all(&dir);
    let out = dir.join(DIR);
    let result = (|| {
        // Skip files shadowed by the package. Count each output once while writing it.
        let mut size = copy_tree(src, &out, Path::new(""), package.as_ref())?;
        if let Some(pkg) = package {
            size += pkg.extract(&out)?;
        }
        if !out.join("project.json").is_file() {
            return Err(invalid("no project.json"));
        }
        let preview = safe_path(&meta.preview).filter(|p| out.join(p).is_file()).map(|p| format!("{DIR}/{}", p.to_string_lossy().replace('\\', "/")));
        let name = src.file_name().and_then(|n| n.to_str()).unwrap_or("Scene").to_string();
        let item = Item {
            id,
            name: if meta.title.trim().is_empty() { name } else { meta.title.trim().to_string() },
            kind: Kind::Scene,
            file: format!("{DIR}/project.json"),
            size,
            width: None,
            height: None,
            codec: None,
            fps: None,
            added: common::now(),
            tags: vec![],
            workshop: None,
            preview,
            ..Default::default()
        };
        crate::library::write_meta(&dir, &item)?;
        Ok(Imported::New(item))
    })();
    if result.is_err() {
        let _ = std::fs::remove_dir_all(&dir);
    }
    result
}

/// Wallpaper Engine's stock shaders, effects and materials.
pub fn stock_dir() -> Option<PathBuf> {
    crate::workshop::steam_libraries()
        .into_iter()
        .map(|lib| lib.join("steamapps").join("common").join("wallpaper_engine").join("assets"))
        .find(|p| p.is_dir())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::library::{self, Library};
    use std::sync::Mutex;

    fn pkg(files: &[(&str, &[u8])], version: &str) -> Vec<u8> {
        fn string(out: &mut Vec<u8>, s: &str) {
            out.extend((s.len() as u32).to_le_bytes());
            out.extend(s.as_bytes());
        }
        let mut out = vec![];
        string(&mut out, version);
        out.extend((files.len() as u32).to_le_bytes());
        let mut offset = 0u32;
        for (name, data) in files {
            string(&mut out, name);
            out.extend(offset.to_le_bytes());
            out.extend((data.len() as u32).to_le_bytes());
            offset += data.len() as u32;
        }
        for (_, data) in files {
            out.extend(*data);
        }
        out
    }

    fn temp(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("backdrop-scene-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    #[test]
    fn unpacks_every_package_version() {
        let tmp = temp("unpack");
        for v in ["PKGV0001", "PKGV0024"] {
            let p = tmp.join("scene.pkg");
            std::fs::write(&p, pkg(&[("scene.json", b"{}"), ("materials/a b.tex", b"abc")], v)).unwrap();
            let out = tmp.join(v);
            unpack(&p, &out).unwrap();
            assert_eq!(std::fs::read(out.join("materials/a b.tex")).unwrap(), b"abc");
            assert_eq!(std::fs::read(out.join("scene.json")).unwrap(), b"{}");
        }
        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn package_id_and_extraction_use_the_same_open_file() {
        let tmp = temp("swap");
        let src = tmp.join("src");
        let out = tmp.join("out");
        std::fs::create_dir(&src).unwrap();
        let file = src.join(PKG);
        std::fs::write(&file, pkg(&[("scene.json", b"old")], "PKGV0024")).unwrap();
        let mut opened = Package::open(&file).unwrap();
        let before = opened.id(&out, &src).unwrap();
        std::fs::rename(&file, tmp.join("previous.pkg")).unwrap();
        std::fs::write(&file, pkg(&[("scene.json", b"new")], "PKGV0024")).unwrap();
        assert_eq!(opened.id(&out, &src).unwrap(), before);
        assert_ne!(Package::open(&file).unwrap().id(&out, &src).unwrap(), before);
        opened.extract(&out).unwrap();
        assert_eq!(std::fs::read(out.join("scene.json")).unwrap(), b"old");
        std::fs::remove_dir_all(tmp).unwrap();
    }

    #[cfg(windows)]
    #[test]
    fn unicode_case_aliases_keep_the_last_table_entry_on_windows() {
        let tmp = temp("aliases");
        let file = tmp.join(PKG);
        let out = tmp.join("out");
        let mut bytes = pkg(&[("Ä.tex", b"x"), ("ä.tex", b"y")], "PKGV0001");
        // Give the later table entry the earlier file offset.
        bytes[26..30].copy_from_slice(&1u32.to_le_bytes());
        bytes[44..48].copy_from_slice(&0u32.to_le_bytes());
        std::fs::write(&file, bytes).unwrap();
        assert_eq!(unpack(&file, &out).unwrap(), 1);
        assert_eq!(std::fs::read(out.join("ä.tex")).unwrap(), b"x");
        std::fs::remove_dir_all(tmp).unwrap();
    }

    #[test]
    fn extracts_by_offset_and_counts_repeated_names_once() {
        let tmp = temp("order");
        let file = tmp.join(PKG);
        let out = tmp.join("out");
        let mut bytes = pkg(&[("a", b"x"), ("b", b"y"), ("a", b"z")], "PKGV0001");
        // The 16-byte header is followed by three 13-byte entries. Swap the
        // offsets of the last two. The first "a" is superseded by the last one.
        bytes[34..38].copy_from_slice(&2u32.to_le_bytes());
        bytes[47..51].copy_from_slice(&1u32.to_le_bytes());
        std::fs::write(&file, &bytes).unwrap();
        assert_eq!(unpack(&file, &out).unwrap(), 2);
        assert_eq!(std::fs::read(out.join("a")).unwrap(), b"y");
        assert_eq!(std::fs::read(out.join("b")).unwrap(), b"z");
        // Even a superseded record must fit the archive before any output is written.
        bytes[21..25].copy_from_slice(&u32::MAX.to_le_bytes());
        std::fs::write(&file, &bytes).unwrap();
        assert!(unpack(&file, &tmp.join("invalid")).is_err());
        assert!(!tmp.join("invalid").exists());
        std::fs::remove_dir_all(tmp).unwrap();
    }

    #[test]
    fn refuses_files_outside_the_folder() {
        let tmp = temp("escape");
        let p = tmp.join("scene.pkg");
        for name in ["../evil.txt", "/etc/evil", "a/../../evil", "C:\\evil", "..\\evil", ""] {
            std::fs::write(&p, pkg(&[(name, b"x")], "PKGV0001")).unwrap();
            assert!(unpack(&p, &tmp.join("out")).is_err(), "{name}");
        }
        assert!(!tmp.join("evil.txt").exists());
        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn survives_damaged_packages() {
        let tmp = temp("damaged");
        let p = tmp.join("scene.pkg");
        let good = pkg(&[("a.txt", b"hello")], "PKGV0001");
        for cut in 0..good.len() {
            std::fs::write(&p, &good[..cut]).unwrap();
            assert!(unpack(&p, &tmp.join("out")).is_err(), "cut at {cut}");
        }
        std::fs::write(&p, b"not a package at all").unwrap();
        assert!(unpack(&p, &tmp.join("out")).is_err());
        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn imports_a_loose_scene_with_nested_files() {
        let tmp = temp("loose");
        let src = tmp.join("forest");
        std::fs::create_dir_all(src.join("textures")).unwrap();
        let project = br#"{"type":"scene","preview":"textures/preview.jpg"}"#;
        std::fs::write(src.join("project.json"), project).unwrap();
        std::fs::write(src.join("scene.json"), b"{}").unwrap();
        std::fs::write(src.join("textures/preview.jpg"), b"jpg").unwrap();
        let root = tmp.join("lib");
        let lib = Mutex::new(Library::open(root.clone()));
        let item = library::import(&lib, &src).unwrap();
        assert_eq!(item.name, "forest");
        assert_eq!(item.preview.as_deref(), Some("scene/textures/preview.jpg"));
        assert_eq!(item.size, project.len() as u64 + 2 + 3);
        assert_eq!(item.id, common::hash_dir(&src).unwrap());
        std::fs::remove_dir_all(tmp).unwrap();
    }

    #[test]
    fn keeps_legacy_ids_until_a_visible_loose_file_changes() {
        let tmp = temp("legacy");
        let src = tmp.join("source");
        let root = tmp.join("lib");
        let manifest = br#"{"type":"scene","title":"Rain"}"#;
        std::fs::create_dir_all(&src).unwrap();
        std::fs::write(src.join(PKG), pkg(&[("scene.json", b"{}")], "PKGV0024")).unwrap();
        let legacy = common::hash_file(&src.join(PKG)).unwrap();
        let old_dir = root.join(&legacy).join(DIR);
        for dir in [&src, &old_dir] {
            std::fs::create_dir_all(dir.join("textures")).unwrap();
            std::fs::write(dir.join("project.json"), manifest).unwrap();
            std::fs::write(dir.join("scene.json"), b"{}").unwrap();
            std::fs::write(dir.join("textures/a.tex"), b"first").unwrap();
        }
        library::write_meta(&root.join(&legacy), &Item {
            id: legacy.clone(),
            name: "Renamed".into(),
            kind: Kind::Scene,
            file: format!("{DIR}/project.json"),
            ..Default::default()
        }).unwrap();
        let lib = Mutex::new(Library::open(root.clone()));
        std::fs::write(src.join("scene.json"), b"shadowed by the package").unwrap();
        let same = library::import(&lib, &src).unwrap();
        assert_eq!(same.id, legacy);
        assert_eq!(same.name, "Renamed");

        let extra = src.join("textures/a.tex");
        std::fs::write(&extra, b"second").unwrap();
        let changed = library::import(&lib, &src).unwrap();
        assert_ne!(changed.id, legacy);
        assert_eq!(changed.size, manifest.len() as u64 + 2 + 6);
        let extracted = root.join(&changed.id).join(DIR);
        assert_eq!(std::fs::read(extracted.join("textures/a.tex")).unwrap(), b"second");
        assert_eq!(std::fs::read(extracted.join("scene.json")).unwrap(), b"{}");
        assert_eq!(library::import(&lib, &src).unwrap().id, changed.id);
        std::fs::remove_file(extra).unwrap();
        let removed = library::import(&lib, &src).unwrap();
        assert_ne!(removed.id, changed.id);
        assert_ne!(removed.id, legacy);
        assert_eq!(removed.size, manifest.len() as u64 + 2);
        std::fs::remove_dir_all(tmp).unwrap();
    }

    #[test]
    fn imports_a_workshop_folder() {
        let tmp = temp("import");
        let src = tmp.join("1234");
        std::fs::create_dir_all(&src).unwrap();
        std::fs::write(src.join("project.json"), "\u{feff}{\"title\":\" Rain \",\"type\":\"Scene\",\"file\":\"scene.json\",\"preview\":\"preview.gif\"}").unwrap();
        std::fs::write(src.join("preview.gif"), b"GIF").unwrap();
        std::fs::write(src.join("scene.json"), b"replaced by the package").unwrap();
        std::fs::write(src.join(PKG), pkg(&[("scene.json", b"{}")], "PKGV0023")).unwrap();
        assert!(project(&src).is_some());

        let root = tmp.join("lib");
        let lib = Mutex::new(Library::open(root.clone()));
        let item = library::import(&lib, &src).unwrap();
        assert_eq!((item.kind, item.name.as_str()), (Kind::Scene, "Rain"));
        assert_eq!(item.preview.as_deref(), Some("scene/preview.gif"));
        assert_eq!(item.size, std::fs::metadata(src.join("project.json")).unwrap().len() + 3 + 2);
        assert!(root.join(&item.id).join("scene/scene.json").is_file());
        assert!(!root.join(&item.id).join("scene").join(PKG).exists());
        assert_eq!(Library::player_src(&item), format!("{}/scene/", item.id));
        assert!(Library::open(root).items.contains_key(&item.id));
        // Importing it again finds the same item.
        let again = library::import(&lib, &src).unwrap();
        assert_eq!(again.id, item.id);
        let _ = std::fs::remove_dir_all(&tmp);
    }
}
