import { createHash } from 'node:crypto';
import { normalizeConfirmCode, PAIR_CONFIRM_ALPHABET } from '@hyperneo/shared/pair-confirm-code';
import type { PairingRequestRow } from './pair-request-v2.ts';

export const JOIN_OPEN_CAP = 16;
export const JOIN_OPEN_PER_ADDRESS = 2;

export const secretHash = (secret: string) => createHash('sha256').update(secret).digest('hex');

export const joinCompleteMessage = (requestId: string, bindNonce: string, hash: string) =>
  `join-complete:${requestId}:${bindNonce}:${hash}`;

export const joinPollMessage = (requestId: string, bindNonce: string) =>
  `join-poll:${requestId}:${bindNonce}`;

export function joinMatchCode(requestId: string, bindNonce: string): string {
  const digest = createHash('sha256').update(`join:${requestId}:${bindNonce}`).digest('hex');
  let number = BigInt(`0x${digest.slice(0, 16)}`);
  let letters = '';
  for (let index = 0; index < 4; index++) {
    letters += PAIR_CONFIRM_ALPHABET[Number(number % 20n)];
    number /= 20n;
  }
  return letters;
}

export function decideJoinCreate(input: {
  firstDeviceOpen: boolean;
  openTotal: number;
  openForAddress: number;
}): 'create' | 'first_device' | 'busy' | 'address_busy' {
  if (input.firstDeviceOpen) return 'first_device';
  if (input.openForAddress >= JOIN_OPEN_PER_ADDRESS) return 'address_busy';
  return input.openTotal >= JOIN_OPEN_CAP ? 'busy' : 'create';
}

export const generationCurrent = (row: PairingRequestRow, lastResetAt: number | null) =>
  lastResetAt === null || row.createdAt > lastResetAt;

const open = (row: PairingRequestRow, now: number) =>
  row.grantedAt === null &&
  row.deniedAt === null &&
  row.cancelledAt === null &&
  row.expiresAt > now;

export function decideJoinApproval(input: {
  row: PairingRequestRow | null;
  approverAllowed: boolean;
  lastResetAt: number | null;
  typedCode: string;
  now: number;
}): 'approve' | 'deny' | 'not_pending' | 'not_allowed' {
  const { row, now } = input;
  if (!input.approverAllowed) return 'not_allowed';
  if (
    !row ||
    !open(row, now) ||
    row.approvedAt !== null ||
    !generationCurrent(row, input.lastResetAt)
  )
    return 'not_pending';
  const code = joinMatchCode(row.id, row.bindNonce as string);
  return normalizeConfirmCode(input.typedCode) === code ? 'approve' : 'deny';
}

export type JoinCompleteRefusal =
  | 'not_found'
  | 'bad_proof'
  | 'cancelled'
  | 'denied'
  | 'expired'
  | 'not_approved'
  | 'revoked'
  | 'wrong_secret';

export function decideJoinComplete(input: {
  row: PairingRequestRow | null;
  proofValid: boolean;
  lastResetAt: number | null;
  device: { revoked: boolean; secretHash: string } | null;
  sentHash: string;
  now: number;
}): { action: 'grant' } | { action: 'retry' } | { action: 'refuse'; reason: JoinCompleteRefusal } {
  const { row, device } = input;
  const refuse = (reason: JoinCompleteRefusal) => ({ action: 'refuse' as const, reason });
  if (!row) return refuse('not_found');
  if (!input.proofValid) return refuse('bad_proof');
  if (row.cancelledAt !== null) return refuse('cancelled');
  if (row.deniedAt !== null) return refuse('denied');
  if (row.expiresAt <= input.now) return refuse('expired');
  if (!generationCurrent(row, input.lastResetAt)) return refuse('cancelled');
  if (row.grantedAt !== null) {
    if (!device || device.revoked) return refuse('revoked');
    return device.secretHash === input.sentHash ? { action: 'retry' } : refuse('wrong_secret');
  }
  return row.approvedAt === null ? refuse('not_approved') : { action: 'grant' };
}
