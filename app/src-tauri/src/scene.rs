//! Wallpaper Engine scene wallpapers: a `scene.pkg` archive (or the same files loose) that describes
//! layers, effects and particles. They're unpacked into `<id>/scene/` and the player's WebGL
//! renderer (`app/ui/scene/`) does the rest. Stock shaders and effects aren't part of a wallpaper;
//! the renderer reads them from Wallpaper Engine's own install through `we-assets/` on `media://`.

use crate::common::{self, safe_path, Item, Kind};
use crate::library::Imported;
use serde::Deserialize;
use std::io;
use std::path::{Path, PathBuf};

/// Where the unpacked wallpaper lives inside its library folder.
pub const DIR: &str = "scene";
const PKG: &str = "scene.pkg";
/// More files than any real wallpaper; a bad archive shouldn't allocate without limit.
const MAX_FILES: u32 = 200_000;

fn invalid(msg: impl Into<String>) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, msg.into())
}

struct Reader<'a> {
    data: &'a [u8],
    at: usize,
}

impl Reader<'_> {
    fn u32(&mut self) -> io::Result<u32> {
        let b = self.data.get(self.at..self.at + 4).ok_or_else(|| invalid("pkg: truncated"))?;
        self.at += 4;
        Ok(u32::from_le_bytes(b.try_into().unwrap()))
    }

    fn string(&mut self) -> io::Result<String> {
        let n = self.u32()? as usize;
        let b = self.data.get(self.at..self.at + n).ok_or_else(|| invalid("pkg: truncated"))?;
        self.at += n;
        Ok(String::from_utf8_lossy(b).into_owned())
    }
}

/// Unpacks a `scene.pkg`: a `PKGV....` version string, a file table, then the files.
pub fn unpack(pkg: &Path, dest: &Path) -> io::Result<()> {
    let data = std::fs::read(pkg)?;
    let mut r = Reader { data: &data, at: 0 };
    if !r.string()?.starts_with("PKGV") {
        return Err(invalid("not a scene package"));
    }
    let count = r.u32()?;
    if count > MAX_FILES {
        return Err(invalid("pkg: too many files"));
    }
    let mut files = Vec::with_capacity(count as usize);
    for _ in 0..count {
        let (name, offset, len) = (r.string()?, r.u32()? as usize, r.u32()? as usize);
        files.push((name, offset, len));
    }
    let base = r.at;
    for (name, offset, len) in files {
        let path = safe_path(&name).ok_or_else(|| invalid(format!("pkg: bad file name {name}")))?;
        let start = base.checked_add(offset).ok_or_else(|| invalid("pkg: bad offset"))?;
        let bytes = start
            .checked_add(len)
            .and_then(|end| data.get(start..end))
            .ok_or_else(|| invalid(format!("pkg: {name} runs past the end")))?;
        let out = dest.join(path);
        if let Some(parent) = out.parent() {
            std::fs::create_dir_all(parent)?;
        }
        std::fs::write(out, bytes)?;
    }
    Ok(())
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

fn copy_tree(from: &Path, to: &Path) -> io::Result<u64> {
    std::fs::create_dir_all(to)?;
    let mut size = 0;
    for e in std::fs::read_dir(from)?.flatten() {
        let name = e.file_name();
        if name == PKG {
            continue;
        }
        let (src, dst) = (e.path(), to.join(name));
        // Windows already returned each entry's type with the directory listing.
        let folder = match e.file_type() {
            Ok(t) if !t.is_symlink() => t.is_dir(),
            _ => src.is_dir(),
        };
        if folder {
            size += copy_tree(&src, &dst)?;
        } else {
            size += std::fs::copy(&src, &dst)?;
        }
    }
    Ok(size)
}

fn folder_size(dir: &Path) -> u64 {
    let Ok(rd) = std::fs::read_dir(dir) else { return 0 };
    rd.flatten().map(|e| {
        e.metadata().map_or(0, |m| if m.is_dir() { folder_size(&e.path()) } else { m.len() })
    }).sum()
}

/// Copies a scene wallpaper into the library, unpacking its package over the loose files.
/// Blocking; the caller adds the result to the map.
pub fn import(
    root: &Path,
    src: &Path,
    meta: Project,
    existing: impl FnOnce(&str) -> Option<Item>,
) -> io::Result<Imported> {
    let pkg = src.join(PKG);
    let packaged = pkg.is_file();
    // Loose files are hashed together, so two scenes that share a project.json stay apart.
    let id = if packaged { common::hash_file(&pkg)? } else { common::hash_dir(src)? };
    if let Some(item) = existing(&id) {
        return Ok(Imported::Existing(item));
    }
    let dir = root.join(&id);
    let _ = std::fs::remove_dir_all(&dir);
    let out = dir.join(DIR);
    let result = (|| {
        let copied = copy_tree(src, &out)?;
        let size = if packaged {
            unpack(&pkg, &out)?;
            // The package can replace loose files, so count only the final contents.
            folder_size(&out)
        } else {
            copied
        };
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
