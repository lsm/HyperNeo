export type CodingPrCaretakerFacts = { todoClaim: boolean; owner: { archived: boolean } | null };
export type CodingPrCaretaker = { by: 'todo' } | { by: 'worker' } | { by: 'neo' };

export function planCodingPrCaretaker({ todoClaim, owner }: CodingPrCaretakerFacts) {
  if (todoClaim) return { by: 'todo' } as const;
  if (owner && !owner.archived) return { by: 'worker' } as const;
  return { by: 'neo' } as const;
}

export type CodingReminderState =
  | { state: 'got'; at: number }
  | { state: 'waiting' }
  | { state: 'lost' };
export type CodingReminderPlan =
  | { send: 'reminder'; identityText: string }
  | { send: 'card' }
  | { send: null; at?: number };

const HOUR = 3_600_000;
export const CODING_PR_REMINDER_GAPS = [2 * HOUR, 4 * HOUR, 18 * HOUR] as const;

export function planCodingReminder(
  reminders: readonly CodingReminderState[],
  gaps: readonly number[],
  now: number
): CodingReminderPlan {
  if (reminders.some(({ state }) => state === 'waiting')) return { send: null };
  const got = reminders.flatMap((item) => (item.state === 'got' ? [item.at] : []));
  const identityText = String(reminders.length);
  if (!got.length) return { send: 'reminder', identityText };
  const card = got.length >= gaps.length;
  const at = Math.max(
    Math.max(...got) + gaps[Math.min(got.length, gaps.length) - 1],
    card ? Math.min(...got) + gaps.reduce((sum, gap) => sum + gap, 0) : 0
  );
  if (at > now) return { send: null, at };
  return card ? { send: 'card' } : { send: 'reminder', identityText };
}
