import type { KeyObject } from 'node:crypto';
import { networkInterfaces } from 'node:os';
import { join } from 'node:path';
import { RelayCoreClient, RelayListStore, RelayRoutes, recoverLists } from 'hyperneo-relay';
import superpipe, { type PipelineAPI } from 'superpipe';
import { z } from 'zod';
import { emitStructuredLogEvent, Logger } from '../logger.ts';
import { openMeasuredRelaySocket } from './relay-socket-timing.ts';

const log = new Logger('relay-endpoint');
const RENEW_MS = 6 * 60 * 60_000;
const ATTEMPT_MS = 60_000;
const NETWORK_CHECK_MS = 1_000;
const certificateReply = z.object({ certificate: z.string().regex(/^(?:[0-9a-f]{2})+$/) });
const refusal = z.object({ code: z.string() });

type CoreReply = { status: number; body: Buffer };
export type RelayEndpointStatus =
  | { state: 'connecting' | 'connected' | 'signed-out' }
  | { state: 'offline' | 'retrying'; lastError: string };
type Renewal = { value: Buffer } | { reason: RelayEndpointStatus };
type RoutesOptions = NonNullable<ConstructorParameters<typeof RelayRoutes>[2]>;
export type RelayEndpointOptions = Pick<RoutesOptions, 'open' | 'onEnvelope'> & {
  directory: string;
  coreUrl: URL;
  signingKey: KeyObject;
  trust?: { trusted: readonly Uint8Array[]; snapshot: Uint8Array };
  onRoutes(routes: RelayRoutes): void | Promise<void>;
  network?: () => string;
};

export function parseRelayBody(body: Buffer): unknown {
  try {
    return JSON.parse(body.toString());
  } catch {
    return undefined;
  }
}

export const relayRefusal = (body: Buffer) => refusal.safeParse(parseRelayBody(body)).data?.code;

export function decideRenewal({ status, body }: CoreReply): Renewal {
  const issued = certificateReply.safeParse(parseRelayBody(body));
  if (status === 201 && issued.success)
    return { value: Buffer.from(issued.data.certificate, 'hex') };
  const code = relayRefusal(body) ?? `status ${status}`;
  if (code === 'authentication_failed') return { reason: { state: 'signed-out' } };
  if (code === 'revoked')
    return { reason: { state: 'offline', lastError: 'The Relay endpoint was revoked.' } };
  return { reason: { state: 'retrying', lastError: `Relay refused the certificate (${code}).` } };
}

function readNetwork() {
  return Object.values(networkInterfaces())
    .flatMap((all) => all ?? [])
    .filter(({ internal, address }) => !internal && !/^(fe80:|169\.254\.)/.test(address))
    .map(({ address }) => address)
    .sort()
    .join();
}

const requestCertificate = (superpipe({})('relay.certificate.renew') as PipelineAPI)
  .input(['store', 'core', 'signal'])
  .pipe(
    async (store: RelayListStore, core: RelayCoreClient, signal: AbortSignal) => {
      await recoverLists(store, { signal });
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

export function startRelayEndpoint(options: RelayEndpointOptions) {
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
  const readAddresses = options.network ?? readNetwork;
  let addresses = readAddresses();
  const watching = setInterval(() => {
    const next = readAddresses();
    if (next === addresses) return;
    addresses = next;
    if (next) routes?.networkReturned();
  }, NETWORK_CHECK_MS);
  watching.unref();

  function report(next: RelayEndpointStatus) {
    if (next.state !== status.state) {
      const lastError = 'lastError' in next ? next.lastError : undefined;
      emitStructuredLogEvent({
        level: lastError ? 'warn' : 'info',
        source: 'logger',
        module: 'hyperneo:daemon:relay-endpoint',
        args: [`Relay is ${next.state}`],
        metadata: { lastError },
      });
    }
    status = next;
  }

  function stop(final: RelayEndpointStatus = status) {
    report(final);
    lifetime.abort();
    clearTimeout(timer);
    clearInterval(watching);
    routes?.close();
  }

  async function openRoutes(certificate: Buffer) {
    const onRevoked = () =>
      stop({ state: 'offline', lastError: 'The Relay endpoint was revoked.' });
    const opened = new RelayRoutes(
      store,
      { certificate, key: signingKey },
      { core, open: open ?? openMeasuredRelaySocket, onEnvelope, onRevoked }
    );
    routes = opened;
    try {
      await onRoutes(opened);
    } catch (error) {
      opened.close();
      routes = undefined;
      throw error;
    }
    void core.resumePairReports(lifetime.signal).catch((error: unknown) => {
      if (!lifetime.signal.aborted) log.warn('Could not report a Relay pair', error);
    });
  }

  async function install(value: Buffer): Promise<Renewal> {
    try {
      if (routes) routes.renew(value);
      else await openRoutes(value);
    } catch (error) {
      log.warn('Could not use the renewed Relay certificate', error);
      const lastError = 'Could not use the renewed Relay certificate.';
      return { reason: { state: 'retrying', lastError } };
    }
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
    const renewal = 'value' in reply ? await install(reply.value) : reply;
    if (lifetime.signal.aborted) return;
    if ('value' in renewal) {
      failures = 0;
      report({ state: 'connected' });
    } else {
      if (renewal.reason.state === 'offline') return stop(renewal.reason);
      if (!routes) report(renewal.reason);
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
