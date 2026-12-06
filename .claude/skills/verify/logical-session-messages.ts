import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { SDKMessage } from '@hyperneo/shared/sdk';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { createOperationMcpHandler } from '../../../packages/daemon/src/lib/operations/mcp-adapter.ts';
import { DevicePairingRepository } from '../../../packages/daemon/src/storage/repositories/device-pairing-repository.ts';
import { NeoRepository } from '../../../packages/daemon/src/storage/repositories/neo-repository.ts';
import { verifyAnsweredCardsWeb } from './answered-card-records-web.ts';
import { waitForSdkBodyCopy } from './wait-for-sdk-body-copy.ts';

const run = resolve(process.argv.at(-1)!);
const evidence = join(run, 'evidence');
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
mkdirSync(evidence);
copyFileSync(join(import.meta.dir, 'gh-stub.sh'), join(run, 'bin/gh'));

const app = await createDaemonApp({
  config: {
    ...getConfig({
      host: '127.0.0.1',
      port: 0,
      dbPath: join(run, 'data/daemon.db'),
      workspaceRoot: run,
    }),
    disableWorktrees: true,
    disableGoalProcessing: true,
  },
  verbose: false,
});
const worker = 'window-worker';
const root = `neo:${crypto.randomUUID()}`;
const now = new Date();
try {
  assert.notEqual(app.server.port, 8399);
  await app.spaceRuntimeService?.ready();
  await app.jobProcessor.stop();
  await app.db.updateGlobalSettings({ language: 'en' });
  const raw = app.db.getDatabase();
  await waitForSdkBodyCopy(raw);
  for (const id of [root, worker]) {
    await app.db.createSession({
      id,
      title: id === worker ? 'Window worker' : 'Synthetic Neo',
      workspacePath: run,
      createdAt: now.toISOString(),
      lastActiveAt: now.toISOString(),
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
  }
  new NeoRepository(raw).reserveBinding({ sessionId: root, kind: 'neo', projectId: null });
  const publish = createOperationMcpHandler(
    () => app.sessionManager.getOperationRegistry(),
    () => ({ sessionId: root, role: 'neo' })
  );
  const publication = (
    await publish({
      name: 'neo.publication.publish',
      input: {
        requestId: crypto.randomUUID(),
        text: 'Inspect the synthetic session',
        session: worker,
      },
    })
  ).content[0];
  assert(publication.type === 'text' && JSON.parse(publication.text).accepted);

  const save = async (type: 'user' | 'assistant', content: unknown, uuid = crypto.randomUUID()) => {
    assert(
      await app.db.saveSDKMessage(worker, {
        type,
        uuid,
        session_id: worker,
        parent_tool_use_id: null,
        message: { role: type, content },
      } as SDKMessage)
    );
  };
  for (let i = 1; i <= 25; i++) {
    await save('user', `Earlier message ${i}`);
    await save('assistant', [{ type: 'text', text: `Earlier answer ${i}` }]);
  }
  const inputId = crypto.randomUUID();
  await save('user', 'Original prompt before sixty tools', inputId);
  for (let i = 1; i <= 60; i++) {
    const toolId = `window-tool-${i}`;
    await save('assistant', [{ type: 'thinking', thinking: `Private test thought ${i}` }]);
    await save('assistant', [
      { type: 'tool_use', name: 'Read', id: toolId, input: { file_path: `sample-${i}.txt` } },
    ]);
    if (i < 60)
      await save('user', [
        { type: 'tool_result', tool_use_id: toolId, content: `Synthetic result ${i}` },
      ]);
  }
  const live = await app.sessionManager.getSessionForControl(worker);
  assert(live);
  await live.stateManager.setProcessing(inputId);
  const pairing = new DevicePairingRepository(raw).createCode('human', null, true, Date.now());
  await verifyAnsweredCardsWeb(
    app,
    run,
    'en',
    'reference',
    pairing.code,
    'logical-session-messages-web.mjs'
  );
  await live.stateManager.setIdle();
} finally {
  await app.cleanup();
  writeFileSync(join(evidence, 'cleanup.json'), JSON.stringify({ resourcesClosed: true }));
}
