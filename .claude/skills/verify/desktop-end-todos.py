import os
from pathlib import Path
import runpy
import subprocess

driver = runpy.run_path('packages/desktop/tests/worker-drivers.py')
host = driver['WorkerDrivers']('test_an_ended_todo_stops_its_waiting_call_until_listed_live')
try:
    host.setUp()
    pid = driver['finder']()
    window = driver['owned_window'](pid)
    dock = int(subprocess.check_output(['/usr/bin/pgrep', '-x', 'Dock']).split()[0])
    host.call('fixture-admit', tool='click', arguments=dict(pid=pid, window_id=window))
    host.call('fixture-admit', tool='click', arguments=dict(pid=dock))
    for worker in ('worker-b', 'worker-c'):
        (host.work / worker).mkdir()
    proof = subprocess.run(['bun', Path(__file__).with_suffix('.ts'), host.root, str(pid), str(window)],
                           stdout=subprocess.PIPE, text=True,
                           env={'HOME': str(host.root), 'PATH': os.environ['PATH'], 'NODE_ENV': 'test'})
    print(proof.stdout, end='')
    proof.check_returncode()
    host.daemon()
    host.crash_and_restart()
    stale = host.dispatch('click', dict(pid=pid, window_id=window, x=10, y=10), worker='worker-b',
                          workDir=str(host.work / 'worker-b'), todo='todo-worker-b',
                          todos=['todo-worker-a', 'todo-worker-b', 'todo-worker-c'], callId='after-restart')
    assert stale['result']['reason'] == 'turn_stopped', stale
    print('restarted host: a press for todo-worker-b with the old live list: not sent (turn_stopped)')
    clicks = sum(log.read_text().count('call click ') for log in host.root.rglob('log-*'))
    assert clicks == 0, clicks
    print(f'driver_clicks={clicks}')
finally:
    host.doCleanups()
