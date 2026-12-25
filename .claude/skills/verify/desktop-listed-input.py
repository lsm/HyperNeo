import json
import os
from pathlib import Path
import runpy
import subprocess

driver = runpy.run_path('packages/desktop/tests/worker-drivers.py')
host = driver['WorkerDrivers']('test_an_input_the_driver_lists_is_sent_whole_and_any_other_is_refused')
try:
    host.setUp()
    pid = driver['finder']()
    window = driver['owned_window'](pid)
    host.call('fixture-admit', tool='set_value', arguments=dict(pid=pid, window_id=window))
    host.start()
    proof = subprocess.run(['bun', Path(__file__).with_suffix('.ts'), host.root, str(pid), str(window)],
                           env={'HOME': str(host.root), 'PATH': os.environ['PATH'], 'NODE_ENV': 'test'})
    proof.check_returncode()
    sent = [json.loads(line.split(' ', 2)[2]) for line in next(host.work.glob('log-*')).read_text().splitlines()
            if line.startswith('call listed_input ')]
    assert [len(call['rows']) for call in sent] == [1, 20, 2], sent
    print(f'driver_calls={len(sent)}')
finally:
    host.doCleanups()
