import superpipe, { type PipelineAPI } from 'superpipe';
import { defineDbOp } from './db-gateway/db-op.ts';
import type { Database as BunDatabase } from './sqlite-compat.ts';
import type { WorkFeedKind, WorkFeedOffset, WorkFeedTurn } from './work-feed.ts';

const BODY_CHARS = 16_000;
const DELETE_BATCH_ROWS = 64;

export const readWorkFeedOffsetsOp = defineDbOp({
  name: 'workFeed.readOffsets',
  mode: 'read',
  run: (db: BunDatabase, { prefix, end }: { prefix: string; end: string | null }) =>
    (end === null
      ? db.prepare('SELECT path, offset, size, mtime FROM work_feed_offsets').all()
      : db
          .prepare(
            'SELECT path, offset, size, mtime FROM work_feed_offsets WHERE path >= ? AND path < ?'
          )
          .all(prefix, end)) as Array<WorkFeedOffset & { path: string }>,
});

export const writeWorkFeedChunk = defineDbOp({
  name: 'workFeed.writeChunk',
  mode: 'write',
  run: (
    db: BunDatabase,
    {
      kind,
      title,
      turns,
      path,
      offset,
    }: {
      kind: WorkFeedKind;
      title: string;
      turns: readonly WorkFeedTurn[];
      path: string;
      offset: WorkFeedOffset;
    }
  ): void => {
    const insert = db.prepare(
      `INSERT OR IGNORE INTO message_search_content
         (kind, source_id, message_id, session_id, message_type, title, body, timestamp)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    );
    for (const turn of turns)
      insert.run(
        kind,
        turn.sourceId,
        turn.messageId,
        turn.sessionId,
        turn.role,
        title,
        turn.text.slice(0, BODY_CHARS),
        turn.at
      );
    db.prepare(
      `INSERT INTO work_feed_offsets (path, offset, size, mtime) VALUES (?, ?, ?, ?)
       ON CONFLICT(path) DO UPDATE SET offset = excluded.offset, size = excluded.size,
         mtime = excluded.mtime`
    ).run(path, offset.offset, offset.size, offset.mtime);
  },
});

export type PruneOffsets = { paths: string; reread: string | null };

function deleteIndexedBatch(db: BunDatabase, kind: WorkFeedKind, sessions: string): number {
  return db
    .prepare(
      `DELETE FROM message_search_content WHERE id IN (
         SELECT id FROM message_search_content INDEXED BY idx_message_search_content_feed_turns
         WHERE kind IN ('codex', 'claude') AND kind = ?
           AND session_id IN (SELECT value FROM json_each(?)) LIMIT ${DELETE_BATCH_ROWS}
       )`
    )
    .run(kind, sessions).changes;
}

function planPruneOffsets(changed: number, prune?: PruneOffsets) {
  const done = changed < DELETE_BATCH_ROWS;
  return {
    done,
    remove: done ? prune?.paths : undefined,
    reread: changed > 0 ? prune?.reread : null,
  };
}

function commitPruneOffsets(
  db: BunDatabase,
  changed: number,
  { done, remove, reread }: ReturnType<typeof planPruneOffsets>
) {
  if (reread)
    db.prepare(
      'UPDATE work_feed_offsets SET offset = 0, size = -1 WHERE path IN (SELECT value FROM json_each(?))'
    ).run(reread);
  if (remove)
    db.prepare('DELETE FROM work_feed_offsets WHERE path IN (SELECT value FROM json_each(?))').run(
      remove
    );
  return { changed, done };
}

const runDeleteWorkFeedBatch = (superpipe({})('workFeed.deleteBatch') as PipelineAPI)
  .input(['db', 'kind', 'sessions', 'prune'])
  .pipe(deleteIndexedBatch, ['db', 'kind', 'sessions'], 'changed')
  .pipe(planPruneOffsets, ['changed', 'prune'], 'offsets')
  .pipe(commitPruneOffsets, ['db', 'changed', 'offsets'], 'result')
  .end('result') as (
  db: BunDatabase,
  kind: WorkFeedKind,
  sessions: string,
  prune?: PruneOffsets
) => { changed: number; done: boolean };

export const deleteWorkFeedBatch = defineDbOp({
  name: 'workFeed.deleteBatch',
  mode: 'write',
  run: (
    db: BunDatabase,
    { kind, sessions, prune }: { kind: WorkFeedKind; sessions: string; prune?: PruneOffsets }
  ) => runDeleteWorkFeedBatch(db, kind, sessions, prune),
});
