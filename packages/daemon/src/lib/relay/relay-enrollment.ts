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
import {
  type RelayQrTarget,
  recordRelayQr,
} from '../../storage/repositories/relay-qr-repository.ts';
import { getDataDir } from '../data-dir.ts';
import { LOOPBACK_PEERS } from '../pairing/origin-host.ts';
import { minuteBudget } from '../pairing/pairing-limiter.ts';
import type { UpgradeIdentity } from '../pairing/upgrade-auth.ts';
import { readRelayAccount, relayOrigin } from './relay-account.ts';
import type { RelayLinkStatus } from './relay-link.ts';
import type { RelayTunnelHandlers } from './relay-phone.ts';
import { createRelayReplySender } from './relay-notice.ts';
import { startRelayRedemption } from './relay-redemption.ts';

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
export type RelayInvitationIssuer = (target: RelayQrTarget) => Promise<RelayQrFields | undefined>;

type EnrollmentRequest = {
  request: Request;
  peer: string | null;
  allowedHosts: readonly string[];
};
type AuthenticateDevice = (
  request: Request,
  peer: string | null
) => Promise<UpgradeIdentity | null>;

function judgeEnrollmentTransport({ request, peer, allowedHosts }: EnrollmentRequest) {
  const host = request.headers.get('host');
  const proxyOrigin = host && URL.canParse(`https://${host}`) ? new URL(`https://${host}`) : null;
  const origin = request.headers.get('origin');
  return (
    peer !== null &&
    LOOPBACK_PEERS.includes(peer) &&
    request.headers.get('x-forwarded-proto') === 'https' &&
    proxyOrigin !== null &&
    proxyOrigin.host === host?.toLowerCase().replace(/:443$/, '') &&
    allowedHosts.some((name) => name.toLowerCase() === proxyOrigin.hostname) &&
    (origin === null || origin === proxyOrigin.origin) &&
    /^Bearer\s+\S+$/i.test(request.headers.get('authorization') ?? '')
  );
}

const issueToDevice = (superpipe({})('relay.device.issue') as PipelineAPI)
  .input(['input', 'authenticate', 'issue', 'admit'])
  .pipe(
    (input: EnrollmentRequest) =>
      judgeEnrollmentTransport(input) ? { value: input } : { reason: 'https_device_required' },
    'input',
    'result:relay'
  )
  .pipe(
    async ({ request, peer }: EnrollmentRequest, authenticate: AuthenticateDevice) => {
      const identity = await authenticate(request, peer);
      return identity?.kind === 'human' && !identity.deviceId.startsWith('local-rpc:')
        ? { value: identity.deviceId }
        : { reason: 'paired_device_required' };
    },
    ['relay', 'authenticate'],
    'result:relay'
  )
  .pipe(
    (deviceId: string, admit: ReturnType<typeof minuteBudget>) =>
      admit(deviceId, Date.now()) ? { value: deviceId } : { reason: 'enrollment_rate_limited' },
    ['relay', 'admit'],
    'result:relay'
  )
  .pipe(
    (deviceId: string, issue: RelayInvitationIssuer | undefined) => issue?.({ deviceId }),
    ['relay', 'issue'],
    'relay'
  )
  .endAsync('relay') as (
  input: EnrollmentRequest,
  authenticate: AuthenticateDevice,
  issue: RelayInvitationIssuer | undefined,
  admit: ReturnType<typeof minuteBudget>
) => Promise<RelayQrFields | undefined | string>;

export function createRelayDeviceEnrollmentHandler(
  authenticate: AuthenticateDevice,
  issue: RelayInvitationIssuer | undefined
) {
  const admit = minuteBudget(5);
  return async (input: EnrollmentRequest) => {
    const relay = await issueToDevice(input, authenticate, issue, admit).catch(() => undefined);
    const headers = { 'cache-control': 'no-store' };
    if (relay === 'enrollment_rate_limited')
      return Response.json(
        { error: relay },
        { status: 429, headers: { ...headers, 'retry-after': '60' } }
      );
    if (typeof relay === 'string') return Response.json({ error: relay }, { status: 403, headers });
    if (!relay) return Response.json({ error: 'relay_unavailable' }, { status: 503, headers });
    return Response.json({ relay }, { headers });
  };
}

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

function createRelayEnrollment(db: Database, directory: string) {
  const origin = relayOrigin(process.env.HYPERNEO_RELAY_ORIGIN);
  const tokenFile = process.env.HYPERNEO_RELAY_ACCOUNT_TOKEN_FILE;
  if (!origin) return;
  const accountToken = () => readRelayAccount(directory, origin, tokenFile);
  const postWithToken = async (path: string, body: object, token: string, signal?: AbortSignal) => {
    const response = await fetch(new URL(path, origin), {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
      redirect: 'error',
      signal: AbortSignal.any([AbortSignal.timeout(5_000), ...(signal ? [signal] : [])]),
    });
    if (!response.ok) throw new Error(`Relay request failed with status ${response.status}`);
    return z.record(z.string(), z.unknown()).parse(await response.json());
  };
  const post: Post = async (path, body) => postWithToken(path, body, await accountToken());
  const path = join(directory, 'relay-endpoint.json');
  const host = origin.host;
  const registerAccount = (superpipe({})('relay.endpoint.register') as PipelineAPI)
    .input('post')
    .pipe((request: Post) => registerEndpoint(request, path), 'post', 'endpoint')
    .endAsync('endpoint') as (request: Post) => Promise<Endpoint>;
  const revoke = (superpipe({})('relay.endpoint.revoke') as PipelineAPI)
    .input('peerId')
    .pipe((peerId: string) => ({ endpoint_id: peerId }), 'peerId', 'body')
    .pipe((body: object) => post('/v1/endpoints/revoke', body), 'body', 'ack')
    .pipe(
      (ack: Record<string, unknown>, peerId: string) =>
        ack.type === 'revoked' && ack.endpoint_id === peerId,
      ['ack', 'peerId'],
      'revoked'
    )
    .endAsync('revoked') as (peerId: string) => Promise<boolean>;
  let enabled = false;
  let linkStatus: RelayLinkStatus = { state: 'connecting' };
  let activeLink: ReturnType<typeof startRelayRedemption> | undefined;
  let sendReply: ReturnType<typeof createRelayReplySender> | undefined;
  let connect: (() => Promise<void>) | undefined;
  const canOpenLink = () => enabled && (!activeLink || activeLink.isStopped());
  const openLink = async <T>(handlers: RelayTunnelHandlers<T>) => {
    if (!canOpenLink()) return;
    const text = await readFile(path, 'utf8');
    if (!canOpenLink()) return;
    const stored = JSON.parse(text);
    const signingKey = createPrivateKey(stored.signing);
    const encryptionKey = createPrivateKey(stored.encryption);
    const staticSeed = encryptionKey.export({ type: 'pkcs8', format: 'der' });
    const endpoint = Buffer.from(hash(keyBytes(signingKey)), 'hex');
    activeLink?.stop();
    activeLink = startRelayRedemption(
      db.gateway,
      origin,
      {
        endpoint,
        signingKey,
        staticSeed: staticSeed.subarray(-32),
        onStatus: (status: RelayLinkStatus) => {
          linkStatus = status;
        },
      },
      revoke,
      handlers
    );
    sendReply = createRelayReplySender(
      db.gateway,
      host,
      endpoint,
      encryptionKey,
      activeLink.notify
    );
  };
  let endpoint: Promise<Endpoint> | undefined;
  const register = () =>
    (endpoint ??= registerAccount(post).catch((error: unknown) => {
      endpoint = undefined;
      throw error;
    }));
  const issue = (superpipe({})('relay.qr.issue') as PipelineAPI)
    .input('target')
    .pipe(register, 'target', 'endpoint')
    .pipe(
      async (endpoint: Endpoint, target: RelayQrTarget) => {
        const invitation = await issueInvitation(endpoint, post, host);
        const saved = await db.gateway.run(recordRelayQr, {
          host,
          target,
          credential: invitation.credential_id,
          psk: invitation.p,
          now: Date.now(),
        });
        if (saved) await connect?.();
        return saved ? invitation : undefined;
      },
      ['endpoint', 'target'],
      'invitation'
    )
    .endAsync('invitation') as RelayInvitationIssuer;
  return {
    issue,
    origin,
    usesTokenFile: Boolean(tokenFile),
    async status() {
      const signedIn = await accountToken().then(
        () => true,
        () => false
      );
      return { signedIn, link: linkStatus };
    },
    async registerAccount(token: string, signal: AbortSignal) {
      return registerAccount((route, body) => postWithToken(route, body, token, signal));
    },
    async connectAccount() {
      await connect?.().catch(() => {
        linkStatus = { state: 'offline', lastError: 'Could not start the Relay connection.' };
      });
    },
    sendReply: (conversationId: string) => sendReply?.(conversationId),
    start<T>(handlers: RelayTunnelHandlers<T>) {
      enabled = true;
      connect = () => openLink(handlers);
      void connect().catch((error: NodeJS.ErrnoException) => {
        linkStatus =
          error.code === 'ENOENT'
            ? { state: 'offline', lastError: 'Pair a phone to register this daemon with Relay.' }
            : { state: 'offline', lastError: 'Could not start the Relay connection.' };
      });
    },
    stop() {
      enabled = false;
      connect = undefined;
      activeLink?.stop();
      activeLink = undefined;
      sendReply = undefined;
    },
  };
}

const enrollments = new WeakMap<Database, NonNullable<ReturnType<typeof createRelayEnrollment>>>();

export function relayEnrollmentFor(db: Database) {
  const existing = enrollments.get(db);
  if (existing) return existing;
  const enrollment = createRelayEnrollment(db, getDataDir());
  if (enrollment) enrollments.set(db, enrollment);
  return enrollment;
}
