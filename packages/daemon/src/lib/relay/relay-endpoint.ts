import type { KeyObject } from 'node:crypto';
import { join } from 'node:path';
import {
  coreRequest,
  RelayCoreClient,
  RelayListStore,
  RelayRoutes,
  recoverLists,
} from 'hyperneo-relay';
import superpipe, { type PipelineAPI } from 'superpipe';
import { z } from 'zod';
import { Logger } from '../logger.ts';

const log = new Logger('relay-endpoint');
const RENEW_MS = 6 * 60 * 60_000;
const ATTEMPT_MS = 60_000;
const certificateReply = z.object({ certificate: z.string().regex(/^(?:[0-9a-f]{2})+$/) });
const listsReply = z.object({ revocation_list: z.string().regex(/^(?:[0-9a-f]{2})+$/) });
const refusal = z.object({ code: z.string() });

type CoreReply = { status: number; body: Buffer };
type RelayEndpointStatus =
  | { state: 'connecting' | 'connected' | 'signed-out' }
  | { state: 'offline' | 'retrying'; lastError: string };
type Renewal = { value: Buffer } | { reason: RelayEndpointStatus };
type RoutesOptions = NonNullable<ConstructorParameters<typeof RelayRoutes>[2]>;
type Options = Pick<RoutesOptions, 'open' | 'onEnvelope'> & {
  directory: string;
  coreUrl: URL;
  signingKey: KeyObject;
  trust?: { trusted: readonly Uint8Array[]; snapshot: Uint8Array };
  onRoutes(routes: RelayRoutes): void;
};

function parseBody(body: Buffer): unknown {
  try {
    return JSON.parse(body.toString());
  } catch {
    return undefined;
  }
}

export function decideRenewal({ status, body }: CoreReply): Renewal {
  const reply = parseBody(body);
  const issued = certificateReply.safeParse(reply);
  if (status === 201 && issued.success)
    return { value: Buffer.from(issued.data.certificate, 'hex') };
  const code = refusal.safeParse(reply).data?.code ?? `status ${status}`;
  if (code === 'authentication_failed') return { reason: { state: 'signed-out' } };
  if (code === 'revoked')
    return { reason: { state: 'offline', lastError: 'The Relay endpoint was revoked.' } };
  return { reason: { state: 'retrying', lastError: `Relay refused the certificate (${code}).` } };
}

async function ensureRevocations(store: RelayListStore, signal: AbortSignal) {
  if (store.signedLists.revocations) return;
  const { body } = await coreRequest(store, { path: '/v1/lists' }, signal);
  store.updateRevocations(Buffer.from(listsReply.parse(parseBody(body)).revocation_list, 'hex'));
}

const requestCertificate = (superpipe({})('relay.certificate.renew') as PipelineAPI)
  .input(['store', 'core', 'signal'])
  .pipe(
    async (store: RelayListStore, core: RelayCoreClient, signal: AbortSignal) => {
      await recoverLists(store, { signal });
      await ensureRevocations(store, signal);
      return core.renewCertificate()(signal);
    },
    ['store', 'core', 'signal'],
    'reply'
  )
  .pipe(decideRenewal, 'reply', 'renewal')
  .endAsync('renewal') as (
  store: RelayListStore,
  core: RelayCoreClient,
  signal: AbortSignal
) => Promise<Renewal>;

export function startRelayEndpoint(options: Options) {
  const { coreUrl, signingKey, trust, open, onEnvelope, onRoutes } = options;
  const directory = join(options.directory, 'relay');
  const store = new RelayListStore(join(directory, 'lists'), { ...trust, coreUrl: coreUrl.origin });
  const core = new RelayCoreClient(store, signingKey, directory);
  const lifetime = new AbortController();
  let status: RelayEndpointStatus = { state: 'connecting' };
  let routes: RelayRoutes | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let failures = 0;
  let renewing = Promise.resolve();

  function stop(final: RelayEndpointStatus = status) {
    status = final;
    lifetime.abort();
    clearTimeout(timer);
    routes?.close();
  }

  function openRoutes(certificate: Buffer) {
    const onRevoked = () =>
      stop({ state: 'offline', lastError: 'The Relay endpoint was revoked.' });
    routes = new RelayRoutes(
      store,
      { certificate, key: signingKey },
      { core, open, onEnvelope, onRevoked }
    );
    try {
      onRoutes(routes);
    } catch (error) {
      routes.close();
      routes = undefined;
      throw error;
    }
    void core.resumePairReports(lifetime.signal).catch((error: unknown) => {
      if (!lifetime.signal.aborted) log.warn('Could not report a Relay pair', error);
    });
  }

  function install(value: Buffer): Renewal {
    try {
      if (routes) routes.renew(value);
      else openRoutes(value);
    } catch (error) {
      log.warn('Could not use the renewed Relay certificate', error);
      const lastError = 'Could not use the renewed Relay certificate.';
      return { reason: { state: 'retrying', lastError } };
    }
    failures = 0;
    status = { state: 'connected' };
    return { value };
  }

  async function attempt() {
    if (lifetime.signal.aborted) return;
    clearTimeout(timer);
    const signal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(ATTEMPT_MS)]);
    const reply = await requestCertificate(store, core, signal).catch((error: unknown): Renewal => {
      log.debug('Relay certificate attempt failed', error);
      return { reason: { state: 'retrying', lastError: 'Relay is unreachable.' } };
    });
    if (lifetime.signal.aborted) return;
    const renewal = 'value' in reply ? install(reply.value) : reply;
    if ('reason' in renewal) {
      if (renewal.reason.state === 'offline') return stop(renewal.reason);
      if (!routes) status = renewal.reason;
    }
    if (status.state === 'signed-out') return;
    const delay = 'value' in renewal ? RENEW_MS : Math.min(60_000, 1000 * 2 ** failures++);
    timer = setTimeout(renew, delay);
  }

  function renew() {
    renewing = renewing.then(attempt);
    return renewing;
  }

  void renew();
  return { store, core, renew, status: () => status, stop: () => stop() };
}
