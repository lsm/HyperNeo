import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { DeviceKind } from '../../storage/repositories/device-pairing-repository.ts';

export const pairingAttempt = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional();
export const PAIRING_RECOVERY_MS = 24 * 60 * 60_000;

export interface PairRequest {
  code: string;
  name: string;
  requestId?: string;
  attempt?: number;
  browser?: boolean;
}

export interface PairRequestRecord {
  id: string;
  kind: DeviceKind;
  approved: boolean;
  requestedName: string | null;
  requestedBy: string | null;
  voided: boolean;
  denied: boolean;
  expired: boolean;
  expiresAt: number;
  twoWay: boolean;
}

export type PairRequestStep =
  | 'refuse'
  | 'record'
  | 'wait'
  | 'redeem'
  | 'void'
  | 'voided'
  | 'denied'
  | 'non_human_code_in_browser'
  | 'expired';

export const requesterOf = ({ requestId }: PairRequest): string | null =>
  requestId ? createHash('sha256').update(requestId).digest('hex') : null;

export function decidePairRequest(
  record: PairRequestRecord | undefined,
  request: PairRequest
): PairRequestStep {
  if (!record) return 'refuse';
  if (record.voided) return 'voided';
  if (record.denied) return 'denied';
  if (record.expired) return 'expired';
  if (request.browser && record.kind !== 'human') return 'non_human_code_in_browser';
  if (record.twoWay && !request.requestId) return 'refuse';
  if (record.requestedName === null) return record.approved ? 'redeem' : 'record';
  if (record.requestedName !== request.name || record.requestedBy !== requesterOf(request))
    return 'void';
  return record.approved ? 'redeem' : 'wait';
}
