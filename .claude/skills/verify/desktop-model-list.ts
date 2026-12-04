import assert from 'node:assert/strict';
import { MessageHub, WebSocketClientTransport } from '../../../packages/shared/src/mod.ts';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';

const run = resolve(process.argv.at(-1)!);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
for (const name of ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN', 'OPENAI_API_KEY']) assert(!process.env[name]);
mkdirSync(join(run, 'evidence'), { recursive: true });

const seen: string[] = [];
const overloaded = new Set<string>();
const mock = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(request) {
  const path = new URL(request.url).pathname;
  if (path.endsWith('/models')) return Response.json({ data: [] });
  if (path.endsWith('/count_tokens')) return Response.json({ input_tokens: 20 });
  if (!path.endsWith('/messages')) return Response.json({});
  const body = await request.json() as { model: string; stream?: boolean; messages?: unknown[] };
  if (body.stream) seen.push(body.model);
  if (overloaded.has(body.model))
    return Response.json({ type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } }, { status: 529 });
  const usage = { input_tokens: 20, output_tokens: 5 };
  const message = { id: 'msg_list', type: 'message', role: 'assistant', model: body.model, content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn', stop_sequence: null, usage };
  if (!body.stream) return Response.json(message);
  const event = (type: string, data: unknown) => `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
  return new Response([
    event('message_start', { type: 'message_start', message: { ...message, content: [], stop_reason: null } }),
    event('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }),
    event('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'ok' } }),
    event('content_block_stop', { type: 'content_block_stop', index: 0 }),
    event('message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage }),
    event('message_stop', { type: 'message_stop' }),
  ].join(''), { headers: { 'content-type': 'text/event-stream' } });
} });

const { createDaemonApp } = await import('../../../packages/daemon/src/app.ts');
const { getConfig } = await import('../../../packages/daemon/src/config.ts');
const app = await createDaemonApp({
  config: {
    ...getConfig({ host: '127.0.0.1', port: 0, dbPath: join(run, 'data/daemon.db'), workspaceRoot: run }),
    disableWorktrees: true,
    disableGoalProcessing: true,
  },
  verbose: false,
});
assert(![8399, 8499].includes(app.server.port));
const hub = new MessageHub({ defaultSessionId: 'global' });
const transport = new WebSocketClientTransport({
  url: `ws://127.0.0.1:${app.server.port}/ws`,
  createSocket: (url) => createLocalSocket(url),
});
hub.registerTransport(transport);
const endpoint = (id: string, type: 'anthropic-messages' | 'openai-chat') => {
  const baseUrl = `http://127.0.0.1:${mock.port}`;
  return hub.request('providers.create', {
    params: {
      providerId: `custom:${id}`,
      displayName: id,
      kind: 'custom_endpoint',
      authType: 'none',
      isEnabled: true,
      baseUrl,
      customEndpointConfigJson: JSON.stringify({
        id, name: id, type, baseUrl, models: [{ id, name: id }],
      }),
    },
  });
};
try {
  await transport.connect();
  await endpoint('eyes-off', 'openai-chat');
  await endpoint('desk-first', 'anthropic-messages');
  await endpoint('desk-second', 'anthropic-messages');
  const { endpoints } = await hub.request<{ endpoints: unknown[] }>('customEndpoints.list', {});
  assert.deepEqual(endpoints, []);
  const catalog = await hub.request<{
    models: { id: string; provider: string; desktopControlEligible: boolean }[];
  }>('models.list', { forceRefresh: true });
  const list = [
    { provider: 'custom:eyes-off', model: 'eyes-off' },
    { provider: 'custom:desk-first', model: 'desk-first', thinkingLevel: 'think8k' },
    { provider: 'custom:desk-second', model: 'desk-second' },
  ];
  await hub.request('settings.global.update', { updates: { desktopControlModels: list } });
  const eligible = list.map(({ model, provider }) =>
    catalog.models.find((entry) => entry.id === model && entry.provider === provider)?.desktopControlEligible
  );
  const createWorker = (title: string) => app.sessionManager.createSession({
    title, workspacePath: run, workerTemplate: 'worker.desktop', toolProfile: 'desktop',
    config: { settingSources: [], sdkToolsPreset: [], coordinatorMode: false },
  });
  const sessionId = await createWorker('Read the Calculator display').catch((error: unknown) => {
    writeFileSync(join(run, 'evidence/desktop-model-list-admission.json'), JSON.stringify({
      settingsEndpoints: endpoints.length, eligible, reason: String(error),
    }, null, 2));
    throw error;
  });
  assert.deepEqual(eligible, [false, true, true]);
  const worker = app.sessionManager.getSession(sessionId)!.getSessionData();
  await hub.request('message.send', { sessionId, content: 'Reply with ok.' });
  for (let i = 0; i < 300 && !seen.length; i++) await delay(100);
  const started = {
    eligible,
    template: worker.metadata.workerTemplate,
    model: worker.config.model,
    provider: worker.config.provider,
    effort: worker.config.thinkingLevel,
    chain: worker.metadata.desktopControlChain,
    modelRequests: seen,
  };
  writeFileSync(join(run, 'evidence/desktop-model-list-start.json'), JSON.stringify(started, null, 2));
  assert.deepEqual(started, {
    eligible: [false, true, true],
    template: 'worker.desktop',
    model: 'desk-first',
    provider: 'custom:desk-first',
    effort: 'think8k',
    chain: list.slice(1),
    modelRequests: ['desk-first'],
  });
  console.log('desktop model list start PASS model=desk-first chain=2 skipped=eyes-off');

  overloaded.add('desk-first');
  const before = seen.length;
  const movedId = await createWorker('Read the Calculator memory');
  await hub.request('message.send', { sessionId: movedId, content: 'Reply with ok again.' });
  for (let i = 0; i < 3000; i++) {
    const data = (await app.sessionManager.getSessionAsync(movedId))!.getSessionData();
    if (data.config.model === 'desk-second') break;
    await delay(100);
  }
  const movedData = (await app.sessionManager.getSessionAsync(movedId))!.getSessionData();
  const recovered = {
    model: movedData.config.model,
    provider: movedData.config.provider,
    modelLimits: movedData.metadata.modelLimits ?? null,
    modelRequests: seen.slice(before),
  };
  writeFileSync(join(run, 'evidence/desktop-model-list-recovered.json'), JSON.stringify(recovered, null, 2));
  assert.equal(recovered.model, 'desk-second', JSON.stringify(recovered));
  assert.equal(recovered.provider, 'custom:desk-second', JSON.stringify(recovered));
  assert.equal(recovered.modelLimits, null, JSON.stringify(recovered));
  assert(recovered.modelRequests.filter((model) => model === 'desk-first').length > 1, JSON.stringify(recovered));
  console.log(`desktop model list overload PASS moved desk-first -> desk-second with no model limit recorded`);

  await hub.request('settings.global.update', { updates: { desktopControlModels: list.slice(0, 1) } });
  const requestsBefore = seen.length;
  const refusedId = crypto.randomUUID();
  await assert.rejects(app.sessionManager.createSession({
    sessionId: refusedId, workspacePath: run, workerTemplate: 'worker.desktop', toolProfile: 'desktop',
  }), /desktop-control model list/);
  const outcome = {
    created: !!app.sessionManager.getSessionFromDB(refusedId),
    modelRequests: seen.slice(requestsBefore),
  };
  writeFileSync(join(run, 'evidence/desktop-model-list-refused.json'), JSON.stringify(outcome, null, 2));
  assert.deepEqual(outcome, { created: false, modelRequests: [] });
  console.log('desktop model list exhausted PASS refused without the default model');
} finally {
  transport.disconnect?.();
  await app.cleanup?.();
  mock.stop(true);
}
process.exit(0);
