import { randomUUID } from 'node:crypto';
import superpipe, { type PipelineAPI } from 'superpipe';
import type { Database } from '../sqlite-compat.ts';
import { defineRepositoryOp } from '../db-gateway/db-op.ts';
import { DevicePairingRepository } from './device-pairing-repository.ts';
import { PairingRequestRepository } from './pairing-request-repository.ts';
import {
  decideJoinApproval,
  decideJoinComplete,
  decideJoinCreate,
  joinMatchCode,
  secretHash,
  type JoinCompleteRefusal,
} from '../../lib/pairing/browser-join.ts';
import {
  newBindNonce,
  newTicket,
  PAIRING_REQUEST_TTL_MS,
  ticketHash,
  verifyJoinProof,
} from '../../lib/pairing/pair-request-v2.ts';

type CreateDraft = { browserKey: string; clientAddress: string; browser: string; now: number };
type Created =
  | { ok: true; requestId: string; bindNonce: string; matchCode: string; expiresAt: number }
  | { ok: false; reason: 'first_device' | 'busy' | 'address_busy' };
type ApproveDraft = { requestId: string; approver: string; typedCode: string; now: number };
type Approved = 'approved' | 'denied' | 'not_pending' | 'not_allowed';
type CompleteDraft = { requestId: string; secret: string; signature: string; now: number };
type Completed =
  | { ok: true; deviceId: string; credential: string }
  | { ok: false; reason: JoinCompleteRefusal };

const createJoin = (superpipe({})('pairing.join.create') as PipelineAPI)
  .input(['db', 'draft'])
  .pipe(
    (db: Database, draft: CreateDraft) => {
      const held = db
        .prepare(
          `SELECT COUNT(*) AS total, COUNT(*) FILTER (WHERE client_address = ?) AS mine
           FROM pairing_requests WHERE browser_join = 1 AND granted_at IS NULL AND expires_at > ?`
        )
        .get(draft.clientAddress, draft.now) as { total: number; mine: number };
      return {
        firstDeviceOpen: new PairingRequestRepository(db).firstDeviceOpen(),
        openTotal: held.total,
        openForAddress: held.mine,
      };
    },
    ['db', 'draft'],
    'held'
  )
  .pipe(
    (held: Parameters<typeof decideJoinCreate>[0], draft: CreateDraft) => {
      const step = decideJoinCreate(held);
      return step === 'create' ? { value: draft } : { reason: { ok: false, reason: step } };
    },
    ['held', 'draft'],
    'result:created'
  )
  .pipe(
    (db: Database, draft: CreateDraft): Created => {
      db.prepare('DELETE FROM pairing_requests WHERE browser_join = 1 AND expires_at <= ?').run(
        draft.now
      );
      const requestId = randomUUID();
      const bindNonce = newBindNonce();
      const expiresAt = draft.now + PAIRING_REQUEST_TTL_MS;
      db.prepare(
        `INSERT INTO pairing_requests (id, ticket_hash, created_at, expires_at, bound_at,
           phone_key, bind_nonce, name, browser_join, client_address)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?)`
      ).run(
        requestId,
        ticketHash(newTicket()),
        draft.now,
        expiresAt,
        draft.now,
        draft.browserKey,
        bindNonce,
        draft.browser,
        draft.clientAddress
      );
      return {
        ok: true,
        requestId,
        bindNonce,
        matchCode: joinMatchCode(requestId, bindNonce),
        expiresAt,
      };
    },
    ['db', 'created'],
    'created'
  )
  .end('created') as (db: Database, draft: CreateDraft) => Created;

const approveJoin = (superpipe({})('pairing.join.approve') as PipelineAPI)
  .input(['db', 'draft'])
  .pipe(
    (db: Database, draft: ApproveDraft) => {
      const requests = new PairingRequestRepository(db);
      const approverAllowed =
        draft.approver === 'terminal'
          ? new DevicePairingRepository(db).terminalMayApprove()
          : !!db
              .prepare(
                `SELECT 1 FROM paired_devices WHERE id = ? AND kind = 'human' AND revoked_at IS NULL
                   AND id NOT LIKE 'local-rpc:%' AND id NOT LIKE 'agent-read:%'`
              )
              .get(draft.approver);
      return {
        row: requests.joinRow(draft.requestId),
        approverAllowed,
        lastResetAt: requests.lastResetAt(),
        typedCode: draft.typedCode,
        now: draft.now,
      };
    },
    ['db', 'draft'],
    'facts'
  )
  .pipe(
    (facts: Parameters<typeof decideJoinApproval>[0], draft: ApproveDraft) => {
      const step = decideJoinApproval(facts);
      return step === 'approve' || step === 'deny'
        ? { value: { ...draft, step } }
        : { reason: step };
    },
    ['facts', 'draft'],
    'result:outcome'
  )
  .pipe(
    (db: Database, approval: ApproveDraft & { step: 'approve' | 'deny' }): Approved => {
      if (approval.step === 'approve') {
        db.prepare('UPDATE pairing_requests SET approved_at = ?, approved_by = ? WHERE id = ?').run(
          approval.now,
          approval.approver,
          approval.requestId
        );
        return 'approved';
      }
      db.prepare('UPDATE pairing_requests SET denied_at = ?, expires_at = ? WHERE id = ?').run(
        approval.now,
        approval.now,
        approval.requestId
      );
      return 'denied';
    },
    ['db', 'outcome'],
    'outcome'
  )
  .end('outcome') as (db: Database, draft: ApproveDraft) => Approved;

const completeJoin = (superpipe({})('pairing.join.complete') as PipelineAPI)
  .input(['db', 'draft'])
  .pipe(
    (db: Database, draft: CompleteDraft) => {
      const requests = new PairingRequestRepository(db);
      const row = requests.joinRow(draft.requestId);
      const sentHash = secretHash(draft.secret);
      const device = row?.deviceId
        ? (db
            .prepare('SELECT revoked_at, secret_hash FROM paired_devices WHERE id = ?')
            .get(row.deviceId) as { revoked_at: number | null; secret_hash: string } | null)
        : null;
      return {
        row,
        proofValid:
          !!row &&
          verifyJoinProof(
            row.phoneKey as string,
            row.id,
            row.bindNonce as string,
            sentHash,
            draft.signature
          ),
        lastResetAt: requests.lastResetAt(),
        device: device && { revoked: device.revoked_at !== null, secretHash: device.secret_hash },
        sentHash,
        now: draft.now,
      };
    },
    ['db', 'draft'],
    'facts'
  )
  .pipe(
    (facts: Parameters<typeof decideJoinComplete>[0], draft: CompleteDraft) => {
      const step = decideJoinComplete(facts);
      if (step.action === 'refuse') return { reason: { ok: false, reason: step.reason } };
      if (step.action === 'retry')
        return { reason: { ok: true, deviceId: facts.row?.deviceId, credential: draft.secret } };
      return { value: { ...draft, sentHash: facts.sentHash, name: facts.row?.name ?? 'Browser' } };
    },
    ['facts', 'draft'],
    'result:completed'
  )
  .pipe(
    (db: Database, grant: CompleteDraft & { sentHash: string; name: string }): Completed => {
      const deviceId = randomUUID();
      db.prepare(
        `INSERT INTO paired_devices (id, name, kind, secret_hash, created_at, owner)
         VALUES (?, ?, 'human', ?, ?, 0)`
      ).run(deviceId, grant.name, grant.sentHash, grant.now);
      db.prepare('UPDATE pairing_requests SET granted_at = ?, device_id = ? WHERE id = ?').run(
        grant.now,
        deviceId,
        grant.requestId
      );
      return { ok: true, deviceId, credential: grant.secret };
    },
    ['db', 'completed'],
    'completed'
  )
  .end('completed') as (db: Database, draft: CompleteDraft) => Completed;

class BrowserJoinWriter {
  constructor(private readonly db: Database) {}

  create(browserKey: string, clientAddress: string, browser: string, now: number) {
    return createJoin(this.db, { browserKey, clientAddress, browser, now });
  }

  approve(requestId: string, approver: string, typedCode: string, now = Date.now()) {
    return approveJoin(this.db, { requestId, approver, typedCode, now });
  }

  complete(requestId: string, secret: string, signature: string, now: number) {
    return completeJoin(this.db, { requestId, secret, signature, now });
  }
}

export const browserJoinWrites = defineRepositoryOp(
  'pairing.join.write',
  'write',
  BrowserJoinWriter,
  ['create', 'approve', 'complete'] as const
);
