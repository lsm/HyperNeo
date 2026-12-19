import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import { getProviderRegistry } from '../../../packages/daemon/src/lib/providers/registry.ts';

const run = resolve(process.argv.at(-1)!);
const key = 'synthetic-command-code-key';
const base = 'https://api.commandcode.ai/provider/v1';
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
mkdirSync(join(run, 'evidence'), { recursive: true });

const requests: { url: string; keySent: boolean; session: string | null; model?: string }[] = [];
const loopbackFetch = globalThis.fetch;
const chatReply = [
  { choices: [{ index: 0, delta: { role: 'assistant', content: 'hello from chat' } }] },
  { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
]
  .map((chunk) => `data: ${JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', ...chunk })}\n\n`)
  .join('');
globalThis.fetch = Object.assign(
  async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    if (['127.0.0.1', 'localhost'].includes(new URL(url).hostname)) return loopbackFetch(input, init);
    if (!url.startsWith(base)) return new Response('not found', { status: 404 });
    const headers = new Headers(init?.headers);
    requests.push({
      url,
      keySent: headers.get('authorization') === `Bearer ${key}`,
      session: headers.get('CommandCode-Session-Id'),
      ...(init?.body ? { model: JSON.parse(String(init.body)).model } : {}),
    });
    if (url.endsWith('/models'))
      return Response.json({
        data: [
          { id: 'claude-sonnet-5-5', name: 'Claude Sonnet 5.5', context_length: 1_000_000, supported_endpoints: ['/messages'] },
          { id: 'zai-org/GLM-5.4', name: 'GLM-5.4', context_length: 1_000_000, supported_endpoints: ['/chat/completions'] },
        ],
      });
    if (url.endsWith('/chat/completions'))
      return new Response(`${chatReply}data: [DONE]\n\n`, {
        headers: { 'content-type': 'text/event-stream' },
      });
    return Response.json({});
  },
  { preconnect: () => {} }
) as typeof fetch;

let app: Awaited<ReturnType<typeof createDaemonApp>> | undefined;
let socket: WebSocket | undefined;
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
  await app.jobProcessor.stop();
  socket = createLocalSocket(`ws://127.0.0.1:${app.server.port}/ws`);
  await new Promise<void>((done, fail) => {
    socket!.onopen = () => done();
    socket!.onerror = () => fail(new Error('RPC connection failed'));
  });
  const call = <T>(method: string, data: unknown): Promise<T> =>
    new Promise<T>((done, fail) => {
      const id = crypto.randomUUID();
      const timer = setTimeout(() => fail(new Error(`${method} timed out`)), 15_000);
      const onMessage = (event: MessageEvent) => {
        const reply = JSON.parse(String(event.data));
        if (reply.requestId !== id && reply.id !== id) return;
        clearTimeout(timer);
        socket!.removeEventListener('message', onMessage);
        if (reply.error) fail(new Error(JSON.stringify(reply.error)));
        else done(reply.data as T);
      };
      socket!.addEventListener('message', onMessage);
      socket!.send(
        JSON.stringify({ id, type: 'REQ', sessionId: 'global', method, data, timestamp: new Date().toISOString(), version: '1.0.0' })
      );
    });

  await call('providers.create', {
    params: { providerId: 'command-code', displayName: 'Command Code', kind: 'built_in', authType: 'api_key', isEnabled: true, isDefault: false, sortOrder: 0 },
    credentials: { apiKey: key },
  });
  const listed = await call<{ models: { id: string; provider?: string }[] }>('models.list', {
    forceRefresh: true,
  });
  const ids = listed.models.filter((model) => model.provider === 'command-code').map(({ id }) => id);
  assert.deepEqual(ids.sort(), ['claude-sonnet-5-5', 'zai-org/GLM-5.4']);

  const provider = getProviderRegistry().get('command-code')!;
  const session = { sessionId: 'proof-session' };
  await provider.ensureBridgeStarted?.('zai-org/GLM-5.4', session);
  const { envVars } = provider.buildSdkConfig('zai-org/GLM-5.4', session);
  assert(!JSON.stringify(envVars).includes(key));
  const reply = await loopbackFetch(`${envVars.ANTHROPIC_BASE_URL}/v1/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${envVars.ANTHROPIC_AUTH_TOKEN}` },
    body: JSON.stringify({ model: 'zai-org/GLM-5.4', max_tokens: 50, stream: true, messages: [{ role: 'user', content: 'hi' }] }),
  });
  assert.equal(reply.status, 200);
  assert.match(await reply.text(), /hello from chat/);
  const chat = requests.at(-1);
  assert.deepEqual(chat, {
    url: `${base}/chat/completions`,
    keySent: true,
    session: 'proof-session',
    model: 'zai-org/GLM-5.4',
  });
  writeFileSync(join(run, 'evidence/command-code-provider.json'), JSON.stringify({ ids, requests }, null, 2));
  console.log(JSON.stringify({ passed: true, models: ids }));
} finally {
  socket?.close();
  await app?.cleanup();
  globalThis.fetch = loopbackFetch;
  writeFileSync(join(run, 'evidence/cleanup.json'), JSON.stringify({ daemonStopped: true }));
}
