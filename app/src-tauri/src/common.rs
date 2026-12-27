//! Library item types and file helpers.

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::io::Read;
use std::path::{Component, Path, PathBuf};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Kind {
    #[default]
    Video,
    Image,
    /// A zip with an `index.html` (HTML/canvas/WebGL wallpaper).
    Web,
    /// A Wallpaper Engine scene, unpacked into `scene/` (see scene.rs).
    Scene,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct Item {
    /// First 16 hex chars of the file's SHA-256, so importing the same file twice gives the same id.
    pub id: String,
    pub name: String,
    pub kind: Kind,
    /// File name inside the item folder, e.g. `media.mp4` or `wallpaper.zip`.
    pub file: String,
    pub size: u64,
    #[serde(default)]
    pub width: Option<u32>,
    #[serde(default)]
    pub height: Option<u32>,
    /// Video codec in ffprobe-style names (`h264`, `hevc`, `av1`, `vp9`, `prores`, ...), when known.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub codec: Option<String>,
    /// Frames per second, when known.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fps: Option<f64>,
    /// Unix seconds.
    pub added: i64,
    #[serde(default)]
    pub tags: Vec<String>,
    /// Steam Workshop id, for wallpapers that came from the Wallpaper Engine workshop.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workshop: Option<String>,
    /// Picture to make the thumbnail from when the wallpaper itself can't be decoded for one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub preview: Option<String>,
    /// Values the user picked for the wallpaper's own properties (its project.json's
    /// `general.properties`), by property name. Unset ones keep the wallpaper's defaults.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub properties: BTreeMap<String, serde_json::Value>,
    /// Last Workshop download, in Unix seconds, for single files and older libraries.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_mtime: Option<i64>,
    /// Directory entry names, sizes and modification times, including loose scene assets.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_files: Option<String>,
    /// What the wallpaper costs to show, as the player last measured it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cost: Option<Cost>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Level {
    Light,
    Medium,
    Heavy,
}

/// A player's measurement of a wallpaper.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Cost {
    pub level: Level,
    /// Main-thread milliseconds per frame (scenes), or per second of busy work (HTML).
    pub ms: f64,
    /// Frames drawn per second.
    pub fps: f64,
    /// Share of video frames dropped, 0-1.
    #[serde(default)]
    pub dropped: f64,
}

impl Cost {
    /// Compare scenes to their configured rate. Deliberately limiting one to 15 fps shouldn't
    /// count as falling behind. Pages report long tasks, videos report dropped frames.
    pub fn rate(kind: Kind, ms: f64, fps: f64, dropped: f64, scene_fps: u8) -> Cost {
        let level = match kind {
            Kind::Scene if ms > 8.0 || fps < f64::from(scene_fps) * 0.8 => Level::Heavy,
            Kind::Scene if ms > 3.0 => Level::Medium,
            Kind::Web if ms > 200.0 || fps < 24.0 => Level::Heavy,
            Kind::Web if ms > 50.0 => Level::Medium,
            Kind::Video | Kind::Image if dropped > 0.05 => Level::Heavy,
            Kind::Video | Kind::Image if dropped > 0.01 => Level::Medium,
            _ => Level::Light,
        };
        let round = |v: f64| (v * 10.0).round() / 10.0;
        Cost { level, ms: round(ms), fps: round(fps), dropped: (dropped * 1000.0).round() / 1000.0 }
    }
}

pub const VIDEO_EXTS: &[&str] = &["mp4", "m4v", "mov", "webm", "mkv"];
pub const IMAGE_EXTS: &[&str] = &["jpg", "jpeg", "png", "webp", "gif", "bmp", "avif", "heic"];
pub const WEB_EXTS: &[&str] = &["zip", "html", "htm"];

pub fn kind_for_ext(ext: &str) -> Option<Kind> {
    let ext = ext.to_ascii_lowercase();
    if VIDEO_EXTS.contains(&ext.as_str()) {
        Some(Kind::Video)
    } else if IMAGE_EXTS.contains(&ext.as_str()) {
        Some(Kind::Image)
    } else if WEB_EXTS.contains(&ext.as_str()) {
        Some(Kind::Web)
    } else {
        None
    }
}

/// The stored file name for an item: `media.<ext>` for video/images, `wallpaper.zip` for web.
pub fn stored_name(kind: Kind, ext: &str) -> String {
    match kind {
        Kind::Web => "wallpaper.zip".into(),
        _ => format!("media.{}", ext.to_ascii_lowercase()),
    }
}

/// Item ids are lowercase hex; anything else is rejected before it touches the filesystem.
pub fn valid_id(id: &str) -> bool {
    id.len() == 16 && id.bytes().all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
}

/// A relative file name from a downloaded wallpaper or archive (`/` or `\\` separated), as a path
/// that stays inside the folder it belongs to. Absolute paths, drive letters, UNC shares (which
/// Windows would connect to) and `..` are refused; empty and `.` parts are skipped.
pub fn safe_path(name: &str) -> Option<PathBuf> {
    if name.is_empty() || name.contains(':') || name.contains('\0') || name.starts_with(['/', '\\']) {
        return None;
    }
    let mut out = PathBuf::new();
    for part in name.split(['/', '\\']) {
        if part.is_empty() || part == "." {
            continue;
        }
        let mut c = Path::new(part).components();
        match (c.next(), c.next()) {
            (Some(Component::Normal(p)), None) => out.push(p),
            _ => return None,
        }
    }
    (!out.as_os_str().is_empty()).then_some(out)
}

pub fn id_from_digest(digest: &[u8]) -> String {
    digest.iter().take(8).map(|b| format!("{b:02x}")).collect()
}

pub fn hash_file(path: &Path) -> std::io::Result<String> {
    hash_reader(std::fs::File::open(path)?)
}

pub fn hash_reader(mut f: impl Read) -> std::io::Result<String> {
    let mut h = Sha256::new();
    let mut buf = vec![0u8; 1 << 20];
    loop {
        let n = f.read(&mut buf)?;
        if n == 0 {
            break;
        }
        h.update(&buf[..n]);
    }
    Ok(id_from_digest(&h.finalize()))
}

/// Like `hash_file`, for a folder: every file's path and contents, in a fixed order.
pub fn hash_dir(dir: &Path) -> std::io::Result<String> {
    hash_dir_where(dir, |_| true)
}

pub fn hash_dir_where(dir: &Path, include: impl Fn(&Path) -> bool) -> std::io::Result<String> {
    let mut files = vec![];
    let mut stack = vec![dir.to_path_buf()];
    while let Some(d) = stack.pop() {
        for e in std::fs::read_dir(&d)? {
            let e = e?;
            let t = e.file_type()?;
            let path = e.path();
            if t.is_dir() || (t.is_symlink() && path.is_dir()) {
                stack.push(path);
            } else if include(path.strip_prefix(dir).unwrap_or(&path)) {
                files.push(path);
            }
        }
    }
    files.sort();
    let mut h = Sha256::new();
    let mut buf = vec![0u8; 1 << 20];
    for p in files {
        let rel = p.strip_prefix(dir).unwrap_or(&p).to_string_lossy().replace('\\', "/");
        h.update(rel.as_bytes());
        h.update([0]);
        let mut f = std::fs::File::open(&p)?;
        loop {
            let n = f.read(&mut buf)?;
            if n == 0 {
                break;
            }
            h.update(&buf[..n]);
        }
        h.update([0]);
    }
    Ok(id_from_digest(&h.finalize()))
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DownloadStamp {
    pub mtime: i64,
    pub files: Option<String>,
}

impl DownloadStamp {
    pub fn apply(&self, item: &mut Item) {
        item.source_mtime = Some(self.mtime);
        item.source_files.clone_from(&self.files);
    }
}

/// A removed or replaced asset can leave the newest timestamp unchanged. Record a
/// directory's metadata in stable order without opening its files on every sync.
pub fn download_stamp(path: &Path) -> Option<DownloadStamp> {
    let time = |m: &std::fs::Metadata| m.modified().ok()?.duration_since(std::time::UNIX_EPOCH).ok();
    let meta = std::fs::metadata(path).ok()?;
    if meta.is_file() {
        return Some(DownloadStamp { mtime: time(&meta)?.as_secs() as i64, files: None });
    }
    let mut newest = None;
    let mut files = Vec::new();
    let mut stack = vec![path.to_path_buf()];
    while let Some(d) = stack.pop() {
        for e in std::fs::read_dir(&d).ok()? {
            let e = e.ok()?;
            let meta = e.metadata().ok()?;
            if meta.is_dir() {
                stack.push(e.path());
            } else {
                let t = time(&meta)?;
                newest = newest.max(Some(t.as_secs() as i64));
                files.push((e.path(), meta.len(), t.as_nanos()));
            }
        }
    }
    files.sort_unstable();
    let mut h = Sha256::new();
    for (p, len, modified) in files {
        h.update(p.strip_prefix(path).ok()?.as_os_str().as_encoded_bytes());
        h.update([0]);
        h.update(len.to_le_bytes());
        h.update(modified.to_le_bytes());
    }
    Some(DownloadStamp { mtime: newest?, files: Some(id_from_digest(&h.finalize())) })
}

/// A display name from a file name: "my_cool-loop.mp4" -> "my cool loop".
pub fn name_from_file(file_name: &str) -> String {
    let stem = Path::new(file_name)
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or(file_name);
    let name: String = stem
        .chars()
        .map(|c| if c == '_' || c == '-' { ' ' } else { c })
        .collect();
    let name = name.split_whitespace().collect::<Vec<_>>().join(" ");
    if name.is_empty() {
        "Untitled".into()
    } else {
        name
    }
}

/// Writes a file so a crash or power cut leaves either the old contents or the new, never a mix:
/// a temporary file next to it is flushed to disk, then renamed over it.
pub fn write_atomic(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    use std::io::Write;
    let mut tmp = path.as_os_str().to_owned();
    tmp.push(".tmp");
    let tmp = PathBuf::from(tmp);
    let mut f = std::fs::File::create(&tmp)?;
    f.write_all(bytes)?;
    f.sync_all()?;
    drop(f);
    std::fs::rename(&tmp, path)
}

/// Reads a JSON settings file, keeping every field it can. A field that doesn't parse (say, a value
/// a newer version wrote) falls back to its default instead of taking the whole file with it, and
/// the file is copied to `<name>.bad` so nothing is lost for good.
pub fn load_json<T: Default + serde::Serialize + serde::de::DeserializeOwned>(path: &Path) -> T {
    let Ok(bytes) = std::fs::read(path) else { return T::default() };
    if let Ok(v) = serde_json::from_slice::<T>(&bytes) {
        return v;
    }
    let keep_bad = || {
        let mut bad = path.as_os_str().to_owned();
        bad.push(".bad");
        let _ = std::fs::copy(path, PathBuf::from(bad));
    };
    let Ok(serde_json::Value::Object(saved)) = serde_json::from_slice::<serde_json::Value>(&bytes) else {
        crate::log(format!("{} isn't valid JSON; starting from defaults (the old file is kept as .bad)", path.display()));
        keep_bad();
        return T::default();
    };
    let mut merged = serde_json::to_value(T::default()).unwrap_or_default();
    let mut dropped = vec![];
    for (k, v) in saved {
        let before = merged.clone();
        merged[&k] = v;
        if serde_json::from_value::<T>(merged.clone()).is_err() {
            merged = before;
            dropped.push(k);
        }
    }
    crate::log(format!("{}: couldn't read {dropped:?}, using defaults for those (the old file is kept as .bad)", path.display()));
    keep_bad();
    serde_json::from_value(merged).unwrap_or_default()
}

pub fn now() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

/// Codecs the WebView2 player on Windows can't decode.
pub fn windows_cant_play(codec: &str) -> bool {
    matches!(codec, "hevc" | "prores")
}

/// Reads the first video track's codec from an MP4/MOV file without ffmpeg, by walking the box
/// tree down to the sample description (`moov/trak/mdia/minf/stbl/stsd`). Returns ffprobe-style names.
pub fn mp4_codec(path: &Path) -> Option<String> {
    use std::io::{Seek, SeekFrom};
    let mut f = std::fs::File::open(path).ok()?;
    let len = f.metadata().ok()?.len();

    // Returns (box type, payload start, payload end) for each child box in [start, end).
    fn children(f: &mut std::fs::File, start: u64, end: u64) -> Option<Vec<([u8; 4], u64, u64)>> {
        let mut out = vec![];
        let mut pos = start;
        while pos + 8 <= end && out.len() < 512 {
            f.seek(SeekFrom::Start(pos)).ok()?;
            let mut h = [0u8; 8];
            f.read_exact(&mut h).ok()?;
            let mut size = u32::from_be_bytes([h[0], h[1], h[2], h[3]]) as u64;
            let kind = [h[4], h[5], h[6], h[7]];
            let mut header = 8;
            if size == 1 {
                let mut big = [0u8; 8];
                f.read_exact(&mut big).ok()?;
                size = u64::from_be_bytes(big);
                header = 16;
            } else if size == 0 {
                size = end - pos;
            }
            // Sizes come from the file, so they're added with overflow in mind.
            let Some(box_end) = pos.checked_add(size) else { break };
            if size < header || box_end > end {
                break;
            }
            out.push((kind, pos + header, box_end));
            pos = box_end;
        }
        Some(out)
    }
    fn find(f: &mut std::fs::File, start: u64, end: u64, kind: &[u8; 4]) -> Option<(u64, u64)> {
        children(f, start, end)?.into_iter().find(|(k, _, _)| k == kind).map(|(_, a, b)| (a, b))
    }

    let (ms, me) = find(&mut f, 0, len, b"moov")?;
    for (kind, ts, te) in children(&mut f, ms, me)? {
        if &kind != b"trak" {
            continue;
        }
        let Some((ds, de)) = find(&mut f, ts, te, b"mdia") else { continue };
        // Only video tracks: the handler type in `hdlr` is `vide`.
        let Some((hs, _)) = find(&mut f, ds, de, b"hdlr") else { continue };
        f.seek(SeekFrom::Start(hs + 8)).ok()?;
        let mut handler = [0u8; 4];
        f.read_exact(&mut handler).ok()?;
        if &handler != b"vide" {
            continue;
        }
        let (is, ie) = find(&mut f, ds, de, b"minf")?;
        let (ss, se) = find(&mut f, is, ie, b"stbl")?;
        let (ds2, _) = find(&mut f, ss, se, b"stsd")?;
        // stsd: version/flags (4), entry count (4), then the first entry: size (4), format (4).
        f.seek(SeekFrom::Start(ds2 + 12)).ok()?;
        let mut fourcc = [0u8; 4];
        f.read_exact(&mut fourcc).ok()?;
        let name = match &fourcc {
            b"avc1" | b"avc3" => "h264",
            b"hvc1" | b"hev1" | b"dvh1" | b"dvhe" => "hevc",
            b"av01" => "av1",
            b"vp09" => "vp9",
            b"vp08" => "vp8",
            b"apch" | b"apcn" | b"apcs" | b"apco" | b"ap4h" | b"ap4x" => "prores",
            b"mp4v" => "mpeg4",
            _ => return Some(String::from_utf8_lossy(&fourcc).trim().to_ascii_lowercase()),
        };
        return Some(name.into());
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    fn bx(kind: &[u8; 4], body: &[u8]) -> Vec<u8> {
        let mut v = ((body.len() + 8) as u32).to_be_bytes().to_vec();
        v.extend_from_slice(kind);
        v.extend_from_slice(body);
        v
    }

    #[test]
    fn mp4_codecs() {
        let track = |handler: &[u8; 4], fourcc: &[u8; 4]| {
            let mut hdlr = vec![0u8; 8];
            hdlr.extend_from_slice(handler);
            hdlr.extend_from_slice(&[0u8; 12]);
            let mut stsd = vec![0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 16];
            stsd.extend_from_slice(fourcc);
            stsd.extend_from_slice(&[0u8; 8]);
            let stbl = bx(b"stbl", &bx(b"stsd", &stsd));
            let minf = bx(b"minf", &stbl);
            let mdia = bx(b"mdia", &[bx(b"hdlr", &hdlr), minf].concat());
            bx(b"trak", &mdia)
        };
        let moov = bx(b"moov", &[bx(b"mvhd", &[0u8; 20]), track(b"soun", b"mp4a"), track(b"vide", b"hvc1")].concat());
        let file = [bx(b"ftyp", b"isom\0\0\0\0"), bx(b"mdat", &[1, 2, 3]), moov].concat();
        let p = std::env::temp_dir().join(format!("backdrop-mp4-{}.mp4", std::process::id()));
        std::fs::write(&p, file).unwrap();
        assert_eq!(mp4_codec(&p).as_deref(), Some("hevc"));
        std::fs::write(&p, b"not an mp4 at all").unwrap();
        assert_eq!(mp4_codec(&p), None);
        let _ = std::fs::remove_file(&p);
        assert!(windows_cant_play("hevc") && !windows_cant_play("h264"));
    }

    #[test]
    fn kinds() {
        assert_eq!(kind_for_ext("MP4"), Some(Kind::Video));
        assert_eq!(kind_for_ext("gif"), Some(Kind::Image));
        assert_eq!(kind_for_ext("zip"), Some(Kind::Web));
        assert_eq!(kind_for_ext("exe"), None);
    }

    #[test]
    fn ids() {
        assert!(valid_id("0123456789abcdef"));
        assert!(!valid_id("0123456789ABCDEF"));
        assert!(!valid_id("../../etc/passwd"));
        assert_eq!(id_from_digest(&[0xab; 32]), "abababababababab");
    }

    #[test]
    fn settings_survive_a_bad_field() {
        #[derive(Default, Serialize, Deserialize, PartialEq, Debug)]
        #[serde(default)]
        struct S {
            a: u32,
            b: Kind2,
            c: String,
        }
        #[derive(Default, Serialize, Deserialize, PartialEq, Debug)]
        #[serde(rename_all = "lowercase")]
        enum Kind2 {
            #[default]
            One,
            Two,
        }
        let dir = std::env::temp_dir().join(format!("backdrop-json-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let p = dir.join("s.json");
        write_atomic(&p, br#"{"a": 3, "b": "three", "c": "kept"}"#).unwrap();
        assert_eq!(load_json::<S>(&p), S { a: 3, b: Kind2::One, c: "kept".into() });
        assert!(dir.join("s.json.bad").is_file());
        write_atomic(&p, br#"{"a": 4, "b": "two"}"#).unwrap();
        assert_eq!(load_json::<S>(&p), S { a: 4, b: Kind2::Two, c: String::new() });
        write_atomic(&p, b"{not json").unwrap();
        assert_eq!(load_json::<S>(&p), S::default());
        assert_eq!(load_json::<S>(&dir.join("missing.json")), S::default());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn newest_file_time() {
        let dir = std::env::temp_dir().join(format!("backdrop-mtime-{}", std::process::id()));
        std::fs::create_dir_all(dir.join("sub")).unwrap();
        let old = std::fs::File::create(dir.join("a")).unwrap();
        old.set_modified(std::time::UNIX_EPOCH + std::time::Duration::from_secs(1000)).unwrap();
        let new = std::fs::File::create(dir.join("sub").join("b")).unwrap();
        new.set_modified(std::time::UNIX_EPOCH + std::time::Duration::from_secs(5000)).unwrap();
        drop((old, new));
        let first = download_stamp(&dir).unwrap();
        assert_eq!(first.mtime, 5000);
        assert_eq!(download_stamp(&dir.join("a")), Some(DownloadStamp { mtime: 1000, files: None }));
        assert_eq!(download_stamp(&dir.join("missing")), None);
        assert_eq!(download_stamp(&dir).unwrap(), first);
        std::fs::remove_file(dir.join("a")).unwrap();
        let removed = download_stamp(&dir).unwrap();
        assert_eq!(removed.mtime, first.mtime);
        assert_ne!(removed.files, first.files);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn cost_levels() {
        assert_eq!(Cost::rate(Kind::Scene, 1.5, 30.0, 0.0, 30).level, Level::Light);
        assert_eq!(Cost::rate(Kind::Scene, 5.0, 30.0, 0.0, 30).level, Level::Medium);
        assert_eq!(Cost::rate(Kind::Scene, 2.0, 15.0, 0.0, 30).level, Level::Heavy);
        assert_eq!(Cost::rate(Kind::Scene, 2.0, 15.0, 0.0, 15).level, Level::Light);
        assert_eq!(Cost::rate(Kind::Scene, 2.0, 10.0, 0.0, 15).level, Level::Heavy);
        assert_eq!(Cost::rate(Kind::Web, 300.0, 60.0, 0.0, 15).level, Level::Heavy);
        assert_eq!(Cost::rate(Kind::Video, 0.0, 30.0, 0.02, 60).level, Level::Medium);
    }

    #[test]
    fn safe_paths() {
        assert_eq!(safe_path("a/b.mp4"), Some(PathBuf::from("a").join("b.mp4")));
        assert_eq!(safe_path("a\\b.mp4"), Some(PathBuf::from("a").join("b.mp4")));
        assert_eq!(safe_path("./a..b.mp4"), Some(PathBuf::from("a..b.mp4")));
        for bad in ["", "/etc/hostname", "\\\\host\\share\\a.mp4", "\\x.mp4", "C:\\x.mp4", "c:x", "a/../../b", "..", "a\0b", "./"] {
            assert_eq!(safe_path(bad), None, "{bad:?}");
        }
    }

    #[test]
    fn names() {
        assert_eq!(name_from_file("my_cool-loop.mp4"), "my cool loop");
        assert_eq!(name_from_file(".mp4"), ".mp4");
    }
}

pub mod pack {
    //! Web wallpapers travel as a zip with an `index.html` at the root (or inside one top folder).

    use std::fs::File;
    use std::io::{self, Write};
    use std::path::{Path, PathBuf};
    use zip::write::SimpleFileOptions;

    fn io_err<E: std::fmt::Display>(e: E) -> io::Error {
        io::Error::other(e.to_string())
    }

    /// Wraps a single HTML file as `index.html` inside a zip.
    pub fn zip_html(html: &Path, out: &Path) -> io::Result<()> {
        let data = std::fs::read(html)?;
        let mut z = zip::ZipWriter::new(File::create(out)?);
        z.start_file("index.html", SimpleFileOptions::default()).map_err(io_err)?;
        z.write_all(&data)?;
        z.finish().map_err(io_err)?;
        Ok(())
    }

    /// Zips a folder (which must contain `index.html`).
    pub fn zip_dir(dir: &Path, out: &Path) -> io::Result<()> {
        if !dir.join("index.html").is_file() {
            return Err(io::Error::new(io::ErrorKind::InvalidInput, "folder has no index.html"));
        }
        let mut z = zip::ZipWriter::new(File::create(out)?);
        let opts = SimpleFileOptions::default();
        let mut stack = vec![dir.to_path_buf()];
        let mut files: Vec<PathBuf> = Vec::new();
        while let Some(d) = stack.pop() {
            for e in std::fs::read_dir(&d)? {
                let p = e?.path();
                if p.is_dir() {
                    stack.push(p);
                } else {
                    files.push(p);
                }
            }
        }
        // Sorted so the same folder always produces the same zip (and so the same id).
        files.sort();
        for p in files {
            let rel = p.strip_prefix(dir).map_err(io_err)?;
            let name = rel.to_string_lossy().replace('\\', "/");
            z.start_file(name, opts).map_err(io_err)?;
            io::copy(&mut File::open(&p)?, &mut z)?;
        }
        z.finish().map_err(io_err)?;
        Ok(())
    }

    /// Extracts a wallpaper zip into `dest`, flattening a single top-level folder. Returns an error
    /// if there is no `index.html`.
    pub fn extract(zip_path: &Path, dest: &Path) -> io::Result<()> {
        let mut z = zip::ZipArchive::new(File::open(zip_path)?).map_err(io_err)?;
        // Names that don't decode are left out, here and below.
        let names: Vec<String> = z.file_names().filter_map(|n| n.ok().map(String::from)).collect();
        let prefix = if names.iter().any(|n| n == "index.html") {
            String::new()
        } else {
            let top = names
                .iter()
                .find(|n| n.ends_with("/index.html") && n.matches('/').count() == 1)
                .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidData, "zip has no index.html"))?;
            top.trim_end_matches("index.html").to_string()
        };
        let _ = std::fs::remove_dir_all(dest);
        std::fs::create_dir_all(dest)?;
        for i in 0..z.len() {
            let mut f = z.by_index(i).map_err(io_err)?;
            if f.is_dir() || f.enclosed_name().is_none() {
                continue;
            }
            // Checked after the top folder is stripped: `top/../x` stays inside the archive but
            // would land outside `dest`.
            let Ok(name) = f.name() else { continue };
            let Some(rel) = name.strip_prefix(prefix.as_str()).and_then(super::safe_path) else { continue };
            let out = dest.join(rel);
            if let Some(parent) = out.parent() {
                std::fs::create_dir_all(parent)?;
            }
            io::copy(&mut f, &mut File::create(&out)?)?;
        }
        Ok(())
    }

    #[cfg(test)]
    mod tests {
        use super::*;
        use zip::write::SimpleFileOptions;

        #[test]
        fn extract_keeps_entries_inside_dest() {
            let tmp = std::env::temp_dir().join(format!("backdrop-zip-{}", std::process::id()));
            let _ = std::fs::remove_dir_all(&tmp);
            std::fs::create_dir_all(&tmp).unwrap();
            let zip = tmp.join("w.zip");
            let mut z = zip::ZipWriter::new(File::create(&zip).unwrap());
            for name in ["top/index.html", "top/js/a.js", "top/../planted.txt", "top/a\\..\\..\\evil.txt", "other/x.txt"] {
                z.start_file(name, SimpleFileOptions::default()).unwrap();
                z.write_all(b"x").unwrap();
            }
            z.finish().unwrap();
            let dest = tmp.join("item").join("web");
            extract(&zip, &dest).unwrap();
            assert!(dest.join("index.html").is_file() && dest.join("js").join("a.js").is_file());
            assert!(!tmp.join("item").join("planted.txt").exists());
            assert!(!tmp.join("item").join("evil.txt").exists() && !tmp.join("evil.txt").exists());
            assert!(!dest.join("x.txt").exists());
            let _ = std::fs::remove_dir_all(&tmp);
        }
    }
}
