import type { NeoReplyTo } from '@hyperneo/shared/types/neo-ask';
import { neoDerivedId } from '../../../../src/lib/neo/derived-id.ts';
import { frontSessionId } from '../../../../src/lib/neo/front-mode.ts';
import type { Database } from '../../../../src/storage/sqlite-compat.ts';

export const timelineConversationId = '10000000-0000-4000-8000-000000000001';
const sessionId = `neo:${timelineConversationId}`;
const frontId = frontSessionId(timelineConversationId);
export const timelineTime = (i: number) => new Date(Date.UTC(2030, 0, 1) + i).toISOString();
export const timelineId = (i: number) => `10000000-0000-4000-8000-${String(i).padStart(12, '0')}`;

export function timelineAsk(i: number) {
  const requestId = timelineId(i);
  return {
    conversationId: timelineConversationId,
    requestId,
    askOrigin: { sessionId, messageId: requestId },
    content: 'Original words.',
  };
}

export function timelinePublication(i: number) {
  return {
    conversationId: timelineConversationId,
    publicationId: timelineId(i),
    fullText: 'Synthetic reply.',
    verbatim: true as const,
  };
}

export function seedTimelineProjections(db: Database) {
  const retryId = neoDerivedId(`neo-retry:${timelineConversationId}:${timelineId(1)}`);
  const ask = (i: number, replyTo?: NeoReplyTo, retry?: { requestId: string; retryOf: string }) => {
    const input = {
      ...timelineAsk(i),
      ...retry,
      replyTo,
      content:
        i === 1
          ? [
              { type: 'text', text: 'Original words.' },
              { type: 'text', text: 'Second paragraph.' },
            ]
          : timelineAsk(i).content,
    };
    input.askOrigin.messageId = input.requestId;
    db.run(
      'INSERT INTO neo_conversation_asks (sequence, conversation_id, request_id, payload_json, created_at) VALUES (?, ?, ?, ?, ?)',
      i,
      timelineConversationId,
      input.requestId,
      JSON.stringify(input),
      timelineTime(i)
    );
  };
  const publication = (i: number, replyTo: number[], workOn: boolean, source?: number) => {
    const input = {
      ...timelinePublication(i),
      workOn,
      replyTo: replyTo.map(timelineId),
      askOrigin: source === undefined ? undefined : timelineAsk(source).askOrigin,
    };
    db.run(
      'INSERT INTO neo_publications VALUES (?, ?, ?, ?, ?)',
      i,
      timelineConversationId,
      input.publicationId,
      JSON.stringify(input),
      timelineTime(i)
    );
  };
  const sdk = (i: number, status: string | null, session = sessionId) =>
    db.run(
      `INSERT INTO sdk_messages (session_id, id, sdk_uuid, message_type, sdk_message, timestamp, send_status)
       VALUES (?1, ?2, ?3, 'user', json_object('uuid', ?3), ?4, ?5)`,
      session,
      `sdk-${i}`,
      timelineId(i),
      timelineTime(i),
      status
    );

  for (const id of [sessionId, frontId])
    db.run(
      `INSERT INTO sessions (id, title, created_at, last_active_at, status, config, metadata, processing_state)
       VALUES (?, '', ?, ?, 'active', '{}', '{}', ?)`,
      id,
      timelineTime(1),
      timelineTime(1),
      JSON.stringify({ status: 'processing', phase: 'streaming', messageId: timelineId(6) })
    );
  db.run(
    `INSERT INTO neo_matters (id, session_id, title, request, created_at, updated_at)
    VALUES ('matter', ?, 'Saved matter title', '', 0, 0)`,
    sessionId
  );
  db.run(`INSERT INTO neo_todos (id, matter_id, position, title, done_when, created_at, updated_at)
    VALUES ('todo', 'matter', 1, 'Saved todo title', '', 0, 0)`);
  db.run(
    `INSERT INTO neo_questions (id, session_id, text, kind, created_at)
    VALUES ('question', ?, 'Saved question text', 'reply', 0)`,
    sessionId
  );

  ask(1);
  sdk(1, 'failed', frontId);
  db.run(
    `INSERT INTO neo_front_inputs (conversation_id, message_id, eligible, owner, failure_reason)
     VALUES (?, ?, 1, 'neo', 'Front send refused')`,
    timelineConversationId,
    timelineId(1)
  );
  ask(2, undefined, { requestId: timelineId(2), retryOf: timelineId(1) });
  ask(3, undefined, { requestId: retryId, retryOf: timelineId(1) });
  ask(4);
  sdk(4, 'failed');
  ask(5, { kind: 'todo', id: 'todo' });
  ask(6, { kind: 'ask', id: 'matter' });
  sdk(6, 'consumed');
  ask(7, { kind: 'question', id: 'question' });
  sdk(7, null);
  ask(8, { kind: 'question', id: 'question', author: 'neo', excerpt: 'Original snapshot' });
  sdk(8, 'consumed');
  ask(9, { kind: 'todo', id: 'missing' });
  sdk(9, 'submitted');
  ask(10);
  sdk(10, 'consumed');
  publication(11, [7, 8], true);
  publication(12, [8], false, 1);
  return { retryId };
}
