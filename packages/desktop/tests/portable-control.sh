#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
build=$(mktemp -d)
trap 'rm -r "$build"' EXIT
mkdir "$build/tests" "$build/src-tauri"
cp -R ../src-tauri/src "$build/src-tauri/"
# Inject a one-shot close error only in the disposable host, before it drops stdin.
channel="$build/src-tauri/src/desktop_driver_channel.rs"
sed '/pub(super) async fn close(.*self).*Result<()> {/a\
        if std::fs::remove_file(std::env::current_exe()?.with_file_name("fail-close")).is_ok() { return Err("fixture close failure".into()); }
' "$channel" > "$channel.tmp"
mv "$channel.tmp" "$channel"
cp portable-control.rs "$build/tests/"
cp portable-control.toml "$build/Cargo.toml"
cp ../src-tauri/Cargo.lock "$build/"
export HYPERNEO_BUILD_COMMIT=$(git rev-parse HEAD)
cargo build --manifest-path "$build/Cargo.toml"
if [[ -n "${RUNNER_TEMP:-}" && -f "$RUNNER_TEMP/cua-driver.exe" ]]; then
    cp "$RUNNER_TEMP"/cua-driver*.exe "$build/target/debug/"
fi
bun portable-control.ts "$build/target/debug/portable-control"
