import { describe, expect, test } from 'bun:test';
import { neoTimelinePageReads } from '../../../../src/storage/repositories/neo-timeline-page.ts';
import { createTables, runMigrations } from '../../../../src/storage/schema/index.ts';
import { Database } from '../../../../src/storage/sqlite-compat.ts';

const conversationId = '10000000-0000-4000-8000-000000000001';
const foreignId = '10000000-0000-4000-8000-000000000002';
const tie = Date.parse('2030-01-01T00:00:00.019Z');

function withTimeline(
  run: (db: Database, reader: InstanceType<typeof neoTimelinePageReads.Repository>) => void
) {
  const db = new Database(':memory:');
  try {
    runMigrations(db, () => {});
    createTables(db);
    db.run('INSERT INTO neo_conversation VALUES (1, ?, 0)', conversationId);
    run(db, new neoTimelinePageReads.Repository(db));
  } finally {
    db.close();
  }
}

function answer(
  db: Database,
  id: string,
  at: number,
  sessionId = `neo:${conversationId}`,
  matterId: string | null = null
) {
  db.run(
    `INSERT INTO neo_questions (id, matter_id, session_id, text, kind, created_at, answered_at, answered_by)
     VALUES (?, ?, ?, 'Synthetic question', 'reply', 0, ?, 'chat')`,
    id,
    matterId,
    sessionId,
    at
  );
}

describe('neo.conversation.timeline.page keys', () => {
  test('walks same-millisecond ties across mixed pages in both directions', () =>
    withTimeline((db, reader) => {
      for (const [sequence, time] of [
        [1, tie - 1],
        [2, tie],
        [10, tie],
        [11, tie],
        [12, tie + 1],
      ]) {
        const iso = new Date(time).toISOString();
        db.run(
          `INSERT INTO neo_conversation_asks VALUES (?, ?, ?, '{}', ?)`,
          sequence,
          conversationId,
          `ask-${sequence}`,
          iso
        );
        db.run(
          `INSERT INTO neo_publications VALUES (?, ?, ?, '{}', ?)`,
          sequence,
          conversationId,
          `pub-${sequence}`,
          iso
        );
      }
      for (const id of ['z', 'a', 'Z']) answer(db, id, tie);
      const expected = [
        'human:1',
        'publication:1',
        'human:2',
        'human:10',
        'human:11',
        'publication:2',
        'publication:10',
        'publication:11',
        'answer:Z',
        'answer:a',
        'answer:z',
        'human:12',
        'publication:12',
      ];
      const read = (cursor?: string | null, direction?: 'older' | 'forward', limit = 2) =>
        reader.keys({ conversationId, cursor: cursor ?? undefined, direction, limit });
      const walk = (direction: 'older' | 'forward') => {
        const first = read(null, undefined, 100).firstCursor;
        let page = direction === 'older' ? read() : read(first, direction);
        const seen = direction === 'older' ? [] : [expected[0]];
        for (let n = 0; n < expected.length; n++) {
          const rows = page.keys.map(({ kind, stableId }) => `${kind}:${stableId}`);
          if (direction === 'older') seen.unshift(...rows);
          else seen.push(...rows);
          if (!page.hasMore) return seen;
          page = read(direction === 'older' ? page.firstCursor : page.lastCursor, direction);
        }
        throw new Error('Timeline cursor failed to advance');
      };
      expect(walk('older')).toEqual(expected);
      expect(walk('forward')).toEqual(expected);
      expect(
        read(undefined, undefined, 100)
          .keys.filter(({ kind }) => kind === 'answer')
          .map(({ timeMs }) => timeMs)
      ).toEqual([tie, tie, tie]);
      const cursor = read().firstCursor!;
      expect(() => reader.keys({ conversationId: foreignId, cursor })).toThrow();
      db.run('UPDATE neo_conversation SET id = ?', foreignId);
      expect(read(cursor)).toEqual({
        conversationId,
        keys: [],
        firstCursor: null,
        lastCursor: null,
        hasMore: false,
      });
    }));

  test('keeps the newest 30 eligible answers before applying a cursor', () =>
    withTimeline((db, reader) => {
      db.run(
        `INSERT INTO neo_matters (id, session_id, title, request, created_at, updated_at)
      VALUES ('local-parent', ?, '', '', 0, 0), ('foreign-parent', ?, '', '', 0, 0)`,
        `neo:${conversationId}`,
        `neo:${foreignId}`
      );
      db.run(
        `INSERT INTO neo_matters (id, session_id, parent_id, title, request, created_at, updated_at)
      VALUES ('local-child', ?, 'local-parent', '', '', 0, 0), ('foreign-child', ?, 'foreign-parent', '', '', 0, 0)`,
        `neo:${foreignId}`,
        `neo:${conversationId}`
      );
      answer(db, 'oldest', tie - 2);
      answer(db, 'shared', tie - 1, 'worker:synthetic');
      const ids = Array.from({ length: 29 }, (_, n) => `local-${String(n).padStart(2, '0')}`);
      for (const id of ids) answer(db, id, tie, `neo:${foreignId}`, 'local-child');
      for (let n = 0; n < 1_001; n++) answer(db, `foreign-${n}`, tie + 1 + n, `neo:${foreignId}`);
      answer(db, 'foreign-child', tie + 2_000, `neo:${conversationId}`, 'foreign-child');
      const head = reader.keys({ conversationId });
      expect(head.keys.map(({ stableId }) => stableId)).toEqual(ids.slice(-20));
      expect(head.hasMore).toBe(true);
      const older = reader.keys({ conversationId, cursor: head.firstCursor! });
      expect(older.keys.map(({ stableId }) => stableId)).toEqual(['shared', ...ids.slice(0, 9)]);
      expect(older.hasMore).toBe(false);
    }));
});
