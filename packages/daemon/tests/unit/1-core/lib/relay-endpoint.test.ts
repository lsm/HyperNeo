import { generateKeyPairSync } from 'node:crypto';
import { tmpdir } from 'node:os';
import { subscribeToStructuredLogs } from '@hyperneo/shared/logger';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { decideRenewal, startRelayEndpoint } from '../../../../src/lib/relay/relay-endpoint.ts';

const relay = vi.hoisted(() => ({
  calls: [] as string[],
  replies: [] as ({ status: number; body: object } | Error)[],
  renewError: undefined as Error | undefined,
  onRevoked: undefined as (() => void) | undefined,
}));

vi.mock('hyperneo-relay', () => ({
  recoverLists: async () => {},
  RelayListStore: class {},
  RelayCoreClient: class {
    renewCertificate = () => async () => {
      relay.calls.push('certificate');
      const reply = relay.replies.shift();
      if (!reply || reply instanceof Error) throw reply ?? new Error('unexpected renewal');
      return { status: reply.status, body: Buffer.from(JSON.stringify(reply.body)) };
    };
    resumePairReports = async () => {};
  },
  RelayRoutes: class {
    constructor(_store: unknown, _endpoint: unknown, options: { onRevoked(): void }) {
      relay.calls.push('routes');
      relay.onRevoked = options.onRevoked;
    }
    renew(certificate: Buffer) {
      relay.calls.push(`renew ${certificate.toString('hex')}`);
      if (relay.renewError) throw relay.renewError;
    }
    networkReturned = () => relay.calls.push('network');
    close = () => relay.calls.push('close');
  },
}));

const issued = (certificate: string) => ({ status: 201, body: { certificate } });
const refused = (status: number, code: string) => ({ status, body: { code } });
const options = () => ({
  directory: tmpdir(),
  coreUrl: new URL('https://relay.example'),
  signingKey: generateKeyPairSync('ed25519').privateKey,
  onRoutes: () => void relay.calls.push('ready'),
});
const settle = () => vi.advanceTimersByTimeAsync(0);

beforeEach(() => {
  vi.useFakeTimers();
  Object.assign(relay, {
    calls: [],
    replies: [],
    renewError: undefined,
    onRevoked: undefined,
  });
});

afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
});

describe('decideRenewal', () => {
  it.each([
    [201, '{"certificate":"0a0b"}', { value: Buffer.from('0a0b', 'hex') }],
    [401, '{"code":"authentication_failed"}', { reason: { state: 'signed-out' } }],
    [
      403,
      '{"code":"revoked"}',
      { reason: { state: 'offline', lastError: 'The Relay endpoint was revoked.' } },
    ],
    [
      403,
      '{"code":"account_unavailable"}',
      {
        reason: {
          state: 'retrying',
          lastError: 'Relay refused the certificate (account_unavailable).',
        },
      },
    ],
    [
      502,
      '<html>',
      { reason: { state: 'retrying', lastError: 'Relay refused the certificate (status 502).' } },
    ],
    [
      201,
      '{}',
      { reason: { state: 'retrying', lastError: 'Relay refused the certificate (status 201).' } },
    ],
  ])('maps a %i reply %s', (status, body, expected) => {
    expect(decideRenewal({ status, body: Buffer.from(body) })).toEqual(expected);
  });
});

describe('startRelayEndpoint', () => {
  it('opens routes with the first certificate and renews it on them', async () => {
    relay.replies = [issued('01'), issued('02')];
    const endpoint = startRelayEndpoint(options());
    expect(endpoint.status()).toEqual({ state: 'connecting' });
    await settle();
    expect(relay.calls).toEqual(['certificate', 'routes', 'ready']);
    expect(endpoint.status()).toEqual({ state: 'connected' });
    await vi.advanceTimersByTimeAsync(6 * 60 * 60_000);
    expect(relay.calls.slice(3)).toEqual(['certificate', 'renew 02']);
    endpoint.stop();
  });

  it('waits for registration after an unknown endpoint is refused', async () => {
    relay.replies = [refused(401, 'authentication_failed'), issued('01')];
    const endpoint = startRelayEndpoint(options());
    await vi.advanceTimersByTimeAsync(24 * 60 * 60_000);
    expect(endpoint.status()).toEqual({ state: 'signed-out' });
    expect(relay.calls).toEqual(['certificate']);
    await endpoint.renew();
    expect(endpoint.status()).toEqual({ state: 'connected' });
    endpoint.stop();
  });

  it('retries with a growing delay until Relay is reachable', async () => {
    relay.replies = [new Error('core_unreachable'), new Error('core_unreachable'), issued('01')];
    const endpoint = startRelayEndpoint(options());
    await settle();
    expect(endpoint.status()).toEqual({
      state: 'retrying',
      lastError: 'Relay is unreachable.',
    });
    await vi.advanceTimersByTimeAsync(1000);
    await vi.advanceTimersByTimeAsync(1999);
    expect(endpoint.status()).toMatchObject({ state: 'retrying' });
    await vi.advanceTimersByTimeAsync(1);
    expect(endpoint.status()).toEqual({ state: 'connected' });
    endpoint.stop();
  });

  it('records each state change once, whatever the console log level', async () => {
    const events: unknown[] = [];
    const unsubscribe = subscribeToStructuredLogs(({ level, module, message, metadata }) => {
      if (module?.endsWith('relay-endpoint'))
        events.push([level, message, metadata.lastError ?? null]);
    });
    relay.replies = [new Error('core_unreachable'), new Error('core_unreachable'), issued('01')];
    const endpoint = startRelayEndpoint(options());
    await vi.advanceTimersByTimeAsync(3000);
    endpoint.stop();
    unsubscribe();
    expect(events).toEqual([
      ['warn', 'Relay is retrying', 'Relay is unreachable.'],
      ['info', 'Relay is connected', null],
    ]);
  });

  it('keeps its routes when a later renewal fails and tries again', async () => {
    relay.replies = [issued('01'), new Error('core_unreachable'), issued('02')];
    const endpoint = startRelayEndpoint(options());
    await vi.advanceTimersByTimeAsync(6 * 60 * 60_000);
    expect(endpoint.status()).toEqual({ state: 'connected' });
    expect(relay.calls).not.toContain('close');
    await vi.advanceTimersByTimeAsync(1000);
    expect(relay.calls.at(-1)).toBe('renew 02');
    endpoint.stop();
  });

  it('hands over fresh routes with a growing delay after the callback throws', async () => {
    relay.replies = [issued('01'), issued('02'), issued('03')];
    const onRoutes = vi.fn();
    const fail = () => {
      throw new Error('callback failed');
    };
    onRoutes.mockImplementationOnce(fail).mockImplementationOnce(fail);
    const endpoint = startRelayEndpoint({ ...options(), onRoutes });
    await settle();
    expect(endpoint.status()).toEqual({
      state: 'retrying',
      lastError: 'Could not use the renewed Relay certificate.',
    });
    expect(relay.calls.at(-1)).toBe('close');
    await vi.advanceTimersByTimeAsync(1000);
    await vi.advanceTimersByTimeAsync(1999);
    expect(onRoutes).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(onRoutes).toHaveBeenCalledTimes(3);
    expect(onRoutes.mock.calls[2][0]).not.toBe(onRoutes.mock.calls[1][0]);
    expect(endpoint.status()).toEqual({ state: 'connected' });
    expect(relay.calls.slice(-2)).toEqual(['certificate', 'routes']);
    endpoint.stop();
  });

  it('retries when an asynchronous callback rejects', async () => {
    relay.replies = [issued('01'), issued('02')];
    const onRoutes = vi.fn(async () => {});
    onRoutes.mockRejectedValueOnce(new Error('database failed'));
    const endpoint = startRelayEndpoint({ ...options(), onRoutes });
    await settle();
    expect(endpoint.status()).toMatchObject({ state: 'retrying' });
    expect(relay.calls.at(-1)).toBe('close');
    await vi.advanceTimersByTimeAsync(1000);
    expect(onRoutes).toHaveBeenCalledTimes(2);
    expect(endpoint.status()).toEqual({ state: 'connected' });
    endpoint.stop();
  });

  it('stays offline when it is revoked while the callback runs', async () => {
    relay.replies = [issued('01')];
    const opening = Promise.withResolvers<void>();
    const endpoint = startRelayEndpoint({ ...options(), onRoutes: () => opening.promise });
    await settle();
    expect(endpoint.status()).toEqual({ state: 'connecting' });
    relay.onRevoked?.();
    opening.resolve();
    await vi.advanceTimersByTimeAsync(24 * 60 * 60_000);
    expect(endpoint.status()).toMatchObject({ state: 'offline' });
    expect(relay.calls).toEqual(['certificate', 'routes', 'close']);
  });

  it('keeps its routes and tries again when they reject a certificate', async () => {
    relay.replies = [issued('01'), issued('02'), issued('03')];
    const endpoint = startRelayEndpoint(options());
    await settle();
    relay.renewError = new Error('identity');
    await vi.advanceTimersByTimeAsync(6 * 60 * 60_000);
    expect(relay.calls.at(-1)).toBe('renew 02');
    expect(endpoint.status()).toEqual({ state: 'connected' });
    relay.renewError = undefined;
    await vi.advanceTimersByTimeAsync(1000);
    expect(relay.calls.at(-1)).toBe('renew 03');
    expect(relay.calls).not.toContain('close');
    endpoint.stop();
  });

  it('tells its routes when the network addresses change', async () => {
    relay.replies = [issued('01')];
    let addresses = 'wifi';
    const endpoint = startRelayEndpoint({ ...options(), network: () => addresses });
    for (const next of ['wifi', '', 'cellular', 'cellular']) {
      addresses = next;
      await vi.advanceTimersByTimeAsync(1000);
    }
    expect(relay.calls.filter((call) => call === 'network')).toHaveLength(1);
    endpoint.stop();
  });

  it('closes its routes and stops renewing once revoked', async () => {
    relay.replies = [issued('01')];
    const endpoint = startRelayEndpoint(options());
    await settle();
    relay.onRevoked?.();
    expect(endpoint.status()).toEqual({
      state: 'offline',
      lastError: 'The Relay endpoint was revoked.',
    });
    const before = relay.calls.length;
    await vi.advanceTimersByTimeAsync(24 * 60 * 60_000);
    await endpoint.renew();
    expect(relay.calls).toHaveLength(before);
    expect(relay.calls.at(-1)).toBe('close');
  });
});
