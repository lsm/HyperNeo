import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { SDKMessage } from '@hyperneo/shared/sdk';
import { SESSION_TRANSCRIPT_PAGE_SIZE } from '../../../packages/shared/src/types/session-transcript.ts';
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
const stress = process.argv.includes('--stress');
const historicCalls = 4_000;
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

  if (stress) {
    raw
      .prepare(`WITH RECURSIVE history(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM history WHERE n < 50000)
      INSERT INTO sdk_messages (id, session_id, message_type, sdk_message, timestamp, info_level,
        replacement_metadata_normalized)
      SELECT 'synthetic-' || n, ?, 'user', json_object('type', 'user', 'uuid', 'synthetic-' || n,
        'message', json_object('role', 'user', 'content', 'Old prompt ' || n)),
        '2026-01-01T00:00:00.000Z', 0, 1 FROM history`)
      .run(worker);
  }

  const save = async (
    type: 'user' | 'assistant',
    content: unknown,
    uuid = crypto.randomUUID(),
    inputKind?: 'system'
  ) => {
    assert(
      await app.db.saveSDKMessage(worker, {
        type,
        uuid,
        session_id: worker,
        parent_tool_use_id: null,
        inputKind,
        message: { role: type, content },
      } as SDKMessage)
    );
  };
  const seedLongTurn = () => {
    const at = new Date().toISOString();
    const insert = raw.prepare(`INSERT INTO sdk_messages (id, session_id, message_type,
      sdk_message, timestamp, first_block_type, has_tool_result, tool_result_only,
      info_level, replacement_metadata_normalized)
      VALUES (?, ?, ?, '', ?, ?, ?, ?, 0, 1)`);
    const body = raw.prepare('INSERT INTO sdk_message_bodies (seq, sdk_message) VALUES (?, ?)');
    const largeOutput = 'x'.repeat(128 * 1024);
    raw.transaction(() => {
      for (let i = 1; i <= historicCalls; i++) {
        const id = `historic-${i}`;
        const tool = { type: 'tool_use', id, name: 'Read', input: { file_path: `${id}.txt` } };
        const call = insert.run(id, worker, 'assistant', at, 'tool_use', 0, 0);
        body.run(
          call.lastInsertRowid,
          JSON.stringify({ type: 'assistant', uuid: id, message: { content: [tool] } })
        );
        const resultId = `${id}-result`;
        const result = insert.run(resultId, worker, 'user', at, 'tool_result', 1, 1);
        body.run(
          result.lastInsertRowid,
          JSON.stringify({
            type: 'user',
            uuid: resultId,
            message: { content: [{ type: 'tool_result', tool_use_id: id, content: largeOutput }] },
          })
        );
      }
    })();
  };
  for (let i = 1; i <= 25; i++) {
    await save('user', `Earlier message ${i}`);
    if (stress && i === 20) seedLongTurn();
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
        {
          type: 'tool_result',
          tool_use_id: toolId,
          content: `Synthetic result ${i}\n${'x'.repeat(64 * 1024)}`,
        },
      ]);
    if (i === 30) await save('user', 'Synthetic urgent system event', undefined, 'system');
  }
  const live = await app.sessionManager.getSessionForControl(worker);
  assert(live);
  await live.stateManager.setProcessing(inputId);
  const timing = { first: [] as number[], earlier: [] as number[], expand: [] as number[] };
  const read = async (name: keyof typeof timing, args = {}) => {
    const start = performance.now();
    const page = await app.db.getMessageFeedAsync({
      feed: 'logical',
      sessionId: worker,
      limit: SESSION_TRANSCRIPT_PAGE_SIZE,
      ...args,
    });
    timing[name].push(Number((performance.now() - start).toFixed(2)));
    return page;
  };
  for (let i = 0; i < 5; i++) {
    const first = await read('first');
    assert.equal(first.rows.length, 20);
    if (stress)
      assert(
        first.rows.some(
          (row) => (row.turn as { tools: number } | undefined)?.tools === historicCalls
        )
      );
    assert.equal((await read('earlier', { before: first.rows[0] })).rows.length, 20);
    assert.equal((await read('expand', { turnId: first.rows.at(-1)!.id })).rows.length, 179);
    if (i === 0)
      await save('user', 'Synthetic system event after the first read', undefined, 'system');
  }
  writeFileSync(join(evidence, 'query-timing.json'), JSON.stringify(timing, null, 2));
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
  assert(Math.max(...Object.values(timing).flat()) < 250, JSON.stringify(timing));
} finally {
  await app.cleanup();
  writeFileSync(join(evidence, 'cleanup.json'), JSON.stringify({ resourcesClosed: true }));
}
