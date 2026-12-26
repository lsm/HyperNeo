import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { mock } from 'bun:test';

const run = resolve(process.argv[2]);
const on = process.env.HYPERNEO_SPACE === 'on';
assert(['on', 'off'].includes(process.env.HYPERNEO_SPACE ?? ''));
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
const workspacePath = join(run, 'workspace');
for (const dir of ['workspace', 'evidence', 'bin']) mkdirSync(join(run, dir), { recursive: true });
writeFileSync(join(run, 'bin/gh'), '#!/bin/sh\nexit 1\n', { mode: 0o700 });
const identity = { GIT_AUTHOR_NAME: 'Proof', GIT_AUTHOR_EMAIL: 'proof@example.com', GIT_COMMITTER_NAME: 'Proof', GIT_COMMITTER_EMAIL: 'proof@example.com' };
const git = (...args: string[]) => execFileSync('git', ['-C', workspacePath, ...args], { env: { ...process.env, ...identity } });
git('init', '-q', '-b', 'main');
git('commit', '-q', '--allow-empty', '-m', 'Synthetic');

const turns: { prompt: string; mcpServers: string[] }[] = [];
const sdk = await import('../../../packages/daemon/node_modules/@anthropic-ai/claude-agent-sdk/sdk.mjs');
mock.module('@anthropic-ai/claude-agent-sdk', () => ({
  ...sdk,
  query: ({ prompt, options }: { prompt: string | AsyncIterable<{ message?: { content?: unknown } }>; options?: { mcpServers?: Record<string, unknown> } }) => {
    let finish!: () => void;
    const ended = new Promise<void>((done) => (finish = done));
    const session_id = crypto.randomUUID();
    const mcpServers = Object.keys(options?.mcpServers ?? {}).sort();
    return {
      async *[Symbol.asyncIterator]() {
        yield { type: 'system', subtype: 'init', uuid: crypto.randomUUID(), session_id, cwd: workspacePath, model: 'claude-haiku-4-5-20251001', permissionMode: 'default', apiKeySource: 'user', claude_code_version: 'scripted', tools: [], skills: [], plugins: [], mcp_servers: [], slash_commands: [], output_style: 'default' };
        const feed = typeof prompt === 'string' ? [{ message: { content: prompt } }].values() : prompt[Symbol.asyncIterator]();
        for (;;) {
          const next = await Promise.race([feed.next(), ended]);
          if (!next || next.done) return;
          if (typeof prompt !== 'string') turns.push({ prompt: JSON.stringify(next.value.message?.content ?? ''), mcpServers });
          const usage = { input_tokens: 1, output_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 };
          yield { type: 'assistant', uuid: crypto.randomUUID(), session_id, parent_tool_use_id: null, message: { id: `msg_${turns.length}`, type: 'message', role: 'assistant', model: 'claude-haiku-4-5-20251001', content: [{ type: 'text', text: 'Done.' }], stop_reason: 'end_turn', stop_sequence: null, usage } };
          yield { type: 'result', subtype: 'success', uuid: crypto.randomUUID(), session_id, is_error: false, duration_ms: 1, duration_api_ms: 1, num_turns: 1, result: 'Done.', stop_reason: 'end_turn', total_cost_usd: 0, usage, modelUsage: {}, permission_denials: [] };
        }
      },
      close: finish,
      interrupt: async () => finish(),
      supportedModels: async () => [],
      supportedCommands: async () => [],
      setPermissionMode: async () => {},
      setMcpServers: async () => ({ added: [], removed: [], errors: {} }),
      mcpServerStatus: async () => [],
    };
  },
}));

const { createDaemonApp } = await import('../../../packages/daemon/src/app.ts');
const { getConfig } = await import('../../../packages/daemon/src/config.ts');
const { createLocalSocket } = await import('../../../packages/daemon/src/lib/pairing/local-credential.ts');
const { MessageHub, WebSocketClientTransport } = await import('../../../packages/shared/src/mod.ts');

const evidence: Record<string, unknown> = { space: on ? 'on' : 'off', scriptedModel: true };
const app = await createDaemonApp({
  config: { ...getConfig({ host: '127.0.0.1', port: 0, dbPath: join(run, 'data/daemon.db'), workspaceRoot: workspacePath }), disableWorktrees: true },
  verbose: false,
});
const transport = new WebSocketClientTransport({
  url: `ws://127.0.0.1:${app.server.port}/ws`,
  autoReconnect: false,
  createSocket: (address) => createLocalSocket(address, join(run, 'data/local-rpc.credential')),
});
try {
  assert.notEqual(app.server.port, 8399);
  const hub = new MessageHub({ defaultSessionId: 'global' });
  hub.registerTransport(transport);
  await transport.initialize();
  await hub.joinChannel('global');
  const outcome = (method: string, data: unknown) =>
    hub.request<{ success?: boolean }>(method, data).then(
      (reply) => (reply.success === false ? 'failed' : 'ok'),
      (error) => String((error as Error).message)
    );
  const turnWith = async (text: string) => {
    for (const end = Date.now() + 15_000; Date.now() < end; await Bun.sleep(25)) {
      const turn = turns.find(({ prompt }) => prompt.includes(text));
      if (turn) return turn;
    }
    throw new Error(`The model never got: ${text}`);
  };
  await hub.request('providers.create', { params: { providerId: 'anthropic', displayName: 'Synthetic only', kind: 'built_in', authType: 'api_key', isEnabled: true, isDefault: true, sortOrder: 0 }, credentials: { apiKey: 'synthetic-never-sent' } });
  const config = { model: 'haiku', provider: 'anthropic', thinkingLevel: 'off' };

  let spaceId = 'old-space';
  let taskId = 'old-task';
  let executionId = 'old-execution';
  let bind = (_sessionId: string) => {};
  if (on) {
    const { SpaceTaskRepository } = await import('../../../packages/space/src/storage/space-task-repository.ts');
    const { SpaceWorkflowRepository } = await import('../../../packages/space/src/storage/space-workflow-repository.ts');
    const { SpaceWorkflowRunRepository } = await import('../../../packages/space/src/storage/space-workflow-run-repository.ts');
    const { NodeExecutionRepository } = await import('../../../packages/space/src/storage/node-execution-repository.ts');
    const raw = app.db.getDatabase();
    spaceId = (await hub.request<{ id: string }>('space.create', { name: 'Workshop', workspacePath })).id;
    const { agent } = await hub.request<{ agent: { id: string } }>('spaceAgentV2.create', {
      spaceId, displayName: 'coder', handle: 'coder',
      modelPool: [{ provider: 'anthropic', model: 'haiku', maxConcurrent: 1, weight: 1 }],
    });
    const workflow = new SpaceWorkflowRepository(raw).createWorkflow({
      spaceId, name: 'Build', description: 'Synthetic',
      nodes: [{ name: 'Build', agents: [{ agentId: agent.id, name: 'coder' }] }],
    });
    const runs = new SpaceWorkflowRunRepository(raw);
    const workflowRun = runs.createRun({ spaceId, workflowId: workflow.id, title: 'Build' });
    const executions = new NodeExecutionRepository(raw);
    const execution = executions.create({ workflowRunId: workflowRun.id, workflowNodeId: workflow.nodes[0].id, agentName: 'coder', agentId: agent.id, status: 'in_progress' });
    executionId = execution.id;
    taskId = new SpaceTaskRepository(raw).createTask({ spaceId, title: 'Build it', description: 'Synthetic', status: 'in_progress', workflowRunId: workflowRun.id }).id;
    raw.prepare("UPDATE space_workflow_runs SET status = 'in_progress' WHERE id = ?").run(workflowRun.id);
    bind = (sessionId) => void raw.prepare('UPDATE node_executions SET agent_session_id = ? WHERE id = ?').run(sessionId, execution.id);
  }
  const worker = async (task: string, execution: string) => {
    const id = `space:${spaceId}:task:${task}:exec:${execution}`;
    await app.sessionManager.createSession({ sessionId: id, workspacePath, config });
    app.db.getDatabase().prepare("UPDATE sessions SET type = 'worker', session_context = ? WHERE id = ?").run(JSON.stringify({ spaceId, taskId: task }), id);
    await app.sessionManager.unregisterSession(id);
    return id;
  };
  const ready = await worker(taskId, executionId);
  bind(ready);
  const orphan = await worker('gone', 'gone');

  evidence.orphanReset = await outcome('session.resetQuery', { sessionId: orphan });
  evidence.orphanAnswer = await outcome('question.respond', { sessionId: orphan, toolUseId: 'none', responses: [] });
  await hub.request('message.send', { sessionId: ready, content: 'Build the lantern' });
  const turn = await turnWith('Build the lantern');
  evidence.workerServers = turn.mcpServers;
  evidence.workerOperations = app.sessionManager.getCachedSession(ready)?.getSessionData().config.workerOperations ?? null;

  evidence.readyReset = await outcome('session.resetQuery', { sessionId: ready });

  const { sessionId: plain } = await hub.request<{ sessionId: string }>('session.create', { workspacePath, config });
  await hub.request('message.send', { sessionId: plain, content: 'Plain hello' });
  await turnWith('Plain hello');
  evidence.plainReset = await outcome('session.resetQuery', { sessionId: plain });

  writeFileSync(join(run, 'evidence/workflow-session-open.json'), JSON.stringify(evidence, null, 2));
  assert.equal(evidence.readyReset, 'ok');
  assert.equal(evidence.plainReset, 'ok');
  assert.equal(evidence.workerOperations, on ? true : null);
  if (on) {
    assert.match(String(evidence.orphanReset), /not resumable/);
    assert.match(String(evidence.orphanAnswer), /not resumable/);
  } else {
    assert.equal(evidence.orphanReset, 'ok');
    assert.doesNotMatch(String(evidence.orphanAnswer), /not resumable/);
  }
  evidence.pass = true;
  console.log(`PASS: workflow sessions open as expected with Space ${evidence.space}`);
} finally {
  writeFileSync(join(run, 'evidence/workflow-session-open.json'), JSON.stringify(evidence, null, 2));
  await transport.close();
  await app.cleanup();
}
