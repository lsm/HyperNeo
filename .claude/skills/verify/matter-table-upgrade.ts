import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const run = resolve(process.argv.at(-1)!);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
const dbPath = join(run, 'data/daemon.db');
const evidence = join(run, 'evidence');
mkdirSync(evidence, { recursive: true });

if (process.argv[2] === '--phase') {
  const [root, phase] = process.argv.slice(3, 5);
  const moduleUrl = (file: string) => pathToFileURL(join(root, 'packages', file)).href;
  const { createDaemonApp } = await import(moduleUrl('daemon/src/app.ts'));
  const { getConfig } = await import(moduleUrl('daemon/src/config.ts'));
  const { createLocalSocket } = await import(moduleUrl('daemon/src/lib/pairing/local-credential.ts'));
  const { SessionScheduler } = await import(moduleUrl('daemon/src/lib/scheduler/session-schedules.ts'));
  const { MessageHub, WebSocketClientTransport } = await import(moduleUrl('shared/src/mod.ts'));
  let scheduler: InstanceType<typeof SessionScheduler> | undefined;
  const register = SessionScheduler.prototype.registerSource;
  SessionScheduler.prototype.registerSource = function (source: { kind: string }) {
    if (source.kind === 'reminder') scheduler = this;
    return register.call(this, source);
  };
  assert.equal(existsSync(dbPath), phase !== 'seed');
  const app = await createDaemonApp({
    config: {
      ...getConfig({ port: 0, host: '127.0.0.1', dbPath, workspaceRoot: run }),
      disableWorktrees: true,
    },
    verbose: false,
  });
  const port = app.server.port;
  assert.notEqual(port, 8399);
  const hub = new MessageHub({ defaultSessionId: 'global' });
  const transport = new WebSocketClientTransport({
    url: `ws://127.0.0.1:${port}/ws`,
    autoReconnect: false,
    createSocket: (url: string) => createLocalSocket(url, join(run, 'data/local-rpc.credential')),
  });
  const call = (name: string, input: unknown = {}) =>
    hub.request('operation.invoke', { name, input });
  const observed: Record<string, unknown> = { port };
  try {
    await app.jobProcessor.stop();
    await app.spaceRuntimeService.ready();
    hub.registerTransport(transport);
    await transport.initialize();
    const db = app.db.getDatabase();
    const tables = db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name IN ('neo_asks', 'neo_matters')").all();
    const table = phase === 'seed' && tables[0]?.name === 'neo_asks' ? 'neo_asks' : 'neo_matters';
    const column = phase === 'seed' ? 'ask_id' : 'matter_id';
    assert.deepEqual(tables, [{ name: table }]);
    const { sessionId } = await call('neo.open');
    assert(sessionId);
    if (phase === 'seed') {
      const insert = db.prepare(`INSERT INTO ${table}
        (id, session_id, parent_id, title, request, status, created_at, updated_at)
        VALUES (?, ?, ?, ?, 'Plant a tree', ?, 1, 1)`);
      insert.run('matter', sessionId, null, 'Orchard plans', 'open');
      insert.run('child', sessionId, 'matter', 'Child plan', 'done');
      db.exec(`
        INSERT INTO neo_todos(id, ${column}, position, title, done_when, created_at, updated_at)
        VALUES ('todo', 'matter', 0, 'Make a plan', 'Plan ready', 1, 1);
        INSERT INTO neo_questions(id, ${column}, text, kind, created_at)
        VALUES ('attached', 'matter', 'Where should it go?', 'reply', 1);
        INSERT INTO work_started_sessions(adapter, id, started_at, ${column})
        VALUES ('hyperneo', 'synthetic-worker', 1, 'matter');
      `);
      db.prepare(`INSERT INTO neo_ask_inputs(session_id, message_id, ${column}, bound_at)
        VALUES (?, 'synthetic-input', 'matter', 1)`).run(sessionId);
      db.prepare(`INSERT INTO neo_questions(id, session_id, text, kind, state, answer, created_at)
        VALUES ('standalone', ?, 'Other plans?', 'reply', 'answered', '"Cedar grove"', 1)`).run(sessionId);
    }
    assert.deepEqual(db.prepare("SELECT parent_id FROM " + table + " WHERE id = 'child'").get(), { parent_id: 'matter' });
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
    const references = Object.fromEntries(
      ['neo_todos', 'neo_questions', 'neo_card_search_content', 'neo_ask_inputs', 'work_started_sessions'].map(
        (name) => [name, db.prepare(`SELECT count(*) AS count FROM ${name} WHERE ${column} = 'matter'`).get()?.count]
      )
    );
    assert.deepEqual(references, {
      neo_todos: 1,
      neo_questions: 1,
      neo_card_search_content: 3,
      neo_ask_inputs: 1,
      work_started_sessions: 1,
    });
    observed.storage = { table, column, references };
    assert.deepEqual(db.prepare("SELECT id, source FROM neo_card_search_content WHERE entity_id = 'matter'").get()?.source, 'ask');
    db.exec("INSERT INTO neo_card_search_fts(neo_card_search_fts, rank) VALUES ('integrity-check', 1)");

    const legacy = await call('neo.ask.read', { askId: 'matter' });
    const matter = await call('neo.matter.read', { matterId: 'matter' });
    assert.equal(legacy.entry.ask.id, 'matter');
    assert.equal(legacy.entry.todos[0].askId, 'matter');
    assert.equal(matter.entry.matter.id, 'matter');
    assert.equal(matter.entry.todos[0].matterId, 'matter');
    assert.equal(matter.entry.questions[0].id, 'attached');
    const question = await call('neo.question.get', { questionId: 'standalone' });
    assert.equal(question.question.state, 'answered');
    const query = async (text: string) =>
      (await call('neo.matter.search', { query: text })).results.map(
        (hit: { matterId?: string }) => hit.matterId
      );
    assert.deepEqual(await query(phase === 'restart' ? 'garden' : 'orchard'), ['matter']);
    observed.read = { legacy, matter, question };

    if (phase === 'upgrade') {
      assert(scheduler, 'the daemon registered the reminder scheduler');
      const { schedule } = await call('schedule.session.create', {
        target: { adapter: 'hyperneo', id: sessionId },
        note: 'Recheck the plan',
        cadence: { kind: 'every', everyMs: 1_200_000 },
      });
      const facts = await scheduler.facts(schedule);
      assert(facts);
      assert(scheduler.repo.recordOutcome(schedule, 'fired', facts.digest, 'prior-delivery'));
      db.prepare('UPDATE session_schedules SET due_count = 9 WHERE id = ?').run(schedule.id);
      db.exec("UPDATE neo_matters SET title = 'Garden plans' WHERE id = 'matter'");
      app.reactiveDb.notifyChange('neo_matters');
      const deadline = performance.now() + 5_000;
      while (scheduler.repo.get(schedule.id)?.dueCount !== 0 && performance.now() < deadline)
        await Bun.sleep(10);
      const refreshed = scheduler.repo.get(schedule.id);
      assert.equal(refreshed?.dueCount, 0);
      assert.equal(refreshed?.lastOutcome, 'progress');
      assert.deepEqual(await query('orchard'), []);
      assert.deepEqual(await query('garden'), ['matter']);
      observed.schedule = { before: 9, after: refreshed.dueCount, outcome: refreshed.lastOutcome };
    }
  } finally {
    await transport.close();
    await app.cleanup();
    await assert.rejects(fetch(`http://127.0.0.1:${port}`));
    writeFileSync(join(evidence, `${phase}.json`), JSON.stringify(observed, null, 2));
  }
  console.log(`PASS ${phase}: matter, todo, attached and standalone cards, search, closed port ${port}`);
} else {
  const root = resolve(import.meta.dir, '../../..');
  const git = (...args: string[]) => {
    const result = spawnSync('git', args, { cwd: root, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  assert.equal(git('status', '--porcelain'), '', 'Use a clean, committed checkout');
  const original = git('rev-parse', 'HEAD');
  const branch = git('rev-parse', '--abbrev-ref', 'HEAD');
  const baseline = git('rev-parse', `${process.argv[2]}^{commit}`);
  git('merge-base', '--is-ancestor', baseline, original);
  const helper = join(run, 'matter-table-upgrade.ts');
  copyFileSync(import.meta.path, helper);
  copyFileSync(new URL('./gh-stub.sh', import.meta.url), join(run, 'bin/gh'));
  try {
    for (const phase of ['seed', 'upgrade', 'restart']) {
      git('switch', '--detach', phase === 'seed' ? baseline : original);
      const child = spawnSync(process.execPath, [helper, '--phase', root, phase, run], {
        stdio: 'inherit',
      });
      assert.equal(child.status, 0, `${phase}: ${child.error ?? child.signal ?? child.status}`);
    }
  } finally {
    git('switch', ...(branch === 'HEAD' ? ['--detach', original] : [branch]));
    assert.equal(git('rev-parse', 'HEAD'), original);
  }
}
