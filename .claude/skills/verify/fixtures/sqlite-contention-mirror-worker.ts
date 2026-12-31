if (process.env.NODE_ENV !== 'test') throw new Error('Synthetic worker requires NODE_ENV=test');

const worker = globalThis as unknown as {
  onmessage: (event: MessageEvent<{ startDelayMs: number }>) => void;
};
const pending: MessageEvent<{ startDelayMs: number }>[] = [];
worker.onmessage = (event) => pending.push(event);

await import('../../../../packages/daemon/src/lib/neo/packs/coding/project-mirror-worker.ts');

const mirror = worker.onmessage;
worker.onmessage = (event) => {
  Bun.sleepSync(event.data.startDelayMs);
  mirror(event);
};
for (const event of pending) worker.onmessage(event);
