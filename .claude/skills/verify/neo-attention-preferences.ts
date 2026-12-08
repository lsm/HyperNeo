import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import { NeoRepository } from '../../../packages/daemon/src/storage/repositories/neo-repository.ts';
import { MessageHub, WebSocketClientTransport } from '../../../packages/shared/src/mod.ts';

const run = resolve(process.argv[2]);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
for (const dir of ['workspace', 'evidence']) mkdirSync(join(run, dir));
copyFileSync('.claude/skills/verify/gh-stub.sh', join(run, 'bin/gh'));
globalThis.fetch = (() => {
  throw new Error('External HTTP is disabled');
}) as typeof fetch;
const app = await createDaemonApp({
  config: {
    ...getConfig({
      port: 0,
      host: '127.0.0.1',
      dbPath: join(run, 'data/daemon.db'),
      workspaceRoot: join(run, 'workspace'),
    }),
    disableWorktrees: true,
    disableGoalProcessing: true,
  },
  verbose: false,
});
const port = app.server.port;
const hub = new MessageHub({ defaultSessionId: 'global' });
const transport = new WebSocketClientTransport({
  url: `ws://127.0.0.1:${port}/ws`,
  autoReconnect: false,
  createSocket: (url) => createLocalSocket(url),
});
hub.registerTransport(transport);
try {
  assert(port && port !== 8399);
  await app.jobProcessor.stop();
  await transport.initialize();
  const operation = <T>(name: string, input: unknown) =>
    hub.request<T>('operation.invoke', { name, input });
  const create = () =>
    hub.request<{ sessionId: string }>('session.create', {
      workspacePath: join(run, 'workspace'),
      config: {
        queryMode: 'manual',
        provider: 'anthropic',
        model: 'sonnet',
        thinkingLevel: 'off',
      },
    });
  const { sessionId: root } = await create();
  const { sessionId: worker } = await create();
  new NeoRepository(app.db.getDatabase()).reserveBinding({
    sessionId: root,
    kind: 'neo',
    projectId: null,
  });
  const preference = {
    pack: 'delegation',
    scope: { kind: 'global', key: '' },
    key: 'formFill',
  };
  const save = (value: string) =>
    operation<{ ok: boolean }>('pack.preferences.set', { ...preference, value });
  const mailbox = () => app.jobQueue.listActiveByPayload('mailbox', { 'to.sessionId': root });
  const settle = () =>
    app.internalEventBus.publish('session.updated', {
      sessionId: root,
      processingState: { status: 'idle' },
    });
  for (const value of ['fill', 'fill', 'ask']) assert.equal((await save(value)).ok, true);
  const { preference: saved } = await operation<{ preference: { value: string } }>(
    'pack.preferences.get',
    preference
  );
  assert.equal(saved.value, 'ask');
  await settle();
  const mailboxBefore = mailbox().length;
  assert.equal(mailboxBefore, 0, 'settings changes alone must not wake Neo');

  const report = await operation<{ kind: string }>('message.send', {
    from: `session:${worker}`,
    to: root,
    kind: 'blocked',
    text: 'Synthetic review needs a decision.',
  });
  assert.equal(report.kind, 'accepted');
  assert.equal(mailbox().length, 1);
  app.jobProcessor.start();
  const deadline = performance.now() + 10_000;
  const messages: { text: string }[] = [];
  while (!messages.length && performance.now() < deadline) {
    for (const status of ['enqueued', 'deferred']) {
      const reply = await hub.request<{ messages: { text: string }[] }>(
        'session.messages.byStatus',
        { sessionId: root, status }
      );
      messages.push(...reply.messages);
    }
    if (!messages.length) await setTimeout(25);
  }
  assert.equal(messages.length, 1);
  const body = messages[0].text;
  assert.match(body, /^# Neo attention round[\s\S]*## P1[\s\S]*Synthetic review needs a decision\./);
  assert.match(body, /## P4[\s\S]*formFill \(global\) is now "fill", was unset \(default\)\./);
  assert.match(body, /## P4[\s\S]*formFill \(global\) is now "ask", was "fill"\./);
  assert.equal(body.match(/The human changed a delegation pack setting/g)?.length, 2);
  writeFileSync(
    join(run, 'evidence/pack-preference-round.json'),
    JSON.stringify({ mailboxBefore, inputCount: messages.length, body }, null, 2)
  );
  console.log('PASS: zero standalone wakes, one round input, two preference changes');
} finally {
  await transport.close();
  await app.jobProcessor.stop();
  await app.cleanup();
}
