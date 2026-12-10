import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { neoUnresolvedHumanInputs } from '../../../../src/storage/repositories/neo-turn-list-worker.ts';
import { createTables, runMigrations } from '../../../../src/storage/schema/index.ts';
import { Database } from '../../../../src/storage/sqlite-compat.ts';

const NOW = Date.parse('2030-01-01T00:00:00.000Z');
const at = new Date(NOW - 60_000).toISOString();

describe('neo.turnList.unresolvedHumanInputs', () => {
  let db: Database;
  let seq = 0;

  const input = { conversationId: 'conversation', sessionId: 'neo', now: NOW };
  const ids = (acknowledged: boolean) =>
    neoUnresolvedHumanInputs
      .run(db, { ...input, acknowledged }, undefined as never)
      .map((row) => row.id);
  const sdk = (id: string, type: 'user' | 'result') =>
    db
      .prepare(
        `INSERT INTO sdk_messages (id, session_id, message_type, sdk_message, timestamp, send_status,
           is_terminal, sdk_uuid, consumed_seq) VALUES (?, 'neo', ?, '{}', ?, 'consumed', ?, ?, ?)`
      )
      .run(id, type, at, type === 'result' ? 1 : 0, id, ++seq);
  const say = (id: string, reply?: { workOn?: true }) => {
    db.prepare(
      `INSERT INTO neo_conversation_asks (conversation_id, request_id, payload_json, created_at)
       VALUES ('conversation', ?, '{}', ?)`
    ).run(id, at);
    sdk(id, 'user');
    if (reply)
      db.prepare(
        `INSERT INTO neo_publications (conversation_id, publication_id, payload_json, created_at)
         VALUES ('conversation', ?, ?, ?)`
      ).run(`reply-${id}`, JSON.stringify({ text: 'Synthetic', replyTo: [id], ...reply }), at);
  };
  const matter = (
    id: string,
    fields: { origin?: string; parent?: string; session?: string } = {}
  ) =>
    db
      .prepare(
        `INSERT INTO neo_matters (id, session_id, origin_message_id, parent_id, title, request, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'Synthetic', 'Synthetic', 1, 1)`
      )
      .run(id, fields.session ?? 'neo', fields.origin ?? null, fields.parent ?? null);
  const todo = (matterId: string, state: string) =>
    db
      .prepare(
        `INSERT INTO neo_todos (id, matter_id, position, title, done_when, state, created_at, updated_at)
         VALUES (?, ?, 1, 'Synthetic', 'Synthetic', ?, 1, 1)`
      )
      .run(`todo-${matterId}`, matterId, state);
  const card = (matterId: string, state: string) =>
    db
      .prepare(
        `INSERT INTO neo_questions (id, matter_id, text, kind, state, created_at)
         VALUES (?, ?, 'Synthetic', 'reply', ?, 1)`
      )
      .run(`card-${matterId}`, matterId, state);

  beforeEach(() => {
    db = new Database(':memory:');
    seq = 0;
    runMigrations(db, () => {});
    createTables(db);
    db.exec('PRAGMA foreign_keys = OFF');
  });
  afterEach(() => db.close());

  test('leaves out an acknowledged message while its family still has work or an open card', () => {
    const acknowledged = { workOn: true } as const;
    for (const id of ['idle', 'own', 'parent', 'sibling', 'card', 'bound', 'finished', 'foreign'])
      say(id, acknowledged);
    say('silent');
    say('answered', {});
    sdk('turn-end', 'result');

    matter('m-own', { origin: 'own' });
    todo('m-own', 'doing');
    matter('m-root');
    todo('m-root', 'blocked');
    matter('m-parent', { origin: 'parent', parent: 'm-root' });
    matter('m-top', { origin: 'sibling' });
    matter('m-child', { parent: 'm-top' });
    todo('m-child', 'todo');
    matter('m-card', { origin: 'card' });
    card('m-card', 'open');
    matter('m-bound');
    todo('m-bound', 'todo');
    db.prepare(
      "INSERT INTO neo_ask_inputs (session_id, message_id, matter_id, bound_at) VALUES ('neo', 'bound', 'm-bound', 1)"
    ).run();
    matter('m-finished', { origin: 'finished' });
    todo('m-finished', 'done');
    card('m-finished', 'answered');
    matter('m-foreign', { origin: 'foreign', session: 'other' });
    todo('m-foreign', 'doing');

    expect(ids(true)).toEqual(['finished', 'foreign', 'idle']);
    expect(ids(false)).toEqual(['silent']);
  });

  test('never walks every matter of the conversation for each acknowledged message', () => {
    let sql = '';
    const spy = {
      prepare: (text: string) => ((sql = text), { all: () => [] }),
    } as unknown as Database;
    neoUnresolvedHumanInputs.run(spy, { ...input, acknowledged: true }, undefined as never);
    const plan = (
      db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all('conversation', 'neo', at, at, 1) as {
        detail: string;
      }[]
    ).map((row) => row.detail);
    expect(plan.filter((step) => /idx_neo_matters_session|SCAN (a|family)\b/.test(step))).toEqual(
      []
    );
    expect(plan.join('\n')).toContain('idx_neo_matters_parent');
  });
});
