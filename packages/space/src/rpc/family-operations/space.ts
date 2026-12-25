import type { OperationDefinition } from '../../../../daemon/src/lib/operations/registry.ts';
import { resolveSessionSpaceId } from '../../session-resolution/space-caller-scope.ts';
import { resolveSpaceMcpSessionPolicy } from '../../session-resolution/space-mcp-session-policy.ts';
import { registerAgentOperations } from './agents.ts';
import { registerArtifactOperations } from './artifacts.ts';
import { registerAuditOperations } from '../audit.ts';
import type { SessionHooks } from '../../../../daemon/src/lib/extensions/contract.ts';
import type { FamilyOperationContext } from '../../../../daemon/src/lib/rpc-handlers/family-operations/context.ts';
import { admitSpaceStage } from '../../session-resolution/admit-space-stage.ts';
import { createSpaceSessionRemoval } from '../../session-resolution/session-removal.ts';
import { allowsSpaceSessionSettings } from '../../session-resolution/space-caller-admission.ts';
import { registerEvolutionOperations } from './evolution.ts';
import { registerExternalEventOperations } from './external-events.ts';
import { registerGoalOperations } from './goals.ts';
import { registerMessagingOperations } from './messaging.ts';
import { registerScheduleOperations } from './schedule.ts';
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
  const inactive = async (spaceId: string) =>
    'reason' in admitSpaceStage(await context.spaceManager.getSpace(spaceId))
      ? `Space is not active: ${spaceId}`
      : null;
  return {
    sessionSpaceId: (session) => resolveSessionSpaceId(session, scopeDeps),
    liveSession: (sessionId) => context.taskAgentManager?.getCachedAgentSessionById(sessionId),
    isRuntimeSettingsPreparing: (sessionId) =>
      context.taskAgentManager.isRuntimeSettingsPreparing(sessionId),
    ownsSessionEvents: true,
    copyRefusal: async (parent) => {
      const spaceId = parent.context?.spaceId;
      if (!spaceId) return null;
      return resolveSpaceMcpSessionPolicy(parent, scopeDeps).role === 'long_term_agent'
        ? inactive(spaceId)
        : 'Only a Space agent session can be cloned';
    },
    copied: async (parent, sessionId) => {
      const spaceId = parent.context?.spaceId;
      if (!spaceId) return;
      await context.spaceManager.addSession(spaceId, sessionId);
      await context.spaceRuntimeService.reattachMemberSpaceTools(sessionId);
    },
    reportRefusal: async (parent) => {
      const spaceId = resolveSessionSpaceId(parent, scopeDeps);
      return spaceId ? inactive(spaceId) : null;
    },
    removed: createSpaceSessionRemoval(context.spaceManager, context.deps.internalEventBus),
    allowsSessionSettings: (caller, target, access) =>
      allowsSpaceSessionSettings(caller, target, access, {
        getSession: scopeDeps.getSession,
        sessionSpaceId: (session) =>
          resolveSessionSpaceId(session, scopeDeps) ?? session.context?.spaceId,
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
