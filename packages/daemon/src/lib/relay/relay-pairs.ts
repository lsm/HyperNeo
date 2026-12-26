import { invitePeer, type NewPair, type RelayRoutes, RelaySession } from 'hyperneo-relay';
import superpipe, { type PipelineAPI } from 'superpipe';
import type { DbGateway } from '../../storage/db-gateway/db-gateway.ts';
import {
  commitRelayQrPin,
  dropRelayPair,
  linkRelayPair,
  readLiveRelayQr,
  readRelayPin,
  saveRelayPeerCertificate,
} from '../../storage/repositories/relay-qr-repository.ts';
import { emitStructuredLogEvent, Logger } from '../logger.ts';
import { onDeviceRevoked } from '../pairing/upgrade-auth.ts';
import { type RelayEndpointOptions, startRelayEndpoint } from './relay-endpoint.ts';
import { createRelayTunnel, type RelayFlow, type RelayTunnelHandlers } from './relay-phone.ts';
import { createRelayRevoker, DENIED_PAIR_GRACE_MS } from './relay-revocations.ts';

const log = new Logger('relay-pairs');
const WINDOW_BYTES = 4 * 1024 * 1024;
const ACKNOWLEDGE_MS = 30_000;
const NOTICE_TTL_SECONDS = 3600;
const NODE_WAIT_LIMIT = 8;
const hex = (value: Uint8Array) => Buffer.from(value).toString('hex');
const bytes = (value: string) => Buffer.from(value, 'hex');
const peerOf = (record: Uint8Array) => hex(record.subarray(64, 96));

type Invitation = { credential: string; psk: string };
type Core = ReturnType<typeof startRelayEndpoint>['core'];
type Attach = ReturnType<typeof createRelayTunnel>['attach'];
type PhoneOptions = {
  routes: RelayRoutes;
  pair: NewPair;
  staticSeed: Uint8Array;
  attach: Attach;
  current: RelayFlow['current'];
  saveCertificate(certificate: Uint8Array): void;
  onStream(): void;
};
type Options<T> = Omit<RelayEndpointOptions, 'onRoutes' | 'onEnvelope'> & {
  db: DbGateway;
  staticSeed: Uint8Array;
  handlers: RelayTunnelHandlers<T>;
};

const savePair = (superpipe({})('relay.pair.save') as PipelineAPI)
  .input(['db', 'host', 'invitation', 'pair'])
  .pipe(
    (host: string, { credential }: Invitation, pair: NewPair) => ({
      host,
      credential,
      peerId: peerOf(pair.record),
      peerKey: hex(pair.peerKey),
      record: hex(pair.record),
      peerCertificate: hex(pair.peerCertificate),
      pairSecret: hex(pair.pairSecret),
      now: Date.now(),
    }),
    ['host', 'invitation', 'pair'],
    'pin'
  )
  .pipe(
    (db: DbGateway, pin: Parameters<typeof commitRelayQrPin.run>[1]) =>
      db.run(commitRelayQrPin, pin),
    ['db', 'pin'],
    'saved'
  )
  .endAsync('saved') as (
  db: DbGateway,
  host: string,
  invitation: Invitation,
  pair: NewPair
) => Promise<boolean>;

function openPhone(options: PhoneOptions) {
  const { routes, pair, staticSeed, attach, current, saveCertificate, onStream } = options;
  const id = peerOf(pair.record);
  let stopped = false;
  let end = (_reason: string) => {};
  let session: RelaySession;

  function open() {
    let ended = false;
    let phone: ReturnType<typeof connect>;
    const link = new RelaySession(routes, {
      record: pair.record,
      peerCertificate: pair.peerCertificate,
      peer: pair.peerKey,
      pairSecret: pair.pairSecret,
      staticSeed,
      savePeerCertificate(certificate) {
        pair.peerCertificate = certificate;
        saveCertificate(certificate);
      },
      onData: (chunk) => phone.receive(Buffer.from(chunk)),
      onRestart() {
        if (ended) return;
        phone.detach('stream_generation_changed');
        phone = connect();
        onStream();
      },
    });

    session = link;

    function connect() {
      let attached = true;
      let unacknowledged = 0;
      let lastAcknowledgment: number | undefined;
      let overdue: ReturnType<typeof setTimeout> | undefined;
      const close = () => {
        if (attached) void reopen('tunnel_closed');
      };
      const timeout = () => {
        if (attached) void reopen('acknowledgment_timeout');
      };
      const settled = (length: number) => {
        if (!attached) return;
        unacknowledged -= length;
        clearTimeout(overdue);
        overdue = unacknowledged ? setTimeout(timeout, ACKNOWLEDGE_MS) : undefined;
      };
      const peer = attach(id, {
        current,
        close,
        canWrite: () => unacknowledged <= WINDOW_BYTES,
        send(frame) {
          unacknowledged += frame.length;
          overdue ??= setTimeout(timeout, ACKNOWLEDGE_MS);
          return link.send(frame).then(
            () => {
              lastAcknowledgment = performance.now();
              settled(frame.length);
            },
            () => settled(frame.length)
          );
        },
      });
      return {
        receive: peer.receive,
        detach(reason: string) {
          if (!attached) return;
          emitStructuredLogEvent({
            level: 'info',
            source: 'logger',
            module: 'hyperneo:daemon:relay-pairs',
            args: ['Relay phone detached'],
            metadata: {
              reason,
              lastAcknowledgmentAgeMs:
                lastAcknowledgment === undefined
                  ? null
                  : Math.round(performance.now() - lastAcknowledgment),
              acknowledgmentTimeoutMs: ACKNOWLEDGE_MS,
            },
          });
          attached = false;
          clearTimeout(overdue);
          peer.close();
        },
      };
    }

    phone = connect();
    end = (reason) => {
      if (ended) return;
      ended = true;
      phone.detach(reason);
      link.close();
    };
  }

  async function reopen(reason: string) {
    end(reason);
    const pinned = await current().catch(() => true);
    if (pinned && !stopped) open();
  }

  open();
  return {
    peerId: id,
    notify: (core: Core, sealed: Uint8Array) =>
      session.notify(core, {
        message: new Uint8Array(),
        sealed,
        storeTtl: NOTICE_TTL_SECONDS,
        wake: true,
      })(),
    close() {
      stopped = true;
      end('stopped');
    },
  };
}

export function startRelayPairs<T>({ db, staticSeed, handlers, ...endpointOptions }: Options<T>) {
  const { host } = endpointOptions.coreUrl;
  const { attach } = createRelayTunnel(handlers);
  const invitations = new Map<string, ReturnType<typeof invitePeer>>();
  const phones = new Map<string, ReturnType<typeof openPhone>>();
  const lifetime = new AbortController();
  let routes: RelayRoutes | undefined;

  function reset() {
    for (const invitation of invitations.values()) invitation.close();
    for (const phone of phones.values()) phone.close();
    invitations.clear();
    phones.clear();
  }

  function endInvitation(credential: string) {
    invitations.get(credential)?.close();
    invitations.delete(credential);
  }

  function connect(opened: RelayRoutes, credential: string, pair: NewPair) {
    const peerId = peerOf(pair.record);
    let linked: Promise<unknown> = Promise.resolve();
    phones.get(credential)?.close();
    phones.set(
      credential,
      openPhone({
        routes: opened,
        pair,
        staticSeed,
        attach,
        onStream() {
          endInvitation(credential);
          linked = db.run(linkRelayPair, credential);
          linked.then(revokePeers, (error: unknown) =>
            log.warn('Could not link a Relay pair', error)
          );
        },
        async current() {
          await linked;
          const pin = await db.run(readRelayPin, { host, peerId, now: Date.now() });
          if (pin?.credential !== credential || pin.peerKey !== hex(pair.peerKey)) return;
          const { deviceId, target } = pin;
          return { host, credential: bytes(credential), peer: pair.peerKey, deviceId, target };
        },
        saveCertificate(certificate) {
          void db
            .run(saveRelayPeerCertificate, { credential, certificate: hex(certificate) })
            .catch((error: unknown) => log.warn('Could not save a Relay certificate', error));
        },
      })
    );
    void endpoint.core.reportPair(pair.record, lifetime.signal).catch((error: unknown) => {
      if (!lifetime.signal.aborted) log.warn('Could not report a Relay pair', error);
    });
  }

  function invite(invitation: Invitation) {
    const { credential, psk } = invitation;
    const opened = routes;
    if (!opened || invitations.has(credential)) return;
    const waiting = [...invitations.keys()].filter((id) => !phones.has(id));
    for (const oldest of waiting.slice(0, 1 - NODE_WAIT_LIMIT)) endInvitation(oldest);
    const inviting = invitePeer({
      routes: opened,
      credentialId: bytes(credential),
      psk: bytes(psk),
      staticSeed,
      async onPaired(pair) {
        if (!(await savePair(db, host, invitation, pair))) {
          endInvitation(credential);
          throw new Error('The Relay invitation is no longer valid');
        }
        setImmediate(() => {
          if (invitations.get(credential) === inviting) connect(opened, credential, pair);
        });
      },
      onFailed(code, cause) {
        log.warn(`Relay pairing failed: ${code}`, cause ?? '');
        endInvitation(credential);
        void db
          .run(dropRelayPair, credential)
          .catch((error: unknown) => log.warn('Could not drop an expired Relay pair', error));
      },
    });
    invitations.set(credential, inviting);
  }

  const endpoint = startRelayEndpoint({
    ...endpointOptions,
    onEnvelope(node, envelope) {
      for (const invitation of invitations.values()) if (invitation.receive(node, envelope)) return;
    },
    async onRoutes(opened) {
      reset();
      routes = opened;
      const joins = await db.run(readLiveRelayQr, { host, now: Date.now() });
      if (lifetime.signal.aborted) return;
      for (const join of joins) {
        const { credential_id: credential, psk, record, peer_key, peer_certificate } = join;
        try {
          if (psk) invite({ credential, psk });
          else if (record && peer_key && peer_certificate && join.pair_secret)
            connect(opened, credential, {
              record: bytes(record),
              peerKey: bytes(peer_key),
              peerCertificate: bytes(peer_certificate),
              pairSecret: bytes(join.pair_secret),
            });
        } catch (error) {
          log.warn('Could not open a saved Relay pair', error);
        }
      }
      void revokePeers();
    },
  });
  const revokePeers = createRelayRevoker({
    db,
    host,
    core: endpoint.core,
    signal: lifetime.signal,
    closePeer(peerId) {
      for (const [credential, phone] of phones) {
        if (phone.peerId !== peerId) continue;
        endInvitation(credential);
        phones.delete(credential);
        phone.close();
      }
    },
  });
  const unsubscribe = onDeviceRevoked(() => {
    if (routes) void revokePeers();
  });
  const retiring = setInterval(() => {
    if (routes) void revokePeers();
  }, DENIED_PAIR_GRACE_MS);
  retiring.unref();

  return {
    core: endpoint.core,
    renew: endpoint.renew,
    status: endpoint.status,
    invite,
    notify: (credential: string, sealed: Uint8Array) =>
      phones.get(credential)?.notify(endpoint.core, sealed),
    stop() {
      unsubscribe();
      clearInterval(retiring);
      lifetime.abort();
      reset();
      endpoint.stop();
    },
  };
}
