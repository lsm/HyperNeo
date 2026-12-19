import json
import runpy

driver = runpy.run_path('packages/desktop/tests/worker-drivers.py')
host = driver['WorkerDrivers']('test_approved_click_uses_the_checked_revision_only_for_an_unchanged_page')
try:
    host.setUp()
    pid = driver['finder']()
    window = dict(pid=pid, window_id=driver['owned_window'](pid))
    for tool in ('click', 'get_window_state', 'press_key'):
        host.call('fixture-admit', tool=tool, arguments=window)
    host.start()
    first = dict(tool='click', page='Search', label='Book now', leadsTo='Available lots')
    second = dict(tool='press_key', page='Details', label='Name', leadsTo='Autofill')
    plan = dict(site='https://example.org', steps=[first, second])

    def send(step, default=None, retry=False, moved=False, **params):
        key = step['tool'] == 'press_key'
        row = dict(walk_order=1, role='AXTextField' if key else 'AXButton', label=step['label'])
        tree = dict(window, window_title=step['page'], located=1, elements=[row])
        (host.work / 'approval.json').write_text(json.dumps(tree))
        args = dict(window, element_token='s00000009:1', fixture_nudge=True)
        if retry:
            args.update(fixture_effect='refused', fixture_away=True, fixture_ui_moves=moved)
        if key:
            args['key'] = 'Return'
            args['fixture_key'] = {'default': {'label': default}}
        return host.dispatch(step['tool'], args, workDir=str(host.work), **params)['result']

    for step, site in [(first, 'https://other.example'), (dict(first, page='Review'), plan['site']),
                       (dict(first, label='Book and pay'), plan['site'])]:
        assert send(step, approvedCard='card', stepPlan=dict(plan, site=site))['reason'] == 'action_needs_card'
    assert send(first, retry=True, moved=True, approvedCard='card', stepPlan=plan)['reason'] == 'driver_error'
    (host.work / 'ui-moved').unlink()
    assert send(first, retry=True, approvedCard='card', stepPlan=plan)['structuredContent']['effect'] == 'confirmed'
    calls = next(host.work.glob('log-*')).read_text().splitlines()
    modes = [json.loads(line[len('call click '):])['delivery_mode'] for line in calls if line.startswith('call click ')]
    assert modes == ['background', 'background', 'foreground'], modes
    assert send(first)['reason'] == 'action_needs_card'
    refused = send(second, default='Submit')
    assert refused['reason'] == 'action_needs_card' and not refused['dispatched']
    assert send(second)['dispatched']
    assert send(second)['reason'] == 'action_needs_card'
    print('PASS approved=2 refused=7 foreground=1')
finally:
    host.doCleanups()
