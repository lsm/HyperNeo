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

if [[ "$target" == *windows* ]]; then
    # Run the release path in isolation, checking the files handed to Tauri.
    mkdir -p "$stage/app/src-tauri"
    cp "$desktop"/{build-bundle.sh,prepare-portable-driver.sh,windows-driver-bundle.json} "$stage/app/"
    export REAL_CARGO="$(command -v cargo)"
    cat > "$stage/bin/cargo" <<'SH'
#!/bin/bash
set -euo pipefail
if [[ "$1" != tauri ]]; then exec "$REAL_CARGO" "$@"; fi
[[ "$2" == build && "$3" == --config && "$5" == --target ]]
node - "$4" "$6" <<'JS'
const assert = require('node:assert/strict');
const fs = require('node:fs');
const {bundle} = JSON.parse(fs.readFileSync(process.argv[2]));
assert.deepEqual(bundle.externalBin, ['binaries/hyperneo', 'binaries/cua-driver', 'binaries/cua-driver-uia']);
for (const name of bundle.externalBin.slice(1)) {
    assert.ok(fs.statSync('src-tauri/' + name + '-' + process.argv[3] + '.exe').size);
}
assert.deepEqual(bundle.resources, ['binaries/cua-driver-LICENSE', 'binaries/cua-driver-THIRD_PARTY_NOTICES.md']);
JS
SH
    chmod +x "$stage/bin/cargo"
    rm "$stage/bin/curl"
    PATH="$stage/bin:$PATH" bash "$stage/app/build-bundle.sh" "$target" --bundles msi,nsis
    cd "$stage/app/src-tauri/binaries"
else
    bash "$prepare" "$target" "$stage/out"
    cd "$stage/out"
fi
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
