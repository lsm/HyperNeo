import superpipe, { type PipelineAPI } from 'superpipe';
import { defineRepositoryOp } from '../db-gateway/db-op.ts';
import type { Database } from '../sqlite-compat.ts';
import { createHash } from 'node:crypto';
import { DevicePairingRepository, normalizePairingCode } from './device-pairing-repository.ts';
import { readRelayQrTarget, recoverPairingGrant, type RelayQrPeer } from './relay-qr-repository.ts';
import {
  decidePairRequest,
  requesterOf,
  type PairRequest,
  type PairRequestRecord,
  type PairRequestStep,
} from '../../lib/pairing/pair-request.ts';

type Redeemed = ReturnType<DevicePairingRepository['redeem']>;
type Outcome = {
  paired: Redeemed;
  pendingExpiresAt?: number;
  usedElsewhere?: true;
  refusal?: 'code_denied' | 'code_expired';
  browserCodeKind?: PairRequestRecord['kind'];
  hold?: { codeId: string; expiresAt: number };
};
type Facts = {
  repo: DevicePairingRepository;
  request: PairRequest;
  record: PairRequestRecord;
  now: number;
  peer?: RelayQrPeer;
};

const refused: Outcome = { paired: null };

function recoverCodeGrant(
  db: Database,
  request: PairRequest,
  now: number,
  peer?: RelayQrPeer
): Redeemed {
  const claimant = requesterOf(request);
  if (!claimant || request.attempt === undefined) return null;
  const codeHash = createHash('sha256').update(normalizePairingCode(request.code)).digest('hex');
  const grant = db
    .prepare(`SELECT device_id AS id FROM pairing_codes
    WHERE code_hash = ? AND requested_by = ? AND used_at IS NOT NULL AND device_id IS NOT NULL`)
    .get(codeHash, claimant) as { id: string } | null;
  const recovered = grant && recoverPairingGrant(db, grant.id, request.attempt, now, peer);
  return (
    recovered && {
      credential: recovered.credential,
      device: {
        id: recovered.device.id,
        name: recovered.device.name,
        createdAt: recovered.device.createdAt,
        kind: 'human',
      },
    }
  );
}

const applyStep: Record<PairRequestStep, (facts: Facts) => Outcome> = {
  refuse: () => refused,
  wait: ({ record, request }) => ({
    paired: null,
    pendingExpiresAt: record.expiresAt,
    hold: request.requestId ? { codeId: record.id, expiresAt: record.expiresAt } : undefined,
  }),
  record: ({ repo, record, request }) => {
    repo.recordRequester(record.id, request.name, requesterOf(request));
    return { paired: null, pendingExpiresAt: record.expiresAt };
  },
  void: ({ repo, record, now }) => {
    repo.voidCode(record.id, now);
    return { ...refused, usedElsewhere: true };
  },
  voided: () => ({ ...refused, usedElsewhere: true }),
  denied: () => ({ ...refused, refusal: 'code_denied' }),
  expired: () => ({ ...refused, refusal: 'code_expired' }),
  non_human_code_in_browser: ({ record }) => ({ ...refused, browserCodeKind: record.kind }),
  redeem: ({ repo, request, now, peer }) => ({
    paired: repo.redeem(request.code, request.name, now, peer?.credential),
  }),
};

const redeemPairRequest = (superpipe({})('pairing.redeem-request') as PipelineAPI)
  .input(['repo', 'request', 'now', 'peer', 'db'])
  .pipe(
    (
      repo: DevicePairingRepository,
      request: PairRequest,
      now: number,
      peer: RelayQrPeer | undefined,
      db: Database
    ) => {
      const record = repo.pairRequest(request.code, now);
      if (!peer) return record;
      return record?.kind === 'human' && readRelayQrTarget(db, peer, now)?.codeId === record.id
        ? record
        : null;
    },
    ['repo', 'request', 'now', 'peer', 'db'],
    'record'
  )
  .pipe(recoverCodeGrant, ['db', 'request', 'now', 'peer'], 'recovered')
  .pipe(decidePairRequest, ['record', 'request'], 'step')
  .pipe(
    (step: PairRequestStep, repo, request, record, now, peer, recovered: Redeemed) =>
      recovered ? { paired: recovered } : applyStep[step]({ repo, request, record, now, peer }),
    ['step', 'repo', 'request', 'record', 'now', 'peer', 'recovered'],
    'outcome'
  )
  .pipe(
    (
      db: Database,
      outcome: Outcome,
      record: PairRequestRecord | null,
      request: PairRequest,
      peer?: RelayQrPeer
    ) => {
      if (outcome.paired?.device.kind === 'human' && record) {
        const linked = db
          .prepare(`UPDATE pairing_codes SET device_id = ?, requested_by = COALESCE(requested_by, ?)
          WHERE id = ? AND EXISTS (SELECT 1 FROM relay_qr_joins WHERE code_id = ?)`)
          .run(outcome.paired.device.id, requesterOf(request), record.id, record.id);
        if (linked.changes && request.requestId)
          db.prepare(
            'UPDATE paired_devices SET pairing_attempt = ?, pairing_via_relay = ? WHERE id = ?'
          ).run(request.attempt ?? 0, Number(Boolean(peer)), outcome.paired.device.id);
      }
      return outcome;
    },
    ['db', 'outcome', 'record', 'request', 'peer'],
    'outcome'
  )
  .end('outcome') as (
  repo: DevicePairingRepository,
  request: PairRequest,
  now: number,
  peer: RelayQrPeer | undefined,
  db: Database
) => Outcome;

class PairingRedeemer {
  constructor(private readonly db: Database) {}

  redeem(request: PairRequest, now: number, peer?: RelayQrPeer): Outcome {
    return this.db.transaction(() =>
      redeemPairRequest(new DevicePairingRepository(this.db), request, now, peer, this.db)
    )();
  }
}

export const pairingRedeemWrite = defineRepositoryOp(
  'pairing.redeemCode.write',
  'write',
  PairingRedeemer,
  ['redeem'] as const
);
