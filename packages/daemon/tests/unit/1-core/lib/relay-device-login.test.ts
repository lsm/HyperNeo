import { randomUUID } from 'node:crypto';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loginRelayDevice } from '../../../../src/lib/relay/relay-device-login.ts';

describe('loginRelayDevice', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it.each(['broken', '{}'])(
    'names an endpoint file holding %s that it cannot use',
    async (keys) => {
      const origin = new URL('https://relay.example');
      const directory = await mkdtemp(join(tmpdir(), 'relay-device-login-'));
      const file = join(directory, 'relay-endpoint.json');
      vi.stubGlobal('fetch', async (url: URL) =>
        Response.json(
          url.pathname === '/oauth/device/code'
            ? {
                device_code: randomUUID(),
                user_code: 'TEST-CODE',
                verification_uri: `${origin.origin}/oauth/device`,
                expires_in: 30,
                interval: 1,
              }
            : { access_token: randomUUID(), token_type: 'Bearer', expires_in: 60 }
        )
      );
      try {
        await writeFile(file, keys);
        const login = loginRelayDevice({
          origin,
          clientId: 'test-cli',
          directory,
          present: () => {},
          signal: new AbortController().signal,
        });
        await expect(login).rejects.toThrow(file);
        expect(await readFile(file, 'utf8')).toBe(keys);
        expect(await readdir(directory)).toEqual(['relay-endpoint.json']);
      } finally {
        await rm(directory, { recursive: true });
      }
    }
  );
});
