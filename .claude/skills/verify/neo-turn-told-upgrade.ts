import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { runMigration568 } from '../../../packages/daemon/src/storage/schema/m568-neo-turn-told.ts';
import { Database } from '../../../packages/daemon/src/storage/sqlite-compat.ts';
import { createNeoService } from '../../../packages/daemon/tests/unit/helpers/neo-service.ts';

const run = resolve(process.argv[2]);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
const dbPath = join(run, 'data/daemon.db');
for (const dir of ['workspace', 'bin', 'evidence']) mkdirSync(join(run, dir), { recursive: true });
copyFileSync(new URL('./gh-stub.sh', import.meta.url), join(run, 'bin/gh'));
process.env.PATH = `${join(run, 'bin')}:${process.env.PATH}`;
globalThis.fetch = (() => {
  throw new Error('External HTTP is disabled');
}) as typeof fetch;

const minute = 60_000;
const realNow = Date.now;
const since = realNow() - 24 * 60 * minute;
const shownAt = since + (24 * 60 - 10) * minute;
const root = 'neo:00000000-0000-4000-8000-00000000b347';
const title = 'Synthetic waiting step';
const evidence: Record<string, unknown> = {};

async function withDaemon<T>(
  work: (db: Database, service: ReturnType<typeof createNeoService>) => Promise<T>
): Promise<T> {
  const app = await createDaemonApp({
    config: {
      ...getConfig({ port: 0, host: '127.0.0.1', dbPath, workspaceRoot: join(run, 'workspace') }),
      disableWorktrees: true,
      disableGoalProcessing: true,
    },
    verbose: false,
  });
  let service: ReturnType<typeof createNeoService> | undefined;
  try {
    await app.spaceRuntimeService.ready();
    await app.jobProcessor.stop();
    assert(app.server.port > 0 && app.server.port !== 8399);
    service = createNeoService(app.db, app.sessionManager, app.messageHub, app.internalEventBus);
    return await work(app.db.getDatabase(), service);
  } finally {
    await service?.dispose();
    await app.cleanup();
  }
}

const rows = (db: Database) =>
  db
    .prepare(
      'SELECT kind, subject_type, id, since, times, told_at FROM neo_turn_told ORDER BY kind'
    )
    .all();
const migrated = {
  kind: 'neo.turn_list',
  subject_type: 'step',
  id: 'step',
  since,
  times: 2,
  told_at: shownAt,
};

try {
  await withDaemon(async (db, { todos }) => {
    db.prepare(`INSERT INTO sessions
      (id, title, type, workspace_path, created_at, last_active_at, status, config, metadata)
      VALUES (?, 'Synthetic Neo', 'general', ?, ?, ?, 'active', '{}', '{}')`).run(
      root,
      join(run, 'workspace'),
      new Date(since).toISOString(),
      new Date(since).toISOString()
    );
    db.prepare("INSERT INTO neo_session_bindings (session_id, kind) VALUES (?, 'neo')").run(root);
    todos.openAsk({
      id: 'ask',
      sessionId: root,
      projectId: null,
      originMessageId: null,
      title,
      request: title,
      createdAt: since,
    });
    todos.addTodo(
      'step',
      'ask',
      {
        title,
        doneWhen: 'Observed',
        check: null,
        named: null,
        instruction: null,
        approvedAt: since,
        dependsOn: [],
      },
      since
    );
  });
  const old = new Database(dbPath);
  try {
    old.exec("DROP TABLE neo_turn_told; DELETE FROM migration_markers WHERE key = 'migration_576'");
    runMigration568(old);
    old.prepare('INSERT INTO neo_turn_list (id, shown_at) VALUES (1, ?)').run(shownAt);
    old
      .prepare('INSERT INTO neo_turn_told (id, since, times) VALUES (?, ?, ?)')
      .run('step', since, 2);
    evidence.beforeUpgrade = old.prepare('SELECT id, since, times FROM neo_turn_told').all();
  } finally {
    old.close();
  }

  const day = since + 24 * 60 * minute;
  const repeat = shownAt + 30 * minute;
  await withDaemon(async (db, service) => {
    evidence.afterUpgrade = rows(db);
    assert.deepEqual(evidence.afterUpgrade, [migrated]);
    const other = { ...migrated, kind: 'todo.stalled', subject_type: 'todo', times: 1 };
    db.prepare(
      'INSERT INTO neo_turn_told (kind, subject_type, id, since, times, told_at) VALUES (?, ?, ?, ?, ?, ?)'
    ).run(other.kind, other.subject_type, other.id, other.since, other.times, other.told_at);
    const lists = () =>
      db
        .prepare(`SELECT json_extract(payload, '$.message.message.content') AS text
      FROM job_queue WHERE queue = 'mailbox' AND json_extract(payload, '$.to.sessionId') = ? AND
      json_extract(payload, '$.message.message.content') LIKE 'Steps waiting on your next move%'`)
        .all(root) as { text: string }[];
    Date.now = () => day - 1;
    await service.sweepPacks();
    assert.equal(lists().length, 0);
    assert.equal(service.todos.listQuestions('ask').length, 0);
    Date.now = () => day;
    await service.sweepPacks();
    const cards = service.todos.listQuestions('ask');
    assert.equal(cards.length, 1);
    assert.match(cards[0]!.text, /Neo has not moved "Synthetic waiting step" for a day/);
    assert.equal(lists().length, 0);
    Date.now = () => repeat;
    await service.sweepPacks();
    await service.sweepPacks();
    const messages = lists();
    assert.equal(messages.length, 1);
    assert.match(messages[0]!.text, /Synthetic waiting step/);
    assert.equal(service.todos.listQuestions('ask').length, 1);
    evidence.afterBeat = rows(db);
    assert.deepEqual(evidence.afterBeat, [{ ...migrated, times: 3, told_at: repeat }, other]);
    evidence.card = cards[0]!.text;
    evidence.messages = messages;
  });
  await withDaemon(async (db) => {
    evidence.afterRestart = rows(db);
    assert.deepEqual(evidence.afterRestart, evidence.afterBeat);
  });
  console.log('PASS: 1 migrated episode, 1 overdue card, 1 repeat wake, 2 records after restart');
} finally {
  Date.now = realNow;
  writeFileSync(
    join(run, 'evidence/neo-turn-told-upgrade.json'),
    JSON.stringify(evidence, null, 2)
  );
}
