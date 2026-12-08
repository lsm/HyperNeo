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
    )
    SELECT recent.* FROM recent LEFT JOIN replies USING (id)
    WHERE CASE WHEN ?5 THEN replies.answered = 0
      AND NOT EXISTS (SELECT 1 FROM neo_matters a JOIN neo_matters family ON
          COALESCE(family.parent_id, family.id) = COALESCE(a.parent_id, a.id)
        WHERE a.session_id = ?2 AND (a.origin_message_id = recent.id OR a.id = (
          SELECT matter_id FROM neo_ask_inputs WHERE session_id = ?2 AND message_id = recent.id))
          AND (EXISTS (SELECT 1 FROM neo_todos t WHERE t.matter_id = family.id
            AND t.state IN ('todo', 'doing', 'blocked'))
            OR EXISTS (SELECT 1 FROM neo_questions q WHERE q.matter_id = family.id AND q.state = 'open')))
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

export const neoTurnLastShown = defineDbOp({
  name: 'neo.turnList.lastShown',
  mode: 'read',
  run: (db: Database, _args: null): number | null =>
    (
      db
        .prepare(`SELECT MAX(shownAt) AS shownAt FROM (
        SELECT shown_at AS shownAt FROM neo_turn_list WHERE id = 1
        UNION ALL
        SELECT MAX(told_at) FROM neo_turn_told WHERE kind = 'neo.turn_list' AND subject_type = 'step'
      )`)
        .get() as { shownAt: number | null } | undefined
    )?.shownAt ?? null,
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

export const neoTurnMarkTold = defineDbOp({
  name: 'neo.turnList.markTold',
  mode: 'write',
  run: (db: Database, { at, told }: { at: number; told: readonly NeoTurnTold[] }): void => {
    db.prepare(`INSERT INTO neo_turn_list (id, shown_at) VALUES (1, ?)
      ON CONFLICT(id) DO UPDATE SET shown_at = max(shown_at, excluded.shown_at)`).run(at);
    db.prepare(
      "DELETE FROM neo_turn_told WHERE kind = 'neo.turn_list' AND subject_type = 'step'"
    ).run();
    const insert =
      db.prepare(`INSERT INTO neo_turn_told (kind, subject_type, id, since, times, told_at)
      VALUES ('neo.turn_list', 'step', ?, ?, ?, ?)`);
    for (const { id, since, times } of told) insert.run(id, since, times, at);
  },
});
