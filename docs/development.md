# Development

Requires a recent stable Rust toolchain.

## Windows app (cross-compiled from Linux)

The Windows app is built on Linux with [cargo-xwin](https://github.com/rust-cross/cargo-xwin):

```sh
rustup target add x86_64-pc-windows-msvc
cargo install --locked cargo-xwin tauri-cli
sudo apt install nsis lld clang
scripts/build-windows.sh        # output: dist/Backdrop_<version>_x64-setup.exe
```

The installer is signed for the updater, so a release build needs the signing key in
`TAURI_SIGNING_PRIVATE_KEY` and its password in `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`.

## Releases

Before running `scripts/release.sh`, sign in with `gh auth login` and wait for the push checks on
`main` to pass. The script verifies that the local commit matches `origin/main` and passed CI before
it changes any version files.

Releases are built by GitHub Actions (`.github/workflows/release.yml`). `scripts/release.sh X.Y.Z` takes
the list in `UNRELEASED.md` as the release notes, bumps the version, tags and pushes. CI builds, signs and
publishes the installer with the `latest.json` the in-app updater reads, and the update button shows the
notes.

## Running locally

```sh
cd app/src-tauri && cargo tauri dev
```

On Linux the app runs in a plain window (`platform/other.rs`) for development only.

## Tests

```sh
cargo test --workspace
node --test app/ui/tests/*.test.js
```

The JavaScript tests load the renderer's plain scripts into a Node context (`app/ui/tests/load.js`)
and cover the parts that don't need a GPU: the texture and LZ4 readers, the shader preprocessor, the
frame clock, and the limits on scripts and particles. They also load small scenes from start to finish
against a stand-in WebGL, which catches a broken load path but not wrong drawing. `.github/workflows/check.yml` runs both suites
on Windows for every push to `main`, along with `cargo audit`.

### Performance and rendering checks

The optional browser checks run offline in headless Edge with synthetic data and a simulated IPC
bridge. They leave the desktop and the user's library alone. In PowerShell, install the browser
driver in a temporary folder, then run the checks from the repository root.

```powershell
$tools = Join-Path $env:TEMP "backdrop-checks"
npm install --prefix $tools --no-save playwright-core@1.56.1
node scripts/library-check.mjs --modules $tools --items 3000 --runs 11
node scripts/player-check.mjs --modules $tools
```

The library check reports median interaction times after a warm-up. It includes style and layout
and excludes thumbnail decoding and IPC transport. Use `--benchmark --ui <path-to-app/ui>` to
measure a different revision without testing controls that revision may lack. Keep the browser,
item count, run count and machine load comparable. The player check samples WebGL2 pixels for
static and animated scenes, checks cursor particles, and exercises pause, resume and scene disposal.

Run the native comparison separately. It creates a temporary 512-item library, compares serial
and parallel metadata reads, checks that the old and new snapshot JSON agree, and times both
snapshot paths against the same files. It reports medians after warming the filesystem cache.
The measurements exclude process startup, IPC and screen drawing.

```sh
cargo test --locked --release --lib library_snapshot_timings -- --ignored --nocapture
```
