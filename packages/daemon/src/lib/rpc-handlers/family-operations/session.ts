import type { OperationDefinition } from '../../operations/registry.ts';
import { createSpawnSessionCloneOperation } from '../../session/clone-operations.ts';
import { createReturnSessionCloneOperation } from '../../session/clone-return-operation.ts';
import { createSetSessionParentOperation } from '../../session/parent-operation.ts';
import { createSessionRuntimeSettingsOperations } from '../../session/runtime-settings-operations.ts';
import { engineForProvider } from '../../agent/session-engine.ts';
import type { Session } from '@hyperneo/shared';
import type { FamilyOperationContext } from './context.ts';

export function registerSessionOperations(context: FamilyOperationContext): OperationDefinition[] {
  const hooks = context.deps.extensions.sessions;
  const getSession = (sessionId: string) => context.deps.db.getSession(sessionId);
  const sessionSpaceId = (session: Session) => hooks.sessionSpaceId?.(session);
  const getLiveSession = (sessionId: string) =>
    hooks.liveSession?.(sessionId) ?? context.deps.sessionManager.getCachedSession(sessionId);
  const spawn = createSpawnSessionCloneOperation({
    getSession,
    copyRefusal: async (parent) => {
      if (hooks.copyRefusal) return hooks.copyRefusal(parent);
      return parent.context?.spaceId ? 'Only a Space agent session can be cloned' : null;
    },
    isGitRepo: async (workspacePath) =>
      (await context.deps.sessionManager.getWorktreeManager().detectGitSupport(workspacePath))
        .isGitRepo,
    createSession: (params) => context.deps.sessionManager.createSession(params),
    copied: async (parent, sessionId) => hooks.copied?.(parent, sessionId),
    jobQueue: context.deps.jobQueue,
  });
  const returnToParent = createReturnSessionCloneOperation({
    getSession,
    reportRefusal: async (parent) => (await hooks.reportRefusal?.(parent)) ?? null,
    getSessionStatus: (sessionId) => getLiveSession(sessionId)?.getProcessingState().status ?? '',
    markReturned: async (sessionId, returnedAt) => {
      const current = context.deps.db.getSession(sessionId);
      if (!current) return;
      await context.deps.db.updateSession(sessionId, {
        metadata: { ...current.metadata, clone: { returnedAt } },
      });
    },
    getDatabase: () => context.deps.db.getDatabase(),
    getSdkMessageRepo: () => context.deps.db.getSDKMessageRepo(),
    jobQueue: context.deps.jobQueue,
  });
  const moveSession = createSetSessionParentOperation({
    getSession,
    listChildren: (sessionId) => context.deps.db.listChildSessions(sessionId),
    sessionSpaceId: (session) => sessionSpaceId(session) ?? session.context?.spaceId,
    setParent: async (sessionId, parentId) => {
      const current = context.deps.db.getSession(sessionId);
      if (current)
        await context.deps.db.updateSession(sessionId, {
          metadata: { ...current.metadata, movedUnderParent: parentId !== null },
        });
      await context.deps.db.setSessionParent(sessionId, parentId);
    },
  });
  return [
    spawn,
    returnToParent,
    moveSession,
    ...createSessionRuntimeSettingsOperations({
      getLiveSession: (sessionId) => getLiveSession(sessionId) ?? null,
      getSession,
      sessionSpaceId: (session) => sessionSpaceId(session) ?? session.context?.spaceId,
      allowsAgentCaller: (caller, target, access) =>
        hooks.allowsSessionSettings?.(caller, target, access) ?? false,
      capture: (id) => context.deps.db.captureSessionRuntimeSettings(id),
      commit: (snapshot, patch) => context.deps.db.casSessionRuntimeSettings(snapshot, patch),
      engineOf: (provider) =>
        engineForProvider(provider, () =>
          context.deps.db.providers.getProviderByProviderId(provider)
        ),
      isPreparing: (id) =>
        context.deps.sessionManager.isRuntimeSettingsPreparing(id) ||
        !!hooks.isRuntimeSettingsPreparing?.(id),
      hasPendingWork: (id) =>
        context.deps.db.getJobQueueRepo().activeDeliveryMessageUuids(id).size > 0 ||
        context.deps.db.getJobQueueRepo().activeMailboxMessageUuids(id).size > 0,
      notify: async (id) => {
        const session = context.deps.db.getSession(id);
        if (session)
          await context.deps.internalEventBus.publish('session.updated', {
            sessionId: id,
            source: 'runtime-settings',
            session: { config: session.config },
          });
      },
    }),
  ];
}
