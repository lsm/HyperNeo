import { describe, expect, test } from 'bun:test';
import {
  readMessageFacts,
  readNeoMessageStatuses,
} from '../../../../src/lib/neo/message-status.ts';
import {
  seedTimelineProjections,
  timelineAsk,
  timelineId,
  timelinePublication,
} from './neo-timeline-projection-fixture.ts';
import { neoTimelinePageReads } from '../../../../src/storage/repositories/neo-timeline-page.ts';
import { NeoMatterRepository } from '../../../../src/storage/repositories/neo-matter-repository.ts';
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
  sessionId: string | null = `neo:${conversationId}`,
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
  test('projects the same bounded answered cards as the snapshot', () =>
    withTimeline((db, reader) => {
      seedTimelineProjections(db);
      db.run(
        `INSERT INTO neo_questions (id, matter_id, todo_id, kind, text, answer,
          todos, options, cause, created_at, answered_at, answered_by)
        VALUES ('start-card', 'matter', NULL, 'start', 'Start', '["todo","missing"]',
            '["todo","missing"]', NULL, NULL, 0, ?1, 'button'),
          ('design-card', 'matter', 'todo', 'choice', 'Review', '"Yes"',
            '[]', '["Yes","No"]', 'plan-design-scope', 0, ?1, 'chat'),
          ('long-card', 'matter', NULL, 'reply', ?2, ?3,
            '[]', NULL, NULL, 0, ?1, 'chat')`,
        tie,
        '💬'.repeat(150),
        JSON.stringify('💬'.repeat(220))
      );
      const expected =
        new NeoMatterRepository(db).snapshot(undefined, 20, false, undefined, [], {
          id: conversationId,
          readAnswers: true,
        }).answeredCards ?? [];
      expect(expected).toHaveLength(3);
      const cards = reader
        .page({ conversationId, limit: 3 })
        .rows.map((row) => row.kind === 'answer' && row.answer);
      expect(cards).toEqual(expected);
      expect(cards[2]).toMatchObject({ picked: [{ value: 'Saved todo title' }, { value: '' }] });
    }));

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
          'INSERT INTO neo_conversation_asks (sequence, conversation_id, request_id, payload_json, created_at) VALUES (?, ?, ?, ?, ?)',
          sequence,
          conversationId,
          timelineId(sequence),
          JSON.stringify(timelineAsk(sequence)),
          iso
        );
        db.run(
          'INSERT INTO neo_publications VALUES (?, ?, ?, ?, ?)',
          sequence,
          conversationId,
          timelineId(sequence),
          JSON.stringify(timelinePublication(sequence)),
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
        reader.page({ conversationId, cursor: cursor ?? undefined, direction, limit });
      const walk = (direction: 'older' | 'forward') => {
        const first = read(null, undefined, 100).firstCursor;
        let page = direction === 'older' ? read() : read(first, direction);
        const seen = direction === 'older' ? [] : [expected[0]];
        for (let n = 0; n < expected.length; n++) {
          const rows = page.rows.map(({ kind, stableId }) => `${kind}:${stableId}`);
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
          .rows.filter(({ kind }) => kind === 'answer')
          .map(({ timeMs }) => timeMs)
      ).toEqual([tie, tie, tie]);
      const cursor = read().firstCursor!;
      expect(() => reader.page({ conversationId: foreignId, cursor })).toThrow();
      db.run('UPDATE neo_conversation SET id = ?', foreignId);
      expect(read(cursor)).toEqual({
        conversationId,
        rows: [],
        firstCursor: null,
        lastCursor: null,
        hasMore: false,
      });
    }));

  test('opens only the human messages on the page', () =>
    withTimeline((db) => {
      const ask = db.prepare(
        'INSERT INTO neo_conversation_asks (conversation_id, request_id, payload_json, created_at) VALUES (?, ?, ?, ?)'
      );
      for (let i = 1; i <= 50; i++)
        ask.run(
          conversationId,
          timelineId(i),
          JSON.stringify(timelineAsk(i)),
          new Date(tie + i).toISOString()
        );
      db.exec('ANALYZE');
      const statements: string[] = [];
      new neoTimelinePageReads.Repository({
        prepare: (sql: string) => (statements.push(sql), db.prepare(sql)),
      } as never).page({ conversationId, limit: 3 });
      const plan = db.prepare(`EXPLAIN QUERY PLAN ${statements[0]}`).all() as {
        id: number;
        parent: number;
        detail: string;
      }[];
      const pageAsks = plan.find((row) => row.detail === 'MATERIALIZE page_asks')!;
      expect(plan.filter((row) => row.parent === pageAsks.id).map((row) => row.detail)).toEqual([
        'SCAN k',
        'SEARCH a USING INTEGER PRIMARY KEY (rowid=?)',
      ]);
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
      for (const id of ids) answer(db, id, tie, null, 'local-child');
      for (let n = 0; n < 1_001; n++) answer(db, `foreign-${n}`, tie + 1 + n, `neo:${foreignId}`);
      answer(db, 'foreign-child', tie + 2_000, null, 'foreign-child');
      const head = reader.page({ conversationId });
      expect(head.rows.map(({ stableId }) => stableId)).toEqual(ids.slice(-20));
      expect(head.hasMore).toBe(true);
      const older = reader.page({ conversationId, cursor: head.firstCursor! });
      expect(older.rows.map(({ stableId }) => stableId)).toEqual(['shared', ...ids.slice(0, 9)]);
      expect(older.hasMore).toBe(false);
    }));
});

test('projects delivery and legacy quotes using facts outside the selected page', async () => {
  const db = new Database(':memory:');
  try {
    runMigrations(db, () => {});
    createTables(db);
    db.run('INSERT INTO neo_conversation VALUES (1, ?, 0)', conversationId);
    const { retryId } = seedTimelineProjections(db);
    const reader = new neoTimelinePageReads.Repository(db);
    const head = reader.page({ conversationId, limit: 9 });
    const older = reader.page({ conversationId, limit: 1, cursor: head.firstCursor! });
    const { firstCursor } = older;
    const original = reader.page({ conversationId, limit: 2, cursor: firstCursor! });
    expect(head.hasMore).toBe(true);
    expect(original.rows).toMatchObject([
      {
        kind: 'human',
        ask: {
          requestId: timelineId(1),
          messageStatus: 'failed',
          askOrigin: { messageDbId: null },
          delivery: { state: 'failed', reason: 'Front send refused', supersededBy: retryId },
        },
      },
      { kind: 'human', ask: { requestId: timelineId(2) } },
    ]);
    const asks = head.rows.flatMap((row) => (row.kind === 'human' ? [row.ask] : []));
    expect(asks.map(({ messageStatus }) => messageStatus)).toEqual([
      'failed',
      'received',
      'working',
      'acknowledged',
      'answered',
      'queued',
      'read',
    ]);
    const legacy = await readNeoMessageStatuses(async (refs) => readMessageFacts(db, refs), asks);
    expect(asks).toEqual(legacy);
    expect(asks[0].delivery).toEqual({ state: 'failed' });
    expect(asks.slice(1, 6).map(({ replyTo }) => replyTo?.excerpt)).toEqual([
      'Saved todo title',
      'Saved matter title',
      'Saved question text',
      'Original snapshot',
      undefined,
    ]);
    expect(head.rows.slice(-2)).toMatchObject([
      { kind: 'publication', replyPreview: null, sourceKey: null },
      {
        kind: 'publication',
        replyPreview: {
          kind: 'message',
          author: 'user',
          id: timelineId(1),
          excerpt: 'Original words.\n\nSecond paragraph.',
        },
        sourceKey: JSON.stringify([conversationId, 'ask', timelineId(1)]),
      },
    ]);
    db.run('DELETE FROM neo_front_inputs WHERE message_id = ?', timelineId(1));
    const withoutFront = reader.page({ conversationId, limit: 2, cursor: firstCursor! });
    expect(withoutFront.rows[0]).toMatchObject({ ask: { delivery: { state: 'failed' } } });
    expect(withoutFront.rows[0]).not.toHaveProperty('ask.delivery.supersededBy');
  } finally {
    db.close();
  }
});
