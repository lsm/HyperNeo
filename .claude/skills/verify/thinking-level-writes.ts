import { proposalQuestionId } from '../../../packages/daemon/src/lib/neo/proposal.ts';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { Session, SpaceAgent, SpaceAgentTemplate, SpaceExportBundle, SpaceWorkflow } from '../../../packages/shared/src/mod.ts';
import { createOperationMcpHandler } from '../../../packages/daemon/src/lib/operations/mcp-adapter.ts';
import { MessageHub, WebSocketClientTransport } from '../../../packages/shared/src/mod.ts';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';

const run = resolve(process.argv.at(-1)!);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
for (const name of ['workspace', 'bin', 'evidence']) mkdirSync(join(run, name), { recursive: true });
writeFileSync(join(run, 'bin/gh'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
const { createDaemonApp } = await import('../../../packages/daemon/src/app.ts');
const { getConfig } = await import('../../../packages/daemon/src/config.ts');
const app = await createDaemonApp({
  config: {
    ...getConfig({ host: '127.0.0.1', port: 0, dbPath: join(run, 'data/daemon.db'), workspaceRoot: run }),
    disableWorktrees: true,
  },
  verbose: false,
});
const hub = new MessageHub({ defaultSessionId: 'global' });
const transport = new WebSocketClientTransport({
  url: `ws://127.0.0.1:${app.server.port}/ws`,
  autoReconnect: false,
  createSocket: (url) => createLocalSocket(url, join(run, 'data/local-rpc.credential')),
});
hub.registerTransport(transport);

const evidence: Record<string, unknown> = {};
const invoke = <T>(name: string, input: unknown = {}) => hub.request<T>('operation.invoke', { name, input });
try {
  assert.notEqual(app.server.port, 8399);
  await app.spaceRuntimeService.ready();
  await app.jobProcessor.stop();
  await transport.connect();
  const model = { provider: 'anthropic', model: 'sonnet' };
  const save = (updates: Record<string, unknown>) => hub.request('settings.global.update', { updates });
  await save({
    thinkingLevel: ' XHIGH ',
    fallbackModels: [{ ...model, thinkingLevel: 'xhigh' }, model],
    desktopControlModels: [{ ...model, thinkingLevel: 'medium' }],
  });
  const readSettings = async () => {
    const snapshot = await hub.request<{
      settings: { settings: import('@hyperneo/shared').GlobalSettings };
    }>('state.global.snapshot', {});
    const { thinkingLevel, fallbackModels, desktopControlModels } = snapshot.settings.settings;
    return { thinkingLevel, fallbackModels, desktopControlModels };
  };
  const settings = await readSettings();
  evidence.settings = settings;
  assert.deepEqual(settings, {
    thinkingLevel: 'xhigh',
    fallbackModels: [{ ...model, thinkingLevel: 'xhigh' }, model],
    desktopControlModels: [{ ...model, thinkingLevel: 'medium' }],
  });
  const rejectedSettings = {
    default: { thinkingLevel: ' THINK32K ' },
    fallback: { thinkingLevel: 'off', fallbackModels: [{ ...model, thinkingLevel: 'extra  high' }] },
    desktop: { thinkingLevel: 'off', desktopControlModels: [{ ...model, thinkingLevel: 'think16k' }] },
  };
  for (const patch of Object.values(rejectedSettings)) {
    await assert.rejects(save(patch), /unsupported_thinking/);
    assert.deepEqual(await readSettings(), settings);
  }
  evidence.rejectedSettings = Object.keys(rejectedSettings);
  const provider = 'custom:thinking-fixture';
  const fixture = { provider, model: 'fixture-sonnet' };
  const baseUrl = 'http://127.0.0.1:1';
  await hub.request('providers.create', {
    params: {
      providerId: provider,
      displayName: 'Thinking fixture',
      kind: 'custom_endpoint',
      authType: 'none',
      isEnabled: true,
      baseUrl,
      customEndpointConfigJson: JSON.stringify({
        id: 'thinking-fixture', name: 'Thinking fixture', type: 'anthropic-messages',
        baseUrl, models: [{ id: fixture.model, name: 'Fixture Sonnet' }],
      }),
    },
  });
  await hub.request('models.list', { forceRefresh: true });
  const { sessionId } = await hub.request<{ sessionId: string }>('session.create', {
    workspacePath: join(run, 'workspace'), worktreeMode: 'direct',
    config: { ...fixture, thinkingLevel: 'think16k' },
  });
  const session = async () => (await hub.request<{ session: Session }>('session.get', { sessionId })).session;
  assert.equal((await session()).config.thinkingLevel, 'medium');
  await hub.request('session.thinking.set', { sessionId, level: 'extra  high' });
  assert.equal((await session()).config.thinkingLevel, 'xhigh');
  await assert.rejects(hub.request('session.thinking.set', { sessionId, level: 'auto' }), /unsupported_thinking/);
  assert.equal((await session()).config.thinkingLevel, 'xhigh');
  evidence.session = { created: 'medium', updated: 'xhigh', invalidRefused: true };

  const preference = await invoke<{ ok: boolean; preferences: { thinkingLevel: string } }>('neo.preferences.set', {
    ...fixture, thinkingLevel: 'think32k', fallbacks: [{ ...fixture, thinkingLevel: 'think16k' }],
  });
  assert.deepEqual(preference, { ok: true, preferences: {
    ...fixture, thinkingLevel: 'xhigh', fallbacks: [{ ...fixture, thinkingLevel: 'medium' }],
  } });
  const rejectedPreference = await invoke('neo.preferences.set', { ...fixture, thinkingLevel: 'auto' });
  assert.match(JSON.stringify(rejectedPreference), /unsupported_thinking/);
  evidence.preference = preference;

  const root = await invoke<{ sessionId: string }>('neo.open');
  const target = { ...fixture, verb: 'start', adapter: 'hyperneo', effort: 'extra  high' };
  const planner = { ...fixture, effort: 'THINK16K' };
  const goalDraft = { ownerSessionId: root.sessionId, title: 'Synthetic goal', doneTest: 'Observe the saved configuration.',
    planner, sink: { id: 'neo.todo', settings: { target } } };
  const goal = await invoke<{ accepted: boolean; goal: { planner: unknown; sink: unknown } }>('goal.session.create', goalDraft);
  assert.equal(goal.accepted, true, JSON.stringify(goal));
  assert.deepEqual(goal.goal.planner, { ...planner, effort: 'medium' });
  assert.deepEqual(goal.goal.sink, { id: 'neo.todo', settings: { target: { ...target, effort: 'xhigh' } } });
  const nativeTarget = { ...target, adapter: 'claude-code', effort: 'ultracode' };
  const native = await invoke<typeof goal>('goal.session.create', { ...goalDraft, title: 'Native goal',
    sink: { id: 'neo.todo', settings: { target: nativeTarget } } });
  assert.deepEqual(native.goal.sink, { id: 'neo.todo', settings: { target: nativeTarget } });
  const refused = await invoke('goal.session.create', { ...goalDraft, planner: { ...planner, effort: 'auto' } });
  assert.deepEqual(refused, { accepted: false, reason: 'unsupported_thinking' });
  evidence.goals = [goal.goal, native.goal, refused];

  const mcp = createOperationMcpHandler(app.sessionManager.getOperationRegistry(), () => ({ sessionId: root.sessionId, role: 'neo' }));
  const fromNeo = async (name: string, input: Record<string, unknown>) => JSON.parse((await mcp({ name, input })).content[0].text);
  const opened = await fromNeo('neo.ask.propose', { title: 'Thinking settings', sourcePlan: null, request: 'Verify saved todo efforts.' });
  assert(opened.ok, JSON.stringify(opened));
  assert.equal((await invoke<{ ok: boolean }>('neo.question.answer', {
    questionId: proposalQuestionId(opened.ask.id), answer: 'yes',
  })).ok, true);
  const draft = { askId: opened.ask.id, title: 'Verify a queued worker', plan: false, after: [], instruction: 'Read the saved effort.',
    check: { pack: 'core', kind: 'evidence', params: { path: join(run, 'evidence', 'done') } } };
  const prerequisite = await fromNeo('neo.todo.add', { ...draft, title: 'Hold the synthetic worker' });
  assert(prerequisite.ok && prerequisite.todo, JSON.stringify(prerequisite));
  const added = await fromNeo('neo.todo.add', { ...draft, after: [prerequisite.todo.id], target });
  assert(added.ok && added.todo, JSON.stringify(added));
  const storedTarget = app.db.getDatabase().prepare('SELECT target FROM neo_todo_sessions WHERE todo_id = ?').get(added.todo.id) as { target: string };
  assert.equal(JSON.parse(storedTarget.target).effort, 'xhigh');
  const invalidTarget = await fromNeo('neo.todo.add', { ...draft, title: 'Invalid worker', target: { ...target, effort: 'auto' } });
  assert.match(invalidTarget.reason, /unsupported_thinking/);
  evidence.todo = { target: JSON.parse(storedTarget.target), invalidTarget };

  const { id: spaceId } = await hub.request<{ id: string }>('space.create', {
    name: 'Thinking fixture', workspacePath: join(run, 'workspace'), seedAgentTemplateKeys: [],
  });
  const { agent } = await hub.request<{ agent: SpaceAgent }>('spaceAgentV2.create', {
    spaceId, displayName: 'Thinking agent', handle: 'thinking-agent',
    thinkingLevel: 'think24k', modelPool: [{ ...fixture, maxConcurrent: 1, weight: 1, thinkingLevel: 'think16k' }],
  });
  assert.equal(agent.thinkingLevel, 'high');
  assert.equal(agent.modelPool?.[0]?.thinkingLevel, 'medium');
  const { template } = await hub.request<{ template: SpaceAgentTemplate }>('spaceAgentTemplate.create', {
    spaceId, key: 'fixture.thinking', handle: 'thinking-template', thinkingLevel: 'THINK32K',
  });
  assert.equal(template.thinkingLevel, 'xhigh');
  const slot = { templateKey: template.key, name: 'Worker', agentId: '', thinkingLevel: 'think8k',
    modelPool: [{ ...fixture, maxConcurrent: 1, weight: 1, thinkingLevel: 'think24k' }] };
  const { workflow } = await hub.request<{ workflow: SpaceWorkflow }>('spaceWorkflow.create', {
    spaceId, name: 'Thinking workflow', nodes: [{ name: 'Start', agents: [slot] }],
  });
  assert.equal(workflow.nodes[0]?.agents[0]?.thinkingLevel, 'low');
  assert.equal(workflow.nodes[0]?.agents[0]?.modelPool?.[0]?.thinkingLevel, 'high');
  await assert.rejects(hub.request('spaceWorkflow.update', {
    id: workflow.id, spaceId, name: 'Must not save', nodes: [{ ...workflow.nodes[0], agents: [{ ...slot, thinkingLevel: 'auto' }] }],
  }), /unsupported_thinking/);
  const unchanged = await hub.request<{ workflow: SpaceWorkflow }>('spaceWorkflow.get', { id: workflow.id });
  assert.equal(unchanged.workflow.name, workflow.name);
  assert.deepEqual(unchanged.workflow.nodes, workflow.nodes);
  evidence.space = { agent: agent.thinkingLevel, pool: agent.modelPool, template: template.thinkingLevel, nodes: workflow.nodes };

  const legacyAgent = { type: 'agent', version: 7, name: 'Imported fixture', thinkingLevel: ' AUTO ',
    modelPool: [{ model: fixture.model, maxConcurrent: 1, weight: 1, thinkingLevel: 'extra  high' }] };
  const legacyBundle = { version: 7, type: 'bundle', name: 'Historic fixture', agents: [legacyAgent], workflows: [], exportedAt: 1 };
  await hub.request('spaceImport.execute', { spaceId, bundle: legacyBundle });
  const { bundle } = await hub.request<{ bundle: SpaceExportBundle }>('spaceExport.bundle', { spaceId });
  assert.equal(bundle.version, 8);
  const imported = bundle.agents.find((agent) => agent.name === legacyAgent.name);
  assert.equal(imported?.thinkingLevel, 'off');
  assert.equal(imported?.modelPool?.[0]?.thinkingLevel, 'xhigh');
  const exportedWorkflow = bundle.workflows.find((entry) => entry.name === workflow.name);
  assert.equal(exportedWorkflow?.nodes[0]?.agents[0]?.thinkingLevel, 'low');
  evidence.bundle = bundle;
  console.log('PASS Settings, sessions, Neo preferences, goals, todo targets, Space agents/templates/workflows and v7 import/v8 export');
} finally {
  writeFileSync(join(run, 'evidence/observed.json'), JSON.stringify(evidence, null, 2));
  transport.disconnect?.();
  await app.cleanup?.();
}
process.exit(0);
