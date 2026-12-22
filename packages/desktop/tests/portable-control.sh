#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
build=$(mktemp -d)
trap 'rm -r "$build"' EXIT
mkdir "$build/src"
cp -R ../src-tauri/src "$build/src-tauri"
sed 's|../src-tauri/src/|../src-tauri/|' portable-control.rs > "$build/src/main.rs"
cp ../src-tauri/Cargo.lock "$build/"
sed -En '1,9p; /dev-dependencies/q; /^\[dependencies\]/p; /^(url|tokio|serde|serde_json|log|libc|windows-sys|getrandom|cua-driver-sdk) =/p' ../src-tauri/Cargo.toml > "$build/Cargo.toml"
export HYPERNEO_BUILD_COMMIT=$(git rev-parse HEAD)
cargo build --manifest-path "$build/Cargo.toml"
bun portable-control.ts "$build/target/debug/hyperneo-desktop"
