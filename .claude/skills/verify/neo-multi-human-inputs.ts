import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join, resolve } from 'node:path';
import { MessageHub, WebSocketClientTransport } from '../../../packages/shared/src/mod.ts';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { QueryOptionsBuilder } from '../../../packages/daemon/src/lib/agent/query-options-builder.ts';
import { handoffPromptToMailbox } from '../../../packages/daemon/src/lib/mailbox/handoff.ts';
import { wrapSessionContent } from '../../../packages/daemon/src/lib/messaging/session-envelope.ts';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import { NeoAskTodoRepository } from '../../../packages/daemon/src/storage/repositories/neo-ask-todo-repository.ts';

const run = resolve(process.argv[2]);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
assert(!existsSync(join(run, 'data')));
for (const key of ['GH_TOKEN', 'GITHUB_TOKEN', 'ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN'])
  assert.equal(process.env[key], undefined);
for (const dir of ['bin', 'evidence', 'sdk', 'workspace'])
  mkdirSync(join(run, dir), { recursive: true });
writeFileSync(join(run, 'bin', 'gh'), '#!/bin/sh\nexit 2\n', { mode: 0o700 });

const ids = {
  first: crypto.randomUUID(),
  second: crypto.randomUUID(),
  system: crypto.randomUUID(),
  later: crypto.randomUUID(),
};
const releaseFirst = Promise.withResolvers<void>();
const secondQueued = Promise.withResolvers<void>();
const toolName = 'mcp__hyperneo-operations__invoke';
const check = { pack: 'core', kind: 'evidence', params: { path: '/synthetic/pending' } };
let rounds = 0;
let finished = false;

const sse = (res: import('node:http').ServerResponse, body: Record<string, unknown>, asking: boolean, tool: string, input: unknown) => {
  const block = asking
    ? { type: 'tool_use', id: `multi-${++rounds}`, name: tool, input }
    : { type: 'text', text: 'Done.' };
  const message = {
    id: `msg_${crypto.randomUUID()}`,
    type: 'message',
    role: 'assistant',
    model: 'claude-haiku-4-5-20251001',
    content: [block],
    stop_reason: asking ? 'tool_use' : 'end_turn',
    stop_sequence: null,
    usage: { input_tokens: 100, output_tokens: 30 },
  };
  res.setHeader('content-type', 'text/event-stream');
  const send = (event: string, data: unknown) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  send('message_start', { type: 'message_start', message: { ...message, content: [], stop_reason: null } });
  send('content_block_start', { type: 'content_block_start', index: 0, content_block: asking ? { ...block, input: {} } : block });
  send('content_block_delta', { type: 'content_block_delta', index: 0, delta: asking ? { type: 'input_json_delta', partial_json: JSON.stringify(input) } : { type: 'text_delta', text: 'Done.' } });
  send('content_block_stop', { type: 'content_block_stop', index: 0 });
  send('message_delta', { type: 'message_delta', delta: { stop_reason: message.stop_reason, stop_sequence: null }, usage: { output_tokens: 30 } });
  send('message_stop', { type: 'message_stop' });
  res.end();
  return block;
};

const fixture = createServer(async (req, res) => {
  if (req.url?.startsWith('/v1/models')) {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ data: [], has_more: false }));
    return;
  }
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.from(chunk));
  const body = JSON.parse(Buffer.concat(chunks).toString() || '{}') as {
    messages?: { content?: unknown }[];
    tools?: { name: string }[];
  };
  if (req.url?.includes('count_tokens')) {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ input_tokens: 100 }));
    return;
  }
  const serialized = JSON.stringify(body.messages ?? []);
  const active = serialized.includes(ids.first) || serialized.includes(ids.later);
  const invoke = body.tools?.find((tool) => tool.name.endsWith('hyperneo-operations__invoke'));
  if (active && invoke && rounds === 0 && !serialized.includes(ids.later)) {
    releaseFirst.resolve();
    await secondQueued.promise;
  }
  const asking = active && !!invoke && rounds < 2;
  const input = {
    name: 'neo.question.ask',
    input: { retireWhen: check, askId: 'weekend', text: `Weekend plan ${rounds + 1}?`, kind: 'choice', options: ['Saturday', 'Sunday'] },
  };
  const block = sse(res, body, asking, invoke?.name ?? toolName, input);
  if (!asking) finished = true;
});
await new Promise<void>((resolveListen) => fixture.listen(0, '127.0.0.1', resolveListen));
const address = fixture.address();
assert(address && typeof address !== 'string');

const environment = {
  NODE_ENV: 'test',
  HYPERNEO_USE_DEV_PROXY: '0',
  HYPERNEO_DATA_DIR: join(run, 'data'),
  HYPERNEO_WORKSPACE_PATH: join(run, 'workspace'),
  CLAUDE_CONFIG_DIR: join(run, 'sdk'),
  TEST_SDK_SESSION_DIR: join(run, 'sdk'),
  ANTHROPIC_BASE_URL: `http://127.0.0.1:${address.port}`,
  PATH: `${join(run, 'bin')}:${process.env.PATH}`,
  DEFAULT_MODEL: 'haiku',
  HYPERNEO_PROVIDER_CREDENTIAL_KEY: 'synthetic-credential-encryption-key',
  GITHUB_ACTIONS: 'true',
};
Object.assign(process.env, environment);
const build = QueryOptionsBuilder.prototype.build;
QueryOptionsBuilder.prototype.build = async function (...args) {
  const options = await build.apply(this, args);
  return {
    ...options,
    sandbox: { enabled: false },
    spawnClaudeCodeProcess: (opts) =>
      spawn(opts.command, opts.args, {
        cwd: opts.cwd,
        env: { ...opts.env, ANTHROPIC_BASE_URL: environment.ANTHROPIC_BASE_URL },
        stdio: ['pipe', 'pipe', 'pipe'],
        signal: opts.signal,
      }),
  };
};

let daemon: Awaited<ReturnType<typeof createDaemonApp>> | undefined;
const hub = new MessageHub({ defaultSessionId: 'global' });
let transport: WebSocketClientTransport | undefined;
const evidence: Record<string, unknown> = {};
try {
  daemon = await createDaemonApp({
    config: {
      ...getConfig({ host: '127.0.0.1', port: 0, dbPath: join(run, 'data', 'daemon.db'), workspaceRoot: join(run, 'workspace') }),
      disableWorktrees: true,
      disableGoalProcessing: true,
    },
    standalone: false,
    verbose: false,
  });
  transport = new WebSocketClientTransport({
    createSocket: createLocalSocket,
    url: `ws://127.0.0.1:${daemon.server.port}/ws`,
    autoReconnect: false,
  });
  hub.registerTransport(transport);
  await transport.initialize();
  const { servers } = await hub.request<{ servers: { id: string }[] }>('mcp.registry.list', {});
  for (const server of servers)
    await hub.request('mcp.registry.setEnabled', { id: server.id, enabled: false });
  const params = { providerId: 'anthropic', displayName: 'Synthetic loopback', kind: 'built_in', authType: 'api_key', isEnabled: true, isDefault: true, sortOrder: 0 };
  const credentials = { apiKey: 'sk-synthetic-loopback-only' };
  const { providers } = await hub.request<{ providers: { id: string; providerId: string }[] }>('providers.list', {});
  const existing = providers.find((provider) => provider.providerId === 'anthropic');
  if (existing) await hub.request('providers.update', { id: existing.id, params, credentials });
  else await hub.request('providers.create', { params, credentials });
  const opened = await hub.request<{ ok: boolean; sessionId: string }>('operation.invoke', { name: 'neo.open', input: {} });
  const root = opened.sessionId;
  const conversationId = root.slice(4);
  const todos = new NeoAskTodoRepository(daemon.db.getDatabase());
  todos.openMatter({ id: 'weekend', title: 'Weekend', request: 'Pick a day', sessionId: root, projectId: null, originMessageId: null, createdAt: Date.now() });
  const send = (requestId: string, content: string) =>
    hub.request('operation.invoke', { name: 'neo.message.send', input: { sessionId: root, requestId, content } });
  const idle = () => until(() => daemon!.sessionManager.getCachedSession(root)?.getProcessingState().status === 'idle');
  const read = () =>
    hub.request<{ ok: boolean; items: { cardReply?: { sourceMessageIds: string[] } }[] }>('operation.invoke', { name: 'neo.publication.read', input: { conversationId } });

  await send(ids.first, 'Can we go Saturday? Ask me on a card.');
  await send(ids.second, 'Sunday also works if the morning is free.');
  await releaseFirst.promise;
  await handoffPromptToMailbox({
    to: `session:${encodeURIComponent(root)}`,
    origin: 'session:synthetic-teammate',
    jobQueue: daemon.jobQueue,
    messageUuid: ids.system,
    message: { type: 'user', inputKind: 'task', parent_tool_use_id: null, workerReportKind: 'question', message: { content: wrapSessionContent('Teammate system update.', { sessionId: 'synthetic-teammate', name: null }) as string } },
  });
  secondQueued.resolve();
  await until(() => finished);
  await idle();
  const batch = await read();
  const batchIds = batch.items.find((row) => row.cardReply)?.cardReply?.sourceMessageIds;
  assert.equal(batchIds?.length, 2);
  assert.deepEqual(new Set(batchIds), new Set([ids.first, ids.second]));
  assert(!batchIds?.includes(ids.system));
  evidence.batch = { consumed: batchIds, systemExcluded: true };

  rounds = 0;
  finished = false;
  await send(ids.later, 'Sunday morning works. Ask me to confirm.');
  await until(() => finished);
  await idle();
  const single = await read();
  const singleIds = single.items.filter((row) => row.cardReply).at(-1)?.cardReply?.sourceMessageIds;
  assert.deepEqual(singleIds, [ids.later]);
  evidence.afterReset = { single: singleIds, cardReplyCount: single.items.filter((row) => row.cardReply).length };
  writeFileSync(join(run, 'evidence', 'multi-human-inputs.json'), JSON.stringify(evidence, null, 2));
} finally {
  releaseFirst.resolve();
  secondQueued.resolve();
  QueryOptionsBuilder.prototype.build = build;
  await transport?.close();
  await daemon?.cleanup();
  await new Promise<void>((resolveClose) => fixture.close(() => resolveClose()));
}

async function until(checkFn: () => boolean | Promise<boolean>) {
  const deadline = Date.now() + 20000;
  while (!(await checkFn())) {
    if (Date.now() >= deadline) throw new Error('Timed out waiting for Neo turn boundary');
    await new Promise((resolveWait) => setTimeout(resolveWait, 25));
  }
}
