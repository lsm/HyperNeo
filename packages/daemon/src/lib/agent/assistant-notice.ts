import type { MessageHub, Session } from '@hyperneo/shared';
import { generateUUID } from '@hyperneo/shared';
import type { SDKMessage } from '@hyperneo/shared/sdk';
import type { UUID } from 'crypto';
import type { Database } from '../../storage/database.ts';
import { ErrorCategory } from '../error-manager.ts';
import type { DaemonInternalEventMap, InternalEventBus } from '../internal-event-bus.ts';

export async function publishAssistantNotice(
  ctx: {
    readonly session: Session;
    readonly db: Database;
    readonly messageHub: MessageHub;
    readonly internalEventBus: InternalEventBus<DaemonInternalEventMap>;
  },
  text: string,
  options: { markAsError?: boolean; reportSaveFailure?: boolean }
): Promise<boolean> {
  const { session, db, messageHub, internalEventBus } = ctx;

  const assistantMessage = {
    type: 'assistant' as const,
    uuid: generateUUID() as UUID,
    session_id: session.id,
    parent_tool_use_id: null,
    ...(options.markAsError ? { error: 'invalid_request' as const } : {}),
    message: {
      role: 'assistant' as const,
      content: [{ type: 'text' as const, text, citations: null }],
    },
  } as unknown as SDKMessage;

  if (!(await db.saveSDKMessage(session.id, assistantMessage))) {
    if (options.reportSaveFailure) {
      internalEventBus.publishAsync('session.error', {
        sessionId: session.id,
        error: text,
        details: { category: ErrorCategory.SYSTEM, message: text, userMessage: text },
      });
    }
    return false;
  }

  messageHub.event(
    'state.sdkMessages.delta',
    { added: [assistantMessage], timestamp: Date.now() },
    { channel: `session:${session.id}` }
  );
  return true;
}
