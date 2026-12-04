export function decideRequestReplyOutcome(input: {
  sent: { kind: 'failed'; message: string } | { kind: 'completed'; value: unknown };
  viaWork: boolean;
  workFailure?: string;
  retryCount: number;
  maxRetries: number;
  deferred: number;
}):
  | { action: 'retry'; error: string }
  | { action: 'defer'; deferred: number }
  | { action: 'done'; kind: string; attentionReason?: string } {
  const { sent, viaWork, workFailure, retryCount, maxRetries, deferred } = input;
  let result: { kind: string; reason?: string };
  if (sent.kind === 'failed') {
    if (retryCount < maxRetries) return { action: 'retry', error: sent.message };
    result = {
      kind: 'failed',
      reason: `${sent.message} (gave up after ${retryCount + 1} attempts)`,
    };
  } else if (viaWork) {
    result =
      workFailure === undefined ? { kind: 'accepted' } : { kind: 'rejected', reason: workFailure };
  } else {
    result = sent.value as typeof result;
  }

  if (/^(rate_limited|duplicate):/.test(result.reason ?? '') && deferred < 10)
    return { action: 'defer', deferred: deferred + 1 };
  if (result.kind === 'accepted') return { action: 'done', kind: result.kind };
  return { action: 'done', kind: result.kind, attentionReason: result.reason ?? result.kind };
}
