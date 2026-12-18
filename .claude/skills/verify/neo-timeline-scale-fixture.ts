import type { Database } from '../../../packages/daemon/src/storage/sqlite-compat.ts';
import { seedTimelineMedia } from '../../../packages/daemon/tests/unit/4-space-storage/storage/neo-timeline-media-fixture.ts';
import {
  seedTimelineProjections,
  timelineConversationId as conversationId,
  timelineId,
  timelineTime,
} from '../../../packages/daemon/tests/unit/4-space-storage/storage/neo-timeline-projection-fixture.ts';

export { conversationId as timelineConversationId };

export function seedTimelineHistory(db: Database, size: number) {
  seedTimelineProjections(db);
  db.run('DELETE FROM neo_conversation_asks');
  seedTimelineMedia(db);
  db.run(
    `UPDATE neo_conversation_asks
    SET payload_json = json_set(payload_json, '$.replyTo', json_object('kind', 'todo', 'id', 'todo'))
    WHERE request_id = ?`,
    timelineId(64)
  );
  db.run(
    `UPDATE sdk_messages SET sdk_uuid = ?1, sdk_message = json_set(sdk_message, '$.uuid', ?1)
    WHERE id = 'sdk-4'`,
    timelineId(64)
  );
  db.run(
    `INSERT INTO neo_front_inputs (conversation_id, message_id, eligible, owner, failure_reason)
    VALUES (?, ?, 1, 'neo', 'Synthetic failure')`,
    conversationId,
    timelineId(64)
  );
  const numbers = `WITH RECURSIVE numbers(n) AS (SELECT ?2 UNION ALL SELECT n+1 FROM numbers WHERE n < ?3)`;
  db.run(
    `${numbers} INSERT INTO neo_conversation_asks (sequence, conversation_id, request_id, payload_json, created_at)
    SELECT n, ?1, id, json_object('conversationId', ?1, 'requestId', id,
      'content', 'Synthetic ask', 'askOrigin', json_object('sessionId', 'neo:' || ?1, 'messageId', id)),
      strftime('%Y-%m-%dT%H:%M:%fZ', (?4 + n) / 1000.0, 'unixepoch')
    FROM (SELECT n, printf('10000000-0000-4000-8000-%012d', n) AS id FROM numbers)`,
    conversationId,
    81,
    size + 10,
    Date.UTC(2029, 0, 1)
  );
  db.run(
    `${numbers} INSERT INTO neo_publications
    SELECT n, ?1, id, json_object('conversationId', ?1, 'publicationId', id, 'verbatim', json('true'),
      'fullText', 'Synthetic reply', 'replyTo', json_array(id)),
      strftime('%Y-%m-%dT%H:%M:%fZ', (?4 + n) / 1000.0, 'unixepoch')
    FROM (SELECT n, printf('10000000-0000-4000-8000-%012d', n) AS id FROM numbers)`,
    conversationId,
    81,
    size + 78,
    Date.UTC(2029, 0, 1)
  );
  const eligible = size === 10_000 ? 16 : 31;
  db.run(
    `${numbers} INSERT INTO neo_questions
    (id, session_id, kind, text, answer, created_at, answered_at, answered_by)
    SELECT printf('q-%06d', n), CASE WHEN n <= ?4 THEN 'neo:' || ?1 ELSE 'neo:' || ?5 END,
      'reply', 'Synthetic answer', '"Answer"', 0,
      CASE WHEN n <= ?4 THEN ?6 - n * 6 ELSE ?6 + n END, 'chat' FROM numbers`,
    conversationId,
    1,
    size - 1,
    eligible,
    '20000000-0000-4000-8000-000000000001',
    Date.UTC(2030, 0, 1) + 69
  );
  db.run(
    `UPDATE neo_questions SET matter_id = 'matter', session_id = NULL, kind = 'start',
    answer = '"todo"', todos = '["todo"]', answered_by = 'button', answered_at = ?
    WHERE id = 'question'`,
    Date.parse(timelineTime(69))
  );
}
