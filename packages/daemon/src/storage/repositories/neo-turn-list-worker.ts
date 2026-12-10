import type { NeoTurnTold } from '../../lib/neo/attention/turn-list.ts';
import { defineDbOp } from '../db-gateway/db-op.ts';
import type { Database } from '../sqlite-compat.ts';
import { CONSUMED_INPUT, SESSION_BILLING_TERMINAL } from './sdk-message-input-predicates.ts';

const RECENT_INPUT_MS = 48 * 60 * 60_000;

export const neoUnresolvedHumanInputs = defineDbOp({
  name: 'neo.turnList.unresolvedHumanInputs',
  mode: 'read',
  run: (
    db: Database,
    input: { conversationId: string; sessionId: string; now: number; acknowledged: boolean }
  ) => {
    const { conversationId, sessionId, now, acknowledged } = input;
    return db
      .prepare(`WITH recent AS MATERIALIZED (
      SELECT a.request_id AS id, a.created_at AS createdAt, a.payload_json AS payload
      FROM neo_conversation_asks a
      WHERE a.conversation_id = ?1 AND a.created_at BETWEEN ?3 AND ?4
        AND EXISTS (SELECT 1 FROM sdk_messages
          WHERE session_id = ?2 AND sdk_uuid = a.request_id AND ${CONSUMED_INPUT}
            AND consumed_seq < (SELECT MAX(consumed_seq) FROM sdk_messages
              WHERE session_id = ?2 AND ${SESSION_BILLING_TERMINAL}))
    ), links AS (
      SELECT ref.value AS id, json_extract(p.payload_json, '$.workOn') IS NOT 1 AS answered
      FROM neo_publications p, json_each(p.payload_json, '$.replyTo') ref
      WHERE p.conversation_id = ?1 AND p.created_at >= ?3
      UNION ALL
      SELECT ref.value AS id, 1 AS answered
      FROM neo_publications p, json_each(p.payload_json, '$.cardReply.sourceMessageIds') ref
      WHERE p.conversation_id = ?1 AND p.created_at >= ?3
    ), replies AS (
      SELECT links.id, MAX(links.answered) AS answered FROM links JOIN recent USING (id)
      GROUP BY links.id
    ), unfinished AS (
      SELECT DISTINCT COALESCE(parent_id, id) AS root FROM neo_matters WHERE id IN (
        SELECT matter_id FROM neo_todos WHERE state IN ('todo', 'doing', 'blocked')
        UNION SELECT matter_id FROM neo_questions WHERE state = 'open')
    ), busy AS MATERIALIZED (
      SELECT a.id, a.origin_message_id AS messageId FROM unfinished JOIN neo_matters a
        ON a.parent_id = root OR (a.id = root AND a.parent_id IS NULL)
      WHERE +a.session_id = ?2
    )
    SELECT recent.* FROM recent LEFT JOIN replies USING (id)
    WHERE CASE WHEN ?5 THEN replies.answered = 0
      AND NOT EXISTS (SELECT 1 FROM busy WHERE busy.messageId = recent.id OR busy.id = (
        SELECT matter_id FROM neo_ask_inputs WHERE session_id = ?2 AND message_id = recent.id))
      AND NOT EXISTS (SELECT 1 FROM neo_questions q WHERE q.state = 'open'
        AND COALESCE(q.session_id, (SELECT session_id FROM neo_matters WHERE id = q.matter_id)) = ?2
        AND recent.id IN (SELECT value FROM json_each(q.reply_to_json)))
      ELSE replies.answered IS NULL END
    ORDER BY recent.createdAt, recent.id`)
      .all(
        conversationId,
        sessionId,
        new Date(now - RECENT_INPUT_MS).toISOString(),
        new Date(now).toISOString(),
        Number(acknowledged)
      ) as { id: string; createdAt: string; payload: string }[];
  },
});

export const neoTurnTold = defineDbOp({
  name: 'neo.turnList.told',
  mode: 'read',
  run: (db: Database, _args: null): (NeoTurnTold & { toldAt: number })[] =>
    db
      .prepare(
        "SELECT id, since, times, told_at AS toldAt FROM neo_turn_told WHERE kind = 'neo.turn_list' AND subject_type = 'step'"
      )
      .all() as (NeoTurnTold & { toldAt: number })[],
});
