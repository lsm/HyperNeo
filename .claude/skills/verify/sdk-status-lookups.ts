import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { readLocalCredential } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import { subscribeToStructuredLogs } from '../../../packages/daemon/src/lib/logger.ts';
import type { SDKMessage } from '@hyperneo/shared/sdk';

const [run] = process.argv.slice(2);
assert(run?.startsWith('/private/tmp/'));
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
const operations: unknown[] = [];
const unsubscribe = subscribeToStructuredLogs((event) => {
  if (event.module === 'hyperneo:daemon:sqlite.worker') operations.push(event.metadata?.operation);
});
const app = await createDaemonApp({
  config: {
    ...getConfig({ host: '127.0.0.1', dbPath: join(run, 'data/daemon.db'), workspaceRoot: run }),
    port: 0,
    disableWorktrees: true,
  },
  standalone: false,
  verbose: false,
});
assert.notEqual(app.server.port, 8399);
const ws = new WebSocket(`ws://127.0.0.1:${app.server.port}/ws`, {
  headers: { authorization: `Bearer ${await readLocalCredential()}` },
} as unknown as string[]);
const pending = new Map<string, (reply: { data?: unknown; error?: unknown }) => void>();
ws.onmessage = ({ data }) => {
  const reply = JSON.parse(String(data));
  pending.get(reply.requestId ?? reply.id)?.(reply);
};
await new Promise((resolve, reject) => {
  ws.onopen = resolve;
  ws.onerror = () => reject(new Error('RPC socket failed'));
});
const rpc = (method: string, data: unknown) =>
  new Promise<any>((resolve, reject) => {
    const id = crypto.randomUUID();
    pending.set(id, (reply) =>
      reply.error ? reject(new Error(JSON.stringify(reply.error))) : resolve(reply.data)
    );
    ws.send(
      JSON.stringify({
        id,
        method,
        data,
        type: 'REQ',
        sessionId: 'global',
        version: '1.0.0',
        timestamp: new Date().toISOString(),
      })
    );
  });
try {
  const { sessionId } = await rpc('session.create', {
    workspacePath: join(run, 'workspace'),
    config: { provider: 'anthropic', model: 'sonnet', thinkingLevel: 'off', queryMode: 'manual' },
  });
  const save = (uuid: string, status: 'deferred' | 'failed') =>
    app.db.saveUserMessage(
      sessionId,
      {
        type: 'user',
        uuid,
        parent_tool_use_id: null,
        message: { role: 'user', content: uuid },
      } as SDKMessage,
      status
    );
  const deferred = await save('lookup-deferred', 'deferred');
  const failed = await save('lookup-failed', 'failed');
  const byUuid = await app.db.getMessageByStatusAndUuid(sessionId, 'deferred', 'lookup-deferred');
  assert.equal(byUuid?.dbId, deferred);
  assert.equal(
    await app.db.getMessageByStatusAndUuid(sessionId, 'failed', 'lookup-deferred'),
    null
  );
  const page = await rpc('session.messages.byStatus', { sessionId, status: 'deferred', limit: 5 });
  assert.equal(page.messages[0].text, 'lookup-deferred');
  const promote = (messageDbId: string) =>
    rpc('session.messages.promotePending', { sessionId, messageDbId });
  const retry = (messageDbId: string) => rpc('session.messages.retry', { sessionId, messageDbId });
  assert.deepEqual(await promote(failed), { promoted: false });
  assert.deepEqual(await retry(deferred), { retried: false });
  assert.equal((await retry(failed)).retried, true);
  assert.equal((await promote(deferred)).promoted, true);
  assert(operations.includes('sdk-status'), JSON.stringify(operations));
  const evidence = { pass: true, operations };
  await writeFile(join(run, 'evidence.json'), JSON.stringify(evidence));
  console.log(JSON.stringify(evidence));
} finally {
  ws.close();
  await app.cleanup();
  unsubscribe();
}
