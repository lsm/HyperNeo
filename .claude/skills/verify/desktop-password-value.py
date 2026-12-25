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
    def test_only_the_ordinary_field_changes(self):
        self.binary.write_text(f'#!/bin/bash\nexec {shlex.quote(str(driver_binary))} "${{@:1:3}}" <&3 >&3\n')
        folder = tempfile.TemporaryDirectory(prefix='password-value-', ignore_cleanup_errors=True)
        self.addCleanup(folder.cleanup)
        page = Path(folder.name) / 'form.html'
        page.write_text(PAGE)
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
        self.call('fixture-admit', tool='set_value', arguments=target)

        def send(tool, args):
            return self.dispatch(tool, dict(target, **args), apps=['org.mozilla.firefox'],
                                 workDir=str(self.work))['result']

        def form():
            reply = send('get_window_state', {'include_screenshot': False})
            tree = ''.join(block.get('text', '') for block in reply.get('content', []))
            snapshot = reply.get('structuredContent', {}).get('snapshot_id')
            rows = re.findall(r'\[(\d+)\] AXTextField[^\n]*?\b(Name|Password)\b', tree)
            return tree, {name: f'{snapshot}:{row}' for row, name in rows}

        def settled():
            reads = []
            for _ in range(3):
                reads.append({name: token.split(':')[1] for name, token in form()[1].items()})
                time.sleep(0.5)
            return len(reads[0]) == 2 and reads[0] == reads[1] == reads[2]

        drivers['wait_until'](settled)
        for name in ('Name', 'Password'):
            activate(browser.pid)
            reply = send('set_value', {'element_token': form()[1][name], 'value': 'synthetic'})
            print(f"{name}: reason={reply['reason']} dispatched={reply['dispatched']}")
        state = re.search(r'name=\d+ password=\d+', form()[0]).group()
        print(f'page: {state}')
        self.assertEqual(state, 'name=9 password=0')

    test_only_the_ordinary_field_changes.desktop_env = {'FIXTURE_REAL_DESKTOP': '1'}


if __name__ == '__main__':
    unittest = drivers['unittest']
    case = PasswordValue('test_only_the_ordinary_field_changes')
    result = unittest.TextTestRunner(verbosity=2).run(unittest.TestSuite([case]))
    sys.exit(not result.wasSuccessful())
