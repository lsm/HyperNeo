process.env.HYPERNEO_SPACE ??= 'on';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { ExternalEventExtensionConfigStore } from '../../../packages/daemon/src/lib/external-events/extension-config-store.ts';
import { GitHubEventExtension } from '../../../packages/daemon/src/lib/external-events/github/github-event-extension.ts';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import { SessionEventSubscriptionRepository } from '../../../packages/daemon/src/storage/repositories/session-event-subscription-repository.ts';

const run = resolve(process.argv[2]);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
assert(!existsSync(join(run, 'data')));
assert.equal(process.env.PATH?.split(':')[0], join(run, 'bin'));
assert.equal(process.env.GH_TOKEN, undefined);
assert.equal(process.env.GITHUB_TOKEN, undefined);
process.env.HYPERNEO_PUBLIC_URL = 'https://hooks.example.invalid';
mkdirSync(join(run, 'bin'));
mkdirSync(join(run, 'evidence'));
writeFileSync(
  join(run, 'bin/security'),
  `#!${process.execPath}
const fs=require('node:fs'),args=process.argv.slice(2),store=${JSON.stringify(join(run, 'keychain.json'))};
const at=(flag)=>args[args.indexOf(flag)+1];
const items=fs.existsSync(store)?JSON.parse(fs.readFileSync(store,'utf8')):{};
const key=at('-s')+'/'+at('-a');
if(args[0]==='add-generic-password'){items[key]=at('-p');fs.writeFileSync(store,JSON.stringify(items));process.exit(0);}
if(args[0]==='find-generic-password'&&items[key]){process.stdout.write(items[key]+'\\n');process.exit(0);}
process.stderr.write('The specified item could not be found in the keychain.\\n');process.exit(44);
`,
  { mode: 0o700 }
);

const requests: unknown[] = [];
let userReply = (): Promise<Response> => Promise.resolve(Response.json({ login: 'synthetic-human' }));
const limits = { 'X-RateLimit-Remaining': '4900', 'X-RateLimit-Limit': '5000' };
const sha = (c: string) => c.repeat(40);
const pull = (number: number, state: string, head: string) => ({
  number,
  state,
  updated_at: new Date().toISOString(),
  head: { sha: sha(head), repo: { full_name: 'synthetic/cleanup' } },
});
const network = globalThis.fetch;
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(String(input instanceof Request ? input.url : input));
  assert.equal(url.hostname, 'api.github.com', 'real HTTP refused');
  const path = url.pathname;
  if (path === '/user') return userReply();
  const method = init?.method ?? 'GET';
  if (path.includes('/hooks')) {
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    if (body?.config?.secret) body.config.secret = 'S';
    requests.push({ method, path, body });
    return Response.json({ id: 41, active: true, events: body?.events, config: body?.config });
  }
  const rows = path.endsWith('/repos/synthetic/cleanup/pulls')
    ? [pull(7, 'closed', 'a'), pull(8, 'open', 'c')]
    : path.endsWith('/check-runs')
      ? { check_runs: [] }
      : /\/pulls\/\d+$/.test(path)
        ? { state: 'open', mergeable: true }
        : [];
  return Response.json(rows, { headers: limits });
}) as typeof fetch;

let app: Awaited<ReturnType<typeof createDaemonApp>> | undefined, ws: WebSocket | undefined;
const seen: Record<string, unknown> = { requests };
try {
  app = await createDaemonApp({
    config: getConfig({ port: 0, host: '127.0.0.1', dbPath: join(run, 'data/daemon.db') }),
    verbose: false,
  });
  await app.jobProcessor.stop();
  assert.notEqual(app.server.port, 8399);
  const db = app.db.getDatabase();
  const github = app.extensionManager.getExtension('github') as GitHubEventExtension;
  const config = new ExternalEventExtensionConfigStore(db);
  await config.setGlobalConfig('github', {
    source: 'github',
    globallyEnabled: true,
    capabilities: { polling: true, rpcConfig: true, webhooks: true },
  });
  ws = createLocalSocket('ws://127.0.0.1:' + app.server.port + '/ws');
  await new Promise<void>((done, fail) => {
    ws!.onopen = () => done();
    ws!.onerror = () => fail(new Error('RPC unavailable'));
  });
  const waiting = new Map<string, (message: { error?: unknown; data?: unknown }) => void>();
  ws.onmessage = (event) => {
    const message = JSON.parse(String(event.data));
    waiting.get(message.requestId ?? message.id)?.(message);
  };
  const rpc = (method: string, data: unknown = {}) =>
    new Promise<any>((done) => {
      const id = crypto.randomUUID();
      waiting.set(id, (m) => done(m.error ? { error: m.error } : m.data));
      ws!.send(
        JSON.stringify({
          id,
          type: 'REQ',
          method,
          data,
          sessionId: 'global',
          timestamp: new Date().toISOString(),
          version: '1.0.0',
        })
      );
    });
  const capability = async () => (await config.getGlobalConfig('github')).capabilities.polling;
  const token = (c: string) => ({ token: 'ghp_' + c.repeat(36) });
  const target = { spaceId: 'sessions', owner: 'synthetic', repo: 'cleanup' };

  seen.setToken = await rpc('space.github.setToken', token('x'));
  seen.status = await rpc('space.github.getTokenStatus');

  await app.db.createSession({
    id: 'owner',
    title: 'Synthetic owner',
    workspacePath: join(run, 'home'),
    createdAt: new Date().toISOString(),
    lastActiveAt: new Date().toISOString(),
    status: 'active',
    config: {},
    metadata: {
      messageCount: 0,
      totalTokens: 0,
      inputTokens: 0,
      outputTokens: 0,
      totalCost: 0,
      toolCallCount: 0,
    },
  });
  new SessionEventSubscriptionRepository(db).upsert({
    sessionId: 'owner',
    topic: 'github/synthetic/cleanup/pull_request/8.*',
  });
  github.repo.upsertWatchedRepo({ ...target, pollingEnabled: true });
  const row = github.repo.getWatchedRepo('sessions', 'synthetic', 'cleanup')!;
  const stale = { 99: 'old', 7: 'old' };
  github.repo.updatePollCursorJson(row.id, {
    lastSeenAt: Date.now() - 3600_000,
    recentPullRequestNumbers: [7, 8],
    recentPullRequestHeadShas: { 7: sha('a'), 8: sha('b') },
    checkRunEtags: {
      ['synthetic/cleanup@' + sha('a') + ':synthetic/cleanup:page:1']: 'old',
      'synthetic/cleanup@gone:synthetic/cleanup:page:1': 'old',
    },
    checkRunHeadLastSeenAt: { 'synthetic/cleanup@gone': 1 },
    checkRunHeadPendingLastSeenAt: { 'synthetic/cleanup@gone': 1 },
    reviewEtags: { ...stale },
    reactionEtags: { ...stale },
    mergeConflictEtags: { ...stale },
  });
  seen.poll = await rpc('space.github.pollOnce', { spaceId: 'sessions' });
  const cursor = github.repo.getWatchedRepoById(row.id)!.pollCursor!;
  seen.cursor = Object.fromEntries(
    (
      [
        'recentPullRequestNumbers',
        'recentPullRequestHeadShas',
        'checkRunEtags',
        'checkRunHeadLastSeenAt',
        'checkRunHeadPendingLastSeenAt',
        'reviewEtags',
        'reactionEtags',
        'mergeConflictEtags',
        'lastPollError',
        'lastPartialPollError',
      ] as const
    ).map((key) => [key, cursor[key]])
  );
  const health = await rpc('space.github.health', { spaceId: 'sessions' });
  seen.health = {
    error: health.error,
    polling: { ...health.polling, lastPollAt: typeof health.polling?.lastPollAt },
    reactions: { ...health.reactions, lastActivityAt: typeof health.reactions?.lastActivityAt },
  };

  const hook = { spaceId: 'space-1', owner: 'synthetic', repo: 'hooks' };
  seen.created = (await rpc('space.github.autoConfigureWebhook', hook)).error ?? 'ok';
  seen.updated = (await rpc('space.github.autoConfigureWebhook', hook)).error ?? 'ok';

  seen.capabilityBefore = await capability();
  seen.unwatchCleanup = await rpc('space.github.unwatchRepo', target);
  seen.capabilityWithoutPollingRepos = await capability();

  let release!: () => void;
  userReply = () =>
    new Promise((done) => {
      release = () => done(Response.json({ login: 'old-human' }));
    });
  await rpc('space.github.setToken', token('y'));
  const slow = rpc('space.github.getTokenStatus');
  while (!release) await new Promise((done) => setImmediate(done));
  await rpc('space.github.setToken', token('z'));
  release();
  seen.rotatedMidValidation = await slow;

  userReply = async () => new Response('secondary rate limit', { status: 403 });
  seen.limitedStatus = await rpc('space.github.getTokenStatus');
  seen.backoffSeconds = Math.round((github.rateLimitedUntil - Date.now()) / 1000);

  writeFileSync(join(run, 'evidence/outcomes.json'), JSON.stringify(
      seen,
      (_key, value) => (typeof value === 'number' && value > 1_000_000_000_000 ? 'time' : value),
      2
    ));
  console.log(JSON.stringify(seen));
} finally {
  ws?.close();
  await app?.cleanup();
  globalThis.fetch = network;
}
