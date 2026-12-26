import { sdkMessageBodyAt } from '../../storage/repositories/sdk-message-body-read.ts';
import type { Database as BunDatabase } from '../../storage/sqlite-compat.ts';

export interface SessionMessageSummary {
  id: string;
  message_type: string;
  message_subtype: string | null;
  is_terminal: boolean;
  timestamp: string;
  cursor: string;
  content_summary: string;
}

export const SESSION_MESSAGE_LIMIT_MAX = 100;
export const SESSION_MESSAGE_LIMIT_DEFAULT = 20;

export function parseJsonValue(value: string | null | undefined): unknown {
  if (!value) return null;
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return null;
  }
}

export function parseProcessingState(value: string | null | undefined): Record<string, unknown> {
  const parsed = parseJsonValue(value);
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
    const state = { ...(parsed as Record<string, unknown>) };
    delete state.heldPrompt;
    return state;
  }
  return { status: value ?? 'idle' };
}

function summarizeMessageContent(raw: string): string {
  const parsed = parseJsonValue(raw) as Record<string, unknown> | null;
  const content = (parsed?.message as { content?: unknown } | undefined)?.content;
  let text = '';
  if (typeof content === 'string') {
    text = content;
  } else if (Array.isArray(content)) {
    text = content
      .map((block) => {
        if (!block || typeof block !== 'object') return '';
        const item = block as { text?: unknown; thinking?: unknown; type?: unknown };
        if (typeof item.text === 'string') return item.text;
        if (typeof item.thinking === 'string') return item.thinking;
        if (typeof item.type === 'string') return `[${item.type}]`;
        return '';
      })
      .filter(Boolean)
      .join('\n');
  }
  const normalized = text.replace(/\s+/g, ' ').trim();
  return normalized.length > 300 ? `${normalized.slice(0, 297)}...` : normalized;
}

export function listSessionMessages(
  db: BunDatabase,
  sessionId: string,
  limit: number,
  before?: string
): SessionMessageSummary[] {
  const boundedLimit = Math.min(Math.max(limit, 1), SESSION_MESSAGE_LIMIT_MAX);
  const params: (string | number)[] = [sessionId];
  let beforeClause = '';
  if (before) {
    const [beforeTimestamp, beforeId] = before.includes('|') ? before.split('|', 2) : [before, ''];
    if (beforeId) {
      beforeClause = 'AND (timestamp < ? OR (timestamp = ? AND id < ?))';
      params.push(beforeTimestamp, beforeTimestamp, beforeId);
    } else {
      beforeClause = 'AND timestamp < ?';
      params.push(beforeTimestamp);
    }
  }
  params.push(boundedLimit);
  const rows = db
    .prepare(
      `SELECT id, message_type, message_subtype, is_terminal, timestamp, ${sdkMessageBodyAt('sdk_messages.rowid')} AS sdk_message
           FROM sdk_messages
          WHERE session_id = ? ${beforeClause}
            AND COALESCE(message_subtype, '') NOT IN ('thinking_tokens', 'session_state_changed', 'commands_changed')
            AND NOT EXISTS (
              SELECT 1
              FROM sdk_message_replacements replacement
              WHERE replacement.session_id = sdk_messages.session_id
                AND replacement.target_uuid = COALESCE(sdk_messages.sdk_uuid, sdk_messages.id)
            )
          ORDER BY timestamp DESC, id DESC
          LIMIT ?`
    )
    .all(...params) as Array<{
    id: string;
    message_type: string;
    message_subtype: string | null;
    is_terminal: number | null;
    timestamp: string;
    sdk_message: string;
  }>;
  return rows.map((row) => ({
    id: row.id,
    message_type: row.message_type,
    message_subtype: row.message_subtype,
    is_terminal: row.is_terminal === 1,
    timestamp: row.timestamp,
    cursor: `${row.timestamp}|${row.id}`,
    content_summary: summarizeMessageContent(row.sdk_message),
  }));
}
