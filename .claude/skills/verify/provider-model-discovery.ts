import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';

const run = resolve(process.argv.at(-1)!);
const key = 'synthetic-list-key';
const proxy = 'https://proxy.test/v1';
const providers = [
  { providerId: 'glm', url: 'https://open.bigmodel.cn/api/paas/v4/models', model: 'glm-99' },
  { providerId: 'minimax', url: 'https://api.minimax.io/v1/models', model: 'MiniMax-M9' },
  { providerId: 'kimi', url: 'https://api.kimi.com/coding/v1/models', model: 'kimi-k9' },
  { providerId: 'deepseek', url: 'https://api.deepseek.com/models', model: 'deepseek-v9' },
  { providerId: 'opencode', url: 'https://opencode.ai/zen/go/v1/models', model: 'glm-99' },
];
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
mkdirSync(join(run, 'evidence'), { recursive: true });

let requests: { url: string; keySent: boolean }[] = [];
let listedModel = '';
const loopbackFetch = globalThis.fetch;
globalThis.fetch = Object.assign(
  async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    if (['127.0.0.1', 'localhost'].includes(new URL(url).hostname)) return loopbackFetch(input, init);
    if (!url.endsWith('/models') && !url.endsWith('/api/tags')) return new Response('not found', { status: 404 });
    const headers = new Headers(init?.headers);
    requests.push({ url, keySent: headers.get('authorization') === `Bearer ${key}` });
    if (url.endsWith('/api/tags')) return Response.json({ models: [{ name: listedModel }] });
    return Response.json({ data: [{ id: listedModel }] });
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
        if (reply.error) fail(new Error(String(reply.error.message ?? reply.error)));
        else done(reply.data as T);
      };
      socket!.addEventListener('message', onMessage);
      socket!.send(
        JSON.stringify({ id, type: 'REQ', sessionId: 'global', method, data, timestamp: new Date().toISOString(), version: '1.0.0' })
      );
    });

  const results: Record<string, unknown> = {};
  for (const [sortOrder, { providerId, url, model }] of providers.entries()) {
    listedModel = model;
    requests = [];
    const created = await call<{ provider?: { id: string }; id?: string }>('providers.create', {
      params: { providerId, displayName: providerId, kind: 'built_in', authType: 'api_key', isEnabled: true, isDefault: false, sortOrder },
    });
    const id = created.provider?.id ?? created.id!;
    const list = (options?: unknown) =>
      call<{ models: { id: string }[] }>('providers.listRemoteModels', { id, options }).then(
        (reply) => reply.models.map((entry) => entry.id),
        (error: Error) => error.message
      );
    const withoutKey = await list();
    assert.deepEqual(requests, []);
    await call('providers.update', { id, params: {}, credentials: { apiKey: key } });
    requests = [];
    const seen = async (options?: unknown) => {
      const models = await list(options);
      const sent = requests;
      requests = [];
      return { models, sent };
    };
    const first = await seen();
    const again = await seen();
    const forced = await seen({ force: true });
    const custom = await seen({ baseUrl: proxy });
    const customAgain = await seen({ baseUrl: proxy });
    assert.deepEqual(first, { models: [model], sent: [{ url, keySent: true }] });
    assert.deepEqual(again, { models: [model], sent: [] });
    assert.deepEqual(forced, first);
    const usesProxy = providerId === 'minimax' || providerId === 'kimi';
    const expected = { models: [model], sent: usesProxy ? [{ url: `${proxy}/models`, keySent: true }] : [] };
    assert.deepEqual(custom, expected);
    assert.deepEqual(customAgain, expected);
    results[providerId] = { withoutKey, first, again, forced, custom, customAgain };
  }
  {
    listedModel = 'gpt-oss:120b-cloud';
    requests = [];
    const created = await call<{ provider?: { id: string }; id?: string }>('providers.create', {
      params: { providerId: 'ollama-cloud', displayName: 'ollama-cloud', kind: 'built_in', authType: 'api_key', isEnabled: true, isDefault: false, sortOrder: providers.length },
    });
    const id = created.provider?.id ?? created.id!;
    const seen = async (options?: unknown) => {
      requests = [];
      const reply = await call<{ models: { id: string }[] }>('providers.listRemoteModels', { id, options });
      return { models: reply.models.map((entry) => entry.id), sent: requests };
    };
    const withoutKey = await seen();
    assert.deepEqual(withoutKey, { models: [], sent: [] });
    await call('providers.update', { id, params: {}, credentials: { apiKey: key } });
    const first = await seen();
    const again = await seen();
    const forced = await seen({ force: true });
    const custom = await seen({ baseUrl: 'https://proxy.test' });
    const sent = [{ url: 'https://ollama.com/api/tags', keySent: true }];
    assert.deepEqual(first.models, [listedModel]);
    assert.deepEqual(again, { models: [listedModel], sent: [] });
    assert.deepEqual(forced, { models: [listedModel], sent });
    assert.deepEqual(custom.sent, [{ url: 'https://proxy.test/api/tags', keySent: true }]);
    results['ollama-cloud'] = { withoutKey, first, again, forced, custom };
  }
  writeFileSync(join(run, 'evidence/provider-model-discovery.json'), JSON.stringify(results, null, 2));
  console.log(JSON.stringify({ passed: true, providers: Object.keys(results) }));
} finally {
  socket?.close();
  await app?.cleanup();
  globalThis.fetch = loopbackFetch;
  writeFileSync(join(run, 'evidence/cleanup.json'), JSON.stringify({ daemonStopped: true }));
}
