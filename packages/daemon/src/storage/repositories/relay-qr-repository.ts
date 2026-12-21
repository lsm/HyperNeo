import superpipe, { type PipelineAPI } from 'superpipe';
import { defineDbOp } from '../db-gateway/db-op.ts';
import type { Database } from '../sqlite-compat.ts';

export const RELAY_QR_LIMIT = 32;
export type RelayQrTarget = { requestId: string } | { codeId: string };
type Scope = { host: string; now: number };
type Join = {
  credential_id: string;
  psk: string | null;
  peer_id: string | null;
  signature: string | null;
};
type Draft = Scope & { target: RelayQrTarget; credential: string; psk: string };
type Pin = Scope & { credential: string; peerId: string; peerKey: string; signature: string };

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
      SELECT 1 FROM relay_live_qr_joins l WHERE l.credential_id = relay_qr_joins.credential_id
      AND l.expires_at > ?)`).run(peerId, now);
        return (
          db
            .prepare(`UPDATE OR IGNORE relay_qr_joins SET psk = NULL, peer_id = ?, peer_key = ?, signature = ?
      WHERE credential_id = (SELECT credential_id FROM relay_live_qr_joins
        WHERE relay_host = ? AND credential_id = ? AND expires_at > ? AND psk IS NOT NULL)`)
            .run(peerId, peerKey, signature, host, credential, now).changes === 1
        );
      })(),
    ['db', 'pin'],
    'saved'
  )
  .end('saved') as (db: Database, pin: Pin) => boolean;

export const commitRelayQrPin = defineDbOp({ name: 'relay.qr.pin', mode: 'write', run: commit });
