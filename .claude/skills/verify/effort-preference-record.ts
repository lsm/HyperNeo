import { approveStandaloneProposal } from './accepted-ask-fixtures.ts';
import { mock } from 'bun:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { AnthropicProvider } from '../../../packages/daemon/src/lib/providers/anthropic-provider.ts';
import { setModelsCache } from '../../../packages/daemon/src/lib/model-service.ts';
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
const sender = 'neo:10000000-0000-4000-8000-000000000041';
globalThis.fetch = (() => {
  throw new Error('External HTTP is disabled');
}) as typeof fetch;

type Candidate = { number: number; model: string; effort: string };
const judged: { effortPreference: unknown; candidates: Candidate[] }[] = [];
const sdk = await import('../../../packages/daemon/node_modules/@anthropic-ai/claude-agent-sdk/sdk.mjs');
mock.module('@anthropic-ai/claude-agent-sdk', () => ({
  ...sdk,
  query: (request: { prompt: string; options: { systemPrompt?: { append?: string } } }) => {
    const system = request.options.systemPrompt?.append ?? '';
    if (!system.includes('cheapest eligible line')) return sdk.query(request);
    const { effortPreference, candidates } = JSON.parse(request.prompt) as {
      effortPreference: unknown;
      candidates: Candidate[];
    };
    judged.push({ effortPreference, candidates });
    evidence.push({ judge: { system, effortPreference, candidates } });
    const text = JSON.stringify({ line: 1, reason: 'Stub judge took the first line' });
    return (async function* () {
      yield { type: 'assistant', message: { content: [{ type: 'text', text }], usage: { input_tokens: 1, output_tokens: 1 } } };
    })();
  },
}));

const app = await createDaemonApp({
  config: getConfig({ port: 0, host: '127.0.0.1', dbPath: join(run, 'data/daemon.db') }),
  verbose: false,
});
try {
  await app.jobProcessor.stop();
  const db = app.db.getDatabase();
  const store = new NeoAskTodoRepository(db);
  await app.settingsManager.updateGlobalSettings({
    neo: { packs: ['coding', 'model-routing'] },
    judgeModel: { provider: 'anthropic', model: 'claude-sonnet-5-5' },
  });
  db.prepare(
    "INSERT INTO sessions (id,title,workspace_path,created_at,last_active_at,status,config,metadata) VALUES (?, 'Synthetic Neo', '/tmp', '2026-12-24T00:00:00Z', '2026-12-24T00:00:00Z', 'active', '{\"queryMode\":\"manual\"}', '{}')"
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
  setModelsCache(
    new Map([
      [
        'global',
        new AnthropicProvider({}).convertSdkModels(
          ['sonnet', 'opus'].map((value) => ({
            value,
            resolvedModel: `claude-${value}-5-5`,
            displayName: value,
            description: '',
            supportsEffort: true,
            supportedEffortLevels: ['low', 'medium', 'high', 'max'],
          }))
        ),
      ],
    ])
  );

  const matter = await approveStandaloneProposal(
    store,
    await call('neo.matter.propose', { title: 'Synthetic effort', sourcePlan: null, goal: false, request: 'Synthetic request', todos: [] })
  );
  const gate = await call('neo.todo.add', {
    askId: matter.id,
    title: 'Synthetic gate',
    check: { pack: 'core', kind: 'evidence', params: { path: join(run, 'evidence/done.txt') } },
    plan: false,
    instruction: 'Synthetic gate step',
    named: { workKind: 'general' },
    estimate: { steps: 1, by: 'neo' },
    after: [],
  });
  assert.equal(gate.ok, true, JSON.stringify(gate));
  const add = (title: string, target: Record<string, unknown> = {}) =>
    call('neo.todo.add', {
      askId: matter.id,
      title,
      check: { pack: 'core', kind: 'evidence', params: { path: join(run, 'evidence/done.txt') } },
      plan: false,
      instruction: `${title} step`,
      named: { workKind: 'operate' },
      estimate: { steps: 2, by: 'neo' },
      after: [gate.todo.id],
      target: { verb: 'start', adapter: 'hyperneo', ...target },
    });
  const pairs = () => judged.at(-1)!.candidates.map((entry) => `${entry.model}:${entry.effort}`);

  const unset = await add('Before any effort preference');
  assert.equal(unset.ok, true, JSON.stringify(unset));
  assert.deepEqual(judged.at(-1)!.effortPreference, { default: 'medium', raise: true, never: [] });
  assert.equal(pairs().length, 8);

  const scope = { kind: 'global' as const, key: '' };
  const value = { default: 'low', raise: false, never: ['max'] };
  const invalid = await call('pack.preferences.ask', {
    requestId: 'effort-invalid',
    values: [{ pack: 'model-routing', scope, key: 'effort', value: { ...value, never: ['low'] } }],
  });
  assert.equal(invalid.ok, false, 'a default that is also excluded is refused');
  const card = await call('pack.preferences.ask', {
    requestId: 'effort-low',
    values: [{ pack: 'model-routing', scope, key: 'effort', value }],
  });
  assert.equal(card.ok, true, JSON.stringify(card));
  const question = await call('neo.question.get', { questionId: card.questionId });
  console.log(`Card text: ${question.question.text}`);
  assert.match(question.question.text, /start at `low`, never raise, never use `max`/);
  const answer = app.sessionManager.getOperationRegistry().entries.find((op) => op.name === 'neo.question.answer')!;
  const applied = await answer.execute({ questionId: card.questionId, answer: 'Apply these settings' }, { source: 'rpc', principal: 'local' });
  assert.equal(applied.ok, true, JSON.stringify(applied));
  const saved = await call('pack.preferences.get', { pack: 'model-routing', scope, key: 'effort' });
  assert.deepEqual(saved.preference.value, value);

  const after = await add('After the effort preference');
  assert.equal(after.ok, true, JSON.stringify(after));
  assert.deepEqual(judged.at(-1)!.effortPreference, value);
  assert.deepEqual(pairs(), [
    'claude-sonnet-5-5:low',
    'claude-sonnet-5-5:medium',
    'claude-sonnet-5-5:high',
    'claude-opus-5-5:low',
    'claude-opus-5-5:medium',
    'claude-opus-5-5:high',
  ]);
  const judgedCount = judged.length;
  const named = await add('Named model', { provider: 'anthropic', model: 'claude-opus-5-5' });
  assert.equal(named.ok, true, JSON.stringify(named));
  const fixed = await add('Fixed effort', { provider: 'anthropic', model: 'claude-opus-5-5', effort: 'max' });
  assert.equal(fixed.ok, true, JSON.stringify(fixed));
  assert.equal(judged.length, judgedCount, 'explicit routes skip the judge');
  const config = async (todo: { todo: { id: string } }) => (await call('neo.todo.read', { todoId: todo.todo.id })).startConfiguration;
  const observed = {
    namedEffort: (await config(named)).requestedEffort,
    fixedEffort: (await config(fixed)).requestedEffort,
    unsetCandidates: judged[0]!.candidates.length,
    afterCandidates: pairs(),
  };
  evidence.push({ observed });
  console.log(JSON.stringify(observed));
  assert.equal(observed.namedEffort, 'low');
  assert.equal(observed.fixedEffort, 'max');
} finally {
  await app.cleanup();
  writeFileSync(join(run, 'evidence/effort-preference-record.json'), JSON.stringify(evidence, null, 2));
}
console.log(`PASS: effort preference applied through a card reached the judge and the candidate lines. Evidence: ${run}/evidence/effort-preference-record.json`);
