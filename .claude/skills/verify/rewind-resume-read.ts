import assert from 'node:assert/strict';
import fs from 'node:fs';
import promises from 'node:fs/promises';
import { mock, spyOn } from 'bun:test';
import { dirname, join, resolve } from 'node:path';
import { MessageHub, WebSocketClientTransport } from '../../../packages/shared/src/mod.ts';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';

const run = resolve(process.argv.at(-1)!);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
process.env.TEST_SDK_SESSION_DIR = join(run, 'sdk');
const workspacePath = join(run, 'workspace');
fs.mkdirSync(workspacePath);
const sdkSessionId = 'synthetic-history';
let reads = 0;
let asyncReads = 0;
let reading = 0;
let announce!: () => void;
const started = new Promise<void>((resolve) => {
  announce = () => {
    reading = performance.now();
    resolve();
  };
});
const delayMs = 350;
mock.module('node:fs/promises', () => ({
  ...promises, default: promises,
  open: new Proxy(promises.open, {
    async apply(target, self, args) {
      const handle = await Reflect.apply(target, self, args);
      if (String(args[0]).endsWith('/' + sdkSessionId + '.jsonl')) {
        const read = handle.readFile.bind(handle);
        handle.readFile = async (...options: unknown[]) => {
          asyncReads++;
          announce();
          await new Promise((resolve) => setTimeout(resolve, delayMs));
          return read(...options);
        };
      }
      return handle;
    },
  }),
}));
let syncMs = 0;
const original = fs.readFileSync;
mock.module('node:fs', () => ({
  ...fs, default: fs,
  readFileSync: new Proxy(original, {
    apply(target, self, args) {
      if (!String(args[0]).endsWith('/' + sdkSessionId + '.jsonl')) return Reflect.apply(target, self, args);
      const start = performance.now();
      reads++;
      announce();
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delayMs);
      const result = Reflect.apply(target, self, args);
      syncMs += performance.now() - start;
      return result;
    },
  }),
}));
const { createDaemonApp } = await import('../../../packages/daemon/src/app.ts');
const { getSDKSessionFilePath } = await import(
  '../../../packages/daemon/src/lib/sdk-session-file-manager.ts'
);
const app = await createDaemonApp({
  config: getConfig({ port: 0, host: '127.0.0.1', dbPath: join(run, 'data/daemon.db') }),
  verbose: false,
});
const transport = new WebSocketClientTransport({
  url: `ws://127.0.0.1:${app.server.port}/ws`,
  autoReconnect: false,
  createSocket: (url) => createLocalSocket(url, join(run, 'data/local-rpc.credential')),
});
const hub = new MessageHub({ defaultSessionId: 'global' });
hub.registerTransport(transport);
try {
  assert.notEqual(app.server.port, 8399);
  await transport.initialize();
  const { sessionId } = await hub.request<{ sessionId: string }>('session.create', {
    workspacePath,
    title: 'Rewind',
    config: { provider: 'anthropic', model: 'sonnet', thinkingLevel: 'off', queryMode: 'manual' },
  });
  const agent = await app.sessionManager.getSessionAsync(sessionId, { startQuery: false }, false);
  assert(agent);
  await app.db.updateSession(sessionId, { sdkSessionId });
  Object.assign(agent.getSessionData(), { sdkSessionId, sdkOriginPath: undefined });
  const target = getSDKSessionFilePath(workspacePath, sdkSessionId);
  fs.mkdirSync(dirname(target), { recursive: true });
  const rows = Array.from({ length: 20000 }, (_, i) =>
    JSON.stringify({ type: 'assistant', uuid: 'past-' + i, message: { content: 'history' } }));
  const raw = app.db.getDatabase();
  raw.exec(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<20000)
    INSERT INTO sdk_messages(id,session_id,message_type,sdk_message,timestamp,sdk_uuid,replacement_metadata_normalized)
    SELECT 'past-'||i,'${sessionId}','assistant',json_object('type','assistant','uuid','past-'||i),
      '2026-01-01T00:00:00.000Z','past-'||i,1 FROM n`);
  for (const [i, uuid] of ['keep', 'discard'].entries()) {
    const body = JSON.stringify({ type: 'user', uuid, message: { role: 'user', content: uuid } });
    rows.push(body);
    raw.prepare(`INSERT INTO sdk_messages(id,session_id,message_type,sdk_message,timestamp,sdk_uuid,replacement_metadata_normalized)
      VALUES (?,?,'user',?,?,?,1)`).run(uuid, sessionId, body, new Date(Date.UTC(2026,0,2+i)).toISOString(), uuid);
  }
  fs.writeFileSync(target, rows.join('\n') + '\n');
  Object.assign(agent, { queryObject: {}, firstMessageReceived: true });
  const restart = spyOn(agent.lifecycleManager, 'restart').mockResolvedValue(undefined);
  const start = performance.now();
  const rewind = hub.request<{result: {success: boolean}}>('rewind.execute', { sessionId, checkpointId: 'discard', mode: 'conversation' });
  await Promise.race([started, rewind]);
  const read = await hub.request<{session: {id: string}}>('session.get', { sessionId });
  const readMs = performance.now() - reading;
  assert.equal(read.session.id, sessionId);
  const { result } = await rewind;
  const elapsedMs = performance.now() - start;
  Object.assign(agent, { queryObject: null });
  console.log(JSON.stringify({ result, elapsedMs, reads, asyncReads, readMs, syncMs, resume: agent.peekPendingResumeSessionAt() }));
  assert.equal(result.success, true);
  assert.equal(restart.mock.calls.length, 1);
  assert.equal(agent.peekPendingResumeSessionAt(), 'keep');
  assert.equal(original(target, 'utf8'), rows.slice(0, -1).join('\n') + '\n');
  assert(readMs < 250);
  assert.equal(reads, 0);
  assert.equal(asyncReads, 1);
} finally {
  mock.restore();
  await transport.close();
  await app.cleanup();
}
