import { answerBuild, fixtureEndpoint } from '../desktop/fixture-endpoint.ts';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { spawnSync } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { desktopMarks, startDesktopStatusWatch } from '../../../../src/lib/desktop/status-watch.ts';
import { createTables, runMigrations } from '../../../../src/storage/schema';
import { Database } from '../../../../src/storage/sqlite-compat';

const identity = { seconds: 1, microseconds: 2 };
const exitedPid = spawnSync(process.execPath, ['-e', '']).pid;
const apps = '[{"bundleId":"org.example.app","name":"app","seen":"all"}]';
let root: string;
let db: Database;
let app: Server | undefined;
let alive: boolean;
let stop: (() => Promise<void>) | undefined;
const changes = new EventEmitter();
const neo = new EventEmitter();

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'dsw-'));
  alive = true;
  db = new Database(':memory:');
  createTables(db);
  runMigrations(db, () => {});
  const now = Date.now();
  db.prepare(
    `INSERT INTO neo_matters (id, session_id, title, request, status, desktop_apps, created_at, updated_at)
     VALUES ('ask', 'neo:main', 'Ask', 'Book', 'open', ?, ?, ?)`
  ).run(apps, now, now);
  db.prepare(
    `INSERT INTO neo_todos (id, matter_id, position, title, done_when, named, desktop_apps, state, approved_at, created_at, updated_at)
     VALUES ('todo', 'ask', 0, 'Book the dentist', 'Booked', '{"desktopControl":true}', ?, 'doing', ?, ?, ?)`
  ).run(apps, now, now, now);
  db.prepare(
    `INSERT INTO neo_todo_sessions (todo_id, target, ref, started_at) VALUES ('todo', '{"adapter":"hyperneo"}', ?, ?)`
  ).run(JSON.stringify({ adapter: 'hyperneo', id: 'worker-a' }), now);
  await recordDriver('worker-a');
  await openApp();
});

afterEach(async () => {
  await stop?.();
  stop = undefined;
  if (app) await new Promise<void>((resolve) => app!.close(() => resolve()));
  app = undefined;
  db.close();
  await rm(root, { recursive: true, force: true });
});

async function openApp() {
  app = createServer(answerBuild);
  app.listen(fixtureEndpoint(root));
  await once(app, 'listening');
}

async function recordDriver(worker: string) {
  const directory = join(root, 'desktop/workers', worker);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await writeFile(
    join(directory, 'driver.json'),
    JSON.stringify({ pid: exitedPid, startedAt: identity }),
    { mode: 0o600 }
  );
}

function marks() {
  return Object.fromEntries(
    (
      db
        .prepare(`SELECT key, change_seq AS seq FROM activity_marks WHERE kind = 'desktop'`)
        .all() as { key: string; seq: number }[]
    ).map((row) => [row.key, row.seq])
  ) as Record<string, number>;
}

async function markedAfter(worker: string, seq: number, withinMs: number) {
  const deadline = Date.now() + withinMs;
  while (Date.now() < deadline) {
    if ((marks()[worker] ?? 0) > seq) return marks()[worker];
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`${worker} was not marked after ${seq} within ${withinMs} ms`);
}

function start(activeMs = 60_000, idleMs = 60_000) {
  stop = startDesktopStatusWatch(changes, db, {
    dataDir: root,
    readIdentity: async () => (alive ? identity : null),
    activeMs,
    idleMs,
    onNeoChanged: (listener) => {
      neo.on('changed', listener);
      return () => neo.off('changed', listener);
    },
  });
}

test('the first run marks every listed worker once', async () => {
  start();
  expect(await markedAfter('worker-a', 0, 2000)).toBe(1);
});

test('the app going away and a todo ending mark the worker on a todo change', async () => {
  start();
  let seq = await markedAfter('worker-a', 0, 2000);
  await new Promise<void>((resolve) => app!.close(() => resolve()));
  app = undefined;
  changes.emit('change', { tables: ['neo_matters'] });
  seq = await markedAfter('worker-a', seq, 2000);
  await openApp();
  db.prepare(`UPDATE neo_todos SET state = 'done'`).run();
  changes.emit('change', { tables: ['neo_todos'] });
  await markedAfter('worker-a', seq, 2000);
});

test('a driver exit marks the worker on the active timer', async () => {
  db.prepare(`UPDATE neo_todos SET state = 'done'`).run();
  start(200, 60_000);
  const seq = await markedAfter('worker-a', 0, 2000);
  alive = false;
  await markedAfter('worker-a', seq, 1000);
});

test('a worker file change marks through the directory watch', async () => {
  start();
  const seq = await markedAfter('worker-a', 0, 2000);
  await writeFile(join(root, 'desktop/workers/worker-a/stopped'), '');
  await markedAfter('worker-a', seq, 2000);
  await recordDriver('worker-b');
  await markedAfter('worker-b', 0, 2000);
});

test('a worker missing from the new read counts as off', () => {
  const running = { state: 'running', todo: 'Book' } as const;
  const off = { state: 'off', todo: null } as const;
  expect(desktopMarks({ a: running, b: off }, { b: off })).toEqual(['a']);
  expect(desktopMarks({ a: off }, { a: { state: 'off', todo: 'Book' } })).toEqual(['a']);
  expect(desktopMarks({ a: running }, { a: running })).toEqual([]);
  expect(desktopMarks(null, { a: off })).toEqual(['a']);
});

test('stopping during the first run leaves no live directory watch', async () => {
  start();
  const stopping = stop!();
  stop = undefined;
  await stopping;
  const before = marks()['worker-a'] ?? 0;
  await writeFile(join(root, 'desktop/workers/worker-a/stopped'), '');
  await recordDriver('worker-c');
  await new Promise((resolve) => setTimeout(resolve, 300));
  expect(marks()['worker-a'] ?? 0).toBe(before);
  expect(marks()['worker-c']).toBeUndefined();
});

test('a neo.changed event marks a newly dispatched worker', async () => {
  start();
  const seq = await markedAfter('worker-a', 0, 2000);
  db.prepare(`UPDATE neo_todo_sessions SET ref = ?`).run(
    JSON.stringify({ adapter: 'hyperneo', id: 'worker-d' })
  );
  neo.emit('changed');
  await markedAfter('worker-d', 0, 2000);
  expect(marks()['worker-a']).toBeGreaterThan(seq);
});
