import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  randomBytes,
  randomUUID,
  sign,
  type KeyObject,
} from 'node:crypto';
import { link, readFile, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import superpipe, { type PipelineAPI } from 'superpipe';
import { z } from 'zod';
import type { Database } from '../../storage/database.ts';
import { getDataDir } from '../data-dir.ts';

const keyBytes = (privateKey: KeyObject) =>
  createPublicKey(privateKey).export({ type: 'spki', format: 'der' }).subarray(-32);
const hash = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

async function loadKeys(path: string): Promise<{ signing: string; encryption: string }> {
  const read = async () => JSON.parse(await readFile(path, 'utf8'));
  try {
    return await read();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  const pem = (key: KeyObject) => key.export({ format: 'pem', type: 'pkcs8' });
  const keys = {
    signing: pem(generateKeyPairSync('ed25519').privateKey),
    encryption: pem(generateKeyPairSync('x25519').privateKey),
  };
  const staged = `${path}.${randomUUID()}`;
  await writeFile(staged, JSON.stringify(keys), {
    mode: 0o600,
    flag: 'wx',
    flush: true,
  });
  try {
    await link(staged, path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  } finally {
    await unlink(staged);
  }
  return read();
}

function relayOrigin(value: string | undefined) {
  if (!value || !URL.canParse(value)) return;
  const url = new URL(value);
  const testLoopback = process.env.NODE_ENV === 'test' && url.hostname === '127.0.0.1';
  if (url.username || url.password || value.replace(/\/$/, '') !== url.origin) return;
  if ((url.protocol === 'https:' && !url.port) || (testLoopback && url.protocol === 'http:'))
    return url;
}

type Post = (path: string, body: object) => Promise<Record<string, unknown>>;
type Endpoint = { e_id: string; e_signing_key: string; e_encryption_key: string };

async function registerEndpoint(post: Post, path: string): Promise<Endpoint> {
  const stored = await loadKeys(path);
  const signing = createPrivateKey(stored.signing);
  const signingKey = keyBytes(signing);
  const encryptionKey = keyBytes(createPrivateKey(stored.encryption));
  const binding = Buffer.concat([Buffer.from('relay-v0/key-binding\0'), encryptionKey]);
  const e_signing_key = signingKey.toString('hex');
  const e_encryption_key = encryptionKey.toString('hex');
  const registered = await post('/v1/endpoints', {
    signing_public_key: e_signing_key,
    encryption_public_key: e_encryption_key,
    key_binding_signature: sign(null, binding, signing).toString('hex'),
  });
  const e_id = hash(signingKey);
  if (registered.endpoint_id !== e_id) throw new Error('Relay returned a different endpoint');
  return { e_id, e_signing_key, e_encryption_key };
}

export const RelayQrFieldsSchema = z.object({
  version: z.literal(0),
  relay_host: z.string(),
  e_id: z.string(),
  e_signing_key: z.string(),
  e_encryption_key: z.string(),
  credential_id: z.string(),
  r: z.string(),
  p: z.string(),
});

export type RelayQrFields = z.infer<typeof RelayQrFieldsSchema>;
export type RelayInvitationIssuer = () => Promise<RelayQrFields>;

async function issueInvitation(
  endpoint: Endpoint,
  post: Post,
  host: string
): Promise<RelayQrFields> {
  const r = randomBytes(32);
  const { credential_id } = await post('/v1/join-credentials', {
    endpoint_id: endpoint.e_id,
    redemption_hash: hash(r),
  });
  if (typeof credential_id !== 'string' || !/^[a-f0-9]{64}$/.test(credential_id))
    throw new Error('Relay returned an invalid join credential');
  return {
    ...endpoint,
    version: 0,
    relay_host: host,
    credential_id,
    r: r.toString('hex'),
    p: randomBytes(32).toString('hex'),
  };
}

function createRelayEnrollment(directory: string): RelayInvitationIssuer | undefined {
  const origin = relayOrigin(process.env.HYPERNEO_RELAY_ORIGIN);
  const tokenFile = process.env.HYPERNEO_RELAY_ACCOUNT_TOKEN_FILE;
  if (!origin || !tokenFile) return;
  const post: Post = async (path, body) => {
    const token = (await readFile(tokenFile, 'utf8')).trim();
    if (!token) throw new Error('Relay account token is empty');
    const response = await fetch(new URL(path, origin), {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
      redirect: 'error',
      signal: AbortSignal.timeout(5_000),
    });
    if (!response.ok) throw new Error(`Relay request failed with status ${response.status}`);
    return z.record(z.string(), z.unknown()).parse(await response.json());
  };
  const path = join(directory, 'relay-endpoint.json');
  let endpoint: Promise<Endpoint> | undefined;
  const register = () =>
    (endpoint ??= registerEndpoint(post, path).catch((error: unknown) => {
      endpoint = undefined;
      throw error;
    }));
  const issue = (superpipe({})('relay.qr.issue') as PipelineAPI)
    .input('host')
    .pipe(register, 'host', 'endpoint')
    .pipe(
      (endpoint: Endpoint, host: string) => issueInvitation(endpoint, post, host),
      ['endpoint', 'host'],
      'invitation'
    )
    .endAsync('invitation') as (host: string) => Promise<RelayQrFields>;
  return () => issue(origin.host);
}

const enrollments = new WeakMap<Database, RelayInvitationIssuer>();

export function relayEnrollmentFor(db: Database): RelayInvitationIssuer | undefined {
  const existing = enrollments.get(db);
  if (existing) return existing;
  const enrollment = createRelayEnrollment(getDataDir());
  if (enrollment) enrollments.set(db, enrollment);
  return enrollment;
}
