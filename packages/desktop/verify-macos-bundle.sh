#!/bin/bash
set -euo pipefail

requirement='anchor apple generic and certificate leaf[subject.OU] = "P5R65T296V" and certificate leaf[field.1.2.840.113635.100.6.1.13] exists'

hardened_slices() {
    local arch flags present=0
    for arch in arm64 arm64e x86_64 x86_64h; do
        flags="$(codesign --display --verbose=2 --arch "$arch" "$1" 2>&1)" || continue
        grep -E 'flags=0x[0-9a-f]+\([^)]*runtime' >/dev/null <<< "$flags" || return 1
        present=1
    done
    [[ "$present" == 1 ]]
}

verify_signature() {
    codesign --verify --strict --all-architectures --test-requirement "=$requirement${2:-}" "$1" &&
        hardened_slices "$1"
}

if [[ "${1:-}" == --hardened ]]; then
    hardened_slices "$2"
    exit
fi

app="$1"
driver="$app/Contents/MacOS/cua-driver"

if ! verify_signature "$driver" ' and identifier "cua-driver"'; then
    echo "cua-driver signature verification failed" >&2
    exit 1
fi
entitlements="$(mktemp)"
trap 'rm -f "$entitlements" "$entitlements.profile"' EXIT
codesign --display --entitlements - --xml "$driver" > "$entitlements"
cat "$entitlements"
for key in com.apple.security.automation.apple-events com.apple.security.device.screen-capture; do
    if [[ "$(/usr/libexec/PlistBuddy -c "Print :$key" "$entitlements" 2>/dev/null)" != true ]]; then
        echo "cua-driver entitlement missing: $key" >&2
        exit 1
    fi
done

if [[ "${2:-}" == --driver-only ]]; then exit 0; fi

if ! verify_signature "$app/Contents/Helpers/cua-launch-helper" ' and identifier "cua-launch-helper"'; then
    echo "cua-launch-helper signature verification failed" >&2
    exit 1
fi
if ! verify_signature "$app/Contents/Helpers/HyperNeo Locked Use.app" ' and identifier "io.hyperneo.locked-use"'; then
    echo "HyperNeo Locked Use signature verification failed" >&2
    exit 1
fi
locked="$app/Contents/Resources/locked-use"
if ! verify_signature "$locked/HyperNeoLockedUse.bundle" ' and identifier "io.hyperneo.locked-use.plugin"'; then
    echo "Locked Use plugin signature verification failed" >&2
    exit 1
fi
for script in install.sh uninstall.sh policy.sh policy.jxa; do
    if ! cmp -s "$locked/$script" "$(dirname "$0")/locked-use/$script"; then
        echo "Locked Use $script missing or changed in the bundle" >&2
        exit 1
    fi
done
verify_signature "$app"
codesign --display --entitlements - --xml "$app" > "$entitlements"
security cms -D -i "$app/Contents/embedded.provisionprofile" > "$entitlements.profile"
group="$(/usr/libexec/PlistBuddy -c 'Print :keychain-access-groups:0' "$entitlements" 2>/dev/null)"
allowed="$(/usr/libexec/PlistBuddy -c 'Print :Entitlements:keychain-access-groups:0' "$entitlements.profile" 2>/dev/null)"
if [[ "$group" != P5R65T296V.io.hyperneo.app || "$allowed" != P5R65T296V.\* ]]; then
    echo "app keychain access group or provisioning profile missing" >&2
    exit 1
fi
codesign --verify --deep --strict "$app"
xcrun stapler validate "$app"
