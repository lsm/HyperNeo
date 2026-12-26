import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { mock } from 'bun:test';

const run = resolve(process.argv.at(-1)!);
const on = process.env.HYPERNEO_SPACE === 'on';
const checkResetDelivery = process.argv[2] === 'reset-delivery';
const checkStartupDelivery = process.argv[2] === 'startup-delivery';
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
let silentStarts = 0;
let startupRecovered = false;
if (checkStartupDelivery) process.env.HYPERNEO_SDK_START_INACTIVITY_TIMEOUT_MS = '750';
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
        if (checkStartupDelivery && !startupRecovered && typeof prompt !== 'string') {
          silentStarts++;
          await ended;
          return;
        }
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
  config: { ...getConfig({ host: '127.0.0.1', port: 0, dbPath: join(run, 'data/daemon.db'), workspaceRoot: workspacePath }), disableWorktrees: true, disableGoalProcessing: true },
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
  const invoke = <T>(name: string, input: unknown) =>
    hub.request<T>('operation.invoke', { name, input });
  const receipt = (sessionId: string, messageId: string) =>
    invoke<{ status: string; reason?: string }>('message.status', { sessionId, messageId });

  const verifyStartupDelivery = async () => {
    const { sessionId } = await hub.request<{ sessionId: string }>('session.create', {
      title: 'Silent worker', workspacePath, config,
    });
    const ids: string[] = [];
    const send = async () => {
      const response = await invoke<{ kind: string; messageId: string }>('message.send', {
        sessionId,
        message: {
          type: 'user', parent_tool_use_id: null, inputKind: 'task',
          message: { content: `Delivery ${ids.length + 1}` },
        },
      });
      assert.equal(response.kind, 'accepted', JSON.stringify(response));
      ids.push(response.messageId);
    };
    await send();
    const until = async (ready: () => boolean | Promise<boolean>, ms: number) => {
      const deadline = Date.now() + ms;
      while (!(await ready()) && Date.now() < deadline) await Bun.sleep(25);
    };
    await until(() => silentStarts > 0, 5_000);
    assert.equal(silentStarts, 1);
    for (let index = 0; index < 4; index++) await send();
    evidence.accepted = ids.length;
    await until(async () => {
      const receipts = await Promise.all(ids.map((id) => receipt(sessionId, id)));
      evidence.receipts = receipts;
      return receipts.every(({ status }) => status === 'failed');
    }, 25_000);
    evidence.silentStarts = silentStarts;
    evidence.modelTurns = turns.length;
    const receipts = evidence.receipts as Awaited<ReturnType<typeof receipt>>[];
    assert.equal(receipts.filter(({ status }) => status === 'failed').length, 5, JSON.stringify(receipts));
    assert(receipts.every(({ reason }) => reason?.includes('SDK startup timeout')), JSON.stringify(receipts));
    assert.equal(silentStarts, 3);
    assert.equal(turns.length, 0);
    const { sdkMessages } = await hub.request<{
      sdkMessages: { type: string; uuid: string; deliveryStatus?: string }[];
    }>('message.sdkMessages', { sessionId });
    const failedRows = sdkMessages.filter(
      ({ type, uuid, deliveryStatus }) =>
        type === 'user' && ids.includes(uuid) && deliveryStatus === 'failed'
    );
    evidence.failedTranscriptRows = failedRows.length;
    assert.equal(failedRows.length, 5);

    await send();
    const laterId = ids[5];
    const jobQueue = app.db.getJobQueueRepo();
    let retryAt = 0;
    await until(async () => {
      evidence.cooldownReceipt = await receipt(sessionId, laterId);
      const job = jobQueue.getLatestByPayload('message_delivery', { sessionId, messageUuid: laterId });
      if (job?.status === 'pending' && job.runAt > Date.now() + 60_000) retryAt = job.runAt;
      return retryAt > 0 || (evidence.cooldownReceipt as { status: string }).status === 'failed';
    }, 5_000);
    assert.equal((evidence.cooldownReceipt as { status: string }).status, 'queued', JSON.stringify(evidence.cooldownReceipt));
    assert(retryAt > Date.now());
    assert.equal(turns.length, 0);

    const episode = app.db.getSession(sessionId)?.metadata.queryFailureEpisode;
    assert(episode?.failed);
    assert.equal(episode.retryAt, retryAt);
    startupRecovered = true;
    const now = Date.now();
    await app.db.updateSession(sessionId, {
      metadata: { queryFailureEpisode: { ...episode, retryAt: now - 1 } },
    });
    assert.equal(jobQueue.wakeParkedDeliveries(sessionId, now), 1);
    await until(async () => {
      evidence.recoveredReceipt = await receipt(sessionId, laterId);
      return (evidence.recoveredReceipt as { status: string }).status === 'delivered';
    }, 12_000);
    assert.equal((evidence.recoveredReceipt as { status: string }).status, 'delivered', JSON.stringify(evidence.recoveredReceipt));
    assert.equal(turns.length, 1);
    assert.match(turns[0].prompt, /Delivery 6/);
    evidence.recoveredModelTurns = turns.length;
  };

  const verifyWorkflowSession = async () => {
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
    if (!checkResetDelivery) {
      await hub.request('message.send', { sessionId: ready, content: 'Build the lantern' });
      evidence.workerServers = (await turnWith('Build the lantern')).mcpServers;
    }

    evidence.readyReset = await outcome('session.resetQuery', { sessionId: ready });
    if (checkResetDelivery) {
      assert.equal(evidence.readyReset, 'ok');
      const { messageId } = await hub.request<{ messageId: string }>('message.send', {
        sessionId: ready, content: 'Polish the lantern after reset',
      });
      for (const end = Date.now() + 12_000; Date.now() < end; await Bun.sleep(50)) {
        evidence.resetReceipt = await receipt(ready, messageId);
        if ((evidence.resetReceipt as { status: string }).status === 'delivered') break;
      }
      assert.equal((evidence.resetReceipt as { status: string }).status, 'delivered');
      evidence.workerServers = (await turnWith('Polish the lantern after reset')).mcpServers;
    }
    evidence.workerOperations = app.sessionManager.getCachedSession(ready)?.getSessionData().config.workerOperations ?? null;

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
  };

  if (checkStartupDelivery) await verifyStartupDelivery();
  else await verifyWorkflowSession();
  evidence.pass = true;
  console.log(JSON.stringify(evidence));
} finally {
  writeFileSync(join(run, 'evidence/workflow-session-open.json'), JSON.stringify(evidence, null, 2));
  await transport.close();
  let cleanupTimer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      app.cleanup(),
      new Promise<never>((_, reject) => {
        cleanupTimer = setTimeout(() => reject(new Error('Daemon cleanup did not settle')), 5_000);
      }),
    ]);
  } finally {
    clearTimeout(cleanupTimer);
  }
}
