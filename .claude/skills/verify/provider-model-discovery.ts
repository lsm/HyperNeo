import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import { getProviderRegistry } from '../../../packages/daemon/src/lib/providers/registry.ts';

import { ProviderCredentialManager } from '../../../packages/daemon/src/lib/credentials/provider-credential-manager.ts';
import { getProviderFailure, recordClassifiedProviderFailure } from '../../../packages/daemon/src/lib/providers/provider-failure-store.ts';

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

type Mode = 'accepted' | 'refused401' | 'refused403' | 'error500' | 'timeout';
const statusForMode: Record<Mode, number> = {
  accepted: 200,
  refused401: 401,
  refused403: 403,
  error500: 500,
  timeout: 0,
};
let mode: Mode = 'accepted';
const stalled = Promise.withResolvers<void>();
let stalledCount = 0;
const typedKey = 'synthetic-typed-key';
const observed: string[] = [];
let successBody: unknown;
let duringAcceptance: (() => Promise<unknown>) | undefined;
let tenantChallenges = 0;
let challengeSignal: AbortSignal | undefined;
let independentTimeouts = 0;
let requests: { url: string; keySent: boolean }[] = [];
let listedModel = '';
const loopbackFetch = globalThis.fetch;
globalThis.fetch = Object.assign(
  async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    if (['127.0.0.1', 'localhost'].includes(new URL(url).hostname)) return loopbackFetch(input, init);
    const headers = new Headers(init?.headers);
    if (headers.get('authorization') === 'Bearer stalled') {
      const signal = init?.signal;
      assert(signal);
      if (++stalledCount === 2) stalled.resolve();
      return new Promise<Response>((_, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
    }
    if (url === 'https://custom-proof.example/v1/models') {
      if (headers.get('x-tenant') !== 'proof') return new Response(null, { status: 403 });
      if (!headers.has('x-api-key')) {
        assert(init?.signal);
        challengeSignal = init.signal;
        tenantChallenges++;
        return new Response(null, { status: 401 });
      }
      assert(init?.signal);
      if (init.signal !== challengeSignal) independentTimeouts++;
    }
    if (headers.get('x-api-key') === typedKey || headers.get('authorization') === `Bearer ${typedKey}`) {
      observed.push(url);
      if (mode === 'timeout') throw new DOMException('probe timeout', 'TimeoutError');
      if (mode === 'accepted') await duringAcceptance?.();
      return Response.json(successBody, { status: statusForMode[mode] });
    }
    if (headers.get('authorization') === 'Bearer replacement') {
      requests.push({ url, keySent: true });
      return new Response(null, { status: 403 });
    }
    if (!url.endsWith('/models')) return new Response('not found', { status: 404 });
    requests.push({ url, keySent: headers.get('authorization') === `Bearer ${key}` });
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
      const timer = setTimeout(() => fail(new Error(`${method} timed out`)), 10_000);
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
  await checkTypedKeys(call);
  await checkSaves(call, ProviderCredentialManager.create(app.db.getDatabase(), {}));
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
    const verdict = await getProviderRegistry().checkKey({ providerId, apiKey: 'replacement' });
    assert.equal(verdict, 'refused');
    assert.equal(requests.length, 1);
    requests = [];
    assert.deepEqual(await seen(), again);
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
    results[providerId] = { withoutKey, first, again, verdict, forced, custom, customAgain };
  }
  writeFileSync(join(run, 'evidence/provider-model-discovery.json'), JSON.stringify(results, null, 2));
  console.log(JSON.stringify({ passed: true, providers: Object.keys(results) }));
} finally {
  socket?.close();
  await app?.cleanup();
  globalThis.fetch = loopbackFetch;
  writeFileSync(join(run, 'evidence/cleanup.json'), JSON.stringify({ daemonStopped: true }));
}

async function checkTypedKeys(call: (method: string, data: unknown) => Promise<unknown>) {
  const models = { data: [{ id: 'example' }] };
  const providerCases = [
    ['anthropic', 'https://api.anthropic.com/v1/models', models],
    ['openrouter', 'https://openrouter.ai/api/v1/key', { data: { limit: null } }],
    ['kimi', 'https://api.kimi.com/coding/v1/usages', { usage: {} }],
    ['glm', 'https://open.bigmodel.cn/api/paas/v4/models', models],
    ['command-code', 'https://api.commandcode.ai/v1/billing/credits', { credits: {} }],
    ['deepseek', 'https://api.deepseek.com/user/balance', { is_available: false }],
    ['minimax', 'https://api.minimax.io/v1/models', models],
    ['opencode', 'https://opencode.ai/inference/go/v1/usage', { usage: { rolling: {} } }],
    ['ollama-cloud', 'https://ollama.com/api/me', { name: 'example' }],
    ['custom:proof-key-check', 'https://custom-proof.example/v1/models', models],
  ] as const;
  await call('customEndpoints.add', {
    endpoint: {
      id: 'proof-key-check',
      name: 'Proof Key Check',
      type: 'anthropic-messages',
      baseUrl: 'https://custom-proof.example/v1',
      headers: { 'X-Tenant': 'proof' },
      models: [{ id: 'proof-model', name: 'Proof Model' }],
    },
  });

  const registry = getProviderRegistry();
  const listBefore = await call('providers.list', {});
  const auth = () => Promise.all(providerCases.map(([id]) => registry.get(id)?.getAuthStatus?.()));
  const authBefore = await auth();
  const results: Record<string, Record<Mode, string>> = {};
  const modes: Mode[] = ['accepted', 'refused401', 'refused403', 'error500', 'timeout'];
  const expected = {
    accepted: 'accepted',
    refused401: 'refused',
    refused403: 'refused',
    error500: 'unknown',
    timeout: 'unknown',
  } as const;
  for (const [providerId, url, body] of providerCases) {
    successBody = body;
    const outcomes = {} as Record<Mode, string>;
    for (const checkMode of [...modes, 'accepted' as const]) {
      mode = checkMode;
      const before = observed.length;
      outcomes[mode] = await registry.checkKey({ providerId, apiKey: typedKey });
      assert.deepEqual(observed.slice(before), [url]);
      assert.equal(outcomes[mode], expected[mode]);
    }
    results[providerId] = outcomes;
  }
  assert.equal(tenantChallenges, modes.length + 1);
  assert.equal(independentTimeouts, tenantChallenges, 'key request reused the challenge timeout');
  const listAfter = await call('providers.list', {});
  const authAfter = await auth();
  assert.deepEqual(listAfter, listBefore, 'key checks changed provider records');
  assert.deepEqual(authAfter, authBefore, 'key checks changed auth status');
  const custom = registry.get('custom:proof-key-check') as
    | { getConfig?: () => { apiKey?: string } }
    | undefined;
  assert.equal(custom?.getConfig?.().apiKey, undefined, 'custom endpoint kept the typed key');

  writeFileSync(
    join(run, 'evidence/provider-key-check.json'),
    JSON.stringify({ results, observed }, null, 2)
  );
  console.log(JSON.stringify({ passed: true, providers: Object.keys(results), requests: observed.length }));
}

async function checkSaves(
  call: (method: string, data: unknown) => Promise<unknown>,
  manager: ProviderCredentialManager
) {
  const providerId = 'openrouter';
  const params = { providerId, displayName: 'OpenRouter', kind: 'built_in', authType: 'api_key' };
  const list = () => call('providers.list', {});
  const stored = () => manager.getCredentials(providerId);
  const results = [];
  successBody = { data: { limit: null } };
  let id: string | undefined;
  for (const method of ['providers.create', 'providers.update']) {
    if (id) {
      recordClassifiedProviderFailure(providerId, { errorKind: 'credential', message: 'fixture refusal' });
    }
    const before = await list();
    const failure = getProviderFailure(providerId);
    const original = await stored();
    assert.equal(original?.type, id ? 'api_key' : undefined);
    for (const scenario of ['refused401', 'refused403', 'timeout', 'error500', 'accepted'] as const) {
      mode = scenario;
      const count = observed.length;
      if (id && scenario === 'accepted') duringAcceptance = () => call('providers.test', { id });
      const reply = await call(method, {
        id, params: id ? { displayName: 'Replacement' } : params,
        checkKey: true, credentials: { apiKey: typedKey },
      }) as { success: boolean; keyCheck: string; provider?: { id: string } };
      duringAcceptance = undefined;
      assert.deepEqual(observed.slice(count), ['https://openrouter.ai/api/v1/key']);
      assert(!JSON.stringify(reply).includes(typedKey));
      if (scenario === 'accepted') {
        assert.equal(reply.keyCheck, 'accepted');
        assert(reply.success && reply.provider);
        id = reply.provider.id;
        assert.deepEqual(await stored(), { type: 'api_key', apiKey: typedKey });
        assert.equal(getProviderFailure(providerId), undefined);
      } else {
        assert.deepEqual(reply, { success: false, keyCheck: scenario.startsWith('refused') ? 'refused' : 'unknown' });
        assert.deepEqual(await list(), before);
        assert.deepEqual(await stored(), original);
        assert.deepEqual(getProviderFailure(providerId), failure);
      }
      results.push({ method, scenario, keyCheck: reply.keyCheck });
    }
    if (method === 'providers.create') {
      const count = observed.length;
      const saved = await call('providers.update', { id, params: {}, credentials: { apiKey: key } });
      assert.equal(observed.length, count);
      assert.equal('keyCheck' in (saved as object), false);
      assert.deepEqual(await stored(), { type: 'api_key', apiKey: key });
    }
  }
  const start = Date.now();
  const candidate = { checkKey: true, credentials: { apiKey: 'stalled' } };
  const probes = Promise.all([
    call('providers.create', { ...candidate, params: { ...params, providerId: 'glm' } }),
    call('providers.update', { ...candidate, id, params: {} }),
  ]);
  await Promise.race([stalled.promise, probes]);
  assert.equal(stalledCount, 2);
  const ordinary = call('providers.update', { id, params: { displayName: 'Ordinary' } });
  const first = await Promise.race([ordinary, probes]) as { success?: boolean };
  assert.equal(first.success, true);
  const ordinaryMs = Date.now() - start;
  const unknown = { success: false, keyCheck: 'unknown' };
  assert.deepEqual(await probes, [unknown, unknown]);
  const elapsedMs = Date.now() - start;
  assert(elapsedMs < 10_000);
  assert.deepEqual(await stored(), { type: 'api_key', apiKey: typedKey });
  writeFileSync(join(run, 'evidence/provider-key-timing.json'), JSON.stringify({ ordinaryMs, elapsedMs }));
  writeFileSync(join(run, 'evidence/provider-key-save.json'), JSON.stringify(results, null, 2));
}
