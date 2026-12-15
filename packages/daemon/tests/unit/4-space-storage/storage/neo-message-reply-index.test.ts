import { describe, expect, test } from 'bun:test';
import { readMessageFacts } from '../../../../src/lib/neo/message-status.ts';
import { NeoMatterRepository } from '../../../../src/storage/repositories/neo-matter-repository.ts';
import { NeoPublicationRepository } from '../../../../src/storage/repositories/neo-publication-repository.ts';
import { createTables, runMigrations } from '../../../../src/storage/schema/index.ts';
import { Database } from '../../../../src/storage/sqlite-compat.ts';

const conversationId = '10000000-0000-4000-8000-000000000001';
const request = (n: number) => `20000000-0000-4000-8000-00000000000${n}`;
const publication = (n: number) => `30000000-0000-4000-8000-00000000000${n}`;
const mutation = (n: number) => `40000000-0000-4000-8000-00000000000${n}`;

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

describe('listUnansweredInputs', () => {
  test('finds messages without a reply without reading the text of every publication', () => {
    const db = new Database(':memory:');
    try {
      runMigrations(db, () => {});
      createTables(db);
      const ask = (n: number) => {
        db.prepare(
          `INSERT INTO neo_conversation_asks
            (conversation_id, request_id, sequence, payload_json, created_at)
           VALUES (?, ?, ?, ?, '2030-01-01T00:00:00.000Z')`
        ).run(conversationId, request(n), n, JSON.stringify({ content: `Message ${n}` }));
        db.prepare(
          `INSERT INTO neo_front_inputs (conversation_id, message_id, eligible, owner)
           VALUES (?, ?, 1, 'neo')`
        ).run(conversationId, request(n));
      };
      for (const n of [1, 2, 3, 4, 5]) ask(n);
      const publish = (id: string, payload: object) =>
        db
          .prepare(
            `INSERT INTO neo_publications (conversation_id, publication_id, payload_json, created_at)
             VALUES (?, ?, ?, '2030-01-01T00:00:00.000Z')`
          )
          .run(conversationId, id, JSON.stringify({ text: 'Synthetic', ...payload }));
      publish('answer', { replyTo: [request(1)] });
      publish('working', { replyTo: [request(2)], workOn: true });
      publish('front', { replyTo: [request(3)], publishedBy: 'front' });
      publish('card', { cardReply: { sourceMessageIds: [request(4)] } });
      publish('front-card', {
        publishedBy: 'front',
        cardReply: { sourceMessageIds: [request(5)] },
      });
      publish('unrelated', {});
      const statements: string[] = [];
      const spy = {
        prepare: (sql: string) => (statements.push(sql), db.prepare(sql)),
      } as unknown as Database;
      expect(new NeoMatterRepository(spy).listUnansweredInputs().map(({ text }) => text)).toEqual([
        'Message 5',
        'Message 3',
        'Message 2',
      ]);
      const plan = db
        .prepare(
          `EXPLAIN QUERY PLAN ${statements.find((sql) => sql.includes('neo_publications'))!}`
        )
        .all() as { detail: string }[];
      expect(
        plan.map((row) => row.detail).filter((detail) => /^(SCAN|SEARCH) p\b/.test(detail))
      ).toEqual([
        'SCAN p USING COVERING INDEX idx_neo_publications_replies',
        'SCAN p USING COVERING INDEX idx_neo_publications_card_replies',
      ]);
    } finally {
      db.close();
    }
  });
});

describe('publicationReceipt', () => {
  test('finds a card reply without reading publications that answer no card', () => {
    const db = new Database(':memory:');
    try {
      runMigrations(db, () => {});
      createTables(db);
      const publish = (conversation: string, id: string, payload: object) =>
        db
          .prepare(
            `INSERT INTO neo_publications (conversation_id, publication_id, payload_json, created_at)
             VALUES (?, ?, ?, '2030-01-01T00:00:00.000Z')`
          )
          .run(
            conversation,
            id,
            JSON.stringify({
              conversationId: conversation,
              publicationId: id,
              revisionId: publication(5),
              askOrigin: { sessionId: 'synthetic', messageId: request(1) },
              shortText: 'Synthetic',
              fullText: id,
              ...payload,
            })
          );
      const reply = (n: number) => ({
        askId: `ask-${n}`,
        questionId: `question-${n}`,
        mutationId: mutation(n),
        sourceMessageIds: [request(n)],
      });
      publish('10000000-0000-4000-8000-000000000002', publication(1), { cardReply: reply(1) });
      publish(conversationId, publication(2), {});
      publish(conversationId, publication(3), { cardReply: reply(1) });
      publish(conversationId, publication(4), { cardReply: reply(2) });
      const statements: string[] = [];
      const spy = {
        prepare: (sql: string) => (statements.push(sql), db.prepare(sql)),
      } as unknown as Database;
      const receipt = (cardReply: ReturnType<typeof reply>) =>
        new NeoPublicationRepository(spy).publicationReceipt(
          conversationId,
          publication(5),
          cardReply
        )?.fullText;
      expect(receipt({ ...reply(9), mutationId: mutation(2) })).toBe(publication(4));
      expect(receipt({ ...reply(1), mutationId: mutation(9) })).toBe(publication(3));
      expect(receipt(reply(3))).toBeUndefined();
      const lookup = statements.find((sql) => sql.includes('cardReply.mutationId'))!;
      const plan = db.prepare(`EXPLAIN QUERY PLAN ${lookup}`).all('', '', '', '') as {
        detail: string;
      }[];
      expect(plan.map((row) => row.detail).join('\n')).toContain(
        'USING INDEX idx_neo_publications_card_replies'
      );
    } finally {
      db.close();
    }
  });
});
