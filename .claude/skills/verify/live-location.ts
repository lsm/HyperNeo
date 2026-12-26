import { NeoRepository } from '../../../packages/daemon/src/storage/repositories/neo-repository.ts';
import { QuestionInputScope } from '../../../packages/daemon/src/lib/agent/question-input-origin.ts';
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { DevicePairingRepository } from '../../../packages/daemon/src/storage/repositories/device-pairing-repository.ts';
import { MessageHub, WebSocketClientTransport } from '../../../packages/shared/src/mod.ts';

const run = resolve(process.argv[2]);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
const workspacePath = join(run, 'workspace');
mkdirSync(workspacePath);
const app = await createDaemonApp({
  config: getConfig({ host: '127.0.0.1', port: 0, dbPath: join(run, 'data/daemon.db') }),
  verbose: false,
});
let transport: WebSocketClientTransport | undefined;
try {
  await app.jobProcessor.stop();
  const base = `http://127.0.0.1:${app.server.port}`;
  const db = app.db.getDatabase();
  const repo = new DevicePairingRepository(db);
  const bootstrap = repo.createCode('human', 'Synthetic trusted client', true, Date.now());
  const paired = await fetch(`${base}/pair`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ code: bootstrap.code, name: 'Synthetic trusted client' }),
  });
  assert.equal(paired.status, 200);
  const trusted = (await paired.json()) as { credential: string };
  const hub = new MessageHub({ defaultSessionId: 'global' });
  transport = new WebSocketClientTransport({
    url: `${base.replace('http:', 'ws:')}/ws`,
    autoReconnect: false,
    createSocket: (url) =>
      new WebSocket(url, { headers: { authorization: `Bearer ${trusted.credential}` } }),
  });
  hub.registerTransport(transport);
  await transport.initialize();
  const sessionId = `neo:${crypto.randomUUID()}`;
  const now = new Date().toISOString();
  await app.db.createSession({
    id: sessionId,
    title: 'Neo',
    workspacePath,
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
  new NeoRepository(db).reserveBinding({ sessionId, projectId: null, kind: 'neo' });
  const agent = await app.sessionManager.getSessionForControl(sessionId);
  assert(agent);
  const scope = new QuestionInputScope(sessionId, () => true, true);
  const hooks = agent.optionsBuilder['buildHooks'](undefined, true, () =>
    scope.receivedHumanInputs()
  );
  const submit = hooks.UserPromptSubmit[0].hooks[0];
  const invoke = (name: string, input: unknown) => hub.request('operation.invoke', { name, input });
  const set = (position: unknown) => invoke('device.location.set', { position });
  const fix = {
    latitude: 12.3456789,
    longitude: -11.223344,
    accuracyMeters: 9,
    timestampMs: Date.now() + 30000,
  };
  assert.deepEqual(await set(fix), { accepted: true });
  assert.deepEqual(await set({ ...fix, timestampMs: fix.timestampMs - 1 }), {
    accepted: false,
    reason: 'stale',
  });
  let turns = 0;
  for (const inputMode of ['text', 'dictation', 'live_voice', 'text']) {
    if (turns === 3) {
      assert.deepEqual(await set(null), { accepted: true });
      assert.deepEqual(await set(fix), { accepted: false, reason: 'stale' });
    }
    const requestId = crypto.randomUUID();
    const receipt = await invoke('neo.message.send', {
      sessionId,
      requestId,
      inputMode,
      content: `Look near me ${turns}`,
    });
    assert(receipt.ok, receipt.reason);
    const stored = ['submitted', 'enqueued', 'deferred', 'consumed']
      .map((status) =>
        app.db.getSDKMessageRepo().getMessageByStatusAndUuid(sessionId, status, requestId)
      )
      .find(Boolean);
    assert(stored?.inputKind === 'human');
    assert(!JSON.stringify(stored).includes(String(fix.latitude)));
    scope.recordInput(stored);
    const prompt = stored.message.content.map((block) => block.text).join('\n');
    const runHook = () =>
      submit({ hook_event_name: 'UserPromptSubmit', session_id: sessionId, prompt }, undefined, {
        signal: new AbortController().signal,
      });
    const output = JSON.stringify(await runHook());
    assert.equal(output.includes(String(fix.latitude)), turns < 3, inputMode);
    scope.endTurn();
    assert(!JSON.stringify(await runHook()).includes(String(fix.latitude)));
    turns++;
  }
  console.log(JSON.stringify({ turns, privateTurns: 3, cleared: 1, storedLocations: 0 }));
} finally {
  await transport?.close();
  await app.cleanup();
}
