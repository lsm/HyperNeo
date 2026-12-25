import { afterEach, beforeEach, expect, test } from 'bun:test';
import { vi } from 'vitest';
import { createTestDb } from '../../../helpers/database.ts';
import { DatabaseCredentialStore } from '../../../../src/lib/credentials/credential-store.ts';
import { createGoogleConnectionOperations } from '../../../../src/lib/connections/operations.ts';
import {
  createOperationRegistry,
  type OperationCaller,
} from '../../../../src/lib/operations/registry.ts';
import { invokeOperation } from '../../../../src/lib/operations/invoke.ts';
import type { startGoogleLogin } from '../../../../src/lib/connections/google-login.ts';
import { ConnectionVault } from '../../../../src/lib/connections/vault.ts';

type Attempt = Awaited<ReturnType<typeof startGoogleLogin>>;
type Outcome = Awaited<Attempt['result']>;
let db: Awaited<ReturnType<typeof createTestDb>>;
let store: DatabaseCredentialStore;
let attempts: Array<ReturnType<typeof Promise.withResolvers<Outcome>>>;
let registry: ReturnType<typeof createOperationRegistry>;
let started: { client: object; callbackPort?: number }[];
let pauseStart: {
  entered: ReturnType<typeof Promise.withResolvers<void>>;
  release: ReturnType<typeof Promise.withResolvers<void>>;
} | null;
const client = { clientId: 'synthetic-client', clientSecret: 'synthetic-client-secret' };
const success = {
  ok: true as const,
  accountId: 'subject-1',
  email: 'one@example.test',
  tokens: {
    accessToken: 'synthetic-access',
    refreshToken: 'synthetic-refresh',
    expiresAt: Date.now() + 3600000,
    scopes: ['openid', 'email'],
  },
};

beforeEach(async () => {
  db = await createTestDb();
  store = new DatabaseCredentialStore(db.getDatabase(), 'synthetic-key');
  attempts = [];
  started = [];
  pauseStart = null;
  registry = createOperationRegistry(
    createGoogleConnectionOperations(() => db.getDatabase(), {
      createStore: () => store,
      startLogin: async (used, options) => {
        started.push({ client: used, callbackPort: options?.callbackPort });
        if (pauseStart) {
          const pause = pauseStart;
          pauseStart = null;
          pause.entered.resolve();
          await pause.release.promise;
        }
        const attempt = Promise.withResolvers<Outcome>();
        attempts.push(attempt);
        return {
          authorizeUrl: 'https://accounts.google.com/synthetic-consent',
          result: attempt.promise,
          cancel: () => {
            attempt.resolve({ ok: false, reason: 'cancelled' });
            return true;
          },
          redeem: async ({ state }) => {
            if (state !== 'synthetic-state') return null;
            attempt.resolve(success);
            return success;
          },
        };
      },
    })
  );
});
afterEach(() => db.close());

async function call(name: string, input: unknown = {}) {
  const outcome = await invokeOperation(registry, name, input, {
    source: 'rpc',
    principal: 'local',
  });
  expect(outcome.kind).toBe('completed');
  if (outcome.kind !== 'completed') throw new Error(outcome.message);
  return outcome.value as {
    state: string;
    loginId: string;
    connectionId: string;
    reason?: string;
    authorizeUrl?: string;
    ok?: boolean;
  };
}
const bundles = () =>
  db
    .getDatabase()
    .prepare("SELECT * FROM provider_credentials WHERE provider_id NOT LIKE '%.client.%'")
    .all();
const status = (loginId: string) => call('connections.google.login', { loginId });
async function settle(loginId: string) {
  await vi.waitFor(async () => {
    expect((await status(loginId)).state).not.toBe('pending');
  });
  return status(loginId);
}

test('overlapping connections start in order without blocking status reads', async () => {
  const pause = {
    entered: Promise.withResolvers<void>(),
    release: Promise.withResolvers<void>(),
  };
  pauseStart = pause;
  const firstPending = call('connections.google.connect', client);
  try {
    await pause.entered.promise;
    const secondPending = call('connections.google.connect', client);
    expect((await status('not-started')).state).toBe('missing');
    expect(attempts).toHaveLength(0);
    pause.release.resolve();
    const [first, second] = await Promise.all([firstPending, secondPending]);
    expect(attempts).toHaveLength(2);
    expect(first.state).toBe('pending');
    expect(second.state).toBe('pending');
    expect(first.loginId).not.toBe(second.loginId);
    expect((await status(first.loginId)).state).toBe('missing');
    expect((await status(second.loginId)).state).toBe('pending');
  } finally {
    pause.release.resolve();
  }
});

test('connect stores a verified grant and returns no credentials in operation responses', async () => {
  const start = await call('connections.google.connect', client);
  expect(start).toMatchObject({
    state: 'pending',
    authorizeUrl: 'https://accounts.google.com/synthetic-consent',
  });
  attempts[0].resolve(success);
  const connected = await settle(start.loginId);
  expect(connected.state).toBe('complete');
  expect(JSON.stringify([start, connected])).not.toContain('synthetic-access');
  expect(JSON.stringify([start, connected])).not.toContain(client.clientSecret);
  const rows = db.getDatabase().prepare('SELECT status_json FROM google_connections').all() as {
    status_json: string;
  }[];
  expect(rows.map((row) => JSON.parse(row.status_json))).toEqual([
    {
      id: connected.connectionId,
      provider: 'google',
      accountId: 'subject-1',
      email: 'one@example.test',
      scopes: ['openid', 'email'],
      health: 'healthy',
    },
  ]);
  expect(JSON.stringify(rows)).not.toContain('synthetic-refresh');
  const encrypted = db.getDatabase().prepare('SELECT * FROM provider_credentials').all();
  expect(encrypted).toHaveLength(2);
  expect(bundles()).toHaveLength(1);
  expect(JSON.stringify(encrypted)).not.toContain('synthetic-access');
  expect(JSON.stringify(encrypted)).not.toContain('synthetic-client-secret');
  const identity = db
    .getDatabase()
    .prepare('SELECT daemon_id FROM artifact_file_identity')
    .get() as { daemon_id: string };
  const connection = JSON.parse(rows[0].status_json);
  expect((await new ConnectionVault(store, identity.daemon_id).read(connection))?.client).toEqual(
    client
  );
});

test('reconnect refuses another account and preserves the existing healthy grant', async () => {
  const start = await call('connections.google.connect', client);
  attempts[0].resolve(success);
  const first = await settle(start.loginId);
  const reconnect = await call('connections.google.connect', {
    ...client,
    connectionId: first.connectionId,
  });
  attempts[1].resolve({ ...success, accountId: 'different-subject' });
  expect(await settle(reconnect.loginId)).toMatchObject({
    state: 'failed',
    reason: 'account_mismatch',
  });
  const row = db.getDatabase().prepare('SELECT status_json FROM google_connections').get() as {
    status_json: string;
  };
  expect(JSON.parse(row.status_json).health).toBe('healthy');
});

test('reconnect reuses the saved client without returning its secret to the caller', async () => {
  const start = await call('connections.google.connect', client);
  attempts[0].resolve(success);
  const first = await settle(start.loginId);
  const reconnect = await call('connections.google.connect', {
    connectionId: first.connectionId,
  });
  expect(reconnect.state).toBe('pending');
  attempts[1].resolve(success);
  expect(await settle(reconnect.loginId)).toMatchObject({
    state: 'complete',
    connectionId: first.connectionId,
  });
  expect(JSON.stringify(reconnect)).not.toContain(client.clientSecret);
});

test.each(['same', 'other'])(
  'disconnect prevents a pending unbound login from restoring the %s account',
  async (account) => {
    const start = await call('connections.google.connect', client);
    attempts[0].resolve(success);
    const first = await settle(start.loginId);
    const pending = await call('connections.google.connect', client);
    expect(
      await call('connections.google.disconnect', { connectionId: first.connectionId })
    ).toEqual({ ok: true });
    attempts[1].resolve(account === 'same' ? success : { ...success, accountId: 'other-subject' });
    const view = await settle(pending.loginId);
    expect(view.state).toBe(account === 'same' ? 'failed' : 'complete');
    if (account === 'same') expect(view.reason).toBe('cancelled');
    const row = db
      .getDatabase()
      .prepare('SELECT status_json FROM google_connections WHERE id = ?')
      .get(first.connectionId) as { status_json: string };
    expect(JSON.parse(row.status_json).health).toBe('disconnected');
    expect(bundles()).toHaveLength(account === 'same' ? 0 : 1);
  }
);

test('disconnect cancels a pending reconnect, disables the account and erases only its bundle', async () => {
  const start = await call('connections.google.connect', client);
  attempts[0].resolve(success);
  const first = await settle(start.loginId);
  const reconnect = await call('connections.google.connect', {
    ...client,
    connectionId: first.connectionId,
  });
  expect(await call('connections.google.disconnect', { connectionId: first.connectionId })).toEqual(
    { ok: true }
  );
  attempts[1].resolve(success);
  expect((await settle(reconnect.loginId)).state).toBe('failed');
  const rows = db.getDatabase().prepare('SELECT status_json FROM google_connections').all() as {
    status_json: string;
  }[];
  expect(rows).toHaveLength(1);
  expect(JSON.parse(rows[0].status_json).health).toBe('disconnected');
  expect(bundles()).toEqual([]);
});

test('a failed vault replacement cannot report a healthy or completed connection', async () => {
  const start = await call('connections.google.connect', client);
  db.getDatabase().exec(
    "CREATE TRIGGER fail_google_vault BEFORE INSERT ON provider_credentials BEGIN SELECT RAISE(ABORT, 'synthetic failure'); END"
  );
  attempts[0].resolve(success);
  expect(await settle(start.loginId)).toMatchObject({ state: 'failed', reason: 'storage_failed' });
  const row = db.getDatabase().prepare('SELECT status_json FROM google_connections').get() as {
    status_json: string;
  };
  expect(JSON.parse(row.status_json).health).toBe('reconnect_needed');
});

test('one active consent attempt replaces the prior attempt without accepting its late result', async () => {
  const old = await call('connections.google.connect', client);
  const fresh = await call('connections.google.connect', client);
  attempts[0].resolve(success);
  attempts[1].resolve(success);
  expect((await status(old.loginId)).state).toBe('missing');
  expect((await settle(fresh.loginId)).state).toBe('complete');
  expect(db.getDatabase().prepare('SELECT * FROM google_connections').all()).toHaveLength(1);
});

test('agent management is refused before opening a listener or reading credentials', async () => {
  for (const [name, input] of [
    ['connections.google.connect', client],
    ['connections.google.login', { loginId: 'unknown' }],
    ['connections.google.disconnect', { connectionId: 'unknown' }],
  ] as const) {
    expect(
      await invokeOperation(registry, name, input, {
        source: 'mcp',
        sessionId: 'synthetic-worker',
        role: 'neo',
      })
    ).toMatchObject({ kind: 'failed', code: 'forbidden' });
  }
  expect(attempts).toHaveLength(0);
});

test('connecting an already known Google account keeps its stable connection id', async () => {
  const first = await call('connections.google.connect', client);
  attempts[0].resolve(success);
  const connected = await settle(first.loginId);
  const again = await call('connections.google.connect', client);
  attempts[1].resolve(success);
  expect(await settle(again.loginId)).toMatchObject({ connectionId: connected.connectionId });
  expect(db.getDatabase().prepare('SELECT * FROM google_connections').all()).toHaveLength(1);
});

test('failed credential erasure is explicit while the connection remains disabled', async () => {
  const start = await call('connections.google.connect', client);
  attempts[0].resolve(success);
  const connected = await settle(start.loginId);
  vi.spyOn(store, 'delete').mockRejectedValueOnce(new Error('synthetic secret detail'));
  expect(
    await call('connections.google.disconnect', { connectionId: connected.connectionId })
  ).toEqual({ ok: false, reason: 'credential_delete_failed' });
  const row = db.getDatabase().prepare('SELECT status_json FROM google_connections').get() as {
    status_json: string;
  };
  expect(JSON.parse(row.status_json).health).toBe('disconnected');
  expect(bundles()).toHaveLength(1);
  expect(
    await call('connections.google.disconnect', { connectionId: connected.connectionId })
  ).toEqual({ ok: true });
});

test('storage warnings are visible but extra secret fields cannot cross the status door', async () => {
  Object.assign(store, {
    getStatus: () => ({
      backend: 'keychain-fallback',
      keychainAvailable: false,
      warning: 'Synthetic degraded storage',
      accessToken: 'must-not-cross-status',
    }),
  });
  const response = await call('connections.google.login');
  expect(response).toMatchObject({
    state: 'missing',
    storage: { backend: 'keychain-fallback', warning: 'Synthetic degraded storage' },
  });
  expect(JSON.stringify(response)).not.toContain('must-not-cross-status');
});

test('a second account reuses the saved client and needs no client details', async () => {
  const start = await call('connections.google.connect', client);
  attempts[0].resolve(success);
  const first = await settle(start.loginId);
  const next = await call('connections.google.connect', {});
  expect(started[1].client).toEqual(client);
  attempts[1].resolve({ ...success, accountId: 'subject-2', email: 'two@example.test' });
  const second = await settle(next.loginId);
  expect(second.state).toBe('complete');
  expect(second.connectionId).not.toBe(first.connectionId);
});

test('the client stays saved after every account is disconnected', async () => {
  const start = await call('connections.google.connect', client);
  attempts[0].resolve(success);
  const first = await settle(start.loginId);
  await call('connections.google.disconnect', { connectionId: first.connectionId });
  expect(await call('connections.google.connect', { callbackPort: 40123 })).toMatchObject({
    state: 'pending',
  });
  expect(started[1]).toEqual({ client, callbackPort: 40123 });
});

test('a first sign-in asks for client details and takes them from the phone', async () => {
  expect(await call('connections.google.connect', { callbackPort: 40123 })).toMatchObject({
    state: 'failed',
    reason: 'client_not_configured',
  });
  expect(
    await call('connections.google.connect', { ...client, callbackPort: 40123 })
  ).toMatchObject({ state: 'pending' });
});

test('a stored account bundle also saves its client when its tokens are written again', async () => {
  const vault = new ConnectionVault(store, 'synthetic-daemon');
  const account = {
    id: 'connection-1',
    provider: 'google' as const,
    accountId: 'subject-1',
    email: 'one@example.test',
    scopes: [],
    health: 'healthy' as const,
  };
  await vault.replace({ ...account, provider: 'microsoft' }, { ...success.tokens, client });
  expect(await vault.readGoogleClient()).toBeNull();
  await vault.replace(account, { ...success.tokens, client });
  await vault.remove(account);
  expect(await vault.readGoogleClient()).toEqual(client);
});

const connectBeforeUpgrade = async () => {
  const start = await call('connections.google.connect', client);
  attempts[0].resolve(success);
  const first = await settle(start.loginId);
  db.getDatabase().exec("DELETE FROM provider_credentials WHERE provider_id LIKE '%.client.%'");
  return first;
};

test('an account stored before the upgrade lends its client to a second account', async () => {
  await connectBeforeUpgrade();
  expect((await call('connections.google.connect', {})).state).toBe('pending');
  expect(started[1].client).toEqual(client);
});

test('disconnecting an account stored before the upgrade keeps its client', async () => {
  const first = await connectBeforeUpgrade();
  await call('connections.google.disconnect', { connectionId: first.connectionId });
  expect((await call('connections.google.connect', {})).state).toBe('pending');
  expect(started[1].client).toEqual(client);
});

test('a phone hands its callback back and receives the stored connection', async () => {
  const { loginId } = await call('connections.google.connect', { ...client, callbackPort: 45678 });
  expect(started[0].callbackPort).toBe(45678);
  const complete = (input: object) => call('connections.google.complete', { loginId, ...input });
  expect(await complete({ code: 'synthetic-code', state: 'wrong' })).toMatchObject({
    state: 'failed',
    reason: 'callback_refused',
  });
  expect((await status(loginId)).state).toBe('pending');
  const done = await complete({ code: 'synthetic-code', state: 'synthetic-state' });
  expect(done).toMatchObject({ state: 'complete', connectionId: expect.any(String) });
  expect(JSON.stringify(done)).not.toContain('synthetic-access');
  expect(await complete({ code: 'synthetic-code', state: 'synthetic-state' })).toMatchObject(done);
});

test('closing the phone sign-in ends that login and an old login cannot be completed', async () => {
  const old = await call('connections.google.connect', { ...client, callbackPort: 45678 });
  const { loginId } = await call('connections.google.connect', { ...client, callbackPort: 45679 });
  expect(
    await call('connections.google.complete', { loginId: old.loginId, cancelled: true })
  ).toMatchObject({ state: 'missing' });
  expect(await call('connections.google.complete', { loginId, cancelled: true })).toMatchObject({
    state: 'failed',
    reason: 'cancelled',
  });
});

const remote = { source: 'rpc' as const, principal: 'local', clientId: 'client-1' };

test.each([
  ['a paired phone', { ...remote, device: { deviceId: 'device-1', kind: 'human' } }, true],
  ['an agent device', { ...remote, device: { deviceId: 'device-1', kind: 'agent' } }, false],
  ['a relay device', { ...remote, device: { deviceId: 'device-1', kind: 'relay' } }, false],
  ['an unpaired client', remote, false],
  ['an agent session', { source: 'mcp', sessionId: 's', role: 'neo' }, false],
] as [string, OperationCaller, boolean][])(
  '%s signing in to Google',
  async (_who, caller, allowed) => {
    for (const [name, input] of [
      ['connections.google.connect', { ...client, callbackPort: 45678 }],
      ['connections.google.complete', { loginId: 'unknown', code: 'c', state: 's' }],
    ] as const) {
      const outcome = await invokeOperation(registry, name, input, caller);
      expect(outcome.kind).toBe(allowed ? 'completed' : 'failed');
      if (outcome.kind === 'failed') expect(outcome.code).toBe('forbidden');
    }
  }
);

test('completing a login that is being replaced reports it cancelled, not pending', async () => {
  const old = await call('connections.google.connect', { ...client, callbackPort: 45678 });
  const pause = {
    entered: Promise.withResolvers<void>(),
    release: Promise.withResolvers<void>(),
  };
  pauseStart = pause;
  const replacing = call('connections.google.connect', { ...client, callbackPort: 45679 });
  await pause.entered.promise;
  const completing = call('connections.google.complete', {
    loginId: old.loginId,
    cancelled: true,
  });
  await new Promise((resolve) => setTimeout(resolve, 20));
  pause.release.resolve();
  expect(await completing).toMatchObject({ state: 'failed', reason: 'cancelled' });
  expect((await replacing).state).toBe('pending');
});
