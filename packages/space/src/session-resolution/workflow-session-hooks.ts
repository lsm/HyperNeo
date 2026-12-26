import type { AgentSession } from '../../../daemon/src/lib/agent/agent-session.ts';
import type {
  SessionHooks,
  SessionOpenOptions,
} from '../../../daemon/src/lib/extensions/contract.ts';
import {
  hasRuntimeWorkerOperations,
  isWorkflowSubSessionIdentity,
  workflowSessionUsable,
} from './sub-session-ids.ts';

export type ProvisionWorkflowSession = (
  session: AgentSession,
  options: SessionOpenOptions & { onReplaySettled?: (succeeded: boolean) => void }
) => Promise<void>;

export function createWorkflowSessionHooks(
  provision: ProvisionWorkflowSession
): Required<Pick<SessionHooks, 'usable' | 'preparation'>> {
  const provisioned = new WeakSet<AgentSession>();
  const queryStarted = new WeakSet<AgentSession>();
  const replayCompleted = new WeakSet<AgentSession>();

  const satisfies = (session: AgentSession, options: SessionOpenOptions): boolean =>
    provisioned.has(session) &&
    (options.startQuery === false ||
      (queryStarted.has(session) &&
        (options.replayPendingMessages === false || replayCompleted.has(session))));

  return {
    usable: (session) => workflowSessionUsable(session.id, session.config),
    preparation: (session, options) => {
      const { id, status } = session.getSessionData();
      if (!isWorkflowSubSessionIdentity(id) || status === 'archived') return undefined;
      if (satisfies(session, options)) return undefined;
      return async () => {
        let replaySucceeded = false;
        await provision(session, {
          ...options,
          onReplaySettled: (succeeded) => {
            replaySucceeded = succeeded;
          },
        });
        if (!hasRuntimeWorkerOperations(session.getSessionData().config)) return;
        provisioned.add(session);
        if (options.startQuery === false) return;
        if (session.isQueryActiveOrStarting()) queryStarted.add(session);
        if (options.replayPendingMessages !== false && replaySucceeded)
          replayCompleted.add(session);
      };
    },
  };
}
