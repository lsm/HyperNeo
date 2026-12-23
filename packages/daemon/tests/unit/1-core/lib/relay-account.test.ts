import { randomUUID } from 'node:crypto';
import { mkdtemp, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import {
  readRelayAccount,
  relayAccountToken,
  relayClientId,
  relayOrigin,
  saveRelayAccount,
  saveRelayAccountToken,
} from '../../../../src/lib/relay/relay-account.ts';

vi.mock('node:fs/promises', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs/promises')>();
  return { ...fs, writeFile: vi.fn(fs.writeFile) };
});

it.each([undefined, ''])('falls back to the public relay when %j is configured', (value) => {
  expect(relayOrigin(value)?.origin).toBe('https://relay.hyperneo.dev');
  expect(relayClientId(value)).toBe('hyperneo');
});

it('keeps a configured relay address and client ID', () => {
  expect(relayOrigin('https://relay.example')?.origin).toBe('https://relay.example');
  expect(relayClientId(' self-hosted ')).toBe('self-hosted');
});

it('gives the sign-in command when the saved account is missing or invalid', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'relay-account-'));
  const origin = new URL('https://relay.example');
  try {
    const guidance = /^Sign in to Relay with hyperneo remote login$/;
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
      'Sign in to Relay'
    );
    await saveRelayAccount(directory, { ...stored, expiresAt: 0 });
    await expect(readRelayAccount(directory, origin)).rejects.toThrow('Sign in to Relay');
  } finally {
    await rm(directory, { recursive: true });
  }
});

it('counts the token lifetime from when it was received, not when it was saved', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'relay-account-'));
  const origin = new URL('https://relay.example');
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    const token = relayAccountToken.parse({
      access_token: randomUUID(),
      token_type: 'Bearer',
      expires_in: 60,
    });
    vi.setSystemTime(Date.now() + 5_000);
    await saveRelayAccountToken(directory, origin, token);
    await expect(readRelayAccount(directory, origin)).resolves.toBe(token.access_token);
    vi.setSystemTime(Date.now() + 56_000);
    await expect(readRelayAccount(directory, origin)).rejects.toThrow('Sign in to Relay');
  } finally {
    vi.useRealTimers();
    await rm(directory, { recursive: true });
  }
});

it('preserves the saved account when cancellation arrives after staging a replacement', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'relay-account-'));
  const origin = new URL('https://relay.example');
  const stored = {
    origin: origin.origin,
    accessToken: randomUUID(),
    expiresAt: Date.now() + 60_000,
  };
  const controller = new AbortController();
  const reason = new Error('Sign-in cancelled');
  const fs = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
  try {
    await saveRelayAccount(directory, stored);
    vi.mocked(writeFile).mockImplementationOnce(async (...args) => {
      await fs.writeFile(...args);
      controller.abort(reason);
    });
    const replacement = { ...stored, accessToken: randomUUID() };
    await expect(
      saveRelayAccount(directory, replacement, () => controller.signal.throwIfAborted())
    ).rejects.toBe(reason);
    await expect(readRelayAccount(directory, origin)).resolves.toBe(stored.accessToken);
    expect(await readdir(directory)).toEqual(['relay-account.json']);
  } finally {
    await rm(directory, { recursive: true });
  }
});
