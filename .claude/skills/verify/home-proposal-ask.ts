import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { createNeoHomeGithubOperation } from '../../../packages/daemon/src/lib/neo/packs/coding/home/github.ts';
import { invokeOperation } from '../../../packages/daemon/src/lib/operations/invoke.ts';
import { createOperationRegistry } from '../../../packages/daemon/src/lib/operations/registry.ts';
import { NeoAskTodoRepository } from '../../../packages/daemon/src/storage/repositories/neo-ask-todo-repository.ts';
import { NeoRepository } from '../../../packages/daemon/src/storage/repositories/neo-repository.ts';

const run = resolve(process.argv.at(-1)!);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
const app = await createDaemonApp({
  config: {
    ...getConfig({ port: 0, host: '127.0.0.1', dbPath: join(run, 'data/daemon.db') }),
    disableWorktrees: true,
  },
  verbose: false,
});
try {
  await app.jobProcessor.stop();
  const db = app.db.getDatabase();
  db.exec(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<20000)
    INSERT INTO neo_matters(id, session_id, title, request, status, created_at, updated_at)
    SELECT 'ask-'||i, 'synthetic', 'Prior', 'Synthetic', 'done', i, i FROM n;
    UPDATE neo_matters SET status='open' WHERE id='ask-20000';
    INSERT INTO neo_home_github(id,state) VALUES(1,'local')`);
  const registry = createOperationRegistry([
    createNeoHomeGithubOperation({
      db: app.db,
      repo: new NeoRepository(db),
      todos: new NeoAskTodoRepository(db),
      defaultSessionId: () => 'synthetic',
    }),
  ]);
  const propose = async (askId: string) => {
    const reply = await invokeOperation(registry, 'neo.home.github', { askId }, {
      source: 'rpc', principal: 'local',
    });
    assert.equal(reply.kind, 'completed');
    return reply.value as { ok: boolean; status?: string; reason?: string };
  };
  const prepare = db.prepare;
  let direct = 0;
  db.prepare = (...args: Parameters<typeof prepare>) => {
    if (/FROM neo_matters WHERE id = \?/.test(args[0]) && ++direct === 1)
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 350);
    return Reflect.apply(prepare, db, args);
  };
  const started = performance.now();
  try {
    assert.match((await propose('ask-19999')).reason ?? '', /^open_root_ask_required:/);
    assert.equal((await propose('ask-20000')).status, 'local');
  } finally {
    db.prepare = prepare;
  }
  mkdirSync(join(run, 'evidence'), { recursive: true });
  writeFileSync(join(run, 'evidence/reads.json'), JSON.stringify({ direct, ms: performance.now() - started }));
  assert.equal(direct, 0);
} finally {
  await app.cleanup();
}
