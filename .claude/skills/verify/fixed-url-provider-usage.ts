import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';

type Case = {
  providerId: string;
  authorization: (key: string) => string;
  replies: Record<string, unknown>;
  expected: Record<string, unknown>;
};

const cases: Case[] = [
  {
    providerId: 'opencode',
    authorization: (key) => `Bearer ${key}`,
    replies: {
      'https://opencode.ai/inference/go/v1/usage': {
        usage: {
          rolling: { status: 'ok', percent: 30, resetsAt: '2026-11-21T15:00:00.000Z' },
          weekly: { status: 'rate-limited', percent: 100, resetsAt: '2026-11-23T00:00:00.000Z' },
          monthly: { status: 'ok', percent: 50, resetsAt: '2026-12-01T00:00:00.000Z' },
        },
      },
    },
    expected: {
      supported: true,
      provider: 'opencode',
      windows: [
        { label: '5 hours', used: 30, limit: 100, resetAt: '2026-11-21T15:00:00.000Z' },
        { label: '7 days', used: 100, limit: 100, resetAt: '2026-11-23T00:00:00.000Z' },
        { label: 'Monthly', used: 50, limit: 100, resetAt: '2026-12-01T00:00:00.000Z' },
      ],
    },
  },
  {
    providerId: 'deepseek',
    authorization: (key) => `Bearer ${key}`,
    replies: {
      'https://api.deepseek.com/user/balance': {
        is_available: true,
        balance_infos: [{ currency: 'CNY', total_balance: '110.50' }],
      },
    },
    expected: {
      supported: true,
      provider: 'deepseek',
      windows: [],
      balances: [{ label: 'Balance', amount: 110.5, currency: 'CNY' }],
    },
  },
  {
    providerId: 'openrouter',
    authorization: (key) => `Bearer ${key}`,
    replies: {
      'https://openrouter.ai/api/v1/key': {
        data: { limit: 50, limit_remaining: 20, limit_reset: 'monthly', budgets: [] },
      },
      'https://openrouter.ai/api/v1/credits': {
        data: { total_credits: 25, total_usage: 10.5 },
      },
    },
    expected: {
      supported: true,
      provider: 'openrouter',
      windows: [{ label: 'Monthly key limit', used: 30, limit: 50, resetAt: null }],
      balances: [{ label: 'Credits', amount: 14.5, currency: 'USD' }],
    },
  },
  {
    providerId: 'glm',
    authorization: (key) => key,
    replies: {
      'https://open.bigmodel.cn/api/monitor/usage/quota/limit': {
        code: 200,
        success: true,
        data: {
          limits: [
            {
              type: 'TOKENS_LIMIT',
              unit: 3,
              number: 5,
              percentage: 12,
              nextResetTime: 1797706800000,
            },
            { type: 'TOKENS_LIMIT', unit: 6, number: 1, percentage: 40 },
            { type: 'TIME_LIMIT', unit: 5, number: 1, percentage: 99 },
          ],
        },
      },
    },
    expected: {
      supported: true,
      provider: 'glm',
      windows: [
        { label: '5 hours', used: 12, limit: 100, resetAt: '2026-12-19T19:00:00.000Z' },
        { label: '7 days', used: 40, limit: 100, resetAt: null },
      ],
    },
  },
  {
    providerId: 'command-code',
    authorization: (key) => `Bearer ${key}`,
    replies: {
      'https://api.commandcode.ai/v1/billing/credits': {
        credits: { monthlyCredits: 12.5, purchasedCredits: 5, freeCredits: 1 },
        windowLimits: {
          limited: true,
          fiveHour: { used: 4, cap: 20, exceeded: false, resetAt: 1797706800000 },
          weekly: { used: 10, cap: 50, exceeded: false, resetAt: 1798138800000 },
        },
      },
    },
    expected: {
      supported: true,
      provider: 'command-code',
      windows: [
        { label: '5 hours', used: 4, limit: 20, resetAt: '2026-12-19T19:00:00.000Z' },
        { label: '7 days', used: 10, limit: 50, resetAt: '2026-12-24T19:00:00.000Z' },
      ],
      balances: [
        { label: 'Plan credits', amount: 12.5, currency: 'USD' },
        { label: 'Extra credits', amount: 6, currency: 'USD' },
      ],
    },
  },
];

const run = resolve(process.argv.at(-1)!);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
mkdirSync(join(run, 'evidence'), { recursive: true });

const replies = new Map(cases.flatMap((entry) => Object.entries(entry.replies)));
const requests: { url: string; authorization: string | null }[] = [];
let refusal: number | null = null;
const loopbackFetch = globalThis.fetch;
globalThis.fetch = Object.assign(
  async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    if (['127.0.0.1', 'localhost'].includes(new URL(url).hostname)) return loopbackFetch(input, init);
    if (!replies.has(url)) return new Response('not found', { status: 404 });
    requests.push({ url, authorization: new Headers(init?.headers).get('authorization') });
    return refusal ? new Response('refused', { status: refusal }) : Response.json(replies.get(url));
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
  const usage = (providerId: string) =>
    call('operation.invoke', { name: 'settings.provider.usage', input: { providerId } });

  const evidence = [];
  for (const entry of cases) {
    const key = `synthetic-${entry.providerId}-key`;
    await call('providers.create', {
      params: {
        providerId: entry.providerId,
        displayName: `Synthetic ${entry.providerId}`,
        kind: 'built_in',
        authType: 'api_key',
        isEnabled: true,
        isDefault: false,
        sortOrder: 0,
      },
      credentials: { apiKey: key },
    });
    requests.length = 0;
    refusal = null;
    const result = await usage(entry.providerId);
    assert.deepEqual(result, entry.expected);
    assert(!JSON.stringify(result).includes(key));
    assert.deepEqual(requests.map(({ url }) => url).sort(), Object.keys(entry.replies).sort());
    assert(requests.every(({ authorization }) => authorization === entry.authorization(key)));
    if (entry.providerId === 'command-code') {
      const [url] = Object.keys(entry.replies);
      replies.set(url, {
        credits: { monthlyCredits: 3, freeCredits: 1 },
        windowLimits: { limited: true },
      });
      const partial = await usage(entry.providerId);
      assert.deepEqual(partial, {
        supported: true,
        provider: entry.providerId,
        windows: [],
        balances: [{ label: 'Plan credits', amount: 3, currency: 'USD' }],
      });
      replies.set(url, {
        windowLimits: {
          limited: true,
          fiveHour: { used: 0, cap: 0 },
          weekly: { used: 10, cap: 50 },
        },
      });
      const weekly = await usage(entry.providerId);
      assert.deepEqual(weekly, {
        supported: true,
        provider: entry.providerId,
        windows: [{ label: '7 days', used: 10, limit: 50, resetAt: null }],
        balances: [],
      });
      evidence.push({ partial, weekly });
    }
    refusal = 403;
    const refused = await usage(entry.providerId);
    assert.deepEqual(refused, {
      supported: false,
      provider: entry.providerId,
      reason: 'not_supported',
    });
    refusal = 401;
    const rejected = await usage(entry.providerId).then(
      () => null,
      (error: Error) => error.message
    );
    assert.match(rejected ?? '', /status 401/);
    assert(!rejected!.includes(key));
    evidence.push({ result, urls: Object.keys(entry.replies), refused, rejected });
  }
  writeFileSync(
    join(run, 'evidence/fixed-url-provider-usage.json'),
    JSON.stringify(evidence, null, 2)
  );
  console.log(JSON.stringify({ passed: true, providers: cases.map((entry) => entry.providerId) }));
} finally {
  socket?.close();
  await app?.cleanup();
  globalThis.fetch = loopbackFetch;
  writeFileSync(join(run, 'evidence/cleanup.json'), JSON.stringify({ daemonStopped: true }));
}
