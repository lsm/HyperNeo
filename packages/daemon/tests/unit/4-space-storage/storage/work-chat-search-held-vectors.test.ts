import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { Database } from '../../../../src/storage/sqlite-compat';
import { SDKMessageRepository } from '../../../../src/storage/repositories/sdk-message-repository';
import { runMigration297 } from '../../../../src/storage/schema/m297-message-search-vectors';
import { runMigration408 } from '../../../../src/storage/schema/m408-search-vector-model-index';

describe('SDKMessageRepository.searchWorkChats by meaning, one search after another', () => {
  let db: Database;
  let vectorsRead = 0;
  let vectorQueries = 0;

  beforeEach(() => {
    db = new Database(':memory:');
    db.exec(`CREATE TABLE message_search_content (id INTEGER PRIMARY KEY, kind TEXT, source_id TEXT,
      message_id TEXT, session_id TEXT, task_id TEXT, space_id TEXT, task_number INTEGER,
      message_type TEXT, title TEXT, body TEXT, timestamp INTEGER)`);
    db.exec('CREATE INDEX idx_message_search_content_kind ON message_search_content(kind, id)');
    db.exec(`CREATE VIRTUAL TABLE message_search_fts USING fts5(title, body,
      content='message_search_content', content_rowid='id', detail=column, tokenize='unicode61')`);
    runMigration297(db);
    runMigration408(db);
    vectorsRead = 0;
    vectorQueries = 0;
    const prepare = db.prepare.bind(db);
    db.prepare = ((sql: string) => {
      const statement = prepare(sql);
      if (!/^\s*SELECT[^(]*\bembedding\b/.test(sql)) return statement;
      return new Proxy(statement, {
        get: (target, key) => {
          if (key !== 'all') return Reflect.get(target, key);
          return (...args: never[]) => {
            const rows = target.all(...args);
            vectorQueries++;
            vectorsRead += rows.length;
            return rows;
          };
        },
      });
    }) as typeof db.prepare;
  });
  afterEach(() => db.close());

  const add = (from: number, count: number, session: string, savedAt: number, turn = 0) => {
    const content = db.prepare(`INSERT INTO message_search_content
      (kind, source_id, message_id, session_id, message_type, body, timestamp)
      VALUES ('codex', ?, ?, ?, 'assistant', 'some turn text here', ?)`);
    const vector = db.prepare(`INSERT INTO message_search_vectors VALUES (?, 'm', 2, ?, ?)`);
    for (let n = from; n < from + count; n++) {
      const name = `${session}-${n}`;
      const id = Number(content.run(name, name, name, n).lastInsertRowid);
      const angle = turn + n / 1000;
      vector.run(id, embedding(angle), savedAt);
    }
  };
  const embedding = (angle: number) =>
    new Uint8Array(Float32Array.from([Math.cos(angle), Math.sin(angle)]).buffer);
  const search = (repository: SDKMessageRepository, model = 'm') =>
    repository.searchWorkChats('zzz', 20, { vector: Float32Array.from([1, 0]), model }, ['codex']);

  test('the first search reads embeddings once and preserves newest-first ties', () => {
    add(0, 1200, 'chat', 1);
    db.prepare('UPDATE message_search_vectors SET embedding = ?').run(embedding(0));
    const repository = new SDKMessageRepository(db);
    const first = search(repository);
    expect(first).toHaveLength(20);
    expect(vectorQueries).toBe(1);
    expect(vectorsRead).toBe(1200);
    expect(first).toEqual(search(repository));
  });

  test('reads only the newest vectors again, and finds the same chats', () => {
    add(0, 1200, 'chat', 1);
    const repository = new SDKMessageRepository(db);
    const first = search(repository);
    expect(first).toHaveLength(20);
    vectorsRead = 0;
    expect(search(repository)).toEqual(first);
    expect(vectorsRead).toBeLessThanOrEqual(100);
  });

  test('includes turns that were indexed since the last search', () => {
    add(500, 600, 'chat', 1);
    const repository = new SDKMessageRepository(db);
    search(repository);
    add(0, 250, 'newer', 2);
    const found = search(repository);
    expect(found).toEqual(search(new SDKMessageRepository(db)));
    expect(found.some((chat) => chat.sessionId === 'newer-0')).toBe(true);
  });

  test('never uses an old vector for a new turn that was given a deleted turn’s id', () => {
    add(0, 600, 'chat', 1);
    const repository = new SDKMessageRepository(db);
    search(repository);
    db.exec('DELETE FROM message_search_content WHERE id > 200');
    add(200, 400, 'reused', 2, -0.6);
    const found = search(repository);
    expect(found).toEqual(search(new SDKMessageRepository(db)));
    expect(found.some((chat) => chat.sessionId?.startsWith('reused'))).toBe(true);
  });

  test('never mixes vectors of two models', () => {
    add(0, 600, 'chat', 1);
    const repository = new SDKMessageRepository(db);
    search(repository);
    const save = db.prepare(
      `UPDATE message_search_vectors SET model = 'other', embedding = ? WHERE content_id = ?`
    );
    for (let id = 1; id <= 600; id++) save.run(embedding((600 - id) / 1000), id);
    const found = search(repository, 'other');
    expect(found).toEqual(search(new SDKMessageRepository(db), 'other'));
    expect(found.some((chat) => chat.sessionId === 'chat-599')).toBe(true);
  });
});
