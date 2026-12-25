import type { SessionHooks } from '../../../daemon/src/lib/extensions/contract.ts';
import type {
  DaemonInternalEventMap,
  InternalEventBus,
  InternalEventPayload,
} from '../../../daemon/src/lib/internal-event-bus.ts';
import { Logger } from '../../../daemon/src/lib/logger.ts';
import type { SpaceWorkflowRunNeedsAttentionEvent } from '../internal-events.ts';

export function buildTaskNotificationRequeryEscalationEvent(args: {
  sessionId: string;
  spaceId?: string | undefined;
  taskId?: string | undefined;
  workflowRunId?: string | undefined;
  attempts: number;
  episode?: number;
  timestamp: string;
}): SpaceWorkflowRunNeedsAttentionEvent | null {
  if (!args.spaceId || !args.taskId || !args.workflowRunId) return null;
  return {
    sessionId: args.sessionId,
    spaceId: args.spaceId,
    runId: args.workflowRunId,
    taskId: args.taskId,
    ...(args.episode !== undefined ? { episode: args.episode } : {}),
    reason:
      `Session ended on ${args.attempts} consecutive hollow ` +
      'task-notification results without a consumed follow-up turn; immediate re-query budget ' +
      'exhausted; the runtime idle-watch backstop now owns recovery',
    retriesExhausted: args.attempts,
    timestamp: args.timestamp,
  };
}

export function createSpaceSessionWorkHooks(
  internalEventBus: InternalEventBus<DaemonInternalEventMap>,
  workflowRunIdForSession: (sessionId: string) => string | undefined
): Required<Pick<SessionHooks, 'watchWork' | 'escalateStalledRequery'>> {
  const logger = new Logger('SpaceSessionWork');
  return {
    watchWork: (getSession, settled) => {
      const onRun = (data: { spaceId: string; runId: string }) => {
        const session = getSession();
        if (data.spaceId !== session.context?.spaceId) return;
        const boundRunId = workflowRunIdForSession(session.id);
        if (boundRunId !== undefined && data.runId === boundRunId) settled();
      };
      const isOwnTask = (taskId: string | undefined) => {
        const sessionTaskId = getSession().context?.taskId;
        return !!sessionTaskId && !!taskId && taskId === sessionTaskId;
      };
      return [
        internalEventBus.subscribe(
          'space.workflowRun.retry',
          (data) => {
            if (isOwnTask(data.taskId)) settled();
          },
          { subscriberName: 'AgentSession.requeryEpisodeRunRetry' }
        ),
        internalEventBus.subscribe('space.workflowRun.completed', onRun, {
          subscriberName: 'AgentSession.requeryEpisodeRunCompleted',
        }),
        internalEventBus.subscribe(
          'space.task.updated',
          (data) => {
            if (!isOwnTask(data.taskId)) return;
            const status = data.task?.status;
            if (status === 'done' || status === 'cancelled' || status === 'stopped') settled();
          },
          { subscriberName: 'AgentSession.requeryEpisodeTaskTransition' }
        ),
        internalEventBus.subscribe('space.workflowRun.reopened', onRun, {
          subscriberName: 'AgentSession.requeryEpisodeRunReopened',
        }),
      ];
    },
    escalateStalledRequery: async (session, { attempts, episode }) => {
      const event = buildTaskNotificationRequeryEscalationEvent({
        sessionId: session.id,
        spaceId: session.context?.spaceId,
        taskId: session.context?.taskId,
        workflowRunId: workflowRunIdForSession(session.id),
        attempts,
        episode,
        timestamp: new Date().toISOString(),
      });
      if (!event) return false;
      logger.warn(
        `task-notification requery budget exhausted after ${attempts} attempt(s); needs attention: ` +
          `session=${session.id} run=${event.runId} task=${event.taskId}`
      );
      const payload = {
        ...event,
        handledBySpaceService: false,
      } as typeof event & InternalEventPayload;
      try {
        await internalEventBus.publish('space.workflowRun.needsAttention', payload);
      } catch (error) {
        logger.warn(
          `task-notification requery: needs-attention publish for space ${event.spaceId} failed: ` +
            `${error instanceof Error ? error.message : String(error)}`
        );
      }
      return !!payload.handledBySpaceService;
    },
  };
}
