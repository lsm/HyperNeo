#!/bin/bash
set -euo pipefail

release=hyperneo-cua-driver-v0.84.1-10
archive=sprint-0.1.16-cua-0.84.1-darwin-universal
archive_sha256=39c91773b194f064521f31358f21f1a4d6e2b939f6e31ecb57a9aacda1b6999a
driver_sha256=2e7effecc79943b3993880a94d0c6546ab8b058f4ca82a2afee6ba1b75639cc9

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
tar -xzf "$staging/driver.tgz" -C "$staging" "$archive/tools.json" 2>/dev/null \
    || echo '[]' > "$source_dir/tools.json"

printf '\n\n' >> "$source_dir/THIRD_PARTY_NOTICES.md"
cat "$source_dir/NOTICE" >> "$source_dir/THIRD_PARTY_NOTICES.md"

mkdir -p "$binaries"
install -m 755 "$source_dir/cua-driver" "$binaries/cua-driver"
install -m 644 "$source_dir/tools.json" "$binaries/cua-driver-tools.json"
install -m 644 "$source_dir/LICENSE" "$binaries/cua-driver-LICENSE"
install -m 644 "$source_dir/THIRD_PARTY_NOTICES.md" "$binaries/cua-driver-THIRD_PARTY_NOTICES.md"
