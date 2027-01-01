import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { embedPendingTurns, runTurnEmbedding } from '../../../../src/lib/drivers/turn-embedding';
import { gatewayFor } from '../../../../src/storage/db-gateway/db-gateway';
import { JobQueueRepository } from '../../../../src/storage/repositories/job-queue-repository';
import { Database } from '../../../../src/storage/sqlite-compat';
import { countPendingTurns, readPendingTurns } from '../../../../src/storage/turn-vectors';
import { installBaseline } from '../../helpers/baseline-schema';

describe('embedPendingTurns', () => {
  let db: Database;
  const storage = {
    getDatabase: () => db,
    readPendingTurnsAsync: async (model: string, dimensions: number, limit: number) =>
      readPendingTurns(db, model, dimensions, limit),
    countPendingTurnsAsync: async (model: string, dimensions: number) =>
      countPendingTurns(db, model, dimensions),
  };
  const embedded: string[] = [];
  const embedder = {
    model: 'test-model',
    dimensions: 3,
    embedQuery: (text: string) => [text.length, 0, 1],
    embedPassage: async (text: string) => {
      embedded.push(text);
      return [text.length, 1, 0];
    },
  };

  beforeEach(() => {
    embedded.length = 0;
    db = new Database(':memory:');
    db.exec(
      `CREATE TABLE message_search_content (id INTEGER PRIMARY KEY, kind TEXT, message_type TEXT, body TEXT)`
    );
    installBaseline(db, 'message_search_vectors');
    const insert = db.prepare(
      `INSERT INTO message_search_content (kind, message_type, body) VALUES (?, ?, ?)`
    );
    insert.run('message', 'user', 'an older turn about the font size');
    insert.run('message', 'assistant', 'short');
    insert.run('task', null, 'a task record long enough to embed');
    insert.run('message', 'assistant', `the newest turn ${'y'.repeat(3_000)}`);
    insert.run('message', 'system', 'a system notice long enough to embed');
  });
  afterEach(() => db.close());

  test('embeds the newest pending turns once, skipping tasks, system notices and short text', async () => {
    expect(await embedPendingTurns(storage, embedder)).toEqual({ embedded: 2, remaining: 0 });
    expect(embedded.map((text) => text.slice(0, 16))).toEqual([
      'the newest turn ',
      'an older turn ab',
    ]);
    expect(embedded[0]).toHaveLength(2_000);
    expect(await embedPendingTurns(storage, embedder)).toEqual({ embedded: 0, remaining: 0 });
    const row = db
      .prepare(
        `SELECT model, dimensions, length(embedding) AS bytes FROM message_search_vectors WHERE content_id = 4`
      )
      .get();
    expect(row).toEqual({ model: 'test-model', dimensions: 3, bytes: 12 });
  });

  describe('runTurnEmbedding', () => {
    test('scheduled embedding skips the reader for a covered range and indexes new turns', async () => {
      installBaseline(db, 'job_queue');
      db.exec(
        "INSERT INTO message_search_content (id, kind, message_type, body) VALUES (-1, 'task', NULL, 'Unindexed task before the first turn')"
      );
      const queue = new JobQueueRepository(db);
      const scheduledStorage = {
        ...storage,
        gateway: gatewayFor(db),
        waitForSdkMessageColumns: async () => {},
      };

      expect(await runTurnEmbedding(queue, scheduledStorage, embedder)).toEqual({
        embedded: 2,
        remaining: 0,
      });
      const unavailableForEmptyCheck = {
        ...scheduledStorage,
        readPendingTurnsAsync: async () => {
          throw new Error('A covered range must not open the search reader');
        },
        countPendingTurnsAsync: async () => {
          throw new Error('A covered range has no remaining turns');
        },
      };
      expect(await runTurnEmbedding(queue, unavailableForEmptyCheck, embedder)).toEqual({
        embedded: 0,
        remaining: 0,
      });

      db.prepare(
        `INSERT INTO message_search_content (kind, message_type, body) VALUES ('message', 'user', ?)`
      ).run('A new turn is outside the covered range.');
      expect(await runTurnEmbedding(queue, scheduledStorage, embedder)).toEqual({
        embedded: 1,
        remaining: 0,
      });

      db.exec('DELETE FROM message_search_content WHERE id > 5 OR id IN (1, 4)');
      expect(await runTurnEmbedding(queue, unavailableForEmptyCheck, embedder)).toEqual({
        embedded: 0,
        remaining: 0,
      });
    });
  });

  test('picks up turns added after the newest vector before older backfill', async () => {
    await embedPendingTurns(storage, embedder);
    db.prepare(
      `INSERT INTO message_search_content (kind, message_type, body) VALUES ('message', 'user', ?)`
    ).run('a brand new turn about fonts');
    expect(readPendingTurns(db, 'test-model', 3, 10).map((turn) => turn.id)).toEqual([6]);
  });

  test('does not save a vector for a turn whose text changed under the same id', async () => {
    const changing = {
      ...embedder,
      embedPassage: async (text: string) => {
        db.exec(
          `UPDATE message_search_content SET body = 'rewritten while embedding' WHERE id = 4`
        );
        return [text.length, 1, 0];
      },
    };
    await embedPendingTurns(storage, changing);
    expect(
      db.prepare(`SELECT content_id FROM message_search_vectors ORDER BY content_id`).all()
    ).toEqual([{ content_id: 1 }]);
  });

  test('re-embeds turns from another model and drops vectors with their turn', async () => {
    await embedPendingTurns(storage, embedder);
    expect(readPendingTurns(db, 'next-model', 3, 10).map((turn) => turn.id)).toEqual([4, 1]);
    db.exec(`DELETE FROM message_search_content WHERE id = 4`);
    expect(
      db.prepare(`SELECT content_id FROM message_search_vectors ORDER BY content_id`).all()
    ).toEqual([{ content_id: 1 }]);
  });

  test('works through a backlog in batches until done or out of time, and reports what is left', async () => {
    const insert = db.prepare(
      `INSERT INTO message_search_content (kind, message_type, body) VALUES ('message', 'user', ?)`
    );
    for (let n = 0; n < 70; n++) insert.run(`backlog turn number ${n} about fonts`);
    expect(await embedPendingTurns(storage, embedder, 0)).toEqual({ embedded: 32, remaining: 40 });
    expect(await embedPendingTurns(storage, embedder)).toEqual({ embedded: 40, remaining: 0 });
  });

  test('drains older backlog in the same run after a short batch of new turns', async () => {
    await embedPendingTurns(storage, embedder, 0);
    db.exec(`DELETE FROM message_search_vectors WHERE content_id = 1`);
    db.prepare(
      `INSERT INTO message_search_content (kind, message_type, body) VALUES ('message', 'user', ?)`
    ).run('a brand new turn about fonts');
    expect(await embedPendingTurns(storage, embedder)).toEqual({ embedded: 2, remaining: 0 });
  });
  test('awaits pending reads before embedding and rejects unavailable storage without a sync fallback', async () => {
    let release!: (turns: ReturnType<typeof readPendingTurns>) => void;
    const selected = readPendingTurns(db, embedder.model, embedder.dimensions, 32);
    const pending = embedPendingTurns(
      {
        ...storage,
        readPendingTurnsAsync: () =>
          new Promise((resolve) => {
            release = resolve;
          }),
      },
      embedder,
      0
    );
    expect(embedded).toEqual([]);
    expect(db.prepare('SELECT content_id FROM message_search_vectors').all()).toEqual([]);
    release(selected);
    expect(await pending).toEqual({ embedded: 2, remaining: 0 });
    const unavailable = {
      ...storage,
      readPendingTurnsAsync: async () => {
        throw new Error('reader unavailable');
      },
    };
    await expect(embedPendingTurns(unavailable, embedder)).rejects.toThrow('reader unavailable');
    expect(embedded).toHaveLength(2);
  });
});

describe('readPendingTurns', () => {
  test('looks up each end of the embedded range instead of walking every vector', () => {
    const db = new Database(':memory:');
    db.exec(
      `CREATE TABLE message_search_content (id INTEGER PRIMARY KEY, kind TEXT, message_type TEXT, body TEXT)`
    );
    installBaseline(db, 'message_search_vectors', 'idx_message_search_vectors_model');
    const statements: string[] = [];
    const prepare = db.prepare.bind(db);
    db.prepare = ((sql: string) => {
      statements.push(sql);
      return prepare(sql);
    }) as typeof db.prepare;
    readPendingTurns(db, 'test-model', 3, 10);
    const range = statements.find((sql) => sql.includes('message_search_vectors'))!;
    const plan = prepare(`EXPLAIN QUERY PLAN ${range}`).all(
      ...Array.from({ length: range.split('?').length - 1 }, () => 1)
    ) as { detail: string }[];
    expect(plan.filter(({ detail }) => detail.startsWith('SCALAR SUBQUERY'))).toHaveLength(2);
    expect(plan.filter(({ detail }) => detail.includes('COVERING INDEX'))).toHaveLength(2);
    db.close();
  });
});
