import { normalizeConfirmCode, PAIR_CONFIRM_ALPHABET } from '@hyperneo/shared/pair-confirm-code';

type PendingJoin = {
  requestId: string;
  browser: string | null;
  address: string | null;
  expiresAt: number;
};
type Refused = { accepted: false; reason: string };
type PendingReply = { accepted: true; pending: PendingJoin[] } | Refused;
type ApprovalReply = { accepted: true } | Refused;

const matchCodeShape = new RegExp(`^[${PAIR_CONFIRM_ALPHABET}]{4}$`);

const terminalText = (value: string | null, fallback: string) =>
  value?.replace(/[\p{C}\p{Zl}\p{Zp}]/gu, ' ').trim() || fallback;

export async function approveBrowserJoin(
  call: (name: string, input: unknown) => Promise<unknown>
): Promise<number> {
  const listed = (await call('device.pair.join.pending', {})) as PendingReply;
  if (!listed.accepted) {
    console.error(listed.reason);
    return 1;
  }
  if (!listed.pending.length) {
    console.log('No pending browser join requests.');
    return 0;
  }
  for (const [index, request] of listed.pending.entries()) {
    const browser = terminalText(request.browser, 'Unknown browser');
    const address = terminalText(request.address, 'unknown address');
    const seconds = Math.max(0, Math.ceil((request.expiresAt - Date.now()) / 1000));
    console.log(`${index + 1}. ${browser} from ${address} (${seconds}s left)`);
  }
  const selection =
    listed.pending.length === 1 ? '1' : prompt('Request number (Enter cancels):')?.trim();
  const selected =
    selection && /^[1-9]\d*$/.test(selection) ? listed.pending[Number(selection) - 1] : null;
  if (!selected) {
    console.error(selection ? 'Invalid request number.' : 'Approval cancelled.');
    return 1;
  }
  const matchCode = prompt(
    'Type the four letters from the browser you are setting up (Enter cancels):'
  )?.trim();
  if (!matchCode) {
    console.error('Approval cancelled.');
    return 1;
  }
  const normalizedCode = normalizeConfirmCode(matchCode);
  if (!matchCodeShape.test(normalizedCode)) {
    console.error('Enter the four letters shown on the browser. No approval was submitted.');
    return 1;
  }
  const approved = (await call('device.pair.join.approve', {
    requestId: selected.requestId,
    matchCode: normalizedCode,
  })) as ApprovalReply;
  if (!approved.accepted) {
    console.error(approved.reason);
    return 1;
  }
  console.log('Browser join approved.');
  return 0;
}
