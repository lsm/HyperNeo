export type NeoAskLifecycleFacts = {
  todoStates: readonly string[];
  openQuestionAdvisory: readonly number[];
  hasOpenChild: number;
  sessionStatus: string | null;
  goalStatus: string | null;
  updatedAt: number;
};

type StallScan = { before: number; includeBlocked: boolean; wakeFinishedNow: boolean };

export function decideNeoAskLifecycle(facts: NeoAskLifecycleFacts, scan?: StallScan) {
  const { todoStates, openQuestionAdvisory, hasOpenChild, sessionStatus, goalStatus, updatedAt } =
    facts;
  const inProgress = todoStates.includes('todo') || todoStates.includes('doing');
  const blocked = todoStates.includes('blocked');
  const questionOpen = openQuestionAdvisory.includes(0);
  const finished =
    !hasOpenChild &&
    todoStates.includes('done') &&
    todoStates.every((state) => state === 'done' || state === 'removed');
  return {
    settlementCandidate:
      todoStates.length > 0 && !inProgress && !blocked && !questionOpen && !hasOpenChild,
    stalled:
      scan !== undefined &&
      sessionStatus === 'active' &&
      goalStatus !== 'active' &&
      goalStatus !== 'paused' &&
      !inProgress &&
      !questionOpen &&
      (scan.includeBlocked || !blocked) &&
      (updatedAt <= scan.before || (scan.wakeFinishedNow && finished)),
    finished,
  };
}
