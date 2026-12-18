import assert from 'node:assert/strict';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { createMemoryConsolidationHandler } from '../../../packages/daemon/src/lib/job-handlers/memory-consolidation.handler.ts';
import { AgentMemoryRepository } from '../../../packages/daemon/src/storage/repositories/agent-memory-repository.ts';

const run = resolve(process.argv[2]);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
const app = await createDaemonApp({
  config: getConfig({ host: '127.0.0.1', port: 0, dbPath: join(run, 'data/daemon.db') }),
  verbose: false,
});
try {
  await app.jobProcessor.stop();
  const raw = app.db.getDatabase();
  raw
    .prepare(
      `WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<10)
       INSERT INTO spaces (id, slug, workspace_path, name, status, created_at, updated_at)
       SELECT 'space-'||i, 'space-'||i, '/synthetic/'||i, 'Space '||i, 'active', i, i FROM n`
    )
    .run();
  raw
    .prepare(
      `WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<6000)
       INSERT INTO space_agent_memory (key, space_id, content, tags, created_at, updated_at)
       SELECT 'key-'||i, 'space-'||(i%10+1),
         'topic'||i||' alpha'||(i*7%97)||' beta'||(i*13%89)||' gamma'||(i*17%83)||' delta'||(i*19%79),
         '', (strftime('%s','now')*1000)-i, (strftime('%s','now')*1000)-i FROM n`
    )
    .run();
  const prepare = raw.prepare;
  let mainReads = 0;
  raw.prepare = function (sql, options) {
    if (/space_agent_memory|space_agent_core_memory/i.test(sql)) mainReads++;
    return prepare.call(this, sql, options);
  };
  try {
    const handler = createMemoryConsolidationHandler(new AgentMemoryRepository(raw));
    const start = performance.now();
    const result = await handler({ id: 'proof', queue: 'proof', payload: {} } as never);
    const elapsedMs = performance.now() - start;
    console.log(JSON.stringify({ spacesProcessed: result.spacesProcessed, pruned: result.memoriesPruned, merged: result.duplicatesMerged, elapsedMs, mainReads }));
    assert.equal(mainReads, 0);
    assert.equal(result.spacesProcessed, 10);
    assert.equal(result.memoriesPruned, 0);
    assert.equal(result.duplicatesMerged, 0);
    const kept = prepare.call(raw, 'SELECT COUNT(*) AS n FROM space_agent_memory').get() as {
      n: number;
    };
    assert.equal(kept.n, 6000);
  } finally {
    raw.prepare = prepare;
  }
} finally {
  await app.cleanup();
}
