import type { NeoTodo } from '@hyperneo/shared/types/neo-ask';
import type { NeoStepOwner, NeoStepReason } from './owner.ts';

export type NeoTurnEntry = Pick<NeoTodo, 'id' | 'title'> & {
  since: number;
  detail?: string;
} & (
    | { reason: NeoStepReason }
    | { reason: 'ask_finished'; askId: string; doneWhen?: string }
    | { reason: 'follow_up_missing'; askId: string }
    | { reason: 'message_unanswered'; sessionId: string }
  );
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
  worktree: 'its worker left files in its folder',
  worker: 'its worker failed or needs the human',
  check: 'its pack judged the check blocked',
  idle_worker: 'its worker is idle and nothing is pending',
  pack_stuck: 'what it waits on has stopped moving',
  wait_failed: 'its wait condition failed',
  wait_review: 'its wait is due for review',
  ask_finished: 'all todos are finished',
  follow_up_missing: 'it has no follow-up todo',
  message_unanswered: 'you acknowledged it but it still needs an answer or a next step',
};

const neoTurnReason = ({ reason, detail }: Pick<NeoTurnEntry, 'reason' | 'detail'>) =>
  detail ? `${NEO_TURN_REASONS[reason]}: ${detail}` : NEO_TURN_REASONS[reason];

export const onlyNeoCanResolve = ({ reason }: Pick<NeoTurnEntry, 'reason'>) =>
  reason.startsWith('plan_') ||
  reason === 'ask_finished' ||
  reason === 'follow_up_missing' ||
  reason === 'message_unanswered';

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
      if (next?.owner !== 'neo') return [];
      const { owner: _owner, ...entry } = next;
      return [{ id: step.id, title: step.title, ...entry }];
    })
    .concat(otherEntries)
    .sort((a, b) => a.since - b.since || a.id.localeCompare(b.id));
}

export const neoTurnTimes = (
  entry: Pick<NeoTurnEntry, 'id' | 'since'>,
  told: readonly NeoTurnTold[]
): number => told.find((item) => item.id === entry.id && item.since === entry.since)?.times ?? 0;

export function renderNeoTurnEntry(item: NeoTurnEntry): string {
  const label =
    item.reason === 'ask_finished'
      ? 'Ask'
      : item.reason === 'message_unanswered'
        ? 'Message'
        : 'Todo';
  const action =
    item.reason === 'ask_finished'
      ? item.doneWhen
        ? `. It is a goal, done when: ${item.doneWhen}\nYour job is to bring this goal closer. Read its results so far, then add the todo that moves it forward most. If something failed or is stuck, find another way and have an agent do it. Before you ask the human anything, use memory.search for how they want such work done; what they leave to agents, an agent does. Once the goal is met, show them the evidence and settle after they agree`
        : ', write the outcome with neo.matter.settle or add the next todo'
      : item.reason === 'follow_up_missing' && !item.detail
        ? `, add the follow-up with neo.todo.add after:[${JSON.stringify(item.id)}]`
        : '';
  const reason =
    item.reason === 'follow_up_missing' && item.detail ? item.detail : neoTurnReason(item);
  return `${label} "${item.title}" (${item.id}): ${reason}${action}`;
}

export function planNeoTurnEscalation(
  list: readonly (NeoTurnEntry & { woken: number })[],
  opened: ReadonlySet<string>,
  now: number
): NeoTurnEntry[] {
  return list.filter((item) => now - item.since >= DAY && item.woken >= 2 && !opened.has(item.id));
}
