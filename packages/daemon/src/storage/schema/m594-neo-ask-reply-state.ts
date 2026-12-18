import superpipe, { type PipelineAPI } from 'superpipe';
import type { Database } from '../sqlite-compat.ts';

const checkpoint = 'migration_594_reply_sequence:';
const replyList = (payload: string) => `json_extract(${payload}, '$.replyTo')`;
const answerRank = (payload: string) => `json_extract(${payload}, '$.workOn') IS NOT 1`;
const status = (payload: string) =>
  `CASE WHEN ${answerRank(payload)} THEN 'answered' ELSE 'acknowledged' END`;

function applyReply(conversation: string, publication: string, sequence: string, payload: string) {
  return `UPDATE neo_conversation_asks
    SET reply_status = ${status(payload)}, reply_publication_id = ${publication}
    WHERE conversation_id = ${conversation}
      AND request_id IN (SELECT value FROM json_each(${replyList(payload)}) WHERE type = 'text')
      AND (reply_status IS NULL OR (${answerRank(payload)}, ${sequence}) > (
        reply_status = 'answered',
        (SELECT prior.sequence FROM neo_publications prior
         WHERE prior.conversation_id = neo_conversation_asks.conversation_id
           AND prior.publication_id = neo_conversation_asks.reply_publication_id)
      ))`;
}

const reconcile = `UPDATE neo_conversation_asks
  SET (reply_status, reply_publication_id) = (
    SELECT ${status('p.payload_json')}, p.publication_id
    FROM neo_publications p INDEXED BY idx_neo_publications_replies,
      json_each(${replyList('p.payload_json')}) ref
    WHERE p.conversation_id = neo_conversation_asks.conversation_id
      AND ${replyList('p.payload_json')} IS NOT NULL
      AND ref.type = 'text' AND ref.value = neo_conversation_asks.request_id
    ORDER BY ${answerRank('p.payload_json')} DESC, p.sequence DESC LIMIT 1
  )`;
const replaceOldReply = `${reconcile} WHERE conversation_id = OLD.conversation_id
  AND request_id IN (SELECT value FROM json_each(${replyList('OLD.payload_json')}) WHERE type = 'text')
  AND reply_publication_id = OLD.publication_id`;
const applyNewReply = applyReply(
  'NEW.conversation_id',
  'NEW.publication_id',
  'NEW.sequence',
  'NEW.payload_json'
);

function installReplyState(db: Database): void {
  db.transaction(() => {
    if (
      !db
        .prepare(
          "SELECT 1 FROM pragma_table_info('neo_conversation_asks') WHERE name = 'reply_status'"
        )
        .get()
    ) {
      db.exec(`ALTER TABLE neo_conversation_asks ADD COLUMN reply_status TEXT;
        ALTER TABLE neo_conversation_asks ADD COLUMN reply_publication_id TEXT;`);
    }

    db.exec(`
      CREATE TRIGGER IF NOT EXISTS neo_asks_reply_state_insert
      AFTER INSERT ON neo_conversation_asks BEGIN
        ${reconcile} WHERE sequence = NEW.sequence;
      END;

      CREATE TRIGGER IF NOT EXISTS neo_publications_reply_state_insert
      AFTER INSERT ON neo_publications
      WHEN ${replyList('NEW.payload_json')} IS NOT NULL
      BEGIN
        ${applyNewReply};
      END;

      CREATE TRIGGER IF NOT EXISTS neo_publications_reply_state_update
      AFTER UPDATE OF conversation_id, publication_id, sequence, payload_json ON neo_publications
      WHEN OLD.conversation_id IS NOT NEW.conversation_id
        OR OLD.publication_id IS NOT NEW.publication_id
        OR OLD.sequence IS NOT NEW.sequence
        OR (${answerRank('OLD.payload_json')}) IS NOT (${answerRank('NEW.payload_json')})
        OR ${replyList('OLD.payload_json')} IS NOT ${replyList('NEW.payload_json')}
      BEGIN
        ${replaceOldReply};
        ${applyNewReply};
      END;

      CREATE TRIGGER IF NOT EXISTS neo_publications_reply_state_delete
      AFTER DELETE ON neo_publications
      WHEN ${replyList('OLD.payload_json')} IS NOT NULL
      BEGIN
        ${replaceOldReply};
      END;
    `);
  }, 'immediate')();
}

function backfillReplyState(db: Database): void {
  const saved = db
    .prepare('SELECT key FROM migration_markers WHERE key GLOB ?')
    .get(`${checkpoint}*`) as {
    key: string;
  } | null;
  const next = db.prepare(`
    SELECT CAST(sequence AS TEXT) AS cursor, conversation_id, publication_id, payload_json
    FROM neo_publications
    WHERE sequence >= COALESCE(CAST(?1 AS INTEGER), -9223372036854775808)
      AND sequence IS NOT CAST(?1 AS INTEGER)
    ORDER BY sequence LIMIT 500
  `);
  const apply = db.prepare(applyReply('?1', '?2', 'CAST(?3 AS INTEGER)', '?4'));
  const fill = db.transaction((cursor: string | null) => {
    const batch = next.all(cursor) as {
      cursor: string;
      conversation_id: string;
      publication_id: string;
      payload_json: string;
    }[];
    const last = batch.at(-1)?.cursor;
    if (last === undefined) return null;
    for (const reply of batch) {
      apply.run(reply.conversation_id, reply.publication_id, reply.cursor, reply.payload_json);
    }
    if (cursor !== null)
      db.run('DELETE FROM migration_markers WHERE key = ?', `${checkpoint}${cursor}`);
    db.run(
      'INSERT INTO migration_markers (key, applied_at) VALUES (?, ?)',
      `${checkpoint}${last}`,
      Date.now()
    );
    return last;
  }, 'immediate');
  let cursor = fill(saved?.key.slice(checkpoint.length) ?? null);
  while (cursor !== null) cursor = fill(cursor);
}

export const runMigration594 = (
  superpipe({})('database.migrate.neo-ask-reply-state') as PipelineAPI
)
  .input(['db'])
  .pipe(installReplyState, 'db', 'installed')
  .pipe(backfillReplyState, 'db', 'done')
  .end('done') as (db: Database) => void;
