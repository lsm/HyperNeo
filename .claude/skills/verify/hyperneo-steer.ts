import { strict as assert } from 'node:assert';
import { copyFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { createServer, type ServerResponse } from 'node:http';
import { join, resolve } from 'node:path';
import { MessageHub, WebSocketClientTransport } from '../../../packages/shared/src/mod.ts';
import { createMockApiServer } from '../../../packages/daemon/tests/helpers/mock-api-server.ts';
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
const notePath = join(run, 'home', 'steer-note.txt');
writeFileSync(notePath, 'note for the steer proof\n');
const START = 'STEER_PROOF_START';
const MARKER = 'STEER_PROOF_MARKER_7Q';
const TOOL_ID = 'toolu_steer_proof_1';
type Seen = { index: number; active: boolean; start: boolean; marker: boolean; toolResult: boolean };
const requests: Seen[] = [];
const probes = Array.from({ length: 2 }, () => Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response() }));
const [mockPort, proxyPort] = probes.map((probe) => probe.port);
for (const probe of probes) probe.stop(true);
process.env.VERIFY_MOCK_PORT = String(proxyPort);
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
function readTool(res: ServerResponse) {
  stream(res, { type: 'tool_use', id: TOOL_ID, name: 'Read', input: {} },
    { type: 'input_json_delta', partial_json: JSON.stringify({ file_path: notePath }) }, 'tool_use');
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
    const active = parsed.tools?.some((tool) => tool.name === 'Read') === true;
    const seen: Seen = { index: requests.length, active, start: body.includes(START), marker: body.includes(MARKER), toolResult: body.includes(TOOL_ID) && body.includes('tool_result') };
    requests.push(seen);
    if (active && seen.start) {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      if (!seen.toolResult && !held) { held = res; return; }
      if (!seen.toolResult) return readTool(res);
      return answer(res, seen.marker ? 'Steer received in this turn.' : 'Done reading.');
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
type Outcome = { ok: boolean; reason?: string; value?: Record<string, unknown> };
try {
  await transport.initialize();
  const { servers } = await hub.request<{ servers: Array<{ id: string }> }>('mcp.registry.list', {});
  for (const server of servers) await hub.request('mcp.registry.setEnabled', { id: server.id, enabled: false });
  await hub.request('providers.create', {
    params: { providerId: 'anthropic', displayName: 'Isolated mock', kind: 'built_in', authType: 'api_key', isEnabled: true, isDefault: true, sortOrder: 0 },
    credentials: { apiKey: 'sk-devproxy-test-key' },
  });
  const config = { model: 'haiku', provider: 'anthropic', thinkingLevel: 'off', permissionMode: 'bypassPermissions' };
  const busy = await hub.request<{ sessionId: string }>('session.create', { workspacePath: join(run, 'home'), title: 'Steer proof running', config });
  const idle = await hub.request<{ sessionId: string }>('session.create', { workspacePath: join(run, 'home'), title: 'Steer proof idle', config });
  const adapters = await invoke<{ value: Array<{ id: string; capabilities: string[]; steerBehavior?: string }> }>('work.adapters', {});
  const hyperneo = adapters.value.find((adapter) => adapter.id === 'hyperneo');
  evidence.adapter = hyperneo;
  assert(hyperneo?.capabilities.includes('steer'), 'work.adapters does not list steer for hyperneo');

  const idleSteer = await invoke<Outcome>('work.send', { ref: { adapter: 'hyperneo', id: idle.sessionId }, mode: 'steer', message: 'idle steer' });
  evidence.idleSteer = idleSteer;
  assert.equal(idleSteer.ok, false, 'steer into an idle session was accepted');
  assert.equal(idleSteer.reason, 'not_open');

  await hub.request('message.send', { sessionId: busy.sessionId, content: START });
  await until(() => held !== null, 'first turn never reached the isolated model');
  const status = await invoke<Outcome>('work.status', { ref: { adapter: 'hyperneo', id: busy.sessionId } });
  evidence.statusBeforeSteer = status.value?.status;
  assert.equal(status.value?.status, 'running');
  const steered = await invoke<Outcome>('work.send', { ref: { adapter: 'hyperneo', id: busy.sessionId }, mode: 'steer', message: MARKER });
  evidence.steer = steered;
  assert.equal(steered.ok, true, `steer refused: ${JSON.stringify(steered)}`);
  const rows = () => app.db.getDatabase().prepare(
    "SELECT send_status FROM sdk_messages WHERE session_id = ? AND message_type = 'user' AND sdk_message LIKE ?"
  ).all(busy.sessionId, `%${MARKER}%`) as Array<{ send_status: string }>;
  await until(() => rows().some((row) => row.send_status === 'consumed'), 'steer never reached the running query', 20000).catch((error) => { evidence.steerRowsBeforeRelease = rows(); throw error; });
  evidence.steerRowsBeforeRelease = rows();
  readTool(held!);
  await until(() => requests.some((request) => request.active && request.toolResult), 'turn never continued after the tool call');
  const results = () => app.db.getDatabase().prepare(
    "SELECT COUNT(*) AS n FROM sdk_messages WHERE session_id = ? AND message_type = 'result'"
  ).get(busy.sessionId) as { n: number };
  await until(() => results().n >= 1, 'turn never finished');
  await new Promise((done) => setTimeout(done, 3000));
  const continued = requests.filter((request) => request.active && request.toolResult);
  evidence.continued = continued;
  assert(continued[0]?.marker, 'the first request after the tool call did not carry the steer');
  evidence.resultsInSession = results().n;
  assert.equal(results().n, 1, 'the steer started another turn');
  evidence.pass = true;
  console.log(`PASS: steer reached the running turn with the tool result; idle steer refused. ${run}/evidence/hyperneo-steer.json`);
} finally {
  writeFileSync(join(run, 'evidence/hyperneo-steer.json'), JSON.stringify(evidence, null, 2));
  await transport.close();
  await app.cleanup();
  proxy.closeAllConnections();
  await new Promise<void>((done) => proxy.close(() => done()));
  await mock.stop();
}
