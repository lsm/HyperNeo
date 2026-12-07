#!/usr/bin/env python3
import json
import os
from pathlib import Path
import sys

if sys.argv[1:] == ['--help']:
    print('Usage: copilot [OPTIONS] [COMMAND]')
    sys.exit(0)

assert sys.argv[1] == '--acp' and sys.argv[2].startswith('--model=') and len(sys.argv) == 3, sys.argv
model = sys.argv[2][len('--model='):]
home = Path(os.environ['COPILOT_HOME'])
home.mkdir(parents=True, exist_ok=True)
state = home / 'sessions.json'
with (home / 'argv.jsonl').open('a') as log:
    log.write(json.dumps({'argv': sys.argv[1:], 'cwd': os.getcwd()}) + '\n')


def sessions():
    return json.loads(state.read_text()) if state.exists() else {}


def send(frame):
    print(json.dumps(dict(jsonrpc='2.0', **frame)), flush=True)


for line in sys.stdin:
    frame = json.loads(line)
    method = frame.get('method')
    if 'id' not in frame:
        continue
    known = sessions()
    if method == 'initialize':
        result = {'protocolVersion': 1, 'agentCapabilities': {'loadSession': True}}
    elif method == 'session/new':
        session_id = f'copilot thread/{len(known) + 1} é'
        known[session_id] = {'model': model, 'cwd': frame['params']['cwd'], 'prompts': 0}
        state.write_text(json.dumps(known))
        result = {'sessionId': session_id}
    elif method == 'session/load':
        session_id = frame['params']['sessionId']
        if session_id not in known or known[session_id]['model'] != model:
            send({'id': frame['id'], 'error': {'code': -32002, 'message': 'unknown session'}})
            continue
        result = {}
    elif method == 'session/prompt':
        session_id = frame['params']['sessionId']
        known[session_id]['prompts'] += 1
        state.write_text(json.dumps(known))
        text = json.dumps({'model': model, 'session': session_id, 'prompts': known[session_id]['prompts']})
        send({'method': 'session/update', 'params': {'sessionId': session_id, 'update': {
            'sessionUpdate': 'agent_message_chunk', 'content': {'type': 'text', 'text': text}}}})
        result = {'stopReason': 'end_turn'}
    else:
        send({'id': frame['id'], 'error': {'code': -32601, 'message': f'{method} not supported'}})
        continue
    send({'id': frame['id'], 'result': result})
