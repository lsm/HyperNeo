import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';

const run = resolve(process.argv.at(-1)!);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
mkdirSync(join(run, 'evidence'), { recursive: true });
mkdirSync(join(run, 'workspace'), { recursive: true });

const answer = 'synthetic upstream answer';
const seen: { route: string; model: string; auth: string; apiKey: string; prompt: boolean }[] = [];
const upstream = createServer(async (req, res) => {
  let raw = '';
  for await (const chunk of req) raw += chunk;
  const body = raw ? JSON.parse(raw) : {};
  const path = new URL(req.url!, 'http://upstream').pathname;
  const json = (value: unknown) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(value));
  };
  if (path.endsWith('/count_tokens')) return json({ input_tokens: 1 });
  if (!path.endsWith('/messages') && !path.endsWith('/api/chat')) return json({ data: [], models: [] });
  seen.push({
    route: path,
    model: String(body.model),
    auth: String(req.headers.authorization ?? ''),
    apiKey: String(req.headers['x-api-key'] ?? ''),
    prompt: raw.includes('Reply for '),
  });
  if (path.endsWith('/api/chat'))
    return res.end(
      `${JSON.stringify({ model: body.model, message: { role: 'assistant', content: answer }, done: true, done_reason: 'stop' })}\n`
    );
  const message = { id: 'msg_1', type: 'message', role: 'assistant', model: body.model, content: [] as unknown[], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } };
  if (!body.stream)
    return json({ ...message, content: [{ type: 'text', text: answer }], stop_reason: 'end_turn' });
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  for (const event of [
    { type: 'message_start', message },
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: answer } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 } },
    { type: 'message_stop' },
  ])
    res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
  res.end();
});
await new Promise<void>((done) => upstream.listen(0, '127.0.0.1', done));
const base = `http://127.0.0.1:${(upstream.address() as { port: number }).port}`;

process.env.OLLAMA_BASE_URL = base;

const loopbackFetch = globalThis.fetch;
globalThis.fetch = Object.assign(
  async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    if (['127.0.0.1', 'localhost'].includes(new URL(url).hostname)) return loopbackFetch(input, init);
    return new Response('not found', { status: 404 });
  },
  { preconnect: () => {} }
) as typeof fetch;

const cases = [
  { provider: 'glm', model: 'glm-5-turbo', key: 'synthetic-glm' },
  { provider: 'deepseek', model: 'deepseek-v4-flash', key: 'synthetic-deepseek' },
  { provider: 'minimax', model: 'MiniMax-M2.7', key: 'synthetic-minimax' },
  { provider: 'kimi', model: 'kimi-for-coding', key: 'synthetic-kimi' },
  { provider: 'openrouter', model: 'openrouter/auto', key: 'sk-or-synthetic' },
  { provider: 'opencode', model: 'minimax-m3', key: 'synthetic-opencode' },
  { provider: 'ollama', model: 'llama3.2:latest' },
  { provider: 'custom:synthetic', model: 'synthetic' },
];

let app: Awaited<ReturnType<typeof createDaemonApp>> | undefined;
let socket: WebSocket | undefined;
const results: Record<string, unknown> = {};
try {
  app = await createDaemonApp({
    config: {
      ...getConfig({ host: '127.0.0.1', port: 0, dbPath: join(run, 'data/daemon.db') }),
      disableWorktrees: true,
    },
    standalone: true,
    verbose: false,
  });
  assert.notEqual(app.server.port, 8399);
  socket = createLocalSocket(`ws://127.0.0.1:${app.server.port}/ws`);
  await new Promise<void>((done, fail) => {
    socket!.onopen = () => done();
    socket!.onerror = () => fail(new Error('RPC connection failed'));
  });
  const call = <T>(method: string, data: unknown): Promise<T> =>
    new Promise<T>((done, fail) => {
      const id = crypto.randomUUID();
      const timer = setTimeout(() => fail(new Error(`${method} timed out`)), 30_000);
      const onMessage = (event: MessageEvent) => {
        const reply = JSON.parse(String(event.data));
        if (reply.requestId !== id && reply.id !== id) return;
        clearTimeout(timer);
        socket!.removeEventListener('message', onMessage);
        if (reply.error) fail(new Error(String(reply.error.message ?? reply.error)));
        else done(reply.data as T);
      };
      socket!.addEventListener('message', onMessage);
      socket!.send(
        JSON.stringify({ id, type: 'REQ', sessionId: 'global', method, data, timestamp: new Date().toISOString(), version: '1.0.0' })
      );
    });

  await call('customEndpoints.add', {
    endpoint: { id: 'synthetic', name: 'Synthetic', type: 'anthropic-messages', baseUrl: base, models: [{ id: 'synthetic', name: 'Synthetic' }] },
  });
  for (const [sortOrder, { provider, key }] of cases.entries()) {
    if (provider.startsWith('custom:')) continue;
    const created = await call<{ provider?: { id: string }; id?: string }>('providers.create', {
      params: { providerId: provider, displayName: provider, kind: 'built_in', authType: key ? 'api_key' : 'none', isEnabled: true, isDefault: false, sortOrder },
    });
    if (key)
      await call('providers.update', { id: created.provider?.id ?? created.id!, params: {}, credentials: { apiKey: key } });
  }
  const failed: string[] = [];
  for (const { provider, model } of cases) {
    const start = seen.length;
    const { sessionId } = await call<{ sessionId: string }>('session.create', {
      workspacePath: join(run, 'workspace'),
      title: provider,
      config: { provider, model, thinkingLevel: 'off', providerConfig: { baseUrl: base } },
    });
    await call('message.send', { sessionId, content: `Reply for ${provider}` });
    let replied = false;
    let last: unknown;
    for (let tries = 0; tries < 120 && !replied; tries++) {
      await new Promise((done) => setTimeout(done, 500));
      last = await call('message.sdkMessages', { sessionId, limit: 20 });
      replied = JSON.stringify(last).includes(answer);
    }
    const turn = seen.slice(start).filter((request) => request.prompt);
    results[provider] = { replied, request: turn[0] ?? null };
    if (!replied || !turn.length) failed.push(provider);
    if (!replied) writeFileSync(join(run, `evidence/${provider.replace(':', '-')}.json`), JSON.stringify(last, null, 2));
  }
  writeFileSync(join(run, 'evidence/provider-sdk-env.json'), JSON.stringify(results, null, 2));
  assert.deepEqual(failed, []);
  console.log(JSON.stringify({ passed: true, providers: Object.keys(results) }));
} finally {
  writeFileSync(join(run, 'evidence/provider-sdk-env.json'), JSON.stringify(results, null, 2));
  socket?.close();
  await app?.cleanup();
  upstream.close();
  globalThis.fetch = loopbackFetch;
  writeFileSync(join(run, 'evidence/cleanup.json'), JSON.stringify({ daemonStopped: true }));
}
process.exit(0);
