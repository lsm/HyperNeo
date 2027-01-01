import assert from 'node:assert/strict';
import { mkdirSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { PlaceGroup, Result, WorkDetail } from '../../../packages/daemon/src/lib/drivers/types.ts';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import { MessageHub, WebSocketClientTransport } from '../../../packages/shared/src/mod.ts';
import { observeSlowFile } from './slow-file.ts';

const [mode, directory] = process.argv.slice(2);
const run = resolve(directory);
const home = join(run, 'home');
const data = join(run, 'data');
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, home);
assert.equal(process.env.HYPERNEO_DATA_DIR, data);

const named = join(home, 'empty-project');
const neo = join(data, 'Neo');
const cliId = '00000000-0000-4000-8000-000000000001';
const desktop = join(home, 'Library/Application Support/Claude/claude-code-sessions');
const scope = join(desktop, 'fixture', 'account');
const project = join(home, '.claude', 'projects', named.replace(/[^a-zA-Z0-9]/g, '-'));
mkdirSync(named);
mkdirSync(scope, { recursive: true });
mkdirSync(project, { recursive: true });
writeFileSync(
  join(project, `${cliId}.jsonl`),
  JSON.stringify({ type: 'user', sessionId: cliId, cwd: named }) + '\n'
);
writeFileSync(
  join(scope, 'local_fixture.json'),
  JSON.stringify({
    sessionId: 'local_fixture',
    cliSessionId: cliId,
    cwd: named,
    title: 'Fixture',
    isArchived: true,
  })
);
for (const name of ['claude', 'gh', 'open', 'ps'])
  writeFileSync(join(run, 'bin', name), '#!/bin/sh\nexit 1\n', { mode: 0o700 });

const { createDaemonApp } = await import('../../../packages/daemon/src/app.ts');
const { getConfig } = await import('../../../packages/daemon/src/config.ts');
const app = await createDaemonApp({
  config: {
    ...getConfig({ host: '127.0.0.1', port: 0, dbPath: join(data, 'daemon.db') }),
    disableWorktrees: true,
  },
  verbose: false,
});
const transport = new WebSocketClientTransport({
  url: `ws://127.0.0.1:${app.server.port}/ws`,
  autoReconnect: false,
  createSocket: (address) => createLocalSocket(address, join(data, 'local-rpc.credential')),
});
try {
  await app.jobProcessor.stop();
  const hub = new MessageHub({ defaultSessionId: 'global' });
  hub.registerTransport(transport);
  await transport.initialize();
  const invoke = <T>(name: string, input: unknown) =>
    hub.request<T>('operation.invoke', { name, input });
  const find = (input: Record<string, unknown>) =>
    invoke<{ places: PlaceGroup[]; unreachable: unknown[] }>('work.find', {
      localOnly: true,
      ...input,
    });

  switch (mode) {
    case 'claude-list': {
      const reply = await observeSlowFile(run, desktop, 'access', () =>
        find({ adapters: ['claude-code'], id: cliId })
      );
      assert.deepEqual(reply.unreachable, []);
      assert.deepEqual(reply.places, []);
      break;
    }
    case 'claude-status': {
      const reply = await observeSlowFile(run, desktop, 'access', () =>
        invoke<Result<WorkDetail>>('work.status', { ref: { adapter: 'claude-code', id: cliId } })
      );
      assert(reply.ok, JSON.stringify(reply));
      assert.deepEqual(reply.value.ref, { adapter: 'claude-desktop', id: 'local_fixture' });
      break;
    }
    case 'named': {
      const reply = await observeSlowFile(run, named, 'stat', () =>
        find({ adapters: ['hyperneo'], folder: '~/empty-project' })
      );
      assert.deepEqual(reply.unreachable, []);
      assert.deepEqual(
        reply.places.map(({ place, work }) => [place.folder, work.length]),
        [[named, 0]]
      );
      break;
    }
    case 'neo': {
      assert.equal(statSync(neo, { throwIfNoEntry: false }), undefined);
      const sessionId = crypto.randomUUID();
      const now = new Date().toISOString();
      await app.db.createSession({
        id: sessionId,
        title: 'Synthetic scratch worker',
        workspacePath: join(neo, 'scratch'),
        createdAt: now,
        lastActiveAt: now,
        status: 'active',
        config: { queryMode: 'manual' },
        metadata: {
          messageCount: 0,
          totalTokens: 0,
          inputTokens: 0,
          outputTokens: 0,
          totalCost: 0,
          toolCallCount: 0,
        },
      });
      const reply = await observeSlowFile(run, neo, 'mkdir', () => find({ adapters: ['hyperneo'] }));
      assert.deepEqual(reply.unreachable, []);
      assert(statSync(neo).isDirectory());
      assert(
        reply.places.some(
          ({ place, work }) => place.folder === neo && work.some(({ ref }) => ref.id === sessionId)
        )
      );
      break;
    }
    default:
      throw new Error(`Unknown proof mode: ${mode}`);
  }
  console.log(`PASS: ${mode}, one successful proof case`);
} finally {
  await transport.close();
  await app.cleanup();
}
