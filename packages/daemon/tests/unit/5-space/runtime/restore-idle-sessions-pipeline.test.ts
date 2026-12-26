import type { WorkflowDeliveryRecord } from '../../../../../space/src/external-events/delivery-types.ts';
import { describe, expect, test } from 'bun:test';
import {
  runRestoreIdleSessions,
  type RestoreIdleSessionsDeps,
} from '../../../../../space/src/tasks/restore-idle-sessions-pipeline.ts';
import type { ExternalEventRecord } from '../../../../src/lib/external-events/types.ts';

const DELIVERY: WorkflowDeliveryRecord = {
  eventId: 'evt-1',
  deliveryKey: 'key-1',
  workflowRunId: 'run-1',
  taskId: 'task-1',
  nodeId: 'node-1',
  agentName: 'coder',
  state: 'pending',
  failureReason: null,
  deliveredAt: null,
  updatedAt: 1_700_000_000_000,
};

function makeEventRecord(): ExternalEventRecord {
  return {
    eventId: 'evt-1',
    state: 'published',
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    event: {
      id: 'evt-1',
      spaceId: 'space-1',
      source: 'github',
      topic: 'github/owner/repo/pull_request/1.opened',
      occurredAt: 1_700_000_000_000,
      ingestedAt: 1_700_000_000_000,
      dedupeKey: 'dedupe-1',
      summary: 'opened',
      payload: {},
    },
  } as ExternalEventRecord;
}

interface DepsState {
  taskStatusAfterRestore: string | null | undefined;
  executionRestorableAfter: boolean | undefined;
  sessionAdoptedAfter: boolean;
  inFlight: Set<string>;
  expired: boolean;
  paused: boolean;
  spaceState: { paused: boolean; stopped: boolean } | null;
  spaceStateAfterRestore: { paused: boolean; stopped: boolean } | null;
  subscribed: boolean;
  taskStatus: string | null;
  hasIdleExecution: boolean;
  restores: string[];
  cancels: string[];
  failRestore: boolean;
  pendingAfterRestore: boolean;
  subscribedAfterRestore: boolean | undefined;
  supersededAfterRestores: number | undefined;
}

function makeDeps(state: Partial<DepsState> = {}): RestoreIdleSessionsDeps {
  const full: DepsState = {
    inFlight: new Set(),
    expired: false,
    paused: false,
    spaceState: { paused: false, stopped: false },
    spaceStateAfterRestore: null,
    subscribed: true,
    taskStatus: 'in_progress',
    hasIdleExecution: true,
    restores: [],
    cancels: [],
    failRestore: false,
    taskStatusAfterRestore: undefined,
    executionRestorableAfter: undefined,
    sessionAdoptedAfter: true,
    pendingAfterRestore: true,
    subscribedAfterRestore: undefined,
    supersededAfterRestores: undefined,
    ...state,
  };
  const restored = () => full.restores.length > 0;
  let taskAdmissionCalls = 0;
  let spaceStateCalls = 0;
  return {
    listPendingDeliveries: () => (restored() && !full.pendingAfterRestore ? [] : [DELIVERY]),
    getEventRecord: () => makeEventRecord(),
    isDeliveryInFlight: (key) => full.inFlight.has(key),
    isDeliveryExpired: () => full.expired,
    getRunSpaceId: () => (full.paused ? undefined : 'space-1'),
    isSpacePaused: () => full.paused,
    getSpaceState: async () => {
      spaceStateCalls += 1;
      if (spaceStateCalls <= 1) return full.spaceState ?? { paused: false, stopped: false };
      return full.spaceStateAfterRestore ?? full.spaceState ?? { paused: false, stopped: false };
    },
    isTargetStillSubscribed: () =>
      restored() && full.subscribedAfterRestore !== undefined
        ? full.subscribedAfterRestore
        : full.subscribed,
    isTaskAdmissible: () => {
      taskAdmissionCalls += 1;
      const status =
        taskAdmissionCalls > 1 && full.taskStatusAfterRestore !== undefined
          ? full.taskStatusAfterRestore
          : full.taskStatus;
      return (
        !!status &&
        !['cancelled', 'archived', 'done', 'stopped', 'rate_limited', 'usage_limited'].includes(
          status
        )
      );
    },
    findIdleExecutionWithDeadSession: () =>
      full.hasIdleExecution ? { executionId: 'exec-1', agentSessionId: 'session-1' } : undefined,
    restoreSession: async (target) => {
      if (full.failRestore) throw new Error('restore exploded');
      full.restores.push(target.agentName);
    },
    isExecutionRestorable: () => full.executionRestorableAfter ?? full.hasIdleExecution,
    isSessionAdopted: () => full.sessionAdoptedAfter,
    cancelSession: (sessionId) => {
      full.cancels.push(sessionId);
    },
    isRestoreSuperseded: () =>
      full.supersededAfterRestores !== undefined &&
      full.restores.length >= full.supersededAfterRestores,
  };
}

describe('runRestoreIdleSessions', () => {
  test('restores an admissible idle session', async () => {
    const deps = makeDeps();
    const outcomes = await runRestoreIdleSessions(deps);
    expect(outcomes).toEqual([{ action: 'restored', sessionId: 'session-1' }]);
    expect(deps === undefined).toBe(false);
  });

  test('skips in-flight, expired, paused-run, stopped-space, unsubscribed, and terminal-task deliveries', async () => {
    expect(await runRestoreIdleSessions(makeDeps({ inFlight: new Set(['key-1']) }))).toEqual([]);
    expect(await runRestoreIdleSessions(makeDeps({ expired: true }))).toEqual([]);
    expect(await runRestoreIdleSessions(makeDeps({ paused: true }))).toEqual([]);
    expect(
      await runRestoreIdleSessions(makeDeps({ spaceState: { paused: false, stopped: true } }))
    ).toEqual([]);
    expect(await runRestoreIdleSessions(makeDeps({ subscribed: false }))).toEqual([]);
    expect(await runRestoreIdleSessions(makeDeps({ taskStatus: 'cancelled' }))).toEqual([]);
    expect(await runRestoreIdleSessions(makeDeps({ taskStatus: null }))).toEqual([]);
  });

  test('defers restoration for rate-limited and usage-limited tasks', async () => {
    expect(await runRestoreIdleSessions(makeDeps({ taskStatus: 'rate_limited' }))).toEqual([]);
    expect(await runRestoreIdleSessions(makeDeps({ taskStatus: 'usage_limited' }))).toEqual([]);
  });

  test('skips when no idle execution with a dead session exists', async () => {
    expect(await runRestoreIdleSessions(makeDeps({ hasIdleExecution: false }))).toEqual([]);
  });

  test('tears down a restored session whose space stopped during restoration', async () => {
    const deps = makeDeps({
      spaceStateAfterRestore: { paused: false, stopped: true },
    });
    const outcomes = await runRestoreIdleSessions(deps);
    expect(outcomes).toEqual([{ action: 'skipped_inactivation', sessionId: 'session-1' }]);
  });

  test('tears down a restored session whose task or space went inactive mid-restore', async () => {
    const cancelledTask = makeDeps({ taskStatusAfterRestore: 'cancelled' });
    expect(await runRestoreIdleSessions(cancelledTask)).toEqual([
      { action: 'skipped_inactivation', sessionId: 'session-1' },
    ]);

    const stoppedTask = makeDeps({ taskStatusAfterRestore: 'stopped' });
    expect(await runRestoreIdleSessions(stoppedTask)).toEqual([
      { action: 'skipped_inactivation', sessionId: 'session-1' },
    ]);
  });

  test('leaves a repurposed session intact when its execution was rebound mid-restore', async () => {
    const outcomes = await runRestoreIdleSessions(makeDeps({ executionRestorableAfter: false }));
    expect(outcomes).toEqual([{ action: 'adopted_by_new_owner', sessionId: 'session-1' }]);
  });

  test('tears down a restored session whose execution was cancelled without rebinding', async () => {
    const outcomes = await runRestoreIdleSessions(
      makeDeps({ executionRestorableAfter: false, sessionAdoptedAfter: false })
    );
    expect(outcomes).toEqual([{ action: 'skipped_invalidation', sessionId: 'session-1' }]);
  });

  test('still tears down a rebound session whose task went inactive mid-restore', async () => {
    const outcomes = await runRestoreIdleSessions(
      makeDeps({ executionRestorableAfter: false, taskStatusAfterRestore: 'cancelled' })
    );
    expect(outcomes).toEqual([{ action: 'skipped_inactivation', sessionId: 'session-1' }]);
  });

  test('tears down a restored session whose delivery was claimed mid-restore', async () => {
    const deps = makeDeps({ pendingAfterRestore: false });
    expect(await runRestoreIdleSessions(deps)).toEqual([
      { action: 'skipped_invalidation', sessionId: 'session-1' },
    ]);
  });

  test('tears down a restored session whose target unsubscribed mid-restore', async () => {
    const deps = makeDeps({ subscribedAfterRestore: false });
    expect(await runRestoreIdleSessions(deps)).toEqual([
      { action: 'skipped_invalidation', sessionId: 'session-1' },
    ]);
  });

  test('stops restoring further targets once the runtime generation is superseded', async () => {
    const deps = makeDeps({ supersededAfterRestores: 1 });
    const scopedDeps: RestoreIdleSessionsDeps = {
      ...deps,
      listPendingDeliveries: () => [
        DELIVERY,
        { ...DELIVERY, eventId: 'evt-2', deliveryKey: 'key-2', agentName: 'reviewer' },
      ],
    };
    expect(await runRestoreIdleSessions(scopedDeps)).toEqual([
      { action: 'restored', sessionId: 'session-1' },
    ]);
  });

  test('restores nothing when superseded before the first restore', async () => {
    expect(await runRestoreIdleSessions(makeDeps({ supersededAfterRestores: 0 }))).toEqual([]);
  });

  test('records a failed outcome when restoration throws', async () => {
    const outcomes = await runRestoreIdleSessions(makeDeps({ failRestore: true }));
    expect(outcomes).toEqual([{ action: 'failed' }]);
  });

  test('a rejected first delivery does not consume the target dedupe slot', async () => {
    const expiredRecord = makeEventRecord();
    expiredRecord.createdAt = 1;
    const validRecord = makeEventRecord();
    validRecord.createdAt = Date.now();
    const deps = makeDeps();
    const scopedDeps: RestoreIdleSessionsDeps = {
      ...deps,
      listPendingDeliveries: () => [
        { ...DELIVERY, eventId: 'evt-expired', deliveryKey: 'key-expired' },
        { ...DELIVERY, eventId: 'evt-valid', deliveryKey: 'key-valid' },
      ],
      getEventRecord: (eventId) => (eventId === 'evt-expired' ? expiredRecord : validRecord),
      isDeliveryExpired: (createdAt) => createdAt <= 1,
    };
    const outcomes = await runRestoreIdleSessions(scopedDeps);
    expect(outcomes).toEqual([{ action: 'restored', sessionId: 'session-1' }]);
  });
});
