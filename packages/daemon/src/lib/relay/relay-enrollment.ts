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
import { access, link as linkFile, readFile, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import superpipe, { type PipelineAPI } from 'superpipe';
import { z } from 'zod';
import type { Database } from '../../storage/database.ts';
import {
  type RelayQrTarget,
  recordRelayQr,
} from '../../storage/repositories/relay-qr-repository.ts';
import { getDataDir } from '../data-dir.ts';
import { Logger } from '../logger.ts';
import { LOOPBACK_PEERS } from '../pairing/origin-host.ts';
import { minuteBudget } from '../pairing/pairing-limiter.ts';
import type { UpgradeIdentity } from '../pairing/upgrade-auth.ts';
import {
  readRelayAccount,
  relayAccountSaved,
  relayOrigin,
  RelaySignInRequired,
} from './relay-account.ts';
import { parseRelayBody, type RelayEndpointStatus, relayRefusal } from './relay-endpoint.ts';
import { createRelayReplySender } from './relay-notice.ts';
import { startRelayPairs } from './relay-pairs.ts';
import type { RelayTunnelHandlers } from './relay-phone.ts';

const log = new Logger('relay-enrollment');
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
    await linkFile(staged, path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  } finally {
    await unlink(staged);
  }
  return read();
}

type RelayAccess = { origin: URL; directory: string; token: string; signal?: AbortSignal };
type Endpoint = { e_id: string; e_signing_key: string; e_encryption_key: string };

function readIdentity(stored: { signing: string; encryption: string }) {
  const signing = createPrivateKey(stored.signing);
  const encryption = createPrivateKey(stored.encryption);
  const endpoint: Endpoint = {
    e_id: hash(keyBytes(signing)),
    e_signing_key: keyBytes(signing).toString('hex'),
    e_encryption_key: keyBytes(encryption).toString('hex'),
  };
  return { signing, encryption, endpoint };
}

const loadIdentity = (superpipe({})('relay.endpoint.load') as PipelineAPI)
  .input('path')
  .pipe(loadKeys, 'path', 'keys')
  .pipe(readIdentity, 'keys', 'identity')
  .endAsync('identity') as (path: string) => Promise<ReturnType<typeof readIdentity>>;

const endpointPath = (directory: string) => join(directory, 'relay-endpoint.json');

async function registerEndpoint(
  { signing, encryption, endpoint }: ReturnType<typeof readIdentity>,
  { origin, token, signal }: RelayAccess
): Promise<Endpoint> {
  const binding = Buffer.concat([Buffer.from('relay-v0/key-binding\0'), keyBytes(encryption)]);
  const response = await fetch(new URL('/v1/endpoints', origin), {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      signing_public_key: endpoint.e_signing_key,
      encryption_public_key: endpoint.e_encryption_key,
      key_binding_signature: sign(null, binding, signing).toString('hex'),
    }),
    redirect: 'error',
    signal: AbortSignal.any([AbortSignal.timeout(5_000), ...(signal ? [signal] : [])]),
  });
  if (!response.ok) throw new Error(`Relay request failed with status ${response.status}`);
  const registered = z.record(z.string(), z.unknown()).parse(await response.json());
  if (registered.endpoint_id !== endpoint.e_id)
    throw new Error('Relay returned a different endpoint');
  return endpoint;
}

export class RelayKeysUnusable extends Error {
  constructor(path: string, cause: unknown) {
    super(
      `The Relay keys in ${path} cannot be used. Restore or move that file, then run hyperneo remote login. Moving it means pairing Relay phones again.`,
      { cause }
    );
  }
}

const loadEndpointIdentity = ({ directory }: RelayAccess) => {
  const path = endpointPath(directory);
  return loadIdentity(path).catch((cause: unknown) => {
    throw new RelayKeysUnusable(path, cause);
  });
};

export const registerRelayEndpoint = (superpipe({})('relay.endpoint.register') as PipelineAPI)
  .input('access')
  .pipe(loadEndpointIdentity, 'access', 'identity')
  .pipe(registerEndpoint, ['identity', 'access'], 'endpoint')
  .endAsync('endpoint') as (access: RelayAccess) => Promise<Endpoint>;

export const RelayQrFieldsSchema = z.object({
  version: z.literal(1),
  core_url: z.string(),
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
    async (deviceId: string, issue: RelayInvitationIssuer | undefined) => {
      const invitation = await issue?.({ deviceId });
      return invitation ? { value: invitation } : { reason: 'relay_unavailable' };
    },
    ['relay', 'issue'],
    'result:relay'
  )
  .endAsync('relay') as (
  input: EnrollmentRequest,
  authenticate: AuthenticateDevice,
  issue: RelayInvitationIssuer | undefined,
  admit: ReturnType<typeof minuteBudget>
) => Promise<RelayQrFields | string>;

export function createRelayDeviceEnrollmentHandler(
  authenticate: AuthenticateDevice,
  issue: RelayInvitationIssuer | undefined
) {
  const admit = minuteBudget(5);
  return async (input: EnrollmentRequest) => {
    const relay = await issueToDevice(input, authenticate, issue, admit).catch((error: unknown) => {
      log.warn('Could not issue a Relay invitation', error);
      return error instanceof RelaySignInRequired ? 'relay_sign_in_required' : 'relay_unavailable';
    });
    const headers = { 'cache-control': 'no-store' };
    if (relay === 'enrollment_rate_limited')
      return Response.json(
        { error: relay },
        { status: 429, headers: { ...headers, 'retry-after': '60' } }
      );
    if (typeof relay === 'string')
      return Response.json(
        { error: relay },
        {
          status: ['relay_unavailable', 'relay_sign_in_required'].includes(relay) ? 503 : 403,
          headers,
        }
      );
    return Response.json({ relay }, { headers });
  };
}

type Link = {
  endpoint: Endpoint;
  pairs: ReturnType<typeof startRelayPairs>;
  sendReply: ReturnType<typeof createRelayReplySender>;
};
const joinCredential = z.object({ credential_id: z.string().regex(/^[a-f0-9]{64}$/) });
const ISSUE_MS = 10_000;

async function issueCredential({ pairs }: Link, r: Buffer, register: () => Promise<unknown>) {
  const signal = AbortSignal.timeout(ISSUE_MS);
  const redemptionHash = Buffer.from(hash(r), 'hex');
  const request = () => pairs.core.issueJoinCredential(redemptionHash)(signal);
  let reply = await request();
  if (relayRefusal(reply.body) === 'authentication_failed') {
    await register();
    reply = await request();
  }
  const issued = joinCredential.safeParse(parseRelayBody(reply.body));
  if (reply.status !== 201 || !issued.success)
    throw new Error(`Relay refused the join credential with status ${reply.status}`);
  if (pairs.status().state !== 'connected') void pairs.renew();
  return issued.data.credential_id;
}

function createRelayEnrollment(db: Database, directory: string) {
  const origin = relayOrigin(process.env.HYPERNEO_RELAY_ORIGIN);
  const tokenFile = process.env.HYPERNEO_RELAY_ACCOUNT_TOKEN_FILE;
  if (!origin) return;
  const accountToken = () => readRelayAccount(directory, origin, tokenFile);
  const path = endpointPath(directory);
  const host = origin.host;
  let launch: (() => Promise<Link>) | undefined;
  let link: Promise<Link> | undefined;
  const open = () => {
    if (!launch) throw new Error('Relay is not running');
    const opening = (link ??= launch());
    opening.catch(() => {
      if (link === opening) link = undefined;
    });
    return opening;
  };
  const opened = async () => link?.catch(() => undefined);
  let startFailed = false;
  const connectAccount = async () => {
    try {
      const { pairs } = await open();
      startFailed = false;
      if (pairs.status().state !== 'connected') await pairs.renew();
    } catch {
      startFailed = true;
    }
  };
  const issue = (superpipe({})('relay.qr.issue') as PipelineAPI)
    .input('target')
    .pipe(() => access(path).catch(accountToken), 'target', 'known')
    .pipe(() => open(), 'known', 'link')
    .pipe(
      async (link: Link): Promise<RelayQrFields> => {
        const r = randomBytes(32);
        const credential_id = await issueCredential(link, r, async () =>
          registerRelayEndpoint({ origin, directory, token: await accountToken() })
        );
        return {
          ...link.endpoint,
          version: 1,
          core_url: origin.origin,
          credential_id,
          r: r.toString('hex'),
          p: randomBytes(32).toString('hex'),
        };
      },
      'link',
      'issued'
    )
    .pipe(
      async (issued: RelayQrFields, { pairs }: Link, target: RelayQrTarget) => {
        const draft = { credential: issued.credential_id, psk: issued.p };
        const saved = await db.gateway.run(recordRelayQr, {
          host,
          target,
          ...draft,
          now: Date.now(),
        });
        if (saved) pairs.invite(draft);
        return saved ? issued : undefined;
      },
      ['issued', 'link', 'target'],
      'invitation'
    )
    .endAsync('invitation') as RelayInvitationIssuer;
  return {
    issue,
    origin,
    usesTokenFile: Boolean(tokenFile),
    async status(): Promise<RelayEndpointStatus> {
      if (!tokenFile && !(await relayAccountSaved(directory, origin)))
        return { state: 'signed-out' };
      if (startFailed)
        return { state: 'offline', lastError: 'Could not start the Relay connection.' };
      const status = (await opened())?.pairs.status() ?? { state: 'signed-out' };
      if (status.state !== 'signed-out') return status;
      return accountToken().then(
        () => ({
          state: 'offline',
          lastError: 'Pair a phone to register this daemon with Relay.',
        }),
        () => status
      );
    },
    registerAccount: (token: string, signal: AbortSignal) =>
      registerRelayEndpoint({ origin, directory, token, signal }),
    connectAccount,
    async sendReply(reply: Parameters<ReturnType<typeof createRelayReplySender>>[0]) {
      await (await opened())?.sendReply(reply);
    },
    start<T>(handlers: RelayTunnelHandlers<T>) {
      launch = async () => {
        const { signing, encryption, endpoint } = await loadIdentity(path);
        const pairs = startRelayPairs({
          db: db.gateway,
          directory,
          coreUrl: origin,
          signingKey: signing,
          staticSeed: encryption.export({ type: 'pkcs8', format: 'der' }).subarray(-32),
          handlers,
        });
        const sendReply = createRelayReplySender(
          db.gateway,
          host,
          Buffer.from(endpoint.e_id, 'hex'),
          encryption,
          pairs.notify
        );
        return { endpoint, pairs, sendReply };
      };
      void access(path).then(connectAccount, () => {});
    },
    stop() {
      launch = undefined;
      void opened().then((running) => running?.pairs.stop());
      link = undefined;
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
