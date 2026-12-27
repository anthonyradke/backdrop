mod audio;
mod commands;
mod common;
mod config;
mod engine;
#[cfg(windows)]
mod instance;
mod library;
mod loopback;
mod media;
mod nowplaying;
mod platform;
mod rotation;
mod scene;
mod steamapi;
mod transcode;
mod update;
mod workshop;

use config::Config;
use engine::{DisplayView, PlayerParams};
use library::{ItemViews, Library, Views};
use serde::Serialize;
use serde_json::value::RawValue;
use std::collections::HashMap;
use std::io::Write;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{mpsc, Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};
use tauri::menu::{CheckMenuItem, Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::TrayIconBuilder;
use tauri::{AppHandle, Emitter, Manager, RunEvent, WebviewUrl, WebviewWindowBuilder, Wry};
use tauri_plugin_autostart::ManagerExt as _;

/// WebView2 options. Every webview in the app must use the same ones or WebView2 refuses to create
/// the second window. Autoplay with sound needs the policy flag; the occlusion flags stop WebView2
/// from deciding a wallpaper behind the desktop icons is hidden and throttling it.
#[cfg(windows)]
pub const WEBVIEW_ARGS: &str = "--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection,CalculateNativeWinOcclusion \
     --disable-backgrounding-occluded-windows --autoplay-policy=no-user-gesture-required";

static LOG_PATH: OnceLock<PathBuf> = OnceLock::new();

/// Appends a line to `backdrop.log` in the app data folder (kept under 1 MB).
pub fn log(msg: impl std::fmt::Display) {
    // eprintln! panics when stderr is a broken pipe, and release builds abort on panic.
    let _ = writeln!(std::io::stderr(), "[backdrop] {msg}");
    let Some(path) = LOG_PATH.get() else { return };
    if std::fs::metadata(path).map(|m| m.len() > 1 << 20).unwrap_or(false) {
        let _ = std::fs::rename(path, path.with_extension("log.old"));
    }
    if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(path) {
        let _ = writeln!(f, "{} {msg}", common::now());
    }
}

/// Runs `f` on the main (UI) thread and waits for the result. AppKit window calls must happen
/// there. Never call this from the main thread itself.
pub fn on_main<R: Send + 'static>(app: &AppHandle, f: impl FnOnce() -> R + Send + 'static) -> Option<R> {
    let (tx, rx) = mpsc::channel();
    app.run_on_main_thread(move || {
        let _ = tx.send(f());
    })
    .ok()?;
    rx.recv_timeout(Duration::from_secs(5)).ok()
}

pub struct Core {
    pub app: AppHandle,
    config_path: PathBuf,
    /// Ticks and state events share a snapshot without copying the rotation lists.
    pub config: Mutex<Arc<Config>>,
    pub library: Mutex<Library>,
    /// The library folder (never changes; `library.root` without the lock).
    pub root: PathBuf,
    /// Held for the whole of an import (see `library::import_into`).
    pub import_lock: Mutex<()>,
    pub manual_pause: AtomicBool,
    pub displays: Mutex<Vec<DisplayView>>,
    /// Window label -> what that player should show.
    pub players: Mutex<HashMap<String, PlayerParams>>,
    /// The loopback server: the player's fallback for video, and where HTML wallpapers run.
    pub loopback: Option<loopback::Loopback>,
    /// When the wallpaper last rotated (or the interval was changed).
    pub rotated_at: Mutex<Instant>,
    /// Workshop items subscribed from Backdrop that Steam hasn't finished downloading.
    pub workshop: Mutex<workshop::Store>,
    engine: Mutex<Option<mpsc::Sender<()>>>,
    tray: Mutex<Option<TrayItems>>,
}

struct TrayItems {
    menu: Menu<Wry>,
    /// "Update to Backdrop x.y.z", in the menu only while an update is waiting.
    update: MenuItem<Wry>,
    update_shown: bool,
    open: MenuItem<Wry>,
    pause: CheckMenuItem<Wry>,
    next: MenuItem<Wry>,
    quit: MenuItem<Wry>,
}

/// The UI language: the one chosen in Settings, else the system's when we have it, else English.
pub fn ui_language(chosen: &str) -> &'static str {
    let pick = |code: &str| -> Option<&'static str> {
        let code = code.to_ascii_lowercase();
        if code.starts_with("es") {
            Some("es")
        } else if code.starts_with("de") {
            Some("de")
        } else if code.starts_with("zh") {
            Some("zh-Hans")
        } else if code.starts_with("en") {
            Some("en")
        } else {
            None
        }
    };
    if !chosen.is_empty() {
        return pick(chosen).unwrap_or("en");
    }
    sys_locale::get_locales().find_map(|l| pick(&l)).unwrap_or("en")
}

/// Tray menu text for the update item; `{v}` is the new version.
fn tray_update_text(lang: &str) -> &'static str {
    match lang {
        "es" => "Actualizar a Backdrop {v}",
        "de" => "Auf Backdrop {v} aktualisieren",
        "zh-Hans" => "更新到 Backdrop {v}",
        _ => "Update to Backdrop {v}",
    }
}

/// Adds or removes the tray's update item to match what the last check found.
pub fn refresh_tray_update(app: &AppHandle) {
    let available = update::status(app).available;
    let core = app.state::<Core>();
    let lang = ui_language(&core.config.lock().unwrap().language);
    // Menu calls wait on the main thread, which may itself be waiting on this lock (tray clicks).
    let Some((menu, item, shown)) =
        core.tray.lock().unwrap().as_ref().map(|t| (t.menu.clone(), t.update.clone(), t.update_shown))
    else {
        return;
    };
    if let Some(v) = &available {
        let _ = item.set_text(tray_update_text(lang).replace("{v}", v));
    }
    if available.is_some() != shown {
        let done = if shown { menu.remove(&item) } else { menu.prepend(&item) };
        if done.is_ok() {
            if let Some(t) = core.tray.lock().unwrap().as_mut() {
                t.update_shown = !shown;
            }
        }
    }
}

/// Tray menu text: open, pause, next, quit.
fn tray_text(lang: &str) -> [&'static str; 4] {
    match lang {
        "es" => ["Abrir Backdrop", "Pausar fondos", "Siguiente fondo", "Salir de Backdrop"],
        "de" => ["Backdrop öffnen", "Hintergründe pausieren", "Nächstes Hintergrundbild", "Backdrop beenden"],
        "zh-Hans" => ["打开 Backdrop", "暂停壁纸", "下一张壁纸", "退出 Backdrop"],
        _ => ["Open Backdrop", "Pause wallpapers", "Next wallpaper", "Quit Backdrop"],
    }
}

/// Relabels the tray menu after the language changes.
pub fn translate_tray(app: &AppHandle) {
    let core = app.state::<Core>();
    let lang = ui_language(&core.config.lock().unwrap().language);
    let [open, pause, next, quit] = tray_text(lang);
    if let Some(t) = core.tray.lock().unwrap().as_ref() {
        let _ = t.open.set_text(open);
        let _ = t.pause.set_text(pause);
        let _ = t.next.set_text(next);
        let _ = t.quit.set_text(quit);
    };
    refresh_tray_update(app);
}

// Serialization and delivery can finish out of order on different worker threads.
// Number each snapshot before reading the fields it covers.
fn next_revision() -> u64 {
    static NEXT: AtomicU64 = AtomicU64::new(1);
    NEXT.fetch_add(1, Ordering::Relaxed)
}

#[derive(Serialize, Clone)]
struct ConfigView {
    revision: u64,
    config: Arc<Config>,
    lang: &'static str,
}

#[derive(Serialize, Clone)]
struct PlaybackView {
    revision: u64,
    displays: Vec<DisplayView>,
    paused: bool,
}

#[derive(Serialize, Clone)]
struct TransferView {
    revision: u64,
    converting: HashMap<String, u8>,
    downloads: HashMap<String, [u64; 2]>,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct StateView {
    revision: u64,
    config: Arc<Config>,
    displays: Vec<DisplayView>,
    items: ItemViews,
    paused: bool,
    platform: &'static str,
    library_dir: String,
    autostart: bool,
    version: &'static str,
    loopback: Option<String>,
    /// The language the UI should use (see `ui_language`).
    lang: &'static str,
    /// FFmpeg is installed, so videos WebView2 can't play can be converted (transcode.rs).
    ffmpeg: bool,
    /// winget is installing FFmpeg now.
    ffmpeg_installing: bool,
    /// Why the last FFmpeg install failed, with how to install it by hand.
    ffmpeg_error: Option<String>,
    /// Item id -> percent done, for conversions running now.
    converting: HashMap<String, u8>,
    workshop: WorkshopView,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct WorkshopView {
    /// Steam has a Wallpaper Engine workshop folder on this computer.
    steam: bool,
    /// Workshop ids waiting for Steam to download them.
    pending: Vec<String>,
    /// Workshop id -> library item id.
    in_library: Arc<RawValue>,
    hidden: workshop::Hidden,
    genres: &'static [&'static str],
    /// Workshop id -> [bytes downloaded, total] for downloads Backdrop started through Steam.
    progress: HashMap<String, [u64; 2]>,
}

impl Core {
    /// Wakes the engine so it applies changes now instead of on its next tick.
    pub fn poke(&self) {
        if let Some(tx) = self.engine.lock().unwrap().as_ref() {
            let _ = tx.send(());
        }
    }

    /// A change that also removes library items publishes its state after both edits.
    fn edit_config(&self, f: impl FnOnce(&mut Config)) {
        let mut c = self.config.lock().unwrap();
        f(Arc::make_mut(&mut c));
        config::save(&self.config_path, &c);
    }

    pub fn update_config(&self, f: impl FnOnce(&mut Config)) {
        self.edit_config(f);
        self.poke();
        // Settings, assignments and rotation edits don't change the library. The engine
        // sends the resulting display status separately once it applies the change.
        if self.app.get_webview_window("main").is_some() {
            let revision = next_revision();
            let config = self.config.lock().unwrap().clone();
            let view = ConfigView { revision, lang: ui_language(&config.language), config };
            let _ = self.app.emit_to("main", "config", view);
        }
    }

    pub fn set_paused(&self, paused: bool) {
        self.manual_pause.store(paused, Ordering::Relaxed);
        if let Some(t) = self.tray.lock().unwrap().as_ref() {
            let _ = t.pause.set_checked(paused);
        }
        self.poke();
        self.emit_playback();
    }

    /// Cover, focus and lock changes only affect the current displays. Keep the library
    /// out of these events, even when it contains thousands of wallpapers.
    pub fn emit_playback(&self) {
        if self.app.get_webview_window("main").is_some() {
            let view = PlaybackView {
                revision: next_revision(),
                displays: self.displays.lock().unwrap().clone(),
                paused: self.manual_pause.load(Ordering::Relaxed),
            };
            let _ = self.app.emit_to("main", "playback", view);
        }
    }

    pub fn emit_transfers(&self) {
        if self.app.get_webview_window("main").is_some() {
            let view = TransferView {
                revision: next_revision(),
                converting: transcode::progress(),
                downloads: steamapi::progress(),
            };
            let _ = self.app.emit_to("main", "transfers", view);
        }
    }

    pub fn state_view(&self) -> StateView {
        let revision = next_revision();
        let Views { items, in_library } = self.library.lock().unwrap().views();
        let config = self.config.lock().unwrap().clone();
        let (pending, hidden) = {
            let ws = self.workshop.lock().unwrap();
            (ws.pending().to_vec(), ws.hidden().clone())
        };
        StateView {
            revision,
            lang: ui_language(&config.language),
            ffmpeg: transcode::ffmpeg().is_some(),
            ffmpeg_installing: transcode::installing(),
            ffmpeg_error: transcode::install_error(),
            converting: transcode::progress(),
            config,
            displays: self.displays.lock().unwrap().clone(),
            items,
            paused: self.manual_pause.load(Ordering::Relaxed),
            platform: std::env::consts::OS,
            library_dir: self.root.to_string_lossy().into_owned(),
            autostart: self.app.autolaunch().is_enabled().unwrap_or(false),
            version: env!("CARGO_PKG_VERSION"),
            loopback: self.loopback.as_ref().map(|l| l.base.clone()),
            workshop: WorkshopView {
                steam: !workshop::content_dirs().is_empty(),
                pending,
                hidden,
                in_library,
                genres: workshop::GENRES,
                progress: steamapi::progress(),
            },
        }
    }

    /// Pushes the full state to the library window, if it's open.
    pub fn emit_state(&self) {
        if self.app.get_webview_window("main").is_some() {
            let _ = self.app.emit_to("main", "state", self.state_view());
        }
    }
}

pub fn show_main(app: &AppHandle) {
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.unminimize();
        let _ = w.show();
        let _ = w.set_focus();
        return;
    }
    let b = WebviewWindowBuilder::new(app, "main", WebviewUrl::App("index.html".into()))
        .title("Backdrop")
        .inner_size(1120.0, 740.0)
        .min_inner_size(780.0, 520.0)
        .theme(Some(tauri::Theme::Dark))
        .background_color(tauri::window::Color(10, 10, 10, 255));
    #[cfg(windows)]
    let b = b.decorations(false).additional_browser_args(WEBVIEW_ARGS);
    match b.build() {
        Ok(w) => {
            let _ = w.set_focus();
        }
        Err(e) => log(format!("could not open the library window: {e}")),
    }
}

fn build_tray(app: &AppHandle) -> tauri::Result<()> {
    let lang = ui_language(&app.state::<Core>().config.lock().unwrap().language);
    let [t_open, t_pause, t_next, t_quit] = tray_text(lang);
    let open = MenuItem::with_id(app, "open", t_open, true, None::<&str>)?;
    let pause = CheckMenuItem::with_id(app, "pause", t_pause, true, false, None::<&str>)?;
    let next = MenuItem::with_id(app, "next", t_next, true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", t_quit, true, None::<&str>)?;
    let update = MenuItem::with_id(app, "update", "", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&open, &pause, &next, &PredefinedMenuItem::separator(app)?, &quit])?;
    *app.state::<Core>().tray.lock().unwrap() =
        Some(TrayItems { menu: menu.clone(), update, update_shown: false, open, pause, next, quit });

    let icon = app.default_window_icon().cloned().expect("bundle icon");

    let tray = TrayIconBuilder::with_id("tray")
        .icon(icon)
        .tooltip("Backdrop")
        .menu(&menu)
        .on_menu_event(|app, e| match e.id.as_ref() {
            "open" => show_main(app),
            "pause" => {
                let core = app.state::<Core>();
                let now = !core.manual_pause.load(Ordering::Relaxed);
                core.set_paused(now);
            }
            "next" => rotation::trigger(app, rotation::Why::Manual),
            "update" => {
                let app = app.clone();
                tauri::async_runtime::spawn(async move {
                    let _ = update::install(&app).await;
                });
            }
            "quit" => app.exit(0),
            _ => {}
        })
        .on_tray_icon_event(|tray, e| {
            // Windows convention: left click opens the window, right click shows the menu.
            if let tauri::tray::TrayIconEvent::Click {
                button: tauri::tray::MouseButton::Left,
                button_state: tauri::tray::MouseButtonState::Up,
                ..
            } = e
            {
                show_main(tray.app_handle());
            }
        })
        .show_menu_on_left_click(false);
    tray.build(app)?;
    Ok(())
}

pub fn run() {
    let args: Vec<String> = std::env::args().collect();
    if args.get(1).is_some_and(|a| a == steamapi::HELPER_ARG) {
        std::process::exit(steamapi::helper(args.get(2).map(String::as_str)));
    }
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_autostart::init(
            tauri_plugin_autostart::MacosLauncher::LaunchAgent,
            Some(vec!["--hidden"]),
        ))
        .register_asynchronous_uri_scheme_protocol("media", |ctx, req, responder| {
            // Share the blocking pool across chunks. Limit parallel body allocations without
            // blocking the WebView thread or competing for the library lock.
            static READS: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(4);
            let root = ctx.app_handle().state::<Core>().root.clone();
            tauri::async_runtime::spawn(async move {
                let Ok(permit) = READS.acquire().await else { return };
                tauri::async_runtime::spawn_blocking(move || {
                    let _permit = permit;
                    responder.respond(media::handle(&root, &req));
                });
            });
        })
        .setup(|app| {
            let handle = app.handle().clone();
            let data = app.path().app_data_dir()?;
            std::fs::create_dir_all(&data)?;
            let _ = LOG_PATH.set(data.join("backdrop.log"));
            log(format!("starting {} on {}", env!("CARGO_PKG_VERSION"), std::env::consts::OS));

            let config_path = data.join("config.json");
            let config = config::load(&config_path);
            let library = Library::open(data.join("library"));
            let loopback = loopback::start(library.root.clone());
            app.manage(Core {
                app: handle.clone(),
                root: library.root.clone(),
                config_path,
                config: Mutex::new(Arc::new(config)),
                library: Mutex::new(library),
                import_lock: Mutex::new(()),
                manual_pause: AtomicBool::new(false),
                displays: Mutex::new(vec![]),
                players: Mutex::new(HashMap::new()),
                loopback,
                rotated_at: Mutex::new(Instant::now()),
                workshop: Mutex::new(workshop::Store::load(data.join("workshop.json"))),
                engine: Mutex::new(None),
                tray: Mutex::new(None),
            });

            update::init(&handle);
            build_tray(&handle)?;
            let tx = engine::spawn(handle.clone());
            *app.state::<Core>().engine.lock().unwrap() = Some(tx);
            workshop::spawn(handle.clone());

            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::get_state,
            commands::import_paths,
            commands::pick_files,
            commands::save_thumb,
            commands::rename_item,
            commands::delete_items,
            commands::set_wallpaper,
            commands::cursor_position,
            commands::audio_spectrum,
            commands::now_playing,
            commands::span_wallpaper,
            commands::clear_wallpaper,
            commands::update_settings,
            commands::set_paused,
            commands::set_autostart,
            commands::open_library_dir,
            commands::player_init,
            commands::player_log,
            commands::player_stats,
            commands::set_in_rotation,
            commands::set_in_display_rotation,
            commands::set_schedule,
            commands::set_app_rules,
            commands::running_apps,
            commands::convert_video,
            commands::install_ffmpeg,
            commands::open_ffmpeg_download,
            commands::next_wallpaper,
            commands::save_frame,
            commands::reset_settings,
            commands::item_properties,
            commands::set_item_properties,
            commands::workshop_browse,
            commands::workshop_subscribed,
            commands::workshop_subscribe,
            commands::workshop_open,
            commands::workshop_open_steam,
            commands::workshop_add,
            commands::workshop_hide,
            commands::workshop_unhide_all,
            commands::update_state,
            commands::check_update,
            commands::install_update,
        ])
        .build(tauri::generate_context!())
        .expect("error while building backdrop");

    // Claim the session before setup touches the library. The Steam helper bypasses this.
    #[cfg(windows)]
    let mut activations = instance::start(&app.config().identifier).expect("registering Backdrop in this session");
    #[cfg(windows)]
    if activations.is_none() {
        app.cleanup_before_exit();
        return;
    }

    let mut hidden = args.iter().any(|a| a == "--hidden");
    app.run(move |app, event| match event {
        RunEvent::Ready => {
            // GTK forwards subsequent launches as another Ready event.
            #[cfg(windows)]
            if let Some(mut requests) = activations.take() {
                // A launch during setup overrides --hidden. Later launches must enter
                // through the event queue, outside WebView2's nested message loops.
                if requests.try_recv().is_ok() {
                    hidden = false;
                }
                let handle = app.clone();
                tauri::async_runtime::spawn(async move {
                    while requests.recv().await.is_some() {
                        let app = handle.clone();
                        if handle.run_on_main_thread(move || show_main(&app)).is_err() {
                            break;
                        }
                    }
                });
            }
            if !hidden {
                show_main(app);
            }
            hidden = false;
        }
        // Windows closing (including the last one) never quits; only the tray's Quit does.
        RunEvent::ExitRequested { code: None, api, .. } => api.prevent_exit(),
        RunEvent::Exit => {
            log("exiting");
            transcode::stop_all();
            platform::cleanup(app);
            #[cfg(windows)]
            instance::stop();
        }
        _ => {}
    });
}

#[cfg(test)]
mod tests {
    /// build.rs gives every command a permission; one missing there is refused at runtime.
    #[test]
    fn every_command_has_a_permission() {
        let names = |src: &str, start: &str, end: &str, prefix: &str| -> Vec<String> {
            let body = &src[src.find(start).unwrap()..];
            let body = &body[..body.find(end).unwrap()];
            let mut v: Vec<String> = body
                .lines()
                .filter_map(|l| l.trim().strip_prefix(prefix))
                .map(|l| l.trim_end_matches([',', '"']).to_string())
                .collect();
            v.sort();
            v
        };
        let handler = names(include_str!("lib.rs"), "generate_handler![", "])", "commands::");
        let manifest = names(include_str!("../build.rs"), "COMMANDS: &[&str] = &[", "];", "\"");
        assert!(!handler.is_empty());
        assert_eq!(handler, manifest);
        let caps = include_str!("../capabilities/main.json");
        for c in &handler {
            assert!(caps.contains(&format!("\"allow-{}\"", c.replace('_', "-"))), "main.json lacks {c}");
        }
    }
}
