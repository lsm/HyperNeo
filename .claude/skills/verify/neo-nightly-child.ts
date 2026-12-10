import assert from 'node:assert/strict';
import { chmodSync, copyFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import { MessageHub, WebSocketClientTransport } from '../../../packages/shared/src/mod.ts';
import { Client } from '../../../packages/daemon/node_modules/@modelcontextprotocol/sdk/dist/esm/client/index.js';
import { StreamableHTTPClientTransport } from '../../../packages/daemon/node_modules/@modelcontextprotocol/sdk/dist/esm/client/streamableHttp.js';

const run = resolve(process.argv.at(-1)!);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
assert(!existsSync(join(run, 'data')));
mkdirSync(join(run, 'evidence'));
copyFileSync(join(import.meta.dir, 'gh-stub.sh'), join(run, 'bin/gh'));
chmodSync(join(run, 'bin/gh'), 0o755);
const boot = async () => {
  const app = await createDaemonApp({
    config: {
      ...getConfig({
        port: 0,
        host: '127.0.0.1',
        dbPath: join(run, 'data/daemon.db'),
        workspaceRoot: run,
      }),
      disableWorktrees: true,
    },
    verbose: false,
  });
  await app.spaceRuntimeService?.ready();
  await app.jobProcessor.stop();
  return app;
};

let app = await boot();
const status = (id: string) => app.db.getSession(id)?.status;
const archived = async (id: string) => {
  const deadline = Date.now() + 30_000;
  while (status(id) !== 'archived' && Date.now() < deadline) await Bun.sleep(20);
  assert.equal(status(id), 'archived', id);
};
const listed = async () => {
  const hub = new MessageHub({ defaultSessionId: 'global' });
  const transport = new WebSocketClientTransport({
    url: `ws://127.0.0.1:${app.server.port}/ws`,
    createSocket: (url) => createLocalSocket(url),
  });
  hub.registerTransport(transport);
  try {
    await transport.initialize();
    const { sessions } = (await hub.request('session.list', {})) as { sessions: { id: string }[] };
    return new Set(sessions.map(({ id }) => id));
  } finally {
    transport.close();
  }
};
const checks: string[] = [];
const client = new Client({ name: 'nightly-child-proof', version: '1' });
try {
  const root = await app.sessionManager.createSession({
    sessionId: `neo:${crypto.randomUUID()}`,
    title: 'Neo',
    config: { provider: 'anthropic', model: 'sonnet' },
  });
  app.db
    .getDatabase()
    .prepare("INSERT INTO neo_session_bindings (session_id, kind) VALUES (?, 'neo')")
    .run(root);
  const parent = app.db.getSession(root)!;
  const { model, provider } = parent.config;
  assert(provider);
  const input = {
    parentId: root,
    runId: 'first-attempt',
    model,
    provider,
    brief: 'Review the evidence.',
  };
  const manager = app.sessionManager;
  const [id, same] = await Promise.all([
    manager.nightlyReview.start(input),
    manager.nightlyReview.start(input),
  ]);
  assert.equal(same, id);
  const child = app.db.getSession(id)!;
  assert.equal(child.parentSessionId, root);
  assert.equal(child.config.model, model);
  assert.equal(child.config.provider, provider);
  assert.equal(child.config.harness ?? 'sdk', 'sdk');
  const deliveries = app.db
    .getJobQueueRepo()
    .listJobs({ queue: 'mailbox' })
    .filter((job) => JSON.stringify(job.payload).includes(id));
  assert.equal(deliveries.length, 1);
  assert(JSON.stringify(deliveries[0].payload).includes(input.brief));
  checks.push('one child and one queued brief for concurrent starts');

  const live = await manager.getSessionForControl(id);
  assert(live);
  await assert.rejects(() => live.getOperationMcpServer(), /scoped/i);
  await assert.rejects(() => manager.grantOperationMcp(id), /scoped/i);
  live.mergeRuntimeMcpServers({
    unrelated: { type: 'http', url: 'http://127.0.0.1:1/mcp' },
  });
  const servers = await live.optionsBuilder.getEffectiveMcpServers();
  assert.deepEqual(Object.keys(servers ?? {}), ['hyperneo-operations']);
  const mcp = servers?.['hyperneo-operations'];
  assert(mcp?.type === 'http');
  assert.equal(app.db.getSession(id)?.config.mcpServers?.['hyperneo-operations'], undefined);
  const url = new URL(mcp.url);
  assert.equal(url.hostname, '127.0.0.1');
  const transport = new StreamableHTTPClientTransport(url, {
    requestInit: { headers: mcp.headers },
  });
  await client.connect(transport);
  const names = (await client.listTools()).tools.map(({ name }) => name);
  assert(
    names.includes('invoke') && !names.includes('neo_publish') && !names.includes('neo_speech')
  );
  const invoke = async (name: string, input: object) => {
    const reply = await client.callTool({ name: 'invoke', arguments: { name, input } });
    assert(Array.isArray(reply.content) && reply.content[0]?.type === 'text');
    return JSON.parse(reply.content[0].text);
  };
  assert.equal(
    (await invoke('memory.save', { key: 'nightly-proof', content: 'Review notes.' })).ok,
    true
  );
  const denied = await invoke('neo.publication.publish', {
    requestId: 'nightly-proof',
    text: 'Attempted post',
    session: null,
  });
  assert.equal(denied.accepted, false);
  assert.equal(
    app.db
      .getDatabase()
      .prepare(
        'SELECT count(*) AS count FROM operation_refusals WHERE operation = ? AND session_id = ?'
      )
      .get('neo.publication.publish', id)?.count,
    1
  );
  checks.push('runtime MCP allowed memory and audited the publishing refusal');

  await app.internalEventBus.publish('session.updated', {
    sessionId: id,
    processingState: { status: 'processing' },
  });
  await app.internalEventBus.publish('session.updated', {
    sessionId: id,
    processingState: { status: 'idle' },
  });
  await archived(id);
  await assert.rejects(() => client.listTools(), { code: 401 });
  checks.push('turn settlement archived the child and revoked its MCP grant');

  const interrupted = await manager.nightlyReview.start({ ...input, runId: 'interrupted-attempt' });
  await app.internalEventBus.publish('session.updated', {
    sessionId: interrupted,
    processingState: { status: 'processing' },
  });
  const kept = {
    'neo:clone:running': 'active',
    'synthetic-goal': 'ended',
    'synthetic-worker': 'ended',
  } as const;
  const left = ['neo:clone:left', 'neo:nightly:left'];
  for (const sessionId of [...Object.keys(kept), ...left]) {
    await manager.createSession({
      sessionId,
      title: sessionId,
      ...(sessionId.startsWith('neo:') ? { parentSessionId: root } : {}),
      config: { provider: 'anthropic', model: 'sonnet' },
    });
    if (sessionId !== 'neo:clone:running') await manager.updateSession(sessionId, { status: 'ended' });
  }
  await app.db.saveSDKMessage(left[0], {
    type: 'result', subtype: 'success', is_error: false, uuid: crypto.randomUUID(),
    session_id: left[0], duration_ms: 1, duration_api_ms: 1, num_turns: 1, result: 'Kept reply',
    total_cost_usd: 0, usage: { input_tokens: 1, output_tokens: 1 },
  } as never);
  const before = await listed();
  for (const sessionId of left) assert(before.has(sessionId), `${sessionId} is listed while ended`);
  assert(!before.has(id), 'an archived review leaves the session list');
  await app.cleanup();
  app = await boot();
  await archived(interrupted);
  for (const sessionId of left) await archived(sessionId);
  const after = await listed();
  for (const sessionId of [...left, interrupted]) assert(!after.has(sessionId));
  for (const [sessionId, state] of Object.entries({ ...kept, [root]: 'active' })) {
    assert.equal(status(sessionId), state, sessionId);
    assert(after.has(sessionId), sessionId);
  }
  assert.equal(
    (app.db.getSDKMessageRepo().getLastSDKMessage(left[0]) as { result?: string })?.result,
    'Kept reply'
  );
  checks.push('restart archived leftover ended children, kept their messages and left the rest alone');
  await assert.rejects(
    () => app.sessionManager.grantNightlyOperationMcp(interrupted),
    /open nightly/i
  );
  await assert.rejects(
    () => app.sessionManager.nightlyReview.start({ ...input, runId: 'interrupted-attempt' }),
    /ended|retired/i
  );
  const retry = await app.sessionManager.nightlyReview.start({ ...input, runId: 'retry-attempt' });
  assert.notEqual(retry, interrupted);
  assert.equal(app.db.getSession(retry)?.parentSessionId, root);
  checks.push('restart retired the orphan and a new attempt acquired its own child');

  console.log(`PASS ${checks.length} checks`, checks);
} finally {
  await client.close();
  await app.cleanup();
  writeFileSync(join(run, 'evidence/nightly-child.json'), JSON.stringify(checks, null, 2));
}
