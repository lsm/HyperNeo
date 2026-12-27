import os
import re
from pathlib import Path
import runpy
import subprocess
import sys

driver = runpy.run_path('packages/desktop/tests/worker-drivers.py')
host = driver['WorkerDrivers']('test_approved_click_uses_the_checked_revision_only_for_an_unchanged_page')
try:
    host.setUp()
    pid = driver['finder']()
    window = driver['owned_window'](pid)
    for tool in ('click', 'get_window_state', 'type_text'):
        host.call('fixture-admit', tool=tool, arguments=dict(pid=pid, window_id=window))
    host.start()
    proof = subprocess.run(['bun', Path(sys.argv[1]) if len(sys.argv) > 1 else Path(__file__).with_suffix('.ts'),
                            host.root, str(pid), str(window)], stdout=subprocess.PIPE, text=True,
                           env={'HOME': str(host.root), 'PATH': os.environ['PATH'], 'NODE_ENV': 'test',
                                **{name: os.environ[name] for name in
                                   ('TMPDIR', 'NODE_PATH', 'VERIFY_BROWSER', 'VERIFY_WEB_DIST', 'EVIDENCE') if name in os.environ}})
    print(proof.stdout, end='')
    proof.check_returncode()
    clicks = next(host.work.glob('log-*')).read_text().count('call click ')
    assert clicks == int(re.search(r'(?:approved|sent)=(\d+)', proof.stdout)[1])
    print(f'driver_clicks={clicks}')
finally:
    host.doCleanups()
