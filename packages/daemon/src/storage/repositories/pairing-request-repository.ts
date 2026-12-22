import { createHash, randomBytes, randomUUID } from 'node:crypto';
import superpipe, { type PipelineAPI } from 'superpipe';
import { DevicePairingRepository } from './device-pairing-repository.ts';
import type { Database } from '../sqlite-compat.ts';
import { defineDbOp, defineRepositoryOp } from '../db-gateway/db-op.ts';
import { isLocalUser } from '../../lib/operations/caller.ts';
import type { OperationCaller } from '../../lib/operations/registry.ts';
import {
  decidePairingComplete,
  verifyBoundCancel,
  newBindNonce,
  newTicket,
  PAIRING_REQUEST_TTL_MS,
  pairingRequestState,
  ticketHash,
  verifyPhoneProof,
  type PairingRequestRow,
  type PairingRequestState,
} from '../../lib/pairing/pair-request-v2.ts';
import { laterLinkGeneration } from '../../lib/pairing/later-device-link.ts';
import { readRelayQrTarget, recoverPairingGrant, type RelayQrPeer } from './relay-qr-repository.ts';

const hash = (value: string) => createHash('sha256').update(value).digest('hex');

type RawRow = {
  id: string;
  created_at: number;
  expires_at: number;
  bound_at: number | null;
  phone_key: string | null;
  bind_nonce: string | null;
  name: string | null;
  approved_at: number | null;
  approved_by: string | null;
  first_device: number;
  grants_owner: number;
  granted_at: number | null;
  denied_at: number | null;
  cancelled_at: number | null;
  browser_join: number;
  client_address: string | null;
  device_id: string | null;
};

const toRow = (raw: RawRow): PairingRequestRow => ({
  id: raw.id,
  createdAt: raw.created_at,
  expiresAt: raw.expires_at,
  boundAt: raw.bound_at,
  phoneKey: raw.phone_key,
  bindNonce: raw.bind_nonce,
  name: raw.name,
  approvedAt: raw.approved_at,
  approvedBy: raw.approved_by,
  firstDevice: raw.first_device === 1,
  grantsOwner: raw.grants_owner === 1,
  grantedAt: raw.granted_at,
  deniedAt: raw.denied_at,
  cancelledAt: raw.cancelled_at,
  browserJoin: raw.browser_join === 1,
  clientAddress: raw.client_address,
  deviceId: raw.device_id,
});

export type PairingCompleteResult =
  | { ok: true; deviceId: string; credential: string; owner: boolean }
  | {
      ok: false;
      reason:
        | 'expired'
        | 'denied'
        | 'cancelled'
        | 'not_approved'
        | 'wrong_key'
        | 'bad_proof'
        | 'used'
        | 'superseded'
        | 'not_found';
    };

type LaterGrant = { deviceId: string; credential: string };
type LaterDraft = { name: string; generation: string; now: number };

const grantLaterDevice = (superpipe({})('device.setup.later.grant') as PipelineAPI)
  .input(['db', 'draft'])
  .pipe((db: Database) => new PairingRequestRepository(db).laterLinkGeneration(), 'db', 'current')
  .pipe(
    (current: string | null, draft: LaterDraft) =>
      current === draft.generation ? { value: draft } : { reason: null },
    ['current', 'draft'],
    'result:granted'
  )
  .pipe(
    (db: Database, draft: LaterDraft): LaterGrant => {
      const credential = randomBytes(32).toString('base64url');
      const deviceId = randomUUID();
      db.prepare(
        `INSERT INTO paired_devices (id, name, kind, secret_hash, created_at, owner)
         VALUES (?, ?, 'human', ?, ?, 0)`
      ).run(deviceId, draft.name, hash(credential), draft.now);
      return { deviceId, credential };
    },
    ['db', 'granted'],
    'granted'
  )
  .end('granted') as (db: Database, draft: LaterDraft) => LaterGrant | null;

export class PairingRequestRepository {
  constructor(private readonly db: Database) {}

  private rowById(id: string, browserJoin = false): PairingRequestRow | null {
    const raw = this.db
      .prepare('SELECT * FROM pairing_requests WHERE id = ? AND browser_join = ?')
      .get(id, browserJoin ? 1 : 0) as RawRow | null;
    return raw && toRow(raw);
  }

  ownerCount(): number {
    return (
      this.db
        .prepare(
          "SELECT COUNT(*) AS humans FROM paired_devices WHERE kind = 'human' " +
            'AND owner = 1 AND revoked_at IS NULL ' +
            "AND id NOT LIKE 'local-rpc:%' AND id NOT LIKE 'agent-read:%'"
        )
        .get() as { humans: number }
    ).humans;
  }

  activePhoneCount(): number {
    return (
      this.db
        .prepare(
          "SELECT COUNT(*) AS humans FROM paired_devices WHERE kind = 'human' " +
            'AND revoked_at IS NULL ' +
            "AND id NOT LIKE 'local-rpc:%' AND id NOT LIKE 'agent-read:%'"
        )
        .get() as { humans: number }
    ).humans;
  }

  grantedFirstDevice(): boolean {
    if (this.everPairedPhoneCount() === 0) return false;
    return !new DevicePairingRepository(this.db).humanRecoveryOpen();
  }

  firstDeviceOpen(): boolean {
    if (this.everPairedPhoneCount() === 0) return true;
    return new DevicePairingRepository(this.db).humanRecoveryOpen();
  }

  everPairedPhoneCount(): number {
    return new DevicePairingRepository(this.db).countDevices().humansEver;
  }

  createRequest(now: number): {
    requestId: string;
    ticket: string;
    expiresAt: number;
    firstDevice: boolean;
  } {
    const id = randomUUID();
    const ticket = newTicket();
    const expiresAt = now + PAIRING_REQUEST_TTL_MS;
    const firstDevice = this.firstDeviceOpen();
    this.db
      .prepare(
        `INSERT INTO pairing_requests (id, ticket_hash, created_at, expires_at, first_device)
         VALUES (?, ?, ?, ?, ?)`
      )
      .run(id, ticketHash(ticket), now, expiresAt, firstDevice ? 1 : 0);
    return { requestId: id, ticket, expiresAt, firstDevice };
  }

  bindTicket(
    ticket: string,
    phoneKey: string,
    name: string | null,
    now: number,
    peer?: RelayQrPeer
  ): { ok: true; requestId: string; bindNonce: string; expiresAt: number } | { ok: false } {
    const bindNonce = newBindNonce();
    const bound = this.db.transaction(() => {
      const target = peer ? readRelayQrTarget(this.db, peer, now)?.requestId : null;
      if (peer && !target) return null;
      return this.db
        .prepare(
          `UPDATE pairing_requests SET bound_at = COALESCE(bound_at, ?), phone_key = ?,
           bind_nonce = COALESCE(bind_nonce, ?), name = CASE WHEN bound_at IS NULL THEN ? ELSE name END
         WHERE ticket_hash = ? AND browser_join = 0 AND (bound_at IS NULL OR phone_key = ?)
           AND granted_at IS NULL
           AND denied_at IS NULL AND cancelled_at IS NULL AND expires_at > ?
           AND (? IS NULL OR id = ?)
         RETURNING id, bind_nonce, expires_at`
        )
        .get(now, phoneKey, bindNonce, name, ticketHash(ticket), phoneKey, now, target, target) as {
        id: string;
        bind_nonce: string;
        expires_at: number;
      } | null;
    })();
    return bound
      ? { ok: true, requestId: bound.id, bindNonce: bound.bind_nonce, expiresAt: bound.expires_at }
      : { ok: false };
  }

  approveRequest(
    requestId: string,
    approver: string,
    now: number
  ): 'approved' | 'not_pending' | 'not_allowed' {
    return this.db.transaction(() => {
      const admitted = this.db
        .prepare(
          `SELECT 1 FROM paired_devices WHERE id = ? AND kind = 'human' AND revoked_at IS NULL
             AND id NOT LIKE 'local-rpc:%' AND id NOT LIKE 'agent-read:%'`
        )
        .get(approver);
      if (!admitted) return 'not_allowed';
      const approved = this.db
        .prepare(
          `UPDATE pairing_requests SET approved_at = ?, approved_by = ?, grants_owner = 0
           WHERE id = ? AND bound_at IS NOT NULL AND approved_at IS NULL AND granted_at IS NULL
             AND denied_at IS NULL AND cancelled_at IS NULL AND expires_at > ?
             AND first_device = 0 AND browser_join = 0`
        )
        .run(now, approver, requestId, now);
      return approved.changes > 0 ? 'approved' : 'not_pending';
    })();
  }

  denyRequest(requestId: string, now: number): boolean {
    return (
      this.db
        .prepare(
          `UPDATE pairing_requests SET denied_at = ?, expires_at = ?
           WHERE id = ? AND browser_join = 0 AND granted_at IS NULL AND denied_at IS NULL
             AND cancelled_at IS NULL`
        )
        .run(now, now, requestId).changes > 0
    );
  }

  cancelRequest(requestId: string, now: number, unapprovedOnly = false): boolean {
    return (
      this.db
        .prepare(
          `UPDATE pairing_requests SET cancelled_at = ?, expires_at = ?
           WHERE id = ? AND browser_join = 0 AND granted_at IS NULL AND denied_at IS NULL
             AND cancelled_at IS NULL
             AND (? = 0 OR (approved_at IS NULL AND first_device = 0 AND expires_at > ?))`
        )
        .run(now, now, requestId, Number(unapprovedOnly), now).changes > 0
    );
  }

  listCancellableRequests(now: number) {
    return this.db
      .prepare(
        `SELECT id, name, expires_at AS expiresAt FROM pairing_requests
         WHERE browser_join = 0 AND first_device = 0 AND expires_at > ?
           AND approved_at IS NULL AND granted_at IS NULL AND denied_at IS NULL AND cancelled_at IS NULL
         ORDER BY created_at, id`
      )
      .all(now) as { id: string; name: string | null; expiresAt: number }[];
  }

  cancelBoundRequest(
    requestId: string,
    signature: string,
    now: number,
    peer?: RelayQrPeer
  ): 'cancelled' | 'granted' | 'not_pending' {
    return this.db.transaction(() => {
      if (peer && readRelayQrTarget(this.db, peer, now)?.requestId !== requestId)
        return 'not_pending';
      const row = this.rowById(requestId);
      if (!row || row.bindNonce === null || row.phoneKey === null) return 'not_pending';
      if (row.grantedAt !== null) return 'granted';
      if (row.deniedAt !== null || row.cancelledAt !== null) return 'not_pending';
      if (row.expiresAt <= now) return 'not_pending';
      if (!verifyBoundCancel(row.phoneKey, requestId, row.bindNonce, signature)) {
        return 'not_pending';
      }
      return this.db
        .prepare(
          `UPDATE pairing_requests SET cancelled_at = ?, expires_at = ?
           WHERE id = ? AND granted_at IS NULL AND denied_at IS NULL AND cancelled_at IS NULL`
        )
        .run(now, now, requestId).changes > 0
        ? 'cancelled'
        : 'not_pending';
    })();
  }

  pendingForApproval(
    now: number,
    after: string | null = null
  ): {
    requestId: string;
    name: string | null;
    phoneKey: string;
    bindNonce: string;
    expiresAt: number;
  }[] {
    return this.db
      .prepare(
        `SELECT id AS requestId, name, phone_key AS phoneKey, bind_nonce AS bindNonce,
           expires_at AS expiresAt
         FROM pairing_requests
         WHERE granted_at IS NULL AND denied_at IS NULL AND cancelled_at IS NULL
           AND approved_at IS NULL AND bound_at IS NOT NULL AND expires_at > ?
           AND first_device = 0 AND browser_join = 0
           AND (? IS NULL OR (created_at, id) > (SELECT created_at, id FROM pairing_requests WHERE id = ?))
         ORDER BY created_at ASC, id ASC`
      )
      .all(now, after, after) as {
      requestId: string;
      name: string | null;
      phoneKey: string;
      bindNonce: string;
      expiresAt: number;
    }[];
  }

  cancelOpenRequests(now: number): void {
    this.db
      .prepare(
        `UPDATE pairing_requests SET cancelled_at = ?, expires_at = ?
         WHERE granted_at IS NULL AND denied_at IS NULL AND cancelled_at IS NULL`
      )
      .run(now, now);
  }

  cancelFirstDeviceRequests(now: number): void {
    this.db
      .prepare(
        `UPDATE pairing_requests SET cancelled_at = ?, expires_at = ?
         WHERE first_device = 1 AND granted_at IS NULL AND denied_at IS NULL
           AND cancelled_at IS NULL AND expires_at > ?`
      )
      .run(now, now, now);
  }

  requestStatus(
    requestId: string,
    now: number,
    peer?: RelayQrPeer
  ): {
    state: PairingRequestState;
    expiresAt: number;
    phoneKey: string | null;
    name: string | null;
  } | null {
    if (peer && readRelayQrTarget(this.db, peer, now, true)?.requestId !== requestId) return null;
    const row = this.rowById(requestId);
    return (
      row && {
        state: pairingRequestState(row, now),
        expiresAt: row.expiresAt,
        phoneKey: row.phoneKey,
        name: row.name,
      }
    );
  }

  completeRequest(
    requestId: string,
    phoneKey: string,
    signature: string,
    now: number,
    peer?: RelayQrPeer,
    attempt?: number
  ): PairingCompleteResult {
    const credential = randomBytes(32).toString('base64url');
    const deviceId = randomUUID();
    return this.db.transaction(() => {
      if (peer && readRelayQrTarget(this.db, peer, now, true)?.requestId !== requestId)
        return { ok: false as const, reason: 'not_found' as const };
      const row = this.rowById(requestId);
      if (!row) return { ok: false as const, reason: 'not_found' as const };
      if (row.grantedAt !== null) {
        const recovered =
          row.deviceId &&
          row.bindNonce &&
          row.phoneKey === phoneKey &&
          attempt !== undefined &&
          verifyPhoneProof(phoneKey, requestId, row.bindNonce, signature)
            ? recoverPairingGrant(this.db, row.deviceId, attempt, now, peer)
            : null;
        return recovered
          ? {
              ok: true as const,
              deviceId: recovered.device.id,
              credential: recovered.credential,
              owner: Boolean(recovered.device.owner),
            }
          : { ok: false as const, reason: 'used' as const };
      }
      const step = decidePairingComplete(row, phoneKey, this.grantedFirstDevice(), now);
      if (step.action === 'refuse') return { ok: false as const, reason: step.reason };
      if (step.action === 'supersede') {
        this.db
          .prepare(
            `UPDATE pairing_requests SET cancelled_at = ? WHERE id = ? AND granted_at IS NULL
             AND denied_at IS NULL AND cancelled_at IS NULL`
          )
          .run(now, requestId);
        return { ok: false as const, reason: 'superseded' as const };
      }
      if (!verifyPhoneProof(phoneKey, requestId, row.bindNonce as string, signature)) {
        return { ok: false as const, reason: 'bad_proof' as const };
      }
      if (step.owner && this.grantedFirstDevice())
        return { ok: false as const, reason: 'superseded' as const };
      const claimed = this.db
        .prepare(
          `UPDATE pairing_requests SET granted_at = ?
           WHERE id = ? AND granted_at IS NULL AND denied_at IS NULL AND cancelled_at IS NULL
             AND expires_at > ?`
        )
        .run(now, requestId, now);
      if (claimed.changes === 0) return { ok: false as const, reason: 'used' as const };
      const devices = new DevicePairingRepository(this.db);
      if (step.owner) {
        this.cancelFirstDeviceRequests(now);
        devices.unapproveHumanCodes();
      }
      devices.closeHumanRecovery(now);
      const recoverable = this.db
        .prepare('SELECT 1 FROM relay_qr_joins WHERE request_id = ?')
        .get(requestId);
      this.db
        .prepare(
          `INSERT INTO paired_devices (id, name, kind, secret_hash, created_at, owner,
             relay_credential_id, pairing_attempt, pairing_via_relay)
           VALUES (?, ?, 'human', ?, ?, ?, ?, ?, ?)`
        )
        .run(
          deviceId,
          row.name ?? 'Paired phone',
          hash(credential),
          now,
          step.owner ? 1 : 0,
          peer?.credential ?? null,
          recoverable ? (attempt ?? 0) : null,
          recoverable ? Number(Boolean(peer)) : null
        );
      this.db
        .prepare(`UPDATE pairing_requests SET device_id = ? WHERE id = ?
        AND EXISTS (SELECT 1 FROM relay_qr_joins WHERE request_id = ?)`)
        .run(deviceId, requestId, requestId);
      return { ok: true as const, deviceId, credential, owner: step.owner };
    })();
  }

  pendingJoins(now: number): {
    requestId: string;
    browser: string;
    address: string;
    expiresAt: number;
  }[] {
    return this.db
      .prepare(
        `SELECT id AS requestId, name AS browser, client_address AS address,
           expires_at AS expiresAt
         FROM pairing_requests
         WHERE browser_join = 1 AND granted_at IS NULL AND denied_at IS NULL
           AND cancelled_at IS NULL AND approved_at IS NULL AND expires_at > ?
           AND created_at > COALESCE((SELECT MAX(reset_at) FROM human_device_resets), 0)
         ORDER BY created_at ASC`
      )
      .all(now) as { requestId: string; browser: string; address: string; expiresAt: number }[];
  }

  joinRow(id: string): PairingRequestRow | null {
    return this.rowById(id, true);
  }

  terminalPendingJoins() {
    if (!new DevicePairingRepository(this.db).terminalMayApprove()) return null;
    return this.db
      .prepare(
        `SELECT id AS requestId, name AS browser, client_address AS address, expires_at AS expiresAt
         FROM pairing_requests
         WHERE browser_join = 1 AND approved_at IS NULL AND granted_at IS NULL
           AND denied_at IS NULL AND cancelled_at IS NULL AND expires_at > ?
           AND COALESCE(created_at > (
             SELECT reset_at FROM human_device_resets ORDER BY rowid DESC LIMIT 1
           ), 1)
         ORDER BY created_at, id`
      )
      .all(Date.now()) as {
      requestId: string;
      browser: string | null;
      address: string | null;
      expiresAt: number;
    }[];
  }

  lastResetAt(): number | null {
    const reset = this.db
      .prepare('SELECT reset_at FROM human_device_resets ORDER BY rowid DESC LIMIT 1')
      .get() as { reset_at: number } | null;
    return reset?.reset_at ?? null;
  }

  private humanGeneration(): string {
    const reset = this.db
      .prepare('SELECT id FROM human_device_resets ORDER BY rowid DESC LIMIT 1')
      .get() as { id: string } | null;
    return reset ? `reset:${reset.id}` : 'initial';
  }

  setupWindow(): string | null {
    return this.firstDeviceOpen() ? this.humanGeneration() : null;
  }

  laterLinkGeneration(): string | null {
    return laterLinkGeneration({
      firstDeviceOpen: this.firstDeviceOpen(),
      terminalMayApprove: new DevicePairingRepository(this.db).terminalMayApprove(),
      generation: this.humanGeneration(),
    });
  }

  grantLaterDevice(name: string, generation: string, now: number): LaterGrant | null {
    return this.db.transaction(() => grantLaterDevice(this.db, { name, generation, now }))();
  }

  grantSetupDevice(
    name: string,
    window: string,
    now: number
  ): { deviceId: string; credential: string } | null {
    const credential = randomBytes(32).toString('base64url');
    const deviceId = randomUUID();
    return this.db.transaction(() => {
      if (this.setupWindow() !== window) return null;
      this.cancelFirstDeviceRequests(now);
      const devices = new DevicePairingRepository(this.db);
      devices.unapproveHumanCodes();
      devices.closeHumanRecovery(now);
      this.db
        .prepare(
          `INSERT INTO paired_devices (id, name, kind, secret_hash, created_at, owner)
           VALUES (?, ?, 'human', ?, ?, 1)`
        )
        .run(deviceId, name, hash(credential), now);
      return { deviceId, credential };
    })();
  }
}

export const pairingRequestReads = defineRepositoryOp(
  'pairing.request.read',
  'read',
  PairingRequestRepository,
  [
    'requestStatus',
    'ownerCount',
    'activePhoneCount',
    'firstDeviceOpen',
    'setupWindow',
    'laterLinkGeneration',
    'pendingForApproval',
    'pendingJoins',
    'joinRow',
    'terminalPendingJoins',
  ] as const
);

export const pairingRequestWrites = defineRepositoryOp(
  'pairing.request.write',
  'write',
  PairingRequestRepository,
  [
    'createRequest',
    'bindTicket',
    'approveRequest',
    'denyRequest',
    'cancelRequest',
    'cancelBoundRequest',
    'completeRequest',
    'grantSetupDevice',
    'grantLaterDevice',
  ] as const
);

type RenameCaller = Pick<OperationCaller, 'source' | 'principal' | 'device'>;
type RenameReceipt = { ok: true } | { ok: false; reason: string };

const renameRefused = {
  ok: false as const,
  reason: 'not_paired: rename this device from a paired phone or browser.',
};

const renameDevice = (superpipe({})('device.rename') as PipelineAPI)
  .input(['db', 'name', 'caller'])
  .pipe(
    (caller: RenameCaller) =>
      isLocalUser(caller) && caller.device?.kind === 'human'
        ? { value: caller.device.deviceId }
        : { reason: renameRefused },
    'caller',
    'result:renamed'
  )
  .pipe(
    (db: Database, name: string, deviceId: string) =>
      db
        .prepare(
          "UPDATE paired_devices SET name = ? WHERE id = ? AND kind = 'human' AND revoked_at IS NULL"
        )
        .run(name, deviceId).changes > 0,
    ['db', 'name', 'renamed'],
    'updated'
  )
  .pipe(
    (updated: boolean): RenameReceipt => (updated ? { ok: true } : renameRefused),
    'updated',
    'renamed'
  )
  .end('renamed') as (db: Database, name: string, caller: RenameCaller) => RenameReceipt;

export const renameDeviceWrite = defineDbOp({
  name: 'device.rename',
  mode: 'write',
  run: (db, input: RenameCaller & { name: string }) => renameDevice(db, input.name, input),
});
