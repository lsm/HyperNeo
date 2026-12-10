import { describe, expect, test } from 'vitest';
import { decideRequestReplyOutcome } from '../../../../src/lib/neo/request-reply-outcome.ts';

const attempt = { viaWork: false, retryCount: 0, maxRetries: 2, deferred: 0 };
const failure = { kind: 'failed', message: 'Send unavailable' } as const;

describe('decideRequestReplyOutcome', () => {
  test('retries a failed send while attempts remain', () => {
    expect(decideRequestReplyOutcome({ ...attempt, sent: failure, retryCount: 1 })).toEqual({
      action: 'retry',
      error: 'Send unavailable',
    });
  });

  test('explains why the last failed attempt is final', () => {
    expect(decideRequestReplyOutcome({ ...attempt, sent: failure, retryCount: 2 })).toEqual({
      action: 'done',
      kind: 'failed',
      attentionReason: 'Send unavailable (gave up after 3 attempts)',
    });
  });

  test.each(['rate_limited: wait a minute', 'duplicate: send already queued'])(
    'defers %s up to ten times and then asks for attention',
    (reason) => {
      const sent = { kind: 'completed', value: { kind: 'rejected', reason } } as const;
      expect(decideRequestReplyOutcome({ ...attempt, sent, deferred: 9 })).toEqual({
        action: 'defer',
        deferred: 10,
      });
      expect(decideRequestReplyOutcome({ ...attempt, sent, deferred: 10 })).toEqual({
        action: 'done',
        kind: 'rejected',
        attentionReason: reason,
      });
    }
  );

  test('finishes an accepted reply without asking for attention', () => {
    const sent = { kind: 'completed', value: { kind: 'accepted' } } as const;
    expect(decideRequestReplyOutcome({ ...attempt, sent })).toEqual({
      action: 'done',
      kind: 'accepted',
    });
  });

  test('asks for attention when the work driver rejects the reply', () => {
    const sent = { kind: 'completed', value: { ok: false } } as const;
    expect(
      decideRequestReplyOutcome({
        ...attempt,
        sent,
        viaWork: true,
        workFailure: 'not_found: worker unavailable',
      })
    ).toEqual({
      action: 'done',
      kind: 'rejected',
      attentionReason: 'not_found: worker unavailable',
    });
  });
});
