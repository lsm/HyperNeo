import assert from 'node:assert/strict';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { NeoWorkingEvent, NeoSnapshot } from '../../../packages/shared/src/types/neo-snapshot.ts';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import { NO_PROVIDER_NOTICE } from '../../../packages/daemon/src/lib/session/session-provider-plan.ts';
import { createMockApiServer } from '../../../packages/daemon/tests/helpers/mock-api-server.ts';
import { MessageHub, WebSocketClientTransport } from '../../../packages/shared/src/mod.ts';

const run = resolve(process.argv.at(-1)!);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
assert(!existsSync(join(run, 'data')));
for (const key of [
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'CLAUDE_CODE_OAUTH_TOKEN',
  'OPENAI_API_KEY',
])
  assert.equal(process.env[key], undefined);
for (const dir of ['bin', 'evidence', 'workspace']) mkdirSync(join(run, dir), { recursive: true });
writeFileSync(join(run, 'bin/gh'), '#!/bin/sh\nexit 1\n', { mode: 0o700 });

process.env.HYPERNEO_USE_DEV_PROXY = '1';
process.env.VERIFY_MOCK_PORT ??= '8000';
const mock = await createMockApiServer({ port: Number(process.env.VERIFY_MOCK_PORT) });
await mock.start();
const { createDaemonApp } = await import('../../../packages/daemon/src/app.ts');
const { getConfig } = await import('../../../packages/daemon/src/config.ts');
const app = await createDaemonApp({
  config: {
    ...getConfig({
      host: '127.0.0.1',
      port: 0,
      dbPath: join(run, 'data/daemon.db'),
      workspaceRoot: join(run, 'workspace'),
    }),
    disableWorktrees: true,
    disableGoalProcessing: true,
  },
  verbose: false,
});
let transport: WebSocketClientTransport | undefined;
const evidence: Record<string, unknown> = {};
try {
  assert(![8399, 8499].includes(app.server.port));
  const hub = new MessageHub({ defaultSessionId: 'global' });
  transport = new WebSocketClientTransport({
    url: `ws://127.0.0.1:${app.server.port}/ws`,
    autoReconnect: false,
    createSocket: (url) =>
      createLocalSocket(url, join(run, 'data/local-rpc.credential')),
  });
  hub.registerTransport(transport);
  await transport.initialize();
  const events: NeoWorkingEvent[] = [];
  hub.onEvent<NeoWorkingEvent>('neo.working', (event) => { events.push(event); });
  const invoke = <T>(name: string, input: Record<string, unknown> = {}) =>
    hub.request<T>('operation.invoke', { name, input });
  const snapshot = () =>
    invoke<NeoSnapshot>('neo.snapshot');
  const open = await invoke<{ sessionId: string }>('neo.open');
  const root = open.sessionId;
  assert(root?.startsWith('neo:'), 'neo.open did not return the Neo session');
  const updateSession = app.db.updateSession.bind(app.db);
  let noticeWrites = 0;
  app.db.updateSession = async (id, updates) => {
    if (id === root && updates.processingState?.includes(NO_PROVIDER_NOTICE)) {
      noticeWrites++;
      if (noticeWrites === 1) throw new Error('Synthetic first notice write failure');
    }
    return updateSession(id, updates);
  };
  const sent = await invoke<{ ok: boolean; reason?: string }>('neo.message.send', {
    sessionId: root,
    requestId: crypto.randomUUID(),
    content: 'Hello from the first message',
  });
  assert(sent.ok, sent.reason);
  const until = async (check: () => boolean, label: string) => {
    const deadline = Date.now() + 45000;
    while (!check()) {
      assert(Date.now() < deadline, label);
      await new Promise((done) => setTimeout(done, 100));
    }
  };
  await until(() => events.some(event => event.providerNotice === NO_PROVIDER_NOTICE), 'missing notice event');
  assert.equal(noticeWrites, 2);
  assert.equal((await snapshot()).providerNotice, NO_PROVIDER_NOTICE);
  const db = app.db.getDatabase();
  const messageCount = (sessionId: string, pattern: string) =>
    (
      db
        .prepare(
          "SELECT count(*) AS count FROM sdk_messages WHERE session_id = ? AND message_type = 'assistant' AND sdk_message LIKE ?"
        )
        .get(sessionId, `%${pattern}%`) as { count: number }
    ).count;
  assert.equal(messageCount(root, 'logged in yet'), 0);

  const { sessionId: regularId } = await hub.request<{sessionId:string}>('session.create', {
    title: 'Regular chat', workspacePath: join(run, 'workspace'),
    config: { model: 'haiku', provider: 'anthropic', thinkingLevel: 'off' }
  });
  await hub.request('message.send', { sessionId: regularId, content: 'Hello regular chat' });
  await until(() => messageCount(regularId, 'logged in yet') === 1, 'missing regular chat notice');
  const before = events.length;
  evidence.waiting = { noticeWrites, notice: (await snapshot()).providerNotice, events: structuredClone(events) };

  await hub.request('providers.create', {
    params: {
      providerId: 'anthropic',
      displayName: 'Anthropic (dev proxy)',
      kind: 'built_in',
      authType: 'api_key',
      isEnabled: true,
      isDefault: true,
      sortOrder: 0,
    },
    credentials: { apiKey: 'sk-devproxy-test-key' },
  });
  await until(() => messageCount(root, '') > 0, 'no assistant reply after retry');
  const replies = messageCount(root, '');
  assert.equal(replies, 1);
  assert.equal(messageCount(root, 'logged in yet'), 0);
  assert.equal((await snapshot()).providerNotice, undefined);
  assert.deepEqual(events[before], { working: events[before - 1].working });
  evidence.cleared = {
    snapshot: (await snapshot()).working,
    replies,
    events: structuredClone(events),
  };
  writeFileSync(
    join(run, 'evidence/neo-provider-notice.json'),
    JSON.stringify(evidence, null, 2)
  );
  console.log(
    `PASS: provider notice appeared in snapshot and neo.working, stayed off the Neo transcript, regular chat kept it, and cleared with ${replies} reply after adding a provider`
  );
} finally {
  await transport?.close();
  await app.cleanup();
  await mock.stop();
}
