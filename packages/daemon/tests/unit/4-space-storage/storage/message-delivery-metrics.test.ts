import { describe, expect, it, beforeEach } from 'bun:test';
import {
  DeliveryMetrics,
  emitMessageDeliveryLifecycleEvent,
  fingerprintDeliveryClaim,
} from '../../../../src/lib/agent/message-delivery-metrics';
import {
  clearStructuredLogSubscribers,
  subscribeToStructuredLogs,
} from '../../../../src/lib/logger';

describe('message delivery lifecycle events', () => {
  it('correlates claims without exposing the full token or payload content', () => {
    const token = 'secret-claim-token-value';
    const events: Array<{ message: string; metadata: Record<string, unknown> }> = [];
    const unsubscribe = subscribeToStructuredLogs((event) => events.push(event));
    try {
      const claimFingerprint = fingerprintDeliveryClaim(token);
      expect(claimFingerprint).toHaveLength(16);
      expect(claimFingerprint).not.toContain(token);
      emitMessageDeliveryLifecycleEvent('claim', {
        jobId: 'job-1',
        claimFingerprint,
        sessionId: 'session-1',
        messageUuid: 'message-1',
      });
    } finally {
      unsubscribe();
      clearStructuredLogSubscribers();
    }

    expect(events).toHaveLength(1);
    expect(events[0].message).toBe('message_delivery.lifecycle');
    expect(events[0].metadata).toMatchObject({
      event: 'claim',
      jobId: 'job-1',
      claimFingerprint: fingerprintDeliveryClaim(token),
    });
    expect(JSON.stringify(events[0])).not.toContain(token);
  });
});

describe('DeliveryMetrics (task #861 item 13)', () => {
  let metrics: DeliveryMetrics;

  beforeEach(() => {
    metrics = new DeliveryMetrics();
  });

  describe('reclaim-skip outcomes (duplicates prevented)', () => {
    it('counts each skip outcome independently', () => {
      metrics.recordReclaimSkip('alreadyConsumed');
      metrics.recordReclaimSkip('alreadyConsumed');
      metrics.recordReclaimSkip('alreadySubmitted');
      metrics.recordReclaimSkip('noContent');
      const { reclaimSkips } = metrics.snapshot();
      expect(reclaimSkips).toEqual({
        alreadyConsumed: 2,
        alreadySubmitted: 1,
        noContent: 1,
        turn_terminated: 0,
      });
    });

    it('turn_terminated counts a consumed turn whose turn already ended (zombie self-heal)', () => {
      metrics.recordReclaimSkip('turn_terminated');
      metrics.recordReclaimSkip('turn_terminated');
      const { reclaimSkips } = metrics.snapshot();
      expect(reclaimSkips.turn_terminated).toBe(2);
    });

    it('alreadyConsumed + alreadySubmitted are the duplicates-prevented leading indicator', () => {
      metrics.recordReclaimSkip('alreadyConsumed');
      metrics.recordReclaimSkip('alreadySubmitted');
      const { reclaimSkips } = metrics.snapshot();
      expect(reclaimSkips.alreadyConsumed + reclaimSkips.alreadySubmitted).toBeGreaterThan(0);
    });
  });

  describe('sample percentiles', () => {
    it('reports null percentiles before any sample', () => {
      const snap = metrics.snapshot();
      expect(snap.residualWindowP50).toBeNull();
      expect(snap.residualWindowP99).toBeNull();
      expect(snap.residualWindowSamples).toBe(0);
    });

    it('interpolates P50/P99 between samples', () => {
      for (const ms of [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]) metrics.recordAckWait(ms, 'acknowledged');
      const snap = metrics.snapshot();
      expect(snap.ackWaitP50).toBeCloseTo(5.5, 5);
      expect(snap.ackWaitP99).toBeCloseTo(9.91, 2);
    });

    it('caps the sample window (bounded memory over a long-running daemon)', () => {
      for (let i = 0; i < 5000; i++) metrics.recordAckWait(i, 'acknowledged');
      expect(metrics.snapshot().ackWaitSamples).toBe(1000);
    });
  });

  describe('dead-letter counter (retry-storm signal)', () => {
    it('counts dead-lettered deliveries cumulatively in the snapshot', () => {
      expect(metrics.snapshot().deadLetters).toBe(0);
      metrics.recordDeadLetter();
      metrics.recordDeadLetter();
      expect(metrics.snapshot().deadLetters).toBe(2);
    });
  });

  describe('steer acknowledgment waits', () => {
    it('computes P50/P99 over wait samples and counts timeouts separately', () => {
      for (const ms of [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]) metrics.recordAckWait(ms, 'acknowledged');
      metrics.recordAckWait(31_000, 'ack_timeout');
      const snap = metrics.snapshot();
      expect(snap.ackWaitSamples).toBe(11);
      expect(snap.ackWaitTimeouts).toBe(1);
      expect(snap.ackWaitP50).toBe(6);
      expect(snap.ackWaitP99).toBeGreaterThan(10);
    });

    it('ignores non-finite or negative wait samples', () => {
      metrics.recordAckWait(5, 'acknowledged');
      metrics.recordAckWait(NaN, 'acknowledged');
      metrics.recordAckWait(-1, 'ack_timeout');
      metrics.recordAckWait(Infinity, 'acknowledged');
      const snap = metrics.snapshot();
      expect(snap.ackWaitSamples).toBe(1);
      expect(snap.ackWaitTimeouts).toBe(0);
    });

    it('reports null percentiles before any sample', () => {
      const snap = metrics.snapshot();
      expect(snap.ackWaitP50).toBeNull();
      expect(snap.ackWaitP99).toBeNull();
      expect(snap.ackWaitSamples).toBe(0);
    });
  });

  describe('session initialization durations', () => {
    it('computes P50/P99 and counts never-progressed initializations', () => {
      for (const ms of [10, 20, 30, 40]) {
        metrics.recordInitializationDuration(ms, 'progressed');
      }
      metrics.recordInitializationDuration(500_000, 'never_progressed');
      const snap = metrics.snapshot();
      expect(snap.initializationSamples).toBe(5);
      expect(snap.initializationNeverProgressed).toBe(1);
      expect(snap.initializationP50).toBe(30);
      expect(snap.initializationP99).toBeGreaterThan(100_000);
    });

    it('ignores invalid duration samples', () => {
      metrics.recordInitializationDuration(NaN, 'progressed');
      metrics.recordInitializationDuration(-3, 'never_progressed');
      expect(metrics.snapshot().initializationSamples).toBe(0);
      expect(metrics.snapshot().initializationNeverProgressed).toBe(0);
    });
  });
});
