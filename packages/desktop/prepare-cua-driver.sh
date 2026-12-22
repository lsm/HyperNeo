#!/bin/bash
set -euo pipefail

release=hyperneo-cua-driver-v0.77.0-5
archive=hyperneo-cua-driver-0.77.0-5-darwin-universal
archive_sha256=55198d1f3fd703eaf2ad3b50f9f0997d00fbf55671715da77669a5791e6094b5
driver_sha256=962bdf850f88f6cbda547de6dbe2781b900c8ca278046469b23d2f6cc0532dc3

if [[ -n "${HYPERNEO_SPRINT_ARCHIVE+x}" ]]; then
    : "${HYPERNEO_SPRINT_ARCHIVE:?expected the Sprint evaluation archive}"
    archive=sprint-0.1.1-cua-0.77.0-darwin-universal
    archive_sha256=0faedd324ba02c7f342a32644b2510f581a51534162101461895da1a9ff3212a
    driver_sha256=4c6eb9cb002fc621d341cf0cded9b4d742dd81339a7188973ada8304618d8d0b
fi

verify_driver() {
    local driver="$1" digest
    digest="$(shasum -a 256 "$driver")"
    if [[ "${digest%% *}" != "$driver_sha256" ]]; then
        echo "cua-driver SHA-256 mismatch" >&2
        return 1
    fi
}

if [[ "${1:-}" == "--verify" ]]; then
    verify_driver "$2"
    exit
fi

binaries="$(cd "$(dirname "$0")" && pwd)/src-tauri/binaries"
staging="$(mktemp -d)"
trap 'rm -rf "$staging"' EXIT
if [[ -n "${HYPERNEO_SPRINT_ARCHIVE:-}" ]]; then
    cat < "$HYPERNEO_SPRINT_ARCHIVE" > "$staging/driver.tgz"
else
    curl -fsSL --retry 3 --retry-all-errors -o "$staging/driver.tgz" \
        "https://github.com/lsm/cua/releases/download/${release}/${archive}.tar.gz"
fi
digest="$(shasum -a 256 "$staging/driver.tgz")"
if [[ "${digest%% *}" != "$archive_sha256" ]]; then
    echo "cua-driver archive SHA-256 mismatch" >&2
    exit 1
fi

tar -xzf "$staging/driver.tgz" -C "$staging" \
    "$archive/cua-driver" "$archive/LICENSE" "$archive/THIRD_PARTY_NOTICES.md"
source_dir="$staging/$archive"
verify_driver "$source_dir/cua-driver"

if [[ -n "${HYPERNEO_SPRINT_ARCHIVE:-}" ]]; then
    tar -xzf "$staging/driver.tgz" -C "$staging" "$archive/NOTICE"
    printf '\n\n' >> "$source_dir/THIRD_PARTY_NOTICES.md"
    cat "$source_dir/NOTICE" >> "$source_dir/THIRD_PARTY_NOTICES.md"
fi

mkdir -p "$binaries"
install -m 755 "$source_dir/cua-driver" "$binaries/cua-driver"
install -m 644 "$source_dir/LICENSE" "$binaries/cua-driver-LICENSE"
install -m 644 "$source_dir/THIRD_PARTY_NOTICES.md" "$binaries/cua-driver-THIRD_PARTY_NOTICES.md"
