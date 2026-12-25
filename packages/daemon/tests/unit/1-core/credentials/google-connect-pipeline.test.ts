import { expect, test, vi } from 'vitest';
import {
  createConnectionLifecycle,
  createGoogleConnectOperation,
} from '../../../../src/lib/connections/lifecycle.ts';
import { googleConnectionAttempt } from '../../../../src/lib/connections/status.ts';
import type { ConnectionVault } from '../../../../src/lib/connections/vault.ts';

const account = {
  id: 'connection-1',
  provider: 'google' as const,
  accountId: 'account-1',
  email: 'one@example.test',
  scopes: [],
  health: 'healthy' as const,
};

function fixture() {
  const closed = new AbortController();
  const read = vi.fn(async () => [account]);
  const readVault = vi.fn(async () => ({ client: { clientId: 'saved-client' } }));
  const readSavedClient = vi.fn(async (): Promise<{ clientId: string } | null> => null);
  const cancelLogin = vi.fn();
  const startLogin = vi.fn(async (_client: { clientId: string; clientSecret?: string }) => ({
    authorizeUrl: 'https://example.test/consent',
    result: new Promise<never>(() => {}),
    cancel: cancelLogin,
    redeem: async () => null,
  }));
  const vault = {
    read: readVault,
    readGoogleClient: readSavedClient,
    storageStatus: () => ({ backend: 'database', keychainAvailable: false }),
  } as unknown as ConnectionVault;
  const service = createConnectionLifecycle({
    read,
    save: async () => {},
    vault,
    provider: 'google',
    startLogin,
    closed: closed.signal,
  });
  const operation = createGoogleConnectOperation(async () => service);
  const connect = async (input: { clientId?: string; connectionId?: string }) =>
    googleConnectionAttempt.parse(
      await operation.execute(input, { source: 'rpc', principal: 'local' })
    );
  return { service, connect, closed, read, readVault, readSavedClient, startLogin, cancelLogin };
}

test('Google connect refuses a closed lifecycle before reading accounts', async () => {
  const f = fixture();
  f.closed.abort();
  expect(await f.connect({ clientId: 'client' })).toEqual({
    state: 'failed',
    reason: 'cancelled',
  });
  expect(f.read).not.toHaveBeenCalled();
});

test('Google connect refuses an unknown connection before reading credentials', async () => {
  const f = fixture();
  expect(await f.connect({ connectionId: 'unknown' })).toEqual({
    state: 'failed',
    reason: 'unknown_connection',
  });
  expect(f.readVault).not.toHaveBeenCalled();
  expect(f.startLogin).not.toHaveBeenCalled();
});

test('Google connect uses saved client details and tracks the pending login', async () => {
  const f = fixture();
  const result = await f.connect({ connectionId: account.id });
  expect(f.readVault).toHaveBeenCalledWith(account);
  expect(f.startLogin).toHaveBeenCalledWith({ clientId: 'saved-client' }, undefined);
  expect(result).toMatchObject({ state: 'pending', authorizeUrl: 'https://example.test/consent' });
  expect(f.service.status(result.loginId).state).toBe('pending');
});

test('Google connect uses the saved client when no account is connected', async () => {
  const f = fixture();
  f.read.mockResolvedValueOnce([]);
  f.readSavedClient.mockResolvedValueOnce({ clientId: 'standalone-client' });
  expect((await f.connect({})).state).toBe('pending');
  expect(f.readSavedClient).toHaveBeenCalledOnce();
  expect(f.startLogin).toHaveBeenCalledWith({ clientId: 'standalone-client' }, undefined);
});

test('Google connect refuses missing client details without starting consent', async () => {
  const f = fixture();
  f.read.mockResolvedValueOnce([]);
  expect(await f.connect({})).toEqual({
    state: 'failed',
    reason: 'client_not_configured',
  });
  expect(f.startLogin).not.toHaveBeenCalled();
});

test('Google connect serializes concurrent attempts', async () => {
  const f = fixture();
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  f.startLogin.mockImplementationOnce(async () => {
    started.resolve();
    await release.promise;
    return {
      authorizeUrl: 'https://example.test/consent',
      result: new Promise<never>(() => {}),
      cancel: f.cancelLogin,
      redeem: async () => null,
    };
  });
  const first = f.connect({ clientId: 'first' });
  await started.promise;
  const second = f.connect({ clientId: 'second' });
  expect(f.read).toHaveBeenCalledOnce();
  release.resolve();
  expect((await first).state).toBe('pending');
  expect((await second).state).toBe('pending');
  expect(f.read).toHaveBeenCalledTimes(2);
  expect(f.startLogin).toHaveBeenNthCalledWith(
    2,
    { clientId: 'second', clientSecret: undefined },
    undefined
  );
  expect(f.cancelLogin).toHaveBeenCalledOnce();
});

test('Google connect releases the queue after an infrastructure failure', async () => {
  const f = fixture();
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const failure = new Error('consent listener failed');
  f.startLogin.mockImplementationOnce(async () => {
    started.resolve();
    await release.promise;
    throw failure;
  });
  const first = expect(f.connect({ clientId: 'first' })).rejects.toThrow(failure);
  await started.promise;
  const second = f.connect({ clientId: 'second' });
  release.resolve();
  await first;
  expect((await second).state).toBe('pending');
  expect(f.startLogin).toHaveBeenNthCalledWith(
    2,
    { clientId: 'second', clientSecret: undefined },
    undefined
  );
});

test('Google connect cancels a login that starts after shutdown', async () => {
  const f = fixture();
  const release = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  f.startLogin.mockImplementationOnce(async () => {
    started.resolve();
    await release.promise;
    return {
      authorizeUrl: 'https://example.test/consent',
      result: new Promise<never>(() => {}),
      cancel: f.cancelLogin,
      redeem: async () => null,
    };
  });
  const pending = f.connect({ clientId: 'client' });
  await started.promise;
  f.closed.abort();
  release.resolve();
  expect(await pending).toEqual({ state: 'failed', reason: 'cancelled' });
  expect(f.cancelLogin).toHaveBeenCalledOnce();
  expect(f.service.status().state).toBe('missing');
});
