import { createHash, randomBytes } from 'node:crypto';
import superpipe, { type PipelineAPI } from 'superpipe';
import { defineDbOp } from '../db-gateway/db-op.ts';
import type { Database } from '../sqlite-compat.ts';
import { PAIRING_RECOVERY_MS } from '../../lib/pairing/pair-request.ts';

export const RELAY_QR_LIMIT = 32;
const DEVICE_INVITATION_TTL_MS = 10 * 60_000;
export type RelayQrTarget = { requestId: string } | { codeId: string } | { deviceId: string };
export type RelayQrPeer = { host: string; credential: string; peerId: string };
type Scope = { host: string; now: number };
type Join = {
  credential_id: string;
  psk: string | null;
  peer_id: string | null;
  device_id: string | null;
  peer_key: string | null;
  record: string | null;
  peer_certificate: string | null;
  pair_secret: string | null;
};
type Draft = Scope & { target: RelayQrTarget; credential: string; psk: string };
type Pin = Scope & {
  credential: string;
  peerId: string;
  peerKey: string;
  record: string;
  peerCertificate: string;
  pairSecret: string;
};
type Revocation = Pick<RelayQrPeer, 'host' | 'peerId'>;

type Grant = { id: string; name: string; createdAt: number; owner: number };

export const recoverPairingGrant = (superpipe({})('pairing.grant.recover') as PipelineAPI)
  .input(['db', 'deviceId', 'attempt', 'now', 'peer'])
  .pipe(
    (
      db: Database,
      deviceId: string,
      attempt: number,
      now: number,
      peer: RelayQrPeer | undefined
    ) => {
      const credential = randomBytes(32).toString('base64url');
      const hash = createHash('sha256').update(credential).digest('hex');
      const device = db
        .prepare(`UPDATE paired_devices SET secret_hash = ?, pairing_attempt = ?
          WHERE id = ? AND revoked_at IS NULL AND last_seen_at IS NULL
            AND created_at > ? AND pairing_attempt < ? AND pairing_via_relay = ?
            AND (? IS NULL OR EXISTS (
              SELECT 1 FROM relay_qr_joins j WHERE j.credential_id = paired_devices.relay_credential_id
                AND j.device_id IS NULL AND j.credential_id = ? AND j.relay_host = ? AND j.peer_id = ?
            ))
          RETURNING id, name, created_at AS createdAt, owner`)
        .get(
          hash,
          attempt,
          deviceId,
          now - PAIRING_RECOVERY_MS,
          attempt,
          peer ? 1 : 0,
          peer?.credential ?? null,
          peer?.credential ?? null,
          peer?.host ?? null,
          peer?.peerId ?? null
        ) as Grant | null;
      return device && { device, credential };
    },
    ['db', 'deviceId', 'attempt', 'now', 'peer'],
    'recovered'
  )
  .end('recovered') as (
  db: Database,
  deviceId: string,
  attempt: number,
  now: number,
  peer: RelayQrPeer | undefined
) => { device: Grant; credential: string } | null;

const ENDED_TARGET = `(request_id IN (SELECT id FROM pairing_requests
    WHERE granted_at IS NULL AND (cancelled_at IS NOT NULL OR denied_at <= ?))
  OR code_id IN (SELECT id FROM pairing_codes
    WHERE used_at IS NULL AND (voided_at IS NOT NULL OR denied_at <= ?)))`;

const REFUSED_TARGETS = `LEFT JOIN pairing_requests r ON r.id = j.request_id AND r.browser_join = 0
      AND r.granted_at IS NULL AND r.cancelled_at IS NULL
      AND (r.denied_at IS NOT NULL OR r.expires_at <= ?)
    LEFT JOIN pairing_codes c ON c.id = j.code_id AND c.kind = 'human' AND c.two_way = 1
      AND c.used_at IS NULL AND c.voided_at IS NULL
      AND (c.denied_at IS NOT NULL OR c.expires_at <= ?)`;

export function readRelayQrTarget(
  db: Database,
  peer: RelayQrPeer,
  now: number,
  includeGrant = false
) {
  return db
    .prepare(`SELECT j.request_id AS requestId, j.code_id AS codeId FROM relay_qr_joins j
    LEFT JOIN relay_live_qr_joins l ON l.credential_id = j.credential_id AND l.expires_at > ?
    LEFT JOIN paired_devices d ON d.relay_credential_id = j.credential_id AND d.revoked_at IS NULL
    ${REFUSED_TARGETS}
    WHERE j.relay_host = ? AND j.credential_id = ? AND j.peer_id = ? AND j.device_id IS NULL
      AND (l.credential_id IS NOT NULL OR r.id IS NOT NULL OR c.id IS NOT NULL
        OR (? = 1 AND d.pairing_via_relay = 1 AND d.last_seen_at IS NULL AND d.created_at > ?))`)
    .get(
      now,
      now,
      now,
      peer.host,
      peer.credential,
      peer.peerId,
      Number(includeGrant),
      now - PAIRING_RECOVERY_MS
    ) as {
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
      d.id AS deviceId, CASE WHEN l.credential_id IS NOT NULL OR r.id IS NOT NULL OR c.id IS NOT NULL OR
        (d.pairing_via_relay = 1 AND d.last_seen_at IS NULL AND d.created_at > ?)
        THEN CASE WHEN j.code_id IS NOT NULL THEN 'code' WHEN j.request_id IS NOT NULL THEN 'ticket' END
      END AS target
      FROM relay_qr_joins j
      LEFT JOIN paired_devices d ON d.relay_credential_id = j.credential_id AND d.revoked_at IS NULL
      LEFT JOIN relay_live_qr_joins l ON l.credential_id = j.credential_id AND l.expires_at > ?
      ${REFUSED_TARGETS}
      WHERE j.relay_host = ? AND j.peer_id = ?
        AND (d.id IS NOT NULL OR l.credential_id IS NOT NULL OR r.id IS NOT NULL OR c.id IS NOT NULL)`)
      .get(now - PAIRING_RECOVERY_MS, now, now, now, host, peerId) as {
      credential: string;
      peerKey: string;
      deviceId: string | null;
      target: 'code' | 'ticket' | null;
    } | null,
});

const retire = (superpipe({})('relay.pair.retire-ended') as PipelineAPI)
  .input(['db', 'cutoff'])
  .pipe(
    (db: Database, { host, deniedBefore }: { host: string; deniedBefore: number }) =>
      db.transaction(() => {
        const ended = db
          .prepare(`DELETE FROM relay_qr_joins WHERE relay_host = ?
            AND NOT EXISTS (SELECT 1 FROM paired_devices d
              WHERE d.relay_credential_id = relay_qr_joins.credential_id AND d.revoked_at IS NULL)
            AND ${ENDED_TARGET}
          RETURNING peer_id AS peerId`)
          .all(host, deniedBefore, deniedBefore) as { peerId: string | null }[];
        const queue = db.prepare(
          'INSERT OR IGNORE INTO relay_revocations (relay_host, peer_id) VALUES (?, ?)'
        );
        for (const { peerId } of ended) if (peerId) queue.run(host, peerId);
        return ended.length;
      })(),
    ['db', 'cutoff'],
    'retired'
  )
  .end('retired') as (db: Database, cutoff: { host: string; deniedBefore: number }) => number;

export const retireEndedRelayPairs = defineDbOp({
  name: 'relay.pair.retire-ended',
  mode: 'write',
  run: retire,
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
      .prepare(`SELECT credential_id, psk, peer_id, device_id, peer_key,
      record, peer_certificate, pair_secret
    FROM relay_qr_joins j WHERE relay_host = ? AND (
      EXISTS (SELECT 1 FROM relay_live_qr_joins l WHERE l.credential_id = j.credential_id
        AND l.expires_at > ?) OR EXISTS (SELECT 1 FROM paired_devices d
        WHERE d.revoked_at IS NULL AND (d.relay_credential_id = j.credential_id
          OR (d.id = j.device_id AND j.record IS NOT NULL))))
    ORDER BY j.rowid`)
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
  const replaced = `credential_id <> ? AND
    (credential_id = ? OR (device_id = ? AND record IS NOT NULL AND psk IS NULL))`;
  db.prepare('UPDATE paired_devices SET relay_credential_id = ? WHERE id = ?').run(
    credential,
    deviceId
  );
  db.prepare(`INSERT OR IGNORE INTO relay_revocations (relay_host, peer_id)
    SELECT relay_host, peer_id FROM relay_qr_joins WHERE ${replaced} AND peer_id IS NOT NULL
  `).run(credential, previous, deviceId);
  db.prepare(`DELETE FROM relay_qr_joins WHERE ${replaced}`).run(credential, previous, deviceId);
}

const commit = (superpipe({})('relay.qr.pin') as PipelineAPI)
  .input(['db', 'pin'])
  .pipe(
    (db: Database, { host, credential, peerId, peerKey, record, now, ...pair }: Pin) =>
      db.transaction(() => {
        db.prepare(`DELETE FROM relay_qr_joins WHERE peer_id = ? AND credential_id <> ? AND NOT EXISTS (
      SELECT 1 FROM paired_devices WHERE relay_credential_id = relay_qr_joins.credential_id
      ) AND NOT EXISTS (
      SELECT 1 FROM relay_live_qr_joins l WHERE l.credential_id = relay_qr_joins.credential_id
      AND l.expires_at > ?)`).run(peerId, credential, now);
        const saved = db
          .prepare(`UPDATE OR IGNORE relay_qr_joins SET psk = NULL, peer_id = ?, peer_key = ?, record = ?,
        peer_certificate = ?, pair_secret = ?
      WHERE credential_id = (SELECT credential_id FROM relay_live_qr_joins
        WHERE relay_host = ? AND credential_id = ? AND (
          (expires_at > ? AND psk IS NOT NULL) OR record = ?
        )) AND NOT EXISTS (SELECT 1 FROM relay_revocations WHERE relay_host = ? AND peer_id = ?)
      RETURNING credential_id`)
          .get(
            peerId,
            peerKey,
            record,
            pair.peerCertificate,
            pair.pairSecret,
            host,
            credential,
            now,
            record,
            host,
            peerId
          );
        return Boolean(saved);
      })(),
    ['db', 'pin'],
    'saved'
  )
  .end('saved') as (db: Database, pin: Pin) => boolean;

export const commitRelayQrPin = defineDbOp({ name: 'relay.qr.pin', mode: 'write', run: commit });

const link = (superpipe({})('relay.pair.link') as PipelineAPI)
  .input(['db', 'credential'])
  .pipe(
    (db: Database, credential: string) =>
      db.transaction(() => {
        const join = db
          .prepare(`SELECT device_id FROM relay_qr_joins WHERE credential_id = ? AND record IS NOT NULL
            AND device_id IN (SELECT id FROM paired_devices WHERE revoked_at IS NULL)`)
          .get(credential) as { device_id: string } | null;
        if (join) replaceDevicePin(db, join.device_id, credential);
        return Boolean(join);
      })(),
    ['db', 'credential'],
    'linked'
  )
  .end('linked') as (db: Database, credential: string) => boolean;

export const linkRelayPair = defineDbOp({ name: 'relay.pair.link', mode: 'write', run: link });

const drop = (superpipe({})('relay.pair.drop') as PipelineAPI)
  .input(['db', 'credential'])
  .pipe(
    (db: Database, credential: string) =>
      db
        .prepare(`DELETE FROM relay_qr_joins WHERE credential_id = ? AND record IS NOT NULL
          AND NOT COALESCE(${ENDED_TARGET}, 0)`)
        .run(credential, Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER).changes,
    ['db', 'credential'],
    'dropped'
  )
  .end('dropped') as (db: Database, credential: string) => number;

export const dropRelayPair = defineDbOp({ name: 'relay.pair.drop', mode: 'write', run: drop });

const renew = (superpipe({})('relay.pair.certificate') as PipelineAPI)
  .input(['db', 'renewal'])
  .pipe(
    (db: Database, { credential, certificate }: { credential: string; certificate: string }) =>
      db
        .prepare(`UPDATE relay_qr_joins SET peer_certificate = ?
          WHERE credential_id = ? AND record IS NOT NULL`)
        .run(certificate, credential).changes,
    ['db', 'renewal'],
    'saved'
  )
  .end('saved') as (db: Database, renewal: { credential: string; certificate: string }) => number;

export const saveRelayPeerCertificate = defineDbOp({
  name: 'relay.pair.certificate',
  mode: 'write',
  run: renew,
});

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
