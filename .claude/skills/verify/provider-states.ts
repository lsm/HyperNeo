import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { extname, join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { createHttpWsServer } from '../../../packages/daemon/src/lib/runtime-server/index.ts';
import { createWebSocketHandlers } from '../../../packages/daemon/src/routes/setup-websocket.ts';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import { setModelsCache } from '../../../packages/daemon/src/lib/model-service.ts';
import { AnthropicProvider } from '../../../packages/daemon/src/lib/providers/anthropic-provider.ts';
import { OllamaProvider } from '../../../packages/daemon/src/lib/providers/ollama-provider.ts';
import { OpenRouterProvider } from '../../../packages/daemon/src/lib/providers/openrouter-provider.ts';
import { getProviderRegistry } from '../../../packages/daemon/src/lib/providers/registry.ts';
import { recordClassifiedProviderFailure } from '../../../packages/daemon/src/lib/providers/provider-failure-store.ts';
import type { Provider } from '../../../packages/shared/src/provider/index.ts';

const run = resolve(process.argv.at(-1)!);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
assert(!existsSync(join(run, 'data')));
mkdirSync(join(run, 'evidence'), { recursive: true });

type Fixture = {
  providerId: string;
  displayName: string;
  authType: 'api_key' | 'oauth' | 'none';
  isEnabled?: boolean;
  healthStatus?: 'unknown' | 'healthy' | 'unhealthy';
  available: boolean;
  auth?: Record<string, unknown>;
  failure?: { errorKind: 'credential' | 'transient'; message: string };
  state: string;
  status: string;
};

const fixtures: Fixture[] = [
  {
    providerId: 'ready-key',
    displayName: 'Ready Key',
    authType: 'api_key',
    available: true,
    auth: { isAuthenticated: true, method: 'api_key' },
    state: 'ready',
    status: 'Connected with an API key',
  },
  {
    providerId: 'ready-refresh',
    displayName: 'Ready Refresh',
    authType: 'oauth',
    available: true,
    auth: { isAuthenticated: true, method: 'oauth', needsRefresh: true },
    state: 'ready',
    status: 'Sign-in needs a refresh',
  },
  {
    providerId: 'inherited',
    displayName: 'Inherited Sign-in',
    authType: 'oauth',
    available: true,
    state: 'ready',
    status: 'Using your Claude Code sign-in',
  },
  {
    providerId: 'inherited-env',
    displayName: 'Inherited Environment',
    authType: 'api_key',
    available: true,
    auth: { isAuthenticated: true, method: 'api_key', credentialSource: 'inherited' },
    state: 'ready',
    status: 'Using a key from the environment',
  },
  {
    providerId: 'needs-key',
    displayName: 'Needs Key',
    authType: 'api_key',
    available: false,
    auth: { isAuthenticated: false, method: 'api_key', error: 'Set NEEDS_KEY_API_KEY' },
    state: 'needs_sign_in',
    status: 'Needs an API key',
  },
  {
    providerId: 'needs-signin',
    displayName: 'Needs Signin',
    authType: 'oauth',
    available: false,
    auth: { isAuthenticated: false, method: 'oauth', error: 'Not logged in' },
    state: 'needs_sign_in',
    status: 'Not signed in',
  },
  {
    providerId: 'refused-key',
    displayName: 'Refused Key',
    authType: 'api_key',
    available: false,
    auth: { isAuthenticated: true, method: 'api_key' },
    failure: { errorKind: 'credential', message: 'Refused Key API key rejected (HTTP 401)' },
    state: 'refused',
    status: 'Refused Key API key rejected (HTTP 401)',
  },
  {
    providerId: 'refused-signin',
    displayName: 'Refused Signin',
    authType: 'oauth',
    available: false,
    auth: { isAuthenticated: true, method: 'oauth' },
    failure: { errorKind: 'credential', message: 'Refused Signin sign-in expired' },
    state: 'needs_sign_in',
    status: 'Refused Signin sign-in expired',
  },
  {
    providerId: 'transient-outage',
    displayName: 'Transient Outage',
    authType: 'api_key',
    available: true,
    auth: { isAuthenticated: true, method: 'api_key' },
    failure: { errorKind: 'transient', message: 'Transient Outage did not answer' },
    state: 'unreachable',
    status: 'Transient Outage did not answer',
  },
  {
    providerId: 'openrouter',
    displayName: 'OpenRouter',
    authType: 'api_key',
    available: true,
    state: 'refused',
    status: 'OPENROUTER_API_KEY was rejected by OpenRouter. Check the key value and account credits.',
  },
  {
    providerId: 'login-required',
    displayName: 'Login Required',
    authType: 'oauth',
    healthStatus: 'unhealthy',
    available: false,
    auth: { isAuthenticated: false, method: 'oauth' },
    state: 'needs_sign_in',
    status: 'Not signed in',
  },
  {
    providerId: 'failed-check',
    displayName: 'Failed Check',
    authType: 'api_key',
    healthStatus: 'unhealthy',
    available: true,
    auth: { isAuthenticated: true, method: 'api_key' },
    state: 'unreachable',
    status: 'Last connection check failed',
  },
  {
    providerId: 'ollama-cloud',
    displayName: 'Ollama Cloud',
    failure: { errorKind: 'transient', message: 'Provider returned no models' },
    authType: 'api_key',
    available: true,
    state: 'refused',
    status: 'Ollama API key was rejected. Check OLLAMA_CLOUD_API_KEY.',
  },
  {
    providerId: 'ollama',
    displayName: 'Ollama (Local)',
    authType: 'api_key',
    available: false,
    state: 'unreachable',
    status: 'Last connection check failed',
  },
  {
    providerId: 'local-stopped',
    displayName: 'Stopped Local',
    authType: 'none',
    available: false,
    auth: { isAuthenticated: true, method: 'api_key' },
    state: 'unreachable',
    status: 'Not reachable',
  },
  {
    providerId: 'switched-off',
    displayName: 'Switched Off',
    authType: 'api_key',
    isEnabled: false,
    available: false,
    state: 'off',
    status: 'Off',
  },
];

setModelsCache(new Map([['global', [{ id: 'proof-model', provider: 'ready-key', available: true }]]]));
const app = await createDaemonApp({
  config: {
    ...getConfig({
      host: '127.0.0.1',
      port: 0,
      dbPath: join(run, 'data/daemon.db'),
      workspaceRoot: join(run, 'workspace'),
    }),
    disableWorktrees: true,
    disableGoalProcessing: true,
  },
  verbose: false,
});
let server: Awaited<ReturnType<typeof createHttpWsServer>> | undefined;
let ws: WebSocket | undefined;
try {
  await app.jobProcessor.stop();
  const raw = app.db.getDatabase();
  const insert = raw.prepare(
    `INSERT INTO providers (id, provider_id, display_name, kind, auth_type, is_enabled, is_default, sort_order, health_status, created_at, updated_at)
     VALUES (?, ?, ?, 'built_in', ?, ?, 0, ?, ?, ?, ?)`
  );
  for (const [index, fixture] of fixtures.entries()) {
    insert.run(
      `proof-${fixture.providerId}`,
      fixture.providerId,
      fixture.displayName,
      fixture.authType,
      fixture.isEnabled === false ? 0 : 1,
      index,
      fixture.healthStatus ?? 'unknown',
      1000 + index,
      1000 + index
    );
  }
  raw.run("UPDATE providers SET needs_login_at = 123 WHERE provider_id = 'login-required'");
  const registry = getProviderRegistry();
  const router = new OpenRouterProvider({}, async () => new Response(null, { status: 403 }));
  router.setCredentials({ type: 'api_key', apiKey: 'sk-or-proof-secret' });
  assert.deepEqual(await router.getModels(), []);
  registry.unregister(router.id);
  registry.register(router);
  for (const kind of ['cloud', 'local'] as const) {
    const provider = new OllamaProvider({
      kind,
      env: {},
      fetchImpl: async () => {
        if (kind === 'local') throw new Error('Connection refused');
        return new Response(null, { status: 401 });
      },
    });
    provider.setCredentials({ type: 'api_key', apiKey: 'proof-secret' });
    if (kind === 'cloud') assert.deepEqual(await provider.getModels(), []);
    registry.unregister(provider.id);
    registry.register(provider);
  }
  const inherited = new AnthropicProvider({ CLAUDE_CODE_OAUTH_TOKEN: 'proof-secret' });
  let accountQueries = 0;
  Object.defineProperty(inherited, 'readControlQuery', {
    value: async () => {
      accountQueries++;
      throw new Error('Synthetic account lookup failed');
    },
  });
  for (const fixture of fixtures) {
    if (['switched-off', router.id, 'ollama', 'ollama-cloud'].includes(fixture.providerId)) continue;
    registry.register({
      id: fixture.providerId,
      displayName: fixture.displayName,
      isAvailable: async () => fixture.available,
      getModels: async () => {
        if (fixture.failure) throw new Error(fixture.failure.message);
        return [{ id: 'proof-model', provider: fixture.providerId, available: true }];
      },
      ...(fixture.auth ? { getAuthStatus: async () => fixture.auth } : {}),
      ...(fixture.providerId === 'inherited'
        ? { getAuthStatus: inherited.getAuthStatus.bind(inherited) }
        : {}),
      ...(fixture.providerId === 'ready-key'
        ? { getCredentials: async () => ({ type: 'api_key', apiKey: 'sk-proof-secret' }) }
        : {}),
    } as unknown as Provider);
  }
  for (const fixture of fixtures) {
    if (fixture.failure) recordClassifiedProviderFailure(fixture.providerId, fixture.failure);
  }

  const port = app.server.port;
  assert.notEqual(port, 8399);
  app.server.stop(true);
  const dist = resolve(process.argv[2]);
  assert(existsSync(join(dist, 'index.html')), 'build packages/web before this proof');
  const types: Record<string, string> = {
    '.js': 'text/javascript',
    '.css': 'text/css',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.woff2': 'font/woff2',
  };
  server = await createHttpWsServer({
    hostname: '127.0.0.1',
    port,
    websocket: createWebSocketHandlers(app.transport, app.sessionManager),
    fetch: async (request, upgrade, client) => {
      const refused = await app.guardRequest(request);
      if (refused) return refused;
      const path = new URL(request.url).pathname;
      if (path === '/pair' && request.method === 'POST') return app.handlePair(request);
      if (path === '/ws') {
        const device = await app.authenticateUpgrade(request, client?.remoteAddress ?? null);
        if (!device) return new Response('Device pairing required', { status: 401 });
        return (
          upgrade(request, { connectionSessionId: 'global', device }) ??
          new Response('Upgrade refused', { status: 500 })
        );
      }
      const file = resolve(dist, `.${path}`);
      if (!file.startsWith(`${dist}/`)) return new Response('Not found', { status: 404 });
      const asset = existsSync(file) && extname(file) ? file : join(dist, 'index.html');
      return new Response(readFileSync(asset), {
        headers: { 'content-type': types[extname(asset)] ?? 'text/html' },
      });
    },
  });

  ws = createLocalSocket(`ws://127.0.0.1:${port}/ws`);
  const call = <T>(method: string, data: unknown): Promise<T> =>
    new Promise<T>((done, fail) => {
      const id = crypto.randomUUID();
      const timer = setTimeout(() => fail(new Error(`${method} timed out`)), 10_000);
      const onMessage = (event: MessageEvent) => {
        const reply = JSON.parse(String(event.data));
        if (reply.requestId !== id && reply.id !== id) return;
        clearTimeout(timer);
        ws!.removeEventListener('message', onMessage);
        if (reply.error) fail(new Error(JSON.stringify(reply.error)));
        else done(reply.data as T);
      };
      ws!.addEventListener('message', onMessage);
      ws!.send(
        JSON.stringify({
          id,
          type: 'REQ',
          sessionId: 'global',
          method,
          data,
          timestamp: new Date().toISOString(),
          version: '1.0.0',
        })
      );
    });
  await new Promise<void>((done, fail) => {
    ws!.onopen = () => done();
    ws!.onerror = () => fail(new Error('Isolated RPC unavailable'));
  });

  const observed: Array<{ options: object; states: Record<string, string> }> = [];
  for (const options of [{}, { forSettings: true }, { forNewSession: true }]) {
    const reply = await call<{ providers: Array<{ providerId: string; state: string }> }>(
      'providers.list',
      options
    );
    assert(!JSON.stringify(reply).includes('proof-secret'), 'providers.list leaked a key');
    assert(!JSON.stringify(reply).includes('authStatus'), 'providers.list leaked auth status');
    const states = Object.fromEntries(reply.providers.map((row) => [row.providerId, row.state]));
    assert.deepEqual(
      fixtures.map((f) => [f.providerId, states[f.providerId]]),
      fixtures.map((f) => [f.providerId, f.state])
    );
    observed.push({ options, states });
  }
  assert.equal(accountQueries, 0, 'listing providers must not start account queries');
  const authReply = await call('auth.providers', {});
  assert.equal(accountQueries, 1, 'full auth details still request the inherited account');
  assert(!JSON.stringify(authReply).includes('proof-secret'), 'auth.providers leaked a key');

  const pairing = await call<{ ok: boolean; code: string }>('operation.invoke', {
    name: 'device.pair.create',
    input: { kind: 'human', name: 'Synthetic provider states browser' },
  });
  assert.equal(pairing.ok, true);
  const web = spawn(
    'node',
    [
      '.claude/skills/verify/provider-states-web.mjs',
      String(port),
      pairing.code,
      run,
      JSON.stringify(fixtures.map(({ displayName, status }) => ({ displayName, status }))),
    ],
    { env: process.env, stdio: 'inherit' }
  );
  const exitCode = await new Promise<number | null>((done, fail) => {
    web.once('error', fail);
    web.once('close', done);
  });
  assert.equal(exitCode, 0, 'isolated browser proof failed');
  writeFileSync(
    join(run, 'evidence/provider-states.json'),
    JSON.stringify({ passed: true, lists: observed, resourcesClosed: true }, null, 2)
  );
} finally {
  ws?.close();
  server?.stop(true);
  await app.cleanup();
}
console.log('PASS: providers.list returns all five provider states and full settings shows today’s wording');
