import type { ProviderUsageResult, UsageBalance, UsageWindow } from '@hyperneo/shared/provider';
import superpipe, { type PipelineAPI } from 'superpipe';
import { connectionManager } from '../../lib/connection-manager.ts';
import { invokeOperation } from '../../lib/operations.ts';

const USAGE_TIMEOUT_MS = 60_000;

export interface UsageView {
  supported: boolean;
  detail?: string;
  limits: { label: string; percent: number; reset?: string }[];
  balances: { label: string; text: string; extra: boolean }[];
}

function usedPercent({ used, limit }: UsageWindow): number {
  if (used >= limit) return 100;
  return Math.max(0, Math.floor((used / limit) * 100));
}

function resetText(resetAt: string | null): string | undefined {
  const at = new Date(resetAt ?? Number.NaN);
  const now = new Date();
  if (!(at > now)) return undefined;
  const time = at.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
  if (at.toDateString() === now.toDateString()) return `Resets at ${time}`;
  const day = at.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
  return `Resets ${day} at ${time}`;
}

function amountText({ amount, currency }: UsageBalance): string {
  try {
    return new Intl.NumberFormat(undefined, { style: 'currency', currency }).format(amount);
  } catch {
    return `${amount.toLocaleString()} ${currency}`;
  }
}

async function askForUsage(providerId: string): Promise<ProviderUsageResult> {
  const hub = connectionManager.getHubIfConnected();
  if (!hub) throw new Error('Reconnect to read the usage.');
  return invokeOperation<ProviderUsageResult>(
    hub,
    'settings.provider.usage',
    { providerId },
    { timeout: USAGE_TIMEOUT_MS }
  );
}

function presentUsage(result: ProviderUsageResult): UsageView {
  if (!result.supported)
    return { supported: false, detail: result.detail, limits: [], balances: [] };
  return {
    supported: true,
    limits: result.windows.map((window) => ({
      label: window.label,
      percent: usedPercent(window),
      reset: resetText(window.resetAt),
    })),
    balances: (result.balances ?? []).map((balance) => ({
      label: balance.label,
      text: amountText(balance),
      extra: balance.extra === true,
    })),
  };
}

export const readProviderUsage = (superpipe({})('provider-page-usage') as PipelineAPI)
  .input(['providerId'])
  .pipe(askForUsage, 'providerId', 'result')
  .pipe(presentUsage, 'result', 'view')
  .endAsync('view') as (providerId: string) => Promise<UsageView>;
