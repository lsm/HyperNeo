import type { NeoTodo } from '@hyperneo/shared/types/neo-ask';
import type { NeoStepOwner, NeoStepReason } from './owner.ts';

export type NeoTurnEntry = Pick<NeoTodo, 'id' | 'title'> & {
  since: number;
} & (
    | { reason: NeoStepReason }
    | { reason: 'ask_finished' | 'follow_up_missing'; askId: string }
    | { reason: 'message_unanswered'; sessionId: string }
  );
export type NeoTurnListSource = 'compact' | 'prompt' | 'beat';
export type NeoTurnTold = { id: string; since: number; times: number };

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
export const NEO_TURN_REPEAT = 30 * MINUTE;
export const NEO_TURN_LIST_BUDGET = 4_096;

export const NEO_TURN_REASONS: Record<NeoTurnEntry['reason'], string> = {
  failed: 'it failed',
  prerequisite_gone: 'a prerequisite failed or was removed',
  no_worker: 'it is ready and the daemon cannot start it',
  plan_steps_missing: 'the plan is missing implementation steps',
  plan_check_missing: 'the current plan steps need a check',
  plan_check_failed: 'the checker rejected the plan steps',
  plan_check_silent: 'the checker returned no verdict',
  plan_signoff_missing: 'the current plan steps need human sign-off',
  work_missing: 'it has no instruction',
  environment: 'its worker hit an environment blocker',
  stalled: 'no fresh worker could take it',
  worker: 'its worker failed or needs the human',
  check: 'its pack judged the check blocked',
  idle_worker: 'its worker is idle and nothing is pending',
  wait_failed: 'its wait condition failed',
  wait_review: 'its wait is due for review',
  ask_finished: 'all todos are finished',
  follow_up_missing: 'it has no follow-up todo',
  message_unanswered: 'you acknowledged it but it still needs an answer or a next step',
};

export const neoTurnWakeEntries = (list: readonly NeoTurnEntry[]) =>
  list.filter(({ reason }) => reason !== 'plan_check_failed' && reason !== 'plan_check_silent');

export function neoTurnList(
  steps: readonly Pick<NeoTodo, 'id' | 'title'>[],
  owners: ReadonlyMap<string, NeoStepOwner>,
  _now: number,
  otherEntries: readonly NeoTurnEntry[] = []
): NeoTurnEntry[] {
  return steps
    .flatMap((step): NeoTurnEntry[] => {
      const next = owners.get(step.id);
      return next?.owner === 'neo'
        ? [{ id: step.id, title: step.title, reason: next.reason, since: next.since }]
        : [];
    })
    .concat(otherEntries)
    .sort((a, b) => a.since - b.since || a.id.localeCompare(b.id));
}

export function neoTurnListDue(
  lastShownAt: number | null,
  now: number,
  source: NeoTurnListSource
): boolean {
  return source === 'compact' || lastShownAt === null || now - lastShownAt >= NEO_TURN_REPEAT;
}

export const neoTurnTimes = (
  entry: Pick<NeoTurnEntry, 'id' | 'since'>,
  told: readonly NeoTurnTold[]
): number => told.find((item) => item.id === entry.id && item.since === entry.since)?.times ?? 0;

export function planNeoTurnList(
  list: readonly NeoTurnEntry[],
  lastShownAt: number | null,
  now: number,
  source: NeoTurnListSource,
  told?: readonly NeoTurnTold[]
): 'show' | 'none' {
  const joined = told !== undefined && list.some((entry) => !neoTurnTimes(entry, told));
  return list.length && (joined || neoTurnListDue(lastShownAt, now, source)) ? 'show' : 'none';
}

export const planNeoTurnTold = (
  list: readonly NeoTurnEntry[],
  told: readonly NeoTurnTold[]
): NeoTurnTold[] =>
  list.map(({ id, since }) => ({ id, since, times: neoTurnTimes({ id, since }, told) + 1 }));

function waited(ms: number): string {
  if (ms >= DAY) return `${Math.floor(ms / DAY)}d`;
  if (ms >= HOUR) return `${Math.floor(ms / HOUR)}h`;
  return `${Math.max(0, Math.floor(ms / MINUTE))}m`;
}

const overflowLine = (more: number) => `${more} more not shown.`;
const bytes = (text: string) => Buffer.byteLength(text, 'utf8');

export function renderNeoTurnEntry(item: NeoTurnEntry): string {
  const label =
    item.reason === 'ask_finished'
      ? 'Ask'
      : item.reason === 'message_unanswered'
        ? 'Message'
        : 'Todo';
  const action =
    item.reason === 'ask_finished'
      ? ', write the outcome with neo.matter.settle or add the next todo'
      : item.reason === 'follow_up_missing'
        ? `, add the follow-up with neo.todo.add after:[${JSON.stringify(item.id)}]`
        : '';
  return `${label} "${item.title}" (${item.id}): ${NEO_TURN_REASONS[item.reason]}${action}`;
}

export function renderNeoTurnList(list: readonly NeoTurnEntry[], now: number): string {
  const kept = [`Steps waiting on your next move (${list.length}):`];
  let used = bytes(kept[0]);
  for (const [index, item] of list.entries()) {
    const age = now - item.since;
    const line = `- ${renderNeoTurnEntry(item)}; waiting ${waited(age)}${age < NEO_TURN_REPEAT ? '; new' : ''}.`;
    const more = list.length - index - 1;
    const reserve = more ? 1 + bytes(overflowLine(more)) : 0;
    if (used + 1 + bytes(line) + reserve > NEO_TURN_LIST_BUDGET) {
      kept.push(overflowLine(list.length - index));
      break;
    }
    kept.push(line);
    used += 1 + bytes(line);
  }
  return kept.join('\n');
}

export function planNeoTurnEscalation(
  list: readonly (NeoTurnEntry & { woken: number })[],
  opened: ReadonlySet<string>,
  now: number
): NeoTurnEntry[] {
  return list.filter((item) => now - item.since >= DAY && item.woken >= 2 && !opened.has(item.id));
}
