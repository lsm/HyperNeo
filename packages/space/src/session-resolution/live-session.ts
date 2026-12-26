import type { AgentSession } from '../../../daemon/src/lib/agent/agent-session.ts';
import type { SessionManager } from '../../../daemon/src/lib/session-manager.ts';
import { sessionUnavailable } from '../../../daemon/src/lib/session-resolution/session-lookup.ts';
import { workflowSessionUsable } from './sub-session-ids.ts';

export async function resolveLiveSession(
  sessionId: string,
  sessionManager: Pick<SessionManager, 'getCachedSession' | 'getSessionAsync'>,
  taskAgentManager?: { getSubSession(sessionId: string): AgentSession | undefined }
): Promise<unknown | null> {
  const indexed = taskAgentManager?.getSubSession(sessionId);
  if (indexed !== undefined && sessionManager.getCachedSession(sessionId) === indexed) {
    const data = indexed.getSessionData();
    if (sessionUnavailable(data.status)) return null;
    if (!workflowSessionUsable(sessionId, data.config)) return null;
    return indexed;
  }
  const session = await sessionManager.getSessionAsync(sessionId);
  if (session === null || sessionUnavailable(session.getSessionData().status)) return null;
  if (!workflowSessionUsable(sessionId, session.getSessionData().config)) return null;
  return session;
}
