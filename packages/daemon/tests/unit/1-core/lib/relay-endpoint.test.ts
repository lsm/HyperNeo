import { generateKeyPairSync } from 'node:crypto';
import { tmpdir } from 'node:os';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { decideRenewal, startRelayEndpoint } from '../../../../src/lib/relay/relay-endpoint.ts';

const relay = vi.hoisted(() => ({
  calls: [] as string[],
  replies: [] as ({ status: number; body: object } | Error)[],
  revocations: undefined as Uint8Array | undefined,
  renewError: undefined as Error | undefined,
  onRevoked: undefined as (() => void) | undefined,
}));

vi.mock('hyperneo-relay', () => ({
  recoverLists: async () => {},
  coreRequest: async (_store: unknown, { path }: { path: string }) => {
    relay.calls.push(path);
    return { status: 200, body: Buffer.from('{"node_list":"01","revocation_list":"02"}') };
  },
  RelayListStore: class {
    get signedLists() {
      return { revocations: relay.revocations };
    }
    updateRevocations(list: Uint8Array) {
      relay.revocations = list;
    }
  },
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
      relay.calls.push(relay.revocations ? 'routes' : 'routes without revocations');
      relay.onRevoked = options.onRevoked;
    }
    renew(certificate: Buffer) {
      relay.calls.push(`renew ${certificate.toString('hex')}`);
      if (relay.renewError) throw relay.renewError;
    }
    close = () => relay.calls.push('close');
  },
}));

const issued = (certificate: string) => ({ status: 201, body: { certificate } });
const refused = (status: number, code: string) => ({ status, body: { code } });
const options = () => ({
  directory: tmpdir(),
  coreUrl: new URL('https://relay.example'),
  signingKey: generateKeyPairSync('ed25519').privateKey,
  onRoutes: () => relay.calls.push('ready'),
});
const settle = () => vi.advanceTimersByTimeAsync(0);

beforeEach(() => {
  vi.useFakeTimers();
  Object.assign(relay, {
    calls: [],
    replies: [],
    revocations: undefined,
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
  it('saves the revocation list before opening routes and does not fetch it again', async () => {
    relay.replies = [issued('01'), issued('02')];
    const endpoint = startRelayEndpoint(options());
    expect(endpoint.status()).toEqual({ state: 'connecting' });
    await settle();
    expect(relay.calls).toEqual(['/v1/lists', 'certificate', 'routes', 'ready']);
    expect(endpoint.status()).toEqual({ state: 'connected' });
    await vi.advanceTimersByTimeAsync(6 * 60 * 60_000);
    expect(relay.calls.slice(4)).toEqual(['certificate', 'renew 02']);
    endpoint.stop();
  });

  it('waits for registration after an unknown endpoint is refused', async () => {
    relay.replies = [refused(401, 'authentication_failed'), issued('01')];
    const endpoint = startRelayEndpoint(options());
    await vi.advanceTimersByTimeAsync(24 * 60 * 60_000);
    expect(endpoint.status()).toEqual({ state: 'signed-out' });
    expect(relay.calls).toEqual(['/v1/lists', 'certificate']);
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
