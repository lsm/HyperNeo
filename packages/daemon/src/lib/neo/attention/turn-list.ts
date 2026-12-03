import type { NeoTodo } from '@hyperneo/shared/types/neo-ask';
import type { NeoStepOwner, NeoStepReason } from './owner.ts';

export type NeoTurnEntry = Pick<NeoTodo, 'id' | 'title'> & {
  reason: NeoStepReason;
  since: number;
};
export type NeoTurnListSource = 'compact' | 'prompt' | 'beat';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const SHOW_EVERY = 30 * MINUTE;
export const NEO_TURN_LIST_BUDGET = 4_096;

export const NEO_TURN_REASONS: Record<NeoStepReason, string> = {
  failed: 'it failed',
  prerequisite_gone: 'a prerequisite failed or was removed',
  unanswered: 'it waits on an answer and no card is open',
  no_worker: 'it is ready and the daemon cannot start it',
  work_missing: 'it has no instruction',
  environment: 'its worker hit an environment blocker',
  stalled: 'no fresh worker could take it',
  worker: 'its worker failed or needs the human',
  check: 'its pack judged the check blocked',
  idle_worker: 'its worker is idle and nothing is pending',
  wait_failed: 'its wait condition failed',
  wait_review: 'its wait is due for review',
};

export function neoTurnList(
  steps: readonly Pick<NeoTodo, 'id' | 'title'>[],
  owners: ReadonlyMap<string, NeoStepOwner>,
  _now: number
): NeoTurnEntry[] {
  return steps
    .flatMap((step) => {
      const next = owners.get(step.id);
      return next?.owner === 'neo'
        ? [{ id: step.id, title: step.title, reason: next.reason, since: next.since }]
        : [];
    })
    .sort((a, b) => a.since - b.since || a.id.localeCompare(b.id));
}

export function neoTurnListDue(
  lastShownAt: number | null,
  now: number,
  source: NeoTurnListSource
): boolean {
  return source === 'compact' || lastShownAt === null || now - lastShownAt >= SHOW_EVERY;
}

export function planNeoTurnList(
  list: readonly NeoTurnEntry[],
  lastShownAt: number | null,
  now: number,
  source: NeoTurnListSource
): 'show' | 'none' {
  return list.length && neoTurnListDue(lastShownAt, now, source) ? 'show' : 'none';
}

function waited(ms: number): string {
  if (ms >= DAY) return `${Math.floor(ms / DAY)}d`;
  if (ms >= HOUR) return `${Math.floor(ms / HOUR)}h`;
  return `${Math.max(0, Math.floor(ms / MINUTE))}m`;
}

const overflowLine = (more: number) => `${more} more not shown; read each with neo.todo.read.`;
const bytes = (text: string) => Buffer.byteLength(text, 'utf8');

export function renderNeoTurnList(list: readonly NeoTurnEntry[], now: number): string {
  const kept = [`Steps waiting on your next move (${list.length}):`];
  let used = bytes(kept[0]);
  for (const [index, item] of list.entries()) {
    const age = now - item.since;
    const line = `- Todo "${item.title}" (${item.id}): ${NEO_TURN_REASONS[item.reason]}; waiting ${waited(age)}${age < SHOW_EVERY ? '; new' : ''}.`;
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
  list: readonly NeoTurnEntry[],
  opened: ReadonlySet<string>,
  now: number
): NeoTurnEntry[] {
  return list.filter((item) => now - item.since >= DAY && !opened.has(item.id));
}
