import type { MessageHub, QuestionDraftResponse } from '@hyperneo/shared';
import type { DaemonInternalEventMap, InternalEventBus } from '../internal-event-bus.ts';
import { assertSessionUsable } from '../session/session-usable.ts';
import type { SessionHooks } from '../extensions/contract.ts';
import type { SessionManager } from '../session-manager.ts';
import type { AgentSession } from '../agent/agent-session.ts';

interface QuestionRespondPayload {
  sessionId: string;
  toolUseId: string;
  responses: QuestionDraftResponse[];
}

interface QuestionSaveDraftPayload {
  sessionId: string;
  draftResponses: QuestionDraftResponse[];
}

interface QuestionCancelPayload {
  sessionId: string;
  toolUseId: string;
}

export function setupQuestionHandlers(
  messageHub: MessageHub,
  sessionManager: SessionManager,
  _internalEventBus: InternalEventBus<DaemonInternalEventMap>,
  getRuntimeSession?: (sessionId: string) => AgentSession | undefined,
  hooks: Pick<SessionHooks, 'usable'> = {}
): void {
  function found(sessionId: string, session: AgentSession | null): AgentSession {
    if (!session) throw new Error(`Session not found: ${sessionId}`);
    return session;
  }

  async function usableSession(sessionId: string): Promise<AgentSession> {
    const session = found(
      sessionId,
      getRuntimeSession?.(sessionId) ?? (await sessionManager.getSessionAsync(sessionId, {}, false))
    );
    assertSessionUsable(hooks, session.getSessionData());
    return session;
  }

  messageHub.onRequest('question.respond', async (data) => {
    const { sessionId, toolUseId, responses } = data as QuestionRespondPayload;
    await (await usableSession(sessionId)).handleQuestionResponse(toolUseId, responses);
    return { success: true };
  });

  messageHub.onRequest('question.saveDraft', async (data) => {
    const { sessionId, draftResponses } = data as QuestionSaveDraftPayload;

    const session = found(
      sessionId,
      getRuntimeSession?.(sessionId) ?? (await sessionManager.getSessionForControl(sessionId))
    );
    await session.updateQuestionDraft(draftResponses);
    return { success: true };
  });

  messageHub.onRequest('question.cancel', async (data) => {
    const { sessionId, toolUseId } = data as QuestionCancelPayload;

    await (await usableSession(sessionId)).handleQuestionCancel(toolUseId);
    return { success: true };
  });
}
