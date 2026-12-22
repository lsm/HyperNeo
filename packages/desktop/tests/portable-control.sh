#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
build=$(mktemp -d)
trap 'rm -r "$build"' EXIT
mkdir "$build/tests" "$build/src-tauri"
cp -R ../src-tauri/src "$build/src-tauri/"
cp portable-control.rs "$build/tests/"
cp portable-control.toml "$build/Cargo.toml"
cp ../src-tauri/Cargo.lock "$build/"
export HYPERNEO_BUILD_COMMIT=$(git rev-parse HEAD)
cargo build --manifest-path "$build/Cargo.toml"
if [[ -n "${RUNNER_TEMP:-}" && -f "$RUNNER_TEMP/cua-driver.exe" ]]; then
    cp "$RUNNER_TEMP"/cua-driver*.exe "$build/target/debug/"
fi
bun portable-control.ts "$build/target/debug/portable-control"
