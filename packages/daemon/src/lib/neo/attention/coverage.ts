export const HELPER_REPORT_ATTENTION = 'helper.report';

export const coveredNeoAttention = (kind: string, covered: boolean, cardWaitProgress: unknown) =>
  covered &&
  kind !== HELPER_REPORT_ATTENTION &&
  !(kind === 'turn.report' && cardWaitProgress === true);
