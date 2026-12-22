import type { KeyObject } from 'node:crypto';
import { replyPair } from 'hyperneo-relay';
import superpipe, { type PipelineAPI } from 'superpipe';
import { z } from 'zod';
import type { DbGateway } from '../../storage/db-gateway/db-gateway.ts';
import {
  acknowledgeRelayRevocation,
  commitRelayQrPin,
  RELAY_QR_LIMIT,
  readLiveRelayQr,
  readRelayPin,
  readRelayRevocations,
} from '../../storage/repositories/relay-qr-repository.ts';
import { Logger } from '../logger.ts';
import { onDeviceRevoked } from '../pairing/upgrade-auth.ts';
import type { RelayLinkStatus } from './relay-link.ts';
import { type RelayTunnelHandlers, startRelayTunnel } from './relay-phone.ts';
import { relayEnvelope } from './relay-wire.ts';

type Responder = Awaited<ReturnType<typeof replyPair>>;
type Material = {
  endpoint: Buffer;
  signingKey: KeyObject;
  staticSeed: Buffer;
  onStatus?: (status: RelayLinkStatus) => void;
};
type Attempt = {
  body: Buffer;
  timer: ReturnType<typeof setTimeout>;
  confirmation: PromiseWithResolvers<Buffer | null>;
  started: boolean;
};
type Confirmation = {
  credential: string;
  peerId: string;
  responder: Responder;
  body: Buffer;
  deviceInvitation: boolean;
};
type Invitation = { secret: string; deviceInvitation: boolean };
const pendingRecord = z.object({
  type: z.literal('pair_pending'),
  record: z.string().regex(/^[0-9a-f]{320}$/),
});
const log = new Logger('relay-redemption');
const REVOCATION_RETRY_MS = 5_000;

function confirmPeer({ credential, peerId, responder, body, deviceInvitation }: Confirmation) {
  try {
    const { peer, signature } = responder.confirm(body);
    return {
      value: {
        credential,
        peerId,
        peerKey: peer.toString('hex'),
        signature: signature.toString('hex'),
        deviceInvitation,
      },
    };
  } catch {
    return { reason: false };
  }
}

export function startRelayRedemption<T>(
  db: DbGateway,
  origin: URL,
  material: Material,
  revoke: (peerId: string) => Promise<boolean>,
  handlers: RelayTunnelHandlers<T>
) {
  const { endpoint, signingKey, staticSeed } = material;
  const host = origin.host;
  const socketUrl = new URL('/v1/connect', origin);
  socketUrl.protocol = origin.protocol === 'https:' ? 'wss:' : 'ws:';
  let activateOnLink: ((credential: string, peer: string, signature: string) => void) | undefined;
  let draining = false;
  let dirty = false;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  function flushRevocations() {
    dirty = true;
    if (draining || !activateOnLink) return;
    clearTimeout(retryTimer);
    draining = true;
    dirty = false;
    void (async () => {
      let retry = false;
      for (const { peerId } of await db.run(readRelayRevocations, host)) {
        if (!activateOnLink) break;
        stop.closePeer(peerId);
        if (await revoke(peerId).catch(() => false)) {
          await db.run(acknowledgeRelayRevocation, { host, peerId });
        } else {
          retry = true;
        }
      }
      return retry;
    })()
      .catch(() => {
        log.warn('Could not drain relay revocations');
        return true;
      })
      .then((retry) => {
        draining = false;
        if (!activateOnLink) return;
        if (dirty) flushRevocations();
        else if (retry) retryTimer = setTimeout(flushRevocations, REVOCATION_RETRY_MS);
      });
  }
  const unsubscribe = onDeviceRevoked(flushRevocations);
  const stop = startRelayTunnel({
    ...material,
    ...handlers,
    async pin(peerId) {
      const row = await db.run(readRelayPin, { host, peerId, now: Date.now() });
      return row
        ? {
            host,
            credential: Buffer.from(row.credential, 'hex'),
            peer: Buffer.from(row.peerKey, 'hex'),
            deviceId: row.deviceId,
            target: row.target,
          }
        : undefined;
    },
    dial: () => new WebSocket(socketUrl),
    pairing(send) {
      const attempts = new Map<string, Attempt>();
      const invitations = new Map<string, Invitation>();
      let scan: Promise<void> | undefined;
      let closed = false;
      const activate = (credential: string, peer: string, signature: string) =>
        send(
          JSON.stringify({
            type: 'activate_pair',
            credential_id: credential,
            p_id: peer,
            e_signature: signature,
          })
        );
      const redeem = (superpipe({})('relay.pair.redeem') as PipelineAPI)
        .input('confirmation')
        .pipe(
          (confirmation: Confirmation) =>
            confirmation.body.length === 176 ? { value: confirmation } : { reason: false },
          'confirmation',
          'result:pin'
        )
        .pipe(confirmPeer, 'pin', 'result:pin')
        .pipe(
          async (pin: NonNullable<ReturnType<typeof confirmPeer>['value']>) => {
            const saved = await db.run(commitRelayQrPin, { ...pin, host, now: Date.now() });
            if (saved) activateOnLink?.(pin.credential, pin.peerId, pin.signature);
            if (pin.deviceInvitation) flushRevocations();
            return saved;
          },
          'pin',
          'pin'
        )
        .endAsync('pin') as (confirmation: Confirmation) => Promise<boolean>;

      function discard(id: string, attempt = attempts.get(id)) {
        if (!attempt || attempts.get(id) !== attempt) return;
        attempts.delete(id);
        clearTimeout(attempt.timer);
        attempt.confirmation.resolve(null);
        if (!attempts.size) invitations.clear();
      }

      async function reply(record: string) {
        const credential = record.slice(0, 64);
        const peerId = record.slice(128, 192);
        const attempt = attempts.get(peerId);
        const invitation = invitations.get(credential);
        if (
          !attempt ||
          attempt.started ||
          !invitation ||
          record.slice(64, 128) !== endpoint.toString('hex')
        )
          return;
        attempt.started = true;
        const peer = Buffer.from(peerId, 'hex');
        invitations.delete(credential);
        const responder = await replyPair(
          {
            pair: [Buffer.from(credential, 'hex'), endpoint, peer],
            staticSeed,
            signingKey,
            psk: Buffer.from(invitation.secret, 'hex'),
            pendingSignature: Buffer.from(record.slice(192), 'hex'),
          },
          attempt.body
        ).catch(() => undefined);
        try {
          if (!responder || attempts.get(peerId) !== attempt) return;
          send(relayEnvelope(endpoint, peer, 1, responder.message2));
          const body = await attempt.confirmation.promise;
          if (body)
            await redeem({
              credential,
              peerId,
              responder,
              body,
              deviceInvitation: invitation.deviceInvitation,
            });
        } finally {
          responder?.close();
          discard(peerId, attempt);
        }
      }

      function lookUp(recover: boolean) {
        scan ??= db
          .run(readLiveRelayQr, { host, now: Date.now() })
          .then((joins) => {
            if (closed) return;
            invitations.clear();
            for (const join of joins) {
              if (join.psk && attempts.size) {
                invitations.set(join.credential_id, {
                  secret: join.psk,
                  deviceInvitation: join.device_id !== null,
                });
                send(JSON.stringify({ type: 'get_pair', credential_id: join.credential_id }));
              } else if (recover && join.peer_id && join.signature) {
                activate(join.credential_id, join.peer_id, join.signature);
              }
            }
          })
          .catch(() => log.warn('Could not read relay QR invitations'))
          .finally(() => {
            scan = undefined;
          });
      }

      return {
        ready() {
          activateOnLink = activate;
          flushRevocations();
          lookUp(true);
        },
        control(message) {
          const parsed = pendingRecord.safeParse(message);
          if (parsed.success)
            void reply(parsed.data.record).catch(() =>
              log.warn('Could not send relay QR response')
            );
        },
        frame({ peer, kind, body }) {
          const id = peer.toString('hex');
          const attempt = attempts.get(id);
          if (attempt?.started && kind === 2) attempt.confirmation.resolve(body);
          if (attempt && kind === 3) discard(id);
          if (attempt) return true;
          if (kind !== 1 || body.length !== 96) return false;
          if (attempts.size < RELAY_QR_LIMIT) {
            attempts.set(id, {
              body,
              timer: setTimeout(() => discard(id), 10_000),
              confirmation: Promise.withResolvers(),
              started: false,
            });
            lookUp(false);
          }
          return true;
        },
        close() {
          closed = true;
          if (activateOnLink === activate) {
            activateOnLink = undefined;
            clearTimeout(retryTimer);
          }
          for (const id of attempts.keys()) discard(id);
          invitations.clear();
        },
      };
    },
  });
  return {
    notify: stop.notify,
    isStopped: stop.isStopped,
    stop() {
      activateOnLink = undefined;
      clearTimeout(retryTimer);
      unsubscribe();
      stop();
    },
  };
}
