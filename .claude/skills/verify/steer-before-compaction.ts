import { strict as assert } from 'node:assert';
import { copyFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { createServer, type ServerResponse } from 'node:http';
import { join, resolve } from 'node:path';
import { MessageHub, WebSocketClientTransport } from '../../../packages/shared/src/mod.ts';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';

const run = resolve(process.argv[2]);
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
assert.equal(process.env.NODE_ENV, 'test');
process.env.HYPERNEO_USE_DEV_PROXY = '1';
for (const key of ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN', 'OPENAI_API_KEY'])
  assert(!process.env[key], key);
for (const dir of ['evidence', 'bin', 'home']) mkdirSync(join(run, dir), { recursive: true });
copyFileSync('.claude/skills/verify/gh-stub.sh', join(run, 'bin/gh'));
process.env.PATH = join(run, 'bin') + ':' + process.env.PATH;

const OVER_LIMIT = 125_000;
const UNDER_LIMIT = 1_000;
const READS = 12;
type Kind = 'turn' | 'summary';
type Pending = { kind: Kind; body: string; res: ServerResponse; markers: string[] };
let pending: Pending[] = [];
let log: Array<{ kind: Kind; markers: string[] }> = [];

function stream(res: ServerResponse, blocks: Array<Record<string, unknown>>, inputTokens: number) {
  const send = (event: string, data: Record<string, unknown>) =>
    res.write(`event: ${event}\ndata: ${JSON.stringify({ type: event, ...data })}\n\n`);
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  send('message_start', {
    message: {
      id: `msg_${crypto.randomUUID()}`, type: 'message', role: 'assistant', model: 'claude-haiku-4-5',
      content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: inputTokens, output_tokens: 1 },
    },
  });
  blocks.forEach((block, index) => {
    const tool = block.type === 'tool_use';
    send('content_block_start', { index, content_block: tool ? { ...block, input: {} } : { type: 'text', text: '' } });
    send('content_block_delta', {
      index,
      delta: tool
        ? { type: 'input_json_delta', partial_json: JSON.stringify(block.input) }
        : { type: 'text_delta', text: block.text },
    });
    send('content_block_stop', { index });
  });
  send('message_delta', {
    delta: { stop_reason: blocks.at(-1)?.type === 'tool_use' ? 'tool_use' : 'end_turn', stop_sequence: null },
    usage: { output_tokens: 20 },
  });
  send('message_stop', {});
  res.end();
}
const say = (text: string) => [{ type: 'text', text }];
const read = (count: number) =>
  Array.from({ length: count }, () => {
    const id = crypto.randomUUID();
    const file_path = join(run, 'home', `${id}.txt`);
    writeFileSync(file_path, 'note for the compaction proof\n');
    return { type: 'tool_use', id: `toolu_${id.replaceAll('-', '')}`, name: 'Read', input: { file_path } };
  });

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
  const last = parsed.messages.at(-1);
  const summary = last?.role === 'user' && JSON.stringify(last.content).includes('detailed summary of the conversation');
  if (!summary && !parsed.tools?.some((tool) => tool.name === 'Read')) return stream(res, say('Compaction proof'), UNDER_LIMIT);
  const markers = [...new Set(body.match(/HUMAN_[A-Z]+_INPUT/g) ?? [])];
  const kind: Kind = summary ? 'summary' : 'turn';
  log.push({ kind, markers });
  pending.push({ kind, body, res, markers });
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
const hub = new MessageHub({ defaultSessionId: 'global' });
const transport = new WebSocketClientTransport({ createSocket: createLocalSocket, url: `ws://127.0.0.1:${app.server.port}/ws`, autoReconnect: false });
hub.registerTransport(transport);

async function until(check: () => boolean, label: string, ms = 45_000) {
  const deadline = Date.now() + ms;
  while (!check()) {
    assert(Date.now() < deadline, label);
    await new Promise((done) => setTimeout(done, 25));
  }
}
async function next(kind: Kind, label: string): Promise<Pending> {
  await until(() => pending.length > 0, `no model request: ${label}`);
  const request = pending.shift()!;
  assert.equal(request.kind, kind, label);
  return request;
}
const summarise = (request: Pending) =>
  stream(request.res, say('<analysis>Reads done.</analysis>\n<summary>Keep going with the proof.</summary>'), UNDER_LIMIT);

const rowsOf = (sessionId: string, marker: string) =>
  app.db.getDatabase().prepare(
    "SELECT send_status FROM sdk_messages WHERE session_id = ? AND message_type = 'user' AND sdk_message LIKE ?"
  ).all(sessionId, `%"${marker}"%`) as Array<{ send_status: string }>;
const consumed = (sessionId: string, marker: string) => rowsOf(sessionId, marker).some((row) => row.send_status === 'consumed');
async function boundaries(sessionId: string) {
  const { sdkMessages } = await hub.request<{ sdkMessages: Array<Record<string, any>> }>('message.sdkMessages', { sessionId });
  return sdkMessages.filter((message) => message.subtype === 'compact_boundary').map((message) => message.compact_metadata.trigger as string);
}
async function open(title: string) {
  pending = [];
  log = [];
  const { sessionId } = await hub.request<{ sessionId: string }>('session.create', {
    workspacePath: join(run, 'home'),
    title,
    config: {
      model: 'claude-haiku-4-5-20251001', provider: 'anthropic', thinkingLevel: 'off', permissionMode: 'bypassPermissions',
      autoCompactPercent: 60, sdkToolsPreset: ['Read'],
    },
  });
  return sessionId;
}
const send = (sessionId: string, content: string) => hub.request('message.send', { sessionId, content });
const idle = async (sessionId: string) => {
  const session = await app.sessionManager.getSessionForControl(sessionId);
  await until(() => session!.getProcessingState().status === 'idle' && session!.messageQueue.size() === 0, 'session never went idle');
  await new Promise((done) => setTimeout(done, 2_000));
  assert.equal(pending.length, 0, 'the model was asked again after the session went idle');
};

async function settle(sessionId: string) {
  const session = await app.sessionManager.getSessionForControl(sessionId);
  await until(() => pending.length > 0 || session!.getProcessingState().status === 'idle', 'turn never ended');
  await new Promise((done) => setTimeout(done, 2_000));
  while (pending.length > 0 || session!.getProcessingState().status !== 'idle') {
    const extra = pending.shift();
    if (extra?.kind === 'summary') summarise(extra);
    else if (extra) stream(extra.res, say('Late answer.'), UNDER_LIMIT);
    await new Promise((done) => setTimeout(done, 1_000));
  }
}

async function duringTurn() {
  const sessionId = await open('Input during a turn over the limit');
  await send(sessionId, 'HUMAN_START_INPUT');
  stream((await next('turn', 'first request')).res, read(1), UNDER_LIMIT);
  stream((await next('turn', 'second request')).res, read(READS), OVER_LIMIT);
  summarise(await next('summary', 'automatic compaction inside the turn'));
  const working = await next('turn', 'the turn continues after compacting');
  await new Promise((done) => setTimeout(done, 1_000));
  await send(sessionId, 'HUMAN_FIRST_INPUT');
  await send(sessionId, 'HUMAN_SECOND_INPUT');
  const proof: Record<string, unknown> = { sessionId, log };
  evidence.duringTurn = proof;
  await until(() => consumed(sessionId, 'HUMAN_SECOND_INPUT'), '', 8_000).catch(() => {});
  proof.reachedRunningTurn = ['HUMAN_FIRST_INPUT', 'HUMAN_SECOND_INPUT'].map((marker) => consumed(sessionId, marker));
  stream(working.res, read(1), UNDER_LIMIT);
  const following = await next('turn', 'the request after the next tool call');
  proof.inNextRequest = following.markers;
  proof.inOrder = following.body.indexOf('HUMAN_FIRST_INPUT') < following.body.indexOf('HUMAN_SECOND_INPUT');
  stream(following.res, say('Both received.'), UNDER_LIMIT);
  await settle(sessionId);
  proof.boundaries = await boundaries(sessionId);
  assert.deepEqual(proof.reachedRunningTurn, [true, true], 'human messages were held until the running turn ended');
  assert(following.markers.includes('HUMAN_FIRST_INPUT') && following.markers.includes('HUMAN_SECOND_INPUT'));
  assert.equal(proof.inOrder, true, 'human messages changed order');
  assert.deepEqual(proof.boundaries, ['auto'], 'the conversation was compacted twice');
}

async function duringFollowUpTurn() {
  const sessionId = await open('Input during a follow-up turn');
  const proof: Record<string, unknown> = { sessionId, log };
  evidence.duringFollowUpTurn = proof;
  await send(sessionId, 'HUMAN_START_INPUT');
  const lastAnswer = await next('turn', 'first request');
  await send(sessionId, 'HUMAN_FIRST_INPUT');
  await until(() => consumed(sessionId, 'HUMAN_FIRST_INPUT'), 'the first message never reached the running turn');
  await new Promise((done) => setTimeout(done, 1_000));
  stream(lastAnswer.res, say('Done.'), OVER_LIMIT);
  const working = await next('turn', 'the follow-up turn');
  assert(working.markers.includes('HUMAN_FIRST_INPUT'));
  await send(sessionId, 'HUMAN_SECOND_INPUT');
  const sentAt = Date.now();
  await until(() => consumed(sessionId, 'HUMAN_SECOND_INPUT'), '', 3_500).catch(() => {});
  proof.deliveryMs = Date.now() - sentAt;
  proof.reachedFollowUpTurn = consumed(sessionId, 'HUMAN_SECOND_INPUT');
  stream(working.res, read(1), OVER_LIMIT);
  summarise(await next('summary', 'automatic compaction inside the follow-up turn'));
  const following = await next('turn', 'the request after the next tool call');
  proof.inNextRequest = following.markers;
  stream(following.res, say('Both received.'), UNDER_LIMIT);
  await settle(sessionId);
  proof.boundaries = await boundaries(sessionId);
  proof.rows = ['HUMAN_FIRST_INPUT', 'HUMAN_SECOND_INPUT'].map((marker) => rowsOf(sessionId, marker).map((row) => row.send_status));
  assert.equal(proof.reachedFollowUpTurn, true, 'a human message was held back from the follow-up turn');
  assert(following.markers.includes('HUMAN_SECOND_INPUT'));
  assert.deepEqual(proof.boundaries, ['auto'], 'the conversation was compacted twice');
  assert.deepEqual(proof.rows, [['consumed'], ['consumed']]);
}

async function atTurnEnd() {
  const sessionId = await open('Input while the daemon compacts');
  await send(sessionId, 'HUMAN_START_INPUT');
  stream((await next('turn', 'first request')).res, say('Done.'), OVER_LIMIT);
  const summary = await next('summary', 'daemon compaction after the turn');
  await send(sessionId, 'HUMAN_FIRST_INPUT');
  await send(sessionId, 'HUMAN_SECOND_INPUT');
  const proof: Record<string, unknown> = { sessionId, log };
  evidence.atTurnEnd = proof;
  await new Promise((done) => setTimeout(done, 1_000));
  summarise(summary);
  const seen: string[] = [];
  while (!seen.includes('HUMAN_SECOND_INPUT')) {
    const request = await next('turn', 'answer to the waiting messages');
    for (const marker of request.body.match(/HUMAN_(FIRST|SECOND)_INPUT/g) ?? []) if (!seen.includes(marker)) seen.push(marker);
    stream(request.res, say('Received.'), UNDER_LIMIT);
  }
  await idle(sessionId);
  proof.seen = seen;
  proof.boundaries = await boundaries(sessionId);
  proof.rows = ['HUMAN_FIRST_INPUT', 'HUMAN_SECOND_INPUT'].map((marker) => rowsOf(sessionId, marker).map((row) => row.send_status));
  assert.deepEqual(seen, ['HUMAN_FIRST_INPUT', 'HUMAN_SECOND_INPUT']);
  assert.deepEqual(proof.boundaries, ['manual'], 'expected exactly one daemon compaction');
  assert.deepEqual(proof.rows, [['consumed'], ['consumed']]);
}

const evidence: Record<string, unknown> = {};
const failures: string[] = [];
try {
  await transport.initialize();
  const { servers } = await hub.request<{ servers: Array<{ id: string }> }>('mcp.registry.list', {});
  for (const server of servers) await hub.request('mcp.registry.setEnabled', { id: server.id, enabled: false });
  await hub.request('providers.create', {
    params: { providerId: 'anthropic', displayName: 'Isolated mock', kind: 'built_in', authType: 'api_key', isEnabled: true, isDefault: true, sortOrder: 0 },
    credentials: { apiKey: 'sk-devproxy-test-key' },
  });
  for (const scenario of [duringTurn, duringFollowUpTurn, atTurnEnd]) {
    try {
      await scenario();
      console.log(`PASS: ${scenario.name}`);
    } catch (error) {
      failures.push(scenario.name);
      console.log(`FAIL: ${scenario.name}: ${error instanceof Error ? error.message : error}`);
      for (const request of pending) request.res.destroy();
    }
  }
  evidence.pass = failures.length === 0;
  assert.deepEqual(failures, []);
} finally {
  writeFileSync(join(run, 'evidence/steer-before-compaction.json'), JSON.stringify(evidence, null, 2));
  await transport.close();
  await app.cleanup();
  model.closeAllConnections();
  await new Promise<void>((done) => model.close(() => done()));
}
