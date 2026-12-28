#!/bin/sh
# Release Backdrop: scripts/release.sh 0.2.0
# Takes the list in UNRELEASED.md as the release notes (the tag message, which CI publishes with the
# installer and the in-app update shows), bumps the version, empties the list, commits, tags and
# pushes. CI then builds, signs and publishes the release.
set -e
cd "$(dirname "$0")/.."
fail() {
    echo "$*" >&2
    exit 1
}

v=${1:?usage: scripts/release.sh X.Y.Z}
printf '%s\n' "$v" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+$' || fail "expected a version like 1.2.3"
notes=$(sed -n '/^- /,$p' UNRELEASED.md)
[ -n "$notes" ] || fail "UNRELEASED.md has no changes listed"
[ -z "$(git status --porcelain)" ] || fail "commit or stash your changes first"
[ "$(git symbolic-ref -q --short HEAD)" = main ] || fail "release from main"
start=$(git rev-parse HEAD)
git fetch -q origin main
[ "$start" = "$(git rev-parse origin/main)" ] || fail "main differs from origin/main, pull or push first"
git rev-parse -q --verify "refs/tags/v$v" >/dev/null && fail "v$v already exists"
remote_tag=$(git ls-remote --tags origin "refs/tags/v$v") || fail "could not check remote tags"
[ -z "$remote_tag" ] || fail "v$v already exists on GitHub"

# A tag can overtake a running check. Require a passing push on this exact main commit.
ci=$(gh run list --workflow check.yml --branch main --event push --commit "$start" --limit 1 \
    --json status,conclusion --jq '.[0] | if .status == "completed" then .conclusion else .status // "missing" end') ||
    fail "could not verify CI on GitHub, check your gh login and connection"
[ "$ci" = success ] || fail "CI for $start is ${ci:-missing}. Wait for a successful main run before releasing."

# cargo-xwin cross-compiles from Linux; on Windows the native toolchain checks the same target.
case "$(uname -s)" in MINGW*|MSYS*|CYGWIN*) check="cargo check" ;; *) check="cargo xwin check" ;; esac
XWIN_ACCEPT_LICENSE=1 $check -q --locked --target x86_64-pc-windows-msvc --workspace --all-targets || { echo "Backdrop doesn't build for Windows; nothing was changed"; exit 1; }

[ -z "$(git status --porcelain)" ] && [ "$(git rev-parse HEAD)" = "$start" ] ||
    fail "the checkout changed during the checks, nothing was released"

sed -i "0,/^version = \".*\"/s//version = \"$v\"/" Cargo.toml
sed -i "0,/\"version\": \".*\"/s//\"version\": \"$v\"/" app/src-tauri/tauri.conf.json
cargo update -p backdrop --offline -q
sed -i '/^- /,$d' UNRELEASED.md

git add UNRELEASED.md Cargo.lock Cargo.toml app/src-tauri/tauri.conf.json
git commit -qm "release $v"
printf '%s\n' "$notes" | git tag -a "v$v" -F -
# Both or neither: a release commit without its tag (or the reverse) can't happen.
git push -q --atomic origin main "v$v"
echo "pushed v$v; CI is building the release:"
printf '%s\n' "$notes"
