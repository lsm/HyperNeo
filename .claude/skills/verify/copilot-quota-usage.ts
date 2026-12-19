import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import { startCopilotClient } from '../../../packages/daemon/src/lib/providers/anthropic-copilot/copilot-client.ts';
import { getProviderRegistry } from '../../../packages/daemon/src/lib/providers/registry.ts';

const run = resolve(process.argv.at(-1)!);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
for (const name of ['COPILOT_GITHUB_TOKEN', 'GH_TOKEN', 'GITHUB_TOKEN'])
  assert.equal(process.env[name], undefined);
mkdirSync(join(run, 'evidence'), { recursive: true });

const runtime = await startCopilotClient({ ...process.env, COPILOT_HOME: join(run, 'copilot') });
const signedOut = await runtime.rpc.account
  .getQuota({})
  .then(
    (result) => JSON.stringify(result),
    (error: Error) => error.message
  )
  .finally(() => runtime.stop());
assert.doesNotMatch(signedOut, /unhandled method|method not found|-32601/i);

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
  const { ensureBuiltInProviderRegistered } = await import(
    '../../../packages/daemon/src/lib/providers/factory.ts'
  );
  await ensureBuiltInProviderRegistered('anthropic-copilot');
  const provider = getProviderRegistry().get('anthropic-copilot') as unknown as Record<
    string,
    unknown
  > & { setCredentials(value: unknown): void };
  provider.setCredentials({ type: 'oauth', accessToken: 'gho_synthetic' });
  const quota = (used: number, limit: number, unlimited = false) => ({
    isUnlimitedEntitlement: unlimited,
    entitlementRequests: limit,
    usedRequests: used,
    resetDate: '2027-01-01T00:00:00Z',
  });
  provider.serverCache = { url: 'http://127.0.0.1:9', stop: async () => {} };
  provider.clientCredentialsVersion = provider.credentialsVersion;
  provider.clientCache = {
    rpc: {
      account: {
        getQuota: async () => ({
          quotaSnapshots: {
            premium_interactions: quota(120, 300),
            chat: quota(0, -1, true),
            completions: quota(5, 2000),
          },
        }),
      },
    },
    stop: async () => {},
  };

  socket = createLocalSocket(`ws://127.0.0.1:${app.server.port}/ws`);
  await new Promise<void>((done, fail) => {
    socket!.onopen = () => done();
    socket!.onerror = () => fail(new Error('RPC connection failed'));
  });
  const id = crypto.randomUUID();
  const result = await new Promise<unknown>((done, fail) => {
    const timer = setTimeout(() => fail(new Error('usage timed out')), 15_000);
    socket!.addEventListener('message', (event) => {
      const reply = JSON.parse(String(event.data));
      if (reply.requestId !== id && reply.id !== id) return;
      clearTimeout(timer);
      if (reply.error) fail(new Error(JSON.stringify(reply.error)));
      else done(reply.data);
    });
    socket!.send(
      JSON.stringify({
        id,
        type: 'REQ',
        sessionId: 'global',
        method: 'operation.invoke',
        data: { name: 'settings.provider.usage', input: { providerId: 'anthropic-copilot' } },
        timestamp: new Date().toISOString(),
        version: '1.0.0',
      })
    );
  });
  assert.deepEqual(result, {
    supported: true,
    provider: 'anthropic-copilot',
    windows: [
      {
        label: 'Monthly premium requests',
        used: 120,
        limit: 300,
        resetAt: '2027-01-01T00:00:00.000Z',
      },
    ],
  });
  writeFileSync(
    join(run, 'evidence/copilot-quota-usage.json'),
    JSON.stringify({ signedOut, result }, null, 2)
  );
  console.log(JSON.stringify({ passed: true, signedOut }));
} finally {
  socket?.close();
  await app?.cleanup();
  writeFileSync(join(run, 'evidence/cleanup.json'), JSON.stringify({ daemonStopped: true }));
}
