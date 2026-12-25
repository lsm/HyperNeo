import ctypes
import os
from pathlib import Path
import re
import runpy
import shlex
import subprocess
import sys
import tempfile
import time

driver_binary = Path(sys.argv.pop(2)).resolve(strict=True)
drivers = runpy.run_path('packages/desktop/tests/worker-drivers.py')
FIREFOX = '/Applications/Firefox.app/Contents/MacOS/firefox'
PAGE = '''<!doctype html><title>name=0 password=0</title>
<label>Name <input id="name"></label>
<label>Password <input id="password" type="password"></label>
<script>
  const size = (id) => document.getElementById(id).value.length;
  setInterval(() => { document.title = `name=${size('name')} password=${size('password')}`; }, 50);
</script>'''



def activate(pid):
    ax = ctypes.CDLL('/System/Library/Frameworks/ApplicationServices.framework/ApplicationServices')
    cf = ctypes.CDLL('/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation')
    ax.AXUIElementCreateApplication.restype = ctypes.c_void_p
    ax.AXUIElementSetAttributeValue.argtypes = [ctypes.c_void_p] * 3
    cf.CFStringCreateWithCString.restype = ctypes.c_void_p
    cf.CFStringCreateWithCString.argtypes = [ctypes.c_void_p, ctypes.c_char_p, ctypes.c_uint32]
    name = cf.CFStringCreateWithCString(None, b'AXFrontmost', 0x08000100)
    app = ax.AXUIElementCreateApplication(pid)
    error = ax.AXUIElementSetAttributeValue(app, name, ctypes.c_void_p.in_dll(cf, 'kCFBooleanTrue'))
    assert error == 0, f'could not bring the test browser forward: {error}'
    time.sleep(0.5)


class PasswordValue(drivers['WorkerDrivers']):
    def open_form(self, tool, html=PAGE):
        self.binary.write_text(f'#!/bin/bash\nexec {shlex.quote(str(driver_binary))} "${{@:1:3}}" <&3 >&3\n')
        folder = tempfile.TemporaryDirectory(prefix='password-value-', ignore_cleanup_errors=True)
        self.addCleanup(folder.cleanup)
        page = Path(folder.name) / 'form.html'
        page.write_text(html)
        profile = Path(folder.name) / 'profile'
        profile.mkdir()
        (profile / 'user.js').write_text('user_pref("browser.aboutwelcome.enabled", false);\n'
                                         'user_pref("datareporting.policy.dataSubmissionEnabled", false);\n'
                                         'user_pref("browser.preonboarding.enabled", false);\n'
                                         'user_pref("accessibility.force_disabled", -1);\n')
        browser = subprocess.Popen(
            [FIREFOX, '--no-remote', '--profile', str(profile), page.as_uri()],
            env={'HOME': os.environ['HOME'], 'PATH': '/usr/bin:/bin'},
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        self.addCleanup(browser.wait)
        self.addCleanup(browser.terminate)
        drivers['wait_until'](lambda: drivers['owned_window'](browser.pid, required=False, on_screen=True))
        target = {'pid': browser.pid, 'window_id': drivers['owned_window'](browser.pid, on_screen=True)}
        self.call('fixture-admit', tool=tool, arguments=target)

        def send(tool, args):
            return self.dispatch(tool, dict(target, **args), apps=['org.mozilla.firefox'],
                                 workDir=str(self.work))['result']

        def form():
            reply = send('get_window_state', {'include_screenshot': False})
            tree = ''.join(block.get('text', '') for block in reply.get('content', []))
            snapshot = reply.get('structuredContent', {}).get('snapshot_id')
            self.revision = reply.get('structuredContent', {}).get('ui_tree_revision')
            rows = re.findall(r'\[(\d+)\] AXTextField[^\n]*?\b(Name|Password)\b', tree)
            return tree, {name: f'{snapshot}:{row}' for row, name in rows}

        def settled():
            reads = []
            for _ in range(3):
                reads.append({name: token.split(':')[1] for name, token in form()[1].items()})
                time.sleep(0.5)
            return len(reads[0]) == 2 and reads[0] == reads[1] == reads[2]

        drivers['wait_until'](settled)
        return browser, send, form

    def page_state(self, form):
        return re.search(r'name=\d+ password=\d+', form()[0]).group()

    def test_only_the_ordinary_field_changes(self):
        browser, send, form = self.open_form('set_value')
        for name in ('Name', 'Password'):
            activate(browser.pid)
            reply = send('set_value', {'element_token': form()[1][name], 'value': 'synthetic'})
            print(f"{name}: reason={reply['reason']} dispatched={reply['dispatched']}")
        state = self.page_state(form)
        print(f'page: {state}')
        self.assertEqual(state, 'name=9 password=0')

    def test_text_is_typed_only_into_the_ordinary_field(self):
        browser, send, form = self.open_form(
            'type_text', PAGE + "<script>document.getElementById('password').focus()</script>")

        def type_into(label, name=None):
            activate(browser.pid)
            token = form()[1].get(name)
            self.assertIsInstance(self.revision, int)
            given = {'element_token': token} if token else {}
            reply = send('type_text', dict(given, text='synthetic', ui_tree_revision=self.revision))
            time.sleep(0.5)
            print(f"{label}: reason={reply['reason']} dispatched={reply['dispatched']} page: {self.page_state(form)}")

        type_into('focused password')
        for name in ('Name', 'Password'):
            type_into(name, name)
        activate(browser.pid)
        send('click', {'element_token': form()[1]['Name']})
        type_into('focused name')
        type_into('name after the page changed', 'Name')
        self.assertEqual(self.page_state(form), 'name=27 password=0')

    def test_keys_reach_only_the_ordinary_field(self):
        browser, send, form = self.open_form(
            'press_key', PAGE + "<script>document.getElementById('password').focus()</script>")

        def press(label, name=None):
            activate(browser.pid)
            token = form()[1].get(name)
            given = {'element_token': token} if token else {}
            reply = send('press_key', dict(given, key='a', ui_tree_revision=self.revision))
            time.sleep(0.5)
            print(f"{label}: reason={reply['reason']} dispatched={reply['dispatched']} page: {self.page_state(form)}")

        press('focused password')
        for name in ('Name', 'Password'):
            press(name, name)
        activate(browser.pid)
        send('click', {'element_token': form()[1]['Name']})
        press('focused name')
        self.assertEqual(self.page_state(form), 'name=2 password=0')

    for test in (test_only_the_ordinary_field_changes, test_text_is_typed_only_into_the_ordinary_field,
                 test_keys_reach_only_the_ordinary_field):
        test.desktop_env = {'FIXTURE_REAL_DESKTOP': '1'}
    del test


if __name__ == '__main__':
    unittest = drivers['unittest']
    cases = [PasswordValue(name) for name in (
        'test_only_the_ordinary_field_changes', 'test_text_is_typed_only_into_the_ordinary_field',
        'test_keys_reach_only_the_ordinary_field')]
    result = unittest.TextTestRunner(verbosity=2).run(unittest.TestSuite(cases))
    sys.exit(not result.wasSuccessful())
