import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import { NeoAskTodoRepository } from '../../../packages/daemon/src/storage/repositories/neo-ask-todo-repository.ts';
import { MessageHub, WebSocketClientTransport } from '../../../packages/shared/src/mod.ts';

const run = resolve(process.argv.at(-1)!);
const delayMs = 1_350;
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
mkdirSync(join(run, 'data'), { recursive: true });

const url = 'https://github.com/synthetic/fixture/pull/7';
const pr = {
  url,
  title: 'Synthetic change',
  body: 'Synthetic body',
  state: 'OPEN',
  headRefOid: 'a'.repeat(40),
  reviews: [],
  statusCheckRollup: [],
  changedFiles: 1,
  files: [{ path: 'src/a.ts', additions: 1, deletions: 0 }],
};
writeFileSync(join(run, 'gh.json'), JSON.stringify(pr));
writeFileSync(join(run, 'bin/gh'), `#!/bin/sh\ncat '${join(run, 'gh.json')}'\n`, { mode: 0o755 });

const slowStart = join(run, 'slow-start.ts');
writeFileSync(
  slowStart,
  `const start = Bun.spawn;
Bun.spawn = (command, ...rest) => {
  if (Array.isArray(command) && command[0] === 'gh' && command[1] === 'pr')
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ${delayMs});
  return start(command, ...rest);
};
`
);
const NativeWorker = globalThis.Worker;
globalThis.Worker = class extends NativeWorker {
  constructor(address: string | URL, options?: WorkerOptions) {
    super(
      address,
      String(address).endsWith('spawn-worker.ts') ? { ...options, preload: [slowStart] } : options
    );
  }
} as typeof Worker;
await import(slowStart);

const app = await createDaemonApp({
  config: {
    ...getConfig({ host: '127.0.0.1', port: 0, dbPath: join(run, 'data/daemon.db') }),
    disableWorktrees: true,
    disableGoalProcessing: true,
  },
  verbose: false,
});
const transport = new WebSocketClientTransport({
  url: `ws://127.0.0.1:${app.server.port}/ws`,
  autoReconnect: false,
  createSocket: (address) => createLocalSocket(address, join(run, 'data/local-rpc.credential')),
});
try {
  assert.notEqual(app.server.port, 8399);
  await app.jobProcessor.stop();
  const db = app.db.getDatabase();
  db.prepare(
    `INSERT INTO sessions (id, title, workspace_path, created_at, last_active_at, status, config, metadata)
     VALUES ('synthetic-neo', 'Synthetic', ?, 'now', 'now', 'active', '{}', '{}')`
  ).run(run);
  const store = new NeoAskTodoRepository(db);
  store.openMatter({
    id: 'ask',
    sessionId: 'synthetic-neo',
    projectId: null,
    originMessageId: null,
    title: 'Synthetic ask',
    request: 'Read one PR',
    createdAt: 1,
  });
  store.addTodo(
    'todo',
    'ask',
    { title: 'Synthetic', doneWhen: 'Read it', instruction: null, check: null, named: null },
    1
  );
  db.prepare('UPDATE neo_todos SET evidence = ? WHERE id = ?').run(url, 'todo');
  db.prepare('UPDATE pack_coding_todos SET repo = ? WHERE todo_id = ?').run(
    'github.com/synthetic/fixture',
    'todo'
  );
  const hub = new MessageHub({ defaultSessionId: 'global' });
  hub.registerTransport(transport);
  await transport.initialize();
  await new Promise((done) => setTimeout(done, 500));

  let last = performance.now();
  let worstBlockMs = 0;
  const timer = setInterval(() => {
    const now = performance.now();
    worstBlockMs = Math.max(worstBlockMs, now - last - 5);
    last = now;
  }, 5);
  const health: number[] = [];
  let settled = false;
  const started = performance.now();
  const pending = hub
    .request<{ accepted: boolean; pr?: { title: string } }>('operation.invoke', {
      name: 'artifact.reference.resolve',
      input: {
        requestId: crypto.randomUUID(),
        sourceMessageOrCard: { kind: 'todo', id: 'todo' },
        reference: url,
      },
    })
    .finally(() => (settled = true));
  while (!settled) {
    const at = performance.now();
    await hub.request('system.health', {});
    health.push(performance.now() - at);
    await new Promise((done) => setTimeout(done, 20));
  }
  const answer = await pending;
  const answerMs = performance.now() - started;
  clearInterval(timer);
  console.log(
    JSON.stringify({
      startDelayMs: delayMs,
      answerMs: Math.round(answerMs),
      worstBlockMs: Math.round(worstBlockMs),
      slowestHealthMs: Math.round(Math.max(...health)),
      healthReplies: health.length,
    })
  );
  assert.equal(answer.accepted, true, JSON.stringify(answer));
  assert.equal(answer.pr?.title, 'Synthetic change');
  assert.ok(answerMs >= delayMs, 'gh should have been started slowly');
  assert.ok(worstBlockMs < 250, `the event loop blocked for ${Math.round(worstBlockMs)} ms`);
} finally {
  await transport.close();
  await app.cleanup();
}
