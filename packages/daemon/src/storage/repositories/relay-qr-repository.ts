import superpipe, { type PipelineAPI } from 'superpipe';
import { defineDbOp } from '../db-gateway/db-op.ts';
import type { Database } from '../sqlite-compat.ts';

export const RELAY_QR_LIMIT = 32;
const DEVICE_INVITATION_TTL_MS = 10 * 60_000;
export type RelayQrTarget = { requestId: string } | { codeId: string } | { deviceId: string };
export type RelayQrPeer = { host: string; credential: string; peerId: string };
type Scope = { host: string; now: number };
type Join = {
  credential_id: string;
  psk: string | null;
  peer_id: string | null;
  signature: string | null;
  device_id: string | null;
};
type Draft = Scope & { target: RelayQrTarget; credential: string; psk: string };
type Pin = Scope & {
  credential: string;
  peerId: string;
  peerKey: string;
  signature: string;
  deviceInvitation?: boolean;
};
type Revocation = Pick<RelayQrPeer, 'host' | 'peerId'>;

export function readRelayQrTarget(db: Database, peer: RelayQrPeer, now: number) {
  return db
    .prepare(`SELECT request_id AS requestId, code_id AS codeId FROM relay_live_qr_joins
    WHERE relay_host = ? AND credential_id = ? AND peer_id = ? AND expires_at > ?
      AND device_id IS NULL`)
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
      .prepare(`SELECT credential_id, psk, peer_id, signature, device_id
    FROM relay_live_qr_joins WHERE relay_host = ?
      AND (expires_at > ? OR (device_id IS NOT NULL AND psk IS NULL))`)
      .all(host, now) as Join[],
});

const record = (superpipe({})('relay.qr.record') as PipelineAPI)
  .input(['db', 'draft'])
  .pipe(
    (db: Database, { host, target, credential, psk, now }: Draft) =>
      db.transaction(() => {
        const deviceId = 'deviceId' in target ? target.deviceId : null;
        db.prepare(`DELETE FROM relay_qr_joins WHERE psk IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM relay_live_qr_joins l WHERE l.credential_id = relay_qr_joins.credential_id
      AND l.expires_at > ?)`).run(now);
        const { count } = db
          .prepare(`SELECT count(*) AS count FROM relay_live_qr_joins
      WHERE relay_host = ? AND expires_at > ? AND (device_id IS NULL OR psk IS NOT NULL)
        AND (device_id IS NULL OR device_id IS NOT ?)`)
          .get(host, now, deviceId) as { count: number };
        if (count >= RELAY_QR_LIMIT) return false;
        if (deviceId)
          db.prepare('DELETE FROM relay_qr_joins WHERE device_id = ? AND psk IS NOT NULL').run(
            deviceId
          );
        db.prepare(`INSERT INTO relay_qr_joins
        (relay_host, request_id, code_id, credential_id, psk, device_id, device_expires_at)
      SELECT ?, ?, ?, ?, ?, ?, ? WHERE ? IS NULL OR EXISTS (
        SELECT 1 FROM paired_devices WHERE id = ? AND kind = 'human' AND revoked_at IS NULL
      )`).run(
          host,
          'requestId' in target ? target.requestId : null,
          'codeId' in target ? target.codeId : null,
          credential,
          psk,
          deviceId,
          deviceId === null ? null : now + DEVICE_INVITATION_TTL_MS,
          deviceId,
          deviceId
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

function replaceDevicePin(db: Database, deviceId: string, credential: string) {
  const device = db
    .prepare('SELECT relay_credential_id FROM paired_devices WHERE id = ?')
    .get(deviceId) as { relay_credential_id: string | null };
  const previous = device.relay_credential_id;
  if (previous === credential) return;
  db.prepare('UPDATE paired_devices SET relay_credential_id = ? WHERE id = ?').run(
    credential,
    deviceId
  );
  if (!previous) return;
  db.prepare(`INSERT OR IGNORE INTO relay_revocations (relay_host, peer_id)
    SELECT relay_host, peer_id FROM relay_qr_joins WHERE credential_id = ? AND peer_id IS NOT NULL
  `).run(previous);
  db.prepare('DELETE FROM relay_qr_joins WHERE credential_id = ?').run(previous);
}

const commit = (superpipe({})('relay.qr.pin') as PipelineAPI)
  .input(['db', 'pin'])
  .pipe(
    (db: Database, { host, credential, peerId, peerKey, signature, now, deviceInvitation }: Pin) =>
      db.transaction(() => {
        db.prepare(`DELETE FROM relay_qr_joins WHERE peer_id = ? AND NOT EXISTS (
      SELECT 1 FROM paired_devices WHERE relay_credential_id = relay_qr_joins.credential_id
      ) AND NOT EXISTS (
      SELECT 1 FROM relay_live_qr_joins l WHERE l.credential_id = relay_qr_joins.credential_id
      AND l.expires_at > ?)`).run(peerId, now);
        const saved = db
          .prepare(`UPDATE OR IGNORE relay_qr_joins SET psk = NULL, peer_id = ?, peer_key = ?, signature = ?
      WHERE credential_id = (SELECT credential_id FROM relay_live_qr_joins
        WHERE relay_host = ? AND credential_id = ? AND (
          (expires_at > ? AND psk IS NOT NULL) OR
          (device_id IS NOT NULL AND peer_id = ? AND peer_key = ? AND signature = ?)
        )) AND NOT EXISTS (SELECT 1 FROM relay_revocations WHERE relay_host = ? AND peer_id = ?)
      RETURNING device_id`)
          .get(
            peerId,
            peerKey,
            signature,
            host,
            credential,
            now,
            peerId,
            peerKey,
            signature,
            host,
            peerId
          ) as {
          device_id: string | null;
        } | null;
        if (saved?.device_id) replaceDevicePin(db, saved.device_id, credential);
        if (!saved && deviceInvitation)
          db.prepare(`INSERT OR IGNORE INTO relay_revocations (relay_host, peer_id)
            SELECT ?, ? WHERE NOT EXISTS (SELECT 1 FROM relay_qr_joins WHERE peer_id = ?)
          `).run(host, peerId, peerId);
        return Boolean(saved);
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
