#!/bin/bash
# Usage: desktop-off-space.sh <evidence-dir> <app-name> [window-id]
# Reads a real window of <app-name> that sits on another macOS desktop through the
# host and the pinned driver, as a worker would while nobody uses the Mac. Needs an
# unlocked Mac and APPLE_SIGNING_IDENTITY (name or SHA-1) of a Developer ID
# Application identity of team P5R65T296V. Quits no app.
set -euo pipefail

evidence="$(mkdir -p "$1" && cd "$1" && pwd)"
app_name="$2"
window_id="${3:-}"
identity="${APPLE_SIGNING_IDENTITY:?set APPLE_SIGNING_IDENTITY}"
repo="$(cd "$(dirname "$0")/../../.." && pwd)"
desktop="$repo/packages/desktop"
root="$(mktemp -d /tmp/dos-XXXXXX)"
host_pid=
cleanup() {
    [[ -n "$host_pid" ]] && kill -INT "$host_pid" 2>/dev/null && wait "$host_pid" 2>/dev/null
    rm -rf "$root"
}
trap cleanup EXIT

release=hyperneo-cua-driver-v0.73.3-1
archive=hyperneo-cua-driver-0.73.3-1-darwin-universal
driver_archive="${VERIFY_DRIVER_ARCHIVE:-$root/driver.tgz}"
if [[ -z "${VERIFY_DRIVER_ARCHIVE:-}" ]]; then
    curl -fsSL --retry 3 -o "$driver_archive" \
        "https://github.com/lsm/cua/releases/download/$release/$archive.tar.gz"
fi
cargo rustc --locked --quiet --manifest-path "$desktop/tests/driver-host/Cargo.toml" \
    --bin desktop-driver-fixture -- --cfg test
app="$root/Fixture.app/Contents/MacOS"
mkdir -p "$app" "$root/work"
tar -xzf "$driver_archive" -C "$root" --strip-components 1 '*/cua-driver'
mv "$root/cua-driver" "$app/cua-driver"
bash "$desktop/prepare-cua-driver.sh" --verify "$app/cua-driver"
cp "$desktop/tests/driver-host/target/debug/desktop-driver-fixture" "$app/hyperneo-desktop"
codesign --force --sign "$identity" --timestamp=none --options runtime --identifier cua-driver \
    --entitlements "$desktop/src-tauri/CuaDriverEntitlements.plist" "$app/cua-driver"
codesign --force --sign "$identity" --timestamp=none --options runtime \
    --identifier io.hyperneo.app "$app/hyperneo-desktop"

env -i HOME="$root" PATH=/usr/bin:/bin:/usr/sbin:/sbin NODE_ENV=test FIXTURE_REAL_DESKTOP=1 \
    "$app/hyperneo-desktop" "$root" "$app/cua-driver" /usr/bin:/bin:/usr/sbin:/sbin \
    > "$evidence/host.log" 2>&1 &
host_pid=$!
for _ in $(seq 100); do grep -q ready "$evidence/host.log" && break; sleep 0.1; done

python3 - "$root" "$evidence" "$app_name" "$(dirname "$0")/desktop-spaces.swift" "$window_id" <<'PY'
import base64, ctypes, json, os, subprocess, socket, sys, time
root, evidence, app_name, spaces, window_id = sys.argv[1:]
json.dump({'pid': os.getpid(), 'host': '127.0.0.1', 'port': 9283, 'url': 'http://127.0.0.1:9283',
           'version': 'verify', 'startedAt': int(time.time() * 1000)},
          open(os.path.join(root, 'runtime.json'), 'w'))
pid = int(subprocess.check_output(['/usr/bin/pgrep', '-ix', app_name]).split()[0])
bundle = subprocess.check_output(['/usr/bin/osascript', '-e', f'id of app "{app_name}"'], text=True).strip()

def call(action, **params):
    with socket.socket(socket.AF_UNIX) as client:
        client.settimeout(60)
        client.connect(os.path.join(root, 'desktop/control.sock'))
        client.sendall((json.dumps(dict(action=action, worker='proof', **params)) + '\n').encode())
        with client.makefile('rb') as stream:
            return json.loads(stream.readline())

def dispatch(tool, arguments):
    call('fixture-admit', tool=tool, arguments=arguments)
    reply = call('dispatch', tool=tool, arguments=arguments, apps=[bundle], todo='todo-proof',
                 todos=['todo-proof'], callId=f'call-{tool}-{time.monotonic_ns()}',
                 workDir=os.path.join(root, 'work'))
    assert reply['ok'], reply
    return reply['result']

def active_space():
    out = subprocess.check_output(['swift', spaces, app_name], text=True)
    return out.splitlines()[0].split('=', 1)[1]

report = {'start': call('start', workDir=os.path.join(root, 'work'))}
assert report['start']['ok'], report
listing = dispatch('list_windows', {'pid': pid})
windows = listing.get('structuredContent', {}).get('windows', [])
off = [w for w in windows if w.get('on_current_space') is False and w.get('layer') == 0]
report['off_space_windows'] = [{k: w.get(k) for k in ('window_id', 'title', 'space_ids')} for w in off]
assert off, f'no {app_name} window on another desktop: {windows}'
target = next(w for w in off if not window_id or str(w['window_id']) == window_id)
target_display_space = target.get('current_space_id')
has_target_display_space = type(target_display_space) is int and target_display_space > 0
require_sibling = os.environ.get('VERIFY_CURRENT_SPACE_SIBLING') == '1'
if require_sibling:
    assert has_target_display_space, 'target window lacks a valid current_space_id'
visible = [w['window_id'] for w in windows if has_target_display_space
           and w.get('on_current_space') is True
           and w.get('is_on_screen') is True and w.get('layer') == 0
           and w.get('current_space_id') == target_display_space]
report['target_display_current_space_id'] = target_display_space
report['visible_sibling_window_ids'] = visible
if require_sibling:
    assert visible, f'no visible {app_name} sibling on the target display'
report['space_before'] = active_space()
graphics = ctypes.CDLL('/System/Library/Frameworks/CoreGraphics.framework/CoreGraphics')
idle_seconds = graphics.CGEventSourceSecondsSinceLastEventType
idle_seconds.argtypes = [ctypes.c_int32, ctypes.c_uint32]
idle_seconds.restype = ctypes.c_double
report['idle_before_read_ms'] = round(idle_seconds(1, 0xffffffff) * 1000)
started = time.monotonic()
read = dispatch('get_window_state', {'pid': pid, 'window_id': target['window_id']})
report['read_ms'] = round((time.monotonic() - started) * 1000)
report['idle_after_read_ms'] = round(idle_seconds(1, 0xffffffff) * 1000)
report['space_after'] = active_space()
after = dispatch('list_windows', {'pid': pid}).get('structuredContent', {}).get('windows', [])
report['target_on_current_space_after'] = next(
    (w.get('on_current_space') for w in after if w['window_id'] == target['window_id']), None)
images = [block for block in read.get('content', []) if block.get('type') == 'image']
if images:
    open(os.path.join(evidence, 'read.png'), 'wb').write(base64.b64decode(images[0]['data']))
state = read.get('structuredContent', {})
report['image_saved'] = bool(images)
report['screenshot_error'] = state.get('screenshot_error')
report['element_count'] = state.get('element_count', 0)
report['degraded_reason'] = state.get('degraded_reason')
report['read_reason'] = read.get('reason')
report['stop'] = call('stop')
json.dump(report, open(os.path.join(evidence, 'desktop-off-space.json'), 'w'), indent=2)
space_switched = report['space_before'] != report['space_after']
read_ok = (report['read_reason'] is None and report['element_count'] > 0
           and state.get('window_id') == target['window_id'])
ok = space_switched and report['target_on_current_space_after'] is True and read_ok
print(f"desktop off-space read {'PASS' if ok else 'FAIL'} space_switched={space_switched} "
      f"on_current_space_after={report['target_on_current_space_after']} "
      f"read_ms={report['read_ms']} elements={report['element_count']} "
      f"image={report['image_saved']} reason={report['read_reason']}")
sys.exit(0 if ok else 1)
PY
