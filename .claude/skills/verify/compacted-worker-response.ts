import { strict as assert } from 'node:assert';
import { copyFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { createServer, type ServerResponse } from 'node:http';
import { hostname } from 'node:os';
import { join, resolve } from 'node:path';
import { withTodoOperationWork } from '../../../packages/daemon/tests/unit/helpers/todo-work.ts';
import { MessageHub, WebSocketClientTransport } from '../../../packages/shared/src/mod.ts';
import { createOperationMcpHandler } from '../../../packages/daemon/src/lib/operations/mcp-adapter.ts';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import { NeoRepository } from '../../../packages/daemon/src/storage/repositories/neo-repository.ts';

const run = resolve(process.argv.at(-1)!);
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
assert.equal(process.env.NODE_ENV, 'test');
process.env.HYPERNEO_USE_DEV_PROXY = '1';
for (const key of ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN', 'OPENAI_API_KEY'])
  assert(!process.env[key], key);
const workspace = join(run, 'workspace');
for (const dir of ['evidence', 'bin', 'home', 'workspace']) mkdirSync(join(run, dir), { recursive: true });
copyFileSync('.claude/skills/verify/gh-stub.sh', join(run, 'bin/gh'));
process.env.PATH = join(run, 'bin') + ':' + process.env.PATH;

const log: string[] = [];

function stream(res: ServerResponse, block: Record<string, unknown>) {
  const send = (event: string, data: Record<string, unknown>) =>
    res.write(`event: ${event}\ndata: ${JSON.stringify({ type: event, ...data })}\n\n`);
  const tool = block.type === 'tool_use';
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  send('message_start', {
    message: {
      id: `msg_${crypto.randomUUID()}`, type: 'message', role: 'assistant', model: 'claude-sonnet-5-6',
      content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1_000, output_tokens: 1 },
    },
  });
  send('content_block_start', { index: 0, content_block: tool ? { ...block, input: {} } : { type: 'text', text: '' } });
  send('content_block_delta', {
    index: 0,
    delta: tool
      ? { type: 'input_json_delta', partial_json: JSON.stringify(block.input) }
      : { type: 'text_delta', text: block.text },
  });
  send('content_block_stop', { index: 0 });
  send('message_delta', {
    delta: { stop_reason: tool ? 'tool_use' : 'end_turn', stop_sequence: null },
    usage: { output_tokens: 20 },
  });
  send('message_stop', {});
  res.end();
}
let workerId = () => '';
const say = (text: string) => ({ type: 'text', text });
const use = (name: string, input: unknown) => ({ type: 'tool_use', id: `toolu_${crypto.randomUUID().replaceAll('-', '')}`, name, input });

let read = false;
let searched = false;
let reported = false;
let reportedAt = 0;
const model = createServer(async (req, res) => {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.from(chunk));
  const body = Buffer.concat(chunks).toString();
  if (!req.url?.includes('/messages') || req.url.includes('count_tokens')) {
    res.setHeader('content-type', 'application/json');
    res.end(req.url?.includes('count_tokens') ? '{"input_tokens":1000}' : '{"data":[],"has_more":false}');
    return;
  }
  const parsed = JSON.parse(body) as { tools?: Array<{ name: string }>; messages: Array<{ role: string; content: unknown }> };
  const last = JSON.stringify(parsed.messages.at(-1)?.content);
  if (last.includes('detailed summary of the conversation')) {
    log.push('summary');
    return stream(res, say('<analysis>One read done.</analysis>\n<summary>Finish the synthetic todo.</summary>'));
  }
  if (!parsed.tools?.some((tool) => tool.name === 'Read')) return stream(res, say('Synthetic.'));
  if (!read) {
    read = true;
    log.push('read');
    await hub.request('message.send', { sessionId: workerId(), content: '/compact' });
    const file_path = join(workspace, 'note.txt');
    writeFileSync(file_path, 'synthetic note\n');
    return stream(res, use('Read', { file_path }));
  }
  if (!reported && body.includes('Your check passed')) {
    const report = 'mcp__hyperneo-operations__report';
    if (!searched) {
      searched = true;
      log.push('search');
      return stream(res, use('ToolSearch', { query: `select:${report}` }));
    }
    reported = true;
    reportedAt = Date.now();
    log.push('report');
    return stream(res, use(report, { kind: 'done', text: 'Synthetic result.', remaining: [] }));
  }
  log.push('answer');
  stream(res, say('Synthetic final reply.'));
});
await new Promise<void>((done) => model.listen(0, '127.0.0.1', done));
const address = model.address();
assert(address && typeof address === 'object');
process.env.VERIFY_MOCK_PORT = String(address.port);

const { createDaemonApp } = await import('../../../packages/daemon/src/app.ts');
const { getConfig } = await import('../../../packages/daemon/src/config.ts');
const app = await createDaemonApp({
  config: { ...getConfig({ port: 0, host: '127.0.0.1', dbPath: join(run, 'data/daemon.db') }), disableWorktrees: true },
  verbose: false,
});
const root = `neo:${crypto.randomUUID()}`;
const mcp = createOperationMcpHandler(
  () => app.sessionManager.getOperationRegistry(),
  () => ({ role: 'neo', sessionId: root })
);
const hub = new MessageHub({ defaultSessionId: 'global' });
const transport = new WebSocketClientTransport({ createSocket: createLocalSocket, url: `ws://127.0.0.1:${app.server.port}/ws`, autoReconnect: false });
hub.registerTransport(transport);
const evidence: Record<string, unknown> = { log };
try {
  await transport.initialize();
  const { servers } = await hub.request<{ servers: Array<{ id: string }> }>('mcp.registry.list', {});
  for (const server of servers) await hub.request('mcp.registry.setEnabled', { id: server.id, enabled: false });
  await hub.request('providers.create', {
    params: { providerId: 'anthropic', displayName: 'Isolated mock', kind: 'built_in', authType: 'api_key', isEnabled: true, isDefault: true, sortOrder: 0 },
    credentials: { apiKey: 'sk-devproxy-test-key' },
  });
  await hub.request('models.list', {});
  await app.db.createSession({ id: root, title: 'Synthetic compacted worker', workspacePath: workspace, createdAt: new Date().toISOString(), lastActiveAt: new Date().toISOString(), status: 'active', config: { queryMode: 'manual' }, metadata: { messageCount: 0, totalTokens: 0, inputTokens: 0, outputTokens: 0, totalCost: 0, toolCallCount: 0 } });
  new NeoRepository(app.db.getDatabase()).reserveBinding({ sessionId: root, kind: 'neo', projectId: null });
  const input = crypto.randomUUID();
  await hub.request('operation.invoke', { name: 'neo.message.send', input: { sessionId: root, requestId: input, content: `Look into it in ${workspace}` } });
  const db = app.db.getDatabase();
  const rows = db.prepare('SELECT id FROM sdk_messages WHERE session_id=? AND sdk_uuid=?').all(root, input) as { id: string }[];
  await app.db.writeSDKMessage('updateMessageStatus', rows.map((row) => row.id), 'consumed');
  const reply = await mcp({ name: 'neo.todo.add', input: withTodoOperationWork('neo.todo.add', {
    input, sourcePlan: null, goal: false, plan: false, after: [], title: 'Look into it', instruction: 'Look into it and answer.',
    check: { pack: 'core', kind: 'worker_response', params: {} },
    target: { verb: 'start', adapter: 'hyperneo', provider: 'anthropic', model: 'claude-sonnet-5-6', effort: 'medium', place: { machine: hostname(), folder: workspace, name: 'workspace' } },
  }) });
  const text = (reply.content[0] as { text: string }).text;
  assert(!reply.isError, text);
  const todoId = (JSON.parse(text) as { todo: { id: string } }).todo.id;
  workerId = () => (JSON.parse((db.prepare('SELECT ref FROM neo_todo_sessions WHERE todo_id=?').get(todoId) as { ref: string }).ref) as { id: string }).id;
  const todo = () =>
    db.prepare('SELECT t.state, t.blocked_reason, t.remaining_json, t.finished_at, s.ref FROM neo_todos t LEFT JOIN neo_todo_sessions s ON s.todo_id=t.id WHERE t.id=?').get(todoId) as { state: string; ref: string | null; finished_at: number | null };
  for (let poll = 0; poll < 240 && todo().state !== 'done'; poll++) await Bun.sleep(1000);
  const after = todo();
  evidence.todo = after;
  evidence.summaries = db
    .prepare("SELECT send_status, consumed_seq, is_synthetic, origin FROM sdk_messages WHERE session_id=? AND message_type='user' AND is_synthetic=1 AND consumed_seq IS NULL AND COALESCE(is_replay,0)=0 AND COALESCE(first_block_type,'text')<>'tool_result'")
    .all(workerId());
  assert((evidence.summaries as unknown[]).length > 0, `the worker never compacted: ${JSON.stringify(evidence)}`);
  assert.equal(after.state, 'done', JSON.stringify(evidence));
  evidence.refreshesAfterReply = db
    .prepare("SELECT COUNT(*) AS n FROM job_queue WHERE queue='neo.work.driver.refresh' AND started_at > ? AND started_at <= ?")
    .get(reportedAt, after.finished_at);
  assert.deepEqual(evidence.refreshesAfterReply, { n: 1 }, JSON.stringify(evidence));
  console.log('PASS: a compacted worker’s reply finished its todo on the first refresh');
} finally {
  writeFileSync(join(run, 'evidence/compacted-worker-response.json'), JSON.stringify(evidence, null, 2));
  await transport.close();
  await app.cleanup();
  model.closeAllConnections();
  await new Promise<void>((done) => model.close(() => done()));
}
