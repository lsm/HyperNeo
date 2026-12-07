import superpipe, { type PipelineAPI } from 'superpipe';
import { connectionManager } from '../../lib/connection-manager.ts';
import { invokeOperation } from '../../lib/operations.ts';

function setupNotice(status: number): string | null {
  if (status === 200) return null;
  if (status === 409) return 'This HyperNeo already has an owner. Ask them to allow this browser.';
  if (status === 401) return 'This setup link is invalid or expired. Open a fresh setup link.';
  if (status === 429) return 'Too many setup attempts. Try opening the link again later.';
  return 'Could not finish setup. Check the connection and open the setup link again.';
}

export type SetupRefusal = { notice: string; hasOwner: boolean };

function setupRefusal(status: number): SetupRefusal | null {
  const notice = setupNotice(status);
  return notice ? { notice, hasOwner: status === 409 } : null;
}

export const redeemSetupLink = (superpipe({})('redeem-setup-link') as PipelineAPI)
  .input(['token'])
  .pipe(
    async (token: string) => {
      const response = await fetch('/setup', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ token }),
      }).catch(() => null);
      return response?.status ?? 0;
    },
    'token',
    'status'
  )
  .pipe(setupRefusal, 'status', 'refusal')
  .endAsync('refusal') as (token: string) => Promise<SetupRefusal | null>;

type RenameResult = { ok: true } | { ok: false; reason: string };

export const renameSetupDevice = (superpipe({})('rename-setup-device') as PipelineAPI)
  .input(['name'])
  .pipe(
    async (name: string) =>
      invokeOperation<RenameResult>(await connectionManager.getHub(), 'device.rename', { name }),
    'name',
    'result'
  )
  .endAsync('result') as (name: string) => Promise<RenameResult>;
