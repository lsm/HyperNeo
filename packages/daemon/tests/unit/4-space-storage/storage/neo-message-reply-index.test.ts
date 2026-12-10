import { describe, expect, test } from 'bun:test';
import { readMessageFacts } from '../../../../src/lib/neo/message-status.ts';
import { createTables, runMigrations } from '../../../../src/storage/schema/index.ts';
import { Database } from '../../../../src/storage/sqlite-compat.ts';

const conversationId = '10000000-0000-4000-8000-000000000001';
const request = (n: number) => `20000000-0000-4000-8000-00000000000${n}`;

describe('readMessageFacts', () => {
  test('finds replies without reading the text of every publication', () => {
    const db = new Database(':memory:');
    try {
      runMigrations(db, () => {});
      createTables(db);
      const publish = (id: string, payload: object) =>
        db
          .prepare(
            `INSERT INTO neo_publications (conversation_id, publication_id, payload_json, created_at)
             VALUES (?, ?, ?, '2030-01-01T00:00:00.000Z')`
          )
          .run(conversationId, id, JSON.stringify({ text: 'Synthetic', ...payload }));
      publish('working', { replyTo: [request(1), request(2)], workOn: true });
      publish('answer', { replyTo: [request(2)] });
      publish('unrelated', {});
      publish('other', { replyTo: [request(4)] });
      const statements: string[] = [];
      const spy = {
        prepare: (sql: string) => (statements.push(sql), db.prepare(sql)),
      } as unknown as Database;
      const facts = readMessageFacts(
        spy,
        [1, 2, 3].map((n) => ({
          conversationId,
          requestId: request(n),
          askOrigin: { sessionId: 'synthetic', messageId: request(n) },
        }))
      );
      expect(facts.map((fact) => fact.replyStatus)).toEqual([
        'acknowledged',
        'answered',
        undefined,
      ]);
      const replies = statements.find((sql) => sql.includes('neo_publications'))!;
      const plan = db.prepare(`EXPLAIN QUERY PLAN ${replies}`).all(conversationId, '[]') as {
        detail: string;
      }[];
      expect(plan.map((row) => row.detail).join('\n')).toContain(
        'USING COVERING INDEX idx_neo_publications_replies'
      );
    } finally {
      db.close();
    }
  });
});
