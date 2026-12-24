import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';

const account = z.object({
  origin: z.string(),
  accessToken: z.string().min(1).regex(/^\S+$/),
  expiresAt: z.number(),
});
export const relayAccountToken = z
  .object({
    access_token: z.string().min(1).regex(/^\S+$/),
    expires_in: z.number().int().positive().max(2_147_483),
    token_type: z.literal('Bearer'),
  })
  .transform((token) => ({ ...token, expiresAt: Date.now() + token.expires_in * 1000 }));

export function saveRelayAccountToken(
  directory: string,
  origin: URL,
  token: z.infer<typeof relayAccountToken>,
  beginCommit?: () => void
) {
  return saveRelayAccount(
    directory,
    {
      origin: origin.origin,
      accessToken: token.access_token,
      expiresAt: token.expiresAt,
    },
    beginCommit
  );
}

export function relayOrigin(value: string | undefined, test = process.env.NODE_ENV === 'test') {
  const address = value || 'https://relay.hyperneo.dev';
  if (!URL.canParse(address)) return;
  const url = new URL(address);
  const loopback = test && url.hostname === '127.0.0.1';
  if (url.username || url.password || address.replace(/\/$/, '') !== url.origin) return;
  if (url.protocol === 'https:' && (!url.port || loopback)) return url;
  if (loopback && url.protocol === 'http:') return url;
}

export const relayClientId = (value: string | undefined) => value?.trim() || 'hyperneo';

const accountPath = (directory: string) => join(directory, 'relay-account.json');

export class RelaySignInRequired extends Error {
  constructor() {
    super('Sign in to Relay with hyperneo remote login');
  }
}

async function readSavedAccount(directory: string) {
  try {
    return account.parse(JSON.parse(await readFile(accountPath(directory), 'utf8')));
  } catch (error) {
    if (
      error instanceof SyntaxError ||
      error instanceof z.ZodError ||
      (error as NodeJS.ErrnoException).code === 'ENOENT'
    ) {
      throw new RelaySignInRequired();
    }
    throw error;
  }
}

export const relayAccountSaved = (directory: string, origin: URL) =>
  readSavedAccount(directory).then(
    (stored) => stored.origin === origin.origin,
    () => false
  );

export async function readRelayAccount(directory: string, origin: URL, tokenFile?: string) {
  if (tokenFile) {
    const token = (await readFile(tokenFile, 'utf8')).trim();
    if (!token) throw new Error('Relay account token is empty');
    return token;
  }
  const stored = await readSavedAccount(directory);
  if (stored.origin !== origin.origin || stored.expiresAt <= Date.now()) {
    throw new RelaySignInRequired();
  }
  return stored.accessToken;
}

export async function saveRelayAccount(
  directory: string,
  stored: z.infer<typeof account>,
  beginCommit?: () => void
) {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const path = accountPath(directory);
  const staged = `${path}.${randomUUID()}`;
  await writeFile(staged, JSON.stringify(stored), { mode: 0o600, flag: 'wx', flush: true });
  try {
    beginCommit?.();
    await rename(staged, path);
  } catch (error) {
    await unlink(staged);
    throw error;
  }
}
