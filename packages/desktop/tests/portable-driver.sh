#!/bin/bash
set -euo pipefail

desktop="$(cd "$(dirname "$0")/.." && pwd)"
stage="$(mktemp -d)"
trap 'rm -rf "$stage"' EXIT
target="${1:?expected a desktop release target}"
prepare="$desktop/prepare-portable-driver.sh"

mkdir "$stage/bin"
printf '#!/bin/bash\nprintf corrupted\n' > "$stage/bin/curl"
chmod +x "$stage/bin/curl"
if output=$(PATH="$stage/bin:$PATH" bash "$prepare" "$target" "$stage/out" 2>&1) ||
    [[ "$output" != *"source SHA-256 mismatch"* || -e "$stage/out" ]]; then
    echo "Expected rejection before staging, got: $output" >&2
    exit 1
fi
echo "PASS: corrupt archive rejected before staging"

bash "$prepare" "$target" "$stage/out"
cd "$stage/out"
test -s cua-driver-LICENSE
test -s cua-driver-THIRD_PARTY_NOTICES.md
suffix=
if [[ "$target" == *windows* ]]; then
    suffix=.exe
    test -s "cua-driver-uia-$target.exe"
fi
driver="./cua-driver-$target$suffix"
request='{"protocol_version":1,"request_id":0,"generation":"wrong","operation":"initialize","arguments":{}}'
reply=$(printf '%s\n' "$request" | "$driver" __private-worker --generation smoke)
echo "$reply"
[[ "$reply" == *invalid_initialization* ]]
echo "PASS: staged worker rejected a mismatched generation"
if [[ "$target" == *windows* && -n "${RUNNER_TEMP:-}" ]]; then
    cp "$driver" "$RUNNER_TEMP/cua-driver.exe"
    cp "cua-driver-uia-$target.exe" "$RUNNER_TEMP/cua-driver-uia.exe"
fi
