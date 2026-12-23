import importlib.util
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

source = Path(__file__).resolve().parents[3] / 'packages/desktop/tests/worker-drivers.py'
spec = importlib.util.spec_from_file_location('worker_drivers', source)
drivers = importlib.util.module_from_spec(spec)
spec.loader.exec_module(drivers)


def text_edits():
    found = subprocess.run(['/usr/bin/pgrep', '-x', 'TextEdit'], capture_output=True, text=True).stdout
    return set(map(int, found.split()))


class TextAreaClick(drivers.WorkerDrivers):
    def test_a_point_in_an_unnamed_text_area_is_clicked(self):
        folder = tempfile.TemporaryDirectory(prefix='text-area-')
        self.addCleanup(folder.cleanup)
        note = Path(folder.name) / 'note.txt'
        note.write_text('Synthetic note\n')
        before = text_edits()
        subprocess.run(['/usr/bin/open', '-n', '-g', '-F', '-a', 'TextEdit', str(note)], check=True)
        drivers.wait_until(lambda: text_edits() - before)
        pid, = text_edits() - before
        self.pids.append(pid)
        drivers.wait_until(lambda: drivers.owned_window(pid, required=False, on_screen=True))
        target = {'pid': pid, 'window_id': drivers.owned_window(pid, on_screen=True)}
        (self.work / 'approval.json').write_text(json.dumps({'elements': [
            {'role': 'AXTextArea', 'walk_order': 1, 'element_token': 's00000009:1',
             'frame': {'x': 100, 'y': 80, 'w': 800, 'h': 570}}]}))
        self.call('fixture-admit', tool='click', arguments=target)
        self.dispatch('get_window_state', dict(target, fixture_frame=True),
                      apps=['com.apple.TextEdit'], workDir=str(self.work))
        self.pids.append(json.loads((self.lifecycle() / 'driver.json').read_text())['pid'])
        reply = self.dispatch('click', dict(target, x=400, y=400),
                              apps=['com.apple.TextEdit'], workDir=str(self.work))['result']
        self.assertEqual((reply['decision'], reply['reason'], reply['dispatched']), ('allowed', None, True), reply)
        log = next(self.work.glob('log-*')).read_text().splitlines()
        clicks = [json.loads(line[len('call click '):]) for line in log if line.startswith('call click ')]
        self.assertEqual([(click['x'], click['y'], click['action']) for click in clicks], [(400, 400, 'focus')])
        print('text_area_click=dispatched driver_clicks=1')

    test_a_point_in_an_unnamed_text_area_is_clicked.desktop_env = {'FIXTURE_REAL_DESKTOP': '1'}


if __name__ == '__main__':
    case = TextAreaClick('test_a_point_in_an_unnamed_text_area_is_clicked')
    result = unittest.TextTestRunner(verbosity=2).run(unittest.TestSuite([case]))
    sys.exit(not result.wasSuccessful())
