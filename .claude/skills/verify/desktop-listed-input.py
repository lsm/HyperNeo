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
    (host.work / 'form.json').write_text(json.dumps({
        's00000001:1': {'walk_order': 1, 'role': 'AXTextField', 'label': 'Name'},
        's00000001:2': {'walk_order': 2, 'role': 'AXTextField', 'label': 'City'},
        's00000001:3': {'walk_order': 3, 'role': 'AXTextField', 'subrole': 'AXSecureTextField'}}))
    proof = subprocess.run(['bun', Path(__file__).with_suffix('.ts'), host.root, str(pid), str(window)],
                           env={'HOME': str(host.root), 'PATH': os.environ['PATH'], 'NODE_ENV': 'test'})
    proof.check_returncode()
    sent = [json.loads(line.split(' ', 2)[2]) for line in next(host.work.glob('log-*')).read_text().splitlines()
            if line.startswith('call listed_input ')]
    assert [[row['element_token'] for row in call['rows']] for call in sent] == [['s00000001:1', 's00000001:2']], sent
    print(f'driver_calls={len(sent)}')
finally:
    host.doCleanups()
