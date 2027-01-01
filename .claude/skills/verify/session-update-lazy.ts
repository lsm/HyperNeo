import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { startDaemonLagDiagnostics } from '../../../packages/daemon/src/lib/event-loop-lag.ts';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import { MessageHub, WebSocketClientTransport } from '../../../packages/shared/src/mod.ts';

const run = resolve(process.argv.at(-1)!);
const sessionCount = 60;
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
const relativeWorkspace = join(run, 'workspace');
mkdirSync(relativeWorkspace, { recursive: true });
for (const command of ['security', 'gh', 'open'])
  writeFileSync(join(run, 'bin', command), '#!/bin/sh\nexit 1\n', { mode: 0o700 });
const fetchOriginal = globalThis.fetch;
globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
  const url = new URL(typeof input === 'object' && 'url' in input ? input.url : input);
  assert.equal(url.hostname, '127.0.0.1', 'Outside network is disabled in this proof');
  return fetchOriginal(input, init);
}) as typeof fetch;
const app = await createDaemonApp({
  config: {
    ...getConfig({ host: '127.0.0.1', port: 0, dbPath: join(run, 'data/daemon.db'), workspaceRoot: relativeWorkspace }),
    disableGoalProcessing: true,
  },
  verbose: false,
});
const port = app.server.port;
assert.notEqual(port, 8399);
const ws = new WebSocketClientTransport({
  url: `ws://127.0.0.1:${port}/ws`,
  autoReconnect: false,
  createSocket: (url: string) => createLocalSocket(url, join(run, 'data/local-rpc.credential')),
});
const hub = new MessageHub({ defaultSessionId: 'global', timeout: 15_000 });
hub.registerTransport(ws);
const stopLagDiagnostics = startDaemonLagDiagnostics(app.messageHub, () => {});

const request = (method: string, input: unknown) => hub.request(method, input);

try {
  await app.spaceRuntimeService.ready();
  await app.jobProcessor.stop();
  const db = app.db.getDatabase();
  const ids = Array.from({ length: sessionCount }, () => crypto.randomUUID());
  const now = new Date().toISOString();
  const config = JSON.stringify({ provider: 'anthropic', model: 'sonnet', queryMode: 'manual' });
  const insert = db.prepare(`INSERT INTO sessions
    (id,title,type,status,workspace_path,created_at,last_active_at,config,metadata)
    VALUES (?,?,'general','active',?,?,?,?,'{}')`);
  db.transaction(() => {
    for (const [index, id] of ids.entries())
      insert.run(id, `Persisted synthetic session ${index}`, relativeWorkspace, now, now, config);
  })();
  assert(ids.every(id => app.sessionManager.getCachedSession(id) === null));
  db.prepare('UPDATE sessions SET available_commands = ? WHERE id = ?').run('[', ids[0]);
  await ws.initialize();
  let metadataWrites = 0;
  const isolatedIds = new Set(ids);
  const databaseUpdate = app.db.updateSession.bind(app.db);
  app.db.updateSession = (...[id, updates]: Parameters<typeof databaseUpdate>) => {
    if (isolatedIds.has(id) && typeof updates.metadata?.inputDraft === 'string') metadataWrites++;
    return databaseUpdate(id, updates);
  };
  const latencies: number[] = [];
  for (let offset = 0; offset < ids.length; offset += 6) {
    await Promise.all(ids.slice(offset, offset + 6).map(async (id, index) => {
      const inputDraft = `Saved draft ${offset + index}`;
      const start = performance.now();
      assert.deepEqual(await request('session.update', { sessionId: id, metadata: { inputDraft } }), { success: true });
      latencies.push(performance.now() - start);
    }));
  }
  const loadedAfterWrite = ids.filter(id => app.sessionManager.getCachedSession(id) !== null).length;
  const getDraft = db.prepare("SELECT json_extract(metadata, '$.inputDraft') as draft FROM sessions WHERE id = ?");
  assert.deepEqual(ids.map(id => (getDraft.get(id) as { draft: string }).draft),
    ids.map((_, index) => `Saved draft ${index}`));
  assert.deepEqual(db.prepare('SELECT available_commands FROM sessions WHERE id = ?').get(ids[0]),
    { available_commands: '[' });
  db.prepare('UPDATE sessions SET available_commands = NULL WHERE id = ?').run(ids[0]);
  assert.equal(loadedAfterWrite, 0);
  const coldWrites = metadataWrites;
  assert.equal(coldWrites, ids.length);
  const sessionId = ids.at(-1)!;
  const opened = await request('session.get', { sessionId }) as { session: { metadata: { inputDraft: string } } };
  assert.equal(opened.session.metadata.inputDraft, `Saved draft ${sessionCount - 1}`);
  metadataWrites = 0;
  assert.deepEqual(await request('session.update', { sessionId, metadata: { inputDraft: 'Updated while open' } }), { success: true });
  const reopened = await request('session.get', { sessionId }) as typeof opened;
  assert.equal(reopened.session.metadata.inputDraft, 'Updated while open');
  assert.equal((getDraft.get(sessionId) as { draft: string }).draft, 'Updated while open');
  const openWrites = metadataWrites;
  assert(openWrites > 0);
  const loadedAfterOpen = ids.filter(id => app.sessionManager.getCachedSession(id) !== null).length;
  assert.equal(loadedAfterOpen, 1);

  const subscribedId = ids[ids.length - 2];
  const channel = `session:${subscribedId}`;
  await request('channel.join', { channel });
  const received = Promise.withResolvers<string>();
  const stopListening = hub.onEvent<{
    sessionInfo?: { id: string; metadata?: { inputDraft?: string } };
  }>('state.session', (data) => {
    if (data.sessionInfo?.id === subscribedId && data.sessionInfo.metadata?.inputDraft)
      received.resolve(data.sessionInfo.metadata.inputDraft);
  });
  const timeout = setTimeout(() => received.reject(new Error('No state update for subscribed session')), 10_000);
  let subscribedDraft: string;
  try {
    await request('session.update', {sessionId: subscribedId, metadata: {inputDraft: 'Updated while subscribed'}});
    subscribedDraft = await received.promise;
    assert.equal(subscribedDraft, 'Updated while subscribed');
    assert.equal(ids.filter(id => app.sessionManager.getCachedSession(id) !== null).length,
      2);
  } finally {
    clearTimeout(timeout);
    stopListening();
  }

  const localId = ids[ids.length - 3];
  const localState = Promise.withResolvers<string>();
  const stopLocal = app.messageHub.onEvent<{
    sessionInfo?: { id: string; metadata?: { inputDraft?: string } };
  }>('state.session', (data) => {
    if (data.sessionInfo?.id === localId && data.sessionInfo.metadata?.inputDraft)
      localState.resolve(data.sessionInfo.metadata.inputDraft);
  });
  const localTimeout = setTimeout(() => localState.reject(new Error('No update for local state observer')), 10_000);
  let observedLocally: string;
  try {
    await request('session.update', {sessionId: localId, metadata: {inputDraft: 'Seen by local observer'}});
    observedLocally = await localState.promise;
    assert.equal(observedLocally, 'Seen by local observer');
  } finally {
    clearTimeout(localTimeout);
    stopLocal();
  }

  mkdirSync(join(run, 'evidence'), { recursive: true });
  latencies.sort((left, right) => left - right);
  const evidence = {
    storedDrafts: ids.length, loadedAfterWrite, loadedAfterOpen, coldWrites, openWrites,
    reopenedDraft: reopened.session.metadata.inputDraft, subscribedDraft, observedLocally,
    updateP95Ms: latencies[Math.ceil(latencies.length * 0.95) - 1],
  };
  writeFileSync(join(run, 'evidence/cold-metadata-write.json'), JSON.stringify(evidence, null, 2));
  console.log(JSON.stringify(evidence));
} finally {
  stopLagDiagnostics();
  await ws.close();
  await app.cleanup();
  globalThis.fetch = fetchOriginal;
}
