import superpipe, { type PipelineAPI } from 'superpipe';
import type { Database } from '../sqlite-compat.ts';
import { defineDbOp, defineRepositoryOp } from '../db-gateway/db-op.ts';
import { DevicePairingRepository } from './device-pairing-repository.ts';
import type { OperationCaller } from '../../lib/operations/registry.ts';
import { isLocalUser } from '../../lib/operations/caller.ts';
import { fromDoor, NEEDS_PAIRED_HUMAN, refused } from '../../lib/pairing/pairing-operations.ts';
import { PAIRING_RECOVERY_MS } from '../../lib/pairing/pair-request.ts';

type Caller = Pick<OperationCaller, 'source' | 'principal' | 'device'>;
type Draft = { deviceId: string; caller: Caller; now: number; unconfirmedOnly: boolean };
type Receipt = { ok: true } | { ok: false; reason: string };

const commitRevocation = (superpipe({})('pairing.device.revoke') as PipelineAPI)
  .input(['db', 'draft'])
  .pipe((db: Database) => new DevicePairingRepository(db), 'db', 'repo')
  .pipe(
    (repo: DevicePairingRepository, draft: Draft) => {
      if (!isLocalUser(draft.caller) && !fromDoor(draft.caller)) return { reason: refused };
      if (
        !fromDoor(draft.caller) &&
        !(
          draft.caller.device?.kind === 'human' && repo.isActiveDevice(draft.caller.device.deviceId)
        )
      ) {
        return { reason: { ok: false as const, reason: NEEDS_PAIRED_HUMAN } };
      }
      return { value: draft };
    },
    ['repo', 'draft'],
    'result:receipt'
  )
  .pipe(
    (repo: DevicePairingRepository, draft: Draft): Receipt =>
      repo.revokeDevice(draft.deviceId, draft.now, draft.unconfirmedOnly)
        ? { ok: true }
        : {
            ok: false,
            reason: draft.unconfirmedOnly
              ? 'not_found: no unconfirmed paired device with that id.'
              : 'not_found: no paired device with that id.',
          },
    ['repo', 'receipt'],
    'receipt'
  )
  .end('receipt') as (db: Database, draft: Draft) => Receipt;

class PairingRevoker {
  constructor(private readonly db: Database) {}

  revoke(deviceId: string, caller: Caller, now: number, unconfirmedOnly = false) {
    return commitRevocation(this.db, { deviceId, caller, now, unconfirmedOnly });
  }
}

export const pairingRevokeWrites = defineRepositoryOp(
  'pairing.revokeDevice.write',
  'write',
  PairingRevoker,
  ['revoke'] as const
);

const expirePairingGrants = (superpipe({})('pairing.expire-grants') as PipelineAPI)
  .input(['db', 'now'])
  .pipe(
    (db: Database, now: number) =>
      db
        .prepare(
          `UPDATE paired_devices SET revoked_at = ?
           WHERE revoked_at IS NULL AND pairing_attempt IS NOT NULL AND last_seen_at IS NULL
             AND created_at <= ?
           RETURNING id`
        )
        .all(now, now - PAIRING_RECOVERY_MS) as { id: string }[],
    ['db', 'now'],
    'devices'
  )
  .end('devices') as (db: Database, now: number) => { id: string }[];

export const revokeExpiredPairingGrants = defineDbOp({
  name: 'pairing.revokeExpiredGrants',
  mode: 'write',
  run: expirePairingGrants,
});
