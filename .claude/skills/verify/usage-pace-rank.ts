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

const sdk = await import('../../../packages/daemon/node_modules/@anthropic-ai/claude-agent-sdk/sdk.mjs');
mock.module('@anthropic-ai/claude-agent-sdk', () => ({
  ...sdk,
  query: (request: { prompt: string; options: { systemPrompt?: { append?: string } } }) => {
    if (!request.options.systemPrompt?.append?.includes('cheapest eligible line')) return sdk.query(request);
    const text = JSON.stringify({ line: 1, reason: 'Stub judge takes the first listed line' });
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
    await call('neo.matter.propose', { title: 'Synthetic routing', sourcePlan: null, request: 'Synthetic request', todos: [] })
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
  const DAY = 86_400_000;
  const weeklyProvider = (id: string, used: number): Provider =>
    ({
      id,
      getModelForTier: () => (id === 'kimi' ? 'k2' : 'opus'),
      isAvailable: async () => true,
      getAuthStatus: async () => ({ isAuthenticated: true }),
      getModels: async () => [],
      buildSdkConfig: () => ({ envVars: {}, isAnthropicCompatible: true }),
      getUsage: async () => ({
        supported: true,
        provider: id,
        windows: [{ label: '7 days', used, limit: 100, resetAt: new Date(Date.now() + 6 * DAY).toISOString() }],
      }),
    }) as unknown as Provider;
  const models = getAvailableModels('global');
  setModelsCache(new Map([['global', [...models, { ...models[0], id: 'k2', alias: 'k2', tier: undefined, provider: 'kimi' }]]]));
  getProviderRegistry().unregister('anthropic');
  getProviderRegistry().register(weeklyProvider('anthropic', 57));
  getProviderRegistry().register(weeklyProvider('kimi', 10));

  const anthropic = { harness: 'hyperneo', provider: 'anthropic', model: 'opus', effort: 'medium' };
  const kimi = { harness: 'hyperneo', provider: 'kimi', model: 'k2', effort: 'medium' };
  const scope = { kind: 'global' as const, key: '' };
  saveNeoPackPreference(db, 'model-routing', scope, 'routes', [{ kind: 'operate', lines: [anthropic, kimi] }], Date.now());

  const ranking = await call('neo.model.rank', { kind: 'operate', lines: [anthropic, kimi] });
  const rows = Object.fromEntries(ranking.usage.map((row: { login: string }) => [row.login, row]));
  assert.equal(ranking.ranked[0].line.provider, 'kimi', JSON.stringify(ranking));
  assert.equal(ranking.ranked[1].line.provider, 'anthropic');
  assert.match(ranking.ranked[1].reason, /runs out before reset/);
  assert.equal(rows.anthropic.runsOutBeforeReset, true);
  assert.equal(rows.anthropic.windows[0].daysToReset, 6);
  assert(rows.anthropic.projectedPercentAtReset > 300, JSON.stringify(rows.anthropic));
  assert.equal(rows.kimi.runsOutBeforeReset, false);

  const named = (title: string, extra: Record<string, unknown>) =>
    call('neo.todo.add', {
      askId: matter.id, title, instruction: `${title} step`, plan: false, named: { workKind: 'operate' },
      estimate: { steps: 2, by: 'neo' }, after: [gate],
      check: { pack: 'core', kind: 'evidence', params: { path: join(run, `evidence/${title}.txt`) } },
      target: { verb: 'start', adapter: 'hyperneo', ...extra },
    });
  const full = await named('Fully named', { provider: 'anthropic', model: 'opus', effort: 'medium' });
  assert.equal(full.ok, true, JSON.stringify(full));
  assert.equal(full.todo.named.routing.line.provider, 'anthropic');
  assert.match(full.warning, /anthropic usage is low.*runs out before its reset/);
  assert.match(full.warning, /Other work is going to kimi/);

  getProviderRegistry().unregister('anthropic');
  getProviderRegistry().register(weeklyProvider('anthropic', 100));
  const spent = await named('Spent provider', { provider: 'anthropic' });
  assert.equal(spent.ok, true, JSON.stringify(spent));
  assert.equal(spent.todo.named.routing.line.provider, 'anthropic');
  assert.match(spent.warning, /a window is used up/);
  assert.match(spent.warning, /kimi/);
  evidence.push({ rows, fullWarning: full.warning, spentWarning: spent.warning });
  console.log(JSON.stringify({ rows, fullWarning: full.warning, spentWarning: spent.warning }, null, 2));
} finally {
  await app.cleanup();
  writeFileSync(join(run, 'evidence/usage-pace-rank.json'), JSON.stringify(evidence, null, 2));
}
console.log(`PASS: pace table, run-out and named-provider warnings. Evidence: ${run}/evidence/usage-pace-rank.json`);
