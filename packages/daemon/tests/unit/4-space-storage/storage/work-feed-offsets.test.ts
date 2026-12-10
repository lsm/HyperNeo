import { DbGateway } from '../../../../src/storage/db-gateway/db-gateway';
import { describe, expect, test } from 'bun:test';
import {
  createFeedTurnIndex,
  createWorkFeedOffsetsTable,
} from '../../../../src/storage/schema/m302-work-index-kinds';
import { Database } from '../../../../src/storage/sqlite-compat';
import {
  dropWorkFeedPaths,
  purgeWorkFeedSessions,
  readWorkFeedOffsets,
  saveWorkFeedChunk,
} from '../../../../src/storage/work-feed';

function setup() {
  const db = new Database(':memory:');
  db.exec(`CREATE TABLE message_search_content (id INTEGER PRIMARY KEY, kind TEXT, source_id TEXT,
    message_id TEXT, session_id TEXT, task_id TEXT, space_id TEXT, task_number INTEGER,
    message_type TEXT, title TEXT, body TEXT, timestamp INTEGER, UNIQUE (kind, source_id))`);
  createWorkFeedOffsetsTable(db);
  createFeedTurnIndex(db);
  const table = () =>
    new Map(
      (
        db
          .prepare('SELECT path, offset, size, mtime FROM work_feed_offsets ORDER BY path')
          .all() as {
          path: string;
          offset: number;
          size: number;
          mtime: number;
        }[]
      ).map(({ path, ...offset }) => [path, offset])
    );
  return { db, table };
}

const turn = (id: string, session: string) => ({
  sourceId: id,
  messageId: id,
  sessionId: session,
  role: 'user' as const,
  text: 'hello',
  at: 1,
});

describe('readWorkFeedOffsets', () => {
  test('reads only descendants of the selected root', async () => {
    const { db } = setup();
    const offset = { offset: 1, size: 1, mtime: 1 };
    for (const path of ['/sessions/a/file', '/sessions/a-other/file', '/sessions/a0/file'])
      await saveWorkFeedChunk(db, 'claude', 't', [], path, offset);
    expect(await readWorkFeedOffsets(db, '/sessions/a')).toEqual(
      new Map([['/sessions/a/file', offset]])
    );
  });

  test('stays equal to the table after every writer, including drop and purge', async () => {
    const { db, table } = setup();
    expect(await readWorkFeedOffsets(db)).toEqual(table());
    await saveWorkFeedChunk(db, 'claude', 't', [turn('a', 's1')], '/a.jsonl', {
      offset: 10,
      size: 10,
      mtime: 1,
    });
    await saveWorkFeedChunk(db, 'claude', 't', [turn('b', 's2')], '/b.jsonl', {
      offset: 5,
      size: 9,
      mtime: 2,
    });
    expect(await readWorkFeedOffsets(db)).toEqual(table());
    await saveWorkFeedChunk(db, 'claude', 't', [], '/a.jsonl', { offset: 20, size: 20, mtime: 3 });
    expect(await readWorkFeedOffsets(db)).toEqual(table());
    await dropWorkFeedPaths(db, 'claude', ['/a.jsonl'], ['s1'], ['/b.jsonl', '/missing.jsonl']);
    expect(table().get('/b.jsonl')).toEqual({ offset: 0, size: -1, mtime: 2 });
    expect(await readWorkFeedOffsets(db)).toEqual(table());
    await purgeWorkFeedSessions(new DbGateway(':memory:', db), 'claude', ['s2']);
    expect(await readWorkFeedOffsets(db)).toEqual(table());
    expect([...table().keys()]).toEqual(['/b.jsonl']);
  });

  test('hands out a snapshot of frozen offsets, unchanged by later writes and impossible to mutate', async () => {
    const { db } = setup();
    await saveWorkFeedChunk(db, 'codex', 't', [], '/a.jsonl', { offset: 1, size: 1, mtime: 1 });
    const snapshot = await readWorkFeedOffsets(db);
    await saveWorkFeedChunk(db, 'codex', 't', [], '/a.jsonl', { offset: 2, size: 2, mtime: 2 });
    expect(snapshot.get('/a.jsonl')).toEqual({ offset: 1, size: 1, mtime: 1 });
    expect(() => {
      (snapshot.get('/a.jsonl') as { offset: number }).offset = 99;
    }).toThrow();
    expect((await readWorkFeedOffsets(db)).get('/a.jsonl')).toEqual({
      offset: 2,
      size: 2,
      mtime: 2,
    });
  });
});
