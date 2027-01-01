#!/bin/bash
set -euo pipefail

# hyperneo-cua-driver-v0.84.1-11 publishes only the Darwin binary.
commit=ffb0de03c8a06c0fdbc19a4cd23165895f2a0f96
source_sha256=1997e339bbb4d4e68aafb2b53e399e4cdc096d1a99eca9fe1ff8d6edb1233c28
target="${1:?expected a desktop release target}"
output="${2:?expected a staging directory}"
case "$target" in
    x86_64-pc-windows-msvc)
        packages=(-p cua-driver -p cua-driver-uia)
        suffix=.exe ;;
    x86_64-unknown-linux-gnu)
        packages=(-p cua-driver --features cua-driver/portal-input)
        suffix= ;;
    *) echo "Unsupported desktop driver target: $target" >&2; exit 1 ;;
esac

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
(
    cd "$work"
    curl -fsSL --retry 3 --retry-all-errors \
        "https://codeload.github.com/lsm/cua/tar.gz/$commit" > source.tgz
    if command -v sha256sum >/dev/null; then
        digest="$(sha256sum source.tgz)"
    else
        digest="$(shasum -a 256 source.tgz)"
    fi
    if [[ "${digest%% *}" != "$source_sha256" ]]; then
        echo "cua-driver source SHA-256 mismatch" >&2
        exit 1
    fi
    # The Linux image fixtures contain a symlink that Git Bash cannot extract.
    tar -xzf source.tgz --exclude="cua-$commit/libs/images/linux/fixtures" \
        "cua-$commit/LICENSE.md" "cua-$commit/libs/cua-driver" \
        "cua-$commit/libs/cua" "cua-$commit/libs/images"
    cd "cua-$commit/libs/cua-driver/rust"
    CUA_DRIVER_GIT_SHA="$commit" cargo build --locked --release --target "$target" --target-dir target "${packages[@]}"
)

source_dir="$work/cua-$commit"
rust="$source_dir/libs/cua-driver/rust"
release="$rust/target/$target/release"
mkdir -p "$output"
install -m 644 "$source_dir/LICENSE.md" "$output/cua-driver-LICENSE"
install -m 644 "$rust/THIRD_PARTY_NOTICES.md" "$output/cua-driver-THIRD_PARTY_NOTICES.md"
if [[ "$suffix" == .exe ]]; then
    install -m 755 "$release/cua-driver-uia.exe" "$output/cua-driver-uia-$target.exe"
fi
install -m 755 "$release/cua-driver$suffix" "$output/cua-driver-$target$suffix"
