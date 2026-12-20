import base64
import ctypes
from http.server import BaseHTTPRequestHandler, HTTPServer
import json
import os
from pathlib import Path
import re
import select
import shutil
import signal
import socket
import subprocess
import sys
import tarfile
import tempfile
import threading
import time


PAGE = b'''<!doctype html><title>Desktop press retry</title>
<h1>Desktop press retry</h1>
<button>Press while focused</button>
<p id="status">Press count: 0</p>
<script>
document.querySelector('button').onclick = () => {
  if (document.hasFocus()) document.querySelector('#status').textContent = 'Press count: 1';
};
</script>'''


class FixturePage(BaseHTTPRequestHandler):
    page = PAGE

    def do_GET(self):
        self.send_response(200)
        self.send_header('Content-Type', 'text/html')
        self.end_headers()
        self.wfile.write(self.page)


class GuardPage(FixturePage):
    page = b'''<!doctype html><title>Desktop action approval</title>
<h1>Desktop action approval</h1>
<textarea autofocus aria-label="Draft message">Synthetic draft</textarea>
<button>Send message</button>
<p id="status">Send count: 0</p>
<script>
let sent = 0;
const send = () => document.querySelector('#status').textContent = `Send count: ${++sent}`;
document.querySelector('button').onclick = send;
document.querySelector('textarea').onkeydown = event => {
  if (event.key === 'Enter') {
    event.preventDefault();
    send();
  }
};
</script>'''


def idle_seconds():
    cg = ctypes.CDLL('/System/Library/Frameworks/CoreGraphics.framework/CoreGraphics')
    cg.CGEventSourceSecondsSinceLastEventType.argtypes = [ctypes.c_int32, ctypes.c_uint32]
    cg.CGEventSourceSecondsSinceLastEventType.restype = ctypes.c_double
    return cg.CGEventSourceSecondsSinceLastEventType(1, 0xffffffff)


def sign_host(root, runner, archive):
    desktop = Path('packages/desktop')
    app = root / 'Fixture.app/Contents/MacOS'
    app.mkdir(parents=True)
    host = app / 'hyperneo-desktop'
    driver = app / 'cua-driver'
    shutil.copy2(runner, host)
    with tarfile.open(archive) as release:
        binary, = (entry for entry in release.getmembers() if entry.name.endswith('/cua-driver'))
        with release.extractfile(binary) as source, driver.open('wb') as target:
            shutil.copyfileobj(source, target)
    driver.chmod(0o755)
    subprocess.run(['bash', desktop / 'prepare-cua-driver.sh', '--verify', driver], check=True)
    signing = ['codesign', '--force', '--sign', os.environ['APPLE_SIGNING_IDENTITY'],
               '--timestamp=none', '--options', 'runtime', '--identifier']
    subprocess.run([*signing, 'cua-driver', '--entitlements',
                    desktop / 'src-tauri/CuaDriverEntitlements.plist', driver], check=True)
    subprocess.run([*signing, 'io.hyperneo.app', host], check=True)
    return host, driver


def verify(root, evidence, browser_pid, expected_count, guard=False):
    work = root / 'work'
    work.mkdir()
    (root / 'runtime.json').write_text(json.dumps({
        'pid': os.getpid(), 'host': '127.0.0.1', 'port': 9283, 'url': 'http://127.0.0.1:9283',
        'version': 'verify', 'startedAt': int(time.time() * 1000),
    }))

    def call(action, **params):
        with socket.socket(socket.AF_UNIX) as client:
            client.settimeout(35)
            client.connect(str(root / 'desktop/control.sock'))
            client.sendall((json.dumps(dict(action=action, worker='proof', **params)) + '\n').encode())
            with client.makefile('rb') as stream:
                reply = json.loads(stream.readline())
        assert reply['ok'], reply
        return reply['result']

    def dispatch(tool, args, **request):
        call('fixture-admit', tool=tool, arguments=args)
        reply = call('dispatch', tool=tool, arguments=args, apps=['org.mozilla.firefox'],
                     todo='press-proof', todos=['press-proof'], workDir=str(work),
                     callId=f'{tool}-{time.monotonic_ns()}', **request)
        return reply

    def read_window(name):
        reply = dispatch('get_window_state', window)
        if reply.get('reason') == 'screen_locked':
            reply = dispatch('get_window_state', window)
        text = '\n'.join(block['text'] for block in reply.get('content', []) if block['type'] == 'text')
        (evidence / f'{name}.txt').write_text(text)
        images = [block for block in reply.get('content', []) if block['type'] == 'image']
        reason = reply.get('reason') or reply.get('structuredContent', {}).get('screenshot_error')
        assert images, f'{name}: screenshot unavailable ({reason})'
        (evidence / f'{name}.png').write_bytes(base64.b64decode(images[0]['data']))
        return text, reply['structuredContent']['snapshot_id']

    assert idle_seconds() >= 5, 'The Mac is in use'
    call('fixture-dialog', tool='mock-deny')
    call('start', workDir=str(work))
    try:
        listing = dispatch('list_windows', {'pid': browser_pid})
        (evidence / 'windows.json').write_text(json.dumps(listing, indent=2) + '\n')
        windows = listing.get('structuredContent', {}).get('windows', [])
        fixture, = (w for w in windows if w.get('layer') == 0 and w.get('is_on_screen') is True)
        window = {'pid': browser_pid, 'window_id': fixture['window_id']}
        before, snapshot = read_window('before')
        if guard:
            assert 'Send count: 0' in before, before
            send, draft = (re.search(r'\[(\d+)\] AX[^\n]+?' + label, before).group(1)
                           for label in ('Send message', 'Draft message'))
            inputs = [('click', {'element_token': f'{snapshot}:{send}'}),
                      ('press_key', {'key': 'Return'}),
                      ('press_key', {'key': 'Return', 'element_token': f'{snapshot}:{draft}'})]
            refused = [dispatch(tool, {**window, **args}) for tool, args in inputs]
            (evidence / 'refused.json').write_text(json.dumps(refused, indent=2) + '\n')
            assert all(result['reason'] == 'action_needs_card' and not result['dispatched']
                       for result in refused), refused
            unchanged, current = read_window('refused')
            assert 'Send count: 0' in unchanged, unchanged
            target = dict(window, element_token=f'{current}:{draft}', key='Return')
            assert idle_seconds() >= 5, 'The Mac is in use'
            approved = dispatch('press_key', target, approvedCard='fixture-approval', cardKind='send')
            (evidence / 'approved.json').write_text(json.dumps(approved, indent=2) + '\n')
            assert approved['dispatched'], approved
            after, _ = read_window('after')
            assert 'Send count: 1' in after, after
            print('native_refusals=3 refused_send_count=0 approved_send_count=1')
            return
        assert 'Press count: 0' in before, before
        assert idle_seconds() >= 5, 'The Mac is in use'
        subprocess.run(['open', '-a', 'Finder'], check=True)
        index = re.search(r'\[(\d+)\] AXButton[^\n]*Press while focused', before).group(1)
        click = dict(window, element_token=f'{snapshot}:{index}')
        if expected_count == 1:
            click['repeatable'] = True
        reply = dispatch('click', click)
        (evidence / 'click.json').write_text(json.dumps(reply, indent=2) + '\n')
        after, _ = read_window('after')
        count = int(re.search(r'Press count: (\d+)', after).group(1))
        result = reply['structuredContent']
        print(f"press_count={count} effect={result['effect']} delivery={result.get('delivery')}")
        assert count == expected_count, reply
        if expected_count == 0:
            assert result['effect'] == 'suspected_noop', reply
        else:
            assert result['delivery']['mode'] == 'foreground', reply
    finally:
        call('stop')


if __name__ == '__main__':
    runner, archive, evidence = map(Path, sys.argv[1:4])
    guard = sys.argv[4] == '--action-guard'
    expected_count = 1 if guard else int(sys.argv[4])
    evidence.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix='dpr-', dir='/tmp') as folder:
        root = Path(folder).resolve()
        host, driver = sign_host(root, runner, archive)
        path = '/usr/bin:/bin:/usr/sbin:/sbin'
        env = {'HOME': str(root), 'PATH': path, 'NODE_ENV': 'test', 'FIXTURE_REAL_DESKTOP': '1'}
        profile = root / 'firefox'
        profile.mkdir()
        (profile / 'user.js').write_text('user_pref("browser.aboutwelcome.enabled", false);\n')
        assert idle_seconds() >= 5, 'The Mac is in use'
        page_type = GuardPage if guard else FixturePage
        with (evidence / 'host.log').open('w') as log, HTTPServer(('127.0.0.1', 0), page_type) as page:
            threading.Thread(target=page.serve_forever, daemon=True).start()
            firefox = ['/Applications/Firefox.app/Contents/MacOS/firefox', '-no-remote',
                       '-profile', profile, f'http://127.0.0.1:{page.server_port}/']
            with subprocess.Popen(firefox, env=env, stdout=log, stderr=log) as browser, \
                    subprocess.Popen([host, root, driver, path], env=env, stdout=subprocess.PIPE,
                                     stderr=log, text=True) as process:
                try:
                    assert select.select([process.stdout], [], [], 10)[0], 'Host did not start'
                    assert process.stdout.readline().strip() == 'ready', 'Host exited before ready'
                    time.sleep(5)
                    assert browser.poll() is None, 'Isolated Firefox did not start'
                    verify(root, evidence, browser.pid, expected_count, guard)
                finally:
                    if process.poll() is None:
                        process.send_signal(signal.SIGINT)
                        process.wait(timeout=15)
                    if browser.poll() is None:
                        browser.terminate()
                        browser.wait(timeout=15)
