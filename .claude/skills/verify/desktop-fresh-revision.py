import importlib.util
import json
import os
from pathlib import Path
import plistlib
import re
import select
import signal
import socket
import subprocess
import sys
import tempfile
import time

source = Path(__file__).with_name('desktop-press-retry.py')
spec = importlib.util.spec_from_file_location('press_retry', source)
press_retry = importlib.util.module_from_spec(spec)
spec.loader.exec_module(press_retry)

APP = 'io.hyperneo.verify.page'
PAGE = '''<!doctype html><title>Fresh revision</title><h1>Fresh revision</h1>
<button onclick="now.textContent='Shown at once'">Open list</button><p id="now">-</p>
<button onclick="setTimeout(() => late.innerHTML = item, 700)">Show more</button><div id="late"></div>
<p id="picked">-</p><button>Plain</button>
<script>const item = `<button onclick="picked.textContent='Late row opened'">Late row</button>`</script>'''
WINDOW = '''import AppKit
import WebKit
let app = NSApplication.shared
app.setActivationPolicy(.accessory)
let window = NSWindow(contentRect: NSRect(x: 60, y: 60, width: 480, height: 420),
                      styleMask: [.titled], backing: .buffered, defer: false)
window.title = "Fresh revision"
let web = WKWebView(frame: window.contentView!.bounds)
window.contentView!.addSubview(web)
web.loadHTMLString(CommandLine.arguments[1], baseURL: URL(string: "https://revision.example"))
window.orderFrontRegardless()
DispatchQueue.main.asyncAfter(deadline: .now() + 90) { exit(0) }
app.run()
'''


def web_window(root):
    contents = root / 'Page.app/Contents'
    (contents / 'MacOS').mkdir(parents=True)
    (contents / 'Info.plist').write_bytes(plistlib.dumps(
        {'CFBundleIdentifier': APP, 'CFBundleName': 'Page', 'CFBundleExecutable': 'page',
         'CFBundlePackageType': 'APPL'}))
    code = root / 'window.swift'
    code.write_text(WINDOW)
    binary = contents / 'MacOS/page'
    subprocess.run(['swiftc', code, '-o', binary], check=True)
    subprocess.run(['codesign', '--force', '--sign', os.environ['APPLE_SIGNING_IDENTITY'], '--timestamp=none',
                    contents.parent], check=True)
    return binary


def verify(root, evidence, pid):
    work = root / 'work'
    work.mkdir()
    (root / 'runtime.json').write_text(json.dumps({
        'pid': os.getpid(), 'host': '127.0.0.1', 'port': 9283, 'url': 'http://127.0.0.1:9283',
        'version': 'verify', 'startedAt': int(time.time() * 1000),
    }))
    steps = []

    def call(action, **params):
        with socket.socket(socket.AF_UNIX) as client:
            client.settimeout(35)
            client.connect(str(root / 'desktop/control.sock'))
            client.sendall((json.dumps(dict(action=action, worker='proof', **params)) + '\n').encode())
            with client.makefile('rb') as stream:
                reply = json.loads(stream.readline())
        assert reply['ok'], reply
        return reply['result']

    def dispatch(tool, args, refused=None):
        call('fixture-admit', tool=tool, arguments=args)
        reply = call('dispatch', tool=tool, arguments=args, apps=[APP], todo='revision', todos=['revision'],
                     workDir=str(work), callId=f'{tool}-{time.monotonic_ns()}')
        text = '\n'.join(block['text'] for block in reply.get('content', []) if block['type'] == 'text')
        assert (reply['dispatched'], reply['reason']) == (refused is None, refused), reply
        steps.append(tool)
        (evidence / f'{len(steps)}-{tool}.txt').write_text(text)
        return text, reply.get('structuredContent', {})

    def row(text, label):
        return re.search(r'\[(\d+)\] AXButton[^\n]*' + label, text).group(1)

    call('fixture-dialog', tool='mock-deny')
    call('start', workDir=str(work))
    try:
        _, listing = dispatch('list_windows', {'pid': pid})
        shown, = (w for w in listing['windows'] if w.get('title') == 'Fresh revision')
        window = {'pid': pid, 'window_id': shown['window_id']}
        for _ in range(5):
            page, state = dispatch('get_window_state', window)
            if 'Plain' in page:
                break
            time.sleep(1)
        for label, shown in (('Open list', 'Shown at once'), ('Show more', 'Late row'), ('Late row', 'Late row opened')):
            target = dict(window, element_token=f"{state['snapshot_id']}:{row(page, label)}",
                          ui_tree_revision=state['ui_tree_revision'])
            dispatch('click', target)
            time.sleep(1)
            dispatch('click', target, refused='stale_revision')
            page, state = dispatch('get_window_state', window)
            assert shown in page, page
            print(f'{label}: sent on the first try, refused after the page changed')
    finally:
        call('stop')


if __name__ == '__main__':
    runner, archive, evidence = map(Path, sys.argv[1:4])
    evidence.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix='dfr-', dir='/tmp') as folder:
        root = Path(folder).resolve()
        host, driver = press_retry.sign_host(root, runner, archive)
        binary = web_window(root)
        path = '/usr/bin:/bin:/usr/sbin:/sbin'
        env = {'HOME': str(root), 'PATH': path, 'NODE_ENV': 'test', 'FIXTURE_REAL_DESKTOP': '1'}
        with (evidence / 'host.log').open('w') as log, \
                subprocess.Popen([binary, PAGE], stdout=log, stderr=log) as page, \
                subprocess.Popen([host, root, driver, path], env=env, stdout=subprocess.PIPE,
                                 stderr=log, text=True) as process:
            try:
                assert select.select([process.stdout], [], [], 10)[0], 'Host did not start'
                assert process.stdout.readline().strip() == 'ready', 'Host exited before ready'
                time.sleep(3)
                verify(root, evidence, page.pid)
            finally:
                if process.poll() is None:
                    process.send_signal(signal.SIGINT)
                    process.wait(timeout=15)
                page.terminate()
