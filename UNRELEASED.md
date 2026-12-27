# Unreleased

Changes since the last release. Each fix or feature adds a line here; `scripts/release.sh` turns
this list into the release notes and empties it for the next batch.

- Browse large libraries faster with a scrolling grid that loads only nearby rows.
- Open large libraries faster by reading several wallpaper folders at a time.
- Search by name, tag, Workshop ID, type, codec or resolution. Filter by playback cost and sort by name, date, file size or resolution.
- Press Ctrl+F to search and use the arrow keys, Home, End or Page Up and Page Down to navigate results.
- Add or remove a selection from an individual display's rotation list.
- Keep bulk actions and renames on the intended wallpapers when results change.
- Preserve keyboard focus when imports move the focused wallpaper to another row.
- Keep playback and download indicators current when background updates arrive out of order.
- Choose a scene frame limit of 15, 20, 24, 30 or 60 fps in Settings.
- Reduce GPU work for still scenes, repeated shader effects and particle systems.
- Stop unused input polling and release superseded video and scene loads sooner.
- Keep HTML animation loops and video sound in sync across pauses and wallpaper changes.
- Speed up imports, thumbnail generation, library refreshes and large rotation edits.
- Regenerate missing thumbnails and posters when the library needs them.
- Stream large scene packages during import and reduce repeated Workshop folder scans.
- Pick up changed textures and other files beside an unchanged Workshop scene package.
- Preserve recent edits during Workshop updates and video conversions, including when the replacement is already in the library.
- Keep manual wallpaper choices across monitor reconnects within the same schedule slot.
- Stream large HTML pages and limit simultaneous media reads.
- Detect fullscreen windows that cover multiple displays and skip unnecessary desktop checks.
- Apply daily schedules after sleep and skip unavailable or unsupported wallpapers during rotation and scheduling.
- Resolve scheduled changes before startup, wake and timer rotation to avoid switching wallpapers twice.
- Bring the library forward when Backdrop is launched again, including while it is still starting in the tray.
- Change settings, assignments and rotation lists without reloading the library.

