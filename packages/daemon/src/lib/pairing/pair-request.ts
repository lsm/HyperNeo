import { createHash } from 'node:crypto';
import type { DeviceKind } from '../../storage/repositories/device-pairing-repository.ts';
import { canUseDeviceCookie } from './device-cookie.ts';

export interface PairRequest {
  code: string;
  name: string;
  requestId?: string;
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
  | 'daemon_code_in_browser'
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
  if (request.browser && !canUseDeviceCookie(record.kind)) return 'daemon_code_in_browser';
  if (record.twoWay && !request.requestId) return 'refuse';
  if (record.requestedName === null) return record.approved ? 'redeem' : 'record';
  if (record.requestedName !== request.name || record.requestedBy !== requesterOf(request))
    return 'void';
  return record.approved ? 'redeem' : 'wait';
}
