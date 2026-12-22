#!/bin/bash
set -euo pipefail

release=hyperneo-cua-driver-v0.77.0-6
archive=sprint-0.1.2-cua-0.77.0-darwin-universal
archive_sha256=5b42a3094f145c347303bc9e661f18e0a654eac5f934fcbc8c1c3f8311cbe2d2
driver_sha256=aa3ac6b7812af63a5e98c147af04f7196bf8911441b91ccb2a7d9ef3a046d162

if [[ -n "${HYPERNEO_SPRINT_ARCHIVE+x}" ]]; then
    : "${HYPERNEO_SPRINT_ARCHIVE:?expected the Sprint archive}"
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
    "$archive/cua-driver" "$archive/LICENSE" "$archive/NOTICE" "$archive/THIRD_PARTY_NOTICES.md"
source_dir="$staging/$archive"
verify_driver "$source_dir/cua-driver"

printf '\n\n' >> "$source_dir/THIRD_PARTY_NOTICES.md"
cat "$source_dir/NOTICE" >> "$source_dir/THIRD_PARTY_NOTICES.md"

mkdir -p "$binaries"
install -m 755 "$source_dir/cua-driver" "$binaries/cua-driver"
install -m 644 "$source_dir/LICENSE" "$binaries/cua-driver-LICENSE"
install -m 644 "$source_dir/THIRD_PARTY_NOTICES.md" "$binaries/cua-driver-THIRD_PARTY_NOTICES.md"
