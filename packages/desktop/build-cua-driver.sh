#!/bin/bash
set -euo pipefail

tag=hyperneo-cua-driver-v0.91.1-2
commit=0f1f9b5476ab7127c57b257c3391c074499d90c6
name=hyperneo-cua-driver-0.91.1-2-darwin-universal
requirement='identifier "io.hyperneo.app" and anchor apple generic and certificate leaf[subject.OU] = "P5R65T296V" and certificate leaf[field.1.2.840.113635.100.6.1.13] exists'
output="$(mkdir -p "${1:?Usage: build-cua-driver.sh <output-dir>}" && cd "$1" && pwd)"

# Crate paths are compiled into the binary (CARGO_MANIFEST_DIR), so build
# under a neutral folder name rather than the builder's per-user temp folder.
work="$(mktemp -d /tmp/hyperneo-cua-driver-build.XXXXXX)"
trap 'rm -rf "$work"' EXIT
git clone -q --filter=blob:none --no-checkout --depth 1 --branch "$tag" \
    https://github.com/lsm/cua.git "$work/src"
if [[ "$(git -C "$work/src" rev-parse HEAD)" != "$commit" ]]; then
    echo "$tag does not point at $commit" >&2
    exit 1
fi
git -C "$work/src" sparse-checkout set libs/cua-driver libs/cua libs/images
git -C "$work/src" checkout -q "$commit"

rust="$work/src/libs/cua-driver/rust"
for target in aarch64-apple-darwin x86_64-apple-darwin; do
    (cd "$rust" && env CUA_DRIVER_EMBEDDED_PARENT_REQUIREMENT="$requirement" \
        MACOSX_DEPLOYMENT_TARGET=13.0 \
        CARGO_TARGET_DIR="$rust/target" CARGO_BUILD_BUILD_DIR="$rust/target" \
        RUSTFLAGS="--remap-path-prefix=${CARGO_HOME:-$HOME/.cargo}=/cargo --remap-path-prefix=$work=/build" \
        cargo build --locked -p cua-driver --release --target "$target")
done
mkdir "$work/$name"
for binary in cua-driver cua-launch-helper; do
    lipo -create -output "$work/$name/$binary" \
        "$rust/target/aarch64-apple-darwin/release/$binary" \
        "$rust/target/x86_64-apple-darwin/release/$binary"
done
install -m 644 "$work/src/LICENSE.md" "$work/$name/LICENSE"
install -m 644 "$rust/THIRD_PARTY_NOTICES.md" "$work/$name/THIRD_PARTY_NOTICES.md"
COPYFILE_DISABLE=1 tar --uid 0 --gid 0 --uname root --gname wheel \
    -czf "$output/$name.tar.gz" -C "$work" "$name"
shasum -a 256 "$work/$name/cua-driver" "$output/$name.tar.gz"
