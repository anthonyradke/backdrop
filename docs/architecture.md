# Architecture

How Backdrop puts a player behind the desktop icons, renders Wallpaper Engine scenes and talks to Steam. The
[README](../README.md#how-it-works) has the overview.

## Players and the engine loop

Each display showing a moving wallpaper gets one borderless WebView window that plays it with hardware
video decoding. A spanned wallpaper gets a single window over the rectangle around all displays, so it
needs one decoder and stays in sync across them. A one-second engine loop (`engine.rs`) assigns players to
displays, applies native image wallpapers, and handles pausing. With app rules set, it also lists the
running programs every three seconds (a ToolHelp snapshot) and pauses or mutes the players while a
listed one runs.

The engine takes a shared configuration snapshot and looks up only the items assigned to connected
displays. It skips checks for moving wallpapers when every display uses a native image. A single
window scan checks coverage across the active displays. Changes to pause or display status send a
small `playback` event to the library window. The `transfers` event carries Steam download and
conversion progress. The `config` event carries settings, assignments, rotation lists and the
UI language without resending wallpaper metadata. Snapshot sequence numbers let the window
preserve newer partial updates when a full library snapshot arrives late.

## Library window

Large libraries read metadata in short batches on up to eight threads. A start in the tray defers
thumbnail and poster checks until the first library view. The native index keeps an ordered
collection of serialized item rows. An edit invalidates just its
row and a change to a Workshop link invalidates the Workshop lookup. Unchanged state events reuse
the same snapshot. Bulk imports report progress in batches. When the library window saves a preview,
it updates that item's dimensions and images locally.

`library.js` indexes IDs, rotation membership, live displays and search text. The grid mounts visible
rows plus two rows on either side. It measures a tile again on resize and keeps the same wallpaper
in view. Keyboard navigation can mount a destination row before focusing it.

## Scenes (`scene.rs`, `audio.rs`, `app/ui/scene/`)

`scene.rs` unpacks a `scene.pkg` into the library. The renderer runs in the player page:

- `tex.js` reads `.tex` textures (raw, LZ4, DXT, BC7, embedded PNG/JPEG, frame sheets, MP4)
- `shader.js` translates Wallpaper Engine's shaders to GLSL ES 3.00 with its own preprocessor, then repairs
  what the compiler rejects from its error messages, since they rely on HLSL's and desktop GL's loose typing
- `scene.js` holds the layers, effect chains, framebuffers, keyframes, parallax and bloom
- `puppet.js` reads `.mdl` meshes, skeletons and 3D models, `particles.js` simulates particle systems, `text.js` draws
  text and plays sound
- `script.js` runs SceneScript in a Worker with no network access or access to the app's commands
  (see [Untrusted content](#untrusted-content))

Stock shaders, effects and script classes aren't part of a wallpaper or of Backdrop. They are read from
Wallpaper Engine's install through `media://we-assets/`, so it has to stay installed. An effect that fails is
skipped and logged to `backdrop.log`; a scene that can't run at all shows its preview image. `audio.rs` turns
the system's output (WASAPI loopback) into frequency bands only while a scene that needs them is on screen,
and keeps no audio.

Scenes default to 30 fps. The clock uses elapsed time at every frame limit. A scene with no moving
inputs draws one full frame and then sleeps until a capture or reload. Animated scenes can reuse
fixed offscreen passes, with at most 32 MiB of retained scratch textures per scene. Scripts and
shared render targets disable that cache. The player polls only requested inputs during playback,
keeps at most one request outstanding per active stream and cancels asset loads on a switch.

## Cost

Each player measures what its wallpaper costs and reports it every 20 seconds while it plays
(`player_stats`): for a scene, the main-thread time per frame and the frames drawn per second; for an
HTML page, frames and long-task time per second, which `webshim.js` counts inside the page; for video,
the share of dropped frames. `Cost::rate` in `common.rs` turns that into light, medium or heavy, and
the item keeps the latest rating in its `meta.json`. Scene ratings use the selected frame limit.
Pausing or changing the limit starts a new sample. Single-frame scenes skip periodic measurements.

## Wallpaper properties

Scenes and HTML wallpapers from Wallpaper Engine declare their own settings in `general.properties` of
their `project.json`. The library's sidebar shows them (`item_properties`) and saves the values the
user picks in the item's `meta.json` (`set_item_properties`), so they survive a settings reset. The
engine passes them to the player with the rest of its parameters. A scene reads them while it loads,
so a change reloads it; an HTML page gets them live through `webshim.js` as
`wallpaperPropertyListener.applyUserProperties`, all of them once and then only what changed. A
property's `condition` is evaluated by a small parser in `app.js` rather than as code, since it comes
from the download.

## Desktop attachment (`platform/windows.rs`)

The player window is reparented into Explorer's desktop window, below the icons. Before Windows 11 24H2 this
is the `WorkerW` window Explorer creates in response to message `0x052C`. On 24H2 and later, with the raised desktop, the player becomes a layered child of
`Progman` placed beneath `SHELLDLL_DefView`, the same approach used by Lively Wallpaper. If Explorer
restarts, players are recreated automatically.

## Media delivery (`media.rs`, `loopback.rs`)

Files reach the player through a custom `media://`
protocol with HTTP range support. If a WebView cannot play video through that protocol, the player falls
back to a loopback HTTP server bound to `127.0.0.1`, with a per-session secret token in the request path.
The custom protocol admits up to four file reads at a time. HEAD computes the same headers as GET
without reading the body. The loopback server buffers up to 64 KiB of HTML to place the web shim
and streams the rest of the page.

## Untrusted content

HTML wallpapers and SceneScript come from other people, so neither can reach the app's commands:

- Tauri treats a page served from one of the app's own protocols, `media://` included, as part of the
  app. An HTML wallpaper therefore runs in a sandboxed iframe on the loopback server's origin instead,
  under `/w/<item token>/<id>/web/`. The token is derived from the session secret and the item id, so
  a page reads only its own folder. The server injects `webshim.js` into the page's HTML, which
  provides Wallpaper Engine's web API and applies Backdrop's mute and pause settings.
- Commands have permissions (`build.rs`, `capabilities/`). The library window gets them all; player
  windows get only the six they use.
- A content security policy (`tauri.conf.json`) limits both windows to the app's own files, `media://`
  and the loopback server. SceneScript Workers inherit it, which keeps scripts off the network.

## Converting video (`transcode.rs`)

WebView2 can't decode HEVC or ProRes. Windows has no ProRes decoder and decodes HEVC only with a
separate Store extension, so Media Foundation isn't a dependable converter; FFmpeg is, when it's
installed (found on the `PATH`, in winget's links and package folders or in `C:\ffmpeg\bin`). Backdrop doesn't
ship it: a build with libx264 is GPL and about 100 MB, for a feature most libraries never need. When
it's missing, the sidebar offers Install FFmpeg, which runs `winget install --id Gyan.FFmpeg`; winget
checks the download against its manifest's hash, links `ffmpeg.exe` into its links folder (searched
directly, since the running process's `PATH` predates the install) and keeps it updated. When winget
is missing or fails, the sidebar keeps the reason (`ffmpeg_error` in the state) and offers Try again and
Download FFmpeg, which opens ffmpeg.org's Windows builds for putting `ffmpeg.exe` in `C:\ffmpeg\bin` by
hand; Try again looks for it before running winget again. With FFmpeg
present, the sidebar offers to convert such a video: FFmpeg writes H.264 with AAC audio to a staging file in the
library, reporting progress on `-progress pipe:1`, and the result is imported in place of the original
(`Core::replace_item`), keeping its name and its place on the displays and in rotation. Conversions
still running when Backdrop quits are stopped.

## Rotation (`rotation.rs`)

The engine checks the interval every 20 seconds and on wake, before it opens players.
Picks come from the items marked for rotation, or
from the whole library when none are marked. With a different wallpaper on each display, a display that has
its own list (`rotation.displayPools`) picks from that instead. The engine treats a gap of more than 30
seconds between ticks as a wake from sleep.

A scheduled change takes precedence over rotation on the same tick. Each display uses its most recent local
time slot, falling back to the shared schedule when it has no usable slots of its own. A span uses
only the shared schedule. Both rotation and scheduling skip missing items and known unsupported
Windows video codecs without editing the saved lists.

The scheduler remembers each occurrence by local date, time and item. A manual choice lasts until
the next occurrence, including across a temporary monitor disconnect. Missed slots catch up once
after sleep. Comparing the change in local and UTC minutes prevents a repeated daylight-saving hour
from replaying an earlier slot.

## Steam Workshop (`workshop.rs`)

Browsing reads the public workshop page for item ids and gets titles, previews and tags from Steam's
`GetPublishedFileDetails` API, which needs no key. Requests go through the `curl` that ships with
Windows. Video, scene and HTML items are shown, mixed by default as on Steam; applications and presets
are left out, since Backdrop can't run them.

Anime is filtered in three steps: the query asks for the "Everyone" rating and excludes the genre tags
that turned out to be mostly anime (or memes) when sampled, items need one of the remaining genres and
no anime words (English, Chinese or Japanese) in the title or description, and anything that still slips
through can be hidden by item or by creator.

Workshop files can only be downloaded by someone who owns Wallpaper Engine, so Steam does the
downloading. *Download* works the way Wallpaper Engine does (`steamapi.rs`): a short-lived helper
(`backdrop.exe --steam-download <id>`) loads Wallpaper Engine's own `steam_api64.dll`, subscribes through
the running Steam client and reports progress until the download finishes, so no Steam window opens.
Steam shows Wallpaper Engine as running while the helper is alive. If Steam isn't running, or Wallpaper
Engine isn't installed, Backdrop opens the item in the Steam client to subscribe there instead. Once Steam
has put the item in `steamapps/workshop/content/431960/`, Backdrop imports it. A video is hard-linked
when it's on the same drive, so it takes no extra space; scenes and HTML wallpapers are copied. The *Downloaded in Steam* view lists earlier subscriptions to
add by hand.

Every ten minutes the sync loop checks file timestamps. For folders it also compares a fingerprint
of relative paths, sizes and modification times so deleting a texture can trigger an update.
An older scene without a fingerprint gets one content check on the next sync. Settings has a
switch for automatic updates.

Workshop updates and video conversions recheck the original under the library lock after copying.
The replacement keeps the latest name, properties, tags, display assignments, schedule and rotation
order. A matching manual import can be reused. If the original was deleted during the copy, the new
output is discarded. An existing item linked to a different subscription keeps its own link.

## Item identity

Each item has a 16-character content ID. For a file, the ID is the first 16 hex digits of its
SHA-256 hash. Loose scenes hash relative paths and contents in a fixed order. A packaged scene
combines the package and loose-file IDs, excluding files the package overrides. Imports reuse
an older package-only ID when its extracted loose files still match. The importer validates
the package table first and streams its entries in file order, counting output bytes as it goes.

Imports run one at a time. A failed import removes its partial output. Items live in the library folder as `<id>/` with a
`meta.json`, the media file and, for video and images, a `thumb.jpg` the library window renders.
