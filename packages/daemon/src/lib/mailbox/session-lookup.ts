import type { SessionHooks } from '../extensions/contract.ts';
import type { SessionManager } from '../session-manager.ts';

export async function resolveMailboxSession(
  sessionId: string,
  sessionManager: Pick<SessionManager, 'getCachedSession' | 'getSessionAsync'> | null,
  hooks: Pick<SessionHooks, 'indexedSession' | 'usable'>
) {
  const indexed = hooks.indexedSession?.(sessionId);
  if (indexed && sessionManager?.getCachedSession(sessionId) === indexed) {
    const data = indexed.getSessionData();
    if (data.status === 'ended') return null;
    if (hooks.usable?.(data) === false) return null;
    return indexed;
  }
  const session = (await sessionManager?.getSessionAsync(sessionId)) ?? null;
  if (session && session.getSessionData().status === 'ended') {
    return null;
  }
  if (session && hooks.usable?.(session.getSessionData()) === false) return null;
  return session;
}
