import type { WorkRef } from '../drivers/types.ts';

export type NeoRemainingReport = { at: number; session: string; items: string[] };

export type NeoRemaining =
  | { legacy: true }
  | {
      asked?: { at: number; key: string; input: string | null; doer: string };
      report?: NeoRemainingReport;
    };

export function planNeoRemainingRecord(
  todo: { remaining: NeoRemaining | null; doer: WorkRef | null },
  sender: { session: string; ref: WorkRef },
  report: { items: string[] },
  now: number
): NeoRemainingReport | null {
  const { doer, remaining } = todo;
  if (
    !doer ||
    (remaining && 'legacy' in remaining) ||
    doer.adapter !== sender.ref.adapter ||
    doer.id !== sender.ref.id ||
    doer.daemon !== sender.ref.daemon
  )
    return null;
  return { at: now, session: sender.session, items: report.items };
}
