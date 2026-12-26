import type {
  Space,
  SpaceAgent,
  SpaceLongHorizonAgent,
  SpaceTask,
  SpaceWorkflow,
  SpaceWorkflowRun,
  TaskSchedule,
  WorkflowHookStateSnapshot,
} from '@hyperneo/shared';

export interface SpaceTaskBlockedEvent {
  sessionId: string;
  spaceId: string;
  taskId: string;
  reason: string;
  timestamp: string;
}

export interface SpaceTaskUnblockedEvent {
  sessionId: string;
  spaceId: string;
  taskId: string;
  reason: string;
  timestamp: string;
}

export interface SpaceTaskCompletedEvent {
  sessionId: string;
  spaceId: string;
  taskId: string;
  status: 'done' | 'cancelled' | 'blocked';
  timestamp: string;
}

export interface SpaceTaskFailedEvent {
  sessionId: string;
  spaceId: string;
  taskId: string;
  reason: string;
  timestamp: string;
}

export interface SpaceAgentCrashedEvent {
  sessionId: string;
  spaceId: string;
  taskId: string;
  timestamp: string;
}

export interface SpaceAgentRecoveredEvent {
  sessionId: string;
  spaceId: string;
  taskId: string;
  timestamp: string;
}

export interface SpaceWorkflowRunCompletedEvent {
  sessionId: string;
  spaceId: string;
  runId: string;
  status: 'done' | 'cancelled' | 'blocked';
  summary?: string;
  timestamp: string;
}

export interface SpaceWorkflowRunFailedEvent {
  sessionId: string;
  spaceId: string;
  runId: string;
  reason: string;
  timestamp: string;
}

export interface SpaceWorkflowRunBlockedEvent {
  sessionId: string;
  spaceId: string;
  runId: string;
  reason: string;
  timestamp: string;
}

export interface SpaceWorkflowRunReopenedEvent {
  sessionId?: string;
  namespaceId?: string;
  spaceId: string;
  runId: string;
  fromStatus: 'done' | 'cancelled' | 'blocked';
  reason: string;
  by: string;
  timestamp: string;
}

export interface SpaceWorkflowRunDeadLoopEvent {
  sessionId?: string;
  namespaceId?: string;
  spaceId: string;
  runId: string;
  fromAgent: string;
  toTarget: string;
  channelIndex: number;
  recentCount: number;
  threshold: number;
  windowMs: number;
  reason: string;
  timestamp: string;
}

export interface SpaceWorkflowRunRetryEvent {
  sessionId: string;
  spaceId: string;
  taskId: string;
  runId: string;
  originalReason: string;
  attemptNumber: number;
  maxAttempts: number;
  timestamp: string;
}

export interface SpaceWorkflowRunNeedsAttentionEvent {
  sessionId: string;
  spaceId: string;
  runId: string;
  taskId: string;
  reason: string;
  retriesExhausted: number;
  episode?: number;
  timestamp: string;
  handledBySpaceService?: boolean;
}

export interface SpaceTaskAwaitingApprovalEvent {
  sessionId: string;
  spaceId: string;
  taskId: string;
  actionId: string;
  actionName: string;
  actionDescription?: string;
  actionType: 'script' | 'instruction' | 'mcp_call';
  requiredLevel: number;
  spaceLevel: number;
  autonomyLevel: number;
  timestamp: string;
}

export interface SpaceTaskTimeoutEvent {
  sessionId: string;
  spaceId: string;
  taskId: string;
  elapsedMs: number;
  timestamp: string;
}

export interface SpaceEvents {
  'space.task.blocked': SpaceTaskBlockedEvent;
  'space.task.unblocked': SpaceTaskUnblockedEvent;
  'space.task.completed': SpaceTaskCompletedEvent;
  'space.task.failed': SpaceTaskFailedEvent;
  'space.agent.crashed': SpaceAgentCrashedEvent;
  'space.agent.recovered': SpaceAgentRecoveredEvent;
  'space.workflowRun.completed': SpaceWorkflowRunCompletedEvent;
  'space.workflowRun.failed': SpaceWorkflowRunFailedEvent;
  'space.workflowRun.blocked': SpaceWorkflowRunBlockedEvent;
  'space.workflowRun.reopened': SpaceWorkflowRunReopenedEvent;
  'space.workflowRun.deadLoop': SpaceWorkflowRunDeadLoopEvent;
  'space.workflowRun.retry': SpaceWorkflowRunRetryEvent;
  'space.workflowRun.needsAttention': SpaceWorkflowRunNeedsAttentionEvent;
  'space.task.awaitingApproval': SpaceTaskAwaitingApprovalEvent;
  'space.task.timeout': SpaceTaskTimeoutEvent;
}

export interface SpaceClientEvents {
  'space.created': { sessionId: string; spaceId: string; space: Space };
  'space.updated': {
    sessionId: string;
    spaceId: string;
    space?: Partial<Space>;
  };
  'space.archived': { sessionId: string; spaceId: string; space: Space };
  'space.deleted': { sessionId: string; spaceId: string };
  'space.task.created': {
    sessionId: string;
    spaceId: string;
    taskId: string;
    task: SpaceTask;
  };
  'space.task.updated': {
    sessionId: string;
    spaceId: string;
    taskId: string;
    task: SpaceTask;
    archiveSource?: 'user' | 'system_reconcile';
  };
  'space.schedule.updated': {
    sessionId: string;
    spaceId: string;
    scheduleId: string;
    schedule: TaskSchedule;
  };
  'space.workflowRun.created': {
    sessionId: string;
    spaceId: string;
    runId: string;
    run: SpaceWorkflowRun;
  };
  'space.workflowRun.updated': {
    sessionId: string;
    spaceId: string;
    runId: string;
    run?: Partial<SpaceWorkflowRun>;
  };
  'space.hookState.updated': {
    sessionId: string;
    spaceId: string;
    runId: string;
    hookId: string;
    hookState: WorkflowHookStateSnapshot;
  };
  'spaceAgent.created': {
    sessionId: string;
    spaceId: string;
    agent: SpaceLongHorizonAgent;
  };
  'spaceAgent.updated': {
    sessionId: string;
    spaceId: string;
    agent: SpaceLongHorizonAgent;
  };
  'spaceAgent.deleted': { sessionId: string; spaceId: string; agentId: string };
  'spaceAgentV2.created': {
    sessionId: string;
    spaceId: string;
    agent: SpaceAgent;
  };
  'spaceAgentV2.updated': {
    sessionId: string;
    spaceId: string;
    agent: SpaceAgent;
  };
  'spaceAgentV2.deleted': { sessionId: string; spaceId: string; agentId: string };
  'spaceGoal.ownerChanged': { sessionId: string; spaceId: string; goalId: string };
  'spaceWorkflow.created': {
    sessionId: string;
    spaceId: string;
    workflow: SpaceWorkflow;
  };
  'spaceWorkflow.updated': {
    sessionId: string;
    spaceId: string;
    workflow: SpaceWorkflow;
  };
  'spaceWorkflow.deleted': { sessionId: string; spaceId: string; workflowId: string };
}

declare module '../../daemon/src/lib/internal-event-bus.ts' {
  interface ExtensionEvents extends SpaceEvents, SpaceClientEvents {}
}
