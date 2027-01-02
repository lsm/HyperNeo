from concurrent.futures import ThreadPoolExecutor
import contextlib
import ctypes
import json
import os
from pathlib import Path
import plistlib
import select
import shutil
import signal
import socket
import struct
import subprocess
import sys
import tempfile
import time
import unittest
from unittest import mock

RUNNER = Path(sys.argv.pop(1)).resolve()
LEGACY_HOST = '--legacy-host' in sys.argv
if LEGACY_HOST:
    sys.argv.remove('--legacy-host')
SIGNED = 'P5R65T296V.io.hyperneo.app' in subprocess.run(
    ['/usr/bin/codesign', '-d', '--entitlements', '-', '--xml', str(RUNNER)], capture_output=True, text=True).stdout
FAKE = f'#!{sys.executable}\n' + '''import json, os, socket, subprocess, sys, time
assert sys.argv[1:3] == ['__private-worker', '--generation'] and sys.argv[4:] == ['--transport-fd=3']
assert 'FIXTURE_PARENT_ONLY' not in os.environ
assert not any('API_KEY' in key for key in os.environ)
generation, home = sys.argv[3], os.environ['HOME']
channel = socket.socket(fileno=3)
assert channel.family == socket.AF_UNIX and channel.type == socket.SOCK_STREAM
open(os.path.join(home, 'd.pid'), 'w').write(str(os.getpid()))
if '/slow/' in home:
    open(os.path.join(home, 'd.starting'), 'w').close()
    while not os.path.exists(os.path.join(home, 'd.release')):
        time.sleep(0.01)
log = open(os.path.join(os.path.dirname(home), 'log-' + os.path.basename(home)), 'a', buffering=1)
revision = 0
reader = None
given = {}
with channel.makefile('rb') as stream:
    for line in stream:
        request = json.loads(line)
        name = request.get('name')
        entry = request['operation']
        if name is not None:
            entry += ' ' + name + ' ' + json.dumps(request.get('arguments'))
        log.write(entry + '\\n')
        result = {'ready': True, 'pid': os.getpid(), 'metadata': {
            'driver_version': '0.91.1', 'contract_version': '0.9.0'},
            'name': request.get('name'), 'arguments': request.get('arguments')}
        if name is not None and request.get('arguments', {}).get('fixture_error'):
            result = {'isError': True, 'content': [{'type': 'text', 'text': 'Call get_window_state first'}],
                      'structuredContent': {'code': 'no_screenshot'}}
        if name == 'list_windows' and request.get('arguments', {}).get('fixture_windows'):
            result = {'content': [{'type': 'text', 'text': 'every window'}], 'structuredContent': {'windows': [
                {'pid': pid, 'app_name': 'App', 'title': f'Secret {pid}', 'window_id': pid}
                for pid in request['arguments']['fixture_windows']]}}
        stack = os.path.join(os.path.dirname(home), 'windows.json')
        if name in ('bring_to_front', 'list_windows'):
            if os.path.exists(os.path.join(os.path.dirname(home), 'hold-' + name)):
                time.sleep(3.5)
            if os.path.exists(os.path.join(os.path.dirname(home), 'bad-' + name)):
                request['request_id'] += 1
        if name == 'list_windows' and not request.get('arguments'):
            result['structuredContent'] = {'windows': []}
        if name == 'list_windows' and os.path.exists(stack):
            result = {'structuredContent': {'windows': json.load(open(stack))}}
        copy_on_list = os.path.join(os.path.dirname(home), 'copy-on-list')
        if name == 'list_windows' and os.path.exists(copy_on_list):
            subprocess.run(json.load(open(copy_on_list)), check=True)
            os.remove(copy_on_list)
        if name is not None and request.get('arguments', {}).get('fixture_locked'):
            if name == 'get_window_state':
                result = {'structuredContent': {'degraded_reason': 'screen_locked: window is hidden'}}
            else:
                result = {'isError': True, 'structuredContent': {'code': 'screen_locked', 'effect': 'refused'}}
        arguments = request.get('arguments') or {}
        if arguments.get('session') == 'hyperneo-zoom' and os.path.exists(os.path.join(os.path.dirname(home), 'lock-zoom')):
            result = {'structuredContent': {'degraded_reason': 'screen_locked: window is hidden'}}
        terms_file = os.path.join(os.path.dirname(home), 'payment-terms.json')
        terms = json.load(open(terms_file)) if os.path.exists(terms_file) else []
        token = arguments.get('element_token') or (arguments.get('locate') or {}).get('element_token') or ''
        selected = next((row for at, row in enumerate(terms, 9) if token.endswith(f':{at}')), None)
        if name == 'click' and selected is not None:
            selected['value'] = '0' if selected['value'] == '1' else '1'
            with open(terms_file, 'w') as file:
                json.dump(terms, file)
        if name == 'bring_to_front':
            pid, window = arguments['pid'], arguments['window_id']
            outcome = os.path.join(os.path.dirname(home), 'raise-outcome')
            if os.path.exists(outcome):
                arguments[open(outcome).read()] = True
            focus = os.path.join(os.path.dirname(home), 'on-raise.json')
            if os.path.exists(focus):
                os.replace(focus, os.path.join(os.path.dirname(home), 'approval.json'))
                if os.path.exists(os.path.join(os.path.dirname(home), 'ui-stable')):
                    os.remove(os.path.join(os.path.dirname(home), 'ui-stable'))
            unmet = (['front_in_process_on_display'] if arguments.get('fixture_sibling')
                     else ['stability_confirmed'] if arguments.get('fixture_obstructed') else [])
            result = {'structuredContent': {'pid': pid, 'window_id': window, 'activated': not unmet,
                      'front_window_id': window + int(bool(arguments.get('fixture_sibling'))),
                      'exact_window_effect': {'verified': not unmet}}}
            if unmet:
                result['isError'] = True
                result['structuredContent'].update(code='foreground_unavailable', failing_predicates=unmet)
            if arguments.get('fixture_unavailable'):
                result = {'isError': True, 'structuredContent': {'code': 'unknown_tool', 'hint': 'Try bring_to_front.'}}
        escalated = arguments.get('fixture_effect') and arguments.get('delivery_mode') != 'foreground'
        if escalated and arguments.get('fixture_background_wait'):
            open(arguments['fixture_background_wait'], 'w').close()
            time.sleep(0.5)
        if escalated and arguments.get('fixture_ui_moves'):
            open(os.path.join(os.path.dirname(home), 'ui-moved'), 'w').close()
        if escalated and arguments.get('fixture_focus_moves'):
            os.replace(arguments['fixture_focus_moves'], os.path.join(os.path.dirname(home), 'approval.json'))
        if escalated:
            result = {'isError': arguments['fixture_effect'] == 'refused', 'content': [{'type': 'text',
                'text': 'The page did not change. Check the window. Retry with delivery_mode:"foreground" '
                        'only if the user allows the window to come forward.\\nThe click was sent.'}],
                'structuredContent': {'effect': arguments['fixture_effect'],
                    'suggestion': 'Retry this action with delivery_mode:"foreground".',
                    'hint': 'Retry with delivery_mode:"foreground" if the user allows it.',
                    'escalation': {'target': 'foreground', 'reason': 'delivery_failed'}}}
        if arguments.get('delivery_mode') == 'foreground':
            result['structuredContent'] = {'delivery': {'mode': arguments.get('fixture_actual', 'foreground')}}
        if arguments.get('fixture_result') and arguments.get('delivery_mode') == 'background':
            result = arguments['fixture_result']
        if (arguments.get('fixture_copy') and
                arguments.get('fixture_copy_mode', arguments.get('delivery_mode')) == arguments.get('delivery_mode')):
            subprocess.run(arguments['fixture_copy'], check=True)
        if name == 'get_window_state' and arguments.get('session') == 'hyperneo-revision-check':
            stable = (os.path.exists(os.path.join(os.path.dirname(home), 'ui-stable'))
                      and not os.path.exists(os.path.join(os.path.dirname(home), 'ui-moved')))
            result = {'structuredContent': {'window_id': arguments['window_id'], 'ui_tree_revision': 7 if stable else 8}}
        scenario = os.path.join(os.path.dirname(home), 'click-revision')
        if name == 'get_window_state' and os.path.exists(scenario):
            revision += 1
            # Like the real driver, each session has its own revision of a window.
            given[arguments.get('session')] = revision
            change = open(scenario).read() if arguments.get('session') == 'hyperneo-revision-check' else ''
            named = os.path.join(os.path.dirname(home), 'button-label')
            button = {'role': 'AXButton', 'walk_order': 1, 'depth': 2, 'element_index': 0,
                      'label': 'Remove' if change == 'target' else open(named).read() if os.path.exists(named) else 'Confirm',
                      'element_token': f's{revision:08x}:0',
                      'frame': {'x': 110, 'y': 70, 'w': 80, 'h': 30}}
            field = {'role': 'AXTextField', 'walk_order': 4, 'depth': 2, 'element_index': 1, 'title': 'Email',
                     'value': 'b@example.com' if change == 'value' else 'a@example.com',
                     'element_token': f's{revision:08x}:1', 'frame': {'x': 110, 'y': 300, 'w': 200, 'h': 30}}
            tree = {'window_id': arguments['window_id'], 'pid': arguments['pid'], 'window_title': 'Fixture',
                    'window_bounds': {'x': 100, 'y': 50, 'width': 800, 'height': 600},
                    'screenshot_scale': 2, 'screenshot_frame_valid': True,
                    'screenshot_width': 1600, 'screenshot_height': 1200,
                    'ui_tree_revision': revision, 'snapshot_id': f's{revision:08x}',
                    'elements': [button, field], 'observations': [
                        {'role': 'AXStaticText', 'walk_order': 0, 'depth': 1,
                         'value': 'Changed' if change == 'context' else 'Original'},
                        {'role': 'AXStaticText', 'walk_order': 2, 'depth': 2,
                         'value': 'Wed 09:00' if change == 'section' else 'Tue 10:00'},
                        {'role': 'AXGroup', 'walk_order': 3, 'depth': 1}]}
            twin = os.path.join(os.path.dirname(home), 'twin-button')
            if os.path.exists(twin):
                tree['elements'].append(dict(button, walk_order=6, element_index=2, element_token=f's{revision:08x}:2',
                                             frame=dict(button['frame'], y=400)))
                tree['observations'] += [{'role': 'AXGroup', 'walk_order': 5, 'depth': 1},
                                         {'role': 'AXStaticText', 'walk_order': 7, 'depth': 2,
                                          'value': open(twin).read() or 'Thu 11:00'}]
            if os.path.exists(os.path.join(os.path.dirname(home), 'payment-page')):
                moved = os.path.exists(os.path.join(os.path.dirname(home), 'ui-moved'))
                tree['observations'] += [
                    {'role': 'AXStaticText', 'walk_order': 5, 'depth': 1, 'value': 'Amount due'},
                    {'role': 'AXStaticText', 'walk_order': 6, 'depth': 1,
                     'value': '$45.00' if change == 'amount' or moved else '$42.00'}]
                if os.path.exists(os.path.join(os.path.dirname(home), 'payment-choices')):
                    tree['elements'] += [
                        {'role': 'AXRadioButton', 'walk_order': at, 'depth': 1, 'element_index': at, 'label': label,
                         'value': value, 'element_token': f's{revision:08x}:{at}',
                         'frame': {'x': 110, 'y': 60 * at, 'w': 200, 'h': 30}}
                        for at, label, value in ((7, 'Visa ending in 4242', '1'), (8, 'Mastercard ending in 1111', '0'))]
            if change == 'retry' and os.path.exists(os.path.join(os.path.dirname(home), 'ui-moved')):
                button['label'] = 'Remove'
            if arguments.get('locate') and change != 'replaced':
                tree['located'] = terms.index(selected) + 9 if selected is not None else 1
            tree['elements'] += [
                dict(row, role='AXCheckBox', walk_order=at, depth=2, element_index=at,
                     element_token=f's{revision:08x}:{at}', frame={'x': 110, 'y': 110 + (at - 9) * 40,
                                                                  'w': 200, 'h': 30})
                for at, row in enumerate(terms, 9)]
            if change == 'moved':
                button['frame']['x'] += 5
            if change == 'scale':
                tree['screenshot_scale'] = 1
            if change == 'partial':
                tree['truncated'] = True
            if arguments.get('since') and os.path.exists(os.path.join(os.path.dirname(home), 'view-unchanged')):
                tree['since_status'] = 'no_change'
            result = {'structuredContent': tree}
        if name == 'get_window_state' and arguments.get('fixture_tree'):
            result = {'structuredContent': arguments['fixture_tree']}
        if name == 'scroll' and os.path.exists(os.path.join(os.path.dirname(home), 'reply-state')):
            revision += 1
            result = {'content': [{'type': 'text', 'text': 'Scrolled. Retry in the foreground.'}],
                'structuredContent': {'window_state': {'window_id': arguments['window_id'],
                    'ui_tree_revision': revision, 'snapshot_id': f's{revision:08x}',
                    'text': '~ [5] AXStaticText = "Runs in the foreground"'}}}
        if name in ('click', 'type_text', 'set_value') and os.path.exists(scenario) and not escalated:
            result = {'structuredContent': {'effect': 'confirmed' if selected is not None
                                            or arguments.get('ui_tree_revision') in (None, given.get(arguments.get('session'))) else 'refused'}}
        if name == 'get_window_state' and arguments.get('fixture_frame'):
            result = {'content': [{'type': 'text', 'text': 'tree'}], 'structuredContent': {
                'window_id': arguments['window_id'], 'ui_tree_revision': 7, 'screenshot_frame_valid': True,
                'window_bounds': {'x': 100, 'y': 50, 'width': 800, 'height': 600},
                'screenshot_width': 1600, 'screenshot_height': 1200}}
        if (name == 'get_window_state' and arguments.get('session') == 'hyperneo-aim'
                and os.path.exists(os.path.join(os.path.dirname(home), 'hold-aim'))):
            open(os.path.join(os.path.dirname(home), 'aim-reading'), 'w').close()
            time.sleep(0.5)
        judged = arguments.get('session') in ('hyperneo-commitment', 'hyperneo-action-guard')
        if (name == 'get_window_state' and not arguments.get('fixture_tree')
                and (arguments.get('session') == 'hyperneo-aim' or judged and not os.path.exists(scenario))):
            result = {'structuredContent': {
                'screenshot_frame_valid': True, 'screenshot_scale': 2,
                'window_bounds': {'x': 100, 'y': 50, 'width': 800, 'height': 600},
                'elements': [
                {'role': 'AXStaticText', 'element_token': 's00000009:3',
                 'frame': {'x': 200, 'y': 100, 'w': 300, 'h': 20}},
                {'role': 'AXButton', 'element_token': 's00000009:4',
                 'frame': {'x': 200, 'y': 130, 'w': 200, 'h': 30}},
                {'role': 'AXLink', 'element_token': 's00000009:5',
                 'frame': {'x': 500, 'y': 300, 'w': 100, 'h': 20}},
                {'role': 'AXTextField', 'element_token': 's00000009:6',
                 'frame': {'x': 200, 'y': 400, 'w': 500, 'h': 30}}]}}
            if judged or arguments.get('session') == 'hyperneo-aim':
                result['structuredContent']['elements'].append({'role': 'AXGroup', 'walk_order': 0, 'focused': True,
                    'frame': {'x': 100, 'y': 50, 'w': 800, 'h': 600}})
            approval = os.path.join(os.path.dirname(home), 'approval.json')
            if os.path.exists(approval):
                result['structuredContent'].update(json.load(open(approval)))
                if os.path.exists(os.path.join(os.path.dirname(home), 'ui-moved')):
                    result['structuredContent']['elements'][0]['label'] = 'Next'
                if arguments['max_elements'] <= result['structuredContent'].pop('past', 0):
                    result['structuredContent'].update(elements=[], truncated=True)
            swap = os.path.join(os.path.dirname(home), 'swap-control')
            if os.path.exists(swap):
                first = open(swap).read() == ''
                open(swap, 'w').write('read')
                result['structuredContent']['elements'][1].update(
                    label='Next' if first else 'Pay', element_token=f"s{9 if first else 10:08x}:4")
            if os.path.exists(os.path.join(os.path.dirname(home), 'browser-aim')):
                result['structuredContent']['elements'] += [
                    {'role': 'AXButton', 'element_token': 's00000009:7', 'actions': ['AXPress'],
                     'frame': {'x': 660, 'y': 60, 'w': 30, 'h': 30}},
                    {'role': 'AXButton', 'element_token': 's00000009:8',
                     'frame': {'x': 700, 'y': 60, 'w': 30, 'h': 30}},
                    {'role': 'AXLink', 'element_token': 's00000009:9', 'in_web_content': True,
                     'frame': {'x': 200, 'y': 500, 'w': 100, 'h': 20}}]
        if judged and os.path.exists(os.path.join(os.path.dirname(home), 'read-fails')):
            result = {'isError': True}
        if name == 'get_window_state' and arguments.get('locate'):
            structured = result.setdefault('structuredContent', {})
            if 'located' not in structured:
                structured.update(located=0, elements=[{'walk_order': 0, 'role': 'AXButton', 'label': 'Next'}])
        form = os.path.join(os.path.dirname(home), 'form.json')
        own = not str(arguments.get('session', '')).startswith('hyperneo-')
        if name == 'get_window_state' and os.path.exists(form) and (own or arguments.get('locate')):
            # Like the real driver, a token is found only in the session that read it.
            if own:
                reader = arguments.get('session')
            rows = json.load(open(form))
            locate = arguments.get('locate') or {}
            found = rows.get(locate.get('element_token'), {}) if locate.get('session') == reader else {}
            reached = {token: row for token, row in rows.items()
                       if row['walk_order'] <= arguments.get('max_elements', row['walk_order'])}
            cut = os.path.exists(form + '.cut') or len(reached) < len(rows)
            found, rows = found if found in reached.values() else {}, reached
            structured = {'pid': arguments['pid'], 'window_id': arguments['window_id'], 'snapshot_id': 's00000001',
                          'observations': [], 'truncated': cut,
                          'elements': [dict(row, element_token=token, element_index=int(token.partition(':')[2]))
                                       for token, row in rows.items()],
                          'located': found.get('walk_order')}
            if len(reached) < len(json.load(open(form))):
                structured['truncation_reason'] = 'node_budget'
            result = {'structuredContent': structured}
            if arguments.get('session') == 'hyperneo-commitment' and os.path.exists(form + '.fail-once'):
                os.remove(form + '.fail-once')
                result = {'isError': True}
            lose = form + '.lose-second'
            if arguments.get('session') == 'hyperneo-commitment' and os.path.exists(lose):
                if open(lose).read():
                    os.remove(lose)
                    structured.update(located=None, elements=[])
                else:
                    open(lose, 'w').write('read')
                    structured['truncation_reason'] = 'timeout'
        if name == 'get_window_state' and (judged or arguments.get('session') == 'hyperneo-aim'):
            structured = result.setdefault('structuredContent', {})
            structured.setdefault('elements', [])
            structured.setdefault('observations', [])
        if arguments.get('fixture_nudge') and not escalated:
            result = {'content': [{'type': 'text', 'text': 'Clicked. Send known next actions in one run_steps call.'}],
                      'structuredContent': {'effect': 'confirmed', 'hint': 'Send known next actions in one '
                                            'run_steps call with observe:{} (no separate read).',
                                            'next_call': {'tool': 'run_steps', 'arguments': {}}}}
        if name is not None and request.get('arguments', {}).get('fixture_large'):
            result = {'content': [{'type': 'image', 'data': 'A' * (3 << 20), 'mimeType': 'image/png'}]}
        if name is not None and request.get('arguments', {}).get('fixture_delay'):
            time.sleep(0.3)
        if arguments.get('fixture_foreground_delay') and arguments.get('delivery_mode') == 'foreground':
            time.sleep(0.3)
        timeline = name and not escalated and request.get('arguments', {}).get('fixture_timeline')
        if timeline:
            open(timeline, 'a').write('begin\\n')
            time.sleep(0.5)
            open(timeline, 'a').write('end\\n')
        reply_id = request['request_id'] + int(bool(name and request.get('arguments', {}).get('fixture_bad_reply')))
        try:
            channel.sendall((json.dumps({'protocol_version': 1, 'request_id': reply_id,
                'generation': generation, 'ok': request['generation'] == generation,
                'completion': 'completed', 'result': result}) + '\\n').encode())
        except (BrokenPipeError, ConnectionResetError):
            break
log.write('eof\\n')
hold = os.path.join(os.path.dirname(home), 'hold-stop')
if os.path.exists(hold):
    if os.path.exists(os.path.join(os.path.dirname(home), 'delay-lock-release')):
        subprocess.Popen(['/bin/sleep', '0.5'], close_fds=False)
    open(os.path.join(home, 'd.stopping'), 'w').close()
    while os.path.exists(hold):
        time.sleep(0.01)
os._exit(0)
'''
CODESIGN = '''#!/bin/bash
case "$1:$2" in
 --verify:*)
 [[ "$*" == *'P5R65T296V'* && "$*" == *'identifier "cua-driver"'* ]] || exit 2
 exit 0 ;;
 --display:--verbose=2) echo 'CodeDirectory flags=0x10000(runtime)' ;;
 --display:--entitlements)
 echo '<?xml version="1.0"?><plist version="1.0"><dict><key>com.apple.security.automation.apple-events</key><true/><key>com.apple.security.device.screen-capture</key><true/></dict></plist>' ;;
 *) exit 2 ;;
esac
'''


def wait_until(predicate):
    deadline = time.monotonic() + 8
    while time.monotonic() < deadline:
        if predicate():
            return
        time.sleep(0.05)
    raise AssertionError('condition did not become true')


def alive(pid):
    try:
        os.kill(pid, 0)
        return True
    except ProcessLookupError:
        return False


def process_state(pid):
    return subprocess.run(['/bin/ps', '-p', str(pid), '-o', 'state='],
                          capture_output=True, text=True).stdout.strip()


def same_user_add(account, value):
    security = ctypes.CDLL('/System/Library/Frameworks/Security.framework/Security')
    cf = ctypes.CDLL('/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation')
    cf.CFStringCreateWithCString.restype = ctypes.c_void_p
    cf.CFStringCreateWithCString.argtypes = [ctypes.c_void_p, ctypes.c_char_p, ctypes.c_uint32]
    cf.CFDataCreate.restype = ctypes.c_void_p
    cf.CFDataCreate.argtypes = [ctypes.c_void_p, ctypes.c_char_p, ctypes.c_long]
    cf.CFDictionaryCreate.restype = ctypes.c_void_p
    cf.CFDictionaryCreate.argtypes = [ctypes.c_void_p] * 3 + [ctypes.c_long] + [ctypes.c_void_p] * 2
    security.SecItemAdd.argtypes = [ctypes.c_void_p, ctypes.c_void_p]
    text = lambda value: cf.CFStringCreateWithCString(None, value.encode(), 0x08000100)
    constant = lambda library, name: ctypes.c_void_p.in_dll(library, name).value
    pairs = [('kSecClass', constant(security, 'kSecClassGenericPassword')),
             ('kSecUseDataProtectionKeychain', constant(cf, 'kCFBooleanTrue')),
             ('kSecAttrAccessGroup', text('P5R65T296V.io.hyperneo.app')),
             ('kSecAttrService', text('io.hyperneo.desktop.grant.fixture')),
             ('kSecAttrAccount', text(account)),
             ('kSecValueData', cf.CFDataCreate(None, value.encode(), len(value)))]
    keys = (ctypes.c_void_p * len(pairs))(*[constant(security, key) for key, _ in pairs])
    values = (ctypes.c_void_p * len(pairs))(*[value for _, value in pairs])
    callbacks = [ctypes.addressof(ctypes.c_char.in_dll(cf, name))
                 for name in ('kCFTypeDictionaryKeyCallBacks', 'kCFTypeDictionaryValueCallBacks')]
    return security.SecItemAdd(cf.CFDictionaryCreate(None, keys, values, len(pairs), *callbacks), None)


def proves_copy(result):
    seen = result['clipboard']
    return seen != 'unverifiable' and seen['changed'] and bool(seen.get('was_empty')) and bool(seen['byte_length'])


def finder():
    return int(subprocess.check_output(['/usr/bin/pgrep', '-x', 'Finder']).split()[0])


def owned_window(pid, required=True, on_screen=False):
    graphics = ctypes.CDLL('/System/Library/Frameworks/CoreGraphics.framework/CoreGraphics')
    foundation = ctypes.CDLL('/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation')
    graphics.CGWindowListCopyWindowInfo.restype = ctypes.c_void_p
    graphics.CGWindowListCopyWindowInfo.argtypes = [ctypes.c_uint32, ctypes.c_uint32]
    foundation.CFArrayGetCount.argtypes = [ctypes.c_void_p]
    foundation.CFArrayGetValueAtIndex.restype = ctypes.c_void_p
    foundation.CFArrayGetValueAtIndex.argtypes = [ctypes.c_void_p, ctypes.c_long]
    foundation.CFDictionaryGetValue.restype = ctypes.c_void_p
    foundation.CFDictionaryGetValue.argtypes = [ctypes.c_void_p, ctypes.c_void_p]
    foundation.CFNumberGetValue.argtypes = [ctypes.c_void_p, ctypes.c_int, ctypes.c_void_p]

    def number(info, key):
        value = ctypes.c_int64()
        foundation.CFNumberGetValue(foundation.CFDictionaryGetValue(
            info, ctypes.c_void_p.in_dll(graphics, key)), 4, ctypes.byref(value))
        return value.value

    windows = graphics.CGWindowListCopyWindowInfo(int(on_screen), 0)
    for index in range(foundation.CFArrayGetCount(windows)):
        info = foundation.CFArrayGetValueAtIndex(windows, index)
        if number(info, 'kCGWindowOwnerPID') == pid:
            return number(info, 'kCGWindowNumber')
    if required:
        raise AssertionError(f'no window owned by {pid}')


def window_ids():
    graphics = ctypes.CDLL('/System/Library/Frameworks/CoreGraphics.framework/CoreGraphics')
    foundation = ctypes.CDLL('/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation')
    graphics.CGWindowListCreate.restype = ctypes.c_void_p
    graphics.CGWindowListCreate.argtypes = [ctypes.c_uint32, ctypes.c_uint32]
    foundation.CFArrayGetCount.argtypes = [ctypes.c_void_p]
    foundation.CFArrayGetValueAtIndex.restype = ctypes.c_void_p
    foundation.CFArrayGetValueAtIndex.argtypes = [ctypes.c_void_p, ctypes.c_long]
    windows = graphics.CGWindowListCreate(0, 0)
    assert windows and foundation.CFArrayGetCount(windows) > 0, 'no window to borrow'
    return [foundation.CFArrayGetValueAtIndex(windows, index) for index in range(min(20, foundation.CFArrayGetCount(windows)))]


def single_slot(test):
    test.desktop_env = {'HYPERNEO_DESKTOP_MAX_WORKERS': '1'}
    return test


LISTED = [{'name': 'listed_input', 'description': 'An input the driver adds.',
           'inputSchema': {'type': 'object', 'required': ['pid', 'window_id', 'rows'], 'properties': {
               'pid': {'type': 'integer'}, 'window_id': {'type': 'integer'},
               'rows': {'type': 'array', 'items': {'type': 'object', 'properties': {
                   'element_token': {'type': 'string'}, 'value': {'type': 'string'}}}}}}}]


class WorkerDrivers(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory(prefix='dh-', dir=os.environ.get('FIXTURE_TMPDIR', '/tmp'))
        self.addCleanup(self.directory.cleanup)
        self.root = Path(self.directory.name).resolve()
        self.work = self.root / 'work'
        self.work.mkdir()
        self.binary = self.root / 'Fixture.app/Contents/MacOS/cua-driver'
        self.binary.parent.mkdir(parents=True)
        self.binary.write_text(FAKE)
        self.binary.chmod(0o700)
        resources = self.binary.parents[1] / 'Resources'
        resources.mkdir()
        (resources / 'cua-driver-tools.json').write_text(json.dumps(LISTED))
        self.bin = self.root / 'bin'
        self.bin.mkdir()
        self.codesign = self.bin / 'codesign'
        self.codesign.write_text(CODESIGN)
        self.codesign.chmod(0o700)
        self.path = str(self.bin) + ':/usr/bin:/bin:/usr/sbin:/sbin'
        self.pasteboard = f'org.hyperneo.verify.{os.getpid()}.{time.monotonic_ns()}'
        self.daemon()
        self.process = subprocess.Popen(
            [str(RUNNER), str(self.root), str(self.binary), self.path],
            env={'HOME': str(self.root), 'PATH': self.path, 'NODE_ENV': 'test', 'FIXTURE_PARENT_ONLY': 'scrub-me',
                 **getattr(getattr(self, self._testMethodName), 'desktop_env', {}),
                 'FIXTURE_TARGET_BIRTH': str(self.root / 'target-birth.json'),
                 'FIXTURE_CHROME_PID': str(finder()), 'FIXTURE_CHROME_WINDOWS': str(self.root / 'windows.json'),
                 'FIXTURE_PASTEBOARD': self.pasteboard},
            stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
        self.addCleanup(self.cleanup)
        ready = select.select([self.process.stdout], [], [], 15)[0]
        self.assertTrue(ready, 'fixture app did not start')
        self.assertEqual(self.process.stdout.readline().strip(), 'ready')
        self.pids = []

    def cleanup(self):
        if self.process.poll() is None:
            self.process.send_signal(signal.SIGINT)
            self.assertEqual(self.process.wait(timeout=10), 0)
        self.process.stdout.close()
        self.process.stderr.close()
        for pid in getattr(self, 'pids', []):
            if alive(pid):
                os.kill(pid, signal.SIGKILL)

    def daemon(self, started_at=None):
        birth = subprocess.check_output(['/bin/ps', '-p', str(os.getpid()), '-o', 'lstart='], text=True).strip()
        birth_ms = int(time.mktime(time.strptime(birth, '%a %b %d %H:%M:%S %Y')) * 1000) + 1000
        (self.root / 'runtime.json').write_text(json.dumps(
            {'pid': os.getpid(), 'host': '127.0.0.1', 'port': 9283, 'url': 'http://127.0.0.1:9283',
             'version': 'test', 'startedAt': started_at if started_at is not None else birth_ms}))

    def call(self, action, worker='worker-a', **params):
        args = params.get('arguments', {})
        if (params.get('tool') in ('click', 'type_text', 'get_window_state', 'press_key', 'double_click')
                and 'pid' in args and 'window_id' not in args):
            window = owned_window(args['pid'], required=False)
            if window is not None:
                params['arguments'] = dict(args, window_id=window)
        return self.request(action, worker, **params)

    def request(self, action, worker, **params):
        with socket.socket(socket.AF_UNIX) as client:
            client.settimeout(30)
            client.connect(str(self.root / 'desktop/control.sock'))
            request = dict(action=action, **({} if worker is None else {'worker': worker}), **params)
            # A refused peer gets a reply before the host reads any request.
            with contextlib.suppress(BrokenPipeError):
                client.sendall((json.dumps(request) + '\n').encode())
            with client.makefile('rb') as stream:
                return json.loads(stream.readline())

    def start(self, worker='worker-a'):
        result = self.call('start', worker, workDir=str(self.work))
        self.assertTrue(result['ok'], result)
        self.pids.append(result['result']['pid'])
        print(json.dumps(dict(worker=worker, **result['result'])))
        return result['result']

    def lifecycle(self, worker='worker-a'):
        return self.root / 'desktop/workers' / worker

    CONNECTOR = '''import json, socket, sys, time
while True:
    try:
        client = socket.socket(socket.AF_UNIX)
        client.connect(sys.argv[1])
        break
    except OSError:
        time.sleep(0.1)
# A refused peer gets a reply before the host reads any request.
if '--expect-refusal' not in sys.argv[3:]:
    client.sendall((json.dumps({'action': 'status', 'worker': 'peer'}) + '\\n').encode())
reply = client.makefile('rb').readline()
open(sys.argv[2], 'w').write(reply.decode())
'''

    def connector(self, out=None):
        out = out or self.root / f'peer-{len(self.pids)}.json'
        child = subprocess.Popen(
            [sys.executable, '-I', '-c', self.CONNECTOR,
             str(self.root / 'desktop/control.sock'), str(out), '--expect-refusal'])
        self.addCleanup(child.kill)
        return out

    def peer_reply(self, out):
        wait_until(lambda: out.exists() and bool(out.read_text().strip()))
        return json.loads(out.read_text())

    def test_refuses_a_peer_that_is_not_the_advertised_daemon(self):
        reply = self.peer_reply(self.connector())
        self.assertEqual(reply, {'ok': False, 'error': 'not_daemon'})
        self.assertTrue(self.call('status')['ok'])

    def test_daemon_advert_refuses_processes_outside_its_window(self):
        self.daemon(started_at=int((time.time() + 120) * 1000))
        self.assertEqual(self.call('status'), {'ok': False, 'error': 'not_daemon'})
        self.daemon(started_at=int((time.time() - 120) * 1000))
        self.assertEqual(self.call('status'), {'ok': False, 'error': 'not_daemon'})
        (self.root / 'runtime.json').unlink()
        self.assertEqual(self.call('status'), {'ok': False, 'error': 'not_daemon'})
        self.daemon()
        self.assertTrue(self.call('status')['ok'])

    def test_refusal_reaches_a_caller_that_sends_after_the_host_closed(self):
        class Late(socket.socket):
            def sendall(self, data):
                time.sleep(0.5)
                super().sendall(data)

        self.daemon(started_at=int((time.time() + 120) * 1000))
        with mock.patch.object(socket, 'socket', Late):
            self.assertEqual(self.call('status'), {'ok': False, 'error': 'not_daemon'})

    def test_sidecar_child_is_accepted_while_registered(self):
        out = self.root / 'peer-accepted.json'
        self.process.send_signal(signal.SIGINT)
        self.assertEqual(self.process.wait(timeout=10), 0)
        self.process.stdout.close()
        self.process.stderr.close()
        script = self.root / 'connector.py'
        script.write_text(self.CONNECTOR)
        self.process = subprocess.Popen(
            [str(RUNNER), str(self.root), str(self.binary), self.path],
            env={'HOME': str(self.root), 'PATH': self.path, 'NODE_ENV': 'test',
                 'FIXTURE_SIDECAR_CONNECTOR': str(script), 'FIXTURE_PYTHON': sys.executable,
                 'FIXTURE_SIDECAR_REPLY': str(out)},
            stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
        self.assertTrue(select.select([self.process.stdout], [], [], 15)[0])
        self.assertEqual(self.process.stdout.readline().strip(), 'ready')
        self.assertEqual(self.peer_reply(out),
                         {'ok': True, 'result': {'state': 'stopped', 'pid': None}})
        self.assertEqual(self.peer_reply(self.connector()), {'ok': False, 'error': 'not_daemon'})
        self.assertTrue(self.call('status')['ok'])

    def test_publishes_protected_record_before_start_returns(self):
        driver = self.start()
        directory = self.lifecycle()
        record = directory / 'driver.json'
        saved = json.loads(record.read_text())
        self.assertEqual(saved['pid'], driver['pid'])
        self.assertEqual(set(saved), {'pid', 'startedAt'})
        self.assertGreater(saved['startedAt']['seconds'], 0)
        self.assertGreaterEqual(saved['startedAt']['microseconds'], 0)
        self.assertEqual(directory.stat().st_mode & 0o777, 0o700)
        self.assertEqual(record.stat().st_mode & 0o777, 0o600)
        self.assertFalse((directory / 'starting').exists())

    def test_stop_latch_survives_app_restart(self):
        self.start()
        self.assertTrue(self.call('stop')['ok'])
        latch = self.lifecycle() / 'stopped'
        self.assertEqual(latch.stat().st_mode & 0o777, 0o600)
        self.process.send_signal(signal.SIGINT)
        self.assertEqual(self.process.wait(timeout=10), 0)
        self.process.stdout.close()
        self.process.stderr.close()
        self.process = subprocess.Popen(
            [str(RUNNER), str(self.root), str(self.binary), self.path],
            env={'HOME': str(self.root), 'PATH': self.path, 'NODE_ENV': 'test'},
            stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
        self.assertTrue(select.select([self.process.stdout], [], [], 15)[0])
        self.assertEqual(self.process.stdout.readline().strip(), 'ready')
        result = self.call('start', workDir=str(self.work))
        self.assertFalse(result['ok'], result)
        self.assertIn('stopped', result['error'])

    def test_latch_is_persisted_while_start_is_in_flight(self):
        slow = self.work / 'slow'
        slow.mkdir()
        with ThreadPoolExecutor(max_workers=2) as pool:
            starting = pool.submit(self.call, 'start', workDir=str(slow))
            wait_until(lambda: bool(list(slow.glob('d-*/d.starting'))))
            stopping = pool.submit(self.call, 'stop')
            try:
                wait_until(lambda: (self.lifecycle() / 'stopped').exists())
                self.assertTrue((self.lifecycle() / 'starting').exists())
            finally:
                next(slow.glob('d-*/d.starting')).with_suffix('.release').touch()
            self.assertFalse(starting.result(timeout=15)['ok'])
            self.assertTrue(stopping.result(timeout=15)['ok'])
        record = json.loads((self.lifecycle() / 'driver.json').read_text())
        self.assertFalse(alive(record['pid']))

    def test_stop_refuses_changed_process_identity(self):
        driver = self.start()
        record = self.lifecycle() / 'driver.json'
        saved = json.loads(record.read_text())
        saved['startedAt']['microseconds'] += 1
        record.write_text(json.dumps(saved))
        self.assertFalse(self.call('status')['ok'])
        result = self.call('stop')
        self.assertFalse(result['ok'], result)
        self.assertEqual(result['error'], 'stop_unconfirmed: driver process identity changed')
        self.assertTrue(alive(driver['pid']))
        self.assertTrue((self.lifecycle() / 'stopped').exists())

    def test_external_latch_survives_an_unresponsive_app(self):
        driver = self.start()
        self.process.send_signal(signal.SIGSTOP)
        try:
            record = json.loads((self.lifecycle() / 'driver.json').read_text())
            self.assertEqual(record['pid'], driver['pid'])
            with (self.lifecycle() / 'stopped').open('x') as latch:
                os.fchmod(latch.fileno(), 0o600)
                latch.flush()
                os.fsync(latch.fileno())
        finally:
            self.process.send_signal(signal.SIGCONT)
        self.assertFalse(self.call('start', workDir=str(self.work))['ok'])
        self.assertTrue(self.call('stop')['ok'])
        self.assertFalse(alive(driver['pid']))

    def test_refuses_a_symlinked_record_directory(self):
        outside = self.root / 'outside'
        outside.mkdir()
        (self.root / 'desktop/workers').symlink_to(outside, target_is_directory=True)
        result = self.call('start', workDir=str(self.work))
        self.assertFalse(result['ok'], result)
        self.assertFalse(list(outside.iterdir()))
        self.assertFalse(list(self.work.glob('d-*')))

    def test_stale_start_marker_latches_worker_with_an_actionable_error(self):
        directory = self.lifecycle()
        directory.mkdir(parents=True, mode=0o700)
        directory.parent.chmod(0o700)
        (directory / 'starting').mkdir(mode=0o700)
        result = self.call('start', workDir=str(self.work))
        self.assertFalse(result['ok'], result)
        self.assertIn('previous start incomplete', result['error'])
        self.assertTrue((directory / 'stopped').exists())
        self.assertFalse(list(self.work.glob('d-*')))

    def test_stale_pending_file_does_not_stop_a_healthy_driver(self):
        driver = self.start()
        (self.lifecycle() / 'driver.pending').write_text('interrupted publication')
        result = self.call('start', workDir=str(self.work))
        self.assertTrue(result['ok'], result)
        self.assertEqual(result['result']['pid'], driver['pid'])
        self.assertTrue(alive(driver['pid']))

    def test_failed_publication_removes_its_temporary_file(self):
        directory = self.lifecycle()
        directory.mkdir(parents=True, mode=0o700)
        directory.parent.chmod(0o700)
        (directory / 'driver.json').mkdir()
        self.assertFalse(self.call('start', workDir=str(self.work))['ok'])
        self.assertEqual([path.name for path in directory.iterdir()], ['driver.json'])
        (directory / 'driver.json').rmdir()
        self.start()

    def test_stop_accepts_existing_malformed_latch_entries(self):
        for worker, kind in (('worker-a', 'file'), ('worker-b', 'directory')):
            driver = self.start(worker)
            latch = self.lifecycle(worker) / 'stopped'
            if kind == 'file':
                latch.write_text('stop')
                latch.chmod(0o644)
            else:
                latch.mkdir()
            result = self.call('stop', worker)
            self.assertTrue(result['ok'], result)
            self.assertFalse(alive(driver['pid']))
            self.assertFalse(self.call('start', worker, workDir=str(self.work))['ok'])

    def test_stop_confirms_a_driver_that_already_exited(self):
        driver = self.start()
        os.kill(driver['pid'], signal.SIGKILL)
        result = self.call('stop')
        self.assertTrue(result['ok'], result)
        self.assertFalse(alive(driver['pid']))

    def test_latch_at_response_check_stops_the_started_driver(self):
        self.assertTrue(self.call('fixture-latch-on-response')['ok'])
        result = self.call('start', workDir=str(self.work))
        self.assertFalse(result['ok'], result)
        record = json.loads((self.lifecycle() / 'driver.json').read_text())
        self.pids.append(record['pid'])
        self.assertFalse(alive(record['pid']))
        self.assertTrue((self.lifecycle() / 'stopped').exists())
        self.assertEqual(self.call('fixture-slots')['result']['count'], 0)
        self.assertFalse(list(self.work.glob('d-*')))

    def test_status_and_unknown_actions_do_not_create_records(self):
        for worker in ('unknown-a', 'unknown-b'):
            self.assertTrue(self.call('status', worker)['ok'])
            self.assertFalse(self.call('unknown-action', worker)['ok'])
        self.assertFalse((self.root / 'desktop/workers').exists())

    def test_failed_publication_and_cleanup_preserve_incomplete_start(self):
        directory = self.lifecycle()
        directory.mkdir(parents=True, mode=0o700)
        directory.parent.chmod(0o700)
        (directory / 'driver.json').mkdir()
        hold = self.work / 'hold-stop'
        hold.touch()
        self.addCleanup(lambda: hold.unlink(missing_ok=True))
        self.assertTrue(self.call('fixture-fail-start-cleanup')['ok'])
        result = self.call('start', workDir=str(self.work))
        self.assertFalse(result['ok'], result)
        path = next(self.work.glob('d-*/d.pid'))
        pid = int(path.read_text())
        self.pids.append(pid)
        self.assertTrue(alive(pid))
        print(f'combined_failure pid={pid} alive=1 incomplete_marker={int((directory / "starting").exists())}')
        self.assertTrue((directory / 'starting').exists())
        self.assertIn('stop_unconfirmed', result['error'])
        retry = self.call('start', workDir=str(self.work))
        self.assertFalse(retry['ok'], retry)
        self.assertEqual(list(self.work.glob('d-*')), [path.parent])
        self.assertTrue((directory / 'starting').exists())
        self.assert_stop_waits_for(pid, hold)
        print(f'publication_failed=1 cleanup_failed=1 pid={pid} incomplete_marker=1 retry_refused=1')

    def assert_stop_waits_for(self, pid, hold):
        self.assertTrue(alive(pid))
        with ThreadPoolExecutor(max_workers=1) as pool:
            stopping = pool.submit(self.call, 'stop')
            time.sleep(0.5)
            self.assertFalse(stopping.done())
            self.assertTrue(alive(pid))
            hold.unlink()
            self.assertTrue(stopping.result(timeout=15)['ok'])
        self.assertFalse(alive(pid))

    def test_failed_start_validation_keeps_the_live_driver_until_stop_confirms(self):
        hold = self.work / 'hold-stop'
        hold.touch()
        self.addCleanup(lambda: hold.unlink(missing_ok=True))
        self.assertTrue(self.call('fixture-latch-on-response')['ok'])
        self.assertTrue(self.call('fixture-fail-retire')['ok'])
        result = self.call('start', workDir=str(self.work))
        self.assertFalse(result['ok'], result)
        self.assertIn('stop_unconfirmed', result['error'])
        pid = json.loads((self.lifecycle() / 'driver.json').read_text())['pid']
        self.pids.append(pid)
        wait_until(lambda: bool(list(self.work.glob('d-*/d.stopping'))))
        self.assertEqual(self.call('fixture-slots')['result']['count'], 1)
        self.assert_stop_waits_for(pid, hold)
        self.assertEqual(self.call('fixture-slots')['result']['count'], 0)
        print('start_validation_failed=1 live_child_kept=1 stop_confirmed=1')

    def test_two_workers_get_two_drivers_and_two_channels(self):
        first, second = self.start(), self.start('worker-b')
        self.assertNotEqual(first['pid'], second['pid'])
        homes = [path for path in self.work.glob('d-*') if path.is_dir()]
        self.assertEqual(len(homes), 2)
        for home in homes:
            self.assertEqual(home.stat().st_mode & 0o777, 0o700)
            self.assertEqual((home.parent / f'log-{home.name}').read_text(), 'initialize\n')
        self.assertEqual(self.call('status')['result']['pid'], first['pid'])
        self.assertEqual(self.start()['pid'], first['pid'])
        print('drivers=2 distinct_pids=2 distinct_channels=2')

    def test_app_stops_a_workers_driver(self):
        driver, other = self.start(), self.start('worker-b')
        self.assertTrue(self.call('stop')['ok'])
        wait_until(lambda: not alive(driver['pid']))
        self.assertTrue(alive(other['pid']))
        self.assertEqual(self.call('status')['result']['state'], 'stopped')
        print('stopped_pid_gone=1 other_driver_alive=1')

    def test_driver_exits_when_the_app_exits(self):
        driver = self.start()
        self.process.kill()
        self.process.wait(timeout=10)
        wait_until(lambda: not alive(driver['pid']))
        print(f'app_exit={self.process.returncode} driver_pid_gone=1')

    def test_app_shutdown_stops_drivers(self):
        driver = self.start()
        self.process.send_signal(signal.SIGINT)
        self.assertEqual(self.process.wait(timeout=10), 0)
        wait_until(lambda: not alive(driver['pid']))
        self.assertFalse((self.root / 'desktop/control.sock').exists())

    def assert_locked_replacement(self, cause, reason='screen_locked', message='could not unlock it with Locked Use'):
        self.launch_replacement(FIXTURE_LOCKED_LAUNCH='1')
        reply = self.dispatch_call('replacement', fixture_screen_locked=True)
        self.assertEqual(reply['reason'], reason)
        self.assertIn(message, reply['content'][0]['text'])
        self.process.send_signal(signal.SIGINT)
        self.assertEqual(self.process.wait(timeout=10), 0)
        self.assertIn('Locked Use suppressed at startup: ' + cause, self.process.stderr.read())

    def test_forced_exit_leaves_both_startup_causes(self):
        self.process.kill()
        self.assertEqual(self.process.wait(timeout=10), -signal.SIGKILL)
        self.assert_locked_replacement('unclean_marker=true leftover_socket=true')

    def test_sigterm_waits_for_guardian_before_replacement(self):
        _, exited = self.turn_guardian()
        self.assertEqual(self.dispatch_call('acquire', fixture_screen_locked=True)['reason'], 'screen_locked')
        self.assertTrue(self.dispatch_call('owned')['dispatched'])
        self.process.terminate()
        self.assertEqual(self.process.wait(timeout=10), 0)
        self.assertTrue(exited.exists())
        self.assertFalse((self.root / 'desktop/control.sock').exists())
        self.assertEqual((self.root / 'desktop/control.lock').stat().st_size, 0)
        self.assert_locked_replacement(
            'waiting for quiet period', 'locked_use_paused',
            'Locked Use is paused for 1 more minute after HyperNeo Desktop restarted')

    def test_sigterm_with_unconfirmed_release_keeps_unclean_marker(self):
        _, exited = self.turn_guardian()
        guardian = self.binary.parents[1] / 'Helpers/HyperNeo Locked Use.app/Contents/MacOS/hyperneo-locked-use'
        guardian.write_text(guardian.read_text().replace("echo 'ended owner_gone'", "echo 'ended relock_failed'\nexit 1"))
        self.assertEqual(self.dispatch_call('acquire', fixture_screen_locked=True)['reason'], 'screen_locked')
        self.assertTrue(self.dispatch_call('owned')['dispatched'])
        self.process.terminate()
        self.assertEqual(self.process.wait(timeout=10), 0)
        self.assertTrue(exited.exists())
        self.assertGreater((self.root / 'desktop/control.lock').stat().st_size, 0)
        self.assert_locked_replacement('unclean_marker=true leftover_socket=false')

    def test_failed_shutdown_retirement_is_logged(self):
        driver = self.start()
        hold = self.work / 'hold-stop'
        hold.touch()
        self.addCleanup(lambda: hold.unlink(missing_ok=True))
        self.assertTrue(self.call('fixture-fail-retire')['ok'])
        self.process.send_signal(signal.SIGINT)
        self.assertEqual(self.process.wait(timeout=10), 0)
        self.assertIn('Driver shutdown failed: stop_unconfirmed: fixture close failure',
                      self.process.stderr.read())
        hold.unlink()
        wait_until(lambda: not alive(driver['pid']))
        print('shutdown_retire_failed=1 failure_logged=1')

    def test_app_shutdown_waits_for_a_driver_with_input_in_flight(self):
        pid = finder()
        self.call('fixture-admit', tool='click', arguments={'pid': pid})
        self.assertTrue(self.dispatch('click', {'pid': pid}, workDir=str(self.work))['result']['dispatched'])
        driver = json.loads((self.lifecycle() / 'driver.json').read_text())['pid']
        self.pids.append(driver)
        timeline = self.root / 'timeline'
        with ThreadPoolExecutor(max_workers=1) as pool:
            pending = pool.submit(self.dispatch, 'click', {'pid': pid, 'fixture_timeline': str(timeline)},
                                  workDir=str(self.work))
            wait_until(timeline.exists)
            self.process.send_signal(signal.SIGINT)
            self.assertEqual(self.process.wait(timeout=15), 0)
            self.assertFalse(alive(driver))
            pending.exception(timeout=15)
        print('shutdown_in_flight=waited_for_driver_exit')

    def test_refuses_signature_failure_before_start(self):
        self.codesign.write_text('#!/bin/bash\nexit 1\n')
        self.assertFalse(self.call('start', workDir=str(self.work))['ok'])
        self.assertEqual(self.call('status')['result']['state'], 'stopped')

    def test_refuses_version_mismatch_before_start(self):
        self.binary.write_text(FAKE.replace("'driver_version': '0.91.1'", "'driver_version': '0.0.0'"))
        result = self.call('start', workDir=str(self.work))
        self.assertFalse(result['ok'], result)
        self.assertIn('version', result['error'])
        self.assertFalse([path for path in self.work.glob('d-*') if path.is_dir()])
        self.assertEqual(self.call('status')['result']['state'], 'stopped')

    def test_revalidates_signature_on_repeated_start(self):
        driver = self.start()
        self.codesign.write_text('#!/bin/bash\nexit 1\n')
        self.assertFalse(self.call('start', workDir=str(self.work))['ok'])
        self.assertTrue(alive(driver['pid']))

    def test_refuses_missing_entitlement(self):
        self.codesign.write_text(CODESIGN.replace(
            '<key>com.apple.security.device.screen-capture</key><true/>', ''))
        self.assertFalse(self.call('start', workDir=str(self.work))['ok'])

    def test_refuses_second_app_without_removing_endpoint(self):
        second = subprocess.Popen(
            [str(RUNNER), str(self.root), str(self.binary), self.path],
            env={'HOME': str(self.root), 'PATH': self.path, 'NODE_ENV': 'test', 'FIXTURE_PARENT_ONLY': 'scrub-me',
                 'FIXTURE_TARGET_BIRTH': str(self.root / 'target-birth.json')},
            stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
        try:
            self.assertTrue(select.select([second.stdout], [], [], 15)[0])
            self.assertEqual(second.stdout.readline().strip(), 'ready')
            self.assertTrue(self.call('status')['ok'])
            second.send_signal(signal.SIGINT)
            second.communicate(timeout=10)
            self.assertEqual(second.returncode, 0)
        finally:
            if second.poll() is None:
                second.kill()
            second.communicate(timeout=10)

    def test_slow_worker_start_does_not_delay_another_workers_stop(self):
        driver = self.start()
        slow = self.work / 'slow'
        slow.mkdir()
        with ThreadPoolExecutor(max_workers=1) as pool:
            pending = pool.submit(self.call, 'start', 'slow-worker', workDir=str(slow))
            wait_until(lambda: bool(list(slow.glob('d-*/d.starting'))))
            before = time.monotonic()
            self.assertTrue(self.call('status')['ok'])
            self.assertTrue(self.call('stop')['ok'])
            self.assertFalse(pending.done())
            print(f'other_worker_stop_seconds={time.monotonic() - before:.3f}')
            wait_until(lambda: not alive(driver['pid']))
            marker = next(slow.glob('d-*/d.starting'))
            marker.with_suffix('.release').touch()
            result = pending.result(timeout=15)
            self.assertTrue(result['ok'], result)
            self.pids.append(result['result']['pid'])

    def test_recovers_control_endpoint_after_app_crash(self):
        self.crash_and_restart()
        self.start()

    def crash_and_restart(self, after_crash=lambda: None):
        self.process.kill()
        self.process.wait(timeout=10)
        after_crash()
        self.launch_replacement()

    def launch_replacement(self, **environment):
        self.process.stdout.close()
        self.process.stderr.close()
        self.process = subprocess.Popen(
            [str(RUNNER), str(self.root), str(self.binary), self.path],
            env={'HOME': str(self.root), 'PATH': self.path, 'NODE_ENV': 'test', 'FIXTURE_PARENT_ONLY': 'scrub-me',
                 **environment, 'FIXTURE_TARGET_BIRTH': str(self.root / 'target-birth.json')},
            stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
        self.assertTrue(select.select([self.process.stdout], [], [], 15)[0])
        self.assertEqual(self.process.stdout.readline().strip(), 'ready')

    def test_restart_retires_leftover_driver_before_serving_requests(self):
        (self.work / 'delay-lock-release').touch()
        old = self.start()['pid']
        hold = self.work / 'hold-stop'
        hold.touch()
        self.addCleanup(lambda: hold.unlink(missing_ok=True))

        def survived_crash():
            wait_until(lambda: bool(list(self.work.glob('d-*/d.stopping'))))
            self.assertTrue(alive(old))

        self.crash_and_restart(survived_crash)
        self.assertEqual(self.call('status'), {'ok': True, 'result': {'state': 'stopped', 'pid': None}})
        state = process_state(old)
        self.assertTrue(not state or state.startswith('Z'),
                        f'restarted host reported stopped while old driver was in state {state}')
        hold.unlink()
        self.assertNotEqual(self.start()['pid'], old)
        print('leftover_survived_crash=1 retired_before_serving=1 replacement_started=1')

    def test_restart_leaves_reused_driver_pid_alone(self):
        driver = self.start()
        record = self.lifecycle() / 'driver.json'
        saved = json.loads(record.read_text())
        unrelated = subprocess.Popen(['/bin/sleep', '60'], env={})
        self.addCleanup(unrelated.wait)
        self.addCleanup(unrelated.kill)

        def reuse_pid():
            wait_until(lambda: not alive(driver['pid']))
            saved['pid'] = unrelated.pid
            record.write_text(json.dumps(saved))

        self.crash_and_restart(reuse_pid)
        self.assertIsNone(unrelated.poll())
        self.assertTrue(self.call('status')['ok'])
        print('reused_pid_preserved=1 desktop_available=1')

    def test_restart_leaves_a_driver_pid_reused_by_another_user_alone(self):
        driver = self.start()
        record = self.lifecycle() / 'driver.json'
        saved = json.loads(record.read_text())
        processes = subprocess.check_output(['/bin/ps', '-axo', 'pid=,uid='], text=True, env={}).splitlines()
        foreign = next(int(pid) for pid, uid in map(str.split, processes)
                       if int(pid) > 1 and int(uid) != os.getuid())

        def reuse_pid():
            wait_until(lambda: not alive(driver['pid']))
            saved['pid'] = foreign
            record.write_text(json.dumps(saved))

        self.crash_and_restart(reuse_pid)
        self.assertEqual(self.call('status'), {'ok': True, 'result': {'state': 'stopped', 'pid': None}})
        print('foreign_pid_ignored=1 desktop_available=1')

    def test_restart_serves_requests_with_an_exited_driver_awaiting_reap(self):
        driver = subprocess.Popen(['/bin/sleep', '60'], env={})
        self.addCleanup(driver.wait)
        self.addCleanup(driver.kill)
        proc_pidinfo = ctypes.CDLL('/usr/lib/libproc.dylib').proc_pidinfo
        proc_pidinfo.argtypes = [ctypes.c_int, ctypes.c_int, ctypes.c_uint64, ctypes.c_void_p, ctypes.c_int]
        # PROC_PIDTBSDINFO returns struct proc_bsdinfo, whose last fields are the birth timestamp.
        info = ctypes.create_string_buffer(136)
        self.assertEqual(proc_pidinfo(driver.pid, 3, 0, info, len(info)), len(info))
        seconds, microseconds = struct.unpack_from('=QQ', info, 120)
        directory = self.lifecycle()
        directory.parent.mkdir(mode=0o700)
        directory.mkdir(mode=0o700)
        record = directory / 'driver.json'
        record.write_text(json.dumps({'pid': driver.pid, 'startedAt': {
            'seconds': seconds, 'microseconds': microseconds}}))
        record.chmod(0o600)

        def exit_without_reaping():
            os.kill(driver.pid, signal.SIGKILL)
            wait_until(lambda: process_state(driver.pid).startswith('Z'))

        self.crash_and_restart(exit_without_reaping)
        self.assertEqual(self.call('status'), {'ok': True, 'result': {'state': 'stopped', 'pid': None}})
        self.assertTrue(alive(driver.pid))
        print('exited_driver_awaiting_reap=1 desktop_available=1')

    def test_rejects_oversize_frame_and_keeps_serving(self):
        with socket.socket(socket.AF_UNIX) as client:
            client.settimeout(10)
            client.connect(str(self.root / 'desktop/control.sock'))
            client.sendall(b'x' * 16384)
            self.assertEqual(client.recv(1), b'')
        self.assertTrue(self.call('status')['ok'])

    def test_release_host_starts_a_driver_only_it_can_reach(self):
        result = self.call('start', workDir=str(self.work))
        if result.get('result', {}).get('pid'):
            self.pids.append(result['result']['pid'])
        self.assertTrue(result['ok'], result)
        self.assertEqual(set(result['result']), {'state', 'pid'})
        self.assertEqual(result['result']['state'], 'running')
        self.assertTrue(alive(result['result']['pid']))
        self.assertFalse([path for path in self.work.rglob('*') if path.is_socket()])
        self.assertFalse(self.call('start', workDir=str(self.work), fixtureEnabled=True)['ok'])
        stopped = self.call('stop')['result']
        self.assertEqual(stopped, {'state': 'stopped', 'pid': None})
        self.assertFalse(alive(result['result']['pid']))

    def other_host_serves(self, umask=-1):
        base = self.root / 'second'
        base.mkdir(exist_ok=True)
        with subprocess.Popen([str(RUNNER), str(base), str(self.binary), self.path],
                              env={'HOME': str(self.root), 'PATH': self.path, 'NODE_ENV': 'test'},
                              stdout=subprocess.PIPE, text=True, umask=umask) as second:
            try:
                self.assertTrue(select.select([second.stdout], [], [], 15)[0])
                self.assertEqual(second.stdout.readline().strip(), 'ready')
                return (base / 'desktop/control.sock').exists()
            finally:
                second.send_signal(signal.SIGINT)
                second.wait(timeout=10)

    def test_restrictive_umask_keeps_machine_lock_readable(self):
        self.process.send_signal(signal.SIGINT)
        self.assertEqual(self.process.wait(timeout=10), 0)
        lock = self.root / 'machine.lock'
        lock.unlink()
        self.assertTrue(self.other_host_serves(umask=0o077))
        created = lock.stat()
        self.assertEqual(created.st_mode & 0o777, 0o644)
        self.assertTrue(self.other_host_serves())
        self.assertEqual(lock.stat().st_ino, created.st_ino)

    def test_another_data_directory_cannot_serve_desktop_calls(self):
        self.assertFalse(self.other_host_serves())
        self.assertTrue(self.call('status')['ok'])

    def test_surviving_driver_blocks_another_data_directory(self):
        old = self.start()['pid']
        hold = self.work / 'hold-stop'
        hold.touch()
        self.addCleanup(lambda: hold.unlink(missing_ok=True))
        self.process.kill()
        self.process.wait(timeout=10)
        wait_until(lambda: bool(list(self.work.glob('d-*/d.stopping'))))
        self.assertTrue(alive(old))
        self.assertFalse(self.other_host_serves())
        self.assertTrue(alive(old))
        hold.unlink()
        wait_until(lambda: not alive(old))
        self.assertTrue(self.other_host_serves())

    def test_bind_failure_allows_desktop_setup_to_continue(self):
        self.process.send_signal(signal.SIGINT)
        self.assertEqual(self.process.wait(timeout=10), 0)
        base = self.root / ('long-data-directory-' + 'x' * 90)
        base.mkdir()
        self.assertGreaterEqual(len(str(base / 'desktop/control.sock').encode()), 104)
        process = subprocess.Popen(
            [str(RUNNER), str(base), str(self.binary), self.path],
            env={'HOME': str(base), 'PATH': self.path, 'NODE_ENV': 'test', 'FIXTURE_PARENT_ONLY': 'scrub-me',
                 'FIXTURE_TARGET_BIRTH': str(self.root / 'target-birth.json')},
            stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
        try:
            self.assertTrue(select.select([process.stdout], [], [], 15)[0])
            self.assertEqual(process.stdout.readline().strip(), 'ready')
            process.send_signal(signal.SIGINT)
            _, error = process.communicate(timeout=10)
            self.assertEqual(process.returncode, 0)
            self.assertIn('Desktop control unavailable', error)
            self.assertFalse((base / 'desktop/control.sock').exists())
        finally:
            if process.poll() is None:
                process.kill()
            process.communicate(timeout=10)

    def test_missing_startup_paths_allow_desktop_setup_to_continue(self):
        for mode in ('missing-data', 'missing-binary'):
            with self.subTest(mode=mode):
                base = self.root / mode
                base.mkdir()
                process = subprocess.Popen(
                    [str(RUNNER), str(base), str(self.binary), self.path, mode],
                    env={'HOME': str(base), 'PATH': self.path, 'NODE_ENV': 'test', 'FIXTURE_PARENT_ONLY': 'scrub-me',
                 'FIXTURE_TARGET_BIRTH': str(self.root / 'target-birth.json')},
                    stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
                try:
                    self.assertTrue(select.select([process.stdout], [], [], 15)[0])
                    self.assertEqual(process.stdout.readline().strip(), 'ready')
                    process.send_signal(signal.SIGINT)
                    _, error = process.communicate(timeout=10)
                    self.assertEqual(process.returncode, 0)
                    self.assertIn('Desktop control unavailable', error)
                    self.assertFalse((base / 'desktop/control.sock').exists())
                finally:
                    if process.poll() is None:
                        process.kill()
                    process.communicate(timeout=10)

    def test_control_recovers_after_transient_accept_failure(self):
        self.process.send_signal(signal.SIGINT)
        self.assertEqual(self.process.wait(timeout=10), 0)
        self.process.stdout.close()
        self.process.stderr.close()
        self.process = subprocess.Popen(
            [str(RUNNER), str(self.root), str(self.binary), self.path, 'accept-error'],
            env={'HOME': str(self.root), 'PATH': self.path, 'NODE_ENV': 'test', 'FIXTURE_PARENT_ONLY': 'scrub-me',
                 'FIXTURE_TARGET_BIRTH': str(self.root / 'target-birth.json')},
            stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
        self.assertTrue(select.select([self.process.stdout], [], [], 15)[0])
        self.assertEqual(self.process.stdout.readline().strip(), 'ready')
        self.assertTrue(self.call('status')['ok'])
        self.assertTrue(select.select([self.process.stderr], [], [], 2)[0])
        self.assertIn('Desktop control accept failed', self.process.stderr.readline())

    def test_status_and_stop_do_not_allocate_worker_slots(self):
        for index in range(4):
            worker = f'absent-{index}'
            self.assertTrue(self.call('status', worker)['ok'])
            self.assertTrue(self.call('stop', worker)['ok'])
        self.assertEqual(self.call('fixture-slots')['result']['count'], 0)

    def test_failed_start_releases_worker_slot(self):
        incompatible = FAKE.replace("'driver_version': '0.91.1'", "'driver_version': '0.43.0'")
        for signature, binary in (('#!/bin/bash\nexit 1\n', FAKE), (CODESIGN, incompatible)):
            with self.subTest(signature=signature == CODESIGN):
                self.codesign.write_text(signature)
                self.binary.write_text(binary)
                self.assertFalse(self.call('start', workDir=str(self.work))['ok'])
                self.assertEqual(self.call('fixture-slots')['result']['count'], 0)
                self.assertFalse(list(self.work.glob('d-*')))

    def test_stopping_worker_releases_its_slot(self):
        self.start()
        self.assertTrue(self.call('stop')['ok'])
        self.assertEqual(self.call('fixture-slots')['result']['count'], 0)

    def test_queued_start_is_refused_after_stop(self):
        queued = self.work / 'queued'
        queued.mkdir()
        hold = queued / 'hold-stop'
        hold.touch()
        first = self.call('start', workDir=str(queued))['result']
        self.pids.append(first['pid'])
        with ThreadPoolExecutor(max_workers=2) as pool:
            stopping = pool.submit(self.call, 'stop')
            wait_until(lambda: bool(list(queued.glob('d-*/d.stopping'))))
            starting = pool.submit(self.call, 'start', workDir=str(queued))
            wait_until(starting.done)
            hold.unlink()
            self.assertTrue(stopping.result(timeout=15)['ok'])
            second = starting.result(timeout=15)
        self.assertFalse(second['ok'], second)
        self.assertFalse(alive(first['pid']))
        self.assertEqual(self.call('status')['result']['state'], 'stopped')
        self.assertTrue(self.call('stop')['ok'])
        self.assertEqual(self.call('fixture-slots')['result']['count'], 0)

    def test_fake_driver_rejects_inherited_parent_environment(self):
        result = subprocess.run(
            [str(self.binary), '__private-worker', '--generation', 'g', '--transport-fd=3'],
            env={'HOME': str(self.root), 'PATH': self.path, 'NODE_ENV': 'test',
                 'FIXTURE_PARENT_ONLY': 'scrub-me',
                 'FIXTURE_TARGET_BIRTH': str(self.root / 'target-birth.json')},
            stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=5)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('FIXTURE_PARENT_ONLY', result.stderr)

    def test_worker_record_gives_a_same_user_process_no_input_endpoint(self):
        driver = self.start()
        record = json.loads((self.lifecycle() / 'driver.json').read_text())
        self.assertEqual(set(record), {'pid', 'startedAt'})
        self.assertEqual(set(self.call('status')['result']), {'state', 'pid'})
        endpoints = [path for path in self.root.rglob('*') if path.is_socket()]
        self.assertEqual(endpoints, [self.root / 'desktop/control.sock'])
        log = next(self.work.glob('log-d-*'))
        self.assertEqual(log.read_text(), 'initialize\n')
        self.assertTrue(self.call('stop')['ok'])
        wait_until(lambda: not alive(driver['pid']))
        self.assertEqual(log.read_text(), 'initialize\neof\n')
        print('record_keys=pid,startedAt driver_endpoints=0 fixture_exchange=1 stop_closed_channel=1')

    def resolve(self, tool, arguments, instance=None, action='fixture-target'):
        params = dict(tool=tool, arguments=arguments, callId='call-' + tool)
        if instance is not None:
            params['instance'] = instance
        result = self.call(action, **params)
        self.assertTrue(result['ok'], result)
        self.assertEqual(result['result'].pop('call_id'), 'call-' + tool)
        return result['result']

    def spawn(self, binary):
        child = subprocess.Popen([str(binary), '30'], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        self.addCleanup(child.wait)
        self.addCleanup(child.kill)
        return child.pid

    def bundle(self, bundle_id, signing_id):
        app = self.root / f'{signing_id}.app'
        (app / 'Contents/MacOS').mkdir(parents=True)
        shutil.copy('/bin/sleep', app / 'Contents/MacOS/Fixture')
        (app / 'Contents/Info.plist').write_text(
            '<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleExecutable</key><string>Fixture</string>'
            f'<key>CFBundleIdentifier</key><string>{bundle_id}</string></dict></plist>')
        subprocess.run(['/usr/bin/codesign', '-f', '-s', '-', '-i', signing_id, str(app)],
                       check=True, capture_output=True)
        return self.spawn(app / 'Contents/MacOS/Fixture')

    def test_pid_only_input_never_reaches_the_driver(self):
        pid = finder()
        self.call('fixture-admit', tool='press_key', arguments={'pid': pid})
        for tool in ('click', 'double_click', 'right_click', 'drag', 'scroll', 'type_text', 'press_key', 'set_value'):
            reply = self.request('dispatch', 'worker-a', tool=tool, arguments={'pid': pid, 'key': 'Return'},
                                 apps=['com.apple.finder'], todo='todo', todos=['todo'],
                                 callId='missing-' + tool, workDir=str(self.work))['result']
            self.assertEqual((reply['reason'], reply['dispatched']), ('target_unverified', False), reply)
        self.assertFalse(list(self.work.glob('d-*')))
        print('pid_only_refused=8 drivers_started=0')

    def test_resolve_verified_process_returns_exact_app_and_class(self):
        pid = finder()
        target = self.resolve('click', {'pid': pid})['value']
        self.assertEqual((target['bundle_id'], target['class']), ('com.apple.finder', 'pointer'))
        self.assertEqual(target['requirement'], 'identifier "com.apple.finder" and anchor apple')
        self.assertEqual(target['instance']['pid'], pid)
        again = self.resolve('type_text', {'pid': pid}, target['instance'])['value']
        self.assertEqual((again['bundle_id'], again['class']), ('com.apple.finder', 'keyboard'))
        launch = self.resolve('launch_app', {'bundle_id': 'com.apple.calculator'})['value']
        self.assertEqual((launch['path'], launch['class']), ('/System/Applications/Calculator.app', 'launch'))

    def test_resolve_refuses_copied_bundle_id(self):
        pid = self.bundle('com.apple.calculator', 'com.apple.calculator')
        self.assertEqual(self.resolve('click', {'pid': pid}), {'reason': 'target_unverified', 'class': 'pointer'})
        self.assertEqual(self.resolve('launch_app', {'bundle_id': 'io.hyperneo.missing'}),
                         {'reason': 'target_unverified', 'class': 'launch'})

    def test_resolve_refuses_missing_or_inconsistent_app_identity(self):
        self.assertEqual(self.resolve('click', {'pid': self.spawn(Path('/bin/sleep'))}),
                         {'reason': 'target_unverified', 'class': 'pointer'})
        pid = self.bundle('io.example.bundle', 'io.example.signer')
        self.assertEqual(self.resolve('click', {'pid': pid}), {'reason': 'target_mismatch', 'class': 'pointer'})

    def test_resolve_refuses_recycled_pid(self):
        pid = finder()
        instance = self.resolve('click', {'pid': pid})['value']['instance']
        recycled = dict(instance, startedAt=dict(instance['startedAt'], seconds=instance['startedAt']['seconds'] - 1))
        self.assertEqual(self.resolve('click', {'pid': pid}, recycled), {'reason': 'target_mismatch', 'class': 'pointer'})

    def test_resolve_refuses_window_owned_by_another_app(self):
        pid = finder()
        refusals = [self.resolve('click', {'pid': pid, 'window_id': window}) for window in window_ids()]
        self.assertIn({'reason': 'target_mismatch', 'class': 'pointer', 'bundle_id': 'com.apple.finder'}, refusals)
        for window in (-1, 2 ** 32 + 1, '7'):
            self.assertEqual(self.resolve('zoom', {'pid': pid, 'window_id': window}),
                             {'reason': 'target_unverified', 'class': 'observe', 'bundle_id': 'com.apple.finder'})

    def test_resolve_refuses_tools_outside_the_allowlist(self):
        self.assertEqual(self.resolve('kill_app', {'pid': os.getpid()}), {'reason': 'tool_not_allowed'})

    def test_same_user_process_cannot_add_a_grant(self):
        pid = finder()
        self.call('fixture-revoke', tool='click', arguments={'pid': pid})
        self.dialogs('deny')
        requirement = self.resolve('click', {'pid': pid})['value']['requirement']
        self.assertEqual(same_user_add('pointer\n' + requirement, 'com.apple.finder'), -34018)
        denied = 'owner_declined' if SIGNED else 'guards_unavailable'
        self.assertEqual(self.resolve('click', {'pid': pid}, action='resolve'),
                         {'reason': denied, 'class': 'pointer', 'bundle_id': 'com.apple.finder'})
        print(f'signed_host={SIGNED} same_user_add=-34018 resolve={denied}')

    def test_fixture_grant_survives_restart_and_covers_only_its_app_signer(self):
        pid = finder()
        self.call('fixture-revoke', tool='click', arguments={'pid': pid})
        granted = self.call('fixture-grant', tool='click', arguments={'pid': pid})
        if not SIGNED:
            self.assertEqual(granted, {'ok': False, 'error': 'grant_store_refused: -34018'})
            self.assertEqual(self.resolve('click', {'pid': pid}, action='resolve')['reason'], 'guards_unavailable')
            return
        self.assertTrue(granted['ok'], granted)
        self.dialogs('deny')
        self.cleanup()
        self.setUp()
        self.addCleanup(self.call, 'fixture-revoke', tool='click', arguments={'pid': pid})
        self.assertEqual(self.resolve('click', {'pid': pid}, action='resolve')['value']['bundle_id'], 'com.apple.finder')
        self.assertEqual(self.resolve('type_text', {'pid': pid}, action='resolve')['value']['class'], 'keyboard')
        dock = int(subprocess.check_output(['/usr/bin/pgrep', '-x', 'Dock']).split()[0])
        self.assertEqual(self.resolve('click', {'pid': dock}, action='resolve'),
                         {'reason': 'owner_declined', 'class': 'pointer', 'bundle_id': 'com.apple.dock'})
        print('grant_after_restart=finder keyboard=allowed other_app=denied')

    def dialogs(self, answer=None):
        result = self.call('fixture-dialog', **({'tool': answer} if answer else {}))
        self.assertTrue(result['ok'], result)
        return result['result']['dialogs']

    def test_worker_answer_cannot_grant(self):
        pid = finder()
        self.call('fixture-revoke', tool='click', arguments={'pid': pid})
        self.call('fixture-revoke', tool='type_text', arguments={'pid': pid})
        base = self.dialogs('deny')
        for forged in ({'approved': True}, {'answer': 'allow'}, {'grant': True}):
            self.assertFalse(self.call('resolve', tool='click', arguments={'pid': pid}, callId='c', **forged)['ok'])
        for action in ('approve', 'grant', 'answer'):
            self.assertEqual(self.call(action, tool='click', arguments={'pid': pid}),
                             {'ok': False, 'error': 'Unknown Desktop control action'})
        denied = 'owner_declined' if SIGNED else 'guards_unavailable'
        self.assertEqual(self.resolve('click', {'pid': pid}, action='resolve'),
                         {'reason': denied, 'class': 'pointer', 'bundle_id': 'com.apple.finder'})
        wait_until(lambda: self.dialogs() == base + (1 if SIGNED else 0))
        if SIGNED:
            self.assertEqual(self.resolve('click', {'pid': pid}, action='resolve')['reason'], 'owner_declined')
            self.assertEqual(self.dialogs(), base + 1)
            self.assertEqual(self.resolve('type_text', {'pid': pid}, action='resolve')['reason'], denied)
            self.assertEqual(self.dialogs(), base + 1)
            self.dialogs('deny')
            self.assertEqual(self.resolve('click', {'pid': pid}, action='resolve')['reason'], denied)
            wait_until(lambda: self.dialogs() == base + 2)
        print(f'signed_host={SIGNED} forged_answers=refused declined_dialog=no_grant retry={"cooldown" if SIGNED else "no_dialog"} other_class={"new_dialog" if SIGNED else "no_dialog"}')

    def test_retry_overlapping_a_decline_keeps_the_cooldown(self):
        pid = finder()
        self.call('fixture-revoke', tool='click', arguments={'pid': pid})
        base = self.dialogs('hold')
        first = self.resolve('click', {'pid': pid}, action='resolve')['reason']
        if not SIGNED:
            self.assertEqual(first, 'guards_unavailable')
            self.assertEqual(self.dialogs('deny'), base)
            return
        self.assertEqual(first, 'waiting_for_owner')
        wait_until(lambda: self.dialogs() == base + 1)
        self.dialogs('deny')
        wait_until(lambda: self.resolve('click', {'pid': pid}, action='resolve')['reason'] == 'owner_declined')
        self.assertEqual(self.dialogs(), base + 1)
        print('overlapping_retry=no_second_dialog')

    def test_failed_dialog_does_not_strand_the_ask(self):
        pid = finder()
        self.call('fixture-revoke', tool='click', arguments={'pid': pid})
        base = self.dialogs('panic')
        first = self.resolve('click', {'pid': pid}, action='resolve')['reason']
        if not SIGNED:
            self.assertEqual(first, 'guards_unavailable')
            self.assertEqual(self.dialogs('deny'), base)
            return
        wait_until(lambda: self.dialogs() == base + 1)
        time.sleep(0.2)
        self.dialogs('deny')
        self.assertEqual(self.resolve('click', {'pid': pid}, action='resolve')['reason'], 'owner_declined')
        wait_until(lambda: self.dialogs() == base + 2)
        print('failed_dialog=no_grant asks_again')

    def test_host_never_offers_a_grant_for_itself(self):
        base = self.dialogs('allow')
        reason = self.resolve('list_windows', {'pid': self.process.pid}, action='resolve').get('reason')
        if SIGNED:
            self.assertEqual(reason, 'app_not_grantable')
        else:
            self.assertIsNotNone(reason)
        self.assertEqual(self.dialogs('deny'), base)
        print(f'self_app={reason}')

    def test_dialog_names_only_existing_checks(self):
        texts = self.call('fixture-dialog-texts')['result']['texts']
        self.assertEqual(sorted(texts), ['keyboard', 'launch', 'observe', 'other', 'pointer'])
        self.assertIsNone(texts['other'])
        for text in (texts[name] for name in ('observe', 'launch', 'pointer', 'keyboard')):
            self.assertIn('open Finder', text)
            self.assertNotIn('com.apple.finder', text)
            for promise in ('focus', 'idle', 'revoke'):
                self.assertNotIn(promise, text.lower())
        print('dialog_text=no_focus_idle_revoke unknown_class=refused')

    def test_dialog_puts_allow_on_the_right_as_the_default(self):
        buttons = self.call('fixture-dialog-buttons')['result']['buttons']
        self.assertEqual(buttons, [['Allow all non-sensitive apps', '\r'], ['Only this app', ''], ["Don't Allow", '\x1b']])
        guarded = self.call('fixture-dialog-buttons', tool='com.apple.Terminal')['result']['buttons']
        self.assertEqual(guarded, [['Allow Terminal', '\r'], ["Don't Allow", '\x1b']])
        print('dialog_buttons=allow_rightmost_return deny_left_escape')

    def test_shell_capable_apps_and_password_managers_require_individual_approval(self):
        for bundle in (
            'com.microsoft.VSCode',
            'com.microsoft.VSCodeInsiders',
            'com.visualstudio.code.oss',
            'com.todesktop.230313mzl4w4u92',
            'com.jetbrains.intellij',
            'com.apple.dt.Xcode',
            'com.apple.shortcuts',
            'com.apple.ScriptEditor2',
            'com.apple.Automator',
            'com.sublimetext.4',
            'org.vim.MacVim',
            'me.proton.pass.catalyst',
            'com.dashlane.dashlanephonefinal',
            'in.sinew.Enpass-Desktop.App',
        ):
            with self.subTest(bundle=bundle):
                buttons = self.call('fixture-dialog-buttons', tool=bundle)['result']['buttons']
                self.assertEqual(len(buttons), 2)
                self.assertEqual(buttons[-1], ["Don't Allow", '\x1b'])

    def test_owner_yes_grants_the_app(self):
        pid = finder()
        self.call('fixture-revoke', tool='click', arguments={'pid': pid})
        self.call('fixture-revoke', tool='type_text', arguments={'pid': pid})
        self.addCleanup(self.call, 'fixture-revoke', tool='click', arguments={'pid': pid})
        before = self.dialogs('allow')
        first = self.resolve('click', {'pid': pid}, action='resolve')
        if not SIGNED:
            self.assertEqual(first['reason'], 'guards_unavailable')
            self.assertEqual(self.dialogs(), before)
            return
        self.assertEqual(first['value']['class'], 'pointer')
        self.dialogs('deny')
        self.assertEqual(self.resolve('type_text', {'pid': pid}, action='resolve')['value']['class'], 'keyboard')
        self.assertEqual(self.resolve('click', {'pid': pid}, action='resolve')['value']['class'], 'pointer')
        print('owner_yes=finder pointer_and_keyboard=allowed')

    def test_refuses_worker_path_traversal(self):
        self.assertFalse(self.call('start', '../escape', workDir=str(self.work))['ok'])

    def dispatch(self, tool, arguments, worker='worker-a', **params):
        params.setdefault('apps', ['com.apple.finder', 'com.apple.dock'])
        params.setdefault('todo', 'todo-' + worker)
        params.setdefault('todos', ['todo-worker-a', 'todo-worker-b'])
        params.setdefault('callId', 'call-' + tool)
        return self.call('dispatch', worker, tool=tool, arguments=arguments, **params)

    def turn_guardian(self, wait_for_unlock=False, linger=None):
        guardian = self.binary.parents[1] / 'Helpers/HyperNeo Locked Use.app/Contents/MacOS/hyperneo-locked-use'
        guardian.parent.mkdir(parents=True, exist_ok=True)
        started, exited = (self.root / name for name in ('covered', 'exited'))
        start = 'sleep 1' if wait_for_unlock else ''
        stay = f"while [ -e '{linger}' ]; do sleep 0.1; done" if linger else ''
        guardian.write_text(f"#!/bin/sh\n"
                            f"touch '{started}'\necho 'covered 1'\n{start}\n"
                            f"echo unlocked\nwhile read line; do :; done\n{stay}\n"
                            f"touch '{exited}'\necho 'ended owner_gone'\n")
        guardian.chmod(0o700)
        return started, exited

    def dispatch_call(self, call_id, **arguments):
        reply = self.dispatch('list_windows', arguments, workDir=str(self.work), callId=call_id)
        self.assertTrue(reply['ok'], reply)
        self.assertEqual(reply['result']['call_id'], call_id)
        return reply['result']

    def assert_turn_stopped(self, reply):
        self.assertEqual((reply['decision'], reply['reason'], reply['dispatched']),
                         ('refused', 'turn_stopped', False), reply)

    def cancel_turn(self, *call_ids):
        reply = self.call('cancelTurn', callIds=list(call_ids))
        self.assertEqual(reply, {'ok': True, 'result': {'state': 'stopped'}})

    def test_turn_stop_legacy_dispatch_shape(self):
        _, exited = self.turn_guardian()
        self.assertEqual(self.dispatch_call('legacy-acquire', fixture_screen_locked=True)['reason'],
                         'screen_locked')
        self.assertTrue(self.dispatch_call('legacy-dispatch')['dispatched'])
        if LEGACY_HOST:
            reply = self.call('cancelTurn', callIds=[])
            self.assertFalse(reply['ok'], reply)
            self.assertTrue(reply['error'].startswith('unknown field `callIds`,'), reply)
            self.assertFalse(exited.exists(), 'legacy host released its guardian on native stop')
            self.assertTrue(self.dispatch_call('legacy-next')['dispatched'])
            print('older Desktop: both dispatches worked; unsupported cancel left guardian owned')
        else:
            print('new Desktop: legacy dispatch without cancellation fields works')

    def test_turn_stop_releases_starting_guardian(self):
        started, exited = self.turn_guardian(wait_for_unlock=True)
        with ThreadPoolExecutor(max_workers=1) as pool:
            pending = pool.submit(self.dispatch_call, 'starting-guardian', fixture_screen_locked=True)
            wait_until(started.exists)
            self.cancel_turn('starting-guardian')
            self.assertTrue(exited.exists())
            self.assert_turn_stopped(pending.result(timeout=5))
            self.assertFalse(list(self.work.glob('d-*')))
        print('startup: stopped turn refused; guardian exited; no driver started')

    def test_turn_stop_releases_owned_guardian_and_allows_next_turn(self):
        _, exited = self.turn_guardian()
        self.assertEqual(self.dispatch_call('acquire', fixture_screen_locked=True)['reason'], 'screen_locked')
        self.assertTrue(self.dispatch_call('owned')['dispatched'])
        self.cancel_turn()
        self.assertTrue(exited.exists())
        self.assertTrue(self.dispatch_call('later')['dispatched'])
        print('owned: guardian exited with no calls in flight; next turn dispatched')

    def test_turn_stop_overtakes_dispatch_frame(self):
        with socket.socket(socket.AF_UNIX) as client:
            client.settimeout(3)
            client.connect(str(self.root / 'desktop/control.sock'))
            frame = (json.dumps(dict(action='dispatch', worker='worker-a', tool='list_windows',
                                     workDir=str(self.work), callId='late-frame')) + '\n').encode()
            client.sendall(frame[:10])
            self.cancel_turn('late-frame')
            client.sendall(frame[10:])
            with client.makefile('rb') as stream:
                self.assert_turn_stopped(json.loads(stream.readline())['result'])
        self.assertFalse(list(self.work.glob('d-*')))
        self.assertTrue(self.dispatch_call('later')['dispatched'])
        print('overtaken frame: stopped call refused; next call dispatched')

    def test_turn_stop_cancels_queued_call_before_worker_slot_frees(self):
        _, exited = self.turn_guardian()
        unavailable = self.root / 'permissions-missing'
        unavailable.touch()
        self.assertEqual(self.dispatch_call('acquire', fixture_screen_locked=True)['reason'],
                         'desktop_permissions_required')
        unavailable.unlink()
        self.work = self.work / 'slow'
        self.work.mkdir()
        with ThreadPoolExecutor(max_workers=2) as pool:
            first = pool.submit(self.dispatch_call, 'starting-driver')
            wait_until(lambda: bool(list(self.work.glob('d-*/d.starting'))))
            release = next(self.work.glob('d-*/d.starting')).with_suffix('.release')
            queued = pool.submit(self.dispatch_call, 'queued')
            try:
                wait_until(lambda: self.call('fixture-slots')['result']['references'] == 3)
                self.cancel_turn('starting-driver', 'queued')
                self.assert_turn_stopped(queued.result(timeout=3))
                self.assertTrue(exited.exists())
                self.assertFalse(first.done())
            finally:
                release.touch()
            self.assert_turn_stopped(first.result(timeout=5))
        self.assertTrue(self.dispatch_call('later')['dispatched'])
        print('queued: refused before the slot freed; starting driver received no call; next turn dispatched')

    def test_unfiltered_window_listing_keeps_only_approved_apps(self):
        dock = int(subprocess.check_output(['/usr/bin/pgrep', '-x', 'Dock']).split()[0])
        pid = finder()
        reply = self.dispatch('list_windows', {'fixture_windows': [pid, dock]}, workDir=str(self.work),
                              apps=['com.apple.Finder'])['result']
        self.assertTrue(reply['dispatched'], reply)
        self.assertEqual([w['pid'] for w in reply['structuredContent']['windows']], [pid])
        self.assertNotIn(f'Secret {dock}', json.dumps(reply['content']))
        print('window_listing=scoped other_titles=hidden')

    def test_nested_window_owner_requires_a_matching_seal_and_todo_scope(self):
        bundle = 'org.hyperneo.fixture.nested-window'
        for case, folder in [('sealed', 'MacOS'), ('unsealed', 'Resources'), ('replaced', 'MacOS')]:
            with self.subTest(case=case):
                app = self.root / f'{case}.app'
                contents = app / 'Contents'
                launcher = contents / 'MacOS/launcher'
                executable = contents / folder / 'window'
                launcher.parent.mkdir(parents=True)
                executable.parent.mkdir(exist_ok=True)
                shutil.copy('/usr/bin/true', launcher)
                subprocess.run(['/usr/bin/clang', '-x', 'c', '-', '-o', executable], check=True, text=True,
                               input='#include <stdio.h>\nint main(void) { puts("ready"); fflush(stdout); getchar(); }')
                with (contents / 'Info.plist').open('wb') as plist:
                    plistlib.dump(dict(CFBundleIdentifier=bundle, CFBundleExecutable='launcher',
                                        CFBundlePackageType='APPL'), plist)
                sign = ['/usr/bin/codesign', '--force', '--sign', '-', '--identifier', bundle,
                        '-r', f'=designated => identifier "{bundle}"']
                subprocess.run([*sign, executable], check=True, capture_output=True)
                subprocess.run([*sign, app], check=True, capture_output=True)
                if case == 'replaced':
                    replacement = self.root / 'replacement'
                    shutil.copy(executable, replacement)
                    subprocess.run([*sign, '--options', 'runtime', replacement], check=True, capture_output=True)
                    replacement.replace(executable)
                subprocess.run(['/usr/bin/codesign', '--verify', '--strict', app], check=True)

                with subprocess.Popen([executable], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                      env={'HOME': str(self.root), 'NODE_ENV': 'test'}) as process:
                    self.assertTrue(select.select([process.stdout], [], [], 5)[0])
                    self.assertEqual(process.stdout.readline(), b'ready\n')
                    pid = process.pid
                    window = {'fixture_windows': [pid]}
                    self.dialogs('mock-allow')
                    reply = self.dispatch('list_windows', dict(window, pid=pid), apps=[bundle],
                                          workDir=str(self.work))['result']
                    if case == 'sealed':
                        self.assertEqual((reply['bundle_id'], reply['dispatched']), (bundle, True), reply)
                        denied = self.dispatch('list_windows', dict(window, pid=pid), apps=['com.apple.finder'],
                                               workDir=str(self.work))['result']
                        self.assertEqual((denied['reason'], denied['dispatched']), ('app_not_in_todo_scope', False))
                    else:
                        self.assertEqual((reply['reason'], reply['dispatched']), ('target_unverified', False), reply)
                    for apps in ([bundle], ['com.apple.finder']):
                        listing = self.dispatch('list_windows', window, apps=apps, workDir=str(self.work))['result']
                        self.assertTrue(listing['dispatched'], listing)
                        expected = [pid] if case == 'sealed' and apps == [bundle] else []
                        self.assertEqual([row['pid'] for row in listing['structuredContent']['windows']], expected)
                        self.assertEqual(f'Secret {pid}' in json.dumps(listing['content']), bool(expected))
                    print(f'nested_window_case={case} scope_checks=2')

    test_nested_window_owner_requires_a_matching_seal_and_todo_scope.desktop_env = {'FIXTURE_NESTED_TARGET': '1'}

    def test_dispatch_refuses_an_app_outside_the_todo_scope(self):
        pid = finder()
        before = self.dialogs('mock-allow')
        reply = self.dispatch('click', {'pid': pid}, workDir=str(self.work),
                              apps=['com.apple.dock'])['result']
        self.assertEqual((reply['decision'], reply['reason'], reply['bundle_id'], reply['dispatched']),
                         ('refused', 'app_not_in_todo_scope', 'com.apple.finder', False))
        self.assertEqual(self.dialogs(), before)
        self.assertFalse(list(self.work.glob('d-*')))
        print('todo_scope=refused no_dialog=1 no_driver=1')

    def test_permissions_are_requested_only_on_desktop_call(self):
        missing = self.root / 'permissions-missing'
        events = self.root / 'permission-checks'
        missing.touch()
        self.assertTrue(self.call('status')['ok'])
        self.assertFalse(events.exists())
        reply = self.dispatch('click', {'pid': os.getpid()}, workDir=str(self.work))['result']
        self.assertEqual((reply['decision'], reply['reason'], reply['dispatched']),
                         ('refused', 'desktop_permissions_required', False))
        listing = self.dispatch('list_windows', {}, workDir=str(self.work))['result']
        self.assertEqual((listing['decision'], listing['reason'], listing['dispatched']),
                         ('refused', 'desktop_permissions_required', False))
        self.assertEqual(events.read_text().splitlines(), ['check', 'check'])
        self.assertFalse(list(self.work.glob('d-*')))
        missing.unlink()
        reply = self.dispatch('kill_app', {}, workDir=str(self.work))['result']
        self.assertNotEqual(reply['reason'], 'desktop_permissions_required')
        self.assertEqual(events.read_text().splitlines(), ['check', 'check', 'check'])
        self.assertEqual((self.root / 'setup-requests').read_text().splitlines(), ['show', 'show'])

    def test_dispatch_refuses_without_starting_a_driver(self):
        pid = finder()
        self.call('fixture-revoke', tool='click', arguments={'pid': pid})
        denied = 'owner_declined' if SIGNED else 'guards_unavailable'
        result = self.dispatch('click', {'pid': pid}, workDir=str(self.work))
        self.assertTrue(result['ok'], result)
        reply = result['result']
        self.assertEqual(reply['decision'], 'refused')
        self.assertEqual(reply['reason'], denied)
        self.assertEqual((reply['class'], reply['bundle_id']), ('pointer', 'com.apple.finder'))
        self.assertFalse(reply['dispatched'])
        self.assertEqual(reply['call_id'], 'call-click')
        self.assertFalse(list(self.work.glob('d-*')))
        self.assertEqual(self.call('fixture-slots')['result']['count'], 0)
        print(f'dispatch_refused={denied} no_slot=1 no_driver=1')

    def test_dispatch_refuses_unlisted_tools_and_stopped_workers(self):
        reply = self.dispatch('kill_app', {'pid': os.getpid()}, workDir=str(self.work))['result']
        self.assertEqual((reply['decision'], reply['reason']), ('refused', 'tool_not_allowed'))
        self.assertFalse(reply['dispatched'])
        self.assertTrue(self.call('stop')['ok'])
        result = self.dispatch('click', {'pid': finder()}, workDir=str(self.work))
        self.assertFalse(result['ok'], result)
        self.assertIn('stopped', result['error'])

    def test_dispatch_starts_the_driver_and_sends_the_call(self):
        pid = finder()
        self.call('fixture-admit', tool='click', arguments={'pid': pid})
        result = self.dispatch('click', {'pid': pid}, workDir=str(self.work))
        self.assertTrue(result['ok'], result)
        reply = result['result']
        self.assertEqual((reply['decision'], reply['class'], reply['bundle_id']),
                         ('allowed', 'pointer', 'com.apple.finder'))
        self.assertIsNone(reply['reason'])
        self.assertTrue(reply['dispatched'])
        self.assertEqual(reply['call_id'], 'call-click')
        record = json.loads((self.lifecycle() / 'driver.json').read_text())
        self.pids.append(record['pid'])
        home = next(self.work.glob('d-*'))
        entry = (home.parent / f'log-{home.name}').read_text().splitlines()[-1]
        self.assertTrue(entry.startswith('call click '), entry)
        self.assertEqual(json.loads(entry[len('call click '):]), {'pid': pid, 'window_id': owned_window(pid), 'delivery_mode': 'background'})
        again = self.dispatch('click', {'pid': pid}, workDir=str(self.work))
        self.assertTrue(again['result']['dispatched'])
        self.assertTrue(alive(record['pid']))
        print('dispatch=allowed started=1 call=click reused_slot=1')

    def test_dispatch_launch_accepts_case_variants_of_the_approved_app(self):
        canonical = 'com.apple.calculator'
        mixed_case = 'com.apple.Calculator'
        self.assertIn('value', self.resolve('launch_app', {'bundle_id': canonical}, action='fixture-admit'))
        refused = self.dispatch('launch_app', {'bundle_id': mixed_case}, apps=['com.apple.finder'],
                                workDir=str(self.work))['result']
        self.assertEqual((refused['reason'], refused['dispatched']), ('app_not_in_todo_scope', False), refused)
        reply = self.dispatch('launch_app', {'bundle_id': mixed_case}, apps=[mixed_case],
                              workDir=str(self.work))['result']
        self.assertEqual((reply['decision'], reply['dispatched'], reply['bundle_id']),
                         ('allowed', True, canonical), reply)
        self.assertIsNone(reply['reason'], reply)
        entry = next(self.work.glob('log-d-*')).read_text().splitlines()[-1]
        self.assertEqual(entry, 'call launch_app ' + json.dumps({'bundle_id': canonical}))
        print(f'launch_approved=1 other_app_refused=1 canonical_bundle_id={canonical}')

    def test_a_held_window_can_be_read_while_its_input_waits_for_the_holder(self):
        pid = finder()
        target = {'pid': pid, 'window_id': owned_window(pid)}
        for tool in ('get_window_state', 'click'):
            self.call('fixture-admit', tool=tool, arguments=target)
        first = self.dispatch('click', target, workDir=str(self.work))['result']
        self.assertTrue(first['dispatched'], first)
        self.pids.append(json.loads((self.lifecycle() / 'driver.json').read_text())['pid'])
        other = self.work / 'other'
        other.mkdir()
        marker = self.root / 'desktop/window-wait.off'
        marker.touch()
        read = self.dispatch('get_window_state', target, worker='worker-b', workDir=str(other))['result']
        self.assertEqual((read['reason'], read['dispatched']), (None, True), read)
        with ThreadPoolExecutor(max_workers=1) as pool:
            attempt = pool.submit(self.dispatch, 'click', target,
                                  worker='worker-b', workDir=str(other))
            busy = attempt.result(timeout=5)['result']
        self.assertEqual((busy['reason'], busy['dispatched']), ('window_busy', False))
        marker.unlink()
        with ThreadPoolExecutor(max_workers=1) as pool:
            waiting = pool.submit(self.dispatch, 'click', target,
                                  worker='worker-b', workDir=str(other))
            time.sleep(0.5)
            self.assertFalse(waiting.done())
            ended = self.call('endTodos', None, ended=['todo-worker-a'], todos=['todo-worker-b'])
            self.assertEqual(ended['result']['ended'], 1, ended)
            reply = waiting.result(timeout=10)['result']
        self.assertTrue(reply['dispatched'], reply)
        self.pids.append(json.loads((self.lifecycle('worker-b') / 'driver.json').read_text())['pid'])
        print('held_window=read input=waited holder_todo_ended=dispatched')

    @single_slot
    def test_second_worker_waits_for_a_held_window_until_the_holder_stops(self):
        pid = finder()
        self.call('fixture-admit', tool='click', arguments={'pid': pid})
        first = self.dispatch('click', {'pid': pid}, workDir=str(self.work))['result']
        self.assertTrue(first['dispatched'], first)
        self.pids.append(json.loads((self.lifecycle() / 'driver.json').read_text())['pid'])
        other = self.work / 'other'
        other.mkdir()
        reply = self.dispatch('click', {'pid': pid, 'fixture_deadline': True}, worker='worker-b',
                              workDir=str(other))['result']
        self.assertEqual((reply['decision'], reply['reason'], reply['dispatched']),
                         ('refused', 'desktop_queued', False))
        self.assertFalse(list(other.glob('d-*')))
        self.assertTrue(self.call('stop')['ok'])
        reply = self.dispatch('click', {'pid': pid}, worker='worker-b', workDir=str(other))['result']
        self.assertTrue(reply['dispatched'], reply)
        self.pids.append(json.loads((self.lifecycle('worker-b') / 'driver.json').read_text())['pid'])
        print('held_desktop=desktop_queued after_stop=dispatched')

    def overlapping(self, first, second):
        timeline = self.root / 'timeline'
        with ThreadPoolExecutor(max_workers=3) as pool:
            held = pool.submit(first, str(timeline))
            wait_until(timeline.exists)
            replies = [held] + [pool.submit(call, str(timeline)) for call in second]
            replies = [reply.result(timeout=25) for reply in replies]
        return timeline.read_text().split(), replies

    @single_slot
    def test_reading_a_window_keeps_it_for_the_same_todos_input(self):
        pid = finder()
        for tool in ('get_window_state', 'click'):
            self.call('fixture-admit', tool=tool, arguments={'pid': pid})
        read = self.dispatch('get_window_state', {'pid': pid}, workDir=str(self.work))['result']
        self.assertTrue(read['dispatched'], read)
        self.pids.append(json.loads((self.lifecycle() / 'driver.json').read_text())['pid'])
        other = self.work / 'other'
        other.mkdir()
        busy = self.dispatch('get_window_state', {'pid': pid, 'fixture_deadline': True},
                             worker='worker-b', workDir=str(other))['result']
        self.assertEqual(busy['reason'], 'desktop_queued')
        act = self.dispatch('click', {'pid': pid}, workDir=str(self.work))['result']
        self.assertTrue(act['dispatched'], act)
        print('read_then_act=same_todo other_worker=desktop_queued')

    @single_slot
    def test_stop_keeps_the_window_until_the_running_input_ends(self):
        pid = finder()
        self.call('fixture-admit', tool='click', arguments={'pid': pid})
        self.assertTrue(self.dispatch('click', {'pid': pid}, workDir=str(self.work))['result']['dispatched'])
        self.pids.append(json.loads((self.lifecycle() / 'driver.json').read_text())['pid'])
        other = self.work / 'other'
        other.mkdir()
        queued = self.dispatch('click', {'pid': pid}, worker='worker-b', workDir=str(other))['result']
        self.assertEqual((queued['reason'], queued['occupied'], queued['dispatched']),
                         ('desktop_queued', 1, False))
        lines, replies = self.overlapping(
            lambda timeline: self.dispatch('click', {'pid': pid, 'fixture_timeline': timeline},
                                           workDir=str(self.work)),
            [lambda timeline: self.call('stop'),
             lambda timeline: self.dispatch('click', {'pid': pid, 'fixture_timeline': timeline},
                                            worker='worker-b', workDir=str(other))])
        self.assertTrue(replies[2]['result']['dispatched'], replies)
        self.pids.append(json.loads((self.lifecycle('worker-b') / 'driver.json').read_text())['pid'])
        self.assertEqual(lines, ['begin', 'end', 'begin', 'end'])
        print('stop_in_flight=no_overlap')

    def test_unconfirmed_shutdown_keeps_the_window_until_stop_confirms(self):
        pid = finder()
        dock = int(subprocess.check_output(['/usr/bin/pgrep', '-x', 'Dock']).split()[0])
        self.call('fixture-admit', tool='click', arguments={'pid': pid})
        self.call('fixture-admit', tool='click', arguments={'pid': dock})
        other = self.work / 'other'
        other.mkdir()
        self.assertTrue(self.dispatch('click', {'pid': dock}, worker='worker-b',
                                      workDir=str(other))['result']['dispatched'])
        self.pids.append(json.loads((self.lifecycle('worker-b') / 'driver.json').read_text())['pid'])
        hold = self.work / 'hold-stop'
        hold.touch()
        self.addCleanup(lambda: hold.unlink(missing_ok=True))
        front = {'fixture_effect': 'refused', 'fixture_away': True}
        failed = self.dispatch('click', {'pid': pid, 'fixture_foreground_delay': True, 'fixture_close_fails': True,
                                         **front}, workDir=str(self.work), todos=['todo-worker-a'])['result']
        self.assertTrue(failed['reason'].startswith('stop_unconfirmed'), failed)
        old = json.loads((self.lifecycle() / 'driver.json').read_text())['pid']
        self.pids.append(old)
        wait_until(lambda: bool(list(self.work.glob('d-*/d.stopping'))))
        self.assertTrue(alive(old))
        again = self.dispatch('click', {'pid': pid}, workDir=str(self.work))['result']
        self.assertEqual((again['reason'], again['dispatched']), ('stop_unconfirmed', False))
        blocked = lambda: (
            self.dispatch('click', {'pid': pid, 'fixture_deadline': True}, worker='worker-b',
                          workDir=str(other), todos=['todo-worker-b'])['result']['reason'],
            self.dispatch('click', {'pid': dock, 'fixture_deadline': True, **front}, worker='worker-b',
                          workDir=str(other))['result']['reason'],
            self.dispatch('click', {'pid': dock, 'fixture_deadline': True, 'fixture_away': True},
                          worker='worker-b', workDir=str(other))['result']['reason'])
        self.assertEqual(blocked(), ('window_busy', 'desktop_busy', 'desktop_busy'))
        modes = [json.loads(line.split(' ', 2)[2]).get('delivery_mode')
                 for log in other.glob('log-*') for line in log.read_text().splitlines()
                 if line.startswith('call click ')]
        self.assertNotIn('foreground', modes, modes)
        with ThreadPoolExecutor(max_workers=1) as pool:
            stopping = pool.submit(self.call, 'stop')
            time.sleep(0.5)
            self.assertFalse(stopping.done())
            self.assertTrue(alive(old))
            during = self.dispatch('click', {'pid': pid, 'fixture_deadline': True}, worker='worker-b',
                                   workDir=str(other))['result']
            self.assertEqual(during['reason'], 'window_busy')
            self.assertFalse(stopping.done())
            hold.unlink()
            self.assertTrue(stopping.result(timeout=15)['ok'])
        self.assertFalse(alive(old))
        for args in ({'pid': pid}, {'pid': dock, **front}):
            reply = self.dispatch('click', args, worker='worker-b', workDir=str(other))['result']
            self.assertTrue(reply['dispatched'], reply)
        print('unconfirmed_stop=live_child_kept window_and_foreground=blocked_until_exit')

    def chrome_events(self):
        path = self.root / 'chrome-events.jsonl'
        return [json.loads(line) for line in path.read_text().splitlines()] if path.exists() else []

    def shutdown_during_chrome_event(self, request):
        with socket.socket(socket.AF_UNIX) as gate, ThreadPoolExecutor(max_workers=1) as pool:
            gate.bind(str(self.root / 'chrome-gate'))
            gate.listen()
            gate.settimeout(10)
            pending = pool.submit(request)
            with gate.accept()[0] as event, socket.socket(socket.AF_UNIX) as idle:
                # An idle request loses its socket when shutdown cancels the request set.
                idle.settimeout(5)
                idle.connect(str(self.root / 'desktop/control.sock'))
                self.assertTrue(self.call('build')['ok'])
                self.process.send_signal(signal.SIGINT)
                self.assertEqual(idle.recv(1), b'')
                event.sendall(b'1')
            self.assertEqual(self.process.wait(timeout=15), 0)
            pending.exception(timeout=5)

    def test_shutdown_records_an_in_flight_open(self):
        pid = finder()
        self.call('fixture-admit', tool='open_tab', arguments={'pid': pid})
        (self.root / 'windows.json').write_text(json.dumps({'new': [owned_window(pid)]}))
        self.shutdown_during_chrome_event(lambda: self.dispatch('open_tab', {}, workDir=str(self.work)))
        record, = json.loads((self.lifecycle() / 'opened.json').read_text())
        self.assertEqual(record['token'], self.chrome_events()[0][3])
        self.assertEqual(record['tab'], '123')

    def test_shutdown_finishes_only_the_in_flight_close(self):
        pid = finder()
        records = self.lifecycle() / 'opened.json'
        records.parent.mkdir(mode=0o700, parents=True)
        records.parent.parent.chmod(0o700)
        opened = [dict(todo='ended', pid=pid, token=f'hn-{n}', tab=n) for n in (1, 2)]
        records.write_text(json.dumps(opened))
        (self.root / 'windows.json').write_text(json.dumps({r['token']: [owned_window(pid)] for r in opened}))
        self.shutdown_during_chrome_event(lambda: self.call('closeEnded', worker=None, todos=[]))
        self.assertEqual(self.chrome_events(), [[self.process.pid, pid, 'clos', 'hn-1', '1']])
        self.assertEqual([r['token'] for r in json.loads(records.read_text())], ['hn-2'])

    def test_open_tab_reports_apple_event_failure(self):
        pid = finder()
        window = owned_window(pid)
        self.call('fixture-admit', tool='open_tab', arguments={'pid': pid})
        for event, stage, status, code in [
            ('crel', 'create_window', -1712, 'open_tab_timeout'),
            ('getd', 'read_tab_id', -1719, 'open_tab_failed'),
            ('crel', 'create_window', -1743, 'automation_not_allowed'),
        ]:
            with self.subTest(stage=stage, status=status):
                (self.root / 'windows.json').write_text(json.dumps({'new': [window]}))
                (self.root / 'chrome-errors.json').write_text(json.dumps({event: status}))
                reply = self.dispatch('open_tab', {}, workDir=str(self.work))['result']
                self.assertTrue(reply['dispatched'], reply)
                self.assertEqual(reply['reason'], code, reply)
                details = reply['structuredContent']
                self.assertEqual((details['code'], details['stage'], details['os_status']), (code, stage, status))
                self.assertIsInstance(details['elapsed_ms'], int)
                self.assertGreaterEqual(details['elapsed_ms'], 0)
                self.assertIn(f'{stage} after {details["elapsed_ms"]} ms (OSStatus {status})',
                              reply['content'][0]['text'])
        self.assertFalse((self.lifecycle() / 'opened.json').exists())
        self.assertEqual([row[2] for row in self.chrome_events()], ['crel', 'crel', 'getd', 'crel'])
        print('chrome_errors=3 timeouts=1 denials=1 tab_records=0')

    def test_open_tab_leases_the_created_window_until_todo_end(self):
        pid = finder()
        window = owned_window(pid)
        self.call('fixture-admit', tool='open_tab', arguments={'pid': pid})
        (self.root / 'windows.json').write_text(json.dumps({'new': [window]}))
        script = self.bin / 'osascript'
        script.write_text('#!/bin/sh\ntouch "$(dirname "$0")/../unexpected-child"\nexit 1\n')
        script.chmod(0o700)
        refused = self.dispatch('open_tab', {'url': 'file:///etc/hosts'}, workDir=str(self.work))['result']
        self.assertEqual((refused['reason'], refused['dispatched']), ('invalid_url', False), refused)
        self.assertEqual(self.chrome_events(), [])
        page = 'https://example.com/?q=parking'
        reply = self.dispatch('open_tab', {'url': page}, workDir=str(self.work))['result']
        self.assertIsNone(reply['reason'], reply)
        self.assertEqual(reply['structuredContent']['window_id'], window)
        records = self.lifecycle() / 'opened.json'
        record, = json.loads(records.read_text())
        self.assertGreater(record['createdAt'], 0)
        self.assertEqual(record['instance']['pid'], pid)
        self.assertEqual(record['tab'], '123')
        self.assertEqual(json.loads((self.root / 'windows.json').read_text()), {record['token']: [window]})
        sweep = lambda: self.call('closeEnded', worker=None, todos=[])['result']['closed']
        self.assertFalse(self.call('closeEnded', worker=None)['ok'])
        self.assertEqual(sweep(), 0)
        self.assertTrue(records.exists())
        self.assertEqual(sweep(), 1)
        self.assertFalse(records.exists())
        self.assertFalse((self.root / 'unexpected-child').exists())
        self.assertEqual(self.chrome_events(), [
            [self.process.pid, pid, 'crel', record['token']],
            [self.process.pid, pid, 'getd', 'ID  '],
            [self.process.pid, pid, 'setd', 'URL ', page],
            [self.process.pid, pid, 'clos', record['token'], '123'],
        ])
        print('created=1 recent_dispatch=kept ended_closed=1')

    def test_cleanup_defers_during_background_input(self):
        records = self.lifecycle('worker-0') / 'opened.json'
        records.parent.mkdir(mode=0o700, parents=True)
        records.parent.parent.chmod(0o700)
        (self.root / 'windows.json').write_text(json.dumps({'hn-done': [owned_window(finder())]}))
        records.write_text(json.dumps([{'todo': 'ended', 'pid': finder(), 'token': 'hn-done', 'tab': 2}]))
        pid = finder()
        self.call('fixture-admit', tool='click', arguments={'pid': pid})
        sweep = lambda: self.call('closeEnded', worker=None, todos=['todo-worker-a'])
        lines, replies = self.overlapping(
            lambda timeline: self.dispatch('click', {'pid': pid, 'fixture_timeline': timeline},
                                           workDir=str(self.work)), [lambda _: sweep()])
        self.pids.append(json.loads((self.lifecycle() / 'driver.json').read_text())['pid'])
        self.assertEqual(lines, ['begin', 'end'])
        self.assertTrue(replies[0]['result']['dispatched'])
        self.assertEqual(replies[1]['result']['closed'], 0)
        self.assertEqual(sweep()['result']['closed'], 0)
        self.assertEqual(self.chrome_events(), [])
        self.assertTrue(self.call('stop')['ok'])
        self.assertEqual(sweep()['result']['closed'], 1)
        print('busy=deferred leased=deferred after_stop=1')

    def test_sweep_skips_suppressed_locked_launch(self):
        started, _ = self.turn_guardian()
        records = self.lifecycle() / 'opened.json'
        records.parent.mkdir(mode=0o700, parents=True)
        records.parent.parent.chmod(0o700)
        pid = finder()
        opened = [dict(todo='ended', pid=pid, token='hn-old', tab=3)]
        records.write_text(json.dumps(opened))
        (self.root / 'windows.json').write_text(json.dumps({'hn-old': [owned_window(pid)]}))
        self.assertEqual(self.call('closeEnded', worker=None, todos=[])['result']['closed'], 0)
        self.assertFalse(started.exists())
        self.assertEqual(self.chrome_events(), [])
        self.assertEqual(json.loads(records.read_text()), opened)

    test_sweep_skips_suppressed_locked_launch.desktop_env = {'FIXTURE_LOCKED_LAUNCH': '1'}

    def test_sweep_verifies_closure_without_extending_cover(self):
        started, exited = self.turn_guardian()
        pid = finder()
        records = self.lifecycle('worker-0') / 'opened.json'
        records.parent.mkdir(mode=0o700, parents=True)
        records.parent.parent.chmod(0o700)
        opened = [dict(todo='ended', pid=pid, token=f'hn-{key}', tab=tab, createdAt=age)
                  for key, tab, age in [('recent', 88, 2**50), ('old', 3, 1),
                                        ('gone', 4, 2), ('unknown', 5, 3), ('absent', 99, 4), ('moved', 77, 5)]]
        records.write_text(json.dumps(opened))
        listing = self.root / 'windows.json'
        listing.write_text(json.dumps({r['token']: [owned_window(pid)] for r in opened[:2] + opened[4:]}))
        sweep = lambda: self.call('closeEnded', worker=None, todos=['todo-worker-a'])['result']
        report = sweep()
        self.assertEqual(report['closed'], 1)
        chrome = report['browsers']['chrome']
        self.assertEqual(chrome['skipped'], chrome['seen'])
        self.assertFalse(started.exists())
        self.assertEqual([event[-1] for event in self.chrome_events()], ['3', '88'])
        self.assertEqual([r['tab'] for r in json.loads(records.read_text())], [88, 5, 77])
        listing.unlink()
        self.dispatch('list_windows', {'fixture_screen_locked': True}, workDir=str(self.work))
        self.assertTrue(started.exists())
        self.pids.append(json.loads((self.lifecycle() / 'driver.json').read_text())['pid'])
        listing.write_text(json.dumps({'hn-unknown': [owned_window(pid)]}))
        self.assertEqual(sweep()['closed'], 1)
        self.assertEqual([r['tab'] for r in json.loads(records.read_text())], [88, 77])
        self.assertFalse(exited.exists())
        print('uncovered=1 covered=1 unverified=retained missing=retired')

    def test_close_ended_closes_only_recorded_tabs_of_ended_todos(self):
        sweep = lambda: self.call('closeEnded', worker=None, todos=['todo-live'])
        report = sweep()['result']
        self.assertEqual(set(report), {'seen', 'closed', 'browsers'})
        self.assertEqual(report['closed'], 0)
        self.assertEqual(set(report['browsers']), {'chrome', 'safari', 'firefox'})
        for counts in report['browsers'].values():
            self.assertEqual(set(counts), {'running', 'seen', 'skipped'})
            self.assertEqual(counts['seen'], counts['skipped'])
            self.assertTrue(all(type(value) is int for value in counts.values()))
        self.assertEqual(self.chrome_events(), [])
        quit_chrome = subprocess.Popen(['/usr/bin/true'])
        quit_chrome.wait()
        chrome = finder()
        opened = [{'todo': todo, 'pid': pid, 'token': token, 'tab': tab} for todo, pid, token, tab in [
            ('todo-live', chrome, 'hn-live', 1), ('todo-done', chrome, 'hn-done', 2),
            ('todo-again', chrome, 'hn-again', '3'), ('todo-denied', chrome, 'hn-denied', 4),
            ('todo-moved', chrome, 'hn-failed', 5), ('todo-quit', quit_chrome.pid, 'hn-failed', 6)]]
        self.lifecycle().parent.mkdir(mode=0o700, exist_ok=True)
        self.lifecycle().mkdir(mode=0o700)
        ids = {r['token']: [owned_window(chrome)] for r in opened}
        ids['hn-ambiguous'] = [owned_window(chrome)] * 2
        (self.root / 'windows.json').write_text(json.dumps(ids))
        opened.append(dict(todo='ended', pid=chrome, token='hn-ambiguous', tab=7))
        (self.lifecycle() / 'opened.json').write_text(json.dumps(opened))
        broken = self.lifecycle('worker-0') / 'opened.json'
        broken.parent.mkdir(mode=0o700)
        broken.write_text('[{"todo": "todo-done", "unknown": 1}]')
        refused = self.dispatch('click', {'pid': finder()}, apps=[], todo='todo-again', todos=['todo-again'])
        self.assertEqual(refused['result']['dispatched'], False, refused)
        self.assertEqual(sweep()['result']['closed'], 1)
        self.assertEqual(self.chrome_events(), [
            [self.process.pid, chrome, 'clos', 'hn-done', '2'],
            [self.process.pid, chrome, 'clos', 'hn-denied', '4'],
            [self.process.pid, chrome, 'clos', 'hn-failed', '5'],
        ])
        kept = lambda: [record['todo'] for record in json.loads((self.lifecycle() / 'opened.json').read_text())]
        self.assertEqual(kept(), ['todo-live', 'todo-again', 'todo-denied', 'todo-moved', 'ended'])
        self.assertEqual(sweep()['result']['closed'], 1)
        self.assertEqual(self.chrome_events()[3], [self.process.pid, chrome, 'clos', 'hn-again', '3'])
        self.assertEqual(kept(), ['todo-live', 'todo-denied', 'todo-moved', 'ended'])
        self.assertEqual(broken.read_text(), '[{"todo": "todo-done", "unknown": 1}]')
        print('closeEnded=ended_todos_only broken_record=skipped redispatched=next_sweep denied=kept chrome_quit=dropped')

    @single_slot
    def test_workers_take_the_desktop_in_turn_until_the_holders_todo_ends(self):
        dock = int(subprocess.check_output(['/usr/bin/pgrep', '-x', 'Dock']).split()[0])
        self.call('fixture-admit', tool='click', arguments={'pid': finder()})
        self.call('fixture-admit', tool='click', arguments={'pid': dock})
        self.assertTrue(self.dispatch('click', {'pid': finder()}, workDir=str(self.work))['result']['dispatched'])
        self.pids.append(json.loads((self.lifecycle() / 'driver.json').read_text())['pid'])
        todos = ['todo-worker-a', 'todo-worker-b', 'todo-worker-c']
        places = {}
        for worker in ('worker-b', 'worker-c'):
            places[worker] = self.work / worker
            places[worker].mkdir()
        turn = lambda worker, live, **extra: self.dispatch(
            'click', {'pid': dock, **extra}, worker=worker, workDir=str(places[worker]), todos=live)['result']
        for worker in ('worker-b', 'worker-c'):
            reply = turn(worker, todos)
            self.assertEqual(reply['occupied'], 1)
            self.assertEqual((reply['reason'], reply['dispatched']), ('desktop_queued', False), reply)
        retry = turn('worker-c', todos[1:], fixture_deadline=True)
        self.assertEqual((retry['reason'], retry['occupied']), ('desktop_queued', 1))
        self.assertTrue(turn('worker-b', todos[1:])['dispatched'])
        self.pids.append(json.loads((self.lifecycle('worker-b') / 'driver.json').read_text())['pid'])
        self.assertTrue(turn('worker-c', todos[2:])['dispatched'])
        self.pids.append(json.loads((self.lifecycle('worker-c') / 'driver.json').read_text())['pid'])
        print('queue=fifo holder_todo_done=next_worker')

    def queued_behind_worker_a(self):
        dock = int(subprocess.check_output(['/usr/bin/pgrep', '-x', 'Dock']).split()[0])
        self.call('fixture-admit', tool='click', arguments={'pid': dock})
        todos = ['todo-worker-a', 'todo-worker-b', 'todo-worker-c']
        places = {'worker-a': self.work}
        for worker in ('worker-b', 'worker-c'):
            places[worker] = self.work / worker
            places[worker].mkdir()
        turn = lambda worker, live, **params: self.dispatch(
            'list_windows', {}, worker=worker, workDir=str(places[worker]), todos=live, **params)['result']
        self.assertTrue(turn('worker-a', todos)['dispatched'])
        self.pids.append(json.loads((self.lifecycle() / 'driver.json').read_text())['pid'])
        self.assertEqual(turn('worker-b', todos)['reason'], 'desktop_queued')
        return todos, places, turn

    @single_slot
    def test_an_ended_todo_stops_its_waiting_call_until_listed_live(self):
        todos, _, turn = self.queued_behind_worker_a()
        with ThreadPoolExecutor(max_workers=1) as pool:
            waiting = pool.submit(turn, 'worker-b', todos, callId='waiting')
            time.sleep(0.5)
            ended = self.call('endTodos', None, ended=['todo-worker-b'], todos=['todo-worker-a'])
            self.assertEqual(ended['result']['ended'], 1, ended)
            self.assertEqual(waiting.result(timeout=5)['reason'], 'turn_stopped')
        self.assertEqual(turn('worker-b', todos, callId='late')['reason'], 'turn_stopped')
        self.assertEqual(self.call('endTodos', None, ended=[], todos=todos)['result']['ended'], 0)
        self.assertEqual(turn('worker-b', todos, callId='again')['reason'], 'desktop_queued')
        print('ended_todo=waiting_and_late_calls_stopped live_again=queued')

    def test_a_restarted_host_still_refuses_an_ended_todo(self):
        ended = self.call('endTodos', None, ended=['todo-worker-a'], todos=['todo-worker-b'])
        self.assertTrue(ended['ok'], ended)
        self.crash_and_restart()
        self.assert_turn_stopped(self.dispatch_call('after-restart'))
        self.assertTrue(self.call('endTodos', None, ended=[], todos=['todo-worker-a'])['ok'])
        self.assertTrue(self.dispatch_call('live-again')['dispatched'])
        print('restarted_host=ended_todo_refused live_again=dispatched')

    @single_slot
    def test_a_closed_daemon_connection_stops_its_waiting_call(self):
        todos, places, turn = self.queued_behind_worker_a()
        request = dict(action='dispatch', worker='worker-b', tool='list_windows', arguments={},
                       apps=['com.apple.finder', 'com.apple.dock'], todo='todo-worker-b', todos=todos,
                       callId='closed', workDir=str(places['worker-b']))
        with socket.socket(socket.AF_UNIX) as client:
            client.connect(str(self.root / 'desktop/control.sock'))
            client.sendall((json.dumps(request) + '\n').encode())
            time.sleep(0.5)
        time.sleep(0.5)
        reply = turn('worker-c', todos[1:])
        self.assertTrue(reply['dispatched'], reply)
        self.pids.append(json.loads((self.lifecycle('worker-c') / 'driver.json').read_text())['pid'])
        print('closed_connection=waiting_call_left_the_queue')

    @single_slot
    def test_cancellation_leaves_but_unconfirmed_stop_keeps_the_slot(self):
        dock = int(subprocess.check_output(['/usr/bin/pgrep', '-x', 'Dock']).split()[0])
        self.call('fixture-admit', tool='click', arguments={'pid': dock})
        todos = ['todo-worker-a', 'todo-worker-b', 'todo-worker-c']
        places = {}
        for worker in ('worker-b', 'worker-c'):
            places[worker] = self.work / worker
            places[worker].mkdir()
        turn = lambda worker, live, **params: self.dispatch(
            'list_windows', {}, worker=worker, workDir=str(places.get(worker, self.work)), todos=live,
            **params)['result']
        self.assertTrue(turn('worker-a', todos)['dispatched'])
        self.pids.append(json.loads((self.lifecycle() / 'driver.json').read_text())['pid'])
        self.assertEqual(turn('worker-b', todos)['reason'], 'desktop_queued')
        with ThreadPoolExecutor(max_workers=1) as pool:
            waiting = pool.submit(turn, 'worker-b', todos, callId='waiting')
            time.sleep(0.5)
            self.assertEqual(self.call('cancelTurn', 'worker-b', callIds=['waiting']),
                             {'ok': True, 'result': {'state': 'stopped'}})
            self.assertEqual(waiting.result(timeout=5)['reason'], 'turn_stopped')
        reply = turn('worker-c', todos[1:])
        self.assertTrue(reply['dispatched'], reply)
        self.pids.append(json.loads((self.lifecycle('worker-c') / 'driver.json').read_text())['pid'])
        record = self.lifecycle('worker-c') / 'driver.json'
        saved = json.loads(record.read_text())
        saved['startedAt']['microseconds'] += 1
        record.write_text(json.dumps(saved))
        self.assertFalse(self.call('stop', 'worker-c')['ok'])
        reply = turn('worker-a', todos[:2])
        self.assertEqual((reply['reason'], reply['occupied']), ('desktop_queued', 1))
        saved['startedAt']['microseconds'] -= 1
        record.write_text(json.dumps(saved))
        self.assertTrue(self.call('stop', 'worker-c')['ok'])
        self.assertTrue(turn('worker-a', todos[:2])['dispatched'])
        print('cancelled_waiter=left_line unconfirmed_stop=pinned')

    @single_slot
    def test_a_worker_stopped_while_it_waits_does_not_rejoin_the_line(self):
        todos = ['todo-worker-a', 'todo-worker-b', 'todo-worker-c']
        places = {'worker-a': self.work}
        for worker in ('worker-b', 'worker-c'):
            places[worker] = self.work / worker
            places[worker].mkdir()
        turn = lambda worker, live: self.dispatch(
            'list_windows', {}, worker=worker, workDir=str(places[worker]), todos=live)
        self.assertTrue(turn('worker-a', todos)['result']['dispatched'])
        self.pids.append(json.loads((self.lifecycle() / 'driver.json').read_text())['pid'])
        self.assertEqual(turn('worker-b', todos)['result']['reason'], 'desktop_queued')
        with ThreadPoolExecutor(max_workers=1) as pool:
            waiting = pool.submit(turn, 'worker-b', todos)
            time.sleep(0.5)
            self.assertTrue(self.call('stop', 'worker-b')['ok'])
            self.assertFalse(waiting.result(timeout=5)['ok'])
        reply = turn('worker-c', todos[1:])['result']
        self.assertTrue(reply['dispatched'], reply)
        self.pids.append(json.loads((self.lifecycle('worker-c') / 'driver.json').read_text())['pid'])
        print('stopped_waiter=left_line next_worker=dispatched')

    def test_four_workers_share_one_guardian_and_the_fifth_waits(self):
        started, exited = self.turn_guardian()
        workers = ['worker-' + name for name in 'abcdef']
        todos = ['todo-' + worker for worker in workers]
        for worker in workers:
            (self.work / worker).mkdir()

        def listing(worker, **args):
            return self.dispatch('list_windows', args, worker=worker, todos=todos,
                                 workDir=str(self.work / worker))['result']

        listing(workers[0], fixture_screen_locked=True)
        wait_until(started.exists)
        for worker in workers[:4]:
            reply = listing(worker)
            self.assertTrue(reply['dispatched'], reply)
            self.pids.append(json.loads((self.lifecycle(worker) / 'driver.json').read_text())['pid'])
        for worker in reversed(workers[:4]):
            self.assertTrue(listing(worker)['dispatched'])
        for worker in workers[4:]:
            reply = listing(worker)
            self.assertEqual((reply['reason'], reply['occupied'], reply['dispatched']),
                             ('desktop_queued', 4, False))
        todos.pop(1)
        reply = listing(workers[5], fixture_deadline=True)
        self.assertEqual((reply['reason'], reply['occupied']), ('desktop_queued', 4))
        self.assertTrue(listing(workers[4])['dispatched'])
        self.pids.append(json.loads((self.lifecycle(workers[4]) / 'driver.json').read_text())['pid'])
        self.assertFalse(exited.exists())
        print('covered_workers=4 queued=2 fifth_admitted=1 guardian_exits=0')

    def test_shared_guardian_handoff(self):
        linger = self.root / 'linger'
        linger.touch()
        self.addCleanup(lambda: linger.unlink(missing_ok=True))
        started, exited = self.turn_guardian(wait_for_unlock=True, linger=linger)
        guardian = self.binary.parents[1] / 'Helpers/HyperNeo Locked Use.app/Contents/MacOS/hyperneo-locked-use'
        releasing, events = self.root / 'releasing', self.root / 'events'
        guardian.write_text(guardian.read_text().replace(
            'echo unlocked', f'echo unlock >> "{events}"; echo unlocked').replace(
            'while read line; do :; done',
            f'for i in 1 2 3 4 5; do read line || exit 1; echo "$line" >> "{events}"; done; '
            f'echo owner_input; echo ending; while read line; do :; done; touch "{releasing}"'))
        other = self.work / 'other'
        other.mkdir()
        def listing(**args):
            return self.dispatch('list_windows', args, worker='worker-b', workDir=str(other))['result']

        with ThreadPoolExecutor(max_workers=1) as pool:
            first = pool.submit(self.dispatch_call, 'start', fixture_screen_locked=True)
            wait_until(started.exists)
            self.assertTrue(listing()['dispatched'])
            self.assertEqual(first.result(timeout=5)['reason'], 'screen_locked')
        lines, replies = self.overlapping(
            lambda path: self.dispatch_call('a', fixture_timeline=path),
            [lambda path: listing(fixture_timeline=path)])
        self.assertTrue(all(reply['dispatched'] for reply in replies), replies)
        self.assertEqual(lines, ['begin', 'end', 'begin', 'end'])
        for worker in ('worker-a', 'worker-b'):
            self.pids.append(json.loads((self.lifecycle(worker) / 'driver.json').read_text())['pid'])
        solo = self.dispatch('list_windows', {}, worker='worker-b', workDir=str(other),
                             todos=['todo-worker-b'])['result']
        self.assertTrue(solo['dispatched'], solo)
        self.assertEqual(events.read_text().split(), ['unlock'] + ['alive'] * 4)
        stale = self.dispatch('list_windows', {}, workDir=str(self.work), todos=['todo-worker-b'])['result']
        self.assert_turn_stopped(stale)
        rejoined = self.dispatch('list_windows', {}, workDir=str(self.work), todo='next',
                                 todos=['next', 'todo-worker-b'])['result']
        self.assertTrue(rejoined['dispatched'], rejoined)
        wait_until(releasing.exists)
        refused = self.dispatch('list_windows', {}, worker='worker-b', workDir=str(other),
                                todos=['next', 'todo-worker-b'])['result']
        self.assertEqual((refused['reason'], refused['dispatched']), ('screen_locked', False))
        self.assertFalse(exited.exists())
        linger.unlink()
        wait_until(exited.exists)
        self.cancel_turn()
        self.assertEqual(events.read_text().split(), ['unlock'] + ['alive'] * 5)
        print('one unlock, five serialized listings, independent departure, human input halted handoff')

    def test_a_finished_workers_locked_use_passes_to_the_next_worker(self):
        _, exited = self.turn_guardian()
        other = self.work / 'other'
        other.mkdir()
        self.dispatch('list_windows', {'fixture_screen_locked': True}, workDir=str(self.work))
        self.assertTrue(self.dispatch('list_windows', {}, workDir=str(self.work))['result']['dispatched'])
        self.pids.append(json.loads((self.lifecycle() / 'driver.json').read_text())['pid'])
        exited.unlink(missing_ok=True)
        self.dispatch('list_windows', {'fixture_screen_locked': True}, worker='worker-b', workDir=str(other),
                      todos=['todo-worker-b'])
        self.assertTrue(exited.exists(), 'the finished worker kept Locked Use')
        reply = self.dispatch('list_windows', {}, worker='worker-b', workDir=str(other),
                              todos=['todo-worker-b'])['result']
        self.assertTrue(reply['dispatched'], reply)
        self.pids.append(json.loads((self.lifecycle('worker-b') / 'driver.json').read_text())['pid'])
        print('finished_worker=released locked_mac=next_worker')

    def test_the_next_worker_hears_busy_while_another_worker_holds_locked_use(self):
        linger = self.root / 'linger'
        linger.touch()
        self.addCleanup(lambda: linger.unlink(missing_ok=True))
        _, exited = self.turn_guardian(linger=linger)
        other = self.work / 'other'
        other.mkdir()
        self.dispatch('list_windows', {'fixture_screen_locked': True}, workDir=str(self.work))
        self.assertTrue(self.dispatch('list_windows', {}, workDir=str(self.work))['result']['dispatched'])
        self.pids.append(json.loads((self.lifecycle() / 'driver.json').read_text())['pid'])
        busy = self.dispatch('list_windows', {'fixture_screen_locked': True}, worker='worker-b',
                             workDir=str(other), todos=['todo-worker-b'])['result']
        self.assertEqual((busy['decision'], busy['reason'], busy['dispatched']),
                         ('refused', 'desktop_busy', False), busy)
        exited.unlink(missing_ok=True)
        linger.unlink()
        wait_until(exited.exists)
        self.dispatch('list_windows', {'fixture_screen_locked': True}, worker='worker-b', workDir=str(other),
                      todos=['todo-worker-b'])
        reply = self.dispatch('list_windows', {}, worker='worker-b', workDir=str(other),
                              todos=['todo-worker-b'])['result']
        self.assertTrue(reply['dispatched'], reply)
        self.pids.append(json.loads((self.lifecycle('worker-b') / 'driver.json').read_text())['pid'])
        print(f"held_locked_use={busy['reason']} after_release=dispatched")

    @single_slot
    def test_a_held_worker_stops_keeping_a_locked_mac_once_its_driver_exits(self):
        started, _ = self.turn_guardian()
        pid = finder()
        self.call('fixture-admit', tool='click', arguments={'pid': pid})
        hold = self.work / 'hold-stop'
        hold.touch()
        self.addCleanup(lambda: hold.unlink(missing_ok=True))
        failed = self.dispatch('click', {'pid': pid, 'fixture_delay': True, 'fixture_close_fails': True},
                               workDir=str(self.work))['result']
        self.assertTrue(failed['reason'].startswith('stop_unconfirmed'), failed)
        old = json.loads((self.lifecycle() / 'driver.json').read_text())['pid']
        self.pids.append(old)
        wait_until(lambda: bool(list(self.work.glob('d-*/d.stopping'))))
        hold.unlink()
        other = self.work / 'other'
        other.mkdir()
        self.dispatch('list_windows', {'fixture_screen_locked': True}, worker='worker-b', workDir=str(other))
        self.assertTrue(started.exists(), 'Locked Use did not start for the next worker')
        reply = self.dispatch('list_windows', {}, worker='worker-b', workDir=str(other))['result']
        self.assertTrue(reply['dispatched'], reply)
        self.pids.append(json.loads((self.lifecycle('worker-b') / 'driver.json').read_text())['pid'])
        print('held_worker=retired locked_mac=next_worker')

    def test_failed_start_cleanup_in_dispatch_keeps_the_window(self):
        pid = finder()
        self.call('fixture-admit', tool='click', arguments={'pid': pid})
        directory = self.lifecycle()
        directory.mkdir(parents=True, mode=0o700)
        directory.parent.chmod(0o700)
        (directory / 'driver.json').mkdir()
        hold = self.work / 'hold-stop'
        hold.touch()
        self.addCleanup(lambda: hold.unlink(missing_ok=True))
        self.assertTrue(self.call('fixture-fail-start-cleanup')['ok'])
        failed = self.dispatch('click', {'pid': pid}, workDir=str(self.work))
        self.assertFalse(failed['ok'], failed)
        self.assertIn('stop_unconfirmed', failed['error'])
        old = int(next(self.work.glob('d-*/d.pid')).read_text())
        self.pids.append(old)
        other = self.work / 'other'
        other.mkdir()
        busy = self.dispatch('click', {'pid': pid, 'fixture_deadline': True}, worker='worker-b',
                             workDir=str(other), todos=['todo-worker-b'])['result']
        self.assertEqual(busy['reason'], 'window_busy')
        self.assert_stop_waits_for(old, hold)
        reply = self.dispatch('click', {'pid': pid}, worker='worker-b', workDir=str(other))['result']
        self.assertTrue(reply['dispatched'], reply)
        self.pids.append(json.loads((self.lifecycle('worker-b') / 'driver.json').read_text())['pid'])
        print('dispatch_start_cleanup_failed=1 window_kept=1 released_after_stop=1')

    def test_failed_stop_keeps_the_live_driver_until_a_later_stop_confirms(self):
        pid = finder()
        self.call('fixture-admit', tool='click', arguments={'pid': pid})
        self.assertTrue(self.dispatch('click', {'pid': pid}, workDir=str(self.work))['result']['dispatched'])
        old = json.loads((self.lifecycle() / 'driver.json').read_text())['pid']
        self.pids.append(old)
        hold = self.work / 'hold-stop'
        hold.touch()
        self.addCleanup(lambda: hold.unlink(missing_ok=True))
        self.call('fixture-fail-retire')
        failed = self.call('stop')
        self.assertFalse(failed['ok'], failed)
        self.assertIn('stop_unconfirmed', failed['error'])
        wait_until(lambda: bool(list(self.work.glob('d-*/d.stopping'))))
        self.assertTrue(alive(old))
        other = self.work / 'other'
        other.mkdir()
        busy = self.dispatch('click', {'pid': pid, 'fixture_deadline': True}, worker='worker-b',
                             workDir=str(other), todos=['todo-worker-b'])['result']
        self.assertEqual(busy['reason'], 'window_busy')
        with ThreadPoolExecutor(max_workers=1) as pool:
            stopping = pool.submit(self.call, 'stop')
            time.sleep(0.5)
            self.assertFalse(stopping.done())
            self.assertTrue(alive(old))
            during = self.dispatch('click', {'pid': pid, 'fixture_deadline': True}, worker='worker-b',
                                   workDir=str(other))['result']
            self.assertEqual(during['reason'], 'window_busy')
            self.assertFalse(stopping.done())
            hold.unlink()
            self.assertTrue(stopping.result(timeout=15)['ok'])
        self.assertFalse(alive(old))
        reply = self.dispatch('click', {'pid': pid}, worker='worker-b', workDir=str(other))['result']
        self.assertTrue(reply['dispatched'], reply)
        self.pids.append(json.loads((self.lifecycle('worker-b') / 'driver.json').read_text())['pid'])
        print('failed_stop=live_child_kept window=blocked_until_exit')

    def test_foreground_calls_on_different_apps_take_turns(self):
        pid = finder()
        dock = int(subprocess.check_output(['/usr/bin/pgrep', '-x', 'Dock']).split()[0])
        self.call('fixture-admit', tool='click', arguments={'pid': pid})
        self.call('fixture-admit', tool='click', arguments={'pid': dock})
        other = self.work / 'other'
        other.mkdir()
        self.assertTrue(self.dispatch('click', {'pid': dock}, worker='worker-b',
                                      workDir=str(other), todos=['todo-worker-b'])['result']['dispatched'])
        self.assertTrue(self.dispatch('click', {'pid': pid}, workDir=str(self.work),
                                      todos=['todo-worker-a'])['result']['dispatched'])
        for worker in ('worker-a', 'worker-b'):
            self.pids.append(json.loads((self.lifecycle(worker) / 'driver.json').read_text())['pid'])
        front = {'fixture_effect': 'refused', 'fixture_away': True}
        lines, replies = self.overlapping(
            lambda timeline: self.dispatch('click', {'pid': pid, 'fixture_timeline': timeline, **front},
                                           workDir=str(self.work)),
            [lambda timeline: self.dispatch('click', {'pid': dock, 'fixture_timeline': timeline, **front},
                                            worker='worker-b', workDir=str(other), todos=['todo-worker-b'])])
        self.assertTrue(all(reply['result']['dispatched'] for reply in replies), replies)
        self.assertEqual(lines, ['begin', 'end', 'begin', 'end'])
        print('foreground=serialized')

    def test_an_approved_input_retries_in_the_foreground(self):
        pid = finder()
        window = owned_window(pid)
        target = {'pid': pid, 'window_id': window}
        self.call('fixture-admit', tool='click', arguments=target)
        read = self.dispatch('get_window_state', dict(target, fixture_frame=True), workDir=str(self.work))['result']
        self.pids.append(json.loads((self.lifecycle() / 'driver.json').read_text())['pid'])
        home = next(self.work.glob('d-*'))
        (home.parent / 'ui-stable').touch()
        reply = self.dispatch('click', dict(target, element_token='s00000001:2', fixture_effect='refused',
                                            fixture_away=True, repeatable=True,
                                            ui_tree_revision=read['structuredContent']['ui_tree_revision']),
                              workDir=str(self.work), approvedCard='card-retry')['result']
        calls = [json.loads(line[len('call click '):])
                 for line in (home.parent / f'log-{home.name}').read_text().splitlines()
                 if line.startswith('call click ')]
        self.assertEqual([call['delivery_mode'] for call in calls], ['background', 'foreground'], reply)
        self.assertEqual(reply['structuredContent']['delivery'], {'mode': 'foreground'})
        print('approved_input=foreground_retry')

    def test_an_approved_input_is_not_retried_after_the_window_changed(self):
        pid = finder()
        window = owned_window(pid)
        target = {'pid': pid, 'window_id': window}
        self.call('fixture-admit', tool='click', arguments=target)
        read = self.dispatch('get_window_state', dict(target, fixture_frame=True), workDir=str(self.work))['result']
        self.pids.append(json.loads((self.lifecycle() / 'driver.json').read_text())['pid'])
        (next(self.work.glob('d-*')).parent / 'ui-stable').touch()
        arguments = dict(target, element_token='s00000001:2', fixture_effect='refused', fixture_away=True, repeatable=True,
                         fixture_ui_moves=True, ui_tree_revision=read['structuredContent']['ui_tree_revision'])
        reply = self.dispatch('click', arguments, workDir=str(self.work), approvedCard='card-moved')['result']
        home = next(self.work.glob('d-*'))
        calls = [json.loads(line[len('call click '):])
                 for line in (home.parent / f'log-{home.name}').read_text().splitlines()
                 if line.startswith('call click ')]
        self.assertEqual([call['delivery_mode'] for call in calls], ['background'], reply)
        print('approved_input=stale_window_not_retried')

    def test_approved_click_uses_the_checked_revision_only_for_an_unchanged_page(self):
        pid = finder()
        window = dict(pid=pid, window_id=owned_window(pid))
        self.call('fixture-admit', tool='click', arguments=window)
        self.call('fixture-admit', tool='get_window_state', arguments=window)
        self.start()
        session = 'hyperneo-approval-fixture'
        for token in (True, False):
            for change in ('target', 'context', 'moved', 'partial', 'replaced' if token else 'scale', ''):
                with self.subTest(token=token, change=change):
                    (self.work / 'click-revision').write_text(change)
                    read = self.dispatch('get_window_state', dict(window, session=session, max_elements=600,
                                         tree_format='elements'), workDir=str(self.work))['result']['structuredContent']
                    target = dict(element_token=read['elements'][0]['element_token']) if token else dict(x=60, y=60)
                    args = dict(window, session=session, ui_tree_revision=read['ui_tree_revision'], **target)
                    result = self.dispatch('click', args, workDir=str(self.work), approvedCard='card',
                                           cardKind='step')['result']
                    if change:
                        self.assertEqual((result['reason'], result['dispatched']), ('stale_revision', False))
                    else:
                        self.assertTrue(result['dispatched'], result)
                        self.assertEqual(result['structuredContent']['effect'], 'confirmed')
        calls = [json.loads(line[len('call click '):]) for line in next(self.work.glob('log-*')).read_text().splitlines()
                 if line.startswith('call click ')]
        self.assertEqual(len(calls), 2)
        self.assertEqual(calls[0]['element_token'], f"s{calls[0]['ui_tree_revision']:08x}:0")
        self.assertEqual((calls[1]['x'], calls[1]['y']), (60, 60))

    def test_approved_card_compares_only_what_the_card_showed(self):
        pid = finder()
        window = dict(pid=pid, window_id=owned_window(pid))
        self.call('fixture-admit', tool='click', arguments=window)
        self.call('fixture-admit', tool='get_window_state', arguments=window)
        self.start()
        session = 'hyperneo-approval-fixture'
        sent = 0
        cases = [(compare, True, change) for compare in ('view', 'values')
                 for change in ('context', 'moved', 'value', 'section', 'target', 'replaced', 'partial', '')]
        for compare, token, change in cases + [('view', False, 'context')]:
            with self.subTest(compare=compare, token=token, change=change):
                (self.work / 'click-revision').write_text(change)
                read = self.dispatch('get_window_state', dict(window, session=session, max_elements=600,
                                     tree_format='elements'), workDir=str(self.work))['result']['structuredContent']
                target = dict(element_token=read['elements'][0]['element_token']) if token else dict(x=60, y=60)
                args = dict(window, session=session, ui_tree_revision=read['ui_tree_revision'], **target)
                result = self.dispatch('click', args, workDir=str(self.work), approvedCard='card',
                                       cardKind='step', cardCompare=compare)['result']
                if token and (change in ('context', 'moved', '') or (change, compare) == ('value', 'view')):
                    sent += 1
                    self.assertTrue(result['dispatched'], result)
                    self.assertEqual(result['structuredContent']['effect'], 'confirmed')
                else:
                    self.assertEqual((result['reason'], result['dispatched']), ('stale_revision', False))
        log = next(self.work.glob('log-*')).read_text()
        self.assertEqual((log.count('call click '), sent), (7, 7))
        for beside, change in (('', 'context'), ('', 'section'), ('', 'replaced'), ('', ''),
                               ('Tue 10:00', 'context'), ('Tue 10:00', '')):
            with self.subTest(twin=beside or 'other text', change=change):
                (self.work / 'twin-button').write_text(beside)
                (self.work / 'click-revision').write_text(change)
                read = self.dispatch('get_window_state', dict(window, session=session, max_elements=600,
                                     tree_format='elements'), workDir=str(self.work))['result']['structuredContent']
                args = dict(window, session=session, ui_tree_revision=read['ui_tree_revision'],
                            element_token=read['elements'][0]['element_token'])
                result = self.dispatch('click', args, workDir=str(self.work), approvedCard='card',
                                       cardKind='delete', cardCompare='values')['result']
                sent = change == '' or (change == 'context' and not beside)
                self.assertEqual((result['reason'], result['dispatched']),
                                 (None, True) if sent else ('stale_revision', False))

    def test_an_approved_payment_is_sent_only_while_the_page_shows_its_facts(self):
        pid = finder()
        window = dict(pid=pid, window_id=owned_window(pid))
        self.call('fixture-admit', tool='click', arguments=window)
        self.call('fixture-admit', tool='get_window_state', arguments=window)
        self.start()
        (self.work / 'payment-page').touch()
        facts = {'address': 'https://example.org?form=1#details', 'button': ['AXButton', 'confirm'],
                 'amount': ['42.00', '$'], 'numbers': [], 'payee': [], 'method': [], 'choices': []}

        def press(change, shown=facts, **fixture):
            (self.work / 'click-revision').write_text(change)
            (self.work / 'ui-moved').unlink(missing_ok=True)
            locate = dict(element_token='s00000001:0', session='hyperneo-approval-fixture')
            read = self.dispatch('get_window_state', dict(window, session='hyperneo-approval-fixture', max_elements=600,
                                 tree_format='elements', locate=locate), workDir=str(self.work))['result']['structuredContent']
            self.assertEqual(read['payment_facts'], facts)
            args = dict(window, session='hyperneo-approval-fixture', ui_tree_revision=read['ui_tree_revision'],
                        element_token=read['elements'][0]['element_token'], **fixture)
            return self.dispatch('click', args, workDir=str(self.work), approvedCard='card', cardKind='payment', cardCompare='view',
                                 paymentFacts=shown)['result']

        def clicks():
            log = next(self.work.glob('log-*')).read_text().splitlines()
            return [json.loads(line[len('call click '):]) for line in log if line.startswith('call click ')]

        for change in ('', 'context'):
            self.assertTrue(press(change)['dispatched'], change)
        for change, shown in (('amount', facts), ('', dict(facts, address='https://example.org')),
                              ('', dict(facts, payee=['acme']))):
            result = press(change, shown)
            self.assertEqual((result['reason'], result['dispatched']), ('payment_changed', False), (change, shown))
        self.assertEqual(len(clicks()), 2)
        away = dict(fixture_effect='refused', fixture_away=True, fixture_ui_moves=True, repeatable=True)
        press('', **away)
        self.assertEqual([call['delivery_mode'] for call in clicks()[2:]], ['background'])
        press('', None, **away)
        self.assertEqual([call['delivery_mode'] for call in clicks()[3:]], ['background', 'foreground'])
        print('approved_payment=checked_before_press_and_foreground_retry')

    def test_revision_refresh_is_bound_to_the_approved_click(self):
        pid = finder()
        window = dict(pid=pid, window_id=owned_window(pid))
        for tool in ('click', 'press_key', 'get_window_state'):
            self.call('fixture-admit', tool=tool, arguments=window)
        self.start()
        (self.work / 'click-revision').write_text('retry')
        session = 'hyperneo-approval-fixture'
        for case in ('wrong-session', 'old-revision', 'key', 'retry'):
            read = self.dispatch('get_window_state', dict(window, session=session, max_elements=600,
                                 tree_format='elements'), workDir=str(self.work))['result']['structuredContent']
            args = dict(window, session=session, ui_tree_revision=read['ui_tree_revision'],
                        element_token=read['elements'][0]['element_token'])
            if case == 'wrong-session':
                args['session'] = 'other'
            if case == 'old-revision':
                args['ui_tree_revision'] -= 1
            if case == 'key':
                args['key'] = 'Return'
            if case == 'retry':
                args.update(fixture_effect='refused', fixture_away=True, fixture_ui_moves=True)
            result = self.dispatch('press_key' if case == 'key' else 'click', args, workDir=str(self.work),
                                   cardKind='step', approvedCard='card')['result']
            if case != 'retry':
                self.assertEqual((result['reason'], result['dispatched']), ('stale_revision', False), case)
        log = next(self.work.glob('log-*')).read_text()
        self.assertEqual(log.count('call click '), 1)
        self.assertNotIn('call press_key ', log)
        self.assertNotIn('"delivery_mode": "foreground"', log)

    def test_a_changed_tree_only_refuses_an_approved_input(self):
        pid = finder()
        window = owned_window(pid)
        target = {'pid': pid, 'window_id': window}
        self.call('fixture-admit', tool='click', arguments=target)
        read = self.dispatch('get_window_state', dict(target, fixture_frame=True, max_elements=50),
                             workDir=str(self.work))['result']
        self.pids.append(json.loads((self.lifecycle() / 'driver.json').read_text())['pid'])
        revision = read['structuredContent']['ui_tree_revision']
        click = lambda **card: self.dispatch('click', dict(target, x=50, y=50, ui_tree_revision=revision),
                                             workDir=str(self.work), **card)['result']
        held = click(approvedCard='card', cardKind='step')
        self.assertEqual((held['reason'], held['dispatched']), ('stale_revision', False), held)
        log = next(self.work.glob('log-*'))
        self.assertNotIn('call click ', log.read_text())
        sent = click()
        self.assertEqual((sent['reason'], sent['dispatched']), (None, True), sent)
        clicks = [line for line in log.read_text().splitlines() if line.startswith('call click ')]
        self.assertEqual(len(clicks), 1, clicks)
        self.assertNotIn('ui_tree_revision', clicks[0])

    def test_a_worker_may_ask_for_a_foreground_click(self):
        pid = finder()
        self.call('fixture-admit', tool='click', arguments={'pid': pid})

        def click(**arguments):
            reply = self.dispatch('click', {'pid': pid, **arguments}, workDir=str(self.work))['result']
            home = next(self.work.glob('d-*'))
            self.pids.append(json.loads((self.lifecycle() / 'driver.json').read_text())['pid'])
            calls = [json.loads(line[len('call click '):])
                     for line in (home.parent / f'log-{home.name}').read_text().splitlines()
                     if line.startswith('call click ')]
            return reply, calls

        def modes(calls, count):
            return [call['delivery_mode'] for call in calls[-count:]]

        reply, calls = click()
        self.assertEqual(modes(calls, 1), ['background'], calls)
        window = owned_window(pid)
        reply, calls = click(window_id=window, delivery_mode='foreground')
        self.assertTrue(reply['dispatched'], reply)
        self.assertEqual(modes(calls, 1), ['foreground'], calls)
        self.assertNotIn('host_foreground_retry', reply['structuredContent'], reply)
        self.assertIn('call bring_to_front ', next(self.work.glob('log-*')).read_text())
        for refused in ({'delivery_mode': 'background'}, {'delivery_mode': 'foreground', 'approvedCard': 'card'}):
            card = {'approvedCard': refused.pop('approvedCard')} if 'approvedCard' in refused else {}
            reply = self.dispatch('click', {'pid': pid, 'window_id': window, **refused}, workDir=str(self.work),
                                  **card)['result']
            self.assertEqual((reply['reason'], reply['dispatched']), ('delivery_mode_not_allowed', False), reply)
        for effect in ('suspected_noop', 'unverifiable'):
            before = len(calls)
            reply, calls = click(fixture_effect=effect, fixture_away=True)
            self.assertEqual(len(calls) - before, 1, (effect, calls))
            self.assertEqual(modes(calls, 1), ['background'], (effect, calls))
            text = json.dumps([reply.get('content'), reply.get('structuredContent')])
            self.assertNotIn('foreground', text, (effect, reply))
            self.assertIn('Check the window', text, (effect, reply))
            self.assertNotIn('delivery_mode', text, (effect, reply))
        before = len(calls)
        reply, calls = click(fixture_effect='refused', repeatable=True)
        self.assertEqual(len(calls) - before, 2, (reply, calls))
        self.assertEqual(modes(calls, 2), ['background', 'foreground'], calls)
        self.assertTrue(all('repeatable' not in attempt for attempt in calls[-2:]), calls)
        self.assertEqual((reply['decision'], reply['reason']), ('allowed', None), reply)
        self.assertEqual(reply['structuredContent']['delivery'], {'mode': 'foreground'})
        reply, calls = click(fixture_effect='refused', fixture_away=True, fixture_actual='background')
        self.assertEqual(reply['structuredContent']['delivery']['mode'], 'background')
        self.assertIn('Foreground requested', reply['structuredContent']['delivery']['warning'])
        for args in ({'fixture_away': True, 'repeatable': True}, {'fixture_away': True}, {'fixture_away': False, 'repeatable': True},
                     {'fixture_away': True, 'repeatable': True, 'action': 'focus'},
                     {'fixture_away': True, 'repeatable': True, 'button': 'right'}):
            before = len(calls)
            reply, calls = click(fixture_effect='suspected_noop', element_token='s00000001:2', **args)
            self.assertEqual(len(calls) - before, 1, calls)
            self.assertEqual(reply['structuredContent']['effect'], 'suspected_noop', reply)
            self.assertNotIn('delivery_mode', json.dumps(reply), reply)
        print('delivery=background_first worker_foreground=raised_then_sent missed_hint=reworded')

    def test_an_uncertain_chromium_key_is_never_replayed(self):
        pid = finder()
        window = owned_window(pid)
        self.call('fixture-admit', tool='press_key', arguments={'pid': pid})
        chromium = {'effect': 'unverifiable', 'route': 'synthetic_events',
                    'delivery': {'mode': 'background'},
                    'escalation': {'target': 'foreground', 'reason': 'delivery_failed'}}
        native = {key: value for key, value in chromium.items() if key != 'escalation'}

        def modes(structured, away, repeatable=True, **target):
            reply = self.dispatch('press_key', {'pid': pid, 'key': 'Return', 'fixture_away': away,
                                  'repeatable': repeatable,
                                  'fixture_result': {'structuredContent': structured}, **target},
                                  workDir=str(self.work))['result']
            self.assertEqual((reply['decision'], reply['reason']), ('allowed', None), reply)
            self.pids.append(json.loads((self.lifecycle() / 'driver.json').read_text())['pid'])
            home = next(self.work.glob('d-*'))
            calls = [json.loads(line[len('call press_key '):])
                     for line in (home.parent / f'log-{home.name}').read_text().splitlines()
                     if line.startswith('call press_key ')]
            self.assertTrue(all('repeatable' not in attempt for attempt in calls), calls)
            return [attempt['delivery_mode'] for attempt in calls]

        refused = dict(chromium, effect='refused')
        self.assertEqual(modes(refused, True, window_id=window), ['background'])
        calls = modes(native, True, window_id=window)
        self.assertEqual(calls, ['background'] * 2)
        self.assertEqual(modes(chromium, False, window_id=window), calls + ['background'])
        calls += ['background']
        self.assertEqual(modes(chromium, True, repeatable=False, window_id=window), calls + ['background'])
        calls += ['background']
        self.assertEqual(modes(chromium, True, window_id=window), calls + ['background'])
        print('chromium_key=no_retry native_key=background present=background')

    def test_saves_clipboard_to_a_new_private_file_before_clearing(self):
        writer = self.root / 'seed-clipboard'
        source = writer.with_suffix('.swift')
        source.write_text('''import AppKit
let board = NSPasteboard(name: NSPasteboard.Name(CommandLine.arguments[1]))
board.clearContents()
if CommandLine.arguments.count == 2 {
    precondition(board.setString("fixture é", forType: .string))
}
''')
        subprocess.run(['/usr/bin/swiftc', str(source), '-o', str(writer)], check=True)
        subprocess.run([str(writer), self.pasteboard], check=True)
        self.addCleanup(subprocess.run, [str(writer), self.pasteboard, 'clear'], check=True)
        pid = finder()
        self.call('fixture-admit', tool='clipboard_status', arguments={'pid': pid})

        def run(tool, card=None, **arguments):
            return self.dispatch(tool, {'pid': pid, **arguments}, workDir=str(self.work),
                                 **(card or {}))['result']

        def status():
            return run('clipboard_status')['structuredContent']

        def card(name):
            return {'approvedCard': 'card-save', 'expectedChangeCount': status()['change_count'],
                    'destination': os.path.join(os.path.realpath(self.work), name)}

        before = status()
        output = self.work / 'capture.bin'
        denied = run('clipboard_save', filename=output.name, fixture_away=True)
        self.assertEqual((denied['reason'], denied['dispatched']), ('action_needs_card', False))
        self.assertFalse(output.exists())
        self.assertEqual(status(), before)
        self.assertEqual(run('clipboard_save', filename='../outside')['reason'], 'invalid_filename')
        existing = self.work / 'exists.bin'
        existing.write_bytes(b'keep')
        symlink = self.work / 'link.bin'
        symlink.symlink_to(self.root / 'missing')
        for path in [existing, symlink]:
            refused = run('clipboard_save', filename=path.name)
            self.assertEqual((refused['reason'], refused['dispatched']), ('destination_exists', False))
            self.assertEqual(status(), before)
        self.assertEqual(existing.read_bytes(), b'keep')
        self.assertFalse(symlink.exists())
        self.assertTrue(symlink.is_symlink())
        saved = run('clipboard_save', card(output.name), filename=output.name)
        self.assertEqual((saved['decision'], saved['reason'], saved['dispatched']), ('allowed', None, True))
        self.assertEqual(saved['structuredContent'], {'byte_length': 10})
        self.assertNotIn('content', saved)
        self.assertEqual(output.read_bytes(), 'fixture é'.encode())
        self.assertEqual(output.stat().st_mode & 0o777, 0o600)
        after = status()
        self.assertGreater(after['change_count'], before['change_count'])
        self.assertIsNone(after['byte_length'])
        self.assertIsNone(after['type'])
        self.assertEqual(run('clipboard_save', card('empty.bin'), filename='empty.bin')['reason'], 'unverifiable')
        self.assertFalse((self.work / 'empty.bin').exists())
        self.assertEqual(status(), after)
        print('clipboard_save=10_bytes mode=0600 clipboard=empty direct=needs_card existing=preserved symlink=refused traversal=refused empty=unverifiable')

    def test_reports_and_saves_text_after_a_larger_first_format(self):
        writer = self.root / 'seed-mixed'
        source = writer.with_suffix('.swift')
        source.write_text('''import AppKit
let board = NSPasteboard(name: NSPasteboard.Name(CommandLine.arguments[1]))
board.clearContents()
if CommandLine.arguments.count == 2 {
    let blob = NSPasteboard.PasteboardType("org.hyperneo.fixture.blob")
    board.declareTypes([blob, .string], owner: nil)
    precondition(board.setData(Data(count: 4096), forType: blob))
    precondition(board.setString("tracking 1Z999AA10123456784 ok!", forType: .string))
}
''')
        subprocess.run(['/usr/bin/swiftc', str(source), '-o', str(writer)], check=True)
        self.addCleanup(subprocess.run, [str(writer), self.pasteboard, 'clear'], check=True)
        subprocess.run([str(writer), self.pasteboard, 'clear'], check=True)
        pid = finder()
        for tool in ['clipboard_status', 'click']:
            self.call('fixture-admit', tool=tool, arguments={'pid': pid})

        def run(tool, **arguments):
            return self.dispatch(tool, {'pid': pid, **arguments}, workDir=str(self.work))['result']

        copied = run('click', element_token='s00000001:2',
                     fixture_timeline=str(self.root / 'timeline'),
                     fixture_copy=[str(writer), self.pasteboard])
        self.pids.append(json.loads((self.lifecycle() / 'driver.json').read_text())['pid'])
        observed = copied['clipboard']
        self.assertEqual((observed['type'], observed['byte_length']), ('text', 31), copied)
        status = run('clipboard_status')['structuredContent']
        self.assertEqual((status['type'], status['byte_length']), ('text', 31), status)
        output = self.work / 'mixed.txt'
        saved = self.dispatch('clipboard_save', {'pid': pid, 'filename': output.name}, workDir=str(self.work),
                              approvedCard='card-mixed', expectedChangeCount=status['change_count'],
                              destination=os.path.join(os.path.realpath(self.work), output.name))['result']
        self.assertEqual(saved['structuredContent'], {'byte_length': 31}, saved)
        self.assertEqual(output.read_bytes(), b'tracking 1Z999AA10123456784 ok!')
        print('mixed_formats observe=text:31 status=text:31 save=31_bytes')

    def test_clipboard_observations_belong_to_each_worker(self):
        pid = finder()
        self.call('fixture-admit', tool='clipboard_status', arguments={'pid': pid})

        def run(worker, tool):
            return self.dispatch(tool, {'pid': pid, 'fixture_away': True}, worker=worker,
                                 todos=['todo-' + worker], workDir=str(self.work))['result']

        first = run('worker-a', 'clipboard_status')['structuredContent']
        self.assertEqual(run('worker-b', 'clipboard_clear')['reason'], 'clipboard_changed')
        self.assertEqual(run('worker-b', 'clipboard_status')['structuredContent'], first)
        self.assertEqual(run('worker-a', 'clipboard_status')['structuredContent'], first)
        cleared = run('worker-b', 'clipboard_clear')
        self.assertTrue(cleared['dispatched'], cleared)
        self.assertGreater(cleared['structuredContent']['change_count'], first['change_count'])
        self.assertEqual(run('worker-a', 'clipboard_clear')['reason'], 'clipboard_changed')
        failed = self.dispatch('get_window_state', {'pid': pid, 'fixture_bad_reply': True},
                               worker='worker-b', todos=['todo-worker-b'], workDir=str(self.work))
        self.assertTrue(failed['result']['reason'], failed)
        self.assertEqual(self.call('status', worker='worker-b')['result']['state'], 'stopped')
        self.assertEqual(run('worker-b', 'clipboard_clear')['reason'], 'clipboard_changed')

    def test_an_approved_clipboard_card_acts_only_at_its_count_and_destination(self):
        writer = self.root / 'seed-approved'
        source = writer.with_suffix('.swift')
        source.write_text('''import AppKit
let board = NSPasteboard(name: NSPasteboard.Name(CommandLine.arguments[1]))
board.clearContents()
if CommandLine.arguments.count == 2 {
    precondition(board.setString("card secret", forType: .string))
}
''')
        subprocess.run(['/usr/bin/swiftc', str(source), '-o', str(writer)], check=True)
        self.addCleanup(subprocess.run, [str(writer), self.pasteboard, 'clear'], check=True)
        subprocess.run([str(writer), self.pasteboard], check=True)
        pid = finder()
        self.call('fixture-admit', tool='clipboard_status', arguments={'pid': pid})
        self.call('fixture-dialog', tool='mock-deny')
        work = Path(os.path.realpath(self.work))

        def run(tool, arguments, **card):
            return self.dispatch(tool, {'pid': pid, 'fixture_away': False, **arguments},
                                 workDir=str(self.work), **card)['result']

        def status():
            return run('clipboard_status', {})['structuredContent']

        def refused(result, reason):
            self.assertEqual((result['decision'], result['reason'], result['dispatched']),
                             ('refused', reason, False), result)

        count = status()['change_count']
        card = {'approvedCard': 'card-1', 'expectedChangeCount': count}
        refused(run('clipboard_clear', {}, **card), 'card_mismatch')
        refused(run('clipboard_clear', {'secret_copy': True, 'filename': 'x.txt'}, **card), 'card_mismatch')
        refused(run('clipboard_clear', {'secret_copy': True}, **card, destination=str(work / 'x.txt')),
                'card_mismatch')
        refused(run('clipboard_clear', {'secret_copy': True}, approvedCard='card-1'), 'clipboard_changed')
        refused(run('clipboard_clear', {'secret_copy': True}, approvedCard='card-1',
                    expectedChangeCount=count - 1), 'clipboard_changed')
        self.assertEqual(status()['change_count'], count)
        cleared = run('clipboard_clear', {'secret_copy': True}, **card)
        self.assertEqual((cleared['decision'], cleared['reason'], cleared['dispatched']),
                         ('allowed', None, True), cleared)
        self.assertGreater(status()['change_count'], count)

        subprocess.run([str(writer), self.pasteboard], check=True)
        refused(run('clipboard_clear', {'fixture_away': True}), 'clipboard_changed')
        count = status()['change_count']
        output = work / 'card.txt'
        card = {'approvedCard': 'card-2', 'expectedChangeCount': count, 'destination': str(output)}
        refused(run('clipboard_save', {'filename': 'other.txt'}, **card), 'card_mismatch')
        refused(run('clipboard_save', {'filename': output.name, 'secret_copy': True}, **card), 'card_mismatch')
        refused(run('clipboard_save', {'filename': output.name}, **dict(card, expectedChangeCount=count - 1)),
                'clipboard_changed')
        self.assertFalse((work / 'other.txt').exists() or output.exists())
        self.assertEqual(status()['change_count'], count)
        second = {'worker': 'worker-b', 'todos': ['todo-worker-b']}
        self.assertEqual(run('clipboard_status', {}, **second)['structuredContent']['change_count'], count)
        saved = run('clipboard_save', {'filename': output.name}, **second, **card)
        self.assertEqual((saved['reason'], saved['structuredContent']), (None, {'byte_length': 11}), saved)
        self.assertEqual(output.read_bytes(), b'card secret')
        self.assertIsNone(run('clipboard_status', {}, todos=['todo-worker-a'])['structuredContent']['type'])

        subprocess.run([str(writer), self.pasteboard], check=True)
        count = status()['change_count']
        partial = work / 'partial.txt'
        trigger = work / 'fixture-after-save.json'
        trigger.write_text(json.dumps([str(writer), self.pasteboard]))
        self.addCleanup(trigger.unlink, missing_ok=True)
        result = run('clipboard_save', {'filename': partial.name}, approvedCard='card-3',
                     expectedChangeCount=count, destination=str(partial))
        trigger.unlink()
        self.assertEqual((result['decision'], result['reason'], result['dispatched']),
                         ('allowed', 'clipboard_saved_not_cleared', True), result)
        self.assertEqual(partial.read_bytes(), b'card secret')
        self.assertEqual(status()['type'], 'text')

        refused(run('clipboard_clear', {}), 'clipboard_person_present')
        refused(run('clipboard_clear', {'secret_copy': True}), 'action_needs_card')
        refused(run('clipboard_save', {'filename': 'direct.txt'}), 'action_needs_card')
        self.assertFalse((work / 'direct.txt').exists())
        self.assertEqual(status()['type'], 'text')
        idle = run('clipboard_clear', {'fixture_away': True})
        self.assertEqual((idle['reason'], idle['dispatched']), (None, True), idle)
        print('approved_card=count_and_destination_bound stale=refused moved=refused shape=refused '
              'partial=saved_not_cleared idle_rules=unchanged')

    def test_copy_counts_a_real_named_pasteboard_change_without_reading_content(self):
        writer = self.root / 'write-pasteboard'
        source = writer.with_suffix('.swift')
        source.write_text('''import AppKit
let board = NSPasteboard(name: NSPasteboard.Name(CommandLine.arguments[1]))
board.clearContents()
if CommandLine.arguments.count == 2 {
    precondition(board.setString("fixture é", forType: .string))
}
''')
        subprocess.run(['/usr/bin/swiftc', str(source), '-o', str(writer)], check=True)
        self.addCleanup(subprocess.run, [str(writer), self.pasteboard, 'clear'], check=True)
        pid = finder()
        self.call('fixture-admit', tool='clipboard_status', arguments={'pid': pid})
        self.call('fixture-admit', tool='click', arguments={'pid': pid})

        def status():
            reply = self.dispatch('clipboard_status', {'pid': pid}, workDir=str(self.work))['result']
            self.assertEqual((reply['decision'], reply['reason']), ('allowed', None), reply)
            self.assertNotIn('content', reply)
            return reply['structuredContent']

        before = status()
        self.assertEqual(before, {'change_count': before['change_count'], 'byte_length': None, 'type': None})
        press = {'pid': pid, 'element_token': 's00000001:2',
                 'fixture_timeline': str(self.root / 'timeline')}
        result = self.dispatch('click', press, workDir=str(self.work))['result']
        self.assertIs(proves_copy(result), False, result)
        self.pids.append(json.loads((self.lifecycle() / 'driver.json').read_text())['pid'])
        result = self.dispatch('click', dict(press, fixture_copy=[str(writer), self.pasteboard],
                              fixture_effect='suspected_noop', fixture_away=True, repeatable=True),
                              workDir=str(self.work))['result']
        self.assertIs(proves_copy(result), True, result)
        after = status()
        self.assertGreater(after['change_count'], before['change_count'])
        self.assertEqual(after, {'change_count': after['change_count'], 'byte_length': 10, 'type': 'text'})
        refused = self.dispatch('clipboard_clear', {'pid': pid, 'fixture_away': False},
                                workDir=str(self.work))['result']
        self.assertEqual((refused['decision'], refused['reason'], refused['dispatched']),
                         ('refused', 'clipboard_person_present', False), refused)
        self.assertEqual(status(), after)
        def clear(card=None, **arguments):
            result = self.dispatch('clipboard_clear', {'pid': pid, **arguments},
                                   workDir=str(self.work), **(card or {}))['result']
            self.assertEqual((result['decision'], result['reason'], result['dispatched']),
                             ('allowed', None, True), result)
            self.assertIsNone(result['structuredContent']['type'])
            self.assertEqual(status(), result['structuredContent'])
            return result['structuredContent']

        secret_args = {'pid': pid, 'secret_copy': True, 'fixture_away': False}
        declined = self.dispatch('clipboard_clear', secret_args, workDir=str(self.work))['result']
        self.assertEqual(declined['reason'], 'action_needs_card', declined)
        self.assertEqual(status(), after)
        approved = clear({'approvedCard': 'card-clear', 'expectedChangeCount': after['change_count']},
                         secret_copy=True, fixture_away=False)
        self.assertGreater(approved['change_count'], after['change_count'])
        self.call('fixture-dialog', tool='mock-deny')
        subprocess.run([str(writer), self.pasteboard], check=True)
        after = status()
        refused = self.dispatch('clipboard_clear', {'pid': pid, 'fixture_away': False},
                                workDir=str(self.work))['result']
        self.assertEqual(refused['reason'], 'clipboard_person_present', refused)
        self.assertEqual(status(), after)
        cleared = clear(fixture_away=True)
        self.assertGreater(cleared['change_count'], after['change_count'])
        subprocess.run([str(writer), self.pasteboard], check=True)
        after = status()
        home = next(self.work.glob('d-*'))
        calls = [json.loads(line[len('call click '):])
                 for line in (home.parent / f'log-{home.name}').read_text().splitlines()
                 if line.startswith('call click ')]
        self.assertEqual([args['delivery_mode'] for args in calls], ['background', 'background'])

        window = owned_window(pid)
        self.dispatch('get_window_state', {'pid': pid, 'window_id': window, 'fixture_frame': True},
                      workDir=str(self.work))
        (self.work / 'windows.json').write_text(json.dumps([{
            'window_id': window, 'pid': pid, 'z_index': 9, 'is_on_screen': True,
            'bounds': {'x': 100, 'y': 50, 'width': 800, 'height': 600}}]))
        copy_on_list = self.work / 'copy-on-list'
        copy_on_list.write_text(json.dumps([str(writer), self.pasteboard]))
        result = self.dispatch('click', {
            'pid': pid, 'window_id': window, 'x': 400, 'y': 300,
            'fixture_timeline': str(self.root / 'timeline'), 'fixture_away': True,
            'fixture_result': {'structuredContent': {
                'effect': 'refused', 'escalation': {'target': 'foreground'}}},
        }, workDir=str(self.work))['result']
        self.assertFalse(copy_on_list.exists())
        self.assertGreater(status()['change_count'], after['change_count'])
        self.assertEqual(result['decision'], 'allowed', result)
        self.assertIs(proves_copy(result), False, result)

        clear(fixture_away=True)
        result = self.dispatch('click', dict(press, fixture_copy=[str(writer), self.pasteboard],
                              fixture_copy_mode='foreground', fixture_effect='refused',
                              fixture_away=True, repeatable=True), workDir=str(self.work))['result']
        self.assertIs(proves_copy(result), True, result)
        calls = [json.loads(line[len('call click '):])
                 for line in (home.parent / f'log-{home.name}').read_text().splitlines()
                 if line.startswith('call click ')]
        self.assertEqual([args['delivery_mode'] for args in calls], ['background'] * 4 + ['foreground'])
        chromium_copy = dict(press, fixture_copy=[str(writer), self.pasteboard],
                             fixture_copy_mode='foreground', fixture_copy_bundle='com.google.Chrome',
                             fixture_result={'structuredContent': {'effect': 'unverifiable'}},
                             fixture_away=True, repeatable=True)
        unchanged = clear(fixture_away=True)['change_count']
        pixel_route = {'structuredContent': {'effect': 'unverifiable', 'escalation': {'target': 'px'}}}
        for overrides in ({'fixture_away': False}, {'repeatable': False}, {'fixture_result': pixel_route}):
            result = self.dispatch('click', dict(chromium_copy, **overrides), workDir=str(self.work))['result']
            self.assertIs(proves_copy(result), False, (overrides, result))
            self.assertEqual(status()['change_count'], unchanged)
        result = self.dispatch('click', chromium_copy, workDir=str(self.work))['result']
        self.assertIs(proves_copy(result), False, result)
        self.assertEqual(status()['change_count'], unchanged)

        clear(fixture_away=True)
        result = self.dispatch('click', dict(chromium_copy, fixture_away=True, fixture_copy_mode='background'),
                               workDir=str(self.work))['result']
        self.assertIs(proves_copy(result), True, result)
        unchanged = status()['change_count']
        result = self.dispatch('click', dict(chromium_copy, fixture_away=True, fixture_copy_bundle='com.apple.Safari'),
                               workDir=str(self.work))['result']
        self.assertIs(proves_copy(result), False, result)
        self.assertEqual(status()['change_count'], unchanged)

        attempts = [json.loads(line[len('call click '):])['delivery_mode']
                    for line in (home.parent / f'log-{home.name}').read_text().splitlines()
                    if line.startswith('call click ')]
        self.assertEqual(attempts[len(calls):],
                         ['background'] * 6)
        print('chromium_copy=no_retry present=clipboard_unchanged '
              'nonrepeatable=no_retry pixel_route=no_retry background_copy=no_retry safari=no_retry')

        result = self.dispatch('click', chromium_copy, workDir=str(self.work))['result']
        self.assertEqual(result.get('clipboard'), {
            'changed': False, 'type': None, 'byte_length': None}, result)
        self.assertEqual(status()['change_count'], unchanged)

        self.call('fixture-admit', tool='press_key', arguments={'pid': pid})
        for tool, args in [('click', {'element_token': 's00000001:2'}),
                           ('press_key', {'key': 'Return'})]:
            action = {'pid': pid, **args, 'fixture_timeline': str(self.root / 'timeline')}
            overwrite = self.dispatch(tool, dict(action,
                                                   fixture_copy=[str(writer), self.pasteboard]),
                                      workDir=str(self.work))['result']
            self.assertIs(proves_copy(overwrite), False, overwrite)
            self.assertEqual(overwrite.get('clipboard'), {
                'changed': True, 'was_empty': False, 'type': 'text', 'byte_length': 10}, overwrite)
            clear(fixture_away=True)
            unchanged = self.dispatch(tool, action, workDir=str(self.work))['result']
            self.assertEqual(unchanged.get('clipboard'), {
                'changed': False, 'type': None, 'byte_length': None}, unchanged)
            changed = self.dispatch(tool, dict(action, fixture_copy=[str(writer), self.pasteboard]),
                                    workDir=str(self.work))['result']
            self.assertEqual(changed.get('clipboard'), {
                'changed': True, 'was_empty': True, 'type': 'text', 'byte_length': 10}, changed)
        print('clipboard_clear=idle_and_approved present=unchanged declined=unchanged overwrite=unverified')
        print('clipboard_probe=metadata_only unchanged=unverified background=verified '
              'between_attempts=unverified foreground=verified unlabeled_tools=2 unlabeled_chromium=no_retry')

    def test_a_click_beside_a_control_is_sent_where_it_points(self):
        pid = finder()
        window = owned_window(pid)
        self.call('fixture-admit', tool='click', arguments={'pid': pid, 'window_id': window})

        def calls(tool):
            home = next(self.work.glob('d-*'))
            return [json.loads(line[len(f'call {tool} '):])
                    for line in (home.parent / f'log-{home.name}').read_text().splitlines()
                    if line.startswith(f'call {tool} ')]

        def click(x, y, **params):
            reply = self.dispatch('click', {'pid': pid, 'window_id': window, 'x': x, 'y': y},
                                  workDir=str(self.work), **params)['result']
            self.assertTrue(reply['dispatched'], reply)
            return calls('click')[-1]

        self.assertEqual(click(400, 230), {'pid': pid, 'window_id': window, 'x': 400, 'y': 230,
                                           'delivery_mode': 'background'})
        self.pids.append(json.loads((self.lifecycle() / 'driver.json').read_text())['pid'])
        self.assertEqual({read['session'] for read in calls('get_window_state')}, {'hyperneo-commitment'})
        self.dispatch('get_window_state', {'pid': pid, 'window_id': window, 'fixture_frame': True},
                      workDir=str(self.work))
        self.assertEqual(click(400, 230), {'pid': pid, 'window_id': window, 'x': 400, 'y': 230,
                                           'delivery_mode': 'background'})
        self.assertEqual(click(400, 230, approvedCard='test-approval'),
                         {'pid': pid, 'window_id': window, 'x': 400, 'y': 230,
                          'delivery_mode': 'background'})
        self.assertEqual(click(400, 300), {'pid': pid, 'window_id': window, 'x': 400, 'y': 300,
                                           'delivery_mode': 'background'})
        aim_reads = [read for read in calls('get_window_state') if read.get('session') == 'hyperneo-aim']
        self.assertEqual(len(aim_reads), 2, aim_reads)
        print('near_miss=sent approved_click=unchanged far_click=unchanged aim_reads=2')

    def test_text_is_sent_after_the_window_revision_moved(self):
        pid = finder()
        target = {'pid': pid, 'window_id': owned_window(pid)}
        for tool in ('type_text', 'set_value', 'get_window_state'):
            self.call('fixture-admit', tool=tool, arguments=target)
        (self.work / 'click-revision').write_text('')
        (self.work / 'view-unchanged').write_text('')
        for tool, given, named in (('type_text', {'text': 'synthetic'}, True), ('type_text', {'text': 'synthetic'}, False),
                                   ('set_value', {'value': 'synthetic'}, True)):
            with self.subTest(tool=tool, named=named):
                read = self.dispatch('get_window_state', dict(target, max_elements=300),
                                     workDir=str(self.work))['result']['structuredContent']
                if named:
                    given = dict(given, element_token=read['elements'][1]['element_token'])
                reply = self.dispatch(tool, dict(target, ui_tree_revision=read['ui_tree_revision'], **given),
                                      workDir=str(self.work))['result']
                self.assertEqual((reply['reason'], reply['dispatched']), (None, True), reply)
        self.pids.append(json.loads((self.lifecycle() / 'driver.json').read_text())['pid'])
        print('text_inputs_sent_after_revision_moved=3')

    def test_an_input_can_carry_the_window_state_the_last_input_returned(self):
        pid = finder()
        window = owned_window(pid)
        target = {'pid': pid, 'window_id': window}
        for tool in ('scroll', 'get_window_state'):
            self.call('fixture-admit', tool=tool, arguments=target)
        for flag in ('click-revision', 'view-unchanged', 'reply-state'):
            (self.work / flag).write_text('')

        def scroll(state):
            return self.dispatch('scroll', dict(target, direction='down', ui_tree_revision=state['ui_tree_revision']),
                                 workDir=str(self.work))['result']

        read = self.dispatch('get_window_state', target, workDir=str(self.work))['result']['structuredContent']
        self.pids.append(json.loads((self.lifecycle() / 'driver.json').read_text())['pid'])
        first = scroll(read)
        self.assertEqual([block['text'] for block in first['content']],
                         ['Scrolled.', '~ [5] AXStaticText = "Runs in the foreground"'])
        state = first['structuredContent']['window_state']
        self.assertGreater(state['ui_tree_revision'], read['ui_tree_revision'])
        reply = scroll(state)
        self.assertTrue(reply['dispatched'], reply)
        earlier = scroll(read)
        self.assertTrue(earlier['dispatched'], earlier)
        self.assertNotIn('hyperneo-revision-check', next(self.work.glob('log-*')).read_text())
        print('returned_state=sent earlier_read=sent')

    def test_an_input_the_driver_lists_is_sent_whole_and_any_other_is_refused(self):
        pid = finder()
        target = {'pid': pid, 'window_id': owned_window(pid)}
        self.assertEqual(self.call('build')['result']['driverTools'], LISTED)

        def send(tool, arguments, **params):
            return self.dispatch(tool, arguments, workDir=str(self.work), **params)['result']

        given = dict(target, rows=[{'element_token': 's00000001:2', 'value': 'a'}])
        self.assertFalse(send('listed_input', given)['dispatched'])
        self.call('fixture-admit', tool='set_value', arguments=target)
        self.assertEqual(send('unlisted_input', given)['reason'], 'tool_not_allowed')
        self.assertEqual(send('listed_input', {'pid': pid})['reason'], 'target_unverified')
        self.assertFalse(any('_input' in log.read_text() for log in self.work.glob('log-*')))
        reply = send('listed_input', given)
        self.assertEqual((reply['class'], reply['reason'], reply['dispatched']), ('keyboard', None, True), reply)
        self.pids.append(json.loads((self.lifecycle() / 'driver.json').read_text())['pid'])
        self.assertEqual(send('listed_input', given, effect='payment')['reason'], 'action_needs_card')
        sent = [line for log in self.work.glob('log-*') for line in log.read_text().splitlines() if '_input' in line]
        self.assertEqual([json.loads(line.split(' ', 2)[2]) for line in sent], [given])
        print('listed=sent unlisted=refused other_window=refused payment=needs_card')

    def test_a_listed_input_is_refused_whole_for_one_secure_or_malformed_field(self):
        pid = finder()
        target = {'pid': pid, 'window_id': owned_window(pid)}
        self.call('fixture-admit', tool='set_value', arguments=target)
        (self.work / 'form.json').write_text(json.dumps({
            's00000001:1': {'walk_order': 1, 'role': 'AXTextField', 'label': 'Name'},
            's00000001:2': {'walk_order': 2, 'role': 'AXTextField', 'subrole': 'AXSearchField'},
            's00000001:3': {'walk_order': 3, 'role': 'AXTextField', 'subrole': 'AXSecureTextField'},
            's00000001:4': {'walk_order': 4, 'role': 'AXSecureTextField'}}))

        def send(rows):
            return self.dispatch('listed_input', dict(target, rows=rows), workDir=str(self.work))['result']

        def field(token):
            return {'element_token': token, 'value': 'a'}

        first, second = field('s00000001:1'), field('s00000001:2')
        for rows, reason in (
            ([first, field('s00000001:3')], 'secure_field'),
            ([field('s00000001:3'), first], 'secure_field'),
            ([first, {'group': {'fields': [second, field('s00000001:4')]}}], 'secure_field'),
            ([first, field(4)], 'target_unverified'),
            ([first, field({'element_token': 's00000001:1'})], 'target_unverified'),
        ):
            reply = send(rows)
            self.assertEqual((reply['reason'], reply['dispatched']), (reason, False), rows)
        self.assertTrue(send([first, {'group': [second]}])['dispatched'])
        self.assertTrue(send([first, field('s00000001:9')])['dispatched'])
        self.pids.append(json.loads((self.lifecycle() / 'driver.json').read_text())['pid'])
        sent = [line for log in self.work.glob('log-*') for line in log.read_text().splitlines() if 'listed_input' in line]
        self.assertEqual(len(sent), 2, sent)
        print('secure_refused=3 malformed_refused=2 sent=2')

    def test_setting_a_value_is_refused_only_for_a_secure_field(self):
        pid = finder()
        target = {'pid': pid, 'window_id': owned_window(pid)}
        self.call('fixture-admit', tool='set_value', arguments=target)
        (self.work / 'form.json').write_text(json.dumps({
            's00000001:1': {'walk_order': 1, 'role': 'AXTextField', 'label': 'Name'},
            's00000001:2': {'walk_order': 2, 'role': 'AXTextField', 'subrole': 'AXSecureTextField'},
            's00000001:3': {'walk_order': 3, 'role': 'AXSecureTextField'}}))

        def send(row, **params):
            given = dict(target, element_token=f's00000001:{row}', value='synthetic')
            return self.dispatch('set_value', given, workDir=str(self.work), **params)['result']

        replies = [send(2), send(3), send(2, approvedCard='test-approval'), send(9), send(1)]
        self.pids.append(json.loads((self.lifecycle() / 'driver.json').read_text())['pid'])
        self.assertEqual([(reply['reason'], reply['dispatched']) for reply in replies], [
            ('secure_field', False), ('secure_field', False), ('secure_field', False),
            (None, True), (None, True)])
        sent = [json.loads(line.split(' ', 2)[2]) for log in self.work.glob('log-*')
                for line in log.read_text().splitlines() if line.startswith('call set_value ')]
        self.assertEqual([call['element_token'] for call in sent], ['s00000001:9', 's00000001:1'])
        print('secure_refused=3 sent=2')

    def test_typing_is_refused_for_a_secure_field(self):
        pid = finder()
        target = {'pid': pid, 'window_id': owned_window(pid)}
        self.call('fixture-admit', tool='type_text', arguments=target)
        (self.work / 'form.json').write_text(json.dumps({
            's00000001:1': {'walk_order': 1, 'role': 'AXTextField', 'label': 'Name'},
            's00000001:2': {'walk_order': 2, 'role': 'AXTextField', 'subrole': 'AXSecureTextField'}}))
        secure = {'role': 'AXTextField', 'subrole': 'AXSecureTextField', 'focused': True}
        ordinary = {'role': 'AXTextField', 'focused': True}

        def send(given=None, **params):
            args = dict(target, text='synthetic', **(given or {}))
            reply = self.dispatch('type_text', args, workDir=str(self.work), **params)['result']
            return reply['reason'], reply['dispatched']

        def focus(*rows, **tree):
            (self.work / 'approval.json').write_text(json.dumps(dict(tree, elements=list(rows))))

        named = [send({'element_token': f's00000001:{row}'}) for row in (2, 9, 1)]
        self.pids.append(json.loads((self.lifecycle() / 'driver.json').read_text())['pid'])
        self.assertEqual(named, [('secure_field', False), (None, True), (None, True)])
        focus(secure)
        self.assertEqual([send(), send(approvedCard='test-approval')], [('secure_field', False)] * 2)
        focus({'role': 'AXSecureTextField', 'focused': True})
        self.assertEqual(send(), ('secure_field', False))
        focus({'role': 'AXTextField'}, truncated=True)
        self.assertEqual([send(), send({'fixture_focus': 'AXSecureTextField'}), send({'fixture_focus': 'AXTextField'})],
                         [('target_read_incomplete', False), ('secure_field', False), (None, True)])
        (self.work / 'read-fails').touch()
        self.assertEqual(send(), ('target_read_incomplete', False))
        (self.work / 'read-fails').unlink()
        focus(ordinary, truncated=True)
        self.assertEqual(send(), (None, True))
        focus({'role': 'AXTextField'})
        self.assertEqual(send(), (None, True))

        (self.work / 'moved.json').write_text(json.dumps({'elements': [secure]}))
        focus(ordinary)
        send({'fixture_effect': 'refused', 'fixture_away': True,
              'fixture_focus_moves': str(self.work / 'moved.json')})
        sent = [json.loads(line.split(' ', 2)[2]) for log in self.work.glob('log-*')
                for line in log.read_text().splitlines() if line.startswith('call type_text ')]
        self.assertEqual([call['delivery_mode'] for call in sent], ['background'] * 6)
        print('secure_refused=5 unread_refused=2 sent=6 retried_into_secure=0')

    def test_a_key_press_is_refused_for_a_secure_field(self):
        pid = finder()
        target = {'pid': pid, 'window_id': owned_window(pid)}
        self.call('fixture-admit', tool='press_key', arguments=target)
        (self.work / 'form.json').write_text(json.dumps({
            's00000001:1': {'walk_order': 1, 'role': 'AXTextField', 'label': 'Name'},
            's00000001:2': {'walk_order': 2, 'role': 'AXTextField', 'subrole': 'AXSecureTextField'}}))
        secure = {'role': 'AXTextField', 'subrole': 'AXSecureTextField', 'focused': True}
        ordinary = {'role': 'AXTextField', 'focused': True}

        def send(key='a', row=None, **params):
            args = dict(target, key=key, **({'element_token': f's00000001:{row}'} if row else {}))
            reply = self.dispatch('press_key', args | params.pop('given', {}), workDir=str(self.work),
                                  **params)['result']
            return reply['reason'], reply['dispatched']

        def focus(*rows, **tree):
            (self.work / 'approval.json').write_text(json.dumps(dict(tree, elements=list(rows))))

        named = [send(row=row) for row in (2, 9, 1)]
        self.pids.append(json.loads((self.lifecycle() / 'driver.json').read_text())['pid'])
        self.assertEqual(named, [('secure_field', False), (None, True), (None, True)])
        focus(secure)
        self.assertEqual([send(), send('Tab'), send('BackSpace'), send(approvedCard='test-approval')],
                         [('secure_field', False)] * 4)
        focus({'role': 'AXTextField'}, truncated=True)
        self.assertEqual([send(), send(given={'fixture_focus': 'AXSecureTextField'}),
                          send(given={'fixture_focus': 'AXTextField'})],
                         [('target_read_incomplete', False), ('secure_field', False), (None, True)])
        focus({'role': 'AXTextField'}, past=600)
        self.assertEqual(send('w', given={'modifiers': ['cmd']}), (None, True))
        focus(secure, past=600)
        self.assertEqual(send(), ('secure_field', False))
        focus(ordinary)
        self.assertEqual(send(), (None, True))

        (self.work / 'moved.json').write_text(json.dumps({'elements': [secure]}))
        send(given={'repeatable': True, 'fixture_effect': 'refused', 'fixture_away': True,
                    'fixture_focus_moves': str(self.work / 'moved.json')})
        sent = [json.loads(line.split(' ', 2)[2]) for log in self.work.glob('log-*')
                for line in log.read_text().splitlines() if line.startswith('call press_key ')]
        self.assertEqual([call['delivery_mode'] for call in sent], ['background'] * 6)
        print('secure_refused=7 unread_refused=1 long_page_sent=1 sent=6 retried_into_secure=0')

    def form_window(self, fields):
        pid = finder()
        target = {'pid': pid, 'window_id': owned_window(pid)}
        self.call('fixture-admit', tool='set_value', arguments=target)
        (self.work / 'form.json').write_text(json.dumps({
            f's00000001:{row}': {'walk_order': row, 'role': 'AXTextField', **field}
            for row, field in enumerate(fields, 1)}))

        def send(tool, **arguments):
            return self.dispatch(tool, dict(target, **arguments), workDir=str(self.work))['result']

        return send

    def window_reads(self):
        lines = [line for log in self.work.glob('log-*') for line in log.read_text().splitlines()]
        return sum(line.startswith('call get_window_state ') for line in lines)

    def test_a_listed_input_reads_the_window_once_for_all_the_fields_it_was_shown(self):
        send = self.form_window([{}] * 20)
        send('get_window_state')
        self.pids.append(json.loads((self.lifecycle() / 'driver.json').read_text())['pid'])
        rows = [{'element_token': f's00000001:{row}', 'value': 'a'} for row in range(1, 21)]

        def reads_to_send(rows):
            before = self.window_reads()
            reply = send('listed_input', rows=rows)
            return reply['reason'], reply['dispatched'], self.window_reads() - before

        marker = self.root / 'desktop/shared-field-read.off'
        marker.touch()
        self.assertEqual(reads_to_send(rows), (None, True, 20))
        marker.unlink()
        self.assertEqual(reads_to_send(rows), (None, True, 1))
        unshown = rows[:1] + [{'element_token': 's00000002:1', 'value': 'a'}]
        self.assertEqual(reads_to_send(unshown), (None, True, 2))
        missing = {'element_token': 's00000001:999', 'value': 'a'}
        self.assertEqual(reads_to_send([missing] + rows[:1]), (None, True, 2))
        self.assertEqual(reads_to_send(rows[:1] + [missing]), (None, True, 2))
        (self.work / 'form.json.cut').touch()
        self.assertEqual(reads_to_send(rows), (None, True, 20))
        looks = [json.loads(line.split(' ', 2)[2])
                 for log in self.work.glob('log-*') for line in log.read_text().splitlines()
                 if line.startswith('call get_window_state ') and 'locate' in line]
        self.assertEqual([(look['max_elements'], look.get('timeout_ms')) for look in looks[-20:]],
                         [(50000, 3000)] + [(600, None)] * 19)
        print('shown_fields=1_read unshown=sent missing_row=sent truncated_read=20_reads later_reads_capped=600')

    def test_an_input_that_names_no_session_is_checked_in_the_session_that_read_the_window(self):
        send = self.form_window([{}, {'subrole': 'AXSecureTextField'}])
        send('get_window_state', session='worker')
        self.pids.append(json.loads((self.lifecycle() / 'driver.json').read_text())['pid'])
        reply = send('listed_input', rows=[{'element_token': 's00000001:1', 'value': 'a'}])
        self.assertEqual((reply['reason'], reply['dispatched']), (None, True), reply)
        reply = send('click', element_token='s00000001:1')
        self.assertEqual((reply['reason'], reply['dispatched']), (None, True), reply)
        reply = send('listed_input', rows=[{'element_token': 's00000001:2', 'value': 'a'}])
        self.assertEqual((reply['reason'], reply['dispatched']), ('secure_field', False), reply)
        print('no_session=sent secure=refused')

    def test_a_control_deep_in_a_long_page_is_found_and_checked(self):
        send = self.form_window([{'role': 'AXButton', 'label': 'Continue'}])
        (self.work / 'form.json').write_text(json.dumps({
            f's00000001:{row}': {'walk_order': row, **field} for row, field in (
                (1, {'role': 'AXButton', 'label': 'Continue'}), (827, {'role': 'AXButton', 'label': 'Next'}),
                (828, {'role': 'AXTextField', 'subrole': 'AXSecureTextField'}),
                (829, {'role': 'AXButton', 'label': 'Pay'}), (830, {'role': 'AXButton', 'label': 'Confirm'}))}))
        send('get_window_state', session='worker')
        self.pids.append(json.loads((self.lifecycle() / 'driver.json').read_text())['pid'])
        for tool, row, extra, reason in (('click', 827, {}, None), ('click', 829, {}, 'action_needs_card'),
                                         ('set_value', 828, {'value': 'a'}, 'secure_field')):
            with self.subTest(tool=tool, row=row):
                reply = send(tool, element_token=f's00000001:{row}', **extra)
                self.assertEqual((reply['reason'], reply['dispatched']), (reason, reason is None), reply)
        before = self.window_reads()
        send('click', element_token='s00000001:827')
        deep, before = self.window_reads() - before, self.window_reads()
        send('click', element_token='s00000001:1')
        near = self.window_reads() - before
        self.assertEqual((deep, near), (2, 1))
        failed = self.work / 'form.json.fail-once'
        failed.touch()
        reply = send('click', element_token='s00000001:827')
        self.assertEqual((reply['reason'], reply['dispatched'], failed.exists()), (None, True, False), reply)
        lost = self.work / 'form.json.lose-second'
        lost.touch()
        reply = send('click', element_token='s00000001:1')
        self.assertEqual((reply['reason'], reply['dispatched'], lost.exists()), (None, True, False), reply)
        (self.work / 'form.json.cut').touch()
        for tool, row, extra, reason in (('click', 827, {}, None), ('click', 829, {}, 'action_needs_card'),
                                         ('click', 830, {}, 'target_read_incomplete'), ('click', 1, {}, None)):
            with self.subTest(cut=tool, row=row):
                reply = send(tool, element_token=f's00000001:{row}', **extra)
                self.assertEqual((reply['reason'], reply['dispatched']), (reason, reason is None), reply)
        print(f'deep=sent pay=card secure=refused cut=sent confirm=refused reads_deep={deep} reads_near={near}')

    def test_a_finishing_button_near_the_top_of_a_long_page_is_judged_on_all_of_it(self):
        send = self.form_window([{'role': 'AXButton', 'label': 'Confirm'}])
        rows = json.loads((self.work / 'form.json').read_text())
        rows['s00000001:827'] = {'walk_order': 827, 'role': 'AXStaticText', 'label': 'Amount due $4.00'}
        (self.work / 'form.json').write_text(json.dumps(rows))
        send('get_window_state', session='worker')
        self.pids.append(json.loads((self.lifecycle() / 'driver.json').read_text())['pid'])
        reply = send('click', element_token='s00000001:1')
        self.assertEqual((reply['reason'], reply['dispatched']), ('action_needs_card', False), reply)
        rows['s00000001:827']['label'] = 'Thank you'
        (self.work / 'form.json').write_text(json.dumps(rows))
        reply = send('click', element_token='s00000001:1')
        self.assertEqual((reply['reason'], reply['dispatched']), (None, True), reply)
        print('amount_past_limit=card no_amount=sent')

    def test_a_field_missing_from_a_cut_read_is_not_filled(self):
        send = self.form_window([{}])
        send('get_window_state')
        self.pids.append(json.loads((self.lifecycle() / 'driver.json').read_text())['pid'])
        (self.work / 'form.json.cut').touch()
        reply = send('set_value', element_token='s00000001:9', value='a')
        self.assertEqual((reply['reason'], reply['dispatched']), ('target_read_incomplete', False), reply)
        print('cut_missing=refused')

    def test_a_click_whose_target_a_read_misses_is_refused_only_on_a_page_that_pays(self):
        send = self.form_window([{'role': 'AXButton', 'label': 'Continue'}])
        shown = send('get_window_state', session='worker')
        self.pids.append(json.loads((self.lifecycle() / 'driver.json').read_text())['pid'])
        token = shown['structuredContent']['elements'][0]['element_token']
        (self.work / 'form.json').write_text('{}')
        ordinary = send('click', element_token=token)
        (self.work / 'form.json').write_text(json.dumps({
            's00000001:7': {'walk_order': 7, 'role': 'AXButton', 'label': 'Pay $4.00'}}))
        limit = self.work / 'form.json.cut'
        limit.touch()

        incomplete = send('click', element_token=token)
        limit.unlink()
        missing = send('click', element_token=token)
        self.assertEqual((ordinary['reason'], ordinary['dispatched']), (None, True), ordinary)
        self.assertEqual((missing['reason'], missing['dispatched']), ('target_unverified', False))
        self.assertEqual((incomplete['reason'], incomplete['dispatched']), ('target_read_incomplete', False))
        notice = incomplete['content'][0]['text']
        self.assertIn('fresh element token', notice)
        self.assertIn('ask the human', notice)
        clicks = sum(line.startswith('call click ') for log in self.work.glob('log-*')
                     for line in log.read_text().splitlines())
        self.assertEqual(clicks, 1)
        print('ordinary=sent pays_incomplete=explained pays_missing=refused')

    def test_a_click_binds_the_first_checked_control_before_a_swap(self):
        pid = finder()
        window = owned_window(pid)
        target = {'pid': pid, 'window_id': window}
        self.call('fixture-admit', tool='click', arguments=target)
        self.dispatch('get_window_state', dict(target, fixture_frame=True), workDir=str(self.work))
        self.pids.append(json.loads((self.lifecycle() / 'driver.json').read_text())['pid'])
        (self.work / 'swap-control').touch()
        reply = self.dispatch('click', dict(target, x=400, y=200), workDir=str(self.work))['result']
        self.assertTrue(reply['dispatched'], reply)
        log = next(self.work.glob('log-*')).read_text().splitlines()
        clicks = [json.loads(line[len('call click '):]) for line in log if line.startswith('call click ')]
        self.assertEqual(reply['structuredContent']['host_click'], 'checked_control')
        self.assertEqual([c['element_token'] for c in clicks], ['s00000009:4'])
        self.assertEqual(clicks[0]['session'], 'hyperneo-aim')
        self.assertFalse({'x', 'y'}.intersection(clicks[0]))
        second = self.dispatch('click', dict(target, x=400, y=200), workDir=str(self.work))['result']
        self.assertEqual((second['reason'], second['dispatched']), ('action_needs_card', False), second)
        print('first_click_bound=1 second_click_refused=1')

    def test_only_an_input_that_pays_needs_a_card(self):
        pid = finder()
        window = owned_window(pid)
        target = {'pid': pid, 'window_id': window}
        for tool in ('click', 'double_click', 'press_key', 'type_text', 'set_value'):
            self.call('fixture-admit', tool=tool, arguments=target)

        def send(tool, args, **params):
            return self.dispatch(tool, {**target, **args}, workDir=str(self.work), **params)['result']

        send('get_window_state', {'fixture_frame': True})
        tree = {'located': 4, 'elements': [
            {'role': 'AXButton', 'label': '立即购买', 'walk_order': 4, 'element_token': 's00000009:4',
             'frame': {'x': 200, 'y': 130, 'w': 200, 'h': 30}},
            {'role': 'AXLink', 'label': 'Next', 'walk_order': 5, 'element_token': 's00000009:5',
             'frame': {'x': 500, 'y': 300, 'w': 100, 'h': 20}},
            {'role': 'AXTextArea', 'label': 'Draft', 'walk_order': 6, 'element_token': 's00000009:6'},
            {'role': 'AXGroup', 'walk_order': 7, 'focused': True},
        ]}

        def focus(row=None):
            tree['elements'][3:] = [dict(row, walk_order=7, focused=True)] if row else []
            (self.work / 'approval.json').write_text(json.dumps(tree))

        focus({'role': 'AXGroup'})
        pay = {'default': {'label': 'Pay $4.00'}}
        needs_card = [
            ('click', {'x': 400, 'y': 230}),
            ('click', {'element_token': 's00000001:4'}),
            ('press_key', {'key': 'Space', 'element_token': 's00000001:4'}),
            ('press_key', {'key': 'Return', 'fixture_key': pay}),
            ('type_text', {'text': 'hello\r\n', 'fixture_key': pay}),
            ('double_click', {'x': 900, 'y': 520, 'fixture_point': {'role': 'AXButton', 'title': 'Place order'}}),
        ]
        for tool, args in needs_card:
            result = send(tool, args)
            self.assertEqual((result['reason'], result['dispatched']), ('action_needs_card', False), result)
        for tool, args in needs_card[1:]:
            self.assertTrue(send(tool, args, workerPays=True)['dispatched'], (tool, args))
        tree['located'] = 5
        focus({'role': 'AXGroup'})
        result = send('click', {'element_token': 's00000001:5'}, effect='payment')
        self.assertEqual((result['reason'], result['commitment']['card']), ('action_needs_card', 'payment'), result)
        self.assertTrue(send('get_window_state', {}, effect='account')['dispatched'])
        ordinary = [
            ('click', {'x': 900, 'y': 520}),
            ('double_click', {'x': 900, 'y': 520, 'fixture_point': {'role': 'AXButton', 'title': 'Delete'}}),
            ('double_click', {'x': 900, 'y': 520, 'fixture_point': {'role': 'AXButton', 'title': 'Submit'}}),
            ('type_text', {'text': 'hello'}),
            ('type_text', {'text': 'https://example.com\n'}),
            ('press_key', {'key': 'Return'}),
            ('press_key', {'key': 'Space'}),
            ('set_value', {'element_token': 's00000001:6', 'value': 'hello\nworld'}),
        ]
        for tool, args in ordinary:
            result = send(tool, args)
            self.assertTrue(result['dispatched'], (tool, args, result))
        tree['located'] = 4
        focus({'role': 'AXGroup'})
        press = {'element_token': 's00000001:4'}
        self.assertEqual(send('click', press, approvedCard='test-approval')['reason'], 'action_needs_card')
        self.assertEqual(send('click', press, approvedCard='test-approval', cardKind='delete')['reason'], 'action_needs_card')
        self.assertTrue(send('click', press, approvedCard='test-approval', cardKind='payment')['dispatched'])
        code = {'text': '123456', 'element_token': 's00000001:6'}
        stated = send('type_text', code, effect='payment')
        self.assertEqual((stated['reason'], stated['commitment']['card']), ('action_needs_card', 'payment'), stated)
        self.assertTrue(send('type_text', code)['dispatched'])
        focus()
        for tool, args in [('press_key', {'key': 'Space'}), ('press_key', {'key': 'Return'}), ('type_text', {'text': 'a\n'})]:
            unknown = send(tool, args)
            self.assertEqual((unknown['reason'], unknown['dispatched']), ('target_unverified', False), unknown)
        focus({'role': 'AXGroup'})
        self.assertTrue(send('double_click', {'x': 900, 'y': 520, 'fixture_point': 'unreadable'})['dispatched'])
        for tool, args in [('press_key', {'key': 'Return', 'fixture_key': {'default': 'unreadable'}}),
                           ('double_click', {'x': 20, 'y': 20, 'fixture_point': 'unreadable'})]:
            unread = send(tool, args)
            self.assertEqual((unread['reason'], unread['dispatched']), ('target_unverified', False), unread)
        (self.work / 'read-fails').touch()
        for tool, args in [('press_key', {'key': 'Return'}), ('double_click', {'x': 900, 'y': 520})]:
            unread = send(tool, args)
            self.assertEqual((unread['reason'], unread['dispatched']), ('target_unverified', False), unread)
        print('paying_inputs_refused=7 worker_pays_dispatched=5 ordinary_inputs_dispatched=7 approved_inputs_dispatched=1 unread_inputs_refused=4 unfocused_keys_refused=3 stated_code=card')

    def test_a_suggestion_clipped_by_its_popup_is_not_pressed_from_its_point(self):
        pid = finder()
        window = owned_window(pid)
        target = {'pid': pid, 'window_id': window}
        self.call('fixture-admit', tool='click', arguments=target)
        self.dispatch('get_window_state', {**target, 'fixture_frame': True}, workDir=str(self.work))

        def suggestion(index, y):
            return {'role': 'AXButton', 'label': f'Card {index}', 'walk_order': index,
                    'element_index': index, 'parent_index': 1, 'element_token': f's00000009:{index}',
                    'frame': {'x': 300, 'y': y, 'w': 200, 'h': 30}}

        (self.work / 'approval.json').write_text(json.dumps({'located': 2, 'elements': [
            {'role': 'AXWebArea', 'walk_order': 1, 'element_index': 1, 'element_token': 's00000009:1',
             'frame': {'x': 300, 'y': 200, 'w': 200, 'h': 60}},
            suggestion(2, 210), suggestion(3, 270)]}))

        def click(args):
            return self.dispatch('click', {**target, **args}, workDir=str(self.work))['result']

        shown = click({'element_token': 's00000001:2'})
        (self.work / 'approval.json').write_text(json.dumps({**json.loads(
            (self.work / 'approval.json').read_text()), 'located': 3}))
        hidden = click({'element_token': 's00000001:3'})
        aimed = click({'x': 600, 'y': 470})
        self.assertTrue(shown['dispatched'], shown)
        for result in (hidden, aimed):
            self.assertTrue(result['dispatched'], result)
        home = next(self.work.glob('d-*'))
        clicks = lambda: [line for line in (home.parent / f'log-{home.name}').read_text().splitlines()
                          if line.startswith('call click ') and ':3"' in line]
        self.assertEqual(len(clicks()), 1)
        tree = json.loads((self.work / 'approval.json').read_text())
        tree['elements'][2]['actions'] = ['AXPress']
        (self.work / 'approval.json').write_text(json.dumps(tree))
        for args in ({'element_token': 's00000001:3'}, {'x': 600, 'y': 470}):
            result = click(args)
            self.assertTrue(result['dispatched'], result)
        self.assertEqual(len(clicks()), 3)
        print('visible=sent clipped_by_name=sent clipped_at_point=clicked_at_point')

    def test_a_click_binds_controls_and_preserves_field_coordinates(self):
        pid = finder()
        window = owned_window(pid)
        self.call('fixture-admit', tool='click', arguments={'pid': pid, 'window_id': window})
        self.dispatch('get_window_state', {'pid': pid, 'window_id': window, 'fixture_frame': True},
                      workDir=str(self.work))
        self.pids.append(json.loads((self.lifecycle() / 'driver.json').read_text())['pid'])

        def click(x, y):
            reply = self.dispatch('click', {'pid': pid, 'window_id': window, 'x': x, 'y': y},
                                  workDir=str(self.work))['result']
            self.assertTrue(reply['dispatched'], reply)
            home = next(self.work.glob('d-*'))
            return [json.loads(line[len('call click '):])
                    for line in (home.parent / f'log-{home.name}').read_text().splitlines()
                    if line.startswith('call click ')][-1]

        self.assertEqual(click(400, 730), {'pid': pid, 'window_id': window, 'x': 400, 'y': 730,
                                           'delivery_mode': 'background'})
        self.assertEqual(click(900, 520), {'pid': pid, 'window_id': window, 'element_token': 's00000009:5',
                                           'session': 'hyperneo-aim', 'delivery_mode': 'background'})
        print('on_control=bound in_field=unchanged')

    def test_a_refused_pixel_retries_only_at_a_clear_point(self):
        pid = finder()
        window = owned_window(pid)
        target = dict(pid=pid, window_id=window)
        self.call('fixture-admit', tool='click', arguments=target)
        self.dispatch('get_window_state', dict(target, fixture_frame=True), workDir=str(self.work))
        self.pids.append(json.loads((self.lifecycle() / 'driver.json').read_text())['pid'])
        folder = self.root / 'desktop'
        retry_off = folder / 'foreground-retry.off'
        miss = {'isError': True, 'structuredContent': {'code': 'background_unavailable'},
                'content': [{'type': 'text', 'text': 'Background PX focus is unavailable at the requested point.'}]}
        host = dict(target, z_index=1, layer=0, is_on_screen=True,
                    bounds=dict(x=100, y=50, width=800, height=600))
        popup = dict(host, window_id=window + 1, z_index=2, title='')
        other = dict(popup, pid=pid + 1)
        listing = self.work / 'windows.json'
        listing.write_text(json.dumps([host]))
        log = next(self.work.glob('log-*'))

        def check(expected, away=True):
            start = len(log.read_text())
            args = dict(target, x=400, y=730, fixture_away=away, fixture_result=miss)
            reply = self.dispatch('click', args, workDir=str(self.work))['result']
            calls = [json.loads(line.split(' ', 2)[2]) for line in log.read_text()[start:].splitlines()
                     if line.startswith('call click ')]
            self.assertEqual([call['delivery_mode'] for call in calls], expected, reply)
            result = reply['structuredContent']
            self.assertNotIn('host_click', result)
            self.assertEqual(result.get('host_foreground_retry', False), len(expected) == 2)

        once = ['background']
        check(once)
        miss['structuredContent']['effect'] = 'refused'
        retry_off.touch()
        check(once)
        retry_off.unlink()
        for cover in (other, dict(popup, title='Preferences')):
            listing.write_text(json.dumps([host, cover]))
            check(once)
        twice = ['background', 'foreground']
        for windows in ([host], [host, popup]):
            listing.write_text(json.dumps(windows))
            check(twice)
            check(twice, away=False)
        miss['structuredContent'].update(code='target_occluded', pid=pid, escalation={'target': 'foreground'})
        check(twice, away=False)
        del miss['structuredContent']['escalation']
        check(once)
        miss['structuredContent'].update(code='background_unavailable', effect='unverifiable')
        check(once)
        print('clear_retries=2 own_menu_retries=3 other_app_retries=0 unknown_retries=0')

    def test_a_modal_panel_blocks_only_the_covered_point(self):
        pid = finder()
        window = owned_window(pid)
        target = {'pid': pid, 'window_id': window}
        self.call('fixture-admit', tool='click', arguments=target)
        self.dispatch('get_window_state', dict(target, fixture_frame=True), workDir=str(self.work))
        self.pids.append(json.loads((self.lifecycle() / 'driver.json').read_text())['pid'])
        (self.work / 'windows.json').write_text(json.dumps([
            dict(target, layer=0, z_index=4, is_on_screen=True,
                 bounds={'x': 100, 'y': 50, 'width': 800, 'height': 600}),
            dict(pid=pid + 1, window_id=window + 1, layer=8, z_index=5, is_on_screen=True,
                 title='Private panel', bounds={'x': 450, 'y': 240, 'width': 100, 'height': 80})]))

        def click(x):
            return self.dispatch('click', dict(target, x=x, y=440, fixture_effect='refused',
                                                fixture_away=True), workDir=str(self.work))['result']

        refused = click(800)
        self.assertIn('panel', refused['structuredContent']['hint'])
        self.assertIn('panel', json.dumps(refused['content']))
        self.assertNotIn('Private panel', json.dumps(refused))
        self.assertEqual(click(680)['structuredContent']['delivery']['mode'], 'foreground')
        home = next(self.work.glob('d-*'))
        calls = [json.loads(line[len('call click '):])
                 for line in (home.parent / f'log-{home.name}').read_text().splitlines()
                 if line.startswith('call click ')]
        self.assertEqual([(c['x'], c['delivery_mode']) for c in calls],
                         [(800, 'background'), (680, 'background'), (680, 'foreground')])
        print('covered_retries=0 clear_retries=1 panel_details=0')

    def test_a_foreground_click_never_lands_on_a_covering_window(self):
        pid = finder()
        window = owned_window(pid)
        target = {'pid': pid, 'window_id': window}
        self.call('fixture-admit', tool='click', arguments=target)
        self.dispatch('get_window_state', dict(target, fixture_frame=True), workDir=str(self.work))
        self.pids.append(json.loads((self.lifecycle() / 'driver.json').read_text())['pid'])
        (self.work / 'windows.json').write_text(json.dumps([
            dict(target, layer=0, z_index=4, is_on_screen=True,
                 bounds={'x': 100, 'y': 50, 'width': 800, 'height': 600}),
            dict(pid=pid + 1, window_id=window + 1, layer=0, z_index=5, is_on_screen=True,
                 bounds={'x': 450, 'y': 240, 'width': 100, 'height': 80})]))

        def click(x):
            return self.dispatch('click', dict(target, x=x, y=440, delivery_mode='foreground'),
                                 workDir=str(self.work))['result']

        self.assertTrue(click(800)['dispatched'])
        self.assertTrue(click(680)['dispatched'])
        home = next(self.work.glob('d-*'))
        calls = [json.loads(line[len('call click '):])
                 for line in (home.parent / f'log-{home.name}').read_text().splitlines()
                 if line.startswith('call click ')]
        self.assertEqual([(c['x'], c['delivery_mode']) for c in calls], [(800, 'background'), (680, 'foreground')])

    def test_a_foreground_click_checks_the_menu_it_lands_on(self):
        pid = finder()
        window = owned_window(pid)
        target = {'pid': pid, 'window_id': window}
        self.call('fixture-admit', tool='click', arguments=target)
        self.dispatch('get_window_state', dict(target, fixture_frame=True), workDir=str(self.work))
        (self.work / 'windows.json').write_text(json.dumps([
            dict(target, layer=0, z_index=4, is_on_screen=True, title='Shop',
                 bounds={'x': 100, 'y': 50, 'width': 800, 'height': 600}),
            dict(target, window_id=window + 1, layer=0, z_index=5, is_on_screen=True, title='',
                 bounds={'x': 450, 'y': 240, 'width': 100, 'height': 80})]))
        pay = {'role': 'AXButton', 'label': 'Pay', 'sibling': True}
        for label, extra, reason in (('Pay', {'delivery_mode': 'foreground'}, 'action_needs_card'),
                                     ('Pay', {'fixture_effect': 'refused'}, 'driver_error'),
                                     ('Pay', {}, None), ('Help', {'delivery_mode': 'foreground'}, None)):
            with self.subTest(label=label, extra=extra):
                reply = self.dispatch('click', dict(target, x=800, y=440, fixture_point=dict(pay, label=label), **extra),
                                      workDir=str(self.work))['result']
                self.assertEqual(reply['reason'], reason, reply)
        home = next(self.work.glob('d-*'))
        calls = [json.loads(line[len('call click '):]) for line in
                 (home.parent / f'log-{home.name}').read_text().splitlines() if line.startswith('call click ')]
        self.assertEqual([call['delivery_mode'] for call in calls], ['background', 'background', 'foreground'])

    def test_a_browser_button_without_a_press_is_clicked_at_its_point(self):
        pid = finder()
        window = owned_window(pid)
        self.call('fixture-admit', tool='click', arguments={'pid': pid, 'window_id': window})
        self.dispatch('get_window_state', {'pid': pid, 'window_id': window, 'fixture_frame': True},
                      workDir=str(self.work))
        self.pids.append(json.loads((self.lifecycle() / 'driver.json').read_text())['pid'])
        (self.work / 'browser-aim').touch()

        def click(x, y, **arguments):
            reply = self.dispatch('click', {'pid': pid, 'window_id': window, 'x': x, 'y': y, **arguments},
                                  workDir=str(self.work))['result']
            home = next(self.work.glob('d-*'))
            return reply, [json.loads(line[len('call click '):])
                           for line in (home.parent / f'log-{home.name}').read_text().splitlines()
                           if line.startswith('call click ')]

        reply, calls = click(1150, 50)
        self.assertEqual(calls[-1], {'pid': pid, 'window_id': window, 'element_token': 's00000009:7',
                                     'session': 'hyperneo-aim', 'delivery_mode': 'background'})
        before = len(calls)
        reply, calls = click(1230, 50)
        self.assertEqual(calls[before:], [{'pid': pid, 'window_id': window, 'x': 1230, 'y': 50,
                                           'delivery_mode': 'background'}], reply)
        safari = {'window_id': window, 'pid': pid, 'layer': 0, 'z_index': 9, 'is_on_screen': True,
                  'bounds': {'x': 100, 'y': 50, 'width': 800, 'height': 600}}
        cover = {'window_id': window + 1, 'pid': pid + 1, 'layer': 0, 'z_index': 12, 'is_on_screen': True,
                 'bounds': {'x': 600, 'y': 40, 'width': 300, 'height': 200}}
        (self.work / 'windows.json').write_text(json.dumps([cover, safari]))
        before = len(calls)
        reply, calls = click(1230, 50, fixture_effect='refused')
        self.assertEqual([call['delivery_mode'] for call in calls[before:]], ['background'], calls)
        self.assertIn('did not bring the window forward', json.dumps(reply.get('content')), reply)
        self.dispatch('double_click', {'pid': pid, 'window_id': window, 'x': 1230, 'y': 50,
                                       'fixture_effect': 'refused', 'fixture_away': True}, workDir=str(self.work))
        home = next(self.work.glob('d-*'))
        presses = [json.loads(line[len('call click '):])
                   for line in (home.parent / f'log-{home.name}').read_text().splitlines()
                   if line.startswith('call click ')]
        self.assertEqual([press['delivery_mode'] for press in presses if press.get('count') == 2],
                         ['background'])
        self.dispatch('drag', {'pid': pid, 'window_id': window, 'from_x': 200, 'from_y': 700, 'to_x': 1230,
                               'to_y': 50, 'fixture_effect': 'refused', 'fixture_away': True}, workDir=str(self.work))
        drags = [line for line in (home.parent / f'log-{home.name}').read_text().splitlines()
                 if line.startswith('call drag ')]
        self.assertEqual([json.loads(line[len('call drag '):])['delivery_mode'] for line in drags], ['background'])
        cover['bounds']['x'] = 750
        (self.work / 'windows.json').write_text(json.dumps([cover, safari]))
        before = len(presses)
        reply, calls = click(1230, 50, fixture_effect='refused')
        self.assertEqual([call['delivery_mode'] for call in calls[before:]], ['background', 'foreground'], calls)
        print('pressless_toolbar_button=clicked covered=kept_behind uncovered=foreground')

    def test_right_click_and_zoom_reach_the_driver_as_a_click_and_a_cropped_read(self):
        pid = finder()
        target = {'pid': pid, 'window_id': owned_window(pid)}
        corners = {'x1': 100, 'y1': 100, 'x2': 200, 'y2': 150}
        self.call('fixture-admit', tool='click', arguments=target)
        early = self.dispatch('zoom', dict(target, **corners), workDir=str(self.work))['result']
        self.assertEqual((early['reason'], early['dispatched']), ('screenshot_context_missing', False), early)
        self.dispatch('get_window_state', dict(target, fixture_frame=True), workDir=str(self.work))
        self.pids.append(json.loads((self.lifecycle() / 'driver.json').read_text())['pid'])
        self.assertTrue(self.dispatch('right_click', dict(target, x=400, y=230), workDir=str(self.work))['result']['dispatched'])
        zoomed = self.dispatch('zoom', dict(target, **corners), workDir=str(self.work))['result']
        self.assertEqual((zoomed['dispatched'], zoomed['content'], zoomed.get('structuredContent')), (True, [], None), zoomed)
        home = next(self.work.glob('d-*'))
        log = (home.parent / f'log-{home.name}').read_text().splitlines()
        calls = [line.split(' ', 2) for line in log if line.startswith('call ')]
        self.assertFalse([name for _, name, _ in calls if name in ('right_click', 'zoom')])
        self.assertEqual([json.loads(args).get('button') for _, name, args in calls if name == 'click'], ['right'])
        reads = [json.loads(args) for _, name, args in calls if name == 'get_window_state']
        self.assertEqual([read['region'] for read in reads if read.get('session') == 'hyperneo-zoom'],
                         [{'x': 80.0, 'y': 90.0, 'width': 140.0, 'height': 70.0}])
        (self.work / 'lock-zoom').touch()
        locked = self.dispatch('zoom', dict(target, **corners), workDir=str(self.work))['result']
        self.assertEqual(locked['reason'], 'screen_locked', locked)

    def test_raise_requires_a_granted_window_and_reports_exact_focus(self):
        pid = finder()
        window = owned_window(pid)
        target = {'pid': pid, 'window_id': window}
        tool = 'bring_to_front'

        def send(args, **params):
            return self.dispatch(tool, args, workDir=str(self.work), **params)['result']

        self.assertEqual(send({'pid': pid})['reason'], 'target_unverified')
        self.assertEqual(send({'window_id': window})['reason'], 'target_unverified')
        dock = int(subprocess.check_output(['/usr/bin/pgrep', '-x', 'Dock']).split()[0])
        self.assertEqual(send(dict(target, pid=dock))['reason'], 'target_mismatch')
        self.assertEqual(send(target, apps=[])['reason'], 'app_not_in_todo_scope')
        self.assertFalse(send(target)['dispatched'])
        self.call('fixture-admit', tool='click', arguments=target)
        args = target
        reply = send(args)
        self.assertTrue(reply['dispatched'], reply)
        self.pids.append(json.loads((self.lifecycle() / 'driver.json').read_text())['pid'])
        self.assertTrue(reply['structuredContent']['activated'])
        self.assertEqual(reply['structuredContent']['frontmost'], target)
        sibling = send(dict(args, fixture_sibling=True))
        self.assertEqual(sibling['reason'], 'driver_error')
        self.assertFalse(sibling['structuredContent']['activated'])
        self.assertIsNone(sibling['structuredContent']['frontmost'])
        obstructed = send(dict(args, fixture_obstructed=True))
        self.assertFalse(obstructed['structuredContent']['activated'], obstructed)
        missing = send(dict(args, fixture_unavailable=True))
        self.assertIn('bring_to_front_unavailable', json.dumps(missing))
        self.assertNotIn('hint', json.dumps(missing))
        print('raise=exact sibling=unverified unavailable=explicit')

    def test_a_stop_during_the_focus_read_prevents_the_raise(self):
        pid = finder()
        reading = self.work / 'reading-focus'
        args = dict(pid=pid, window_id=owned_window(pid), key='Down', fixture_away=True,
                    fixture_focus_read=str(reading))
        self.call('fixture-admit', tool='press_key', arguments=args)
        with ThreadPoolExecutor(max_workers=1) as pool:
            pending = pool.submit(self.dispatch, 'press_key', args, workDir=str(self.work), callId='stop-focus')
            wait_until(reading.exists)
            self.cancel_turn('stop-focus')
            self.assert_turn_stopped(pending.result(timeout=10)['result'])
        log = next(self.work.glob('log-*')).read_text()
        self.assertNotIn('call bring_to_front ', log)
        self.assertNotIn('call press_key ', log)

    def test_a_late_key_preflight_retires_the_driver(self):
        pid = finder()
        args = dict(pid=pid, window_id=owned_window(pid), key='Down')
        self.call('fixture-admit', tool='press_key', arguments=args)
        for tool in ('bring_to_front', 'list_windows'):
            for fault, reason in [('hold-', 'desktop_timeout'), ('bad-', 'driver_error')]:
                with self.subTest(tool=tool, fault=fault):
                    marker = self.work / (fault + tool)
                    previous = set(self.work.glob('log-*'))
                    marker.touch()
                    reply = self.dispatch('press_key', dict(args, fixture_away=tool == 'bring_to_front'),
                                          workDir=str(self.work))['result']
                    marker.unlink()
                    current, = set(self.work.glob('log-*')) - previous
                    log = current.read_text()
                    self.assertIn('call ' + tool + ' ', log)
                    self.assertNotIn('call press_key ', log)
                    self.assertEqual((reply['reason'], reply['dispatched']), (reason, False), reply)
                    self.assertFalse(alive(json.loads((self.lifecycle() / 'driver.json').read_text())['pid']))

    def test_a_click_near_or_over_a_payment_button_still_needs_a_card(self):
        pid = finder()
        window = owned_window(pid)
        target = {'pid': pid, 'window_id': window}
        self.call('fixture-admit', tool='click', arguments=target)
        self.dispatch('get_window_state', {**target, 'fixture_frame': True}, workDir=str(self.work))
        (self.work / 'windows.json').write_text(json.dumps([
            {**target, 'layer': 0, 'z_index': 4, 'is_on_screen': True,
             'bounds': {'x': 100, 'y': 50, 'width': 800, 'height': 600}}]))
        row = lambda index, label: {'role': 'AXButton', 'label': label, 'walk_order': index, 'element_index': index,
                                    'element_token': f's00000009:{index}', 'actions': ['AXPress'],
                                    'frame': {'x': 300, 'y': 210, 'w': 200, 'h': 30}}
        for labels, y, reason in ((['Pay'], 400, 'action_needs_card'), (['Pay', 'Help'], 350, 'action_needs_card'),
                                  (['Help', 'Pay'], 350, 'action_needs_card'), (['Terms', 'Help'], 350, None)):
            (self.work / 'approval.json').write_text(json.dumps(
                {'elements': [row(index, label) for index, label in enumerate(labels, 1)]}))
            for mode in ({}, {'delivery_mode': 'foreground'}):
                with self.subTest(labels=labels, mode=mode):
                    reply = self.dispatch('click', {**target, 'x': 600, 'y': y, **mode},
                                          workDir=str(self.work))['result']
                    self.assertEqual((reply['reason'], reply['dispatched']), (reason, reason is None), reply)

    def test_a_raise_changes_the_key_target_before_dispatch(self):
        pid = finder()
        target = dict(pid=pid, window_id=owned_window(pid))
        for tool in ('get_window_state', 'press_key'):
            self.call('fixture-admit', tool=tool, arguments=target)
        self.dispatch('get_window_state', dict(target, fixture_frame=True), workDir=str(self.work))
        for reason, key, row in [
            ('secure_field', 'Down', {'role': 'AXTextField', 'subrole': 'AXSecureTextField'}),
            ('action_needs_card', 'Space', {'role': 'AXButton', 'label': 'Pay'}),
        ]:
            with self.subTest(reason=reason):
                (self.work / 'ui-stable').touch()
                (self.work / 'approval.json').write_text(json.dumps({'elements': []}))
                (self.work / 'on-raise.json').write_text(json.dumps({'elements': [dict(row, focused=True)]}))
                args = dict(target, key=key, fixture_away=True)
                reply = self.dispatch('press_key', args, workDir=str(self.work))['result']
                self.assertFalse((self.work / 'on-raise.json').exists())
                self.assertEqual((reply['reason'], reply['dispatched']), (reason, False), reply)
        self.assertNotIn('call press_key ', next(self.work.glob('log-*')).read_text())

    def test_a_key_for_an_open_menu_brings_its_window_forward(self):
        pid = finder()
        window = owned_window(pid)
        target = {'pid': pid, 'window_id': window}
        self.call('fixture-admit', tool='press_key', arguments=target)
        host = {'window_id': window, 'pid': pid, 'layer': 0, 'z_index': 9, 'is_on_screen': True, 'title': 'Log in',
                'bounds': {'x': 100, 'y': 50, 'width': 800, 'height': 600}}
        menu = dict(host, window_id=window + 1, z_index=10, title='',
                    bounds={'x': 300, 'y': 400, 'width': 103, 'height': 38})
        listing = self.work / 'windows.json'
        seen = 0

        def press(key, **arguments):
            nonlocal seen
            reply = self.dispatch('press_key', {**target, 'key': key, **arguments},
                                  workDir=str(self.work))['result']
            home = next(self.work.glob('d-*'))
            calls = [line.split(' ', 2)[1] for line in (home.parent / f'log-{home.name}').read_text().splitlines()
                     if line.startswith(('call bring_to_front ', 'call press_key '))]
            calls, seen = calls[seen:], len(calls)
            return calls, reply

        listing.write_text(json.dumps([host, menu]))
        calls, reply = press('Down', fixture_away=True)
        self.pids.append(json.loads((self.lifecycle() / 'driver.json').read_text())['pid'])
        self.assertEqual(calls, ['bring_to_front', 'press_key'], reply)
        for key in ('Down', 'Return', 'numpad_enter', 'KP-Enter', 'NumPad Enter'):
            calls, reply = press(key)
            self.assertEqual((calls, reply['reason']), (['bring_to_front', 'press_key'], None), reply)
        for width in (800, 900):
            menu['bounds'].update(x=100, width=width)
            listing.write_text(json.dumps([host, menu]))
            calls, reply = press('Down')
            self.assertEqual((calls, reply['reason']), (['bring_to_front', 'press_key'], None), reply)
        outcome = self.work / 'raise-outcome'
        outcome.write_text('fixture_obstructed')
        calls, reply = press('Down')
        self.assertEqual((calls, reply['reason']), (['bring_to_front', 'press_key'], None), reply)
        outcome.write_text('fixture_unavailable')
        calls, reply = press('Down')
        self.assertEqual((calls, reply['reason'], reply['dispatched']),
                         (['bring_to_front'], 'window_not_raised', False), reply)
        outcome.unlink()
        for key in ('a', 'Escape'):
            self.assertEqual(press(key)[0], ['press_key'])
        listing.write_text(json.dumps(None))
        self.assertEqual(press('Down')[0], ['bring_to_front', 'press_key'])
        listing.write_text(json.dumps([host, dict(menu, is_on_screen=False)]))
        self.assertEqual(press('Return')[0], ['press_key'])
        print('away=raised_then_pressed menu_and_person=raised_then_pressed no_menu_and_person=background')

    def test_a_hidden_window_comes_forward_before_a_read_only_while_away(self):
        pid = finder()
        window = owned_window(pid)
        self.call('fixture-admit', tool='get_window_state', arguments={'pid': pid, 'window_id': window})
        target = {'window_id': window, 'pid': pid, 'layer': 0, 'z_index': 9, 'is_on_screen': True,
                  'bounds': {'x': 100, 'y': 50, 'width': 800, 'height': 600}}
        cover = {'window_id': window + 1, 'pid': pid + 1, 'layer': 0, 'z_index': 12, 'is_on_screen': True,
                 'bounds': {'x': 0, 'y': 0, 'width': 1000, 'height': 700}}

        def read(**arguments):
            reply = self.dispatch('get_window_state', {'pid': pid, 'window_id': window, **arguments},
                                  workDir=str(self.work))['result']
            self.assertTrue(reply['dispatched'], reply)
            home = next(self.work.glob('d-*'))
            return [line.split(' ', 2)[1] for line in (home.parent / f'log-{home.name}').read_text().splitlines()
                    if line.startswith(('call bring_to_front ', 'call get_window_state '))]

        (self.work / 'windows.json').write_text(json.dumps([cover, target]))
        calls = read(fixture_away=True)
        self.pids.append(json.loads((self.lifecycle() / 'driver.json').read_text())['pid'])
        self.assertEqual(calls, ['get_window_state'])
        (self.root / 'desktop/raise-hidden.on').touch()
        calls = read(fixture_away=True)
        self.assertEqual(calls, ['get_window_state', 'bring_to_front', 'get_window_state'])
        self.assertEqual(read(), calls + ['get_window_state'])
        cover['bounds']['width'] = 500
        (self.work / 'windows.json').write_text(json.dumps([cover, target]))
        before = read()
        self.assertEqual(read(fixture_away=True), before + ['get_window_state'])
        target.update(is_on_screen=False, on_current_space=False)
        (self.work / 'windows.json').write_text(json.dumps([target]))
        before = read()
        self.assertEqual(read(fixture_away=True), before + ['bring_to_front', 'get_window_state'])
        (self.root / 'desktop/raise-hidden.on').unlink()
        before = read()
        self.assertEqual(read(fixture_away=True), before + ['get_window_state'])
        print('hidden_and_away=raised_then_read person_present=read_behind partly_visible=read_behind '
              'other_space_and_away=raised_then_read')

    def test_a_stop_during_the_aim_read_sends_no_click(self):
        pid = finder()
        window = owned_window(pid)
        self.call('fixture-admit', tool='click', arguments={'pid': pid, 'window_id': window})
        self.dispatch('get_window_state', {'pid': pid, 'window_id': window, 'fixture_frame': True},
                      workDir=str(self.work))
        self.pids.append(json.loads((self.lifecycle() / 'driver.json').read_text())['pid'])
        (self.work / 'hold-aim').touch()
        with ThreadPoolExecutor(max_workers=1) as pool:
            pending = pool.submit(self.dispatch, 'click', {
                'pid': pid, 'window_id': window, 'x': 400, 'y': 230,
                'fixture_timeline': str(self.root / 'timeline')}, workDir=str(self.work), callId='stop-aim')
            wait_until((self.work / 'aim-reading').exists)
            self.cancel_turn('stop-aim')
            self.assert_turn_stopped(pending.result(timeout=10)['result'])
        home = next(self.work.glob('d-*'))
        log = (home.parent / f'log-{home.name}').read_text()
        self.assertNotIn('call click ', log)
        print('stop_during_aim_read=no_click')

    def test_a_coordinate_action_without_a_screenshot_frame_stays_in_the_background(self):
        pid = finder()
        window = owned_window(pid)
        self.call('fixture-admit', tool='double_click', arguments={'pid': pid, 'window_id': window})
        self.dispatch('double_click', {'pid': pid, 'window_id': window, 'x': 400, 'y': 230,
                                       'fixture_effect': 'refused', 'fixture_away': True}, workDir=str(self.work))
        self.pids.append(json.loads((self.lifecycle() / 'driver.json').read_text())['pid'])
        home = next(self.work.glob('d-*'))
        modes = [json.loads(line[len('call click '):])['delivery_mode']
                 for line in (home.parent / f'log-{home.name}').read_text().splitlines()
                 if line.startswith('call click ')]
        self.assertEqual(modes, ['background'], modes)
        print('no_screenshot_frame=no_foreground_retry')

    def test_a_stopped_turn_never_retries_in_the_foreground(self):
        pid = finder()
        self.call('fixture-admit', tool='click', arguments={'pid': pid})
        waiting = self.root / 'background'
        with ThreadPoolExecutor(max_workers=1) as pool:
            pending = pool.submit(self.dispatch, 'click', {
                'pid': pid, 'fixture_effect': 'refused', 'fixture_away': True,
                'fixture_background_wait': str(waiting), 'fixture_timeline': str(self.root / 'timeline')},
                workDir=str(self.work), callId='stop-retry')
            wait_until(waiting.exists)
            self.cancel_turn('stop-retry')
            reply = pending.result(timeout=10)['result']
        self.pids.append(json.loads((self.lifecycle() / 'driver.json').read_text())['pid'])
        home = next(self.work.glob('d-*'))
        modes = [json.loads(line[len('call click '):])['delivery_mode']
                 for line in (home.parent / f'log-{home.name}').read_text().splitlines()
                 if line.startswith('call click ')]
        self.assertEqual(modes, ['background'], modes)
        self.assertEqual((reply['dispatched'], reply['reason']), (True, 'driver_error'), reply)
        self.assertFalse((self.root / 'timeline').exists())
        print('stopped_turn=no_foreground_retry')

    def test_hints_name_only_tools_the_worker_has(self):
        pid = finder()
        self.call('fixture-admit', tool='click', arguments={'pid': pid})
        reply = self.dispatch('click', {'pid': pid, 'fixture_nudge': True}, workDir=str(self.work))['result']
        self.pids.append(json.loads((self.lifecycle() / 'driver.json').read_text())['pid'])
        self.assertEqual(reply['content'], [{'type': 'text', 'text': 'Clicked.'}], reply)
        self.assertEqual(reply['structuredContent'], {'effect': 'confirmed', 'delivery': {'mode': 'unknown'},
                                                        'frontmost': None}, reply)
        print('run_steps_hints=dropped')

    def test_busy_worker_returns_busy_instead_of_waiting_for_owner(self):
        pid = finder()
        self.call('fixture-admit', tool='click', arguments={'pid': pid})
        slow = self.work / 'slow'
        slow.mkdir()
        with ThreadPoolExecutor(max_workers=2) as pool:
            first = pool.submit(self.dispatch, 'click', {'pid': pid}, workDir=str(slow))
            wait_until(lambda: bool(list(slow.glob('d-*/d.starting'))))
            second = pool.submit(self.dispatch, 'click', {'pid': pid, 'fixture_deadline': True}, workDir=str(slow))
            try:
                reply = second.result(timeout=25)['result']
                self.assertEqual(reply['reason'], 'desktop_busy')
                self.assertFalse(reply['dispatched'])
            finally:
                for marker in slow.glob('d-*/d.starting'):
                    marker.with_suffix('.release').touch()
                first.result(timeout=15)
        print('busy_worker=desktop_busy no_second_input=1')

    def test_approved_click_expires_behind_busy_worker(self):
        pid = finder()
        self.call('fixture-admit', tool='click', arguments={'pid': pid})
        slow = self.work / 'slow'
        slow.mkdir()
        with ThreadPoolExecutor(max_workers=2) as pool:
            first = pool.submit(self.dispatch, 'click', {'pid': pid}, workDir=str(slow))
            wait_until(lambda: bool(list(slow.glob('d-*/d.starting'))))
            try:
                queued = pool.submit(self.dispatch, 'click', {'pid': pid}, workDir=str(slow),
                                     approvedCard='fixture', callId='confirmation',
                                     dispatchByMs=time.time_ns() // 1_000_000 + 300)
                reply = queued.result(timeout=5)['result']
                self.assertEqual((reply['decision'], reply['dispatched']), ('refused', False))
                self.assertFalse(first.done())
            finally:
                next(slow.glob('d-*/d.starting')).with_suffix('.release').touch()
            self.assertTrue(first.result(timeout=15)['result']['dispatched'])
        self.assertEqual(sum(p.read_text().count('call click ') for p in slow.glob('log-*')), 1)

    def test_slow_start_reports_expired_request_without_input(self):
        pid = finder()
        self.call('fixture-admit', tool='click', arguments={'pid': pid})
        slow = self.work / 'slow'
        slow.mkdir()
        with ThreadPoolExecutor(max_workers=1) as pool:
            pending = pool.submit(self.dispatch, 'click', {'pid': pid, 'fixture_deadline': True}, workDir=str(slow))
            wait_until(lambda: bool(list(slow.glob('d-*/d.starting'))))
            time.sleep(0.4)
            next(slow.glob('d-*/d.starting')).with_suffix('.release').touch()
            reply = pending.result(timeout=10)['result']
        self.assertEqual(reply['reason'], 'desktop_timeout')
        self.assertFalse(reply['dispatched'])
        self.assertNotIn('call click', ''.join(p.read_text() for p in slow.glob('log-*')))
        print('slow_start=desktop_timeout no_input=1')

    def test_saturated_host_refuses_instead_of_stalling(self):
        slow = self.work / 'slow'
        slow.mkdir()
        with ThreadPoolExecutor(max_workers=16) as pool:
            pending = [pool.submit(self.call, 'start', worker=f'w-{i}', workDir=str(slow))
                       for i in range(16)]
            try:
                wait_until(lambda: len(list(slow.glob('d-*/d.starting'))) == 16)
                with socket.socket(socket.AF_UNIX) as client:
                    client.settimeout(2)
                    client.connect(str(self.root / 'desktop/control.sock'))
                    client.sendall(b'{"action":"status","worker":"other"}\n')
                    reply = json.loads(client.makefile('rb').readline())
                    self.assertEqual(reply, {'ok': False, 'error': 'desktop_busy'})
                self.cancel_turn()
            finally:
                for marker in slow.glob('d-*/d.starting'):
                    marker.with_suffix('.release').touch()
                for future in pending:
                    result = future.result(timeout=15)
                    self.assertTrue(result['ok'], result)
                    self.pids.append(result['result']['pid'])
        print('saturated_host=desktop_busy turn_stop=accepted')

    def test_owner_approval_covers_all_actions_for_the_app(self):
        pid = finder()
        before = self.dialogs('mock-allow')
        for tool in ('click', 'type_text'):
            reply = self.dispatch(tool, {'pid': pid}, workDir=str(self.work))['result']
            self.assertTrue(reply['dispatched'], reply)
            self.assertIsNone(reply['reason'])
        self.assertEqual(self.dialogs(), before + 1)
        dock = int(subprocess.check_output(['/usr/bin/pgrep', '-x', 'Dock']).split()[0])
        self.dialogs('mock-deny')
        other = self.dispatch('click', {'pid': dock}, workDir=str(self.work))['result']
        self.assertEqual(other['reason'], 'owner_declined')
        self.assertEqual(self.dialogs(), before + 2)
        print('app_grant=one_dialog pointer_and_keyboard=dispatched')

    def test_allow_all_covers_other_apps_but_system_settings_still_asks(self):
        before = self.dialogs('mock-allow-all')
        first = self.dispatch('click', {'pid': finder()}, workDir=str(self.work))['result']
        self.assertTrue(first['dispatched'], first)
        self.assertEqual(self.dialogs('mock-deny'), before + 1)
        dock = int(subprocess.check_output(['/usr/bin/pgrep', '-x', 'Dock']).split()[0])
        second = self.dispatch('type_text', {'pid': dock}, workDir=str(self.work))['result']
        self.assertTrue(second['dispatched'], second)
        self.assertEqual(self.dialogs(), before + 1)

        guarded = self.resolve('launch_app', {'bundle_id': 'com.apple.systempreferences'}, action='resolve')
        self.assertEqual(guarded['reason'], 'owner_declined')
        self.assertEqual(self.dialogs(), before + 2)
        print('wildcard=shared_between_apps system_settings=asks_separately')

    def test_owner_decline_is_returned_to_the_original_dispatch(self):
        pid = finder()
        self.dialogs('mock-deny')
        reply = self.dispatch('click', {'pid': pid}, workDir=str(self.work))['result']
        self.assertEqual(reply['reason'], 'owner_declined')
        self.assertFalse(reply['dispatched'])
        print('owner_decline=returned no_driver_input=1')

    def test_owner_wait_is_bounded_and_window_listing_needs_no_target(self):
        pid = finder()
        self.dialogs('mock-hold')
        reply = self.dispatch('click', {'pid': pid}, workDir=str(self.work))['result']
        self.assertEqual(reply['reason'], 'waiting_for_owner')
        self.assertFalse(reply['dispatched'])
        self.dialogs('mock-allow')
        wait_until(lambda: 'value' in self.resolve('click', {'pid': pid}, action='resolve'))
        self.assertFalse(list(self.work.glob('d-*')))
        next_call = self.dispatch('click', {'pid': pid}, workDir=str(self.work))['result']
        self.assertTrue(next_call['dispatched'], next_call)
        listed = self.dispatch('list_windows', {}, workDir=str(self.work))['result']
        self.assertTrue(listed['dispatched'], listed)
        print('owner_wait=bounded list_windows=dispatched')

    def test_simultaneous_classes_share_the_owner_dialog(self):
        pid = finder()
        before = self.dialogs('mock-hold')
        with ThreadPoolExecutor(max_workers=2) as pool:
            first = pool.submit(self.dispatch, 'click', {'pid': pid}, workDir=str(self.work))
            wait_until(lambda: self.dialogs() == before + 1)
            second = pool.submit(self.dispatch, 'type_text', {'pid': pid}, workDir=str(self.work))
            replies = [first.result(timeout=10)['result'], second.result(timeout=10)['result']]
        for reply in replies:
            self.assertEqual(reply['reason'], 'waiting_for_owner', reply)
            self.assertFalse(reply['dispatched'], reply)
        self.assertEqual(self.dialogs(), before + 1)

        self.dialogs('mock-allow')
        wait_until(lambda: 'value' in self.resolve('click', {'pid': pid}, action='resolve'))
        for tool in ('click', 'type_text'):
            reply = self.dispatch(tool, {'pid': pid}, workDir=str(self.work))['result']
            self.assertTrue(reply['dispatched'], reply)
        self.assertEqual(self.dialogs(), before + 1)
        print('simultaneous_classes=one_dialog pending_refused=2 approved_dispatched=2')

    def test_driver_error_reaches_the_caller_with_its_body(self):
        pid = finder()
        self.call('fixture-admit', tool='click', arguments={'pid': pid})
        reply = self.dispatch('click', {'pid': pid, 'fixture_error': True}, workDir=str(self.work))['result']
        self.assertEqual((reply['decision'], reply['reason']), ('allowed', 'driver_error'))
        self.assertEqual(reply['content'], [{'type': 'text', 'text': 'Call get_window_state first'}])
        self.assertEqual(reply['structuredContent'], {'code': 'no_screenshot', 'delivery': {'mode': 'unknown'},
                                                        'frontmost': None})
        self.assertEqual(self.call('status')['result']['state'], 'running')
        print('driver_error=reported body=returned driver_kept=1')

    def test_screen_lock_reaches_the_caller_for_observation_and_input(self):
        locked = self.dispatch('list_windows', {'fixture_screen_locked': True}, workDir=str(self.work))['result']
        self.assertEqual((locked['decision'], locked['reason'], locked['dispatched']), ('refused', 'screen_locked', False))
        self.assertEqual(self.call('status')['result']['state'], 'stopped')
        pid = finder()
        self.call('fixture-admit', tool='click', arguments={'pid': pid})
        for tool, expected in (
            ('get_window_state', {'degraded_reason': 'screen_locked: window is hidden'}),
            ('click', {'code': 'screen_locked', 'effect': 'refused'}),
        ):
            with self.subTest(tool=tool):
                reply = self.dispatch(tool, {'pid': pid, 'fixture_locked': True}, workDir=str(self.work))['result']
                self.assertEqual(reply['reason'], 'screen_locked')
                self.assertTrue(reply['dispatched'])
                self.assertEqual(reply['structuredContent'], expected)
        reply = self.dispatch('get_window_state', {'pid': pid}, workDir=str(self.work))['result']
        self.assertIsNone(reply['reason'])
        print('screen_locked=3 resumed=1')

    def assert_locked_use_refusal(self, refusal, reason):
        self.turn_guardian()
        guardian = self.binary.parents[1] / 'Helpers/HyperNeo Locked Use.app/Contents/MacOS/hyperneo-locked-use'
        guardian.write_text(f"#!/bin/sh\necho 'ended {refusal}'\nexit 2\n")
        locked = self.dispatch_call('locked-use-setup', fixture_screen_locked=True)
        self.assertEqual((locked['decision'], locked['reason'], locked['dispatched']),
                         ('refused', reason, False))
        self.assertEqual(self.call('status')['result']['state'], 'stopped')
        setup = self.root / 'setup-requests'
        if reason == 'screen_locked':
            self.assertFalse(setup.exists())
        else:
            self.assertTrue(setup.exists(), f'{reason} did not request the setup window')
            self.assertEqual(setup.read_text().splitlines(), ['show'])
        print(f'{reason}: refused before dispatch, setup_requests={int(setup.exists())}')

    def test_locked_use_reports_missing_plugin(self):
        self.assert_locked_use_refusal('not_installed accessibility_required input_monitoring_required',
                                       'locked_use_not_installed')

    def test_locked_use_reports_missing_accessibility(self):
        self.assert_locked_use_refusal('accessibility_required input_monitoring_required',
                                       'locked_use_accessibility_required')

    def test_locked_use_reports_missing_input_monitoring(self):
        self.assert_locked_use_refusal('input_monitoring_required', 'locked_use_input_monitoring_required')

    def test_locked_use_keeps_other_refusals_generic(self):
        self.assert_locked_use_refusal('untrusted_owner', 'screen_locked')

    def test_a_full_window_screenshot_reaches_the_caller(self):
        pid = finder()
        self.call('fixture-admit', tool='click', arguments={'pid': pid})
        reply = self.dispatch('click', {'pid': pid, 'fixture_large': True}, workDir=str(self.work))['result']
        self.assertIsNone(reply['reason'])
        self.assertEqual(len(reply['content'][0]['data']), 3 << 20)
        self.assertEqual(self.call('status')['result']['state'], 'running')
        print('screenshot_bytes=3MiB driver_kept=1')

    def test_daemon_advert_uses_the_process_birth_even_after_a_long_suite(self):
        from unittest.mock import patch
        with patch('time.time', return_value=time.time() + 120):
            self.daemon()
        self.assertTrue(self.call('status')['ok'])

    def test_large_dispatch_frame_gets_a_response(self):
        reply = self.dispatch('kill_app', {'text': 'x' * 20000}, workDir=str(self.work))
        self.assertTrue(reply['ok'], reply)
        self.assertEqual(reply['result']['reason'], 'tool_not_allowed')

    def test_oversized_frame_gets_an_explicit_error(self):
        with socket.socket(socket.AF_UNIX) as client:
            client.settimeout(10)
            client.connect(str(self.root / 'desktop/control.sock'))
            client.sendall(b' ' * (1 << 20))
            reply = json.loads(client.makefile('rb').readline())
        self.assertEqual(reply, {'ok': False, 'error': 'request_too_large'})

    def test_failed_reply_retires_the_slot_and_preserves_sent(self):
        pid = finder()
        self.call('fixture-admit', tool='click', arguments={'pid': pid})
        reply = self.dispatch('click', {'pid': pid, 'fixture_bad_reply': True}, workDir=str(self.work))
        self.assertTrue(reply['result']['dispatched'], reply)
        self.assertIsNotNone(reply['result']['reason'])
        self.assertEqual(self.call('status')['result']['state'], 'stopped')
        self.assertTrue(self.dispatch('click', {'pid': pid}, workDir=str(self.work))['result']['dispatched'])

    def test_timeout_retires_the_slot_and_preserves_sent(self):
        pid = finder()
        self.call('fixture-admit', tool='click', arguments={'pid': pid})
        reply = self.dispatch('click', {'pid': pid, 'fixture_delay': True}, workDir=str(self.work))
        self.assertEqual(reply['result']['reason'], 'driver call timed out')
        self.assertTrue(reply['result']['dispatched'])
        self.assertEqual(self.call('status')['result']['state'], 'stopped')
        self.assertTrue(self.dispatch('click', {'pid': pid}, workDir=str(self.work))['result']['dispatched'])

    def test_target_change_during_startup_prevents_input(self):
        pid = finder()
        original = self.resolve('click', {'pid': pid})['value']['instance']['startedAt']
        self.call('fixture-admit', tool='click', arguments={'pid': pid})
        slow = self.work / 'slow'
        slow.mkdir()
        with ThreadPoolExecutor(max_workers=1) as pool:
            future = pool.submit(self.dispatch, 'click', {'pid': pid}, workDir=str(slow))
            wait_until(lambda: bool(list(slow.glob('d-*/d.starting'))))
            (self.root / 'target-birth.json').write_text(json.dumps(
                {'pid': pid, 'seconds': original['seconds'], 'microseconds': original['microseconds'] + 1}))
            next(slow.glob('d-*/d.starting')).with_suffix('.release').touch()
            reply = future.result(timeout=15)
        self.assertEqual(reply['result']['reason'], 'target_mismatch')
        self.assertFalse(reply['result']['dispatched'])
        self.assertNotIn('call click', ''.join(p.read_text() for p in slow.glob('log-*')))

    def test_dispatch_log_is_visible_without_arguments(self):
        self.dispatch('kill_app', {'text': 'private-fixture-text'}, workDir=str(self.work))
        self.process.send_signal(signal.SIGINT)
        self.assertEqual(self.process.wait(timeout=10), 0)
        log = self.process.stderr.read()
        self.assertEqual(log.count('Desktop dispatch'), 1)
        self.assertNotIn('private-fixture-text', log)


if __name__ == '__main__':
    unittest.main(verbosity=2)
