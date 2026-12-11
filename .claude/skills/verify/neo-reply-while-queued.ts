import { strict as assert } from 'node:assert';
import { copyFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { createServer, type ServerResponse } from 'node:http';
import { join, resolve } from 'node:path';
import { MessageHub, WebSocketClientTransport } from '../../../packages/shared/src/mod.ts';
import { createMockApiServer } from '../../../packages/daemon/tests/helpers/mock-api-server.ts';
import { createOperationMcpHandler } from '../../../packages/daemon/src/lib/operations/mcp-adapter.ts';
import { NeoRepository } from '../../../packages/daemon/src/storage/repositories/neo-repository.ts';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';

const run = resolve(process.argv[2]);
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
assert.equal(process.env.NODE_ENV, 'test');
process.env.HYPERNEO_USE_DEV_PROXY = '1';
for (const key of ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN', 'OPENAI_API_KEY'])
  assert(!process.env[key], key);
mkdirSync(join(run, 'evidence'), { recursive: true });
mkdirSync(join(run, 'bin'), { recursive: true });
mkdirSync(join(run, 'home'), { recursive: true });
copyFileSync('.claude/skills/verify/gh-stub.sh', join(run, 'bin/gh'));
process.env.PATH = join(run, 'bin') + ':' + process.env.PATH;
const START = 'REPLY_PROOF_FIRST';
const MARKER = 'REPLY_PROOF_QUEUED_7Q';
type Seen = { index: number; active: boolean; marker: boolean };
const requests: Seen[] = [];
const probes = Array.from({ length: 2 }, () => Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response() }));
const [mockPort, proxyPort] = probes.map((probe) => probe.port);
for (const probe of probes) probe.stop(true);
process.env.VERIFY_MOCK_PORT = String(proxyPort);
const conversationId = '10000000-0000-4000-8000-000000000001';
const sessionId = `neo:${conversationId}`;
const evidence: Record<string, unknown> = { run, requests };
const mock = await createMockApiServer({ port: mockPort });
await mock.start();
let held: ServerResponse | null = null;

function stream(res: ServerResponse, block: Record<string, unknown>, delta: Record<string, unknown>, stop: string) {
  const send = (event: string, data: unknown) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  send('message_start', { type: 'message_start', message: { id: `msg_${crypto.randomUUID()}`, type: 'message', role: 'assistant', model: 'claude-haiku-4-5', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 1 } } });
  send('content_block_start', { type: 'content_block_start', index: 0, content_block: block });
  send('content_block_delta', { type: 'content_block_delta', index: 0, delta });
  send('content_block_stop', { type: 'content_block_stop', index: 0 });
  send('message_delta', { type: 'message_delta', delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: 5 } });
  send('message_stop', { type: 'message_stop' });
  res.end();
}
function answer(res: ServerResponse, text: string) {
  stream(res, { type: 'text', text: '' }, { type: 'text_delta', text }, 'end_turn');
}

const proxy = createServer(async (req, res) => {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.from(chunk));
  const body = Buffer.concat(chunks).toString();
  if (req.url?.includes('/messages') && !req.url.includes('count_tokens')) {
    const parsed = JSON.parse(body) as { tools?: Array<{ name: string }> };
    const active = !!parsed.tools?.length && body.includes(START);
    const seen: Seen = { index: requests.length, active, marker: body.includes(MARKER) };
    requests.push(seen);
    if (active) {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      if (!held) { held = res; return; }
      return answer(res, 'No response requested.');
    }
  }
  try {
    const upstream = await fetch(mock.serverUrl + req.url, { method: req.method, headers: { 'content-type': 'application/json' }, ...(req.method !== 'GET' ? { body } : {}) });
    res.writeHead(upstream.status, { 'content-type': upstream.headers.get('content-type') ?? 'application/json' });
    for await (const chunk of upstream.body!) res.write(chunk);
    res.end();
  } catch {
    res.destroy();
  }
});
await new Promise<void>((done) => proxy.listen(proxyPort, '127.0.0.1', done));
const { createDaemonApp } = await import('../../../packages/daemon/src/app.ts');
const { getConfig } = await import('../../../packages/daemon/src/config.ts');
const app = await createDaemonApp({
  config: { ...getConfig({ port: 0, host: '127.0.0.1', dbPath: join(run, 'data/daemon.db') }), disableWorktrees: true },
  verbose: false,
});
const hub = new MessageHub({ defaultSessionId: 'global' });
const transport = new WebSocketClientTransport({ createSocket: createLocalSocket, url: `ws://127.0.0.1:${app.server.port}/ws`, autoReconnect: false });
hub.registerTransport(transport);
async function until(check: () => boolean, label: string, ms = 45000) {
  const deadline = Date.now() + ms;
  while (!check()) {
    assert(Date.now() < deadline, label);
    await new Promise((done) => setTimeout(done, 50));
  }
}
const invoke = <T>(name: string, input: unknown) => hub.request<T>('operation.invoke', { name, input });
type Receipt = { accepted: boolean; reason?: string; publication?: { replyTo?: string[] } };
try {
  await transport.initialize();
  const { servers } = await hub.request<{ servers: Array<{ id: string }> }>('mcp.registry.list', {});
  for (const server of servers) await hub.request('mcp.registry.setEnabled', { id: server.id, enabled: false });
  await hub.request('providers.create', {
    params: { providerId: 'anthropic', displayName: 'Isolated mock', kind: 'built_in', authType: 'api_key', isEnabled: true, isDefault: true, sortOrder: 0 },
    credentials: { apiKey: 'sk-devproxy-test-key' },
  });
  const other = 'ordinary-session';
  const db = app.db.getDatabase();
  const config = { model: 'haiku', provider: 'anthropic', thinkingLevel: 'off', permissionMode: 'bypassPermissions' } as const;
  for (const id of [sessionId, other])
    db.prepare("INSERT INTO sessions(id,title,workspace_path,created_at,last_active_at,status,type,config,metadata) VALUES (?,'Synthetic',?,'2026-12-01','2026-12-01','active','worker',?,'{}')").run(id, join(run, 'home'), JSON.stringify(config));
  new NeoRepository(db).reserveBinding({ sessionId, kind: 'neo', projectId: null });
  const mcp = createOperationMcpHandler(() => app.sessionManager.getOperationRegistry(), () => ({ sessionId, role: 'neo' }));
  const publish = async (input: unknown): Promise<Receipt> => {
    const response = await mcp({ name: 'neo.publication.publish', input });
    assert(!response.isError, JSON.stringify(response));
    return JSON.parse(response.content[0].text);
  };
  const send = async (content: string) => {
    const requestId = crypto.randomUUID();
    const sent = await invoke<{ ok: boolean }>('neo.message.send', { sessionId, requestId, content, inputMode: 'live_voice' });
    assert.equal(sent.ok, true, JSON.stringify(sent));
    return requestId;
  };
  const status = async (id: string) => {
    const page = await invoke<{ items: { requestId: string; messageStatus: string }[] }>('neo.conversation.asks.read', { conversationId });
    return page.items.find((item) => item.requestId === id)?.messageStatus;
  };
  const row = (id: string) => (db.prepare("SELECT send_status FROM sdk_messages WHERE session_id = ? AND message_type = 'user' AND sdk_uuid = ?").get(sessionId, id) as { send_status: string } | null)?.send_status;
  const results = () => (db.prepare("SELECT COUNT(*) AS n FROM sdk_messages WHERE session_id = ? AND message_type = 'result'").get(sessionId) as { n: number }).n;

  await send(START);
  await until(() => held !== null, 'the first Neo turn never reached the isolated model');
  const session = (await app.sessionManager.getSessionAsync(sessionId))!;
  let openGate = () => {};
  session.messageQueue.setDeliveryGate(new Promise<void>((done) => { openGate = done; }));
  const queued = await send(MARKER);
  const control = await send('A second queued message nobody replied to.');
  evidence.queuedRow = row(queued);
  evidence.statusWhileQueued = await status(queued);
  assert.equal(evidence.queuedRow, 'enqueued');
  assert.equal(evidence.statusWhileQueued, 'queued');

  const foreign = crypto.randomUUID();
  db.prepare("INSERT INTO sdk_messages(id,session_id,message_type,sdk_message,timestamp,send_status,sdk_uuid,input_kind) VALUES (?,?,'user','{}','2026-12-01','enqueued',?,'human')").run(crypto.randomUUID(), other, foreign);
  const refusals = {
    unknown: await publish({ requestId: 'unknown', text: 'Hi', replyTo: [crypto.randomUUID()] }),
    foreign: await publish({ requestId: 'foreign', text: 'Hi', replyTo: [foreign] }),
    mixed: await publish({ requestId: 'mixed', text: 'Hi', replyTo: [queued, crypto.randomUUID()] }),
  };
  evidence.refusals = refusals;
  for (const [kind, receipt] of Object.entries(refusals)) assert(!receipt.accepted && receipt.reason?.startsWith('unknown_reply_target'), kind);

  const ack = await publish({ requestId: 'ack', text: 'On it.', progress: true, replyTo: [queued] });
  evidence.ack = ack;
  assert.equal(ack.accepted, true, `acknowledgment refused: ${JSON.stringify(ack)}`);
  evidence.rowAfterAck = row(queued);
  assert.equal(evidence.rowAfterAck, 'enqueued', 'the acknowledgment changed delivery');
  assert(!requests.some((request) => request.marker), 'the queued message reached the model before delivery');

  answer(held!, 'No response requested.');
  await until(() => results() === 1, 'the first turn never finished');
  openGate();
  await until(() => row(queued) === 'consumed' && row(control) === 'consumed', 'the queued message was never delivered');
  await until(() => requests.some((request) => request.marker), 'the delivered message never reached the model');
  await until(() => results() >= 2, 'the turn for the delivered message never finished');
  evidence.statusAfterDelivery = await status(queued);
  await until(() => JSON.parse(app.db.getSession(sessionId)?.processingState ?? '{}').status === 'idle', 'Neo never went idle');
  evidence.controlAfterDelivery = await status(control);
  assert.equal(evidence.controlAfterDelivery, 'read');
  assert.equal(evidence.statusAfterDelivery, 'acknowledged', 'an acknowledgment counted as the answer');
  evidence.answer = await publish({ requestId: 'answer', text: 'Here is the answer.', replyTo: [queued] });
  evidence.statusAfterAnswer = await status(queued);
  assert.equal(evidence.statusAfterAnswer, 'answered');
  evidence.pass = true;
  console.log('PASS: a queued human message was acknowledged, then delivered, then answered.');
} finally {
  writeFileSync(join(run, 'evidence/neo-reply-while-queued.json'), JSON.stringify(evidence, null, 2));
  await transport.close();
  await app.cleanup();
  proxy.closeAllConnections();
  await new Promise<void>((done) => proxy.close(() => done()));
  await mock.stop();
}
