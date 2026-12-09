#!/bin/bash
set -euo pipefail

verify_dir=$(cd "$(dirname "$0")" && pwd)
repo=$(cd "$verify_dir/../../.." && pwd)
run=$(mktemp -d "${TMPDIR:-/tmp}/hyperneo-dmg-busy.XXXXXX")
run=$(cd "$run" && pwd -P)
cleanup() {
    if [[ -f "$run/holder" ]]; then
        kill "$(cat "$run/holder")" 2>/dev/null || true
    fi
    if [[ -s "$run/mount" && -f "$(cat "$run/mount")/sample.txt" ]]; then
        /usr/bin/hdiutil detach "$(cat "$run/device")" >/dev/null ||
            printf 'Could not detach the proof image during cleanup\n' >&2
    fi
    rm -rf "$run"
}
trap cleanup EXIT

cp "$1" "$run/bundle_dmg.sh"
mkdir "$run/bin" "$run/support" "$run/source"
touch "$run/.this-is-the-create-dmg-repo"
printf 'DMG packaging proof\n' > "$run/source/sample.txt"
export DMG_PROOF_RUN="$run"
export TMPDIR="$run"
export PATH="$run/bin:$PATH"
cat > "$run/bin/hdiutil" <<'SH'
#!/bin/bash
set -euo pipefail
if [[ "$1" != attach ]]; then
    exec /usr/bin/hdiutil "$@"
fi

output=$(/usr/bin/hdiutil "$@")
printf '%s\n' "$output"
awk 'NR == 1 {print $1}' <<< "$output" > "$DMG_PROOF_RUN/device"
mount_dir=$(awk -F '\t' '$NF ~ /^\/Volumes\// {print $NF}' <<< "$output")
printf '%s\n' "$mount_dir" > "$DMG_PROOF_RUN/mount"
python3 - "$mount_dir" > "$DMG_PROOF_RUN/holder" <<'PY'
import subprocess
import sys

holder = subprocess.Popen(
    ["/bin/sleep", "180"], cwd=sys.argv[1], start_new_session=True,
    stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
)
print(holder.pid)
PY
SH
chmod +x "$run/bin/hdiutil"

if [[ ${2:-} != --baseline ]]; then
    source "$repo/packages/desktop/tauri-dmg-detach.sh"
    export -f hdiutil
fi

cd "$run"
status=0
bash ./bundle_dmg.sh --skip-jenkins proof.dmg source || status=$?
printf 'bundle_exit=%s dmg_count=%s\n' "$status" "$(find . -maxdepth 1 -name proof.dmg | wc -l | tr -d ' ')"
if [[ "$status" != 0 ]]; then
    exit "$status"
fi
/usr/bin/hdiutil verify proof.dmg
printf 'dmg_verify_exit=0\n'
