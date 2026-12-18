import { expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { NeoAskTodoRepository } from '../../../../src/storage/repositories/neo-ask-todo-repository.ts';
import { bindGateway, DbGateway } from '../../../../src/storage/db-gateway/db-gateway.ts';
import { createTables, runMigrations } from '../../../../src/storage/schema/index.ts';
import { createLiveFileRead, readRefusal } from '../../../../src/lib/artifacts/live-file-read.ts';
import { Database } from '../../../../src/storage/sqlite-compat.ts';

const target = { sourceMessageOrCard: { kind: 'message', id: 'stored' }, reference: 'report.md' };
const noStorage = () => {
  throw new Error('No storage access authorized');
};

test('live reader accepts the identity of a public question card', () => {
  expect(
    createLiveFileRead(noStorage).inputSchema.safeParse({
      ...target,
      sourceMessageOrCard: { kind: 'question', id: 'public-question' },
    }).success
  ).toBe(true);
});

test('live reference input requires stored-source provenance and bounded continuation', () => {
  const operation = createLiveFileRead(noStorage);
  expect(operation.inputSchema.safeParse(target).success).toBe(true);
  expect(operation.inputSchema.safeParse({ ...target, maxBytes: 0 }).success).toBe(true);
  for (const extra of [
    { offset: 1 },
    { offset: -1 },
    { maxBytes: -1 },
    { maxBytes: 0, offset: 1, version: 'a'.repeat(64) },
    { maxBytes: 262145 },
    { path: '/some/file' },
  ])
    expect(operation.inputSchema.safeParse({ ...target, ...extra }).success).toBe(false);
  expect(
    operation.inputSchema.safeParse({ ...target, offset: 1, version: 'a'.repeat(64) }).success
  ).toBe(true);
});

test('readRefusal gives each finding its own reason', () => {
  const cases = [
    [{ kind: 'source' }, 'source_unavailable'],
    [{ kind: 'remote' }, 'owner_unavailable'],
    [{ kind: 'path', reason: 'unsafe_path' }, 'forbidden'],
    [{ kind: 'path', reason: 'sensitive_path' }, 'forbidden'],
    [{ kind: 'path', reason: 'ambiguous_context' }, 'unknown_folder'],
    [{ kind: 'open', errno: 2 }, 'missing'],
    [{ kind: 'open', errno: 1 }, 'unreadable'],
    [{ kind: 'open', errno: 13 }, 'unreadable'],
    [{ kind: 'open', errno: 62 }, 'forbidden'],
    [{ kind: 'open' }, 'forbidden'],
  ] as const;
  for (const [finding, reason] of cases)
    expect(readRefusal(finding)).toEqual({ accepted: false, reason });
});

test('every refusal reason passes the published result schema', () => {
  const { resultSchema } = createLiveFileRead(noStorage);
  for (const reason of ['source_unavailable', 'unknown_folder', 'unreadable'])
    expect(resultSchema.safeParse({ accepted: false, reason }).success).toBe(true);
});

test('non-human live readers are rejected before any storage read', async () => {
  const operation = createLiveFileRead(noStorage);
  for (const caller of [
    { source: 'mcp' as const, role: 'neo' as const },
    { source: 'rpc' as const },
  ])
    expect(await operation.execute(target, caller)).toEqual({
      accepted: false,
      reason: 'forbidden',
    });
});

test('the source is read through the database worker, not the main connection', async () => {
  const main = new Database(':memory:');
  const stored = new Database(':memory:');
  runMigrations(stored, () => {});
  createTables(stored);
  const store = new NeoAskTodoRepository(stored);
  store.openMatter({
    id: 'ask',
    projectId: null,
    sessionId: 'neo',
    originMessageId: null,
    title: 'Work',
    request: 'Work',
    createdAt: 1,
  });
  store.addTodo(
    'todo',
    'ask',
    {
      title: 'See /synthetic/absent/report.md',
      doneWhen: 'Observed',
      check: null,
      instruction: 'Go',
      named: null,
    },
    1
  );
  bindGateway(main, new DbGateway(':memory:', stored));
  const operation = createLiveFileRead(() => main);
  const read = (id: string) =>
    operation.execute(
      operation.inputSchema.parse({
        sourceMessageOrCard: { kind: 'todo', id },
        reference: '/synthetic/absent/report.md',
      }),
      { source: 'rpc', principal: 'local' }
    );
  expect(await read('todo')).toEqual({
    accepted: false,
    reason: process.versions.bun ? 'missing' : 'safe_open_unavailable',
  });
  expect(await read('gone')).toEqual(readRefusal({ kind: 'source' }));
  main.close();
  stored.close();
});

test('isolated daemon reads current bytes with version, safety and no persistence', async () => {
  const run = realpathSync(mkdtempSync(join(tmpdir(), 'live-file-a2-')));
  for (const folder of ['home', 'bin', 'tmp']) mkdirSync(join(run, folder));
  try {
    const output = execFileSync(
      'bun',
      [
        fileURLToPath(
          new URL('../../../../../../.claude/skills/verify/live-file-read-a2.ts', import.meta.url)
        ),
        run,
      ],
      {
        cwd: run,
        env: {
          PATH: `${join(run, 'bin')}:${process.env.PATH}`,
          HOME: join(run, 'home'),
          HYPERNEO_DATA_DIR: join(run, 'data'),
          TMPDIR: join(run, 'tmp'),
          NODE_ENV: 'test',
          LOG_LEVEL: 'error',
        },
        encoding: 'utf8',
        timeout: 30000,
      }
    );
    const result = JSON.parse(output.trim().split('\n').at(-1)!);
    expect(result).toMatchObject({
      passed: true,
      noRowsOrBlobs: true,
      safetyAndReauthorization: true,
      unlinkedPublication: true,
      resourcesClosed: true,
      deleted: { accepted: false, reason: 'missing' },
    });
    expect(result.readA).toBe('# Version A 🦊\n');
    expect(result.readB).toBe('# Version B 🦊\n');
    expect(result.chunks).toBeGreaterThan(1);
    const db = new Database(join(run, 'data/daemon.db'), { readonly: true });
    try {
      const publication = db
        .prepare('SELECT publication_id FROM neo_publications LIMIT 1')
        .get() as {
        publication_id: string;
      };
      const operation = createLiveFileRead(() => db, join(run, 'home'));
      const input = operation.inputSchema.parse({
        sourceMessageOrCard: { kind: 'publication', id: publication.publication_id },
        reference: 'report.md',
        maxBytes: 0,
      });
      const check = await operation.execute(input, { source: 'rpc', principal: 'local' });
      expect(check).toMatchObject(
        process.versions.bun
          ? { accepted: true, data: '' }
          : { accepted: false, reason: 'safe_open_unavailable' }
      );
    } finally {
      db.close();
    }
  } finally {
    rmSync(run, { recursive: true, force: true });
  }
}, 35000);

test('a media ID reads the path rebuilt from the stored card, never a client path', async () => {
  const main = new Database(':memory:');
  const stored = new Database(':memory:');
  runMigrations(stored, () => {});
  createTables(stored);
  const store = new NeoAskTodoRepository(stored);
  store.openMatter({
    id: 'ask',
    projectId: null,
    sessionId: 'neo',
    originMessageId: null,
    title: 'Work',
    request: 'Work',
    createdAt: 1,
  });
  store.addTodo(
    'todo',
    'ask',
    {
      title:
        'See ![shot](/synthetic/absent/shot.png) and <img src="/synthetic/absent/tag.png"> and `/synthetic/absent/Screen Shot.png`',
      doneWhen: 'Observed',
      check: null,
      instruction: 'Go',
      named: null,
    },
    1
  );
  bindGateway(main, new DbGateway(':memory:', stored));
  const operation = createLiveFileRead(() => main);
  const caller = { source: 'rpc' as const, principal: 'local' as const };
  const sourceMessageOrCard = { kind: 'todo' as const, id: 'todo' };
  const byId = (mediaId: string) =>
    operation.execute(operation.inputSchema.parse({ sourceMessageOrCard, mediaId }), caller);
  expect(await byId('ref:/synthetic/absent/shot.png')).toEqual({
    accepted: false,
    reason: process.versions.bun ? 'missing' : 'safe_open_unavailable',
  });
  expect(await byId('ref:/synthetic/absent/tag.png')).toEqual({
    accepted: false,
    reason: process.versions.bun ? 'missing' : 'safe_open_unavailable',
  });
  expect(await byId('ref:/synthetic/absent/Screen Shot.png')).toEqual({
    accepted: false,
    reason: process.versions.bun ? 'missing' : 'safe_open_unavailable',
  });
  expect(await byId('ref:/synthetic/absent/other.png')).toEqual(readRefusal({ kind: 'source' }));
  expect(await byId('saved:0')).toEqual(readRefusal({ kind: 'source' }));
  for (const both of [{ mediaId: 'ref:/a.png', reference: '/a.png' }, {}])
    expect(operation.inputSchema.safeParse({ sourceMessageOrCard, ...both }).success).toBe(false);
  main.close();
  stored.close();
});
