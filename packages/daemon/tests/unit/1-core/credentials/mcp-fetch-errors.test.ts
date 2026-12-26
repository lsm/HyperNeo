import { expect, test } from 'bun:test';
import { createMcpFetch } from '../../../../src/lib/connections/mcp-fetch';

test('MCP retains OAuth and resource errors but strips unrecognized details', async () => {
  const origin = 'https://example.test';
  for (const error of [
    'invalid_grant',
    'invalid_client_metadata',
    'invalid_redirect_uri',
    'invalid_token',
    'insufficient_scope',
    'private',
  ]) {
    const request = createMcpFetch({
      preset: {
        url: origin,
        issuer: origin,
        authorizationEndpoint: origin,
        origins: [origin],
        scopes: [],
      },
      tokenEndpoint: () => undefined,
      fetchImpl: Object.assign(
        async () => Response.json({ error, detail: 'private' }, { status: 400 }),
        { preconnect: fetch.preconnect }
      ),
    });
    const response = await request(origin);
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      error: error === 'private' ? 'invalid_request' : error,
    });
  }
});
