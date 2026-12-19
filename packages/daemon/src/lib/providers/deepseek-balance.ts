import type { UsageBalance } from '@hyperneo/shared/provider';
import { z } from 'zod';

const BalanceSchema = z.object({
  balance_infos: z.array(
    z.object({ currency: z.string().min(1), total_balance: z.string().trim().min(1) })
  ),
});

export function deepseekBalances(payload: unknown): UsageBalance[] {
  const parsed = BalanceSchema.safeParse(payload);
  const balances = parsed.data?.balance_infos.map((info) => ({
    label: 'Balance',
    amount: Number(info.total_balance),
    currency: info.currency,
  }));
  if (!balances || balances.some(({ amount }) => !Number.isFinite(amount))) {
    throw new Error('DeepSeek balance response was malformed.');
  }
  return balances;
}
