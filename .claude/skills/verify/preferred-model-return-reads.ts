import assert from 'node:assert/strict';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';

const run = resolve(process.argv[2]);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
const app = await createDaemonApp({
  config: getConfig({ host: '127.0.0.1', port: 0, dbPath: join(run, 'data/daemon.db') }),
  verbose: false,
});
try {
  const raw = app.db.getDatabase();
  const prepare = raw.prepare;
  const seen: string[] = [];
  raw.prepare = function (sql, options) {
    if (new Error().stack?.includes('returnToPreferredModels')) {
      seen.push(sql.replace(/\s+/g, ' ').slice(0, 70));
    }
    return prepare.call(this, sql, options);
  };
  try {
    await new Promise((done) => setTimeout(done, Number(process.env.PROOF_IDLE_MS ?? 30_000)));
    console.log(JSON.stringify({ mainReads: seen.length, seen }));
    assert.equal(seen.length, 0);
  } finally {
    raw.prepare = prepare;
  }
} finally {
  await app.cleanup();
}
