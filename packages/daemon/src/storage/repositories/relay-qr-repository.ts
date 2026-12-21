import superpipe, { type PipelineAPI } from 'superpipe';
import { defineDbOp } from '../db-gateway/db-op.ts';
import type { Database } from '../sqlite-compat.ts';

export const RELAY_QR_LIMIT = 32;
export type RelayQrTarget = { requestId: string } | { codeId: string };
export type RelayQrPeer = { host: string; credential: string; peerId: string };
type Scope = { host: string; now: number };
type Join = {
  credential_id: string;
  psk: string | null;
  peer_id: string | null;
  signature: string | null;
};
type Draft = Scope & { target: RelayQrTarget; credential: string; psk: string };
type Pin = Scope & { credential: string; peerId: string; peerKey: string; signature: string };
type Revocation = Pick<RelayQrPeer, 'host' | 'peerId'>;

export function readRelayQrTarget(db: Database, peer: RelayQrPeer, now: number) {
  return db
    .prepare(`SELECT request_id AS requestId, code_id AS codeId FROM relay_live_qr_joins
    WHERE relay_host = ? AND credential_id = ? AND peer_id = ? AND expires_at > ?`)
    .get(peer.host, peer.credential, peer.peerId, now) as {
    requestId: string | null;
    codeId: string | null;
  } | null;
}

export const readRelayPin = defineDbOp({
  name: 'relay.pin.read',
  mode: 'read',
  run: (db, { host, peerId, now }: Scope & { peerId: string }) =>
    db
      .prepare(`SELECT j.credential_id AS credential, j.peer_key AS peerKey,
      d.id AS deviceId, CASE WHEN l.code_id IS NOT NULL THEN 'code'
        WHEN l.request_id IS NOT NULL THEN 'ticket' END AS target
      FROM relay_qr_joins j
      LEFT JOIN paired_devices d ON d.relay_credential_id = j.credential_id AND d.revoked_at IS NULL
      LEFT JOIN relay_live_qr_joins l ON l.credential_id = j.credential_id AND l.expires_at > ?
      WHERE j.relay_host = ? AND j.peer_id = ? AND (d.id IS NOT NULL OR l.credential_id IS NOT NULL)`)
      .get(now, host, peerId) as {
      credential: string;
      peerKey: string;
      deviceId: string | null;
      target: 'code' | 'ticket' | null;
    } | null,
});

export const readRelayRevocations = defineDbOp({
  name: 'relay.revoke.read',
  mode: 'read',
  run: (db, host: string) =>
    db
      .prepare('SELECT peer_id AS peerId FROM relay_revocations WHERE relay_host = ?')
      .all(host) as { peerId: string }[],
});

const acknowledge = (superpipe({})('relay.revoke.acknowledge') as PipelineAPI)
  .input(['db', 'revocation'])
  .pipe(
    (db: Database, { host, peerId }: Revocation) =>
      db
        .prepare('DELETE FROM relay_revocations WHERE relay_host = ? AND peer_id = ?')
        .run(host, peerId).changes,
    ['db', 'revocation'],
    'deleted'
  )
  .end('deleted') as (db: Database, revocation: Revocation) => number;

export const acknowledgeRelayRevocation = defineDbOp({
  name: 'relay.revoke.acknowledge',
  mode: 'write',
  run: acknowledge,
});

export const readLiveRelayQr = defineDbOp({
  name: 'relay.qr.read',
  mode: 'read',
  run: (db, { host, now }: Scope) =>
    db
      .prepare(`SELECT credential_id, psk, peer_id, signature
    FROM relay_live_qr_joins WHERE relay_host = ? AND expires_at > ?`)
      .all(host, now) as Join[],
});

const record = (superpipe({})('relay.qr.record') as PipelineAPI)
  .input(['db', 'draft'])
  .pipe(
    (db: Database, { host, target, credential, psk, now }: Draft) =>
      db.transaction(() => {
        db.prepare(`DELETE FROM relay_qr_joins WHERE psk IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM relay_live_qr_joins l WHERE l.credential_id = relay_qr_joins.credential_id
      AND l.expires_at > ?)`).run(now);
        const { count } = db
          .prepare(`SELECT count(*) AS count FROM relay_live_qr_joins
      WHERE relay_host = ? AND expires_at > ?`)
          .get(host, now) as { count: number };
        if (count >= RELAY_QR_LIMIT) return false;
        db.prepare(`INSERT INTO relay_qr_joins (relay_host, request_id, code_id, credential_id, psk)
      VALUES (?, ?, ?, ?, ?)`).run(
          host,
          'requestId' in target ? target.requestId : null,
          'codeId' in target ? target.codeId : null,
          credential,
          psk
        );
        if (
          db
            .prepare(`SELECT 1 FROM relay_live_qr_joins WHERE credential_id = ? AND expires_at > ?`)
            .get(credential, now)
        )
          return true;
        db.prepare('DELETE FROM relay_qr_joins WHERE credential_id = ?').run(credential);
        return false;
      })(),
    ['db', 'draft'],
    'saved'
  )
  .end('saved') as (db: Database, draft: Draft) => boolean;

export const recordRelayQr = defineDbOp({ name: 'relay.qr.record', mode: 'write', run: record });

const commit = (superpipe({})('relay.qr.pin') as PipelineAPI)
  .input(['db', 'pin'])
  .pipe(
    (db: Database, { host, credential, peerId, peerKey, signature, now }: Pin) =>
      db.transaction(() => {
        db.prepare(`DELETE FROM relay_qr_joins WHERE peer_id = ? AND NOT EXISTS (
      SELECT 1 FROM paired_devices WHERE relay_credential_id = relay_qr_joins.credential_id
      ) AND NOT EXISTS (
      SELECT 1 FROM relay_live_qr_joins l WHERE l.credential_id = relay_qr_joins.credential_id
      AND l.expires_at > ?)`).run(peerId, now);
        return (
          db
            .prepare(`UPDATE OR IGNORE relay_qr_joins SET psk = NULL, peer_id = ?, peer_key = ?, signature = ?
      WHERE credential_id = (SELECT credential_id FROM relay_live_qr_joins
        WHERE relay_host = ? AND credential_id = ? AND expires_at > ? AND psk IS NOT NULL)
        AND NOT EXISTS (SELECT 1 FROM relay_revocations WHERE relay_host = ? AND peer_id = ?)`)
            .run(peerId, peerKey, signature, host, credential, now, host, peerId).changes === 1
        );
      })(),
    ['db', 'pin'],
    'saved'
  )
  .end('saved') as (db: Database, pin: Pin) => boolean;

export const commitRelayQrPin = defineDbOp({ name: 'relay.qr.pin', mode: 'write', run: commit });

export const readRelayNoticeRecipients = defineDbOp({
  name: 'relay.notification.recipients',
  mode: 'read',
  run: (db, host: string) =>
    db
      .prepare(`SELECT j.credential_id AS credential, j.peer_id AS peerId, j.peer_key AS peerKey
      FROM relay_qr_joins j
      JOIN paired_devices d ON d.relay_credential_id = j.credential_id AND d.revoked_at IS NULL
      WHERE j.relay_host = ? AND EXISTS (
        SELECT 1 FROM client_registrations c WHERE c.kind = 'neo-ios-push'
          AND json_extract(c.data_json, '$.relayCredentialId') = j.credential_id
      )`)
      .all(host) as { credential: string; peerId: string; peerKey: string }[],
});
