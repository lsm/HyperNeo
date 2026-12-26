import { approveStandaloneProposal } from './accepted-ask-fixtures.ts';
import { mock } from 'bun:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { NeoTodoSessionRepository } from '../../../packages/daemon/src/storage/repositories/neo-todo-session-repository.ts';
import { planSessionCommand } from '../../../packages/cli/src/session-cli.ts';
import { registerOperationMcpTools } from '../../../packages/daemon/src/lib/operations/mcp-server.ts';
import { createOperationRegistry } from '../../../packages/daemon/src/lib/operations/registry.ts';
import { createNeoOperations, createNeoService } from '../../../packages/daemon/tests/unit/helpers/neo-service.ts';
import { createCodexDesktopAdapter } from '../../../packages/daemon/src/lib/drivers/codex-desktop-adapter.ts';
import { createClaudeCodeAdapter } from '../../../packages/daemon/src/lib/drivers/claude-code-adapter.ts';
import { createWorkVerbOperations } from '../../../packages/daemon/src/lib/drivers/work-operations.ts';
import { neoStartPlace } from '../../../packages/daemon/src/lib/neo/start-place.ts';
import { remoteDaemons } from '../../../packages/daemon/src/lib/remote-daemons/registry.ts';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { AnthropicProvider } from '../../../packages/daemon/src/lib/providers/anthropic-provider.ts';
import { getAvailableModels, setModelsCache } from '../../../packages/daemon/src/lib/model-service.ts';
import { saveNeoPackPreference } from '../../../packages/daemon/src/lib/neo/preferences.ts';
import { getProviderRegistry } from '../../../packages/daemon/src/lib/providers/registry.ts';
import { createOperationMcpHandler } from '../../../packages/daemon/src/lib/operations/mcp-adapter.ts';
import { NeoRepository } from '../../../packages/daemon/src/storage/repositories/neo-repository.ts';
import { NeoAskTodoRepository } from '../../../packages/daemon/src/storage/repositories/neo-ask-todo-repository.ts';
import type { Provider } from '../../../packages/shared/src/provider/index.ts';

const run = resolve(process.argv.at(-1)!);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
assert(!existsSync(join(run, 'data')));
for (const key of ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN'])
  assert.equal(process.env[key], undefined, `${key} must be unset`);
mkdirSync(join(run, 'evidence'), { recursive: true });
const evidence: unknown[] = [];
const sender = 'neo:10000000-0000-4000-8000-000000000031';
globalThis.fetch = (() => {
  throw new Error('External HTTP is disabled');
}) as typeof fetch;

type Candidate = { number: number; model: string; effort: string; reason?: string };
let stubEffort = 'medium';
const judged: { model: string; task: Record<string, unknown>; candidates: Candidate[] }[] = [];
const sdk = await import('../../../packages/daemon/node_modules/@anthropic-ai/claude-agent-sdk/sdk.mjs');
mock.module('@anthropic-ai/claude-agent-sdk', () => ({
  ...sdk,
  query: (request: { prompt: string; options: { model: string; systemPrompt?: { append?: string } } }) => {
    if (!request.options.systemPrompt?.append?.includes('cheapest eligible line')) return sdk.query(request);
    const { task, candidates } = JSON.parse(request.prompt) as { task: Record<string, unknown>; candidates: Candidate[] };
    judged.push({ model: request.options.model, task, candidates });
    evidence.push({ judge: { model: request.options.model, task, candidates } });
    const weak = (task.harder as { line?: { model: string } } | undefined)?.line?.model;
    const pick = candidates.find((entry) => entry.effort === stubEffort && entry.model !== weak) ?? candidates[0];
    const text = JSON.stringify({ line: pick.number, reason: `Stub judge kept ${pick.reason ?? 'the line'}` });
    return (async function* () {
      yield { type: 'assistant', message: { content: [{ type: 'text', text }], usage: { input_tokens: 100, output_tokens: 10 } } };
    })();
  },
}));

const app = await createDaemonApp({
  config: getConfig({ port: 0, host: '127.0.0.1', dbPath: join(run, 'data/daemon.db') }),
  verbose: false,
});
try {
  await app.jobProcessor.stop();
  assert.notEqual(app.server.port, 8399);
  const db = app.db.getDatabase();
  const store = new NeoAskTodoRepository(db);
  await app.settingsManager.updateGlobalSettings({
    neo: { packs: ['coding', 'model-routing'] },
    judgeModel: { provider: 'anthropic', model: 'claude-sonnet-5-5' },
  });
  db.prepare(
    "INSERT INTO sessions (id,title,workspace_path,created_at,last_active_at,status,config,metadata) VALUES (?, 'Synthetic Neo', '/tmp', '2026-12-13T00:00:00Z', '2026-12-13T00:00:00Z', 'active', '{\"queryMode\":\"manual\"}', '{}')"
  ).run(sender);
  new NeoRepository(db).reserveBinding({ sessionId: sender, kind: 'neo', projectId: null });
  const handler = createOperationMcpHandler(
    () => app.sessionManager.getOperationRegistry(),
    () => ({ sessionId: sender, role: 'neo' })
  );
  const call = async (name: string, input: unknown) => {
    const reply = await handler({ name, input });
    const result = JSON.parse(reply.content[0].text);
    evidence.push({ name, input, isError: reply.isError ?? false, result });
    return result;
  };

  getProviderRegistry().register({ id: 'anthropic', isAvailable: async () => true, getModels: async () => [], buildSdkConfig: () => ({ envVars: {}, isAnthropicCompatible: true }) } as unknown as Provider);
  const catalog = new AnthropicProvider({});
  setModelsCache(
    new Map([
      [
        'global',
        catalog.convertSdkModels(
          ['sonnet', 'opus'].map((value) => ({
            value,
            resolvedModel: `claude-${value}-5-5`,
            displayName: value,
            description: '',
            supportsEffort: true,
            supportedEffortLevels: ['low', 'medium', 'high'],
          }))
        ),
      ],
    ])
  );

  const matter = await approveStandaloneProposal(
    store,
    await call('neo.matter.propose', { title: 'Synthetic routing', sourcePlan: null, goal: false, request: 'Synthetic request', todos: [] })
  );
  const first = await call('neo.todo.add', {
    askId: matter.id,
    title: 'Synthetic gate',
    check: { pack: 'core', kind: 'evidence', params: { path: join(run, 'evidence/done.txt') } },
    plan: false,
    instruction: 'Synthetic gate step',
    named: { workKind: 'general' },
    estimate: { steps: 1, by: 'neo' },
    after: [],
  });
  assert.equal(first.ok, true, JSON.stringify(first));
  const gate = first.todo.id;

  const line = { harness: 'hyperneo', provider: 'anthropic', model: 'opus', effort: 'medium' };
  const ranking = await call('neo.model.rank', {
    kind: 'operate',
    lines: [line],
  });
  assert.equal(ranking.size, undefined);
  assert.ok(ranking.rankingId);
  const sized = ranking.ranked[0].line;
  const add = (title: string, rankingId?: string, automatic = false) =>
    call('neo.todo.add', {
      askId: matter.id,
      title,
      check: { pack: 'core', kind: 'evidence', params: { path: join(run, 'evidence/done.txt') } },
      plan: false,
      instruction: `${title} step`,
      named: { workKind: 'operate' },
      estimate: { steps: 2, by: 'neo' },
      after: [gate],
      target: { verb: 'start', adapter: 'hyperneo', ...(automatic ? {} : { provider: 'anthropic', model: sized.model, effort: sized.effort }) },
      ...(rankingId ? { rankingId } : {}),
    });
  const routed = await add('Synthetic routed', ranking.rankingId);
  const unranked = await add('Synthetic unranked');
  const refused = await handler({
    name: 'neo.todo.add',
    input: { askId: matter.id, title: 'Synthetic forged', check: { pack: 'core', kind: 'evidence', params: { path: join(run, 'evidence/done.txt') } }, plan: false, instruction: 'x', named: { workKind: 'operate', routing: {} }, estimate: { steps: 1, by: 'neo' }, after: [gate] },
  });
  assert.equal(routed.ok, true, JSON.stringify(routed));
  assert.equal(unranked.ok, true, JSON.stringify(unranked));
  assert.equal(refused.isError, true, 'Neo cannot write routing itself');

  const stored = (id: string) => store.getTodo(id)?.named?.routing as Record<string, unknown> | undefined;
  const observed = {
    sized,
    routed: stored(routed.todo.id),
    unranked: stored(unranked.todo.id),
    gate: stored(gate) ?? null,
  };
  evidence.push({ observed });
  console.log(JSON.stringify(observed, null, 2));
  assert.deepEqual({ model: sized.model, effort: sized.effort }, { model: 'opus', effort: 'medium' });
  assert.equal(observed.routed?.login, 'anthropic');
  assert.equal((observed.routed?.rankedFirst as { login: string }).login, 'anthropic');
  assert.equal(observed.routed?.admitted, true);
  assert.equal(observed.unranked?.rankedFirst, null);
  assert.equal(observed.unranked?.admitted, null);
  assert.equal(observed.gate, null);
  const scope = { kind: 'global' as const, key: '' };
  const initial = getAvailableModels('global');
  const haiku = { ...initial[0], id: 'synthetic-haiku', alias: 'haiku', tier: 'cheap' as const };
  setModelsCache(new Map([['global', [haiku, ...initial]]]));
  const policy = [
    { line: { provider: 'anthropic', model: haiku.id }, allow: true, minEffort: 'medium', maxEffort: 'medium' },
    { line: { provider: 'anthropic', model: 'opus' }, allow: false },
  ];
  const propose = (requestId: string, value: unknown[]) => call('pack.preferences.ask', {
    requestId, values: [{ pack: 'model-routing', scope, key: 'rules', value }],
  });
  const invalid = await propose('invalid-range', [{ ...policy[0], minEffort: 'high', maxEffort: 'low' }]);
  assert.equal(invalid.ok, false);
  const card = await propose('model-bounds', policy);
  assert.equal(card.ok, true, JSON.stringify(card));
  const question = await call('neo.question.get', { questionId: card.questionId });
  assert.match(question.question.text, /synthetic-haiku/);
  assert.match(question.question.text, /minimum effort medium/);
  assert.match(question.question.text, /maximum effort medium/);
  assert.match(question.question.text, /exclude/);
  stubEffort = 'low';
  const before = await add('Release before approval', undefined, true);
  assert.equal(before.todo.named.routing.line.model, haiku.id);
  assert.equal(before.todo.named.routing.line.effort, 'low');
  const answer = app.sessionManager.getOperationRegistry().entries.find(op => op.name === 'neo.question.answer')!;
  const applied = await answer.execute({ questionId: card.questionId, answer: 'Apply these settings' }, {source: 'rpc', principal: 'local'});
  assert.equal(applied.ok, true, JSON.stringify(applied));
  const approved = await call('pack.preferences.get', { pack: 'model-routing', scope, key: 'rules' });
  assert.deepEqual(approved.preference.value, policy);
  const release = await add('Release after approval', undefined, true);
  stubEffort = 'medium';
  assert.deepEqual(judged.at(-1)!.candidates.map((entry) => entry.effort), ['medium']);
  const config = (await call('neo.todo.read', {todoId: release.todo.id})).startConfiguration;
  assert.equal(config.requestedModel, haiku.id);
  assert.equal(config.requestedEffort, 'medium');
  saveNeoPackPreference(db, 'model-routing', scope, 'routes', [
    { kind: 'operate', lines: [{ ...policy[0].line, effort: 'high' }] }
  ], Date.now());
  const capped = await add('Saved high effort', undefined, true);
  assert.match(capped.reason, /excluded by a rule/);
  saveNeoPackPreference(db, 'model-routing', scope, 'routes', [], Date.now());
  setModelsCache(new Map([['global', initial]]));
  const unavailable = await add('No allowed model', undefined, true);
  assert.match(unavailable.reason, /identity_required/);
  console.log(JSON.stringify({ release: config.requestedModel, before: before.todo.named.routing.line.effort, after: config.requestedEffort, capped: capped.reason, unavailable: unavailable.reason }));
  const rules = (lines: unknown[]) => saveNeoPackPreference(db, 'model-routing', scope, 'rules', lines.map(line => ({ line, never: { kinds: ['operate'] } })), Date.now());
  rules([{ provider: 'anthropic', model: 'sonnet' }]);
  const alternate = await add('Excluded cheap tier', undefined, true);
  rules([]);
  const automatic = await add('Synthetic automatic', undefined, true);
  assert.equal(automatic.ok, true, JSON.stringify(automatic));
  const saved = stored(automatic.todo.id);
  assert.equal(saved?.automatic, true);
  assert.deepEqual(saved?.judgeTokens, { input: 100, output: 10 });
  assert.equal((saved?.rankedFirst as { reason: string }).reason, 'Stub judge kept usage unknown');
  assert.deepEqual(saved?.line, { harness: 'hyperneo', provider: 'anthropic', model: 'claude-sonnet-5-5', effort: 'medium', daemon: null });
  assert.equal(judged.at(-1)!.model, 'claude-sonnet-5-5');
  assert.equal(judged.at(-1)!.task.title, 'Synthetic automatic');
  assert.deepEqual(judged.at(-1)!.candidates.map((entry) => `${entry.model}:${entry.effort}`), ['claude-sonnet-5-5:low', 'claude-sonnet-5-5:medium', 'claude-sonnet-5-5:high', 'claude-opus-5-5:low', 'claude-opus-5-5:medium', 'claude-opus-5-5:high']);
  const read = await call('neo.todo.read', { todoId: automatic.todo.id });
  assert.equal(read.startConfiguration.requestedModel, 'claude-sonnet-5-5');
  assert.equal(read.startConfiguration.requestedEffort, 'medium');
  const medium = await call('neo.todo.add', {
    askId: matter.id, title: 'Unestimated investigation', instruction: 'Check the cause.',
    named: { workKind: 'investigate' }, plan: false, after: [gate],
    check: { pack: 'core', kind: 'evidence', params: { path: join(run, 'evidence/unknown.txt') } },
    target: { verb: 'start', adapter: 'hyperneo' },
  });
  assert.equal(medium.ok, true, JSON.stringify(medium));
  for (const field of ['size', 'rule', 'table']) assert.equal(medium.todo.named.routing[field], undefined);
  assert.equal(medium.todo.named.routing.line.effort, 'medium');
  const todoId = automatic.todo.id;
  const sessions = new NeoTodoSessionRepository(db);
  const worker = await app.sessionManager.createSession({ title: 'Synthetic worker', workspacePath: join(run, 'home'), config: { queryMode: 'manual' } });
  const fromRef = { adapter: 'hyperneo', id: worker };
  sessions.recordRef(todoId, fromRef, Date.now());
  store.updateTodo(store.getTodo(todoId)!, { state: 'doing', startedAt: Date.now(), dependsOn: [] }, Date.now());
  const report = createOperationMcpHandler(
    () => app.sessionManager.getOperationRegistry(),
    () => ({ sessionId: worker, role: 'direct_task_worker' })
  );
  for (const harder of [medium.todo.id, todoId]) {
    const plan = planSessionCommand(['send', sender, '--harder', harder, 'More dependencies found'], worker);
    assert('value' in plan);
    const reply = await report(plan.value);
    evidence.push({ harder, reply });
    const result = JSON.parse(reply.content[0].text);
    assert.equal(result.kind, harder === todoId ? 'accepted' : 'rejected', JSON.stringify(reply));
  }
  let workerReport: ReturnType<typeof createOperationMcpHandler> | undefined;
  registerOperationMcpTools(
    (name, _description, _schema, invoke) => { if (name === 'report') workerReport = invoke; },
    () => app.sessionManager.getOperationRegistry(),
    () => ({ sessionId: worker, role: 'direct_task_worker' }),
    undefined, 'worker', () => ({ to: sender, todoId })
  );
  assert(workerReport);
  const duplicate = await workerReport({ kind: 'done', text: 'Another dependency found', harder: true });
  evidence.push({ duplicate });
  assert.equal(duplicate.content[0].text, 'Report received.');
  assert.deepEqual(stored(todoId), { ...saved, harder: { report: 'Needs a stronger line. The next automatic start asks the model judge again.\nAnother dependency found' } });
  assert.deepEqual(sessions.readRef(todoId), fromRef);
  const starts: unknown[] = [];
  const registry = createOperationRegistry(app.sessionManager.getOperationRegistry().entries.map((op) =>
    op.name === 'work.start' ? { ...op, execute: async (input) => {
      starts.push(input);
      evidence.push({ start: input });
      return { ok: true, value: { ref: { adapter: 'hyperneo', id: 'synthetic-replacement' }, title: 'Replacement', place: { machine: 'fixture', folder: run, name: 'fixture' }, status: 'running', lastActivityAt: Date.now() } };
    } } : op));
  app.sessionManager.setOperationRegistryProvider(() => registry);
  const next = await call('neo.todo.retarget', { todoId, fromRef });
  assert.equal(next.ok, true, JSON.stringify(next));
  assert.equal(starts.length, 1, JSON.stringify(next));
  assert.equal(next.todo.state, 'doing', JSON.stringify(next));
  assert.equal((starts[0] as { effort: string }).effort, 'medium');
  assert.equal((starts[0] as { model: string }).model, 'claude-opus-5-5');
  assert.deepEqual(stored(todoId)?.judgeTokens, { input: 200, output: 20 });
  assert.match(String((judged.at(-1)!.task.harder as { report: string }).report), /Another dependency found/);
  assert.equal(stored(todoId)?.harder, undefined);
  const reread = await call('neo.todo.read', { todoId });
  assert.equal(reread.startConfiguration.requestedModel, 'claude-opus-5-5');
  assert.equal(reread.startConfiguration.requestedEffort, 'medium');
  const models = getAvailableModels('global');
  getProviderRegistry().register({
    id: 'kimi',
    getModelForTier: () => 'k2',
    isAvailable: async () => true,
    getUsage: async () => ({
      supported: true,
      provider: 'kimi',
      windows: [{ label: 'week', used: 60, limit: 100, resetAt: null }],
    }),
  } as Provider);
  setModelsCache(new Map([['global', [...models, ...['other', 'k2'].map(id => ({ ...models[0], id, alias: id, tier: undefined, provider: 'kimi' }))]]]));
  const known = await add('Synthetic known', undefined, true);
  assert.equal(known.todo.named.routing.rankedFirst.login, 'kimi');
  assert.equal(known.todo.named.routing.line.model, 'k2');
  assert.match(known.todo.named.routing.rankedFirst.reason, /60% used/);
  const pinned = await call('neo.todo.add', {
    askId: matter.id, title: 'Provider only', instruction: 'Use the supplied provider.',
    plan: false, named: { workKind: 'general' }, after: [gate],
    check: { pack: 'core', kind: 'evidence', params: { path: join(run, 'evidence/pinned.txt') } },
    target: { verb: 'start', adapter: 'hyperneo', provider: 'anthropic' },
  });
  assert.equal(pinned.todo.named.routing.providerPinned, true);
  assert.equal(pinned.todo.named.routing.line.provider, 'anthropic');
  assert.equal(pinned.todo.named.routing.line.effort, 'medium');
  const affected = known.todo.id;
  const other = await app.sessionManager.createSession({ title: 'Other worker', workspacePath: join(run, 'home'), config: { queryMode: 'manual' } });
  const current = { adapter: 'hyperneo', id: other };
  sessions.recordRef(affected, current, Date.now());
  store.updateTodo(store.getTodo(affected)!, { state: 'doing', startedAt: Date.now(), dependsOn: [] }, Date.now());
  const notify = createOperationMcpHandler(() => registry, () => ({ sessionId: other, role: 'direct_task_worker' }));
  const receipt = await notify({ name: 'message.send', input: { to: sender, kind: 'done', harder: affected, text: 'More work' } });
  assert.equal(JSON.parse(receipt.content[0].text).kind, 'accepted');
  rules(['k2', 'other'].map(model => ({ provider: 'kimi', model })));
  const moved = await call('neo.todo.retarget', { todoId: affected, fromRef: current });
  rules([]);
  const observedDefaults = {
    defaultEffort: known.todo.named.routing.line.effort,
    alternate: alternate.todo?.named.routing.line.model ?? alternate.reason,
    promotedProvider: moved.todo?.named.routing.line.provider ?? moved.reason,
    starts: starts.length,
  };
  console.log(JSON.stringify(observedDefaults));
  assert.deepEqual(observedDefaults, {
    defaultEffort: 'medium', alternate: 'claude-opus-5-5', promotedProvider: 'anthropic', starts: 2,
  });
  saveNeoPackPreference(db, 'model-routing', scope, 'routes', [{ kind: 'operate', lines: [line] }], Date.now());
  const preferred = await add('Synthetic preferred', undefined, true);
  assert.equal(preferred.todo.named.routing.rankedFirst.login, 'anthropic');
  assert.equal(preferred.todo.named.routing.line.model, 'claude-opus-5-5');
  assert.equal(preferred.todo.named.routing.line.effort, 'medium');
  const native = createNeoService(app.db, app.sessionManager, app.messageHub, app.internalEventBus);
  try {
    let catalogFails = false;
    const adapter = createCodexDesktopAdapter({
      bootstrapServer: async () => ({
        call: async (method: string) => {
          assert.equal(method, 'model/list');
          if (catalogFails) throw new Error('Synthetic catalog unavailable');
          return { nextCursor: null, data: [{
            id: 'catalog-id', model: 'native-id', displayName: 'Native Model', isDefault: true,
            supportedReasoningEfforts: ['low', 'medium', 'high'].map(reasoningEffort => ({ reasoningEffort })),
          }] };
        },
        close: async () => {},
      }),
    } as Parameters<typeof createCodexDesktopAdapter>[0]);
    const claude = createClaudeCodeAdapter({ machine: 'local', spawn: () => assert.fail('No client launch') });
    const hyperneo = { ...claude, id: 'hyperneo', identity: { configurable: true } };
    native.workAdapters = () => [adapter, claude, hyperneo];
    const nativeAdd = createNeoOperations(native).find(op => op.name === 'neo.todo.add')!;
    const reads: string[] = [];
    const now = Date.now();
    const deliveries: unknown[] = [];
    const verbs = (machine: string) => createWorkVerbOperations({
      daemonName: machine,
      adapters: () => [adapter, claude, hyperneo].map(driver => ({
        ...driver,
        ...(driver === adapter && machine !== 'local' ? {
          startModels: async () => [{ id: 'native-' + machine, efforts: ['medium'] }]
        } : {}),
        start: async request => {
          deliveries.push({ machine, place: request.place, model: request.model, effort: request.effort });
          return { ok: true, value: { ref: { adapter: driver.id, id: 'intercepted' }, title: request.title,
            place: request.place, status: 'running', lastActivityAt: now } };
        },
      })),
      availableModels: async () => [...models, ...['spent','signed-out','roomy'].map(provider => ({
        ...models[0], id: provider + '-id', provider, alias: provider,
      }))],
      provider: id => ({
        isAvailable: async () => true,
        getAuthStatus: async () => ({ isAuthenticated: id !== 'signed-out' }),
        getUsage: async () => ({
          supported: true, provider: id, windows: [{
            label: '7 days', used: id === 'roomy' ? 37 : 100, limit: 100,
            resetAt: new Date(now + (machine === 'near' ? 1.3 : 7) * 86400000).toISOString(),
          }],
        }),
      } as Provider),
      usage: async () => {
        reads.push(machine);
        const usage = {
          fiveHour: { usedPercent: 21, resetAt: new Date(now + 3600000).toISOString() },
          weekly: { usedPercent: machine === 'local' ? 15 : 37, resetAt: new Date(now + (machine === 'near' ? 1.3 : 7) * 86400000).toISOString() },
          checkedAt: now,
        };
        return { [adapter.id]: usage, [claude.id]: usage };
      },
      startPlace: neoStartPlace({ db, machine, workspaceRoot: join(run, 'home', machine), policy: () => 'shared-home' }),
      remote: {
        list: () => remoteDaemons.list(),
        invoke: async (id, name, input) => {
          const op = verbs(id).find(entry => entry.name === name)!;
          return op.execute(op.inputSchema.parse(input), { source: 'rpc', device: {kind: 'daemon'} });
        },
      },
    });
    const local = verbs('local');
    const operations = createOperationRegistry(registry.entries.map(op =>
      op.name === nativeAdd.name ? nativeAdd : op.name === 'work.adapters' ? local.find(entry => entry.name === op.name)! : op));
    app.sessionManager.setOperationRegistryProvider(() => operations);
    const alias = await call('neo.todo.add', {
      askId: matter.id, title: 'Native alias', instruction: 'Use the supplied model.',
      plan: false, named: { workKind: 'general' }, after: [gate],
      check: { pack: 'core', kind: 'evidence', params: { path: join(run, 'evidence/native.txt') } },
      target: { verb: 'start', adapter: 'codex-desktop', model: 'native model' },
    });
    assert.equal(alias.ok, true, JSON.stringify(alias));
    const selected = (await call('neo.todo.read', { todoId: alias.todo.id })).startConfiguration;
    assert.equal(selected.requestedModel, 'native-id');
    assert.equal(selected.requestedEffort, 'medium');
    const fallback = { harness: 'codex-desktop', provider: 'openai', model: 'native-id', effort: 'high' };
    saveNeoPackPreference(db, 'model-routing', scope, 'routes', [{ kind: 'general', lines: [fallback] }], Date.now());
    catalogFails = true;
    const cold = await call('neo.todo.add', {
      askId: matter.id, title: 'Unavailable catalog', instruction: 'Use the saved route.',
      plan: false, named: { workKind: 'general' }, after: [gate],
      check: { pack: 'core', kind: 'evidence', params: { path: join(run, 'evidence/cold.txt') } },
      target: { verb: 'start', adapter: 'codex-desktop' },
    });
    assert.equal(cold.ok, true, JSON.stringify(cold));
    const recovered = (await call('neo.todo.read', { todoId: cold.todo.id })).startConfiguration;
    assert.equal(recovered.requestedModel, 'native-id');
    assert.equal(recovered.requestedEffort, 'high');
    console.log(JSON.stringify({ catalogFallback: recovered.requestedModel, effort: recovered.requestedEffort }));
    catalogFails = false;
    saveNeoPackPreference(db, 'model-routing', scope, 'routes', [{ kind: 'operate', lines: [line] }], Date.now());
    const list = remoteDaemons.list;
    try {
      remoteDaemons.list = () => ['far', 'near'].map(daemonId => ({ daemonId, url: 'https://example.invalid' }));
      for (const driver of [adapter, claude]) {
        reads.length = 0;
        const across = await call('neo.todo.add', {
          askId: matter.id, title: 'Across daemons ' + driver.id, instruction: 'Pick by quota.',
          plan: false, named: { workKind: 'general' }, after: [gate],
          check: { pack: 'core', kind: 'evidence', params: { path: join(run, 'evidence/' + driver.id + '.txt') } },
          target: { verb: 'start', adapter: driver.id },
        });
        assert.equal(across.ok, true, JSON.stringify(across));
        const selected = sessions.get(across.todo.id);
        const routing = across.todo.named.routing;
        evidence.push({ reads: [...reads], selected, routing });
        console.log(JSON.stringify({ reads, selected, routing }));
        assert.deepEqual(reads.sort(), ['far', 'local', 'near']);
        assert.equal(routing.rankedFirst.login, driver.id + '@near');
        assert.match(routing.rankedFirst.reason, /1.3 days/);
        assert.equal(routing.admitted, true);
        assert(selected?.verb === 'start' && selected.place?.daemon === 'near');
        if (driver === adapter) assert.equal(selected.model, 'native-near');
        const start = local.find(op => op.name === 'work.start')!;
        const outcome = await start.execute(start.inputSchema.parse({
          ...selected, title: 'Synthetic', message: 'Intercept this.', todoId: across.todo.id,
        }), { source: 'internal', role: 'neo', sessionId: sender });
        assert.equal(outcome.ok, true, JSON.stringify(outcome));
        assert.equal(outcome.value.ref.daemon, 'near');
        assert.deepEqual(deliveries.at(-1), { machine: 'near', place: { machine: 'near', name: 'Home', folder: join(run, 'home', 'near') }, model: selected.model, effort: selected.effort });
      }
      const remote = await call('neo.todo.add', {
        askId: matter.id, title: 'Provider usage across peers', instruction: 'Use the available provider.',
        plan: false, named: { workKind: 'general' }, after: [gate],
        check: { pack: 'core', kind: 'evidence', params: { path: join(run, 'evidence/provider.txt') } },
        target: { verb: 'start', adapter: 'hyperneo' },
      });
      assert.equal(remote.ok, true, JSON.stringify(remote));
      const picked = remote.todo.named.routing;
      console.log(JSON.stringify({remoteProvider: picked.line, reason: picked.rankedFirst.reason}));
      assert.equal(picked.line.provider, 'roomy');
      assert.equal(picked.line.daemon, 'near');
      assert.match(picked.rankedFirst.reason, /37% used.*1.3 days/);
      assert.equal(picked.admitted, true);
      assert.equal(picked.login, 'hyperneo@near/roomy');
      const checked = await call('neo.model.rank', {
        kind: 'general',
        lines: ['spent','signed-out','roomy'].map(provider => ({
          harness: 'hyperneo', daemon: 'near', provider, model: provider + '-id',
        })),
      });
      assert.deepEqual(checked.ranked.map(entry => entry.line.provider), ['roomy']);
      const skipped = Object.fromEntries(checked.skipped.map(entry => [entry.line.provider, entry.reason]));
      assert.deepEqual(skipped, {spent: 'usage exhausted', 'signed-out': 'not signed in'});
      console.log(JSON.stringify({skipped}));
      assert.equal(deliveries.length, 2);
      evidence.push({ deliveries });
    } finally {
      remoteDaemons.list = list;
    }
  } finally {
    app.sessionManager.setOperationRegistryProvider(() => registry);
    await native.dispose();
  }
  db.prepare('INSERT OR REPLACE INTO pack_coding_todos (todo_id, repo) VALUES (?, ?)').run(gate, 'github.com/sample/project');
  const never = { repos: ['sample/project'] };
  saveNeoPackPreference(db, 'model-routing', scope, 'rules', [
    { line, never },
    { line: { harness: 'hyperneo', provider: 'anthropic', model: 'claude-sonnet-5-5' }, never },
    { line: { harness: 'hyperneo', provider: 'anthropic', model: 'claude-opus-5-5' }, never },
    ...['other', 'k2'].map(model => ({ line: { harness: 'hyperneo', provider: 'kimi', model }, never })),
  ], Date.now());
  const excluded = await add('Inherited repository', undefined, true);
  assert.match(excluded.reason, /excluded by a rule/, JSON.stringify(excluded));
  console.log('Verified automatic selection, two replacements, native alias, two peer handoffs and inherited repository rules.');
} finally {
  await app.cleanup();
  writeFileSync(join(run, 'evidence/usage-routing-record.json'), JSON.stringify(evidence, null, 2));
}
console.log(`PASS: routing stored on add. Evidence: ${run}/evidence/usage-routing-record.json`);
