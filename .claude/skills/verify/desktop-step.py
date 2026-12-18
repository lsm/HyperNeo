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

    def send(step, default=None, **params):
        key = step['tool'] == 'press_key'
        row = dict(walk_order=1, role='AXTextField' if key else 'AXButton', label=step['label'])
        tree = dict(window, window_title=step['page'], located=1, elements=[row])
        (host.work / 'approval.json').write_text(json.dumps(tree))
        args = dict(window, element_token='s00000009:1', fixture_nudge=True)
        if key:
            args['key'] = 'Return'
            args['fixture_key'] = {'default': {'label': default}}
        return host.dispatch(step['tool'], args, workDir=str(host.work), **params)['result']

    for step, site in [(first, 'https://other.example'), (dict(first, page='Review'), plan['site']),
                       (dict(first, label='Book and pay'), plan['site'])]:
        assert send(step, approvedCard='card', stepPlan=dict(plan, site=site))['reason'] == 'action_needs_card'
    assert send(first, approvedCard='card', stepPlan=plan)['dispatched']
    assert send(first)['reason'] == 'action_needs_card'
    refused = send(second, default='Submit')
    assert refused['reason'] == 'action_needs_card' and not refused['dispatched']
    assert send(second)['dispatched']
    assert send(second)['reason'] == 'action_needs_card'
    print('PASS approved=2 refused=6')
finally:
    host.doCleanups()
