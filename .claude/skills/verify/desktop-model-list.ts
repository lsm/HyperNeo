import { withTodoOperationWork } from '../../../packages/daemon/tests/unit/helpers/todo-work.ts';
import assert from 'node:assert/strict';
import type { Session } from '../../../packages/shared/src/mod.ts';
import { MessageHub, WebSocketClientTransport } from '../../../packages/shared/src/mod.ts';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createOperationMcpHandler } from '../../../packages/daemon/src/lib/operations/mcp-adapter.ts';
import { NeoRepository } from '../../../packages/daemon/src/storage/repositories/neo-repository.ts';
import { NeoAskTodoRepository } from '../../../packages/daemon/src/storage/repositories/neo-ask-todo-repository.ts';
import { NeoTodoSessionRepository } from '../../../packages/daemon/src/storage/repositories/neo-todo-session-repository.ts';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import { configureLogger, LogLevel, subscribeToStructuredLogs } from '../../../packages/daemon/src/lib/logger.ts';

const run = resolve(process.argv.at(-1)!);
const eligibilityOnly = process.argv.slice(2, -1).includes('--eligibility-only');
const settingsOnly = process.argv.slice(2, -1).includes('--settings-only');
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
  const body = await request.json() as { model: string; stream?: boolean; messages?: { role: string; content: unknown }[] };
  const input = body.messages?.findLast((message) => message.role === 'user');
  if (body.stream && input && JSON.stringify(input.content).includes('Desktop model journey instruction:'))
    seen.push(body.model);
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
async function verifySettingsSave() {
  const valid = [
    { provider: 'custom:desk-first', model: 'desk-first', thinkingLevel: ' MEDIUM ' },
    { provider: 'anthropic', model: 'sonnet', thinkingLevel: 'medium' },
  ];
  const invalid = [valid[0], { ...valid[1], thinkingLevel: 'think16k' }];
  const save = (desktopControlModels: typeof valid) =>
    hub.request('settings.global.update', { updates: { desktopControlModels } });
  await save(valid);
  let refusal: string | null = null;
  try {
    await save(invalid);
  } catch (error) {
    refusal = String(error);
  }
  const saved = app.db.getGlobalSettings().desktopControlModels;
  writeFileSync(join(run, 'evidence/desktop-thinking-save.json'), JSON.stringify({ refusal, saved }, null, 2));
  assert.match(refusal ?? '', /desktopControlModels\[1\]\.thinkingLevel.*think16k.*medium/);
  assert.deepEqual(saved, [{ ...valid[0], thinkingLevel: 'medium' }, valid[1]]);
  console.log('desktop thinking save PASS accepted=1 refused=1 rows=2');

  await endpoint('desk-first', 'anthropic-messages');
  await hub.request('models.list', { forceRefresh: true });
  configureLogger({ level: LogLevel.WARN });
  const warnings: string[] = [];
  const unsubscribe = subscribeToStructuredLogs(({ level, module, message }) => {
    if (level === 'warn' && module === 'hyperneo:daemon:desktop-model-list') warnings.push(message);
  });
  try {
    const sessionId = await app.sessionManager.createSession({
      title: 'Desktop thinking verification',
      workerTemplate: 'worker.desktop',
    });
    const worker = (await app.sessionManager.getSessionAsync(sessionId))!.getSessionData();
    const { model, thinkingLevel } = worker.config;
    writeFileSync(join(run, 'evidence/desktop-thinking-worker.json'), JSON.stringify({ model, thinkingLevel, warnings }, null, 2));
    assert.equal(model, 'desk-first');
    assert.equal(thinkingLevel, 'medium');
    assert.equal(warnings.length, 0);
    console.log('desktop thinking worker PASS model=desk-first level=medium warnings=0');
  } finally {
    unsubscribe();
  }
}

async function verifyDesktopStart() {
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
    { provider: 'custom:desk-first', model: 'desk-first', thinkingLevel: 'low' },
    { provider: 'custom:desk-second', model: 'desk-second', thinkingLevel: 'low' },
  ];
  await hub.request('settings.global.update', { updates: { desktopControlModels: list } });
  const sql = app.db.getDatabase();
  const now = new Date().toISOString();
  const root = `neo:${crypto.randomUUID()}`;
  sql.prepare("INSERT INTO sessions (id,title,workspace_path,created_at,last_active_at,status,config,metadata) VALUES (?, 'Synthetic Neo', ?, ?, ?, 'active', ?, '{}')")
    .run(root, run, now, now, JSON.stringify({ model: 'desk-second', provider: 'custom:desk-second' }));
  new NeoRepository(sql).reserveBinding({ sessionId: root, kind: 'neo', projectId: null });
  const neo = createOperationMcpHandler(app.sessionManager.getOperationRegistry(), () => ({ sessionId: root, role: 'neo' }));
  const fromNeo = async (name: string, input: Record<string, unknown>) =>
    JSON.parse((await neo({ name, input: withTodoOperationWork(name, input) })).content[0].text);
  const readPack = async () => {
    const pack = await fromNeo('neo.pack.read', { id: 'computer-use' });
    assert(pack.ok, JSON.stringify(pack));
    assert.match(pack.instructions, /target\.model/);
    const data = pack.instructions.split('\n\nDesktop Control Models (data):\n')[1];
    assert(data, 'Computer-use guidance did not include the saved desktop model list');
    return JSON.parse(data);
  };
  const packModels = await readPack();
  assert.deepEqual(packModels, list.map(({ provider, model }) => ({ provider, model })));
  app.jobProcessor.start();
  const ask = new NeoAskTodoRepository(sql);
  const desktopTodo = async (title: string, identity: Record<string, string> | null = {}) => {
    const opened = await fromNeo('neo.matter.propose', { title, sourcePlan: null, request: `${title}?`, desktopApps: ['com.apple.calculator'] });
    assert(opened.ok, JSON.stringify(opened));
    const answered = await hub.request<{ ok: boolean }>('operation.invoke', {
      name: 'neo.question.answer', input: { questionId: ask.listQuestions(opened.matter.id)[0]!.id, answer: 'yes' },
    });
    assert(answered.ok, JSON.stringify(answered));
    return fromNeo('neo.todo.add', {
      askId: opened.matter.id, title, plan: false, after: [], instruction: `Desktop model journey instruction: ${title}.`, desktopApps: ['com.apple.calculator'],
      check: { pack: 'core', kind: 'evidence', params: { path: join(run, 'evidence', 'done') } },
      ...(identity ? { target: { verb: 'start', adapter: 'hyperneo', ...identity } } : {}),
    });
  };

  const added = await desktopTodo('Read the Calculator display', {
    model: 'desk-second', provider: 'custom:desk-second', effort: 'medium',
  });
  const ref = added.todo ? new NeoTodoSessionRepository(sql).readRef(added.todo.id) : null;
  const eligible = list.map(({ model, provider }) =>
    catalog.models.find((entry) => entry.id === model && entry.provider === provider)?.desktopControlEligible
  );
  writeFileSync(join(run, 'evidence/desktop-model-list-admission.json'), JSON.stringify({
    settingsEndpoints: endpoints.length,
    eligible,
    bound: !!ref,
    reason: added.todo ? ask.getTodo(added.todo.id)?.blockedReason : added.reason,
  }, null, 2));
  assert(added.ok && added.todo, JSON.stringify(added));
  assert.deepEqual(eligible, [false, true, true]);
  assert(ref, JSON.stringify(added));
  const { session: worker } = await hub.request<{ session: Session }>('session.get', { sessionId: ref.id });
  for (let i = 0; i < 300 && !seen.length; i++) await delay(100);
  const started = {
    template: worker.metadata.workerTemplate,
    model: worker.config.model,
    provider: worker.config.provider,
    effort: worker.config.thinkingLevel,
    chain: worker.metadata.desktopControlChain,
    modelRequests: seen,
  };
  writeFileSync(join(run, 'evidence/desktop-model-list-start.json'), JSON.stringify(started, null, 2));
  assert.deepEqual(started, {
    template: 'worker.desktop',
    model: 'desk-second',
    provider: 'custom:desk-second',
    effort: 'low',
    chain: [list[2], list[1]],
    modelRequests: ['desk-second'],
  });
  const read = () => fromNeo('neo.todo.read', { todoId: added.todo.id });
  const picked = await read();
  assert.deepEqual(picked.startConfiguration, {
    requestedModel: 'desk-second', requestedEffort: null, actualModel: 'desk-second', actualEffort: 'low',
  });
  console.log('desktop model pick PASS model=desk-second chain=2');

  const unlisted = await desktopTodo('Refuse an unlisted model', { model: 'not-listed' });
  assert.equal(unlisted.ok, false, JSON.stringify(unlisted));
  assert.match(unlisted.reason, /desktop_model_not_in_list.*custom:desk-first\/desk-first.*custom:desk-second\/desk-second/);
  assert.equal(unlisted.todo, undefined);
  console.log('desktop model admission PASS refused=1');

  const beforeOrdered = seen.length;
  const ordered = await desktopTodo('Use the saved order');
  assert(ordered.ok && ordered.todo, JSON.stringify(ordered));
  const orderedRead = await fromNeo('neo.todo.read', { todoId: ordered.todo.id });
  assert.equal(orderedRead.startConfiguration.requestedModel, null);
  assert.equal(orderedRead.startConfiguration.actualModel, 'desk-first');
  for (let i = 0; i < 300 && seen.length === beforeOrdered; i++) await delay(100);
  assert.deepEqual(seen.slice(beforeOrdered), ['desk-first']);
  console.log('desktop model order PASS model=desk-first');

  const rejectedEdit = await fromNeo('neo.todo.edit', {
    todoId: added.todo.id, target: { verb: 'start', adapter: 'hyperneo', model: 'not-listed' },
  });
  assert.equal(rejectedEdit.ok, false, JSON.stringify(rejectedEdit));
  assert.match(rejectedEdit.reason, /desktop_model_not_in_list/);
  assert.deepEqual((await read()).startConfiguration, picked.startConfiguration);
  const savedAlias = 'DESK-FIRST';
  await hub.request('settings.global.update', {
    updates: { desktopControlModels: [list[0], { ...list[1], model: savedAlias }, list[2]] },
  });
  const edited = await fromNeo('neo.todo.edit', {
    todoId: added.todo.id, target: { verb: 'start', adapter: 'hyperneo', model: savedAlias, effort: 'medium' },
  });
  assert(edited.ok, JSON.stringify(edited));
  assert.deepEqual((await read()).startConfiguration, { ...picked.startConfiguration, requestedModel: savedAlias });
  const beforeRetarget = seen.length;
  const moved = await fromNeo('neo.todo.retarget', { todoId: added.todo.id, fromRef: ref });
  assert(moved.ok, JSON.stringify(moved));
  const movedRef = new NeoTodoSessionRepository(sql).readRef(added.todo.id);
  assert(movedRef && movedRef.id !== ref.id, JSON.stringify(moved));
  const { session: replacement } = await hub.request<{ session: Session }>('session.get', { sessionId: movedRef.id });
  assert.equal(replacement.config.model, 'desk-first');
  assert.equal(replacement.config.thinkingLevel, 'low');
  for (let i = 0; i < 300 && seen.length === beforeRetarget; i++) await delay(100);
  assert.deepEqual(seen.slice(beforeRetarget), ['desk-first']);
  const retargeted = (await read()).startConfiguration;
  assert.deepEqual(retargeted, {
    requestedModel: savedAlias, requestedEffort: null, actualModel: 'desk-first', actualEffort: 'low',
  });
  writeFileSync(join(run, 'evidence/desktop-model-list-picks.json'), JSON.stringify({
    picked: picked.startConfiguration, unlisted, rejectedEdit, retargeted,
  }, null, 2));
  console.log('desktop model retarget PASS model=desk-first edits=2');

  await hub.request('settings.global.update', {
    updates: { desktopControlModels: [], model: 'desk-first', modelProvider: 'custom:desk-first' },
  });
  const clearedPackModels = await readPack();
  assert.deepEqual(clearedPackModels, []);
  writeFileSync(join(run, 'evidence/desktop-model-list-guidance.json'), JSON.stringify({ packModels, clearedPackModels }, null, 2));
  console.log('desktop model guidance PASS listed=3 cleared=0');
  const beforeDefault = seen.length;
  const defaultTodo = await desktopTodo('Read Calculator with the session default', null);
  assert(defaultTodo.ok && defaultTodo.todo, JSON.stringify(defaultTodo));
  const defaultRef = new NeoTodoSessionRepository(sql).readRef(defaultTodo.todo.id);
  assert(defaultRef, JSON.stringify(defaultTodo));
  assert.notEqual(defaultRef.id, ref.id);
  const defaultWorker = (await app.sessionManager.getSessionAsync(defaultRef.id))!.getSessionData();
  for (let i = 0; i < 300 && seen.length === beforeDefault; i++) await delay(100);
  const defaulted = {
    template: defaultWorker.metadata.workerTemplate,
    model: defaultWorker.config.model,
    chain: defaultWorker.metadata.desktopControlChain ?? null,
    modelRequests: seen.slice(beforeDefault),
  };
  writeFileSync(join(run, 'evidence/desktop-model-list-default.json'), JSON.stringify(defaulted, null, 2));
  assert.deepEqual(defaulted, {
    template: 'worker.desktop', model: 'desk-first', chain: null, modelRequests: ['desk-first'],
  });
  console.log('desktop model list empty PASS model=desk-first chain=0');

  const requestsBefore = seen.length;
  await hub.request('settings.global.update', { updates: { desktopControlModels: list } });
  const refused = await desktopTodo('Refuse a listed model without screenshot support', { model: 'eyes-off' });
  const refusedTodo = refused.todo ? ask.getTodo(refused.todo.id) : null;
  const outcome = {
    added: refused.ok,
    bound: refused.todo ? !!new NeoTodoSessionRepository(sql).readRef(refused.todo.id) : false,
    state: refusedTodo?.state ?? null,
    blockedReason: refusedTodo?.blockedReason ?? null,
    error: refused.error ?? refused.reason ?? null,
    modelRequests: seen.slice(requestsBefore),
  };
  writeFileSync(join(run, 'evidence/desktop-model-list-refused.json'), JSON.stringify(outcome, null, 2));
  assert.equal(outcome.bound, false, JSON.stringify(outcome));
  assert.deepEqual(outcome.modelRequests, [], JSON.stringify(outcome));
  assert.match(JSON.stringify(outcome), /custom:eyes-off\/eyes-off.*desktop-control model list/, JSON.stringify(outcome));
  console.log('desktop model pick unavailable PASS no fallback');

  if (!eligibilityOnly) {
    await hub.request('settings.global.update', { updates: { desktopControlModels: list } });
    overloaded.add('desk-first');
    const before = seen.length;
    const moved = await desktopTodo('Read the Calculator memory');
    assert(moved.ok && moved.todo, JSON.stringify(moved));
    const movedRef = new NeoTodoSessionRepository(sql).readRef(moved.todo.id)!;
    for (let i = 0; i < 3000; i++) {
      const data = (await app.sessionManager.getSessionAsync(movedRef.id))!.getSessionData();
      if (data.config.model === 'desk-second') break;
      await delay(100);
    }
    const movedData = (await app.sessionManager.getSessionAsync(movedRef.id))!.getSessionData();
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
  }
}

try {
  await app.jobProcessor.stop();
  await transport.connect();
  if (settingsOnly) await verifySettingsSave();
  else await verifyDesktopStart();
} finally {
  transport.disconnect?.();
  await app.cleanup?.();
  mock.stop(true);
}
process.exit(0);
