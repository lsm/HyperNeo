import type { Session, SpaceTask } from '@hyperneo/shared';
import type { SpaceSessionPort } from '../../../daemon/src/lib/agent/space-session-port.ts';
import { Logger } from '../../../daemon/src/lib/logger.ts';
import type { NodeExecutionRepository } from '../storage/node-execution-repository.ts';
import type { SpaceLongHorizonAgentRepository } from '../storage/space-long-horizon-agent-repository.ts';
import type { SpaceTaskRepository } from '../storage/space-task-repository.ts';
import type { Database } from '../../../daemon/src/storage/sqlite-compat.ts';
import { EvolutionRepository } from '../storage/evolution-repository.ts';
import { createDirectQueryStartGuard } from '../tasks/direct-query-start-guard.ts';
import { RepeatedToolErrorGuardrail } from './repeated-tool-error-guardrail.ts';
import { resolveSpaceMcpSessionPolicy } from '../session-resolution/space-mcp-session-policy.ts';

export function taskForSession(
  taskRepo: Pick<SpaceTaskRepository, 'getTaskBySessionId' | 'getTask'>,
  session: Session
): SpaceTask | null {
  const task = taskRepo.getTaskBySessionId(session.id);
  if (task) return task;
  const taskId = session.context?.taskId;
  return taskId ? taskRepo.getTask(taskId) : null;
}

export function createSpaceSessionPort(
  db: Database,
  taskRepo: SpaceTaskRepository,
  nodeExecutionRepo: NodeExecutionRepository,
  longHorizonAgentRepo: SpaceLongHorizonAgentRepository
): SpaceSessionPort {
  const evolutionRepo = new EvolutionRepository(db);
  return {
    mcpPolicy: (session: Session) =>
      resolveSpaceMcpSessionPolicy(session, { nodeExecutionRepo, taskRepo, longHorizonAgentRepo }),
    workflowRunIdForSession: (sessionId) =>
      nodeExecutionRepo.getByAgentSessionId(sessionId)?.workflowRunId,
    queryStartGuard: (getSession) => createDirectQueryStartGuard(db, getSession),
    toolErrorGuardrail: (getSession, routeRecoveryMessage) => {
      const logger = new Logger(`RepeatedToolErrorGuardrail ${getSession().id}`);
      return new RepeatedToolErrorGuardrail({
        getTaskForSession: () => {
          try {
            return taskForSession(taskRepo, getSession());
          } catch (err) {
            logger.warn('Failed to resolve task for repeated-tool-error guardrail:', err);
            return null;
          }
        },
        emitEvidence: (params) => {
          try {
            const task = taskForSession(taskRepo, getSession());
            if (!task) return undefined;
            return evolutionRepo.createEvidence({
              scopeId: params.scopeId,
              kind: 'conversation_friction',
              sourceId: task.id,
              summary: params.summary,
              metadata: params.metadata,
            });
          } catch (err) {
            logger.warn('Failed to create conversation_friction evidence:', err);
            return undefined;
          }
        },
        routeRecoveryMessage,
      });
    },
  };
}
