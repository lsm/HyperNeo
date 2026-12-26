import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { mock } from 'bun:test';

const run = resolve(process.argv[2]);
const on = process.env.HYPERNEO_SPACE === 'on';
assert(['on', 'off'].includes(process.env.HYPERNEO_SPACE ?? ''));
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
process.env.HYPERNEO_EXTERNAL_EVENT_DIGEST_IDLE_DEBOUNCE_MS = '200';
const workspacePath = join(run, 'workspace');
for (const dir of ['workspace', 'evidence', 'bin']) mkdirSync(join(run, dir), { recursive: true });
writeFileSync(join(run, 'bin/gh'), '#!/bin/sh\nexit 1\n', { mode: 0o700 });
const identity = { GIT_AUTHOR_NAME: 'Proof', GIT_AUTHOR_EMAIL: 'proof@example.com', GIT_COMMITTER_NAME: 'Proof', GIT_COMMITTER_EMAIL: 'proof@example.com' };
const git = (...args: string[]) => execFileSync('git', ['-C', workspacePath, ...args], { env: { ...process.env, ...identity } });
git('init', '-q', '-b', 'main');
git('commit', '-q', '--allow-empty', '-m', 'Synthetic');

const prompts: string[] = [];
let release!: () => void;
const released = new Promise<void>((done) => (release = done));
const sdk = await import('../../../packages/daemon/node_modules/@anthropic-ai/claude-agent-sdk/sdk.mjs');
mock.module('@anthropic-ai/claude-agent-sdk', () => ({
  ...sdk,
  query: ({ prompt }: { prompt: string | AsyncIterable<{ message?: { content?: unknown } }> }) => {
    let finish!: () => void;
    const ended = new Promise<void>((done) => (finish = done));
    const session_id = crypto.randomUUID();
    return {
      async *[Symbol.asyncIterator]() {
        yield { type: 'system', subtype: 'init', uuid: crypto.randomUUID(), session_id, cwd: workspacePath, model: 'claude-haiku-4-5-20251001', permissionMode: 'default', apiKeySource: 'user', claude_code_version: 'scripted', tools: [], skills: [], plugins: [], mcp_servers: [], slash_commands: [], output_style: 'default' };
        const feed = typeof prompt === 'string' ? [{ message: { content: prompt } }].values() : prompt[Symbol.asyncIterator]();
        for (;;) {
          const next = await Promise.race([feed.next(), ended]);
          if (!next || next.done) return;
          if (typeof prompt !== 'string') prompts.push(JSON.stringify(next.value.message?.content ?? ''));
          await released;
          const usage = { input_tokens: 1, output_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 };
          yield { type: 'assistant', uuid: crypto.randomUUID(), session_id, parent_tool_use_id: null, message: { id: `msg_${prompts.length}`, type: 'message', role: 'assistant', model: 'claude-haiku-4-5-20251001', content: [{ type: 'text', text: 'Done.' }], stop_reason: 'end_turn', stop_sequence: null, usage } };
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

async function until<T>(label: string, read: () => T | undefined | false | Promise<T | undefined | false>): Promise<T> {
  for (const end = Date.now() + 30_000; Date.now() < end; await Bun.sleep(100)) {
    const value = await read();
    if (value) return value;
  }
  throw new Error(`Timed out: ${label}`);
}

const evidence: Record<string, unknown> = { space: on ? 'on' : 'off', scriptedModel: true };
const save = () => writeFileSync(join(run, 'evidence/space-owned-delivery.json'), JSON.stringify(evidence, null, 2));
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
  const raw = app.db.getDatabase();
  const hub = new MessageHub({ defaultSessionId: 'global', timeout: 20_000 });
  hub.registerTransport(transport);
  await transport.initialize();
  await hub.joinChannel('global');
  const heard = (text: string) => until(`the model hears ${text}`, () => prompts.find((prompt) => prompt.includes(text)));
  await hub.request('providers.create', { params: { providerId: 'anthropic', displayName: 'Synthetic only', kind: 'built_in', authType: 'api_key', isEnabled: true, isDefault: true, sortOrder: 0 }, credentials: { apiKey: 'synthetic-never-sent' } });
  const { sessionId: plain } = await hub.request<{ sessionId: string }>('session.create', { workspacePath, config: { model: 'haiku', provider: 'anthropic', thinkingLevel: 'off' } });

  if (!on) {
    release();
    await hub.request('message.send', { sessionId: plain, content: 'Plain hello' });
    await heard('Plain hello');
    evidence.plainMessage = 'delivered';
    evidence.spaceMcp = await hub.request('space.mcp.setEnabled', {}).then(() => 'answered', (error) => String((error as Error).message));
    assert.match(String(evidence.spaceMcp), /handler|unknown/i);
  } else {
    const spaceId = (await hub.request<{ id: string }>('space.create', { name: 'Workshop', workspacePath })).id;

    const { servers } = await hub.request<{ servers: { id: string }[] }>('mcp.registry.list', {});
    const serverId = servers[0].id;
    const overrides = () => raw.prepare("SELECT enabled FROM mcp_enablement WHERE scope_type = 'space' AND scope_id = ? AND server_id = ?").all(spaceId, serverId);
    await hub.request('space.mcp.setEnabled', { spaceId, serverId, enabled: false });
    evidence.mcpOverride = overrides();
    await hub.request('space.mcp.clearOverride', { spaceId, serverId });
    evidence.mcpCleared = overrides();
    assert.deepEqual(evidence.mcpOverride, [{ enabled: 0 }]);
    assert.deepEqual(evidence.mcpCleared, []);

    const secret = 'synthetic-webhook-secret';
    await hub.request('space.github.enable', { spaceId });
    await hub.request('space.github.watchRepo', { spaceId, owner: 'synthetic', repo: 'example', webhookSecret: secret, webhookEnabled: true, pollingEnabled: false });
    const { agent } = await hub.request<{ agent: { id: string } }>('spaceAgentV2.create', { spaceId, displayName: 'coder', handle: 'coder', modelPool: [{ provider: 'anthropic', model: 'haiku', maxConcurrent: 1, weight: 1 }] });
    const { SpaceWorkflowRepository } = await import('../../../packages/space/src/storage/space-workflow-repository.ts');
    const workflows = new SpaceWorkflowRepository(raw);
    const workflow = workflows.createWorkflow({
      spaceId, name: 'Build', description: 'Synthetic',
      nodes: [{ name: 'Build', agents: [{ agentId: agent.id, name: 'coder', eventInterests: [{ topic: 'github/synthetic/example/pull_request/7.*' }] }] }],
    });
    workflows.updateWorkflow(workflow.id, { endNodeId: workflow.nodes[0].id });
    const task = await hub.request<{ id: string }>('operation.invoke', { name: 'task.create', input: { spaceId, title: 'Build the lantern', description: 'Synthetic', preferredWorkflowId: workflow.id } });
    assert(task.id, JSON.stringify(task));
    await heard('Build the lantern');
    await hub.request('space.pause', { id: spaceId });
    await hub.request('space.resume', { id: spaceId });

    const user = { login: 'someone', type: 'User' };
    const at = '2026-01-02T03:04:05Z';
    const webhook = async (type: string, delivery: string, payload: Record<string, unknown>) => {
      const body = JSON.stringify({ repository: { name: 'example', full_name: 'synthetic/example', owner: { login: 'synthetic' } }, sender: user, ...payload });
      const response = await fetch(`http://127.0.0.1:${app.server.port}/webhook/github/space`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-github-event': type, 'x-github-delivery': delivery, 'x-hub-signature-256': `sha256=${createHmac('sha256', secret).update(body).digest('hex')}` },
        body,
      });
      assert.equal(response.status, 200);
    };
    await webhook('check_run', 'check', { action: 'completed', check_run: { id: 5, name: 'synthetic-ci', status: 'completed', conclusion: 'failure', head_sha: 'a'.repeat(40), updated_at: at, completed_at: at, pull_requests: [{ number: 7 }] } });
    for (const id of [101, 102])
      await webhook('issue_comment', `comment-${id}`, { action: 'created', issue: { number: 7, pull_request: { url: 'synthetic' } }, comment: { id, node_id: `C_${id}`, body: `synthetic comment ${id}`, user, updated_at: at } });
    release();

    evidence.immediate = await heard('synthetic-ci');
    evidence.digest = await heard('External events while you were working');
    assert.match(String(evidence.digest), /2 events, PR #7/);
    assert.match(String(evidence.digest), /synthetic comment 101/);
    assert.match(String(evidence.digest), /synthetic comment 102/);
    const settled = await until('every delivery to be delivered', async () => {
      const { deliveries } = await hub.request<{ deliveries: { state: string; taskId: string; workflowRunId: string; nodeId: string }[] }>('space.externalEvents.listDeliveries', { spaceId });
      return deliveries.length === 3 && deliveries.every(({ state }) => state === 'delivered') && deliveries;
    });
    evidence.deliveries = settled;
    assert(settled.every(({ taskId, workflowRunId, nodeId }) => taskId === task.id && workflowRunId && nodeId === workflow.nodes[0].id));

    await hub.request('space.task.sendMessage', { spaceId, taskId: task.id, message: 'Trim the wick', target: { kind: 'node_agent', agentName: 'coder' } });
    await heard('Trim the wick');
    evidence.taskMessage = 'delivered';
  }
  evidence.pass = true;
  console.log(`PASS: delivery with Space ${evidence.space}`);
} finally {
  release();
  if (!evidence.pass)
    for (const table of ['space_external_events', 'space_external_event_deliveries'])
      try {
        evidence[table] = app.db.getDatabase().prepare(`SELECT * FROM ${table}`).all();
      } catch (error) {
        evidence[table] = String(error);
      }
  evidence.prompts = prompts.map((prompt) => prompt.slice(0, 600));
  save();
  await transport.close();
  await app.cleanup();
}
