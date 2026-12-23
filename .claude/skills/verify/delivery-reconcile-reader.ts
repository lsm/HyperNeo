import assert from 'node:assert/strict';
import { writeFileSync, mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { readLocalCredential } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import { JobQueueRepository } from '../../../packages/daemon/src/storage/repositories/job-queue-repository.ts';
import { SDKMessageRepository } from '../../../packages/daemon/src/storage/repositories/sdk-message-repository.ts';

const run = resolve(process.argv[2]);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
mkdirSync(join(run, 'evidence'), { recursive: true });

const mainReads = { activeDeliveryMessageUuids: 0, getUserMessageIdsByStatus: 0 };
let measuring = false;
for (const [prototype, name] of [
  [JobQueueRepository.prototype, 'activeDeliveryMessageUuids'],
  [SDKMessageRepository.prototype, 'getUserMessageIdsByStatus'],
] as const) {
  const original = Reflect.get(prototype, name) as (...args: unknown[]) => unknown;
  Reflect.set(prototype, name, function (this: unknown, ...args: unknown[]) {
    if (measuring) mainReads[name]++;
    return original.apply(this, args);
  });
}

const app = await createDaemonApp({
  config: {
    ...getConfig({
      port: 0,
      host: '127.0.0.1',
      dbPath: join(run, 'data/daemon.db'),
      workspaceRoot: run,
    }),
    disableWorktrees: true,
  },
  verbose: false,
});
let ws: WebSocket | undefined;
try {
  await app.jobProcessor.stop();
  assert.notEqual(app.server.port, 8399);
  const authorization = `Bearer ${await readLocalCredential()}`;
  ws = new WebSocket(`ws://127.0.0.1:${app.server.port}/ws`, {
    headers: { authorization },
  } as unknown as string[]);
  const socket = ws;
  await new Promise<void>((done, fail) => {
    socket.onopen = () => done();
    socket.onerror = () => fail(new Error('RPC unavailable'));
  });
  const reply = new Promise<{ sessionId: string }>((done, fail) => {
    socket.onmessage = ({ data }) => {
      const message = JSON.parse(String(data));
      if (message.requestId !== 'create' && message.id !== 'create') return;
      if (message.error) fail(new Error(JSON.stringify(message.error)));
      else done(message.data.value ?? message.data);
    };
  });
  socket.send(
    JSON.stringify({
      id: 'create',
      type: 'REQ',
      method: 'operation.invoke',
      data: { name: 'neo.open', input: {} },
      sessionId: 'global',
      version: '1.0.0',
      timestamp: new Date().toISOString(),
    })
  );
  const { sessionId } = await reply;
  await Bun.sleep(3000);
  const uuids = { enqueued: crypto.randomUUID(), submitted: crypto.randomUUID() };
  for (const status of ['enqueued', 'submitted'] as const) {
    await app.db.saveUserMessage(
      sessionId,
      {
        type: 'user',
        uuid: uuids[status],
        session_id: sessionId,
        parent_tool_use_id: null,
        message: { role: 'user', content: `stranded ${status}` },
      },
      status
    );
  }
  measuring = true;
  const raw = app.db.getDatabase();
  const state = () => ({
    messages: raw
      .prepare('SELECT sdk_uuid, send_status FROM sdk_messages WHERE session_id = ?')
      .all(sessionId) as { sdk_uuid: string; send_status: string }[],
    jobs: raw
      .prepare(
        "SELECT json_extract(payload, '$.messageUuid') AS uuid, status FROM job_queue WHERE queue = 'message_delivery'"
      )
      .all() as { uuid: string; status: string }[],
  });
  const before = state();
  const statusOf = (uuid: string) =>
    state().messages.find((row) => row.sdk_uuid === uuid)?.send_status;
  const started = Date.now();
  while (statusOf(uuids.submitted) !== 'failed' && Date.now() - started < 90_000) {
    await Bun.sleep(500);
  }
  measuring = false;
  const after = state();
  const evidence = { uuids, before, after, waitedMs: Date.now() - started, mainReads };
  writeFileSync(join(run, 'evidence/reconcile.json'), JSON.stringify(evidence, null, 2));
  console.log(JSON.stringify(evidence));
  assert.equal(statusOf(uuids.submitted), 'failed');
  assert(after.jobs.some((job) => job.uuid === uuids.enqueued && job.status === 'pending'));
  assert.deepEqual(mainReads, { activeDeliveryMessageUuids: 0, getUserMessageIdsByStatus: 0 });
  console.log('PASS');
} finally {
  ws?.close();
  await app.cleanup();
}
