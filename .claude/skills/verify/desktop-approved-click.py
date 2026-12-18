import os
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
    for tool in ('click', 'get_window_state'):
        host.call('fixture-admit', tool=tool, arguments=dict(pid=pid, window_id=window))
    host.start()
    subprocess.run(['bun', Path(sys.argv[1]) if len(sys.argv) > 1 else Path(__file__).with_suffix('.ts'),
                    host.root, str(pid), str(window)], check=True,
                   env={'HOME': str(host.root), 'PATH': os.environ['PATH'], 'NODE_ENV': 'test'})
    log = next(host.work.glob('log-*')).read_text()
    assert log.count('call click ') == 2
    print('driver_clicks=2')
finally:
    host.doCleanups()
