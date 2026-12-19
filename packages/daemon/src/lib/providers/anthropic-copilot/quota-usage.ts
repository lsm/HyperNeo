import type { CopilotClient } from '@github/copilot-sdk';
import type { UsageWindow } from '@hyperneo/shared/provider';

type QuotaResult = Awaited<ReturnType<CopilotClient['rpc']['account']['getQuota']>>;

const MODEL_QUOTAS = [
  ['premium_interactions', 'Monthly premium requests'],
  ['chat', 'Monthly chat requests'],
] as const;

export function copilotQuotaWindows(result: QuotaResult): UsageWindow[] {
  return MODEL_QUOTAS.flatMap(([type, label]) => {
    const quota = result.quotaSnapshots[type];
    if (!quota || quota.isUnlimitedEntitlement || quota.entitlementRequests <= 0) return [];
    const resetAt = new Date(quota.resetDate ?? '');
    return [
      {
        label,
        used: quota.usedRequests,
        limit: quota.entitlementRequests,
        resetAt: Number.isNaN(resetAt.getTime()) ? null : resetAt.toISOString(),
      },
    ];
  });
}
