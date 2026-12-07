export const coveredNeoAttention = (kind: string, covered: boolean, cardWaitProgress: unknown) =>
  covered && !(kind === 'turn.report' && cardWaitProgress === true);
