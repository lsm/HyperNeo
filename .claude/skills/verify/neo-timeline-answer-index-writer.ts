import assert from 'node:assert/strict';
import { join } from 'node:path';
import { parentPort, workerData } from 'node:worker_threads';
import { isSqliteBusyError } from '../../../packages/daemon/src/storage/busy-retry.ts';
import { Database } from '../../../packages/daemon/src/storage/sqlite-compat.ts';

const { dbPath, counters } = workerData as { dbPath: string; counters: SharedArrayBuffer };
assert(parentPort);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(dbPath, join(process.env.HYPERNEO_DATA_DIR!, 'daemon.db'));

const db = new Database(dbPath);
const counts = new Int32Array(counters);
const write = db.prepare('UPDATE synthetic_writer SET n = n + 1');
const timer = setInterval(() => {
  try {
    write.run();
    Atomics.add(counts, 0, 1);
  } catch (error) {
    if (!isSqliteBusyError(error)) throw error;
    Atomics.add(counts, 1, 1);
  }
}, 10);

parentPort.once('message', () => {
  clearInterval(timer);
  db.close();
  parentPort.close();
});
parentPort.postMessage('ready');
