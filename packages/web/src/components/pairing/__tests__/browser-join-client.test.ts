import { webcrypto } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { joinBrowser, makeJoinKey } from '../browser-join-client.ts';

const requestId = 'join-request';
const now = Date.now();
const created = {
  requestId,
  bindNonce: 'test-nonce',
  matchCode: 'BCDF',
  now,
  expiresAt: now + 90_000,
};
const reply = (status: number, body: object) => new Response(JSON.stringify(body), { status });

beforeEach(() => {
  vi.stubGlobal('crypto', webcrypto);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function serve(...replies: Response[]) {
  const fetchMock = vi.fn<typeof fetch>();
  for (const response of replies) fetchMock.mockResolvedValueOnce(response);
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

describe('joinBrowser', () => {
  it.each([
    [409, 'first_device', 'first_device'],
    [403, 'transport_refused', 'transport_refused'],
    [429, 'address_busy', 'busy'],
  ])('reports request refusal %s %s without polling', async (status, error, expected) => {
    const fetchMock = serve(reply(status, { error }));
    const show = vi.fn();
    const result = await joinBrowser(await makeJoinKey(), new AbortController(), show);
    expect(result).toBe(expected);
    expect(fetchMock.mock.calls.map(([path]) => path)).toEqual(['/join/request']);
    expect(show).not.toHaveBeenCalled();
  });

  it('reports a missing pending request as expired', async () => {
    serve(reply(200, created), reply(404, { error: 'not_found' }));
    const show = vi.fn();
    const result = await joinBrowser(await makeJoinKey(), new AbortController(), show);
    expect(result).toBe('expired');
    expect(show).toHaveBeenCalledWith(expect.objectContaining({ requestId, matchCode: 'BCDF' }));
  });

  it('reports cancellation when completion finds a revoked grant', async () => {
    serve(reply(200, created), reply(200, { state: 'granted' }), reply(403, { error: 'revoked' }));
    const result = await joinBrowser(await makeJoinKey(), new AbortController(), vi.fn());
    expect(result).toBe('cancelled');
  });

  it('polls after a completion rate limit and retries with the original signed body', async () => {
    const fetchMock = serve(
      reply(200, created),
      reply(200, { state: 'approved' }),
      reply(429, { error: 'join_rate_limited' }),
      reply(200, { state: 'approved' }),
      reply(200, { kind: 'human' })
    );
    const result = await joinBrowser(await makeJoinKey(), new AbortController(), vi.fn());
    expect(result).toBe('paired');
    expect(fetchMock.mock.calls.map(([path]) => path)).toEqual([
      '/join/request',
      '/join/status',
      '/join/complete',
      '/join/status',
      '/join/complete',
    ]);
    const first = fetchMock.mock.calls[2]?.[1]?.body;
    const retry = fetchMock.mock.calls[4]?.[1]?.body;
    expect(typeof first === 'string' && first === retry).toBe(true);
  });
});
