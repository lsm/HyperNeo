if (process.env.NODE_ENV !== 'test') throw new Error('Synthetic worker requires NODE_ENV=test');

type Request = { startDelayMs: number; waiterSignal: SharedArrayBuffer };
const worker = globalThis as unknown as {
  onmessage: (event: MessageEvent<Request>) => void;
};
const pending: MessageEvent<Request>[] = [];
worker.onmessage = (event) => pending.push(event);

const { Database } = await import('../../../../packages/daemon/src/storage/sqlite-compat.ts');
const transaction = Database.prototype.transaction;
let waiter: Int32Array;
Database.prototype.transaction = function <TArgs extends unknown[], TReturn>(
  fn: (...args: TArgs) => TReturn,
  mode: 'deferred' | 'immediate' | 'exclusive' = 'deferred'
) {
  const run = transaction.call(this, fn, mode) as (...args: TArgs) => TReturn;
  return (...args: TArgs) => {
    Atomics.store(waiter, 0, 1);
    Atomics.notify(waiter, 0);
    return run(...args);
  };
};

await import('../../../../packages/daemon/src/lib/neo/packs/coding/project-mirror-worker.ts');

const mirror = worker.onmessage;
worker.onmessage = (event) => {
  Bun.sleepSync(event.data.startDelayMs);
  waiter = new Int32Array(event.data.waiterSignal);
  mirror(event);
};
for (const event of pending) worker.onmessage(event);
