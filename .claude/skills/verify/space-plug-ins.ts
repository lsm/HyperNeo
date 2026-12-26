import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { mock } from 'bun:test';

const run = resolve(process.argv[2]);
const on = process.env.HYPERNEO_SPACE === 'on';
assert(['on', 'off'].includes(process.env.HYPERNEO_SPACE ?? ''));
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
assert(!existsSync(join(run, 'data')));
for (const dir of ['workspace', 'evidence', 'bin']) mkdirSync(join(run, dir), { recursive: true });
writeFileSync(join(run, 'bin/gh'), '#!/bin/sh\nexit 1\n', { mode: 0o700 });
const identity = { GIT_AUTHOR_NAME: 'Proof', GIT_AUTHOR_EMAIL: 'proof@example.com', GIT_COMMITTER_NAME: 'Proof', GIT_COMMITTER_EMAIL: 'proof@example.com' };
const git = (...args: string[]) => execFileSync('git', ['-C', join(run, 'workspace'), ...args], { env: { ...process.env, ...identity } });
git('init', '-q', '-b', 'main');
git('commit', '-q', '--allow-empty', '-m', 'Synthetic');

const TOOL_ROUNDS = 6;
const prompts: string[] = [];
const text = (value: unknown): string =>
  typeof value === 'string' ? value : JSON.stringify(value ?? '');
const sdk = await import('../../../packages/daemon/node_modules/@anthropic-ai/claude-agent-sdk/sdk.mjs');
mock.module('@anthropic-ai/claude-agent-sdk', () => ({
  ...sdk,
  query: ({ prompt }: { prompt: AsyncIterable<{ message?: { content?: unknown } }> }) => {
    let finish!: () => void;
    const ended = new Promise<void>((done) => (finish = done));
    const session_id = crypto.randomUUID();
    const stamp = () => ({ uuid: crypto.randomUUID(), session_id, parent_tool_use_id: null });
    return {
      async *[Symbol.asyncIterator]() {
        const feed = prompt[Symbol.asyncIterator]();
        prompts.push(text((await feed.next()).value?.message?.content));
        void (async () => {
          for (;;) {
            const next = await feed.next();
            if (next.done) return;
            prompts.push(text(next.value?.message?.content));
          }
        })().catch(() => {});
        yield { type: 'system', subtype: 'init', ...stamp(), cwd: join(run, 'workspace'), model: 'claude-haiku-4-5-20251001', permissionMode: 'default', apiKeySource: 'user', claude_code_version: 'scripted', tools: ['Read'], skills: [], plugins: [], mcp_servers: [], slash_commands: [], output_style: 'default' };
        for (let round = 0; round < TOOL_ROUNDS; round++) {
          const id = `toolu_${round}`;
          yield { type: 'assistant', ...stamp(), message: { id: `msg_${round}`, type: 'message', role: 'assistant', model: 'claude-haiku-4-5-20251001', content: [{ type: 'tool_use', id, name: 'Read', input: { file_path: '/missing' } }], stop_reason: 'tool_use', stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } } };
          yield { type: 'user', ...stamp(), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, is_error: true, content: 'File does not exist.' }] } };
        }
        await ended;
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

async function until<T>(label: string, read: () => T | undefined | false): Promise<T> {
  for (const end = Date.now() + 15_000; Date.now() < end; await Bun.sleep(25)) {
    const value = read();
    if (value) return value;
  }
  throw new Error(`Timed out: ${label}`);
}

const evidence: Record<string, unknown> = { space: on ? 'on' : 'off', scriptedModel: true };
const app = await createDaemonApp({
  config: { ...getConfig({ host: '127.0.0.1', port: 0, dbPath: join(run, 'data/daemon.db'), workspaceRoot: join(run, 'workspace') }), disableWorktrees: true },
  verbose: false,
});
const transport = new WebSocketClientTransport({
  url: `ws://127.0.0.1:${app.server.port}/ws`,
  autoReconnect: false,
  createSocket: (address) => createLocalSocket(address, join(run, 'data/local-rpc.credential')),
});
try {
  assert.notEqual(app.server.port, 8399);
  const db = app.db.getDatabase();
  const hub = new MessageHub({ defaultSessionId: 'global' });
  hub.registerTransport(transport);
  await transport.initialize();
  await hub.joinChannel('global');
  const invoke = <T>(name: string, input: unknown) => hub.request<T>('operation.invoke', { name, input });
  const refusal = (method: string, data: unknown) =>
    hub.request(method, data).then(() => assert.fail(`${method} was accepted`), (error) => String((error as Error).message));
  const snapshots = new Map<string, unknown[]>();
  hub.onEvent<{ subscriptionId: string; rows: unknown[] }>('liveQuery.snapshot', (data) => {
    snapshots.set(data.subscriptionId, data.rows);
  });
  const subscribe = async (queryName: string, params: unknown[]) => {
    const subscriptionId = crypto.randomUUID();
    await hub.request('liveQuery.subscribe', { queryName, params, subscriptionId });
    return until(`${queryName} rows`, () => snapshots.get(subscriptionId));
  };
  const consolidation = (status: string) =>
    (db.prepare("SELECT COUNT(*) AS n FROM job_queue WHERE queue = 'memory_consolidation' AND status = ?").get(status) as { n: number }).n;
  const { extensions } = await invoke<{ extensions: { id: string }[] }>('daemon.extensions', {});
  assert.equal(extensions.some(({ id }) => id === 'space'), on);

  await hub.request('providers.create', { params: { providerId: 'anthropic', displayName: 'Synthetic only', kind: 'built_in', authType: 'api_key', isEnabled: true, isDefault: true, sortOrder: 0 }, credentials: { apiKey: 'synthetic-never-sent' } });
  const { sessionId } = await hub.request<{ sessionId: string }>('session.create', { workspacePath: join(run, 'workspace'), title: 'Failing reads', config: { model: 'haiku', provider: 'anthropic', thinkingLevel: 'off', sdkToolsPreset: ['Read'] } });

  const spaceQueries: Array<[string, unknown[]]> = [
    ['spaceTaskActivity.byTask', ['task']],
    ['spaceTaskMessages.byTask', ['task']],
    ['spaceTaskMessages.byTask.compact', ['task']],
    ['spaceTaskActiveTurn.byTask', ['task']],
    ['mcpEnablement.bySpace', ['space']],
    ['spaceWorkspaces.bySpace', ['space']],
    ['spaceSessions.bySpace', ['space']],
    ['nodeExecutions.byRun', ['run']],
  ];
  const events: Array<{ taskId: string; task: { hasActiveDirectAttempt?: boolean } }> = [];
  hub.onEvent<(typeof events)[number]>('space.task.created', (data) => void events.push(data));

  if (on) {
    const space = await hub.request<{ id: string }>('space.create', { name: 'Workshop', workspacePath: join(run, 'workspace') });
    const task = await invoke<{ id: string }>('task.create', { spaceId: space.id, title: 'Read the file', description: 'Synthetic' });
    assert(task.id, JSON.stringify(task));
    const created = await until('space.task.created', () => events.find(({ taskId }) => taskId === task.id));
    assert.equal(created.task.hasActiveDirectAttempt, false);
    const ids: Record<string, string> = { task: task.id, space: space.id, run: 'none' };
    const rows: Record<string, number> = {};
    for (const [name, params] of spaceQueries) rows[name] = (await subscribe(name, params.map((key) => ids[key as string]))).length;
    evidence.liveQueryRows = rows;
    assert.match(await refusal('liveQuery.subscribe', { queryName: 'spaceTaskActivity.byTask', params: ['missing'], subscriptionId: 'x' }), /Unauthorized: space task "missing" not found/);
    assert.match(await refusal('liveQuery.subscribe', { queryName: 'spaceSessions.bySpace', params: ['missing'], subscriptionId: 'x' }), /Unauthorized: space "missing" not found/);
    assert.match(await refusal('liveQuery.subscribe', { queryName: 'spaceTaskMessages.byTask.compact', params: [task.id, 0], subscriptionId: 'x' }), /limit must be an integer/);
    await hub.request('agentMemory.write', { spaceId: space.id, key: 'tea', content: 'The kettle is on the left.' });
    const memories = await hub.request<unknown>('agentMemory.list', { spaceId: space.id });
    assert.match(JSON.stringify(memories), /The kettle is on the left/);
    await hub.request('space.github.setFilterCurrentUser', { spaceId: space.id, enabled: true });
    const { settings } = await hub.request<{ settings: { filterCurrentUser: boolean } }>('space.github.listConfig', { spaceId: space.id });
    assert.equal(settings.filterCurrentUser, true);
    const audit = await invoke<{ total: number }>('space.audit.list', { spaceId: space.id });
    assert.equal(typeof audit.total, 'number', JSON.stringify(audit));
    evidence.auditEntries = audit.total;
    const listed = await invoke<{ ok: boolean; sessions: unknown[] }>('session.list', { spaceId: space.id });
    assert.equal(listed.ok, true, JSON.stringify(listed));
    const { scope } = await hub.request<{ scope: { id: string } }>('evolution.scope.create', { params: { spaceId: space.id, name: 'Friction', kind: 'mission', objective: 'Notice failing tools' } });
    db.prepare('UPDATE space_tasks SET evolution_scope_id = ?, task_agent_session_id = ? WHERE id = ?').run(scope.id, sessionId, task.id);
  } else {
    const refused: Record<string, string> = {};
    for (const [queryName, params] of spaceQueries) {
      refused[queryName] = await refusal('liveQuery.subscribe', { queryName, params, subscriptionId: 'x' });
      assert.match(refused[queryName], /Unknown query name/);
    }
    evidence.liveQueryRefusals = refused;
    await refusal('agentMemory.list', { spaceId: 'none' });
    assert.match(await refusal('space.github.listConfig', { spaceId: 'none' }), /No handler/);
    assert.match(await refusal('operation.invoke', { name: 'session.list', input: { spaceId: 'none' } }), /Unknown operation/);
    assert.equal((await hub.request<{ sessions: unknown[] }>('session.list')).sessions.length, 1);
  }
  assert.equal((await subscribe('sessions.list', [0])).length, 1);
  const skills = ((await subscribe('skills.list', [])) as { name: string }[]).map(({ name }) => name);
  assert(skills.includes('playwright'));
  assert.equal(skills.includes('space-coordination'), on);
  assert.equal(existsSync(join(run, 'data/skills/space-coordination/SKILL.md')), on);
  evidence.skills = skills;
  if (on) await until('a finished memory consolidation run', () => consolidation('completed') === 1 && consolidation('pending') === 1);
  else assert.equal(consolidation('completed') + consolidation('pending'), 0);

  await hub.request('message.send', { sessionId, content: 'Read the file' });
  const messages = db.prepare("SELECT COUNT(*) AS n FROM sdk_messages WHERE session_id = ? AND message_type = 'assistant'");
  await until('every tool round', () => (messages.get(sessionId) as { n: number }).n === TOOL_ROUNDS);
  const friction = () =>
    db.prepare("SELECT summary FROM evolution_evidence WHERE kind = 'conversation_friction'").all() as { summary: string }[];
  if (on) {
    const found = await until('friction evidence', () => friction().length > 0 && friction());
    assert.match(found[0].summary, /Repeated tool error: Read failed/);
    await until('recovery message', () => prompts.length > 1);
    evidence.friction = found;
  } else {
    await Bun.sleep(500);
    assert.equal(prompts.length, 1);
    assert.equal(db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'evolution_evidence'").get() ?? null, null);
    assert.deepEqual(events, []);
  }
  evidence.prompts = prompts;
  evidence.memoryConsolidationRuns = consolidation('completed');
  evidence.pass = true;
  console.log(`PASS: the daemon serves its Space plug-ins only with Space on (${evidence.space})`);
} finally {
  writeFileSync(join(run, 'evidence/space-plug-ins.json'), JSON.stringify(evidence, null, 2));
  await transport.close();
  await app.cleanup();
}
