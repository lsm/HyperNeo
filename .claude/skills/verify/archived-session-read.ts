import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import { MessageHub, WebSocketClientTransport } from '../../../packages/shared/src/mod.ts';
import type { SDKMessagesState, SessionState } from '../../../packages/shared/src/state-types.ts';

const run = resolve(process.argv.at(-1)!);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
const workspaceRoot = join(run, 'workspace');
mkdirSync(workspaceRoot, { recursive: true });
for (const command of ['security', 'gh', 'open']) {
  writeFileSync(join(run, 'bin', command), '#!/bin/sh\nexit 1\n', { mode: 0o700 });
}
const fetchOriginal = globalThis.fetch;
globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
  const url = new URL(typeof input === 'object' && 'url' in input ? input.url : input);
  assert.equal(url.hostname, '127.0.0.1', 'Outside network is disabled in this proof');
  return fetchOriginal(input, init);
}) as typeof fetch;

const app = await createDaemonApp({
  config: {
    ...getConfig({ host: '127.0.0.1', port: 0, dbPath: join(run, 'data/daemon.db'), workspaceRoot }),
    disableGoalProcessing: true,
  },
  verbose: false,
});
assert.notEqual(app.server.port, 8399);
const ws = new WebSocketClientTransport({
  url: `ws://127.0.0.1:${app.server.port}/ws`,
  autoReconnect: false,
  createSocket: (url: string) => createLocalSocket(url, join(run, 'data/local-rpc.credential')),
});
const hub = new MessageHub({ defaultSessionId: 'global', timeout: 15_000 });
hub.registerTransport(ws);

try {
  await app.spaceRuntimeService.ready();
  await app.jobProcessor.stop();
  const db = app.db.getDatabase();
  const now = new Date().toISOString();
  const fixtures = [
    { title: 'Default commands', profile: undefined, saved: [], commands: ['merge-session'] },
    { title: 'Desktop profile', profile: 'desktop', saved: ['custom'], commands: [] },
    { title: 'Stored commands', profile: undefined, saved: ['custom'], commands: ['custom'] },
  ].map((fixture) => ({ ...fixture, id: crypto.randomUUID() }));
  const insertSession = db.prepare(`INSERT INTO sessions
    (id,title,type,status,workspace_path,created_at,last_active_at,config,metadata,
     archived_at,processing_state,available_commands)
    VALUES (?,?,'general','archived',?,?,?,?,'{}',?,?,?)`);
  const insertMessage = db.prepare(
    "INSERT INTO sdk_messages(id,session_id,message_type,sdk_message,timestamp,sdk_uuid) VALUES (?,?,'assistant',?,?,?)"
  );
  const saveBody = db.prepare('INSERT OR REPLACE INTO sdk_message_bodies(seq,sdk_message) VALUES (?,?)');
  db.transaction(() => {
    for (const fixture of fixtures) {
      const config = JSON.stringify({
        provider: 'anthropic', model: 'sonnet', queryMode: 'manual', toolProfile: fixture.profile,
      });
      insertSession.run(fixture.id, fixture.title, workspaceRoot, now, now, config, now,
        JSON.stringify({ status: 'queued' }), JSON.stringify(fixture.saved));
      const messageId = crypto.randomUUID();
      const body = JSON.stringify({
        type: 'assistant', uuid: messageId, session_id: fixture.id,
        message: { role: 'assistant', content: [{ type: 'text', text: fixture.title }] },
      });
      const row = insertMessage.run(messageId, fixture.id, body, now, messageId);
      saveBody.run(row.lastInsertRowid, body);
    }
  })();

  await ws.initialize();
  const loaded = () => fixtures.filter(({ id }) => app.sessionManager.getCachedSession(id)).length;
  assert.equal(loaded(), 0);
  const verified = [];
  for (const fixture of fixtures) {
    const { id: sessionId, title, commands } = fixture;
    await hub.request('channel.join', { channel: `session:${sessionId}` });
    const state = await hub.request<SessionState>('state.session', { sessionId });
    assert.equal(state.sessionInfo?.title, title);
    assert.equal(state.sessionInfo?.status, 'archived');
    assert.equal(state.agentState.status, 'idle');
    assert.deepEqual(state.commandsData.availableCommands, commands);
    const history = await hub.request<SDKMessagesState>('state.sdkMessages', { sessionId });
    assert.equal(history.sdkMessages.length, 1);
    assert(JSON.stringify(history.sdkMessages[0]).includes(title));
    verified.push({ title, commands, storedMessages: history.sdkMessages.length });
    await hub.request('channel.leave', { channel: `session:${sessionId}` });
  }
  const loadedAfterRead = loaded();
  const sessionId = fixtures[0]!.id;
  const unarchived = await hub.request<{ success: boolean; reason?: string }>('session.unarchive', { sessionId });
  assert.equal(unarchived.success, true, unarchived.reason);
  const reopened = await hub.request<SessionState>('state.session', { sessionId });
  assert.equal(reopened.sessionInfo?.status, 'active');

  const evidence = { snapshots: verified, loadedAfterRead, loadedAfterReopen: loaded() };
  mkdirSync(join(run, 'evidence'), { recursive: true });
  writeFileSync(join(run, 'evidence/archive-session-state.json'), JSON.stringify(evidence, null, 2));
  console.log(JSON.stringify(evidence));
  assert.equal(loadedAfterRead, 0, 'Reading archived chats must not load their session runtimes');
  assert.equal(loaded(), 1, 'Unarchiving then reopening must load the active session normally');
} finally {
  await ws.close();
  await app.cleanup();
  globalThis.fetch = fetchOriginal;
}
