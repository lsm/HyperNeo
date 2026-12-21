import { createHash } from 'node:crypto';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { relayEnrollmentFor } from '../../../../src/lib/relay/relay-enrollment.ts';
import { Database } from '../../../../src/storage/database.ts';

describe('relayEnrollmentFor', () => {
  let data: string;
  let tokenFile: string;
  const origin = 'https://relay.example';

  beforeEach(async () => {
    data = await mkdtemp(join(tmpdir(), 'relay-enrollment-'));
    tokenFile = join(data, 'account-token');
    await writeFile(tokenFile, 'synthetic-initial-token', { mode: 0o600 });
    vi.stubEnv('HYPERNEO_DATA_DIR', data);
    vi.stubEnv('HYPERNEO_RELAY_ACCOUNT_TOKEN_FILE', tokenFile);
    vi.stubEnv('HYPERNEO_RELAY_ORIGIN', origin);
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    await rm(data, { recursive: true, force: true });
  });

  it.each([
    'http://relay.example',
    'https://relay.example:8443',
    'https://user@relay.example',
    'https://relay.example/path',
  ])('rejects the relay origin %s before issuing', (value) => {
    vi.stubEnv('HYPERNEO_RELAY_ORIGIN', value);
    expect(relayEnrollmentFor(new Database(':memory:'))).toBeUndefined();
  });

  function observeRelay() {
    let nextId = 0;
    const requests: { url: string; authorization: string | null }[] = [];
    vi.stubGlobal('fetch', async (url: URL, init: RequestInit) => {
      requests.push({
        url: url.href,
        authorization: new Headers(init.headers).get('authorization'),
      });
      if (url.pathname === '/v1/endpoints') {
        const body = JSON.parse(String(init.body)) as { signing_public_key: string };
        return Response.json({
          endpoint_id: createHash('sha256')
            .update(Buffer.from(body.signing_public_key, 'hex'))
            .digest('hex'),
        });
      }
      if (url.pathname === '/v1/join-credentials')
        return Response.json({ credential_id: String(++nextId).padStart(64, '0') });
      throw new Error('unexpected relay request');
    });
    return requests;
  }

  it('reuses registration and reads the current token for each invitation', async () => {
    const requests = observeRelay();
    const db = new Database(':memory:');
    const issue = relayEnrollmentFor(db)!;
    const first = await issue();
    await writeFile(tokenFile, 'synthetic-rotated-token');
    const second = await relayEnrollmentFor(db)!();

    expect(second.e_id).toBe(first.e_id);
    expect(second.credential_id).not.toBe(first.credential_id);
    expect(requests).toEqual([
      { url: `${origin}/v1/endpoints`, authorization: 'Bearer synthetic-initial-token' },
      { url: `${origin}/v1/join-credentials`, authorization: 'Bearer synthetic-initial-token' },
      { url: `${origin}/v1/join-credentials`, authorization: 'Bearer synthetic-rotated-token' },
    ]);
  });

  it('converges on one durable endpoint when initial key writes race', async () => {
    observeRelay();
    const first = relayEnrollmentFor(new Database(':memory:'))!;
    const second = relayEnrollmentFor(new Database(':memory:'))!;
    const [left, right] = await Promise.all([first(), second()]);
    expect(right).toMatchObject({
      e_id: left.e_id,
      e_signing_key: left.e_signing_key,
      e_encryption_key: left.e_encryption_key,
    });
    const afterRestart = await relayEnrollmentFor(new Database(':memory:'))!();
    expect(afterRestart.e_id).toBe(left.e_id);
    expect((await readdir(data)).sort()).toEqual(['account-token', 'relay-endpoint.json']);
  });
});
