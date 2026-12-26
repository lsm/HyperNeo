import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test';
import { NeoConversationReader } from '../../../../src/storage/repositories/neo-conversation-reader';
import {
  NEO_WAKE_ADDITIONS,
  NEO_WAKE_SELECT,
  NeoConversationWakeRepository,
} from '../../../../src/storage/repositories/neo-conversation-wake-repository';
import { createTestDb, createTestSession } from '../../../helpers/database';

const conversationId = '10000000-0000-4000-8000-000000000001';
const foreignId = '10000000-0000-4000-8000-000000000002';
const at = Date.parse('2026-10-20T00:00:00.000Z');
let db: Awaited<ReturnType<typeof createTestDb>>;
let wakes: NeoConversationWakeRepository;
beforeEach(async () => {
  db = await createTestDb();
  for (const id of [conversationId, foreignId])
    await db.createSession(createTestSession(`neo:${id}`));
  wakes = new NeoConversationWakeRepository(db.getDatabase());
});
afterEach(() => db.close());
function put(
  id: string,
  offset = 0,
  options: { conversationId?: string; trigger?: string; type?: string; origin?: string } = {}
) {
  const session = `neo:${options.conversationId ?? conversationId}`;
  const raw = db.getDatabase();
  raw
    .prepare(
      'INSERT INTO sdk_messages (id,session_id,message_type,sdk_uuid,sdk_message,timestamp,consumed_seq) VALUES (?,?,?,?,?,?,?)'
    )
    .run(
      `${session}:${id}`,
      session,
      options.type ?? 'user',
      id,
      JSON.stringify({ type: options.type ?? 'user', uuid: id }),
      new Date(at + offset).toISOString(),
      offset + 1
    );
  const metadata =
    options.trigger ??
    `scheduled_wake:${JSON.stringify({ scheduleId: id, sourceKind: 'schedule', sourceId: id })}`;
  if (metadata.startsWith('scheduled_wake:') && (options.origin ?? session) === session) {
    try {
      JSON.parse(metadata.slice(15));
    } catch {
      return;
    }
    raw
      .prepare('INSERT INTO session_schedule_wakes VALUES (?, ?, ?, ?)')
      .run(session, id, metadata.slice(15), at + offset);
  }
}

test('an empty wake view excludes human, malformed, forwarded, non-user and foreign origins', async () => {
  put('human', 0, { trigger: 'human:human' });
  put('malformed', 0, { trigger: 'scheduled_wake:{invalid' });
  put('forwarded', 0, { origin: `neo:${foreignId}` });
  put('assistant', 0, { type: 'assistant' });
  put('foreign', 0, { conversationId: foreignId });
  db.getDatabase()
    .prepare('INSERT INTO session_schedule_wakes VALUES (?,?,?,?)')
    .run(`neo:${conversationId}`, 'orphan', '{}', at);
  expect(wakes.latest(conversationId, 10)).toEqual([]);
  expect(
    (await new NeoConversationReader(db.getDatabase()).read({ conversationId, limit: 10 })).items
  ).toEqual([]);
  expect(wakes.latest(foreignId, 10).map((w) => w.scheduleId)).toEqual(['foreign']);
});

test('latest and both cursor directions retain timestamp/SDK-sequence ordering and conversation scope', async () => {
  put('first');
  put('second', 100);
  put('third', 100);
  put('foreign', 1000, { conversationId: foreignId });
  expect(wakes.latest(conversationId, 2).map((w) => w.scheduleId)).toEqual(['second', 'third']);
  expect(wakes.get(conversationId, 'second')).toMatchObject({
    scheduleId: 'second',
    firedAt: at + 100,
    title: 'Scheduled check-in',
    settledAt: null,
    summary: null,
    additions: [],
  });
  expect(wakes.get(foreignId, 'second')).toBeNull();
  const reader = new NeoConversationReader(db.getDatabase());
  const all = (await reader.read({ conversationId, limit: 10 })).items;
  expect(all.map((item) => (item.role === 'wake' ? item.wake.scheduleId : null))).toEqual([
    'first',
    'second',
    'third',
  ]);
  const latest = await reader.read({ conversationId, limit: 1 });
  const previous = await reader.read({ conversationId, limit: 1, before: latest.nextBefore! });
  expect(previous.items).toEqual([all[1]]);
  expect(
    (await reader.read({ conversationId, limit: 1, after: previous.nextAfter! })).items
  ).toEqual([all[2]]);
});

test.each([false, true])(
  'wake lookup VM work scales with wake metadata (has wakes: %s)',
  (positive) => {
    const dir = mkdtempSync(join(tmpdir(), 'hn-wake-query-'));
    try {
      db.getDatabase().transaction(() => {
        for (let i = 0; i < 20000; i++)
          db.getDatabase()
            .prepare(
              'INSERT INTO sdk_messages (id,session_id,message_type,sdk_uuid,sdk_message,timestamp) VALUES (?,?,?,?,?,?)'
            )
            .run(
              `bulk-${i}`,
              `neo:${conversationId}`,
              'user',
              `bulk-${i}`,
              '{}',
              new Date(at).toISOString()
            );
        for (let i = 0; i < 200; i++)
          db.getDatabase()
            .prepare('INSERT INTO session_schedule_wakes VALUES (?,?,?,?)')
            .run(`neo:${conversationId}`, `orphan-${i}`, '{}', at);
      })();
      {
        if (positive) put('wake');
        const path = join(dir, positive ? 'positive.db' : 'empty.db');
        db.getDatabase().prepare('VACUUM INTO ?').run(path);
        const result = JSON.parse(
          execFileSync(
            '/usr/bin/python3',
            [
              resolve('tests/helpers/sqlite-query-metrics.py'),
              path,
              NEO_WAKE_SELECT + ' ORDER BY at DESC, sequence DESC LIMIT ?',
              conversationId,
            ],
            { encoding: 'utf8' }
          )
        ) as { rows: number; vmSteps: number };
        expect(result.rows).toBe(positive ? 1 : 0);
        expect(result.vmSteps).toBeLessThan(201 * 40 + 1000);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
);

test('wake additions skip publications made before the wake fired', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hn-wake-additions-'));
  const raw = db.getDatabase();
  const publish = raw.prepare(
    'INSERT INTO neo_publications(conversation_id, publication_id, payload_json, created_at) VALUES (?, ?, ?, ?)'
  );
  try {
    put('wake');
    raw.transaction(() => {
      for (let i = 0; i < 5000; i++)
        publish.run(
          conversationId,
          `old-${i}`,
          JSON.stringify({
            shortText: `Old ${i}`,
            producerInput: { sessionId: `neo:${conversationId}`, messageId: `old-input-${i}` },
          }),
          new Date(at - 60_000 + i).toISOString()
        );
      publish.run(
        conversationId,
        'reply',
        JSON.stringify({
          shortText: 'Reply',
          producerInput: { sessionId: `neo:${conversationId}`, messageId: 'wake' },
        }),
        new Date(at + 10).toISOString()
      );
    })();
    expect(wakes.get(conversationId, 'wake')?.additions).toEqual([
      { kind: 'publication', id: 'reply', label: 'Reply' },
    ]);
    const path = join(dir, 'additions.db');
    raw.prepare('VACUUM INTO ?').run(path);
    const result = JSON.parse(
      execFileSync(
        '/usr/bin/python3',
        [
          resolve('tests/helpers/sqlite-query-metrics.py'),
          path,
          NEO_WAKE_ADDITIONS,
          conversationId,
          JSON.stringify([
            `neo:${conversationId}`,
            JSON.stringify(['wake']),
            conversationId,
            new Date(at).toISOString(),
          ]),
        ],
        { encoding: 'utf8' }
      )
    ) as { rows: number; vmSteps: number };
    expect(result.rows).toBe(1);
    expect(result.vmSteps).toBeLessThan(1000);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('listing wakes and paging the timeline read their additions once', async () => {
  const raw = db.getDatabase();
  const publish = raw.prepare(
    'INSERT INTO neo_publications(conversation_id, publication_id, payload_json, created_at) VALUES (?, ?, ?, ?)'
  );
  const origin = (messageId: string, sessionId = `neo:${conversationId}`) => ({
    sessionId,
    messageId,
  });
  const later = (label: string, offset: number, payload: object) => {
    const publicationId = crypto.randomUUID();
    publish.run(
      conversationId,
      publicationId,
      JSON.stringify({
        conversationId,
        publicationId,
        shortText: label,
        fullText: label,
        links: [],
        ...payload,
      }),
      new Date(at + offset).toISOString()
    );
  };
  for (let i = 0; i < 5; i++) put(`wake-${i}`, i * 10);
  later('early', 5, { producerInput: origin('wake-2') });
  later('second', 60, { askOrigin: origin('wake-0') });
  later('both', 50, { producerInput: origin('wake-1'), askOrigin: origin('wake-0') });
  later('elsewhere', 70, { producerInput: origin('wake-3', `neo:${foreignId}`) });
  later('unrelated', 80, {});
  const prepared = spyOn(raw, 'prepare');
  const reads = () =>
    prepared.mock.calls.filter(([sql]) => sql.includes('$.producerInput.messageId')).length;
  try {
    const expected = [['both', 'second'], ['both'], [], [], []];
    const added = (wake: { additions: { label: string }[] }) =>
      wake.additions.map(({ label }) => label);
    expect(wakes.latest(conversationId, 10).map(added)).toEqual(expected);
    expect(reads()).toBe(1);
    prepared.mockClear();
    const page = await new NeoConversationReader(raw).read({ conversationId, limit: 20 });
    expect(page.items.flatMap((item) => (item.role === 'wake' ? [added(item.wake)] : []))).toEqual(
      expected
    );
    expect(reads()).toBe(1);
  } finally {
    prepared.mockRestore();
  }
});
