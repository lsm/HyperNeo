import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { invokeOperation } from '../../../packages/daemon/src/lib/operations/invoke.ts';

const run = resolve(process.argv[2]);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
const id = '00000000-0000-4000-8000-000000000001';
const projects = join(run, 'home/.claude/projects/-fixture');
const desktop = join(
  run,
  'home/Library/Application Support/Claude/claude-code-sessions/fixture/account'
);
for (const dir of [projects, desktop, join(run, 'home/.claude/sessions'), join(run, 'evidence')])
  mkdirSync(dir, { recursive: true });
const timestamp = new Date().toISOString();
const origin = (msg_id: string, body: string) => ({ kind: 'peer', msg_id, body });
const answer = (text: string, stop_reason: string) => ({
  type: 'assistant',
  timestamp,
  message: { stop_reason, content: [{ type: 'text', text }] },
});
const rows = [
  {
    type: 'user',
    uuid: 'row-1',
    timestamp,
    cwd: '/fixture',
    isMeta: true,
    origin: origin('sent-1', 'First follow-up'),
    message: { content: 'First follow-up' },
  },
  answer('First answer', 'end_turn'),
  { type: 'user', uuid: 'row-2', timestamp, message: { content: 'Start a long task' } },
  answer('Working', 'tool_use'),
  {
    type: 'attachment',
    uuid: 'row-3',
    timestamp,
    attachment: { type: 'queued_command', origin: origin('sent-2', 'Second follow-up') },
  },
  answer('Second answer', 'end_turn'),
];
writeFileSync(
  join(projects, `${id}.jsonl`),
  rows.map((row) => `${JSON.stringify(row)}\n`).join('')
);
writeFileSync(
  join(desktop, 'local_fixture.json'),
  JSON.stringify({
    sessionId: 'local_fixture',
    cliSessionId: id,
    cwd: '/fixture',
    title: 'fixture',
    lastActivityAt: Date.now(),
  })
);
writeFileSync(join(run, 'bin/claude'), `#!/bin/sh\necho '[]'\n`, { mode: 0o700 });
for (const name of ['gh', 'open', 'ps'])
  writeFileSync(join(run, 'bin', name), '#!/bin/sh\nexit 1\n', { mode: 0o700 });
const app = await createDaemonApp({
  config: getConfig({ port: 0, host: '127.0.0.1', dbPath: join(run, 'data/daemon.db') }),
  verbose: false,
});
const observed: Record<string, unknown> = {};
try {
  await app.jobProcessor.stop();
  for (const inputId of ['sent-1', 'sent-2', 'never-sent']) {
    const outcome = await invokeOperation(
      app.sessionManager.getOperationRegistry(),
      'work.status',
      {
        ref: { adapter: 'claude-desktop', id: 'local_fixture' },
        receipt: { executionId: id, inputId },
      },
      { source: 'internal', sessionId: 'global', role: 'neo' }
    );
    assert.equal(outcome.kind, 'completed', JSON.stringify(outcome));
    const { value } = (
      outcome as {
        value: {
          value?: { inputEvidence?: { state: string; exchange?: { text: string }[] } };
        };
      }
    ).value;
    observed[inputId] = {
      state: value?.inputEvidence?.state,
      exchange: value?.inputEvidence?.exchange?.map(({ text }) => text),
    };
  }
  console.log(JSON.stringify(observed));
  assert.deepEqual(observed, {
    'sent-1': { state: 'observed', exchange: ['First follow-up', 'First answer'] },
    'sent-2': { state: 'observed', exchange: ['Second follow-up', 'Second answer'] },
    'never-sent': { state: 'unavailable', exchange: undefined },
  });
  console.log('PASS: work.status finds each follow-up by its exact message id.');
} finally {
  writeFileSync(join(run, 'evidence/observed.json'), JSON.stringify(observed, null, 2));
  await app.cleanup();
}
