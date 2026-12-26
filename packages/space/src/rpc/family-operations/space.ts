import type { Session } from '@hyperneo/shared';
import type { OperationDefinition } from '../../../../daemon/src/lib/operations/registry.ts';
import { resolveSessionSpaceId } from '../../session-resolution/space-caller-scope.ts';
import { registerAgentOperations } from './agents.ts';
import { registerArtifactOperations } from './artifacts.ts';
import { registerAuditOperations } from '../audit.ts';
import type { SessionHooks } from '../../../../daemon/src/lib/extensions/contract.ts';
import type { FamilyOperationContext } from '../../../../daemon/src/lib/rpc-handlers/family-operations/context.ts';
import { createSpaceSessionRemoval } from '../../session-resolution/session-removal.ts';
import { allowsSpaceSessionSettings } from '../../session-resolution/space-caller-admission.ts';
import { registerEvolutionOperations } from './evolution.ts';
import { registerExternalEventOperations } from './external-events.ts';
import { registerGoalOperations } from './goals.ts';
import { registerMessagingOperations } from './messaging.ts';
import { registerScheduleOperations } from './schedule.ts';
import { spaceSessionOwnership } from '../../session/ownership.ts';
import { registerSpaceSessionOperations } from './session.ts';
import type { SpaceFamilyContext } from './space-context.ts';
import { registerSpaceOperations } from './spaces.ts';
import { registerWorkflowOperations } from './workflows.ts';

export function createSpaceScopeHooks(
  context: Omit<SpaceFamilyContext, Exclude<keyof FamilyOperationContext, 'deps'>>
): SessionHooks {
  const scopeDeps = {
    getSession: (sessionId: string) => context.deps.db.getSession(sessionId),
    taskRepo: context.spaceTaskRepo,
    nodeExecutionRepo: context.nodeExecutionRepo,
    longHorizonAgentRepo: context.longHorizonAgentRepo,
    hasDirectWorkerProvenance: context.hasDirectWorkerProvenance,
    resolveDirectWorker: context.resolveDirectWorker,
  };
  const storedSpaceId = (session: Session) =>
    resolveSessionSpaceId(session, scopeDeps) ?? session.context?.spaceId;
  return {
    sessionSpaceId: (session) => resolveSessionSpaceId(session, scopeDeps),
    sessionOwnership: (session) => spaceSessionOwnership(session, storedSpaceId(session)),
    liveSession: (sessionId) => context.taskAgentManager?.getCachedAgentSessionById(sessionId),
    isRuntimeSettingsPreparing: (sessionId) =>
      context.taskAgentManager.isRuntimeSettingsPreparing(sessionId),
    ownsSessionEvents: true,
    removed: createSpaceSessionRemoval(context.spaceManager, context.deps.internalEventBus),
    allowsSessionSettings: (caller, target, access) =>
      allowsSpaceSessionSettings(caller, target, access, {
        getSession: scopeDeps.getSession,
        sessionSpaceId: storedSpaceId,
      }),
  };
}

export function collectSpaceFamilyOperations(context: SpaceFamilyContext): OperationDefinition[] {
  return [
    ...registerAgentOperations(context),
    ...registerArtifactOperations(context),
    ...registerAuditOperations(context),
    ...registerEvolutionOperations(context),
    ...registerExternalEventOperations(context),
    ...registerGoalOperations(context),
    ...registerMessagingOperations(context),
    ...registerScheduleOperations(context),
    ...registerSpaceSessionOperations(context),
    ...registerSpaceOperations(context),
    ...registerWorkflowOperations(context),
  ];
}
