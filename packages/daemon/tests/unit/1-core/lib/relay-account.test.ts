import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { readRelayAccount, saveRelayAccount } from '../../../../src/lib/relay/relay-account.ts';

it('gives the sign-in command when the saved account is missing or invalid', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'relay-account-'));
  const origin = new URL('https://relay.example');
  try {
    const guidance = /^Sign in to Relay again with hyperneo remote login$/;
    await expect(readRelayAccount(directory, origin)).rejects.toThrow(guidance);
    for (const unusable of ['{', '{}']) {
      await writeFile(join(directory, 'relay-account.json'), unusable, { mode: 0o600 });
      await expect(readRelayAccount(directory, origin)).rejects.toThrow(guidance);
    }
  } finally {
    await rm(directory, { recursive: true });
  }
});

it('uses only an unexpired account for the configured Relay origin', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'relay-account-'));
  const origin = new URL('https://relay.example');
  const accessToken = randomUUID();
  const stored = { origin: origin.origin, accessToken };
  try {
    await saveRelayAccount(directory, { ...stored, expiresAt: Date.now() + 60_000 });
    expect((await stat(join(directory, 'relay-account.json'))).mode & 0o777).toBe(0o600);
    await expect(readRelayAccount(directory, origin)).resolves.toBe(accessToken);
    await expect(readRelayAccount(directory, new URL('https://different.example'))).rejects.toThrow(
      'Sign in to Relay again'
    );
    await saveRelayAccount(directory, { ...stored, expiresAt: 0 });
    await expect(readRelayAccount(directory, origin)).rejects.toThrow('Sign in to Relay again');
  } finally {
    await rm(directory, { recursive: true });
  }
});
