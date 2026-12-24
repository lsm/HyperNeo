import { SESSION_TRANSCRIPT_PAGE_SIZE, type ChatMessage, type MessageHub } from '@hyperneo/shared';
import type { SDKMessage } from '@hyperneo/shared/sdk';
import {
  type ContentBlock,
  isSDKAssistantMessage,
  isSDKResultMessage,
  isSDKUserMessage,
  isSDKUserMessageReplay,
  isTextBlock,
  isThinkingBlock,
  isToolUseBlock,
} from '@hyperneo/shared/sdk';
import type { Database } from '../../storage/database.ts';
import {
  buildFtsQuery,
  buildShortSearchPattern,
  type MessageSearchResponse,
} from '../../storage/message-search.ts';
import { SDKMessageRepository } from '../../storage/repositories/sdk-message-repository.ts';
import { singleMessageReads } from '../../storage/repositories/sdk-single-message-read.ts';
import { messageCountReads } from '../../storage/repositories/sdk-message-count-read.ts';
import { sessionExportReads } from '../../storage/repositories/session-export-read.ts';
import { gatewayFor } from '../../storage/db-gateway/db-gateway.ts';
import { MessageSearchWorkerService } from '../message-search-worker-service.ts';
import { sessionSdkPath } from '../session/sdk-path.ts';
import { removeToolResultFromSessionFile } from '../sdk-session-file-manager.ts';
import type { SessionManager } from '../session-manager.ts';

export function setupMessageHandlers(
  messageHub: MessageHub,
  sessionManager: SessionManager,
  db?: Database
): void {
  const dbPath = db?.getDbPath();
  const messageSearchWorker =
    dbPath && dbPath !== ':memory:' ? new MessageSearchWorkerService(dbPath) : null;

  messageHub.onRequest('message.search', async (data, context) => {
    if (!db) throw new Error('Database not available');
    const request = data as {
      query?: string;
      sessionId?: string;
      limit?: number;
      offset?: number;
      from?: number;
      to?: number;
      messageType?: string;
    };
    const query = request.query?.trim() ?? '';
    const limit = sanitizeInteger(request.limit, 25, 1, 50);
    const offset = sanitizeInteger(request.offset, 0, 0, Number.MAX_SAFE_INTEGER);
    const from = sanitizeTimestamp(request.from, 'from');
    const to = sanitizeTimestamp(request.to, 'to');
    if (!buildFtsQuery(query) && !buildShortSearchPattern(query)) {
      return { results: [], limit, offset };
    }
    await db.waitForSdkMessageColumns(request.sessionId, false);
    const params = {
      query,
      sessionId: request.sessionId,
      limit,
      offset,
      from,
      to,
      messageType: request.messageType,
    };
    if (messageSearchWorker) {
      return messageSearchWorker.search(
        params,
        context.clientId ?? request.sessionId ?? context.sessionId
      ) satisfies Promise<MessageSearchResponse>;
    }
    const sdkMessageRepo = new SDKMessageRepository(db.getDatabase());
    return sdkMessageRepo.searchMessages(params) satisfies MessageSearchResponse;
  });

  messageHub.onRequest('message.removeOutput', async (data) => {
    const { sessionId: targetSessionId, messageUuid } = data as {
      sessionId: string;
      messageUuid: string;
    };

    const session = sessionManager.getSessionFromDB(targetSessionId);

    if (!session) {
      throw new Error('Session not found');
    }

    const sdkSessionId =
      sessionManager.getSession(targetSessionId)?.getSDKSessionId() ?? session.sdkSessionId ?? null;

    const sdkWorkspacePath = sessionSdkPath(session);
    if (!sdkWorkspacePath) {
      throw new Error('Session has no workspace path for SDK session file update');
    }
    const success = await removeToolResultFromSessionFile(
      sdkWorkspacePath,
      sdkSessionId,
      messageUuid
    );

    if (!success) {
      throw new Error('Failed to remove output from SDK session file');
    }

    await sessionManager.markOutputRemoved(targetSessionId, messageUuid);

    return { success: true };
  });

  messageHub.onRequest('message.sdkMessages', async (data) => {
    const {
      sessionId: targetSessionId,
      limit,
      before,
      since,
      beforeRowid,
      sinceRowid,
    } = data as {
      sessionId: string;
      limit?: number;
      before?: number;
      since?: number;
      beforeRowid?: number;
      sinceRowid?: number;
    };

    return (db ?? sessionManager.getDatabase()).getSDKMessagePageAsync(targetSessionId, {
      requireSession: !(targetSessionId.startsWith('conv:') && db),
      limit,
      before,
      since,
      beforeRowid,
      sinceRowid,
    });
  });

  messageHub.onRequest('message.sdkMessage', async (data) => {
    const {
      sessionId: targetSessionId,
      messageUuid,
      capped,
    } = data as {
      sessionId: string;
      messageUuid: string;
      capped?: boolean;
    };
    if (!targetSessionId || !messageUuid) throw new Error('sessionId and messageUuid are required');
    if (!db) throw new Error('Message store unavailable');
    return gatewayFor(db.getDatabase()).call(
      singleMessageReads,
      'read',
      targetSessionId,
      messageUuid,
      capped
    );
  });

  messageHub.onRequest('message.sessionTranscript', async (data) => {
    if (!db) throw new Error('Message store unavailable');
    const { sessionId, before } = data as {
      sessionId: string;
      before?: { timestamp: number; rowid: number };
    };
    const { rows, metadata } = await db.getMessageFeedAsync({
      feed: 'logical',
      sessionId,
      before,
      limit: SESSION_TRANSCRIPT_PAGE_SIZE,
    });
    return { sdkMessages: rows, hasMore: metadata?.hasMore === true };
  });

  messageHub.onRequest('message.sessionTurn', async (data) => {
    if (!db) throw new Error('Message store unavailable');
    const { sessionId, turnId, after } = data as {
      sessionId: string;
      turnId: string;
      after?: { timestamp: number; rowid: number };
    };
    if (typeof turnId !== 'string' || !turnId) throw new Error('A turn ID is required');
    const { rows, metadata } = await db.getMessageFeedAsync({
      feed: 'logical',
      sessionId,
      turnId,
      after,
      limit: SESSION_TRANSCRIPT_PAGE_SIZE,
    });
    return { sdkMessages: rows, hasMore: metadata?.hasMore === true };
  });

  messageHub.onRequest('message.count', async (data) => {
    const { sessionId: targetSessionId } = data as { sessionId: string };
    const store = db ?? sessionManager.getDatabase();
    await store.waitForSdkMessageColumns(targetSessionId, false);
    const count = await gatewayFor(store.getDatabase()).call(
      messageCountReads,
      'count',
      targetSessionId,
      !(targetSessionId.startsWith('conv:') && db)
    );
    return { count };
  });

  messageHub.onRequest('session.export', async (data) => {
    const { sessionId: targetSessionId, format = 'markdown' } = data as {
      sessionId: string;
      format?: 'markdown' | 'json';
    };

    const store = db ?? sessionManager.getDatabase();
    await store.waitForSdkMessageColumns(targetSessionId, false);
    const { session, messages: sdkMessages } = await gatewayFor(store.getDatabase()).call(
      sessionExportReads,
      'read',
      targetSessionId
    );
    const sessionData =
      sessionManager.getCachedSession(targetSessionId)?.getSessionData() ?? session;

    if (format === 'json') {
      return {
        session: sessionData,
        messages: sdkMessages,
      };
    }

    const markdown = convertToMarkdown(sessionData, sdkMessages);
    return { markdown };
  });
}

function convertToMarkdown(
  session: {
    id: string;
    title?: string;
    config: { model: string };
    createdAt: string;
  },
  messages: ChatMessage[]
): string {
  const sdkOnly = messages.filter((m) => m.type !== 'hyperneo_action') as SDKMessage[];
  const lines: string[] = [];

  lines.push(`# ${session.title || 'Untitled Session'}`);
  lines.push('');
  lines.push(`**Session ID:** ${session.id}`);
  lines.push(`**Model:** ${session.config.model}`);
  lines.push(`**Created:** ${session.createdAt}`);
  lines.push('');
  lines.push('---');
  lines.push('');

  for (const msg of sdkOnly) {
    const formatted = formatMessage(msg);
    if (formatted) {
      lines.push(formatted);
      lines.push('');
    }
  }

  return lines.join('\n');
}

function sanitizeInteger(value: unknown, fallback: number, min: number, max: number): number {
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.min(Math.max(Math.trunc(value), min), max);
}

function sanitizeTimestamp(value: unknown, fieldName: string): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new Error(`${fieldName} must be a finite epoch millisecond timestamp`);
  }
  return value;
}

function formatMessage(msg: SDKMessage): string | null {
  if (isSDKUserMessage(msg) || isSDKUserMessageReplay(msg)) {
    return formatUserMessage(msg);
  }

  if (isSDKAssistantMessage(msg)) {
    return formatAssistantMessage(msg);
  }

  if (isSDKResultMessage(msg)) {
    return formatResultMessage(msg);
  }

  return null;
}

function formatUserMessage(msg: Extract<SDKMessage, { type: 'user' }>): string {
  const lines: string[] = [];
  lines.push('## User');
  lines.push('');

  const content = msg.message?.content;
  if (typeof content === 'string') {
    lines.push(content);
  } else if (Array.isArray(content)) {
    for (const block of content) {
      if (block.type === 'text') {
        lines.push(block.text);
      } else if (block.type === 'image') {
        lines.push('*[Image attached]*');
      }
    }
  }

  return lines.join('\n');
}

function formatAssistantMessage(msg: Extract<SDKMessage, { type: 'assistant' }>): string {
  const lines: string[] = [];
  lines.push('## Assistant');
  lines.push('');

  const content = msg.message?.content;
  if (Array.isArray(content)) {
    for (const block of content as ContentBlock[]) {
      if (isTextBlock(block)) {
        lines.push(block.text);
        lines.push('');
      } else if (isToolUseBlock(block)) {
        lines.push(`### Tool Use: ${block.name}`);
        lines.push('');
        lines.push('```json');
        lines.push(JSON.stringify(block.input, null, 2));
        lines.push('```');
        lines.push('');
      } else if (isThinkingBlock(block)) {
        lines.push('<details>');
        lines.push('<summary>Thinking</summary>');
        lines.push('');
        lines.push(block.thinking);
        lines.push('');
        lines.push('</details>');
        lines.push('');
      }
    }
  }

  return lines.join('\n');
}

function formatResultMessage(msg: Extract<SDKMessage, { type: 'result' }>): string {
  const lines: string[] = [];
  lines.push('## Result');
  lines.push('');

  if (msg.subtype === 'success') {
    lines.push('*Query completed successfully*');
  } else {
    lines.push(`*Error: ${msg.subtype}*`);
    const errorMsg = msg as { errors?: string[] };
    if (errorMsg.errors && errorMsg.errors.length > 0) {
      lines.push('');
      lines.push('```');
      lines.push(errorMsg.errors.join('\n'));
      lines.push('```');
    }
  }

  return lines.join('\n');
}
