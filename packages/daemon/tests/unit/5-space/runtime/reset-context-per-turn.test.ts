import { mockMailboxAdmission } from '../../../helpers/mock-mailbox-admission';
import { writeThroughRepo } from '../../../helpers/sdk-message-writes';
import { describe, expect, it, mock } from 'bun:test';
import type { SDKMessage } from '@hyperneo/shared/sdk';
import type { AgentSession } from '../../../../src/lib/agent/agent-session.ts';
import { ClearConversationCancelledError } from '../../../../src/lib/agent/agent-session.ts';
import { signalDeliveryConsumed } from '../../../../src/lib/agent/message-delivery';
import {
  ensurePromptInTransaction as ensurePrompt,
  PromptContentConflictError,
} from '../../../../src/lib/agent/message-delivery-outbox';
import {
  QueryModeHandler,
  type QueryModeHandlerContext,
} from '../../../../src/lib/agent/query-mode-handler.ts';
import type { TaskAgentManagerConfig } from '../../../../../space/src/runtime/task-agent-manager.ts';
import { TaskAgentManager } from '../../../../../space/src/runtime/task-agent-manager.ts';
import { createOutboxTestDb, type OutboxTestDb } from '../../../helpers/outbox-test-db';

const SESSION_ID = 'reviewer-session-1';
const RUN_ID = 'run-1';
const WORKFLOW_ID = 'wf-1';
const NODE_ID = 'node-review';
const AGENT_NAME = 'reviewer';

interface MockSessionOptions {
  sdkSessionId?: string;
  status?: string;
}

function makeManager(opts: {
  slotResets?: boolean;
  nodeMissing?: boolean;
  nodeEmptyAgents?: boolean;
  hasActiveDeliveryJob?: boolean;
  deliveryContent?: { sendStatus: string };
  parentTaskStatus?: string;
  reopenDbId?: string;
  failedDbId?: string;
  enqueueThrows?: boolean;
  unconsumedCounts?: Record<string, number>;
  outbox?: OutboxTestDb;
}): {
  manager: TaskAgentManager;
  session: Record<string, ReturnType<typeof mock>>;
} {
  const clearMock = mock(async () => {});
  const ensureStartedMock = mock(async () => ({ started: false }));
  const enqueueMock = mock(async () => {});
  const replayMock = mock(async () => ({ success: true, messageCount: 0 }));
  const getProcessingState = mock(() => ({ status: 'idle' }));
  const saveUserMessage = mock(() => 'db-id');
  const jobQueueEnqueue = mock(
    (args: { payload?: { sessionId?: string; messageUuid?: string } }) => {
      if (opts.enqueueThrows) throw new Error('job queue unavailable');
      const uuid = args?.payload?.messageUuid;
      if (uuid) signalDeliveryConsumed(args!.payload!.sessionId!, uuid);
      return { id: 'job-1' };
    }
  );
  const reopenDeliveryByUuid = mock(() => opts.reopenDbId ?? null);
  const markDeliveryDeferredByUuid = mock(() => null);
  const markDeliveryFailedByUuid = mock(() => opts.failedDbId ?? null);
  const getUserMessageIdsByStatus = mock((_sessionId: string, status: string) =>
    Array.from({ length: opts.unconsumedCounts?.[status] ?? 0 }, (_, i) => ({
      dbId: `db-${status}-${i}`,
      uuid: `uuid-${status}-${i}`,
      timestamp: 0,
    }))
  );
  const publishStatusChanged = mock(async () => {});

  function makeSession(o: MockSessionOptions) {
    return {
      session: { id: SESSION_ID, sdkSessionId: o.sdkSessionId },
      getProcessingState,
      getSessionData: () => ({ id: SESSION_ID, workspacePath: null }),
      updateMetadata: () => {},
      handleQueryTrigger: replayMock,
      ensureQueryStarted: ensureStartedMock,
      clearConversationContext: clearMock,
      messageQueue: { enqueueWithId: enqueueMock, size: () => 0 },
    } as unknown as AgentSession;
  }

  const slot = {
    agentId: 'Reviewer',
    name: AGENT_NAME,
    ...(opts.slotResets ? { resetContextPerTurn: true } : {}),
  };
  const workflow = {
    nodes: opts.nodeMissing
      ? []
      : [{ id: NODE_ID, name: 'Review', agents: opts.nodeEmptyAgents ? [] : [slot] }],
  };

  const config = {
    db: {
      writeSDKMessage: writeThroughRepo,
      getDatabase: () => (opts.outbox ? opts.outbox.db : {}),
      saveUserMessage,
      getUserMessageIdsByStatus,
      getSDKMessageRepo: () =>
        opts.outbox
          ? opts.outbox.sdkRepo
          : {
              getDeliveryContent: () => opts.deliveryContent ?? null,
              reopenDeliveryByUuid,
              markDeliveryFailedByUuid,
              markDeliveryDeferredByUuid,
            },
      getJobQueueRepo: () =>
        opts.outbox
          ? opts.enqueueThrows
            ? mockMailboxAdmission(opts.outbox.breakingEnqueue())
            : opts.outbox.jobQueue
          : {
              activeDeliveryMessageUuids: () =>
                new Set<string>(opts.hasActiveDeliveryJob ? ['pending-job'] : []),
              enqueue: jobQueueEnqueue,
            },
    },
    internalEventBus: {
      subscribe: mock(() => () => {}),
      publish: publishStatusChanged,
    },
    nodeExecutionRepo: {
      getByAgentSessionId: mock(() => ({
        workflowRunId: RUN_ID,
        workflowNodeId: NODE_ID,
        agentName: AGENT_NAME,
        agentSessionId: SESSION_ID,
      })),
      listByAgentSessionId: mock(() => []),
    },
    workflowRunRepo: {
      getRun: mock(() => ({ workflowId: WORKFLOW_ID })),
    },
    taskRepo: {
      getTask: mock(() =>
        opts.parentTaskStatus
          ? { id: 'task-1', status: opts.parentTaskStatus, workflowRunId: RUN_ID }
          : null
      ),
      listByWorkflowRunIncludingArchived: mock(() => []),
    },
    spaceWorkflowManager: {
      getWorkflow: mock(() => workflow),
      getWorkflowForRun: mock(() => workflow),
    },
  } as unknown as TaskAgentManagerConfig;

  const manager = new TaskAgentManager(config);
  return {
    manager,
    session: {
      clearMock,
      ensureStartedMock,
      enqueueMock,
      replayMock,
      getProcessingState,
      saveUserMessage,
      jobQueueEnqueue,
      reopenDeliveryByUuid,
      markDeliveryDeferredByUuid,
      markDeliveryFailedByUuid,
      getUserMessageIdsByStatus,
      publishStatusChanged,
    },
  };
}

function indexSession(manager: TaskAgentManager, session: AgentSession): void {
  (manager as unknown as { agentSessionIndex: Map<string, AgentSession> }).agentSessionIndex.set(
    SESSION_ID,
    session
  );
}

function attachSessionToTask(manager: TaskAgentManager, session: AgentSession): void {
  const subSessions = (
    manager as unknown as { subSessions: Map<string, Map<string, AgentSession>> }
  ).subSessions;
  subSessions.set('task-1', new Map([[SESSION_ID, session]]));
}

describe('injectMessageIntoSession — v2 idempotent persist (Codex P1)', () => {
  function liveSession(session: {
    ensureStartedMock: ReturnType<typeof mock>;
    clearMock: ReturnType<typeof mock>;
    enqueueMock: ReturnType<typeof mock>;
    replayMock: ReturnType<typeof mock>;
  }): AgentSession {
    return {
      session: { id: SESSION_ID, sdkSessionId: 'prior-sdk-session' },
      getProcessingState: () => ({ status: 'idle' }),
      ensureQueryStarted: session.ensureStartedMock,
      handleQueryTrigger: session.replayMock,
      clearConversationContext: session.clearMock,
      messageQueue: { enqueueWithId: session.enqueueMock, size: () => 0 },
      stateManager: { setQueuedIfIdle: mock(async () => true) },
    } as unknown as AgentSession;
  }

  function seededUserMessage(uuid: string, text: string): SDKMessage {
    return {
      type: 'user',
      uuid,
      session_id: SESSION_ID,
      parent_tool_use_id: null,
      isSynthetic: true,
      inputKind: 'task',
      message: { role: 'user', content: [{ type: 'text', text }] },
    } as SDKMessage;
  }

  function seedDeliveryRow(outbox: OutboxTestDb, uuid: string, text: string): string {
    const { dbMessageId } = ensurePrompt({
      maxRetries: 8,
      db: outbox.db,
      sdkMessageRepo: outbox.sdkRepo,
      jobQueue: outbox.jobQueue,
      sessionId: SESSION_ID,
      message: seededUserMessage(uuid, text),
      delivery: { origin: 'space_inject' },
    });
    return dbMessageId;
  }

  it('first inject enqueues a durable mailbox entry the lane materializes', async () => {
    const outbox = createOutboxTestDb();
    const { manager, session } = makeManager({ outbox });
    indexSession(manager, liveSession(session));

    const messageId = await manager.injectSubSessionMessage(
      SESSION_ID,
      '─── Message from coder ───',
      true
    );

    expect(typeof messageId).toBe('string');
    expect(outbox.pendingMailboxJobCount(SESSION_ID, messageId)).toBe(1);
    expect(outbox.userRowCount(SESSION_ID)).toBe(0);
    expect(outbox.pendingDeliveryJobCount(SESSION_ID)).toBe(0);
  });

  it('a retry finding an existing CONSUMED row does not re-persist or re-enqueue (no re-drive)', async () => {
    const { manager, session } = makeManager({ deliveryContent: { sendStatus: 'consumed' } });
    indexSession(manager, liveSession(session));

    await manager.injectSubSessionMessage(SESSION_ID, '─── Message from coder ───', true);

    expect(session.saveUserMessage).not.toHaveBeenCalled();
    expect(session.jobQueueEnqueue).not.toHaveBeenCalled();
  });

  it('a retry finding an existing FAILED row rides the mailbox lane without minting a duplicate row', async () => {
    const outbox = createOutboxTestDb();
    const dbId = seedDeliveryRow(outbox, 'msg-failed-retry', '─── Message from coder ───');
    outbox.completeDeliveryJobs(SESSION_ID, 'msg-failed-retry');
    outbox.sdkRepo.updateMessageStatus([dbId], 'failed');
    const { manager, session } = makeManager({ outbox });
    indexSession(manager, liveSession(session));

    const returned = await manager.injectSubSessionMessage(
      SESSION_ID,
      '─── Message from coder ───',
      true,
      undefined,
      'immediate',
      undefined,
      'msg-failed-retry'
    );

    expect(returned).toBe('msg-failed-retry');
    expect(outbox.pendingMailboxJobCount(SESSION_ID, 'msg-failed-retry')).toBe(1);
    expect(outbox.sendStatus(SESSION_ID, 'msg-failed-retry')).toBe('failed');
    expect(outbox.userRowCount(SESSION_ID)).toBe(1);
    expect(outbox.pendingDeliveryJobCount(SESSION_ID, 'msg-failed-retry')).toBe(0);
  });

  it('a settled-then-failed row does not queue the idle session on an immediate retry', async () => {
    const outbox = createOutboxTestDb();
    const dbId = seedDeliveryRow(outbox, 'msg-settled-failed', '─── Message from coder ───');
    outbox.completeDeliveryJobs(SESSION_ID, 'msg-settled-failed');
    outbox.db
      .prepare(`UPDATE sdk_messages SET send_status = 'failed', consumed_seq = 1 WHERE id = ?`)
      .run(dbId);
    const { manager, session } = makeManager({ outbox });
    const setQueuedIfIdle = mock(async () => true);
    const live = {
      session: { id: SESSION_ID, sdkSessionId: 'prior-sdk-session' },
      getProcessingState: () => ({ status: 'idle' }),
      ensureQueryStarted: session.ensureStartedMock,
      handleQueryTrigger: session.replayMock,
      clearConversationContext: session.clearMock,
      messageQueue: { enqueueWithId: session.enqueueMock, size: () => 0 },
      stateManager: { setQueuedIfIdle },
    } as unknown as AgentSession;
    indexSession(manager, live);

    const returned = await manager.injectSubSessionMessage(
      SESSION_ID,
      '─── Message from coder ───',
      true,
      undefined,
      'immediate',
      undefined,
      'msg-settled-failed'
    );

    expect(returned).toBe('msg-settled-failed');
    expect(outbox.pendingMailboxJobCount(SESSION_ID, 'msg-settled-failed')).toBe(1);
    expect(setQueuedIfIdle).not.toHaveBeenCalled();
  });

  it('a second inject reusing a pending uuid with different content rejects before enqueue', async () => {
    const outbox = createOutboxTestDb();
    const { manager, session } = makeManager({ outbox });
    indexSession(manager, liveSession(session));

    await manager.injectSubSessionMessage(
      SESSION_ID,
      'first body',
      true,
      undefined,
      'immediate',
      undefined,
      'msg-pending-reuse'
    );
    expect(outbox.pendingMailboxJobCount(SESSION_ID, 'msg-pending-reuse')).toBe(1);

    await expect(
      manager.injectSubSessionMessage(
        SESSION_ID,
        'second body',
        true,
        undefined,
        'immediate',
        undefined,
        'msg-pending-reuse'
      )
    ).rejects.toBeInstanceOf(PromptContentConflictError);
    expect(outbox.pendingMailboxJobCount(SESSION_ID, 'msg-pending-reuse')).toBe(1);
  });

  it('a failed-row retry with conflicting content rejects before the mailbox handoff', async () => {
    const outbox = createOutboxTestDb();
    const dbId = seedDeliveryRow(outbox, 'msg-conflict-retry', 'original body');
    outbox.completeDeliveryJobs(SESSION_ID, 'msg-conflict-retry');
    outbox.sdkRepo.updateMessageStatus([dbId], 'failed');
    const { manager, session } = makeManager({ outbox });
    indexSession(manager, liveSession(session));

    await expect(
      manager.injectSubSessionMessage(
        SESSION_ID,
        'conflicting body',
        true,
        undefined,
        'immediate',
        undefined,
        'msg-conflict-retry'
      )
    ).rejects.toBeInstanceOf(PromptContentConflictError);

    expect(outbox.sendStatus(SESSION_ID, 'msg-conflict-retry')).toBe('failed');
    expect(outbox.userRowCount(SESSION_ID)).toBe(1);
    expect(outbox.pendingDeliveryJobCount(SESSION_ID, 'msg-conflict-retry')).toBe(0);
    expect(outbox.pendingMailboxJobCount(SESSION_ID, 'msg-conflict-retry')).toBe(0);
  });

  it('a cancelled clear during a FAILED-row retry aborts before reopening the row', async () => {
    const { manager, session } = makeManager({
      slotResets: true,
      deliveryContent: { sendStatus: 'failed' },
    });
    session.clearMock.mockRejectedValue(new ClearConversationCancelledError());
    indexSession(manager, liveSession(session));

    await expect(
      manager.injectSubSessionMessage(SESSION_ID, '─── Message from coder ───', true)
    ).rejects.toThrow('cancelled by query teardown');

    expect(session.reopenDeliveryByUuid).not.toHaveBeenCalled();
    expect(session.publishStatusChanged).not.toHaveBeenCalled();
    expect(session.saveUserMessage).not.toHaveBeenCalled();
    expect(session.enqueueMock).not.toHaveBeenCalled();
  });

  it('a retry finding an existing CONSUMED row skips resetContextPerTurn (no /clear of the just-delivered handoff)', async () => {
    const { manager, session } = makeManager({
      slotResets: true,
      deliveryContent: { sendStatus: 'consumed' },
    });
    const live = {
      session: { id: SESSION_ID, sdkSessionId: 'prior-sdk-session' },
      getProcessingState: () => ({ status: 'idle' }),
      ensureQueryStarted: session.ensureStartedMock,
      handleQueryTrigger: session.replayMock,
      clearConversationContext: session.clearMock,
      messageQueue: { enqueueWithId: session.enqueueMock, size: () => 0 },
    } as unknown as AgentSession;
    indexSession(manager, live);

    await manager.injectSubSessionMessage(SESSION_ID, '─── Message from coder ───', true);

    expect(session.clearMock).not.toHaveBeenCalled();
    expect(session.saveUserMessage).not.toHaveBeenCalled();
  });

  it('a failed-row retry that hits the deferred branch marks the row deferred (replay-selectable)', async () => {
    const { manager, session } = makeManager({ deliveryContent: { sendStatus: 'failed' } });
    const live = {
      session: { id: SESSION_ID, sdkSessionId: 'prior-sdk-session' },
      getProcessingState: () => ({ status: 'rate_limit_cooldown' }),
      ensureQueryStarted: session.ensureStartedMock,
      handleQueryTrigger: session.replayMock,
      clearConversationContext: session.clearMock,
      messageQueue: { enqueueWithId: session.enqueueMock, size: () => 0 },
    } as unknown as AgentSession;
    indexSession(manager, live);

    await manager.injectSubSessionMessage(SESSION_ID, '─── Message from coder ───', true);

    expect(session.reopenDeliveryByUuid).toHaveBeenCalledTimes(1);
    expect(session.markDeliveryDeferredByUuid).toHaveBeenCalledTimes(1);
    expect(session.saveUserMessage).not.toHaveBeenCalled();
  });

  it('defers injection while the parent task is rate limited', async () => {
    const { manager, session } = makeManager({ parentTaskStatus: 'rate_limited' });
    const live = {
      session: { id: SESSION_ID, sdkSessionId: 'prior-sdk-session' },
      getProcessingState: () => ({ status: 'idle' }),
      ensureQueryStarted: session.ensureStartedMock,
      clearConversationContext: session.clearMock,
      messageQueue: { enqueueWithId: session.enqueueMock, size: () => 0 },
    } as unknown as AgentSession;
    indexSession(manager, live);
    attachSessionToTask(manager, live);

    await manager.injectSubSessionMessage(SESSION_ID, 'wait for parent task', true);

    expect(session.saveUserMessage.mock.calls[0][2]).toBe('deferred');
    expect(session.enqueueMock).not.toHaveBeenCalled();
  });

  it('a deferred human message to a busy live session persists as a deferred row (task #949)', async () => {
    const { manager, session } = makeManager({});
    const live = {
      session: { id: SESSION_ID, sdkSessionId: 'prior-sdk-session' },
      getProcessingState: () => ({ status: 'processing' }),
      ensureQueryStarted: session.ensureStartedMock,
      handleQueryTrigger: session.replayMock,
      clearConversationContext: session.clearMock,
      messageQueue: { enqueueWithId: session.enqueueMock, size: () => 0 },
    } as unknown as AgentSession;
    indexSession(manager, live);

    await manager.injectSubSessionMessage(
      SESSION_ID,
      'queue for next turn',
      false,
      undefined,
      'defer'
    );

    expect(session.saveUserMessage).toHaveBeenCalledTimes(1);
    const [sid, _sdkMsg, status, origin] = session.saveUserMessage.mock.calls[0];
    expect(sid).toBe(SESSION_ID);
    expect(status).toBe('deferred');
    expect(origin).toBeUndefined();
    expect(session.enqueueMock).not.toHaveBeenCalled();
  });

  it('a deferred injection into a busy session publishes messages.statusChanged', async () => {
    const { manager, session } = makeManager({});
    const live = {
      session: { id: SESSION_ID, sdkSessionId: 'prior-sdk-session' },
      getProcessingState: () => ({ status: 'processing' }),
      ensureQueryStarted: session.ensureStartedMock,
      clearConversationContext: session.clearMock,
      messageQueue: { enqueueWithId: session.enqueueMock, size: () => 0 },
    } as unknown as AgentSession;
    indexSession(manager, live);

    await manager.injectSubSessionMessage(
      SESSION_ID,
      'queue for next turn',
      false,
      undefined,
      'defer'
    );

    expect(session.publishStatusChanged).toHaveBeenCalledWith('messages.statusChanged', {
      sessionId: SESSION_ID,
      messageIds: ['db-id'],
      status: 'deferred',
    });
  });

  it('a fresh injection leaves status publishing to the mailbox lane', async () => {
    const outbox = createOutboxTestDb();
    const { manager, session } = makeManager({ outbox });
    indexSession(manager, liveSession(session));

    const messageId = await manager.injectSubSessionMessage(
      SESSION_ID,
      '─── Message from coder ───',
      true
    );

    expect(session.publishStatusChanged).not.toHaveBeenCalled();
    expect(outbox.pendingMailboxJobCount(SESSION_ID, messageId)).toBe(1);
  });

  it('a failed-row retry publishes reopen and deferred status changes', async () => {
    const { manager, session } = makeManager({
      deliveryContent: { sendStatus: 'failed' },
      reopenDbId: 'db-id',
    });
    const live = {
      session: { id: SESSION_ID, sdkSessionId: 'prior-sdk-session' },
      getProcessingState: () => ({ status: 'rate_limit_cooldown' }),
      ensureQueryStarted: session.ensureStartedMock,
      clearConversationContext: session.clearMock,
      messageQueue: { enqueueWithId: session.enqueueMock, size: () => 0 },
    } as unknown as AgentSession;
    indexSession(manager, live);

    await manager.injectSubSessionMessage(SESSION_ID, '─── Message from coder ───', true);

    const statuses = session.publishStatusChanged.mock.calls
      .filter(([event]) => event === 'messages.statusChanged')
      .map(([, payload]) => (payload as { status: string }).status);
    expect(statuses).toContain('enqueued');
    expect(statuses).toContain('deferred');
  });

  it('a delivery enqueue failure persists nothing and publishes no failed status', async () => {
    const outbox = createOutboxTestDb();
    const { manager, session } = makeManager({ outbox, enqueueThrows: true });
    indexSession(manager, liveSession(session));

    await expect(
      manager.injectSubSessionMessage(SESSION_ID, '─── Message from coder ───', true)
    ).rejects.toThrow('job queue unavailable');

    expect(outbox.userRowCount(SESSION_ID)).toBe(0);
    expect(outbox.pendingDeliveryJobCount(SESSION_ID)).toBe(0);
    const failedPublishes = session.publishStatusChanged.mock.calls.filter(
      (call: unknown[]) =>
        call[0] === 'messages.statusChanged' && (call[1] as { status?: string }).status === 'failed'
    );
    expect(failedPublishes).toHaveLength(0);
  });

  it('a defer branch over an existing deferred row re-marks nothing and reuses the existing message id', async () => {
    const { manager, session } = makeManager({ deliveryContent: { sendStatus: 'deferred' } });
    const live = {
      session: { id: SESSION_ID, sdkSessionId: 'prior-sdk-session' },
      getProcessingState: () => ({ status: 'processing' }),
      ensureQueryStarted: session.ensureStartedMock,
      handleQueryTrigger: session.replayMock,
      clearConversationContext: session.clearMock,
      messageQueue: { enqueueWithId: session.enqueueMock, size: () => 0 },
    } as unknown as AgentSession;
    indexSession(manager, live);

    const dbId = await manager.injectSubSessionMessage(
      SESSION_ID,
      'queue for next turn',
      false,
      undefined,
      'defer'
    );

    expect(session.markDeliveryDeferredByUuid).not.toHaveBeenCalled();
    expect(session.reopenDeliveryByUuid).not.toHaveBeenCalled();
    expect(session.saveUserMessage).not.toHaveBeenCalled();
    expect(session.publishStatusChanged).toHaveBeenCalledWith('messages.statusChanged', {
      sessionId: SESSION_ID,
      messageIds: [dbId],
      status: 'deferred',
    });
  });

  it('a rejecting status publish is swallowed on the defer branch (fire-and-forget)', async () => {
    const { manager, session } = makeManager({});
    session.publishStatusChanged.mockRejectedValue(new Error('bus down'));
    const live = {
      session: { id: SESSION_ID, sdkSessionId: 'prior-sdk-session' },
      getProcessingState: () => ({ status: 'processing' }),
      ensureQueryStarted: session.ensureStartedMock,
      handleQueryTrigger: session.replayMock,
      clearConversationContext: session.clearMock,
      messageQueue: { enqueueWithId: session.enqueueMock, size: () => 0 },
    } as unknown as AgentSession;
    indexSession(manager, live);

    const returned = await manager.injectSubSessionMessage(
      SESSION_ID,
      'queue for next turn',
      false,
      undefined,
      'defer'
    );

    expect(returned).not.toBe('db-id');
    expect(typeof returned).toBe('string');
    expect(session.saveUserMessage).toHaveBeenCalledTimes(1);
    expect(session.saveUserMessage.mock.calls[0][2]).toBe('deferred');
    expect(session.enqueueMock).not.toHaveBeenCalled();
  });
});
