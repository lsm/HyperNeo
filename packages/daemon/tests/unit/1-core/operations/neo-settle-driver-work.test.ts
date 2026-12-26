import { describe, expect, test } from 'bun:test';
import type { NeoWork } from '@hyperneo/shared/types/neo-context';
import {
  type NeoDriverSettleDeps,
  type NeoDriverSettleEvidence,
  planNeoDriverSettlement,
  requireNeoDriverSettled,
  settleNeoDriverWork,
} from '../../../../src/lib/neo/settle-driver-work.ts';
import type { WorkRef } from '../../../../src/lib/drivers/types.ts';

const work: NeoWork = Object.freeze({
  id: 'work-1',
  requestKey: 'root:k',
  originSessionId: 'root',
  originMessageId: 'm1',
  projectId: null,
  title: 'Font',
  instruction: 'Raise the font.',
  targetSessionId: null,
  sessionId: null,
  status: 'queued',
  report: null,
  createdAt: 1,
  updatedAt: 100,
});
const ref: WorkRef = { adapter: 'codex-desktop', id: 'thread-1' };
const receipt = { executionId: ref.id, inputId: 'dispatched-input' };
const sent = { inputBefore: 150, opening: work.instruction, receipt };
const status = (value: Record<string, unknown>) => ({
  kind: 'completed' as const,
  value: {
    ok: true,
    value: {
      lastActivityAt: 200,
      inputEvidence: {
        receipt,
        state: 'observed',
        exchangeCut: false,
        exchange: [{ at: 200, role: 'agent', text: String(value.lastReply ?? 'Shipped.') }],
      },
      exchange: [
        { at: 151, role: 'user', text: work.instruction },
        { at: 200, role: 'agent', text: String(value.lastReply ?? 'Shipped.') },
      ],
      ...value,
    },
  },
});
const evidence = (extra: Partial<NeoDriverSettleEvidence> = {}): NeoDriverSettleEvidence => ({
  startedAt: 150,
  sent,
  outcome: status({ status: 'done', lastReply: 'Shipped.', lastReplyAt: 200 }),
  continuing: false,
  now: 300,
  ...extra,
});

describe('planNeoDriverSettlement', () => {
  test('settles finished work', () => {
    expect(planNeoDriverSettlement(work, evidence())).toMatchObject({
      landed: null,
      settled: { status: 'reported', report: 'Agent: Shipped.' },
    });
  });

  test('a finished session without its dispatch receipt has no result', () => {
    expect(planNeoDriverSettlement(work, evidence({ sent: null }))).toMatchObject({
      settled: null,
    });
  });

  test('a send that just landed anchors the card and waits while the work runs', () => {
    const plan = planNeoDriverSettlement(
      work,
      evidence({
        startedAt: null,
        sent: { inputBefore: 4, opening: 'Raise the font.' },
        outcome: status({
          status: 'running',
          recentInputs: [{ at: 8, text: 'Raise the font. Neo routed this' }],
        }),
      })
    );
    expect(plan).toMatchObject({ landed: 8, settled: null });
  });

  test('a reply already complete settles on the read that finds its input', () => {
    const plan = planNeoDriverSettlement(
      work,
      evidence({
        startedAt: null,
        sent: { inputBefore: 4, opening: work.instruction, receipt },
        outcome: status({
          status: 'done',
          recentInputs: [{ at: 151, text: work.instruction }],
          inputEvidence: {
            receipt,
            state: 'observed',
            exchangeCut: false,
            exchange: [],
            replyAvailability: 'complete',
            replyReport: 'Agent: Shipped.',
          },
        }),
      })
    );
    expect(plan).toMatchObject({
      landed: 151,
      settled: { status: 'reported', report: 'Agent: Shipped.' },
    });
  });

  test('running work stays unsettled', () => {
    const plan = planNeoDriverSettlement(
      work,
      evidence({ outcome: status({ status: 'running' }) })
    );
    expect(plan.settled).toBeNull();
    expect(requireNeoDriverSettled(plan)).toEqual({ reason: 'unsettled' });
  });
});

describe('settleNeoDriverWork', () => {
  const harness = (outcome: ReturnType<typeof status>, transitioned: NeoWork | null) => {
    const calls: string[] = [];
    const deps: NeoDriverSettleDeps = {
      readStartedAt: () => 150,
      readSent: () => sent,
      isContinuing: () => false,
      readStatus: async (_work, _ref, since) => {
        calls.push(`status since ${since}`);
        return outcome;
      },
      recordProgress: (_id, _ref, landed) => {
        if (landed !== null) calls.push(`started ${landed}`);
        calls.push('recorded');
        return true;
      },
      notifyChanged: () => calls.push('changed'),
      noteUnsettled: async () => {
        calls.push('note');
      },
      forgetActivity: () => calls.push('forget'),
      transition: (_work, settled) => {
        calls.push(`transition ${settled.status}`);
        return transitioned;
      },
      anchorFollow: (_id, at) => calls.push(`anchor ${at}`),
      returnReport: async (done) => {
        calls.push(`report ${done.status}`);
      },
    };
    return { deps, calls };
  };

  test('status persistence finishes before notifying or settling the card', async () => {
    const { deps, calls } = harness(status({ status: 'done', lastReply: 'Shipped.' }), null);
    let release!: (changed: boolean) => void;
    let started!: () => void;
    const entered = new Promise<void>((resolve) => {
      started = resolve;
    });
    deps.recordProgress = () => {
      started();
      return new Promise<boolean>((resolve) => {
        release = resolve;
      });
    };
    const pending = settleNeoDriverWork(deps, work, ref);
    await entered;
    expect(calls).toEqual(['status since 150']);
    release(true);
    await pending;
    expect(calls).toContain('changed');
    expect(calls.indexOf('changed')).toBeLessThan(calls.indexOf('forget'));
  });

  test('a failed status read is recorded as unchecked and tells the UI once it flips', async () => {
    const { deps, calls } = harness({ kind: 'failed', error: 'offline' } as never, null);
    const checks: Array<[string, string]> = [];
    deps.recordProgress = (id, _ref, _landed, outcome) => {
      checks.push([id, outcome.kind]);
      return true;
    };
    expect(await settleNeoDriverWork(deps, work, ref)).toBe('unsettled');
    expect(checks).toEqual([[work.id, 'failed']]);
    expect(calls).toContain('changed');
  });

  test('finished work is reported, anchored for follow-up and returned to Neo', async () => {
    const reported = { ...work, status: 'reported' as const, report: 'Agent: Shipped.' };
    const { deps, calls } = harness(
      status({ status: 'done', lastReply: 'Shipped.', lastReplyAt: 200 }),
      reported
    );
    expect(await settleNeoDriverWork(deps, work, ref)).toEqual({
      status: 'reported',
      report: 'Agent: Shipped.',
    });
    expect(calls).toEqual([
      'status since 150',
      'recorded',
      'changed',
      'forget',
      'transition reported',
      'anchor 200',
      'report reported',
    ]);
  });

  test('running work gets its notes and is not transitioned', async () => {
    const { deps, calls } = harness(status({ status: 'running' }), null);
    expect(await settleNeoDriverWork(deps, work, ref)).toBe('unsettled');
    expect(calls).toEqual(['status since 150', 'recorded', 'changed', 'note']);
  });

  test('a lost transition race reports nothing', async () => {
    const { deps, calls } = harness(status({ status: 'failed', lastReply: 'Broke.' }), null);
    await settleNeoDriverWork(deps, work, ref);
    expect(calls).not.toContain('report failed');
    expect(calls).toContain('transition failed');
  });
});
