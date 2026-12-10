import { expect, test } from 'bun:test';
import { neoMemoryReads } from '../../../../src/storage/repositories/neo-memory-worker.ts';
import { createTables, runMigrations } from '../../../../src/storage/schema/index.ts';
import { Database } from '../../../../src/storage/sqlite-compat.ts';

test('notes search reads the text index once when the saved row count is out of date', () => {
  const db = new Database(':memory:');
  try {
    runMigrations(db, () => {});
    createTables(db);
    const add = (key: string, content: string, updatedAt: number) =>
      db
        .prepare(
          'INSERT INTO neo_memories (key, content, created_at, updated_at) VALUES (?, ?, 1, ?)'
        )
        .run(key, content, updatedAt);
    add('first', 'synthetic garden note', 1);
    db.exec('ANALYZE');
    for (let i = 0; i < 40; i++) add(`filler-${i}`, `unrelated text ${i}`, i);
    add('older', 'release checklist', 1);
    add('newer', 'release checklist', 2);

    const statements: string[] = [];
    const spy = {
      prepare: (sql: string) => (statements.push(sql), db.prepare(sql)),
    } as unknown as Database;
    const found = neoMemoryReads.run(
      spy,
      { method: 'search', args: ['release checklist', 5] },
      undefined as never
    ) as { key: string }[];
    expect(found.map((note) => note.key)).toEqual(['newer', 'older']);

    const search = statements.find((sql) => sql.includes('neo_memories_fts'))!;
    const steps = (
      db.prepare(`EXPLAIN QUERY PLAN ${search}`).all('"release"', 5) as { detail: string }[]
    ).map((row) => row.detail);
    expect(steps[0]).toContain('neo_memories_fts');
  } finally {
    db.close();
  }
});
