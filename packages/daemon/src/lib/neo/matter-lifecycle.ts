export type NeoMatterLifecycleFacts = {
  todoStates: readonly string[];
  openQuestionAdvisory: readonly number[];
  hasOpenChild: number;
  sessionStatus: string | null;
  goalStatus: string | null;
  doneWhen: string | null;
  updatedAt: number;
};

type StallScan = {
  before: number | null;
  includeBlocked: boolean;
  kind: 'any' | 'idle' | 'finished';
};

export const goalOutstanding = (status: string | null) =>
  status === 'active' || status === 'paused';

export function decideNeoMatterLifecycle(facts: NeoMatterLifecycleFacts, scan?: StallScan) {
  const { todoStates, openQuestionAdvisory, hasOpenChild, sessionStatus, goalStatus, updatedAt } =
    facts;
  const outstanding = goalOutstanding(goalStatus);
  const inProgress = todoStates.includes('todo') || todoStates.includes('doing');
  const blocked = todoStates.includes('blocked');
  const questionOpen = openQuestionAdvisory.includes(0);
  const finished =
    !hasOpenChild &&
    todoStates.includes('done') &&
    todoStates.every((state) => state === 'done' || state === 'removed');
  return {
    settlementCandidate:
      !outstanding &&
      facts.doneWhen === null &&
      todoStates.length > 0 &&
      !inProgress &&
      !blocked &&
      !questionOpen &&
      !hasOpenChild,
    stalled:
      scan !== undefined &&
      sessionStatus === 'active' &&
      !outstanding &&
      !inProgress &&
      !questionOpen &&
      (scan.includeBlocked || !blocked) &&
      (scan.before === null || updatedAt <= scan.before) &&
      (scan.kind === 'any' || finished === (scan.kind === 'finished')),
    finished,
  };
}
