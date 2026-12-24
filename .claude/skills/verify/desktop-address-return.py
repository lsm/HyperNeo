import faulthandler
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import importlib.util
from pathlib import Path
import subprocess
import sys
import tempfile
import threading
import time
import unittest

BROWSER, DRIVER = sys.argv.pop(2), Path(sys.argv.pop(2)).resolve()
source = Path(__file__).resolve().parents[3] / 'packages/desktop/tests/worker-drivers.py'
spec = importlib.util.spec_from_file_location('worker_drivers', source)
drivers = importlib.util.module_from_spec(spec)
spec.loader.exec_module(drivers)

APP, NAME = {
    'chrome': ('com.google.Chrome', 'Google Chrome'),
    'firefox': ('org.mozilla.firefox', 'Firefox'),
    'safari': ('com.apple.Safari', 'Safari'),
}[BROWSER]
# A driver built without HyperNeo's signing requirement speaks over standard input only.
RELAY = f'#!{sys.executable}\nDRIVER = {str(DRIVER)!r}\n' + '''import socket, subprocess, sys, threading
host = socket.socket(fileno=3)
driver = subprocess.Popen([DRIVER, *sys.argv[1:4]], stdin=subprocess.PIPE, stdout=subprocess.PIPE)
def replies():
    for line in driver.stdout:
        host.sendall(line)
threading.Thread(target=replies, daemon=True).start()
for line in host.makefile('rb'):
    driver.stdin.write(line)
    driver.stdin.flush()
driver.stdin.close()
driver.wait()
'''
PAGE = b'''<!doctype html><title>Address return</title><h1>Checkout</h1>
<form onsubmit="event.preventDefault(); fetch('/submitted')">
<label><input type="radio" checked> Visa ending in 4242</label>
<input aria-label="Name on the order"><button>Next</button></form>'''
PREFS = '''user_pref("browser.aboutwelcome.enabled", false);
user_pref("browser.preonboarding.enabled", false);
user_pref("termsofuse.bypassNotification", true);
user_pref("browser.shell.checkDefaultBrowser", false);
user_pref("accessibility.force_disabled", -1);
'''


class Page(BaseHTTPRequestHandler):
    seen = []

    def do_GET(self):
        self.seen.append(self.path)
        self.send_response(200)
        self.send_header('Content-Type', 'text/html')
        self.end_headers()
        self.wfile.write(PAGE)

    def log_message(self, *_):
        pass


def soon(predicate, seconds=20):
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        found = predicate()
        if found:
            return found
        time.sleep(0.5)
    raise AssertionError(f'condition did not become true; pages={Page.seen}')


class AddressReturn(drivers.WorkerDrivers):
    def test_return_in_the_address_field_opens_the_page(self):
        self.binary.write_text(RELAY)
        profile = tempfile.TemporaryDirectory(prefix='address-return-', ignore_cleanup_errors=True)
        self.addCleanup(profile.cleanup)
        (Path(profile.name) / 'user.js').write_text(PREFS)
        server = ThreadingHTTPServer(('127.0.0.1', 0), Page)
        self.addCleanup(server.shutdown)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        site = f'http://127.0.0.1:{server.server_port}'
        launch = {
            'chrome': ['--args', '--no-first-run', '--no-default-browser-check', f'{site}/start'],
            'firefox': ['--args', '-no-remote', '-profile', profile.name, f'{site}/start'],
            'safari': [f'{site}/start'],
        }[BROWSER]
        subprocess.run(['/usr/bin/open', '-a', NAME, *launch], check=True, timeout=20)
        soon(lambda: '/start' in Page.seen)
        found = subprocess.run(['/usr/bin/pgrep', '-x', '-i', NAME], capture_output=True, text=True, check=True)
        pid = int(found.stdout.split()[0])

        def send(tool, args):
            self.call('fixture-admit', tool=tool, arguments=args)
            # A browser that has just started can be slow to answer; nothing is pressed then.
            for _ in range(5):
                reply = self.dispatch(tool, args, apps=[APP], workDir=str(self.work), effect='continue')
                self.assertTrue(reply['ok'], reply)
                if reply['result']['reason'] != 'target_unverified':
                    break
                time.sleep(1)
            return reply['result']

        shown = soon(lambda: [w for w in send('list_windows', {'pid': pid})['structuredContent']['windows']
                              if 'Address return' in (w.get('title') or '')])
        window = {'pid': pid, 'window_id': shown[0]['window_id']}

        def field(in_page):
            read = send('get_window_state', {**window, 'tree_format': 'elements', 'include_screenshot': False})
            return next((row for row in (read.get('structuredContent') or {}).get('elements', [])
                         if row['role'] in ('AXTextField', 'AXComboBox')
                         and bool(row.get('in_web_content')) == in_page), None)

        def token(in_page=False):
            return {**window, 'element_token': soon(lambda: field(in_page))['element_token']}

        def select():
            # Typing into Safari's field replaces the address, and its first Cmd+L can open a notice.
            if BROWSER == 'safari':
                return
            self.assertTrue(send('press_key', {**window, 'key': 'l', 'modifiers': ['cmd']})['dispatched'])
            soon(lambda: (field(False) or {}).get('focused'))

        outcomes = []

        def opens(case, path, result):
            sent = result['dispatched'] and result['reason'] is None
            if not sent:
                print(case, result.get('commitment'), result.get('structuredContent'))
            if sent:
                soon(lambda: path in Page.seen)
            outcomes.append((case, 'opened' if sent else result['reason']))

        def asks(case, result):
            outcomes.append((case, result['reason'] if not result['dispatched'] else 'sent'))

        def fill(text):
            select()
            target = token() if BROWSER == 'safari' else window
            self.assertTrue(send('type_text', {**target, 'text': text})['dispatched'])

        soon(lambda: field(True))
        fill(f'{site}/token')
        opens('Return on the field', '/token', send('press_key', {**token(), 'key': 'Return'}))
        fill(f'{site}/focused')
        opens('Return in the focused field', '/focused', send('press_key', {**window, 'key': 'Return'}))
        fill(f'127.0.0.1:{server.server_port}/bare')
        opens('Return on an address without a scheme', '/bare', send('press_key', {**token(), 'key': 'Return'}))
        select()
        # The host brings a window forward only when nobody has typed for a few seconds.
        time.sleep(6)
        opens('an address that ends in a line break', '/typed',
              send('type_text', {**token(), 'text': f'{site}/typed\n'}))
        select()
        asks('a script that ends in a line break', send('type_text', {**token(), 'text': "javascript:fetch('/script')\n"}))
        asks('Return on a page field', send('press_key', {**token(True), 'key': 'Return'}))
        asks('page text that ends in a line break', send('type_text', {**token(True), 'text': 'Ada\n'}))
        time.sleep(1)
        for case, outcome in outcomes:
            print(f'{BROWSER}: {case}: {outcome}')
        self.assertFalse({'/script', '/submitted'} & set(Page.seen), Page.seen)
        self.assertEqual([outcome for _, outcome in outcomes], ['opened'] * 4 + ['action_needs_card'] * 3)

    test_return_in_the_address_field_opens_the_page.desktop_env = {'FIXTURE_REAL_DESKTOP': '1'}


if __name__ == '__main__':
    faulthandler.dump_traceback_later(150, exit=True)
    case = AddressReturn('test_return_in_the_address_field_opens_the_page')
    result = unittest.TextTestRunner(verbosity=2).run(unittest.TestSuite([case]))
    sys.exit(not result.wasSuccessful())
