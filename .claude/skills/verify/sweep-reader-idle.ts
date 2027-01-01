import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DbGateway, type DbGatewayRequest } from '../../../packages/daemon/src/storage/db-gateway/db-gateway.ts';
import { neoHeldCardsReads } from '../../../packages/daemon/src/storage/repositories/neo-held-cards-read.ts';
import { Database } from '../../../packages/daemon/src/storage/sqlite-compat.ts';

const run = process.argv.at(-1)!;
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
mkdirSync(join(run, 'data'), { recursive: true });
const path = join(run, 'data', 'reader.db');
const db = new Database(path);
db.exec(`CREATE TABLE neo_questions(state TEXT, held_at INTEGER);
  INSERT INTO neo_questions VALUES ('open',1),('done',1),('open',12);`);
db.close();

const gateway = new DbGateway(path, null);
const readers: Worker[] = [];
const closes: number[] = [];
const original = Worker.prototype.postMessage;
Worker.prototype.postMessage = new Proxy(original, {
  apply(post, worker: Worker, args: [DbGatewayRequest]) {
    const [request] = args;
    if (request.lane === 'background') {
      if (request.op === null) closes.push(performance.now());
      else readers.push(worker);
    }
    return Reflect.apply(post, worker, args);
  },
});
const sweep = () => gateway.withBackgroundReads(() =>
  gateway.call(neoHeldCardsReads, 'countHeldBefore', 2)
);
try {
  assert.equal(await sweep(), 1);
  const start = performance.now();
  await Bun.sleep(6500);
  assert.equal(closes.length, 1);
  const idleMs = closes[0] - start;
  assert(idleMs >= 4900 && idleMs < 6500);
  assert.equal(await gateway.call({ ...neoHeldCardsReads, background: () => true }, 'countHeldBefore', 2), 1);
  assert.notEqual(readers[0], readers[1]);
  assert.equal(await sweep(), 1);
  await Bun.sleep(6500);
  assert.equal(await sweep(), 1);
  assert.equal(closes.length, 1);
  assert.equal(readers.length, 4);
  assert(readers.slice(1).every(reader => reader === readers[1]));
  const result = { idleMs, reads: readers.length, reusedSharedReader: true };
  mkdirSync(join(run, 'evidence'), { recursive: true });
  writeFileSync(join(run, 'evidence', 'sweep-reader-idle.json'), JSON.stringify(result));
  console.log(JSON.stringify(result));
} finally {
  Worker.prototype.postMessage = original;
  await gateway.close();
}
